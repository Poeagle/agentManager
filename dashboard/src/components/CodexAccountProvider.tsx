import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import {quotaColor} from '../lib/quota-color';
import {useCodexAccountQuota} from './codex-account-status';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {CodexAccountConfigFiles} from './CodexAccountConfigFiles';
import {useCallback,useRef,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {CheckCircle2,Edit3,Loader2,RefreshCw,ShieldCheck,Trash2,UserRound} from 'lucide-react';
import {api,type AgentProviderState,type CodexAccountDetails,type CodexEnvironment} from '../lib/api';
import {CodexAccountProviderEditor} from './CodexAccountProviderEditor';
import {ProviderDeleteDialog} from './ProviderDeleteDialog';
import {useEngineBalance,balanceError,walletFields} from './CodexEngineBalance';
import {ModelCatalogTable} from './ModelCatalogTable';

function useAccountDetails(id:string,enabled=true) {
  const refresh=useRef<string|null>(null);
  const query=useQuery({queryKey:['codex-account-details',id],queryFn:()=>{
    const force=refresh.current===id;
    refresh.current=null;
    return force?api.codexEnvironments.details(id,true):api.codexEnvironments.details(id);
  },enabled,retry:false,staleTime:10000});
  return {...query,refresh:()=>{refresh.current=id;return query.refetch();}};
}

export function CodexAccountModelExpansion({id,enabled}:{id:string;enabled:boolean}) {
  const query=useAccountDetails(id,enabled);
  const details=query.data?.details;
  const window=Number(details?.settings.model_context_window);
  const configuredWindow=Number.isSafeInteger(window)&&window>0?window:undefined;
  const rows=(details?.models??[]).map(model=>({
    model:model.model,
    name:model.name,
    metadata:model,
    context:configuredWindow??model.context_window,
    images:model.input_modalities?.length?model.input_modalities.includes('image'):null,
  }));
  return <div className="provider-model-expansion">
    <ModelCatalogTable rows={rows} loading={query.isLoading} error={enabled?query.error?.message:undefined}
      onRetry={()=>void query.refresh()} emptyMessage={enabled?'Codex 未返回可用模型':'Provider 已停用'}
      renderContext={configuredWindow?()=> <span title="Codex 配置窗口。会话的有效窗口以运行时上报为准。">{configuredWindow.toLocaleString()}（配置）</span>:undefined}/>
  </div>;
}

export function CodexAccountProvider({environment,readOnly=false,onDirtyChange,onNativeEdit,nativeInfo}: {
  environment:CodexEnvironment;readOnly?:boolean;onDirtyChange?:(dirty:boolean)=>void;onNativeEdit?:()=>void;nativeInfo?:AgentProviderState;
}) {
  const client=useQueryClient();
  const [editing,setEditing]=useState(false);
  const [dirty,setDirty]=useState(false);
  const [deleting,setDeleting]=useState(false);
  const query=useAccountDetails(environment.id,!editing);
  const fallback:CodexAccountDetails|undefined=nativeInfo?{id:'native',checked_at:'',executable:null,version:null,home:nativeInfo.codexHome||null,engine:{state:nativeInfo.status==='ready'?'connected':nativeInfo.status==='unavailable'?'disconnected':'unknown',pid:nativeInfo.pid??null},authentication:{status:nativeInfo.authentication.status==='authenticated'?'authenticated':nativeInfo.authentication.status==='missing'?'unauthenticated':'unknown',type:null,email:null,plan:null},config:{path:null,exists:false,notice:null},settings:{model:nativeInfo.defaultModel},models:nativeInfo.models.map(model=>({model}))}:undefined;
  const details=query.data?.details||fallback;
  const native=environment.kind==='native';
  const apiMode=details?.authentication.type==='apiKey'||environment.auth_mode==='api'||nativeInfo?.authentication.mode==='api';
  const balance=useEngineBalance(environment.id,apiMode&&!readOnly&&environment.enabled);
  const quota=useCodexAccountQuota(environment.id,environment.enabled&&!editing&&!apiMode);
  const changed=useCallback((value:boolean)=>{setDirty(value);onDirtyChange?.(value);},[onDirtyChange]);
  function cancelEdit(){if(dirty&&!window.confirm('放弃未保存的账号配置修改吗？'))return;changed(false);setEditing(false);}
  async function remove(){await api.codexEnvironments.remove(environment.id);await client.invalidateQueries({queryKey:['codex-environment-management']});}
  if(editing)return <CodexAccountProviderEditor environment={environment} readOnly={readOnly} onDirtyChange={changed} onCancel={cancelEdit} onSaved={()=>{changed(false);setEditing(false);void query.refresh();}}/>;
  return <section className="agent-management-provider-detail codex-account-editor" aria-label={apiMode?'Codex API Provider':'Codex 账号 Provider'}>
    <header className="codex-account-heading"><div className="codex-account-heading-icon"><UserRound size={21}/></div><div className="codex-account-heading-copy"><span className="agent-management-eyebrow">{apiMode?'CODEX API':environment.auth_mode==='account'||details?.authentication.type==='chatgpt'?'CODEX 登录账号':'CODEX 认证方式待检测'}</span><h3>{environment.name}</h3><p>{native?'本机托管':'指定系统用户'} · 查看 {details?.system_user||environment.connection?.username||'当前'} 用户的实际 Codex 环境。</p></div><span className={`agent-management-pill ${environment.enabled?'ready':''}`}>{environment.enabled?'已启用':'已停用'}</span></header>
    <div className="codex-account-detail-actions"><span><ShieldCheck size={13}/>管理员默认拥有全部权限</span><div><button type="button" className="agent-management-button" onClick={()=>void query.refresh()} disabled={query.isFetching}><RefreshCw size={13} className={query.isFetching?'animate-spin':''}/>刷新详情</button>{!readOnly&&<button type="button" className="agent-management-button agent-management-button-primary" onClick={()=>onNativeEdit?onNativeEdit():setEditing(true)}><Edit3 size={13}/>编辑配置</button>}</div></div>
    {query.isPending&&!details?<div className="codex-account-detail-loading" role="status"><Loader2 size={18} className="animate-spin"/>正在读取该系统用户的 Codex 详情…</div>:query.isError?<div className="codex-account-card" role="alert"><strong>配置已保存，当前无法读取账号详情</strong><p className="agent-management-error">{query.error instanceof Error?query.error.message:'读取失败，请检查连接配置'}</p><p className="codex-account-description">可先编辑配置修正连接，再重新预检或刷新详情。</p></div>:null}
    {details&&<div className="codex-account-detail-sections">
      {apiMode?<section className="codex-account-card"><h4><CheckCircle2 size={15}/>API 与运行状态</h4><dl className="codex-account-detail-grid"><div><dt>认证方式</dt><dd>API Key</dd></div><div><dt>接口地址</dt><dd>{details.settings.base_url||'未提供'}</dd></div>{!readOnly&&environment.enabled&&walletFields(balance).map(([key,value])=><div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}<div><dt>当前余额</dt><dd>{metricText(readOnly?'仅管理员可查看':balance.data?.amount!==undefined?`${balance.data.currency||''} ${balance.data.amount.toFixed(2)}${balance.data.status==='stale'?' · 已过期':''}`:'暂不可用', readOnly?undefined:metricColor('balance',balance.data?.amount))}</dd></div><div><dt>今日实际扣费</dt><dd>{metricText(balance.data?.todayActualCost!=null?`${balance.data.currency||''} ${balance.data.todayActualCost.toFixed(2)}`:'未提供', metricColor('amount',balance.data?.todayActualCost))}</dd></div><div><dt>钱包模式</dt><dd>{balance.data?.mode||'未提供'}</dd></div><div><dt>读取时间</dt><dd>{balance.data?.checkedAt?formatDisplayTimestamp(balance.data.checkedAt):'未提供'} · 每 30 秒更新</dd></div><div><dt>订阅额度</dt><dd>此认证方式不提供订阅额度</dd></div></dl>{balance.data?.error&&<p role="status">{balanceError(balance.data.error)}</p>}</section>:<section className="codex-account-card"><h4><CheckCircle2 size={15}/>账号与运行状态</h4><dl className="codex-account-detail-grid"><div><dt>登录状态</dt><dd>{details.authentication.status==='authenticated'?'已登录':details.authentication.status==='unauthenticated'?'未登录':'未提供'}</dd></div><div><dt>账号身份</dt><dd>{details.authentication.email||'该接入未提供邮箱'}</dd></div><div><dt>登录方式 / 套餐</dt><dd>{[details.authentication.type,details.authentication.plan].filter(Boolean).join(' · ')||'未提供'}</dd></div><div><dt>Codex 引擎</dt><dd>{details.engine.state==='connected'?'已连接':details.engine.state==='disconnected'?'未连接':'未知'}{details.engine.pid?` · PID ${details.engine.pid}`:''}</dd></div><div><dt>周额度剩余</dt><dd>{!environment.enabled?'已停用':quota.isPending?'读取中…':quota.data?.quota?<span className="codex-account-quota"><progress aria-label="周额度剩余" max={100} value={quota.data.quota.remainingPercent}/><span>{metricText(quota.data.quota.remainingPercent, quotaColor(quota.data.quota.remainingPercent))}%</span></span>:quota.data?.reason==='not_applicable'?'此登录方式未提供':'暂不可用'}</dd></div><div><dt>额度重置时间</dt><dd>{quota.data?.quota?.resetsAt?formatDisplayTimestamp(quota.data.quota.resetsAt*1000):'未知'}</dd></div><div><dt>执行用户</dt><dd>{details.system_user||environment.connection?.username||'未提供'}</dd></div><div><dt>Codex 版本</dt><dd>{details.version||'未提供'}</dd></div></dl></section> }
      <section className="codex-account-card"><h4>Codex 配置</h4><dl className="codex-account-detail-grid"><div className="codex-account-wide"><dt>实际可执行文件</dt><dd><code>{details.executable||environment.connection?.codexCommand}</code></dd></div><div className="codex-account-wide"><dt>实际 CODEX_HOME</dt><dd><code>{details.home||'未提供'}</code></dd></div><div><dt>默认模型</dt><dd>{details.settings.model||'使用 Codex 默认值'}</dd></div><div><dt>模型 Provider</dt><dd>{details.settings.model_provider||'使用 Codex 默认值'}</dd></div><div><dt>默认推理强度</dt><dd>{details.settings.model_reasoning_effort||'使用 Codex 默认值'}</dd></div><div><dt>执行确认策略</dt><dd>{details.settings.approval_policy||'未提供'}</dd></div><div><dt>沙箱模式</dt><dd>{details.settings.sandbox_mode||'未提供'}</dd></div><div><dt>本机连接</dt><dd>{native?'本机直接运行':`127.0.0.1:${environment.connection?.port} · ${environment.connection?.authMethod==='password'?'SSH 密码':'SSH 密钥 / Agent'}`}</dd></div>{details.config.exists&&<div className="codex-account-wide"><dt>配置来源</dt><dd><code>{details.config.path}</code></dd></div>}</dl>{details.config.notice&&<p className="agent-management-hint">{details.config.notice}</p>}</section>
      <p className="codex-account-description">最近读取：{details.checked_at?formatDisplayTimestamp(details.checked_at):'未提供'}</p>
    </div>}
    <div className="codex-account-detail-sections"><CodexAccountConfigFiles environmentId={environment.id} readOnly={readOnly} onDirtyChange={changed}/></div>
    {!readOnly&&!native&&<footer className="codex-account-footer"><span className="codex-account-description">删除前会检查所有用户的占用 agent。</span><button type="button" className="agent-management-button agent-management-button-danger" aria-label="删除账号 Provider" onClick={()=>setDeleting(true)}><Trash2 size={14}/>删除 Provider</button></footer>}
    {deleting&&<ProviderDeleteDialog environmentId={environment.id} name={environment.name} message="删除此账号 Provider 的平台配置，目标用户的 Codex 登录和会话历史会保留。" onDelete={remove} onCancel={()=>setDeleting(false)}/>}
  </section>;
}
