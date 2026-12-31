import {nativeConversationId} from './session-identity.js';
import type {SessionEnvironmentPort} from './agents/types.js';
import { keyInventory, uniqueKeyChoices } from './agents/api-keys.js';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import { userCanUseToolForProject, userCanAccessSession } from '../auth.js';
import { automaticConversationContext } from '../shared/conversation-context.js';
import { parseBriefContext, prepareBriefPrefix, type BriefMessage } from '../shared/conversation-brief.js';
import { agentDescriptors, agentForSession, getAgent, type AgentContext } from './agents/index.js';
import { canUseEnvironment } from './agents/environment-access.js';
import { canHandoffSessionAccount } from './agents/session.js';
import { readArchiveSnapshot, writeArchiveSnapshot } from './archive-encryption.js';
import { readConversation } from './conversation-reader.js';
import { linkConversationInputs } from './conversation-input-links.js';
import { decorateConversationAttachments } from './conversation-attachments.js';
import type { Session } from './session-manager.js';

const id = z.string().trim().min(1).max(160);
export const engineTransferRequest = z.object({
  expected_native_id: z.string().min(1).max(2048),
  expected_agent_id: id,
  agent_id: id,
  environment_id: id,
  model_id: id,
  reasoning_effort: id.optional(),
  mode: z.enum(['full', 'brief', 'empty']),
}).strict();
export type EngineTransfer = z.infer<typeof engineTransferRequest>;

export function engineTargets(session: Session, userId: string, scope: 'other' | 'current' = 'other', inventory = keyInventory(), selected?: string) {
  const source = agentForSession(session);
  const current = scope === 'current';
  if ((current && !source.launch.supportsAccountTransfer) || !source.launch.transferEnvironments || session.mode !== 'session' || session.parent_session_id ||
      session.private_knowledge_state === 'isolated' || !canHandoffSessionAccount(session, userId) ||
      !userCanAccessSession(userId,session.id,'write')) return [];
  return agentDescriptors().flatMap(({id, label}) => {
    if (selected !== undefined && id !== selected) return [];
    const launch = getAgent(id).launch;
    if ((source.descriptor.id === id) !== current || !launch.transferEnvironments || !launch.validateSelection ||
        !launch.modelOptions || session.project_id && !userCanUseToolForProject(userId, session.project_id, 'session', id)) return [];
    // Include the current route during grouping so none of its aliases become switch targets.
    const allowed = launch.transferEnvironments(userId).filter(env => canUseEnvironment(id, env.id, userId));
    const active = current ? session.agent_environment_id : undefined;
    const environments = uniqueKeyChoices(allowed, inventory, active)
      .filter(env => env.id !== active)
      .map(({id, name, defaultModel}) => ({id, name, ...(current && defaultModel && {default_model:defaultModel})}));
    return environments.length ? [{id, label, environments}] : [];
  });
}

export function transferDestination(session: Session, transfer: EngineTransfer) {
  return {...session, agent_id: transfer.agent_id, cli_type: transfer.agent_id, agent: getAgent(transfer.agent_id).descriptor,
    agent_environment_id: transfer.environment_id, agent_session_host: 'managed' as const,
    native_session_id: null, codex_session_id: null, claude_session_id: null};
}

export function canTransferTo(session: Session, userId: string, target: EngineTransfer) {
  return canSelectTransferTarget(session, userId, target.agent_id, target.environment_id);
}

export function canSelectTransferTarget(session:Session,userId:string,agent:string,environment:string) {
  const scope = agentForSession(session).descriptor.id === agent ? 'current' : 'other';
  return engineTargets(session,userId,scope,undefined,agent).some(engine=>engine.id===agent &&
    engine.environments.some(env=>env.id===environment));
}

export async function transferCatalog(session:Session,user:string,agent:string,environment:string){
  if(!canSelectTransferTarget(session,user,agent,environment))
    throw Object.assign(Error('目标 Engine 或账号不可用'),{statusCode:403});
  const choices=await getAgent(agent).launch.modelOptions!(user,session.project_id??'',false,environment);
  return choices.find(env=>env.environment_id===environment);
}

export async function validateTransfer(session:Session,user:string,transfer:EngineTransfer){
  if(transfer.expected_agent_id!==agentForSession(session).descriptor.id||transfer.expected_native_id!==nativeConversationId(session))
    throw Object.assign(Error('会话已变化，请刷新后重试'),{statusCode:409});
  if(!canTransferTo(session,user,transfer))
    throw Object.assign(Error('请检查目标 Engine 和会话操作权限'),{statusCode:403});
  const checked=await getAgent(transfer.agent_id).launch.validateSelection!(user,session.project_id??'',transfer);
  if(!checked.preference)throw Object.assign(Error(checked.error||'目标模型不可用'),{statusCode:409});
  return checked.preference;
}

// A same-engine migration uses the exact target set, validation and lifecycle
// of the engine picker. Never silently shorten history to fit a target.
export function sessionEnvironment(session:Session,user:string):SessionEnvironmentPort|undefined {
  const agent=agentForSession(session);
  if(agent.environment?.session)return agent.environment.session;
  if(!agent.launch.supportsAccountTransfer)return;
  const id=agent.descriptor.id;
  return {
    selector:'account',historyMode:'full',
    list(){
      const current=agent.launch.boundEnvironmentId!(session);
      const destinations=engineTargets(session,user,'current',undefined,id)[0]?.environments??[];
      return [
        ...(current?[{id:current,name:agent.identity.accountLabel?.(session)??current,kind:'provider',enabled:true,can_control:false}]:[]),
        ...destinations.map(({id,name})=>({id,name,kind:'provider',enabled:true,can_control:true})),
      ];
    },
    async models(environment){
      const target=await transferCatalog(session,user,id,environment);
      const models=(target?.models??[]).map(m=>({
        model:m.model_id,name:m.model_id,description:'',provider:m.provider,
        efforts:m.reasoning_efforts.map(value=>({value,description:''})),
        defaultEffort:m.default_reasoning_effort??'',
      }));
      return {models,state:models.length?'ready':'unavailable',default_model:target?.default_model_id??null,checked_at:null};
    },
    async preflight(environment,_path,model){
      const {models}=await this.models(environment);
      const ok=models.some(m=>!model||m.model===model);
      return {ok,models,checks:[{stage:'models',ok,message:ok?'已核对授权模型目录':'目标模型不可用'}]};
    },
    async switch(_session,_user,environment,preference,expected){
      if(!expected||!preference||preference.provider||preference.service_tier)
        throw Object.assign(Error('请指定原生会话标识和目标模型'),{statusCode:400});
      const parsed=engineTransferRequest.safeParse({
        expected_native_id:expected,expected_agent_id:id,agent_id:id,environment_id:environment,
        model_id:preference.model,reasoning_effort:preference.effort||undefined,mode:'full',
      });
      if(!parsed.success)throw Object.assign(Error('请核对模型和目标账号'),{statusCode:400});
      const transfer=parsed.data;
      const selection=await validateTransfer(session,user,transfer);
      const {newSessionConversation}=await import('./session-manager.js');
      return newSessionConversation(session.id,selection,undefined,expected,undefined,{transfer});
    },
  };
}

export function saveEngineHistory(sessionId: string, nativeId: string, history: string, source: string, mode: EngineTransfer['mode']) {
  getDb().prepare('INSERT INTO engine_transfers(session_id,native_id,source_label,mode,history_bytes,history) VALUES(?,?,?,?,?,?)')
    .run(sessionId, nativeId, source, mode, Buffer.byteLength(history), writeArchiveSnapshot(history, `engine-transfer:${nativeId}`));
}

export function engineTransferInfo(sessionId: string, nativeId: string) {
  return getDb().prepare('SELECT source_label,mode,history_bytes FROM engine_transfers WHERE session_id=? AND native_id=?')
    .get(sessionId,nativeId);
}

export function readEngineHistory(sessionId: string, nativeId: string) {
  const row = getDb().prepare('SELECT history FROM engine_transfers WHERE session_id=? AND native_id=?')
    .get(sessionId, nativeId) as {history: string} | undefined;
  return row && readArchiveSnapshot(row.history, `engine-transfer:${nativeId}`);
}

export function hasPendingEngineHistory(sessionId: string, nativeId: string, inherited = readEngineHistory(sessionId, nativeId)) {
  return inherited !== undefined && !getDb().prepare(
    'SELECT 1 FROM conversation_input_links WHERE session_id=? AND native_id=? LIMIT 1').get(sessionId, nativeId);
}

// A fresh managed session can have imported history before its first native message exists.
function inheritedMessages(history: string): BriefMessage[] {
  const prefix = parseBriefContext(history);
  const messages: BriefMessage[] = prefix ? [{id:'prior-brief',role:'user',text:history.slice(0,prefix.prefixLength),timestamp:null}] : [];
  for (const line of (prefix?.input ?? history).split('\n')) {
    if (!line) continue;
    const {role,text,phase,attachments} = JSON.parse(line);
    messages.push({id:`prior-${messages.length}`,role,text,phase,attachments,timestamp:null});
  }
  return messages;
}

export function pendingTransferBrief(sessionId: string, nativeId: string) {
  const history = readEngineHistory(sessionId, nativeId);
  if (!history || !hasPendingEngineHistory(sessionId, nativeId, history)) return [];
  return inheritedMessages(history);
}

export async function prepareEngineHistory(context: AgentContext, mode: EngineTransfer['mode']) {
  if (mode === 'empty') return '';
  const {session, projectPath, nativeId} = context;
  if (!session.id || !nativeId) throw Error('原会话尚未绑定');
  const sessionId = session.id;
  const inherited = readEngineHistory(sessionId, nativeId);
  const readPage = async ({before, limit}: {before?: string; limit: string}) => {
    const page = await readConversation({...session, cli_type: session.cli_type ?? null, project_path: projectPath,
      claude_session_id:session.claude_session_id ?? null, codex_session_id:session.codex_session_id ?? null},
      {before, limit: Number(limit), plainText: true, includeGeneratedImages: true });
    const messages = decorateConversationAttachments(sessionId, linkConversationInputs(sessionId, nativeId, page.messages));
    if (!page.available && !before && inherited !== undefined && hasPendingEngineHistory(sessionId, nativeId, inherited)) {
      return {...page,available:true,session_id:sessionId,native_id:nativeId,messages};
    }
    return {...page, session_id: sessionId, native_id: nativeId, messages};
  };
  if (mode === 'brief') return prepareBriefPrefix(sessionId, nativeId, 0, async query => {
    const page = await readPage(query);
    if (!inherited || page.has_more) return page;
    return {...page,messages:[...inheritedMessages(inherited), ...page.messages]};
  }, {allowEmpty:true});

  const pages: string[][] = [];
  const seen = new Set<string>();
  let before: string | undefined, generation: string | null | undefined;
  let bytes = Buffer.byteLength(inherited ?? '');
  for (let count = 0; count < 100; count++) {
    const page = await readPage({before, limit: '80'});
    if (!page.available || count && (page.reset || generation !== page.generation)) throw Error('历史读取不完整，请稍后重试');
    generation = page.generation;
    const records: string[] = [];
    for (const message of page.messages) {
      if (message.presentation === 'compaction_summary') continue;
      if (message.role === 'user' && automaticConversationContext(message.text)) continue;
      const tools = message.content_blocks?.filter(block => block.type === 'tool_use');
      const attachments = message.attachments?.map(({name, path, kind}) => ({name, path, kind}));
      if (!message.text && !tools?.length && !attachments?.length) continue;
      const record = JSON.stringify({role:message.role, text:message.text, phase:message.phase, tools, attachments}).replaceAll('<','\\u003c');
      bytes += Buffer.byteLength(record) + 1;
      if (bytes > 256 * 1024) throw Error('完整历史超过 256 KiB，请选择简要迁移或空白切换');
      records.push(record);
    }
    pages.push(records);
    if (!page.has_more) return [inherited, ...pages.reverse().flat()].filter(Boolean).join('\n');
    before = page.messages[0]?.id;
    if (!before || seen.has(before)) throw Error('历史分页不完整，原会话已保留');
    seen.add(before);
  }
  throw Error('历史页数过多，请选择简要迁移或空白切换');
}
