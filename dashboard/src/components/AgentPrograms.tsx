import { useEffect, useRef, useState } from 'react';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import { api, type AgentProgram, type AgentProgramAction, type AgentProgramJob } from '../lib/api';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { AgentIcon } from './AgentIcon';
import { TableFrame } from './table/DataTable';

const labels = { installed: '已安装', missing: '未安装', error: '检测失败', unsupported: '不支持检测' };
const actions = { install: '安装', update: '更新', uninstall: '卸载' };
const scopes = { managed: '平台托管的程序', local: '平台本地 npm 包', global: '服务器全局 npm 包', environment: 'Python 虚拟环境中的程序包' };
const queryKey = (userId: string) => ['agent-programs', userId];
const steps = { queued: 0, checking: 1, applying: 2, verifying: 3 };
type Change = { row: AgentProgram; action: AgentProgramAction };

function ProgramProgress({ job, label }: { job: AgentProgramJob; label: string }) {
  const stages = { queued: '排队中', checking: '检查环境', applying: job.action === 'uninstall' ? '移除程序' : '安装程序', verifying: '验证结果' };
  const step = steps[job.stage];
  const text = step ? `${step}/3 ${stages[job.stage]}` : stages[job.stage];
  return <div className="program-progress" role="progressbar" aria-label={`${label} ${actions[job.action]}进度`}
    aria-valuemin={0} aria-valuemax={3} aria-valuenow={step} aria-valuetext={text}>
    <span>{step > 0 && <b>{step}/3 </b>}{stages[job.stage]}</span><span>{Math.floor(job.elapsedMs / 1000)}s</span>
    {[1, 2, 3].map(index => <i key={index} data-active={index <= step} />)}
  </div>;
}

export function AgentPrograms({ userId, canManage }: { userId: string; canManage: boolean }) {
  const client = useQueryClient();
  const key = queryKey(userId);
  const progressKey = ['agent-program-progress', userId];
  const [errors, setErrors] = useState<Record<string, string>>({});
  const list = useQuery({
    queryKey: key,
    queryFn: api.settings.agentPrograms,
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 0,
  });
  const progress = useQuery({
    queryKey: progressKey,
    queryFn: async ({ signal }) => (await api.settings.programProgress(signal)).jobs ?? [],
    refetchInterval: query => query.state.data?.some(job => job.state === 'running') ? 1000 : false,
    staleTime: 0,
    retry: 1,
  });
  // A full list read probes the CLIs and registries. Only repeat it when work finishes.
  const previous = useRef(progress.data);
  useEffect(() => {
    const jobs = progress.data;
    if (!jobs) return;
    const finished = previous.current?.filter(old => old.state === 'running' &&
      !jobs.some(job => job.id === old.id && job.state === 'running'));
    previous.current = jobs;
    if (!finished?.length) return;
    // A list probe started before completion may still be waiting on the registry.
    void client.cancelQueries({ queryKey: queryKey(userId) });
    client.setQueryData(queryKey(userId), (data: typeof list.data) => data && ({
      programs: data.programs.map(row => {
        const result = jobs.find(job => job.agentId === row.agent.id && job.state === 'succeeded' &&
          finished.some(old => old.id === job.id));
        if (!result || result.version === undefined) return row;
        const status = result.action === 'uninstall' ? 'missing' : 'installed';
        return { ...row, status, version: result.version, canUpdate: false };
      }),
    }));
    void client.invalidateQueries({ queryKey: queryKey(userId) });
  }, [client, progress.data, userId]);
  const pending = useMutationState({
    filters: { mutationKey: key, status: 'pending' },
    select: mutation => mutation.state.variables as Change,
  });
  const change = useMutation({
    mutationKey: key,
    mutationFn: api.settings.changeAgentProgram,
    retry: false,
    onSuccess: async result => {
      if ('job' in result) {
        const { job } = result;
        await client.cancelQueries({ queryKey: progressKey });
        client.setQueryData<AgentProgramJob[]>(progressKey, (jobs = []) => [
          ...jobs.filter(item => item.agentId !== job.agentId), job,
        ]);
      } else {
        void client.invalidateQueries({ queryKey: key });
      }
    },
    onError: (error, { row }) => {
      setErrors(current => ({ ...current, [row.agent.id]: error.message }));
      void client.invalidateQueries({ queryKey: key });
      void client.invalidateQueries({ queryKey: progressKey });
    },
  });
  const rows = list.data?.programs;
  function run(row: AgentProgram, action: AgentProgramAction) {
    if (row.scope && (action === 'uninstall' || (action === 'update' && row.scope === 'global'))) {
      const target = action === 'update' ? ` 至 ${row.latestVersion}` : '';
      const impact = row.scope === 'global' ? '此操作也会影响平台外使用该命令的程序。' : '';
      if (!window.confirm(`确认${actions[action]} ${row.agent.label}${target}（${scopes[row.scope]}）？${impact}`)) return;
    }
    setErrors(current => ({ ...current, [row.agent.id]: '' }));
    change.mutate({ row, action });
  }

  return <section className="settings-panel-section agent-programs" aria-label="Agent 程序管理">
    <div className="agent-programs-heading">
      <h4>Agent 程序{rows && <span>已安装 {rows.filter(row => row.status === 'installed').length} / {rows.length}</span>}</h4>
      <button type="button" disabled={list.isFetching} onClick={() => { setErrors({}); void list.refetch(); void progress.refetch(); }}>
        <RefreshCw size={14} className={list.isFetching ? 'animate-spin' : ''} aria-hidden="true" />
        {list.isFetching ? '检测中…' : '刷新'}
      </button>
    </div>
    {list.error && <p role="alert">{list.error.message}</p>}
    {progress.error && <p role="alert">进度获取失败，请刷新核对操作结果。</p>}
    {rows?.map(({ agent }) => {
      const job = progress.data?.find(item => item.agentId === agent.id);
      const error = errors[agent.id] || job?.error;
      if (!error || job?.state === 'running' || pending.some(item => item.row.agent.id === agent.id)) return null;
      return <p key={agent.id} role="alert">{agent.label} {error}</p>;
    })}
    {rows && <TableFrame label="Agent 程序版本" tableClassName="program-versions" loading={list.isFetching} fitWidth pagination={false} header={<>
        <th>Agent</th><th>安装状态</th><th>已装版本</th><th>最新版本</th><th>最新发布时间</th>
        {canManage && <th className="agent-program-actions">操作</th>}
      </>}>
      {rows.map(row => {
        const { agent, status, detail, version, latestVersion, publishedAt } = row;
        const running = progress.data?.find(job => job.agentId === agent.id && job.state === 'running');
        const submitting = pending.find(item => item.row.agent.id === agent.id);
        const action = running?.action ?? submitting?.action;
        const inUse = row.inUse && status === 'installed';
        const blocked = inUse ? '仍有 agent 使用此程序，切换或关闭后可卸载' : undefined;
        return <tr key={agent.id}>
          <th scope="row"><span><AgentIcon session={{ agent }} className="h-4 w-4 shrink-0" />{agent.label}</span></th>
          <td data-status={action ? 'running' : status}>
            <span role="status">{action ? `${actions[action]}中` : (inUse ? '使用中' : labels[status])}</span>
            {!canManage && running && <ProgramProgress job={running} label={agent.label} />}
            {!action && detail && <small>{detail}</small>}
          </td>
          <td data-label="已装版本">{version ?? '—'}</td>
          <td data-label="最新版本">{latestVersion ?? '—'}</td>
          <td data-label="最新发布时间">{publishedAt
            ? <time dateTime={publishedAt}>{formatDisplayTimestamp(publishedAt).slice(0, 16)}</time> : '—'}</td>
          {canManage && <td className="agent-program-action">
            {running ? <ProgramProgress job={running} label={agent.label} /> : <>
              {status === 'missing' && <button type="button" aria-label={`安装 ${agent.label}`} disabled={!!submitting}
                onClick={() => run(row, 'install')}>安装{row.installVersion && ` ${row.installVersion}`}</button>}
              {status === 'installed' && (row.scope ? <div>
                {row.canUpdate && <button type="button" aria-label={`更新 ${agent.label}`} disabled={!!submitting}
                  onClick={() => run(row, 'update')}>更新</button>}
                <button type="button" className="agent-program-remove" aria-label={`卸载 ${agent.label}`}
                  title={blocked} aria-description={blocked} disabled={!!submitting || row.inUse}
                  onClick={() => run(row, 'uninstall')}>卸载</button>
              </div> : <small>外部管理</small>)}
            </>}
          </td>}
        </tr>;
      })}
    </TableFrame>}
    {rows?.some(row => row.status !== 'unsupported' && !row.latestVersion) &&
      <p className="agent-program-note">部分发布信息暂时无法获取，可稍后刷新。</p>}
  </section>;
}
