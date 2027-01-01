import {metricText} from './metric-text';
import {quotaColor} from '../lib/quota-color';
import {queryOptions} from '@tanstack/react-query';
import {valueText, statusLabel, statusTone, OperationStatus, liveProviderQuery, refreshProviderCatalog, refreshRateQueries, recognizedProtocol} from './ProviderEditorFields';
import {formatDisplayTimestamp, estimatedServerNow} from '../lib/display-clock';
import {ProviderDeleteDialog} from './ProviderDeleteDialog';
import {ModelCatalogTable, ProviderModelActions} from './ModelCatalogTable';
import {modelCapabilitiesPayload, modelImageOverridesPayload} from './ModelPricing';
import {StatusToggle} from './StatusToggle';
import {DefaultModelSelect, ProviderAdvancedSettings, ProviderConnectionFields} from './ProviderConnectionFields';
import {GrokSubscriptionLogin} from './GrokSubscriptionLogin';
import {GeminiSubscriptionLogin} from './GeminiSubscriptionLogin';
import {useProviderUsage} from '../lib/use-provider-usage';
import {useCodexAccountQuota} from './codex-account-status';
import {ConfigFileTable} from './ConfigFileTable';
import type {CodexEngineBalance, CodexEnvironment} from '../lib/api';
import {BalanceSummary} from './CodexEngineBalance';
import {useEffect, useRef, useState} from "react";
import {useMutation, useQuery, useQueryClient} from "@tanstack/react-query";
import {Activity, Check, ChevronRight, FileCode2, Info, Loader2, Plus, RefreshCw, Save, ShieldCheck, Trash2} from "lucide-react";
import {api, fetchJSON, type AgentConfigFile, type AgentManagementField, type AgentProviderState, type DetectedAgentModel, type AgentOperationProgress} from "../lib/api";
import {Dialog} from "./Dialog";

const splitLines = (value: string) =>
  value
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
const splitArgumentLines = (value: string) =>
  value
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean);

function InfoTip({ text }: { text: string }) {
  return (
    <span
      className="agent-management-info-tip"
      role="note"
      tabIndex={0}
      aria-label={text}
      title={text}
    >
      <Info size={11} aria-hidden="true" />
    </span>
  );
}

function FieldEditor({
  field,
  value,
  onChange,
  disabled,
  compact=false,
}: {
  field: AgentManagementField;
  value: string;
  onChange: (value: string | boolean | string[]) => void;
  disabled?: boolean;
  compact?:boolean;
}) {
  const displayValue =
    field.type === "password" && field.configured && value !== "configured"
      ? ""
      : value;
  const help =
    field.description ||
    (field.required ? `${field.label}为必填项。` : `${field.label}。`);
  return (
    <label
      className={`agent-management-field agent-management-field-${field.key}`}
      title={help}
    >
      <span>
        {field.label}
        {field.required && <b aria-label="必填">*</b>}
        {!compact&&<InfoTip text={help} />}
        {field.configured && (
          <small className="agent-management-configured">已配置</small>
        )}
      </span>
      {field.type === "string-list" ? (
        <textarea
          aria-label={field.label}
          title={help}
          rows={compact?1:field.key === "launchArgs" ? 4 : 3}
          value={value}
          disabled={disabled}
          placeholder={field.placeholder}
          onChange={(event) => onChange(splitLines(event.target.value))}
        />
      ) : field.type === "select" ? (
        <select
          aria-label={field.label}
          title={help}
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        >
          {field.options?.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      ) : field.type === "toggle" ? (
        <span className="agent-management-toggle">
          <StatusToggle
            aria-label={field.label}
            title={help}
            checked={value === "true"}
            disabled={disabled}
            onChange={(event) => onChange(event.target.checked)}
          />
        </span>
      ) : (
        <input
          aria-label={field.label}
          title={help}
          type={field.type === "password" ? "password" : "text"}
          value={displayValue}
          placeholder={field.placeholder}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      {!compact&&field.description && <small>{field.description}</small>}
    </label>
  );
}


function AgentDefaultsEditor({
  agentId,
  defaults,
  readOnly,
  onDirtyChange,
}: {
  agentId: string;
  defaults: AgentManagementField[];
  readOnly: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const dirtyRef = useRef(onDirtyChange);
  useEffect(() => { dirtyRef.current = onDirtyChange; }, [onDirtyChange]);
  const editable = defaults.filter((field) => !field.readOnly);
  const initial = () =>
    Object.fromEntries(
      editable.map((field) => [field.key, valueText(field.value)]),
    );
  const initialKey = JSON.stringify(initial());
  const [values, setValues] = useState<Record<string, string>>(initial);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    const original = JSON.parse(initialKey) as Record<string, string>;
    dirtyRef.current(
      Object.keys(original).some((key) => values[key] !== original[key]),
    );
  }, [initialKey, values]);
  const save = useMutation({
    mutationFn: () =>
      api.agentManagement.updateDefaults(
        agentId,
        Object.fromEntries(
          editable.map((field) => [
            field.key,
            field.type === "string-list"
              ? splitLines(values[field.key] || "")
              : values[field.key] || "",
          ]),
        ),
      ),
    onSuccess: (result) => {
      queryClient.setQueryData(["agent-management", agentId], {
        state: result.state,
      });
      void queryClient.invalidateQueries({
        queryKey: ["agent-management-list"],
      });
      void queryClient.invalidateQueries({
        queryKey: ["conversation-controls"],
      });
      setSaved(true);
      onDirtyChange(false);
      setTimeout(() => setSaved(false), 1800);
    },
  });
  if (!editable.length) return null;
  return (
    <section className="agent-management-section agent-management-defaults">
      <div className="agent-management-section-title">
        <div>
          <h4>会话默认值</h4>
          <p>保存后用于新会话；当前会话不受影响。</p>
        </div>
      </div>
      <div className="agent-management-form">
        {editable.map((field) => (
          <FieldEditor
            key={field.key}
            field={field}
            value={values[field.key] || ""}
            disabled={readOnly}
            onChange={(value) =>
              setValues((current) => ({
                ...current,
                [field.key]: Array.isArray(value)
                  ? value.join("\n")
                  : String(value),
              }))
            }
          />
        ))}
      </div>
      {!readOnly && (
        <div className="agent-management-actions">
          <button
            type="button"
            className="agent-management-button agent-management-button-primary"
            disabled={save.isPending}
            onClick={() => save.mutate()}
          >
            {save.isPending ? (
              <Loader2 size={13} className="animate-spin" />
            ) : saved ? (
              <Check size={13} />
            ) : (
              <Save size={13} />
            )}
            {saved ? "已保存" : "保存默认值"}
          </button>
        </div>
      )}
      <OperationStatus
        busy={save.isPending}
        message="正在保存 Agent 默认值…"
        successMessage="Agent 默认值已保存"
        error={save.isError ? save.error : undefined}
        success={saved}
      />
    </section>
  );
}

function ConfigFileEditor({
  agentId,
  file,
  readOnly,
  active,
  onDirtyChange,
}: {
  agentId: string;
  file: AgentConfigFile;
  readOnly: boolean;
  active: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["agent-config-file", agentId, file.path],
    queryFn: () =>
      api.agentManagement.readFile(agentId, file.path, file.writable === false),
    enabled: active,
  });
  const [draftEdit, setDraftEdit] = useState<{source:string; value:string}>();
  const original = query.data?.file.content ?? "";
  const draft = draftEdit?.source === original ? draftEdit.value : original;
  const loaded = !!query.data;
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    onDirtyChange(
      active && loaded && !!query.data && draft !== query.data.file.content,
    );
  }, [active, draft, loaded, onDirtyChange, query.data]);
  const save = useMutation({
    mutationFn: () =>
      api.agentManagement.writeFile(agentId, {
        path: file.path,
        content: draft,
        expectedContent: query.data?.file.content ?? "",
      }),
    onSuccess: (result) => {
      setSaved(true);
      queryClient.setQueryData(
        ["agent-config-file", agentId, file.path],
        result,
      );
      setDraftEdit(undefined);
      void queryClient.invalidateQueries({
        queryKey: ["agent-management", agentId],
      });
      void queryClient.invalidateQueries({
          queryKey: ["conversation-controls"],
        });
      setTimeout(() => setSaved(false), 1800);
    },
  });
  if (!active) return null;
  return (
    <section
      className="agent-management-file"
      aria-label={`${file.description} 编辑器`}
    >
      <header
        className="agent-management-file-heading"
        title={file.purpose || file.description}
      >
        {file.sensitive ? <ShieldCheck size={15} /> : <FileCode2 size={15} />}
        <span>
          <strong>{file.description}</strong>
          <code>{file.path}</code>
        </span>
        <span className="agent-management-file-format">{file.format}</span>
      </header>
      <div className="agent-management-file-body">
        {query.isPending ? (
          <div className="agent-management-loading">
            <Loader2 size={14} className="animate-spin" />
            读取文件…
          </div>
        ) : query.isError ? (
          <p role="alert" className="agent-management-error">
            {query.error.message}
          </p>
        ) : (
          <textarea
            aria-label={`${file.description} 内容`}
            spellCheck={false}
            value={draft}
            onChange={(event) => {
              setDraftEdit({source:original,value:event.target.value});
              setSaved(false);
            }}
          />
        )}
        {file.writable === false && (
          <p className="agent-management-hint">
            敏感文件以只读方式查看，不能在此修改。
          </p>
        )}
        {file.exists === false && (
          <p className="agent-management-hint">
            文件尚不存在。保存后会在对应目录创建。
          </p>
        )}
        <OperationStatus
          busy={save.isPending}
          message="正在写入配置文件…"
          successMessage="配置文件已写入"
          error={save.isError ? save.error : undefined}
          success={saved}
        />
        {!readOnly && file.writable !== false && loaded && (
          <div className="agent-management-file-actions">
            <button
              type="button"
              className="agent-management-button agent-management-button-primary"
              disabled={save.isPending || draft === query.data?.file.content}
              onClick={() => save.mutate()}
            >
              {save.isPending ? (
                <Loader2 size={13} className="animate-spin" />
              ) : saved ? (
                <Check size={13} />
              ) : (
                <Save size={13} />
              )}
              {saved ? "已写入" : "保存文件"}
            </button>
            <button
              type="button"
              className="agent-management-button"
              disabled={save.isPending}
              onClick={() => {
                if (
                  loaded &&
                  query.data &&
                  draft !== query.data.file.content &&
                  !window.confirm("放弃此文件的未保存修改并重新读取吗？")
                )
                  return;
                setDraftEdit(undefined);
                void query.refetch();
              }}
            >
              <RefreshCw size={13} />
              重新读取
            </button>
            <span>
              保存后自动重启对应 Engine，当前会话不会自动迁移。
            </span>
          </div>
        )}
      </div>
    </section>
  );
}

function ConfigFiles({
  agentId,
  files,
  readOnly,
  onDirtyChange,
}: {
  agentId: string;
  files: AgentConfigFile[];
  readOnly: boolean;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const [selectedPath, setSelectedPath] = useState("");
  const selected = files.find((file) => file.path === selectedPath);
  return (
    <>
      <ConfigFileTable rows={files.map(file=>({
        label:file.description,
        path:file.path,
        format:file.format,
        status:`${file.exists?'已存在':'未创建'}${file.sensitive?' · 受保护':file.writable===false?' · 只读':''}`,
        description:file.purpose,
      }))} onOpen={file=>{
        onDirtyChange(false);
        setSelectedPath(file.path);
      }}/>
      {selected && (
        <Dialog appearance="manager"
          title={selected.description}
          size="lg"
          width={980}
          onClose={() => setSelectedPath("")}
        >
          <ConfigFileEditor key={selected.path}
            agentId={agentId}
            file={selected}
            readOnly={readOnly}
            active
            onDirtyChange={onDirtyChange}
          />
        </Dialog>
      )}
    </>
  );
}

export function ProviderEditor({
  agentId,
  provider: initialProvider,
  defaults,
  readOnly,
  onDirtyChange,
  onFileDirtyChange,
  onBusyChange,
  onRemoved,
  nativeApi = false,
  apiMode = false,
  accountMode = false,
}: {
  agentId: string;
  provider: AgentProviderState;
  defaults: AgentManagementField[];
  readOnly: boolean;
  onDirtyChange: (dirty: boolean) => void;
  onFileDirtyChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
  onRemoved: () => void;
  nativeApi?: boolean;
  apiMode?: boolean;
  accountMode?: boolean;
}) {
  const queryClient = useQueryClient();
  const usage=useProviderUsage(initialProvider.id==='native'?'native':'provider:'+initialProvider.id);
  const [provider,setProvider]=useState(initialProvider);
  const grokMode = provider.authentication.mode === 'grok' || provider.authentication.method.startsWith('Grok 订阅');
  const geminiMode = provider.authentication.mode === 'gemini' || provider.authentication.method.startsWith('Gemini 订阅');
  const [renameOpen,setRenameOpen]=useState(false);
  const [renameValue,setRenameValue]=useState(initialProvider.name);
  const [renameError,setRenameError]=useState('');
  const rename=useMutation({
    mutationFn:(name:string)=>api.agentManagement.updateProvider(agentId,initialProvider.id,{name}),
    onSuccess:(result)=>{
      queryClient.setQueryData(["agent-management",agentId],{state:result.state});
      const updated=result.state.providers.find(item=>item.id===initialProvider.id);
      if(updated){
        queryClient.setQueryData(["agent-provider",agentId,initialProvider.id],updated);
        setProvider(updated);
        setDisplayName(updated.name);
      }
      refreshProviderCatalog(queryClient, agentId);
      void queryClient.invalidateQueries({queryKey:["codex-environment-management"]});
      void queryClient.invalidateQueries({queryKey:["session-environments"]});
      setRenameOpen(false);setRenameError('');
    },
    onError:(failure:Error)=>setRenameError(failure.message),
  });

  const [displayName,setDisplayName]=useState(provider.name);
  const liveProvider = useQuery(liveProviderQuery(agentId, provider)).data;
  const providerFields = (value:AgentProviderState) =>
    Object.fromEntries(
      value.fields.map((field) => [
        field.key,
        field.type === "password" && field.configured
          ? ""
          : valueText(field.value),
      ]),
    );
  const [fields, setFields] = useState<Record<string, string>>(() => providerFields(provider));
  const [saveApiKey, setSaveApiKey] = useState(false);
  const rateField = apiMode ? provider.fields.find(field=>field.key==='providerRateMultiplier') : undefined;
  const rate = fields.providerRateMultiplier?.trim() ?? '';
  const rateChanged = !!rateField && !rateField.readOnly && rate!==valueText(rateField.value);
  const initialFields = providerFields(provider);
  const [selectedModels, setSelectedModels] = useState<string[]>(
    provider.models,
  );
  const managedModels=provider.id!=='native'||nativeApi;
  const [defaultsDirty,setDefaultsDirty]=useState(false);
  const [manualModel,setManualModel]=useState('');
  const modelConfigs=useQuery({queryKey:['agent-model-configs',agentId,provider.id],
    queryFn:()=>api.agentManagement.modelConfigs(agentId),enabled:managedModels,retry:false});
  const [modelEdits,setModelEdits]=useState<Record<string,{contextWindow?:string;supportsImages?:boolean}>>({});
  const modelEditsDirty=Object.keys(modelEdits).length>0;
  type ProviderProbeResult = {models:DetectedAgentModel[];protocol?:'responses'|'chat_completions'|'gemini'};
  const [probeResult,setProbeResult]=useState<ProviderProbeResult>();
  const connectionChanged=fields.baseUrl?.trim()!==initialFields.baseUrl?.trim()||saveApiKey;
  const rateOnly = rateChanged && !modelEditsDirty && !probeResult && !saveApiKey && displayName.trim()===provider.name &&
    JSON.stringify(selectedModels)===JSON.stringify(provider.models) &&
    provider.fields.every(field=>field.key==='providerRateMultiplier'||fields[field.key]===initialFields[field.key]);
  const availableModels = splitLines(fields.models || '');
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [runtimeOpen,setRuntimeOpen]=useState(false),[filesOpen,setFilesOpen]=useState(false);
  const [operationTitle,setOperationTitle]=useState('');
  const [engineOperation, setEngineOperation] = useState<{
    busy: boolean;
    message: string;
    progress: number;
    success: boolean;
    error: string;
  }>({
    busy: false,
    message: "",
    progress: 0,
    success: false,
    error: "",
  });
  useEffect(() => {
    const original = providerFields(provider);
    onDirtyChange(defaultsDirty||provider.fields.some(field=>fields[field.key]!==original[field.key])||
      displayName!==provider.name||saveApiKey||modelEditsDirty||!!probeResult||
      JSON.stringify(selectedModels)!==JSON.stringify(provider.models));
  }, [defaultsDirty,fields, provider, displayName,saveApiKey,selectedModels,modelEditsDirty,probeResult,onDirtyChange]);
  const beginEngineOperation = (title: string, message: string) => {
    setOperationTitle(title);
    setError("");
    setSaved(false);
    setEngineOperation({
      busy: true,
      message,
      progress: 0,
      success: false,
      error: "",
    });
  };
  const recordEngineProgress = (progress: AgentOperationProgress) => {
    setEngineOperation((current) => ({
      ...current,
      message: progress.message,
      progress: Math.max(current.progress, progress.progress),
    }));
  };
  const update = useMutation({
    mutationFn: async () => {
      setError("");
      setSaved(false);
      if (rateOnly) {
        const {state} = await api.agentManagement.updateProvider(agentId, provider.id, {
          fields: {providerRateMultiplier:rate},
        });
        return {provider:state.providers.find(item=>item.id===provider.id),state,nextModels:selectedModels,nextDefault:fields.defaultModel||''};
      }
      beginEngineOperation('Provider 保存进度', '正在校验 Provider 配置…');
      // A new endpoint or key still needs protocol validation. Editing a saved
      // model with the current credentials can use the persisted connection.
      const discovery=probeResult??(connectionChanged?await probeModels():undefined);
      if(discovery&&!discovery.models.length)throw Error('Provider 未返回可用模型，当前配置未保存');
      const discovered=discovery?.models.map(model=>model.model)??[];
      const retained=selectedModels.filter(model=>discovered.includes(model));
      const nextModels=managedModels
        ? connectionChanged&&!probeResult ? retained.length?retained:discovered : selectedModels
        : discovered.length ? discovered : availableModels;
      if(!nextModels.length)throw Error('请至少启用一个模型');
      const configuredDefault=fields.defaultModel||provider.defaultModel||'';
      const nextDefault=nextModels.includes(configuredDefault)?configuredDefault:nextModels[0];
      const options=[...new Set([...(!connectionChanged||probeResult?modelRows.map(row=>row.model):[]),...discovered,...nextModels])];
      const patches=Object.entries(modelEdits).filter(([model])=>options.includes(model));
      const contextOverrides=patches.flatMap(([model, patch])=>patch.contextWindow===undefined?[]:
        [[model,patch.contextWindow===''?null:{context_window:Number(patch.contextWindow)}]]);
      const detectedProtocol=discovery?.protocol;
      const result=await api.agentManagement.updateProviderStream(agentId, provider.id, {
        ...(managedModels&&displayName.trim()!==provider.name?{name:displayName.trim()} : {}),
        ...(provider.fields.some((field) => field.key === "envKey") &&
        saveApiKey
          ? { apiKey: fields.envKey || "" }
          : {}),
        fields: {...Object.fromEntries(
          provider.fields.filter(field=>field.key!=='providerRateMultiplier').map((field) => [
            field.key,
            field.key === "envKey"
              ? ""
              : field.key === "models"
                ? nextModels
                : field.key === 'defaultModel'
                  ? nextDefault
                : field.type === "string-list"
                  ? field.key === "launchArgs"
                    ? splitArgumentLines(fields[field.key] || "")
                    : splitLines(fields[field.key] || "")
                  : fields[field.key] || "",
          ]),
        ),...(managedModels?{availableModels:options}:{}),...modelCapabilitiesPayload(discovery?.models??[]),
          ...modelImageOverridesPayload(patches.map(([model,patch])=>({model,...patch}))),
          ...(contextOverrides.length?{modelContextOverrides:JSON.stringify(Object.fromEntries(contextOverrides))}:{}),
          ...(detectedProtocol?{protocol:detectedProtocol}:{}),...(rateChanged?{providerRateMultiplier:rate}:{})},
      }, recordEngineProgress);
      return {provider:result.provider,state:undefined,nextModels,nextDefault};
    },
    onSuccess: async ({provider:updated,state,nextModels,nextDefault}) => {
      if (updated) {
        queryClient.setQueryData(["agent-provider", agentId, provider.id], updated);
        setProvider(updated);
        setFields(providerFields(updated));
        setDisplayName(updated.name);
      }
      if (state) queryClient.setQueryData(["agent-management", agentId], {state});
      else void queryClient.invalidateQueries({queryKey:["agent-management", agentId]});
      await queryClient.invalidateQueries({queryKey:['agent-model-configs',agentId]});
      if (rateChanged) refreshRateQueries(queryClient);
      refreshProviderCatalog(queryClient, agentId);
      void queryClient.invalidateQueries({
        queryKey: ["conversation-controls"],
      });
      setSaved(!!state);
      setSaveApiKey(false);
      setSelectedModels(updated?.models??nextModels);
      if (!state) {
        setModelEdits({});
        detect.reset();
        setProbeResult(undefined);
        if (!updated) setFields(current=>({...current,defaultModel:nextDefault}));
      }
      setEngineOperation((current) => ({
        ...current,
        busy: false,
        success: !state,
        message: updated?.enabled===false ? "Provider 已保存，Engine 已停用" : provider.id==='native'&&!connectionChanged ? "Provider 配置已保存" : "Provider 已保存，Engine 已重启",
        progress: 100,
      }));
      setTimeout(() => setSaved(false), 1800);
    },
    onError: (failure: Error) => {
      setError(failure.message);
      setEngineOperation((current) => ({
        ...current,
        busy: false,
        success: false,
        error: failure.message,
      }));
    },
  });
  const changeEngineState = async (
    operation: "start" | "stop" | "restart",
  ) => {
    if (
      provider.id === "native" &&
      operation !== "start" &&
      !window.confirm(
        "原生 Codex Engine 由所有原生会话共享。此操作会断开现有连接并中断正在执行的请求，确定继续吗？",
      )
    )
      return;
    beginEngineOperation("Engine 操作进度", "正在准备 Engine 操作…");
    try {
      const result = await api.agentManagement.providerActionStream(
        agentId,
        provider.id,
        operation,
        recordEngineProgress,
      );
      queryClient.setQueryData(
        ["agent-provider", agentId, provider.id],
        result.provider,
      );
      refreshProviderCatalog(queryClient, agentId);
      void queryClient.invalidateQueries({
        queryKey: ["conversation-controls"],
      });
      void usage.refetch();
      setEngineOperation((current) => ({
        ...current,
        busy: false,
        success: true,
        message: operation==='restart'?"Engine 已重启":operation==='start'?"Engine 已就绪":"Engine 操作完成",
        progress: 100,
      }));
    } catch (failure) {
      setEngineOperation((current) => ({
        ...current,
        busy: false,
        success: false,
        error:
          failure instanceof Error ? failure.message : "Engine 操作失败",
      }));
    }
  };
  const remove = useMutation({
    mutationFn: () => api.agentManagement.deleteProvider(agentId, provider.id),
    onSuccess: (result) => {
      queryClient.setQueryData(["agent-management", agentId], {state: result.state});
      refreshProviderCatalog(queryClient, agentId);
      void queryClient.invalidateQueries({
        queryKey: ["conversation-controls"],
      });
      setDeleteOpen(false);
      onRemoved();
    },
    onError: (failure: Error) => setError(failure.message),
  });
  const probeModels = async (): Promise<ProviderProbeResult> => {
    const endpoint=fields.baseUrl?.trim();
    const options={providerId:provider.id,...(provider.id!=='native'||connectionChanged||provider.authentication.mode==='uninitialized'
      ? {endpoint,apiKey:fields.envKey||undefined} : {})};
    const result=(provider.id!=='native'||nativeApi&&connectionChanged)
      ? await api.agentManagement.detectProvider(agentId,options)
      : await api.agentManagement.detectModels(agentId,options);
    if(!result.models.length)throw Error('Provider 未返回可用模型');
    return result;
  };
  const detect = useMutation({
    onMutate:()=>setError(''),
    mutationFn:probeModels,
    onSuccess:result=>{
      setProbeResult(result);
      const discovered=[...new Set(result.models.map(item=>item.model))];
      if(!managedModels||connectionChanged){
        const retained=selectedModels.filter(model=>discovered.includes(model));
        const next=managedModels&&retained.length?retained:discovered;
        setSelectedModels(next);
        setFields(current=>({...current,models:discovered.join('\n'),defaultModel:next.includes(current.defaultModel)?current.defaultModel:next[0]}));
      }
    },
    onError: (failure: Error) => setError(failure.message),
  });
  const clearProbe=()=>{
    detect.reset();
    setProbeResult(undefined);
    setError('');
  };
  const busy = engineOperation.busy || update.isPending || detect.isPending || remove.isPending || rename.isPending;
  const providerNeedsStart = liveProvider.status !== 'ready';
  const engineChangeBlock = !usage.verified ? '无法确认 agent 执行状态' : usage.busy ? '该 Provider 仍有任务正在执行' : '';
  const operationOpen=!!operationTitle;
  useEffect(() => { onBusyChange(busy||operationOpen); }, [busy,operationOpen,onBusyChange]);
  const displayedProtocol=probeResult?.protocol;
  const savedModels=(fields.baseUrl?.trim()===initialFields.baseUrl?.trim()?modelConfigs.data?.models:undefined)??[];
  const savedById=new Map(savedModels.filter(model=>model.provider===provider.id).map(model=>[model.model,model]));
  const detectedById=new Map(probeResult?.models.map(model=>[model.model,model]));
  const modelIds=[...new Set([...(!connectionChanged||!probeResult?provider.models:[]),
    ...(!connectionChanged||!probeResult?savedById.keys():[]),...detectedById.keys(),...selectedModels])];
  const modelRows=modelIds.map(model=>{
    const saved=savedById.get(model), detected=detectedById.get(model), patch=modelEdits[model];
    return {model,name:saved?.name??detected?.name??model,metadata:{...detected,...saved},
      context:patch?.contextWindow===undefined?saved?.contextWindow??saved?.context_window??detected?.context_window:Number(patch.contextWindow),
      images:patch?.supportsImages??saved?.supportsImages??(detected?.input_modalities?.length?detected.input_modalities.includes('image'):null)};
  });
  const invalidContext=Object.values(modelEdits).some(({contextWindow})=>contextWindow!==undefined&&contextWindow!==''&&
    (!Number.isSafeInteger(Number(contextWindow))||Number(contextWindow)<1||Number(contextWindow)>10_000_000));
  const files = (liveProvider.configFiles||[]).filter(file=>file.exists&&file.writable!==false&&!file.sensitive);
  return (
    <div className="agent-management-provider-detail provider-editor">
      <header className="agent-management-detail-heading">
        <div>
          {renameOpen&&<Dialog appearance="manager" title="重命名 Provider" busy={rename.isPending} onClose={()=>setRenameOpen(false)}><form onSubmit={event=>{event.preventDefault();if(renameValue.trim())rename.mutate(renameValue.trim());}}><label className="agent-management-field"><span>名称</span><input autoFocus aria-label="Provider 名称" maxLength={100} value={renameValue} onChange={event=>setRenameValue(event.target.value)} /></label>{renameError&&<p role="alert">{renameError}</p>}<footer className="mt-4 flex justify-end gap-2"><button type="button" className="agent-management-button" onClick={()=>setRenameOpen(false)}>取消</button><button type="submit" className="agent-management-button" disabled={rename.isPending||!renameValue.trim()}>保存</button></footer></form></Dialog>}
          <p>{liveProvider.statusText}</p>
        </div>
        <div className="agent-management-status-row">
          {provider.id==='native'&&!nativeApi&&!readOnly && <button type="button" className="agent-management-button" disabled={busy} onClick={()=>{setRenameValue(liveProvider.name);setRenameError('');setRenameOpen(true);}}>重命名</button>}
          <span
            className={`agent-management-pill ${statusTone(liveProvider.status)}`}
            title={liveProvider.statusText}
          >
            {statusLabel[liveProvider.status] || liveProvider.status}
          </span>
          {liveProvider.id === "native" ? (
            <>
              <button
                type="button"
                className="agent-management-button"
                title="启动当前尚未运行的原生 Codex Engine。"
                disabled={busy || readOnly || !!liveProvider.pid}
                onClick={() => void changeEngineState("start")}
              >
                启动 Engine
              </button>
              <button
                type="button"
                className="agent-management-button"
                title="停止原生 Codex Engine。所有原生会话会断开，正在执行的请求会被中断。"
                disabled={busy || readOnly || !liveProvider.pid || usage.busy || !usage.verified}
                onClick={() => void changeEngineState("stop")}
              >
                停止 Engine
              </button>
              <button
                type="button"
                className="agent-management-button"
                title="停止并重新启动原生 Codex Engine。所有原生会话会短暂断开。"
                disabled={busy || readOnly || usage.busy || !usage.verified}
                onClick={() => void changeEngineState("restart")}
              >
                <RefreshCw
                  size={13}
                  className={engineOperation.busy ? "animate-spin" : ""}
                />
                重启 Engine
              </button>
            </>
          ) : liveProvider.managed && liveProvider.enabled ? (
            <button
              type="button"
              className="agent-management-button"
              title={providerNeedsStart ? '启动当前 Provider Engine，保留配置和会话。' : engineChangeBlock || '停止并重新启动当前 Provider Engine。'}
              disabled={busy || readOnly || (!providerNeedsStart && !!engineChangeBlock)}
              onClick={() => void changeEngineState(providerNeedsStart ? "start" : "restart")}
            >
              <RefreshCw
                size={13}
                className={engineOperation.busy ? "animate-spin" : ""}
              />
              {providerNeedsStart ? "启动 Engine" : "重启 Engine"}
            </button>
          ) : null}
          {liveProvider.managed && liveProvider.id !== "native" && (
            <>
              <button
                type="button"
                className="agent-management-button"
                title={
                  liveProvider.enabled
                    ? engineChangeBlock || "停止当前 Provider Engine，并标记为停用。"
                    : "启用 Provider，并启动它的独立 Engine。"
                }
                disabled={busy || readOnly || (liveProvider.enabled && !!engineChangeBlock)}
                onClick={() =>
                  void changeEngineState(liveProvider.enabled ? "stop" : "start")
                }
              >
                {liveProvider.enabled ? "停用" : "启用"}
              </button>
            </>
          )}
          {liveProvider.managed && liveProvider.id !== "native" && (
            <button
              type="button"
              className="agent-management-button agent-management-button-danger"
              title="删除 Provider 的独立 Engine、socket、配置目录和加密密钥。"
              disabled={busy || readOnly}
              onClick={() => setDeleteOpen(true)}
            >
              <Trash2 size={13} />
              彻底删除
            </button>
          )}
        </div>
      </header>
      {runtimeOpen&&<Dialog appearance="manager" title="Engine 运行信息" size="lg" onClose={()=>setRuntimeOpen(false)}><dl className="provider-runtime"><dt>实际启动命令</dt><dd><pre className="source-code">{liveProvider.launchCommand||'未提供'}</pre></dd><dt>CODEX_HOME</dt><dd><code>{liveProvider.codexHome||'未提供'}</code></dd><dt>认证方式</dt><dd>{liveProvider.authentication.method}</dd></dl></Dialog>}
      {provider.id==='native'&&!nativeApi&&<AgentDefaultsEditor key={JSON.stringify(defaults)}
        agentId={agentId}
        defaults={defaults}
        readOnly={readOnly}
        onDirtyChange={setDefaultsDirty}
      />}
      <section className="agent-management-section agent-management-engine-settings">
        {!readOnly&&!accountMode&&!grokMode&&<p className="codex-account-description">钱包余额：<BalanceSummary id={provider.id==='native'?'native':'provider:'+provider.id}/></p>}
        {!readOnly&&grokMode&&<p className="codex-account-description">每周额度剩余：<GrokAllowanceSummary id={provider.id==='native'?'native':'provider:'+provider.id}/></p>}
        <div className="agent-management-section-title"><h4>连接配置</h4><button type="button" className="agent-management-button" onClick={()=>setRuntimeOpen(true)}><FileCode2 size={13}/>运行信息</button></div>
        {grokMode&&<GrokSubscriptionLogin agentId={agentId} providerId={provider.id} readOnly={readOnly} onConnected={()=>queryClient.invalidateQueries({queryKey:['agent-provider',agentId,provider.id]})}/>}
        {geminiMode&&<GeminiSubscriptionLogin agentId={agentId} providerId={provider.id} readOnly={readOnly} onConnected={()=>queryClient.invalidateQueries({queryKey:['agent-provider',agentId,provider.id]})}/>}
        {!accountMode&&provider.id==='native'&&provider.authentication.mode==='uninitialized'&&!readOnly&&<div className="agent-management-uninitialized-guide">
          <p className="agent-management-uninitialized-title">原生 Codex Provider 尚未初始化</p>
          <p className="agent-management-uninitialized-description">请选择认证方式以开始配置：</p>
          <div className="agent-management-uninitialized-options">
            <button type="button" className="agent-management-button agent-management-button-primary" onClick={()=>{
              setFields(current=>({...current,baseUrl:'',envKey:'',models:'',defaultModel:''}));
              setSaveApiKey(true);
            }}>
              <ShieldCheck size={16}/>
              配置 API Key
            </button>
            <p className="agent-management-uninitialized-hint">使用第三方兼容端点（如 OpenAI 兼容服务）</p>
          </div>
          <div className="agent-management-uninitialized-options">
            <button type="button" className="agent-management-button" disabled>
              <Activity size={16}/>
              账号登录（即将支持）
            </button>
            <p className="agent-management-uninitialized-hint">使用官方 Codex 或 ChatGPT 账号</p>
          </div>
        </div>}
        {!operationOpen&&<OperationStatus busy={detect.isPending||update.isPending||remove.isPending}
          message={detect.isPending?'正在探测此 Provider 的模型…':update.isPending?'正在保存倍率…':'正在删除 Provider…'}
          error={error} success={saved||detect.isSuccess}
          successMessage={saved?'Provider 已保存':'Provider 模型探测完成'}/>}

          {managedModels&&!grokMode&&!geminiMode&&<ProviderConnectionFields name={displayName}
            rate={rateField&&{field:rateField,value:fields.providerRateMultiplier||'',onChange:value=>setFields(current=>({...current,providerRateMultiplier:value}))}}
            endpoint={fields.baseUrl||''} apiKey={fields.envKey||''}
            endpointLabel="OpenAI 兼容 API 地址" configured={fields.baseUrl===initialFields.baseUrl&&provider.fields.some(field=>field.key==='envKey'&&field.configured)} disabled={readOnly||busy}
            onChange={(field,value)=>{
              if(field==='name'){setDisplayName(value);return;}
              if(field==='apiKey')setSaveApiKey(!!value);
              if(field==='endpoint')setModelEdits({});
              clearProbe();
              setFields(current=>({...current,[field==='endpoint'?'baseUrl':'envKey']:value}));
            }}/>}
          {managedModels&&<section className="provider-models" aria-label="Provider 模型配置">
            <ProviderModelActions selected={selectedModels.length} total={modelRows.length} detecting={detect.isPending} disabled={readOnly||busy||!fields.baseUrl}
              onDetect={readOnly?undefined:()=>detect.mutate()}>
              <DefaultModelSelect models={selectedModels} value={fields.defaultModel||provider.defaultModel||''} disabled={readOnly||busy}
                onChange={defaultModel=>setFields(current=>({...current,defaultModel}))}/>
            </ProviderModelActions>
            {displayedProtocol&&<p role="status">已识别为 {recognizedProtocol(displayedProtocol)}。</p>}
            <ModelCatalogTable rows={modelRows} selected={selectedModels} locked={readOnly||busy}
              loading={modelConfigs.isPending} error={modelConfigs.error?.message} onRetry={()=>void modelConfigs.refetch()}
              onSelectedChange={readOnly?undefined:setSelectedModels}
              renderContext={readOnly?undefined:row=><input type="number" min={1} max={10_000_000} step={1}
                aria-label={`${row.model} 上下文长度`} disabled={busy} placeholder="未提供"
                value={modelEdits[row.model]?.contextWindow??row.context??''}
                onChange={event=>setModelEdits(current=>({...current,[row.model]:{...current[row.model],contextWindow:event.target.value}}))}/>}
              onImagesChange={readOnly?undefined:(ids,supportsImages)=>setModelEdits(current=>({
                ...current,...Object.fromEntries([...ids].map(id=>[id,{...current[id],supportsImages}]))
              }))}
            />
            {invalidContext&&<p role="alert">上下文长度须为 1 至 10,000,000 之间的整数。</p>}
            {!readOnly&&!selectedModels.length&&<p role="alert">请至少启用一个模型。</p>}
          </section>}
          {!accountMode&&provider.id==='native'&&provider.authentication.mode==='uninitialized'&&!readOnly&&saveApiKey&&<div className="agent-management-form agent-management-engine-form">
            <label className="agent-management-field agent-management-field-baseUrl"><span>OpenAI 兼容 API 地址<b aria-label="必填">*</b><InfoTip text="保存到 Codex config.toml 当前 Provider；重启 Engine 后生效。" /></span><input aria-label="OpenAI 兼容 API 地址" inputMode="url" value={fields.baseUrl||''} disabled={readOnly||busy} placeholder="https://api.example.com/v1" onChange={event=>setFields(current=>({...current,baseUrl:event.target.value}))}/></label>
            <label className="agent-management-field"><span>API Key<b aria-label="必填">*</b><InfoTip text="平台加密保存，不写入 config.toml 或前端回显；重启 Engine 后生效。" /></span><input aria-label="API Key" type="password" autoComplete="new-password" value={fields.envKey||''} disabled={readOnly||busy} placeholder="输入 API Key" onChange={event=>{setFields(current=>({...current,envKey:event.target.value}));}}/></label>
            <label className="agent-management-field"><span>模型<b aria-label="必填">*</b><InfoTip text="每行一个模型 ID；探测完成后自动填充。" /></span><textarea aria-label="模型" rows={3} value={fields.models||''} disabled={readOnly||busy||detect.isPending} placeholder="探测完成后显示" onChange={event=>setFields(current=>({...current,models:event.target.value}))}/></label>
            <label className="agent-management-field"><span>默认模型<InfoTip text="新会话默认模型；必须来自上方模型列表。" /></span><input aria-label="默认模型" value={fields.defaultModel||''} disabled={readOnly||busy||detect.isPending} placeholder="探测完成后显示" onChange={event=>setFields(current=>({...current,defaultModel:event.target.value}))}/></label>
            <div className="agent-management-actions">
              <button type="button" className="agent-management-button agent-management-button-primary" disabled={!fields.baseUrl||!fields.envKey||detect.isPending||busy} onClick={()=>detect.mutate()}>
                <ShieldCheck size={13}/>
                探测模型
              </button>
              <button type="button" className="agent-management-button agent-management-button-primary" disabled={update.isPending||engineOperation.busy||!fields.baseUrl||!fields.envKey||!fields.models||!fields.defaultModel} onClick={()=>update.mutate()}>
                <Save size={13}/>
                保存并初始化 Engine
              </button>
            </div>
          </div>}
          {nativeApi&&<div className="agent-management-form agent-management-engine-form">
            {nativeApi&&!readOnly&&<form className="agent-management-field" onSubmit={event=>{
              event.preventDefault();
              const model=manualModel.trim();
              if(!model||selectedModels.includes(model))return;
              setSelectedModels(current=>[...current,model]);
              setManualModel('');
            }}>
              <label htmlFor="native-model-id">手动添加模型</label>
              <div className="flex gap-2"><input id="native-model-id" className="min-w-0 flex-1" placeholder="模型 ID" maxLength={200} value={manualModel} disabled={busy} onChange={event=>setManualModel(event.target.value)}/>
                <button type="submit" className="agent-management-button" aria-label="添加模型" title="添加模型" disabled={busy||!manualModel.trim()||selectedModels.includes(manualModel.trim())}><Plus size={14}/></button>
              </div>
            </form>}
          </div>}
          {!accountMode&&provider.fields.some(field=>!['models','defaultModel','baseUrl','envKey','providerRateMultiplier'].includes(field.key))&&<ProviderAdvancedSettings label="Codex 设置">
           <div className="agent-management-form agent-management-engine-form">
            {provider.fields
              .filter(
                (field) =>
                  !['models','defaultModel','baseUrl','envKey','providerRateMultiplier'].includes(field.key),
              )
              .map((field) => (
                <FieldEditor
                  key={field.key}
                  field={field}
                  value={fields[field.key] || ""}
                  disabled={readOnly||busy}
                  compact
                  onChange={(value) => {
                    if (field.key === "envKey") setSaveApiKey(true);
                    setFields((current) => ({
                      ...current,
                      [field.key]: Array.isArray(value)
                        ? value.join("\n")
                        : String(value),
                    }));
                  }}
                />
              ))}
           </div>
          </ProviderAdvancedSettings>}
          {nativeApi&&defaults.some(field=>!field.readOnly)&&<ProviderAdvancedSettings label="会话默认值">
            <AgentDefaultsEditor key={JSON.stringify(defaults)} agentId={agentId} defaults={defaults} readOnly={readOnly} onDirtyChange={setDefaultsDirty}/>
          </ProviderAdvancedSettings>}
      </section>
      {!readOnly&&managedModels&&<div className="agent-management-actions provider-save-bar">
        {!rateOnly&&engineChangeBlock&&<span>{engineChangeBlock}{rateField&&!rateField.readOnly?'，仍可单独修改倍率':''}</span>}
        <button type="button" className="agent-management-button agent-management-button-primary" disabled={busy||!rateOnly&&(usage.busy||!usage.verified||invalidContext||!selectedModels.length||modelConfigs.isPending||modelConfigs.isError)} onClick={()=>update.mutate()}><Save size={13}/>{rateOnly?'保存倍率':provider.enabled?'保存并重启':'保存'}</button></div>}
      {operationOpen&&<Dialog appearance="manager" title={operationTitle} busy={busy} onClose={()=>{setOperationTitle('');setError('');}}>
        <OperationStatus busy={engineOperation.busy} message={engineOperation.message} progress={engineOperation.progress}
          success={engineOperation.success} successMessage={engineOperation.message} error={engineOperation.error}/>
        {!busy&&<footer className="mt-4 flex justify-end"><button type="button" autoFocus
          className="agent-management-button agent-management-button-primary" onClick={()=>{setOperationTitle('');setError('');}}>确定</button></footer>}
      </Dialog>}
      {!accountMode&&files.length>0&&<section className="agent-management-section provider-files"><button type="button" className="agent-management-button" aria-expanded={filesOpen} onClick={()=>setFilesOpen(!filesOpen)}><ChevronRight size={13} style={{transform:filesOpen?'rotate(90deg)':undefined}}/>配置文件 ({files.length})</button>{filesOpen&&<ConfigFiles agentId={agentId} files={files} readOnly={readOnly} onDirtyChange={onFileDirtyChange}/>}</section>}
      {deleteOpen && (
        <ProviderDeleteDialog
          environmentId={provider.id==='native'?'native':'provider:'+provider.id}
          name={provider.name}
          message={`将删除此 Provider 的 Engine、socket、独立 CODEX_HOME（${provider.codexHome || '未配置'}）、加密 API Key 和平台配置。确认前请先关闭所有占用 agent。`}
          onCancel={() => setDeleteOpen(false)}
          onDelete={() => remove.mutateAsync()}
        />
      )}
    </div>
  );
}

function CodexQuotaSummary({id}:{id:string}) {
  const query=useCodexAccountQuota(id);
  const quota=query.data?.quota;
  if(!quota) return <span>{query.isPending?'读取中…':'暂不可用'}</span>;
  const stale=quota.stale||query.isError||(quota.resetsAt!=null&&quota.resetsAt*1000<=estimatedServerNow());
  const reset=quota.resetsAt?formatDisplayTimestamp(quota.resetsAt*1000):null;
  return <span title={`周额度剩余${reset?` · 重置于 ${reset}`:''}`}>
    {metricText(quota.remainingPercent, quotaColor(quota.remainingPercent))}%{stale?'（上次）':''}
  </span>;
}

function GrokAllowanceSummary({id}:{id:string}) {
  const query=useQuery({
    queryKey:['grok-allowance',id],
    queryFn:()=>api.codexEnvironments.grokAllowance(id),
    retry:false,
    staleTime:300_000,
    refetchInterval:300_000,
  });
  const allowance=query.data?.allowance;
  if(!allowance) return <span>{query.isPending?'读取中…':'暂不可用'}</span>;
  const stale=allowance.stale||query.isError||allowance.resetsAt*1000<=estimatedServerNow();
  const reset=formatDisplayTimestamp(allowance.resetsAt*1000);
  return <span title={`Grok 每周额度剩余 · 已用 ${allowance.usedPercent}% · 重置于 ${reset}`}>
    {metricText(allowance.remainingPercent, quotaColor(allowance.remainingPercent))}%{stale?'（上次）':''}
  </span>;
}


type AccountMode = CodexEnvironment['auth_mode'];

function accountStatus(provider:AgentProviderState,environment?:CodexEnvironment) {
  const {mode,method}=provider.authentication;
  if(mode==='grok'||method.startsWith('Grok 订阅'))return {mode:'grok',label:'Grok 订阅'} as const;
  if(mode==='gemini'||method.startsWith('Gemini 订阅')||environment?.auth_mode==='gemini')
    return {mode:'gemini',label:'Gemini 订阅'} as const;
  const nativeKey=provider.id==='native'&&!mode&&provider.fields.some(field=>field.key==='envKey'&&field.configured)
    && !!valueText(provider.fields.find(field=>field.key==='baseUrl')?.value);
  return {mode:environment?.auth_mode??(nativeKey?'api':undefined),label:undefined} as const;
}

function AccountBalance({mode,id,phone,readOnly}:{mode:AccountMode;id:string;phone:boolean;readOnly:boolean}) {
  if(mode==='gemini')return phone?null:<>订阅</>;
  if(mode==='account'||mode==='grok')return <>{phone&&'周额度剩余 '}
    {mode==='account'?<CodexQuotaSummary id={id}/>:<GrokAllowanceSummary id={id}/>}</>;
  return mode==='api'&&!readOnly?<BalanceSummary id={id} phone={phone}/>:null;
}

export const accountManagement = {
  ProviderEditor, AccountBalance, accountStatus,
  environmentId:(id:string)=>id==='native'?'native':'provider:'+id,
  login:(kind:string)=>kind==='grok'?GrokSubscriptionLogin:kind==='gemini'?GeminiSubscriptionLogin:undefined,
  options:[['account','Codex 登录账号'],['grok','Grok 订阅'],['gemini','Gemini 订阅']],
  catalog:()=>queryOptions({
    queryKey:['codex-environment-management'],
    queryFn:()=>api.codexEnvironments.management(),
    retry:false,
    refetchInterval:query=>query.state.data?.environments.some(environment=>environment.enabled&&!environment.auth_mode) ? 10_000 : false,
  }),
  identity:(id:string)=>queryOptions({
    queryKey:['codex-reset-credits',id],
    queryFn:()=>fetchJSON<{account:{email:string|null}}>('/codex/environments/'+encodeURIComponent(id)+'/reset-credits'),
    staleTime:300_000,refetchInterval:300_000,retry:false,
  }),
  refresh(client:ReturnType<typeof useQueryClient>){
    void client.invalidateQueries({queryKey:['codex-account-details']});
    void client.invalidateQueries({queryKey:['codex-engine-balance']});
    void client.invalidateQueries({queryKey:['codex-reset-credits']});
    void client.invalidateQueries({queryKey:['agent-weekly-quota','codex']});
  },
};
export function upstreamBalance(client:ReturnType<typeof useQueryClient>,id:string){
  return client.getQueryData<CodexEngineBalance>(['codex-engine-balance','provider:'+id]);
}
