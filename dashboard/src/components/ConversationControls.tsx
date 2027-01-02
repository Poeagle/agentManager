import { AnalysisButton } from './RequestInsights';
import {costReadings,metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import {useDailyAgentUsage} from '../lib/use-daily-user-usage';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {Fragment} from 'react';
import {createPortal} from 'react-dom';
import {ConversationEnvironmentSelector} from './ConversationEnvironmentSelector';
import {ConversationAccountSelector, ConversationEngineSelector} from './ConversationEngineSelector';
import {environmentSelector,type AgentFeature} from '../lib/agents';
import {useEffect,useId,useLayoutEffect,useRef,useState,type KeyboardEvent} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {ChevronDown,Info,RefreshCw,Minimize2,Plus,Loader2,Zap,Layers3} from 'lucide-react';
import {api,type ConversationControlsData,type ConversationUsageUpdate} from '../lib/api';
import {Dialog} from './Dialog';
import {ConversationDetailsPanel} from './ConversationDetailsPanel';
import {ConversationContextUsage} from './ConversationContextUsage';
import {quotaColor} from '../lib/quota-color';
import {contextUsedPercent,currentUsageUpdate,coverageReason,intervalCoverageText,recordedCachePercent,totalInputTokens,uncachedInputTokens,type SessionMetadata} from '../lib/session-metadata';
import {ConversationCacheHistory,ConversationUsageHistory} from './ConversationUsageHistory';
import {estimatedCostColor,formatConversationCost} from './estimated-token-cost';

const effortNames:Record<string,string>={default:'默认',none:'无',minimal:'最低',low:'低',medium:'中',high:'高',xhigh:'更高',max:'最高',ultra:'极高'};
const compact=(value:number)=>new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1}).format(value);
const choiceKey=(value:{provider?:string;model:string})=>value.provider?JSON.stringify([value.provider,value.model]):value.model;
const cacheRateFromCounters=(input:number|null|undefined,cache:number|null|undefined)=>
  input!=null&&cache!=null&&input>0&&cache>=0&&cache<=input?100*cache/input:null;
const tokenMetricDescriptions:Record<string,string>={Total:'会话累计 Token，包含重复上下文',总输入:'累计输入 Token，含缓存。上游未返回缓存明细',Input:'累计未缓存输入 Token',Cache:'累计命中缓存的输入 Token',Reasoning:'累计推理 Token，包含在输出中',Output:'累计输出 Token，包含推理 Token'};
type DailyScope={userId:string;nativeId:string};

function AgentToday({sessionId,userId,nativeId}:DailyScope & {sessionId:string}) {
  const {usage,empty}=useDailyAgentUsage(userId,sessionId,nativeId);
  const costs=usage?.costs?.length?usage.costs:usage?.cost?[usage.cost]:[];
  const tokens=empty?0:usage?.tokens?.total_tokens;
  const requests=empty?0:usage?.requests;
  const estimate=empty?metricText('0.00',metricColor('amount',0)):costReadings(costs,!!usage?.complete);
  const partial=usage&&(!usage.complete||costs.some(cost=>!cost.complete||cost.amount==null));
  return <AnalysisButton agent={sessionId} key={sessionId} scope="tab" className="ri-inline session-chat-estimated-cost conversation-tab-usage" label="当前 agent 今日用量"
    title={['北京时间今日 00:00 起，该 agent 各次会话的已记录用量，不含独立子 agent',
      tokens!=null?`${tokens.toLocaleString()} tokens`:undefined,requests!=null?`${requests.toLocaleString()} 次请求`:undefined,
      partial?'* 部分用量或费率缺失':undefined].filter(Boolean).join(' · ')}>
    agent 今日 {estimate??(tokens!=null?metricText(compact(tokens)+' tokens'+(partial?'*':''),metricColor('tokens',tokens)):'—')}
  </AnalysisButton>;
}

export function ConversationControls({sessionId,active,dailyScope,phone=false,accountTarget=null,onSavingChange,busy=false,replacing=false,compacting=false,onCompact,onBrief,beforeBusyAction,blocked=false,briefDisabled=false,onNewConversation,toolbarTarget,metadata,turnUsage}:{turnUsage?:ConversationControlsData['usage'];dailyScope?:DailyScope;phone?:boolean;accountTarget?:HTMLElement|null;onSavingChange?:(saving:boolean)=>void;toolbarTarget?:HTMLElement|null;sessionId:string;active:boolean;busy?:boolean;replacing?:boolean;compacting?:boolean;onCompact?:(expectedNativeId?:string)=>Promise<void>;onBrief?:(expectedNativeId?:string)=>Promise<void>|void;beforeBusyAction?:()=>Promise<string>;blocked?:boolean;briefDisabled?:boolean;onNewConversation?:(preference?:import('../lib/api').AgentModelPreference)=>Promise<unknown>;metadata?:SessionMetadata|null}) {
  const queryClient=useQueryClient(),[expanded,setExpanded]=useState(false),[saving,setSaving]=useState(false),[applied,setApplied]=useState(false),[error,setError]=useState('');
  const [operation,setOperation]=useState<'compact'|'brief'|'new'|null>(null),[notice,setNotice]=useState('');
  const [transferring,setTransferring]=useState(false);
  const [contextOpen,setContextOpen]=useState(false);
  const tooltipId=useId(),tooltipRef=useRef<HTMLDivElement>(null),[modelInfo,setModelInfo]=useState<{left:number;top?:number;bottom?:number}|null>(null);
  const tooltipDismissed=useRef(false);
  function showModelInfo(node:HTMLElement){if(tooltipDismissed.current)return;const rect=node.getBoundingClientRect(),left=Math.max(8,Math.min(rect.left,window.innerWidth-328));setModelInfo(rect.top>230?{left,bottom:window.innerHeight-rect.top+8}:{left,top:rect.bottom+8});}
  const [environmentRequest,setEnvironmentRequest]=useState<{provider:string;model:string;effort:string}>();
  const operationLock=useRef(false);
    const forceRefresh=useRef(false);
  const tabUsageQuery=useQuery({queryKey:['tab-usage',sessionId],queryFn:({signal})=>api.agent.tabUsage(sessionId,signal),enabled:active&&!phone,retry:false});
  const query=useQuery({queryKey:['conversation-controls',sessionId],queryFn:()=>{const force=forceRefresh.current;forceRefresh.current=false;return api.agent.controls(sessionId,force);},enabled:active,refetchInterval:active?300000:false,staleTime:300000,refetchOnWindowFocus:false,retry:false});
  const selector=environmentSelector(query.data?.agent);
  const environments=useQuery({queryKey:['session-environments',sessionId],queryFn:()=>api.sessionEnvironments.forSession(sessionId),enabled:active&&!phone&&!!selector,retry:false,staleTime:30000});
  // Cache-only subscription: usage events never trigger a model/catalog/quota request.
  const liveUsage=useQuery<ConversationUsageUpdate|null>({queryKey:['conversation-usage',sessionId],queryFn:async()=>null,enabled:false});
  const refresh=()=>{forceRefresh.current=true;void query.refetch();};
  useEffect(()=>{if(!active)setExpanded(false);},[active]);
  async function perform(action:'compact'|'brief'|'new') {
    if(operationLock.current||transferring)return;
    operationLock.current=true;setOperation(action);setError('');setNotice('');
    let started = false;
    try {
      const binding = action !== 'new' && busy ? await beforeBusyAction?.() : undefined;
      started = true;
      if (action === 'new') {
        // Live settings belong to the source session. Only an explicit recovery
        // choice may override them, never a cached toolbar snapshot.
        await onNewConversation?.(data?.supports_fresh_model ? data.pending ?? undefined : undefined);
      } else if (action === 'brief') {
        await onBrief?.(binding);
      } else {
        if (onCompact) await onCompact(binding);
        else await (binding ? api.sessions.compactConversation(sessionId, binding) : api.sessions.compactConversation(sessionId));
      }
    }
    catch(failure){if(!started||action!=='compact'||!onCompact)setError(failure instanceof Error?failure.message:'操作失败，请重试');}
    finally{operationLock.current=false;setOperation(null);}
  }
  const baseline=query.data,update=currentUsageUpdate(baseline?.native_id,query,liveUsage);
  useEffect(()=>{setContextOpen(false);},[sessionId,baseline?.native_id,baseline?.agent?.capabilities.contextBreakdown,active]);
  const data=baseline&&update
    ?{...baseline,usage:update.usage,usage_observed_at:update.observed_at}:baseline;
  const selected=data?.pending||{model:data?.model||'',effort:data?.effort||'',provider:data?.provider||undefined};
  const modelLabel=(m:ConversationControlsData['models'][number])=>{
    if(!m.provider||m.provider===data?.provider)return m.name;
    const other=environments.data?.environments.find(e=>e.provider===m.provider);
    return other?.name&&other.id!==environments.data?.current?`${other.name} · ${m.name}`:m.name;
  };
  const model=data?.models.find(m=>m.model===selected.model&&(!m.provider||!selected.provider||m.provider===selected.provider)),usage=data?.usage??turnUsage;
  const pending=!!turnUsage&&!data?.usage;
  const summary=!pending&&metadata&&metadata.native_id===data?.native_id?metadata:null;
  const cumulative=summary?summary.totals?.tokens:usage?.total;
  const cost=summary?.totals?.cost;
  const receiptCost=!summary && costReadings(usage?.costs);
  const tabUsage=tabUsageQuery.data?.usage;
  const tabEstimate=tabUsage&&costReadings(tabUsage.costs,tabUsage.complete);
  const tabTokens=tabUsage?.total_tokens;
  const tabUsageLabel=<>
    {active&&dailyScope&&<AgentToday sessionId={sessionId} {...dailyScope}/>}
    {tabUsage&&<span className="session-chat-estimated-cost conversation-tab-usage" aria-label="agent 累计用量"
      title={['包含 agent 历次会话及所有子 Agent 的记录',tabTokens!=null?`${tabTokens.toLocaleString()} tokens`:undefined,
        !tabUsage.complete?'* 部分用量或费率缺失':undefined].filter(Boolean).join(' · ')}>
      agent 累计 {tabEstimate??(tabTokens!=null?metricText(compact(tabTokens)+' tokens'+(tabUsage.complete?'':'*'),metricColor('tokens',tabTokens)):'—')}
    </span>}
  </>;
  const metricDescription=(name:string)=>pending&&name==='Total'?'本轮累计 Token，包含重复上下文':tokenMetricDescriptions[name];
  const countersConsistent=!summary?.reasons.includes('counter_mismatch');
  const combinedInput=countersConsistent&&cumulative?.cached_input_tokens==null&&!!totalInputTokens(cumulative);
  const tokenMetrics=cumulative?([['Total',cumulative.total_tokens],combinedInput?['总输入',totalInputTokens(cumulative)]:['Input',countersConsistent?uncachedInputTokens(cumulative):null],['Cache',cumulative.cached_input_tokens],['Reasoning',cumulative.reasoning_output_tokens],['Output',cumulative.output_tokens]] as Array<[string,number|null|undefined]>).filter((entry):entry is [string,number]=>entry[1]!=null):[];
  const recordedRate=countersConsistent?recordedCachePercent(cumulative):null;
  const usageRate=cacheRateFromCounters(cumulative?.input_tokens,cumulative?.cached_input_tokens);
  const cacheRate=summary?(recordedRate===null?null:Number(recordedRate.toFixed(1))):usageRate===null?null:Number(usageRate.toFixed(1));
  const cacheColor=cacheRate===null?'var(--text-muted)':metricColor('cacheRate',cacheRate);
  const context=contextUsedPercent(usage);
  const canInspect=data?.agent?.capabilities.contextBreakdown===true;
  const occupancy=context!==null&&<><i aria-hidden="true" style={{background:`conic-gradient(var(--accent) ${context}%, var(--border) 0)`}}/><span>Context {compact(usage!.window!)} | {metricText(context, metricColor('quota',context))}%</span></>;
  const currentEnvironment=environments.data?.environments.find(e=>e.id===environments.data?.current);
  const modelEnvironment=(!model?.provider||model.provider===data?.provider)?currentEnvironment:environments.data?.environments.find(e=>e.provider===model?.provider);
  const referenceCredits=modelEnvironment?.auth_mode==='account'?model?.reference_credits:null;
  const apiPricing=model?.api_pricing;
  const providerMultiplier=apiPricing?.provider_multiplier;
  const activeWindow=usage?.window_source!=='catalog'&&model?.model===data?.model&&(!model?.provider||model.provider===data?.provider)?usage?.window:null;
  const modelContext=activeWindow||model?.context_window;
  const windowLabel=activeWindow?'当前可用上下文':modelContext&&modelContext===model?.official_context_window?'官方上下文':'上下文长度';
  useLayoutEffect(()=>{const node=tooltipRef.current;if(!node||!modelInfo)return;const rect=node.getBoundingClientRect();if(rect.bottom>window.innerHeight-8){node.style.bottom='auto';node.style.top=`${Math.max(8,window.innerHeight-8-rect.height)}px`;}if(rect.top<8){node.style.bottom='auto';node.style.top='8px';}},[modelInfo,model,activeWindow]);
  const fastTier=model?.service_tiers?.find(tier=>tier.name.trim().toLowerCase()==='fast');
  const fastEnabled=!!fastTier&&(data?.pending?.service_tier??data?.service_tier??model?.default_service_tier)===fastTier.id;
  const limits=selector&&data?.agent?.capabilities.quota&&currentEnvironment?.auth_mode!=='account'?[]:data?.limits||[];
  const shortLimit=limits.find(limit=>limit.minutes>0&&limit.minutes<6*24*60);
  const canEdit=(feature:AgentFeature)=>data?.can_edit_features?.[feature]??data?.can_edit??false;
  const compactReason=compacting?'上下文正在压缩中，请等待完成':!data?.can_edit?'此会话尚未接入实时控制，暂时无法压缩':busy?'停止当前执行后压缩':saving?'正在保存设置':operation?'正在处理会话操作':'压缩当前会话上下文，保留对话记录';
  const busyBlocked = blocked || busy && !beforeBusyAction;
  const operating = saving || !!operation || transferring;
  async function save(value:import('../lib/api').AgentModelPreference|null) {
    if(operating)return;onSavingChange?.(true);setSaving(true);setApplied(false);setError('');
    try {const result=await api.agent.setControls(sessionId,value);queryClient.setQueryData<ConversationControlsData>(['conversation-controls',sessionId],previous=>previous?{...previous,pending:result.pending,pending_status:result.pending_status,...!result.pending&&result.model?{model:result.model,effort:result.effort||null,...result.service_tier!==undefined?{service_tier:result.service_tier}:{}}:{}}:previous);setApplied(!!value&&!result.pending);}
    catch(failure){setError(failure instanceof Error?failure.message:'设置失败，请重试');}
    finally{setSaving(false);onSavingChange?.(false);}
  }
  useEffect(()=>{if(!applied)return;const timer=setTimeout(()=>setApplied(false),4000);return()=>clearTimeout(timer);},[applied]);
  function chooseModel(key:string) {
    const next = data?.models.find(item => choiceKey(item) === key);
    if (!next) return;
    const preference = {
      model: next.model, ...(next.provider ? {provider:next.provider} : {}),
      effort: next.efforts.some(e => e.value === selected.effort) ? selected.effort : next.defaultEffort,
    };
    if (next.provider && data?.provider && next.provider !== data.provider) {
      if (selector && !phone) setEnvironmentRequest({...preference, provider:next.provider});
      else setError('请先选择目标模型服务。');
    } else void save(preference);
  }
  const chooseEffort = (effort:string) => void save({
    model:selected.model, ...(model?.provider ? {provider:model.provider} : {}), effort,
  });
  const toggleFast = () => {
    if (fastTier) void save({ model:selected.model, effort:selected.effort,
      ...(model?.provider ? {provider:model.provider} : {}), service_tier:fastEnabled ? 'default' : fastTier.id });
  };
  const accountChoice=data?.account_target && data.agent && data.native_id && (!phone || accountTarget)
    ? <ConversationAccountSelector key={'account-'+data.native_id} sessionId={sessionId} nativeId={data.native_id}
        agent={data.agent} phoneTarget={phone ? accountTarget??undefined : undefined}
        source={{...data.account_target,name:data.account_target.name || data.provider || '当前账号',model:data.model,effort:data.effort}}
        disabled={busy||blocked||operating||compacting||briefDisabled||replacing||!!data.pending}
        onWorking={working=>{setTransferring(working);onSavingChange?.(working)}} onNotice={setNotice}/>
    : null;
  if (phone) {
    const inToolbar = (element: React.ReactNode) => toolbarTarget ? createPortal(element, toolbarTarget) : element;
    if (!data) return query.isError
      ? inToolbar(<button className="phone-settings-retry" type="button" onClick={refresh}>重试加载模型</button>) : null;
    const disabled = operating || blocked || compacting;
    // Change accounts explicitly before selecting a model from another provider.
    const choices = data.models.filter(item => !item.provider || !data.provider || item.provider === data.provider);
    const showModel = data.agent?.capabilities.model !== false && canEdit('model') && choices.length > 0;
    const showEffort = data.agent?.capabilities.effort !== false && canEdit('effort') && !!model?.efforts.length;
    const showFast = data.agent?.capabilities.serviceTier && canEdit('serviceTier') && fastTier;
    const showTools = showModel || showEffort || showFast;
    const tools = <div className="phone-model-tools" role="group" aria-label="模型设置" aria-busy={saving}>
      {showModel && <label className="phone-model-choice">
        <span>{model?.name || selected.model || '模型'}</span>
        <select aria-label="选择模型" disabled={disabled} value={model ? choiceKey(model) : selected.model}
          onChange={event => chooseModel(event.target.value)}>
          {!model && <option value={selected.model}>{selected.model || '选择模型'}</option>}
          {choices.map(item => <option key={choiceKey(item)} value={choiceKey(item)}>{item.name}</option>)}
        </select>
      </label>}
      {showFast && <button type="button" aria-label={fastEnabled?'关闭 Fast 模式':'开启 Fast 模式'}
        aria-pressed={fastEnabled} disabled={disabled} onClick={toggleFast}>
        Fast
      </button>}
      {showEffort && <label>
        <span>{effortNames[selected.effort] || selected.effort || '强度'}</span>
        <select aria-label="选择推理强度" disabled={disabled} value={selected.effort}
          onChange={event => chooseEffort(event.target.value)}>
          {!model.efforts.some(e=>e.value===selected.effort) && <option value={selected.effort}>{selected.effort || '默认'}</option>}
          {model.efforts.map(e=><option key={e.value} value={e.value}>{effortNames[e.value] || e.value || '默认'}</option>)}
        </select>
      </label>}
    </div>;
    return <>
      {showTools && inToolbar(tools)}
      {accountChoice}
      {accountTarget && selector && data.agent && <ConversationEnvironmentSelector
        phoneTarget={accountTarget} agent={data.agent} sessionId={sessionId} active={active}
        busy={busy || disabled || !!data.pending} nativeId={data.native_id}
        currentModel={data.model} currentEffort={data.effort}
        onWorkingChange={working => { setTransferring(working); onSavingChange?.(working); }}
      />}
      {notice && <div className="phone-model-notice" role="status">{notice}<button type="button" onClick={()=>setNotice('')}>关闭</button></div>}
      {(error || data.pending) && <div className="phone-model-notice" role={error ? 'alert' : 'status'}>
        {error || (data.pending_status === 'submitted' ? '等待模型确认' : '恢复或重载时生效')}
        <button type="button" disabled={disabled} onClick={()=>error ? setError('') : void save(null)}>{error?'关闭':'取消'}</button>
      </div>}
    </>;
  }
  const toolbar=data?<div className="conversation-controls conversation-toolbar" aria-label="会话操作">
        {onNewConversation && data.agent && data.engine_targets?.length && data.native_id ? <ConversationEngineSelector
          key={data.native_id} agent={data.agent} targets={data.engine_targets} sessionId={sessionId} nativeId={data.native_id}
          disabled={busy||blocked||operating||compacting||briefDisabled||replacing} onWorking={setTransferring} onNotice={setNotice}/> : null}
        {accountChoice}
        {selector&&data.agent&&<ConversationEnvironmentSelector agent={data.agent} sessionId={sessionId} active={active} busy={busyBlocked||compacting||saving||!!operation} beforeTransfer={busy?beforeBusyAction:undefined} onWorkingChange={setTransferring} nativeId={data.native_id} currentModel={data.model} currentEffort={data.effort} requested={environmentRequest} onRequestHandled={()=>setEnvironmentRequest(undefined)}/>}
        <label className="conversation-control-select conversation-control-model" onMouseEnter={event=>showModelInfo(event.currentTarget)} onMouseLeave={()=>setModelInfo(null)} onFocus={event=>showModelInfo(event.currentTarget)} onBlur={()=>{tooltipDismissed.current=false;setModelInfo(null);}} onPointerDown={()=>{tooltipDismissed.current=true;setModelInfo(null);}} onKeyDown={event=>{if(['Enter',' ','ArrowDown','ArrowUp','Escape'].includes(event.key)){tooltipDismissed.current=true;setModelInfo(null);}}}><span>模型</span><select aria-label="选择模型" aria-describedby={modelInfo&&model?tooltipId:undefined} value={model?choiceKey(model):selected.model} disabled={!data.can_edit||operating} title={model?`${modelLabel(model)}${model.description?` · ${model.description}`:''}`:(!data.can_edit?'此会话暂不可切换模型':undefined)} onChange={event=>chooseModel(event.target.value)}>
          {!model&&<option value={model?choiceKey(model):selected.model}>{selected.model||'未提供'}</option>}{data.models.map(m=><option key={choiceKey(m)} value={choiceKey(m)}>{modelLabel(m)}</option>)}
        </select><ChevronDown size={12}/></label>
        {data.agent?.capabilities.effort !== false && !!model?.efforts.length && <label className="conversation-control-select"><span>强度</span><select aria-label="选择推理强度" value={selected.effort} disabled={!canEdit('effort')||!model||operating} onChange={event=>chooseEffort(event.target.value)}>
          {!model?.efforts.some(e=>e.value===selected.effort)&&<option value={selected.effort}>{selected.effort||'未提供'}</option>}{model?.efforts.map(e=><option key={e.value} value={e.value}>{effortNames[e.value]||e.value}（{e.value}）</option>)}
        </select><ChevronDown size={12}/></label>}
        {data.agent?.capabilities.serviceTier&&<button type="button" aria-label={fastEnabled?'关闭 Fast 模式':'开启 Fast 模式'} aria-pressed={fastEnabled} disabled={!canEdit('serviceTier')||!fastTier||operating} title={!fastTier?'当前模型目录未提供 Fast 档位':`Fast ${fastEnabled?'已开启，点击恢复默认档位':'已关闭，点击开启'}；对后续模型请求生效`} style={{color:fastEnabled?'var(--accent)':undefined}} onClick={toggleFast}><Zap size={12}/>{fastEnabled?'Fast 开':'Fast 关'}</button>}
        {data.pending&&<span className="conversation-control-pending">{data.pending_status==='submitted'?'已提交，等待原生模型确认':'恢复或重载时应用'} {data.pending_status!=='submitted'&&<button type="button" disabled={saving} onClick={()=>void save(data.pending)}>应用</button>}<button type="button" disabled={saving} onClick={()=>void save(null)}>取消</button></span>}
        {applied&&!data.pending&&<span className="conversation-control-pending" role="status">已应用</span>}
        {canEdit('compact')&&<button type="button" disabled={busyBlocked||compacting||operating} title={compactReason} aria-label={compacting||operation==='compact'?'压缩中…':undefined} onClick={()=>void perform('compact')}>{compacting||operation==='compact'?<Loader2 size={12} className="animate-spin motion-reduce:animate-none"/>:<Minimize2 size={12}/>}压缩</button>}
        {onBrief&&<button type="button" disabled={!canEdit('newConversation')||busyBlocked||compacting||operating||briefDisabled} title={busy?"停止当前执行后整理对话并发送到新会话":"整理已有对话并在新会话中发送"} onClick={()=>void perform('brief')}>{operation==='brief'?<Loader2 size={12} className="animate-spin motion-reduce:animate-none"/>:<Layers3 size={12}/>}简要压缩</button>}
        {onNewConversation&&<button type="button" disabled={!canEdit('newConversation')||replacing||operating} title="停止当前任务并新开会话，旧会话在后台归档" onClick={()=>void perform('new')}>{operation==='new'?<Loader2 size={12} className="animate-spin motion-reduce:animate-none"/>:<Plus size={12}/>}新开</button>}
  </div>:null;
  return <div className="conversation-controls-wrap">
    <div className="conversation-controls" aria-label="Model and session status">
      {data?<>
        {toolbarTarget?createPortal(toolbar,toolbarTarget):toolbar}
        <div className="conversation-status-metrics">
          {data.native_id&&cacheRate!==null&&<span className="conversation-control-cache" aria-label={`Cache hit rate ${cacheRate}%`} title={pending?'本轮缓存命中量占输入量的比例':'Cumulative cached input tokens divided by cumulative input tokens'}><i aria-hidden="true" style={{background:`conic-gradient(${cacheColor} ${cacheRate}%, var(--border) 0)`}}/>Cache <strong style={{font:'inherit'}}>{metricText(cacheRate, cacheColor)}%</strong></span>}
          {data.native_id&&pending&&context===null&&usage?.window!=null&&usage.window>0&&<span className="conversation-control-context" title="等待最近一次请求的用量回执">Context {compact(usage.window)} | —</span>}
          {data.native_id&&context!==null&&(canInspect
            ? <button type="button" className="conversation-control-context" aria-label="View context token details" aria-haspopup="dialog" title={`Context window: ${usage?.window?.toLocaleString()} tokens; latest request: ${usage?.last.total_tokens?.toLocaleString()} tokens (${context}% used). Click for details.`} onClick={()=>setContextOpen(true)}>{occupancy}</button>
            : <span className="conversation-control-context">{occupancy}</span>)}
          {shortLimit&&<span title={shortLimit.resets_at?`Resets: ${formatDisplayTimestamp(shortLimit.resets_at*1000)}`:undefined}>{shortLimit.minutes%60===0?`${shortLimit.minutes/60}h`:`${shortLimit.minutes}m`} remaining {metricText(Math.round(100-shortLimit.used_percent), quotaColor(Math.round(100-shortLimit.used_percent)))}%</span>}
          <span className="conversation-control-environment" aria-label="Session information">
            {tokenMetrics.length>0&&<span aria-label={pending?'本轮 Token 用量':'Cumulative token usage'}>{pending?'本轮 Tokens':'Tokens'} {tokenMetrics.map(([name,value],index)=><Fragment key={name}>{index>0&&'｜'}<span title={`${metricDescription(name)}（${value.toLocaleString()}）`}>{name}</span></Fragment>)} : {tokenMetrics.map(([name,value],index)=><Fragment key={name}>{index>0&&'｜'}<span title={`${metricDescription(name)}（${value.toLocaleString()}）`}>{metricText(compact(value),metricColor(name==='Reasoning'||name==='Output'?'output':'tokens',value))}</span></Fragment>)}</span>}
            {cost?.amount!=null&&<span className="session-chat-estimated-cost conversation-total-credits" title={`${cost.unit==='credits'?'USD 等值参考金额，不代表实际账单。 ':''}按原生请求的模型和速度估算${cost.rate_date?` · 费率 ${cost.rate_date}`:''}${cost.complete?'':' · * 费率或用量覆盖不完整'}`}>Est. {metricText(formatConversationCost(cost), estimatedCostColor(cost.amount,cost.unit))}</span>}
            {receiptCost&&<span className="session-chat-estimated-cost conversation-total-credits" title={pending?'本轮已收到的请求估算，未计入已结算用量':'当前原生会话已结算的请求估算，不含历史会话和子 agent。* 表示仅部分计价'}>{pending?'本轮预估':'本会话预估'} {receiptCost}</span>}
            {tabUsageLabel}
            {summary&&summary.status!=='complete'&&<span title={summary.reasons.map(reason=>coverageReason[reason]).join('、')||undefined}>{intervalCoverageText(summary.status,summary.reasons)}</span>}
          </span>
          {(error||notice)&&<span className="conversation-control-message" role={error?'alert':'status'} title={error?error:notice}>{error?error:notice}</span>}
        </div>
        <button className="conversation-control-details" type="button" aria-label="Details" title="会话详情" onClick={()=>setExpanded(true)}><Info size={13}/><span>Details</span></button>
        <button type="button" aria-label="Refresh session status" title="Usage updates live; other details refresh every 5 minutes" disabled={query.isFetching} onClick={refresh}><RefreshCw size={13} className={query.isFetching?'animate-spin':''}/><span>Refresh</span></button>
      </>:<>{tabUsageLabel}<span>{query.isPending?'Loading session…':'Session status unavailable'}</span>{query.isError&&<button type="button" onClick={refresh}><RefreshCw size={13}/>Retry</button>}</>}
    </div>
    {modelInfo&&model&&createPortal(<div ref={tooltipRef} id={tooltipId} role="tooltip" className="conversation-model-tooltip" style={{left:modelInfo.left,top:modelInfo.top,bottom:modelInfo.bottom}}>
      <strong>{modelLabel(model)}</strong>
      <dl>
        <dt>发布时间</dt><dd>{model.release_date||'未提供'}</dd>
        <dt>{apiPricing?.reference_only&&!referenceCredits?'官方 API 参考价':'计费标准'}</dt><dd><ModelPricing pricing={apiPricing} credits={referenceCredits}/></dd>
        {model.provider_pricing&&<><dt>第三方 API 费率</dt><dd><ModelPricing pricing={model.provider_pricing}/></dd></>}
        {apiPricing?.reference_only&&!referenceCredits&&<><dt>服务商倍率</dt><dd>{modelMultiplierLabel(model)}</dd></>}
        {model.provider_billing?.source==='sub2api'&&model.provider_billing.peakEnabled&&<><dt>峰时倍率</dt><dd>{model.provider_billing.peakMultiplier}× · {model.provider_billing.peakStart}–{model.provider_billing.peakEnd} {model.provider_billing.timeZone}</dd></>}
        {providerMultiplier!=null&&<><dt>折算单价</dt><dd><ModelPricing pricing={apiPricing} multiplier={providerMultiplier}/></dd></>}
        <dt>{windowLabel}</dt><dd>{modelContext!=null?`${modelContext.toLocaleString()} tokens`:'未提供'}</dd>
        {model.context_window!=null&&model.context_window!==modelContext&&model.context_window!==model.official_context_window&&<><dt>模型目录窗口</dt><dd>{model.context_window.toLocaleString()} tokens</dd></>}
        {model.official_context_window!=null&&model.official_context_window!==modelContext&&<><dt>官方上下文</dt><dd>{model.official_context_window.toLocaleString()} tokens</dd></>}
        {model.max_output_tokens!=null&&<><dt>最大输出</dt><dd>{model.max_output_tokens.toLocaleString()} tokens</dd></>}
        {model.description&&<><dt>模型说明</dt><dd>{model.description}</dd></>}
        <dt>输入类型</dt><dd>{model.input_modalities?.length?model.input_modalities.join('、'):'未提供'}</dd>
        <dt>推理强度</dt><dd>{model.efforts.length?model.efforts.map(e=>e.value||'默认').join('、'):'未提供'}</dd>
        {!!model.service_tiers?.length&&<><dt>服务档位</dt><dd>{model.service_tiers.map(t=>t.name).join('、')}</dd></>}
      </dl>
    </div>,document.body)}
    {expanded&&data&&<ControlDetails key={JSON.stringify([sessionId,data.native_id])} sessionId={sessionId} metadata={summary} billingMode={currentEnvironment?.auth_mode} data={{...data,state:data.loaded?(busy||compacting?'active':'idle'):data.state}} onClose={()=>setExpanded(false)} onRefresh={refresh} refreshing={query.isFetching}/>}
    {canInspect&&contextOpen&&active&&data?.native_id&&<ConversationContextUsage key={`${sessionId}:${data.native_id}`} sessionId={sessionId} nativeId={data.native_id} usage={usage??null} observedAt={data.usage_observed_at} model={data.model} onClose={()=>setContextOpen(false)}/>}
  </div>;
}

const allDetailTabs = [
  {id:'overview',label:'概览'},
  {id:'cache',label:'缓存异常'},
  {id:'usage',label:'会话详情'},
] as const;

function ControlDetails({sessionId,metadata,billingMode,data,onClose,onRefresh,refreshing}:{sessionId:string;metadata:SessionMetadata|null;billingMode?:'api'|'account'|'grok'|'gemini'|null;data:ConversationControlsData;onClose:()=>void;onRefresh:()=>void;refreshing:boolean}) {
  const [selectedTab,setTab]=useState<(typeof allDetailTabs)[number]['id']>('overview');
  const id=useId();
  const initialTab=useRef<HTMLButtonElement>(null);
  const queryClient=useQueryClient();
  const supported=!!data.agent?.capabilities.statistics;
  const detailTabs=supported ? allDetailTabs : [allDetailTabs[0]];
  const tab=supported ? selectedTab : 'overview';
  const query=useQuery({
    queryKey:['conversation-metadata-details',sessionId,data.native_id],
    queryFn:({signal})=>api.agent.conversationMetadata(sessionId,{},signal),
    enabled:supported,retry:false,
  });
  const result=query.data?.metadata;
  const details=result?.summary.native_id===data.native_id&&(!metadata?.generation||metadata.generation===result.summary.generation)?result:null;
  const summary=details&&(!metadata||details.summary.revision>metadata.revision)?details.summary:metadata;
  useEffect(()=>{
    if(!metadata||!result||metadata.revision<=result.summary.revision)return;
    const timer=setTimeout(()=>void query.refetch(),500);
    return()=>clearTimeout(timer);
  },[metadata?.revision,result?.summary.revision,query.refetch]);
  const state=data.state==='active'?'执行中':data.state==='idle'?'等待输入':data.state==='notLoaded'?'未接入实时控制':data.state;
  const loading=supported&&query.isFetching&&!details;
  const error=query.isError&&!details?'无法读取会话统计':undefined;
  const retry=()=>void query.refetch();
  const pages = {
    overview: <ConversationDetailsPanel usage={data.usage} model={data.model} state={state} statusTitle={data.warning} metadata={summary} billingMode={billingMode}/>,
    cache: <ConversationCacheHistory key={details?.summary.generation??data.native_id} sessionId={sessionId}
      details={details} loading={loading} error={error} onRetry={retry}/>,
    usage: <ConversationUsageHistory sessionId={sessionId} nativeId={data.native_id} cost={summary?.totals?.cost} billingMode={billingMode}
      generation={summary?.generation} revision={summary?.revision}
      active={tab==='usage'} supported={supported}/>,
  };
  function navigateTabs(event:KeyboardEvent<HTMLDivElement>) {
    const current=detailTabs.findIndex(option=>option.id===tab);
    const next=event.key==='Home'?0:event.key==='End'?detailTabs.length-1
      :event.key==='ArrowRight'?(current+1)%detailTabs.length
      :event.key==='ArrowLeft'?(current+detailTabs.length-1)%detailTabs.length:-1;
    if(next<0)return;
    event.preventDefault();
    setTab(detailTabs[next].id);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }
  function refreshDetails() {
    onRefresh();
    if(!supported)return;
    retry();
    void queryClient.invalidateQueries({queryKey:['conversation-usage-intervals',sessionId,data.native_id]});
  }
  const refreshingDetails=refreshing||query.isFetching;
  return <Dialog title="会话详情" hideTitle size="report" width={tab==='usage'?1460:1280}
    className={`conversation-details-dialog${tab==='usage'?' conversation-usage-dialog':''}`} initialFocus={initialTab} onClose={onClose}
    actions={<>
    <div className="conversation-detail-tabs" role="tablist" aria-label="会话详情分类" onKeyDown={navigateTabs}>
      {detailTabs.map(option=><button type="button" role="tab" id={`${id}-${option.id}-tab`} key={option.id}
        aria-controls={`${id}-${option.id}-panel`} aria-selected={tab===option.id} tabIndex={tab===option.id?0:-1}
        ref={option.id==='overview'?initialTab:undefined} onClick={()=>setTab(option.id)}>
        {option.label}{option.id==='cache'&&summary&&<span className="conversation-cache-count" aria-hidden="true">{summary.cache_drop_count}</span>}
      </button>)}
    </div>
    <button className="conversation-preview-dock" type="button" onClick={refreshDetails} disabled={refreshingDetails}><RefreshCw size={14} className={refreshingDetails?'animate-spin':''}/>刷新</button></>}>
    {detailTabs.map(option=><section className="conversation-detail-page" role="tabpanel" key={option.id}
      id={`${id}-${option.id}-panel`} aria-labelledby={`${id}-${option.id}-tab`} hidden={tab!==option.id} tabIndex={0}>
      {pages[option.id]}
    </section>)}
  </Dialog>;
}
import {ModelPricing,modelMultiplierLabel} from './ModelPricing';
