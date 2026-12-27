import {statisticsSchemas} from '../db/statistics-database.js';
import {moveNoticeSelection} from './platform-ai/project-notifications.js';
import { statSync } from 'node:fs';
import { z } from 'zod';
import { userCanAccessSession, userCanUseToolForProject } from '../auth.js';
import { getDb } from '../db/index.js';
import { agentForSession } from './agents/index.js';
import { canHandoffSessionAccount } from './agents/session.js';
import { broadcastEphemeral } from './event-store.js';
import { sessionPresenter } from './session-labels.js';
import { removeSessionTabs } from './session-tabs.js';
import type { Session } from './session-manager.js';

export const projectMoveRequest = z.object({
  source_project_id: z.string().min(1).max(160),
  target_project_id: z.string().min(1).max(160),
  expected_native_id: z.string().min(1).max(2048),
}).strict();

export interface ProjectMove {
  userId: string;
  source: string;
  target: string;
  path: string;
  name: string;
  sourceLabel: string;
}

export function canMoveAgent(session: Session, user: string, target: string) {
  return canHandoffSessionAccount(session,user) && userCanAccessSession(user,session.id,'write')
    && userCanUseToolForProject(user,target,'session',agentForSession(session).descriptor.id);
}

// Run before preparation and again at cutover. Grants, jobs and project paths can change while waiting.
export function checkProjectMove(session: Session, move: ProjectMove, activated=false) {
  const db = getDb();
  if (session.project_id !== (activated ? move.target : move.source) || move.source === move.target || !canMoveAgent(session,move.userId,move.target))
    throw Error('项目或权限已变化，请刷新后重试');
  if (session.mode !== 'session' || !agentForSession(session).descriptor.capabilities.newConversation)
    throw Error('仅支持可以新开对话的项目 agent');
  if (session.parent_session_id || db.prepare('SELECT 1 FROM sessions WHERE parent_session_id=? LIMIT 1').get(session.id))
    throw Error('此 agent 有父子关联，请先处理关联会话');
  if (db.prepare('SELECT 1 FROM scheduled_tasks WHERE target_session_id=? LIMIT 1').get(session.id))
    throw Error('请先解除此 agent 的定时任务绑定，停用任务仍会保留绑定');
  if (db.prepare('SELECT 1 FROM session_user_access WHERE session_id=? OR source_session_id=? LIMIT 1').get(session.id,session.id)
    || db.prepare('SELECT 1 FROM session_share_links WHERE session_id=? AND expires_at>? LIMIT 1').get(session.id,Date.now()))
    throw Error('请先撤销此 agent 的授权和有效分享链接');
  if (!db.prepare('SELECT 1 FROM projects WHERE id=? AND path=?').get(move.target,move.path)
    || !statSync(move.path,{throwIfNoEntry:false})?.isDirectory()) throw Error('目标项目目录已变化或不可用');
}

export function projectMovePlan(session: Session, userId: string, target: string): ProjectMove | undefined {
  const project = getDb().prepare('SELECT path FROM projects WHERE id=?').get(target) as {path:string}|undefined;
  if (!project || !session.project_id) return;
  const label = sessionPresenter(userId)(session);
  return {userId,source:session.project_id,target,path:project.path,
    name:label.display_name,sourceLabel:'项目「'+label.project_name+'」'};
}

export function finishProjectMove(id: string, move: ProjectMove, afterCommit: Array<()=>void>) {
  const db = getDb();
  const {source,target,userId,name} = move;
  const key = 'project:'+target;
  if (!db.inTransaction) throw Error('Project move requires the switch transaction');
  moveNoticeSelection(id,userId,target);
  for(const schema of statisticsSchemas(db))
    db.prepare(`UPDATE ${schema}.session_tab_usage_sources SET project_id=? WHERE tab_id=? AND owner_id=? AND project_id=?`)
      .run(target,id,userId,source);
  const row = db.prepare('SELECT value FROM user_ui_state WHERE user_id=? AND key=?').get(userId,key) as {value:string}|undefined;
  const state = JSON.parse(row?.value || '{}');
  const other = (tab:{id:string}) => tab.id !== id;
  state.terminalInstances = [...(state.terminalInstances ?? []).filter(other), {id,label:name,customLabel:name}];
  state.terminalLabels = {...state.terminalLabels,[id]:name};
  state.hiddenSessionIds = (state.hiddenSessionIds ?? []).filter((hidden:string)=>hidden!==id);
  state.activeTerminalId = id;
  db.prepare("INSERT INTO user_ui_state(user_id,key,value,updated_at) VALUES(?,?,?,datetime('now')) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
    .run(userId,key,JSON.stringify(state));
  removeSessionTabs(id,{userId,projectId:source},afterCommit);
  afterCommit.push(()=>broadcastEphemeral({type:'user.tab_state',session_id:id,project_id:target,
    data:{action:'move',targetUserId:userId,projectId:target,sessionId:id,name}}));
}
