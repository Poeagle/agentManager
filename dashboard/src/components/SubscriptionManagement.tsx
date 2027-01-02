import {AnalysisButton} from './RequestInsights';
import {CollectionStatus} from './ProviderDiagnostics';
import {useCollectionStatus,type CollectionSnapshot,type UsageRebuild} from './use-collection-status';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {useState} from 'react';
import {useMutation,useQuery,useQueryClient,type UseQueryResult} from '@tanstack/react-query';
import {RefreshCw} from 'lucide-react';
import {fetchJSON} from '../lib/api';
import './CodexAccountInsights.css';
import {TableFrame} from './table/DataTable';
import {codexAccountStatusOptions,type AccountStatus} from './codex-account-status';

type ResetResult={
 outcome:'reset'|'alreadyRedeemed'|'nothingToReset'|'noCredit'|'unknown';
 refreshed:boolean;
 status:AccountStatus;
};
const resetMessages:Record<ResetResult['outcome'],string>={
 reset:'额度已重置。',
 alreadyRedeemed:'已确认这次重置成功。',
 nothingToReset:'当前额度无需重置，重置卡未使用。',
 noCredit:'此账号没有可用的重置卡。',
 unknown:'尚未确认重置结果。可使用同一请求继续核对。',
};

function resetRequestId() {
 // LAN HTTP supports getRandomValues even when randomUUID is unavailable.
 const bytes=crypto.getRandomValues(new Uint8Array(16));
 bytes[6]=(bytes[6]&15)|64;
 bytes[8]=(bytes[8]&63)|128;
 const hex=Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');
 return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}

const time=(value:number|null)=>value===null?'未提供':formatDisplayTimestamp(value*1000);

export function SubscriptionManagement({id,name,quotaQuery,supportsResetCards=true}:{
 id:string;name:string;quotaQuery?:Pick<UseQueryResult,'isFetching'|'refetch'>;supportsResetCards?:boolean;
}){
 const [expanded,setExpanded]=useState(false);
 const base='/codex/environments/'+encodeURIComponent(id);
 const usage=useCollectionStatus('codex',id);
 const client=useQueryClient();
 const rebuild=useMutation({
  mutationFn:()=>fetchJSON<{rebuild:UsageRebuild}>(base+'/insights/rebuild?background=true',{method:'POST'}),
  onSuccess:async ({rebuild})=>{
    const key=['codex-insights',id,'collection'];
    await client.cancelQueries({queryKey:key});
    client.setQueryData<CollectionSnapshot>(key,current=>current&&{...current,rebuild});
    void client.invalidateQueries({queryKey:['codex-insights',id]});
  },
 });
 const rebuildState=usage.data?.rebuild;
 const options=codexAccountStatusOptions(id);
 const resetKey=options.queryKey;

 const resets=useQuery({...options,enabled:supportsResetCards});
 const redemption=useMutation({
  mutationFn:({email,requestId}:{email:string;requestId:string;storageKey:string})=>fetchJSON<ResetResult>(base+'/reset-credits/redeem',{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify({expected_email:email,request_id:requestId}),
  }),
  retry:false,
  onSuccess:async(result,{storageKey})=>{
   if(result.outcome!=='unknown')sessionStorage.removeItem(storageKey);
   await client.cancelQueries({queryKey:resetKey,exact:true});
   client.setQueryData(resetKey,result.status);
   void client.invalidateQueries({
    predicate:({queryKey})=>queryKey[0]==='agent-weekly-quota'&&(
     queryKey[1]==='codex'&&(queryKey[2]===id||queryKey[2]==='global')||queryKey[2]==='codex'
    ),
   });
  },
 });
 const cards=resets.data?.resets;
 const accountEmail=resets.data?.account.email;
 const attemptStorageKey='codex-reset-attempt:'+id+':'+accountEmail?.toLowerCase();
 const pendingAttempt=accountEmail?sessionStorage.getItem(attemptStorageKey):null;
 const resetMessage=redemption.data
  ? resetMessages[redemption.data.outcome]+(redemption.data.refreshed?' 额度与卡片已更新。':' 暂未取得最新额度，页面将继续读取后台状态。')
  : null;
 const redeem=()=>{
  if(!accountEmail||redemption.isPending)return;
  if(!pendingAttempt&&!window.confirm(`为 ${accountEmail} 重置 Codex 额度？成功后将使用 1 张重置卡。`))return;
  const requestId=pendingAttempt??resetRequestId();
  sessionStorage.setItem(attemptStorageKey,requestId);
  redemption.mutate({email:accountEmail,requestId,storageKey:attemptStorageKey});
 };
 const refresh=()=>{
  void usage.refetch();
  if(supportsResetCards)void resets.refetch();
  void quotaQuery?.refetch();
 };
 return <div className="codex-insights">
   <div className="ci-toolbar" role="region" aria-label="账号额度与用量">
    <AnalysisButton scope="platform" account={id} name={name}/>
    {supportsResetCards&&<button type="button" className="ci-button" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>重置卡{cards?` (${cards.availableCount})`:''}</button>}
    <button type="button" className="ci-button" title="重新读取后台缓存，不触发采集" onClick={refresh} disabled={usage.isFetching||resets.isFetching||quotaQuery?.isFetching}><RefreshCw size={14}/>刷新缓存</button>
      <button type="button" className="ci-button" disabled={usage.isPending||usage.data?.usage.report_pending||rebuild.isPending||rebuildState?.state==='running'}
        onClick={()=>rebuild.mutate()}>重建用量</button>
      {(rebuild.isPending||rebuildState)&&<span role="status">{rebuild.isPending?'正在提交重建…':
        rebuildState?.state==='running'?'正在重建用量…':
        rebuildState?.state==='failed'?rebuildState.error:'用量重建完成'}</span>}
      {rebuild.error&&<span role="alert">{rebuild.error.message}</span>}
    <CollectionStatus usage={usage}/>
   </div>
   {resets.data?.error&&<p className="ci-notice" role="status">{resets.data.error}</p>}
   {supportsResetCards&&expanded&&<section aria-label="重置卡" className="ci-section">
    <div className="ci-toolbar ci-reset-actions">
     <h4>重置卡：{resets.isPending?'读取中…':cards?`${cards.availableCount} 张`:'未提供'}</h4>
     <button type="button" className="ci-button" onClick={redeem} disabled={redemption.isPending||!accountEmail||(!pendingAttempt&&!cards?.availableCount)}>
      {redemption.isPending?'重置并更新额度中…':pendingAttempt?'核对重置结果':'重置额度'}
     </button>
    </div>
    {redemption.isError&&<p className="ci-notice" role="alert">{redemption.error.message || '无法确认重置结果。可使用同一请求继续核对。'}</p>}
    {resetMessage&&<p className="ci-notice" role="status">{resetMessage}</p>}
    {resets.isError&&<p className="ci-notice" role="alert">重置卡读取失败，请刷新重试。</p>}
    {cards?.credits===null&&<p className="ci-muted">服务仅返回数量，未提供到期明细。</p>}
    {cards?.credits?.length===0&&cards.availableCount===0&&<p className="ci-no-cards">暂无重置卡</p>}
    {!!cards?.credits?.length&&<TableFrame label="重置卡列表" className="ci-table-scroll" tableClassName="ci-table" header={<><th>卡片</th><th>状态</th><th>发放时间</th><th>到期时间</th></>}>{cards.credits.map((c,i)=><tr key={i}><td>重置卡 {i+1}</td><td><span className="ci-tag">{c.status==='available'?'可用':c.status||'未提供'}</span></td><td>{time(c.grantedAt)}</td><td>{time(c.expiresAt)}</td></tr>)}</TableFrame>}
    {cards?.credits&&cards.credits.length<cards.availableCount&&<p className="ci-muted">服务未返回全部卡片明细。</p>}
   </section>}
 </div>;
}
