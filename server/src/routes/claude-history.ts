import type {FastifyInstance} from 'fastify';
import {getDb} from '../db/index.js';
import {isAdmin,stillAuthorizedRead,userCanUseToolForProject,getUserTabUsage} from '../auth.js';
import * as sessionManager from '../services/session-manager.js';
import {scanProjectHistory} from '../services/session-scanner.js';
import {deleteClaudeSession} from '../services/agents/claude/archive.js';
import {beginSessionAction,flushSessionFactsBeforeDelete} from '../services/session-statistics.js';
import {NATIVE_SESSION_ID_RE} from '../services/agents/native-identifiers.js';

// Published history endpoints identify a Claude log by UUID. Only this
// compatibility boundary knows their schema. Resume uses the common lifecycle.
export function registerClaudeHistory(app: FastifyInstance, purgeRecord: typeof sessionManager.purgeSessionRecord) {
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

    const history=(await scanProjectHistory('claude',r.path)).map(({nativeId,...item})=>({...item,uuid:nativeId}));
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
      const session = await sessionManager.resumeAgentConversation(r.path, r.id, 'claude', body.claude_session_id, body.title || 'Resumed session', req.user!.id);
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
}
