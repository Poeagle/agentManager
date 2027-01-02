import { formatUsageTokens } from './usage-report-data';
import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import { upstreamName } from '../lib/upstream-name';
import { WalletUsageDetails } from './WalletUsageDetails';
import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, SlidersHorizontal, Plus, Pencil, Trash2, Check, RefreshCw, Search } from 'lucide-react';
import { useQueries, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  api,
  fetchJSON,
  type CodexEngineBalance,
  type ApiUpstream,
  type AgentProviderState,
  type UpstreamKey,
  type UpstreamResult,
} from '../lib/api';
import { BalanceSummary, balanceError, engineBalanceOptions } from './CodexEngineBalance';
import { Dialog } from './Dialog';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { TableActionsHeader, TableSpanningCell, TableHeaders, TableDetailRow, TableFrame } from './table/DataTable';
import { TableActions, TableActionButton } from './table/TableActions';
import { useTableModel, type TableColumn } from './table/use-table-model';
import './UpstreamLibrary.css';

export type EngineOption = { id: string; label: string };
export type KeyEditor = {
  upstream: ApiUpstream;
  upstreams: ApiUpstream[];
  engines: EngineOption[];
  current?: AgentProviderState;
  onSaved: (result: UpstreamResult) => void;
  onEditingChange: (value: boolean) => void;
  onBusyChange: (value: boolean) => void;
};
type Entry = {
  id: string;
  provider: UpstreamKey;
  duplicate?: number;
  endpoint: ApiUpstream;
};
type Group = ApiUpstream & { groupKey: string; endpoints: ApiUpstream[]; entries: Entry[] };
type Editor =
  | { type: 'upstream'; group: Group }
  | { type: 'key'; group: Group; endpoint: ApiUpstream; current?: AgentProviderState }
  | { type: 'delete'; group: Group; current: UpstreamKey };
const blank: Group = { id: '', baseUrl: '', name: '', keys: [], initialize: [], groupKey: '', endpoints: [], entries: [] };
function normalize(raw: string) {
  try {
    return new URL(raw).href.replace(/\/+$/, '');
  } catch {
    return raw.trim();
  }
}
const field = (p: AgentProviderState, key: string) => String(p.fields.find((f) => f.key === key)?.value ?? '');

// Protocol-specific paths belong to the same provider, while tenant prefixes
// and ports remain distinct. Keep the original endpoint on every Key so edits
// and new requests keep using the exact URL that was configured.
const endpointSuffixes = [
  '/v1beta/openai/chat/completions',
  '/v1beta/openai/responses',
  '/v1/chat/completions',
  '/v1/responses',
  '/v1/messages',
  '/v1beta/models',
  '/chat/completions',
  '/anthropic/v1',
  '/v1/models',
  '/responses',
  '/messages',
  '/models',
  '/v1beta/openai',
  '/v1beta',
  '/anthropic',
  '/openai',
  '/gemini',
  '/v1',
];
function upstreamGroup(raw: string) {
  const normalized = normalize(raw);
  try {
    const url = new URL(normalized);
    let path = url.pathname.replace(/\/+$/, '');
    for (let changed = true; changed; ) {
      changed = false;
      const lower = path.toLowerCase();
      const suffix = endpointSuffixes.find((item) => lower.endsWith(item));
      if (suffix) {
        path = path.slice(0, -suffix.length);
        changed = true;
      }
    }
    path = path.replace(/\/+$/, '');
    const root = url.origin + path;
    return { key: root, root };
  } catch {
    return { key: normalized, root: normalized };
  }
}
function mergeEndpoint(previous: ApiUpstream, next: ApiUpstream): ApiUpstream {
  const parent = previous.id ? previous : next.id ? next : previous;
  const keys = [...new Map([...previous.keys, ...next.keys].map((key) => [key.id, key])).values()];
  return { ...parent, keys };
}
function groupUpstreams(upstreams: ApiUpstream[]): Group[] {
  const buckets = new Map<string, { root: string; endpoints: Map<string, ApiUpstream> }>();
  for (const upstream of upstreams) {
    const url = normalize(upstream.baseUrl);
    const group = upstreamGroup(upstream.baseUrl);
    const bucket = buckets.get(group.key) ?? { root: group.root, endpoints: new Map<string, ApiUpstream>() };
    const previous = bucket.endpoints.get(url);
    bucket.endpoints.set(url, previous ? mergeEndpoint(previous, upstream) : upstream);
    buckets.set(group.key, bucket);
  }
  return [...buckets].map(([groupKey, bucket]) => {
    const endpoints = [...bucket.endpoints.values()];
    const entries = new Map<string, Entry>();
    for (const endpoint of endpoints) {
      for (const key of endpoint.keys) {
        [key, ...(key.variants ?? [])].forEach((provider, i) => {
          if (!entries.has(provider.id))
            entries.set(provider.id, {
              id: provider.id,
              provider,
              duplicate: key.variants?.length ? i + 1 : undefined,
              endpoint,
            });
        });
      }
    }
    const values = [...entries.values()];
    const first = endpoints[0];
    return {
      ...first,
      groupKey,
      baseUrl: endpoints.length > 1 ? bucket.root : first.baseUrl,
      endpoints,
      entries: values,
      keys: values.map((entry) => entry.provider),
    };
  });
}

export function EngineDefaults({
  engines,
  disabled,
  models,
  defaults,
  onDefault,
}: {
  engines: EngineOption[];
  disabled: boolean;
  models: string[];
  defaults: Record<string, string>;
  onDefault: (id: string, model: string) => void;
}) {
  if (!models.length || !engines.length) return null;
  return (
    <details className="engine-defaults">
      <summary>各引擎默认模型</summary>
      <div className="engine-options">
        {engines.map(({ id, label }) => (
          <label key={id}>
            {label}
            <select
              disabled={disabled}
              aria-label={label + ' 默认模型'}
              value={models.includes(defaults[id]) ? defaults[id] : ''}
              onChange={(e) => onDefault(id, e.target.value)}
            >
              <option value="">跟随 Key</option>
              {models.map((model) => (
                <option key={model}>{model}</option>
              ))}
            </select>
          </label>
        ))}
      </div>
    </details>
  );
}

function UpstreamForm({
  group,
  engines,
  save,
  busy,
  error,
  dirty,
}: {
  group: Group;
  engines: EngineOption[];
  save: (input: Record<string, unknown>, add: boolean) => void;
  busy: boolean;
  error?: string;
  dirty: (value: boolean) => void;
}) {
  const endpoints = group.endpoints.length ? group.endpoints : [group];
  const newUpstream = group.endpoints.length === 0;
  const endpointValue = (endpoint: ApiUpstream) => endpoint.id || endpoint.baseUrl;
  const [endpointId, setEndpointId] = useState(endpointValue(endpoints[0]));
  const endpoint = endpoints.find((item) => endpointValue(item) === endpointId) ?? endpoints[0];
  const [name, setName] = useState(endpoint.name);
  const [url, setUrl] = useState(endpoint.baseUrl);
  const initialize = endpoint.id ? endpoint.initialize : engines.map(({ id }) => id);
  const [confirm, setConfirm] = useState(false);
  const locked = !!endpoint.keys.length;
  const submit = (add: boolean) =>
    save({ action: 'save_upstream', id: endpoint.id || undefined, name, baseUrl: url, initialize }, add);
  function chooseEndpoint(value: string) {
    const next = endpoints.find((item) => endpointValue(item) === value);
    if (!next) return;
    setEndpointId(value);
    setName(next.name);
    setUrl(next.baseUrl);
    setConfirm(false);
    dirty(true);
  }
  return (
    <form
      className="upstream-form"
      onChange={() => dirty(true)}
      onSubmit={(e) => {
        e.preventDefault();
        submit(newUpstream && !locked);
      }}
    >
      {endpoints.length > 1 && (
        <label className="agent-management-field">
          <span>接入地址</span>
          <select
            aria-label="编辑接入地址"
            disabled={busy}
            value={endpointId}
            onChange={(e) => chooseEndpoint(e.target.value)}
          >
            {endpoints.map((item) => (
              <option key={endpointValue(item)} value={endpointValue(item)}>
                {item.baseUrl}
              </option>
            ))}
          </select>
        </label>
      )}
      <label className="agent-management-field">
        <span>上游名称</span>
        <input
          autoFocus
          required
          maxLength={80}
          disabled={busy}
          value={name}
          placeholder="例如 团队网关"
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label className="agent-management-field">
        <span>API 地址</span>
        <input
          required
          type="url"
          readOnly={locked}
          disabled={busy}
          value={url}
          placeholder="https://api.example.com/v1"
          onChange={(e) => setUrl(e.target.value)}
        />
      </label>
      {locked && <small>已有 Key 的地址只读。更换地址请新建上游并重新录入 Key。</small>}
      {error && (
        <p role="alert" className="agent-management-error-box">
          {error}
        </p>
      )}
      <div className="agent-management-actions">
        {endpoint.id && !locked && (
          <button
            type="button"
            className="agent-management-button agent-management-button-danger"
            disabled={busy}
            onClick={() => (confirm ? save({ action: 'delete_upstream', id: endpoint.id }, false) : setConfirm(true))}
          >
            <Trash2 size={14} />
            {confirm ? '确认删除' : '删除上游'}
          </button>
        )}
        {!endpoint.id && !locked && (
          <button
            type="button"
            className="agent-management-button"
            disabled={busy || !name.trim() || !url.trim()}
            onClick={() => submit(false)}
          >
            仅保存上游
          </button>
        )}
        <button
          type="submit"
          className="agent-management-button agent-management-button-primary"
          disabled={busy || !name.trim() || !url.trim()}
        >
          {busy ? '正在保存…' : endpoint.id || locked ? '保存上游' : '保存并添加 Key'}
        </button>
      </div>
    </form>
  );
}

export function UpstreamLibrary({
  phone = false,
  upstreams,
  engines,
  readOnly,
  refresh,
  loading,
  renderKey,
  nav,
}: {
  phone?: boolean;
  upstreams: ApiUpstream[];
  engines: EngineOption[];
  readOnly: boolean;
  refresh: () => void;
  loading: boolean;
  nav: ReactNode;
  renderKey: (props: KeyEditor) => ReactNode;
}) {
  const client = useQueryClient();
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState('');
  const [status, setStatus] = useState('all');
  const [closed, setClosed] = useState<string[]>([]);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [receipt, setReceipt] = useState<UpstreamResult>();
  const failures = receipt?.initialization.filter((item) => item.status === 'failed') ?? [];
  const groups = groupUpstreams(upstreams);
  const labels = [...new Set(groups.flatMap((g) => g.entries.map((e) => field(e.provider, 'group'))).filter(Boolean))];
  const filter = labels.includes(groupFilter) ? groupFilter : '';
  const save = useMutation({
    mutationFn: ({ input }: { input: Record<string, unknown>; add: boolean }) =>
      api.agentManagement.saveUpstream(input),
    onSuccess: (result, { input, add }) => {
      saved(result);
      const upstream = result.upstreams.find((p) => p.name === String(input.name).trim());
      if (add && upstream) {
        const group = groupUpstreams([upstream])[0];
        setEditor({ type: 'key', group, endpoint: group.endpoints[0] });
      }
    },
  });
  function saved(result: UpstreamResult) {
    setDirty(false);
    setBusy(false);
    setEditor(null);
    setReceipt(result);
    if (result.keyId) {
      setSearch('');
      setGroupFilter('');
      setStatus('all');
      setClosed([]);
    }
    client.setQueryData(
      ['agent-management-list','api'],
      (old: object | undefined) => old && { ...old, upstreams: result.upstreams },
    );
    for (const query of [
      'projects',
      'agent-management',
      'agent-provider',
      'codex-engine-balance',
      'agent-management-list',
      'codex-environments',
      'claude-environments',
      'codex-environment-management',
      'conversation-controls',
      'agent-model-catalog',
    ])
      void client.invalidateQueries({ queryKey: [query] });
  }
  function open(next: Editor) {
    save.reset();
    setDirty(false);
    setEditor(next);
  }
  function close() {
    if (busy || save.isPending || (dirty && !window.confirm('有未保存的修改，确定丢弃吗？'))) return;
    save.reset();
    setEditor(null);
  }
  const [tools, setTools] = useState(false);
  const term = search.trim().toLowerCase();
  const matches = (values: string[]) => values.some((v) => v.toLowerCase().includes(term));
  const visible = groups.flatMap((g) => {
    const all = matches([g.name, g.baseUrl, ...g.endpoints.flatMap((endpoint) => [endpoint.name, endpoint.baseUrl])]);
    const entries = g.entries.filter(
      ({ provider: p }) =>
        (!filter || field(p, 'group') === filter) &&
        (status === 'all' || p.enabled === (status === 'on')) &&
        (all ||
          matches([p.name, ...(p.aliases ?? []), field(p, 'account'), field(p, 'group'), ...p.models])),
    );
    return entries.length || (all && !filter && status === 'all') ? [{ ...g, visible: entries }] : [];
  });
  return (
    <>
      <div className="agent-management-navigation library-nav">
        {nav}
        <div className="agent-provider-toolbar">
          <label className="library-search">
            <Search size={14} />
            <input
              type="search"
              aria-label="搜索 Provider"
              placeholder={phone ? '搜索上游、Key' : '上游、地址、Key、账号或分组'}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setClosed([]);
              }}
            />
          </label>
          {phone && (
            <button
              className="agent-management-button library-filter"
              type="button"
              aria-label="筛选和更多配置"
              aria-expanded={tools}
              data-active={!!filter || status !== 'all'}
              onClick={() => setTools(!tools)}
            >
              <SlidersHorizontal size={17} />
            </button>
          )}
          {(!phone || tools) && (
            <>
              {labels.length > 0 && (
                <select
                  aria-label="Key 分组"
                  value={filter}
                  onChange={(e) => {
                    setGroupFilter(e.target.value);
                    setClosed([]);
                  }}
                >
                  <option value="">全部分组</option>
                  {labels.map((label) => (
                    <option key={label}>{label}</option>
                  ))}
                </select>
              )}
              <select aria-label="Key 状态" value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="all">全部状态</option>
                <option value="on">已启用</option>
                <option value="off">已停用</option>
              </select>
            </>
          )}
          <button
            type="button"
            aria-label="重新检测"
            title="重新检测"
            className="agent-management-button"
            onClick={refresh}
            disabled={loading}
          >
            <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
          </button>
          {!readOnly && (
            <button
              type="button"
              className="agent-management-button agent-management-button-primary"
              onClick={() => open({ type: 'upstream', group: blank })}
            >
              <Plus size={14} />
              新增上游
            </button>
          )}
        </div>
      </div>
      {receipt && (
        <div className="library-receipt" role="status">
          <Check size={14} />
          已保存
          {failures.map(({ agent, status }) => (
            <span key={agent} data-state={status}>
              {engines.find((e) => e.id === agent)?.label ?? agent} · 初始化失败
            </span>
          ))}
          {failures.length > 0 && receipt.keyId && (
            <button
              className="agent-management-button"
              disabled={save.isPending}
              onClick={() =>
                save.mutate({
                  input: {
                    action: 'initialize',
                    id: receipt.keyId,
                    initialize: failures.map((r) => r.agent),
                  },
                  add: false,
                })
              }
            >
              重试失败项
            </button>
          )}
          <button className="library-dismiss" onClick={() => setReceipt(undefined)}>
            关闭
          </button>
        </div>
      )}
      {save.isError && !editor && <p role="alert">{save.error.message}</p>}
      {!visible.length && (
        <div className="library-empty" role="status">
          {loading ? '正在读取上游…' : term || filter || status !== 'all' ? '没有匹配的上游或 Key' : '暂无 API 上游'}
        </div>
      )}
      {!!visible.length && (
        <KeyTable
          groups={visible}
          readOnly={readOnly}
          phone={phone}

          open={open}
          closed={closed}
          toggle={(key) => setClosed((old) => (old.includes(key) ? old.filter((item) => item !== key) : [...old, key]))}
        />
      )}
      {editor?.type === 'delete' ? (
        <Dialog appearance="manager" title="删除 Key" width={420} busy={save.isPending} onClose={close}>
          <div className="agent-provider-dialog-content">
            <p className="text-sm [overflow-wrap:anywhere]">
              确定从「{editor.group.name}」删除 Key「{editor.current.name}」吗？此操作将移除该 Key
              的所有引擎绑定，无法撤销。
            </p>
            {save.isError && (
              <p role="alert" className="agent-management-error-box">
                {save.error.message}
              </p>
            )}
            <div className="agent-management-actions justify-end">
              <button type="button" className="agent-management-button" disabled={save.isPending} onClick={close}>
                取消
              </button>
              <button
                type="button"
                className="agent-management-button agent-management-button-danger"
                disabled={readOnly || save.isPending}
                onClick={() => save.mutate({ input: { action: 'delete_key', id: editor.current.id }, add: false })}
              >
                {save.isPending ? '正在删除…' : '确认删除'}
              </button>
            </div>
          </div>
        </Dialog>
      ) : (
        editor && (
          <Dialog
            appearance="manager"
            className="agent-provider-dialog"
            size="image"
            width={editor.type === 'key' ? 1060 : 560}
            maxWidth="calc(100vw - 24px)"
            busy={busy || save.isPending}
            onClose={close}
            title={
              editor.type === 'upstream'
                ? editor.group.baseUrl
                  ? '配置上游'
                  : '新增上游'
                : (editor.current ? (readOnly ? '查看 Key' : '编辑 Key') : '添加 Key') + ' · ' + editor.group.name
            }
          >
            <div className="agent-provider-dialog-content">
              {editor.type === 'key' ? (
                renderKey({
                  upstream: editor.endpoint,
                  upstreams: editor.group.endpoints.length ? editor.group.endpoints : [editor.endpoint],
                  engines,
                  current: editor.current,
                  onSaved: saved,
                  onEditingChange: setDirty,
                  onBusyChange: setBusy,
                })
              ) : (
                <UpstreamForm
                  {...editor}
                  engines={engines}
                  dirty={setDirty}
                  busy={save.isPending}
                  error={save.error?.message}
                  save={(input, add) => save.mutate({ input, add })}
                />
              )}
            </div>
          </Dialog>
        )
      )}
    </>
  );
}

function keyData(entry: Entry & { parent: Group }, columnCount: number, info?: CodexEngineBalance) {
  const { provider: p, duplicate } = entry;
  const account = field(p, 'account') || info?.accountName;
  const group = field(p, 'group') || info?.groupName;
  const rate = info?.upstreamRate ?? (field(p, 'providerRateMultiplier') || undefined);
  const status = !p.enabled
    ? '已停用'
    : info?.upstreamStatus === 'expired'
      ? '已到期'
      : info?.upstreamStatus === 'quota_exhausted'
        ? '额度用尽'
        : info?.upstreamStatus === 'disabled'
          ? '上游停用'
          : info?.valid === false
            ? '已失效'
            : '已启用';
  const money = (n: number | null | undefined, metric: 'amount' | 'balance' | 'limit' = 'amount') =>
    n == null
      ? '—'
      : <span>{info?.currency === 'USD' ? '$' : info?.currency}
          {metricText(n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 }), metric==='limit'?undefined:metricColor(metric,n))}</span>;
  const count = (n?: number | null) => (n == null ? '—' : <span>{metricText(formatUsageTokens(n), metricColor('requests',n))}</span>);
  const wire = field(p, 'protocol') || p.kind;
  const protocol =
    wire === 'anthropic_messages' || wire === 'messages'
      ? 'Claude'
      : wire === 'gemini'
        ? 'Gemini'
        : wire === 'chat_completions'
          ? 'Chat'
          : wire === 'responses'
            ? 'Responses'
            : '—';
  return {
    provider: p,
    displayName: duplicate ? p.name + ' · ' + duplicate : p.name.trim() || '未命名 Key',
    columnCount,
    info,
    account,
    group,
    rate,
    status,
    money,
    count,
    protocol,
  };
}

export type KeyData = ReturnType<typeof keyData>;
const columns: TableColumn<KeyData & { entry: Entry & { parent: Group } }>[] = [
  { key: 'name', title: 'Key 名称', value: (r) => r.displayName },
  { key: 'protocol', title: '协议', value: (r) => r.protocol },
  { key: 'group', title: '分组', value: (r) => r.group },
  { key: 'model', title: '默认模型', value: (r) => r.provider.defaultModel },
  { key: 'rate', title: '倍率', value: (r) => r.rate, kind: 'number', filterMode: 'range' },
  { key: 'status', title: '状态', value: (r) => r.status },
  { key: 'balance', title: '余额', value: (r) => r.info?.amount, kind: 'number', filterMode: 'range' },
  { key: 'requests', title: '今日请求', value: (r) => r.info?.todayRequests, kind: 'number', filterMode: 'range' },
  { key: 'today', title: '今日费用', value: (r) => r.info?.todayActualCost, kind: 'number', filterMode: 'range' },
  { key: 'total', title: '累计费用', value: (r) => r.info?.totalActualCost, kind: 'number', filterMode: 'range' },
];

type KeyActions = {
  phone: boolean;
  readOnly: boolean;
  edit: (provider: UpstreamKey) => void;
  remove: (provider: UpstreamKey) => void;
};

function KeyTable({
  groups,
  open,
  closed,
  toggle,
  phone,
  readOnly,
}: {
  groups: (Group & { visible: Entry[] })[];
  open: (next: Editor) => void;
  closed: string[];
  toggle: (url: string) => void;
  phone: boolean;
  readOnly: boolean;
}) {
  const entries = groups.flatMap((group) => group.visible.map((entry) => ({ ...entry, parent: group })));

  // Hidden columns must not consume width when a detail row spans the table.
  const actionsHeader = useRef<HTMLTableCellElement>(null);
  const [columnCount, setColumnCount] = useState(phone ? 6 : columns.length + 1);
  useLayoutEffect(() => {
    const header = actionsHeader.current?.parentElement;
    if (!header) return;
    const measure = () =>
      setColumnCount(Array.from(header.children).filter((cell) => getComputedStyle(cell).display !== 'none').length);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, [phone]);
  const bindings = entries.map((entry) => {
    const p = entry.provider;
    if (readOnly || !p.enabled || closed.includes(entry.parent.groupKey)) return undefined;
    return 'provider:' + p.id;
  });
  const ids = [...new Set(bindings.filter((id): id is string => !!id))];
  const balances = useQueries({ queries: ids.map(engineBalanceOptions) });
  const byId = new Map(ids.map((id, i) => [id, balances[i].data]));
  const rows = entries.map((entry, index) => {
    const binding = bindings[index];
    const key = keyData(entry, columnCount, binding ? byId.get(binding) : undefined);
    return { entry, ...key };
  });
  const table = useTableModel(rows, columns);
  // Sort/filter Key values once, then put the children back under their own parent.
  const children = new Map<string, typeof table.rows>();
  for (const row of table.rows) {
    const key = row.entry.parent.groupKey;
    if (!children.has(key)) children.set(key, []);
    children.get(key)!.push(row);
  }
  const filtering = Object.keys(table.filters).length > 0;
  const visible = groups.filter((g) => !filtering || children.has(g.groupKey));
  return (
    <>
      {table.active && (
        <button type="button" className="library-reset" onClick={table.reset}>
          清除列筛选和排序
        </button>
      )}
      <TableFrame
        label="上游与 Key"
        className={phone ? 'phone-key-wrap' : 'library-entries'}
        fitWidth={phone}
        tableClassName={phone ? 'phone-key-table' : 'data-table'}
        pagination={false}
        header={
          phone ? (
            <>
              <th>Key 名称</th>
              <th>协议</th>
              <th>余额</th>
              <th className="phone-request">请求</th>
              <th>今日费用</th>
              <th ref={actionsHeader}>操作</th>
            </>
          ) : (
            <>
              <TableHeaders model={table} />
              <TableActionsHeader headerRef={actionsHeader} />
            </>
          )
        }
      >
        {!visible.length && <TableDetailRow columnCount={columnCount}>没有符合筛选条件的 Key</TableDetailRow>}
        {visible.map((g) => {
          const expanded = !closed.includes(g.groupKey);
          const used = g.entries.filter((e) => e.provider.enabled).length;
          const name = upstreamName(g.baseUrl, g.name);
          const count = used + ' / ' + g.entries.length;
          const items = children.get(g.groupKey) ?? [];
          const endpointCount = new Set(g.endpoints.map((endpoint) => endpoint.baseUrl)).size;
          const groupTitle = [g.name, g.baseUrl, ...(endpointCount > 1 ? g.endpoints.map((endpoint) => endpoint.baseUrl) : [])].join(' · ');
          return (
            <Fragment key={g.groupKey}>
              <tr className="library-parent">
                <TableSpanningCell columnCount={columnCount}>
                  <div className="library-summary">
                    <button
                      type="button"
                      className="library-toggle"
                      title={groupTitle}
                      aria-label={(expanded ? '收起' : '展开') + '上游 ' + g.name}
                      aria-expanded={expanded}
                      onClick={() => toggle(g.groupKey)}
                    >
                      <ChevronDown size={15} />
                      <span>{name}</span>
                    </button>
                    {g.baseUrl && !phone && (
                      <span className="library-address" title={g.endpoints.map((endpoint) => endpoint.baseUrl).join('\n')}>
                        {g.baseUrl}
                        {endpointCount > 1 && <span className="library-endpoint-count"> · {endpointCount} 个地址</span>}
                      </span>
                    )}
                    {g.baseUrl && <span className="library-enabled">{phone ? count : count + ' 启用'}</span>}
                    {!readOnly && g.baseUrl && (
                      <TableActions>
                        <TableActionButton
                          aria-label={'编辑上游 ' + g.name}
                          onClick={() => open({ type: 'upstream', group: g })}
                        >
                          {phone ? <Pencil size={15} /> : '编辑'}
                        </TableActionButton>
                        <TableActionButton aria-label="添加 Key" onClick={() => open({ type: 'key', group: g, endpoint: g.endpoints[0] })}>
                          {phone ? (
                            <>
                              <Plus size={14} />
                              Key
                            </>
                          ) : (
                            '添加 Key'
                          )}
                        </TableActionButton>
                      </TableActions>
                    )}
                  </div>
                </TableSpanningCell>
              </tr>
              {expanded &&
                items.map((row) => {
                  const { entry } = row;
                  return (
                    <KeyRow
                      key={entry.id}
                      row={row}
                      phone={phone}
                      readOnly={readOnly}

                      edit={(current) => open({ type: 'key', group: g, endpoint: entry.endpoint, current })}
                      remove={(current) => open({ type: 'delete', group: g, current })}
                    />
                  );
                })}
            </Fragment>
          );
        })}
      </TableFrame>
    </>
  );
}

export function UpstreamGroupCell({ group }: { group?: string }) {
  return <td title={group}>{group ? <span className="library-group-label">{group}</span> : '—'}</td>;
}

export function KeyUsageCells({ row }: { row: KeyData }) {
  const { info, money, count } = row;
  return (
    <>
      <td>{count(info?.todayRequests)}</td>
      <td>{money(info?.todayActualCost)}</td>
      <td>{money(info?.totalActualCost)}</td>
    </>
  );
}

function KeyRow({
  phone,
  row,
  readOnly,
  edit,
  remove,
}: KeyActions & {
  row: KeyData;
}) {
  const [expanded, setExpanded] = useState(false);
  const { provider: p, displayName, info, account, group, rate, status, money } = row;
  const native = p.sources?.includes('codex:native');
  const binding = 'provider:' + p.id;
  const client = useQueryClient();
  const refresh = useMutation({
    mutationFn: (id: string) =>
      fetchJSON<CodexEngineBalance>('/codex/environments/' + encodeURIComponent(id) + '/balance?refresh=1'),
    onSuccess: (data, id) => client.setQueryData(['codex-engine-balance', id], data),
  });
  const aliases = p.aliases?.filter((v) => v !== p.name);
  const detail: [string, ReactNode][] = [
    ['上游 Key 名称', info?.keyName !== p.name ? info?.keyName : null],
    ['上游账号', phone ? null : account],
    ['上游返回账号', info?.accountName !== account ? info?.accountName : null],
    ['上游分组', info?.groupName !== group ? info?.groupName : null],
    ['分组倍率', info?.groupRate != null ? info.groupRate + '×' : null],
    ['生效倍率', info?.upstreamRate != null ? info.upstreamRate + '×' : null],
    ['解析倍率', info?.resolvedRate != null && info.resolvedRate !== info.upstreamRate ? info.resolvedRate + '×' : null],
    ['峰时计费', info?.peakRateEnabled == null ? null : info.peakRateEnabled ? '开启' : '关闭'],
    ['峰时倍率', info?.peakRateEnabled && info.peakMultiplier != null ? info.peakMultiplier + '×' : null],
    ['峰时时段', info?.peakRateEnabled && info.peakStart && info.peakEnd ? info.peakStart + '–' + info.peakEnd + (info.timeZone ? ' ' + info.timeZone : '') : null],
    ['分组说明', info?.groupDescription],
    ['倍率观测', info?.rateObservedAt ? formatDisplayTimestamp(info.rateObservedAt) : null],
    ['计费方案', info?.planName],
    ['到期时间', info?.expiresAt && formatDisplayTimestamp(info.expiresAt)],
    ['已用额度', info?.quotaUsed != null ? money(info.quotaUsed) : null],
    ['额度上限', info?.quotaLimit != null ? money(info.quotaLimit,'limit') : null],
    ['当前并发', info?.concurrency],
    ['更新时间', info?.checkedAt ? formatDisplayTimestamp(info.checkedAt) : null],
    ['其他名称', aliases?.join('、')],
    ['来源', p.sources?.map((s) => s.split(':')[0]).join(' / ')],
    ['可用模型', p.models.join('、')],
  ];
  const error = !phone && info?.amount == null && info?.status !== 'available'
    ? info?.error || (info?.status === 'unsupported' ? 'unsupported' : undefined)
    : undefined;
  const balance =
    !readOnly && p.enabled ? (
      <button
        type="button"
        aria-label={'更新 ' + displayName + ' 的余额和用量'}
        aria-description={error ? balanceError(error) : undefined}
        title={error ? `${balanceError(error)} · 点击重试` : '更新余额和用量'}
        disabled={refresh.isPending}
        onClick={() => refresh.mutate(binding)}
      >
        {error ? (
          <span className="library-balance-note">{error === 'unsupported' ? '不支持' : '查询失败'}</span>
        ) : info?.status === 'available' && info.amount == null ? '—' : <BalanceSummary id={binding} phone={phone} />}
        <RefreshCw size={11} className={refresh.isPending ? 'animate-spin' : ''} />
      </button>
    ) : (
      '—'
    );
  const controls = (
    <TableActions>
      {!phone && <WalletUsageDetails name={displayName} data={info} trigger="view" details={detail}/>}
      {phone && (
        <TableActionButton
          aria-expanded={expanded}
          aria-label={(expanded ? '收起' : '展开') + displayName + ' 用量与详情'}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? '收起' : '查看'}
        </TableActionButton>
      )}
      <TableActionButton aria-label={(readOnly ? '查看' : '编辑') + ' Key ' + displayName} onClick={() => edit(p)}>
        {!readOnly && <Pencil size={12} />}
        {readOnly ? '配置' : '编辑'}
      </TableActionButton>
      {!readOnly && (
        <TableActionButton
          aria-label={'删除 Key ' + displayName}
          title={native ? '本机默认配置仍引用此 Key，无法删除' : undefined}
          disabled={!!native}
          onClick={() => remove(p)}
        >
          <Trash2 size={12} />
          删除
        </TableActionButton>
      )}
    </TableActions>
  );
  const metadata = (
    <dl className="key-details">
      {detail
        .filter(([, value]) => value != null && value !== '')
        .map(([title, value]) => (
          <div key={title}>
            <dt>{title}</dt>
            <dd>{value}</dd>
          </div>
        ))}
    </dl>
  );
  const { columnCount } = row;
  return (
    <>
      {phone ? (
        <PhoneKeyRow
          row={row}
          expanded={expanded}
          toggle={() => setExpanded(!expanded)}
          balance={balance}
          actions={controls}
        >
          {metadata}
        </PhoneKeyRow>
      ) : (
        <tr className="library-row">
          <td title={p.name}>
            <span>{displayName}</span>
          </td>
          <td>{row.protocol}</td>
          <UpstreamGroupCell group={group} />
          <td title={p.models.join(' · ')}>{p.defaultModel || '—'}</td>
          <td title={info?.upstreamRate != null ? '上游返回的倍率' : '已配置倍率'}>
            {rate != null ? rate + '×' : '—'}
          </td>
          <td>
            <span className="agent-provider-status">
              <i className={'agent-management-dot ' + (status === '已启用' ? 'ready' : 'unknown')} />
              {status}
            </span>
          </td>
          <td className="key-balance">{balance}</td>
          <KeyUsageCells row={row} />
          <td>{controls}</td>
        </tr>
      )}
      {refresh.isError && refresh.variables === binding && (
        <TableDetailRow columnCount={columnCount}>
          <div role="alert">更新失败，请稍后再试</div>
        </TableDetailRow>
      )}
      {!phone && expanded && (
        <TableDetailRow columnCount={columnCount}>
          <WalletUsageDetails name={p.name} data={info} />
          {metadata}
        </TableDetailRow>
      )}
    </>
  );
}

export function PhoneKeyRow({
  row,
  expanded,
  toggle,
  actions,
  balance,
  rate,
  children,
}: {
  row: KeyData;
  expanded: boolean;
  toggle: () => void;
  actions: ReactNode;
  balance: ReactNode;
  rate?: ReactNode;
  children?: ReactNode;
}) {
  const { provider, status, info, money, count } = row;
  const action = expanded ? '收起' : '查看';
  const ready = status === '已启用' || status === '正常';
  return (
    <>
      <tr className="phone-key-row">
        <th scope="row">
          <span className="phone-key-name">
            <i className={'agent-management-dot ' + (ready ? 'ready' : 'unknown')} aria-label={status} role="img" />
            {row.displayName}
          </span>
        </th>
        <td>{row.protocol === 'Responses' ? 'Resp.' : row.protocol}</td>
        <td>
          {info?.error === 'unsupported' && info.amount == null ? '不支持' : money(info?.amount,'balance')}
          {info?.status === 'stale' && (
            <span title="已过期" className="key-stale">
              <span className="sr-only">已过期</span>!
            </span>
          )}
        </td>
        <td className="phone-request">{count(info?.todayRequests)}</td>
        <td>{money(info?.todayActualCost)}</td>
        <td>
          <button
            type="button"
            aria-label={action + ' ' + row.displayName + ' 详情'}
            aria-expanded={expanded}
            onClick={toggle}
          >
            {action}
          </button>
        </td>
      </tr>
      {expanded && (
        <TableDetailRow columnCount={row.columnCount}>
          <div className="phone-key-actions">
            <strong>{row.displayName}</strong>
            {actions}
          </div>
          <dl className="key-details">
            <div>
              <dt>协议</dt>
              <dd>{row.protocol}</dd>
            </div>
            <div>
              <dt>今日请求</dt>
              <dd>{count(info?.todayRequests)}</dd>
            </div>
            <div>
              <dt>今日费用</dt>
              <dd>{money(info?.todayActualCost)}</dd>
            </div>
            <div>
              <dt>状态</dt>
              <dd>{status}</dd>
            </div>
            <div>
              <dt>默认模型</dt>
              <dd>{provider.defaultModel || '—'}</dd>
            </div>
            <div>
              <dt>倍率</dt>
              <dd>{rate ?? (row.rate == null ? '—' : row.rate + '×')}</dd>
            </div>
            {row.account && <div>
              <dt>上游账号</dt>
              <dd>{row.account}</dd>
            </div>}
            <div>
              <dt>分组</dt>
              <dd>{row.group || '—'}</dd>
            </div>
            <div>
              <dt>累计费用</dt>
              <dd>{money(info?.totalActualCost)}</dd>
            </div>
          </dl>
          <div className="key-balance">{balance}</div>
          <WalletUsageDetails name={row.displayName} data={info} />
          {children}
        </TableDetailRow>
      )}
    </>
  );
}
