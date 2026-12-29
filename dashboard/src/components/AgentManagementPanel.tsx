import {CustomerKeys} from './CustomerKeys';
import {EngineChoices,UpstreamLibrary,type KeyEditor} from './UpstreamLibrary';
import {formatDisplayTimestamp, estimatedServerNow} from '../lib/display-clock';
import { DeepSeekHarnessSettings } from './DeepSeekHarnessSettings';
import { HarnessModels, HarnessProviderEditor, useHarnessDefaultModel, useHarnessProviders } from './DeepSeekHarnessProviders';
import { HARNESS_URL_SETTING, harnessModelSelection, type HarnessProvider } from '../lib/deepseek-harness';
import {ProviderDeleteDialog} from './ProviderDeleteDialog';
import {AgentModelInformation} from './AgentModelInformation';
import {ProviderModelsExpansion} from './ProviderModelsExpansion';
import {ModelCatalogTable,ProviderModelActions} from './ModelCatalogTable';
import {modelCapabilitiesPayload,modelImageOverridesPayload} from './ModelPricing';
import {ImageInputToggle,StatusToggle} from './StatusToggle';
import {DefaultModelSelect,ProviderRateInput,ProviderAdvancedSettings,ProviderConnectionFields} from './ProviderConnectionFields';
import {GrokSubscriptionLogin} from './GrokSubscriptionLogin';
import {GeminiSubscriptionLogin} from './GeminiSubscriptionLogin';
import {useProviderUsage} from '../lib/use-provider-usage';
import {useCodexAccountQuota} from './codex-account-status';
import {CodexAccountModelExpansion,CodexAccountProvider} from './CodexAccountProvider';
import {ConfigFileTable} from './ConfigFileTable';
import type {CodexEngineBalance} from '../lib/api';
import {BalanceSummary} from './CodexEngineBalance';
import {CodexAccountProviderEditor} from './CodexAccountProviderEditor';
import {ClaudeProviderEditor} from './ClaudeProviderEditor';
import { Fragment, useEffect, useRef, useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Check,
  ChevronRight,
  CircleAlert,
  FileCode2,
  Pencil,
  Info,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import {
  api,
  fetchJSON,
  type AgentConfigFile,
  type AgentManagementField,
  type AgentManagementState,
  type AgentProviderState,
  type DetectedAgentModel,
  type AgentOperationProgress,
  type CodexEnvironment,
} from "../lib/api";
import { AgentIcon } from "./AgentIcon";
import { Dialog } from "./Dialog";
import { DataTable,TableDetailRow,TableExpandButton } from './table/DataTable';
import { TableActionButton, TableActions } from './table/TableActions';
import { useTableModel, type TableModel, type TableColumn } from './table/use-table-model';
import "./AgentManagementPanel.css";
import "./ProviderModelTable.css";

const statusLabel: Record<string, string> = {
  ready: "正常",
  warning: "需注意",
  error: "异常",
  unavailable: "不可用",
  unknown: "待检测",
};
const valueText = (value: AgentManagementField["value"]) =>
  Array.isArray(value) ? value.join("\n") : value == null ? "" : String(value);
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


function statusTone(status: string) {
  return status === "ready"
    ? "ready"
    : status === "error"
      ? "error"
      : status === "warning"
        ? "warning"
        : "unknown";
}

export function OperationStatus({
  busy,
  message,
  successMessage = "操作已完成",
  progress,
  error,
  success,
}: {
  busy?: boolean;
  message: string;
  successMessage?: string;
  progress?: number;
  error?: unknown;
  success?: boolean;
}) {
  const failure =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (!busy && !failure && !success) return null;
  return (
    <div
      className={`agent-management-operation ${failure ? "error" : success ? "success" : "busy"}`}
      role={failure ? "alert" : "status"}
      aria-live="polite"
    >
      {failure ? (
        <CircleAlert size={13} />
      ) : busy ? (
        <Loader2 size={13} className="animate-spin" />
      ) : (
        <Check size={13} />
      )}
      <div className="agent-management-operation-copy">
        <span>{failure || (success && !busy ? successMessage : message)}</span>
        {busy && progress !== undefined && (
          <span
            className="agent-management-operation-progress"
            role="progressbar"
            aria-label="Engine 操作进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress)}
          >
            <span style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} />
          </span>
        )}
      </div>
    </div>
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
      if (agentId === "codex")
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
              {agentId === "codex"
                ? "保存后自动重启对应 Engine；当前会话不会自动迁移。"
                : "保存后由 Claude Code 在后续请求中读取。"}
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

function liveProviderQuery(agentId: string, provider: AgentProviderState) {
  return {
    queryKey: ['agent-provider', agentId, provider.id],
    queryFn: async () => (await api.agentManagement.provider(agentId, provider.id)).provider,
    initialData: provider,
    initialDataUpdatedAt: 0,
    staleTime: 5_000,
    refetchInterval: (query: {state: {data?: AgentProviderState}}) => query.state.data?.status === 'ready' ? false as const : 3_000,
    refetchIntervalInBackground: false,
  };
}

function refreshProviderCatalog(client: ReturnType<typeof useQueryClient>, agentId: string) {
  void client.invalidateQueries({queryKey:[agentId + '-environments']});
  void client.invalidateQueries({queryKey:['agent-management-list']});
  void client.invalidateQueries({queryKey:['projects']});
}

function refreshRateQueries(client:ReturnType<typeof useQueryClient>) {
  for(const key of ['agent-model-configs','agent-model-catalog','conversation-controls','conversation-usage-intervals','conversation-metadata-details'])
    void client.invalidateQueries({queryKey:[key]});
}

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

function ProviderEditor({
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
        [[model,{context_window:Number(patch.contextWindow)}]]);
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
    const result=agentId==='codex'&&(provider.id!=='native'||nativeApi&&connectionChanged)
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
  const invalidContext=Object.values(modelEdits).some(({contextWindow})=>contextWindow!==undefined&&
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
              renderImages={readOnly?undefined:row=><ImageInputToggle model={row.model} value={row.images} disabled={busy}
                onChange={supportsImages=>setModelEdits(current=>({...current,[row.model]:{...current[row.model],supportsImages}}))}/>}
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

function recognizedProtocol(protocol: 'responses' | 'chat_completions' | 'gemini' | 'anthropic_messages') {
  if (protocol === 'anthropic_messages') return 'Anthropic Messages';
  if (protocol === 'chat_completions') return 'OpenAI Chat Completions，将通过兼容桥接接入 Codex';
  if (protocol === 'gemini') return 'Gemini generateContent，将通过兼容桥接接入 Codex';
  return 'OpenAI Responses';
}

function storedApiModels(current?:AgentProviderState): Array<DetectedAgentModel & {supportsImages?:boolean}> {
    const field=(key:string)=>current?.fields.find(f=>f.key===key);
    const available=field('availableModels')?.value;
    const metadata=(key:string)=>{
      try{return JSON.parse(valueText(field(key)?.value)||'{}')??{};}catch{return {};}
    };
    const caps=metadata('modelCapabilities'), images=metadata('modelImageOverrides');
    return (Array.isArray(available)?available:current?.models??[]).map(model=>({
      model,name:model,efforts:[],...caps[model],supportsImages:images[model],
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
  const reported=shared&&current?.enabled&&!readOnly?queryClient.getQueryData<CodexEngineBalance>(['codex-engine-balance','provider:'+current.id]):undefined;
  const [account,setAccount]=useState(valueText(field('account')?.value));
  const [group,setGroup]=useState(valueText(field('group')?.value));
  const [initialize,setInitialize]=useState<string[]>(()=> {
    const saved=field('initialize')?.value;
    return Array.isArray(saved)?saved:shared?.upstream.initialize??[];
  });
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
  const [messages,setMessages]=useState(field('protocol')?.value==='anthropic_messages');
  const [protocol, setProtocol] = useState<'responses'|'chat_completions'|'gemini'|'anthropic_messages'|null>(
    current ? messages?'anthropic_messages':field('protocol')?.value==='gemini'?'gemini':field('protocol')?.value==='chat_completions'?'chat_completions':'responses' : null);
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
  const invalidateProbe=()=>{probeVersion.current++;setProbeError(undefined);};
  const clearProbe=()=>{invalidateProbe();setModels([]);setProtocol(null);setSelectedModels([]);setDefaultModel('');};
  const detect = useMutation({
    onError:(error,version)=>{if(version===probeVersion.current)setProbeError(error);},
    mutationFn: async (version:number) => {
      const result=shared?await api.agentManagement.detectKey({...parent,apiKey,protocol:messages?'anthropic_messages':undefined,...(current&&{providerId:id})}):await api.agentManagement.detectProvider(agentId, { endpoint: baseUrl, apiKey, ...(current && {providerId:id}) });
      return {...result,version};
    },
    onSuccess: (result) => {
      if(result.version!==probeVersion.current)return;
      if(direct && result.protocol==='gemini'){
        setModels([]);setProtocol(result.protocol);setSelectedModels([]);setDefaultModel('');
        return;
      }
      setModelDirty(true);
      const previous=new Map(baseUrl===originalUrl?models.map(model=>[model.model,model]):[]);
      setModels(result.models.map(item=>{
        const prior=previous.get(item.model);
        return {...item,supportsImages:prior?.supportsImages};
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
  const create = useMutation({
    mutationFn: async (action:'save'|'delete'|'convert') => {
      if(shared){
        const input=action==='delete'?{action:'delete_key',id}:{
          action:'save_key',...parent,id:id||undefined,name,account,group,enabled,apiKey:apiKey||undefined,
          initialize,defaults:Object.fromEntries(Object.entries(defaults).filter(([engine,model])=>initialize.includes(engine)&&selectedModels.includes(model))),
          fields:{models:selectedModels,defaultModel,protocol,availableModels:models.map(m=>m.model),
            ...(rateChanged?{providerRateMultiplier:rate.trim()}:{}),...modelCapabilitiesPayload(models),...modelImageOverridesPayload(models)}};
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
          ...modelCapabilitiesPayload(models),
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
        {shared&&<select aria-label="探测协议" disabled={busy||readOnly} value={messages?'messages':'auto'}
          onChange={e=>{setMessages(e.target.value==='messages');clearProbe();setModelDirty(true);}}>
          <option value="auto">自动识别协议</option><option value="messages">Anthropic Messages</option>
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
            if(!current||baseUrl!==originalUrl)clearProbe();
            else invalidateProbe();
          }
        }}/>}
      {shared&&<EngineChoices engines={shared.engines} selected={initialize} disabled={readOnly||busy} models={selectedModels} defaults={defaults}
        onChange={ids=>{setInitialize(ids);setModelDirty(true);}} onDefault={(engine,model)=>{setDefaults({...defaults,[engine]:model});setModelDirty(true);}}/>}
      <section className="provider-models" aria-label="Provider 模型配置">
        <ProviderModelActions selected={selectedModels.length} total={models.length} detecting={detect.isPending} disabled={readOnly||create.isPending||!baseUrl||(!apiKey&&!configured)}
          onDetect={()=>{setProbeError(undefined);detect.mutate(probeVersion.current);}}>
          <DefaultModelSelect models={selectedModels} value={defaultModel} disabled={readOnly||busy} onChange={setDefaultModel}/>
        </ProviderModelActions>
        <ModelCatalogTable rows={models.map(model=>({model:model.model,name:model.name,metadata:model,context:model.context_window,images:model.supportsImages??(model.input_modalities?.length?model.input_modalities.includes('image'):null)}))}
          selected={selectedModels} locked={readOnly||busy} loading={detect.isPending}
          onSelectedChange={selected=>{onEditingChange(true);setSelectedModels(selected);setDefaultModel(current=>selected.includes(current)?current:selected[0]||'');}}
          renderContext={row=><span className="provider-model-number"><input type="number" min={1} aria-label={`${row.model} 上下文长度`} disabled={readOnly||busy} value={row.metadata?.context_window??''} placeholder="未提供" onChange={event=>{setModelDirty(true);setModels(current=>current.map(model=>model.model===row.model?{...model,context_window:event.target.value?Number(event.target.value):null}:model));}}/></span>}
          renderImages={row=><ImageInputToggle model={row.model} value={row.images} disabled={readOnly||busy}
            onChange={supportsImages=>{setModelDirty(true);setModels(current=>current.map(model=>model.model===row.model?{...model,supportsImages}:model));}}/>}
        />
        {direct && protocol==='gemini'&&<p role="alert">当前 Agent 仅支持 Responses 或 Chat Completions，请更换 API 地址。</p>}
        {probeError&&<OperationStatus busy={false} message="正在探测 Provider 模型…" error={probeError}/>}
      </section>
      <OperationStatus
        busy={create.isPending}
        message={direct?"正在保存 Provider…":"正在保存 Key 和初始化所选引擎…"}
        successMessage="已保存"
        error={create.isError ? create.error : undefined}
        success={create.isSuccess}
      />
      {!readOnly&&<div className="agent-management-actions provider-save-bar">
        {current&&<div className="flex items-center gap-2">
          {confirmDelete&&<button type="button" className="agent-management-button" disabled={busy} onClick={()=>setConfirmDelete(false)}>取消</button>}
          <button className="agent-management-button agent-management-button-danger" type="button" disabled={busy}
            onClick={()=>confirmDelete?create.mutate('delete'):setConfirmDelete(true)}><Trash2 size={13}/>{confirmDelete?'确认删除':'删除'}</button>
        </div>}
        {configDirty&&!canCreate&&!busy&&<span>{shared&&!name.trim()?'请填写 Key 名称':!baseUrl?'请填写 API 地址':!apiKey&&!configured?'请填写 API Key':models.length?'请至少启用一个模型':'请先探测模型'}</span>}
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

const harnessAgent = { id: 'deepseek-harness', label: 'DeepSeek Harness' };

interface ProviderRow {
  key: string;
  state: AgentManagementState | null;
  name: string;
  connection: string | undefined;
  auth: string;
  authMode?: 'api'|'account'|'grok'|'gemini'|null;
  balanceId?: string;
  provider?: AgentProviderState;
  environment?: CodexEnvironment;
  harnessProvider?: HarnessProvider;
}

function rowStatus(row: ProviderRow, provider = row.provider) {
  if (row.harnessProvider) return row.harnessProvider.models.some(model => model.available) ? '模型可选' : '无可选模型';
  if (!row.state) return '已配置';
  if (!(provider?.enabled ?? row.environment?.enabled)) return '已停用';
  if (provider) return statusLabel[provider.status];
  return row.environment?.auth_mode ? '已启用' : '认证待检测';
}

const providerColumns: TableColumn<ProviderRow>[] = [
  {key:'name',title:'Provider',value:row=>row.name},
  {key:'agent',title:'Agent',value:row=>row.state?.agent.label ?? harnessAgent.label},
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

function CodexQuotaSummary({id}:{id:string}) {
  const query=useCodexAccountQuota(id);
  const quota=query.data?.quota;
  if(!quota) return <span>{query.isPending?'读取中…':'暂不可用'}</span>;
  const stale=quota.stale||query.isError||(quota.resetsAt!=null&&quota.resetsAt*1000<=estimatedServerNow());
  const reset=quota.resetsAt?formatDisplayTimestamp(quota.resetsAt*1000):null;
  return <span title={`周额度剩余${reset?` · 重置于 ${reset}`:''}`}>
    {quota.remainingPercent}%{stale?'（上次）':''}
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
  const stale=query.isError||allowance.resetsAt*1000<=estimatedServerNow();
  const reset=formatDisplayTimestamp(allowance.resetsAt*1000);
  return <span title={`Grok 每周额度剩余 · 已用 ${allowance.usedPercent}% · 重置于 ${reset}`}>
    {allowance.remainingPercent}%{stale?'（上次）':''}
  </span>;
}

function ProviderEntry({phone, library, row, readOnly, expanded, onToggle, onOpen, onChanged, modelExpansion}: {
  phone: boolean;
  library?:boolean;
  row: ProviderRow;
  readOnly: boolean;
  expanded:boolean;
  onToggle:()=>void;
  onOpen: () => void;
  onChanged:(state:AgentManagementState)=>void;
  modelExpansion?: React.ReactNode;
}) {
  const provider = row.provider;
  const agent = row.state?.agent ?? harnessAgent;
  const agentId = agent.id;
  const enabled = provider?.enabled ?? row.environment?.enabled;
  const status = rowStatus(row, provider);
  const rate = providerRate(row);
  const rateField = !readOnly && row.authMode==='api' && provider?.fields.find(field=>field.key==='providerRateMultiplier'&&!field.readOnly);
  const rateButton = rateField&&provider&&row.state&&<ProviderRateButton agent={row.state.agent} provider={provider} field={rateField}/>;
  const codexEnvironmentCatalog=agentId==='codex'&&(row.authMode==='account'||row.environment?.kind==='account');
  const quotaId=agentId==='codex'&&row.authMode==='account'?(row.environment?.id??'native'):undefined;
  const weekly = quotaId ? <CodexQuotaSummary id={quotaId}/>
    : row.authMode==='grok' && provider ? <GrokAllowanceSummary id={'provider:'+provider.id}/> : null;
  const balance = !enabled ? null : weekly ? <>{phone && '周额度剩余 '}{weekly}</>
    : row.authMode==='gemini' ? (phone ? null : '订阅')
    : !readOnly && row.balanceId ? <BalanceSummary id={row.balanceId} phone={phone}/> : null;
  const action = readOnly || row.harnessProvider?.editable === false ? '查看' : '编辑';
  const name = provider?.name ?? row.name;
  const label = action+' '+name+(row.state ? ' · '+agent.label : '');
  const state = <span className="agent-provider-status" title={enabled ? provider?.statusText : undefined}>
    <span className={`agent-management-dot ${enabled ? statusTone(provider?.status ?? (row.environment?.auth_mode ? 'ready' : 'unknown')) : 'unknown'}`}/>{status}
  </span>;
  const models = expanded && (modelExpansion ?? (codexEnvironmentCatalog
    ? <CodexAccountModelExpansion id={row.environment?.id??'native'} enabled={!!enabled}/>
    : row.state?.providerManagement?.editor==='api' && provider ? <div className="provider-model-expansion">
      <ModelCatalogTable rows={storedApiModels(provider).filter(item=>provider.models.includes(item.model))
        .map(item=>({model:item.model,name:item.name,context:item.context_window,images:item.supportsImages,metadata:item}))}/>
    </div>
    : provider ? <ProviderModelsExpansion agentId={agentId} provider={provider} detected={[]} readOnly={readOnly} onChanged={onChanged}/> : null));
  const modelLabel = `Provider ${name} 的模型`;
  if(library)return <>
    <div className="library-row" role="row">
      <strong role="cell"><TableExpandButton expanded={expanded} label={modelLabel} onClick={onToggle}/>{name}</strong>
      <span role="cell">—</span><span role="cell">—</span>
      <span role="cell" title={provider?.models.join(' · ')}>{provider?.defaultModel||'—'}</span>
      <span role="cell" className="agent-provider-rate" aria-label={rate!=null?rate+'×':undefined}>{rateButton??(rate==null?'—':rate+'×')}</span>
      {state}<span role="cell" className="agent-provider-balance">{balance??'—'}</span>
      <button className="agent-management-button" aria-label={label} onClick={onOpen}>{action}</button>
    </div>
    {models}
  </>;
  if (phone) return <li>
    <div className="phone-provider-row">
      <button type="button" className="phone-provider-main" aria-label={label} aria-haspopup="dialog" onClick={onOpen}>
        <strong>{name}</strong>
        <span>{agent.label} · {row.auth}{!rateButton && rate != null && ` · ${rate}×`}</span>
        {balance && <span className="phone-provider-balance">{balance}</span>}
        {state}
        <ChevronRight size={18} aria-hidden/>
      </button>
      {rateButton}
      {(row.state || row.harnessProvider) && <button type="button" className="phone-provider-models"
        aria-label={modelLabel} aria-expanded={expanded} onClick={onToggle}>模型<ChevronRight size={14}/></button>}
    </div>
    {models && <div className="phone-provider-detail">{models}</div>}
  </li>;
  return <Fragment><tr>
    <td>{(row.state || row.harnessProvider) && <TableExpandButton expanded={expanded} label={modelLabel} onClick={onToggle}/>}</td>
    <td><strong title={name}>{name}</strong></td>
    <td title={agent.label}><span className="agent-provider-agent"><AgentIcon session={{agent_id:agentId}} className="agent-management-agent-icon"/>{agent.label}</span></td>
    <td>{row.auth}</td>
    <td title={row.connection}>{row.connection || '—'}</td>
    <td title={provider?.defaultModel||undefined}>{provider?.defaultModel||'—'}</td>
    <td className="agent-provider-rate" aria-label={rate!=null?`${rate}×`:undefined}>{rateButton||(rate==null?'—':`${rate}×`)}</td>
    <td>{state}</td>
    <td className="agent-provider-balance">{balance ?? '—'}</td>
    <td className="agent-provider-actions"><TableActions>
      <TableActionButton onClick={onOpen} aria-label={label}>{action==='编辑' && <Pencil size={12}/>}{action}</TableActionButton>
    </TableActions></td>
  </tr>
  {expanded&&<TableDetailRow columnCount={providerColumns.length+2}>{models}</TableDetailRow>}</Fragment>;
}

type ProviderDialog = {type:'add'; agentId:string; kind:'api'|'account'|'grok'|'gemini'} |
  {type:'edit'; row:ProviderRow; accountDetails:boolean};

export function AgentManagementPanel({readOnly = false, phone = false,administrator=false}: {readOnly?:boolean; phone?:boolean;administrator?:boolean}) {
  const client = useQueryClient();
  const { data: settingsData } = useQuery({ queryKey: ['settings'], queryFn: api.settings.get, staleTime: 30_000 });
  const harnessUrl = settingsData?.settings?.[HARNESS_URL_SETTING] ?? '';
  const harnessModel = harnessModelSelection(settingsData?.settings);
  const [settingsPage,setSettingsPage] = useState<'api'|'accounts'|'providers'|'models'|'customers'>('api');
  const harness = useHarnessProviders(harnessUrl, settingsPage === 'providers');
  const setHarnessModel = useHarnessDefaultModel(harnessUrl);
  const [expandedProviders,setExpandedProviders] = useState<Set<string>>(()=>new Set());
  const [dialog, setDialog] = useState<ProviderDialog | null>(null);
  const [dirty, setDirty] = useState(false);
  const [fileDirty, setFileDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const dialogStart = useRef<HTMLDivElement>(null);
  const catalog = useQuery({queryKey:['agent-management-list'],queryFn:api.agentManagement.list});
  const agents = catalog.data?.agents ?? [];
  const activeAgent = dialog?.type === 'edit' ? dialog.row.state?.agent.id : dialog?.agentId;
  const states = useQueries({queries:agents.map(({agent}) => ({
    queryKey:['agent-management',agent.id],
    queryFn:()=>api.agentManagement.get(agent.id),
    enabled:dialog?.type === 'edit' && activeAgent === agent.id,
  }))});
  const accounts = useQuery({
    queryKey:['codex-environment-management'],
    queryFn:()=>api.codexEnvironments.management(),
    enabled:!readOnly && agents.some(item=>item.agent.id==='codex'),
    retry:false,
    refetchInterval:query=>query.state.data?.environments.some(environment=>environment.enabled&&!environment.auth_mode) ? 10_000 : false,
  });
  const environments = accounts.data?.environments ?? [];
  const nativeApiConfigured = (provider?:AgentProviderState) => provider?.id==='native'
    && (provider.authentication.mode==='api' || !provider.authentication.mode && provider.fields.some(field=>field.key==='envKey'&&field.configured)
    && !!valueText(provider.fields.find(field=>field.key==='baseUrl')?.value));
  const allStates = agents.map(({state},index)=>states[index].data?.state ?? state);
  const codex = allStates.find(state=>state.agent.id==='codex');
  const liveProviders = useQueries({queries:(codex?.providers ?? []).map(provider=>liveProviderQuery('codex',provider))});
  const providerStates = new Map(liveProviders.flatMap(query=>query.data ? [[query.data.id,query.data] as const] : []));
  const providerRows: ProviderRow[] = allStates.flatMap(state=>{
    const codex = state.agent.id==='codex';
    const providers: ProviderRow[] = state.providers.map(provider=>{
      const environment = codex ? environments.find(item=>item.id===(provider.id==='native'?'native':`provider:${provider.id}`)) : undefined;
      const liveProvider = codex ? providerStates.get(provider.id) ?? provider : provider;
      const grok = liveProvider.authentication.mode === 'grok' || liveProvider.authentication.method.startsWith('Grok 订阅');
      const gemini = liveProvider.authentication.mode === 'gemini' || liveProvider.authentication.method.startsWith('Gemini 订阅') || environment?.auth_mode === 'gemini';
      const mode = grok ? 'grok' : gemini ? 'gemini' : environment?.auth_mode
        ?? (nativeApiConfigured(liveProvider) || liveProvider.authentication.mode==='api' || provider.managed && !['native','official'].includes(provider.kind) ? 'api'
          : liveProvider.authentication.mode==='account' ? 'account' : null);
      return {
        key:`${state.agent.id}:${provider.id}`, state, provider:liveProvider, environment, name:liveProvider.name,
        connection:valueText(liveProvider.fields.find(field=>field.key==='baseUrl')?.value),
        auth:mode==='grok'?'Grok 订阅':mode==='gemini'?'Gemini 订阅':mode==='api'?'API Key':mode==='account'?'账号':liveProvider.authentication.mode==='api'?'API Key':provider.kind==='native'||provider.kind==='official'?'原生':'待检测',
        authMode:mode,
        balanceId:codex && mode==='api' ? environment?.id ?? (provider.id==='native'?'native':`provider:${provider.id}`) : undefined,
      };
    });
    if (codex) for (const environment of environments.filter(item=>item.kind==='account')) providers.push({
      key:`codex:${environment.id}`,state,environment,name:environment.name,connection:environment.connection?.username,
      auth:environment.auth_mode==='api'?'API Key':environment.auth_mode==='account'?'账号':'SSH',
      authMode:environment.auth_mode,
      balanceId:environment.auth_mode==='api'?environment.id:undefined,
    });
    return providers;
  });
  const accountRows = phone || readOnly || settingsPage!=='accounts' ? [] : providerRows.filter(row=>row.state?.agent.id==='codex'&&row.authMode==='account'
    && (row.environment?.enabled ?? row.provider?.enabled));
  const accountIdentities = useQueries({queries:accountRows.map(row=>{
    const id=row.environment?.id??'native';
    return {
      queryKey:['codex-reset-credits',id],
      queryFn:()=>fetchJSON<{account:{email:string|null}}>('/codex/environments/'+encodeURIComponent(id)+'/reset-credits'),
      staleTime:300_000,
      refetchInterval:300_000,
      retry:false,
    };
  })});
  const emailByRow = new Map(accountRows.map((row,index)=>[row.key,accountIdentities[index].data?.account?.email]));
  const rows = providerRows.map(row=>({...row,connection:emailByRow.get(row.key)||row.connection}));
  if (harnessUrl) rows.push({
    key: harnessAgent.id, state: null, name: harnessAgent.label, connection: harnessUrl, auth: '网页',
  });
  for (const provider of harness.query.data?.providers ?? []) {
    rows.push({ key: `harness:${provider.id}`, state: null, name: provider.name, connection: provider.baseUrl,
      auth: provider.baseUrl ? 'API' : 'Harness', harnessProvider: provider });
  }
  const [search,setSearch]=useState('');
  const term=search.trim().toLowerCase();
  const isApi=(row:ProviderRow)=>!!row.provider&&(row.authMode==='api'||row.authMode==null&&row.provider.fields.some(f=>f.key==='envKey'&&f.configured));
  const official=(row:ProviderRow)=>!!row.state&&!isApi(row);
  const pageRows=rows.filter(row=>settingsPage==='accounts'?official(row):!row.state);
  const matches=term?pageRows.filter(row=>[row.name,row.connection,row.state?.agent.label,row.provider?.id,...row.provider?.models??[]]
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
    if (harnessUrl) void harness.query.refetch();
    if (!readOnly && agents.some(item=>item.agent.id==='codex')) void accounts.refetch();
    states.forEach(query=>{ if (query.data) void query.refetch(); });
    void client.invalidateQueries({queryKey:['agent-provider']});
    void client.invalidateQueries({queryKey:['codex-account-details']});
    void client.invalidateQueries({queryKey:['codex-engine-balance']});
    void client.invalidateQueries({queryKey:['codex-reset-credits']});
    void client.invalidateQueries({queryKey:['agent-weekly-quota','codex']});
  };
  const editRow = dialog?.type === 'edit' ? rows.find(row=>row.key===dialog.row.key) ?? dialog.row : null;
  const editProvider = editRow?.state?.providers.find(provider=>provider.id===editRow.provider?.id);
  const editEnvironment = editRow?.environment;
  const editNativeApi = editProvider?.id==='native' && editRow?.authMode==='api';
  const title = editRow ? `${readOnly || editRow.harnessProvider?.editable === false ? '查看' : '编辑'} Provider · ${editRow.name}`
    : dialog?.type === 'add' && dialog.agentId === harnessAgent.id && !harnessUrl ? 'DeepSeek Harness 接入' : settingsPage==='accounts'?'添加官方账号':'其他接入';
  const toggleDetails = () => {
    if (dialog?.type !== 'edit' || busy || !confirmDiscard()) return;
    setDirty(false);
    setFileDirty(false);
    setDialog({...dialog,accountDetails:!dialog.accountDetails});
  };
  const showModels=settingsPage==='models';
  const entry = (row:ProviderRow,library=false)=><ProviderEntry phone={phone} library={library} key={row.key} row={row} readOnly={readOnly} expanded={expandedProviders.has(row.key)}
        onToggle={()=>setExpandedProviders(current=>{const next=new Set(current);if(next.has(row.key))next.delete(row.key);else next.add(row.key);return next;})}
        onChanged={state=>client.setQueryData(['agent-management',state.agent.id],{state})}
        modelExpansion={row.harnessProvider && <HarnessModels provider={row.harnessProvider} selection={harnessModel} readOnly={readOnly} setDefault={setHarnessModel}/>}
        onOpen={()=>setDialog({type:'edit',row,accountDetails:readOnly||row.authMode==='account'||row.environment?.kind==='account'})}/>;
  const entries=table.rows.map(row=>entry(row));
  const legacy=rows.filter(isApi).map(row=>({id:row.key,provider:row.provider!,origin:row.state?.agent.label,content:entry(row,true)}));
  const emptyMessage = pageRows.length ? '没有符合筛选条件的 Provider' : '暂无配置';
  const add = readOnly || catalog.isPending ? undefined : ()=>setDialog({type:'add',agentId:settingsPage==='accounts'?'codex':harnessAgent.id,kind:'account'});
  const tabs=<div className="agent-management-tabs" role="tablist" aria-label="Agent 配置页面">
    {([['api','API 上游'],['accounts','官方账号'],['providers','其他接入'],['models','模型资料']] as const).map(([id,label])=>
      <button type="button" key={id} role="tab" aria-selected={settingsPage===id} onClick={()=>{setSettingsPage(id);setSearch('');}}>{label}</button>)}
    {administrator&&!readOnly&&<button type="button" role="tab" aria-selected={settingsPage==='customers'} onClick={()=>setSettingsPage('customers')}>客户 Key</button>}
  </div>;
  if(settingsPage==='customers'&&administrator&&!readOnly)return <div className="agent-management-page">{tabs}<CustomerKeys/></div>;
  const navigation=<>
    {tabs}
    {!showModels && !phone && <div className="agent-provider-toolbar">
      {searchBox}
      <span aria-live="polite">{table.rows.length} 个 Provider</span>
      <button type="button" className="agent-management-button" onClick={refresh} disabled={catalog.isFetching || accounts.isFetching}>
        <RefreshCw size={13} className={catalog.isFetching || accounts.isFetching ? 'animate-spin' : undefined}/>重新检测
      </button>
      {add&&settingsPage==='providers'&&<button type="button" className="agent-management-button" onClick={()=>setDialog({type:'add',agentId:'claude',kind:'api'})}>Anthropic Messages</button>}
      {add && <button type="button" className="agent-management-button agent-management-button-primary" onClick={add}>
        <Plus size={14}/>{settingsPage==='accounts'?'添加官方账号':'添加接入'}
      </button>}
    </div>}
  </>;
  return <div className="agent-management-page">
    {settingsPage==='api'?<>
      <UpstreamLibrary nav={tabs} readOnly={readOnly} upstreams={catalog.data?.upstreams??[]} legacy={legacy} engines={engines}
        refresh={refresh} loading={catalog.isFetching} renderKey={props=><ApiProviderForm shared={props} agentId="" current={props.current}
          readOnly={readOnly} onClose={finish} onEditingChange={props.onEditingChange} onBusyChange={props.onBusyChange}/>}/>
      {catalog.isError&&<div role="alert" className="agent-management-error-box">{catalog.error.message}</div>}
    </>:phone&&!showModels ? <>{tabs}<PhoneProviderTools addLabel={settingsPage==='accounts'?'添加官方账号':'添加接入'} search={searchBox} clearSearch={()=>setSearch('')} table={table} refreshing={catalog.isFetching || accounts.isFetching} refresh={refresh} add={add}/></>
      : <AgentModelInformation navigation={navigation} active={showModels}/>}
    {harness.frame}
    {!showModels&&<>
    {settingsPage!=='api'&&<>
    {accounts.isError && !readOnly && <div className="agent-management-error-box" role="alert">
      <CircleAlert size={14}/>读取 Codex 账号 Provider 失败
      <TableActionButton onClick={()=>void accounts.refetch()}>重试</TableActionButton>
    </div>}
    {settingsPage==='providers'&&<>
    {harnessUrl && harness.query.isFetching && <p role="status" className="text-xs">正在读取 Harness Provider…</p>}
    {harness.query.isError && <div className="agent-management-error-box" role="alert">
      <CircleAlert size={14}/>{harness.query.error.message}
      <a href={harnessUrl} target="_blank" rel="noreferrer">打开 Harness</a>
      <TableActionButton onClick={() => void harness.query.refetch()}>重试</TableActionButton>
    </div>}
    {harnessModel && <div className="agent-provider-toolbar">
      <span>Harness 新 agent 默认模型 · {harnessModel.provider} / {harnessModel.model}</span>
      {!readOnly && <TableActionButton onClick={() => setHarnessModel.mutate(null)} disabled={setHarnessModel.isPending}>清除 Harness 默认模型</TableActionButton>}
    </div>}
    {setHarnessModel.isError && <div className="agent-management-error-box" role="alert">{setHarnessModel.error.message}</div>}
    </>}
    {phone ? catalog.isPending ? <p role="status">正在读取 Provider…</p>
      : catalog.isError ? <div role="alert" className="agent-management-error-box">{catalog.error.message}<button onClick={refresh}>重试</button></div>
      : !table.rows.length ? <p role="status">{emptyMessage}</p>
      : <ul className="phone-provider-list" role="list" aria-label="Agent Provider">{entries}</ul>
      : <DataTable label="Agent Provider" model={table} actions actionsWidth={80} expandable minWidth={880} resetPageKey={term} className="agent-provider-table"
        loading={catalog.isPending} error={catalog.isError ? catalog.error.message : undefined} onRetry={refresh}
        empty={!table.rows.length} emptyMessage={emptyMessage}>{entries}</DataTable>}
    </>}
    {dialog && <Dialog appearance="manager" className="agent-provider-dialog" title={title} size="image" width={1160}
      maxWidth="calc(100vw - 32px)" busy={busy} onClose={close} initialFocus={dialogStart}
      actions={dialog.type==='edit' && editRow?.state?.agent.id==='codex' &&
        (editEnvironment?.kind==='account'||editProvider?.id==='native'&&!editNativeApi) && !dialog.accountDetails &&
        <button type="button" className="agent-management-button" disabled={busy} onClick={toggleDetails}>配置文件与状态</button>}>
      <div ref={dialogStart} tabIndex={-1} className="agent-provider-dialog-content">
      {dialog.type==='add' ? <>
        <div className="agent-provider-dialog-options">
          {dialog.agentId==='codex' && <label className="agent-management-field"><span>接入类型</span><select aria-label="Provider 接入类型" value={dialog.kind} disabled={busy} onChange={event=>{
            if (confirmDiscard()) { setDirty(false); setDialog({...dialog,kind:event.target.value as 'api'|'account'|'grok'|'gemini'}); }
          }}><option value="account">Codex 登录账号</option><option value="grok">Grok 订阅</option><option value="gemini">Gemini 订阅</option></select></label>}
        </div>
        {dialog.agentId===harnessAgent.id ? (!harnessUrl
          ? <DeepSeekHarnessSettings url={harnessUrl} onSaved={finish} onDirtyChange={setDirty} onBusyChange={setBusy}/>
          : !harness.query.data && harness.query.isFetching ? <p role="status">正在连接 Harness…</p>
          : harness.query.data?.canCreate ? <HarnessProviderEditor key={harnessUrl} connection={harness} selection={harnessModel}
              onSaved={finish} onDirtyChange={setDirty} onBusyChange={setBusy}/>
          : <div className="agent-management-error-box" role="alert">
              {harness.query.error?.message ?? '当前 Harness 未提供可写的自定义 Provider 配置。'}
              <a href={harnessUrl} target="_blank" rel="noreferrer">打开 Harness</a>
              <TableActionButton onClick={() => void harness.query.refetch()}>重试</TableActionButton>
            </div>)
          : dialog.agentId==='claude'?<ClaudeProviderEditor readOnly={readOnly} inDialog onSaved={()=>{finish();setSettingsPage('api');}} onDirtyChange={setDirty} onBusyChange={setBusy}/>
          : dialog.kind==='account' ? <CodexAccountProviderEditor inDialog onSaved={finish} onDirtyChange={setDirty} onBusyChange={setBusy}/>
          : dialog.kind==='grok' ? <GrokSubscriptionLogin agentId={dialog.agentId} readOnly={readOnly} onConnected={finish} onBusyChange={setBusy}/>
          : <GeminiSubscriptionLogin agentId={dialog.agentId} readOnly={readOnly} onConnected={finish} onBusyChange={setBusy}/>}
      </> : editRow && (editRow.state ? <>
        {editRow.state.providerManagement?.editor==='api' && editProvider ?
          <ApiProviderForm key={editRow.key} agentId={editRow.state.agent.id} current={editProvider}
            readOnly={readOnly} onClose={finish} onEditingChange={setDirty} onBusyChange={setBusy}/>
          : editRow.state.agent.id==='claude' && editProvider ?
          <ClaudeProviderEditor key={editRow.key} provider={editProvider} readOnly={readOnly} inDialog onSaved={finish} onDirtyChange={setDirty} onBusyChange={setBusy}/>
          : dialog.accountDetails && (editEnvironment?.kind==='account' || editProvider?.id==='native' && !editNativeApi) ?
            <CodexAccountProvider key={editRow.key} environment={editEnvironment ?? {id:'native',name:editRow.name,kind:'native',enabled:editProvider!.enabled,allowed_user_ids:null}} readOnly={readOnly} onDirtyChange={setFileDirty} nativeInfo={editProvider} onNativeEdit={toggleDetails}/>
          : editEnvironment?.kind==='account' ?
            <CodexAccountProviderEditor key={editRow.key} environment={editEnvironment} readOnly={readOnly} inDialog onSaved={finish} onRemoved={finish} onDirtyChange={setDirty} onBusyChange={setBusy}/>
          : editProvider && <ProviderEditor key={editRow.key} agentId={editRow.state.agent.id} provider={editProvider}
            defaults={editRow.state.defaults ?? []} nativeApi={editNativeApi} apiMode={editRow.authMode==='api'} accountMode={editRow.authMode==='account'} readOnly={readOnly}
            onDirtyChange={setDirty} onFileDirtyChange={setFileDirty} onBusyChange={setBusy} onRemoved={finish}/>}
      </> : editRow.harnessProvider ? (editRow.harnessProvider.editable && !readOnly
        ? <HarnessProviderEditor key={editRow.key} provider={editRow.harnessProvider} connection={harness}
            selection={harnessModel} onSaved={finish} onDirtyChange={setDirty} onBusyChange={setBusy}/>
        : <HarnessModels provider={editRow.harnessProvider} selection={harnessModel} readOnly setDefault={setHarnessModel}/>)
        : <DeepSeekHarnessSettings url={harnessUrl} readOnly={readOnly} onSaved={finish} onDirtyChange={setDirty} onBusyChange={setBusy}/>)}
      </div>
    </Dialog>}
    </>}
  </div>;
}
