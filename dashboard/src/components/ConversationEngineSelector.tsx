import {createPortal} from 'react-dom';
import {useEffect, useRef, useState} from 'react';
import {useQuery, useQueryClient} from '@tanstack/react-query';
import {ArrowRightLeft, ChevronDown, Loader2} from 'lucide-react';
import {api, ApiError, type EngineTarget, type EngineTransfer, type Session} from '../lib/api';
import {Dialog} from './Dialog';

const modes = [
  ['full', '完整迁移', '公开对话、可用的工具记录和附件引用，最多 256 KiB'],
  ['brief', '简要迁移', '最近 5 轮对话节选'],
  ['empty', '空白切换', '新会话从空白上下文开始'],
] as const;

type Props = {
  sessionId:string; nativeId:string; agent:{id:string;label:string}; targets:EngineTarget[];
  disabled:boolean; onWorking:(working:boolean)=>void; onNotice:(text:string)=>void;
};

export function ConversationEngineSelector(props:Props) {
  const {targets, agent, disabled} = props;
  const [choice,setChoice] = useState('');
  const target = targets.find(item=>item.id===choice);
  return <>
    <label className="conversation-control-select"><span>Engine</span>
      <select aria-label="选择 Engine" value={agent.id} disabled={disabled} onChange={event=>setChoice(event.target.value)}>
        {[agent,...targets].map(item=><option key={item.id} value={item.id}>{item.label}</option>)}
      </select><ChevronDown size={12}/>
    </label>
    {target && <EngineDialog {...props} target={target} close={()=>setChoice('')}/>}
  </>;
}

type AccountChoice = {current:string;name:string;environments:EngineTarget['environments'];model?:string|null;effort?:string|null};

export function ConversationAccountSelector(props: Omit<Props,'targets'> & {source:AccountChoice;phoneTarget?:HTMLElement}) {
  const {source,phoneTarget,disabled,agent}=props;
  const [choice,setChoice]=useState('');
  const canSwitch=source.environments.length>0;
  const select=<label className={phoneTarget?'phone-account-choice':'conversation-control-select'}>
    <span>{phoneTarget?source.name:'账号'}</span>
    <select aria-label="选择账号 / API Key" title={source.name}
      disabled={disabled||!canSwitch} value={source.current} onChange={e=>setChoice(e.target.value)}>
      <option value={source.current}>{source.name}</option>
      {source.environments.map(env=><option key={env.id} value={env.id}>{env.name}</option>)}
    </select>
    {!phoneTarget&&<ChevronDown size={12}/>}
  </label>;
  return <>
    {phoneTarget?createPortal(select,phoneTarget):select}
    {source.environments.some(env=>env.id===choice)&&<EngineDialog {...props} initialAccount={choice}
      target={{id:agent.id,label:agent.label,environments:source.environments}} close={()=>setChoice('')}/>}
  </>;
}

function EngineDialog({sessionId, nativeId, agent, target, disabled, onWorking, onNotice, close, initialAccount,source}:
  Omit<Props,'targets'> & {target:EngineTarget;close:()=>void;initialAccount?:string;source?:AccountChoice}) {
  const client = useQueryClient();
  const [account,setAccount] = useState(initialAccount??target.environments[0].id);
  const [mode,setMode] = useState<EngineTransfer['mode']>(source?'full':'brief');
  const [selected,setSelected] = useState('');
  const [effort,setEffort] = useState('');
  const [error,setError] = useState('');
  const pending = useRef(false);
  const [working,setWorking] = useState(false);
  const catalog = useQuery({queryKey:['engine-models',sessionId,target.id,account],
    queryFn:()=>api.sessions.engineModels(sessionId,target.id,account),retry:false});
  const models = catalog.data?.models ?? [];
  const destination = target.environments.find(env=>env.id===account);
  const model = models.find(item=>item.model_id===(selected||source?.model))
    ?? models.find(item=>item.model_id===destination?.default_model) ?? models[0];
  const preferred = effort || source?.effort || '';
  const strength = model?.reasoning_efforts.includes(preferred) ? preferred : model?.default_reasoning_effort ?? model?.reasoning_efforts[0];

  const modelId = model?.model_id;
  useEffect(()=>{
    if (disabled || working || !modelId || !destination || catalog.isFetching || catalog.isError) return;
    // Preparation is optional and cannot switch the agent. Never block confirmation on it.
    const timer = window.setTimeout(()=>{
      if (!pending.current) void api.sessions.prepareEngine(sessionId,{
        expected_agent_id:agent.id,expected_native_id:nativeId,agent_id:target.id,
        environment_id:account,model_id:modelId,reasoning_effort:strength,mode,
      }).catch(()=>{});
    },120);
    return ()=>window.clearTimeout(timer);
  },[disabled,working,modelId,destination,catalog.isFetching,catalog.isError,sessionId,nativeId,agent.id,target.id,account,strength,mode]);

  async function transfer() {
    if (pending.current || disabled || !model || !destination || catalog.isError || catalog.isFetching) return;
    pending.current = true;
    setWorking(true);
    onWorking(true);
    setError('');
    try {
      const {session,warning} = await api.sessions.switchEngine(sessionId,{
        expected_agent_id:agent.id, expected_native_id:nativeId, agent_id:target.id,
        environment_id:account, model_id:model.model_id, reasoning_effort:strength, mode,
      });
      for (const queryKey of [['sessions'],['project-sessions',session.project_id]]) {
        void client.cancelQueries({queryKey,exact:true});
        client.setQueryData<{sessions:Session[]}>(queryKey, data=>data && ({...data,
          sessions:data.sessions.map(row=>row.id===sessionId ? session : row)}));
      }
      client.setQueryData(['channel-session',sessionId],{session});
      client.setQueryData(['conversation-usage',sessionId],null);
      onNotice(warning ?? `已切换到 ${source?destination.name:target.label} · ${modes.find(item=>item[0]===mode)?.[1]}`);
      close();
    } catch (failure) {
      setError(failure instanceof ApiError && failure.status < 500 ? failure.message : '切换结果待确认，请刷新查看当前 Engine。');
    } finally {
      for (const name of ['conversation-controls','session-environments','conversation','tab-usage','channel-session']) {
        void client.invalidateQueries({queryKey:[name,sessionId]});
      }
      void client.invalidateQueries({queryKey:['sessions']});
      void client.invalidateQueries({queryKey:['project-sessions']});
      pending.current=false;
      onWorking(false);
      setWorking(false);
    }
  }

  return <Dialog title={source?'切换账号 / API Key':`${agent.label} → ${target.label}`} busy={working} onClose={close} appearance="manager">
    <fieldset disabled={working} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-3 text-sm">
      {source&&<p className="col-span-2 break-words text-xs text-[var(--text-secondary)]">当前为 {agent.label} · {source.name}。切换后在此 agent 内开启新会话，使用目标账号的额度。</p>}
      <label htmlFor={`engine-account-${sessionId}`}>目标账号 / API Key</label>
      <select id={`engine-account-${sessionId}`} className="min-w-0" value={account} onChange={event=>{
        setAccount(event.target.value);setSelected('');setEffort('');setError('');
      }}>{target.environments.map(env=><option key={env.id} value={env.id}>{env.name}</option>)}</select>
      <label htmlFor={`engine-model-${sessionId}`}>目标模型</label>
      <select id={`engine-model-${sessionId}`} className="min-w-0" disabled={!model} value={model?.model_id ?? ''}
        onChange={event=>{setSelected(event.target.value);setEffort('');}}>
        {!model && <option value="">{catalog.isFetching?'正在加载…':'暂无可用模型'}</option>}
        {models.map(item=><option key={item.model_id} value={item.model_id}>{item.model_id}</option>)}
      </select>
      {model?.reasoning_efforts.length>0 && <><label htmlFor={`engine-effort-${sessionId}`}>推理强度</label>
        <select id={`engine-effort-${sessionId}`} value={strength} onChange={event=>setEffort(event.target.value)}>
          {model.reasoning_efforts.map(value=><option key={value}>{value}</option>)}
        </select></>}
      <span>历史</span>
      <div role="radiogroup" aria-label="迁移方式" className="flex flex-wrap gap-x-3 gap-y-1">
        {modes.map(([value,label])=><label key={value} className="flex items-center gap-1 whitespace-nowrap">
          <input type="radio" name="engine-history" checked={mode===value} onChange={()=>{setMode(value);setError('');}}/>{label}
        </label>)}
      </div>
      <p className="col-span-2 text-xs" style={{color:'var(--text-secondary)'}}>{modes.find(item=>item[0]===mode)?.[2]}。草稿保留，原会话存入历史。</p>
    </fieldset>
    {(error || catalog.error) && <p className="session-chat-error mt-2" role="alert">{error || catalog.error?.message}</p>}
    <div className="mt-4 flex justify-end gap-2">
      {!model && !catalog.isFetching && <button className="settings-panel-button" onClick={()=>void catalog.refetch()}>重新加载模型</button>}
      <button className="settings-panel-button" disabled={working} onClick={close}>取消</button>
      <button className="settings-panel-button settings-panel-button--primary" disabled={disabled || working || !model || !destination || catalog.isFetching || catalog.isError} onClick={()=>void transfer()}>
        {working?<Loader2 size={14} className="animate-spin"/>:<ArrowRightLeft size={14}/>}{working?'切换中…':source?'切换账号':'切换 Engine'}
      </button>
    </div>
  </Dialog>;
}
