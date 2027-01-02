import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import {WalletUsageButton} from './WalletUsageDetails';
import {useState} from 'react';
import {useTouchPhone} from '../lib/phone-workspace';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {queryOptions,useQuery,useQueries,type UseQueryResult} from '@tanstack/react-query';
import {fetchJSON,type CodexEngineBalance as Balance} from '../lib/api';
import {TableFrame} from './table/DataTable';
import {AnalysisButton} from './RequestInsights';
import {CollectionStatus,WalletEstimate} from './ProviderDiagnostics';
import {useCollectionStatus,type CollectionSnapshot} from './use-collection-status';
import './CodexAccountInsights.css';

const errors:Record<string,string>={missing_key:'未配置 API Key',unauthorized:'API Key 无效或没有余额查询权限',unsupported:'该 Provider 未声明余额接口',invalid_response:'余额接口响应无法识别',timeout:'余额查询超时',network:'余额服务连接失败',too_large:'余额接口响应过大',auth_unknown:'认证方式尚未确认'};
export const balanceError=(error:string)=>errors[error]||'余额暂不可用';
export const formatWalletBalance=(amount:number|undefined|null,_currency:string|undefined)=>amount==null?'未提供':`${amount.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})}`;
export function WalletValue({amount,currency,stale,metric}:{amount?:number|null;currency?:string;stale?:boolean;metric:'balance'|'amount'}){
 if(amount==null)return '未提供';
 return <span>{metricText(formatWalletBalance(amount,currency), metricColor(metric,amount))}{stale?' · 已过期':''}</span>;
}
export function ProviderUrl({value}:{value?:string}){
 try{const url=new URL(value||'');if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return <>未提供</>;return <a className="ci-provider-url" href={url.href} target="_blank" rel="noopener noreferrer" title={value}>{value}</a>;}catch{return <>未提供</>;}
}
export function engineBalanceOptions(id: string) {
  return queryOptions({
    queryKey: ['codex-engine-balance', id],
    queryFn: () => fetchJSON<Balance>('/codex/environments/' + encodeURIComponent(id) + '/balance'),
    retry: false,
    staleTime: 30_000,
    refetchInterval: 30_000,
  });
}

export function useEngineBalance(id: string, enabled = true) {
  return useQuery({...engineBalanceOptions(id), enabled});
}

type WalletReading = Omit<Balance, 'auth_mode'> & {stale?: boolean};

function staleWallet(data?: WalletReading) {
 return data?.status === 'stale' || data?.stale === true;
}

type WalletQuery = Pick<UseQueryResult<WalletReading>, 'data'|'isError'|'isPending'>;
function walletReadStatus(query: WalletQuery) {
 const data = query.data;
 if (query.isPending) return '读取中…';
 if (query.isError) return '读取失败';
 if (staleWallet(data)) return data?.error ? '上次成功值 · ' + balanceError(data.error) : '上次成功值 · 已过期';
 if (data?.status === 'available') return '读取成功';
 return data?.error ? balanceError(data.error) : '暂不可用';
}

const windowLabels = {'5h':'5 小时','1d':'1 天','7d':'7 天'};
function walletRateLimits(data?: WalletReading) {
 if(!data?.rateLimits?.length)return;
 return data.rateLimits.map(({window,remaining,limit},i) =>
  <span key={window}>{i>0 && ' · '}{windowLabels[window]} <WalletValue metric="balance" amount={remaining} currency={data.currency}/> / <span>{formatWalletBalance(limit,data.currency)}</span></span>);
}

function walletAmountText(data?: Balance) {
 return data?.status === 'available' ? '未提供' : data?.error ? balanceError(data.error) : '暂不可用';
}

function walletCallStatus(data?: WalletReading) {
 if (data?.status !== 'available' || staleWallet(data)) return '未验证';
 switch (data.upstreamStatus) {
  case 'expired': return 'Key 已过期';
  case 'quota_exhausted': return 'Key 额度已耗尽';
  case 'disabled': return 'Key 已停用';
 }
 if (data.valid === false) return '上游标记无效';
 if (data.expiresAt && Date.parse(data.expiresAt) <= Date.now()) return 'Key 已过期';
 const exhausted = data.rateLimits?.find(limit => limit.remaining === 0 &&
  (!limit.resetAt || Date.parse(limit.resetAt) > Date.now()));
 if (exhausted) return windowLabels[exhausted.window] + '额度已用尽';
 return '未验证';
}

type WalletField = [string,React.ReactNode,string?];
function walletEstimate(usage:UseQueryResult<CollectionSnapshot>,live=false):WalletField{
  const pricing=usage.isError?undefined:usage.data?.usage.api_pricing;
  const value=pricing?<WalletEstimate pricing={pricing} initialized={usage.data?.usage.initialized} live={live}/>
    :usage.isPending?'读取中…':'未提供';
  return ['今日预估费用',value];
}
export function walletFields(query:WalletQuery,liveUsage?:UseQueryResult<CollectionSnapshot>):WalletField[]{
  const data=query.isError?undefined:query.data;
  const limits=walletRateLimits(data);
  const fields:WalletField[]=[['用量查询',walletReadStatus(query)],['调用状态',walletCallStatus(data)]];
  if(liveUsage)fields.unshift(walletEstimate(liveUsage,true));
  if(limits)fields.push(['滚动额度（剩余 / 上限）',limits]);
  return fields;
}

function walletPriority(query: UseQueryResult<Balance>) {
  const fresh = query.data?.status === 'available' && !query.isError;
  if (query.data?.amount != null) return fresh ? 4 : 3;
  return fresh ? 2 : query.isPending ? 1 : 0;
}

export function preferredWallet(a: UseQueryResult<Balance>, b: UseQueryResult<Balance>) {
  const difference = walletPriority(b) - walletPriority(a);
  if (difference) return difference > 0 ? b : a;
  const checkedAt = (data?: Balance) => Date.parse(data?.checkedAt ?? '') || 0;
  return checkedAt(b.data) > checkedAt(a.data) ? b : a;
}
export function BalanceSummary({id,phone}:{id:string;phone?:boolean}){
 const balance=useEngineBalance(id),data=balance.data;
 if(phone){
   if(balance.isPending) return <>正在查询余额…</>;
   if(balance.isError) return <>余额读取失败</>;
   if(data?.amount==null) return <>{data?.error==='unsupported'?'不支持余额查询':walletAmountText(data)}</>;
   return <span>余额 {metricText(formatWalletBalance(data.amount,data.currency), metricColor('balance',data.amount))}{data.status==='stale'?' · 已过期':''}</span>;
 }
 return <span>{metricText(balance.isPending?'读取中…':balance.isError?'读取失败':data?.amount!==undefined?`${formatWalletBalance(data.amount,data.currency)}${data.status==='stale'?' · 已过期':''}`:walletAmountText(data), balance.isError?undefined:metricColor('balance',data?.amount))}</span>;
}
type Provider = {id: string; name: string; upstream_name?: string; key_name?: string};

function balanceTime(data?: Balance) {
  return data?.checkedAt ? formatDisplayTimestamp(data.checkedAt) : '未提供';
}

export function WalletOverview({fields,minWidth}:{fields:[string,React.ReactNode,string?][];minWidth:number}) {
  const label='Provider 钱包与实际扣费';
  const phone=useTouchPhone();
  const numeric = (key:string) => ['钱包余额','今日实际扣费','今日预估费用'].includes(key) || undefined;
  const shown = fields.filter(([key,value]) => !numeric(key) || value !== '未提供');
  if(phone) return <dl aria-label={label} className="ci-wallet-list">
    {shown.map(([key,value,title])=><div key={key}><dt>{key}</dt><dd title={title}>{value}</dd></div>)}
  </dl>;
  return <TableFrame label={label} className="ci-table-scroll" tableClassName="ci-table" style={{minWidth: Math.max(620,minWidth - (fields.length-shown.length)*130)}}
    header={shown.map(([key])=><th scope="col" key={key} data-number={numeric(key)}>{key}</th>)}>
    <tr>{shown.map(([key,value,title])=><td key={key} data-number={numeric(key)} data-balance={key==='钱包余额'||undefined} title={title}>{value}</td>)}</tr>
  </TableFrame>;
}

export function CodexEngineBalancePage({id, name}: Provider) {
  const query = useEngineBalance(id);
  const data = query.data;
  const usage=useCollectionStatus('codex',id);
  return <div className="codex-insights">
    <section className="ci-api-overview">
      <p className="ci-observation">
        <span>当前上游余额 <WalletValue metric="balance" amount={data?.amount} currency={data?.currency}/></span>
        <span>{query.isPending ? '读取中…' : query.isError ? '读取失败'
          : data?.status === 'stale' ? '上次成功数据 · 已过期'
          : data?.status === 'available' ? '已更新' : '暂不可用'}</span>
      </p>
      <section className="ci-section">
        <WalletOverview minWidth={850} fields={[
          ['Provider',<WalletUsageButton name={name} data={data}/>],
          ['URL',<ProviderUrl value={data?.origin}/>],
          ['今日实际扣费',data?.todayActualCost==null ? '未提供' : <WalletValue metric="amount" amount={data.todayActualCost} currency={data.currency}/>],
          ...walletFields(query),
          ['读取时间',balanceTime(data)],
        ]}/>
      </section>
    </section>
    <div className="ci-toolbar">
      <AnalysisButton scope="platform" account={id} name={name}/>
      <CollectionStatus usage={usage} apiMode/>
    </div>
  </div>;
}

export function CodexEngineBalanceGroupPage({group, provider, members}: {
  group: string; provider: Provider; members: Provider[];
}) {
  const snapshots = useQueries({queries: members.map(member => engineBalanceOptions(member.id))});
  const [selected, setSelected] = useState('');
  const multiple = members.length > 1;
  const index = multiple ? members.findIndex(member => member.id === selected) : -1;
  const key = members[index];
  const wallet = key ? snapshots[index] : snapshots.reduce(preferredWallet);
  const unassigned = multiple && !snapshots.some(query => query.data?.accountName);
  const perKey = !key && unassigned;
  const data = wallet.data;
  const displayName = provider.name;
  const memberName = (member: Provider) => member.key_name || member.name;
  const readings=snapshots.map(walletReadStatus);
  const succeeded=snapshots.filter(q=>!q.isError && q.data?.status==='available' && !staleWallet(q.data)).length;
  const title=displayName+'\n'+readings.map((value,i)=>memberName(members[i])+' · '+value).join('\n');
  let fields=walletFields(wallet);
  if(!key && members.length>1){
    const calls=snapshots.map(q=>walletCallStatus(q.isError?undefined:q.data));
    fields=[
      ['用量查询',succeeded===members.length?'全部读取成功':succeeded+'/'+members.length+' 读取成功',title],
      ['调用状态',[...new Set(calls)].join(' · '),calls.map((v,i)=>members[i].name+' · '+v).join('\n')]];
    const limits=snapshots.flatMap((q,i)=>{
      const text=q.isError?undefined:walletRateLimits(q.data);
      return text?[<span key={members[i].id}>{members[i].name} · {text}</span>]:[];
    });
    if(limits.length)fields.push(['滚动额度（剩余 / 上限）',limits.map((entry,i)=><span key={entry.key}>{i>0 && '；'}{entry}</span>)]);
  }
  const selector = multiple ? <div className="ci-wallet-picker"><select className="ci-wallet-key" aria-label="按 Key 查看用量"
    value={key?.id ?? ''} title={key?.name ?? title} onChange={event => setSelected(event.target.value)}>
    <option value="">{unassigned ? '按上游汇总' : '按账号汇总'} · {members.length} 个 Key</option>
    {members.map((item, i) => <option key={item.id} value={item.id}>{memberName(item)} · {readings[i]}</option>)}
  </select>
    {key && <WalletUsageButton name={memberName(key)} data={data} compact/>}
  </div> : <WalletUsageButton name={displayName} data={data}/>;
  const usage=useCollectionStatus(key?'codex':'codex-group',key?.id??group);
  const grouped=multiple&&!key;
  return <div className="codex-insights">
    <section className="ci-section ci-api-overview">
      <WalletOverview minWidth={960} fields={[
        [multiple ? '统计范围' : 'Provider',selector,title],
        ['URL',<ProviderUrl value={data?.origin ?? snapshots.find(query => query.data?.origin)?.data?.origin}/>],
        ['钱包余额',(perKey ? '按 Key 查看' : data?.amount == null ? (wallet.isPending ? '读取中…' : walletAmountText(data)) : <WalletValue metric="balance" amount={data.amount} currency={data.currency} stale={wallet.isError || data.status === 'stale'}/>)],
        ['今日实际扣费',perKey ? '未提供' : multiple && !key ? '按 Key 查看' : data?.todayActualCost==null ? '未提供' : <WalletValue metric="amount" amount={data.todayActualCost} currency={data.currency}/>],
        walletEstimate(usage),
        ...fields,
        ['读取时间',balanceTime(data)],
      ]}/>
    </section>
    <div className="ci-toolbar">
      {grouped
        ? <AnalysisButton scope="platform" accounts={members.map(member=>member.id)} name={data?.accountName||provider.upstream_name||'上游汇总'}/>
        : <AnalysisButton scope="platform" account={key?.id??provider.id} name={key?memberName(key):displayName}/>}
      <CollectionStatus usage={usage} apiMode/>
    </div>
  </div>;
}
