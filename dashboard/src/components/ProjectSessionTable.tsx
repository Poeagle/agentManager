import {formatDisplayTimestamp, useDisplayClock} from '../lib/display-clock';
import { useWorkspaceSessionList } from '../lib/workspace-session-list';
import {sessionAgent,agentSupports} from '../lib/agents';
import { TableActionButton } from './table/TableActions';
import type { Session } from '../lib/api';
import { useStreamStore } from '../lib/websocket';
import { DataTable } from './table/DataTable';
import { tableTime, useTableModel } from './table/use-table-model';
import { isSessionEnded, signalForSession } from '../lib/session-signal-model';

function client(session: Session) { return session.mode === 'terminal' || session.task === 'Terminal' ? 'Terminal' : sessionAgent(session).label; }
function activity(session: Session) { return agentSupports(session,'runtime') ? session.agent_runtime?.last_activity_at ?? null : session.last_activity_at ?? session.updated_at ?? session.started_at ?? session.created_at; }

export function ProjectSessionTable({ projectId, onOpen }: { projectId: string; onOpen: (sessionId: string) => void }) {
  useDisplayClock();
  const query = useWorkspaceSessionList(projectId, { background: true, previews: true });
  const liveStates = useStreamStore((store) => store.liveStates);
  const activityAt = useStreamStore((store) => store.activityAt);
  const sessions = (query.data?.sessions ?? []).filter((session) => session.project_id === projectId && !isSessionEnded(session.status)).map((session) => {
    const at = agentSupports(session,'runtime') ? undefined : activityAt[session.id];
    return { ...session,
      signal: signalForSession(session, liveStates[session.id]),
      ...(at && at > (tableTime(activity(session)) ?? 0) ? { last_activity_at: new Date(at).toISOString() } : {}),
    };
  });
  const table = useTableModel(sessions, [
    { key: 'name', title: '会话', value: (session) => session.task },
    { key: 'client', title: '客户端', value: client },
    { key: 'state', title: '状态', value: (session) => session.signal?.title ?? session.status },
    { key: 'activity', title: '最近活动', value: activity, kind: 'date', format: (value) => tableTime(value) == null ? '—' : formatDisplayTimestamp(tableTime(value)) },
    { key: 'content', title: '内容摘要', value: (session) => session.content_summary ?? session.task },
  ]);
  return <DataTable label="项目会话" model={table} minWidth={850} actions columnWidths={['w-52', 'w-28', 'w-28', 'w-44', '']}
    loading={query.isPending} error={query.error ? `会话加载失败：${query.error.message}` : undefined} onRetry={() => { void query.refetch(); }}
    empty={table.rows.length === 0} emptyMessage={sessions.length ? '没有匹配的会话' : '该项目暂无活动会话'}>
    {table.rows.map((session) => <tr key={session.id}><td className="truncate" title={session.task}>{session.task}</td><td>{client(session)}</td>
        <td>{session.signal?.title ?? session.status}</td>
        <td className="whitespace-nowrap">{tableTime(activity(session)) == null ? '—' : formatDisplayTimestamp(tableTime(activity(session)))}</td>
        <td className="max-w-96 truncate" title={session.content_summary ?? session.task}>{session.content_summary ?? session.task}</td>
        <td><TableActionButton  onClick={() => onOpen(session.id)}>查看</TableActionButton></td></tr>)}
      </DataTable>;
}
