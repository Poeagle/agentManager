import {formatDisplayTimestamp, useDisplayClock} from '../lib/display-clock';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw } from 'lucide-react';
import {api,type AgentQuotaResponse} from '../lib/api';
import type {AgentDescriptor} from '../lib/agents';
import {AgentIcon} from './AgentIcon';
import {quotaColor} from '../lib/quota-color';

const QUOTA_REFRESH_MS = 5 * 60_000;

export function formatQuotaResetTime(value: number | null | undefined) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  // The quota API supplies Unix seconds, not milliseconds.
  const date = new Date(value * 1000);
  if (Number.isNaN(date.getTime())) return null;
  return `周额度重置时间（本地时间）：${date.toLocaleString(undefined, { timeZoneName: 'short' })}`;
}

export function weeklyQuotaTitle(label: string, quota: NonNullable<AgentQuotaResponse['quota']>, refreshFailed?: boolean) {
  return [`${label} 周额度剩余 ${quota.remainingPercent}% · 已用 ${quota.usedPercent}%`, formatQuotaResetTime(quota.resetsAt) ?? '周额度重置时间未知',
      `${quota.stale ? '上次成功额度采集完成时间' : '额度采集完成时间'} ${formatDisplayTimestamp(quota.checkedAt)}`,
      '每分钟后台采集，页面仅读缓存', ...(refreshFailed ? ['刷新失败，显示上次成功数据'] : [])].join('\n');
}

export function weeklyQuotaOptions(queryKey: string[], queryFn: () => Promise<AgentQuotaResponse>) {
  return queryOptions({
    queryKey,
    queryFn,
    refetchInterval: QUOTA_REFRESH_MS,
    refetchIntervalInBackground: false,
    staleTime: QUOTA_REFRESH_MS,
    retry: false,
  });
}

export function AgentQuotaIndicator({agent}: {agent: AgentDescriptor}) {
  useDisplayClock();
  const label = agent.label;
  const queryKey = ['agent-weekly-quota', agent.id, 'global'];
  const readQuota = (force = false) => api.agentQuota.read(agent.id, force);
  const queryClient = useQueryClient();
  const refresh = useMutation({
    mutationFn: () => readQuota(true),
    onSuccess: (data) => queryClient.setQueryData(queryKey, data),
  });
  const quotaQuery = useQuery(weeklyQuotaOptions(queryKey, () => readQuota()));
  const quota = quotaQuery.data?.quota;
  const notApplicable = quotaQuery.data?.reason === 'not_applicable';
  const refreshFailed = refresh.isError || quotaQuery.isError || !!quota?.stale;
  const color = quota ? quotaColor(quota.remainingPercent) : 'var(--text-muted)';
  const title = quota
    ? weeklyQuotaTitle(label, quota, refreshFailed)
    : notApplicable ? (quotaQuery.data?.message ?? '当前认证方式不提供账号额度') : quotaQuery.isError
      ? `${label} 周额度读取失败 · 每 5 分钟重试`
      : `正在读取 ${label} 周额度`;

  return (
    <div
      aria-label={quota ? `${label} 周额度剩余 ${quota.remainingPercent}%` : `${label} 周额度`}
      title={title}
      className="relative flex h-6 max-w-full items-center gap-1 overflow-hidden whitespace-nowrap rounded border px-1.5"
      style={{
        borderColor: 'var(--border)',
        background: 'var(--bg-tertiary)',
        color: 'var(--text-secondary)',
      }}
    >
      <AgentIcon session={{agent}} className="h-3.5 w-3.5 shrink-0"/>
      <span className="truncate text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>{label}</span>
      <strong className="text-[11px] font-medium tabular-nums" style={{ color }}>
        {quota ? `${quota.remainingPercent}%` : notApplicable ? 'N/A' : quotaQuery.isError ? 'Unavailable' : 'Loading'}
      </strong>
      <button type="button" aria-label={`刷新 ${label} 额度`} title="重新读取后台额度缓存，不触发采集"
        disabled={refresh.isPending || quotaQuery.isFetching}
        onClick={() => refresh.mutate()}
        className="ml-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded hover:opacity-75 disabled:opacity-40"
        style={{ color: refreshFailed ? 'var(--error)' : 'var(--text-muted)' }}
      >
        <RefreshCw aria-hidden="true" className={`h-3 w-3 ${refresh.isPending || quotaQuery.isFetching ? 'animate-spin motion-reduce:animate-none' : ''}`} />
      </button>
      {refreshFailed && <span role="status" className="sr-only">刷新失败</span>}
      <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-px" style={{ background: 'var(--border)' }}>
        <span className="block h-full transition-[width] duration-500 motion-reduce:transition-none" style={{ width: `${quota?.remainingPercent ?? 0}%`, background: color }} />
      </span>
    </div>
  );
}
