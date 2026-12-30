import {getDb} from '../db/index.js';
import {findUserById,sessionToolAccessLookup,userCanAccessSession,userCanUseSessionTool} from '../auth.js';
import {userHasPermission} from './rbac.js';
import {broadcastEphemeral} from './event-store.js';
import {isSessionTabHidden} from './session-tabs.js';
import {sessionPresenter} from './session-labels.js';
import {nativeConversationId} from './session-identity.js';
import {agentForSession} from './agents/index.js';
import type {AgentSession} from './agents/types.js';

export const tabDeletionNoticeSource = 'tab:deletion-failed';

export type NotificationKind='question'|'approval'|'result'|'error';
export type NotificationState='pending'|'recovering'|'submitted'|'resolved'|'info';
export interface Notification {
  id:number;user_id:string;session_id:string;native_id:string;source_id:string;
  message_id:string|null;turn_id:string|null;kind:NotificationKind;state:NotificationState;
  title:string;body:string;read_at:string|null;dismissed_at:string|null;created_at:string;updated_at:string;
}
export type NotificationSession=AgentSession&{id:string;project_id:string|null;created_by_user_id:string|null;parent_session_id?:string|null;mode:string|null;status:string;task?:string|null};
export type NotificationInput=Pick<Notification,'source_id'|'kind'|'state'|'title'|'body'>&Partial<Pick<Notification,'message_id'|'turn_id'>>;


export function notificationSession(id:string):NotificationSession|undefined {
  return getDb().prepare('SELECT * FROM sessions WHERE id=?').get(id) as NotificationSession|undefined;
}
/** Notifications are personal, even for administrators, and recheck current access. */
function notificationReader(userId:string,canUse=userCanUseSessionTool) {
  const user=findUserById(userId);
  const allowed=!!user&&!user.disabled&&userHasPermission(userId,'agent_api');
  return (session:NotificationSession,cleanupNotice:boolean)=>allowed&&session.created_by_user_id===userId&&
    (cleanupNotice ? userCanAccessSession(userId,session.id)
      : canUse(userId,session.id,agentForSession(session).descriptor.id,session.mode==='terminal'?'terminal':'session'));
}
export function canReadNotifications(session:NotificationSession,userId:string,cleanupNotice = false):boolean {
  return notificationReader(userId)(session,cleanupNotice);
}
export function notificationChanged(userId:string,id?:number,sessionId?:string) {
  broadcastEphemeral({session_id:sessionId,type:'notification.changed',data:{user_id:userId,...id?{id}:{}}});
}
export function notificationPreferences(userId:string):{muted_project_ids:string[]} {
  const row=getDb().prepare("SELECT value FROM user_ui_state WHERE user_id=? AND key='notification-preferences'").get(userId) as {value:string}|undefined;
  try {const value=JSON.parse(row?.value||'{}');return {muted_project_ids:Array.isArray(value.muted_project_ids)?value.muted_project_ids.filter((id:unknown)=>typeof id==='string').slice(0,1000):[]};}
  catch{return {muted_project_ids:[]};}
}
export function saveNotificationPreferences(userId:string,muted:string[]) {
  getDb().prepare(`INSERT INTO user_ui_state(user_id,key,value) VALUES(?,'notification-preferences',?)
    ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value,updated_at=datetime('now')`).run(userId,JSON.stringify({muted_project_ids:[...new Set(muted)]}));
  notificationChanged(userId);
}

// A move removes the source tab too. Only an explicit close in the
// current project ends notices. Keep the identity to suppress replay, and
// leave read_at alone because closing does not prove the user saw the result.
export function retireClosedNotifications(target?:{sessionId:string;userId:string}) {
  const now=new Date().toISOString();
  const changed=getDb().prepare(`UPDATE notifications AS n SET dismissed_at=@now,updated_at=@now,state='resolved'
    WHERE ${target?'n.session_id=@sessionId AND n.user_id=@userId AND ':''}n.dismissed_at IS NULL AND n.source_id<>@cleanup
      AND n.state NOT IN ('resolved','submitted') AND EXISTS (
        SELECT 1 FROM sessions s JOIN user_ui_state u ON u.user_id=n.user_id AND u.key='project:'||s.project_id
        JOIN json_each(CASE WHEN json_valid(u.value) THEN u.value ELSE '{}' END,'$.hiddenSessionIds') h
        WHERE s.id=n.session_id AND h.value=s.id AND h.type='text'
      )`).run({now,...target,cleanup:tabDeletionNoticeSource});
  if(target&&changed.changes)notificationChanged(target.userId,undefined,target.sessionId);
}

export function putNotification(session:NotificationSession,input:NotificationInput) {
  const cleanupNotice = input.source_id === tabDeletionNoticeSource;
  const userId = session.created_by_user_id;
  const programNotice = input.source_id.startsWith('program:');
  const native = cleanupNotice ? '' : nativeConversationId(session);
  if (!userId || (!cleanupNotice && (!native&&!programNotice || session.parent_session_id)) || !canReadNotifications(session, userId, cleanupNotice)) return;
  if (!cleanupNotice && session.project_id && isSessionTabHidden(session.id,userId,session.project_id)) return;
  const now=new Date().toISOString();
  const result=getDb().prepare(`INSERT INTO notifications(user_id,session_id,native_id,source_id,kind,state,title,body,message_id,turn_id,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,session_id,native_id,kind,source_id) DO UPDATE SET
    state=CASE WHEN notifications.kind='result' AND notifications.state='resolved' THEN 'resolved' ELSE excluded.state END,
    dismissed_at=CASE WHEN (excluded.state='pending' AND notifications.state IN ('submitted','recovering')) OR (notifications.kind='error' AND excluded.message_id IS NOT NULL AND notifications.message_id IS NOT excluded.message_id) THEN NULL ELSE notifications.dismissed_at END,
    title=excluded.title,body=excluded.body,message_id=COALESCE(excluded.message_id,notifications.message_id),updated_at=excluded.updated_at,
    read_at=CASE WHEN excluded.state='pending' AND (notifications.state!='pending' OR (notifications.kind='error' AND excluded.message_id IS NOT NULL AND notifications.message_id IS NOT excluded.message_id)) THEN NULL ELSE notifications.read_at END
    WHERE (notifications.state!=excluded.state AND NOT(notifications.kind='result' AND notifications.state='resolved')) OR notifications.title!=excluded.title OR notifications.body!=excluded.body
      OR (excluded.message_id IS NOT NULL AND notifications.message_id IS NOT excluded.message_id)`)
    .run(userId,session.id,native??'',input.source_id,input.kind,input.state,input.title.slice(0,240),input.body.slice(0,12000),input.message_id||null,input.turn_id||null,now,now);
  if(result.changes)notificationChanged(userId,undefined,session.id);
}
export function updateNotificationState(session:NotificationSession,kind:NotificationKind,sourceId:string,state:NotificationState) {
  if (state==='pending' && session.project_id && session.created_by_user_id &&
      isSessionTabHidden(session.id,session.created_by_user_id,session.project_id)) return;
  const result=getDb().prepare(`UPDATE notifications SET read_at=CASE WHEN ?='pending' AND state!='pending' THEN NULL ELSE read_at END,dismissed_at=CASE WHEN ?='pending' AND state IN ('submitted','recovering') THEN NULL ELSE dismissed_at END,state=?,updated_at=? WHERE session_id=? AND native_id=? AND kind=? AND source_id=? AND state!=?`)
    .run(state,state,state,new Date().toISOString(),session.id,nativeConversationId(session),kind,sourceId,state);
  if(result.changes&&session.created_by_user_id&&!session.parent_session_id)notificationChanged(session.created_by_user_id,undefined,session.id);
}

/** Capture before dispatch so a later result cannot be consumed by an earlier
 * input. Only an accepted/queued input settles these personal notifications. */
export function notificationInputBoundary(session:AgentSession&{id:string},userId:string) {
  if(session.parent_session_id)return [];
  return getDb().prepare(`SELECT id,message_id FROM notifications WHERE user_id=? AND session_id=? AND native_id=?
    AND ((kind='result' AND state='info') OR (kind='error' AND state='pending'))`)
    .all(userId,session.id,nativeConversationId(session)) as Pick<Notification,'id'|'message_id'>[];
}
export function settleNotificationsForInput(session:AgentSession&{id:string},userId:string,boundary:ReturnType<typeof notificationInputBoundary>) {
  const stmt=getDb().prepare(`UPDATE notifications SET state=CASE WHEN kind='result' THEN 'resolved' ELSE 'submitted' END,updated_at=?
    WHERE user_id=? AND session_id=? AND native_id=? AND id=? AND message_id IS ? AND ((kind='result' AND state='info') OR (kind='error' AND state='pending'))`);
  const now=new Date().toISOString(),native=nativeConversationId(session);
  const changes=getDb().transaction(()=>boundary.reduce((count,row)=>count+stmt.run(now,userId,session.id,native,row.id,row.message_id).changes,0))();
  if(changes)notificationChanged(userId);
}
/** Stable native message order repairs old result notices after a reply was
 * accepted in another client, including replies observed before a restart. */
export function settleNotificationResults(session:NotificationSession,messageIds:string[],replyAt?:string) {
  if((!messageIds.length&&!replyAt)||!session.created_by_user_id)return;
  const ids=[...new Set(messageIds)].slice(0,256);
  const result=getDb().prepare(`UPDATE notifications SET state='resolved',updated_at=? WHERE user_id=? AND session_id=? AND native_id=?
    AND kind='result' AND state='info' AND (message_id IN (${ids.length?ids.map(()=>'?').join(','):'NULL'})${replyAt?' OR created_at<?':''})`)
    .run(new Date().toISOString(),session.created_by_user_id,session.id,nativeConversationId(session),...ids,...replyAt?[replyAt]:[]);
  if(result.changes)notificationChanged(session.created_by_user_id);
}

export function listNotifications(userId:string,query:{filter?:string;project_id?:string;before?:number}={}) {
  // The newest row of each permission class supplies through_id even when
  // dismissed. Older closed rows cannot affect counts, pagination or visibility.
  const rows=getDb().prepare(`SELECT id,session_id,native_id,source_id,state,read_at,dismissed_at
    FROM notifications WHERE user_id=? AND (
      (dismissed_at IS NULL AND state NOT IN ('resolved','submitted')) OR
      id IN (SELECT MAX(id) FROM notifications WHERE user_id=? GROUP BY session_id,source_id=?)
    ) ORDER BY id DESC`).all(userId,userId,tabDeletionNoticeSource) as
    Pick<Notification,'id'|'session_id'|'native_id'|'source_id'|'state'|'read_at'|'dismissed_at'>[];
  const ids=[...new Set(rows.map(row=>row.session_id))];
  const check=sessionToolAccessLookup(ids);
  const canRead=notificationReader(userId,check);
  const sessions=new Map<string,NotificationSession>(),present=sessionPresenter(userId);
  const access=new Map<string,boolean>(),labels=new Map<string,ReturnType<typeof present>>();
  const preferences=notificationPreferences(userId),muted=new Set(preferences.muted_project_ids);
  let unread=0,pending=0,throughId=0;
  const byProject:Record<string,number>={},bySession:Record<string,number>={};
  const visible=rows.flatMap(row=>{
    const cleanupNotice = row.source_id === tabDeletionNoticeSource;
    // A failed cleanup remains visible to the owner even when the regular
    // session lookup has excluded a tab pending deletion.
    const session=check.session(row.session_id)??(cleanupNotice?notificationSession(row.session_id):undefined);
    if(!session||(!cleanupNotice && session.parent_session_id))return [];
    const accessKey = cleanupNotice ? `cleanup:${session.id}` : session.id;
    if(!access.has(accessKey))access.set(accessKey,canRead(session,cleanupNotice));
    if(!access.get(accessKey))return [];
    sessions.set(session.id,session);
    const current=cleanupNotice || row.source_id.startsWith('program:') || nativeConversationId(session)===row.native_id;
    const state=current?row.state:'resolved';
    const isMuted=!!session.project_id&&muted.has(session.project_id);
    throughId=Math.max(throughId,row.id);
    if(row.dismissed_at||state==='resolved'||state==='submitted')return [];
    if (!isMuted && !row.read_at && state !== 'recovering') {
      unread++;
      if (!cleanupNotice) {
        if (session.project_id) byProject[session.project_id] = (byProject[session.project_id] || 0) + 1;
        bySession[session.id] = (bySession[session.id] || 0) + 1;
      }
    }
    if(!isMuted&&state==='pending')pending++;
    return [{...row,state,project_id:session.project_id,parent_session_id:session.parent_session_id??null,muted:isMuted,current_binding:current}];
  });
  const filtered=visible.filter(row=>(!query.project_id||row.project_id===query.project_id)
    &&(!query.before||row.id<query.before)
    &&(query.filter==='pending'?row.state==='pending':query.filter==='unread'?!row.read_at&&row.state!=='recovering':true));
  const page=filtered.slice(0,50);
  const details=new Map(page.length?(getDb().prepare(`SELECT id,user_id,message_id,turn_id,kind,title,body,created_at,updated_at
    FROM notifications WHERE user_id=? AND id IN (${page.map(()=>'?').join(',')})`)
    .all(userId,...page.map(row=>row.id)) as Notification[]).map(row=>[row.id,row]):[]);
  const notifications=page.map(row=>{
    if(!labels.has(row.session_id))labels.set(row.session_id,present(sessions.get(row.session_id)!));
    return {...details.get(row.id)!,...row,...labels.get(row.session_id)!};
  });
  return {notifications,has_more:filtered.length>50,unread,pending,through_id:throughId,
    unread_by_project:byProject,unread_by_session:bySession,preferences};
}
export function markNotificationsRead(userId:string,ids:number[],throughId?:number,projectId?:string) {
  const rows=getDb().prepare('SELECT * FROM notifications WHERE user_id=? AND (read_at IS NULL OR dismissed_at IS NULL)').all(userId) as Notification[];
  const selected=new Set(ids),now=new Date().toISOString(),stmt=getDb().prepare('UPDATE notifications SET read_at=COALESCE(read_at,?),dismissed_at=COALESCE(dismissed_at,?),updated_at=? WHERE id=? AND user_id=?');
  getDb().transaction(()=>{for(const row of rows){
    if(!selected.has(row.id)&&!(throughId&&row.id<=throughId))continue;
    const session=notificationSession(row.session_id);
    if(session&&(!projectId||session.project_id===projectId)&&canReadNotifications(session,userId,row.source_id===tabDeletionNoticeSource))stmt.run(now,now,now,row.id,userId);
  }})();
  notificationChanged(userId);
}

/** Native messages follow the current binding. Program runs stay on the agent across resets. */
export function markVisibleNotifications(userId:string,sessionId:string,nativeId:string|null,messageIds:string[],questionIds:string[],programRunIds:string[]=[]):boolean {
  const session=notificationSession(sessionId);
  if(!session||nativeConversationId(session)!==nativeId||!canReadNotifications(session,userId))return false;
  const messages=[...new Set(messageIds)],questions=[...new Set(questionIds)].map(id=>'question:'+id);
  const programs=[...new Set(programRunIds)].map(id=>'program:'+id);
  if(!messages.length&&!questions.length&&!programs.length)return true;
  const placeholders=(values:string[])=>values.length?values.map(()=>'?').join(','):'NULL';
  const now=new Date().toISOString();
  const result=getDb().prepare(`UPDATE notifications SET read_at=COALESCE(read_at,?),dismissed_at=COALESCE(dismissed_at,?),updated_at=?
    WHERE user_id=? AND session_id=? AND (read_at IS NULL OR dismissed_at IS NULL)
    AND ((native_id=? AND (message_id IN (${placeholders(messages)}) OR source_id IN (${placeholders(questions)})))
      OR source_id IN (${placeholders(programs)}))`)
    .run(now,now,now,userId,sessionId,nativeId,...messages,...questions,...programs);
  if(result.changes)notificationChanged(userId);
  return true;
}

/** Explicitly closing a notice is independent of the Agent's question or task.
 * Keep its source identity so history/reconnect cannot restore the same notice. */
export function dismissNotifications(userId:string,ids:number[],throughId?:number,projectId?:string) {
  const rows=getDb().prepare('SELECT * FROM notifications WHERE user_id=? AND dismissed_at IS NULL').all(userId) as Notification[];
  const selected=new Set(ids),now=new Date().toISOString();
  const stmt=getDb().prepare('UPDATE notifications SET dismissed_at=?,read_at=COALESCE(read_at,?),updated_at=? WHERE id=? AND user_id=?');
  getDb().transaction(()=>{for(const row of rows){
    if(!selected.has(row.id)&&!(throughId&&row.id<=throughId))continue;
    const session=notificationSession(row.session_id);
    if(session&&(!projectId||session.project_id===projectId)&&canReadNotifications(session,userId,row.source_id===tabDeletionNoticeSource))stmt.run(now,now,now,row.id,userId);
  }})();
  notificationChanged(userId);
}

/** Retain outstanding work; bound settled history without a background timer. */
export function pruneNotifications() {
  getDb().exec(`DELETE FROM notifications WHERE state IN ('info','resolved') AND
    (created_at<strftime('%Y-%m-%dT%H:%M:%fZ','now','-30 days') OR id IN (
      SELECT id FROM (SELECT id,row_number() OVER(PARTITION BY user_id ORDER BY id DESC) AS rank
      FROM notifications WHERE state IN ('info','resolved')) WHERE rank>1000));`);
}
