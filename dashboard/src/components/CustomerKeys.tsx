import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  KeyRound,
  LockKeyhole,
  Plus,
  RefreshCw,
  Search,
} from 'lucide-react';
import { fetchJSON } from '../lib/api';
import { copyConversationText } from '../lib/conversation-clipboard';
import { estimatedServerNow, formatDisplayTimestamp } from '../lib/display-clock';
import { Dialog } from './Dialog';
import './CustomerKeys.css';
const path = '/agent-management/customer-keys';
type Account = {
  id: string;
  name: string;
  kind: string;
  base_url: string;
  enabled: boolean;
  models: { model: string; protocol: string }[];
};
type Key = {
  id: string;
  name: string;
  account: string;
  models: string[];
  agents?: { agent_id: string; name?: string; model: string; label?: string }[];
  base_url?: string;
  concurrency_limit: number | null;
  daily_limit: number | null;
  today: number;
  requests: number;
  receipts: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_tokens: number | null;
  expires_at: number | null;
  revoked_at: number | null;
  last_used_at: number | null;
};
type Catalog = {
  accounts: Account[];
  keys: Key[];
  internal_keys?: Omit<Key, 'name' | 'expires_at' | 'revoked_at' | 'daily_limit' | 'concurrency_limit'>[];
  local_only: boolean;
};
const button = 'agent-management-button';
const primary = button + ' agent-management-button--primary';
const field = 'w-full min-w-0';
const count = (n: number | null) => n?.toLocaleString() ?? '—';

function CopyField({ label, value }: { label: string; value: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <input
        className={field + ' flex-1 font-mono'}
        aria-label={label}
        readOnly
        value={value}
        onFocus={(e) => e.currentTarget.select()}
      />
      <button
        type="button"
        className={button}
        onClick={async () => {
          try {
            await copyConversationText(value);
            setFeedback('已复制');
          } catch {
            setFeedback('请手动复制');
          }
        }}
      >
        {feedback || '复制' + label}
      </button>
    </div>
  );
}

function CopyAddress({ url, name }: { url: string; name: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <button
      type="button"
      className="ck-copy"
      title={feedback || '复制地址 · ' + url}
      aria-label={'复制地址 · ' + name}
      onBlur={() => setFeedback('')}
      onClick={async () => {
        try {
          await copyConversationText(url);
          setFeedback('已复制');
        } catch {
          setFeedback('请手动复制');
        }
      }}
    >
      {feedback === '已复制' ? <Check size={14} /> : <Copy size={14} />}
      <span className="sr-only" aria-live="polite">
        {feedback}
      </span>
    </button>
  );
}

function ModelPicker({ models }: { models: Account['models'] }) {
  const [selected, setSelected] = useState(() => models.slice(0, 1).map((m) => m.model));
  const all = selected.length === models.length;
  return (
    <div role="group" aria-label="可用模型" className="ck-models">
      <div className="flex items-center gap-2">
        可用模型
        <span className="ck-muted">
          {selected.length} / {models.length}
        </span>
        {models.length > 1 && (
          <button
            type="button"
            className="ck-link ml-auto"
            onClick={() => setSelected(all ? [] : models.map((m) => m.model))}
          >
            {all ? '清空' : '全选'}
          </button>
        )}
      </div>
      <div className="ck-options">
        {models.map(({ model, protocol }) => (
          <label key={model} title={protocol}>
            <input
              type="checkbox"
              name="model"
              value={model}
              checked={selected.includes(model)}
              onChange={(e) =>
                setSelected(e.target.checked ? [...selected, model] : selected.filter((m) => m !== model))
              }
            />
            {model}
          </label>
        ))}
      </div>
    </div>
  );
}

function KeyLimits() {
  const [daily, setDaily] = useState('100');
  const [concurrency, setConcurrency] = useState('4');
  const [days, setDays] = useState('30');
  return (
    <details className="ck-limits">
      <summary>
        <ChevronRight size={14} /> <span>使用限制</span>
        <span className="ck-muted ml-auto">
          每天 {daily || '—'} 次 · 并发 {concurrency || '—'} · {days || '—'} 天
        </span>
      </summary>
      <div className="grid grid-cols-3 gap-2 pt-2">
        <label>
          每日请求上限
          <input
            type="number"
            min="1"
            max="1000000"
            name="limit"
            value={daily}
            onChange={(e) => setDaily(e.target.value)}
            required
          />
        </label>
        <label>
          并发上限
          <input
            type="number"
            min="1"
            max="8"
            name="concurrency"
            value={concurrency}
            onChange={(e) => setConcurrency(e.target.value)}
            required
          />
        </label>
        <label>
          有效天数
          <input
            type="number"
            min="1"
            max="365"
            name="days"
            value={days}
            onChange={(e) => setDays(e.target.value)}
            required
          />
        </label>
      </div>
    </details>
  );
}

export function CustomerKeys() {
  const query = useQuery({
    queryKey: ['customer-model-keys'],
    queryFn: () => fetchJSON<Catalog>(path),
    retry: false,
    gcTime: 0,
  });
  const [account, setAccount] = useState('');
  const [create, setCreate] = useState<Account>();
  const [revoking, setRevoking] = useState<Key>();
  const nameInput = useRef<HTMLInputElement>(null);
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const accounts = query.data?.accounts ?? [];
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('');
  const [kind, setKind] = useState('');

  const [detail, setDetail] = useState('');
  const [page, setPage] = useState(0);
  const available = accounts.filter((a) => a.enabled);
  const source = byId.get(account) ?? available[0] ?? accounts[0];
  const keys: Key[] = [
    ...(query.data?.keys ?? []),
    ...(query.data?.internal_keys ?? []).map((k) => ({
      ...k,
      name: '内部共享',
      daily_limit: null,
      concurrency_limit: null,
      expires_at: null,
      revoked_at: null,
    })),
  ];
  const status = (k: Key) =>
    k.agents
      ? k.agents.length
        ? '使用中'
        : '空闲'
      : k.revoked_at
        ? '已撤销'
        : k.expires_at && k.expires_at <= estimatedServerNow()
          ? '已过期'
          : !byId.get(k.account)?.enabled
            ? '账号不可用'
            : k.daily_limit && k.today >= k.daily_limit
              ? '已达日限'
              : '有效';

  const visible = keys.filter(
    (k) =>
      (!account || account === k.account) &&
      (!filter || status(k) === filter) &&
      (!kind || kind === (k.agents ? '自动' : '手动')) &&
      [
        k.name,
        k.id,
        byId.get(k.account)?.name,
        ...k.models,
        ...(k.agents ?? []).flatMap((a) => [a.name, a.agent_id, a.label]),
      ].some((v) => v?.toLowerCase().includes(search.trim().toLowerCase())),
  );
  const pageSize = 20;
  const pages = Math.ceil(visible.length / pageSize);
  const current = Math.min(page, Math.max(0, pages - 1));
  const selected = keys.find((k) => k.id === detail);
  const selectedAccount = selected && byId.get(selected.account);
  function reset() {
    setSearch('');
    setFilter('');
    setKind('');
    setAccount('');
    setPage(0);
  }
  function close() {
    setDetail('');
    setCreate(undefined);
    setRevoking(undefined);
    setSecret('');
    setError('');
  }
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!create || busy) return;
    const form = new FormData(e.currentTarget);
    if (!form.has('model')) {
      setError('请至少选择一个模型');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await fetchJSON<{ secret: string }>(path, {
        method: 'POST',
        body: JSON.stringify({
          account: create.id,
          name: form.get('name'),
          models: form.getAll('model'),
          daily_limit: Number(form.get('limit')),
          concurrency_limit: Number(form.get('concurrency')),
          days: Number(form.get('days')),
        }),
      });
      reset();

      setSecret(result.secret);
      void query.refetch();
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : '创建结果未知，请刷新列表核对');
    } finally {
      setBusy(false);
    }
  }
  async function revoke() {
    if (!revoking || busy) return;
    setBusy(true);
    setError('');
    try {
      await fetchJSON(path + '/' + revoking.id, { method: 'DELETE' });
      close();
      void query.refetch();
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : '撤销失败，请刷新列表核对');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="customer-keys" aria-label="模型 API 服务">
      <div className="ck-toolbar">
        <div className="ck-actions">
          {query.data && (
            <span className="ck-network">
              <LockKeyhole size={12} />
              {query.data.local_only ? '仅本机' : 'HTTPS 代理'}
            </span>
          )}
          <button
            type="button"
            className={button + ' ck-refresh'}
            title="刷新"
            aria-label="刷新"
            onClick={() => void query.refetch()}
            disabled={query.isFetching}
          >
            <RefreshCw className={query.isFetching ? 'animate-spin' : ''} size={14} />
          </button>
          {source?.enabled ? (
            <button
              type="button"
              className={primary}
              aria-label="创建 API Key"
              disabled={query.isError}
              onClick={() => setCreate(source)}
            >
              <Plus size={15} />
              创建 API Key
            </button>
          ) : null}
        </div>
        {keys.length > 0 && (
          <div className="ck-filters">
            <label className="ck-search">
              <Search size={15} />
              <input
                className="bg-transparent"
                type="search"
                aria-label="搜索 Key"
                placeholder="搜索名称、agent、模型"
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(0);
                }}
              />
            </label>
            <select
              aria-label="筛选账号"
              value={account}
              onChange={(e) => {
                setAccount(e.target.value);
                setPage(0);
              }}
            >
              <option value="">全部账号</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
            <select
              aria-label="筛选类型"
              value={kind}
              onChange={(e) => {
                setKind(e.target.value);
                setPage(0);
              }}
            >
              <option value="">全部类型</option>
              <option>自动</option>
              <option>手动</option>
            </select>
            <select
              aria-label="筛选状态"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setPage(0);
              }}
            >
              <option value="">全部状态</option>
              {['使用中', '空闲', '有效', '已达日限', '已过期', '已撤销', '账号不可用'].map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </div>
        )}
      </div>
      {query.isError && <p role="alert">{query.error.message}</p>}
      {query.isPending && <p role="status">正在读取账号…</p>}
      {query.isSuccess && !visible.length && (
        <div className="ck-empty">
          {keys.length ? <Search size={24} /> : <KeyRound size={25} />}
          <strong>
            {keys.length ? '没有匹配的 Key' : accounts.length ? '暂无 API Key' : '暂无上游账号'}
          </strong>
          {keys.length ? (
            <button className="ck-link" onClick={reset}>
              清除筛选
            </button>
          ) : (
            <span>
              {!accounts.length
                ? '请在「API 上游」或「官方账号」添加账号。'
                : available.length
                  ? '创建 API Key 后，可在这里查看各个 API Key 的请求和用量。'
                  : '请先为上游账号启用模型。'}
            </span>
          )}
        </div>
      )}
      {!!visible.length && (
        <div className="ck-list">
          <table aria-label="API Key 列表">
            <thead>
              <tr>
                <th>Key 名称 / agent</th>
                <th>上游账号 / 模型</th>
                <th>状态</th>
                <th>今日请求 / 日限</th>
                <th>Token 用量</th>
                <th>到期时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {visible.slice(current * pageSize, (current + 1) * pageSize).map((k) => {
                const a = byId.get(k.account);
                const url = k.base_url ?? a?.base_url;
                const agents = [...new Set(k.agents?.map((a) => a.name || a.label || a.agent_id))].join('、');
                return (
                  <tr key={k.id}>
                    <td>
                      <div className="ck-title">
                        <span className="ck-kind" data-auto={!!k.agents}>
                          {k.agents ? '自动' : '手动'}
                        </span>
                        <button className="ck-name" title={k.name} onClick={() => setDetail(k.id)}>
                          {k.name}
                        </button>
                      </div>
                      <small title={agents}>
                        {k.agents ? agents || '暂无连接' : '共 ' + count(k.requests) + ' 次请求'}
                      </small>
                    </td>
                    <td>
                      <div className="ck-clip" title={a?.name ?? k.account}>
                        {a?.name ?? k.account}
                      </div>
                      <small title={k.models.join('、')}>
                        {k.models[0]}
                        {k.models.length > 1 ? ' 等 ' + k.models.length + ' 个模型' : ''}
                      </small>
                    </td>
                    <td>
                      <span className="ck-state" data-state={status(k)}>
                        {status(k)}
                      </span>
                    </td>
                    <td>
                      <span className="ck-caption">今日请求 </span>
                      {count(k.today)}{' '}
                      {k.daily_limit ? (
                        <>
                          <span className="ck-muted">/ {count(k.daily_limit)}</span>
                          <progress value={k.today} max={k.daily_limit} aria-label="今日请求" />
                        </>
                      ) : (
                        <small>共 {count(k.requests)} 次</small>
                      )}
                    </td>
                    <td>
                      输入 {count(k.input_tokens)}
                      <small title={'缓存 ' + count(k.cached_tokens) + ' · 输出 ' + count(k.output_tokens)}>
                        缓存 {count(k.cached_tokens)} · 输出 {count(k.output_tokens)}
                      </small>
                    </td>
                    <td>
                      <span className="ck-caption">到期 </span>
                      {k.expires_at ? (
                        <>
                          {formatDisplayTimestamp(k.expires_at).split(' ')[0]}
                          <small>{formatDisplayTimestamp(k.expires_at).split(' ')[1]}</small>
                        </>
                      ) : (
                        <span className="ck-muted">随账号</span>
                      )}
                    </td>
                    <td>
                      <div className="ck-row-actions">
                        {url && <CopyAddress url={url} name={a?.name ?? k.name} />}
                        <button className="ck-link" onClick={() => setDetail(k.id)}>
                          详情
                        </button>
                        {!k.agents && !k.revoked_at && (
                          <button className="ck-link ck-danger" onClick={() => setRevoking(k)}>
                            撤销
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <footer>
            共 {visible.length} 个 API Key{' '}
            {pages > 1 && (
              <>
                <button
                  className={button}
                  aria-label="上一页"
                  disabled={!current}
                  onClick={() => setPage(current - 1)}
                >
                  <ChevronLeft size={14} />
                </button>
                {current + 1} / {pages}
                <button
                  className={button}
                  aria-label="下一页"
                  disabled={current + 1 === pages}
                  onClick={() => setPage(current + 1)}
                >
                  <ChevronRight size={14} />
                </button>
              </>
            )}
          </footer>
        </div>
      )}
      {selected && (
        <Dialog appearance="manager" title="Key 详情" onClose={close}>
          <dl className="ck-detail">
            <dt>名称</dt>
            <dd>{selected.name}</dd>
            <dt>Key ID</dt>
            <dd>{selected.id}</dd>
            <dt>上游账号</dt>
            <dd>{byId.get(selected.account)?.name ?? selected.account}</dd>
            <dt>可用模型</dt>
            <dd>{selected.models.join('、')}</dd>
            {selected.agents ? (
              <>
                <dt>连接的 agent</dt>
                <dd>
                  {selected.agents.length
                    ? selected.agents.map((a, i) => (
                        <div key={i}>
                          {a.name ? a.name + ' · ' : ''}
                          {a.label || a.agent_id} · {a.model}
                        </div>
                      ))
                    : '暂无连接'}
                </dd>
              </>
            ) : (
              <>
                <dt>每日请求上限</dt>
                <dd>{count(selected.daily_limit)}</dd>
                <dt>并发上限</dt>
                <dd>{count(selected.concurrency_limit)}</dd>
              </>
            )}
            <dt>输入 / 缓存 / 输出</dt>
            <dd>
              {[selected.input_tokens, selected.cached_tokens, selected.output_tokens].map(count).join(' / ')}
            </dd>
            <dt>回执 / 请求</dt>
            <dd>
              {count(selected.receipts)} / {count(selected.requests)}
            </dd>
            <dt>最近调用</dt>
            <dd>{selected.last_used_at ? formatDisplayTimestamp(selected.last_used_at) : '暂无'}</dd>
          </dl>
          {selectedAccount && (
            <CopyField label="地址" value={selected.base_url ?? selectedAccount.base_url} />
          )}
          {selected.agents ? (
            <p className="ck-muted mt-3">
              同一账号的 agent 共用内部 Key，由平台自动管理，仅限本机已授权会话使用。
            </p>
          ) : (
            <p className="ck-muted mt-3">
              将地址设为 Base URL，使用 Authorization: Bearer &lt;API Key&gt;。GET /models
              查看模型，按协议调用 POST /responses 或 POST /chat/completions。
            </p>
          )}
          <p className="ck-muted mt-3">
            日限按 UTC 零点重置，转发失败也计入请求数。Token 仅累计已收到的回执，缺失项显示为 —。
          </p>
        </Dialog>
      )}
      {create && (
        <Dialog
          appearance="manager"
          size="lg"
          width={540}
          initialFocus={nameInput}
          title={secret ? 'API Key 已创建' : '创建 API Key'}
          busy={busy}
          onClose={close}
        >
          {secret ? (
            <div className="flex flex-col gap-3 text-sm">
              <p>{create.name} · 密钥只显示一次，请妥善保存。</p>
              <CopyField label="地址" value={create.base_url} />
              <CopyField label="密钥" value={secret} />
              <button className={primary + ' self-end'} onClick={close}>
                完成
              </button>
            </div>
          ) : (
            <form className="ck-create text-sm" onSubmit={submit} onChange={() => setError('')}>
              <fieldset disabled={busy} className="grid min-w-0 gap-3">
                <div className="ck-fields">
                  <label>
                    上游账号
                    <select value={create.id} onChange={(e) => setCreate(byId.get(e.target.value))}>
                      {available.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Key 名称
                    <input ref={nameInput} required name="name" maxLength={80} placeholder="例如项目联调" />
                  </label>
                </div>
                <ModelPicker key={create.id} models={create.models} />
                <KeyLimits />
              </fieldset>
              {error && (
                <p role="alert" className="ck-danger">
                  {error}
                </p>
              )}
              <footer className="flex justify-end gap-2">
                <button className={button} type="button" onClick={close} disabled={busy}>
                  取消
                </button>
                <button className={primary} disabled={busy}>
                  {busy ? '创建中…' : '创建'}
                </button>
              </footer>
            </form>
          )}
        </Dialog>
      )}
      {revoking && (
        <Dialog appearance="manager" busy={busy} onClose={close} title="撤销 API Key">
          <p className="break-all text-sm">
            撤销「{revoking.name}」后，该 Key 将无法发起新请求。已记录的用量会保留。
          </p>
          {error && <p role="alert">{error}</p>}
          <footer className="mt-4 flex justify-end gap-2">
            <button className={button} onClick={close} disabled={busy}>
              取消
            </button>
            <button
              className={button + ' agent-management-button-danger'}
              onClick={() => void revoke()}
              disabled={busy}
            >
              确认撤销
            </button>
          </footer>
        </Dialog>
      )}
    </section>
  );
}
