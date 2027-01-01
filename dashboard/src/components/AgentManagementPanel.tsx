import {providerEditors,accountManagementFor,upstreamBalance,type ManagedEnvironment} from './provider-editors';
import {valueText, statusLabel, statusTone, OperationStatus, liveProviderQuery, refreshProviderCatalog, refreshRateQueries, recognizedProtocol} from './ProviderEditorFields';
import "./AgentManagementPanel.css";
import "./ProviderModelTable.css";
import {WalletUsageDetails} from './WalletUsageDetails';
import {AgentPrograms} from './AgentPrograms';
import {CustomerKeys} from './CustomerKeys';
import {EngineDefaults, PhoneKeyRow, UpstreamLibrary, KeyUsageCells, UpstreamGroupCell, type KeyData, type KeyEditor} from './UpstreamLibrary';
import {AgentModelInformation} from './AgentModelInformation';
import {ProviderModelsExpansion} from './ProviderModelsExpansion';
import {ModelCatalogTable, ProviderModelActions} from './ModelCatalogTable';
import {modelCapabilitiesPayload, modelImageOverridesPayload} from './ModelPricing';
import {StatusToggle} from './StatusToggle';
import {DefaultModelSelect, ProviderRateInput, ProviderConnectionFields} from './ProviderConnectionFields';
import {createElement, Fragment, useEffect, useRef, useState} from "react";
import {useMutation, useQueries, useQuery, useQueryClient} from "@tanstack/react-query";
import {CircleAlert, Pencil, Loader2, Plus, RefreshCw, SlidersHorizontal, Trash2} from "lucide-react";
import {api, GenerationProbeError, type AgentManagementField, type AgentManagementState, type AgentProviderState, type DetectedAgentModel} from "../lib/api";
import {AgentIcon} from "./AgentIcon";
import {Dialog} from "./Dialog";
import {TableSpanningCell, DataTable, TableFrame, TableDetailRow, TableExpandButton} from './table/DataTable';
import {TableActionButton, TableActions} from './table/TableActions';
import {useTableModel, type TableModel, type TableColumn} from './table/use-table-model';

function ProviderRateButton({agent,provider,field}:{
  agent:AgentManagementState['agent'];provider:AgentProviderState;field:AgentManagementField;
}) {
  const client=useQueryClient();
  const [draft,setDraft]=useState<string|null>(null);
  const original=valueText(field.value);
  const save=useMutation({
    mutationFn:(value:string)=>api.agentManagement.updateProvider(agent.id,provider.id,{fields:{providerRateMultiplier:value}}),
    onSuccess:({state})=>{
      client.setQueryData(['agent-management',agent.id],{state});
      const updated=state.providers.find(item=>item.id===provider.id);
      if(updated)client.setQueryData(['agent-provider',agent.id,provider.id],updated);
      refreshProviderCatalog(client, agent.id);
      refreshRateQueries(client);
      setDraft(null);
    },
  });
  const close=()=>{if(!save.isPending)setDraft(null);};
  return <>
    <button type="button" className="provider-rate-button" title={field.description} aria-haspopup="dialog"
      aria-label={`设置倍率 ${provider.name} · ${agent.label}`} onClick={()=>{save.reset();setDraft(original);}}>
      {original?`${Number(original)}×`:'设置'}<Pencil size={11}/>
    </button>
    {draft!==null&&<Dialog appearance="manager" width={390} title={`修改倍率 · ${provider.name} · ${agent.label}`} busy={save.isPending} onClose={close}>
      <form className="provider-rate-dialog" onSubmit={event=>{
        event.preventDefault();
        if(!save.isPending&&draft.trim()!==original)save.mutate(draft.trim());
      }}>
        <ProviderRateInput field={field} value={draft} disabled={save.isPending} onChange={value=>{save.reset();setDraft(value);}}/>
        <p>{field.description}</p>
        {save.isError&&<p role="alert">{save.error.message}</p>}
        <footer className="agent-management-actions">
          <button type="button" className="agent-management-button" disabled={save.isPending} onClick={close}>取消</button>
          <button type="submit" className="agent-management-button agent-management-button-primary" disabled={save.isPending||draft.trim()===original}>{save.isPending?'保存中…':'保存倍率'}</button>
        </footer>
      </form>
    </Dialog>}
  </>;
}

function storedApiModels(current?:AgentProviderState): Array<DetectedAgentModel & {supportsImages?:boolean; windowOverride?:number|null}> {
    const field=(key:string)=>current?.fields.find(f=>f.key===key);
    const available=field('availableModels')?.value;
    const metadata=(key:string)=>{
      try{return JSON.parse(valueText(field(key)?.value)||'{}')??{};}catch{return {};}
    };
    const caps=metadata('modelCapabilities'), images=metadata('modelImageOverrides'), windows=metadata('modelContextOverrides');
    return (Array.isArray(available)?available:current?.models??[]).map(model=>({
      model,name:model,efforts:[],...caps[model],windowOverride:windows[model]?.context_window,supportsImages:images[model],
    }));
}

function ApiProviderForm({
  agentId,
  shared,
  current,
  readOnly,
  onClose,
  onEditingChange,
  onBusyChange,
}: {
  agentId: string;
  shared?:KeyEditor;
  current?: AgentProviderState;
  readOnly: boolean;
  onClose: () => void;
  onEditingChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const field = (key:string)=>current?.fields.find(f=>f.key===key);
  const originalUrl=shared?.upstream.baseUrl??valueText(field('baseUrl')?.value);
  const parent=shared?.upstream.id?{upstreamId:shared.upstream.id}:{baseUrl:originalUrl};
  const direct=!shared;
  const reported=shared&&current?.enabled&&!readOnly?upstreamBalance(queryClient,current.id):undefined;
  const [account,setAccount]=useState(valueText(field('account')?.value));
  const [group,setGroup]=useState(valueText(field('group')?.value));
  const savedEngines=field('initialize')?.value;
  const initialize=current
    ? (Array.isArray(savedEngines)?savedEngines:shared?.upstream.initialize??[])
    : shared?.engines.map(engine=>engine.id)??[];
  const [defaults,setDefaults]=useState<Record<string,string>>(()=>JSON.parse(valueText(field('defaults')?.value)||'{}'));
  const legacy=current?.kind==='shared_api';
  const rateField=field('providerRateMultiplier');
  const originalRate=valueText(rateField?.value);
  const [rate,setRate]=useState(originalRate);
  const [modelDirty,setModelDirty]=useState(false);
  const [confirmDelete,setConfirmDelete]=useState(false);
  const id=current?.id??'';
  const [name, setName] = useState(current?.name??'');
  const [enabled,setEnabled]=useState(current?.enabled??true);
  const [baseUrl, setBaseUrl] = useState(originalUrl);
  const [apiKey, setApiKey] = useState('');
  const configured=!!field('envKey')?.configured && originalUrl===baseUrl;
  const [models,setModels]=useState(()=>storedApiModels(current));
  type Protocol=NonNullable<Parameters<typeof api.agentManagement.detectKey>[0]['protocol']>;
  const originalRules=valueText(field('modelProtocols')?.value);
  const [rules,setRules]=useState(()=>new Map(Object.entries(JSON.parse(originalRules||'{}') as Record<string,Protocol[]>)));
  const [routeModel,setRouteModel]=useState('');
  const ruleModel=models.some(row=>row.model===routeModel)?routeModel:models[0]?.model??'';
  const activeRules=rules.get(ruleModel)??[];
  const ruleCount=models.filter(({model})=>rules.has(model)).length;
  const changeRules=(list:Protocol[])=>{
    const next=new Map(rules);
    if(list.length)next.set(ruleModel,list);
    else next.delete(ruleModel);
    setRules(next);
    setModelDirty(true);
  };
  const savedProtocol=field('protocol')?.value;
  const initial:Protocol|null=current?(savedProtocol==='anthropic_messages'||savedProtocol==='gemini'||savedProtocol==='chat_completions'?savedProtocol:'responses'):null;
  const [protocol,setProtocol]=useState(initial);
  const [requested,setRequested]=useState<Protocol|'auto'>(initial??'auto');
  const [selectedModels, setSelectedModels] = useState<string[]>(current?.models??[]);
  const [defaultModel, setDefaultModel] = useState(current?.defaultModel??'');
  const rateChanged=!rateField?.readOnly&&rate.trim()!==originalRate;
  const connectionChanged=baseUrl!==originalUrl||!!apiKey;
  const configDirty=!current||account!==valueText(field('account')?.value)||group!==valueText(field('group')?.value)||connectionChanged||modelDirty||name!==current.name||enabled!==current.enabled||
    defaultModel!==current.defaultModel||JSON.stringify(selectedModels)!==JSON.stringify(current.models);
  const rateOnly=rateChanged&&!configDirty;
  const dirty=rateChanged||(current?configDirty:!!(name||account||group||apiKey||modelDirty));
  useEffect(()=>{onEditingChange(dirty);},[dirty,onEditingChange]);
  const probeVersion=useRef(0);
  const [probeError,setProbeError]=useState<Error>();
  const [probeModel,setProbeModel]=useState('');
  const retryIds=shared && probeError instanceof GenerationProbeError ? probeError.modelIds : [];
  const invalidateProbe=()=>{probeVersion.current++;setProbeError(undefined);setProbeModel('');};
  const clearProbe=()=>{invalidateProbe();setModels([]);setProtocol(null);setSelectedModels([]);setDefaultModel('');};
  const detect = useMutation({
    onError:(error,version)=>{
      if(version!==probeVersion.current)return;
      setProbeError(error);
      if(!(error instanceof GenerationProbeError) || !error.modelIds.includes(probeModel))setProbeModel('');
    },
    mutationFn: async (version:number) => {
      const result=shared?await api.agentManagement.detectKey({...parent,apiKey,probeModel:probeModel||undefined,protocol:requested==='auto'?undefined:requested,...(current&&{providerId:id})}):await api.agentManagement.detectProvider(agentId, { endpoint: baseUrl, apiKey, ...(current && {providerId:id}) });
      return {...result,version};
    },
    onSuccess: (result) => {
      if(result.version!==probeVersion.current)return;
      setProbeModel('');
      if(direct && result.protocol==='gemini'){
        setModels([]);setProtocol(result.protocol);setSelectedModels([]);setDefaultModel('');
        return;
      }
      setModelDirty(true);
      const previous=new Map(baseUrl===originalUrl?models.map(model=>[model.model,model]):[]);
      setModels(result.models.map(item=>{
        const prior=previous.get(item.model);
        return {...item,windowOverride:prior?.windowOverride,supportsImages:prior?.supportsImages};
      }));
      setProtocol(result.protocol);
      const ids=result.models.map(item=>item.model);
      const preferred=selectedModels.length?selectedModels:current?.models??[];
      const retained=preferred.filter(model=>ids.includes(model));
      const selected=retained.length?retained:ids;
      setSelectedModels(selected);
      const preferredDefault=defaultModel||current?.defaultModel||'';
      setDefaultModel(selected.includes(preferredDefault)?preferredDefault:selected[0]??'');
      onEditingChange(true);
    },
  });
  const windows = Object.fromEntries(models.flatMap(row => row.windowOverride == null ? [] :
    [[row.model, {context_window:row.windowOverride}]]));
  const windowFields: Record<string,string> = models.some(row => row.windowOverride !== undefined)
    ? {modelContextOverrides:JSON.stringify(windows)} : {};
  const create = useMutation({
    mutationFn: async (action:'save'|'delete'|'convert') => {
      if(shared){
        const input={
          action:'save_key',...parent,id:id||undefined,name,account,group,enabled,apiKey:apiKey||undefined,
          initialize,defaults:Object.fromEntries(Object.entries(defaults).filter(([engine,model])=>initialize.includes(engine)&&selectedModels.includes(model))),
          fields:{models:selectedModels,defaultModel,protocol,availableModels:models.map(m=>m.model),
            ...((originalRules||ruleCount)?{modelProtocols:JSON.stringify(Object.fromEntries(
              models.filter(({model})=>rules.has(model)).map(({model})=>[model,rules.get(model)])))}:{}),
            ...(rateChanged?{providerRateMultiplier:rate.trim()}:{}),...modelCapabilitiesPayload(models),...windowFields,...modelImageOverridesPayload(models)}};
        return api.agentManagement.saveUpstream(input);
      }
      if(action==='delete')return api.agentManagement.deleteProvider(agentId,id);
      if(action==='convert')return api.agentManagement.updateProvider(agentId,id,{kind:'api'});
      if(rateOnly)return api.agentManagement.updateProvider(agentId,id,{fields:{providerRateMultiplier:rate.trim()}});
      const input={
        name: name.trim() || id,
        kind: 'api',
        enabled,
        ...(apiKey && {apiKey}),
        fields: {
          ...(rateChanged?{providerRateMultiplier:rate.trim()}:{}),
          baseUrl,models:selectedModels,defaultModel,protocol:protocol||'responses',
          ...modelCapabilitiesPayload(models),...windowFields,
          ...modelImageOverridesPayload(models),
          availableModels:models.map(m=>m.model),
        },
      };
      return api.agentManagement.updateProvider(agentId,id,input);
    },
    onSuccess: (result) => {
      if('upstreams' in result){if(rateChanged)refreshRateQueries(queryClient);shared?.onSaved(result);return;}
      queryClient.setQueryData(["agent-management", agentId], {
        state: result.state,
      });
      refreshProviderCatalog(queryClient, agentId);
      void queryClient.invalidateQueries({
        queryKey: ["conversation-controls"],
      });
      if(rateChanged)refreshRateQueries(queryClient);
      onClose();
    },
  });
  const busy = create.isPending || detect.isPending;
  useEffect(() => { onBusyChange(busy); }, [busy, onBusyChange]);
  const canCreate = !readOnly && !busy && (rateOnly || configDirty && !!((shared?name.trim():id) && baseUrl.trim() && (apiKey.trim() || configured) && selectedModels.length));
  if(legacy)return <div>
    <p>转换后可单独编辑地址、密钥和模型。原 Provider 保持不变。</p>
    <button className="agent-management-button" disabled={busy||readOnly} onClick={()=>create.mutate('convert')}>转为独立 API Key 配置</button>
    {create.isError && <OperationStatus busy={false} message="转换失败" error={create.error}/>}
  </div>;
  return (
    <form className="agent-management-add-provider" onSubmit={event => {
      event.preventDefault();
      if (canCreate) create.mutate('save');
    }}>
      <div className="agent-management-section-title"><h4>{shared?baseUrl:'连接配置'}</h4>
        {shared&&<select aria-label="Key 协议" disabled={busy||readOnly||field('protocol')?.readOnly} value={requested}
          onChange={e=>{setRequested(e.target.value as typeof requested);clearProbe();setModelDirty(true);}}>
          <option value="auto">自动识别协议</option>
          <option value="responses">OpenAI Responses</option>
          <option value="chat_completions">OpenAI Chat Completions</option>
          <option value="anthropic_messages">Claude Messages</option>
          <option value="gemini">Gemini generateContent</option>
        </select>}
        {protocol&&!(direct&&protocol==='gemini')&&<span className="provider-protocol" role="status">已识别为 {direct&&protocol==='chat_completions'?'Chat Completions':recognizedProtocol(protocol)}。</span>}
        {current&&<label><StatusToggle aria-label="启用 Provider" checked={enabled} disabled={readOnly||busy} onChange={event=>setEnabled(event.target.checked)}/></label>}
      </div>
      {shared&&current&&'aliases' in current&&Array.isArray(current.aliases)&&current.aliases.length>1&&
        <div className="key-conflict">此 Key 也用于 {current.aliases.filter(name=>name!==current.name).join('、')}，保存或删除会同时影响这些配置。</div>}
      {shared?<div className="provider-connection-fields library-fields">
        <label className="agent-management-field"><span>Key 名称</span><input required maxLength={80} placeholder="例如 日常开发" disabled={readOnly||busy} value={name} onChange={e=>setName(e.target.value)}/></label>
        <label className="agent-management-field"><span>账号</span><input list="upstream-accounts" placeholder={reported?.accountName?'上游 · '+reported.accountName:'可选'} maxLength={80} value={account} disabled={readOnly||busy} onChange={e=>setAccount(e.target.value)}/></label>
        <datalist id="upstream-accounts">{[...new Set(shared.upstream.keys.map(p=>valueText(p.fields.find(f=>f.key==='account')?.value)).filter(Boolean))].map(v=><option key={v}>{v}</option>)}</datalist>
        <label className="agent-management-field"><span>分组</span><input placeholder={reported?.groupName?'上游 · '+reported.groupName:'上游分组'} maxLength={80} value={group} disabled={readOnly||busy} onChange={e=>setGroup(e.target.value)}/></label>
        <label className="agent-management-field"><span>API Key</span><input type="password" autoComplete="new-password" value={apiKey} disabled={readOnly||create.isPending}
          placeholder={configured?'留空保持不变':'粘贴 API Key'} onChange={e=>{setApiKey(e.target.value);if(!current)clearProbe();else invalidateProbe();}}/></label>
        <ProviderRateInput field={rateField} value={rate} onChange={setRate} disabled={busy||readOnly} placeholder={reported?.upstreamRate?'上游 · '+reported.upstreamRate+'×':undefined}/>
      </div>:<ProviderConnectionFields
        rate={{field:rateField,value:rate,onChange:setRate}} configured={configured} name={name} endpoint={baseUrl} apiKey={apiKey} endpointLabel="OpenAI 兼容 API 地址" disabled={readOnly||create.isPending}
        onChange={(field,value)=>{

          if(field==='name')setName(value);
          if(field==='endpoint'){setBaseUrl(value);clearProbe();}
          if(field==='apiKey'){
            setApiKey(value);
            if(shared)setRules(new Map());
            if(!current||baseUrl!==originalUrl)clearProbe();
            else invalidateProbe();
          }
        }}/>}
      <section className="provider-models" aria-label="Provider 模型配置">
        <ProviderModelActions selected={selectedModels.length} total={models.length||retryIds.length} detecting={detect.isPending} disabled={readOnly||create.isPending||!baseUrl||(!apiKey&&!configured)}
          onDetect={()=>{setProbeError(undefined);detect.mutate(probeVersion.current);}}>
          {retryIds.length>0?<label className="provider-default-model">验证模型
            <select disabled={readOnly||busy} value={probeModel} onChange={event=>setProbeModel(event.target.value)}>
              <option value="">自动选择</option>
              {retryIds.map(id=><option key={id} value={id}>{id}</option>)}
            </select>
          </label>:<DefaultModelSelect models={selectedModels} value={defaultModel} disabled={readOnly||busy} onChange={setDefaultModel}/>}
        </ProviderModelActions>
        {shared && protocol && !field('protocol')?.readOnly && models.length>0 &&
          <details className="model-protocols">
            <summary>按模型设置协议{ruleCount ? '（'+ruleCount+'）' : ''}</summary>
            <div>
              <select aria-label="协议适用模型" value={ruleModel} onChange={e=>setRouteModel(e.target.value)}>
                {models.map(({model})=><option key={model} value={model}>{model}{rules.has(model)?' · 已设置':''}</option>)}
              </select>
              {(['responses','chat_completions','anthropic_messages','gemini'] as Protocol[]).map(item=>
                <label key={item}>
                  <input type="checkbox" aria-label={recognizedProtocol(item)} disabled={busy||readOnly}
                    checked={activeRules.includes(item)} onChange={e=>changeRules(e.target.checked
                      ? [...activeRules,item] : activeRules.filter(p=>p!==item))}/>
                  {activeRules.includes(item) && (activeRules.indexOf(item)+1)+' · '}{recognizedProtocol(item)}
                </label>)}
              <button type="button" disabled={busy||readOnly||!activeRules.length} onClick={()=>changeRules([])}>恢复默认</button>
            </div>
            <small>仅勾选上游支持的协议。按勾选顺序优先匹配原生协议，无匹配时转换到首项。未勾选时使用 {recognizedProtocol(protocol)}。</small>
          </details>}
        {!models.length&&retryIds.length>0?
          <ModelCatalogTable rows={retryIds.map(model=>({model}))} locked/>:
        <ModelCatalogTable rows={models.map(model=>({model:model.model,name:model.name,metadata:model,context:model.windowOverride??model.context_window,images:model.supportsImages??(model.input_modalities?.length?model.input_modalities.includes('image'):null)}))}
          selected={selectedModels} locked={readOnly||busy} loading={detect.isPending}
          onSelectedChange={selected=>{onEditingChange(true);setSelectedModels(selected);setDefaultModel(current=>selected.includes(current)?current:selected[0]||'');}}
          renderContext={row=>{
            const override=models.find(item=>item.model===row.model)?.windowOverride;
            return <span className="provider-model-number"><input type="number" min={1} max={10000000}
              aria-label={`${row.model} 上下文长度`} disabled={readOnly||busy}
              value={override===null?'':row.context??''} placeholder={String(row.metadata?.context_window??'自动')}
              onChange={event=>{
                const windowOverride=event.target.value?Number(event.target.value):null;
                setModelDirty(true);
                setModels(current=>current.map(model=>model.model===row.model?{...model,windowOverride}:model));
              }}/></span>;
          }}
          onImagesChange={(ids,supportsImages)=>{
            setModelDirty(true);
            setModels(current=>current.map(model=>ids.has(model.model)?{...model,supportsImages}:model));
          }}
        />}
        {shared&&<EngineDefaults engines={shared.engines.filter(engine=>initialize.includes(engine.id))}
          disabled={readOnly||busy} models={selectedModels} defaults={defaults}
          onDefault={(engine,model)=>{setDefaults({...defaults,[engine]:model});setModelDirty(true);}}/>}
        {direct && protocol==='gemini'&&<p role="alert">当前 Agent 仅支持 Responses 或 Chat Completions，请更换 API 地址。</p>}
        {probeError&&<OperationStatus busy={false} message="正在探测 Provider 模型…" error={probeError}/>}
      </section>
      <OperationStatus
        busy={create.isPending}
        message={direct?"正在保存 Provider…":"正在保存 Key…"}
        successMessage="已保存"
        error={create.isError ? create.error : undefined}
        success={create.isSuccess}
      />
      {!readOnly&&<div className="agent-management-actions provider-save-bar">
        {direct&&current&&<div className="flex items-center gap-2">
          {confirmDelete&&<button type="button" className="agent-management-button" disabled={busy} onClick={()=>setConfirmDelete(false)}>取消</button>}
          <button className="agent-management-button agent-management-button-danger" type="button" disabled={busy}
            onClick={()=>confirmDelete?create.mutate('delete'):setConfirmDelete(true)}><Trash2 size={13}/>{confirmDelete?'确认删除':'删除'}</button>
        </div>}
        {configDirty&&!canCreate&&!busy&&<span>{shared&&!name.trim()?'请填写 Key 名称':!baseUrl?'请填写 API 地址':!apiKey&&!configured?'请填写 API Key':models.length?'请至少启用一个模型':retryIds.length?'请选择验证模型后重新探测':'请先探测模型'}</span>}
        <button
          type="submit"
          className="agent-management-button agent-management-button-primary"
          disabled={!canCreate}
        >
          {create.isPending ? (
            <Loader2 size={13} className="animate-spin" />
          ) : !current && <Plus size={13} />}
          {rateOnly?'保存倍率':shared?'保存 Key':'保存 Provider'}
        </button>
      </div>}
    </form>
  );
}

interface ProviderRow {
  key: string;
  state: AgentManagementState;
  name: string;
  connection: string | undefined;
  auth: string;
  authMode?: ManagedEnvironment['auth_mode'];
  balanceId?: string;
  provider?: AgentProviderState;
  environment?: ManagedEnvironment;
}

function rowStatus(row: ProviderRow, provider = row.provider) {
  if (!(provider?.enabled ?? row.environment?.enabled)) return '已停用';
  if (provider) return statusLabel[provider.status];
  return row.environment?.auth_mode ? '已启用' : '认证待检测';
}

const providerColumns: TableColumn<ProviderRow>[] = [
  {key:'name',title:'Provider',value:row=>row.name},
  {key:'agent',title:'Agent',value:row=>row.state.agent.label},
  {key:'auth',title:'接入方式',value:row=>row.auth},
  {key:'connection',title:'连接',value:row=>row.connection},
  {key:'defaultModel',title:'默认模型',value:row=>row.provider?.defaultModel},
  {key:'rate',title:'倍率',kind:'number',interactive:false,value:providerRate},
  {key:'status',title:'状态',value:row=>rowStatus(row)},
  {key:'balance',title:'余额',value:()=>null,interactive:false},
];

function PhoneProviderTools({table, refreshing, refresh, add, search, clearSearch,addLabel}: {
  addLabel:string;
  search: React.ReactNode;
  clearSearch:()=>void;
  table: TableModel<ProviderRow>;
  refreshing: boolean;
  refresh: () => void;
  add?: () => void;
}) {
  const [open,setOpen] = useState(false);
  return <div className="phone-provider-tools">
    <div>
      <h3 aria-live="polite">配置 <span>{table.rows.length}</span></h3>
      <button type="button" aria-label="筛选和排序" aria-expanded={open} data-active={table.active}
        onClick={()=>setOpen(!open)}><SlidersHorizontal size={19}/></button>
      <button type="button" aria-label="重新检测" disabled={refreshing} onClick={refresh}>
        <RefreshCw size={18} className={refreshing ? 'animate-spin' : undefined}/>
      </button>
      {add && <button type="button" aria-label={addLabel} onClick={add}><Plus size={19}/>新增</button>}
    </div>
    {search}
    {open && <section aria-label="筛选和排序">
      <select aria-label="筛选状态" value={table.filters.status?.values?.[0] ?? ''}
        onChange={event=>table.setFilter('status',{values:event.target.value ? [event.target.value] : []})}>
        <option value="">全部状态</option>
        {table.options('status').map(option=><option key={option.key} value={option.key}>{option.label}</option>)}
      </select>
      {['name','status'].map(key=><button type="button" key={key} onClick={()=>table.toggleSort(key)}>
        {key==='name'?'名称':'状态'} {table.sort?.key===key ? table.sort.direction==='asc'?'↑':'↓' : '↕'}
      </button>)}
      <button type="button" onClick={()=>{table.reset();clearSearch();}}>重置</button>
    </section>}
  </div>;
}

function providerRate({provider,authMode}:ProviderRow) {
  if (authMode!=='api') return null;
  const field=provider?.fields.find(item=>item.key==='providerRateMultiplier');
  const value=valueText(field?.value);
  return value ? Number(value) : null;
}

function ProviderEntry({phone, library, row, readOnly, expanded, onToggle, onOpen, onChanged}: {
  phone: boolean;
  library?:KeyData;
  row: ProviderRow;
  readOnly: boolean;
  expanded:boolean;
  onToggle:()=>void;
  onOpen: () => void;
  onChanged:(state:AgentManagementState)=>void;
}) {
  const provider = row.provider;
  const agent = row.state.agent;
  const agentId = agent.id;
  const enabled = provider?.enabled ?? row.environment?.enabled;
  const status = rowStatus(row, provider);
  const rate = library?.rate ?? providerRate(row);
  const rateField = !readOnly && row.authMode==='api' && provider?.fields.find(field=>field.key==='providerRateMultiplier'&&!field.readOnly);
  const rateButton = rateField&&provider&&<ProviderRateButton agent={row.state.agent} provider={provider} field={library?.info?.upstreamRate!=null?{...rateField,value:String(library.info.upstreamRate)}:rateField}/>;
  const editors=providerEditors(agent);
  const canOpen=!!editors || row.state.providerManagement?.editor==='api';
  const Models=editors?.accounts?.Models;
  const accountModels=Models&&(row.authMode==='account'||row.environment?.kind==='account');
  const account=accountManagementFor(agent.id);
  const balance = enabled && account && row.balanceId ? <account.AccountBalance
    mode={row.authMode} id={row.balanceId} phone={phone} readOnly={readOnly}/> : null;
  const action = readOnly ? '查看' : '编辑';
  const name = library?.displayName || provider?.name || row.name;
  const label = action+' '+name+' · '+agent.label;
  const state = <span className="agent-provider-status" title={enabled ? provider?.statusText : undefined}>
    <span className={`agent-management-dot ${enabled ? statusTone(provider?.status ?? (row.environment?.auth_mode ? 'ready' : 'unknown')) : 'unknown'}`}/>{status}
  </span>;
  const models = expanded && (accountModels
    ? <Models id={row.environment?.id??'native'} enabled={!!enabled}/>
    : row.state.providerManagement?.editor==='api' && provider ? <div className="provider-model-expansion">
      <ModelCatalogTable rows={storedApiModels(provider).filter(item=>provider.models.includes(item.model))
        .map(item=>({model:item.model,name:item.name,context:item.context_window,images:item.supportsImages,metadata:item}))}/>
    </div>
    : provider ? <ProviderModelsExpansion agentId={agentId} imagesInNativeConfig={editors?.imagesInNativeConfig} provider={provider} detected={[]} readOnly={readOnly||!canOpen} onChanged={onChanged}/> : null);
  const modelLabel = `Provider ${name} 的模型`;
  if(library?.needsSetup){
    return <tr className="library-setup"><TableSpanningCell columnCount={library.columnCount}>
      <div className="library-summary">
        <span>{name}</span>{state}
        <TableActions><TableActionButton aria-label={label} disabled={!canOpen} onClick={onOpen}>{action}</TableActionButton></TableActions>
      </div>
    </TableSpanningCell></tr>;
  }
  if(library && phone)return <PhoneKeyRow row={library} expanded={expanded} toggle={onToggle}
    balance={balance} rate={rateButton} actions={<button type="button" aria-label={label} disabled={!canOpen} onClick={onOpen}>{action}</button>}>
    {models}
  </PhoneKeyRow>;
  if(library)return <>
    <tr className="library-row">
      <td title={name}><span>{name}</span></td>
      <td>{library.protocol}</td>
      <UpstreamGroupCell group={library.group}/>
      <td title={provider?.models.join(' · ')}>{provider?.defaultModel||'—'}</td>
      <td className="agent-provider-rate" aria-label={rate!=null?rate+'×':undefined}>{rateButton??(rate==null?'—':rate+'×')}</td>
      <td>{state}</td><td className="agent-provider-balance">{balance??'—'}</td>
      <KeyUsageCells row={library}/>
      <td><TableActions><TableActionButton aria-label={(expanded?'收起':'展开')+modelLabel} aria-expanded={expanded} onClick={onToggle}>{expanded?'收起':'查看'}</TableActionButton><TableActionButton aria-label={label} disabled={!canOpen} onClick={onOpen}>{!readOnly&&<Pencil size={12}/>}{action}</TableActionButton></TableActions></td>
    </tr>
    {expanded&&<TableDetailRow columnCount={library.columnCount}>{library.account&&<div>上游账号：{library.account}</div>}<WalletUsageDetails name={name} data={library.info}/>{models}</TableDetailRow>}
  </>;
  if (phone) return <>
    <tr className="phone-account-row">
      <td title={name}><button type="button" className="phone-provider-main" aria-label={label} aria-haspopup="dialog" disabled={!canOpen} onClick={onOpen}>{name}</button></td>
      <td>{agent.label}</td>
      <td>{state}</td>
      <td><button type="button" className="phone-provider-models" aria-label={modelLabel} aria-expanded={expanded} onClick={onToggle}>{expanded?'收起':'查看'}</button></td>
    </tr>
    {expanded && <TableDetailRow columnCount={4}>
      <div className="phone-key-actions"><strong>{name}</strong><button type="button" disabled={!canOpen} onClick={onOpen}>{action}</button></div>
      <div>{row.auth} {rateButton??(rate!=null?rate+'×':'')} {balance}</div>
      {models}
    </TableDetailRow>}
  </>;
  return <Fragment><tr>
    <td><TableExpandButton expanded={expanded} label={modelLabel} onClick={onToggle}/></td>
    <td><strong title={name}>{name}</strong></td>
    <td title={agent.label}><span className="agent-provider-agent"><AgentIcon session={{agent_id:agentId}} className="agent-management-agent-icon"/>{agent.label}</span></td>
    <td>{row.auth}</td>
    <td title={row.connection}>{row.connection || '—'}</td>
    <td title={provider?.defaultModel||undefined}>{provider?.defaultModel||'—'}</td>
    <td className="agent-provider-rate" aria-label={rate!=null?`${rate}×`:undefined}>{rateButton||(rate==null?'—':`${rate}×`)}</td>
    <td>{state}</td>
    <td className="agent-provider-balance">{balance ?? '—'}</td>
    <td className="agent-provider-actions"><TableActions>
      <TableActionButton disabled={!canOpen} onClick={onOpen} aria-label={label}>{action==='编辑' && <Pencil size={12}/>}{action}</TableActionButton>
    </TableActions></td>
  </tr>
  {expanded&&<TableDetailRow columnCount={providerColumns.length+2}>{models}</TableDetailRow>}</Fragment>;
}

type ProviderDialog = {type:'add'; agentId:string; kind:string} |
  {type:'edit'; row:ProviderRow; accountDetails:boolean};

export function AgentManagementPanel({userId, readOnly = false, phone = false,administrator=false,usage}: {userId:string;usage?:React.ReactNode;readOnly?:boolean; phone?:boolean;administrator?:boolean}) {
  const client = useQueryClient();
  const [settingsPage,setSettingsPage] = useState<'api'|'accounts'|'models'|'customers'|'programs'>('api');
  const [expandedProviders,setExpandedProviders] = useState<Set<string>>(()=>new Set());
  const [dialog, setDialog] = useState<ProviderDialog | null>(null);
  const [dirty, setDirty] = useState(false);
  const [fileDirty, setFileDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const dialogStart = useRef<HTMLDivElement>(null);
  const catalog = useQuery({queryKey:['agent-management-list'],queryFn:api.agentManagement.list});
  const agents = catalog.data?.agents ?? [];
  const activeAgent = dialog?.type === 'edit' ? dialog.row.state.agent.id : dialog?.agentId;
  const states = useQueries({queries:agents.map(({agent}) => ({
    queryKey:['agent-management',agent.id],
    queryFn:()=>api.agentManagement.get(agent.id),
    enabled:dialog?.type === 'edit' && activeAgent === agent.id,
  }))});
  const providerActions=agents.flatMap(({agent})=>{
    const extension=providerEditors(agent)?.messages;
    return extension?[{agent,label:extension.label}]:[];
  });
  const catalogs=agents.flatMap(({agent})=>{
    const management=accountManagementFor(agent.id);
    return management&&!readOnly ? [{id:agent.id,label:agent.label,management}] : [];
  });
  const accounts=useQueries({queries:catalogs.map(({management})=>management.catalog())});
  const loadingAccounts=accounts.some(query=>query.isFetching);
  const allStates = agents.map(({state},index)=>states[index].data?.state ?? state);

  const live=allStates.flatMap(({agent,providers})=>accountManagementFor(agent.id)
    ? providers.map(provider=>({agentId:agent.id,provider})):[]);
  const liveProviders=useQueries({queries:live.map(({agentId,provider})=>liveProviderQuery(agentId,provider))});
  const providerStates=new Map(live.map(({agentId,provider},index)=>{
    const updated=liveProviders[index].data;
    return [agentId+':'+provider.id,updated?.id===provider.id ? updated : provider] as const;
  }));
  const providerRows: ProviderRow[] = allStates.flatMap(state=>{
    const managesAccounts = accountManagementFor(state.agent.id);
    const environments=accounts[catalogs.findIndex(source=>source.id===state.agent.id)]?.data?.environments??[];
    const providers: ProviderRow[] = state.providers.map(provider=>{
      const binding=managesAccounts?.environmentId(provider.id);
      const environment = binding ? environments.find(item=>item.id===binding) : undefined;
      const liveProvider = managesAccounts ? providerStates.get(state.agent.id+':'+provider.id) ?? provider : provider;
      const status=managesAccounts?.accountStatus(liveProvider,environment);
      const declared=liveProvider.authentication.mode;
      const mode=status?.mode??(declared==='api'||declared==='account'?declared:
        provider.managed&&!['native','official'].includes(provider.kind)?'api':null);
      return {
        key:`${state.agent.id}:${provider.id}`, state, provider:liveProvider, environment, name:liveProvider.name,
        connection:valueText(liveProvider.fields.find(field=>field.key==='baseUrl')?.value),
        auth:status?.label??(mode==='api'?'API Key':mode==='account'?'账号':provider.kind==='native'||provider.kind==='official'?'原生':'待检测'),
        authMode:mode,
        balanceId:binding,
      };
    });
    if (managesAccounts) for (const environment of environments.filter(item=>item.kind==='account')) providers.push({
      key:`${state.agent.id}:${environment.id}`,state,environment,name:environment.name,connection:environment.connection?.username,
      auth:environment.auth_mode==='api'?'API Key':environment.auth_mode==='account'?'账号':'SSH',
      authMode:environment.auth_mode,
      balanceId:environment.id,
    });
    return providers;
  });
  const accountRows = phone || readOnly || settingsPage!=='accounts' ? [] : providerRows.filter(row=>accountManagementFor(row.state.agent.id)&&row.authMode==='account'
    && (row.environment?.enabled ?? row.provider?.enabled));

  const accountIdentities=useQueries({queries:accountRows.map(row=>
    accountManagementFor(row.state.agent.id)!.identity(row.environment?.id??'native'))});
  const emailByRow = new Map(accountRows.map((row,index)=>[row.key,accountIdentities[index].data?.account?.email]));
  const rows = providerRows.map(row=>({...row,connection:emailByRow.get(row.key)||row.connection}));
  const [search,setSearch]=useState('');
  const term=search.trim().toLowerCase();
  const isApi=(row:ProviderRow)=>!!row.provider&&(row.authMode==='api'||row.authMode==null&&row.provider.fields.some(f=>f.key==='envKey'&&f.configured));
  const pageRows=rows.filter(row=>!isApi(row));
  const matches=term?pageRows.filter(row=>[row.name,row.connection,row.state.agent.label,row.provider?.id,...row.provider?.models??[]]
    .some(value=>value?.toLowerCase().includes(term))):pageRows;
  const table = useTableModel(matches, providerColumns);
  const searchBox=<input type="search" className="provider-search" aria-label="搜索 Provider" placeholder="名称、引擎、地址或模型" value={search} onChange={event=>setSearch(event.target.value)}/>;
  const engines=agents.filter(({agent})=>catalog.data?.apiEngines?.includes(agent.id)??true).map(({agent})=>agent);
  const confirmDiscard = () => !dirty && !fileDirty || window.confirm('有未保存的修改，确定丢弃吗？');
  const finish = () => {
    setDialog(null);
    setDirty(false);
    setFileDirty(false);
    setBusy(false);
  };
  const close = () => { if (!busy && confirmDiscard()) finish(); };
  useEffect(()=>{
    if (!dirty && !fileDirty) return;
    const protect = (event:BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload',protect);
    return ()=>window.removeEventListener('beforeunload',protect);
  },[dirty,fileDirty]);
  const refresh = () => {
    void client.invalidateQueries({queryKey:['projects']});
    void catalog.refetch();
    accounts.forEach(query=>void query.refetch());
    states.forEach(query=>{ if (query.data) void query.refetch(); });
    void client.invalidateQueries({queryKey:['agent-provider']});
    for(const {management} of catalogs)management.refresh(client);
  };
  const editRow = dialog?.type === 'edit' ? rows.find(row=>row.key===dialog.row.key) ?? dialog.row : null;
  const editProvider = editRow?.state.providers.find(provider=>provider.id===editRow.provider?.id);
  const editEnvironment = editRow?.environment;
  const editors=providerEditors(dialog?.type==='add'?{id:dialog.agentId}:editRow?.state.agent);
  const management=accountManagementFor((dialog?.type==='add'?dialog.agentId:editRow?.state.agent.id)??'');
  const Login=dialog?.type==='add'?management?.login(dialog.kind):undefined;
  const MessagesEditor=editors?.messages?.Editor, AccountEditor=editors?.accounts?.Editor, AccountDetails=editors?.accounts?.Details;
  const editNativeApi = editProvider?.id==='native' && editRow?.authMode==='api';
  const title = editRow ? `${readOnly ? '查看' : '编辑'} Provider · ${editRow.name}`
    : dialog?.type==='add' && dialog.kind==='api' ? '添加 '+editors?.messages?.label : '添加官方账号';
  const toggleDetails = () => {
    if (dialog?.type !== 'edit' || busy || !confirmDiscard()) return;
    setDirty(false);
    setFileDirty(false);
    setDialog({...dialog,accountDetails:!dialog.accountDetails});
  };
  const showModels=settingsPage==='models';
  const entry = (row:ProviderRow,library?:KeyData)=><ProviderEntry phone={phone} library={library} key={row.key} row={row} readOnly={readOnly} expanded={expandedProviders.has(row.key)}
        onToggle={()=>setExpandedProviders(current=>{const next=new Set(current);if(next.has(row.key))next.delete(row.key);else next.add(row.key);return next;})}
        onChanged={state=>client.setQueryData(['agent-management',state.agent.id],{state})}
        onOpen={()=>setDialog({type:'edit',row,accountDetails:readOnly||row.authMode==='account'||row.environment?.kind==='account'})}/>;
  const entries=table.rows.map(row=>entry(row));
  const legacy=rows.filter(isApi).map(row=>({
    id:row.key, provider:row.provider!, origin:row.state.agent.label, status:rowStatus(row),
    balanceId:row.balanceId, content:(key:KeyData)=>entry(row,key),
  }));
  const emptyMessage = pageRows.length ? '没有符合筛选条件的 Provider' : '暂无配置';
  const add = catalog.isPending || !catalogs.length ? undefined : ()=>setDialog({type:'add',agentId:catalogs[0].id,kind:'account'});
  const pages=<div className="agent-management-tabs" role="tablist" aria-label="Agent 配置页面">
    {([['api','API 上游'],['accounts','官方账号'],['models','模型资料']] as const).map(([id,label])=>
      <button type="button" key={id} role="tab" aria-selected={settingsPage===id} onClick={()=>{setSettingsPage(id);setSearch('');}}>{label}</button>)}
    {administrator&&!readOnly&&<button type="button" role="tab" aria-selected={settingsPage==='customers'} onClick={()=>setSettingsPage('customers')}>模型 API</button>}
    <button type="button" role="tab" aria-label="Agent 程序" aria-selected={settingsPage==='programs'} onClick={()=>setSettingsPage('programs')}><span className="program-tab-prefix">Agent </span>程序</button>
  </div>;
  const tabs=phone ? <div className="phone-provider-nav">{pages}{usage}</div> : pages;
  if(settingsPage==='programs')return <div className="agent-management-page">
    <AgentPrograms userId={userId} navigation={tabs} canManage={administrator && !readOnly} canEdit={!readOnly}/>
  </div>;
  if(settingsPage==='customers'&&administrator&&!readOnly)return <div className="agent-management-page">{tabs}<CustomerKeys/></div>;
  const navigation=<>
    {tabs}
    {!showModels && !phone && <div className="agent-provider-toolbar">
      {searchBox}
      <span aria-live="polite">{table.rows.length} 个 Provider</span>
      <button type="button" className="agent-management-button" onClick={refresh} disabled={catalog.isFetching || loadingAccounts}>
        <RefreshCw size={13} className={catalog.isFetching || loadingAccounts ? 'animate-spin' : undefined}/>重新检测
      </button>
      {add && <button type="button" className="agent-management-button agent-management-button-primary" onClick={add}>
        <Plus size={14}/>添加官方账号
      </button>}
    </div>}
  </>;
  return <div className="agent-management-page">
    {settingsPage==='api'?<>
      <UpstreamLibrary phone={phone} nav={tabs} addProvider={!readOnly && providerActions.map(({agent,label})=><button type="button" className="agent-management-button"
        key={agent.id} onClick={()=>setDialog({type:'add',agentId:agent.id,kind:'api'})}>{label}</button>)} readOnly={readOnly} upstreams={catalog.data?.upstreams??[]} legacy={legacy} engines={engines}
        refresh={refresh} loading={catalog.isFetching} renderKey={props=><ApiProviderForm shared={props} agentId="" current={props.current}
          readOnly={readOnly} onClose={finish} onEditingChange={props.onEditingChange} onBusyChange={props.onBusyChange}/>}/>
      {catalog.isError&&<div role="alert" className="agent-management-error-box">{catalog.error.message}</div>}
    </>:phone&&!showModels ? <>{tabs}<PhoneProviderTools addLabel="添加官方账号" search={searchBox} clearSearch={()=>setSearch('')} table={table} refreshing={catalog.isFetching || loadingAccounts} refresh={refresh} add={add}/></>
      : <AgentModelInformation navigation={navigation} active={showModels}/>}
    {!showModels&&<>
    {settingsPage!=='api'&&<>
    {accounts.map((query,index)=>query.isError&&<div key={catalogs[index].id} className="agent-management-error-box" role="alert">
      <CircleAlert size={14}/>读取 {catalogs[index].id} 账号 Provider 失败
      <TableActionButton onClick={()=>void query.refetch()}>重试</TableActionButton>
    </div>)}
    {phone ? catalog.isPending ? <p role="status">正在读取 Provider…</p>
      : catalog.isError ? <div role="alert" className="agent-management-error-box">{catalog.error.message}<button onClick={refresh}>重试</button></div>
      : !table.rows.length ? <p role="status">{emptyMessage}</p>
      : <TableFrame label="Agent Provider" className="phone-key-wrap" fitWidth tableClassName="phone-account-table" pagination={false}
          header={<><th>账号</th><th>引擎</th><th>状态</th><th>操作</th></>}>{entries}</TableFrame>
      : <DataTable label="Agent Provider" model={table} actions actionsWidth={80} expandable minWidth={880} resetPageKey={term} className="agent-provider-table"
        loading={catalog.isPending} error={catalog.isError ? catalog.error.message : undefined} onRetry={refresh}
        empty={!table.rows.length} emptyMessage={emptyMessage}>{entries}</DataTable>}
    </>}
    {dialog && <Dialog appearance="manager" className="agent-provider-dialog" title={title} size="image" width={1160}
      maxWidth="calc(100vw - 32px)" busy={busy} onClose={close} initialFocus={dialogStart}
      actions={dialog.type==='edit' && providerEditors(editRow?.state.agent)?.accounts &&
        (editEnvironment?.kind==='account'||editProvider?.id==='native'&&!editNativeApi) && !dialog.accountDetails &&
        <button type="button" className="agent-management-button" disabled={busy} onClick={toggleDetails}>配置文件与状态</button>}>
      <div ref={dialogStart} tabIndex={-1} className="agent-provider-dialog-content">
      {dialog.type==='add' ? <>
        <div className="agent-provider-dialog-options">
          {management && catalogs.length>1 && <label className="agent-management-field"><span>Agent</span>
            <select value={dialog.agentId} disabled={busy} onChange={event=>{
              if(confirmDiscard()){setDirty(false);setDialog({...dialog,agentId:event.target.value,kind:'account'});}
            }}>{catalogs.map(({id,label})=><option key={id} value={id}>{label}</option>)}</select></label>}
          {management && <label className="agent-management-field"><span>接入类型</span><select aria-label="Provider 接入类型" value={dialog.kind} disabled={busy} onChange={event=>{
            if (confirmDiscard()) { setDirty(false); setDialog({...dialog,kind:event.target.value}); }
          }}>{management?.options.map(([id,label])=><option value={id} key={id}>{label}</option>)}</select></label>}
        </div>
        {dialog.kind==='api'&&MessagesEditor?<MessagesEditor readOnly={readOnly} inDialog onSaved={finish} onDirtyChange={setDirty} onBusyChange={setBusy}/>
          : dialog.kind==='account' && AccountEditor ? <AccountEditor inDialog onSaved={finish} onDirtyChange={setDirty} onBusyChange={setBusy}/>
          : Login && createElement(Login, {agentId:dialog.agentId, readOnly, onConnected:finish, onBusyChange:setBusy})}
      </> : editRow && <>
        {editRow.state.providerManagement?.editor==='api' && editProvider ?
          <ApiProviderForm key={editRow.key} agentId={editRow.state.agent.id} current={editProvider}
            readOnly={readOnly} onClose={finish} onEditingChange={setDirty} onBusyChange={setBusy}/>
          : MessagesEditor && editProvider ?
          <MessagesEditor key={editRow.key} provider={editProvider} readOnly={readOnly} inDialog onSaved={finish} onDirtyChange={setDirty} onBusyChange={setBusy}/>
          : AccountDetails && dialog.accountDetails && (editEnvironment?.kind==='account' || editProvider?.id==='native' && !editNativeApi) ?
            <AccountDetails key={editRow.key} environment={editEnvironment ?? {id:'native',name:editRow.name,kind:'native',enabled:editProvider!.enabled,allowed_user_ids:null}} readOnly={readOnly} onDirtyChange={setFileDirty} nativeInfo={editProvider} onNativeEdit={toggleDetails}/>
          : AccountEditor && editEnvironment?.kind==='account' ?
            <AccountEditor key={editRow.key} environment={editEnvironment} readOnly={readOnly} inDialog onSaved={finish} onRemoved={finish} onDirtyChange={setDirty} onBusyChange={setBusy}/>
          : management && editProvider && <management.ProviderEditor key={editRow.key} agentId={editRow.state.agent.id} provider={editProvider}
            defaults={editRow.state.defaults ?? []} nativeApi={editNativeApi} apiMode={editRow.authMode==='api'} accountMode={editRow.authMode==='account'} readOnly={readOnly}
            onDirtyChange={setDirty} onFileDirtyChange={setFileDirty} onBusyChange={setBusy} onRemoved={finish}/>}
      </>}
      </div>
    </Dialog>}
    </>}
  </div>;
}
