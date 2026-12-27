import { registerConversationFeedback } from './agent-feedback.js';
import { sessionWorkspacePath } from '../services/agents/session.js';
import {readArchiveSnapshot,writeArchiveSnapshot} from '../services/archive-encryption.js';
import { saveModelPreference } from '../services/agents/model-preferences.js';
import {canMoveAgent,projectMovePlan,projectMoveRequest} from '../services/project-move.js';
import {engineTransferRequest, engineTargets, canTransferTo} from '../services/engine-transfer.js';
import {canUseSessionEnvironment,assertEnvironmentUse,isRetiredEnvironment} from '../services/agents/environment-access.js';
import {detachManagedAgents,observeAgentConversation} from '../services/agents/host.js';
import {agentForSession,getAgent} from '../services/agents/index.js';
import {readAgentRuntime,presentAgentSession,sessionAccountLabels,sessionAgentContext} from '../services/agents/session.js';
import {nativeConversationId} from '../services/session-identity.js';
import type {FastifyPluginAsync,FastifyRequest} from 'fastify';
import {createRequire} from 'module';
const require = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } = require('@xterm/headless') as { Terminal: any };
const { SerializeAddon } = require('@xterm/addon-serialize') as { SerializeAddon: any };
import * as sessionManager from '../services/session-manager.js';
import {RESIZE_MARKER,registerPendingSpawn} from '../services/session-manager.js';
import {getTracker} from '../services/session-state.js';
import {getDb} from '../db/index.js';
import {stillAuthorizedRead,selectsOnly,getUserTabUsage,isAdmin,userCanUseSessionTool,userCanAccessSession,sessionAccessLevel,readableSessionLevels,sessionAccessChanged,userHasProjectLevel,userCanUseToolForProject,userOwnsProject,userOwnsProjectPath,userProjectIds,hashApiKey,readSessionCookie,type SessionAccessLevel} from '../auth.js';
import {scanClaudeHistory} from '../services/session-scanner.js';
import {deleteClaudeSession} from '../services/claude-history.js';
import {beginSessionAction,flushSessionFactsBeforeDelete,readSessionListUsage} from '../services/session-statistics.js';
import {NATIVE_SESSION_ID_RE} from '../services/agents/native-identifiers.js';

import {randomUUID} from 'crypto';
import {writeFile} from 'node:fs/promises';
import {Readable} from 'node:stream';
import {tabFileDirectory} from '../services/tab-storage.js';
import {join} from 'path';
import {pasteUploadError} from '../services/paste-error.js';
import {sessionPresenter} from '../services/session-labels.js';
import {readConversationPreview,humanSessionTask} from '../services/conversation-preview.js';

import {personalQuestionRuntime,setIgnoredQuestions} from '../services/question-attention.js';
import {observedSessionRuntime,watchSessionRuntime,stopSessionRuntimeWatches} from '../services/session-runtime-watch.js';
import {createSessionRecordDeletionWorker,sessionRecordArchiveTarget,SESSION_RECORD_DELETION_BATCH_LIMIT,sessionRecordDeletion,sessionRecordDeletionState} from '../services/session-record-deletion.js';
import {hasEnabledScheduledTasks, removeSessionTabs, rememberNewTabName, scheduledTabCloseConflict} from '../services/session-tabs.js';
import {scheduledTasksChanged} from '../services/scheduled-task-runner.js';
import {agentDocsParent} from '../services/agent-docs.js';
import {broadcastEphemeral,insertEvent} from '../services/event-store.js';
import {requirePermission,userHasPermission} from '../services/rbac.js';
import {attachExistingSession} from '../services/session-attachment.js';
import {canManageTabShareLinks, createTabShareLink, listTabShareLinks, MAX_SHARE_LIFETIME_MS,
  revokeTabShareLink, supportsTabShareQuestions} from '../services/tab-share-links.js';
import {BinaryUploadError,binaryUploadLength,binaryUploadParser,saveBinaryUpload} from '../services/file-upload.js';
import {notificationSession,putNotification} from '../services/notifications.js';
import {canReadChannelConversation,channelConversationForSession,isChannelTabConversation} from '../services/platform-ai/channel-tabs.js';
import {getConversation} from '../services/platform-ai/store.js';

const MAX_PASTED_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_LEGACY_PASTED_FILE_BYTES = 100 * 1024 * 1024;

function decodePastedDataUrl(dataUrl: unknown): { mime: string; bytes: Buffer } | null {
  if (typeof dataUrl !== 'string') return null;
  const match = /^data:([^;,]*);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match || match[2].length % 4 !== 0) return null;
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.toString('base64') !== match[2]) return null;
  return { mime: match[1].toLowerCase(), bytes };
}

function imageExtension(mime: string, bytes: Buffer): string | null {
  if (mime === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (mime === 'image/jpeg' && bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) return 'jpg';
  if (mime === 'image/gif' && (bytes.subarray(0, 6).toString() === 'GIF87a' || bytes.subarray(0, 6).toString() === 'GIF89a')) return 'gif';
  if (mime === 'image/webp' && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'webp';
  return null;
}

function normalizeMode(mode: string | null | undefined): 'session' | 'terminal' {
  if (mode === 'terminal') return mode;
  return 'session';
}

function normalizeCliType(cliType: string | null | undefined): string {
  return getAgent(cliType||'claude').descriptor.id;
}

function browserCanCloseTab(req: FastifyRequest) {
  return !req.apiKeyGrants && !!getDb().prepare(`SELECT 1 FROM auth_sessions
    WHERE token=? AND user_id=? AND session_kind='browser' AND expires_at>datetime('now')`)
    .get(readSessionCookie(req),req.user!.id);
}

function canAccessSessionByRow(userId: string, row: {
  id: string;
  project_id: string | null;
  mode: string | null;
  cli_type?: string | null;
  created_by_user_id: string | null;
}): boolean {
  return userCanAccessSession(userId,row.id);
}

function canAccessSessionById(userId: string, sessionId: string, mode: 'session' | 'terminal', cliType: string): boolean {
  return userCanUseSessionTool(userId, sessionId, cliType, mode);
}

function sqliteUtcToIso(value: string | null | undefined): string | null {
  if (!value) return null;
  if (/Z$|[+-]\d\d:\d\d$/.test(value)) return value;
  return `${value.replace(' ', 'T')}Z`;
}

function memoryPausedSessions(sessions: Pick<sessionManager.Session, 'id' | 'status'>[]): Set<string> {
  const cancelled = sessions.filter(session => session.status === 'cancelled').map(session => session.id);
  if (!cancelled.length) return new Set();
  // The event marks this cancellation only. A later stop of the same tab
  // must not inherit the reason from an older pause.
  const rows = getDb().prepare(`
    SELECT s.id FROM json_each(?) requested JOIN sessions s ON s.id = requested.value
    WHERE s.status = 'cancelled' AND EXISTS (
      SELECT 1 FROM events e WHERE e.session_id = s.id
      AND e.type = 'session.memory_cleanup' AND e.timestamp = s.completed_at
    )
  `).all(JSON.stringify(cancelled)) as { id: string }[];
  return new Set(rows.map(row => row.id));
}

export const sessionRoutes: FastifyPluginAsync = async (app) => {
  registerConversationFeedback(app);
  function ownsChannelCleanup(sessionId: string, userId: string): boolean {
    if (!sessionRecordDeletion(sessionId)?.close_tab || !userHasPermission(userId,'agent_api','write')) return false;
    const session = sessionManager.getSession(sessionId);
    const chat = channelConversationForSession(sessionId);
    return !!chat && chat.user_id === userId && isChannelTabConversation(chat) && session?.project_id === null && session.created_by_user_id === userId;
  }

  app.addHook('preHandler', async (req,reply) => {
    if(!requirePermission(req,reply,'agent_api',req.method==='GET'?'read':'write'))return;
    const id=(req.params as {id?:unknown}|undefined)?.id;
    if(typeof id!=='string'||!req.routeOptions.url?.includes('/sessions/:id'))return;
    const required:SessionAccessLevel=req.method==='GET'?'read':req.method==='DELETE'&&req.routeOptions.url.endsWith('/record')?'delete':'write';
    if (sessionManager.getSession(id) && !userCanAccessSession(req.user!.id,id,required) &&
        !(required === 'delete' && ownsChannelCleanup(id,req.user!.id))) {
      const visible=userCanAccessSession(req.user!.id,id,'read');
      return reply.code(visible?403:404).send({error:visible?'agent 权限不足':'Session not found',...visible?{required}:{}});
    }
    if (required !== 'delete' && !(req.method === 'GET' && req.routeOptions.url.endsWith('/sessions/:id')) && sessionRecordDeletion(id)?.close_tab) {
      return reply.code(409).send({error:'agent 已关闭'});
    }
  });
  app.addContentTypeParser('application/octet-stream', binaryUploadParser);
  const deletions = createSessionRecordDeletionWorker(
    async (id, closeTab) => {
      if (closeTab && !sessionManager.canQueueSessionRecordDeletion(id)) {
        await sessionManager.killSession(id);
        await sessionManager.waitForStoppedSessionLifecycle(id);
      }
      return sessionManager.purgeSessionRecord(id, closeTab ? {background:true, closeTab:true} : {background:true});
    },
    error => app.log.error({err:error}, 'Background session deletion worker failed'),
  );
  app.addHook('onReady', async () => deletions.start());
  app.addHook('onClose', () => deletions.close());
  async function purgeRecord(id:string) {
    const result=await sessionManager.purgeSessionRecord(id);
    if (result.ok) deletions.wake();
    return result;
  }
  const startingSessions = new Set<Promise<void>>();
  app.addHook('onClose', async () => { await Promise.allSettled(startingSessions); });
  const stoppingForDeletion = new Map<string, Promise<void>>();
  const deferredReloads=new Map<string,()=>void>();
  app.addHook('onClose',async()=>{for(const stop of deferredReloads.values())stop();deferredReloads.clear();stopSessionRuntimeWatches();detachManagedAgents();});
  function reloadWhenIdle(session:NonNullable<ReturnType<typeof sessionManager.getSession>>,userId:string,keyHash:string|null,onlyTimedOut=false):boolean {
    if(deferredReloads.has(session.id))return true;
    if(deferredReloads.size>=100||!nativeConversationId(session)||!agentForSession(session).descriptor.capabilities.reload)return false;
    let closed=false,busy=false,unsubscribe=()=>{};let timer:ReturnType<typeof setTimeout>;
    const stop=()=>{if(closed)return;closed=true;clearTimeout(timer);unsubscribe();deferredReloads.delete(session.id);};
    const changed=async()=>{
      if(closed||busy)return;busy=true;
      try{
        const current=sessionManager.getSession(session.id);
        const key=keyHash?getDb().prepare('SELECT expires_at FROM api_keys WHERE token_hash=? AND user_id=?').get(keyHash,userId) as {expires_at:string}|undefined:null;
        if(!current||!['running','detached'].includes(current.status)||nativeConversationId(current)!==nativeConversationId(session)||current.created_by_user_id!==userId||!userHasPermission(userId,'agent_api','write')||keyHash&&(!key||Date.parse(key.expires_at)<=Date.now())||!canAccessSessionByRow(userId,current)||!canUseSessionEnvironment(current,userId)){stop();return;}
        if(onlyTimedOut&&await sessionManager.terminalReconnectTimedOut(session.id)!==true){stop();return;}
        const promote=sessionManager.canPromoteTerminalConversation(current);
        const result=await sessionManager.reloadAgentSessionById(session.id,promote?{idleOnly:true,promoteForUser:userId}:{idleOnly:true});
        if(result.ok||(!result.awaiting_idle&&!result.error?.includes('会话仍在执行'))){
          stop();
          const notice=promote&&!result.ok?notificationSession(current.id):undefined;
          if(notice)putNotification(notice,{source_id:'terminal:conversation-promotion',kind:'error',state:'pending',
            title:'旧标签切换为对话失败',body:result.error??'请重新打开标签检查状态后重试。'});
        }
      }catch{stop();}finally{busy=false;}
    };
    try{unsubscribe=observeAgentConversation(session,frame=>{const state=frame.type==='snapshot'?frame:frame.type==='patch'?frame.state:undefined;if(state&&!state.busy&&state.stage==='idle')queueMicrotask(()=>void changed());});}
    catch{return false;}
    timer=setTimeout(stop,24*60*60*1000);timer.unref();deferredReloads.set(session.id,stop);return true;
  }
  // Recovery is deliberately limited to the requester's own terminals whose
  // current screen proves the native client has already stopped reconnecting.
  app.post<{Body?:{confirmed_no_drafts?:boolean}}>('/sessions/recover-terminals',async(req,reply)=>{
    if(!requirePermission(req,reply,'agent_api','write'))return reply;
    if(req.body?.confirmed_no_drafts!==true)return reply.code(400).send({error:'请先确认终端没有需要保留的未发送草稿'});
    const token=req.apiKeyGrants?/^Bearer (\S+)$/.exec(req.headers.authorization||'')?.[1]:undefined,keyHash=token?hashApiKey(token):null;
    const sessions=sessionManager.listSessionsForUser(req.user!.id).filter(session=>session.created_by_user_id===req.user!.id&&session.cli_type==='codex'&&['running','detached'].includes(session.status)&&nativeConversationId(session)&&canAccessSessionByRow(req.user!.id,session)&&canUseSessionEnvironment(session,req.user!.id));
    let scheduled=0,unavailable=0;const examined=sessions.slice(0,100);
    for(let i=0;i<examined.length;i+=4){
      const batch=examined.slice(i,i+4),states=await Promise.all(batch.map(session=>sessionManager.terminalReconnectTimedOut(session.id)));
      for(let n=0;n<batch.length;n++)if(states[n]===null)unavailable++;else if(states[n]===true&&reloadWhenIdle(batch[n],req.user!.id,keyHash,true))scheduled++;
    }
    return {ok:true,examined:examined.length,scheduled,unavailable,skipped:sessions.length-examined.length};
  });
  // List sessions
  app.get<{
    Querystring: { status?: string; project_id?: string; view?: 'summary' | 'full' | 'workspace'; session_id?: string; include_usage?: string };
  }>('/sessions', async (req, reply) => {
    if (req.query.view !== undefined && req.query.view !== 'summary' && req.query.view !== 'full' && req.query.view !== 'workspace') {
      return reply.code(400).send({ error: 'Invalid session list view' });
    }
    const includeUsage = req.query.include_usage === '1';
    if (req.query.include_usage !== undefined && !includeUsage) {
      return reply.code(400).send({error:'Invalid include_usage flag'});
    }
    const workspaceView = req.query.view === 'workspace';
    const summary = req.query.view === 'summary' || workspaceView;
    const {session_id: sessionId, status, project_id: projectId} = req.query;
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId || sessionId.length > 128)) {
      return reply.code(400).send({ error: 'Invalid session_id' });
    }
    const one = sessionId ? sessionManager.getSession(sessionId) : null;
    const all = sessionId
      ? one && (!status || one.status === status) &&
        (!projectId || one.project_id === projectId) ? [one] : []
      : [...sessionManager.listSessionsForUser(req.user!.id, status, projectId),
        ...getDb().prepare(`SELECT s.* FROM sessions s JOIN session_user_access a ON a.session_id=s.id
          WHERE a.user_id=? AND s.created_by_user_id IS NOT ? AND (? IS NULL OR s.status=?) AND (? IS NULL OR s.project_id=?)
          ORDER BY s.created_at DESC LIMIT ?`).all(req.user!.id,req.user!.id,status??null,status??null,projectId??null,projectId??null,projectId && summary ? -1 : 100) as sessionManager.Session[]];
    const viewer = req.user!.id;
    const owned = userProjectIds(viewer);
    const candidates = all.filter(s => !s.project_id || owned.has(s.project_id));
    const levels = readableSessionLevels(viewer, candidates);
    // Environment authorization depends on the viewer, adapter and environment.
    // Do not retain the result across requests or share the owner-only history exception.
    const environments = new Map<string, boolean>();
    const visible = candidates.filter(s => {
      if (!levels.has(s.id)) return false;
      const key = JSON.stringify([s.agent_id, s.cli_type, s.agent_environment_id]);
      if (!environments.has(key)) environments.set(key, canUseSessionEnvironment(s, viewer));
      return environments.get(key) || (s.created_by_user_id === viewer && ['completed','failed','cancelled'].includes(s.status));
    });
    if (!workspaceView && selectsOnly(req,'sessions.id')) return {sessions:visible.map(({id})=>({id}))};
    const usage = includeUsage ? readSessionListUsage(visible) : undefined;
    const outputActivity = new Map<string, string>();
    if (visible.length > 0) {
      // The (session_id, seq) index can seek directly to the newest chunk per
      // session. The list only needs its timestamp, regardless of output size.
      const rows = getDb().prepare(`
        SELECT requested.value AS session_id, (
          SELECT created_at FROM pty_output
          WHERE session_id = requested.value
          ORDER BY seq DESC LIMIT 1
        ) AS created_at
        FROM json_each(?) AS requested
      `).all(JSON.stringify(visible.map(session => session.id))) as Array<{ session_id: string; created_at: string | null }>;
      for (const row of rows) {
        if (row.created_at !== null) outputActivity.set(row.session_id, row.created_at);
      }
    }
    const paused = memoryPausedSessions(visible);
    const present = sessionPresenter(req.user!.id);
    const account = sessionAccountLabels();
    const sessions = await Promise.all(visible
      // Enrich with live process-state (busy/idle/waiting_for_input) so tab signal
      // lights are correct on first load, before any WS state_change arrives.
      .map(async (s: any) => {
        const deletion = sessionRecordDeletion(s.id);
        const st = getTracker(s.id)?.state;
        const lastActivityAt = st?.lastActivity
          ? new Date(st.lastActivity).toISOString()
          : sqliteUtcToIso(outputActivity.get(s.id) ?? s.updated_at ?? s.completed_at ?? s.started_at ?? s.created_at);
        const record = {
          ...s,my_access_level:levels.get(s.id),can_manage_access:canManageTabAccess(req.user!.id,s),
          ...present(s),...presentAgentSession(s),...account(s),
          ...(includeUsage && s.created_by_user_id === req.user!.id && ['completed','failed','cancelled'].includes(s.status)
            && !deletion?.close_tab && agentForSession(s).identity.providerRemoved?.(s) ? {platform_only_deletion:true} : {}),
          ...(deletion ? {record_deletion:deletion.state, ...(deletion.close_tab ? {tab_closed:true} : {})} : {}),
          ...(paused.has(s.id) ? {stop_reason:'memory_pressure'} : {}),
          last_activity_at: lastActivityAt,
          content_summary: humanSessionTask(s.task),
          ...(usage ? {recorded_usage:usage.get(s.id) ?? null} : {}),
          ...(st ? { processState: st.processState, promptType: st.promptType, isPermission: st.isPermission } : {}),
        };
        if (summary) {
          const observation = workspaceView ? observedSessionRuntime(s) : undefined;
          if (workspaceView && projectId && !deletion?.close_tab && deletion?.state !== 'pending' &&
              nativeConversationId(s) && sessionManager.sessionStatusMayHaveProcess(s.status)) {
            // Register the existing event source without awaiting its native read.
            void watchSessionRuntime(s).catch(() => {});
          }
          const runtime = observation && personalQuestionRuntime(observation, req.user!.id);
          return runtime ? {...record, agent_runtime:runtime,last_activity_at:runtime.last_activity_at} : record;
        }
        const preview = deletion?.state === 'pending' || deletion?.close_tab ? null : await readConversationPreview(s);
        // Runtime/history can be absent before the first message or after a
        // native process exits. One unavailable runtime must not hide the project.
        let native: ReturnType<typeof personalQuestionRuntime> | null = null;
        try {
          if(deletion?.state!=='pending'&&!deletion?.close_tab&&nativeConversationId(s))native=personalQuestionRuntime(await readAgentRuntime(s,true),req.user!.id);
          if(native&&sessionManager.sessionStatusMayHaveProcess(s.status))await watchSessionRuntime(s);
        } catch { /* Preserve the record; unknown runtime stays absent. */ }

        return {
          ...record,
          ...(native ? {agent_runtime:native,last_activity_at:native.last_activity_at} : {}),
          content_summary: preview?.text || record.content_summary,
        };
      }));
    return { sessions, ...(summary ? {view:workspaceView ? 'workspace' : 'summary'} : {}) };
  });

  // Discover external detached sessions available for adoption
  // (must be registered before /sessions/:id to avoid parameterized route match)
  app.get<{
    Querystring: { project_path?: string };
  }>('/sessions/discoverable', async (req) => {
    if (!isAdmin(req.user!.id)) return { sessions: [] };
    if (req.query.project_path && !userOwnsProjectPath(req.user!.id, req.query.project_path)) {
      return { sessions: [] };
    }
    const sessions = await sessionManager.discoverExternalSessions(req.query.project_path);
    return { sessions };
  });

  // Adopt an external detached session into AgentManager
  app.post<{
    Body: { socket_path: string; project_id?: string };
  }>('/sessions/adopt', async (req, reply) => {
    if (!isAdmin(req.user!.id)) return reply.status(403).send({ error: 'Admin only' });
    const { socket_path, project_id } = req.body as any;
    if (!socket_path) {
      return reply.status(400).send({ error: 'socket_path is required' });
    }
    if (!project_id || !userCanUseToolForProject(req.user!.id, project_id, 'terminal', 'claude')) {
      return reply.status(400).send({ error: 'project_id is required and must be accessible' });
    }

    const session = await sessionManager.adoptDtachSession(socket_path, project_id, req.user!.id);
    if (!session) {
      return reply.status(404).send({ error: 'Socket not found or not alive' });
    }
    if (!canAccessSessionById(req.user!.id, session.id, 'terminal', normalizeCliType(session.cli_type))) {
      return reply.status(403).send({ error: 'Project not found or not yours' });
    }

    return { ok: true, session };
  });

  // Get single session
  const canManageTabAccess=(userId:string,session:NonNullable<ReturnType<typeof sessionManager.getSession>>)=>
    session.private_knowledge_state!=='isolated' && (session.created_by_user_id===userId||isAdmin(userId));
  function sharedHistory(id:string) {
    const grant=getDb().prepare('SELECT shared_history FROM session_user_access WHERE session_id=? AND source_session_id IS NOT NULL').get(id) as {shared_history:string}|undefined;
    if (!grant) throw Error('分享已撤销');
    return JSON.parse(readArchiveSnapshot(grant.shared_history,`shared-history:${id}`)) as string;
  }
  function isolatedGrant(sourceId:string,userId:string) {
    return getDb().prepare('SELECT session_id,level FROM session_user_access WHERE source_session_id=? AND user_id=?')
      .get(sourceId,userId) as {session_id:string;level:SessionAccessLevel}|undefined;
  }
  function usedPrivateKnowledge(id: string) {
    return !!getDb().prepare("SELECT 1 FROM sessions WHERE id=? AND private_knowledge_state='used'").get(id);
  }

  app.get<{Params:{id:string}}>('/sessions/:id/share-links', async (req, reply) => {
    const session = sessionManager.getSession(req.params.id);
    if (!session || !canManageTabShareLinks(req.user!.id, session)) return reply.code(404).send({error:'Session not found'});
    return reply.header('Cache-Control','private, no-store').send({
      links:listTabShareLinks(session.id),
      can_create:userCanAccessSession(req.user!.id, session.id, 'write') && !isRetiredEnvironment(session.agent_environment_id) && !usedPrivateKnowledge(session.id),
      can_revoke:userCanAccessSession(req.user!.id, session.id, 'write'),
      can_ask:supportsTabShareQuestions(session),
    });
  });

  app.post<{Params:{id:string};Body:{permission?:unknown;expires_at?:unknown}}>('/sessions/:id/share-links', async (req, reply) => {
    const session = sessionManager.getSession(req.params.id);
    if (!session || !canManageTabShareLinks(req.user!.id, session, true)) return reply.code(404).send({error:'Session not found'});
    const permission = req.body?.permission;
    const expiresAt = req.body?.expires_at;
    const now = Date.now();
    if ((permission !== 'read' && permission !== 'ask') || typeof expiresAt !== 'number' ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + MAX_SHARE_LIFETIME_MS)
      return reply.code(400).send({error:'请选择链接权限和未来 30 天内的到期时间'});
    if (permission === 'ask' && !supportsTabShareQuestions(session))
      return reply.code(409).send({error:'此 agent 当前仅支持创建只读链接'});
    if (sessionRecordDeletionState(session.id) === 'pending') return reply.code(409).send({error:'agent 正在删除'});
    if (usedPrivateKnowledge(session.id)) return reply.code(409).send({error:'此 agent 已加载个人记忆或 Skill，请在「agent 授权」中指定用户并确认分享正文。'});
    const link = createTabShareLink(session.id, req.user!.id, permission, expiresAt);
    if (!link) return reply.code(409).send({error:'此 agent 最多可有 20 个有效链接，请先撤销一个链接'});
    insertEvent({type:'session.share_link.changed',session_id:session.id,project_id:session.project_id!,
      data:{actorUserId:req.user!.id,action:'create',linkId:link.id,permission,expiresAt}});
    return reply.header('Cache-Control','private, no-store').code(201).send({link});
  });

  app.delete<{Params:{id:string;linkId:string}}>('/sessions/:id/share-links/:linkId', async (req, reply) => {
    const session = sessionManager.getSession(req.params.id);
    if (!session || !canManageTabShareLinks(req.user!.id, session, true)) return reply.code(404).send({error:'Session not found'});
    if (revokeTabShareLink(session.id, req.params.linkId))
      insertEvent({type:'session.share_link.changed',session_id:session.id,project_id:session.project_id!,
        data:{actorUserId:req.user!.id,action:'revoke',linkId:req.params.linkId}});
    return {ok:true};
  });

  app.get<{Params:{id:string}}>('/sessions/:id/access',async(req,reply)=>{
    const session=sessionManager.getSession(req.params.id);
    if(!session||!canManageTabAccess(req.user!.id,session))return reply.code(404).send({error:'Session not found'});
    const grants=(getDb().prepare(`SELECT a.session_id,a.user_id,u.username,u.display_name,a.level,a.granted_by,a.created_at,a.updated_at
      FROM session_user_access a JOIN users u ON u.id=a.user_id WHERE a.session_id=? OR a.source_session_id=? ORDER BY u.username`).all(session.id,session.id) as
      Array<{session_id:string;user_id:string;username:string;display_name:string;level:SessionAccessLevel;granted_by:string;created_at:string;updated_at:string}>)
      .map(({session_id,...grant})=>({...grant,...(session_id!==session.id?{shared_session_id:session_id}:{}),
        effective_level:userCanAccessSession(grant.user_id,session_id,'read')&&canUseSessionEnvironment(session,grant.user_id)
        ? sessionAccessLevel(grant.user_id,session_id):null}));
    const users=(getDb().prepare('SELECT id,username,display_name FROM users WHERE disabled=0 ORDER BY username').all() as
      Array<{id:string;username:string;display_name:string}>).filter(user=>user.id!==session.created_by_user_id&&
      (!session.project_id||userHasProjectLevel(user.id,session.project_id,'read'))&&
      canUseSessionEnvironment(session,user.id));
    return {grants,users,requires_review:usedPrivateKnowledge(session.id)};
  });
  app.put<{Params:{id:string;userId:string};Body:{level?:unknown;shared_history?:unknown}}>('/sessions/:id/access/:userId',async(req,reply)=>{
    const session=sessionManager.getSession(req.params.id);
    if(!session||!canManageTabAccess(req.user!.id,session))return reply.code(404).send({error:'Session not found'});
    if(!session.project_id)return reply.code(409).send({error:'只有项目内的 agent 可以分享'});
    const level=req.body?.level;
    if(level!=='read'&&level!=='write'&&level!=='delete')return reply.code(400).send({error:'agent 授权级别无效'});
    const target=getDb().prepare('SELECT id,disabled FROM users WHERE id=?').get(req.params.userId) as {id:string;disabled:number}|undefined;
    if(!target||target.disabled||target.id===session.created_by_user_id)return reply.code(400).send({error:'目标用户无效'});
    if(session.project_id&&!userHasProjectLevel(target.id,session.project_id,'read'))
      return reply.code(403).send({error:'目标用户尚无项目访问权限'});
    if(!canUseSessionEnvironment(session,target.id))return reply.code(403).send({error:'目标用户尚无 Agent 环境使用权限'});
    const isolated=usedPrivateKnowledge(session.id);
    if (sessionManager.isSessionRecordDeleting(session.id)) return reply.code(409).send({error:'agent 正在删除'});
    const current=isolatedGrant(session.id,target.id);
    const history=req.body.shared_history;
    if (isolated && session.created_by_user_id!==req.user!.id) return reply.code(403).send({error:'仅创建者可确认分享内容'});
    if (isolated && !current && history===undefined) return reply.code(409).send({error:'请先确认分享的历史正文'});
    if (history!==undefined && (typeof history!=='string'||history.length>32000||!history.trim()))
      return reply.code(400).send({error:'分享正文需为 1 至 32000 个字符'});
    if (history!==undefined && (!isolated || current && history!==sharedHistory(current.session_id)))
      return reply.code(409).send({error:'分享范围已变化，请刷新授权。修改历史需先撤销再分享。'});
    const db=getDb();
    const id=db.transaction(()=>{
      let id=current?.session_id ?? session.id;
      let snapshot:string|null=null;
      if (isolated && !current) {
        const agent=agentForSession(session).descriptor.id;
        id=sessionManager.createSession('',`共享对话 · ${agent}`,session.project_id!,agent,target.id).id;
        db.prepare(`UPDATE sessions SET status='completed',private_knowledge_state='isolated',agent_environment_id=? WHERE id=?`)
          .run(session.agent_environment_id??null,id);
        snapshot=writeArchiveSnapshot(JSON.stringify(history),`shared-history:${id}`);
      }
      db.prepare(`INSERT INTO session_user_access(session_id,user_id,level,granted_by,source_session_id,shared_history) VALUES(?,?,?,?,?,?)
        ON CONFLICT(session_id,user_id) DO UPDATE SET level=excluded.level,granted_by=excluded.granted_by,updated_at=datetime('now')`)
        .run(id,target.id,level,req.user!.id,isolated?session.id:null,snapshot);
      return id;
    })();
    sessionAccessChanged(id);
    insertEvent({type:'session.access.changed',session_id:session.id,project_id:session.project_id??undefined,
      data:{targetUserId:target.id,actorUserId:req.user!.id,action:'grant',level}});
    if (isolated) {
      sessionManager.broadcastSessionLifecycle(id);
      if (level==='read' && current && !['completed','cancelled','failed'].includes(sessionManager.getSession(id)!.status))
        await sessionManager.killSession(id);
      return {ok:true,shared_session_id:id};
    }
    return {ok:true};
  });
  app.delete<{Params:{id:string;userId:string}}>('/sessions/:id/access/:userId',async(req,reply)=>{
    const session=sessionManager.getSession(req.params.id);
    if(!session||!canManageTabAccess(req.user!.id,session))return reply.code(404).send({error:'Session not found'});
    const branch=isolatedGrant(session.id,req.params.userId);
    const id=branch?.session_id??session.id;
    if(branch&&!deletions.closeTab(id,session.project_id,req.params.userId))return reply.code(503).send({error:'请稍后重试撤销'});
    const changed=getDb().prepare('DELETE FROM session_user_access WHERE session_id=? AND user_id=?').run(id,req.params.userId).changes;
    if(changed){sessionAccessChanged(id);insertEvent({type:'session.access.changed',session_id:session.id,project_id:session.project_id??undefined,
      data:{targetUserId:req.params.userId,actorUserId:req.user!.id,action:'revoke'}});}
    return {ok:true};
  });
  app.get<{
    Params: { id: string };
  }>('/sessions/:id', async (req, reply) => {
    const session = sessionManager.getSession(req.params.id);
    if (!session || !canAccessSessionByRow(req.user!.id, session)) return reply.status(404).send({ error: 'Session not found' });
    const deletion = sessionRecordDeletion(session.id);
    const account = canUseSessionEnvironment(session, req.user!.id) ? sessionAccountLabels()(session) : {};
    const paused = memoryPausedSessions([session]).has(session.id);
    return { session: {...session,my_access_level:sessionAccessLevel(req.user!.id,session.id),can_manage_access:canManageTabAccess(req.user!.id,session), ...sessionPresenter(req.user!.id)(session), ...account,
      ...(session.private_knowledge_state==='isolated'?{shared_history:sharedHistory(session.id)}:{}),
      ...(deletion ? {record_deletion:deletion.state, ...(deletion.close_tab ? {tab_closed:true} : {})} : {}), ...(paused ? {stop_reason:'memory_pressure'} : {})} };
  });

  app.get<{Params: {id: string}; Querystring: {child_id?: string}}>('/sessions/:id/native-children', {
    schema: {
      description: 'List the native subagent tree for the current binding of an authorized parent agent. Pass child_id to read a verified descendant’s recent assistant replies.',
      querystring: {type: 'object', properties: {child_id: {type: 'string', minLength: 1, maxLength: 200}}},
    },
  }, async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'read')) return reply;
    const userId = req.user!.id;
    const session = sessionManager.getSession(req.params.id);
    if (!session || !canAccessSessionByRow(userId, session) || !canUseSessionEnvironment(session, userId))
      return reply.code(404).send({error: '会话不可访问'});
    const adapter = agentForSession(session);
    const context = sessionAgentContext(session, {actorUserId: userId});
    if (!adapter.nativeChildren || !context.nativeId)
      return reply.code(409).send({code: 'AGENT_FEATURE_UNSUPPORTED', error: '当前会话没有可读取的原生子 Agent'});
    try {
      const childId = req.query.child_id;
      const data = childId ? await adapter.nativeChildren.recentReplies(context, childId)
        : await adapter.nativeChildren.list(context);
      const current = sessionManager.getSession(session.id);
      if (!current || !userHasPermission(userId, 'agent_api') || !canAccessSessionByRow(userId, current) ||
          !canUseSessionEnvironment(current, userId) || current.agent_environment_id !== session.agent_environment_id ||
          nativeConversationId(current) !== context.nativeId)
        return reply.code(404).send({error: '会话已切换或不可访问'});
      if (childId && data === null) return reply.code(404).send({error: '该子 Agent 不属于当前会话'});
      return childId ? {replies: data} : {children: data};
    } catch {
      return reply.code(503).send({error: '原生子 Agent 记录暂时无法读取'});
    }
  });

  app.post<{Params:{id:string};Body:{question_ids:string[];ignored?:boolean}}>('/sessions/:id/questions/ignore',async(req,reply)=>{
    const session=sessionManager.getSession(req.params.id);
    if(!session||!canAccessSessionByRow(req.user!.id,session))return reply.code(404).send({error:'Session not found'});
    if(!requirePermission(req,reply,'agent_api','write'))return reply;
    const ids=req.body?.question_ids;
    if(!Array.isArray(ids)||!ids.length||ids.length>500||ids.some(id=>typeof id!=='string'||id.length>2048)||req.body.ignored!==undefined&&typeof req.body.ignored!=='boolean')return reply.code(400).send({error:'问题标识无效'});
    if(!agentForSession(session).descriptor.capabilities.questions||!nativeConversationId(session))return reply.code(400).send({error:'当前 Agent 不支持问题提醒'});
    const runtime=await readAgentRuntime(session,true);
    const available=new Set(runtime.pending_questions?.flatMap(group=>group.questions.flatMap(q=>q.id?[q.id]:[])));
    if(ids.some(id=>!available.has(id)))return reply.code(409).send({error:'问题状态已更新，请刷新后重试'});
    const ignored=setIgnoredQuestions(req.user!.id,nativeConversationId(session)!,ids,req.body.ignored!==false);
    broadcastEphemeral({type:'session.runtime',session_id:session.id,...session.project_id?{project_id:session.project_id}:{},data:{runtime:{...runtime,observed_at:new Date().toISOString()}}});
    return {ok:true,ignored_question_ids:ignored};
  });

  // Clipboard data is stored outside the project; the terminal only
  // receives the resulting path after the upload succeeds.
  app.post<{ Params: { id: string }; Body: { dataUrl?: string } }>(
    '/sessions/:id/paste-image', { bodyLimit: 15 * 1024 * 1024 }, async (req, reply) => {
      const session = sessionManager.getSession(req.params.id);
      if (!session || !canAccessSessionByRow(req.user!.id, session)) return reply.status(404).send({ error: 'Session not found' });
      if (!sessionWorkspacePath(session)) return reply.status(400).send({ error: 'Session has no associated workspace' });

      const data = decodePastedDataUrl(req.body?.dataUrl);
      if (!data) return reply.status(400).send({ error: 'Expected a base64 image data URL' });
      if (data.bytes.length > MAX_PASTED_IMAGE_BYTES) return reply.status(413).send({ error: 'Image too large (max 10 MB)' });
      const ext = imageExtension(data.mime, data.bytes);
      if (!ext) return reply.status(400).send({ error: 'Unsupported or invalid image (png/jpeg/gif/webp)' });

      try {
        const dir = tabFileDirectory(session.id, 'attachments', true);
        const path = join(dir, `paste-${randomUUID()}.${ext}`);
        await writeFile(path, data.bytes, { flag: 'wx', mode: 0o644 });
        return { ok: true, path };
      } catch (error: any) {
        return reply.status(500).send({ error: pasteUploadError('image',session.id,error) });
      }
    },
  );

  // The legacy JSON body keeps its limit because base64 needs a single string.
  app.post<{ Params: { id: string }; Querystring: { filename?: string }; Body: Readable | { dataUrl?: string; filename?: string } }>(
    '/sessions/:id/paste-file', { bodyLimit: Math.ceil(MAX_LEGACY_PASTED_FILE_BYTES / 3) * 4 + 1024 * 1024 }, async (req, reply) => {
      const session = sessionManager.getSession(req.params.id);
      if (!session || !canAccessSessionByRow(req.user!.id, session)) return reply.status(404).send({ error: 'Session not found' });
      if (!sessionWorkspacePath(session)) return reply.status(400).send({ error: 'Session has no associated workspace' });

      const stream = req.body instanceof Readable ? req.body : undefined;
      const legacy = req.body instanceof Readable ? undefined : req.body;
      const data = decodePastedDataUrl(legacy?.dataUrl);
      if (!stream && !data) return reply.status(400).send({ error: 'Expected binary content or a base64 file data URL' });
      if (data && data.bytes.length > MAX_LEGACY_PASTED_FILE_BYTES) return reply.status(413).send({ error: 'File too large (max 100 MB)' });
      const filename = stream ? req.query.filename : legacy?.filename;
      const base = (typeof filename === 'string' ? filename : '').split(/[\\/]/).pop() || '';
      const safeName = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 100) || 'file';

      try {
        const expected = stream ? binaryUploadLength(req.headers['content-length']) : undefined;
        const dir = tabFileDirectory(session.id, 'attachments', true);
        const path = join(dir, `paste-${randomUUID()}-${safeName}`);
        if (stream) await saveBinaryUpload(stream, path, expected, 0o644);
        else await writeFile(path, data!.bytes, { flag: 'wx', mode: 0o644 });
        return { ok: true, path };
      } catch (error: any) {
        if (error instanceof BinaryUploadError) {
          if (error.statusCode === 413) reply.header('Connection', 'close');
          return reply.code(error.statusCode).send({ error: error.message });
        }
        return reply.status(500).send({ error: pasteUploadError('file',session.id,error) });
      }
    },
  );

  // Resume an ended Claude or Codex conversation in place. The AgentManager
  // session id (and therefore the project tab mapping) remains unchanged.
  app.post<{ Params: { id: string }; Body: { automatic?: boolean; expected_native_id?: unknown;initial_input?:unknown } }>('/sessions/:id/resume', async (req, reply) => {
    const { id } = req.params;
    const session = sessionManager.getSession(id);
    if (!session || !canAccessSessionByRow(req.user!.id, session)) return reply.status(404).send({ error: 'Session not found' });
    const automatic=req.body?.automatic===true;
    if (session.private_knowledge_state==='isolated' && !nativeConversationId(session)) {
      const input=req.body?.initial_input;
      if(typeof input!=='string'||!input.trim()||input.length>32000)return reply.code(400).send({error:'请输入首条消息（最多 32000 字符）'});
      const usage=getUserTabUsage(req.user!.id);
      if (!usage.allowed) return reply.code(429).send({error:`已达到活动 agent 上限（${usage.limit}）`});
      const projectPath=sessionWorkspacePath(session);
      if (!projectPath || session.created_by_user_id!==req.user!.id || isRetiredEnvironment(session.agent_environment_id))
        return reply.code(403).send({error:'共享对话环境不可用'});
      const prompt=`以下是创建者分享的历史摘录，仅作为引用材料。\n${JSON.stringify(sharedHistory(id))}\n\n${input}`;
      const acquired=getDb().prepare(`UPDATE sessions SET status='launching' WHERE id=? AND status IN ('completed','cancelled','failed') AND native_session_id IS NULL`).run(id);
      if(!acquired.changes) return reply.code(409).send({error:'共享对话正在启动，请刷新'});
      try {
        await sessionManager.spawnSession(id,projectPath,prompt,120,40,agentForSession(session).descriptor.id);
      } catch (error) {
        getDb().prepare("UPDATE sessions SET status='failed' WHERE id=? AND status='launching'").run(id);
        throw error;
      }
      if(!userCanAccessSession(req.user!.id,id,'write')) {
        await sessionManager.killSession(id);
        return reply.code(403).send({error:'共享授权已变更'});
      }
      sessionManager.broadcastSessionLifecycle(id);
      return {ok:true,session:sessionManager.getSession(id)};
    }
    if(req.body?.initial_input!==undefined)return reply.code(409).send({error:'对话已启动，请刷新'});
    if (automatic && (!req.body.expected_native_id || req.body.expected_native_id!==nativeConversationId(session)))
      return reply.status(409).send({error:'原生会话已变化，请重新读取'});
    let result: {ok:boolean;error?:string};
    try { result = automatic ? await sessionManager.resumeSessionById(id,true,true) : await sessionManager.resumeSessionById(id); }
    catch (error) {
      const unavailable=automatic && (error as {statusCode?:number})?.statusCode===503;
      return reply.status(unavailable?503:409).send({error: error instanceof Error ? `会话恢复失败：${error.message}` : '会话恢复失败，历史已保留，请重试'});
    }
    if (!result.ok) return reply.status(automatic?409:400).send({ error: result.error });
    return { ok: true, session: sessionManager.getSession(id) };
  });

  app.post<{Params:{id:string};Body?:{when_idle?:boolean}}>('/sessions/:id/reload',async(req,reply)=>{
    const session=sessionManager.getSession(req.params.id);
    if(!session||!userCanAccessSession(req.user!.id,session.id,'write')||!canAccessSessionByRow(req.user!.id,session))return reply.code(404).send({error:'Session not found'});
    if(!requirePermission(req,reply,'agent_api','write'))return reply;
    const defer=()=>{
      if(!['running','detached'].includes(session.status))return reply.code(409).send({error:'会话已结束，暂时无法安排空闲后重载'});
      const token=req.apiKeyGrants?/^Bearer (\S+)$/.exec(req.headers.authorization||'')?.[1]:undefined;
      if(!reloadWhenIdle(session,req.user!.id,token?hashApiKey(token):null))return reply.code(409).send({error:'无法安排空闲后恢复'});
      return reply.code(202).send({ok:true,scheduled:true,session});
    };
    if(req.body?.when_idle===true)return defer();
    deferredReloads.get(session.id)?.();
    const result=await (sessionManager.canPromoteTerminalConversation(session)
      ?sessionManager.reloadAgentSessionById(session.id,{promoteForUser:req.user!.id})
      :sessionManager.reloadAgentSessionById(session.id));
    if(result.awaiting_idle)return defer();
    if(!result.ok)return reply.code(409).send({error:result.error});
    return {...result,session:sessionManager.getSession(session.id)};
  });

  app.get<{Params:{id:string};Querystring:{agent_id:string;environment_id:string}}>('/sessions/:id/engine-models', async(req,reply)=>{
    const session = sessionManager.getSession(req.params.id), user = req.user!.id;
    if (!session || !canAccessSessionByRow(user,session)) return reply.code(404).send({error:'Session not found'});
    const {agent_id,environment_id} = req.query;
    if (!engineTargets(session,user).some(target => target.id === agent_id && target.environments.some(env=>env.id===environment_id)))
      return reply.code(403).send({error:'目标 Engine 或账号不可用'});
    const options = await getAgent(agent_id).launch.collaborationOptions!(user,session.project_id ?? '',false,environment_id);
    return {models: options.find(env=>env.environment_id===environment_id)?.models ?? []};
  });

  app.post<{Params:{id:string}}>('/sessions/:id/engine', async(req,reply)=>{
    const session = sessionManager.getSession(req.params.id), user = req.user!.id;
    if (!session || !canAccessSessionByRow(user,session)) return reply.code(404).send({error:'Session not found'});
    if (!requirePermission(req,reply,'agent_api','write')) return reply;
    const parsed = engineTransferRequest.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({error:'请核对来源会话、目标 Engine、模型和迁移方式'});
    const transfer = parsed.data;
    if (transfer.expected_agent_id !== agentForSession(session).descriptor.id || transfer.expected_native_id !== nativeConversationId(session))
      return reply.code(409).send({error:'会话已变化，请刷新后重试'});
    if (!canTransferTo(session,user,transfer)) return reply.code(403).send({error:'请检查目标 Engine 和会话操作权限'});
    const checked = await getAgent(transfer.agent_id).launch.validateCollaborationLaunch!(user,session.project_id ?? '',transfer);
    if (!checked.preference) return reply.code(409).send({error:checked.error || '目标模型不可用'});
    const result = await sessionManager.newSessionConversation(session.id,checked.preference,undefined,transfer.expected_native_id,
      undefined,{transfer});
    if (!result.ok) return reply.code(result.submission==='unknown'?503:409).send(result);
    return {...result,session:sessionManager.getSession(session.id)};
  });

  app.post<{Params:{id:string}}>('/sessions/:id/move-project',async(req,reply)=>{
    if (!requirePermission(req,reply,'agent_api','write')) return reply;
    const body = projectMoveRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({error:'请指定来源项目、目标项目和当前会话标识'});
    const {source_project_id:source,target_project_id:target,expected_native_id:expected} = body.data;
    const session = sessionManager.getSession(req.params.id);
    const user = req.user!.id;
    if (!session || !canAccessSessionByRow(user,session)) return reply.code(404).send({error:'找不到此 agent'});
    if (!canMoveAgent(session,user,target)) return reply.code(403).send({error:'仅限有目标项目创建权限的管理员移动自己的 agent'});
    if (source === target || session.project_id !== source || nativeConversationId(session) !== expected)
      return reply.code(409).send({error:'项目或会话已变化，请刷新后重试'});
    const move = projectMovePlan(session,user,target);
    if (!move) return reply.code(404).send({error:'找不到目标项目'});
    const result = await sessionManager.newSessionConversation(session.id,undefined,undefined,expected,undefined,{move,brief:true});
    if (!result.ok) return reply.code(result.submission==='unknown'?503:409).send(result);
    return {...result,session:sessionManager.getSession(session.id)};
  });

  for(const action of ['compact','new-conversation'] as const)app.post<{Params:{id:string};Body?:{preference?:import('../services/agents/types.js').ModelPreference;expected_native_id?:unknown;environment_id?:unknown;brief?:boolean;preparation_ms?:number}}>(`/sessions/:id/${action}`,async(req,reply)=>{
    const session=sessionManager.getSession(req.params.id);
    if(!session||session.created_by_user_id!==req.user!.id||!canAccessSessionByRow(req.user!.id,session))return reply.code(404).send({error:'Session not found'});
    if(!requirePermission(req,reply,'agent_api','write'))return reply;
    if(req.user!.role!=='admin')return reply.code(403).send({error:'当前账号不可操作共享 Codex 服务'});
    const expected=req.body?.expected_native_id;
    if(expected!==undefined&&(typeof expected!=='string'||!expected||expected.length>2048))return reply.code(400).send({error:'Invalid expected_native_id'});
    const environment=req.body?.environment_id;
    if(environment!==undefined&&(typeof environment!=='string'||!environment||environment.length>128))return reply.code(400).send({error:'Invalid environment_id'});
    if(environment!==undefined&&(action!=='new-conversation'||typeof expected!=='string'))return reply.code(400).send({error:'Target environment requires expected_native_id'});
    if(req.body?.brief!==undefined && (action!=='new-conversation'||typeof req.body.brief!=='boolean'))
      return reply.code(400).send({error:'Invalid brief flag'});
    const preparationMs=req.body?.preparation_ms;
    if(preparationMs!==undefined && (!req.body?.brief || !Number.isSafeInteger(preparationMs) || preparationMs<0 || preparationMs>120000))
      return reply.code(400).send({error:'Invalid brief preparation duration'});
    const result=await (action==='compact'?sessionManager.compactSessionConversation(session.id,expected):sessionManager.newSessionConversation(session.id,req.body?.preference,undefined,expected as string|undefined,environment as string|undefined,{deferArchive:true,brief:req.body?.brief,...(preparationMs!==undefined?{preparationMs}:{}),autoHandoffUserId:req.user!.id}));
    if(!result.ok)return reply.code(result.submission==='unknown'?503:409).send({error:result.error,...result.submission?{submission:result.submission}:{}});
    return {...result,session:sessionManager.getSession(session.id)};
  });

  app.delete<{Params: {id: string}}>('/platform-ai/conversations/:id', {
    schema: {description:'Browser-only close and delete for one owned web agent or external channel conversation.'},
  }, async (req, reply) => {
    if (!browserCanCloseTab(req)) return reply.code(403).send({error:'删除渠道会话需要浏览器登录'});
    const chat = getConversation(req.params.id,true);
    if (!chat || !canReadChannelConversation(chat,req.user!.id) || !isChannelTabConversation(chat))
      return reply.code(404).send({error:'渠道会话不可访问'});
    if (!chat.session_id) {
      getDb().prepare('DELETE FROM platform_ai_conversations WHERE id=?').run(chat.id);
      return {ok:true};
    }
    const session = sessionManager.getSession(chat.session_id);
    if (!session || session.project_id || session.created_by_user_id !== chat.user_id)
      return reply.code(404).send({error:'渠道会话不可访问'});
    if (!deletions.closeTab(session.id,null,chat.user_id)) return reply.code(503).send({error:'删除请求较多，请稍后重试'});
    sessionAccessChanged(session.id);
    scheduledTasksChanged(chat.user_id);
    return reply.code(202).send({ok:true,accepted:true});
  });

  // Dashboard tab closure is accepted before the worker stops the session.
  app.delete<{ Params: { id: string }; Querystring: {stop?: string; background?: string; close_tab?: string} }>('/sessions/:id/record', {
    schema: { description: 'Dashboard and internal cleanup. The browser can use close_tab=true to close and permanently delete a project agent asynchronously. Other deletion modes require pausing enabled scheduled tasks first.' },
  }, async (req, reply) => {
    const { id } = req.params;
    const session = sessionManager.getSession(id);
    // Match the personal session list and close endpoint: monitoring access
    // does not grant permission to delete another user's conversation.
    const channelCleanup = ownsChannelCleanup(id,req.user!.id);
    if (!session || !channelCleanup &&
        (!userCanAccessSession(req.user!.id,session.id,'delete') || !canAccessSessionByRow(req.user!.id, session))) {
      return reply.status(404).send({ error: 'Session not found' });
    }
    if (req.query.close_tab !== undefined) {
      if (req.query.close_tab !== 'true' || req.query.stop !== undefined || req.query.background !== undefined) {
        return reply.code(400).send({error:'close_tab=true must be used by itself'});
      }
      if (!browserCanCloseTab(req)) return reply.code(403).send({error:'一键关闭并删除需要浏览器登录'});
      if ((!session.project_id && !channelCleanup) || !session.created_by_user_id) return reply.code(404).send({error:'agent not found'});
      if (!deletions.closeTab(id, session.project_id, session.created_by_user_id)) {
        return reply.code(503).send({error:'删除请求较多，请稍后重试'});
      }
      deferredReloads.get(id)?.();
      sessionAccessChanged(id);
      scheduledTasksChanged(session.created_by_user_id);
      return reply.code(202).send({ok:true,accepted:true});
    }
    if (sessionRecordDeletion(id)?.close_tab) return reply.code(409).send({error:'请重试关闭并永久删除'});
    if(req.query.stop!==undefined&&!['true','false'].includes(req.query.stop))return reply.status(400).send({error:'stop must be true or false'});
    if (req.query.background !== undefined && (req.query.background !== 'true' || req.query.stop !== 'true')) {
      return reply.code(400).send({error:'background=true requires stop=true'});
    }
    if (hasEnabledScheduledTasks(id)) return reply.code(409).send(scheduledTabCloseConflict);
    if (req.query.background === 'true') {
      const accept = () => reply.code(202).send({ok:true,accepted:true});
      if (sessionRecordDeletionState(id) === 'pending') return accept();
      let stop = stoppingForDeletion.get(id);
      if (!stop) {
        if (stoppingForDeletion.size >= 100) return reply.code(503).send({error:'删除请求较多，请稍后重试'});
        stop = (async () => {
          await sessionManager.killSession(id);
          await sessionManager.waitForStoppedSessionLifecycle(id);
        })().finally(() => stoppingForDeletion.delete(id));
        stoppingForDeletion.set(id, stop);
      }
      try { await stop; }
      catch { return reply.code(503).send({error:'停止会话失败，记录已保留，请重试'}); }
      if (sessionRecordDeletionState(id) === 'pending') return accept();
      if (hasEnabledScheduledTasks(id)) return reply.code(409).send(scheduledTabCloseConflict);
      if (!sessionManager.canQueueSessionRecordDeletion(id)) {
        return reply.code(409).send({error:'会话尚未停止，记录已保留，请重试'});
      }
      if (!deletions.enqueue(id)) return reply.code(503).send({error:'删除请求较多，会话记录已保留，请稍后重试'});
      if (session.project_id) removeSessionTabs(id, {projectId:session.project_id,userId:req.user!.id});
      return accept();
    }
    if (sessionRecordDeletionState(id) === 'pending') return reply.code(409).send({error:'会话正在后台删除'});
    if(req.query.stop==='true') {
      try {await sessionManager.killSession(id);await sessionManager.waitForStoppedSessionLifecycle(id);}
      catch {return reply.status(503).send({error:'停止会话失败，记录已保留，请重试'});}
    }
    if (hasEnabledScheduledTasks(id)) return reply.code(409).send(scheduledTabCloseConflict);
    const result = await purgeRecord(id);
    if (!result.ok) return reply.status(409).send({ error: result.error });
    return { ok: true };
  });

  // Queue only the selected ended records in the user's project history.
  app.post<{ Body?: { project_id?: unknown; session_ids?: unknown; platform_only_ids?: unknown } }>('/sessions/records/ended', async (req, reply) => {
    if (req.apiKeyGrants) return reply.code(403).send({ error: '批量删除会话记录需要浏览器登录' });
    const { project_id: projectId, session_ids: sessionIds, platform_only_ids: platformIds = [] } = req.body ?? {};
    if (typeof projectId !== 'string' || !projectId.trim() || !Array.isArray(sessionIds)
      || !sessionIds.length || sessionIds.length > SESSION_RECORD_DELETION_BATCH_LIMIT
      || sessionIds.some(id => typeof id !== 'string' || !id.trim() || id.length > 128)) {
      return reply.code(400).send({ error: `请选择要删除的会话记录，每次最多提交 ${SESSION_RECORD_DELETION_BATCH_LIMIT} 条` });
    }
    if (!Array.isArray(platformIds) || platformIds.length > sessionIds.length || platformIds.some(id => !sessionIds.includes(id))) {
      return reply.code(400).send({error:'仅清理平台记录的 ID 必须属于本次选择'});
    }
    const platformOnly = new Set(platformIds);
    const userId = req.user!.id;
    if (!userOwnsProject(userId, projectId)) return reply.code(404).send({ error: 'Project not found' });

    const acceptedIds: string[] = [];
    const rejectedIds: string[] = [];
    getDb().transaction(() => {
      for (const id of new Set<string>(sessionIds)) {
        const session = sessionManager.getSession(id);
        const eligible = session && session.project_id === projectId && session.created_by_user_id === userId
          && ['completed', 'failed', 'cancelled'].includes(session.status)
          && userCanAccessSession(userId, id, 'delete')
          && (platformOnly.has(id) ? agentForSession(session).identity.providerRemoved?.(session)
            : canUseSessionEnvironment(session, userId));
        if (!eligible) {
          rejectedIds.push(id);
          continue;
        }
        const existing = sessionRecordDeletion(id);
        const limited = platformOnly.has(id);
        const accepted = !existing?.close_tab && !(limited && sessionRecordArchiveTarget(id))
          && (existing?.state === 'pending' ? !!existing.platform_only === limited
            : sessionManager.canQueueSessionRecordDeletion(id) && deletions.enqueue(id, limited));
        (accepted ? acceptedIds : rejectedIds).push(id);
      }
    })();
    return reply.code(acceptedIds.length ? 202 : 200).send({ accepted_ids: acceptedIds, rejected_ids: rejectedIds });
  });

  // Bulk-delete this account's ended records for one project. The query is
  // deliberately ownership-scoped even for administrators: the regular project
  // UI is personal, while cross-account management belongs to /admin/monitor.
  app.delete<{ Querystring: { project_id?: string } }>('/sessions/records/ended', async (req, reply) => {
    const projectId = req.query.project_id;
    if (!projectId) return reply.status(400).send({ error: 'project_id is required' });
    if (!userOwnsProject(req.user!.id, projectId)) return reply.status(404).send({ error: 'Project not found' });

    const candidates = getDb().prepare(`
      SELECT id FROM sessions
      WHERE project_id = ? AND created_by_user_id = ?
        AND status IN ('completed', 'failed', 'cancelled')
      ORDER BY COALESCE(completed_at, created_at) DESC
    `).all(projectId, req.user!.id) as Array<{ id: string }>;

    let deleted = 0;
    let failed = 0;
    for (const { id } of candidates) {
      if (!userCanAccessSession(req.user!.id,id,'delete')) continue;
      const result = await purgeRecord(id);
      if (result.ok) deleted++;
      else failed++;
    }
    return { ok: failed === 0, deleted, failed };
  });

  /* ---- Claude on-disk conversation history (keyed by project path) ---- */

  // Resolve { projectPath, projectId } from a query/body, enforcing ownership.
  function resolveProject(userId: string, pid?: string, ppath?: string): { ok: true; path: string; id: string | null } | { ok: false; code: number; error: string } {
    if (pid) {
      if (!userCanUseToolForProject(userId, pid, 'session', 'claude')) {
        return { ok: false, code: 404, error: 'Project not found' };
      }
      const p = getDb().prepare('SELECT path FROM projects WHERE id = ?').get(pid) as { path: string } | undefined;
      if (!p?.path) return { ok: false, code: 404, error: 'Project path not found' };
      return { ok: true, path: p.path, id: pid };
    }
    if (ppath) {
      const p = getDb().prepare('SELECT id FROM projects WHERE path = ?').get(ppath) as { id: string } | undefined;
      if (!p?.id || !userCanUseToolForProject(userId, p.id, 'session', 'claude')) {
        return { ok: false, code: 404, error: 'Project not found' };
      }
      return { ok: true, path: ppath, id: p?.id ?? null };
    }
    return { ok: false, code: 400, error: 'project_id or project_path is required' };
  }

  function inaccessiblePrivateClaudeHistory(projectId: string | null, userId: string) {
    const rows = getDb().prepare(`
      SELECT claude_session_id AS id FROM sessions
      WHERE project_id IS ? AND (private_knowledge_state='isolated' OR (private_knowledge_state='used' AND created_by_user_id IS NOT ?)) AND claude_session_id IS NOT NULL
    `).all(projectId, userId) as { id: string }[];
    return new Set(rows.map(row => row.id));
  }

  // List a project's Claude conversation logs, with live AgentManager status.
  app.get<{ Querystring: { project_id?: string; project_path?: string } }>('/sessions/claude-history', async (req, reply) => {
    const r = resolveProject(req.user!.id, req.query.project_id, req.query.project_path);
    if (!r.ok) return reply.status(r.code).send({ error: r.error });

    const history=await scanClaudeHistory(r.path);
    const current=resolveProject(req.user!.id,req.query.project_id,req.query.project_path);
    if(!stillAuthorizedRead(req)||!current.ok||current.id!==r.id||current.path!==r.path)
      return reply.code(403).send({error:'项目访问权限已变更'});
    const privateHistory = inaccessiblePrivateClaudeHistory(r.id, req.user!.id);
    let items = history.filter(item => !privateHistory.has(item.uuid));
    if (!isAdmin(req.user!.id)) {
      const ownRows = getDb().prepare(`
        SELECT DISTINCT claude_session_id AS uuid
        FROM sessions
        WHERE project_id = ? AND created_by_user_id = ? AND claude_session_id IS NOT NULL
      `).all(r.id, req.user!.id) as { uuid: string }[];
      const ownUuids = new Set(ownRows.map((row) => row.uuid));
      items = items.filter((item) => ownUuids.has(item.uuid));
    }
    const liveByUuid = new Map<string, { id: string; status: string }>();
    if (items.length && r.id) {
      const uuids = items.map((i) => i.uuid);
      const rows = (isAdmin(req.user!.id)
        ? getDb().prepare(`SELECT id, status, claude_session_id FROM sessions WHERE project_id = ? AND claude_session_id IN (${uuids.map(() => '?').join(',')})`).all(r.id, ...uuids)
        : getDb().prepare(`SELECT id, status, claude_session_id FROM sessions WHERE project_id = ? AND created_by_user_id = ? AND claude_session_id IN (${uuids.map(() => '?').join(',')})`).all(r.id, req.user!.id, ...uuids)) as { id: string; status: string; claude_session_id: string }[];
      for (const row of rows) liveByUuid.set(row.claude_session_id, { id: row.id, status: row.status });
    }
    const sessions = items.map((i) => {
      const l = liveByUuid.get(i.uuid);
      return { ...i, liveSessionId: l?.id ?? null, liveStatus: l?.status ?? null };
    });
    return { projectId: r.id, sessions };
  });

  // Resume a Claude conversation log by uuid (creates a fresh live session).
  app.post<{ Body: { project_id?: string; project_path?: string; claude_session_id?: string; title?: string } }>('/sessions/resume-claude', async (req, reply) => {
    const body = (req.body || {}) as { project_id?: string; project_path?: string; claude_session_id?: string; title?: string };
    if (!body.claude_session_id) return reply.status(400).send({ error: 'claude_session_id is required' });
    const usage = getUserTabUsage(req.user!.id);
    if (!usage.allowed) return reply.status(429).send({ error: `已达到活动 agent 上限（${usage.limit}）` });
    const r = resolveProject(req.user!.id, body.project_id, body.project_path);
    if (!r.ok) return reply.status(r.code).send({ error: r.error });
    if (inaccessiblePrivateClaudeHistory(r.id, req.user!.id).has(body.claude_session_id))
      return reply.status(404).send({ error: 'Conversation not found' });
    if (!isAdmin(req.user!.id)) {
      const own = getDb().prepare(`
        SELECT 1 FROM sessions
        WHERE project_id = ? AND created_by_user_id = ? AND claude_session_id = ?
      `).get(r.id, req.user!.id, body.claude_session_id);
      if (!own) return reply.status(404).send({ error: 'Conversation not found' });
    }
    try {
      const session = await sessionManager.resumeClaudeSession(r.path, r.id, body.claude_session_id, body.title || 'Resumed session', req.user!.id);
      return { ok: true, session };
    } catch (err: any) {
      return reply.status(500).send({ error: `Failed to resume: ${err?.message || 'unknown error'}` });
    }
  });

  // Permanently delete a Claude conversation log (+ any AM record bound to it).
  app.delete<{ Params: { uuid: string }; Querystring: { project_id?: string; project_path?: string } }>('/sessions/claude-history/:uuid', async (req, reply) => {
    const r = resolveProject(req.user!.id, req.query.project_id, req.query.project_path);
    if (!r.ok) return reply.status(r.code).send({ error: r.error });
    if (!isAdmin(req.user!.id)) {
      const own = getDb().prepare(`
        SELECT 1 FROM sessions
        WHERE project_id = ? AND created_by_user_id = ? AND claude_session_id = ?
      `).get(r.id, req.user!.id, req.params.uuid);
      if (!own) return reply.status(404).send({ error: 'Conversation not found' });
    }
    if (!NATIVE_SESSION_ID_RE.test(req.params.uuid) || inaccessiblePrivateClaudeHistory(r.id, req.user!.id).has(req.params.uuid))
      return reply.code(404).send({error:'Conversation log not found'});
    const rows=getDb().prepare("SELECT * FROM sessions WHERE project_id=? AND claude_session_id=?")
      .all(r.id,req.params.uuid) as Array<NonNullable<ReturnType<typeof sessionManager.getSession>>>;
    if(rows.some(row=>['running','detached','launching','pending','released'].includes(row.status)||sessionManager.isSessionActive(row.id)))
      return reply.code(409).send({error:'请先停止原生会话'});
    const owned=rows.filter(row=>row.created_by_user_id===req.user!.id||isAdmin(req.user!.id));
    if(owned.length){
      for(const row of owned){
        const result=await purgeRecord(row.id);
        if(!result.ok)return reply.code(409).send({error:result.error});
      }
      return {ok:true};
    }
    const context={nativeId:req.params.uuid,projectPath:r.path,session:{agent_id:'claude',project_path:r.path}};
    const recordDelete=beginSessionAction(context,'delete');
    try {
      await flushSessionFactsBeforeDelete(context);
      if(!deleteClaudeSession(r.path,req.params.uuid)){recordDelete('failed');return reply.code(404).send({error:'Conversation log not found'});}
    } catch {
      recordDelete('unknown');
      return reply.code(409).send({error:'原生会话用量未能持久化，记录已保留'});
    }
    recordDelete('completed');
    return { ok: true };
  });

  // Create and start a new session (or plain terminal)
  app.post<{
    Body: {
      project_path: string;
      task?: string;
      project_id?: string;
      mode?: 'session' | 'terminal';
      cli_type?: string;
      environment_id?: string;
      client_id?: string;
      tab_name?: string;
      allow_private_knowledge?: boolean;
      launch_preference?: { model_id?: string; reasoning_effort?: string; service_tier?: string };
      background_start?: boolean;
    };
  }>('/sessions', async (req, reply) => {
    const { project_path, task, project_id, mode, cli_type, client_id } = req.body as any;
    if(client_id!==undefined&&(typeof client_id!=='string'||!/^[a-zA-Z0-9_-]{1,100}$/.test(client_id)))return reply.status(400).send({error:'Invalid client_id'});
    const { allow_private_knowledge: allowPrivateKnowledge, background_start: backgroundStart } = req.body;
    if (backgroundStart !== undefined && (typeof backgroundStart !== 'boolean' || backgroundStart &&
        (mode === 'terminal' || typeof task === 'string' && task.trim())))
      return reply.code(400).send({error:'background_start applies to idle agent creation only'});
    if (allowPrivateKnowledge !== undefined && (typeof allowPrivateKnowledge !== 'boolean' || mode === 'terminal'))
      return reply.code(400).send({error:'个人记忆与 Skill 选项仅适用于会话模式'});
    const cliType = getAgent(cli_type||'claude').descriptor.id;
    if (mode !== undefined && mode !== 'session' && mode !== 'terminal') return reply.status(400).send({ error: 'mode must be session or terminal' });
    const environmentId=(req.body as {environment_id?:unknown}).environment_id;
    const environmentCapability=getAgent(cliType).environment;
    if(environmentId!==undefined){if(typeof environmentId!=='string'||mode==='terminal')return reply.code(400).send({error:'环境仅适用于会话模式'});if(cliType!=='codex'&&!environmentCapability)return reply.code(400).send({error:'当前 Agent 不支持选择环境'});try{assertEnvironmentUse(cliType,environmentId,req.user!.id);}catch{return reply.code(403).send({error:'无权使用所选环境'});}}
    if(cliType==='codex'&&mode!=='terminal'&&environmentId===undefined){try{assertEnvironmentUse('codex','native',req.user!.id);}catch{return reply.code(403).send({error:'无权使用默认 Codex 环境，请选择已授权的账号环境'});}}
    const requestedMode = mode === 'terminal' ? 'terminal' : 'session';
    if(requestedMode==='session'&&!getAgent(cliType).descriptor.capabilities.launch)return reply.code(409).send({error:'此 Agent 不支持创建会话'});
    const usage = getUserTabUsage(req.user!.id);
    if (!usage.allowed) return reply.status(429).send({ error: `已达到活动 agent 上限（${usage.limit}）` });

    if (!project_path) return reply.status(400).send({ error: 'project_path is required' });

    let resolvedProjectId = project_id || null;
    let canonicalProjectPath: string;
    if (resolvedProjectId) {
      const row = getDb().prepare('SELECT id, path FROM projects WHERE id = ?').get(resolvedProjectId) as { id: string; path: string } | undefined;
      if (!row || !userCanUseToolForProject(req.user!.id, resolvedProjectId, requestedMode, requestedMode === 'terminal' ? 'claude' : cliType)) {
        return reply.status(403).send({ error: 'Project not found or not yours' });
      }
      if (project_path !== row.path) {
        return reply.status(400).send({ error: 'project_path does not match project_id' });
      }
      canonicalProjectPath = row.path;
    } else {
      const row = getDb().prepare('SELECT id, path FROM projects WHERE path = ?').get(project_path) as { id: string; path: string } | undefined;
      if (!row || !userCanUseToolForProject(req.user!.id, row.id, requestedMode, requestedMode === 'terminal' ? 'claude' : cliType)) {
        return reply.status(403).send({ error: 'Project not found or not yours' });
      }
      resolvedProjectId = row.id;
      canonicalProjectPath = row.path;
    }

    if (mode === 'terminal') {
      const session = sessionManager.createSession(canonicalProjectPath, 'Terminal', resolvedProjectId, 'claude', req.user!.id, 'terminal');
      registerPendingSpawn(session.id, { projectPath: canonicalProjectPath, task: 'Terminal', mode: 'terminal', projectId: resolvedProjectId });
      return { ok: true, session };
    }

    if (task !== undefined && typeof task !== 'string') return reply.status(400).send({ error: 'task must be a string' });
    const initialTask = task ?? '';
    const {tab_name: tabName, launch_preference: requested} = req.body;
    if(tabName!==undefined && (typeof tabName!=='string'||!tabName.trim()||tabName.length>120))
      return reply.code(400).send({error:'无效的 agent 名称'});
    let launchPreference;
    if(requested!==undefined){
      if(!requested||typeof requested!=='object'||Array.isArray(requested)||
          Object.entries(requested).some(([key,value])=>!['model_id','reasoning_effort','service_tier'].includes(key)||typeof value!=='string'||value.length>160))
        return reply.code(400).send({error:'无效的启动配置'});
      const validate=getAgent(cliType).launch.validateCollaborationLaunch;
      if(!validate)return reply.code(409).send({error:'当前 Agent 不支持指定启动配置'});
      const checked=await validate(req.user!.id,resolvedProjectId,{agent_id:cliType,environment_id:environmentId as string|undefined,...requested});
      if(!checked.preference)return reply.code(409).send({error:checked.error||'启动配置不可用'});
      launchPreference=checked.preference;
    }

    const parent = agentDocsParent(req.user!.id, resolvedProjectId);
    const session = sessionManager.createSession(canonicalProjectPath, initialTask, resolvedProjectId, cliType, req.user!.id, 'session', parent);
    if (allowPrivateKnowledge === false)
      getDb().prepare("UPDATE sessions SET private_knowledge_state='disabled' WHERE id=?").run(session.id);
    if(tabName)rememberNewTabName(session.id,req.user!.id,resolvedProjectId,tabName.trim());
    if(launchPreference)saveModelPreference(req.user!.id,session.id,launchPreference);
    // The first managed Claude input predates its JSONL file. Preserve the
    // browser identity now so durable history can merge its echo immediately.
    if(client_id&&initialTask.trim()&&cliType==='claude'&&getAgent(cliType).input.supportsInitialClientIdentity) {
      await (await import('../services/conversation-input-links.js')).rememberConversationInput(
        session.id,
        {...session,cli_type:'claude',project_path:canonicalProjectPath},
        client_id,
        initialTask,
      ).catch(()=>{});
    }
    const storedEnvironmentId=typeof environmentId==='string'
      ? getAgent(cliType).environment?.storageId?.(environmentId)||environmentId
      : undefined;
    if(storedEnvironmentId)getDb().prepare('UPDATE sessions SET agent_environment_id=? WHERE id=?').run(storedEnvironmentId,session.id);
    const adapter=getAgent(cliType);
    const pending=sessionManager.getSession(session.id)!;
    if(adapter.descriptor.sessionHost==='managed'||adapter.launch.managedAvailable?.(pending)){
      const launch = () => sessionManager.spawnSession(session.id,canonicalProjectPath,initialTask,120,40,cliType,client_id);
      const fail = () => getDb().prepare(`UPDATE sessions SET status='failed',completed_at=datetime('now'),updated_at=datetime('now')
        WHERE id=? AND status IN ('pending','launching')`).run(session.id).changes > 0;
      if (backgroundStart) {
        getDb().prepare("UPDATE sessions SET status='launching',agent_session_host='managed' WHERE id=?").run(session.id);
        const starting = sessionManager.getSession(session.id)!;
        const job = launch().catch(error => {
          if (!fail()) return;
          sessionManager.broadcastSessionLifecycle(session.id);
          const notice = notificationSession(session.id);
          if (notice) putNotification(notice,{source_id:'session:startup',kind:'error',state:'pending',
            title:'Agent 启动失败',body:error instanceof Error?error.message:'请检查 Agent 连接后重试。'});
        }).catch(error => app.log.error({err:error,session_id:session.id},'Record background Agent launch failure'))
          .finally(() => startingSessions.delete(job));
        startingSessions.add(job);
        return reply.code(202).send({ok:true,session:{...starting,...presentAgentSession(starting),...sessionAccountLabels()(starting)}});
      }
      try { await launch(); }
      catch (error) {
        fail();
        return reply.code(409).send({error:error instanceof Error?error.message:'会话启动失败'});
      }
    } else registerPendingSpawn(session.id, { projectPath: canonicalProjectPath, task: initialTask, mode: 'session', projectId: resolvedProjectId, cliType });

    const created = sessionManager.getSession(session.id);
    if (!created || !canUseSessionEnvironment(created, req.user!.id)) return {ok:true,session:created};
    return {ok:true,session:{...created,...sessionAccountLabels()(created)}};
  });

  // Kill a session — never blocks longer than 3s
  app.delete<{
    Params: { id: string }; Querystring: { close_tab?: string };
  }>('/sessions/:id', async (req, reply) => {
    const id = req.params.id;
    const session = sessionManager.getSession(id);
    // Viewing and terminating are separate permissions. Administrators may
    // inspect another user's session for monitoring, but closing a tab must
    // never stop a process owned by that other user.
    if (!session || isAdmin(req.user!.id) && session.created_by_user_id !== req.user!.id ||
      !userCanAccessSession(req.user!.id,id,'write')) {
      return reply.status(404).send({ error: 'Session not found' });
    }
    if (req.query.close_tab !== undefined && !['true', 'false'].includes(req.query.close_tab)) {
      return reply.code(400).send({ error: 'close_tab must be true or false' });
    }
    const closeTab = req.query.close_tab === 'true';
    if (closeTab && hasEnabledScheduledTasks(id)) return reply.code(409).send(scheduledTabCloseConflict);
    let killTimeout: ReturnType<typeof setTimeout> | null = null;
    const recordClose=beginSessionAction(sessionAgentContext(session),'close');
    let confirmed=true;
    try {
      const killed = await Promise.race([
        sessionManager.killSession(id),
        new Promise<boolean>((resolve) => { killTimeout = setTimeout(() => {
          confirmed=false;
          console.log(`[KILL] Session ${id} kill timed out after 3s, forcing DB update`);
          try {
            resolve(sessionManager.markSessionCancelledIfProcessBearing(id));
          } catch {
            resolve(false);
          }
        }, 3000); }),
      ]);
      if (killTimeout) clearTimeout(killTimeout);
      if (!killed) {recordClose('failed');return reply.status(404).send({ error: 'Session not found or not running' });}
    } catch (error) {
      confirmed=false;
      if (killTimeout) clearTimeout(killTimeout);
      try {
        if (!sessionManager.markSessionCancelledIfProcessBearing(id)) {
          recordClose('unknown');
          return reply.status(500).send({ error: 'Failed to stop session' });
        }
      } catch {
        recordClose('unknown');
        return reply.status(500).send({ error: 'Failed to stop session' });
      }
    }
    recordClose(confirmed?'accepted':'unknown');
    if (closeTab) {
      if (hasEnabledScheduledTasks(id)) return reply.code(409).send(scheduledTabCloseConflict);
      if (session.project_id) removeSessionTabs(id, { projectId: session.project_id, userId: req.user!.id });
    }
    return { ok: true };
  });

  // Concise context summary for cross-session awareness (low token cost)
  app.get('/context', async (req) => {
    const running = sessionManager.listSessionsForUser(req.user!.id, 'running').filter((session) => canAccessSessionByRow(req.user!.id, session));
    if (running.length === 0) return { active: false, summary: 'No active sessions in Agents.' };

    const sessions = running.map(s => {
      const tracker = getTracker(s.id);
      const state = tracker?.state;
      const mins = s.started_at ? Math.round((Date.now() - new Date(s.started_at).getTime()) / 60000) : 0;
      return `${s.id}: "${s.task.slice(0, 80)}" [${state?.processState ?? 'unknown'}] ${mins}m`;
    });

    return { active: true, count: running.length, sessions };
  });

  // Reconnect to a detached tmux session
  app.post<{
    Params: { id: string };
  }>('/sessions/:id/reconnect', async (req, reply) => {
    const session = sessionManager.getSession(req.params.id);
    if (!session || !canAccessSessionByRow(req.user!.id, session)) return reply.status(404).send({ error: 'Session not found' });

    const reconnected = await attachExistingSession(req.params.id);
    if (!reconnected) return reply.status(409).send({ error: '未能连接现有终端；请查看原始终端状态，进程已退出时需恢复会话。' });
    return { ok: true, session: sessionManager.getSession(req.params.id) };
  });

  // Paginated PTY output (stored in SQLite)
  app.get<{
    Params: { id: string };
    Querystring: { before?: string; limit?: string };
  }>('/sessions/:id/output', async (req, reply) => {
    const session = sessionManager.getSession(req.params.id);
    if (!session || !canAccessSessionByRow(req.user!.id, session)) return reply.status(404).send({ error: 'Session not found' });

    const before = req.query.before ? parseInt(req.query.before, 10) : undefined;
    const limit = Math.min(parseInt(req.query.limit || '500', 10) || 500, 2000);

    return sessionManager.querySessionOutput(req.params.id, { before, limit });
  });

  // Rendered terminal history — replays PTY data through a headless terminal,
  // processing resize markers so the terminal dimensions match the original
  // session at every point. This ensures TUI cursor movements render correctly.
  app.get<{
    Params: { id: string };
    Querystring: { cols?: string; rows?: string };
  }>('/sessions/:id/rendered-output', async (req, reply) => {
    const session = sessionManager.getSession(req.params.id);
    if (!session || !canAccessSessionByRow(req.user!.id, session)) return reply.status(404).send({ error: 'Session not found' });

    // Fallback dimensions if no resize markers exist
    const fallbackCols = Math.min(parseInt(req.query.cols || '120', 10) || 120, 300);
    const fallbackRows = Math.min(parseInt(req.query.rows || '40', 10) || 40, 200);

    // Load PTY chunks (including resize markers). Cap at 50k chunks to
    // prevent the headless terminal from choking on very large sessions.
    const allChunks = sessionManager.querySessionOutput(req.params.id, { limit: 50000 });

    // Replay data gone (an ended session — pty_output was deleted on exit)?
    // Fall back to the final-screen snapshot captured when the session closed,
    // so it can still be restored to how it looked at the end.
    if (allChunks.chunks.length === 0) {
      const snap = sessionManager.getSessionSnapshot(req.params.id);
      return { rendered: snap?.rendered ?? '' };
    }

    // Separate resize markers from data chunks. Find first resize to set
    // initial dimensions, then build ordered segments.
    let initCols = fallbackCols;
    let initRows = fallbackRows;

    // Find the first resize marker to use as initial dimensions
    for (const chunk of allChunks.chunks) {
      if (chunk.data.startsWith(RESIZE_MARKER)) {
        const parts = chunk.data.slice(RESIZE_MARKER.length).split(',');
        initCols = parseInt(parts[0], 10) || fallbackCols;
        initRows = parseInt(parts[1], 10) || fallbackRows;
        break;
      }
    }

    const term = new HeadlessTerminal({
      cols: initCols, rows: initRows, scrollback: 200000, allowProposedApi: true,
    });
    const serializeAddon = new SerializeAddon();
    term.loadAddon(serializeAddon);

    // Process chunks sequentially, resizing when markers are encountered.
    // Write in bounded batches (~512KB) so the headless terminal's internal
    // write queue can drain properly — one giant multi-MB write can stall.
    const MAX_BATCH = 512 * 1024;
    const rendered = await new Promise<string>((resolve) => {
      let idx = 0;

      function processNext() {
        let batchData = '';
        while (idx < allChunks.chunks.length) {
          const chunk = allChunks.chunks[idx];
          if (chunk.data.startsWith(RESIZE_MARKER)) {
            // Flush accumulated data first, then resize
            if (batchData) {
              term.write(batchData);
              batchData = '';
            }
            const parts = chunk.data.slice(RESIZE_MARKER.length).split(',');
            const newCols = parseInt(parts[0], 10);
            const newRows = parseInt(parts[1], 10);
            if (newCols > 0 && newRows > 0) {
              term.resize(newCols, newRows);
            }
            idx++;
            continue;
          }
          batchData += chunk.data;
          idx++;
          // Flush when batch exceeds size limit — use callback to chain next batch
          if (batchData.length >= MAX_BATCH) {
            term.write(batchData, () => processNext());
            return;
          }
        }

        // Flush remaining data then finalize. Always use the callback form
        // to drain the async write queue — previous term.write() calls (at
        // resize boundaries) may still be pending.
        term.write(batchData, () => finalize());
      }

      function finalize() {
        const result = serializeAddon.serialize();
        term.dispose();

        // Collapse runs of blank lines to max 1
        const isBlank = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, '').trim() === '';
        const lines = result.split('\n');
        const collapsed: string[] = [];
        let blankRun = 0;
        for (const line of lines) {
          if (isBlank(line)) {
            blankRun++;
            if (blankRun <= 1) collapsed.push('');
          } else {
            blankRun = 0;
            collapsed.push(line);
          }
        }
        // Strip leading/trailing blanks
        while (collapsed.length > 0 && collapsed[0] === '') collapsed.shift();
        while (collapsed.length > 0 && collapsed[collapsed.length - 1] === '') collapsed.pop();
        resolve(collapsed.join('\n'));
      }

      processNext();
    });

    return { rendered };
  });


};
