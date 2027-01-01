import {quotaColor} from '../lib/quota-color';
import {metricColor,tokenMetric} from '../lib/usage-color';
import {displayTimeZone as timezone} from '../lib/display-clock';
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type ConversationCostEstimate } from '../lib/api';
import {
  coverageReason, intervalCoverageText, recordedCachePercent, uncachedInputTokens, unassignedUsageDescription, unassignedUsageLabel,
  type SessionCacheDrop, type SessionMetadataDetails,
  type SessionUsageIntervalPage, type UsageReportQuery, type UsageReportRow, type UsageView,
} from '../lib/session-metadata';
import { estimatedCostColor, compactUsageCosts, conversationCostHeading, formatConversationCost, formatEstimatedTokenCost } from './estimated-token-cost';
import { CacheDropTable, MetadataTime } from './ConversationCacheDrop';
import { formatSessionNumber as number } from './ConversationDetailsPanel';
import { TableDetailRow, TableExpandButton, TableFrame, TableHeaders, TableStateRow } from './table/DataTable';
import { TablePagination, tablePageRows, useTablePagination } from './table/TablePagination';
import { useTableModel, type ColumnFilter, type TableColumn, type TableModel } from './table/use-table-model';

type HistoryPage<T> = {rows: T[]; next: string | null};

function mergeRows<T extends {id:string}>(current:T[], older:T[]) {
  const ids = new Set(current.map(row=>row.id));
  return [...current, ...older.filter(row=>!ids.has(row.id))];
}

function useEarlierRows<T extends {id: string}>(current: HistoryPage<T>,
  read: (before: string, signal: AbortSignal) => Promise<HistoryPage<T>>, key = '') {
  const [state, setState] = useState<{key:string;older:(HistoryPage<T>&{seen:Set<string>})|null;loading:boolean;error:string}>(
    {key,older:null,loading:false,error:''},
  );
  const page = state.key === key ? state : {key,older:null,loading:false,error:''};
  if (state !== page) setState(page);
  const {older,loading,error} = page;
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, [key]);
  const before = older ? older.next : current.next;

  async function load() {
    if (!before || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setState({...page,loading:true,error:''});
    try {
      const next = await read(before, controller.signal);
      if (controller.signal.aborted) return;
      const seen = new Set(older?.seen).add(before);
      if (next.next && seen.has(next.next)) throw Error('Repeated cursor');
      setState({key,older:{rows:mergeRows(current.rows,mergeRows(older?.rows ?? [],next.rows)),next:next.next,seen},loading:false,error:''});
    } catch {
      if (!controller.signal.aborted) setState({...page,loading:false,error:'无法读取更早的记录'});
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  return {rows:mergeRows(current.rows, older?.rows ?? []), before, loading, error, load};
}

function useHistoryPagination<T extends {id:string}>(history: ReturnType<typeof useEarlierRows<T>>,
  rows = history.rows, enabled = true, resetKey = '') {
  const pagination = useTablePagination(history.before ? undefined : rows.length, {resetKey,initialPageSize:resetKey ? 50 : 'all'});
  const {page,pageSize} = pagination;
  const end = pageSize === 'all' ? Infinity : (page + 1) * pageSize;
  const needsRows = enabled && !!history.before && rows.length < end;
  const {loading,error,load}=history;
  useEffect(() => {
    if (needsRows && !loading && !error) void load();
  }, [needsRows,loading,error,load]);
  return {pagination,visible:tablePageRows(rows,pagination),hasNext:rows.length>end || !!history.before};
}

function HistoryFooter<T extends {id:string}>({label,history,page}: {
  label:string;history: ReturnType<typeof useEarlierRows<T>>;page:ReturnType<typeof useHistoryPagination<T>>;
}) {
  return <>
    {history.loading && <p role="status" className="conversation-details-note">正在读取更多记录…</p>}
    {history.error && <p role="alert" className="conversation-details-note">{history.error}{' '}
      <button type="button" onClick={()=>void history.load()}>重试</button>
    </p>}
    <TablePagination label={label} pagination={page.pagination} hasNext={page.hasNext}/>
  </>;
}

export function ConversationCacheHistory({sessionId, details, loading, error, onRetry}: {
  sessionId: string;
  details: SessionMetadataDetails | null;
  loading: boolean;
  error?: string;
  onRetry: () => void;
}) {
  const history = useEarlierRows<SessionCacheDrop>({rows: details?.cache_drops ?? [], next: details?.next_cache_drop ?? null},
    async (before, signal) => {
      const {metadata} = await api.agent.conversationMetadata(sessionId, {cache_before: before}, signal);
      if (!metadata || metadata.summary.native_id !== details?.summary.native_id || metadata.summary.generation !== details?.summary.generation)
        throw new Error('Cache history changed');
      return {rows: metadata.cache_drops, next: metadata.next_cache_drop};
    });
  const page = useHistoryPagination(history,history.rows,!loading&&!error);
  const count = details?.summary.cache_drop_count;
  return <section className="conversation-metadata-section">
    <h4>缓存命中输入减少{count == null ? '' : `（${count} 次）`}</h4>
    <CacheDropTable drops={page.visible} loading={loading || history.loading && !page.visible.length}
      error={error} onRetry={onRetry} />
    {!loading&&!error&&(history.rows.length>0||history.before)&&
      <HistoryFooter label="缓存命中输入减少明细" history={history} page={page}/>}
  </section>;
}

const emptyRows: UsageReportRow[] = [];

const views: Record<UsageView,string> = {
  interval:'区间', hour:'小时', day:'日', week:'周', month:'月', total:'总量', model:'模型', speed:'速度',
};
const hierarchy: Record<UsageView,string> = {
  interval:'轮次 / Progress / Item', hour:'小时 / 模型 / 速度', day:'日期 / 模型 / 速度',
  week:'周 / 模型 / 速度', month:'月份 / 模型 / 速度', total:'总量 / 模型 / 速度',
  model:'模型 / 速度 / 日期', speed:'速度 / 模型 / 日期',
};

const tokenColumn = (key:string, title:string, description?:string):TableColumn<UsageReportRow> =>
  ({key,title,description,kind:'number',filterMode:'range',value:()=>null});
const countColumns = [
  tokenColumn('round','Round','有原生记录的模型请求次数，含只进行推理或只输出文字的请求。'),
  tokenColumn('call','Call','Agent 发出的原生工具调用次数。'),
];

function reportFields(table: TableModel<UsageReportRow>): Pick<UsageReportQuery,'sort'|'filters'> {
  const filters:NonNullable<UsageReportQuery['filters']>={};
  for (const [key,rule] of Object.entries(table.filters)) {
    const {min,max,text,values}=rule;
    filters[key]={...(min?{min:Number(min)}:{}),...(max?{max:Number(max)}:{}),
      ...(text?{text:text.slice(0,120)}:{}),...(values?.includes('empty:')?{missing:true}:{})};
  }
  return {sort:table.sort??undefined,filters:Object.keys(filters).length?filters:undefined};
}

function useReportHeaders(columns: TableColumn<UsageReportRow>[]) {
  const model=useTableModel(emptyRows,columns);
  return {...model,options:(key:string)=>columns.find(col=>col.key===key)?.kind==='number'
    ? [{key:'empty:',label:'（空）',value:null}] : []};
}

function UsageMoney({usage}:{usage:UsageReportRow['usage']}) {
  if (!usage) return null;
  const costs=usage.costs??(usage.cost?.amount!=null?[usage.cost]:[]);
  if (!costs.length) return '—';
  return compactUsageCosts(costs).map((cost,index)=><Fragment key={cost.unit}>
    {index>0&&' / '}<span style={{color:estimatedCostColor(cost.amount,cost.unit)}} className="session-chat-estimated-cost" title={cost.unit==='credits'?'USD 等值':cost.unit}>
      {formatConversationCost(cost)}
    </span>
  </Fragment>);
}

function TokenAmount({value, metric, usage}: {
  value: number | null | undefined; metric: 'total' | 'input' | 'uncached' | 'cache' | 'output' | 'reasoning';
  usage: UsageReportRow['usage'];
}) {
  if (!usage) return null;
  const costs = usage.costs ?? (usage.cost?.amount != null ? [usage.cost] : []);
  const amounts = compactUsageCosts(costs).map(cost => {
    const breakdown = cost.breakdown;
    const amount = metric === 'total' ? cost.amount : !breakdown ? null
      : metric === 'input' ? breakdown.input + breakdown.cache
      : metric === 'uncached' ? breakdown.input : breakdown[metric];
    return {text:formatEstimatedTokenCost(amount,cost.unit,!cost.complete),color:estimatedCostColor(amount,cost.unit)};
  });
  const estimated = amounts.some(amount => amount.text !== '—');
  return <><span style={{color:metricColor(tokenMetric(metric),value)}}>{number(value)}</span>{value != null && costs.length > 0 && <span className="conversation-token-cost"
    title={estimated ? `预估金额（${costs.map(cost => cost.unit === 'credits' ? 'USD 等值' : cost.unit).join(' / ')}）` : '该项预估金额未知'}>
    {' '}({estimated ? amounts.map(({text,color},i)=><Fragment key={i}>{i>0&&' / '}<span style={{color}}>{text}</span></Fragment>) : '—'})
  </span>}</>;
}

function CoverageMark({usage}:{usage:UsageReportRow['usage']}) {
  if (!usage || usage.complete) return null;
  const coverage=intervalCoverageText(usage.coverage??'partial',usage.reasons);
  return <span className="conversation-interval-footnote"
    title={[coverage,...(usage.reasons??[]).map(reason=>coverageReason[reason])].join(' · ')} aria-label={coverage}>*</span>;
}

const metricColumns = [
  tokenColumn('input','总输入'),tokenColumn('cached','缓存输入'),tokenColumn('uncached','未缓存输入'),
  tokenColumn('hit','缓存率'),tokenColumn('reasoning','推理'),tokenColumn('output','输出'),tokenColumn('total','总量'),...countColumns,
];
const intervalColumnCount = metricColumns.length + 2;

interface UsageScope {
  sessionId:string; nativeId:string; generation?:string; revision?:number; enabled:boolean;
  report?:UsageReportQuery;
}

function UsageTableFrame({header,footer,children}:{header?:ReactNode;footer?:ReactNode;children:ReactNode}) {
  return <TableFrame label="agent 用量" className="conversation-metadata-scroll conversation-interval-table"
    style={{minWidth:1120}} header={header} pagination={false} footer={footer}>{children}</TableFrame>;
}

function useUsageLevel(scope:UsageScope,parent?:UsageReportRow,depth=0) {
  const {sessionId,nativeId,generation,revision,enabled,report}=scope;
  const parentId=parent?.id;
  const historyKey=JSON.stringify([sessionId,nativeId,generation,parentId,report]);
  const matches = (page: SessionUsageIntervalPage | null | undefined) =>
    page?.native_id === nativeId && (!generation || page.generation === generation) ? page : null;
  async function read(before:string|undefined,signal:AbortSignal) {
    if (report) {
      const {report:page}=await api.agent.conversationUsageReport(sessionId,
        {...report,offset:before===undefined?0:Number(before),...(parent?.group?{group:parent.group}:parentId?{parent:parentId}:{})},signal);
      return page&&{rows:page.rows,next:page.next_offset?.toString()??null,revision:undefined};
    }
    const {intervals}=await api.agent.conversationUsageIntervals(sessionId,
      {scope:'tab',...(parentId?{parent:parentId}:{}),...(before?{before}:{})},signal);
    const page=matches(intervals);
    return page&&{rows:page.rows as UsageReportRow[],next:page.next_before,revision:page.revision};
  }
  const query = useQuery({
    queryKey: ['conversation-usage-intervals', sessionId, nativeId, generation, parentId, report],
    queryFn: ({signal})=>read(undefined,signal),
    enabled: enabled && !!nativeId, retry: false, refetchOnWindowFocus:false,
  });
  const {data:first,refetch}=query;
  const loadedRevision=first?.revision;
  useEffect(() => {
    if (!enabled || !revision || loadedRevision===undefined || loadedRevision >= revision) return;
    const timer = setTimeout(() => void refetch(), 500);
    return () => clearTimeout(timer);
  }, [enabled,revision,loadedRevision,refetch]);
  const history = useEarlierRows({rows: first?.rows ?? [], next: first?.next ?? null}, async (before, signal) => {
    const result = await read(before,signal);
    if (!result) throw new Error('Interval history changed');
    return result;
  },historyKey);
  const rows = history.rows.filter(row => row.historical || row.kind!=='open' && row.kind!=='unassigned' ||
    first?.rows.some(current => current.id===row.id));
  const finalReply = !report?.sort && parent?.kind === 'final' ? rows.find(row => row.phase === 'final') : undefined;
  const ordered = finalReply ? [finalReply,...rows.filter(row=>row!==finalReply)] : rows;
  const page = useHistoryPagination(history,ordered,enabled,historyKey);
  const loading = enabled && query.isFetching && !first || history.loading && !page.visible.length;
  const body = loading ? <TableStateRow columnCount={intervalColumnCount} loading>加载中…</TableStateRow>
    : query.isError && !first ? <TableStateRow columnCount={intervalColumnCount} error onRetry={()=>void query.refetch()}>无法读取区间用量</TableStateRow>
    : page.visible.length ? page.visible.map(row=><UsageRow key={row.id} scope={scope} row={row} depth={depth}/>)
    : !history.before ? <TableStateRow columnCount={intervalColumnCount}>暂无匹配的用量记录</TableStateRow>
    : null;
  const footer = (rows.length>0||history.before) && <HistoryFooter
    label={parent?'用量明细':'agent 用量'} history={history} page={page}/>;
  return {body,footer};
}

function UsageLevel({scope,parent,depth}: {scope:UsageScope;parent:UsageReportRow;depth:number}) {
  const {body,footer}=useUsageLevel(scope,parent,depth);
  return <>{body}{footer&&<TableDetailRow columnCount={intervalColumnCount}>{footer}</TableDetailRow>}</>;
}

function UsageRow({scope,row,depth}: {
  scope:UsageScope; row:UsageReportRow; depth:number;
}) {
  const [expanded,setExpanded]=useState(false);
  const openLabel = row.historical ? '历史未完成答复' : '未完成答复';
  const expandLabel=row.kind==='group'?row.label??'用量分组':row.kind==='final'?'轮次用量':row.kind==='progress'?'进展用量':openLabel;
  const role=row.kind==='progress'?'Progress':row.phase==='final'?'Final':null;
  const reference=row.usage?.shared_reference;
  const usage=reference?null:row.usage;
  const tokens=usage?.tokens;
  const cacheCountersConsistent=!usage?.reasons?.includes('counter_mismatch');
  const uncached=cacheCountersConsistent?uncachedInputTokens(tokens):null;
  const cacheRate=cacheCountersConsistent?recordedCachePercent(tokens):null;
  const waitingForCounts=usage?.coverage==='pending'&&!usage.requests;
  const count=(value:number)=>number(waitingForCounts&&value===0?null:value);
  return <Fragment>
    <tr data-interval-kind={row.kind} data-interval-depth={depth}>
      <th scope="row" style={{paddingInlineStart:9+14*depth}}>
        <span className="conversation-interval-time">
          {row.expandable&&<TableExpandButton expanded={expanded} label={expandLabel} onClick={()=>setExpanded(value=>!value)}/>}
          <span>
            {row.kind==='group'?row.label:row.kind==='open'?<>{row.at&&<><MetadataTime at={row.at}/>{' '}</>}{openLabel}</>:row.kind==='unassigned'
              ?<span title={unassignedUsageDescription}>{unassignedUsageLabel}</span>:<MetadataTime at={row.at}/>}
            {role&&<>{' '}<span className="conversation-interval-role">{role}</span></>}
            {reference&&<span className="conversation-interval-footnote" title="请求用量已计入同组 Item">共享请求</span>}
          </span>
        </span>
      </th>
      <td><TokenAmount value={tokens?.input_tokens} metric="input" usage={usage}/></td>
      <td><TokenAmount value={tokens?.cached_input_tokens} metric="cache" usage={usage}/></td>
      <td><TokenAmount value={uncached} metric="uncached" usage={usage}/></td>
      <td style={{color:cacheRate==null?undefined:quotaColor(cacheRate)}}>{usage&&(cacheRate===null?'—':cacheRate.toFixed(2)+'%')}</td>
      <td><TokenAmount value={tokens?.reasoning_output_tokens} metric="reasoning" usage={usage}/></td>
      <td><span title={tokens?.reasoning_output_tokens==null?undefined:`含推理输出 ${number(tokens.reasoning_output_tokens)} Token`}>
        <TokenAmount value={tokens?.output_tokens} metric="output" usage={usage}/>
      </span></td>
      <td><TokenAmount value={tokens?.total_tokens} metric="total" usage={usage}/><CoverageMark usage={usage}/></td>
      <td style={{color:metricColor('requests',usage?.requests)}}>{usage&&count(usage.requests)}</td>
      <td style={{color:metricColor('requests',usage?.tool_calls)}}>{usage&&count(usage.tool_calls)}</td>
      <td><UsageMoney usage={usage}/></td>
    </tr>
    {expanded&&<UsageLevel scope={scope} parent={row} depth={depth+1}/>}
  </Fragment>;
}

export function ConversationUsageHistory({sessionId,nativeId,cost,billingMode,generation,revision,active,supported}: {
  sessionId:string; nativeId:string; generation?:string; revision?:number;
  cost?:ConversationCostEstimate|null; billingMode?:'api'|'account'|'grok'|'gemini'|null; active:boolean; supported:boolean;
}) {
  const [view,setView]=useState<UsageView>('interval');
  const [from,setFrom]=useState(''),[to,setTo]=useState('');
  const costHeading=conversationCostHeading(cost,billingMode);
  const interval=view==='interval';
  const table=useReportHeaders([
    {key:'label',title:interval?'时间':hierarchy[view],...(interval?{kind:'date',filterMode:'range'}:{filterMode:'text'}),value:row=>row.at??row.label},
    ...metricColumns,tokenColumn('cost',costHeading,'CNY 和 USD 按数值合计，Codex Credits 按 USD 等值显示。'),
  ]);
  const headers={...table,filters:{...table.filters,...(interval&&(from||to)?{label:{min:from,max:to}}:{})},
    setFilter:(key:string,filter:ColumnFilter)=>{
      if (interval&&key==='label') {setFrom(filter.min??'');setTo(filter.max??'');}
      else table.setFilter(key,filter);
    }};
  const reversed=!!from&&!!to&&from>to;
  const report:UsageReportQuery|undefined=!interval||table.active||from||to
    ? {view,timezone,from:from||undefined,to:to||undefined,...reportFields(table)} : undefined;
  const scope={sessionId,nativeId,generation,revision,enabled:active&&supported&&!reversed,report};
  const {body,footer}=useUsageLevel(scope);
  return <section className="conversation-metadata-section">
    <h4>agent 用量</h4>
    <div className="conversation-usage-toolbar">
      <label>统计维度 <select aria-label="agent 用量统计维度" value={view} onChange={event=>{
        setView(event.target.value as UsageView);table.reset();
      }}>{Object.entries(views).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
      <label>开始日期 <input type="date" aria-label="用量开始日期" value={from} onChange={event=>setFrom(event.target.value)}/></label>
      <label>结束日期 <input type="date" aria-label="用量结束日期" value={to} onChange={event=>setTo(event.target.value)}/></label>
      {(table.active||from||to)&&<button type="button" onClick={()=>{table.reset();setFrom('');setTo('');}}>清除筛选和排序</button>}
    </div>
    <UsageTableFrame header={<TableHeaders model={headers}/>} footer={reversed?undefined:footer}>
      {reversed ? <TableStateRow columnCount={intervalColumnCount} error>结束日期应晚于或等于开始日期</TableStateRow> : body}
    </UsageTableFrame>
  </section>;
}
