import {lazy,Suspense,useCallback,useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Loader2} from 'lucide-react';
import {api} from '../lib/api';
import {agentNativeId} from '../lib/agents';
import {notificationApi,notificationFocus,notificationIsVisible,tabDeletionNoticeSource,type Notification} from '../lib/notifications';
import {useStreamStore} from '../lib/websocket';
import {hasPermission,usePermissions} from '../lib/permissions';
import {Dialog} from './Dialog';
import './NotificationCenter.css';

const SessionConversation=lazy(()=>import('./SessionConversation').then(module=>({default:module.SessionConversation})));
export function TabDeletionNotice({ notification, onAccepted }: { notification: Notification; onAccepted: () => void }) {
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  async function retry() {
    setSubmitting(true);
    setError('');
    try {
      await api.sessions.queueRecordDeletion(notification.session_id);
      onAccepted();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '未能提交重试');
    } finally {
      setSubmitting(false);
    }
  }
  return <div className="px-4 pb-4 text-sm">
    <p>{notification.body}</p>
    {error && <p role="alert">{error}</p>}
    <button type="button" className="settings-panel-button mt-3" disabled={submitting} onClick={() => void retry()}>重试清理</button>
  </div>;
}

const reminderStatus:Record<Notification['kind'],string>={result:'完成',error:'报错',question:'等待输入',approval:'等待授权'};

function NotificationDetail({notification,userId,onOpen,onRead}:{notification:Notification;userId:string;onOpen:(n:Notification,raw?:boolean)=>void;onRead:(ids:number[])=>void}) {
  const session=useQuery({queryKey:['session-record',notification.session_id],queryFn:()=>api.sessions.get(notification.session_id),retry:false});
  const [focus]=useState(()=>notificationFocus(notification));
  const viewed=useRef(false),targetReached=useRef(false);
  const ready=useCallback(()=>{targetReached.current=true;if(document.visibilityState!=='visible'||!document.hasFocus())return;if(!viewed.current){viewed.current=true;onRead([notification.id]);}},[onRead,notification.id]);
  useEffect(()=>{const recheck=()=>{if(targetReached.current)ready();};window.addEventListener('focus',recheck);document.addEventListener('visibilitychange',recheck);return()=>{window.removeEventListener('focus',recheck);document.removeEventListener('visibilitychange',recheck);};},[ready]);
  const current=session.data?.session;
  useEffect(()=>{if(current&&agentNativeId(current)!==notification.native_id)ready();},[current,notification.native_id,ready]);
  if(session.isPending)return <div className="notification-empty" role="status"><Loader2 size={18} className="animate-spin"/>正在打开会话…</div>;
  if(session.isError||!current)return <div className="notification-empty" role="alert">{session.error?.message||'会话暂不可用'}<button onClick={()=>void session.refetch()}>重试</button></div>;
  if(agentNativeId(current)!==notification.native_id)return <div className="notification-historical"><p>此通知来自该 agent 之前的对话，当前 agent 已切换到新的对话。</p><pre className="conversation-text">{notification.body}</pre><button onClick={()=>onOpen(notification)}>打开当前 agent</button></div>;
  return <Suspense fallback={<div className="notification-empty" role="status">正在加载对话…</div>}><SessionConversation
    session={current} userId={userId} draftScope="notifications" presentation="notification" active onRaw={()=>onOpen(notification,true)}
    focusTarget={focus} onFocusTargetVisible={ready}
    onResume={()=>onOpen(notification)}
  /></Suspense>;
}

export function NotificationCenter({userId,onOpen,onDetailChange,projectIds}: {projectIds?:ReadonlySet<string>;userId:string;onOpen:(n:Notification,raw?:boolean)=>void;onDetailChange:(open:boolean)=>void}) {
  const client=useQueryClient(),permissions=usePermissions(),canRead=hasPermission(permissions.data,'agent_api');
  const [selected,setSelected]=useState<Notification|null>(null);
  const [reminderIds,setReminderIds]=useState<number[]>([]);
  const reading=useRef(new Set<number>());
  const summary=useQuery({queryKey:['notifications',userId],queryFn:()=>notificationApi.list(),enabled:canRead});
  const connected=useStreamStore(state=>state.connected);
  useEffect(()=>{if(connected)void client.invalidateQueries({queryKey:['notifications',userId]});},[connected,client,userId]);
  const refresh=useCallback(()=>client.invalidateQueries({queryKey:['notifications',userId]}),[client,userId]);
  const read=useCallback((ids:number[])=>{
    const fresh=ids.filter(id=>!reading.current.has(id));if(!fresh.length)return;
    for(const id of fresh)reading.current.add(id);
    void notificationApi.read({ids:fresh}).then(refresh).catch(()=>{}).finally(()=>{for(const id of fresh)reading.current.delete(id);});
  },[refresh]);
  useEffect(()=>{
    const rows=summary.data?.notifications;if(!rows)return;
    window.dispatchEvent(new Event('agentmanager:notifications-changed'));
    const visible=rows.filter(row=>!row.read_at&&notificationIsVisible(row));
    if(visible.length)read(visible.map(row=>row.id));
    const visibleIds=new Set(visible.map(row=>row.id));
    const unread=rows.filter(row=>!row.parent_session_id&&!row.read_at&&!row.muted&&row.state==='pending'&&!visibleIds.has(row.id));
    setReminderIds(previous=>{
      const incoming=new Set(unread.map(row=>row.id).reverse());
      const retained=previous.filter(id=>incoming.delete(id));
      return [...retained,...incoming];
    });
  },[summary.data,read]);
  useEffect(()=>{
    const changed=()=>{const visible=(summary.data?.notifications||[]).filter(row=>!row.read_at&&notificationIsVisible(row));if(visible.length)read(visible.map(row=>row.id));};
    window.addEventListener('agentmanager:conversation-visibility',changed);window.addEventListener('focus',changed);document.addEventListener('visibilitychange',changed);
    return()=>{window.removeEventListener('agentmanager:conversation-visibility',changed);window.removeEventListener('focus',changed);document.removeEventListener('visibilitychange',changed);};
  },[summary.data,read]);
  const detailOpen=!!selected;
  const cleanupSelected = selected?.source_id === tabDeletionNoticeSource;
  useEffect(()=>{onDetailChange(detailOpen);return()=>onDetailChange(false);},[detailOpen,onDetailChange]);
  if(!canRead)return null;
  const notificationsById=new Map(summary.data?.notifications.map(row=>[row.id,row]));
  const remindedTabs=new Set<string>();
  const reminders=reminderIds.flatMap(id=>{
    const row=notificationsById.get(id);
    if(!row||remindedTabs.has(row.session_id)||(row.project_id&&projectIds&&!projectIds.has(row.project_id)))return [];
    remindedTabs.add(row.session_id);
    return [row];
  });
  return <>
    {!!reminders.length&&!selected&&createPortal(<aside className="notification-toast-stack" aria-label="新消息通知" aria-live="polite" aria-relevant="additions">
      {reminders.map(reminder=>{
        const cleanup = reminder.source_id === tabDeletionNoticeSource;
        const label=cleanup ? reminder.title : `${reminder.project_name||'工作会话'}｜${reminder.display_name}`;
        const status=reminderStatus[reminder.kind];
        return <button key={reminder.id} type="button" className="notification-toast" data-kind={reminder.kind}
          aria-description={status} title={`${label}（${status}）`} onClick={()=>reminder.project_id&&!cleanup?onOpen(reminder):setSelected(reminder)}>
          <span className="notification-toast-dot" aria-hidden="true"/>
          <span className="notification-toast-label">{label}</span>
        </button>;
      })}
    </aside>,document.body)}
    {selected&&<Dialog title={cleanupSelected ? selected.title : selected.display_name || '工作会话'}
      size={cleanupSelected ? 'md' : 'image'} width={cleanupSelected ? undefined : 880} maxWidth="calc(100vw - 24px)"
      className={cleanupSelected ? undefined : 'notification-dialog'} onClose={()=>setSelected(null)}>
      {cleanupSelected
        ? <TabDeletionNotice notification={selected} onAccepted={() => { setSelected(null); void refresh(); }} />
        : <div className="notification-detail-chat">
          <NotificationDetail key={selected.id} notification={selected} userId={userId}
            onOpen={(notification,raw)=>{setSelected(null);onOpen(notification,raw);}} onRead={read}/>
        </div>}
    </Dialog>}
  </>;
}
