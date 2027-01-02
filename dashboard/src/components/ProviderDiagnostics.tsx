import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import type {Usage} from './ProviderUsageReport';
import type {Metrics,UsageGroup} from './codex-usage-groups';

type Counts=Record<string,number>;
export type ProviderPage={
  version:string;groups:UsageGroup[];page:number;total:number;range:{from:string;to:string};
  sources:{issues:number;total:number;pending:number;lag_bytes:number;reasons:Counts;undated:number;latest:string;last_change:string|null};
  inventory?:{success_at:string|null;checked:number;changed:number;failed:number;limited:boolean}|null;
  summary:Metrics&{valid:number;native:number;unassigned:number;reasons:Counts;units:Counts;rates:Counts};
};
const labels:Record<string,string>={missing_usage:'缺少回执',source_replaced:'日志被替换',backfill:'补采中',incomplete_record:'末行待写完',
  unreadable_record:'记录无法解析',missing_start:'缺少起始事件',pending:'等待回执',counter_mismatch:'计量不一致',ambiguous_boundary:'边界不明',
  legacy_unknown:'历史原因未知',provider_unknown:'来源待确认',model_unknown:'模型未知',time_unknown:'时间未知',writes_unknown:'缓存写入分档未知',
  unsupported_tier:'速度档位未知',rate_unavailable:'费率或计量缺失'};
const counts=(values:Counts)=>Object.entries(values).map(([key,n])=>`${labels[key]??key} ${n}`).join(' · ');
export function ProviderDiagnostics({data,time}:{data:Usage&ProviderPage;time:(value:string)=>string}){
  const {summary,sources,inventory,range}=data;
  const {covered,total}=summary.api_cost!.coverage;
  const tokens=summary.tokens;
  const stamp=(value?:string|null)=>value?time(value):'未知';
  const n=(value?:number|null)=>value?.toLocaleString()??'未知';
  return <details className="ci-provider-details">
    <summary>
      {!data.initialized&&<span>等待首次采集</span>}
      <span>来源异常 {sources.issues}/{sources.total}</span>
      {inventory?.failed ? <span>扫描失败 {inventory.failed}</span>:null}
      <span>{total?`估价 ${covered}/${total}`:'范围内无请求'}</span>
      <span>未归属 {summary.unassigned}</span>
      <span>最近用量 {sources.latest||'未知'}</span>
      {range.from&&range.to&&<span>{range.from} ~ {range.to}</span>}
    </summary>
    <div>全部来源 · {counts(sources.reasons)}&#x3000;积压 {sources.pending} 个文件 · 落后 {n(sources.lag_bytes)} 字节 · 无时间回执 {sources.undated}</div>
    <div>Claude 最近成功扫描 {stamp(inventory?.success_at)} {inventory&&`· 检查 ${inventory.checked} · 变化 ${inventory.changed}${inventory.limited?' · 分批继续':''}`}</div>
    <div>最近数据变更 {stamp(sources.last_change)} · 报表读取 {stamp(data.checked_at)} · 北京时间（统计时区 {data.timezone}）</div>
    <div>所选范围 · 计量有效 {summary.valid}/{total} · 原生来源待确认 {summary.native} · {counts(summary.reasons)}</div>
    <div>普通输入 {n(tokens.ordinary)} · 缓存读取 {n(tokens.cached_input_tokens)} · 写入 5 分钟 {n(tokens.write_5m)} · 写入 1 小时 {n(tokens.write_1h)}</div>
    <div>计价单位 {Object.keys(summary.units).length} 种{Object.keys(summary.units).length>1&&' · 不同币种不合计'}&#x3000;{counts(summary.rates)}</div>
  </details>;
}

export function QuotaDiagnostics({range}:{range:NonNullable<Usage['quota_range']>}){
 const points=range.unallocated_reasons,counts=range.gap_reasons;
 const missing=points&&[
  ['缺少回执',points.no_receipt],['估价依据不足',points.unknown_weight],
  ['等待补采',points.pending],['登录身份变化',points.identity],
 ] as const;
 const gaps=counts&&[
  ['采样超时',counts.gap],['窗口变化',counts.window],['零读数重置时间后移',counts.zero_shift],
  ['读数回退',counts.rollback],['登录身份变化',counts.identity],
 ] as const;
 return <>
  {missing?.some(([,n])=>n>0)&&<span>采样时未分摊（百分点） · {missing.filter(([,n])=>n>0).map(([label,n],i)=><span key={label}>{i>0&&' · '}{label} <span>{metricText(n<.01?'<0.01':n.toFixed(2), metricColor('quota',n))}</span></span>)}</span>}
  {!!range.gaps&&<span>部分额度时段未覆盖{gaps&&' · '+range.gaps+' 个区间 · '+gaps.filter(([,n])=>n>0).map(([label,n])=>label+' '+n).join(' · ')}</span>}
 </>;
}
