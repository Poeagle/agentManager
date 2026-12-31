import {WalletUsageDetails} from './WalletUsageDetails';
import { Fragment, useState, type ReactNode } from 'react';
import { ChevronDown, Plus, Server, Pencil, Trash2, Check, RefreshCw, Search } from 'lucide-react';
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
import { BalanceSummary, engineBalanceOptions } from './CodexEngineBalance';
import { Dialog } from './Dialog';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { DataTable, TableDetailRow, TableExpandButton } from './table/DataTable';
import { TableActions, TableActionButton } from './table/TableActions';
import { useTableModel, type TableColumn } from './table/use-table-model';
import './UpstreamLibrary.css';

export type EngineOption = { id: string; label: string };
export type KeyEditor = {
  upstream: ApiUpstream;
  engines: EngineOption[];
  current?: AgentProviderState;
  onSaved: (result: UpstreamResult) => void;
  onEditingChange: (value: boolean) => void;
  onBusyChange: (value: boolean) => void;
};
type Entry = {
  id: string;
  provider: UpstreamKey;
  origin?: string;
  content?: (row: KeyData) => ReactNode;
  status?: string;
  balanceId?: string;
};
type Group = ApiUpstream & { entries: Entry[] };
type Editor =
  | { type: 'upstream' | 'key'; group: Group; current?: AgentProviderState }
  | { type: 'delete'; group: Group; current: UpstreamKey };
const blank: Group = { id: '', baseUrl: '', name: '', keys: [], initialize: [], entries: [] };
function normalize(raw: string) {
  try {
    return new URL(raw).href.replace(/\/+$/, '');
  } catch {
    return raw.trim();
  }
}
const field = (p: AgentProviderState, key: string) => String(p.fields.find((f) => f.key === key)?.value ?? '');
function groupByUrl(upstreams: ApiUpstream[], legacy: Entry[]) {
  const groups = new Map<string, Group>();
  for (const upstream of upstreams)
    groups.set(normalize(upstream.baseUrl), {
      ...upstream,
      entries: upstream.keys.map((provider) => ({ id: provider.id, provider })),
    });
  const represented = new Set(
    upstreams.flatMap((u) => u.keys.flatMap((k) => [k, ...(k.variants ?? [])].flatMap((v) => v.sources ?? []))),
  );
  for (const item of legacy) {
    if (represented.has(item.id)) continue;
    const url = normalize(field(item.provider, 'baseUrl'));
    if (!groups.has(url))
      groups.set(url, {
        ...blank,
        baseUrl: url,
        name: URL.canParse(url) ? new URL(url).host : '未配置地址',
        entries: [],
      });
    groups.get(url)!.entries.push(item);
  }
  return [...groups.values()];
}

export function EngineChoices({
  engines,
  selected,
  onChange,
  disabled,
  models,
  defaults,
  onDefault,
}: {
  engines: EngineOption[];
  selected: string[];
  onChange: (ids: string[]) => void;
  disabled: boolean;
  models?: string[];
  defaults?: Record<string, string>;
  onDefault?: (id: string, model: string) => void;
}) {
  return (
    <section className="upstream-engines">
      <div>
        <strong>提前初始化</strong>
        <span>可多选，未选的引擎仍可在创建 agent 时使用</span>
      </div>
      <div className="engine-options">
        {engines.map(({ id, label }) => {
          const checked = selected.includes(id);
          return (
            <div key={id} data-checked={checked}>
              <label>
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={disabled}
                  onChange={() => onChange(checked ? selected.filter((k) => k !== id) : [...selected, id])}
                />
                {label}
              </label>
              {checked && models?.length && onDefault ? (
                <select
                  disabled={disabled}
                  aria-label={label + ' 默认模型'}
                  value={models.includes(defaults?.[id] ?? '') ? defaults?.[id] : ''}
                  onChange={(e) => onDefault(id, e.target.value)}
                >
                  <option value="">跟随 Key</option>
                  {models.map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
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
  const [name, setName] = useState(group.name);
  const [url, setUrl] = useState(group.baseUrl);
  const [initialize, setInitialize] = useState(group.initialize);
  const [confirm, setConfirm] = useState(false);
  const locked = !!group.entries.length;
  const submit = (add: boolean) =>
    save({ action: 'save_upstream', id: group.id || undefined, name, baseUrl: url, initialize }, add);
  return (
    <form
      className="upstream-form"
      onChange={() => dirty(true)}
      onSubmit={(e) => {
        e.preventDefault();
        submit(!group.id && !locked);
      }}
    >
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
      <EngineChoices engines={engines} selected={initialize} onChange={setInitialize} disabled={busy} />
      <small>新 Key 默认沿用此选择。保存 Key 时分别初始化，可为每个引擎指定默认模型。</small>
      {error && (
        <p role="alert" className="agent-management-error-box">
          {error}
        </p>
      )}
      <div className="agent-management-actions">
        {group.id && !locked && (
          <button
            type="button"
            className="agent-management-button agent-management-button-danger"
            disabled={busy}
            onClick={() => (confirm ? save({ action: 'delete_upstream', id: group.id }, false) : setConfirm(true))}
          >
            <Trash2 size={14} />
            {confirm ? '确认删除' : '删除上游'}
          </button>
        )}
        {!group.id && !locked && (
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
          {busy ? '正在保存…' : group.id || locked ? '保存上游' : '保存并添加 Key'}
        </button>
      </div>
    </form>
  );
}

export function UpstreamLibrary({
  upstreams,
  legacy,
  engines,
  readOnly,
  refresh,
  loading,
  renderKey,
  nav,
  addProvider,
}: {
  upstreams: ApiUpstream[];
  legacy: Entry[];
  engines: EngineOption[];
  readOnly: boolean;
  refresh: () => void;
  loading: boolean;
  nav: ReactNode;
  addProvider: ReactNode;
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
  const groups = groupByUrl(upstreams, legacy);
  const nativeBindings = legacy.filter((entry) => entry.provider.kind === 'native');
  const labels = [...new Set(groups.flatMap((g) => g.entries.map((e) => field(e.provider, 'group'))).filter(Boolean))];
  const filter = labels.includes(groupFilter) ? groupFilter : '';
  const save = useMutation({
    mutationFn: ({ input }: { input: Record<string, unknown>; add: boolean }) =>
      api.agentManagement.saveUpstream(input),
    onSuccess: (result, { input, add }) => {
      saved(result);
      const upstream = result.upstreams.find((p) => p.name === String(input.name).trim());
      if (add && upstream) setEditor({ type: 'key', group: { ...upstream, entries: [] } });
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
      ['agent-management-list'],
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
  const term = search.trim().toLowerCase();
  const matches = (values: string[]) => values.some((v) => v.toLowerCase().includes(term));
  const visible = groups.flatMap((g) => {
    const all = matches([g.name, g.baseUrl]);
    const entries = g.entries.filter(
      ({ provider: p, origin }) =>
        (!filter || field(p, 'group') === filter) &&
        (status === 'all' || p.enabled === (status === 'on')) &&
        (all ||
          matches([p.name, ...(p.aliases ?? []), origin || '', field(p, 'account'), field(p, 'group'), ...p.models])),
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
              placeholder="上游、地址、Key、账号或分组"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setClosed([]);
              }}
            />
          </label>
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
          {addProvider}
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
          {receipt.initialization.map(({ agent, status }) => (
            <span key={agent} data-state={status}>
              {engines.find((e) => e.id === agent)?.label} ·{' '}
              {status === 'started' ? '已启动' : status === 'prepared' ? '已准备，按需启动' : '初始化失败'}
            </span>
          ))}
          {receipt.initialization.some((item) => item.status === 'failed') && receipt.keyId && (
            <button
              className="agent-management-button"
              disabled={save.isPending}
              onClick={() =>
                save.mutate({
                  input: {
                    action: 'initialize',
                    id: receipt.keyId,
                    initialize: receipt.initialization.filter((r) => r.status === 'failed').map((r) => r.agent),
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
      {visible.map((g) => {
        const expanded = !closed.includes(g.baseUrl);
        const used = g.entries.filter((e) => e.provider.enabled).length;
        return (
          <section key={g.baseUrl} className="library-group" aria-label={g.name}>
            <header>
              <button
                className="library-toggle"
                aria-expanded={expanded}
                onClick={() => setClosed(expanded ? [...closed, g.baseUrl] : closed.filter((url) => url !== g.baseUrl))}
              >
                <ChevronDown size={15} />
                <Server size={16} />
                <strong title={g.name}>{g.name}</strong>
                <span title={g.baseUrl}>{g.baseUrl}</span>
              </button>
              <span>
                {used} / {g.entries.length} 启用
              </span>
              {!readOnly && g.baseUrl && (
                <>
                  <button
                    type="button"
                    className="agent-management-button"
                    aria-label={'编辑上游 ' + g.name}
                    onClick={() => open({ type: 'upstream', group: g })}
                  >
                    <Pencil size={12} />
                    编辑
                  </button>
                  <button
                    type="button"
                    className="agent-management-button library-add"
                    onClick={() => open({ type: 'key', group: g })}
                  >
                    <Plus size={14} />
                    添加 Key
                  </button>
                </>
              )}
            </header>
            {expanded &&
              (g.visible.length ? (
                <KeyTable
                  label={g.name + ' 的 Key'}
                  entries={g.visible}
                  readOnly={readOnly}
                  edit={(current) => open({ type: 'key', group: g, current })}
                  nativeBindings={nativeBindings}
                  remove={(current) => open({ type: 'delete', group: g, current })}
                />
              ) : (
                <div className="library-empty">尚未添加 Key</div>
              ))}
          </section>
        );
      })}
      {editor?.type === 'delete' ? (
        <Dialog appearance="manager" title="删除 Key" width={420} busy={save.isPending} onClose={close}>
          <div className="agent-provider-dialog-content">
            <p className="text-sm [overflow-wrap:anywhere]">
              确定从「{editor.group.name}」删除 Key「{editor.current.name}」吗？此操作将移除该 Key 的所有引擎绑定，无法撤销。
            </p>
            {save.isError && <p role="alert" className="agent-management-error-box">{save.error.message}</p>}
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
      ) : editor && (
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
                upstream: editor.group,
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
      )}
    </>
  );
}

function keyData(p: UpstreamKey, info?: CodexEngineBalance) {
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
  const money = (n?: number | null) =>
    n == null
      ? '—'
      : (info?.currency === 'USD' ? '$' : (info?.currency ?? '')) +
        n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
  const count = (n?: number | null) => (n == null ? '—' : n.toLocaleString('en-US'));
  return { provider: p, info, account, group, rate, status, money, count };
}

export type KeyData = ReturnType<typeof keyData>;
const columns: TableColumn<KeyData & { entry: Entry }>[] = [
  { key: 'name', title: 'Key 名称', value: (r) => r.provider.name },
  { key: 'account', title: '账号', value: (r) => r.account },
  { key: 'group', title: '分组', value: (r) => r.group },
  { key: 'model', title: '默认模型', value: (r) => r.provider.defaultModel },
  { key: 'rate', title: '倍率', value: (r) => r.rate, kind: 'number', filterMode: 'range' },
  { key: 'status', title: '状态', value: (r) => r.status },
  { key: 'balance', title: '余额', value: (r) => r.info?.amount, kind: 'number', filterMode: 'range' },
  { key: 'requests', title: '今日请求', value: (r) => r.info?.todayRequests, kind: 'number', filterMode: 'range' },
  { key: 'today', title: '今日费用', value: (r) => r.info?.todayActualCost, kind: 'number', filterMode: 'range' },
  { key: 'total', title: '累计费用', value: (r) => r.info?.totalActualCost, kind: 'number', filterMode: 'range' },
];
export const keyColumnCount = columns.length + 2;
type KeyActions = {
  readOnly: boolean;
  edit: (provider: UpstreamKey) => void;
  nativeBindings: Entry[];
  remove: (provider: UpstreamKey) => void;
};

function KeyTable({ label, entries, ...actions }: KeyActions & { label: string; entries: Entry[] }) {
  const [variants, setVariants] = useState<Record<string, string>>({});
  const selected = entries.map(
    ({ id, provider }) => provider.variants?.find((key) => key.id === variants[id]) ?? provider,
  );
  const bindings = entries.map((entry, index) => {
    const p = selected[index];
    if (actions.readOnly || !p.enabled) return undefined;
    return entry.content ? entry.balanceId : 'provider:' + p.id;
  });
  const ids = [...new Set(bindings.filter((id): id is string => !!id))];
  const balances = useQueries({ queries: ids.map(engineBalanceOptions) });
  const byId = new Map(ids.map((id, i) => [id, balances[i].data]));
  const rows = entries.map((entry, index) => {
    const binding = bindings[index];
    const key = keyData(selected[index], binding ? byId.get(binding) : undefined);
    return { entry, ...key, status: entry.status ?? key.status };
  });
  const table = useTableModel(rows, columns);
  return (
    <>
      {table.active && (
        <button type="button" className="library-reset" onClick={table.reset}>
          清除列筛选和排序
        </button>
      )}
      <DataTable
        label={label}
        model={table}
        className="library-entries"
        expandable
        actions
        fitWidth
        actionsWidth={actions.readOnly ? 76 : 110}
        empty={!table.rows.length}
        emptyMessage="没有符合筛选条件的 Key"
      >
        {table.rows.map((row) => {
          const { entry } = row;
          return entry.content ? (
            <Fragment key={entry.id}>{entry.content(row)}</Fragment>
          ) : (
            <KeyRow
              key={entry.id}
              row={row}
              {...actions}
              item={entry.provider}
              select={(id) => setVariants((current) => ({ ...current, [entry.id]: id }))}
            />
          );
        })}
      </DataTable>
    </>
  );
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
  row,
  item,
  readOnly,
  edit,
  nativeBindings,
  remove,
  select,
}: KeyActions & {
  row: KeyData;
  item: UpstreamKey;
  select: (id: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { provider: p, info, account, group, rate, status, money } = row;
  const native = nativeBindings.find((entry) => p.sources?.includes(entry.id));
  const records = [item, ...(item.variants ?? [])];
  const binding = 'provider:' + p.id;
  const client = useQueryClient();
  const refresh = useMutation({
    mutationFn: (id: string) =>
      fetchJSON<CodexEngineBalance>('/codex/environments/' + encodeURIComponent(id) + '/balance?refresh=1'),
    onSuccess: (data, id) => client.setQueryData(['codex-engine-balance', id], data),
  });
  const aliases = p.aliases?.filter((v) => v !== p.name);
  const detail = [
    ['上游 Key 名称', info?.keyName !== p.name ? info?.keyName : null],
    ['上游账号', info?.accountName !== account ? info?.accountName : null],
    ['上游分组', info?.groupName !== group ? info?.groupName : null],
    ['计费方案', info?.planName],
    ['到期时间', info?.expiresAt && formatDisplayTimestamp(info.expiresAt)],
    ['已用额度', info?.quotaUsed != null ? money(info.quotaUsed) : null],
    ['额度上限', info?.quotaLimit != null ? money(info.quotaLimit) : null],
    ['当前并发', info?.concurrency],
    ['更新时间', info?.checkedAt ? formatDisplayTimestamp(info.checkedAt) : null],
    ['其他名称', aliases?.join('、')],
    ['可用模型', p.models.join('、')],
  ];
  return (
    <>
      <tr className="library-row">
        <td>
          <TableExpandButton
            expanded={expanded}
            label={p.name + ' 用量与详情'}
            onClick={() => setExpanded(!expanded)}
          />
        </td>
        <td title={p.name}>
          <strong>{p.name}</strong>
        </td>
        <td title={account}>{account || '—'}</td>
        <td title={group}>{group || '—'}</td>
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
        <td className="key-balance">
          {!readOnly && p.enabled ? (
            <button
              type="button"
              aria-label={'更新 ' + p.name + ' 的余额和用量'}
              title="更新余额和用量"
              disabled={refresh.isPending}
              onClick={() => refresh.mutate(binding)}
            >
              {info?.status === 'available' && info.amount == null ? (
                '—'
              ) : (
                <BalanceSummary id={binding} phone={false} />
              )}
              <RefreshCw size={11} className={refresh.isPending ? 'animate-spin' : ''} />
            </button>
          ) : (
            '—'
          )}
        </td>
        <KeyUsageCells row={row} />
        <td>
          <TableActions>
            <TableActionButton aria-label={(readOnly ? '查看' : '编辑') + ' Key ' + p.name} onClick={() => edit(p)}>
              {!readOnly && <Pencil size={12} />}
              {readOnly ? '查看' : '编辑'}
            </TableActionButton>
            {!readOnly && (
              <TableActionButton
                aria-label={'删除 Key ' + p.name}
                title={native ? `本机 ${native.origin} 默认配置仍引用此 Key，无法删除` : undefined}
                disabled={!!native}
                onClick={() => remove(p)}
              >
                <Trash2 size={12} />
                删除
              </TableActionButton>
            )}
          </TableActions>
        </td>
      </tr>
      {refresh.isError && refresh.variables === binding && (
        <TableDetailRow columnCount={keyColumnCount}>
          <div role="alert">更新失败，请稍后再试</div>
        </TableDetailRow>
      )}
      {records.length > 1 && (
        <TableDetailRow columnCount={keyColumnCount}>
          <div className="key-conflict">
            同名的凭据不同，请选择要处理的记录，分别改名。
            <select aria-label="同名凭据" value={p.id} onChange={(e) => select(e.target.value)}>
              {records.map((k, index) => (
                <option key={k.id} value={k.id}>
                  {index + 1} ·{' '}
                  {[
                    field(k, 'account'),
                    field(k, 'group'),
                    k.sources?.map((s) => s.split(':')[0]).join(' / '),
                    k.defaultModel,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </option>
              ))}
            </select>
          </div>
        </TableDetailRow>
      )}
      {expanded && (
        <TableDetailRow columnCount={keyColumnCount}>
          <WalletUsageDetails name={p.name} data={info} />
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
        </TableDetailRow>
      )}
    </>
  );
}
