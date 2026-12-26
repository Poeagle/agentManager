import type { Project } from '../lib/api';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  isUnread,
  notificationApi,
  tabDeletionNoticeSource,
  type Notification,
  type NotificationPage,
} from '../lib/notifications';
import { TabDeletionNotice } from './NotificationCenter';

export function PhoneUnread({
  accepts,
  projects,
  userId,
  summary,
  open,
  canOpen,
}: {
  accepts: (note: Notification) => boolean;
  projects: Project[];
  userId: string;
  summary: NotificationPage;
  open: (note: Notification) => void;
  canOpen: (note: Notification) => boolean;
}) {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['notifications', userId] });
  // The counter covers every page, including agents outside the recent-session window.
  const query = useInfiniteQuery({
    queryKey: ['notifications', userId, 'phone-unread'],
    queryFn: ({ pageParam }) => notificationApi.unread(pageParam),
    initialPageParam: 0,
    getNextPageParam: (page) => (page.has_more ? page.notifications.at(-1)?.id : undefined),
    enabled: summary.has_more && summary.unread > 0,
    retry: 1,
  });
  const mark = useMutation({
    mutationFn: (id: number) => notificationApi.read({ ids: [id] }),
    onSuccess: refresh,
  });
  const pages = summary.has_more ? (query.data?.pages ?? []) : [summary];
  const allowed = new Set(projects.map((project) => project.id));
  const items = pages
    .flatMap((page) => page.notifications)
    .filter((note) => isUnread(note) && accepts(note) && (!note.project_id || allowed.has(note.project_id)));
  const more = summary.has_more && query.hasNextPage;
  return (
    <ul aria-label="未读消息" className="phone-unread">
      {summary.unread === 0 ? (
        <li className="phone-empty">没有未读消息</li>
      ) : (
        <>
          {items.map((note) => (
            <li key={note.id}>
              <header>
                <strong>
                  {[note.project_name, note.display_name].filter(Boolean).join(' · ') || note.title}
                </strong>
                <button type="button" disabled={mark.isPending} onClick={() => mark.mutate(note.id)}>
                  标为已读
                </button>
              </header>
              {note.source_id === tabDeletionNoticeSource ? (
                <TabDeletionNotice notification={note} onAccepted={() => void refresh()} />
              ) : (
                <button
                  type="button"
                  className="phone-notice"
                  disabled={!canOpen(note)}
                  onClick={() => open(note)}
                >
                  <span>{note.body || note.title}</span>
                  {canOpen(note) && <small>查看对话 ›</small>}
                </button>
              )}
              {mark.isError && mark.variables === note.id && <p role="alert">标记失败，请重试</p>}
            </li>
          ))}
          {summary.has_more && query.isError ? (
            <li className="phone-empty" role="alert">
              读取失败
              <button
                onClick={() => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())}
              >
                重试
              </button>
            </li>
          ) : more ? (
            <li className="phone-empty">
              <button disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>
                加载更早未读
              </button>
            </li>
          ) : (
            !items.length && (
              <li className="phone-empty" role="status">
                {query.isFetching ? '正在加载…' : '没有未读消息'}
              </li>
            )
          )}
        </>
      )}
    </ul>
  );
}
