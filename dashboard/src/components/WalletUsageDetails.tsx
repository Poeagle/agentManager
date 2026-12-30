import type {CodexEngineBalance, WalletUsage} from '../lib/api';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {TableFrame} from './table/DataTable';
import './WalletUsageDetails.css';

type Usage = Partial<CodexEngineBalance>;
type Row = WalletUsage & {label:string};
const columns: Array<[keyof WalletUsage,string]> = [
  ['requests','请求'], ['inputTokens','输入'], ['cacheReadTokens','缓存读取'], ['cacheWriteTokens','缓存写入'],
  ['outputTokens','输出'], ['totalTokens','Token'], ['cost','标准费用'], ['actualCost','实际扣费'], ['accountCost','账号成本'],
];

export function WalletUsageDetails({name, data}: {name:string;data?:Usage}) {
  if (!data) return null;
  const currency = data.currency === 'USD' ? '$' : data.currency === 'CNY' ? '¥' : data.currency ?? '';
  const money = (value:number) => currency + value.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:6});
  const periods: Row[] = [
    {label:'今日',requests:data.todayRequests ?? undefined,inputTokens:data.todayInputTokens,cacheReadTokens:data.todayCacheReadTokens,
      cacheWriteTokens:data.todayCacheWriteTokens,outputTokens:data.todayOutputTokens,totalTokens:data.todayTokens,cost:data.todayCost,actualCost:data.todayActualCost ?? undefined},
    {label:'累计',requests:data.totalRequests,inputTokens:data.totalInputTokens,cacheReadTokens:data.totalCacheReadTokens,
      cacheWriteTokens:data.totalCacheWriteTokens,outputTokens:data.totalOutputTokens,totalTokens:data.totalTokens,cost:data.totalCost,actualCost:data.totalActualCost ?? undefined},
  ];
  function table(title:string,dimension:string,rows:Row[]) {
    const visible = columns.filter(([key]) => rows.some(row => row[key] != null));
    if (!visible.length) return null;
    return <TableFrame label={name+' '+title} className={dimension==='周期' ? 'wallet-usage-table wallet-periods' : 'wallet-usage-table'} pagination={false}
      header={<><th scope="col">{dimension}</th>{visible.map(([key,label]) => <th key={key} scope="col">{label}</th>)}</>}>
      {rows.map((row,index) => <tr key={row.label+index}>
        <td>{row.label}</td>
        {visible.map(([key]) => {
          const value = row[key];
          return <td key={key}>{value == null ? '—' : key.toLowerCase().endsWith('cost') ? money(value) : value.toLocaleString('en-US')}</td>;
        })}
      </tr>)}
    </TableFrame>;
  }
  // The wallet overview already displays today's charge.
  const populated = periods.filter(row => columns.some(([key]) => row[key] != null));
  const summary = populated.length === 1 && populated[0] === periods[0] &&
    !columns.some(([key]) => key !== 'actualCost' && periods[0][key] != null)
    ? null : table('用量','周期',populated);
  const models=table('模型用量','模型',(data.modelStats ?? []).map(row=>({...row,label:row.model})));
  const days=table('每日用量','日期',(data.dailyUsage ?? []).map(row=>({...row,label:row.date})).sort((a,b)=>b.label.localeCompare(a.label)));
  const fields = [
    ['上游倍率',data.upstreamRate != null ? data.upstreamRate+'×' : null],
    ['分组倍率',data.groupRate != null ? data.groupRate+'×' : null],
    ['基础倍率',data.resolvedRate != null && data.resolvedRate !== data.upstreamRate ? data.resolvedRate+'×' : null],
    ['峰时计费',data.peakRateEnabled == null ? null : data.peakRateEnabled ? '开启' : '关闭'],
    ['倍率观测',data.rateObservedAt && formatDisplayTimestamp(data.rateObservedAt)],
    ['平均耗时',data.averageDurationMs != null ? (data.averageDurationMs/1000).toFixed(2)+' 秒' : null],
    ['每分钟请求',data.rpm],['每分钟 Token',data.tpm],
    ['赠送余额',data.grantedBalance != null ? money(data.grantedBalance) : null],
    ['充值余额',data.toppedUpBalance != null ? money(data.toppedUpBalance) : null],
  ].filter(([,value])=>value != null);
  if (!summary && !models && !days && !fields.length) return null;
  return <section className="wallet-usage" aria-label={name+' 上游用量'}>
    {!!fields.length && <dl>{fields.map(([title,value])=><div key={title}><dt>{title}</dt><dd>{value}</dd></div>)}</dl>}
    {summary}
    {models && <details><summary>模型用量 · 上游返回 {data.modelStats?.length} 项</summary>{models}</details>}
    {days && <details><summary>每日用量 · 上游返回 {data.dailyUsage?.length} 天</summary>{days}</details>}
  </section>;
}
