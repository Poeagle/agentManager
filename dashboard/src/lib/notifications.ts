import {fetchJSON} from './api';

export const tabDeletionNoticeSource = 'tab:deletion-failed';

export interface Notification {
  id:number;session_id:string;native_id:string;source_id:string;message_id:string|null;turn_id:string|null;
  kind:'question'|'approval'|'result'|'error';state:'pending'|'recovering'|'submitted'|'resolved'|'info';
  title:string;body:string;read_at:string|null;created_at:string;updated_at:string;
  project_id:string|null;parent_session_id?:string|null;project_name:string;display_name:string;muted:boolean;current_binding:boolean;
}
export interface NotificationPage {
  notifications:Notification[];has_more:boolean;unread:number;pending:number;through_id:number;
  unread_by_project:Record<string,number>;unread_by_session:Record<string,number>;
  preferences:{muted_project_ids:string[]};
  monitoring_limited?:number;
}
export function isUnread(note:Notification) {
  return !note.read_at && !note.muted && note.state !== 'recovering';
}

// These system errors have no transcript target. Program results and
// interactive prompts have their own visibility and acknowledgement paths.
export function isSessionNoticeSource(source?: string) {
  return source?.startsWith('compaction:') || source === 'session:startup' || source === 'terminal:conversation-promotion';
}

export const notificationApi={
  list:()=>fetchJSON<NotificationPage>('/notifications'),
  readVisible:(input:{session_id:string;native_id:string|null;message_ids:string[];question_ids:string[];program_run_ids?:string[]})=>fetchJSON<{ok:boolean}>('/notifications/read-visible',{method:'POST',body:JSON.stringify(input)}),
  read:(input:{ids?:number[];through_id?:number;project_id?:string})=>fetchJSON<{ok:boolean}>('/notifications/read',{method:'POST',body:JSON.stringify(input)}),
};
export interface ConversationFocus {messageId?:string|null;sourceId?:string;nativeId:string;requestId:number;view?:'chat'|'terminal';errorBody?:string}
export function notificationFocus(notification:Pick<Notification,'message_id'|'source_id'|'native_id'|'kind'|'body'>):ConversationFocus {
  return {
    messageId:notification.message_id, sourceId:notification.source_id, nativeId:notification.native_id, requestId:Date.now(),
    errorBody:notification.kind==='error' ? notification.body : undefined,
  };
}

type Visible={sessionId:string;nativeId:string;messageIds:Set<string>;questionIds:Set<string>};
const views=new Map<object,Visible>();
export function setVisibleConversation(owner:object,value:Visible|null) {
  if(value)views.set(owner,value);else views.delete(owner);
  window.dispatchEvent(new Event('agentmanager:conversation-visibility'));
}
export function notificationIsVisible(notification:Notification) {
  if(document.visibilityState!=='visible'||!document.hasFocus())return false;
  return [...views.values()].some(view=>view.sessionId===notification.session_id&&view.nativeId===notification.native_id&&(
    !!notification.message_id&&view.messageIds.has(notification.message_id)||view.questionIds.has(notification.source_id.replace(/^question:/,''))));
}
