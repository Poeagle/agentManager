import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { api, type AgentProgram, type AgentProgramAction } from '../lib/api';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { AgentIcon } from './AgentIcon';
import { TableFrame } from './table/DataTable';

const labels = { installed: '已安装', missing: '未安装', error: '检测失败', unsupported: '不支持检测' };
const actions = { install: '安装', update: '更新', uninstall: '卸载' };
const scopes = { managed: '平台托管的程序', local: '平台本地 npm 包', global: '服务器全局 npm 包', environment: 'Python 虚拟环境中的程序包' };
const queryKey = (userId: string) => ['agent-programs', userId];

export function AgentPrograms({ userId, canManage }: { userId: string; canManage: boolean }) {
  const client = useQueryClient();
  const key = queryKey(userId);
  const busy = useIsMutating({ mutationKey: key }) > 0;
  const list = useQuery({
    queryKey: key,
    queryFn: api.settings.agentPrograms,
    refetchOnWindowFocus: false,
    enabled: !busy,
    retry: false,
    staleTime: 15_000,
  });
  const change = useMutation({
    mutationKey: key,
    mutationFn: api.settings.changeAgentProgram,
    onSuccess: (result, { row }) => {
      client.setQueryData(key, (data: typeof list.data) => data && ({
        programs: data.programs.map(item => item.agent.id === row.agent.id ? { ...item, ...result, canUpdate: false } : item),
      }));
    },
    onSettled: () => client.invalidateQueries({ queryKey: key, refetchType: 'none' }),
  });
  const rows = list.data?.programs;
  const pending = change.isPending ? change.variables : null;
  function run(row: AgentProgram, action: AgentProgramAction) {
    if (row.scope && (action === 'uninstall' || (action === 'update' && row.scope === 'global'))) {
      const target = action === 'update' ? ` 至 ${row.latestVersion}` : '';
      const impact = row.scope === 'global' ? '此操作也会影响平台外使用该命令的程序。' : '';
      if (!window.confirm(`确认${actions[action]} ${row.agent.label}${target}（${scopes[row.scope]}）？${impact}`)) return;
    }
    change.mutate({ row, action });
  }

  return <section className="settings-panel-section agent-programs" aria-label="Agent 程序管理">
    <div className="agent-programs-heading">
      <h4>Agent 程序{rows && <span>已安装 {rows.filter(row => row.status === 'installed').length} / {rows.length}</span>}</h4>
      <button type="button" disabled={list.isFetching || busy} onClick={() => { change.reset(); void list.refetch(); }}>
        <RefreshCw size={14} className={list.isFetching ? 'animate-spin' : ''} aria-hidden="true" />
        {list.isFetching ? '检测中…' : '刷新'}
      </button>
    </div>
    {list.error && <p role="alert">{list.error.message}</p>}
    {change.error && <p role="alert">{change.variables.row.agent.label} {change.error.message}</p>}
    {rows && <TableFrame label="Agent 程序版本" tableClassName="program-versions" loading={list.isFetching} fitWidth pagination={false} header={<>
        <th>Agent</th><th>安装状态</th><th>已装版本</th><th>最新版本</th><th>最新发布时间</th>
        {canManage && <th className="agent-program-actions">操作</th>}
      </>}>
      {rows.map(row => {
        const { agent, status, detail, version, latestVersion, publishedAt } = row;
        const progress = pending?.row.agent.id === agent.id ? `${actions[pending.action]}中…` : null;
        const disabled = busy || list.isFetching;
        const inUse = row.inUse && status === 'installed';
        const blocked = inUse ? '仍有 agent 使用此程序，切换或关闭后可卸载' : undefined;
        return <tr key={agent.id}>
          <th scope="row"><span><AgentIcon session={{ agent }} className="h-4 w-4 shrink-0" />{agent.label}</span></th>
          <td data-status={status}><span role="status">{progress ?? (inUse ? '使用中' : labels[status])}</span>{detail && <small>{detail}</small>}</td>
          <td data-label="已装版本">{version ?? '—'}</td>
          <td data-label="最新版本">{latestVersion ?? '—'}</td>
          <td data-label="最新发布时间">{publishedAt
            ? <time dateTime={publishedAt}>{formatDisplayTimestamp(publishedAt).slice(0, 16)}</time> : '—'}</td>
          {canManage && <td className="agent-program-action">
            {status === 'missing' && <button type="button" aria-label={`安装 ${agent.label}`} disabled={disabled}
              onClick={() => run(row, 'install')}>安装{row.installVersion && ` ${row.installVersion}`}</button>}
            {status === 'installed' && (row.scope ? <div>
              {row.canUpdate && <button type="button" aria-label={`更新 ${agent.label}`} disabled={disabled}
                onClick={() => run(row, 'update')}>更新</button>}
              <button type="button" className="agent-program-remove" aria-label={`卸载 ${agent.label}`}
                title={blocked} aria-description={blocked} disabled={disabled || row.inUse}
                onClick={() => run(row, 'uninstall')}>卸载</button>
            </div> : <small>外部管理</small>)}
          </td>}
        </tr>;
      })}
    </TableFrame>}
    {rows?.some(row => row.status !== 'unsupported' && !row.latestVersion) &&
      <p className="agent-program-note">部分发布信息暂时无法获取，可稍后刷新。</p>}
  </section>;
}
