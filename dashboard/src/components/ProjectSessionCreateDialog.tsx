import {applyWorkspaceTabState} from '../lib/workspace-state';
import {ChevronDown} from 'lucide-react';
import {agentNativeId,sessionAgent} from '../lib/agents';
import {StatusToggle} from './StatusToggle';
import {useCallback,useRef,useState} from 'react';
import {CodexCreateEnvironment} from './CodexCreateEnvironment';
import {ClaudeCreateEnvironment} from './ClaudeCreateEnvironment';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Project, type Session } from '../lib/api';
import { ProjectOpenDialog } from './ProjectOpenDialog';
import { projectOpenModes, standbyKey } from './project-open-modes';
import { conversationClientId } from '../lib/conversation-timeline';

type PhoneContext={userId:string;sessions:Session[]};

function Effort({levels,value,onChange}:{levels?:string[];value:string;onChange:(level:string)=>void}) {
  if(!levels?.length)return null;
  return <div className="project-open-mode">
    <label htmlFor="launch-effort">推理强度</label>
    <div className="project-open-select-wrap">
      <select id="launch-effort" value={value} onChange={e=>onChange(e.target.value)}>
        <option value="">默认</option>
        {levels.filter(level=>level!=='default').map(level=><option key={level} value={level}>{level}</option>)}
      </select><ChevronDown size={15} aria-hidden/>
    </div>
  </div>;
}

function LaunchModel({phone,projectId,cli,account,value,onChange,known,effort,onEffort}:{
  known?:string[];effort:string;onEffort:(value:string)=>void;phone?:PhoneContext;projectId:string;cli:string;account:string;value:string;onChange:(value:string)=>void;
}) {
  const available=phone?.sessions.filter(s=>s.project_id===projectId && s.created_by_user_id===phone.userId && !s.parent_session_id)??[];
  const same=available.find(s=>sessionAgent(s).id===cli);
  const source=cli==='codex'?undefined:same ?? available.find(s=>s.mode==='session');
  const catalog=useQuery({
    queryKey:['launch-models',phone?.userId,projectId,cli,account,source?.id],
    enabled:!known?.length,
    queryFn:async({signal})=>{
      if(cli==='codex'){
        const {models}=await api.codexEnvironments.scheduledModels(projectId,account);
        return models.map(m=>({id:m.model,efforts:m.efforts?.map(e=>e.value)}));
      }
      if(!source)return [];
      if(same){
        const {models}=await api.codexEnvironments.sessionModels(same.id,account,signal);
        return models.map(m=>({id:m.model,efforts:undefined}));
      }
      const {models}=await api.sessions.engineModels(source.id,cli,account);
      return models.map(m=>({id:m.model_id,efforts:undefined}));
    },
    staleTime:30_000,retry:false,
  });
  const models=known?.length?known:catalog.data?.map(m=>m.id);
  const pending=!known?.length && catalog.isPending;
  if(!phone && !pending && !models?.length)return null;
  return <>
    <div className="project-open-mode">
      <label htmlFor="phone-agent-model">模型</label>
      {pending || models?.length ? <div className="project-open-select-wrap">
        <select id="phone-agent-model" value={value} disabled={pending} onChange={e=>onChange(e.target.value)}>
          <option value="">{pending?'正在读取…':'账号默认'}</option>
          {models?.map(id=><option key={id} value={id}>{id}</option>)}
        </select><ChevronDown size={15} aria-hidden/>
      </div> : <input id="phone-agent-model" type="text" maxLength={160} autoComplete="off" autoCapitalize="none"
          value={value} placeholder="留空使用账号默认" onChange={e=>onChange(e.target.value)}/>}
    </div>
    {cli==='codex' && <Effort levels={catalog.data?.find(m=>m.id===value)?.efforts} value={effort} onChange={onEffort}/>}
    {!pending && !models?.length && <p className="project-open-message" role="status">
      暂无模型列表，可输入模型 ID 或使用默认模型。
      {catalog.isError && <button type="button" onClick={()=>void catalog.refetch()}>重试</button>}
    </p>}
  </>;
}

/** One creation flow for the project list and the workspace project rows. */
export function ProjectSessionCreateDialog({ phone, project, onClose, onSessionCreated, title, harnessUrl, onHarnessOpen }: {
  phone?:PhoneContext; project: Project; onClose: () => void; onSessionCreated: (session: Session) => void; title?: string;
  harnessUrl?: string; onHarnessOpen?: () => void;
}) {
  const client = useQueryClient();
  // Leave marked text and its selection to the native IME until creation.
  const nameField=useRef<HTMLTextAreaElement>(null);
  const composing=useRef(false);
  const [model,chooseModel]=useState('');
  const [effort,setEffort]=useState('');
  const [known,setKnown]=useState<string[]>();
  const [control,setControl]=useState<boolean>();
  const setModel=useCallback((id:string)=>{chooseModel(id);setEffort('');},[]);
  const [engine,setEngine]=useState(()=>projectOpenModes(project)[0]?.id);
  const [environmentId,setEnvironmentId]=useState<string|undefined>(),[environmentReady,setEnvironmentReady]=useState(false);
  const [preferred,setPreferred]=useState<string>();
  const descriptor=project.agent_catalog?.find(agent=>agent.id===engine);
  const providers=descriptor?.launch_providers;
  const selected=providers?.find(item=>item.id===environmentId)??providers?.find(item=>preferred&&item.api_key_id===preferred)??providers?.[0];
  const [allowPrivateKnowledge, setAllowPrivateKnowledge] = useState(true);
  const claudeInitialClientId=useRef(conversationClientId());
  const activeModel=selected && (selected.models.includes(model)?model:selected.defaultModel);
  const chooseEnvironment=useCallback((id:string|undefined,key?:string,models?:string[],canControl?:boolean)=>{
    setKnown(models);
    setControl(canControl);
    if(id)setPreferred(key);
    setModel('');
    setEnvironmentId(id);
  },[setModel]);
  const markEnvironmentReady=useCallback((ready:boolean)=>{
    setEnvironmentReady(ready);
  },[]);
  const standbyEnvironment = selected?.id ?? environmentId;
  const standbyModel = activeModel ?? (model.trim() || undefined);
  const prepare = descriptor?.idle_prepare ?? (engine==='codex');
  const canPrepare = prepare && !!standbyEnvironment && (!!selected || environmentReady);
  const queryKey = standbyKey(project.id,engine,standbyEnvironment,standbyModel,effort);
  const standby=useQuery({
    queryKey,
    enabled:canPrepare,
    queryFn:()=>effort ? api.sessions.prepare(project,standbyEnvironment!,standbyModel,undefined,engine,effort) : api.sessions.prepare(project,standbyEnvironment!,standbyModel,undefined,engine),
    retry:false,refetchOnMount:'always',refetchInterval:60_000,gcTime:0,
  });
  // A full process pool must not block ordinary creation. Only a failed
  // preparation (which creates no agent) permits an explicit cold start.
  const coldStart = !!selected && standby.isError;
  const mutation = useMutation({
    mutationFn: async ({ mode, cli, name }: { name:string; mode: 'session'; cli?: string }) => {
      if (!projectOpenModes(project).some((option) => option.mode === mode && option.cli === cli)) throw new Error('该打开方式未获授权');
      const clientId=mode==='session'&&cli==='claude'?claudeInitialClientId.current:undefined;
      const result=await api.sessions.create({ project_id: project.id, project_path: project.path, mode,
        ...(phone && name ? {tab_name:name} : {}),
        ...(selected?{environment_id:selected.id,launch_preference:{model_id:activeModel!,...effort&&{reasoning_effort:effort}}}:{}),
        ...(!providers && model.trim() && environmentId ? {launch_preference:{model_id:model.trim(),...effort&&{reasoning_effort:effort}}} : {}),
        ...(clientId?{client_id:clientId}:{}),
        ...(mode==='session'&&(cli==='codex'||cli==='claude')&&environmentId?{environment_id:environmentId}:{}),
        ...(mode === 'session' ? { cli_type: cli, ...(prepare&&!coldStart&&{require_prepared:true}), ...(!allowPrivateKnowledge && { allow_private_knowledge: false }) } : {}),
      });
      if(result.session?.status!=='running'||!agentNativeId(result.session))
        throw Error('尚未确认引擎就绪，请先检查 agent 列表，避免重复创建。');
      return result;
    },
    onError:()=>{if(prepare)void standby.refetch();},
    onSuccess: ({ session }, { name }) => {
      if (phone && name) {
        applyWorkspaceTabState(client, {
          action: 'rename', targetUserId: phone.userId, projectId: project.id, sessionId: session.id, name,
        });
      }
      for (const queryKey of [['sessions'], ['project-sessions', project.id], ...(phone ? [['sessions','phone']] : [])]) {
        void client.cancelQueries({ queryKey, exact: true });
        client.setQueryData<{ sessions: Session[] }>(queryKey, current => ({
          sessions: [session, ...(current?.sessions ?? []).filter(item => item.id !== session.id)],
        }));
      }
      // A ready result belongs to one claim. Refill only if the project
      // also has a foreground observer for this selection.
      if (selected && prepare && (client.getQueryCache().find({queryKey})?.getObserversCount() ?? 0) > 1)
        void client.resetQueries({queryKey,exact:true});
      onSessionCreated(session);
      onClose();
      void client.invalidateQueries({ queryKey: ['sessions'] });
      void client.invalidateQueries({ queryKey: ['project-sessions', project.id] });
    },
  });
  return <ProjectOpenDialog sessionOnly={!!phone} project={project} harnessUrl={onHarnessOpen ? harnessUrl : undefined} title={title} onClose={onClose} busy={mutation.isPending} error={mutation.error?.message}
    onModeChange={id => {
      if(selected)setPreferred(selected.api_key_id);
      setEngine(id);
      setModel('');
      setEnvironmentId(undefined);
      setEnvironmentReady(false);
    }}
    renderOptions={(mode, cli) => mode === 'session' && <>
      {phone && <div className="project-open-mode">
        <label htmlFor="phone-agent-name">名称</label>
        <textarea ref={nameField} id="phone-agent-name" aria-label="agent 名称" rows={1} wrap="off" maxLength={120}
          inputMode="text" enterKeyHint="done" autoCorrect="on" placeholder="留空自动命名"
          onBlur={()=>{composing.current=false;}}
          onCompositionStart={()=>{composing.current=true;}}
          onCompositionEnd={()=>{composing.current=false;}}
          onKeyDown={event=>{
            if(event.key!=='Enter' || composing.current || event.nativeEvent.isComposing || event.keyCode===229)return;
            event.preventDefault();
            event.currentTarget.blur();
          }}/>
      </div>}
      {providers && (selected ? <>
        <div className="project-open-mode">
          <label htmlFor="launch-provider">{phone?'账号':'账号 / API Key'}</label>
          <div className="project-open-select-wrap">
            <select id="launch-provider" value={selected.id} onChange={e=>chooseEnvironment(e.target.value,providers.find(p=>p.id===e.target.value)?.api_key_id)}>
              {providers.map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
            </select><ChevronDown size={15} aria-hidden/>
          </div>
        </div>
        <div className="project-open-mode">
          <label htmlFor="launch-model">模型</label>
          <div className="project-open-select-wrap">
            <select id="launch-model" value={activeModel} onChange={e=>setModel(e.target.value)}>
              {selected.models.map(m=><option key={m} value={m}>{m}</option>)}
            </select><ChevronDown size={15} aria-hidden/>
          </div>
        </div>
        <Effort levels={selected.reasoning_efforts?.[activeModel!]} value={effort} onChange={setEffort}/>
      </> : <p role="alert" className="project-open-error">暂无已授权的账号或 API Key，请先在 Agent 配置中添加或启用。</p>)}
      {cli === 'codex' ? <CodexCreateEnvironment preferred={preferred} phone={!!phone} projectId={project.id} onChange={chooseEnvironment} onReady={markEnvironmentReady} />
        : cli === 'claude' ? <ClaudeCreateEnvironment preferred={preferred} phone={!!phone} onChange={chooseEnvironment} onReady={markEnvironmentReady} /> : null}
      {canPrepare && (standby.isError
        ? <p className="project-open-message" role="alert">{coldStart?'预备未完成，可直接新建或重试。':standby.error.message} <button type="button" onClick={()=>void standby.refetch()}>重新准备</button></p>
        : !standby.data?.ready && <p className="project-open-message" role="status">正在准备备用线程…</p>)}
      {!providers && cli && environmentId && environmentReady && control!==false && <LaunchModel known={known} effort={effort} onEffort={setEffort} key={cli+':'+environmentId}
        phone={phone} projectId={project.id} cli={cli} account={environmentId} value={model} onChange={setModel}/>}
      {phone ? <label className="phone-create-memory">
        个人记忆与 Skill
        <input type="checkbox" aria-label="使用个人记忆与 Skill" checked={allowPrivateKnowledge}
          onChange={event=>setAllowPrivateKnowledge(event.target.checked)} />
      </label> : <label className="flex items-center gap-2 text-sm">
        使用个人记忆与 Skill<StatusToggle aria-label="使用个人记忆与 Skill" checked={allowPrivateKnowledge} onChange={event => setAllowPrivateKnowledge(event.target.checked)} /></label>}
    </>}
    isChoiceReady={(mode,cli)=>
      mode!=='session'||(prepare ? canPrepare && (coldStart || (!!standby.data?.ready && !standby.isError)) : providers ? !!selected : cli!=='claude'||environmentReady)}
    onOpen={(mode, cli) => {
      if (mode === 'deepseek-harness') {
        onHarnessOpen?.();
        onClose();
      } else {
        // Explicit phone taps must still work if the IME omitted compositionend.
        // Finish editing only after click so keyboard dismissal cannot move the target.
        nameField.current?.blur();
        const name=nameField.current?.value.replace(/[\r\n]+/g,' ').trim() ?? '';
        mutation.mutate({ mode, cli, name });
      }
    }} />;
}
