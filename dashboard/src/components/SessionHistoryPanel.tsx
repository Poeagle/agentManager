import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {sessionAgent} from '../lib/agents';
import { tableTime, useTableModel } from './table/use-table-model';
import { DataTable } from './table/DataTable';
import { useState,useEffect } from 'react';
import { useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import { useStreamStore } from '../lib/websocket';
import { projectSessionSummaryOptions } from '../lib/workspace-session-list';
import { Clock, RefreshCw, Trash2 } from 'lucide-react';
import { api, type Project, type Session } from '../lib/api';
import { TableActionButton, TableActions } from './table/TableActions';
import { Dialog } from './Dialog';
import { estimatedCostColor, compactUsageCosts, formatEstimatedTokenCost } from './estimated-token-cost';
import { recordedCachePercent, uncachedInputTokens } from '../lib/session-metadata';

const DELETABLE = new Set(['completed', 'failed', 'cancelled']);

function canDeleteRecord(session: Session): boolean {
  return session.record_deletion !== 'pending' && (session.tab_closed || DELETABLE.has(session.status))
    && session.my_access_level !== 'read' && session.my_access_level !== 'write';
}

function fmtDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const time = tableTime(value);
  if (time == null) return '—';
  return formatDisplayTimestamp(time).slice(0,16);
}

function sessionKind(session: Session): string {
  if (session.mode === 'terminal' || session.task === 'Terminal') return '终端会话';
  return sessionAgent(session).label;
}

function sessionTitle(session: Session, displayName?: string): string {
  return displayName?.trim() || session.task?.trim() || sessionKind(session);
}

function sessionActivity(session: Session): string | null | undefined {
  return session.last_activity_at || session.completed_at || session.started_at || session.created_at;
}

function ProjectSessionRow({
  session,
  isOpen,
  displayName,
  onOpen,
  onDelete,
  deleting, selected, onSelect, projectName,
}: {
  session: Session;
  isOpen: boolean;
  displayName?: string;
  onOpen: (session: Session) => void;
  onDelete: (session: Session) => void;
  deleting: boolean;
  selected: boolean;
  onSelect: () => void;
  projectName?: string;
}) {
  const activity = sessionActivity(session);
  const pending = session.record_deletion === 'pending';
  const failed = session.record_deletion === 'failed';
  const title = sessionTitle(session, displayName);
  const usage = session.recorded_usage;
  const tokens = usage?.tokens;
  const partial = usage && !usage.complete;
  const formatNumber = (value: number | null | undefined, metric:'tokens'|'requests'|'output'='tokens') => value == null ? '—'
    : <span>{partial ? '≥' : ''}{metricText(new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value), metricColor(metric,value))}</span>;
  const costs = compactUsageCosts(usage?.costs?.length ? usage.costs : usage?.cost ? [usage.cost] : []);
  const amount = (field: 'amount' | 'input' | 'cache' | 'reasoning' | 'output') => {
    const values = costs.flatMap(cost => {
      const value = field === 'amount' ? cost.amount : cost.breakdown?.[field];
      return value == null ? [] : [{text:formatEstimatedTokenCost(value, cost.unit, !cost.complete || !!partial),color:estimatedCostColor(value,cost.unit)}];
    });
    return values.length ? <span className="session-chat-estimated-cost"> ({values.map(({text,color},i)=><span key={i}>{i>0&&' / '}{metricText(text, color)}</span>)})</span> : null;
  };
  const values = [
    <>{formatNumber(tokens?.total_tokens)}{amount('amount')}</>,
    <>{formatNumber(uncachedInputTokens(tokens))}{amount('input')}</>,
    <>{formatNumber(tokens?.cached_input_tokens)}{amount('cache')}</>,
    <>{recordedCachePercent(tokens) == null ? '—' : `${recordedCachePercent(tokens)!.toFixed(2)}%`}</>,
    <>{formatNumber(tokens?.reasoning_output_tokens, 'output')}{amount('reasoning')}</>,
    <>{formatNumber(tokens?.output_tokens, 'output')}{amount('output')}</>,
    <>{formatNumber(usage?.requests, 'requests')}</>,
    <>{formatNumber(usage?.tool_calls, 'requests')}</>,
  ];

  return (
    <tr className="group" style={{ background: isOpen ? 'var(--selection)' : 'transparent' }}>
      <td className="w-8 text-center"><input type="checkbox" aria-label={`选择会话 ${title}`} checked={selected} disabled={deleting||!canDeleteRecord(session)} onChange={onSelect}/></td>
      <td>
        <button type="button" disabled={pending || session.tab_closed} onClick={() => onOpen(session)} className="block w-full truncate text-left text-xs font-semibold transition-colors group-hover:text-[var(--accent)]" title={isOpen ? '跳转到该 agent' : '打开该 agent'}>
          {title}
        </button>
      </td>
      {projectName !== undefined && <td><span className="block truncate" title={projectName}>{projectName}</span></td>}
      {values.map((value, index) => <td key={index} className="whitespace-nowrap text-ui-11 tabular-nums text-[var(--text-secondary)]">{value}</td>)}
      <td className="session-history-created whitespace-nowrap text-ui-11 tabular-nums" style={{ color: 'var(--text-secondary)' }}>{fmtDateTime(session.created_at)}</td>
      <td className="session-history-updated whitespace-nowrap text-ui-11 tabular-nums" style={{ color: 'var(--text-secondary)' }}>{fmtDateTime(activity)}</td>
      <td><TableActions>
        {pending && <span className="text-ui-10" role="status">后台删除中</span>}
        {failed && <span className="text-ui-10" style={{ color: 'var(--error)' }}>{session.record_deletion_error || '删除失败'}，可重试</span>}
        <TableActionButton disabled={deleting || !canDeleteRecord(session)}
        aria-label={`删除会话 ${title}`} title={pending ? '后台删除中' : canDeleteRecord(session) ? '删除会话记录' : '请先关闭 agent 后再删除'}
        style={{ color: 'var(--error)' }} onClick={() => onDelete(session)}><Trash2 className="h-3.5 w-3.5" />删除</TableActionButton></TableActions></td>
    </tr>
  );
}

export function SessionHistoryPanel({
  projectId, projects,
  openTabIds,
  displayNames = {},
  onOpen,
}: {
  projectId?: string;
  projects?: readonly Project[];
  openTabIds: Set<string>;
  displayNames?: Record<string, string>;
  onOpen: (session: Session) => void;
}) {
  const queryClient = useQueryClient();
  const connected = useStreamStore(state => state.connected);
  const projectIds = projects?.map(project => project.id) ?? (projectId ? [projectId] : []);
  const projectMap = new Map(projects?.map(project => [project.id, project]));
  const queries = useQueries({ queries: projectIds.map(id =>
    projectSessionSummaryOptions(connected, id),
  ) });
  const sessions = queries.flatMap(query => query.data?.sessions ?? []).filter(session =>
    !session.tab_closed || session.record_deletion === 'failed');
  const isLoading = queries.some(query => query.isLoading);
  const isFetching = queries.some(query => query.isFetching);
  const error = queries.find(query => query.isError)?.error;
  const refetch = () => Promise.all(queries.map(query => query.refetch()));
  const [selected,setSelected]=useState<Set<string>>(()=>new Set());
  const [bulkTargets, setBulkTargets] = useState<Session[] | null>(null);
  const [submissionResult, setSubmissionResult] = useState<{ accepted: number; rejected: number } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Session | null>(null);
  useEffect(() => { setSelected(new Set()); setBulkTargets(null); setDeleteTarget(null); setSubmissionResult(null); }, [projectId]);
  const platformOnlyCount = bulkTargets?.filter(session => session.platform_only_deletion).length ?? 0;
  const deletion = useMutation({
    mutationFn: async ({ targets, single }: { targets: Session[]; single: boolean }) => {
      const ids = targets.map(target => target.id);
      const platformOnly = new Set(targets.filter(target => target.platform_only_deletion).map(target => target.id));
      const closed = sessions.filter(session => session.tab_closed && ids.includes(session.id) && !platformOnly.has(session.id));
      const retries = await Promise.allSettled(closed.map(session => api.sessions.queueRecordDeletion(session.id)));
      const retried = closed.filter((_, index) => retries[index].status === 'fulfilled').map(session => session.id);
      const groups = new Map<string, string[]>();
      for (const session of sessions) {
        if (!session.project_id || session.tab_closed || !ids.includes(session.id)) continue;
        const group = groups.get(session.project_id) ?? [];
        group.push(session.id);
        groups.set(session.project_id, group);
      }
      const results = await Promise.allSettled(Array.from(groups, ([id, group]) => {
        const limited = group.filter(sessionId => platformOnly.has(sessionId));
        return limited.length ? api.sessions.queueEndedRecordDeletions(id, group, limited) : api.sessions.queueEndedRecordDeletions(id, group);
      }));
      const failure = results.find(result => result.status === 'rejected');
      if (failure && results.every(result => result.status === 'rejected')) throw failure.reason;
      const accepted_ids = [...retried, ...results.flatMap(result => result.status === 'fulfilled' ? result.value.accepted_ids : [])];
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
      const affectedProjects = new Set(sessions.filter(session => accepted.has(session.id)).map(session => session.project_id));
      for (const key of [['sessions'], ...Array.from(affectedProjects, id => ['project-sessions', id])]) {
        queryClient.setQueriesData<{ sessions: Session[] }>({ queryKey: key }, current => current && ({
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
    { key: 'total', title: '总 Token', description: '该会话全部已保存用量，括号内为预估金额', kind: 'number', value: session => session.recorded_usage?.tokens?.total_tokens },
    { key: 'input', title: '输入', description: '未命中缓存的输入 Token，括号内为预估金额', kind: 'number', value: session => uncachedInputTokens(session.recorded_usage?.tokens) },
    { key: 'cache', title: '缓存', description: '缓存输入 Token，括号内为预估金额', kind: 'number', value: session => session.recorded_usage?.tokens?.cached_input_tokens },
    { key: 'hit', title: '缓存命中率', kind: 'number', value: session => recordedCachePercent(session.recorded_usage?.tokens) },
    { key: 'reasoning', title: '推理', description: '推理 Token 已包含在输出中，括号内为预估金额', kind: 'number', value: session => session.recorded_usage?.tokens?.reasoning_output_tokens },
    { key: 'output', title: '输出', description: '输出 Token 包含推理 Token，括号内为预估金额', kind: 'number', value: session => session.recorded_usage?.tokens?.output_tokens },
    { key: 'requests', title: '轮次', kind: 'number', value: session => session.recorded_usage?.requests },
    { key: 'calls', title: '调用', kind: 'number', value: session => session.recorded_usage?.tool_calls },
    { key: 'created', title: '创建时间', value: (session) => session.created_at, kind: 'date', format: (value) => fmtDateTime(String(value ?? '')) },
    { key: 'updated', title: '最近更新', value: sessionActivity, kind: 'date', format: (value) => fmtDateTime(String(value ?? '')) },
  ], { key: 'updated', direction: 'desc' });
  const visibleSessions = table.rows;
  const eligible=visibleSessions.filter(canDeleteRecord);
  const selectedIds=sessions.filter(session=>selected.has(session.id)&&canDeleteRecord(session)).map(session=>session.id);
  const allSelected=eligible.length>0&&eligible.every(session=>selected.has(session.id));
  const busy=deletion.isPending;


  return <div className="flex h-full flex-col page-content" style={{ background: 'var(--bg-primary)' }}>
    <div className="flex shrink-0 flex-wrap items-center gap-2 py-3">
      <Clock className="h-4 w-4" />
      <span className="workspace-page-title text-sm" style={{ color: 'var(--text-primary)' }}>{projects ? '会话记录' : '项目会话记录'}</span>
      <span className="text-xs" style={{ color: 'var(--text-secondary)' }}>{visibleSessions.length}/{sessions.length}</span>
      {isLoading && sessions.length > 0 && <span role="status" className="text-xs" style={{ color: 'var(--text-secondary)' }}>正在加载其余项目…</span>}
      <TableActionButton disabled={!selectedIds.length||busy} onClick={() => {
        deletion.reset();
        setSubmissionResult(null);
        setBulkTargets(sessions.filter(session => selectedIds.includes(session.id)));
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
      <DataTable label="会话历史" model={table} minWidth={1300} actions actionsWidth={projectId ? undefined : 148}
        className="session-history-usage-table" selectionHeader={<input type="checkbox" aria-label="全选可删除会话" title="全选当前筛选结果中可删除的会话" ref={node=>{if(node)node.indeterminate=!allSelected&&eligible.some(session=>selected.has(session.id));}} checked={allSelected} disabled={!eligible.length||busy} onChange={()=>setSelected(current=>{const next=new Set(current);for(const session of eligible)if(allSelected)next.delete(session.id);else next.add(session.id);return next;})}/>}
        loading={isLoading && !sessions.length} error={error && !sessions.length ? error.message : undefined} onRetry={() => { void refetch(); }}
        empty={visibleSessions.length === 0} emptyMessage={sessions.length ? '没有匹配的会话' : '还没有会话'}>
                {visibleSessions.map((session) => <ProjectSessionRow key={session.id} session={session} projectName={projects ? projectMap.get(session.project_id ?? '')?.name ?? '—' : undefined} isOpen={openTabIds.has(session.id)} displayName={displayNames[session.id]} onOpen={onOpen}
                  selected={selected.has(session.id)&&canDeleteRecord(session)} onSelect={()=>setSelected(current=>{const next=new Set(current);if(next.has(session.id))next.delete(session.id);else next.add(session.id);return next;})} deleting={busy} onDelete={(target) => { deletion.reset(); setSubmissionResult(null); setDeleteTarget(target); }} />)}
      </DataTable>
    </div>
    {bulkTargets && <Dialog title="批量删除会话记录" busy={busy} onClose={() => setBulkTargets(null)}>
      <p>确定删除选中的 {bulkTargets.length} 条会话记录？</p>
      <p className="mt-2 text-xs">平台会话记录和保存的输出将在后台永久删除。
        {platformOnlyCount > 0 && `其中 ${platformOnlyCount} 条的 Provider 已移除，保留原始对话文件。`}
        {platformOnlyCount < bulkTargets.length && `${platformOnlyCount ? '其余记录的' : ''}Agent 原始对话文件也会永久删除。`}
      </p>
      {deletion.error && <p role="alert" className="mt-3 text-xs" style={{ color: 'var(--error)' }}>{deletion.error.message}</p>}
      <footer className="mt-4 flex justify-end gap-2">
        <TableActionButton disabled={busy} onClick={() => setBulkTargets(null)}>取消</TableActionButton>
        <TableActionButton disabled={busy} onClick={() => {
          if (!busy) deletion.mutate({ targets: bulkTargets, single: false });
        }}>{busy ? '提交中…' : '确认批量删除'}</TableActionButton>
      </footer>
    </Dialog>}
    {deleteTarget && <Dialog title="删除记录" busy={deletion.isPending} onClose={() => setDeleteTarget(null)}>
      <p className="break-words text-sm">确定删除“{sessionTitle(deleteTarget, displayNames[deleteTarget.id])}”？</p>
      <p className="mt-2 text-xs" style={{ color: 'var(--text-secondary)' }}>
        {deleteTarget.platform_only_deletion ? 'Provider 已移除。仅永久删除平台记录和保存的输出，保留原始对话文件。' : '平台会话记录、保存的输出和 Agent 原始对话文件将在后台永久删除。'}
      </p>
      {deletion.error && <p role="alert" className="mt-3 text-xs" style={{ color: 'var(--error)' }}>{deletion.error.message}</p>}
      <footer className="mt-4 flex justify-end gap-2">
        <TableActionButton disabled={deletion.isPending} onClick={() => setDeleteTarget(null)}>取消</TableActionButton>
        <TableActionButton disabled={deletion.isPending} style={{ background: 'var(--error)', borderColor: 'var(--error)', color: '#fff' }}
          onClick={() => { if (!busy) deletion.mutate({ targets: [deleteTarget], single: true }); }}>{busy ? '提交中…' : '删除记录'}</TableActionButton>
      </footer>
    </Dialog>}
  </div>;
}
