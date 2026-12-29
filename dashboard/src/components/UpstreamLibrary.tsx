import { useState, type ReactNode } from 'react';
import { ChevronDown, Plus, Server, Pencil, Trash2, KeyRound, Check, RefreshCw, Search } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type ApiUpstream, type AgentProviderState, type UpstreamResult } from '../lib/api';
import { BalanceSummary } from './CodexEngineBalance';
import { Dialog } from './Dialog';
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
type Entry = { id: string; provider: AgentProviderState; origin?: string; content?: ReactNode };
type Group = ApiUpstream & { entries: Entry[] };
type Editor = { type: 'upstream' | 'key'; group: Group; current?: AgentProviderState };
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
  for (const item of legacy) {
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
        submit(!group.id);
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
        {!group.id && (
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
          {busy ? '正在保存…' : group.id ? '保存上游' : '保存并添加 Key'}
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
}: {
  upstreams: ApiUpstream[];
  legacy: Entry[];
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
  const groups = groupByUrl(upstreams, legacy);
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
    if (!busy && !save.isPending && (!dirty || window.confirm('有未保存的修改，确定丢弃吗？'))) setEditor(null);
  }
  const term = search.trim().toLowerCase();
  const matches = (values: string[]) => values.some((v) => v.toLowerCase().includes(term));
  const visible = groups.flatMap((g) => {
    const all = matches([g.name, g.baseUrl]);
    const entries = g.entries.filter(
      ({ provider: p, origin }) =>
        (!filter || field(p, 'group') === filter) &&
        (status === 'all' || p.enabled === (status === 'on')) &&
        (all || matches([p.name, origin || '', field(p, 'account'), field(p, 'group'), ...p.models])),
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
                <div className="library-entries" role="table" aria-label={g.name + ' 的 Key'}>
                  <div className="library-columns" role="row">
                    {['Key 名称', '账号', '分组', '默认模型', '倍率', '状态', '余额', '操作'].map((label) => (
                      <span role="columnheader" key={label}>
                        {label}
                      </span>
                    ))}
                  </div>
                  {g.visible.map(({ id, provider: p, content }) =>
                    content ? (
                      <div key={id}>{content}</div>
                    ) : (
                      <div key={id} className="library-row" role="row">
                        <strong role="cell" title={p.name}>
                          <KeyRound size={13} />
                          {p.name}
                        </strong>
                        <span role="cell" title={field(p, 'account')}>
                          {field(p, 'account') || '—'}
                        </span>
                        <span role="cell">
                          {field(p, 'group') ? <em title={field(p, 'group')}>{field(p, 'group')}</em> : '—'}
                        </span>
                        <span role="cell" title={p.models.join(' · ')}>
                          {p.defaultModel}
                        </span>
                        <span role="cell">
                          {field(p, 'providerRateMultiplier') ? field(p, 'providerRateMultiplier') + '×' : '—'}
                        </span>
                        <span role="cell" className="agent-provider-status">
                          <i className={'agent-management-dot ' + (p.enabled ? 'ready' : 'unknown')} />
                          {p.enabled ? '已启用' : '已停用'}
                        </span>
                        <span role="cell">
                          {!readOnly && p.enabled ? <BalanceSummary id={'provider:' + p.id} phone={false} /> : '—'}
                        </span>
                        <button
                          className="agent-management-button"
                          aria-label={(readOnly ? '查看' : '编辑') + ' Key ' + p.name}
                          onClick={() => open({ type: 'key', group: g, current: p })}
                        >
                          {readOnly ? '查看' : '编辑'}
                        </button>
                      </div>
                    ),
                  )}
                </div>
              ) : (
                <div className="library-empty">尚未添加 Key</div>
              ))}
          </section>
        );
      })}
      {editor && (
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
