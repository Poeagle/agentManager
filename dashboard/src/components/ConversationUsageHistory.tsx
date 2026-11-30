import { Fragment, useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type ConversationCostEstimate } from '../lib/api';
import {
  coverageReason, intervalCoverageText, recordedCachePercent, uncachedInputTokens, unassignedUsageDescription, unassignedUsageLabel,
  type SessionCacheDrop, type SessionMetadataDetails,
  type SessionUsageIntervalPage, type UsageReportQuery, type UsageReportRow, type UsageView,
} from '../lib/session-metadata';
import { conversationCostHeading, formatConversationCost } from './estimated-token-cost';
import { CacheDropTable, MetadataTime } from './ConversationCacheDrop';
import { formatSessionNumber as number } from './ConversationDetailsPanel';
import { TableDetailRow, TableExpandButton, TableFrame, TableHeaders, TableStateRow } from './table/DataTable';
import { useTableModel, type ColumnFilter, type TableColumn, type TableModel } from './table/use-table-model';

type HistoryPage<T> = {rows: T[]; next: string | null};

function mergeRows<T extends {id:string}>(current:T[], older:T[]) {
  const ids = new Set(current.map(row=>row.id));
  return [...current, ...older.filter(row=>!ids.has(row.id))];
}

function useEarlierRows<T extends {id: string}>(current: HistoryPage<T>,
  read: (before: string, signal: AbortSignal) => Promise<HistoryPage<T>>) {
  const [older, setOlder] = useState<HistoryPage<T> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const before = older ? older.next : current.next;

  async function load() {
    if (!before || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setError('');
    try {
      const next = await read(before, controller.signal);
      if (!controller.signal.aborted)
        setOlder({rows:mergeRows(current.rows, mergeRows(older?.rows ?? [], next.rows)), next:next.next});
    } catch {
      if (!controller.signal.aborted) setError('无法读取更早的记录');
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  return {rows:mergeRows(current.rows, older?.rows ?? []), before, loading, error, load};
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
  const count = details?.summary.cache_drop_count;
  return <section className="conversation-metadata-section">
    <h4>缓存命中输入减少{count == null ? '' : `（${count} 次）`}</h4>
    <CacheDropTable drops={history.rows} loading={loading} error={error} onRetry={onRetry} />
    {history.before && <button className="session-chat-older" type="button" disabled={history.loading} onClick={()=>void history.load()}>
      {history.loading ? '正在读取…' : '更早的缓存异常'}
    </button>}
    {history.error && <p role="alert" className="conversation-details-note">{history.error}</p>}
  </section>;
}

const emptyRows: UsageReportRow[] = [];
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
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

function ReportPageButtons({offset,next,onChange}:{offset:number;next:number|null;onChange:(offset:number)=>void}) {
  if (!offset && next==null) return null;
  return <div className="conversation-usage-pagination" aria-label="用量分页">
    <button type="button" disabled={offset===0} onClick={()=>onChange(Math.max(0,offset-50))}>上一页</button>
    <span>第 {Math.floor(offset/50)+1} 页</span>
    <button type="button" disabled={next==null} onClick={()=>next!=null&&onChange(next)}>下一页</button>
  </div>;
}

function UsageMoney({usage}:{usage:UsageReportRow['usage']}) {
  if (!usage) return null;
  const costs=usage.costs??(usage.cost?.amount!=null?[usage.cost]:[]);
  if (!costs.length) return '—';
  return costs.map((cost,index)=><Fragment key={cost.unit}>
    {index>0&&' / '}<span className="session-chat-estimated-cost" title={cost.unit==='credits'?'USD 等值':cost.unit}>
      {costs.length>1&&`${cost.unit} `}{formatConversationCost(cost)}
    </span>
  </Fragment>);
}

function CoverageMark({usage}:{usage:UsageReportRow['usage']}) {
  if (!usage || usage.complete) return null;
  const coverage=intervalCoverageText(usage.coverage??'partial',usage.reasons);
  return <span className="conversation-interval-footnote"
    title={[coverage,...(usage.reasons??[]).map(reason=>coverageReason[reason])].join(' · ')} aria-label={coverage}>*</span>;
}

function ModelUsageTable({scope,costHeading}:{scope:UsageScope;costHeading:string}) {
  const [offset,setOffset]=useState(0);
  const table=useReportHeaders([
    {key:'label',title:'模型',filterMode:'text',value:row=>row.label},
    {key:'detail',title:'速度',filterMode:'text',value:row=>row.detail},
    tokenColumn('total','总量 Token'),...countColumns,tokenColumn('cost',costHeading,'按币种比较估算值，Codex Credits 按 USD 等值显示。'),
  ]);
  const options:UsageReportQuery={view:'models',offset,...reportFields(table)};
  const query=useQuery({
    queryKey:['conversation-usage-intervals',scope.sessionId,scope.nativeId,scope.generation,'models',options],
    queryFn:({signal})=>api.agent.conversationUsageReport(scope.sessionId,options,signal),
    enabled:scope.enabled&&!!scope.nativeId,retry:false,refetchOnWindowFocus:false,
  });
  const page=query.data?.report;
  const headers={...table,toggleSort:(key:string)=>{setOffset(0);table.toggleSort(key);},
    setFilter:(key:string,rule:ColumnFilter)=>{setOffset(0);table.setFilter(key,rule);}};
  return <section className="conversation-metadata-section">
    <h4>标签页累计按模型用量</h4>
    <TableFrame label="按模型用量" className="conversation-metadata-scroll conversation-model-usage" style={{minWidth:570}}
      loading={query.isFetching&&!page} header={<TableHeaders model={headers}/>}>
      {query.isFetching&&!page ? <TableStateRow columnCount={6} loading>加载中…</TableStateRow>
      : query.isError&&!page ? <TableStateRow columnCount={6} error onRetry={()=>void query.refetch()}>无法读取标签页模型用量</TableStateRow>
      : !page?.rows.length ? <TableStateRow columnCount={6}>暂无匹配的模型用量</TableStateRow>
      : page.rows.map(row=><tr key={row.id}>
        <th scope="row">{row.label}</th><td>{row.detail}</td>
        <td>{number(row.usage?.tokens?.total_tokens)}<CoverageMark usage={row.usage}/></td><td>{number(row.usage?.requests)}</td>
        <td>{number(row.usage?.tool_calls)}</td><td><UsageMoney usage={row.usage}/></td>
      </tr>)}
    </TableFrame>
    <ReportPageButtons offset={offset} next={page?.next_offset??null} onChange={setOffset}/>
  </section>;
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

function UsageLevel({scope,parent,depth=0}: {
  scope:UsageScope; parent?:UsageReportRow; depth?:number;
}) {
  const {sessionId,nativeId,generation,revision,enabled,report}=scope;
  const [offset,setOffset]=useState(0);
  const parentId=parent?.id;
  const matches = (page: SessionUsageIntervalPage | null | undefined) =>
    page?.native_id === nativeId && (!generation || page.generation === generation) ? page : null;
  const query = useQuery({
    queryKey: ['conversation-usage-intervals', sessionId, nativeId, generation, parentId, report, offset],
    queryFn: async ({signal}) => {
      if (report) {
        const {report:page}=await api.agent.conversationUsageReport(sessionId,
          {...report,offset,...(parent?.group?{group:parent.group}:parentId?{parent:parentId}:{})},signal);
        return page&&{rows:page.rows,next:null,nextOffset:page.next_offset,revision:undefined};
      }
      const {intervals}=await api.agent.conversationUsageIntervals(sessionId, {scope:'tab',...(parentId ? {parent:parentId} : {})}, signal);
      const page=matches(intervals);
      return page&&{rows:page.rows as UsageReportRow[],next:page.next_before,nextOffset:null,revision:page.revision};
    },
    enabled: enabled && !!nativeId, retry: false, refetchOnWindowFocus:false,
  });
  const first = query.data;
  useEffect(() => {
    if (!enabled || !first || !revision || first.revision===undefined || first.revision >= revision) return;
    const timer = setTimeout(() => void query.refetch(), 500);
    return () => clearTimeout(timer);
  }, [enabled, revision, first?.revision, query.refetch]);
  const history = useEarlierRows({rows: first?.rows ?? [], next: first?.next ?? null}, async (before, signal) => {
    const result = matches((await api.agent.conversationUsageIntervals(sessionId, {scope:'tab',before,...(parentId ? {parent:parentId} : {})}, signal)).intervals);
    if (!result) throw new Error('Interval history changed');
    return {rows:result.rows as UsageReportRow[],next:result.next_before};
  });
  const rows = history.rows.filter(row => row.historical || row.kind!=='open' && row.kind!=='unassigned' ||
    first?.rows.some(current => current.id===row.id));
  if (enabled && query.isFetching && !first) return <TableStateRow columnCount={intervalColumnCount} loading>加载中…</TableStateRow>;
  if (query.isError && !first) return <TableStateRow columnCount={intervalColumnCount} error onRetry={()=>void query.refetch()}>无法读取区间用量</TableStateRow>;
  const finalReply = !report?.sort && parent?.kind === 'final' ? rows.find(row => row.phase === 'final') : undefined;
  return <>
    {!rows.length && !history.before && <TableStateRow columnCount={intervalColumnCount}>暂无匹配的用量记录</TableStateRow>}
    {finalReply&&<UsageRow key={finalReply.id} scope={scope} row={finalReply} depth={depth}/>}
    {rows.filter(row=>row!==finalReply).map(row=><UsageRow key={row.id} scope={scope} row={row} depth={depth}/>)}
    {history.error && <TableStateRow columnCount={intervalColumnCount} error>{history.error}</TableStateRow>}
    {history.before && <TableDetailRow columnCount={intervalColumnCount}>
      <button className="session-chat-older" type="button" style={{marginInlineStart:14*depth}} disabled={history.loading} onClick={()=>void history.load()}>
        {history.loading ? '正在读取…' : parent ? '更多子项' : '更早的用量'}
      </button>
    </TableDetailRow>}
    {(offset>0 || first?.nextOffset!=null)&&<TableDetailRow columnCount={intervalColumnCount}>
      <ReportPageButtons offset={offset} next={first?.nextOffset??null} onChange={setOffset}/>
    </TableDetailRow>}
  </>;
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
      <td>{usage&&number(tokens?.input_tokens)}</td>
      <td>{usage&&number(tokens?.cached_input_tokens)}</td>
      <td>{usage&&number(uncached)}</td>
      <td>{usage&&(cacheRate===null?'—':cacheRate.toFixed(2)+'%')}</td>
      <td>{usage&&number(tokens?.reasoning_output_tokens)}</td>
      <td><span title={tokens?.reasoning_output_tokens==null?undefined:`含推理输出 ${number(tokens.reasoning_output_tokens)} Token`}>
        {usage&&number(tokens?.output_tokens)}
      </span></td>
      <td>{usage&&number(tokens?.total_tokens)}<CoverageMark usage={usage}/></td>
      <td>{usage&&count(usage.requests)}</td>
      <td>{usage&&count(usage.tool_calls)}</td>
      <td><UsageMoney usage={usage}/></td>
    </tr>
    {expanded&&<UsageLevel scope={scope} parent={row} depth={depth+1}/>}
  </Fragment>;
}

export function ConversationUsageHistory({sessionId,nativeId,cost,billingMode,generation,revision,active,supported}: {
  sessionId:string; nativeId:string; generation?:string; revision?:number;
  cost?:ConversationCostEstimate|null; billingMode?:'api'|'account'|null; active:boolean; supported:boolean;
}) {
  const [view,setView]=useState<UsageView>('interval');
  const [from,setFrom]=useState(''),[to,setTo]=useState('');
  const costHeading=conversationCostHeading(cost,billingMode);
  const interval=view==='interval';
  const table=useReportHeaders([
    {key:'label',title:interval?'时间':hierarchy[view],...(interval?{kind:'date',filterMode:'range'}:{filterMode:'text'}),value:row=>row.at??row.label},
    ...metricColumns,tokenColumn('cost',costHeading,'按币种比较估算值，Codex Credits 按 USD 等值显示。'),
  ]);
  const headers={...table,filters:{...table.filters,...(interval&&(from||to)?{label:{min:from,max:to}}:{})},
    setFilter:(key:string,filter:ColumnFilter)=>{
      if (interval&&key==='label') {setFrom(filter.min??'');setTo(filter.max??'');}
      else table.setFilter(key,filter);
    }};
  const reversed=!!from&&!!to&&from>to;
  const report:UsageReportQuery|undefined=!interval||table.active||from||to
    ? {view,timezone,from:from||undefined,to:to||undefined,...reportFields(table)} : undefined;
  const scope={sessionId,nativeId,generation,revision,enabled:active&&supported};
  return <>
    <ModelUsageTable scope={scope} costHeading={costHeading}/>
    <section className="conversation-metadata-section">
      <h4>标签页逐区间用量</h4>
      <div className="conversation-usage-toolbar">
        <label>统计维度 <select aria-label="标签页用量统计维度" value={view} onChange={event=>{
          setView(event.target.value as UsageView);table.reset();
        }}>{Object.entries(views).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
        <label>开始日期 <input type="date" aria-label="用量开始日期" value={from} onChange={event=>setFrom(event.target.value)}/></label>
        <label>结束日期 <input type="date" aria-label="用量结束日期" value={to} onChange={event=>setTo(event.target.value)}/></label>
        {(table.active||from||to)&&<button type="button" onClick={()=>{table.reset();setFrom('');setTo('');}}>清除筛选和排序</button>}
      </div>
      <TableFrame label="逐区间用量" className="conversation-metadata-scroll conversation-interval-table" style={{minWidth:1120}}
        header={<TableHeaders model={headers}/>}>
        {reversed ? <TableStateRow columnCount={intervalColumnCount} error>结束日期应晚于或等于开始日期</TableStateRow>
          : <UsageLevel key={JSON.stringify([nativeId,generation,report])} scope={{...scope,report}}/>}
      </TableFrame>
    </section>
  </>;
}
