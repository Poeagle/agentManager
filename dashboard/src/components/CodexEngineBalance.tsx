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
    staleTime: 300_000,
    refetchInterval: 300_000,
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
export function BalanceSummary({id}:{id:string}){
 const balance=useEngineBalance(id),data=balance.data;
 return <span>{balance.isPending?'读取中…':balance.isError?'读取失败':data?.amount!==undefined?`${formatWalletBalance(data.amount,data.currency)}${data.status==='stale'?' · 已过期':''}`:errors[data?.error||'']||'暂不可用'}</span>;
}
function ApiTokenHistory({id}:{id:string}){
 const query=useQuery({queryKey:['codex-insights',id],queryFn:()=>fetchJSON<{usage:{initialized?:boolean;partial:boolean;error?:string|null;rows:Array<{date:string;project_name:string;cwd:string;tokens:Record<string,number|null>}>}}>('/codex/environments/'+encodeURIComponent(id)+'/insights'),retry:false,staleTime:300000});
 if(query.isPending)return <p>正在读取历史 Token…</p>;
 if(query.isError)return <p role="status">历史 Token 读取失败。</p>;
 const rows=query.data?.usage.rows||[];
 return <section className="ci-section" aria-label="历史 Token"><h4>历史 Token</h4>{query.data?.usage.partial&&<p className="ci-notice">{query.data.usage.error||'历史统计可能不完整。'}</p>}{rows.length?<TableFrame label="API 历史 Token" className="ci-table-scroll" tableClassName="ci-table" style={{minWidth:1000}} header={<><th>日期</th><th>项目</th><th>工作目录</th><th>输入 Token</th><th>输出 Token</th><th>总 Token</th></>}>{rows.map((row,i)=><tr key={`${row.date}-${row.cwd}-${i}`}><td>{row.date}</td><td>{row.project_name}</td><td title={row.cwd} style={{maxWidth:280,overflow:'hidden',textOverflow:'ellipsis'}}>{row.cwd}</td>{['input_tokens','output_tokens','total_tokens'].map(field=><td key={field}>{row.tokens[field]?.toLocaleString()??'未提供'}</td>)}</tr>)}</TableFrame>:<p>尚无历史 Token 数据。</p>}</section>;
}
type Provider = {id: string; name: string};

function balanceTime(data?: Balance) {
  return data?.checkedAt ? new Date(data.checkedAt).toLocaleString() : '未提供';
}

export function CodexEngineBalancePage({id, name}: Provider) {
  const query = useEngineBalance(id);
  const data = query.data;
  return <div className="codex-insights">
    <p className="ci-observation">
      <span>当前上游余额 <strong>{formatWalletBalance(data?.amount, data?.currency)}</strong></span>
      <span>{query.isPending ? '读取中…' : query.isError ? '读取失败'
        : data?.status === 'stale' ? '上次成功数据 · 已过期'
        : data?.status === 'available' ? '已更新' : '暂不可用'}</span>
    </p>
    <section className="ci-section">
      <TableFrame label="Provider 钱包与实际扣费" className="ci-table-scroll" tableClassName="ci-table"
        style={{minWidth: 850}} header={<><th>Provider</th><th>URL</th><th>今日实际扣费</th><th>Key 状态</th><th>读取时间</th></>}>
        <tr>
          <td>{name}</td><td><ProviderUrl value={data?.origin} /></td>
          <td>{formatWalletBalance(data?.todayActualCost, data?.currency)}</td>
          <td>{data?.error ? balanceError(data.error) : data?.status === 'available' ? '有效' : '未确认'}</td>
          <td>{balanceTime(data)}</td>
        </tr>
      </TableFrame>
    </section>
    <ApiTokenHistory id={id} />
    <p className="ci-footnote">余额与实际扣费来自上游。历史 Token 来自本地会话记录。</p>
  </div>;
}

export function CodexEngineBalanceGroupPage({group, provider, members, allowance}: {
  group: string; provider: Provider; members: Provider[]; allowance?: string;
}) {
  const snapshots = useQueries({queries: members.map(member => engineBalanceOptions(member.id))});
  const wallet = snapshots.reduce(preferredWallet);
  const data = wallet.data;
  const valid = snapshots.filter(query => walletPriority(query) === 3).length;
  const details = snapshots.map((query, index) => {
    const status = query.isPending ? '读取中…' : query.isError ? '读取失败'
      : query.data?.error ? balanceError(query.data.error) : query.data?.status === 'available' ? '有效' : '未确认';
    return `${members[index].name} · ${status}`;
  }).join('\n');
  const overview = (estimate:React.ReactNode) => <section className="ci-section ci-api-overview">
    <TableFrame label="Provider 钱包与实际扣费" className="ci-table-scroll" tableClassName="ci-table"
      style={{minWidth: 960}} header={<><th>Provider</th><th>URL</th><th>Provider 数量</th><th>{allowance === undefined ? '钱包余额' : '每周剩余'}</th><th>今日实际扣费</th><th>今日预估费用</th><th>Key 状态</th><th>读取时间</th></>}>
      <tr>
        <td>{members.map(member => member.name).join('、')}</td>
        <td><ProviderUrl value={data?.origin ?? snapshots.find(query => query.data?.origin)?.data?.origin} /></td>
        <td>{members.length}</td>
        <td>{allowance ?? (data?.amount == null ? (wallet.isPending ? '读取中…' : '暂不可用') : formatWalletBalance(data.amount, data.currency)
          + (data?.amount != null && (wallet.isError || data.status === 'stale') ? ' · 已过期' : ''))}</td>
        <td>{formatWalletBalance(data?.todayActualCost, data?.currency)}</td>
        <td>{estimate}</td>
        <td title={details}>{valid === members.length ? '有效' : `${valid}/${members.length} 有效`}</td>
        <td>{balanceTime(data)}</td>
      </tr>
    </TableFrame>
  </section>;
  return <CodexAccountInsights id={provider.id} name={provider.name} groupId={group} apiOverview={overview} />;
}
