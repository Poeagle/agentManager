import {AgentIcon} from './AgentIcon';
import {sessionAgent} from '../lib/agents';
import { tableTime, useTableModel } from './table/use-table-model';
import { DataTable, TableExpandButton, TableDetailRow } from './table/DataTable';
import { useState,useEffect } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { useStreamStore } from '../lib/websocket';
import { workspaceSessionListOptions } from '../lib/workspace-session-list';
import { Clock, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { api, type Project, type Session } from '../lib/api';
import { TableActionButton, TableActions } from './table/TableActions';
import {ConversationMarkdown} from './ConversationMarkdown';
import {formatConversationTimestamp} from '../lib/conversation-timing';
import { Dialog } from './Dialog';

const ACTIVE = new Set(['running', 'detached', 'pending', 'launching', 'released']);
const DELETABLE = new Set(['completed', 'failed', 'cancelled']);

function canDeleteRecord(session: Session): boolean {
  return session.record_deletion !== 'pending' && DELETABLE.has(session.status)
    && session.my_access_level !== 'read' && session.my_access_level !== 'write';
}

function fmtDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const time = tableTime(value);
  if (time == null) return '—';
  const date = new Date(time);
  const pad = (number: number) => String(number).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function sessionKind(session: Session): string {
  if (session.mode === 'terminal' || session.task === 'Terminal') return '终端会话';
  return sessionAgent(session).label;
}

function sessionTitle(session: Session, displayName?: string): string {
  return displayName?.trim() || session.task?.trim() || sessionKind(session);
}

function sessionSummary(session: Session): string {
  return session.content_summary?.trim() || session.task?.trim() || '暂无会话内容';
}

function sessionActivity(session: Session): string | null | undefined {
  return session.last_activity_at || session.completed_at || session.started_at || session.created_at;
}

function SessionIcon({session}:{session:Session}) {return <AgentIcon session={session} className="h-3.5 w-3.5 shrink-0"/>;}

function SessionDetails({ session, projectPath, columns }: { session: Session; projectPath?: string; columns: number }) {
  const { data, isLoading, isError } = useQuery({
    queryKey: ['project-session-detail', session.id],
    queryFn: () => api.agent.conversation(session.id),
    refetchInterval: ACTIVE.has(session.status)?3000:false,
  });
  const contents=(data?.messages||[]).filter(message=>message.role==='assistant'&&message.text.trim()).slice(-6);

  return (
    <TableDetailRow columnCount={columns}>
        <div>
          <p className="mb-2 text-[10px] font-medium" style={{ color: 'var(--text-secondary)' }}>最近会话内容</p>
          {isLoading ? (
            <div className="flex items-center gap-2 py-1 text-[11px]" style={{ color: 'var(--text-secondary)' }}><Loader2 className="h-3.5 w-3.5 animate-spin" />加载中…</div>
          ) : isError ? (
            <p className="text-[11px]" style={{ color: 'var(--error)' }}>无法加载会话内容。</p>
          ) : contents.length === 0 ? (
            <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>尚无可读的 Agent 对话记录，可打开会话查看。</p>
          ) : (
            <div className="space-y-1.5">
              {contents.map(message=><section key={message.id} className="rounded border px-3 py-2" style={{borderColor:'var(--border)',background:'var(--bg-primary)'}}>
                <div className="mb-1 flex items-center gap-2 text-[10px]" style={{color:message.phase==='error'?'var(--error)':'var(--text-muted)'}}><strong>{message.async_questions?'提问':message.phase==='error'?'错误':message.phase==='final'?'结果':'进展'}</strong>{message.timestamp&&<time dateTime={message.timestamp}>{formatConversationTimestamp(message.timestamp)}</time>}</div>
                <div className="session-history-conversation max-h-64 overflow-auto"><ConversationMarkdown content={message.text} messageId={`history-${session.id}-${message.id}`} projectId={session.project_id} projectPath={projectPath} onNavigate={()=>{}}/></div>
              </section>)}
            </div>
          )}
        </div>
    </TableDetailRow>
  );
}

function ProjectSessionRow({
  session,
  isOpen,
  displayName,
  expanded,
  onToggle,
  onOpen,
  onDelete,
  deleting,projectPath,selected,onSelect,providerLabel,projectName,
}: {
  session: Session;
  isOpen: boolean;
  displayName?: string;
  expanded: boolean;
  onToggle: () => void;
  onOpen: (session: Session) => void;
  onDelete: (session: Session) => void;
  deleting: boolean;projectPath?:string;selected:boolean;onSelect:()=>void;providerLabel:string;projectName?:string;
}) {
  const active = ACTIVE.has(session.status);
  const activity = sessionActivity(session);
  const pending = session.record_deletion === 'pending';
  const failed = session.record_deletion === 'failed';
  const summary = sessionSummary(session);

  return <>
    <tr className="group" style={{ background: isOpen ? 'var(--bg-tertiary)' : 'transparent', boxShadow: isOpen ? 'inset 2px 0 0 var(--accent)' : 'inset 2px 0 0 transparent' }}>
      <td className="w-8 text-center"><input type="checkbox" aria-label={`选择会话 ${sessionTitle(session,displayName)}`} checked={selected} disabled={deleting||!canDeleteRecord(session)} onChange={onSelect}/></td>
      <td className="w-8 text-center">
        <TableExpandButton expanded={expanded} label={`会话 ${sessionTitle(session, displayName)}`} onClick={onToggle} />
      </td>
      <td >
        <button type="button" disabled={pending} onClick={() => onOpen(session)} className="flex min-w-0 max-w-full items-center gap-2 text-left" title={isOpen ? '跳转到该标签页' : '打开该会话标签页'}>
          <span className="relative flex shrink-0 items-center justify-center"><SessionIcon session={session} /><span className="absolute -right-1 -bottom-0.5 rounded-full" style={{ width: 6, height: 6, background: active ? '#3b82f6' : 'var(--border)', boxShadow: active ? '0 0 5px #3b82f6' : 'none' }} /></span>
          <span className="truncate text-xs font-semibold transition-colors group-hover:text-[var(--accent)]" style={{ color: 'var(--text-primary)' }}>{sessionTitle(session, displayName)}</span>
        </button>
      </td>
      {projectName !== undefined && <td><span className="block truncate" title={projectName}>{projectName}</span></td>}
      <td className="text-[11px]" style={{ color: 'var(--text-secondary)' }}><span className="block truncate" title={providerLabel}>{providerLabel}</span><span className="block text-[10px]" style={{ color: active ? 'var(--accent)' : 'var(--text-secondary)' }}>{active ? '运行中' : session.status}</span>
        {pending&&<span className="block text-[10px]" role="status">后台删除中</span>}
        {failed&&<span className="block text-[10px]" style={{color:'var(--error)'}}>删除失败，可重试</span>}
      </td>
      <td className="whitespace-nowrap text-[11px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>{fmtDateTime(session.created_at)}</td>
      <td className="whitespace-nowrap text-[11px] tabular-nums" style={{ color: 'var(--text-secondary)' }}>{fmtDateTime(activity)}</td>
      <td className="text-[11px]" style={{ color: 'var(--text-secondary)' }}><span className="block truncate" title={summary}>{summary}</span></td>
      <td><TableActions><TableActionButton disabled={deleting || !canDeleteRecord(session)}
        aria-label={`删除会话 ${sessionTitle(session, displayName)}`} title={pending ? '后台删除中' : canDeleteRecord(session) ? '删除会话记录' : '请先关闭会话后再删除'}
        style={{ color: 'var(--error)' }} onClick={() => onDelete(session)}><Trash2 className="h-3.5 w-3.5" />删除</TableActionButton></TableActions></td>
    </tr>
    {expanded && <SessionDetails session={session} projectPath={projectPath} columns={projectName === undefined ? 8 : 9}/>}
  </>;
}

export function SessionHistoryPanel({
  projectId, projectPath, projects,
  openTabIds,
  displayNames = {},
  onOpen,
}: {
  projectId?: string;projectPath?:string;projects?: readonly Project[];
  openTabIds: Set<string>;
  displayNames?: Record<string, string>;
  onOpen: (session: Session) => void;
}) {
  const queryClient = useQueryClient();
  const connected = useStreamStore(state => state.connected);
  const projectIds = projects?.map(project => project.id) ?? (projectId ? [projectId] : []);
  const projectMap = new Map(projects?.map(project => [project.id, project]));
  const queries = useQueries({ queries: projectIds.map(id =>
    workspaceSessionListOptions(queryClient, connected, id, { background: true }),
  ) });
  const sessions = queries.flatMap(query => query.data?.sessions ?? []);
  const isLoading = queries.some(query => query.isLoading);
  const isFetching = queries.some(query => query.isFetching);
  const error = queries.find(query => query.isError)?.error;
  const refetch = () => Promise.all(queries.map(query => query.refetch()));
  const environments=useQuery({queryKey:['codex-environments'],queryFn:()=>api.codexEnvironments.list(),staleTime:300000});
  const providerLabel=(session:Session)=>{if(session.cli_type!=='codex')return sessionKind(session);const id=session.agent_environment_id||'native';return environments.data?.environments.find(env=>env.id===id)?.name||(id.startsWith('provider:')?id.slice(9):id==='native'?'本机默认 Engine':id);};
  const [selected,setSelected]=useState<Set<string>>(()=>new Set());
  const [bulkTargets, setBulkTargets] = useState<string[] | null>(null);
  const [submissionResult, setSubmissionResult] = useState<{ accepted: number; rejected: number } | null>(null);
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null);
  useEffect(() => { setSelected(new Set()); setBulkTargets(null); setDeleteTarget(null); setSubmissionResult(null); }, [projectId]);
  const deletion = useMutation({
    mutationFn: async ({ ids, single }: { ids: string[]; single: boolean }) => {
      const groups = new Map<string, string[]>();
      for (const session of sessions) {
        if (!session.project_id || !ids.includes(session.id)) continue;
        const group = groups.get(session.project_id) ?? [];
        group.push(session.id);
        groups.set(session.project_id, group);
      }
      const results = await Promise.allSettled(Array.from(groups, ([id, group]) => api.sessions.queueEndedRecordDeletions(id, group)));
      const failure = results.find(result => result.status === 'rejected');
      if (failure && results.every(result => result.status === 'rejected')) throw failure.reason;
      const accepted_ids = results.flatMap(result => result.status === 'fulfilled' ? result.value.accepted_ids : []);
      if (single && !accepted_ids.includes(ids[0])) {
        void refetch();
        throw new Error('未能提交这条会话记录，请刷新列表后重试。');
      }
      return { accepted_ids, rejected_ids: ids.filter(id => !accepted_ids.includes(id)) };
    },
    onSuccess: ({ accepted_ids, rejected_ids }) => {
      const accepted = new Set(accepted_ids);
      setBulkTargets(null);
      setDeleteTarget(null);
      setSubmissionResult({ accepted: accepted.size, rejected: rejected_ids.length });
      setSelected(current => new Set([...current].filter(id => !accepted.has(id))));
      setExpandedIds(current => new Set([...current].filter(id => !accepted.has(id))));
      const affectedProjects = new Set(sessions.filter(session => accepted.has(session.id)).map(session => session.project_id));
      for (const key of [['sessions'], ...Array.from(affectedProjects, id => ['project-sessions', id])]) {
        queryClient.setQueryData<{ sessions: Session[] }>(key, current => current && ({
          ...current,
          sessions: current.sessions.map(session => accepted.has(session.id) ? { ...session, record_deletion: 'pending' } : session),
        }));
        void queryClient.invalidateQueries({ queryKey: key });
      }
    },
  });
  const table = useTableModel(sessions, [
    { key: 'name', title: '会话名称', value: (session) => sessionTitle(session, displayNames[session.id]) },
    ...(projects ? [{ key: 'project', title: '所属项目', filterMode: 'enum' as const, value: (session: Session) => projectMap.get(session.project_id ?? '')?.name }] : []),
    { key: 'client', title: 'Provider', value: providerLabel },
    { key: 'created', title: '创建时间', value: (session) => session.created_at, kind: 'date', format: (value) => fmtDateTime(String(value ?? '')) },
    { key: 'updated', title: '最近更新', value: sessionActivity, kind: 'date', format: (value) => fmtDateTime(String(value ?? '')) },
    { key: 'summary', title: '内容摘要', value: sessionSummary },
  ], { key: 'updated', direction: 'desc' });
  const visibleSessions = table.rows;
  const eligible=visibleSessions.filter(canDeleteRecord);
  const selectedIds=sessions.filter(session=>selected.has(session.id)&&canDeleteRecord(session)).map(session=>session.id);
  const allSelected=eligible.length>0&&eligible.every(session=>selected.has(session.id));
  const busy=deletion.isPending;


  const toggleExpanded = (id: string) => setExpandedIds((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  return <div className="flex h-full flex-col" style={{ background: 'var(--bg-secondary)' }}>
    <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 py-2" style={{ borderBottom: '1px solid var(--border)' }}>
      <Clock className="h-4 w-4" style={{ color: 'var(--accent)' }} />
      <span className="text-sm font-semibold" style={{ color: 'var(--text-primary)' }}>{projects ? '会话记录' : '项目会话记录'}</span>
      <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{visibleSessions.length}/{sessions.length}</span>
      {isLoading && sessions.length > 0 && <span role="status" className="text-xs" style={{ color: 'var(--text-secondary)' }}>正在加载其余项目…</span>}
      <TableActionButton disabled={!selectedIds.length||busy} onClick={() => {
        deletion.reset();
        setSubmissionResult(null);
        setBulkTargets(selectedIds);
      }}>批量删除{selectedIds.length?` (${selectedIds.length})`:''}</TableActionButton>
      {submissionResult && <span role={submissionResult.rejected ? 'alert' : 'status'} className="text-xs"
        style={{ color: submissionResult.rejected ? 'var(--error)' : 'var(--text-secondary)' }}>
        {submissionResult.accepted > 0 && `已提交 ${submissionResult.accepted} 条后台删除。`}
        {submissionResult.rejected > 0 && `${submissionResult.rejected} 条未提交，可刷新后重试。`}
      </span>}
      <button onClick={() => refetch()} title="刷新" className="ml-auto rounded p-1 hover:opacity-80" style={{ color: 'var(--text-secondary)' }}><RefreshCw className={`h-3.5 w-3.5 ${isFetching ? 'animate-spin' : ''}`} /></button>
    </div>
    <div className="flex-1 overflow-auto">
      {error && sessions.length > 0 && <p role="alert" className="p-2 text-xs">部分项目会话加载失败：{error.message}</p>}
      <DataTable label="会话历史" model={table} minWidth={1320} expandable actions selectionHeader={<input type="checkbox" aria-label="全选可删除会话" title="全选当前筛选结果中可删除的会话" ref={node=>{if(node)node.indeterminate=!allSelected&&eligible.some(session=>selected.has(session.id));}} checked={allSelected} disabled={!eligible.length||busy} onChange={()=>setSelected(current=>{const next=new Set(current);for(const session of eligible)if(allSelected)next.delete(session.id);else next.add(session.id);return next;})}/>} columnWidths={['w-[23%]', ...(projects ? ['w-36'] : []), 'w-44', 'w-44', 'w-44', '']}
        loading={isLoading && !sessions.length} error={error && !sessions.length ? error.message : undefined} onRetry={() => { void refetch(); }}
        empty={visibleSessions.length === 0} emptyMessage={sessions.length ? '没有匹配的会话' : '还没有会话'}>
                {visibleSessions.map((session) => <ProjectSessionRow key={session.id} session={session} projectName={projects ? projectMap.get(session.project_id ?? '')?.name ?? '—' : undefined} projectPath={projectMap.get(session.project_id ?? '')?.path ?? projectPath} isOpen={openTabIds.has(session.id)} displayName={displayNames[session.id]} expanded={expandedIds.has(session.id)} onToggle={() => toggleExpanded(session.id)} onOpen={onOpen}
                  selected={selected.has(session.id)&&canDeleteRecord(session)} onSelect={()=>setSelected(current=>{const next=new Set(current);if(next.has(session.id))next.delete(session.id);else next.add(session.id);return next;})} providerLabel={providerLabel(session)} deleting={busy} onDelete={(target) => { deletion.reset(); setSubmissionResult(null); setDeleteTarget(target); }} />)}
      </DataTable>
    </div>
    {bulkTargets && <Dialog title="批量删除会话记录" busy={busy} onClose={() => setBulkTargets(null)}>
      <p>确定删除选中的 {bulkTargets.length} 条会话记录？</p>
      <p className="mt-2 text-xs">平台会话记录、保存的输出和 Agent 原始对话文件将在后台永久删除。</p>
      {deletion.error && <p role="alert" className="mt-3 text-xs" style={{ color: 'var(--error)' }}>{deletion.error.message}</p>}
      <footer className="mt-4 flex justify-end gap-2">
        <TableActionButton disabled={busy} onClick={() => setBulkTargets(null)}>取消</TableActionButton>
        <TableActionButton disabled={busy} onClick={() => {
          if (!busy) deletion.mutate({ ids: bulkTargets, single: false });
        }}>{busy ? '提交中…' : '确认批量删除'}</TableActionButton>
      </footer>
    </Dialog>}
    {deleteTarget && <Dialog title="删除记录" busy={deletion.isPending} onClose={() => setDeleteTarget(null)}>
      <p className="break-words text-sm">确定删除“{sessionTitle(deleteTarget, displayNames[deleteTarget.id])}”？</p>
      <p className="mt-2 text-xs" style={{ color: 'var(--text-secondary)' }}>平台会话记录、保存的输出和 Agent 原始对话文件将在后台永久删除。</p>
      {deletion.error && <p role="alert" className="mt-3 text-xs" style={{ color: 'var(--error)' }}>{deletion.error.message}</p>}
      <footer className="mt-4 flex justify-end gap-2">
        <TableActionButton disabled={deletion.isPending} onClick={() => setDeleteTarget(null)}>取消</TableActionButton>
        <TableActionButton disabled={deletion.isPending} style={{ background: 'var(--error)', borderColor: 'var(--error)', color: '#fff' }}
          onClick={() => { if (!busy) deletion.mutate({ ids: [deleteTarget.id], single: true }); }}>{busy ? '提交中…' : '删除记录'}</TableActionButton>
      </footer>
    </Dialog>}
  </div>;
}
