import {getDb} from '../db/index.js';
import {getUserTabUsage, userCanUseToolForProject} from '../auth.js';
import {defaultProjectAgent, getAgent} from './agents/index.js';
import type {AgentLaunchSelection, ModelPreference} from './agents/types.js';
import {assertEnvironmentUse} from './agents/environment-access.js';
import {saveModelPreference} from './agents/model-preferences.js';
import {agentForSession} from './agents/registry.js';
import {AgentSubmissionError} from './agents/submission.js';
import {canHandoffSessionAccount,sessionAgentContext,sessionHandoffTargets,trySessionHandoffTargets} from './agents/session.js';
import {nativeConversationId} from './session-identity.js';
import type {IdleLaunch,VerifiedExecutionInput} from './agents/types.js';
import {createSession,getSession,spawnSession,type Session} from './session-manager.js';

function reject(statusCode: number, message: string): never {
  throw Object.assign(new Error(message), {statusCode});
}

interface Binding {
  userId: string;
  projectId?: string;
  agentId: string;
  environmentId?: string;
  preference?: ModelPreference;
}

function authorizeBinding({agentId, userId, projectId, environmentId}: Binding) {
  const agent = getAgent(agentId);
  if (!agent.descriptor.capabilities.launch) reject(409, '此 Agent 不支持创建会话');
  if (projectId && !userCanUseToolForProject(userId, projectId, 'session', agentId))
    reject(403, '无权在该项目创建此类 agent');
  if (environmentId !== undefined && (typeof environmentId !== 'string' || !environmentId.trim()))
    reject(400, '环境标识无效');
  const port = agent.environment;
  if (port?.choices && !environmentId) reject(400, '请选择账号或 API Key');
  if (environmentId && !port && !agent.launch.defaultEnvironmentId) reject(400, '当前 Agent 不支持选择环境');
  const effective = environmentId ?? agent.launch.defaultEnvironmentId;
  assertEnvironmentUse(agentId, effective, userId);
  if (port?.choices && !port.choices(userId).some(choice => choice.id === environmentId))
    reject(403, '无权使用所选 Provider');
  return agent;
}

export async function resolveLaunch(binding: Binding, requested?: Omit<AgentLaunchSelection,'agent_id'|'environment_id'>) {
  const agent = authorizeBinding(binding);
  if (!requested) return binding;
  const validate = agent.launch.validateSelection;
  if (!validate) reject(409, '当前 Agent 不支持指定启动配置');
  const checked = await validate(binding.userId, binding.projectId ?? '', {
    ...requested, agent_id: binding.agentId, environment_id: binding.environmentId,
  });
  if (!checked.preference || requested.provider && checked.preference.provider !== requested.provider)
    reject(409, checked.error || '启动配置不可用');
  return {...binding, preference: checked.preference};
}

export function resolveScheduledLaunch(userId: string, projectId: string, task: {
  new_cli_type?: string | null; new_environment_id?: string | null;
  new_model_preference?: ModelPreference | string | null;
}) {
  const agentId = task.new_cli_type || defaultProjectAgent;
  if (!getAgent(agentId).launch.supportsInitialClientId) reject(400, '此 Agent 不支持关联新会话的定时输入');
  const pref: ModelPreference | null | undefined = typeof task.new_model_preference === 'string'
    ? JSON.parse(task.new_model_preference) : task.new_model_preference;
  if (pref != null && (typeof pref.model !== 'string' || !pref.model.trim() || typeof pref.effort !== 'string'))
    reject(400, '任务的模型配置无效');
  return resolveLaunch({userId, projectId, agentId, environmentId: task.new_environment_id ?? undefined},
    pref ? {model_id: pref.model, provider: pref.provider, reasoning_effort: pref.effort || undefined, service_tier: pref.service_tier} : undefined);
}

// Recheck grants after asynchronous model discovery. No launch can see a partially bound row.
export function createAgentSession(binding: Binding, options: {
  path: string; task: string; parentId?: string; reservedId?: string; background?: boolean;
}) {
  const {userId, projectId, agentId, environmentId, preference} = binding;
  const db = getDb();
  return db.transaction(() => {
    const agent = authorizeBinding(binding);
    if (projectId) {
      const usage = getUserTabUsage(userId);
      if (!usage.allowed) reject(429, `已达到活动 agent 上限（${usage.limit}）`);
      if (!db.prepare('SELECT 1 FROM projects WHERE id=? AND path=?').get(projectId, options.path))
        reject(409, '项目目录已变更，请重新创建');
    }
    const stored = environmentId && (agent.environment?.storageId?.(environmentId) || environmentId);
    const session = createSession(options.path, options.task, projectId, agentId, userId, 'session', options.parentId, options.reservedId);
    db.prepare(`UPDATE sessions SET agent_id=?, agent_session_host=?, agent_environment_id=?,
      status=CASE WHEN ? THEN 'launching' ELSE status END WHERE id=?`)
      .run(agentId, agent.descriptor.sessionHost, stored ?? null, options.background ? 1 : 0, session.id);
    if (preference) saveModelPreference(userId, session.id, preference);
    return {...session, agent_id:agentId, agent_session_host:agent.descriptor.sessionHost,
      agent_environment_id:stored ?? null, status:options.background ? 'launching' as const : session.status};
  })();
}

// Only a reserved, empty session can opt into an authorized account handoff.
// A rejected initial message must never be replayed through this path.
export async function startAgentSession(session: Session, path: string, options: {
  task?: string;
  clientId?: string;
  prepared?: IdleLaunch;
  sender?: string | VerifiedExecutionInput;
  handoff?: { userId: string; verifyAccess: () => void };
}) {
  const adapter = agentForSession(session);
  const engine = adapter.descriptor.id;
  const {task = '',clientId,prepared,sender,handoff} = options;
  if (!handoff) {
    const execution = typeof sender === 'object' && 'projectId' in sender && !adapter.input.supportsProjectAutomation
      ? undefined : sender;
    return spawnSession(session.id,path,task,engine,clientId,prepared,execution);
  }
  if (task || clientId || prepared || sender || nativeConversationId(session)) reject(409,'只有待启动的空会话可以尝试备用账号');
  const {userId,verifyAccess} = handoff;
  const db = getDb();
  const start = async () => {
    verifyAccess();
    const changed = db.prepare("UPDATE sessions SET status='launching',completed_at=NULL WHERE id=? AND native_session_id IS NULL").run(session.id);
    if (!changed.changes) reject(409,'会话绑定已变化');
    await spawnSession(session.id,path,'',engine);
  };
  try {
    await start();
  } catch (error) {
    if (error instanceof AgentSubmissionError && error.submission==='unknown') throw error;
    const context=sessionAgentContext(session,{actorUserId:userId});
    if (!adapter.quota.handoffReason?.(context,error)) throw error;
    const verify = async () => {
      verifyAccess();
      const current=getSession(session.id);
      if (!current || nativeConversationId(current) || agentForSession(current)!==adapter ||
          current.agent_environment_id!==session.agent_environment_id || !canHandoffSessionAccount(current,userId))
        reject(403,'会话或账号权限已变化');
    };
    await verify();
    const original=session.agent_environment_id ?? null;
    const visited=new Set([original ?? adapter.launch.defaultEnvironmentId ?? '']);
    const switchAccount=db.prepare('UPDATE sessions SET agent_environment_id=? WHERE id=? AND agent_environment_id IS ? AND native_session_id IS NULL');
    const ready=await trySessionHandoffTargets(context,sessionHandoffTargets(context,visited),visited,verify,async(target,eligible)=>{
      const next=target.id===adapter.launch.defaultEnvironmentId ? null : target.id;
      if (!eligible() || !switchAccount.run(next,session.id,original).changes) return;
      try {
        await start();
        const started=getSession(session.id);
        if (started && nativeConversationId(started)) return true;
        throw Error('原生会话尚未就绪');
      } catch (failure) {
        const current=getSession(session.id);
        if (!current || nativeConversationId(current) ||
            failure instanceof AgentSubmissionError && failure.submission==='unknown') throw failure;
        if (!switchAccount.run(original,session.id,next).changes) throw failure;
      }
    });
    if (!ready) throw error;
  }
}
