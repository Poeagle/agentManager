import {useCallback, useEffect, useRef, useState} from 'react';
import {useQuery, useQueryClient} from '@tanstack/react-query';
import {X} from 'lucide-react';
import {isSessionNoticeSource, isUnread, notificationApi, type Notification} from '../lib/notifications';

// These errors have no transcript target. Subscribe to the existing notification
// list and keep the warning readable after its badge clears.
export function ConversationSystemNotice({userId, sessionId, nativeId, sourceId}: {
  userId: string; sessionId: string; nativeId: string; sourceId?: string;
}) {
  const client = useQueryClient();
  const {data: pending} = useQuery({
    queryKey: ['notifications', userId], queryFn: notificationApi.list, enabled: false,
    select: page => {
      const notices = page.notifications.filter(n => n.session_id === sessionId && n.native_id === nativeId &&
        n.current_binding && isUnread(n) && n.kind === 'error' && !n.message_id && isSessionNoticeSource(n.source_id));
      return notices.find(n => n.source_id === sourceId) ?? notices[0];
    },
  });
  const [shown, setShown] = useState<Notification | null>(null);
  const notice = pending ?? shown;
  const element = useRef<HTMLDivElement>(null);
  const reading = useRef(new Set<number>());
  const [failed, setFailed] = useState<number>();

  const acknowledge = useCallback(async (item: Notification) => {
    if (reading.current.has(item.id)) return;
    reading.current.add(item.id);
    try {
      await notificationApi.read({ids: [item.id]});
      setFailed(undefined);
      await client.invalidateQueries({queryKey: ['notifications', userId]});
    } catch {
      setFailed(item.id);
    } finally {
      reading.current.delete(item.id);
    }
  }, [client, userId]);

  useEffect(() => {
    const node = element.current;
    if (!node || !pending || typeof IntersectionObserver === 'undefined') return;
    let visible = false;
    const check = () => {
      if (!visible || !node.isConnected || document.visibilityState !== 'visible' || !document.hasFocus()) return;
      setShown(pending);
      void acknowledge(pending);
    };
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting && entry.intersectionRatio >= 0.5;
      check();
    }, {threshold: 0.5});
    observer.observe(node);
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      visible = false;
      observer.disconnect();
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [pending, acknowledge]);

  if (!notice) return null;
  const retry = failed === notice.id;
  return <div key={notice.id} ref={element} className="session-pane-warning session-notification-error" role="alert">
    <span>{notice.title} · {notice.body}{retry && '（标记已读失败）'}</span>
    <button type="button" aria-label={retry ? '重试标记已读' : '关闭系统通知'} onClick={() => {
      setShown(null);
      if (pending) void acknowledge(pending);
    }}>{retry ? '重试' : <X size={14}/>}</button>
  </div>;
}
