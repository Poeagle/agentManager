import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { api } from '../lib/api';
import { recordedCachePercent, uncachedInputTokens } from '../lib/session-metadata';
import { DAILY_USAGE_QUERY_KEY, useStreamStore } from '../lib/websocket';
import { UsageStatisticsLabel } from './ConversationStatisticsLabel';
import { formatEstimatedTokenCost } from './estimated-token-cost';

const creditNumber = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });
const count = new Intl.NumberFormat('en');
const estimateText = (credits: number | null | undefined) => credits == null ? '—'
  : credits > 0 && credits < 0.01 ? '<0.01' : creditNumber.format(credits);
const browserDay = () => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return start.getTime();
};

export function DailyUserUsageLabel({userId}: {userId: string}) {
  const [day, setDay] = useState(browserDay);
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const connected = useStreamStore(state => state.connected);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const {data, isError} = useQuery({
    queryKey: [...DAILY_USAGE_QUERY_KEY, userId, timezone, day],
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

  useLayoutEffect(() => {
    const button = trigger.current, popup = panel.current;
    if (!open || !button || !popup) return;
    const position = () => {
      const anchor = button.getBoundingClientRect();
      const width = document.documentElement.clientWidth;
      const below = window.innerHeight - anchor.bottom - 12;
      const above = anchor.top - 12;
      const up = below < 200 && above > below;
      popup.style.left = `${Math.max(8, Math.min(anchor.left, width - popup.offsetWidth - 8))}px`;
      popup.style.top = up ? 'auto' : `${anchor.bottom + 4}px`;
      popup.style.bottom = up ? `${window.innerHeight - anchor.top + 4}px` : 'auto';
      popup.style.maxHeight = `${Math.max(0, up ? above : below)}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(popup);
    window.addEventListener('resize', position);
    document.addEventListener('scroll', position, true);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', position);
      document.removeEventListener('scroll', position, true);
    };
  }, [open]);

  const credits = data?.estimated_credits;
  const complete = data?.estimated_credits_complete === true;
  const creditTitle = credits == null ? '尚无可估算的 Codex Credits 用量'
    : complete ? '按 Codex 请求的模型与速度估算 Credits'
    : '按已知费率估算 Codex Credits，部分请求缺少用量或费率';
  return <div className="conversation-daily-usage" role="group" aria-label="当前用户今日用量">
    <button ref={trigger} type="button" className="conversation-daily-usage-heading" popoverTarget={panelId}
      aria-label="今日用量按 Engine 查看" aria-controls={panelId} aria-expanded={open}>
      今日用量 <ChevronDown size={12} aria-hidden="true"/>
    </button>
    <span className="conversation-daily-usage-breakdown">
      {data?.usage.requests === 0 ? <span>0 tokens · 0 rounds | 0 calls</span>
        : data ? <UsageStatisticsLabel value={data.usage} description={`Usage recorded today for your platform account (${timezone}).`}/>
          : <span title={isError ? '今日用量读取失败' : '正在读取今日用量'}>—</span>}
    </span>
    <span className="conversation-daily-usage-credits" title={creditTitle}>
      预计消耗额度 {estimateText(credits)}{credits != null && <>{complete ? '' : '*'} Credits</>}
    </span>
    <div ref={panel} id={panelId} popover="auto" className="conversation-daily-engine-popover" tabIndex={0}
      role="region" aria-label="我的 Codex Engine 今日用量" onToggle={event => setOpen(event.newState === 'open')}>
      {open && <EngineUsageTable userId={userId} timezone={timezone} day={day} connected={connected}/>}
    </div>
  </div>;
}

function EngineUsageTable({userId, timezone, day, connected}: {
  userId:string;timezone:string;day:number;connected:boolean;
}) {
  const {data, isError, refetch} = useQuery({
    queryKey: [...DAILY_USAGE_QUERY_KEY, userId, timezone, day, 'engines'],
    queryFn: ({signal}) => api.auth.dailyUsage(timezone, signal, true),
    gcTime: 0,
    refetchInterval: connected ? false : 30_000,
    retry: false,
  });
  if (isError) return <p role="alert">Engine 用量读取失败 <button type="button" onClick={() => void refetch()}>重试</button></p>;
  if (!data?.engines) return <p role="status">{data ? 'Engine 用量暂不可用' : '正在读取 Engine 用量…'}</p>;
  if (!data.engines.length) return <p>暂无可查看的 Codex Engine。</p>;
  return <table>
    <caption>我的 Codex Engine 今日用量</caption>
    <thead><tr>
      <th scope="col">Engine 账号</th><th scope="col">总 Token</th><th scope="col">未缓存输入</th>
      <th scope="col">缓存输入</th><th scope="col">命中率</th><th scope="col">输出</th>
      <th scope="col" title="推理 Token 已计入输出">推理</th><th scope="col">轮次</th>
      <th scope="col">工具调用</th><th scope="col" title="未标币种的金额以美元计">预计费用</th>
    </tr></thead>
    <tbody>{data.engines.map(({environment_id, name, usage, estimated_credits, estimated_credits_complete, estimated_api_costs = [], estimated_quota_percent}) => {
      const tokens = usage.tokens;
      const consistent = !usage.reasons?.includes('counter_mismatch');
      const hit = consistent ? recordedCachePercent(tokens) : null;
      const format = (value: number | null | undefined) => value == null ? usage.requests === 0 ? '0' : '—'
        : `${usage.complete ? '' : '≥'}${count.format(value)}`;
      const fees = estimated_api_costs.map(({amount, unit, complete}) => amount == null && unit !== 'USD'
        ? `${unit} —` : formatEstimatedTokenCost(amount, unit, !complete, unit !== 'USD'));
      const quota = estimated_quota_percent == null ? '' : ` (${creditNumber.format(estimated_quota_percent)}%)`;
      if (estimated_credits != null) fees.push(formatEstimatedTokenCost(estimated_credits, 'credits', !estimated_credits_complete)+quota);
      const incomplete = estimated_api_costs.some(cost => !cost.complete) || estimated_credits != null && !estimated_credits_complete;
      const feeTitle = [
        incomplete ? '部分请求缺少用量或费率' : '',
        estimated_quota_percent != null ? '括号内为按当天观测到的周额度耗用与本人金额占比估算的额度' : '',
      ].filter(Boolean).join('。');
      return <tr key={environment_id}>
        <th scope="row">{name}</th>
        <td>{format(tokens?.total_tokens)}</td>
        <td>{format(consistent ? uncachedInputTokens(tokens) : null)}</td>
        <td>{format(tokens?.cached_input_tokens)}</td>
        <td>{hit == null ? '—' : creditNumber.format(hit)+'%'}</td>
        <td>{format(tokens?.output_tokens)}</td>
        <td>{format(tokens?.reasoning_output_tokens)}</td>
        <td>{count.format(usage.requests)}</td>
        <td>{count.format(usage.tool_calls)}</td>
        <td title={feeTitle || undefined}>{fees.join(' · ') || '—'}</td>
      </tr>;
    })}</tbody>
  </table>;
}
