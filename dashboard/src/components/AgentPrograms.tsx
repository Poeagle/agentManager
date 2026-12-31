import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { api } from '../lib/api';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { AgentIcon } from './AgentIcon';
import { TableFrame } from './table/DataTable';

const labels = { installed: '已安装', missing: '未安装', error: '检测失败', unsupported: '不支持检测' };
const queryKey = (userId: string) => ['agent-programs', userId];

export function AgentPrograms({ userId, canInstall }: { userId: string; canInstall: boolean }) {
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
  const install = useMutation({
    mutationKey: key,
    mutationFn: api.settings.installAgentProgram,
    onSuccess: (result, id) => {
      client.setQueryData(key, (data: typeof list.data) => data && ({
        programs: data.programs.map(row => row.agent.id === id ? { ...row, ...result } : row),
      }));
    },
    onError: () => client.invalidateQueries({ queryKey: key, refetchType: 'none' }),
  });
  const rows = list.data?.programs;
  const pendingId = install.isPending ? install.variables : null;
  const failed = rows?.find(row => row.agent.id === install.variables);
  const showActions = canInstall && rows?.some(row => row.status === 'missing');

  return <section className="settings-panel-section agent-programs" aria-label="Agent 程序管理">
    <div className="agent-programs-heading">
      <h4>Agent 程序{rows && <span>已安装 {rows.filter(row => row.status === 'installed').length} / {rows.length}</span>}</h4>
      <button type="button" disabled={list.isFetching || busy} onClick={() => { install.reset(); void list.refetch(); }}>
        <RefreshCw size={14} className={list.isFetching ? 'animate-spin' : ''} aria-hidden="true" />
        {list.isFetching ? '检测中…' : '刷新'}
      </button>
    </div>
    {list.error && <p role="alert">{list.error.message}</p>}
    {install.error && <p role="alert">{failed?.agent.label} {install.error.message}</p>}
    {rows && <TableFrame label="Agent 程序版本" tableClassName="program-versions" loading={list.isFetching} fitWidth pagination={false} header={<>
        <th>Agent</th><th>安装状态</th><th>已装版本</th><th>最新版本</th><th>最新发布时间</th>
        {showActions && <th>操作</th>}
      </>}>
      {rows.map(row => {
        const { agent, status, detail, version, latestVersion, publishedAt } = row;
        const pending = agent.id === pendingId;
        return <tr key={agent.id}>
          <th scope="row"><span><AgentIcon session={{ agent }} className="h-4 w-4 shrink-0" />{agent.label}</span></th>
          <td data-status={status}><span role="status">{pending ? '安装中…' : labels[status]}</span>{detail && <small>{detail}</small>}</td>
          <td data-label="已装版本">{version ?? '—'}</td>
          <td data-label="最新版本">{latestVersion ?? '—'}</td>
          <td data-label="最新发布时间">{publishedAt
            ? <time dateTime={publishedAt}>{formatDisplayTimestamp(publishedAt).slice(0, 16)}</time> : '—'}</td>
          {showActions && <td className="agent-program-action">{status === 'missing' &&
            <button type="button" aria-label={`安装 ${agent.label}`} disabled={busy || list.isFetching}
              onClick={() => install.mutate(agent.id)}>
              安装{row.installVersion && ` ${row.installVersion}`}
            </button>}
          </td>}
        </tr>;
      })}
    </TableFrame>}
    {rows?.some(row => row.status !== 'unsupported' && !row.latestVersion) &&
      <p className="agent-program-note">部分发布信息暂时无法获取，可稍后刷新。</p>}
  </section>;
}
