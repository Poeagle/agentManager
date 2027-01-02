import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import {useId,useRef,useState,type CSSProperties,type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {api,type CodexEngineBalance,type UpstreamKey} from '../lib/api';
import {formatUsageTokens} from './usage-report-data';
import {formatEstimatedTokenCost} from './estimated-token-cost';
import {walletRates,walletRow,type WalletRow} from './wallet-usage';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {Dialog} from './Dialog';
import {ProviderTabs} from './ProviderDialog';
import {DailyUsageTrend} from './UsageAnalysis';
import type {UsageSelection} from './usage-date-range';
import {TableFrame} from './table/DataTable';
import {WalletPrices} from './WalletPrices';
import './WalletUsageDetails.css';

const fullMoney = new Intl.NumberFormat('en-US',{minimumFractionDigits:2,maximumFractionDigits:6});
const fullCount = new Intl.NumberFormat('en-US');

type Usage = Partial<CodexEngineBalance> & {stale?:boolean};
type Column = Exclude<keyof WalletRow,'label'|'estimates'>;
const columns: Array<[Column,string,string?]> = [
  ['requests','请求次数'], ['inputTotal','总输入','非缓存输入、缓存读取和缓存写入之和'],
  ['cacheReadTokens','缓存读取'], ['inputTokens','非缓存输入','单独计价的缓存写入另列'], ['cacheWriteTokens','缓存写入'],
  ['cacheRate','缓存命中率','缓存读取 ÷ 总输入'], ['outputTokens','输出'], ['totalTokens','总 Token','总输入与输出之和'],
  ['cost','标准费用'], ['actualCost','实际扣费'], ['accountCost','账号成本'],
];

type Field = [string,ReactNode];
type UsageProps = {name:string;data?:Usage;details?:Field[];provider?:UpstreamKey};
type Page = '概览'|'模型用量'|'每日用量';

function hasReading(row:Partial<WalletRow>) {
  return columns.some(([key])=>row[key]!=null);
}

export function WalletUsageButton({name,data,compact=false}: UsageProps & {compact?:boolean}) {
  return <WalletUsageDetails name={name} data={data} trigger={compact?'compact':'name'}/>;
}

function usageContent(data:Usage, details:Field[]=[],provider?:UpstreamKey) {
  const currency = data.currency === 'USD' ? '$' : data.currency === 'CNY' ? '¥' : data.currency ?? '';
  const money = (value:number) => currency + fullMoney.format(value);
  const balance = (value:number) => <span>{metricText(money(value), metricColor('balance',value))}</span>;
  const configured = Number(provider?.fields.find(field=>field.key==='providerRateMultiplier')?.value);
  const rate = data.upstreamRate ?? (Number.isFinite(configured) && configured>0 ? configured : undefined);
  const observed = data.rateObservedAt && formatDisplayTimestamp(data.rateObservedAt);
  const checked = data.checkedAt && formatDisplayTimestamp(data.checkedAt);
  const sections: Array<{label:string;fields:Field[]}> = [
    {label:'账户',fields:[
      ['钱包余额',data.amount!=null ? balance(data.amount) : null],
      ['赠送余额',data.grantedBalance != null ? balance(data.grantedBalance) : null],
      ['充值余额',data.toppedUpBalance != null ? balance(data.toppedUpBalance) : null],
      ['计费方案',data.amount!=null && data.planName==='钱包余额' ? null : data.planName],
      ['已用额度',data.quotaUsed!=null ? money(data.quotaUsed) : null],
      ['额度上限',data.quotaLimit!=null ? money(data.quotaLimit) : null],
      ['到期时间',data.expiresAt && formatDisplayTimestamp(data.expiresAt)],
      ...details,
    ]},
    {label:'计费规则',fields:[
      [data.upstreamRate!=null?'生效倍率':'配置倍率',rate!=null ? rate+'×' : null],
      ['分组倍率',data.groupRate!=null && data.groupRate!==rate ? data.groupRate+'×' : null],
      ['解析倍率',data.resolvedRate!=null && data.resolvedRate!==rate && data.resolvedRate!==data.groupRate ? data.resolvedRate+'×' : null],
      ['峰时计费',data.peakRateEnabled == null ? null : data.peakRateEnabled ? '开启' : '关闭'],
      ['峰时倍率',data.peakRateEnabled && data.peakMultiplier!=null ? data.peakMultiplier+'×' : null],
      ['峰时时段',data.peakRateEnabled && data.peakStart && data.peakEnd ? data.peakStart+'–'+data.peakEnd+(data.timeZone?' '+data.timeZone:'') : null],
      ['倍率观测',observed!==checked ? observed : null],
      ['分组说明',data.groupDescription],
    ]},
    {label:'运行情况',fields:[
      ['平均耗时',data.averageDurationMs != null ? metricText((data.averageDurationMs/1000).toFixed(2)+' 秒',metricColor('durationMs',data.averageDurationMs)) : null],
      ['每分钟请求',data.rpm!=null ? formatUsageTokens(data.rpm) : null],
      ['每分钟 Token',data.tpm!=null ? formatUsageTokens(data.tpm) : null],
      ['当前并发',data.concurrency],
      ['读取时间',checked],
    ]},
  ];
  const groups = sections.map(({label,fields})=>({label,fields:fields.filter(([,value])=>value!=null && value!=='')}))
    .filter(group=>group.fields.length);
  const periods:WalletRow[] = [
    {label:'今日',requests:data.todayRequests ?? undefined,inputTokens:data.todayInputTokens,cacheReadTokens:data.todayCacheReadTokens,
      cacheWriteTokens:data.todayCacheWriteTokens,outputTokens:data.todayOutputTokens,totalTokens:data.todayTokens,cost:data.todayCost,actualCost:data.todayActualCost ?? undefined},
    {label:'累计',requests:data.totalRequests,inputTokens:data.totalInputTokens,cacheReadTokens:data.totalCacheReadTokens,
      cacheWriteTokens:data.totalCacheWriteTokens,outputTokens:data.totalOutputTokens,totalTokens:data.totalTokens,cost:data.totalCost,actualCost:data.totalActualCost ?? undefined},
  ].filter(hasReading);
  const models = (data.modelStats ?? []).filter(row=>row.model?.trim() && hasReading(row));
  const days = (data.dailyUsage ?? []).filter(row=>row.date?.trim() && hasReading(row));
  const pages:Page[] = [];
  if (periods.length || groups.length || provider?.models.length) pages.push('概览');
  if (models.length) pages.push('模型用量');
  if (days.length) pages.push('每日用量');
  return {data,currency,money,groups,periods,models,days,pages,provider,rate};
}

export function WalletUsageDetails({name,data,details,provider,trigger}: UsageProps & {trigger?:'name'|'compact'|'view'}) {
  const content = (data || provider) && usageContent(data ?? {},details,provider);
  if (!content?.pages.length) return trigger==='name' ? name : null;
  return <WalletPages name={name} content={content} trigger={trigger}/>;
}

type Content = ReturnType<typeof usageContent>;

function WalletPages({name,content,trigger}: {name:string;content:Content;trigger?:'name'|'compact'|'view'}) {
  const title = name+' 上游用量';
  const {pages,models,days} = content;
  const [selected,setSelected] = useState<Page>();
  const page = selected && (pages.includes(selected) ? selected : pages[0]);
  const id = useId();
  const active = useRef<HTMLButtonElement>(null);
  return <>
    {trigger ? <button type="button" className="wallet-open" aria-haspopup="dialog" aria-label={'查看 '+title}
      title={'查看 '+title} onClick={()=>setSelected(pages[0])}>{trigger==='compact'?'详情':trigger==='view'?'查看':name}</button>
    : <div className="wallet-shortcuts" role="group" aria-label={title}>
      {pages.map(label=><button key={label} type="button" className="wallet-open" aria-haspopup="dialog" onClick={()=>setSelected(label)}>
        {label==='概览'?'用量概览':label+' · '+(label==='模型用量'?models.length+' 项':days.length+' 天')}
      </button>)}
    </div>}
    {page && <Dialog appearance="manager" className="wallet-dialog" size="image" width={1360} maxWidth="calc(100vw - 32px)"
      title={title} initialFocus={active} onClose={()=>setSelected(undefined)}
      actions={<ProviderTabs label="上游用量">
        {pages.map(label=><button key={label} type="button" role="tab" ref={label===page?active:undefined}
          id={id+label} aria-controls={id} aria-selected={label===page} tabIndex={label===page?0:-1}
          onClick={()=>setSelected(label)}>{label}</button>)}
      </ProviderTabs>}>
      <div role="tabpanel" id={id} aria-labelledby={id+page} tabIndex={0}>
        <WalletTable name={name} content={content} page={page}/>
      </div>
    </Dialog>}
  </>;
}

function WalletTable({name,content,page}: {name:string;content:Content;page:Page}) {
  const {data,currency,money,groups,periods,models,days,provider,rate} = content;
  const [exact,setExact] = useState(false);
  const [expanded,setExpanded] = useState(true);
  const [range,setRange] = useState<UsageSelection|null>(null);
  const prices = provider?.modelPricing ?? [];
  const priced = new Set(prices.map(row=>row.model));
  const catalog = useQuery({queryKey:['agent-model-catalog'],queryFn:()=>api.agentManagement.modelCatalog(),
    enabled:models.some(row=>!priced.has(row.model)),staleTime:5*60_000,retry:false});
  const {byModel,blended} = walletRates(models,[...(catalog.data?.models ?? []),
    ...prices.map(({model,pricing})=>({model,api_pricing:pricing}))],data.currency);
  function cell(row:WalletRow,key:Column) {
    const value = row[key];
    if (value == null) return '—';
    if (key === 'cacheRate') return <span>{metricText(value.toFixed(1), metricColor('cacheRate',value))}%</span>;
    if (key === 'requests') return <span>{metricText(exact ? fullCount.format(value) : formatUsageTokens(value), metricColor('requests',value))}</span>;
    if (key === 'cost' || key === 'actualCost' || key === 'accountCost') {
      const compact = value > 0 && value < 0.01 ? `<${currency}0.01` : currency + formatEstimatedTokenCost(value,'',false);
      return <span title={money(value)}>{metricText(exact ? money(value) : compact, metricColor('amount',value))}</span>;
    }
    const cost = key === 'totalTokens' ? undefined : row.estimates?.[key];
    const full = fullCount.format(value);
    return <span title={full+' Token'}>{metricText(exact ? full : formatUsageTokens(value), metricColor(key==='outputTokens'?'output':'tokens',value))}{cost != null &&
      <span className="wallet-cost" title={'预估分项费用 '+money(cost)}> ({metricText(exact ? fullMoney.format(cost) : formatEstimatedTokenCost(cost,'',false), metricColor('amount',cost))})</span>}</span>;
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
  const overview = page==='概览';
  const rows = overview ? periods.map(row=>walletRow(row,row.label,blended))
    : page==='模型用量' ? models.map(row=>walletRow(row,row.model,byModel.get(row.model)))
    : days.map(row=>walletRow(row,row.date,blended)).sort((a,b)=>b.label.localeCompare(a.label));
  const daily = page==='每日用量' && rows.length>1 ? dailyMetrics(rows) : null;
  const hasChart = !!daily?.available.length;
  const selection = range && daily?.available.some(m=>m.points.some(p=>p.at>=range.from && p.at<=range.to)) ? range : null;
  const visible = selection && daily ? daily.dates.filter(d=>d.at>=selection.from && d.at<=selection.to).map(d=>d.row) : rows;
  const estimated = rows.some(row=>row.estimates);
  const canExpand = rows.some(row=>columns.some(([key])=>key !== 'requests' && row[key] != null));
  return <section className="wallet-usage" aria-label={name+' 上游用量'}
    data-long-report={hasChart && expanded && rows.length>8 || undefined}>
    {overview && groups.length>0 && <div className="wallet-summary">
      {groups.map(({label,fields})=><div key={label}>
        <h4>{label}</h4>
        <dl>{fields.map(([title,value])=><div key={title}><dt>{title}</dt><dd>{value}</dd></div>)}</dl>
      </div>)}
    </div>}
    {overview && provider && <WalletPrices provider={provider} rate={rate}/>}
    <div className="wallet-fields">
      {(data.stale || data.status==='stale') && <span role="status">上次成功数据 · 已过期</span>}
      {overview && rows.length>0 && <h4>用量汇总</h4>}
      {!overview && <span>上游返回 {rows.length} {page==='模型用量'?'项':'天'}</span>}
      {page==='每日用量' && <span>上游未提供小时明细。平台记录可在会话余额 → 每小时查看。</span>}
      {hasChart && <button type="button" className="wallet-toggle" aria-expanded={expanded}
        onClick={()=>{setRange(null);setExpanded(!expanded);}}>{expanded?'收起趋势图':'展开趋势图'}</button>}
      {estimated && <details className="wallet-method">
        <summary>括号内为预估分项费用（{data.currency}）</summary>
        各项按 Token 数和模型基础单价分摊该行实际扣费。总输入含缓存读取、非缓存输入和缓存写入，缓存率为缓存读取占总输入的比例。
        周期和每日使用有报价模型的分项加权均价，缓存写入按 5 分钟单价估算。缺少必要数据时仅展示用量。
      </details>}
      {canExpand && <label><input type="checkbox" checked={exact} onChange={event=>setExact(event.target.checked)}/>精确数值</label>}
    </div>
    {hasChart && expanded && <DailyUsageTrend metrics={daily.available} currency={data.currency}
      selection={selection} onSelect={setRange}/>}
    {table(overview?'用量':page,overview?'周期':page==='模型用量'?'模型':'日期',visible)}
  </section>;
}

function dailyMetrics(rows:WalletRow[]) {
  // The table is newest first. Plot the same upstream calendar dates from left to right.
  const dates = rows.map(row=>({row,at:Date.parse(row.label+'T00:00:00Z')}));
  const points = (field:'actualCost'|'cost'|'totalTokens'|'requests') => dates.flatMap(({row,at})=>{
    const value = row[field];
    return value!=null && Number.isFinite(at) ? [{at,value}] : [];
  }).reverse();
  const actual = points('actualCost');
  const metrics = [
    {key:'amount',label:actual.length?'实际扣费':'标准费用',points:actual.length?actual:points('cost')},
    {key:'tokens',label:'Token 总量',points:points('totalTokens')},
    {key:'requests',label:'请求次数',points:points('requests')},
  ] as const;
  return {dates,available:metrics.filter(metric=>metric.points.length)};
}
