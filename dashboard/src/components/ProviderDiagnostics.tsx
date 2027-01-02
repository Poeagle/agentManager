import {useState,type ReactNode} from 'react';
import type {UseQueryResult} from '@tanstack/react-query';
import {ChevronRight} from 'lucide-react';
import type {CollectionSnapshot,Usage,ProviderPage} from './use-collection-status';
import {displayTimeZone,eventTimeMs} from '../lib/display-clock';
import {metricColor} from '../lib/usage-color';
import {metricText} from './metric-text';
import {Dialog} from './Dialog';
import {formatApiCost} from './usage-report-data';

const issueLabels:Record<string,string>={
  conflicting_receipts:'同一请求计数冲突',invalid_counters:'原始计数不一致',delta_mismatch:'累计变化与本次用量不符',parse:'解析失败',
  legacy:'旧版未分类',lineage:'继承基线不可用',unknown_fork:'分支起点未知',total_missing:'缺少总量',
  oversize:'记录超限',symlink:'跳过符号链接',primary_fields:'缺少请求字段',changed_no_usage:'缺少用量明细',
};
type Counts=Record<string,number>;
const labels:Record<string,string>={missing_usage:'缺少回执',source_replaced:'日志被替换',backfill:'补采中',incomplete_record:'末行待写完',
  unreadable_record:'记录无法解析',missing_start:'缺少起始事件',pending:'等待回执',counter_mismatch:'计量不一致',ambiguous_boundary:'边界不明',
  legacy_unknown:'历史原因未知',provider_unknown:'来源待确认',model_unknown:'模型未知',time_unknown:'时间未知',writes_unknown:'缓存写入分档未知',
  unsupported_tier:'速度档位未知',rate_unavailable:'费率或计量缺失'};
const counts=(values:Counts)=>Object.entries(values).map(([key,n])=>`${labels[key]??key} ${n}`).join(' · ');
function ProviderDiagnostics({data,time}:{data:Usage&ProviderPage;time:(value:string)=>string}){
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

function QuotaDiagnostics({range}:{range:NonNullable<Usage['quota_range']>}){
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

function ReportDetails({title,children}:{title:string;children:ReactNode}) {
 const [open,setOpen]=useState(false);
 return <>
  <button type="button" className="ci-status-toggle" aria-haspopup="dialog" onClick={()=>setOpen(true)}>
   {title}<ChevronRight size={12} aria-hidden="true"/>
  </button>
  {open&&<Dialog title={title} size="report" width={720} appearance="manager" onClose={()=>setOpen(false)}>
   <div className="ci-report-details">{children}</div>
  </Dialog>}
 </>;
}


export function WalletEstimate({pricing,initialized,live}:{
 pricing:NonNullable<Usage['api_pricing']>;initialized?:boolean;live:boolean;
}){
 const {today,timezone}=pricing;
 const text=live&&!today.coverage.total?(initialized?'今日无请求':'待采集'):
   live&&today.amount==null?'缺少估价':formatApiCost(today.amount);
 return <span title={`今日预估 Token 费用（${timezone==='Asia/Shanghai'||!timezone?'北京时间':timezone} ${today.date}）`}>
   {metricText(text,metricColor('amount',today.amount))}{today.partial&&today.amount!=null&&' · 部分统计'}
 </span>;
}

export function CollectionStatus({usage,apiMode=false}:{usage:UseQueryResult<CollectionSnapshot>;apiMode?:boolean}) {
 const data=usage.data?.usage;
 const reportError=data?.report_pending===false?data.error:null;
 const timezone=data?.timezone||displayTimeZone;
 const collectionTime=(value:string)=>new Intl.DateTimeFormat('zh-CN',{timeZone:displayTimeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(eventTimeMs(value));
 const zoneLabel=data?.timezone_pending?`原缓存 ${timezone} · 本地日期重建中`:`统计时区（${timezone}）`;
 const progress=data?.progress;
 const {errors,carried_errors:carried}=progress??{};
 const added=errors!=null&&carried!=null&&Number.isSafeInteger(errors)&&Number.isSafeInteger(carried)&&
   carried>=0&&carried<=errors?errors-carried:null;
 // Carried counts refer to earlier scans. They cannot certify a specific date.
 const historyOnly=!!(data?.initialized&&data.checked_at&&data.partial&&!data.report_pending&&
   !data.partial_reason&&!data.quota_range?.identity_changes&&!data.timezone_pending&&!data.unassigned&&
   (!data.error||data.error.startsWith('已保留旧账')||data.error===progress?.collection_error)&&
   progress?.history_state==='retained'&&progress.files_total>0&&progress.files_complete===progress.files_total&&
   progress.roots_available!==0&&added===0&&(!progress.collection_error||
   (errors&&progress.collection_error==='部分记录不可读取或缺少统计字段')));
 const records=<>
      {!apiMode&&data?.quota_range?.start&&data.quota_range.end&&<span>额度采样 {collectionTime(data.quota_range.start)} ～ {collectionTime(data.quota_range.end)}</span>}
      {data?.progress?.issues&&<span>{Object.entries(data.progress.issues).filter(([,count])=>count>0)
       .map(([key,count])=>`${issueLabels[key]??'其他异常'} ${count}`).join(' · ')}</span>}
      {!apiMode&&data?.source_tokens&&<span>全部历史 Token · 已确认平台内 {data.source_tokens.platform.toLocaleString()} · 待确认 {data.source_tokens.pending.toLocaleString()} · 平台外 {data.source_tokens.external?.toLocaleString()??'未知'}</span>}
      {!apiMode&&data?.quota_basis&&data.quota_range?.start&&<span>全部历史观测 <span>{metricText(data.quota_range.observed?.toFixed(2), metricColor('quota',data.quota_range.observed))}</span> 个百分点 · 采样时未分摊 <span>{metricText(data.quota_range.unallocated?.toFixed(2), metricColor('quota',data.quota_range.unallocated))}</span> · 有效覆盖 {Math.round((data.quota_range.seconds??0)/60)} 分钟</span>}
      {!apiMode&&!!data?.quota_range?.legacy&&<span>历史小时观测 <span>{metricText(data.quota_range.legacy.toFixed(2), metricColor('quota',data.quota_range.legacy))}</span> 个百分点，缺少区间依据</span>}
      {!apiMode&&data?.quota_range&&<QuotaDiagnostics range={data.quota_range}/>}
 </>;
 const live=!!(data?.sources&&data.summary?.api_cost&&data.range);
 if(usage.isError)return <span role="alert">采集状态读取失败。<button className="ci-button" onClick={()=>void usage.refetch()}>重试</button></span>;
 return live?<ProviderDiagnostics data={data as Usage&ProviderPage} time={collectionTime}/>:<div className="ci-report-status">
      <span className={`ci-dot${data?.partial&&!historyOnly?' pending':''}`}/>
      <span role="status">{usage.isPending?'读取中…':reportError?reportError:data?.report_pending?'统计数据加载中…':data?.initialized===false?'等待首次采集':historyOnly?'本次扫描无新增异常':data?.partial?data.error?.startsWith('已保留旧账')?'已保留历史用量，部分原始回执无法核对':data.progress?.history_state==='retained'?'数据不完整，历史核对有差异，已保留旧账':'数据不完整':'已更新'}</span>
      <ReportDetails title="采集详情">
      <span title="这份用量报表最近一次成功采集的完成时间；合并多个环境时采用最早检查点">用量报表采集：{data?.checked_at?collectionTime(data.checked_at):'尚未完成'}</span>
      <span>{zoneLabel}</span>
      {data?.error&&!data.progress?.history_error&&<span>{data.error}</span>}
      {historyOnly?<span>本次扫描完成 · 新增异常 0</span>:<>
      {added!=null&&added>0&&<span>本次新增异常 {added} · 既有异常 {carried}</span>}
      {data?.progress?.history_state && <span>
        {data.progress.collection_error
          ?data.progress.errors && data.progress.errors===data.progress.carried_errors && data.progress.collection_error==='部分记录不可读取或缺少统计字段'
            ?'已采集，含历史异常':'采集异常'
          :'已采集'} · 历史{({blocked:'校验受阻',retained:'部分可核对，已保留旧账',pending:'待校验',ready_partial:'部分核对',ready:'已核对'} as Record<string,string>)[data.progress.history_state]??'待校验'}
      </span>}
      {data?.progress?.history_error&&<span>{data.progress.history_error}</span>}
      </>}
      {data?.progress?.roots_available===0&&<span>尚未发现原生历史目录</span>}
      {data?.progress?.elapsed_ms!=null&&<span>扫描 {data.progress.elapsed_ms} ms · 读入 {data.progress.bytes_read.toLocaleString()} 字节 · 传输 {data.progress.transfer_bytes?.toLocaleString()??'未知'} 字节 · 重算日行数 {data.progress.recalculated_daily_rows??'未知'}</span>}
      {!!data?.quota_range?.identity_changes&&<span>检测到登录身份变化，按目录保留历史，项目额度待确认</span>}
      {historyOnly&&!apiMode&&data?.quota_range?.end&&<span>最近额度采样 {collectionTime(data.quota_range.end)}</span>}
      {historyOnly?<details className="ci-history-records">
       <summary>历史核对与额度记录{carried?' · 既有异常 '+carried:''}</summary>
       {progress?.history_error&&<span>{progress.history_error}</span>}
       {records}
      </details>:records}

      </ReportDetails>
    </div>;
}
