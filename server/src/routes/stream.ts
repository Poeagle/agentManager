import {sessionAgentId} from '../services/agents/registry.js';
import {isPrivateKnowledge} from '../services/shared-knowledge.js';
import {canUseSessionEnvironment} from '../services/agents/environment-access.js';
import {nativeConversationId} from '../services/session-identity.js';
import type {AgentSession} from '../services/agents/types.js';
import {FastifyPluginAsync} from 'fastify';
import {subscribe,codexAccountStatusUpdatedEvent,codexInsightsUpdatedEvent,providerUsageEvent} from '../services/event-store.js';
import {readSessionCookie,isAdmin,userOwnsProject,userOwnsSession,userCanUseSessionTool} from '../auth.js';
import {getDb} from '../db/index.js';
import {personalQuestionRuntime} from '../services/question-attention.js';
import {registerRequestConnection} from '../services/user-connections.js';
import {userHasPermission} from '../services/rbac.js';
import {featureLimits, type Feature} from '../services/feature-permissions.js';
import {dailyUsageEvent} from '../services/user-daily-usage.js';
import {quotaHandoffEvent} from '../services/conversation-quota-handoff.js';

/**
 * WebSocket stream for real-time events to the dashboard.
 * Each connection only receives events for projects owned by the logged-in user.
 */
export const streamRoutes: FastifyPluginAsync = async (app) => {
  app.get('/stream', { websocket: true }, (socket, req) => {
    const userId = req.user?.id;
    if (!userId || !registerRequestConnection(req, socket, true)) return;
    const browser = !!readSessionCookie(req) && !req.headers.authorization;
    // Role and personal policy changes close the user's active connections.
    const limits = featureLimits(userId);
    const eventFeatures:Record<string,Feature> = {
      [providerUsageEvent]:'usage',
      [dailyUsageEvent]:'usage', [codexAccountStatusUpdatedEvent]:'usage', [codexInsightsUpdatedEvent]:'usage',
      'notification.changed':'notifications','scheduled-task.changed':'scheduled','program-log.changed':'scheduled','feedback.changed':'feedback',
      'knowledge.changed':'knowledge','knowledge.published':'knowledge','session.controls':'session_controls',
    };
    const unsubscribe = subscribe((event: any) => {
      if (limits[eventFeatures[event.type]]==='none') return;
      // Internal recovery observation; personalized notifications carry the UI update.
      if(event.type==='session.retry'||event.type===quotaHandoffEvent)return;
      if (event.type === codexAccountStatusUpdatedEvent || event.type === codexInsightsUpdatedEvent || event.type===providerUsageEvent) {
        if (browser && userHasPermission(userId, 'agent_api') &&
          (event.type === codexAccountStatusUpdatedEvent || isAdmin(userId))) {
          socket.send(JSON.stringify(event));
        }
        return;
      }
      if (event.type === dailyUsageEvent) {
        if (browser && JSON.parse(event.data || '{}').user_id === userId) socket.send(JSON.stringify(event));
        return;
      }
      if (event.type === 'session.record-deletion') {
        try { if (JSON.parse(event.data || '{}').user_id === userId) socket.send(JSON.stringify(event)); } catch { /* Closed socket or malformed event. */ }
        return;
      }
      if(event.type==='session.access.changed'){
        try{const data=JSON.parse(event.data||'{}');if(data.targetUserId===userId||data.actorUserId===userId)socket.send(JSON.stringify(event));}catch{/* Closed socket or malformed event. */}
        return;
      }
      if(event.type==='project.access.changed'){
        try{const data=JSON.parse(event.data||'{}');if(data.targetUserId===userId||data.actorUserId===userId)socket.send(JSON.stringify(event));}catch{/* Closed socket or malformed event. */}
        return;
      }
      if (event.type === 'program-log.changed' && (!browser || socket.bufferedAmount > 1024 * 1024)) return;
      if(event.type==='notification.changed'||event.type==='scheduled-task.changed'||event.type==='program-log.changed'){
        try{const data=JSON.parse(event.data||'{}');if(data.user_id!==userId||!userHasPermission(userId,'agent_api'))return;socket.send(JSON.stringify(event));}catch{/* Closed socket or malformed event. */}
        return;
      }
      if (event.type === 'feedback.changed') {
        if (browser && JSON.parse(event.data || '{}').user_id === userId && userHasPermission(userId, 'agent_api')) socket.send(JSON.stringify(event));
        return;
      }
      if(event.type==='knowledge.changed'){
        try {
          if(JSON.parse(event.data||'{}').user_id===userId && userHasPermission(userId,'agent_api') &&
            userOwnsProject(userId,event.project_id) && userOwnsSession(userId,event.session_id)) socket.send(JSON.stringify(event));
        } catch { /* Closed socket or malformed event. */ }
        return;
      }
      if (event.type === 'knowledge.published') {
        const { scope, user_id: owner } = JSON.parse(event.data || '{}');
        if (isPrivateKnowledge(scope) && owner !== userId) return;
        if (userHasPermission(userId, 'agent_api') && (!event.project_id || userOwnsProject(userId, event.project_id))) {
          socket.send(JSON.stringify(event));
        }
        return;
      }
      if(event.session_id){const s=getDb().prepare('SELECT agent_id,cli_type,agent_environment_id FROM sessions WHERE id=?').get(event.session_id) as AgentSession|undefined;if(s&&!canUseSessionEnvironment(s,userId))return;}
      if (event.type === 'session.lifecycle') {
        const row = getDb().prepare('SELECT agent_id, cli_type, mode FROM sessions WHERE id = ?').get(event.session_id) as { cli_type: string | null; mode: string } | undefined;
        if (!row || !userCanUseSessionTool(userId, event.session_id, sessionAgentId(row), row.mode === 'terminal' ? 'terminal' : 'session')) return;
      }
      if(event.type==='session.native-children'){
        const row=getDb().prepare('SELECT * FROM sessions WHERE id=?').get(event.session_id) as (AgentSession&{mode:string})|undefined;
        if(!row||!userHasPermission(userId,'agent_api')||!userCanUseSessionTool(userId,event.session_id,sessionAgentId(row),row.mode==='terminal'?'terminal':'session'))return;
        try{
          const data=JSON.parse(event.data);
          if(data.native_id===nativeConversationId(row)&&data.environment_id===(row.agent_environment_id??null))socket.send(JSON.stringify(event));
        }catch{/* Ignore malformed or stale bindings. */}
        return;
      }
      if(event.type==='session.runtime'){
        const row=getDb().prepare('SELECT * FROM sessions WHERE id=?').get(event.session_id) as (AgentSession&{mode:string})|undefined;
        if(!row||!userCanUseSessionTool(userId,event.session_id,sessionAgentId(row),row.mode==='terminal'?'terminal':'session'))return;
        try{const {runtime}=JSON.parse(event.data);if(runtime?.session_id!==nativeConversationId(row))return;
          socket.send(JSON.stringify({...event,data:JSON.stringify({runtime:personalQuestionRuntime(runtime,userId)})}));
        }catch{/* Ignore malformed or stale bindings. */}return;
      }
      // Host telemetry has the same read permission as its REST endpoint.
      if (event.type === 'server.resources' && !userHasPermission(userId, 'monitor')) return;
      // Administrator tab-management events are private to the affected user
      // (administrators also receive them so their monitor refreshes).
      if (event.type === 'user.tab_state') {
        let data: { targetUserId?: string } = {};
        try { data = event.data ? JSON.parse(event.data) : {}; } catch { /* ignore malformed data */ }
        if (!userId || (!isAdmin(userId) && data.targetUserId !== userId)) return;
        try { socket.send(JSON.stringify(event)); } catch { /* socket closed */ }
        return;
      }
      // Only forward events belonging to the user's projects. Events without a
      // project_id are system-level (e.g. pings) and pass through.
      if (event.project_id && (!userId || !userOwnsProject(userId, event.project_id))) return;
      if (event.project_id && userId && !isAdmin(userId)) {
        const row=event.session_id?getDb().prepare('SELECT agent_id,cli_type,mode FROM sessions WHERE id=?').get(event.session_id) as {cli_type:string|null;mode:string}|undefined:undefined;
        if(!row||!userCanUseSessionTool(userId,event.session_id,sessionAgentId(row),row.mode==='terminal'?'terminal':'session'))return;
      }
      try {
        socket.send(JSON.stringify(event));
      } catch {
        // Socket closed
      }
    });

    // Heartbeat: a periodic ping keeps idle reverse proxies / SSH tunnels from
    // dropping the connection, and gives the client a liveness signal so it can
    // detect a silent drop (no close frame) and reconnect. Cleared on close.
    const heartbeat = setInterval(() => {
      try {
        socket.ping();
        socket.send(JSON.stringify({ type: 'ping', timestamp: new Date().toISOString() }));
      } catch {
        // Socket closed mid-send
      }
    }, 25000);

    socket.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });

    // Send initial handshake
    socket.send(JSON.stringify({ type: 'connected', timestamp: new Date().toISOString() }));
  });
};
