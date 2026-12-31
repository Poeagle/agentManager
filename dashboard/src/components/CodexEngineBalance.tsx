import {WalletUsageButton} from './WalletUsageDetails';
import {useState} from 'react';
import {useTouchPhone} from '../lib/phone-workspace';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {queryOptions,useQuery,useQueries,type UseQueryResult} from '@tanstack/react-query';
import {fetchJSON,type CodexEngineBalance as Balance} from '../lib/api';
import {TableFrame} from './table/DataTable';
import {CodexAccountInsights} from './CodexAccountInsights';
import './CodexAccountInsights.css';

const errors:Record<string,string>={missing_key:'未配置 API Key',unauthorized:'API Key 无效或没有余额查询权限',unsupported:'该 Provider 未声明余额接口',invalid_response:'余额接口响应无法识别',timeout:'余额查询超时',network:'余额服务连接失败',too_large:'余额接口响应过大',auth_unknown:'认证方式尚未确认'};
export const balanceError=(error:string)=>errors[error]||'余额暂不可用';
export const formatWalletBalance=(amount:number|undefined|null,currency:string|undefined)=>amount==null?'未提供':`${currency&&currency!=='USD'&&currency!=='CNY'?`${currency} `:''}${amount.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})}`;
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

function walletPriority(query: UseQueryResult<Balance>) {
  if (query.data?.amount == null) return query.isPending ? 1 : 0;
  return query.data.status === 'available' && !query.isError ? 3 : 2;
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
   if(data?.amount==null) return <>{data?.error==='unsupported'?'不支持余额查询':balanceError(data?.error??'')}</>;
   const unit=data.currency==='USD'?'$':data.currency==='CNY'?'¥':'';
   return <>余额 {unit}{formatWalletBalance(data.amount,data.currency)}{data.status==='stale'?' · 已过期':''}</>;
 }
 return <span>{balance.isPending?'读取中…':balance.isError?'读取失败':data?.amount!==undefined?`${formatWalletBalance(data.amount,data.currency)}${data.status==='stale'?' · 已过期':''}`:errors[data?.error||'']||'暂不可用'}</span>;
}
type Provider = {id: string; name: string};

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
  const overview=()=> <section className="ci-api-overview">
    <p className="ci-observation">
      <span>当前上游余额 <strong>{formatWalletBalance(data?.amount, data?.currency)}</strong></span>
      <span>{query.isPending ? '读取中…' : query.isError ? '读取失败'
        : data?.status === 'stale' ? '上次成功数据 · 已过期'
        : data?.status === 'available' ? '已更新' : '暂不可用'}</span>
    </p>
    <section className="ci-section">
      <WalletOverview minWidth={850} fields={[
        ['Provider',<WalletUsageButton name={name} data={data}/>],
        ['URL',<ProviderUrl value={data?.origin}/>],
        ['今日实际扣费',formatWalletBalance(data?.todayActualCost,data?.currency)],
        ['Key 状态',data?.error ? balanceError(data.error) : data?.status === 'available' ? '有效' : '未确认'],
        ['读取时间',balanceTime(data)],
      ]}/>
    </section>
  </section>;
  return <CodexAccountInsights id={id} name={name} apiOverview={overview}/>;
}

export function CodexEngineBalanceGroupPage({group, provider, members, allowance}: {
  group: string; provider: Provider; members: Provider[]; allowance?: string;
}) {
  const snapshots = useQueries({queries: members.map(member => engineBalanceOptions(member.id))});
  const [selected, setSelected] = useState('');
  const multiple = members.length > 1 && allowance === undefined;
  const index = multiple ? members.findIndex(member => member.id === selected) : -1;
  const key = members[index];
  const wallet = key ? snapshots[index] : snapshots.reduce(preferredWallet);
  const unassigned = multiple && !snapshots.some(query => query.data?.accountName);
  const perKey = !key && unassigned;
  const data = wallet.data;
  const valid = snapshots.filter(query => !query.isError && query.data?.status === 'available' && query.data.valid !== false).length;
  const details = snapshots.map((query, index) => {
    const status = query.isPending ? '读取中…' : query.isError ? '读取失败'
      : query.data?.error ? balanceError(query.data.error) : query.data?.valid === false ? '无效'
      : query.data?.status === 'available' ? '有效' : '未确认';
    return {name:members[index].name, status};
  });
  const title = details.map(item => item.name + ' · ' + item.status).join('\n');
  const selector = multiple ? <div className="ci-wallet-picker"><select className="ci-wallet-key" aria-label="按 Key 查看用量"
    value={key?.id ?? ''} title={key?.name ?? title} onChange={event => setSelected(event.target.value)}>
    <option value="">{unassigned ? '按上游汇总' : '按账号汇总'} · {members.length} 个 Key</option>
    {members.map((item, i) => <option key={item.id} value={item.id}>{item.name} · {details[i].status}</option>)}
  </select>
    {key && <WalletUsageButton name={key.name} data={data} compact/>}
  </div> : allowance !== undefined ? members[0].name : <WalletUsageButton name={members[0].name} data={data}/>;
  const overview = (estimate:React.ReactNode) => <section className="ci-section ci-api-overview">
    <WalletOverview minWidth={960} fields={[
      [multiple ? '统计范围' : 'Provider',selector,title],
      ['URL',<ProviderUrl value={data?.origin ?? snapshots.find(query => query.data?.origin)?.data?.origin}/>],
      [allowance === undefined ? '钱包余额' : '每周剩余',allowance ?? (perKey ? '按 Key 查看' : data?.amount == null ? (wallet.isPending ? '读取中…' : '暂不可用') : formatWalletBalance(data.amount,data.currency)
        + (wallet.isError || data.status === 'stale' ? ' · 已过期' : ''))],
      ['今日实际扣费',perKey ? '未提供' : multiple && !key ? '按 Key 查看' : formatWalletBalance(data?.todayActualCost,data?.currency)],
      ['今日预估费用',estimate],
      ['Key 状态',key ? details[index].status : valid === members.length ? '有效' : `${valid}/${members.length} 有效`,title],
      ['读取时间',balanceTime(data)],
    ]}/>
  </section>;
  return <CodexAccountInsights key={key?.id ?? group} id={key?.id ?? provider.id} name={key?.name ?? provider.name} groupId={key ? undefined : group} apiOverview={overview} />;
}
