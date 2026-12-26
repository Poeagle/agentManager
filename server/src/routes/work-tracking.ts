import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { managedTabTransport, requestSessionUser, userCanUseSessionTool } from '../auth.js';
import { getDb } from '../db/index.js';
import { agentForSession } from '../services/agents/index.js';
import { canReadNotifications, notificationSession } from '../services/notifications.js';
import { requirePermission } from '../services/rbac.js';

const id = z.string().min(1).max(256);
const review = z.object({task_id:id, result_id:id}).strict();

function owns(user:string, sessionId:string, write=false) {
  const session = notificationSession(sessionId);
  return !!session && canReadNotifications(session,user) && (!write ||
    userCanUseSessionTool(user,sessionId,agentForSession(session).descriptor.id,
      session.mode === 'terminal' ? 'terminal' : 'session','write'));
}

function browser(req:FastifyRequest) {
  return !managedTabTransport(req) && requestSessionUser(req)?.id === req.user!.id;
}

// Match only explicit reply edges in the opposite direction. The seven-day
// body deadline applies even if the next housekeeping write hasn't happened.
function assignments(session:string, task:string|null=null) {
  return getDb().prepare(`
    SELECT t.id,t.created_at,t.status,t.source_tab_id=@session outgoing,
      CASE WHEN t.source_tab_id=@session THEN t.target_tab_id ELSE t.source_tab_id END peer,
      CASE WHEN t.created_at>=datetime('now','-7 days') THEN t.content END body,
      b.deadline,r.id result_id,r.status result_status,r.reviewed_at,r.reviewed_by,
      CASE WHEN r.created_at>=datetime('now','-7 days') THEN r.content END result,
      (SELECT h.content FROM agent_docs_handoffs h WHERE h.reply_to=t.id AND h.intent='blocker'
         AND h.source_tab_id=t.target_tab_id AND h.target_tab_id=t.source_tab_id
         AND h.status IN ('queued','submitted','stored') AND h.created_at>=datetime('now','-7 days')
         ORDER BY h.rowid DESC LIMIT 1) blocker
    FROM agent_docs_handoffs t LEFT JOIN agent_docs_batches b ON b.id=t.batch_id AND b.tab_id=t.source_tab_id
    LEFT JOIN agent_docs_handoffs r ON r.id=(SELECT a.id FROM agent_docs_handoffs a
      WHERE a.reply_to=t.id AND a.source_tab_id=t.target_tab_id AND a.target_tab_id=t.source_tab_id
      AND a.intent='result' AND a.status IN ('queued','submitted','stored','unknown') ORDER BY a.rowid DESC LIMIT 1)
    WHERE (t.source_tab_id=@session OR t.target_tab_id=@session) AND t.intent='task' AND t.reply_to IS NULL
      AND t.created_at>=datetime('now','-90 days') AND (@task IS NULL OR t.id=@task)
    ORDER BY t.rowid DESC LIMIT 50`).all({session,task}) as Array<{
      id:string; peer:string; outgoing:number; result_id:string|null; result_status:string|null; reviewed_at:string|null;
    }>;
}

export const workTrackingRoutes:FastifyPluginAsync = async app => {
  const url='/notifications/tracking/:id';
  app.get<{Params:{id:string}}>(url,async(req,reply)=>{
    if(!requirePermission(req,reply,'agent_api'))return reply;
    if(!browser(req))return reply.code(403).send({error:'请在网页中查看任务'});
    const session=req.params.id,user=req.user!.id;
    if(!owns(user,session))return reply.code(404).send({error:'找不到当前 agent'});
    const tasks=assignments(session).filter(row=>owns(user,row.peer));
    const runs=getDb().prepare(`SELECT r.id,t.name,r.status,r.started_at,r.discovered_at,r.dispatch_started_at,r.scheduled_for,r.error,
      t.program IS NOT NULL program, json_extract(r.execution,'$.state') execution,
      json_extract(r.execution,'$.message_id') message_id,r.notice_reason
      FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id=r.task_id
      JOIN sessions s ON s.id=? AND s.project_id IS t.project_id
      WHERE t.user_id=? AND r.session_id=s.id
      ORDER BY r.started_at DESC,r.rowid DESC LIMIT 50`).all(session,user);
    return reply.header('Cache-Control','private, no-store').send({tasks,runs,can_review:owns(user,session,true)});
  });
  app.post<{Params:{id:string}}>(url,async(req,reply)=>{
    if(!requirePermission(req,reply,'agent_api','write'))return reply;
    if(!browser(req))return reply.code(403).send({error:'请在网页中本人验收'});
    const session=req.params.id,user=req.user!.id;
    const input=review.safeParse(req.body);
    if(!input.success)return reply.code(400).send({error:'需要委派和结果标识'});
    if(!owns(user,session,true))return reply.code(404).send({error:'找不到当前 agent'});
    const row=assignments(session,input.data.task_id)[0];
    if(!row?.outgoing || row.result_id!==input.data.result_id || !owns(user,row.peer))
      return reply.code(409).send({error:'回传已变更或不可见，请刷新核对'});
    getDb().prepare(`UPDATE agent_docs_handoffs SET reviewed_at=datetime('now'),reviewed_by=?
      WHERE id=? AND reviewed_at IS NULL`).run(user,row.result_id);
    return {ok:true};
  });
};
