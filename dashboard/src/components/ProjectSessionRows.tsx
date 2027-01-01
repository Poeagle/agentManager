import {formatDisplayTimestamp} from '../lib/display-clock';
import { useWorkspaceSessionList } from '../lib/workspace-session-list';
import {sessionAgent,agentSupports} from '../lib/agents';
import { TableActionButton } from './table/TableActions';
import type { Session } from '../lib/api';
import { useStreamStore } from '../lib/websocket';
import {BranchTools} from './table/BranchTools';
import {useTablePagination,tablePageRows} from './table/TablePagination';
import { TableSpanningCell, TableStateRow } from './table/DataTable';
import { tableTime, useTableModel } from './table/use-table-model';
import { isSessionEnded, signalForSession } from '../lib/session-signal-model';

function client(session: Session) { return session.mode === 'terminal' || session.task === 'Terminal' ? 'Terminal' : sessionAgent(session).label; }
function activity(session: Session) { return agentSupports(session,'runtime') ? session.agent_runtime?.last_activity_at ?? null : session.last_activity_at ?? session.updated_at ?? session.started_at ?? session.created_at; }

export function ProjectSessionRows({ projectId, onOpen }: { projectId: string; onOpen: (sessionId: string) => void }) {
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
  const page=useTablePagination(table.rows.length,{resetKey:JSON.stringify([table.sort,table.filters])});
  const controls=<BranchTools label="项目会话" model={table} page={page}/>;
  if (query.isPending) return <TableStateRow columnCount={8} loading>加载中…</TableStateRow>;
  if (query.error) return <TableStateRow columnCount={8} error onRetry={()=>void query.refetch()}>会话加载失败，{query.error.message}</TableStateRow>;
  if (!table.rows.length) return <TableStateRow columnCount={8}>{controls}{sessions.length?'没有匹配的会话':'该项目暂无活动会话'}</TableStateRow>;
  return tablePageRows(table.rows,page).map((session,index)=><tr key={session.id} className="tree-child">
    <td>{index===0 && controls}</td>
    <td className="tree-label" title={session.task}>{session.task}</td>
    <td title={session.content_summary??undefined}>{session.content_summary||'—'}</td>
    <td aria-label={'客户端 '+client(session)}>{client(session)}</td>
    <td>{session.signal?.title??session.status}</td>
    <TableSpanningCell columnCount={2}>{tableTime(activity(session))==null?'—':formatDisplayTimestamp(tableTime(activity(session)))}</TableSpanningCell>
    <td><TableActionButton onClick={()=>onOpen(session.id)}>查看</TableActionButton></td>
  </tr>);
}
