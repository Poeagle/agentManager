import {retainTrace} from './agent-timeline.js';
import type {VerifiedExecutionInput,IdleLaunch} from './agents/types.js';
import {stopSessionRuntimeWatch} from './session-runtime-watch.js';
import {isManagedAgentActive,attachManagedAgent,detachManagedAgent,expectCompactionInput} from './agents/host.js';
import {assertProgramAvailable, withProgramUse} from './agents/program-usage.js';
import {storeAgentNativeId} from './agents/identity-store.js';
import {agentForSession,getAgent,agentDescriptors,defaultProjectAgent} from './agents/index.js';
import {checkProjectMove, finishProjectMove, type ProjectMove} from './project-move.js';
import {transferDestination, canTransferTo, prepareEngineHistory, saveEngineHistory, type EngineTransfer} from './engine-transfer.js';
import {
  canHandoffSessionAccount,canReplaceAgentConversation,presentAgentSession,saveManagedKnowledgeContext,sessionAgentContext,
  sessionAgentHost,sessionHandoffTargets,sessionPlatformTools,sessionWorkspacePath,trySessionHandoffTargets,
} from './agents/session.js';
import {join,dirname,resolve} from 'path';
import {getDb} from '../db/index.js';
import {insertEvent,broadcastEphemeral} from './event-store.js';
import {config} from '../config.js';
import {nanoid} from 'nanoid';
import {inaccessibleProjectPaths,readOnlyProjectPaths,isAdmin,sessionAccessChanged,userCanUseSessionTool,userCanUseToolForProject} from '../auth.js';
import {withPreparingConversation} from './agent-docs.js';

import {snapshotConversation,activateFreshConversation,restoreConversationSnapshot} from './conversation-history.js';
import {captureTabConversationMemory,finishTabConversation,removeTabConversationMemory,transferTabConversationMemory} from './tab-conversation-memory.js';
import {retainDeletedChildUsage,retainTabUsage} from './session-tab-usage.js';
import {type DeletionResult,completeSessionRecordArchive,enqueueRecipientClosures,enqueueSessionRecordDeletion,sessionRecordArchiveState,sessionRecordArchiveTarget,sessionRecordDeletion,sessionRecordDeletionState} from './session-record-deletion.js';
import {hasEnabledScheduledTasks, removeSessionTabs, scheduledTabCloseConflict} from './session-tabs.js';
import {beginSessionAction,flushSessionFactsBeforeDelete, recordSessionBinding} from './session-statistics.js';
import {assertEnvironmentUse,canControlEnvironment} from './agents/environment-access.js';
import {AgentAccountHandoffError,AgentSubmissionError} from './agents/submission.js';


import {nativeConversationId} from './session-identity.js';
const MAX_SESSION_RESUMES = 3;
export const PROCESS_BEARING_SESSION_STATUSES = new Set([
  'pending',
  'launching',
  'running',
  'detached',
  'released',
]);

export function sessionStatusMayHaveProcess(status: string): boolean {
  return PROCESS_BEARING_SESSION_STATUSES.has(status);
}

export function markSessionCancelledIfProcessBearing(sessionId: string): boolean {
  const db = getDb();
  const result = db.prepare(`
    UPDATE sessions SET status = 'cancelled', completed_at = datetime('now'), updated_at = datetime('now')
    WHERE id = ? AND status IN ('pending', 'launching', 'running', 'detached', 'released')
  `).run(sessionId);
  if (result.changes > 0) {
    stopSessionRuntimeWatch(sessionId);
    broadcastSessionLifecycle(sessionId);
    return true;
  }
  const row = db.prepare('SELECT status FROM sessions WHERE id = ?').get(sessionId) as { status: string } | undefined;
  return row?.status === 'cancelled';
}

export function broadcastSessionLifecycle(sessionId: string): void {
  const row = getDb().prepare('SELECT project_id FROM sessions WHERE id = ?').get(sessionId) as { project_id: string | null } | undefined;
  if (row) broadcastEphemeral({ type: 'session.lifecycle', session_id: sessionId, project_id: row.project_id ?? undefined });
}

export interface Session {
  private_knowledge_state?: string;
  agent_environment_id?: string | null;
  agent_session_host?: 'terminal' | 'managed' | null;
  can_recover_on_open?: boolean;
  id: string;
  project_id: string | null;
  task: string;
  status: string;
  pid: number | null;
  mode: 'session' | 'terminal' | null;
  created_by_user_id: string | null;
  parent_session_id?: string | null;
  claude_session_id: string | null;
  codex_session_id: string | null;
  cli_type?: string;
  agent_id?:string|null;native_session_id?:string|null;agent?:import('./agents/types.js').AgentDescriptor;
  started_at: string | null;
  completed_at: string | null;
  exit_code: number | null;
  created_at: string;
  updated_at: string;
  terminal_cols: number | null;
  terminal_rows: number | null;
}

const sessionLifecyclePromises = new Map<string, Promise<unknown>>();
const purgingSessionRecords = new Set<string>();
const cancelledSessionLifecycles = new Set<string>();
function runSessionLifecycle<T>(
  sessionId: string,
  operation: () => Promise<T>,
  afterExisting: () => T,
  targetAgentId?: string,
): Promise<T> {
  if (isSessionRecordDeleting(sessionId)) return Promise.resolve(afterExisting());
  const existing = sessionLifecyclePromises.get(sessionId);
  if (existing) return existing.then(afterExisting);

  cancelledSessionLifecycles.delete(sessionId);
  const binding = getDb().prepare('SELECT COALESCE(agent_id,cli_type) AS agent FROM sessions WHERE id=?')
    .get(sessionId) as {agent: string} | undefined;
  const start = () => targetAgentId ? withProgramUse(targetAgentId, operation) : operation();
  const promise = Promise.resolve().then(() => binding ? withProgramUse(binding.agent, start) : start());
  sessionLifecyclePromises.set(sessionId, promise);
  return promise.finally(() => {
    if (sessionLifecyclePromises.get(sessionId) === promise) {
      sessionLifecyclePromises.delete(sessionId);
      cancelledSessionLifecycles.delete(sessionId);

    }
  });
}

export async function waitForSessionLifecycle(sessionId: string): Promise<boolean> {
  const existing = sessionLifecyclePromises.get(sessionId);
  if (existing) {
    try { await existing; } catch { return false; }
  }
  return isSessionActive(sessionId);
}



export function createSession(
  _projectPath: string,
  task: string,
  projectId?: string,
  cliType: string = defaultProjectAgent,
  createdByUserId?: string,
  mode: 'session' = 'session',
  parentSessionId?: string,
  id = nanoid(12),
): Session {
  assertProgramAvailable(cliType || defaultProjectAgent);
  const db = getDb();

  db.prepare(`
    INSERT INTO sessions (id, project_id, task, status, cli_type, created_by_user_id, mode, parent_session_id)
    VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)
  `).run(id, projectId || null, task, cliType || defaultProjectAgent, createdByUserId || null, mode, parentSessionId ?? null);

  return db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Session;
}

async function spawnSessionUnlocked(sessionId: string, projectPath: string, task: string, cliType: string = defaultProjectAgent,initialClientId?:string,prepared?:IdleLaunch,sender?:string | VerifiedExecutionInput): Promise<void> {
  if (isManagedAgentActive(sessionId)) return;
  const adapter=getAgent(cliType);
  const session={...getSession(sessionId)!,cli_type:cliType,agent_id:cliType};
  const actorUserId = typeof sender === 'string' ? sender : sender?.userId;
  const context=sessionAgentContext(session,{projectPath,actorUserId,sharedAccess:!session.created_by_user_id||isAdmin(session.created_by_user_id),
    ...await sessionPlatformTools(session)});
  const canPreserveInitialIdentity=!!initialClientId&&!!adapter.launch.supportsInitialClientId;
  if (initialClientId && task.trim() && adapter.launch.linkInitialInput) {
    const links=await import('./conversation-input-links.js');
    await links.rememberConversationInput(sessionId,{...session,project_path:projectPath},initialClientId,task).catch(()=>{});
  }
  const launch=prepared ? await prepared.activate(context) : await adapter.launch.prepare(context,task,false,canPreserveInitialIdentity?initialClientId:undefined,
    typeof sender === 'object' ? sender : undefined);
  if (cancelledSessionLifecycles.has(sessionId)) {
    if (launch.nativeId) await adapter.lifecycle.discardFresh?.({...context,nativeId:launch.nativeId}).catch(()=>{});
    throw Error('会话启动已取消');
  }
  const boundInitialMessageId=launch.initialMessageId??(canPreserveInitialIdentity?adapter.input.messageId?.(initialClientId):undefined);
  if(initialClientId&&boundInitialMessageId){
    const links=await import('./conversation-input-links.js');
    links.bindInputSourceMessage(sessionId,initialClientId,boundInitialMessageId);
    if(launch.nativeId)links.rememberConversationInputMessage(sessionId,launch.nativeId,initialClientId,boundInitialMessageId);
  }
  if(launch.nativeId)storeAgentNativeId({...context.session,id:sessionId},launch.nativeId);
  if(launch.sessionHost==='managed'||sessionAgentHost(session,adapter)==='managed'){
    if(!launch.nativeId)throw Error('Agent service did not return a native identity');
    saveManagedKnowledgeContext(context, launch.nativeId);
    if (launch.sessionHost) getDb().prepare('UPDATE sessions SET agent_session_host=? WHERE id=?').run(launch.sessionHost,sessionId);
    attachManagedAgent(getSession(sessionId)!);
    insertEvent({session_id:sessionId,project_id:session.project_id??undefined,type:'session_start',data:{task,projectPath,cliType}});
    return;
  }
  throw Error('此会话需要托管引擎');
}

export function spawnSession(sessionId: string, projectPath: string, task: string, cliType: string = defaultProjectAgent,initialClientId?:string,prepared?:IdleLaunch,sender?:string | VerifiedExecutionInput): Promise<void> {
  return runSessionLifecycle(
    sessionId,
    async () => {
      try {
        await spawnSessionUnlocked(sessionId, projectPath, task, cliType,initialClientId,prepared,sender);
      } catch (error) {
        // A lost acknowledgement is not evidence that the first input failed.
        if (!(error instanceof AgentSubmissionError && error.submission==='unknown')) {
          getDb().prepare(`UPDATE sessions SET status='failed',completed_at=datetime('now'),updated_at=datetime('now')
            WHERE id=? AND status IN ('pending','launching')`).run(sessionId);
        }
        throw error;
      }
    },
    () => undefined,
  );
}
export async function killSession(sessionId: string, options?:{preserveLifecycle?:boolean; replacingIdle?:boolean}): Promise<boolean> {
  const session = getSession(sessionId);
  if (!session) return false;
  if(nativeConversationId(session) && (sessionStatusMayHaveProcess(session.status) || isManagedAgentActive(sessionId))) {
    const context=sessionAgentContext(session);
    const interrupt=beginSessionAction(context,'interrupt');
    try {
      const lifecycle = agentForSession(session).lifecycle;
      if (options?.replacingIdle && lifecycle.detachIdleForReplacement)
        await lifecycle.detachIdleForReplacement(context);
      else await lifecycle.interrupt(context);
      interrupt('accepted');
    } catch(error) {
      interrupt('unknown');
      throw error;
    }
  }
  detachManagedAgent(sessionId);
  if (session.pid != null) getDb().prepare("UPDATE sessions SET pid=NULL WHERE id=? AND pid=?").run(sessionId,session.pid);
  if (!options?.preserveLifecycle && (sessionLifecyclePromises.has(sessionId))) {
    cancelledSessionLifecycles.add(sessionId);
  }
  markSessionCancelledIfProcessBearing(sessionId);
  return true;
}

export function getSession(id: string): Session | null {
  const db = getDb();
  const session=db.prepare('SELECT * FROM sessions WHERE id=?').get(id) as Session|undefined;return session?{...session,...presentAgentSession(session)}:null;
}

export function listSessions(status?: string): Session[] {
  const db = getDb();
  if (status) {
    return db.prepare('SELECT * FROM sessions WHERE status = ? ORDER BY created_at DESC').all(status) as Session[];
  }
  // Return ALL active sessions (never drop them) plus the 50 most recent inactive ones
  return db.prepare(`
    SELECT * FROM sessions WHERE status IN ('running', 'pending', 'launching', 'detached', 'released')
    UNION ALL
    SELECT * FROM (
      SELECT * FROM sessions WHERE status NOT IN ('running', 'pending', 'launching', 'detached', 'released')
      ORDER BY created_at DESC LIMIT 50
    )
    ORDER BY created_at DESC
  `).all() as Session[];
}

/** Same list semantics as listSessions, but always applies account ownership
 * before the inactive-history limit. The regular project UI is user-scoped
 * even for administrators; global visibility belongs to /admin/monitor. */
export function listSessionsForUser(userId: string, status?: string, projectId?: string): Session[] {
  const db = getDb();
  if (projectId) {
    if (status) {
      return db.prepare('SELECT * FROM sessions WHERE created_by_user_id = ? AND project_id = ? AND status = ? ORDER BY created_at DESC').all(userId, projectId, status) as Session[];
    }
    return db.prepare('SELECT * FROM sessions WHERE created_by_user_id = ? AND project_id = ? ORDER BY created_at DESC').all(userId, projectId) as Session[];
  }
  if (status) {
    return db.prepare('SELECT * FROM sessions WHERE created_by_user_id = ? AND status = ? ORDER BY created_at DESC').all(userId, status) as Session[];
  }
  return db.prepare(`
    SELECT * FROM sessions
    WHERE created_by_user_id = ? AND status IN ('running', 'pending', 'launching', 'detached', 'released')
    UNION ALL
    SELECT * FROM (
      SELECT * FROM sessions
      WHERE created_by_user_id = ? AND status NOT IN ('running', 'pending', 'launching', 'detached', 'released')
      ORDER BY created_at DESC LIMIT 50
    )
    ORDER BY created_at DESC
  `).all(userId, userId) as Session[];
}

export function isSessionActive(sessionId: string): boolean {
  return isManagedAgentActive(sessionId);
}

export async function cleanupStaleRunningSessions(): Promise<void> {
  const db = getDb();
  for (const descriptor of agentDescriptors()) getAgent(descriptor.id).identity.recover?.();
  const stale = db.prepare(`UPDATE sessions SET status='failed',pid=NULL,completed_at=datetime('now'),updated_at=datetime('now')
    WHERE id=? AND status IN ('pending','launching','running','detached')`);
  for (const session of db.prepare("SELECT * FROM sessions WHERE status IN ('pending','launching','running','detached')").all() as Session[]) {
    let adapter;
    try { adapter=agentForSession(session); } catch { continue; }
    if (sessionAgentHost(session,adapter)!=='managed' || !nativeConversationId(session)) {
      stale.run(session.id);
      continue;
    }
    try { attachManagedAgent(session); } catch { /* Leave the identity available for reconnect. */ }
  }
}

const PENDING_SESSION_TIMEOUT_MS = 90_000; // 90 seconds
let _pendingWatchdogTimer: ReturnType<typeof setInterval> | null = null;

/** Fail pending launches that never returned a native identity. */
export function startPendingSessionWatchdog(): void {
  if (_pendingWatchdogTimer) return;
  _pendingWatchdogTimer = setInterval(() => {
    try {
      const db = getDb();
      const stale = db.prepare(`
        SELECT id FROM sessions
        WHERE status = 'pending'
        AND created_at < datetime('now', '-' || ? || ' seconds')
      `).all(Math.floor(PENDING_SESSION_TIMEOUT_MS / 1000)) as { id: string }[];

      for (const { id } of stale) {
        // Clean up any pending spawn record
        const result = db.prepare(`
          UPDATE sessions SET status = 'failed', exit_code = -1,
            completed_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ? AND status = 'pending'
        `).run(id);
        if (result.changes) broadcastSessionLifecycle(id);
        console.log(`[WATCHDOG] Auto-failed stale pending session ${id}`);
      }
    } catch { /* non-fatal */ }
  }, 30_000); // check every 30s
}

async function resumeCrashedSessionUnlocked(staleSession: Session, projectPath: string, skipCircuitBreaker = false, fresh = false, catalogInjected = false, staged?:import('./agents/types.js').StagedCompaction): Promise<void> {
  const db = getDb();
  const sessionId = staleSession.id;
  if(isManagedAgentActive(sessionId))return;
  const sessionCliType=agentForSession(staleSession).descriptor.id;
  const nativeSessionId=nativeConversationId(staleSession);if(!nativeSessionId)throw Error(`No native conversation id is stored for ${sessionId}`);
  const adapter=agentForSession(staleSession);
  const context=sessionAgentContext(staleSession,{projectPath,sharedAccess:!staleSession.created_by_user_id||isAdmin(staleSession.created_by_user_id),
    // An explicit reload stops the old worker before preparing the new launch.
    // Always reauthorize tool access, even for a thread we just prepared.
    ...await sessionPlatformTools({...staleSession,status:'launching'},!catalogInjected),
    ...(catalogInjected&&staged?.nativeId===nativeSessionId?{verifiedCompaction:true}:{})});
  const launch=await adapter.launch.prepare(context,'',true);
  if (cancelledSessionLifecycles.has(sessionId)) throw Error('会话恢复已取消');
  const task = staleSession.task;

  // Per-session circuit breaker: don't resume sessions that keep crashing.
  // Skipped for user-initiated manual resume (not a crash loop).
  const resumeCount = skipCircuitBreaker ? 0 : (db.prepare(`
    SELECT COUNT(*) as cnt FROM events
    WHERE session_id = ? AND type = 'session_resume'
      AND timestamp > datetime('now', '-5 minutes')
  `).get(sessionId) as { cnt: number })?.cnt || 0;
  if (!skipCircuitBreaker && resumeCount >= MAX_SESSION_RESUMES) {
    console.warn(`  [SESSION CIRCUIT BREAKER] Session ${sessionId} already resumed ${resumeCount} times — marking as failed to prevent crash loop`);
    db.prepare(`
      UPDATE sessions SET status = 'failed', exit_code = -1, completed_at = datetime('now'), updated_at = datetime('now')
      WHERE id = ?
    `).run(sessionId);
    return;
  }

  if(!fresh)console.log(`  Recovering session ${sessionId} (${sessionCliType} conversation ${nativeSessionId})`);

  if (launch.sessionHost==='managed'||sessionAgentHost(staleSession,adapter)==='managed') {
    if (launch.nativeId && launch.nativeId !== nativeSessionId) throw Error('Agent resume changed the native identity');
    saveManagedKnowledgeContext(context, nativeSessionId);
    if (launch.sessionHost) getDb().prepare('UPDATE sessions SET agent_session_host=? WHERE id=?').run(launch.sessionHost,sessionId);
    attachManagedAgent(getSession(sessionId)!);
    insertEvent({ session_id: sessionId, project_id: staleSession.project_id ?? undefined, type: 'session_resume', data: {
      task, projectPath, cliType: sessionCliType, nativeSessionId, via: 'native-resume',
    } });
    return;
  }
  throw Error('恢复会话需要托管引擎');
}

export function resumeCrashedSession(staleSession: Session, projectPath: string, skipCircuitBreaker = false, fresh = false): Promise<void> {
  return runSessionLifecycle(
    staleSession.id,
    () => resumeCrashedSessionUnlocked(staleSession, projectPath, skipCircuitBreaker, fresh),
    () => undefined,
  );
}

/** User-initiated resume of an ended Claude or Codex conversation. */
export async function resumeSessionById(sessionId: string, skipCircuitBreaker = true, automatic = false): Promise<{ ok: boolean; error?: string }> {
  const session = getSession(sessionId);
  if (!session) return { ok: false, error: 'Session not found' };
  if (isSessionRecordDeleting(sessionId)) {
    return {ok:false,error:'会话正在后台删除'};
  }
  if (['running', 'detached', 'pending', 'released'].includes(session.status)) {
    if (automatic && sessionAgentHost(session)==='managed' && isManagedAgentActive(sessionId)) return {ok:true};
    return { ok: false, error: 'Session is still active' };
  }
  const adapter=agentForSession(session);
  if (automatic && !adapter.launch.canRecoverOnOpen?.(session)) return {ok:false,error:'该会话需要手动恢复'};
  if(!adapter.descriptor.capabilities.resume)return {ok:false,error:'此 Agent 不支持恢复会话'};
  const cliType = adapter.descriptor.label;
  if (!nativeConversationId(session)) return { ok: false, error: `No ${cliType} conversation id was captured — this session cannot be resumed` };
  const workspace = sessionWorkspacePath(session);
  if (!workspace) return { ok: false, error: 'Session workspace not found' };

  const recordResume=beginSessionAction(sessionAgentContext(session),'resume');
  try {
    await runSessionLifecycle(sessionId,async()=>{
      const current=getSession(sessionId);
      if (!current || current.status!==session.status || nativeConversationId(current)!==nativeConversationId(session) ||
          current.agent_environment_id!==session.agent_environment_id || isSessionRecordDeleting(sessionId))
        throw Error('会话状态已变化，请重新读取');
      await resumeCrashedSessionUnlocked(current,workspace,skipCircuitBreaker);
    },()=>{
      const current=getSession(sessionId);
      if(automatic && current && nativeConversationId(current)===nativeConversationId(session) &&
          current.agent_environment_id===session.agent_environment_id && isManagedAgentActive(sessionId))return;
      throw Error('会话正在启动或连接，请稍后重试');
    });
    recordResume('completed');
    return { ok: true };
  } catch(error) {
    recordResume('unknown');
    throw error;
  }
}

/** A stop request can race a pending attach/reload. Let its cancellation
 * finish before attempting permanent deletion, while keeping the wait bounded. */
export async function waitForStoppedSessionLifecycle(sessionId:string):Promise<void> {
  const pending=sessionLifecyclePromises.get(sessionId);
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    if(pending)await Promise.race([pending.catch(()=>{}),new Promise<void>(resolve=>{timer=setTimeout(resolve,8000);})]);
  }
  finally{clearTimeout(timer);}
}

type SessionReloadResult={ok:boolean;error?:string;client_version?:string;submission?:'rejected'|'unknown';awaiting_idle?:boolean;warning?:string};
const sessionReloads=new Map<string,Promise<SessionReloadResult>>();
export function canPromoteTerminalConversation(session:Session) {
  return session.mode==='terminal' && !!nativeConversationId(session) && !!agentForSession(session).launch.supportsPlatformTools;
}

function canPromoteForUser(session:Session,userId:string) {
  const agent=agentForSession(session).descriptor.id;
  return session.created_by_user_id===userId && userCanUseToolForProject(userId,session.project_id,'session',agent) &&
    userCanUseSessionTool(userId,session.id,agent,'session','write');
}

export function reloadAgentSessionById(sessionId:string,options:{idleOnly?:boolean;promoteForUser?:string}={}):Promise<SessionReloadResult> {
  const pending=sessionReloads.get(sessionId);if(pending)return pending;
  if(sessionLifecyclePromises.has(sessionId))return Promise.resolve({ok:false,error:'会话正在启动或连接，请稍后重载'});
  const original=getSession(sessionId);
  const promote=!!original&&!!options.promoteForUser&&canPromoteTerminalConversation(original);
  if(promote){
    if(!canPromoteForUser(original,options.promoteForUser!))return Promise.resolve({ok:false,error:'当前用户没有将此终端切换为对话的权限'});
    const adapter=agentForSession(original);
    const convert=adapter.lifecycle.promoteTerminalConversation;
    if(convert){
      const context=sessionAgentContext(original);
      const operation=(async()=>{
        try{
          const runtime=await adapter.runtime.read(context);
          if(!canReplaceAgentConversation(runtime)||await adapter.input.hasQueuedFollowUp?.(context))
            return {ok:false,error:'等待当前任务结束后切换为对话',awaiting_idle:true};
          const current=getSession(sessionId);
          if(!current||current.mode!==original.mode||nativeConversationId(current)!==context.nativeId||
             current.agent_environment_id!==original.agent_environment_id||!canPromoteForUser(current,options.promoteForUser!))
            return {ok:false,error:'会话已变化，请重新读取'};
          const result=await convert(context);
          if(result.ok)insertEvent({session_id:sessionId,type:'session_reload',data:{
            nativeSessionId:nativeConversationId(getSession(sessionId)!),conversationPromoted:true,
          }});
          return result;
        }catch(error){return {ok:false,error:error instanceof Error?error.message:'无法把旧标签切换为对话'};}
      })();
      sessionReloads.set(sessionId,operation);
      return operation.finally(()=>{if(sessionReloads.get(sessionId)===operation)sessionReloads.delete(sessionId);});
    }
  }
  const operation=runSessionLifecycle<SessionReloadResult>(sessionId,async()=>{
    const session=getSession(sessionId);
    if(!session||!nativeConversationId(session)||!agentForSession(session).descriptor.capabilities.reload)return {ok:false,error:'此 agent 没有可重载的原生会话'};
    const adapter=agentForSession(session),context=sessionAgentContext(session,{sharedAccess:!session.created_by_user_id||isAdmin(session.created_by_user_id)});
    const project=context.projectPath ? {path:context.projectPath} : undefined;
    if(!project?.path)return {ok:false,error:'找不到会话项目目录，原会话已保留'};
    const recordReload=beginSessionAction(context,'reload');
    try {
      const version=await adapter.lifecycle.preflight(context);
      if(cancelledSessionLifecycles.has(sessionId))throw Error('重载已取消');
      if(promote && !canReplaceAgentConversation(await adapter.runtime.read(context)))return {ok:false,error:'等待当前任务结束后切换为对话',awaiting_idle:true};
      if(!promote&&options.idleOnly&&(await adapter.runtime.read(context)).state!=='idle'){recordReload('failed');return {ok:false,error:'会话仍在执行或等待交互，已保留当前任务，请完成后再接入实时输出'};}
      await captureTabConversationMemory(context);
      if(cancelledSessionLifecycles.has(sessionId))throw Error('重载已取消');

      await killSession(sessionId,{preserveLifecycle:true});
      if(cancelledSessionLifecycles.has(sessionId)||!getSession(sessionId))throw Error('重载已取消');
      if(promote){
        if(!canPromoteForUser(session,options.promoteForUser!))throw Error('会话权限已变化');
        getDb().prepare("UPDATE sessions SET mode='session',agent_session_host='managed',status='launching',task=CASE WHEN task='Terminal' THEN '' ELSE task END WHERE id=?").run(sessionId);
      }
      try{await resumeCrashedSessionUnlocked(getSession(sessionId)!,project.path,true);}
      catch(error){
        if(promote)getDb().prepare("UPDATE sessions SET mode=?,agent_session_host=?,status=?,task=? WHERE id=? AND status='launching'")
          .run(session.mode,session.agent_session_host??null,session.status==='running'?'failed':session.status,session.task,sessionId);
        throw error;
      }
      insertEvent({session_id:sessionId,type:'session_reload',data:{nativeSessionId:nativeConversationId(session),clientVersion:version}});
      recordReload('completed');
      return {ok:true,...version?{client_version:version}:{}};
    }catch(error){recordReload('unknown');return {ok:false,error:error instanceof Error?error.message:'重载失败，历史已保留，请重试'};}
  },()=>({ok:false,error:'会话正在启动或连接，请稍后重载'}));
  sessionReloads.set(sessionId,operation);
  return operation.finally(()=>{if(sessionReloads.get(sessionId)===operation)sessionReloads.delete(sessionId);});
}

/** Explicit operations on this tab only; share the existing lifecycle lock. */
export function compactSessionConversation(sessionId:string,expectedNativeId?:string,beforeSend=false):Promise<SessionReloadResult> {
  if(sessionLifecyclePromises.has(sessionId))return Promise.resolve({ok:false,error:'此 agent 正在处理其他会话操作，请稍后重试'});
  return runSessionLifecycle(sessionId,async()=>{
    const session=getSession(sessionId);
    if(!session||!nativeConversationId(session))return {ok:false,error:'请先连接原生会话'};
    if(expectedNativeId&&nativeConversationId(session)!==expectedNativeId)return {ok:false,error:'原生会话已变化，请重新检查后再压缩',submission:'rejected'};
    const adapter=agentForSession(session),context=sessionAgentContext(session,{sharedAccess:!session.created_by_user_id||isAdmin(session.created_by_user_id)});
    let clearGuard:(()=>void)|undefined;
    const recordCompact=beginSessionAction(context,'compact');
    try {
      await captureTabConversationMemory(context);
      if(cancelledSessionLifecycles.has(sessionId))throw Error('压缩已取消');
      if(beforeSend)clearGuard=expectCompactionInput(sessionId,context.nativeId!);
      await adapter.lifecycle.compact(context);
      recordCompact('accepted');return {ok:true};
    }
    catch(error){const submission=(error as {submission?:'rejected'|'unknown'})?.submission||'rejected';if(submission!=='unknown')clearGuard?.();recordCompact(submission==='unknown'?'unknown':'failed');return {ok:false,error:error instanceof Error?error.message:'压缩请求失败',submission};}
  },()=>({ok:false,error:'此 agent 正在处理其他会话操作，请稍后重试'}));
}

export function newSessionConversation(
  sessionId:string,
  preference?:import('./agents/types.js').ModelPreference,
  replacement?:{
    environmentId?:string;
    copiesHistory?:boolean;
    promoteToConversation?:boolean;
    prepare:(context:import('./agents/types.js').AgentContext)=>Promise<string>;
  },
  expectedNativeId?:string,
  targetEnvironmentId?:string,
  options?:{
    compaction?:import('./agents/events.js').AgentCompaction;
    automated?:boolean;
    verifySource?:()=>Promise<void>;
    deferArchive?:boolean;
    brief?:boolean;
    preparationMs?:number;
    autoHandoffUserId?:string;
    transfer?: EngineTransfer;
    move?: ProjectMove;
  },
):Promise<SessionReloadResult&{
  history_id?:string;
  handoffFailure?:AgentAccountHandoffError['reason'];
  previous_conversation_deletion?:'pending'|'failed';
  account_handoff?:{native_id:string;environment_id:string};
}> {
  if(sessionLifecyclePromises.has(sessionId))return Promise.resolve({ok:false,error:'此 agent 正在处理其他会话操作，请稍后重试'});
  return runSessionLifecycle(sessionId,async()=>{
    const started = performance.now();
    const session=getSession(sessionId);
    if(!session||!nativeConversationId(session))return {ok:false,error:'请先连接原生会话'};
    if(session.private_knowledge_state==='isolated')return {ok:false,error:'共享对话仅支持在当前会话中继续'};
    if(expectedNativeId&&nativeConversationId(session)!==expectedNativeId)return {ok:false,error:'原生会话已变化，请重新检查后再新开'};
    const adapter=agentForSession(session),context=sessionAgentContext(session,{sharedAccess:!session.created_by_user_id||isAdmin(session.created_by_user_id)});
    const sourceEnvironment=session.agent_environment_id||'native';
    const compaction=options?.compaction;
    if(compaction&&(!expectedNativeId||!adapter.lifecycle.prepareCompacted||compaction.status!=='completed'||
       preference||replacement||targetEnvironmentId!==undefined||options?.transfer||options?.move||options?.autoHandoffUserId))
      return {ok:false,error:'无法确认压缩来源，已保留原会话'};
    const canRotate=(current:Session)=>{
      const owner=session.created_by_user_id;
      return !!owner&&current.mode==='session'&&sessionAgentHost(current)==='managed'&&
        current.private_knowledge_state!=='isolated'&&canHandoffSessionAccount(current,owner)&&
        userCanUseSessionTool(owner,current.id,adapter.descriptor.id,'session','write');
    };
    if(compaction&&!canRotate(session))return {ok:false,error:'无权切换压缩后的会话'};
    const transfer = options?.transfer;
    const move = options?.move;
    if (transfer && (!preference || expectedNativeId !== transfer.expected_native_id))
      return {ok:false,error:'缺少目标模型或来源会话信息'};
    const target = transfer ? getAgent(transfer.agent_id) : adapter;
    const targetSession = transfer ? transferDestination(session,transfer) : undefined;
    let imported = '';
    const checkTransfer = () => {
      if (!transfer) return;
      const current = checkSource();
      if (!session.created_by_user_id || adapter.descriptor.id !== transfer.expected_agent_id ||
          !canTransferTo(current, session.created_by_user_id, transfer)) throw Error('会话或目标 Engine 权限已变化');
    };
    let environmentChange=targetEnvironmentId!==undefined && targetEnvironmentId!==sourceEnvironment;
    const checkTarget=(id=targetEnvironmentId)=>{
      if(!id||!session.created_by_user_id)throw Error('无法确认目标账号权限');
      assertEnvironmentUse(adapter.descriptor.id,id,session.created_by_user_id);
      if(!canControlEnvironment(id,session.created_by_user_id,adapter.descriptor.id))throw Error('无权控制目标账号');
    };
    const checkSource=()=>{
      const current=getSession(sessionId);
      if(!current||nativeConversationId(current)!==context.nativeId||
        current.agent_id!==session.agent_id||current.project_id!==session.project_id||
        current.mode!==session.mode||(current.agent_environment_id||'native')!==sourceEnvironment)
        throw Error(expectedNativeId?'原会话已变化，未发送简要历史':'原会话已变化，请重新打开后重试');
      if(compaction&&!canRotate(current))throw Error('会话权限已变化');
      if(replacement?.promoteToConversation&&(!current.created_by_user_id||current.created_by_user_id!==session.created_by_user_id||
        !canPromoteForUser(current,current.created_by_user_id)))throw Error('会话权限已变化');
      return current;
    };
    if(environmentChange){
      if(!expectedNativeId||!adapter.lifecycle.prepareFreshInEnvironment)return {ok:false,error:'此 Agent 不支持在目标账号创建独立会话'};
      try{checkTarget();}catch(error){return {ok:false,error:error instanceof Error?error.message:'目标账号不可用'};}
    }
    const checkFollowUps = options?.automated || transfer || move || compaction;
    const stateContext={...context,executionOnly:true};
    const sourceIdle=async()=>{
      const runtime=await adapter.runtime.read(stateContext);
      return compaction ? runtime?.state==='idle' : canReplaceAgentConversation(runtime);
    };
    const sourceReadyForSwitch=async()=>await sourceIdle() &&
      (!checkFollowUps || !await adapter.input.hasQueuedFollowUp?.(context));
    const busyMessage='原会话尚未结束，请等待当前任务完成后再新开';
    if(expectedNativeId&&!compaction){
      try{
        if(!await sourceReadyForSwitch())return {ok:false,error:busyMessage};
      }catch{return {ok:false,error:'无法确认原会话状态，请稍后再试'};}
    }
    const project=context.projectPath ? {path:context.projectPath} : undefined;
    if(!project?.path)return {ok:false,error:'找不到项目目录，原会话已保留'};
    if(!transfer&&!move&&!replacement&&!environmentChange)adapter.lifecycle.probeFresh?.(context);
    const recordNew=compaction?undefined:beginSessionAction(context,replacement?'environment':'new');
    let fresh:string|undefined,history:string|undefined,activated=false,stopped=false,restoreFresh:(()=>void)|undefined;
    let memoryUnavailable = false, usageIncomplete = false;
    // A terminal promotion can still use the original thread as its native fork base.
    const keepSource = !!replacement?.promoteToConversation;
    const archiveInBackground = !replacement?.copiesHistory && !!(compaction || replacement || transfer || options?.deferArchive);
    const compactionScope=compaction?new AbortController():undefined;
    let checkpoint:import('./agents/types.js').StagedCompaction|undefined;
    let queued = false;
    let archiveTransferred = false;
    const binding=(id:string)=>adapter.lifecycle.bind(context,id);
    let checkHandoffAccess:(()=>void)|undefined;
    let accountHandoff:{native_id:string;environment_id:string}|undefined;
    try {
      checkTransfer();
      if (move) {
        checkProjectMove(checkSource(),move);
        imported = await prepareEngineHistory(context,'brief');
        checkProjectMove(checkSource(),move);
      }
      const movingSession = move && {...session,project_id:move.target,status:'launching' as const};
      const destination = movingSession ? sessionAgentContext(movingSession,{sharedAccess:true,projectMoveBrief:imported,sourceProjectPath:project.path})
        : targetSession ? sessionAgentContext(targetSession, {sharedAccess:true}) : context;
      restoreFresh=target.lifecycle.freshRollback?.(destination);
      const promote=replacement?.promoteToConversation===true;
      const preparingSession=replacement?.copiesHistory&&!sessionStatusMayHaveProcess(session.status)
        ?{...session,status:'launching'}:session;
      const launchSession=movingSession ?? targetSession ?? (promote?{...preparingSession,mode:'session' as const}:preparingSession);
      const checking=performance.now();
      const [engineReady,{platformTools,toolsReady},stageCompacted]=await Promise.all([
        target.lifecycle.preflight(destination).then(()=>performance.now()),
        sessionPlatformTools(launchSession).then(platformTools=>({platformTools,toolsReady:performance.now()})),
        compaction?adapter.lifecycle.prepareCompacted!(destination,compaction,compactionScope!.signal):undefined,
        compaction?sourceReadyForSwitch().then(idle=>{if(!idle)throw Error(busyMessage);}):undefined,
      ]);
      if((promote||move)&&!platformTools.platformToolEnvironment)throw Error('无法配置平台身份，原会话已保留');
      const launchContext={...destination,session:launchSession,projectPath:move?.path ?? project.path,...platformTools};
      // Codex connects to MCP during the fork, before the new binding is active.
      const setLaunchStatus=preparingSession!==session&&platformTools.platformToolEnvironment
        ?getDb().prepare(`UPDATE sessions SET status=? WHERE id=? AND status=?
          AND COALESCE(native_session_id,codex_session_id,claude_session_id)=?`):undefined;
      if(setLaunchStatus&&setLaunchStatus.run('launching',sessionId,session.status,context.nativeId).changes!==1)
        throw Error('agent 状态已变化，切换尚未执行');
      const launchReady=performance.now();
      let historyMs=0,targetStartMs=0;
      let prepared:string;
      try{
        if(preference&&!replacement&&!environmentChange&&!transfer){
          if(!(adapter.lifecycle.supportsFreshModel ?? (await adapter.controls.read(context)).supports_fresh_model))throw Error('此 Agent 尚不支持为新会话指定模型');
          preference=options?.autoHandoffUserId&&targetEnvironmentId===undefined
            ?await adapter.controls.validate(context,preference,{forFresh:true})
            :await adapter.controls.validate(context,preference);
        }
        if(compaction){
          checkSource();
          checkpoint=await stageCompacted!(launchContext);
          prepared=checkpoint.nativeId;
        } else if (transfer && preference) {
          imported = await prepareEngineHistory(context, transfer.mode);
          historyMs=Math.round(performance.now()-launchReady);
          checkSource();
          checkTransfer();
          const launching=performance.now();
          const plan = await target.launch.prepare({...launchContext, engineTransfer:{sourceNativeId:transfer.expected_native_id,preference, history:imported}}, '', false);
          targetStartMs=Math.round(performance.now()-launching);
          if (!plan.nativeId || (plan.sessionHost ?? target.descriptor.sessionHost) !== 'managed') throw Error('目标 Engine 未就绪');
          prepared = plan.nativeId;
        } else if (movingSession) {
          prepared=await withPreparingConversation(movingSession,()=>adapter.lifecycle.prepareFresh(launchContext,preference));
        } else prepared=replacement?await (promote?withPreparingConversation(session,()=>replacement.prepare(launchContext)):replacement.prepare(launchContext)):environmentChange
          ?await adapter.lifecycle.prepareFreshInEnvironment!(launchContext,targetEnvironmentId!,preference)
          :await adapter.lifecycle.prepareFresh(launchContext,preference);
      }catch(error){
        const actor=options?.autoHandoffUserId,prepare=adapter.lifecycle.prepareFreshInEnvironment;
        if(replacement||targetEnvironmentId!==undefined||!actor||!prepare||!(error instanceof AgentAccountHandoffError)||
          !adapter.quota.handoffReason?.(context,error)||!canHandoffSessionAccount(checkSource(),actor))throw error;
        const checkAccess=()=>{
          if(cancelledSessionLifecycles.has(sessionId))throw Error('新开已取消');
          if(!canHandoffSessionAccount(checkSource(),actor))throw Error('会话权限已变化');
        };
        const verifySource=async()=>{
          checkAccess();
          await options?.verifySource?.();
          checkAccess();
        };
        const handoffContext={...launchContext,actorUserId:actor};
        const visited=new Set([sourceEnvironment]);
        const next=await trySessionHandoffTargets(handoffContext,sessionHandoffTargets(handoffContext,visited),visited,verifySource,
          async(target,stillEligible)=>{
            try{
              checkTarget(target.id);
              const id=await prepare(handoffContext,target.id,preference);
              return {id,target,stillEligible};
            }catch(error){
              if(error instanceof AgentSubmissionError&&error.submission==='unknown')throw error;
            }
          });
        if(!next)throw Error(error.reason==='model_unsupported'
          ?'当前账号无法使用所选模型，未找到能用该模型开启会话的备用订阅账号'
          :'当前账号额度已用尽，备用订阅账号均未能开启会话');
        targetEnvironmentId=next.target.id;
        environmentChange=true;
        prepared=next.id;
        checkHandoffAccess=()=>{
          checkAccess();
          checkTarget();
          if(!next.stillEligible())throw Error('备用账号权限已变化');
        };
      }finally{
        setLaunchStatus?.run(session.status,sessionId,'launching',context.nativeId);
      }
      const nativeReady=performance.now();
      const existingIdentity=getDb().prepare(`SELECT 1 FROM sessions WHERE COALESCE(agent_id,cli_type)=?
        AND COALESCE(native_session_id,codex_session_id,claude_session_id)=? LIMIT 1`).get(target.descriptor.id,prepared);
      if(!prepared||prepared===context.nativeId||existingIdentity)throw Error('新会话未返回独立的原生标识');
      fresh=prepared;
      if(environmentChange)checkTarget();
      checkSource();
      if(expectedNativeId){
        const [idle]=await Promise.all([sourceReadyForSwitch(),checkpoint?.verifySource()]);
        if(!idle)
          throw Error('准备期间原会话开始运行，未发送简要历史');
        checkSource();
      }
      await options?.verifySource?.();
      checkTransfer();
      // Inline histories lose the native journal after cleanup. Preserve the
      // last context reading even if background archiving has not finished.
      const reading = !adapter.statistics.facts && !replacement?.copiesHistory
        ? await adapter.telemetry.read(context).catch(() => null) : null;
      const before = reading?.usage;
      checkHandoffAccess?.();
      checkSource();
      if(cancelledSessionLifecycles.has(sessionId))throw Error('新开已取消');
      const sourceReady=performance.now();
      history=snapshotConversation(sessionId);
      const snapshotReady=performance.now();
      // This row is the rollback source until the replacement is ready.
      sessionLifecyclePromises.set(history,sessionLifecyclePromises.get(sessionId)!);

      if(compaction){
        // Detach our idle lease only. Never interrupt work racing the cutover.
        detachManagedAgent(sessionId);
        markSessionCancelledIfProcessBearing(sessionId);
      }else await killSession(sessionId,{preserveLifecycle:true,replacingIdle:!!archiveInBackground && !!expectedNativeId});
      stopped=true;
      const sourceStopped=performance.now();
      if(cancelledSessionLifecycles.has(sessionId))throw Error('新开已取消');
      checkSource();
      if (!replacement?.copiesHistory && !archiveInBackground) memoryUnavailable = await captureTabConversationMemory(context) === 'unavailable';
      if (move && memoryUnavailable) throw Error('无法归档原会话，已取消移动');
      if (keepSource || options?.automated) {
        await flushSessionFactsBeforeDelete(context).catch(() => { usageIncomplete = true; });
      }
      if(cancelledSessionLifecycles.has(sessionId))throw Error('新开已取消');
      checkSource();
      checkHandoffAccess?.();
      if(environmentChange)checkTarget();
      checkTransfer();
      if (move) checkProjectMove(checkSource(),move);
      getDb().transaction(()=>{
        activateFreshConversation(sessionId,history!,fresh!,targetSession);
        if (move) {
          getDb().prepare("UPDATE sessions SET project_id=?,created_at=?,status='launching' WHERE id=?")
            .run(move.target,session.created_at,sessionId);
          saveEngineHistory(sessionId,fresh!,imported,move.sourceLabel,'brief');
        }
        if (targetSession && transfer) {
          getDb().prepare(`UPDATE sessions SET agent_environment_id=?, agent_session_host='managed', task=?, created_at=?, status='launching' WHERE id=?`)
            .run(targetSession.agent_environment_id,session.task,session.created_at,sessionId);
          saveEngineHistory(sessionId,fresh!,imported,adapter.descriptor.label,transfer.mode);
        }
        if(environmentChange)getDb().prepare('UPDATE sessions SET agent_environment_id=? WHERE id=?').run(targetEnvironmentId==='native'?null:targetEnvironmentId,sessionId);
        if(!transfer && (options?.automated||promote||move||compaction)){
          if(compaction)getDb().prepare('UPDATE sessions SET created_at=? WHERE id=?').run(session.created_at,sessionId);
          getDb().prepare('UPDATE sessions SET task=? WHERE id=?').run(session.task,sessionId);
          getDb().prepare(`INSERT OR IGNORE INTO user_ui_state(user_id,key,value,updated_at)
            SELECT user_id,?,value,updated_at FROM user_ui_state WHERE key=?`).run(`session-control:${sessionId}`,`session-control:${history}`);
        }
        if(replacement){
          if(replacement.environmentId)getDb().prepare('UPDATE sessions SET agent_environment_id=?,task=?,created_at=? WHERE id=?').run(replacement.environmentId,session.task,session.created_at,sessionId);
          else getDb().prepare('UPDATE sessions SET agent_environment_id=NULL,task=?,created_at=? WHERE id=?').run(session.task,session.created_at,sessionId);
          if(replacement.copiesHistory)getDb().prepare("UPDATE sessions SET status='launching' WHERE id=?").run(sessionId);
          if(promote)getDb().prepare("UPDATE sessions SET mode='session',agent_session_host='managed',task=CASE WHEN task='Terminal' THEN '' ELSE task END WHERE id=?").run(sessionId);
          getDb().prepare('INSERT OR IGNORE INTO conversation_attachments(session_id,client_id,input_key,input_text,attachments) SELECT ?,client_id,input_key,input_text,attachments FROM conversation_attachments WHERE session_id=?').run(sessionId,history);
          getDb().prepare('INSERT OR IGNORE INTO conversation_batches(session_id,client_id,parts,message_id) SELECT ?,client_id,parts,message_id FROM conversation_batches WHERE session_id=?').run(sessionId,history);
          getDb().prepare('INSERT OR IGNORE INTO conversation_input_sources(session_id,client_id,kind,label,message_id) SELECT ?,client_id,kind,label,message_id FROM conversation_input_sources WHERE session_id=?').run(sessionId,history);
          getDb().prepare('UPDATE conversation_input_links SET native_id=? WHERE session_id=?').run(fresh,sessionId);
        }
      })();activated=true;
      const identityStored=performance.now();
      if (targetSession || move) await target.lifecycle.bind(destination, fresh);
      else await binding(fresh);
      const bound=performance.now();
      // Only the same project and account can reuse the catalog injected by
      // prepareFresh. Directory-based agents need their launch instructions.
      const catalogInjected=!!session.project_id && !move && !transfer && !replacement && !environmentChange &&
        target.launch.platformSkillDiscovery==='catalog' && !!platformTools.platformSkillInstructions;
      await resumeCrashedSessionUnlocked(getSession(sessionId)!,move?.path ?? project.path,true,true,catalogInjected,checkpoint);
      if(checkpoint){
        await checkpoint.verifySource();
        if(cancelledSessionLifecycles.has(sessionId))throw Error('压缩后切换已取消');
      }
      const current=getSession(sessionId);
      if(!current||nativeConversationId(current)!==fresh||!isSessionActive(sessionId))throw Error('新会话尚未就绪');
      if (move) {
        checkProjectMove(current,move,true);
      }
      if (transfer) {
        sessionAccessChanged(sessionId);
        broadcastEphemeral({type:'session.environment', session_id:sessionId, project_id:session.project_id??undefined});
      }
      if(replacement?.copiesHistory) {
        await transferTabConversationMemory(context,fresh,replacement.environmentId??'native');
        archiveTransferred = true;
      }
      const active=performance.now();
      if(compaction&&(!canRotate(current)||current.project_id!==session.project_id||
         agentForSession(current)!==adapter||(current.agent_environment_id||'native')!==sourceEnvironment))
        throw Error('会话权限或绑定已变化');
      const kind=compaction?'compact':options?.brief || transfer?.mode === 'brief' ? 'brief' : 'new';
      // Commit the boundary, switch receipt and both statistics facts together.
      // No observer may see a success that could still roll back.
      const afterCommit:Array<()=>void>=[];
      const {finished,eventStored}=getDb().transaction(()=>{
        if (!replacement?.copiesHistory && transfer?.mode !== 'full')
          finishTabConversation(context,kind,compaction ? compaction.duration_ms??undefined : Math.round(active-started)+(options?.preparationMs??0),
            before ? {before_tokens:before.last.total_tokens ?? undefined, before_window:before.window ?? undefined} : undefined);
        retainTrace(context,replacement?.copiesHistory?'environment':transfer?.mode==='full'?'engine':kind,agentForSession(current).descriptor.id);
        const finished=performance.now();
        insertEvent({session_id:sessionId,type:'conversation_new',data:{previousSessionId:history,nativeSessionId:fresh}},undefined,afterCommit);
        recordNew?.('completed',{related_native_id:fresh},afterCommit);
        const eventStored=performance.now();
        recordSessionBinding(current,fresh!,context.nativeId,afterCommit);
        if (replacement) {
          const recordEnvironment = beginSessionAction(sessionAgentContext(current),'environment',{related_native_id:context.nativeId??undefined});
          recordEnvironment('completed',{},afterCommit);
        }
        if (checkHandoffAccess) {
          accountHandoff={native_id:fresh!,environment_id:targetEnvironmentId!};
          afterCommit.push(() => broadcastEphemeral({type:'session.environment',session_id:sessionId,project_id:session.project_id??undefined}));
        }
        if (move) {
          finishProjectMove(sessionId,move,afterCommit);
          afterCommit.push(
            () => sessionAccessChanged(sessionId),
            () => broadcastEphemeral({type:'session.environment',session_id:sessionId,project_id:move.target}),
          );
        }
        if (!keepSource) {
          if (!replacement) getDb().prepare('DELETE FROM conversation_input_links WHERE session_id=? AND native_id=?')
            .run(sessionId,context.nativeId);
          // Commit the cleanup intent with the switch. A retry must still archive an unreadable source.
          queued = enqueueSessionRecordDeletion(history!, archiveInBackground || memoryUnavailable ? sessionId : undefined);
          if(compaction&&!queued)throw Error('无法安排压缩前会话清理，已取消切换');
        }
        return {finished,eventStored};
      })();
      const committed=performance.now();
      for(const publish of afterCommit){
        try{publish();}catch{console.warn('Conversation switch observer failed after commit');}
      }
      const recorded=performance.now();
      if (archiveInBackground && recorded-started>10) {
        // One aggregate per slow switch. Do not log identities, payloads or paths.
        console.info('[Conversation switch]',{
          kind, preparationMs:options?.preparationMs??0, preflightMs:Math.round(launchReady-started),
          setupMs:Math.round(checking-started),engineCheckMs:Math.round(engineReady-checking),
          toolsMs:Math.round(toolsReady-checking),
          historyMs,targetStartMs,nativeMs:Math.round(nativeReady-launchReady), recheckMs:Math.round(sourceReady-nativeReady),
          bindingMs:Math.round(bound-sourceReady),
          snapshotMs:Math.round(snapshotReady-sourceReady),stopMs:Math.round(sourceStopped-snapshotReady),
          dbMs:Math.round(identityStored-sourceStopped),fileMs:Math.round(bound-identityStored),
          activationMs:Math.round(active-bound),
          boundaryMs:Math.round(finished-active), serverMs:Math.round(finished-started),
          eventMs:Math.round(eventStored-finished),statisticsMs:Math.round(committed-eventStored),
          publishMs:Math.round(recorded-committed),
          throughStatisticsMs:Math.round(recorded-started),
        });
      }
    } catch(error) {
      recordNew?.('unknown');
      try{restoreFresh?.();}catch{/* Preserve the original failure. */}
      if(history){
        if(activated){
          try {
            await killSession(sessionId,{preserveLifecycle:true});
          } catch {
            return {ok:false,error:'新会话启动失败，旧会话已保留在项目会话记录中，请从历史恢复。'};
          }
          const targetBinding=getSession(sessionId);
          restoreConversationSnapshot(sessionId,history);
          if (archiveTransferred && targetBinding && context.nativeId) {
            await transferTabConversationMemory(sessionAgentContext(targetBinding),context.nativeId,sourceEnvironment);
          }
          await binding(nativeConversationId(session)!);
        } else {
          // Nothing moved before activation. Only remove the duplicate platform row.
          const original = getSession(sessionId);
          if (original && nativeConversationId(original) === context.nativeId)
            getDb().prepare('DELETE FROM sessions WHERE id=?').run(history);
        }
        if(stopped&&!cancelledSessionLifecycles.has(sessionId))await resumeCrashedSessionUnlocked(getSession(sessionId)!,project.path,true).catch(()=>{});
      }
      if(fresh){
        const failed = move ? sessionAgentContext({...session,project_id:move.target,native_session_id:fresh}) : targetSession ? sessionAgentContext({...targetSession,native_session_id:fresh}) : {...context,nativeId:fresh};
        const discard = (environmentChange||expectedNativeId) && target.lifecycle.discardFresh || target.lifecycle.release;
        if(checkpoint){
          await checkpoint.discard().catch(()=>{
            console.warn('[Conversation switch] staged context cleanup unconfirmed');
          });
        }else await discard(failed).catch(()=>{});
      }
      return {ok:false,error:error instanceof Error?error.message:'新开失败，原会话历史已保留',
        ...(options?.automated && error instanceof AgentAccountHandoffError ? {handoffFailure:error.reason} : {}),
        ...(error instanceof AgentSubmissionError&&error.submission==='unknown'?{submission:'unknown' as const}:{})};
    } finally {
      compactionScope?.abort();
      if(history){
        sessionLifecyclePromises.delete(history);
        cancelledSessionLifecycles.delete(history);

      }
    }

    // Refill only after a committed replacement (including account transfers).
    // A failed optimization must never change the result of the switch.
    if(target.lifecycle.warmFresh){
      const next=getSession(sessionId);
      if(next&&nativeConversationId(next)===fresh)
        void target.lifecycle.warmFresh(sessionAgentContext(next,{actorUserId:next.created_by_user_id??undefined}),'switch').catch(()=>{});
    }
    const handoffReceipt=accountHandoff?{account_handoff:accountHandoff}:{};
    if(keepSource){
      const warnings:string[]=[];
      if (usageIncomplete) warnings.push('旧会话的区间用量尚未完整保存，原始历史已保留。');
      try{await adapter.lifecycle.release(context);}catch{warnings.push('新会话已打开，旧会话资源回收未确认，请在历史中检查。');}
      return {ok:true,history_id:history,...handoffReceipt,...warnings.length?{warning:warnings.join(' ')}:{}};
    }
    if(queued)return {ok:true,previous_conversation_deletion:'pending',history_id:history,...handoffReceipt};
    return {ok:true,previous_conversation_deletion:'failed',history_id:history,...handoffReceipt,
      warning:'新会话已打开，未能安排旧会话删除，请在项目会话记录中重试。'};
  },()=>({ok:false,error:'此 agent 正在处理其他会话操作，请稍后重试'}), options?.transfer?.agent_id);
}

/** Reattach a managed binding without resuming an ended conversation. */
export async function recoverSessionOnAttach(sessionId:string):Promise<boolean>{
  if(isSessionRecordDeleting(sessionId))return false;
  const session=getSession(sessionId);
  if(!session||!['running','detached'].includes(session.status)||!nativeConversationId(session)||sessionAgentHost(session)!=='managed')return false;
  if(!isManagedAgentActive(sessionId))attachManagedAgent(session);
  return true;
}

/** Import an existing native conversation as a platform session. No prompt is submitted. */
export async function resumeAgentConversation(projectPath:string,projectId:string|null,agentId:string,nativeId:string,task:string,createdByUserId?:string):Promise<Session>{
 const adapter=getAgent(agentId);if(!adapter.descriptor.capabilities.resume)throw Error('Agent does not support resume');
 const context={session:{agent_id:agentId,cli_type:agentId},nativeId,projectPath};await withProgramUse(agentId, () => adapter.lifecycle.preflight(context));
 assertProgramAvailable(agentId);
 const db=getDb(),id=nanoid(12);
 const privateSource = db.prepare(`
   SELECT created_by_user_id,private_knowledge_state FROM sessions WHERE project_id IS ? AND private_knowledge_state IN ('used','isolated')
     AND COALESCE(agent_id,cli_type)=? AND COALESCE(native_session_id,claude_session_id,codex_session_id)=?
   ORDER BY private_knowledge_state='isolated' DESC LIMIT 1
 `).get(projectId || null, agentId, nativeId) as { created_by_user_id: string | null; private_knowledge_state:string } | undefined;
 if (privateSource && (privateSource.private_knowledge_state==='isolated' || privateSource.created_by_user_id !== createdByUserId)) throw Error('Conversation not found');
 db.prepare(`INSERT INTO sessions(id,project_id,task,status,cli_type,native_session_id,created_by_user_id,private_knowledge_state)
   VALUES(?,?,?,'completed',?,?,?,?)`).run(id,projectId||null,task||'Resumed session',agentId,nativeId,createdByUserId||null,privateSource ? 'used' : 'available');
 const session=getSession(id)!;storeAgentNativeId(session,nativeId);
 try{await resumeCrashedSession(session,projectPath,true);}catch(error){db.prepare("UPDATE sessions SET status='failed' WHERE id=?").run(id);throw error;}
 return getSession(id)!;
}
export function isSessionRecordDeleting(sessionId: string): boolean {
  const deletion = sessionRecordDeletion(sessionId);
  return purgingSessionRecords.has(sessionId) || deletion?.state === 'pending' || !!deletion?.close_tab;
}

export function canQueueSessionRecordDeletion(sessionId: string): boolean {
  const session = getSession(sessionId);
  return !!session && !sessionStatusMayHaveProcess(session.status) && !isManagedAgentActive(sessionId)
    && !sessionLifecyclePromises.has(sessionId) && !purgingSessionRecords.has(sessionId);
}

/**
 * Permanently delete an ended session and its adapter-owned history. Durable
 * source cleanup runs before removing the visible record, which allows retries.
 */
export async function purgeSessionRecord(sessionId: string, options?: {background:boolean;closeTab?:boolean}): Promise<DeletionResult> {
  const db = getDb();
  const session = getSession(sessionId);
  if (!session) return { ok: false, error: 'Session not found' };
  if (hasEnabledScheduledTasks(sessionId)) return {ok:false,error:scheduledTabCloseConflict.error};
  if (!options?.background && sessionRecordDeletionState(sessionId) === 'pending') {
    return {ok:false,error:'会话正在后台删除'};
  }
  const archiveState = sessionRecordArchiveState(sessionId);
  if (archiveState) {
    return { ok: false, error: archiveState === 'failed' ? '旧会话归档失败，请先重试归档' : '旧会话正在归档，请等待归档完成后再删除此 agent' };
  }
  if (!canQueueSessionRecordDeletion(sessionId)) return {ok:false,error:'Stop the session before deleting it'};
  const context=sessionAgentContext(session);
  const recordDelete=beginSessionAction(context,'delete');
  purgingSessionRecords.add(sessionId);
  let stage: DeletionResult['stage'] = 'check';
  try {
    const adapter=agentForSession(session);
    const platformOnly = options?.background && sessionRecordDeletion(sessionId)?.platform_only;
    let sharedHistory = false;
    if(!platformOnly && context.nativeId){
      const linked=db.prepare(`SELECT id,status FROM sessions WHERE id!=? AND COALESCE(agent_id,cli_type)=?
        AND COALESCE(agent_environment_id,'native')=? AND COALESCE(native_session_id,codex_session_id,claude_session_id)=?`)
        .all(sessionId,adapter.descriptor.id,session.agent_environment_id||'native',context.nativeId) as Array<{id:string;status:string}>;
      if (linked.some(row => purgingSessionRecords.has(row.id))) {
        recordDelete('failed');
        return {ok:false,stage:'check',code:'EBUSY',error:'同一原生会话正在清理，请稍后重试'};
      }
      sharedHistory = linked.length > 0;
      if(!options?.closeTab && linked.some(row=>sessionStatusMayHaveProcess(row.status)||isSessionActive(row.id))){
        recordDelete('failed');
        return {ok:false,error:'同一原生会话仍在其他 agent 执行，原始历史已保留'};
      }
    }
    stage = 'archive';
    const archiveTabId = sessionRecordArchiveTarget(sessionId);
    if (archiveTabId) {
      const target = getSession(archiveTabId);
      if (!target || target.created_by_user_id !== session.created_by_user_id || target.project_id !== session.project_id) {
        throw Error('原 agent 不可用，旧会话历史已保留');
      }
      const archived = await captureTabConversationMemory(context, undefined, false, archiveTabId);
      if (archived !== 'saved' && archived !== 'empty') throw Error('无法归档旧会话，原始历史已保留');
      completeSessionRecordArchive(sessionId, archiveTabId);
    }
    if (!platformOnly && context.nativeId) {
      stage = 'facts';
      await flushSessionFactsBeforeDelete(context);
      stage = 'account';
      await adapter.statistics.facts?.preserveAccountUsage?.(context);
    }
    if(!platformOnly && context.nativeId && !sharedHistory){
      stage = 'native';
      try{await adapter.lifecycle.release(context);}catch{/* An unavailable runtime can still have a deletable history file. */}
      if(!adapter.identity.purgeHistory)throw Error('此 Agent 尚不支持删除原始对话');
      await adapter.identity.purgeHistory(context);
    }
    const current=getSession(sessionId);
    if(!current||sessionStatusMayHaveProcess(current.status)){recordDelete('unknown');return {ok:false,error:'会话状态已变化，原记录已保留，请确认会话已停止后重试'};}
    stage = 'files';
    await removeTabConversationMemory(sessionId);
    stage = 'record';
    try{adapter.identity.purge?.(context);}catch{/* non-fatal platform binding cleanup */}
    const copies=db.transaction(()=>{
      const copies=enqueueRecipientClosures(sessionId);
      try { db.prepare('DELETE FROM events WHERE session_id = ?').run(sessionId); } catch { /* ignore */ }
      db.prepare('DELETE FROM user_ui_state WHERE key = ?').run(`session-control:${sessionId}`);
      db.prepare('UPDATE tasks SET session_id = NULL WHERE session_id = ?').run(sessionId);
      retainDeletedChildUsage(session);
      if (options?.closeTab && !session.project_id) {
        // Delete before sessions sets the link to NULL, so the web tab and subscriptions cascade too.
        db.prepare('DELETE FROM platform_ai_conversations WHERE session_id=? AND user_id=?')
          .run(sessionId,session.created_by_user_id);
      }
      db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
      if (options?.background && session.project_id && session.created_by_user_id) {
        removeSessionTabs(sessionId, { projectId: session.project_id, userId: session.created_by_user_id });
      }
      return copies;
    })();
    for(const copy of copies){
      sessionAccessChanged(copy.session_id);
      broadcastEphemeral({type:'session.access.changed',session_id:copy.session_id,project_id:session.project_id??undefined,
        data:{targetUserId:copy.user_id,action:'revoke'}});
    }
    recordDelete('completed');
    return { ok: true };
  } catch(error) {
    recordDelete('unknown');
    if (options?.background) {
      const failure = error as {code?:string;statusCode?:number};
      return {ok:false,stage,code:failure?.code ?? failure?.statusCode?.toString()};
    }
    return {ok:false,error:error instanceof Error?`删除会话原始历史失败：${error.message}`:'删除会话原始历史失败，请重试'};
  } finally {
    purgingSessionRecords.delete(sessionId);

  }
}
