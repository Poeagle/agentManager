import { useEffect, useId, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { api, type AuthStatus, type DailyUsageDimension, type DailyUsageGroup } from '../lib/api';
import { recordedCachePercent, uncachedInputTokens } from '../lib/session-metadata';
import { DAILY_USAGE_QUERY_KEY, useStreamStore } from '../lib/websocket';
import { UsageStatisticsLabel } from './ConversationStatisticsLabel';
import { Dialog } from './Dialog';
import { codexProviderStatus, useCodexProviderStatuses } from './CodexProviderPages';
import { formatEstimatedTokenCost } from './estimated-token-cost';

const percent = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });
const count = new Intl.NumberFormat('en');
const dimensions: Record<DailyUsageDimension, string> = {model:'模型',project:'项目',engine:'Engine 账号'};
const browserDay = () => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return start.getTime();
};

export function DailyUserUsageLabel({userId}: {userId: string}) {
  const [day, setDay] = useState(browserDay);
  const [open, setOpen] = useState(false);
  const connected = useStreamStore(state => state.connected);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const queryKey = [...DAILY_USAGE_QUERY_KEY, userId, timezone, day];
  const {data, isError} = useQuery({
    queryKey,
    queryFn: ({signal}) => api.auth.dailyUsage(timezone, signal),
    staleTime: connected ? Infinity : 0,
    refetchOnWindowFocus: true,
    refetchInterval: connected ? false : 30_000,
    retry: false,
  });

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timer);
      setDay(browserDay());
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      timer = setTimeout(update, midnight.getTime() - Date.now() + 50);
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  return <div className="conversation-daily-usage" role="group" aria-label="当前用户今日用量">
    <button type="button" className="conversation-daily-usage-trigger" aria-label="查看今日 Token 用量"
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      {data?.usage.requests === 0 ? <span>0 tokens · 0 rounds | 0 calls</span>
        : data ? <UsageStatisticsLabel value={data.usage} description={`Usage recorded today for your platform account (${timezone}).`}
            quotaPercent={data.estimated_quota_percent}/>
          : <span title={isError ? '今日用量读取失败' : '正在读取今日用量'}>—</span>}
    </button>
    {open && <DailyUsageDialog key={day} queryKey={queryKey} timezone={timezone} day={day} connected={connected} onClose={() => setOpen(false)}/>}
  </div>;
}

function DailyUsageDialog({queryKey, timezone, day, connected, onClose}: {
  queryKey:readonly unknown[];timezone:string;day:number;connected:boolean;onClose:()=>void;
}) {
  const [groupBy, setGroupBy] = useState<DailyUsageDimension>('model');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const tableId = useId();
  const isAdmin = useQueryClient().getQueryData<AuthStatus>(['auth-status'])?.user?.role === 'admin';
  const {quotas, balances} = useCodexProviderStatuses(isAdmin);
  const {data, isError, refetch} = useQuery({
    queryKey: [...queryKey, 'breakdown', groupBy],
    queryFn: ({signal}) => api.auth.dailyUsage(timezone, signal, groupBy),
    refetchInterval: connected ? false : 30_000,
    retry: false,
  });
  const breakdown = data?.breakdown;
  const date = new Intl.DateTimeFormat('sv-SE', {timeZone:timezone}).format(day);

  function toggle(key: string) {
    setExpanded(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function renderRows(rows: DailyUsageGroup[], order: DailyUsageDimension[], path: Array<string|null> = []): ReactNode {
    return rows.map(row => {
      const branch = [...path, row.key];
      const key = JSON.stringify(branch);
      const open = expanded.has(key);
      const dimension = order[path.length];
      const status = dimension === 'engine' && row.key
        ? codexProviderStatus(row.name, quotas.get(row.key), balances.get(row.key)) : undefined;
      return <UsageBranch key={key} row={row} depth={path.length} open={open} onToggle={() => toggle(key)}
        dimension={dimension} status={status}>
        {open && renderRows(row.children, order, branch)}
      </UsageBranch>;
    });
  }

  return <Dialog title="今日用量" size="image" maxWidth="min(1080px, calc(100vw - 32px))"
    className="conversation-daily-usage-dialog" onClose={onClose}>
    <div className="daily-usage-dialog-toolbar">
      <div role="group" aria-label="今日用量分组" className="daily-usage-dimensions">
        {(['model','project','engine'] as const).map(dimension => <button key={dimension} type="button"
          aria-pressed={groupBy === dimension} aria-controls={tableId} onClick={() => {
            setGroupBy(dimension);
            setExpanded(new Set());
          }}>{dimension === 'engine' ? '按 Engine' : '按'+dimensions[dimension]}</button>)}
      </div>
      <time dateTime={date} title={timezone}>{date}</time>
    </div>
    <div id={tableId} className="daily-usage-table-scroll" role="region" tabIndex={0} aria-label="可滚动的今日用量明细">
      {isError ? <p role="alert">今日用量明细读取失败 <button type="button" onClick={() => void refetch()}>重试</button></p>
        : !breakdown ? <p role="status">{data ? '今日用量明细暂不可用' : '正在读取今日用量明细…'}</p>
        : !breakdown.rows.length ? <p>今日暂无用量。</p>
        : <table aria-label="今日用量明细">
          <thead><tr>
            <th scope="col">{dimensions[groupBy]}</th><th scope="col">总 Token</th><th scope="col">未缓存输入</th>
            <th scope="col">缓存输入</th><th scope="col">命中率</th><th scope="col">输出</th>
            <th scope="col" title="推理 Token 已计入输出">推理</th><th scope="col">轮次</th>
            <th scope="col">工具调用</th><th scope="col" title="未标币种的金额以美元计">预计费用</th>
          </tr></thead>
          <tbody>{renderRows(breakdown.rows, breakdown.dimensions)}</tbody>
        </table>}
    </div>
  </Dialog>;
}

function UsageBranch({row, dimension, depth, open, onToggle, children, status}: {
  row:DailyUsageGroup;dimension:DailyUsageDimension;depth:number;open:boolean;onToggle:()=>void;children:ReactNode;
  status?:ReturnType<typeof codexProviderStatus>;
}) {
  const {name, usage, estimated_credits, estimated_credits_complete, estimated_api_costs, estimated_quota_percent} = row;
  const tokens = usage.tokens;
  const consistent = !usage.reasons?.includes('counter_mismatch');
  const hit = consistent ? recordedCachePercent(tokens) : null;
  const format = (value: number | null | undefined) => value == null ? usage.requests === 0 ? '0' : '—'
    : `${usage.complete ? '' : '≥'}${count.format(value)}`;
  const costs = estimated_api_costs.length || estimated_credits != null ? estimated_api_costs
    : usage.costs ?? (usage.cost ? [usage.cost] : []);
  const fees = costs.map(({amount, unit, complete}) => amount == null && unit !== 'USD'
    ? `${unit} —` : formatEstimatedTokenCost(amount, unit, !complete, unit !== 'USD'));
  const quota = estimated_quota_percent == null ? '' : ` (${percent.format(estimated_quota_percent)}%)`;
  if (estimated_credits != null) fees.push(formatEstimatedTokenCost(estimated_credits, 'credits', !estimated_credits_complete)+quota);
  const incomplete = costs.some(cost => !cost.complete) || estimated_credits != null && !estimated_credits_complete;
  const feeTitle = [
    incomplete ? '部分请求缺少用量或费率' : '',
    quota ? '括号内为按当天观测到的周额度耗用与本人金额占比估算的额度' : '',
  ].filter(Boolean).join('。');
  return <>
    <tr>
      <th scope="row" title={`${dimensions[dimension]} · ${name}`}>
        <div className="daily-usage-row-name" style={{paddingInlineStart:depth*12}}>
          {row.children.length > 0
            ? <button type="button" aria-label={`${open ? '收起' : '展开'} ${name}`} aria-expanded={open} onClick={onToggle}>
                {open ? <ChevronDown size={13} aria-hidden="true"/> : <ChevronRight size={13} aria-hidden="true"/>}
              </button>
            : <span className="daily-usage-row-spacer" />}
          <span className="daily-usage-row-label">{name}</span>
          {status?.value && <span className="daily-usage-balance" style={{color:status.color}} title={status.title}>({status.value})</span>}
        </div>
      </th>
      <td>{format(tokens?.total_tokens)}</td>
      <td>{format(consistent ? uncachedInputTokens(tokens) : null)}</td>
      <td>{format(tokens?.cached_input_tokens)}</td>
      <td>{hit == null ? '—' : percent.format(hit)+'%'}</td>
      <td>{format(tokens?.output_tokens)}</td>
      <td>{format(tokens?.reasoning_output_tokens)}</td>
      <td>{count.format(usage.requests)}</td>
      <td>{count.format(usage.tool_calls)}</td>
      <td title={feeTitle || undefined}>{fees.join(' · ') || '—'}</td>
    </tr>
    {children}
  </>;
}
