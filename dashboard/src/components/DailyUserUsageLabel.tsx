import { dailyBreakdown, useDailyUserUsage } from '../lib/use-daily-user-usage';
import {prepareWhenIdle} from '../lib/idle-preparation';
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { type AuthStatus, type DailyUsageDimension, type DailyUsageGroup } from '../lib/api';
import { recordedCachePercent, uncachedInputTokens } from '../lib/session-metadata';
import { UsageStatisticsLabel } from './ConversationStatisticsLabel';
import { Dialog } from './Dialog';
import { codexProviderPlan, codexProviderStatus, useCodexProviderStatuses } from './CodexProviderPages';
import { compactUsageCosts, estimatedTokenAmount, formatEstimatedTokenCost } from './estimated-token-cost';
import { TableFrame, TableHeaders, TableStateRow } from './table/DataTable';
import { TablePagination, tablePageRows, useTablePagination } from './table/TablePagination';
import { useTableModel, type TableColumn } from './table/use-table-model';

const percent = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });
const count = new Intl.NumberFormat('en');
type RowDimension = DailyUsageDimension | 'channel' | 'agent';
const dimensions: Record<RowDimension, string> = {agent:'agent',channel:'渠道',model:'模型',project:'项目',engine:'Engine 账号'};

export function DailyUserUsageLabel({userId}: {userId: string}) {
  const {data, isError, day, connected, timezone, queryKey} = useDailyUserUsage(userId);
  const [open, setOpen] = useState(false);
  const client=useQueryClient();
  const trigger=useRef<HTMLButtonElement>(null);
  const prepare=()=>void client.prefetchQuery(dailyBreakdown(queryKey,timezone,'engine'));
  // A totals update can evict the breakdown. Avoid starting another
  // reconciliation for every event while the panel stays closed.
  const mayPrepare = !!data && !isError && !open;
  useEffect(()=>{
    if(!mayPrepare)return;
    return prepareWhenIdle(()=>{
      if(!trigger.current?.getClientRects().length)return;
      const options=dailyBreakdown(queryKey,timezone,'engine');
      const previous=client.getQueryState(options.queryKey);
      if(previous&&Date.now()-previous.dataUpdatedAt<options.staleTime)return;
      void client.prefetchQuery(options);
    },250);
  },[client,mayPrepare,queryKey,timezone]);

  return <div className="conversation-daily-usage" role="group" aria-label="当前用户今日用量">
    <button ref={trigger} type="button" className="conversation-daily-usage-trigger" aria-label="查看今日 Token 用量"
      aria-haspopup="dialog" onPointerEnter={prepare} onFocus={prepare} aria-expanded={open} onClick={() => setOpen(true)}>
      {data?.usage.requests === 0 ? <span>0 tokens · 0 rounds | 0 calls</span>
        : data ? <UsageStatisticsLabel value={data.usage} description={`Usage recorded today for your platform account (${timezone}).`}
            quotaPercent={data.estimated_quota_percent} quotaByEngine={data.quota_by_engine}/>
          : <span title={isError ? '今日用量读取失败' : '正在读取今日用量'}>—</span>}
    </button>
    {open && <DailyUsageDialog key={day} queryKey={queryKey} timezone={timezone} day={day} connected={connected} onClose={() => setOpen(false)}/>}
  </div>;
}

function DailyUsageDialog({queryKey, timezone, day, connected, onClose}: {
  queryKey:readonly unknown[];timezone:string;day:number;connected:boolean;onClose:()=>void;
}) {
  const [groupBy, setGroupBy] = useState<DailyUsageDimension>('engine');
  const tableId = useId();
  const [loadingHeight, setLoadingHeight] = useState<number>();
  function changeDimension(dimension: DailyUsageDimension) {
    // Keep the header in place until the next group has rows of its own.
    const content = document.getElementById(tableId);
    if (content) setLoadingHeight(content.offsetHeight + (content.nextElementSibling?.clientHeight ?? 0));
    setGroupBy(dimension);
  }
  const [pagerHost, setPagerHost] = useState<HTMLDivElement | null>(null);
  const client=useQueryClient();
  const isAdmin = client.getQueryData<AuthStatus>(['auth-status'])?.user?.role === 'admin';
  const {query:environments, quotas, balances} = useCodexProviderStatuses(isAdmin);
  const engines = new Map((environments.data?.environments ?? []).map(provider => {
    const quota = quotas.get(provider.id);
    const balance = balances.get(provider.id);
    const status = codexProviderStatus(provider.name, quota, balance);
    const apiMode = provider.auth_mode === 'api';
    const type = codexProviderPlan(provider, quota?.data?.quota);
    let value = status.value;
    if (apiMode && balance) {
      if (value) {
        value = `余额 ${value}`;
      } else value = balance.isPending ? '余额读取中' : '余额暂不可用';
    }
    const color = status.color && `color-mix(in srgb, ${status.color} 72%, var(--text-primary))`;
    return [provider.id,{type,value,color,title:status.title}] as const;
  }));
  const {data, isError, refetch} = useQuery({
    ...dailyBreakdown(queryKey,timezone,groupBy),
    refetchInterval: connected ? false : 30_000,
  });
  const breakdown = data?.breakdown;
  const audit = isAdmin && data?.reconciliation;
  const date = new Intl.DateTimeFormat('sv-SE', {timeZone:timezone}).format(day);
  const headerActions = <>
    <div role="group" aria-label="今日用量分组" className="daily-usage-dimensions">
      {(['model','project','engine'] as const).map(dimension => <button key={dimension} type="button"
        aria-label={dimension === 'engine' ? '按 Engine' : '按'+dimensions[dimension]}
        onPointerEnter={()=>void client.prefetchQuery(dailyBreakdown(queryKey,timezone,dimension))}
        onFocus={()=>void client.prefetchQuery(dailyBreakdown(queryKey,timezone,dimension))}
        aria-pressed={groupBy === dimension} aria-controls={tableId} onClick={() => changeDimension(dimension)}>
        <span className="daily-usage-prefix">按{dimension === 'engine' && ' '}</span>{dimension === 'engine' ? 'Engine' : dimensions[dimension]}
      </button>)}
    </div>
    <div className="daily-usage-pages" ref={setPagerHost}/>
    <time dateTime={date} title={date+' · '+timezone}><span>{date.slice(0,5)}</span>{date.slice(5)}</time>
  </>;

  return <Dialog title="今日用量" size="image" maxWidth="min(1080px, calc(100vw - 32px))"
    className="conversation-daily-usage-dialog" actions={headerActions} onClose={onClose}>
    {isError ? <p id={tableId} role="alert">今日用量明细读取失败 <button type="button" onClick={() => void refetch()}>重试</button></p>
      : !breakdown ? <p id={tableId} role="status" style={{height:data ? undefined : loadingHeight}}>{data ? '今日用量明细暂不可用' : '正在读取今日用量明细…'}</p>
      : <DailyUsageTable key={groupBy} id={tableId} breakdown={breakdown} engines={engines} pagerHost={pagerHost}/>}
    {audit && <footer className="daily-usage-audit" aria-label="平台用量对账">
      {!!audit.projects?.length&&<details className="daily-usage-project-audit">
        <summary>项目金额核对 · {audit.projects.length} 项（USD）</summary>
        <div>仅含同一时段内与账号逐笔匹配、能确认目录和金额的订阅请求。待确认部分不计入个人。</div>
        {audit.projects.map((entry,index)=><div key={index}>
          <b>{entry.account} / {entry.project}</b> · {count.format(entry.requests)} 次 · {entry.total_usd.toFixed(2)} = 本人 {entry.mine_usd.toFixed(2)} + 他人 {entry.others_usd.toFixed(2)} + 待确认 {entry.pending_usd.toFixed(2)}（{count.format(entry.pending_requests)} 次）
        </div>)}
      </details>}
      <strong>全平台请求</strong>
      <span>已归属 <b>{count.format(audit.assigned)}</b>（其中缺少项目 {count.format(audit.missing_project)}）</span>
      <span>未归属 <b>{count.format(audit.unassigned)}</b>（{audit.unassigned_tokens == null ? 'Token 未知' : count.format(audit.unassigned_tokens)+' Token'}）</span>
      {audit.copies!=null && <span>已排除副本 <b>{count.format(audit.copies)}</b></span>}
      <span>已排除继承 <b>{count.format(audit.inherited)}</b></span>
    </footer>}
  </Dialog>;
}

interface EnginePresentation {
  type?: string;
  value?: string;
  color?: string;
  title: string;
}

interface DailyUsageRow {
  id: string;
  parent: DailyUsageRow | null;
  depth: number;
  dimension: RowDimension;
  name: string;
  complete: boolean;
  engineKey?: string;
  metrics: ReturnType<typeof usageMetrics>;
  fee: ReturnType<typeof usageFee>;
}

function usageMetrics({usage}: DailyUsageGroup) {
  const {tokens, requests, tool_calls} = usage;
  const consistent = !usage.reasons?.includes('counter_mismatch');
  const tokenValue = (value: number | null | undefined) => value ?? (requests === 0 ? 0 : null);
  return {
    total: tokenValue(tokens?.total_tokens),
    uncached: tokenValue(consistent ? uncachedInputTokens(tokens) : null),
    cached: tokenValue(tokens?.cached_input_tokens),
    hit: consistent ? recordedCachePercent(tokens) : null,
    output: tokenValue(tokens?.output_tokens),
    reasoning: tokenValue(tokens?.reasoning_output_tokens),
    requests,
    tool_calls,
  };
}

const metrics = [
  {key:'total', title:'总 Token'},
  {key:'uncached', title:'未缓存输入'},
  {key:'cached', title:'缓存输入'},
  {key:'hit', title:'命中率'},
  {key:'output', title:'输出'},
  {key:'reasoning', title:'推理', description:'推理 Token 已计入输出'},
  {key:'requests', title:'轮次'},
  {key:'tool_calls', title:'工具调用'},
] as const;
const formatPercent = (value: number) => percent.format(value) + '%';

function usageFee(row: DailyUsageGroup) {
  const {usage, estimated_credits, estimated_credits_complete, estimated_api_costs, estimated_quota_percent} = row;
  const estimates = estimated_api_costs.length || estimated_credits != null ? estimated_api_costs
    : usage.costs ?? (usage.cost ? [usage.cost] : []);
  const costs = compactUsageCosts(estimates);
  const fees = costs.map(({amount, unit, complete}) => formatEstimatedTokenCost(amount, unit, !complete));
  const quota = estimated_quota_percent == null ? '' : ` (${estimated_quota_percent > 0 && estimated_quota_percent < 0.01 ? '<0.01%' : formatPercent(estimated_quota_percent)})`;
  if (estimated_credits != null) fees.push(formatEstimatedTokenCost(estimated_credits, 'credits', !estimated_credits_complete)+quota);
  const priced = new Map<string, number>();
  for (const cost of [...costs, {unit:'credits',amount:estimated_credits}]) {
    const value = estimatedTokenAmount(cost.amount,cost.unit);
    if (value) {
      const key = value.unit === 'CNY' || !value.unit ? 'USD' : value.unit;
      priced.set(key,(priced.get(key) ?? 0)+value.amount);
    }
  }
  const unit = priced.has('USD') ? 'USD' : [...priced.keys()].sort()[0];
  return {
    text:fees.join(' · '),
    unit,
    amount:priced.get(unit) ?? 0,
    title:[
      costs.some(cost => !cost.complete) || estimated_credits != null && !estimated_credits_complete
        ? '部分请求缺少用量或费率' : '',
      quota ? '括号内为预估周额度耗用，仅含有效采样区间内的已匹配请求' : '',
    ].filter(Boolean).join('。'),
  };
}

const usageParent = (row: DailyUsageRow) => row.parent;

function DailyUsageTable({id, breakdown, engines, pagerHost}: {
  pagerHost:HTMLDivElement | null;
  id:string;
  breakdown:{dimensions:DailyUsageDimension[];rows:DailyUsageGroup[]};
  engines:ReadonlyMap<string,EnginePresentation>;
}) {
  const [expanded,setExpanded] = useState<Record<string,boolean>>({});
  const rows = useMemo(() => {
    const result: DailyUsageRow[] = [];
    function visit(groups: DailyUsageGroup[], parent: DailyUsageRow | null, path: Array<string|null>, levels: RowDimension[]) {
      const depth = path.length;
      const [dimension,...remaining] = levels;
      for (const group of groups) {
        const nextPath = [...path,group.key];
        const row = {
          id:JSON.stringify(nextPath),parent,depth,dimension,
          name:dimension==='channel' && group.key==='web' ? '平台' : group.name,
          complete:group.usage.complete,
          engineKey:dimension==='engine' && group.key ? group.key : undefined,
          metrics:usageMetrics(group),fee:usageFee(group),
        };
        result.push(row);
        if (group.channels?.length) visit(group.channels,row,nextPath,['channel',...remaining]);
        else if (group.agents?.length) visit(group.agents,row,nextPath,['agent',...remaining]);
        else visit(group.children,row,nextPath,remaining);
      }
    }
    visit(breakdown.rows,null,[],breakdown.dimensions);
    return result;
  },[breakdown]);
  const columns = useMemo<TableColumn<DailyUsageRow>[]>(() => [
    {key:'name',title:dimensions[breakdown.dimensions[0]],filterMode:'text',
      value:row=>{
        const engine=row.engineKey ? engines.get(row.engineKey) : undefined;
        return [row.name,engine?.type,engine?.value].filter(Boolean).join(' ');
      }},
    ...metrics.map(metric=>({
      ...metric, kind:'number' as const, filterMode:'range' as const, value:(row: DailyUsageRow)=>row.metrics[metric.key],
    })),
    {key:'cost',title:'预计费用',description:'未标币种的金额以美元计。同币种按金额排序。',
      value:row=>row.fee.text || null,filterMode:'text',
      compare:(left,right)=>Number(!left.fee.unit)-Number(!right.fee.unit)
        || (left.fee.unit ?? '').localeCompare(right.fee.unit ?? '') || left.fee.amount-right.fee.amount},
  ],[breakdown.dimensions,engines]);
  const table = useTableModel(rows,columns,undefined,usageParent);
  const filtering = Object.keys(table.filters).length > 0;
  const headers = <TableHeaders model={{...table, setFilter(key, filter) {
    setExpanded({});
    table.setFilter(key, filter);
  }}}/>;
  const byParent = new Map<DailyUsageRow|null,DailyUsageRow[]>();
  for (const row of table.rows) {
    const siblings = byParent.get(row.parent) ?? [];
    siblings.push(row);
    byParent.set(row.parent,siblings);
  }

  const roots = byParent.get(null) ?? [];
  const pagination = useTablePagination(roots.length, {initialPageSize:10,resetKey:JSON.stringify([table.sort, table.filters])});

  function renderRows(siblings: readonly DailyUsageRow[]): ReactNode {
    return siblings.map(row => {
      const engine=row.engineKey ? engines.get(row.engineKey) : undefined;
      const children = byParent.get(row);
      const open = expanded[row.id] ?? (filtering || children?.[0]?.dimension === 'agent');
      return <Fragment key={row.id}>
        <tr className={row.metrics.requests === 0 ? 'daily-usage-idle' : undefined}>
          <th scope="row" title={engine?.title ?? `${dimensions[row.dimension]} · ${row.name}`}
            aria-label={engine ? [row.name,engine.type,engine.value && `(${engine.value})`].filter(Boolean).join(' ') : undefined}>
            <div className="daily-usage-row-name" data-dimension={row.dimension} style={{paddingInlineStart:row.depth*12}}>
              {children ? <button type="button" aria-label={`${open ? '收起' : '展开'} ${row.name}`}
                aria-expanded={open} onClick={() => setExpanded(current => ({...current,[row.id]:!open}))}>
                {open ? <ChevronDown size={13} aria-hidden="true"/> : <ChevronRight size={13} aria-hidden="true"/>}
              </button> : <span className="daily-usage-row-spacer"/>}
              <div className="daily-usage-account">
                <span className="daily-usage-row-label">{row.name}</span>
                {engine?.type && <span className="daily-usage-account-type">{engine.type}</span>}
                {engine?.value && <span className="daily-usage-balance" style={{color:engine.color}}>
                  {engine.value}
                </span>}
              </div>
            </div>
          </th>
          {metrics.map(({key}) => {
            const value = row.metrics[key];
            const counter = key !== 'requests' && key !== 'tool_calls';
            return <td key={key}>{value == null ? '—' : key==='hit' ? formatPercent(value)
              : (counter && !row.complete ? '≥' : '') + count.format(value)}</td>;
          })}
          <td title={row.fee.title || undefined}>{row.fee.text || '—'}</td>
        </tr>
        {open && children && renderRows(children)}
      </Fragment>;
    });
  }

  return <TableFrame id={id} pagination={false}
    footer={pagerHost && roots.length > 10 && createPortal(
      <TablePagination label="今日用量明细" pagination={pagination}/>, pagerHost)}
    label="今日用量明细" scrollLabel="可滚动的今日用量明细"
    className="daily-usage-table-scroll" tableClassName="daily-usage-table" header={headers}>
    {roots.length ? renderRows(tablePageRows(roots, pagination)) : <TableStateRow columnCount={columns.length}>
      {rows.length ? '没有匹配的用量记录。' : '今日暂无用量。'}
    </TableStateRow>}
  </TableFrame>;
}
