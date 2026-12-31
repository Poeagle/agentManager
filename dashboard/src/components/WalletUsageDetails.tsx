import {useId,useRef,useState,type CSSProperties} from 'react';
import {useQuery} from '@tanstack/react-query';
import {api,type CodexEngineBalance} from '../lib/api';
import {cacheHitColor} from '../lib/session-metadata';
import {formatUsageTokens} from './usage-report-data';
import {formatEstimatedTokenCost} from './estimated-token-cost';
import {walletRates,walletRow,type WalletRow} from './wallet-usage';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {Dialog} from './Dialog';
import {ProviderTabs} from './ProviderDialog';
import {TableFrame} from './table/DataTable';
import './WalletUsageDetails.css';

const fullMoney = new Intl.NumberFormat('en-US',{minimumFractionDigits:2,maximumFractionDigits:6});
const fullCount = new Intl.NumberFormat('en-US');

type Usage = Partial<CodexEngineBalance> & {stale?:boolean};
type Column = Exclude<keyof WalletRow,'label'|'estimates'>;
const columns: Array<[Column,string,string?]> = [
  ['requests','请求'], ['inputTotal','总输入','非缓存输入、缓存读取和缓存写入之和'],
  ['cacheReadTokens','缓存读取'], ['inputTokens','非缓存输入','单独计价的缓存写入另列'], ['cacheWriteTokens','缓存写入'],
  ['cacheRate','缓存率','缓存读取 ÷ 总输入'], ['outputTokens','输出'], ['totalTokens','总量','总输入与输出之和'],
  ['cost','标准费用'], ['actualCost','实际扣费'], ['accountCost','账号成本'],
];

const pages = ['概览','模型用量','每日用量'] as const;
type Page = typeof pages[number];

export function WalletUsageButton({name,data,compact=false}: {name:string;data?:Usage;compact?:boolean}) {
  const [page,setPage] = useState<Page>();
  const id = useId();
  const first = useRef<HTMLButtonElement>(null);
  const title = name+' 上游用量';
  return <>
    <button type="button" className="wallet-open" aria-haspopup="dialog" aria-label={'查看 '+title}
      title={'查看 '+title} onClick={()=>setPage('概览')}>{compact?'详情':name}</button>
    {page && <Dialog appearance="manager" className="wallet-dialog" size="image" width={1360} maxWidth="calc(100vw - 32px)"
      title={title} initialFocus={first} onClose={()=>setPage(undefined)}
      actions={<ProviderTabs label="上游用量">
        {pages.map((label,i)=><button key={label} type="button" role="tab" ref={i===0?first:undefined}
          id={id+label} aria-controls={id} aria-selected={label===page} tabIndex={label===page?0:-1}
          onClick={()=>setPage(label)}>{label}</button>)}
      </ProviderTabs>}>
      <div role="tabpanel" id={id} aria-labelledby={id+page} tabIndex={0}>
        <WalletUsageDetails name={name} data={data} page={page}/>
      </div>
    </Dialog>}
  </>;
}

export function WalletUsageDetails({name, data, page}: {name:string;data?:Usage;page?:Page}) {
  const [exact,setExact] = useState(false);
  const catalog = useQuery({queryKey:['agent-model-catalog'],queryFn:()=>api.agentManagement.modelCatalog(),
    enabled:!!data?.modelStats?.length,staleTime:5*60_000,retry:false});
  if (!data) return page ? <p role="status">暂无上游用量数据</p> : null;
  const {byModel,blended} = walletRates(data.modelStats ?? [],catalog.data?.models ?? [],data.currency);
  const currency = data.currency === 'USD' ? '$' : data.currency === 'CNY' ? '¥' : data.currency ?? '';
  const money = (value:number) => currency + fullMoney.format(value);
  const periods: WalletRow[] = [
    walletRow({requests:data.todayRequests ?? undefined,inputTokens:data.todayInputTokens,cacheReadTokens:data.todayCacheReadTokens,
      cacheWriteTokens:data.todayCacheWriteTokens,outputTokens:data.todayOutputTokens,totalTokens:data.todayTokens,cost:data.todayCost,actualCost:data.todayActualCost ?? undefined},'今日',blended),
    walletRow({requests:data.totalRequests,inputTokens:data.totalInputTokens,cacheReadTokens:data.totalCacheReadTokens,
      cacheWriteTokens:data.totalCacheWriteTokens,outputTokens:data.totalOutputTokens,totalTokens:data.totalTokens,cost:data.totalCost,actualCost:data.totalActualCost ?? undefined},'累计',blended),
  ];
  function cell(row:WalletRow,key:Column) {
    const value = row[key];
    if (value == null) return '—';
    if (key === 'cacheRate') return <span style={{color:cacheHitColor(value)}}>{value.toFixed(1)}%</span>;
    if (key === 'requests') return fullCount.format(value);
    if (key === 'cost' || key === 'actualCost' || key === 'accountCost') {
      const compact = value > 0 && value < 0.01 ? `<${currency}0.01` : currency + formatEstimatedTokenCost(value,'',false);
      return <span title={money(value)}>{exact ? money(value) : compact}</span>;
    }
    const cost = key === 'totalTokens' ? undefined : row.estimates?.[key];
    const full = fullCount.format(value);
    return <span title={full+' Token'}>{exact ? full : formatUsageTokens(value)}{cost != null &&
      <span className="wallet-cost" title={'预估分项费用 '+money(cost)}> ({exact ? fullMoney.format(cost) : formatEstimatedTokenCost(cost,'',false)})</span>}</span>;
  }
  function table(title:string,dimension:string,rows:WalletRow[]) {
    const visible = columns.filter(([key]) => rows.some(row => row[key] != null));
    if (!visible.length) return null;
    return <TableFrame label={name+' '+title} className={dimension==='周期' ? 'wallet-usage-table wallet-periods' : 'wallet-usage-table'} pagination={false}
      style={{'--wallet-rows':visible.length+1} as CSSProperties}
      header={<><th scope="col">{dimension}</th>{visible.map(([key,label,description]) => <th key={key} scope="col" title={description}>{label}</th>)}</>}>
      {rows.map((row,index) => <tr key={row.label+index}>
        <td>{row.label}</td>
        {visible.map(([key]) => <td key={key} data-metric={key}>{cell(row,key)}</td>)}
      </tr>)}
    </TableFrame>;
  }
  // Inline Key details already show today's charge in the parent row.
  const overview = !page || page==='概览';
  const populated = overview ? periods.filter(row => columns.some(([key]) => row[key] != null)) : [];
  const summary = !page && populated.length === 1 && populated[0] === periods[0] &&
    !columns.some(([key]) => key !== 'actualCost' && periods[0][key] != null)
    ? null : table('用量','周期',populated);
  const modelRows = page && page!=='模型用量' ? [] : (data.modelStats ?? []).map(row=>walletRow(row,row.model,byModel.get(row.model)));
  const dailyRows = page && page!=='每日用量' ? [] : (data.dailyUsage ?? []).map(row=>walletRow(row,row.date,blended)).sort((a,b)=>b.label.localeCompare(a.label));
  const models = table('模型用量','模型',modelRows);
  const days = table('每日用量','日期',dailyRows);
  const rows = [...populated,...modelRows,...dailyRows];
  const estimated = rows.some(row=>row.estimates);
  const canExpand = rows.some(row=>columns.some(([key])=>key !== 'requests' && row[key] != null));
  const fields = [
    ['钱包余额',page && data.amount!=null ? money(data.amount) : null],
    ['读取时间',page && data.checkedAt && formatDisplayTimestamp(data.checkedAt)],
    ['上游倍率',data.upstreamRate != null ? data.upstreamRate+'×' : null],
    ['分组倍率',data.groupRate != null ? data.groupRate+'×' : null],
    ['基础倍率',data.resolvedRate != null && data.resolvedRate !== data.upstreamRate ? data.resolvedRate+'×' : null],
    ['峰时计费',data.peakRateEnabled == null ? null : data.peakRateEnabled ? '开启' : '关闭'],
    ['倍率观测',data.rateObservedAt && formatDisplayTimestamp(data.rateObservedAt)],
    ['平均耗时',data.averageDurationMs != null ? (data.averageDurationMs/1000).toFixed(2)+' 秒' : null],
    ['每分钟请求',data.rpm?.toLocaleString('en-US')],['每分钟 Token',data.tpm?.toLocaleString('en-US')],
    ['赠送余额',data.grantedBalance != null ? money(data.grantedBalance) : null],
    ['充值余额',data.toppedUpBalance != null ? money(data.toppedUpBalance) : null],
  ].filter(([,value])=>value != null);
  if (!page && !summary && !models && !days && !fields.length) return null;
  const selectedTable = page ? summary ?? models ?? days : summary;
  return <section className="wallet-usage" aria-label={name+' 上游用量'}>
    <div className="wallet-fields">
      {page && (data.stale || data.status==='stale') && <span role="status">上次成功数据 · 已过期</span>}
      {overview && !!fields.length && <dl>{fields.map(([title,value])=><div key={title}><dt>{title}</dt><dd>{value}</dd></div>)}</dl>}
      {!overview && !!selectedTable && <span>上游返回 {rows.length} {page==='模型用量'?'项':'天'}</span>}
      {estimated && <details className="wallet-method">
        <summary>括号内为预估分项费用（{data.currency}）</summary>
        各项按 Token 数和模型基础单价分摊该行实际扣费。总输入含缓存读取、非缓存输入和缓存写入，缓存率为缓存读取占总输入的比例。
        周期和每日使用有报价模型的分项加权均价，缓存写入按 5 分钟单价估算。缺少必要数据时仅展示用量。
      </details>}
      {canExpand && <label><input type="checkbox" checked={exact} onChange={event=>setExact(event.target.checked)}/>精确数值</label>}
    </div>
    {selectedTable}
    {page && !selectedTable && (!overview || !fields.length) && <p role="status">上游未提供{overview?'用量汇总':page}</p>}
    {!page && models && <details><summary>模型用量 · 上游返回 {data.modelStats?.length} 项</summary>{models}</details>}
    {!page && days && <details><summary>每日用量 · 上游返回 {data.dailyUsage?.length} 天</summary>{days}</details>}
  </section>;
}
