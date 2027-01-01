import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  LockKeyhole,
  Plus,
  RefreshCw,
  Search,
} from 'lucide-react';
import { ApiError, fetchJSON } from '../lib/api';
import { copyConversationText } from '../lib/conversation-clipboard';
import {
  beijingDateTimeInput,
  parseBeijingDateTime,
  estimatedServerNow,
  formatDisplayTimestamp,
} from '../lib/display-clock';
import { Dialog } from './Dialog';
import './CustomerKeys.css';
import { TableFrame, TableSpanningCell } from './table/DataTable';
import { CustomerCalls } from './CustomerCalls';
import { cacheRate } from './CustomerCallTable';
const path = '/agent-management/customer-keys';
type Forwarding = 'direct' | 'sdk';
type Account = {
  sdk?: {
    forwarding: Forwarding;
    concurrency: number;
    instances: number;
    idle_seconds: number;
    prewarm?: boolean;
    state?: 'idle' | 'warming' | 'ready';
  };
  id: string;
  name: string;
  kind: string;
  base_url: string;
  enabled: boolean;
  models: { model: string; protocol: string }[];
};
type Key = {
  forwarding?: Forwarding;
  id: string;
  name: string;
  account: string;
  models: string[];
  agents?: { agent_id: string; name?: string; model: string; label?: string }[];
  base_url?: string;
  concurrency_limit: number | null;
  created_at?: number;
  can_edit?: boolean;
  daily_token_limit?: number | null;
  daily_usd_limit?: number | null;
  today_tokens?: number | null;
  today_usd?: number | null;
  pending?: number;
  can_reveal?: boolean;
  masked_key?: string | null;
  can_restore?: boolean;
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
  network?: 'local' | 'lan' | 'https';
};
const button = 'agent-management-button';
const primary = button + ' agent-management-button--primary';
const count = (n: number | null) => n?.toLocaleString() ?? '—';

const usageCount = (value: number | null, metric: 'requests' | 'tokens' | 'output' = 'requests') =>
  <span>{metricText(count(value), metricColor(metric,value))}</span>;

const usd = (amount?: number | null, limit = false) =>
  amount == null
    ? '—'
    : <span>{metricText(amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 6 }), limit ? undefined : metricColor('amount', amount))}</span>;
function budgetStatus(k: Key) {
  if (k.daily_limit && k.today >= k.daily_limit) return '已达日限';
  if ((k.daily_token_limit && k.today_tokens == null) || (k.daily_usd_limit && k.today_usd == null))
    return '用量未知';
  if (k.daily_token_limit && k.today_tokens! >= k.daily_token_limit) return 'Token 达限';
  if (k.daily_usd_limit && k.today_usd! >= k.daily_usd_limit) return '金额达限';
  if ((k.daily_token_limit || k.daily_usd_limit) && k.pending) return '待结算';
  return '有效';
}
type Client = {
  ip: string;
  requests: number;
  today: number;
  probes: number;
  last_model: string | null;
  last_seen: number;
};

function KeyAccess({
  item,
  base,
  network,
  refresh,
}: {
  refresh: () => void;
  item: Key;
  base?: string;
  network: Catalog['network'];
}) {
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [restoring, setRestoring] = useState(false);
  async function restore(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy) return;
    const secret = String(new FormData(e.currentTarget).get('secret') ?? '').trim();
    setBusy(true);
    try {
      await fetchJSON(path + '/' + item.id + '/restore', {
        method: 'POST',
        body: JSON.stringify({ secret }),
      });
      setNotice('原 Key 已验证并加密保存');
      setRestoring(false);
      refresh();
    } catch {
      setNotice('补录失败，请检查原 Key 是否完整且匹配');
    } finally {
      setBusy(false);
    }
  }
  const available =
    item.can_reveal && !item.revoked_at && (!item.expires_at || item.expires_at > estimatedServerNow());
  async function access(copy: boolean) {
    if (busy || !available) return;
    setBusy(true);
    setNotice('');
    try {
      const value =
        secret ||
        (await fetchJSON<{ secret: string }>(path + '/' + item.id + '/reveal', { method: 'POST' })).secret;
      if (copy) {
        await copyConversationText(value);
        setNotice('密钥已复制');
      } else setSecret(value);
    } catch {
      setNotice(copy ? '复制失败，请显示后手动复制' : '无法读取，请刷新后核对 Key 状态');
    } finally {
      setBusy(false);
    }
  }
  const local = item.agents || network === 'local';
  return (
    <div className="ck-access">
      <div>
        <span>Base URL</span>
        <code>{base || '地址不可用'}</code>
        {base && <CopyAddress url={base} name="Base URL" />}
      </div>
      {!item.agents && (
        <div>
          <span>API Key</span>
          {available ? (
            <code>{secret || item.masked_key || 'sk-octo-••••••••'}</code>
          ) : (
            <span className="ck-muted">
              {item.revoked_at
                ? '已作废'
                : item.expires_at && item.expires_at <= estimatedServerNow()
                  ? '已过期'
                  : item.can_restore
                    ? '旧版未保存原文，原 Key 仍可使用。'
                    : '仅签发管理员可查看'}
            </span>
          )}
          {item.can_restore && (
            <button
              className="ck-link"
              onClick={() => {
                setRestoring(!restoring);
                setNotice('');
              }}
            >
              {restoring ? '取消' : '补录原 Key'}
            </button>
          )}
          {available && (
            <div className="ck-row-actions">
              <button
                className="ck-copy"
                type="button"
                aria-label={secret ? '隐藏 API Key' : '显示 API Key'}
                title={secret ? '隐藏 API Key' : '显示 API Key'}
                aria-disabled={busy}
                onClick={() => {
                  if (secret) {
                    setSecret('');
                    setNotice('');
                  } else void access(false);
                }}
              >
                {secret ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
              <button
                className="ck-copy"
                type="button"
                aria-label="复制 API Key"
                title="复制 API Key"
                aria-disabled={busy}
                onClick={() => void access(true)}
              >
                <Copy size={15} />
              </button>
            </div>
          )}
        </div>
      )}
      {restoring && item.can_restore && (
        <form className="ck-restore" onSubmit={restore}>
          <input
            aria-label="原 API Key"
            type="password"
            required
            autoComplete="off"
            name="secret"
            placeholder="粘贴原 API Key，仅校验并加密保存"
          />
          <button className={button} disabled={busy}>
            验证并保存
          </button>
        </form>
      )}
      {notice && <p role="status">{notice}</p>}
      <p className="ck-muted">
        {item.agents
          ? '内部共享 Key 由平台管理，仅限本机已授权的 agent 使用。'
          : local
            ? '仅本机可用。其他机器需使用已配置的局域网或 HTTPS 入口。'
            : network === 'lan'
              ? '局域网 · 仅在可信内网使用 HTTP，请复制完整地址。'
              : 'HTTPS 代理 · 使用完整地址和 API Key 连接。'}
      </p>
    </div>
  );
}

function Clients({ id, onRefresh }: { id: string; onRefresh: () => void }) {
  const [page, setPage] = useState(0);
  const query = useQuery({
    queryKey: ['customer-model-clients', id],
    queryFn: ({ signal }) =>
      fetchJSON<{ clients: Client[]; unattributed: number }>(path + '/' + id + '/clients', { signal }),
    gcTime: 0,
    retry: false,
  });
  const clients = query.data?.clients ?? [];
  const pages = Math.ceil(clients.length / 6);
  const current = Math.min(page, Math.max(0, pages - 1));
  return (
    <section className="ck-clients" aria-label="调用来源">
      <header>
        <strong>调用来源</strong>
        {query.data && <span className="ck-muted">{clients.length} 项</span>}
        <div className="ck-row-actions">
          {pages > 1 && (
            <>
              <button
                className="ck-copy"
                aria-label="上一页来源"
                aria-disabled={!current}
                onClick={() => current > 0 && setPage(current - 1)}
              >
                <ChevronLeft size={16} />
              </button>
              <span>
                {current + 1} / {pages}
              </span>
              <button
                className="ck-copy"
                aria-label="下一页来源"
                aria-disabled={current + 1 >= pages}
                onClick={() => current + 1 < pages && setPage(current + 1)}
              >
                <ChevronRight size={16} />
              </button>
            </>
          )}
          <button
            className="ck-copy"
            aria-label="刷新调用来源"
            title="刷新调用来源"
            aria-disabled={query.isFetching}
            onClick={() => {
              if (!query.isFetching) {
                void query.refetch();
                onRefresh();
              }
            }}
          >
            <RefreshCw size={14} />
          </button>
        </div>
      </header>
      <div className="ck-client-frame">
        <TableFrame
          label="按 IP 统计调用"
          tableClassName="ck-key-table"
          pagination={false}
          header={
            <>
              <th>来源 IP</th>
              <th>今日</th>
              <th>累计</th>
              <th>探测</th>
              <th>最近模型</th>
              <th>最近访问</th>
            </>
          }
        >
          {clients.slice(current * 6, current * 6 + 6).map((row) => (
            <tr key={row.ip}>
              <td>{row.ip === 'unknown' ? '未知来源' : row.ip === 'other' ? '其他来源' : row.ip}</td>
              <td>{count(row.today)}</td>
              <td>{count(row.requests)}</td>
              <td>{count(row.probes)}</td>
              <td>{row.last_model ?? '—'}</td>
              <td>{formatDisplayTimestamp(row.last_seen)}</td>
            </tr>
          ))}
          {!clients.length && (
            <tr>
              <TableSpanningCell columnCount={6} className="ck-no-ips">
                {query.isPending ? '正在读取…' : query.isError ? '读取失败，请刷新重试' : '暂无调用记录'}
              </TableSpanningCell>
            </tr>
          )}
        </TableFrame>
      </div>
      {!!query.data?.unattributed && (
        <p className="ck-muted">{count(query.data.unattributed)} 次历史调用未记录 IP。</p>
      )}
      <p className="ck-muted">今日按 UTC 零点重置。转发失败计入调用，查询模型列表只计探测。</p>
    </section>
  );
}

function KeyDetails({
  item,
  account,
  state,
  network,
  close,
  openCalls,
  refresh,
}: {
  item: Key;
  account?: Account;
  state: string;
  network: Catalog['network'];
  close: () => void;
  refresh: () => void;
  openCalls: () => void;
}) {
  const time = (value?: number | null) => (value ? formatDisplayTimestamp(value) : '—');
  return (
    <Dialog
      appearance="manager"
      size="lg"
      width={804}
      title="Key 详情"
      onClose={close}
      className="ck-dialog"
      actions={
        <span className="ck-state" data-state={state}>
          {state}
        </span>
      }
    >
      <div className="ck-detail">
        <header>
          <strong>{item.name}</strong>
          <span>{account?.name ?? item.account}</span>
          <code>Key ID {item.id}</code>
        </header>
        <KeyAccess
          refresh={refresh}
          item={item}
          base={item.base_url ?? account?.base_url}
          network={network}
        />
        <dl>
          <div className="ck-model-row">
            <dt>可用模型</dt>
            <dd>
              {item.models.map((model) => (
                <span key={model}>{model}</span>
              ))}
            </dd>
          </div>
          <div>
            <dt>今日调用 / 日限</dt>
            <dd>
              {usageCount(item.today)} / {item.daily_limit ? count(item.daily_limit) : '不限'}
            </dd>
          </div>
          <div>
            <dt>并发上限</dt>
            <dd>{count(item.concurrency_limit)}</dd>
          </div>
          <div>
            <dt>回执 / 请求</dt>
            <dd>
              {count(item.receipts)} / {count(item.requests)}
            </dd>
          </div>
          <div>
            <dt>输入 / 缓存 / 输出 Token</dt>
            <dd>{usageCount(item.input_tokens, 'tokens')} / {usageCount(item.cached_tokens, 'tokens')} / {usageCount(item.output_tokens, 'output')}</dd>
          </div>
          <div>
            <dt>缓存率</dt>
            <dd>{cacheRate(item)}</dd>
          </div>
          {!item.agents && (
            <>
              <div>
                <dt>今日 Token / 上限</dt>
                <dd>
                  {usageCount(item.today_tokens ?? null, 'tokens')} /{' '}
                  {item.daily_token_limit ? count(item.daily_token_limit) : '不限'}
                </dd>
              </div>
              <div>
                <dt>今日预估 USD / 上限</dt>
                <dd>
                  {usd(item.today_usd)} / {item.daily_usd_limit ? usd(item.daily_usd_limit, true) : '不限'}
                </dd>
              </div>
              <div>
                <dt>创建时间</dt>
                <dd>{time(item.created_at)}</dd>
              </div>
              <div>
                <dt>到期时间</dt>
                <dd>{time(item.expires_at)}</dd>
              </div>
            </>
          )}
          <div>
            <dt>最近调用</dt>
            <dd>{time(item.last_used_at)}</dd>
          </div>
        </dl>
        {item.agents ? (
          <section>
            <strong>连接的 agent</strong>
            {item.agents.length ? (
              item.agents.map((a, i) => (
                <p key={i}>
                  {a.name ? a.name + ' · ' : ''}
                  {a.label || a.agent_id} · {a.model}
                </p>
              ))
            ) : (
              <p>暂无连接</p>
            )}
          </section>
        ) : (
          <footer className="ck-call-link">
            <button className={button} onClick={openCalls}>
              调用记录 <ChevronRight size={14} />
            </button>
          </footer>
        )}
      </div>
    </Dialog>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [shown, setShown] = useState(false);
  const sensitive = label === '密钥';
  return (
    <div className="ck-new-field">
      <span>{label}</span>
      <textarea
        aria-label={label}
        readOnly
        rows={2}
        value={sensitive && !shown ? 'sk-octo-••••••••' + value.slice(-4) : value}
        onFocus={(event) => event.currentTarget.select()}
      />
      <div className="ck-row-actions">
        {sensitive && (
          <button
            type="button"
            className="ck-copy"
            aria-label={shown ? '隐藏 API Key' : '显示 API Key'}
            onClick={() => setShown(!shown)}
          >
            {shown ? <EyeOff size={16} /> : <Eye size={16} />}
          </button>
        )}
        <CopyAddress url={value} name={label} sensitive={sensitive} />
      </div>
    </div>
  );
}

function CopyAddress({ url, name, sensitive = false }: { url: string; name: string; sensitive?: boolean }) {
  const [feedback, setFeedback] = useState('');
  return (
    <button
      type="button"
      className="ck-copy"
      title={feedback || (sensitive ? '复制密钥' : '复制地址 · ' + url)}
      aria-label={sensitive ? '复制密钥' : '复制地址 · ' + name}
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

function ModelPicker({ models, initial }: { models: Account['models']; initial?: string[] }) {
  const [selected, setSelected] = useState(() =>
    initial
      ? models.filter((m) => initial.includes(m.model)).map((m) => m.model)
      : models.slice(0, 1).map((m) => m.model),
  );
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

function ForwardingFields({ account, item }: { account: Account; item?: Key }) {
  const [mode, setMode] = useState(item?.forwarding ?? 'direct');
  const limits = account.sdk;
  if (!limits) return null;
  return (
    <>
      <div className="ck-fields">
        <label>
          转发方式
          <select name="forwarding" value={mode} onChange={e => setMode(e.target.value as Forwarding)}>
            <option value="direct">直连上游</option>
            <option value="sdk">Codex SDK</option>
          </select>
        </label>
        {item?.agents && <>
          <label>账号 SDK 总并发
            <input type="number" name="concurrency" defaultValue={limits.concurrency} min={1} max={32} required />
          </label>
          <label>账号 SDK 实例上限
            <input type="number" name="instances" defaultValue={limits.instances} min={1} max={8} required />
          </label>
          <label>空闲回收（秒）
            <input type="number" name="idle_seconds" defaultValue={limits.idle_seconds} min={1} max={1800} required />
          </label>
        </>}
      </div>
      {item?.agents && <>
        <div className="ck-options">
          <label><input type="checkbox" name="prewarm" defaultChecked={limits.prewarm} />常驻预热 1 个实例</label>
        </div>
        <p className="ck-muted">转发方式只影响内部共享 Key。该账号的所有 SDK Key 共用资源，实例数不能超过总并发。只要还有可用的 SDK Key，就会尝试保留一个实例，计入实例上限。全平台最多常驻 4 个账号。</p>
      </>}
      {mode === 'sdk' && <p className="ck-muted">启用 SDK 后自动预热一次，不提交推理。{!item?.agents && '需要常驻预热可编辑内部共享 Key。'}对话会在服务器保存原生 JSONL，额外上下文会增加输入 Token。仅支持文本对话，工具、图片和输出上限会被拒绝。失败时不会自动直连。</p>}
    </>
  );
}

function KeyLimits({ item }: { item?: Key }) {
  const [daily, setDaily] = useState(item ? String(item.daily_limit ?? '') : '100');
  const [concurrency, setConcurrency] = useState(String(item?.concurrency_limit ?? 4));
  const [tokens, setTokens] = useState(String(item?.daily_token_limit ?? ''));
  const [budget, setBudget] = useState(String(item?.daily_usd_limit ?? ''));
  const [days, setDays] = useState('30');
  return (
    <details className="ck-limits" open={!!item}>
      <summary>
        <ChevronRight size={14} />
        <span>使用限制</span>
        <span className="ck-muted ml-auto">
          {[
            daily && daily + ' 次',
            tokens && tokens + ' Token',
            budget && budget + ' USD',
            '并发 ' + (tokens || budget ? '1' : concurrency || '—'),
            !item && days + ' 天',
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </summary>
      <div className="ck-limit-fields">
        <label>
          每日请求上限
          <input
            type="number"
            min="1"
            max="1000000"
            name="limit"
            placeholder="不限"
            value={daily}
            onChange={(e) => setDaily(e.target.value)}
          />
        </label>
        <label>
          每日 Token 上限
          <input
            type="number"
            min="1"
            max="1000000000000"
            name="tokens"
            placeholder="不限"
            value={tokens}
            onChange={(e) => setTokens(e.target.value)}
          />
        </label>
        <label>
          每日金额上限（USD）
          <input
            type="number"
            min="0.000001"
            step="0.000001"
            max="1000000"
            name="budget"
            placeholder="不限"
            value={budget}
            onChange={(e) => setBudget(e.target.value)}
          />
        </label>
        <label>
          并发上限
          <input
            type="number"
            min="1"
            max="8"
            name="concurrency"
            required
            readOnly={!!(tokens || budget)}
            value={tokens || budget ? '1' : concurrency}
            onChange={(e) => setConcurrency(e.target.value)}
          />
        </label>
        <input type="hidden" name="configuredConcurrency" value={concurrency} />
        {item ? (
          <label className="ck-expiration">
            到期时间（北京时间）
            <input
              type="datetime-local"
              name="expires"
              required
              defaultValue={beijingDateTimeInput(item.expires_at!)}
            />
          </label>
        ) : (
          <label>
            有效天数
            <input
              type="number"
              min="1"
              max="365"
              name="days"
              required
              value={days}
              onChange={(e) => setDays(e.target.value)}
            />
          </label>
        )}
      </div>
      <p className="ck-muted">
        日限留空为不限，每天北京时间 08:00 重置。Token 按输入和输出合计，金额按模型价格预估。
      </p>
      {(tokens || budget) && (
        <p className="ck-muted">
          按回执逐笔结算，同时仅允许 1 次调用。单次可能超额，达限或用量未知时暂停后续请求。
        </p>
      )}
      {item && (
        <p className="ck-muted">
          今日已用 {usageCount(item.today)} 次 · {usageCount(item.today_tokens ?? null, 'tokens')} Token · 预估{' '}
          {usd(item.today_usd)} USD
        </p>
      )}
    </details>
  );
}

export function CustomerKeys() {
  const query = useQuery({
    queryKey: ['customer-model-keys'],
    queryFn: ({ signal }) => fetchJSON<Catalog>(path, { signal }),
    refetchInterval: q => q.state.data?.accounts.some(a => a.sdk?.state === 'warming') ? 2000 : false,
    retry: (attempt, error) =>
      attempt < 4 && (error instanceof TypeError || (error instanceof ApiError && error.status >= 500)),
    gcTime: 0,
  });
  const [account, setAccount] = useState('');
  const [create, setCreate] = useState<Account>();
  const [editing, setEditing] = useState<Key>();
  const [pendingKey, setPendingKey] = useState<Key>();
  const deleting = !!pendingKey?.revoked_at;
  const action = deleting ? '删除' : '作废';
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
  const [log, setLog] = useState<Key>();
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
        ? '已作废'
        : k.expires_at && k.expires_at <= estimatedServerNow()
          ? '已过期'
          : !byId.get(k.account)?.enabled
            ? '账号不可用'
            : budgetStatus(k);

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
    setEditing(undefined);
    setPendingKey(undefined);
    setSecret('');
    setError('');
  }
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!create || busy) return;
    const form = new FormData(e.currentTarget);
    if (!editing?.agents && !form.has('model')) {
      setError('请至少选择一个模型');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const limit = (field: string) => (form.get(field) ? Number(form.get(field)) : null);
      const settings = {
        forwarding: form.get('forwarding') ?? undefined,
        name: form.get('name'),
        models: form.getAll('model'),
        daily_limit: limit('limit'),
        daily_token_limit: limit('tokens'),
        daily_usd_limit: limit('budget'),
        concurrency_limit: Number(form.get('configuredConcurrency')),
      };
      if (editing?.agents) {
        const concurrency = Number(form.get('concurrency'));
        const instances = Number(form.get('instances'));
        if (instances > concurrency) throw Error('实例上限不能超过账号 SDK 总并发');
        await fetchJSON(path + '/' + editing.id, {
          method: 'PATCH',
          body: JSON.stringify({
            forwarding: settings.forwarding,
            concurrency,
            instances,
            idle_seconds: Number(form.get('idle_seconds')),
            prewarm: form.has('prewarm'),
          }),
        });
        close();
      } else if (editing) {
        const expires = String(form.get('expires'));
        const expires_at =
          expires === beijingDateTimeInput(editing.expires_at!) ? undefined : parseBeijingDateTime(expires);
        if (
          expires_at !== undefined &&
          !(expires_at > estimatedServerNow() && expires_at <= estimatedServerNow() + 365 * 86400000)
        )
          throw Error('到期时间须在未来 365 天内');
        await fetchJSON(path + '/' + editing.id, {
          method: 'PATCH',
          body: JSON.stringify({ ...settings, expires_at }),
        });
        close();
      } else {
        const result = await fetchJSON<{ secret: string }>(path, {
          method: 'POST',
          body: JSON.stringify({ ...settings, account: create.id, days: Number(form.get('days')) }),
        });
        reset();
        setSecret(result.secret);
      }
      void query.refetch();
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : '操作结果未知，请刷新列表核对');
    } finally {
      setBusy(false);
    }
  }
  async function confirmKeyAction() {
    if (!pendingKey || busy) return;
    setBusy(true);
    setError('');
    try {
      await fetchJSON(path + '/' + pendingKey.id + (deleting ? '/record' : ''), { method: 'DELETE' });
      close();
      void query.refetch();
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : action + '结果未知，请刷新列表核对');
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
              {query.data.local_only ? '仅本机' : query.data.network === 'lan' ? '局域网' : 'HTTPS 代理'}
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
              {[
                '使用中',
                '空闲',
                '有效',
                '已达日限',
                'Token 达限',
                '金额达限',
                '用量未知',
                '待结算',
                '已过期',
                '已作废',
                '账号不可用',
              ].map((v) => (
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
          <TableFrame
            label="API Key 列表"
            tableClassName="ck-key-table"
            pagination={false}
            header={
              <>
                <th>Key 名称 / agent</th>
                <th>上游账号 / 模型</th>
                <th>状态 / 转发</th>
                <th>今日用量 / 日限</th>
                <th>Token 用量</th>
                <th>到期时间</th>
                <th>操作</th>
              </>
            }
          >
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
                    <small>
                      {k.forwarding === 'sdk' ? 'Codex SDK' : '直连'}
                      {k.forwarding === 'sdk' && !k.revoked_at && a?.sdk?.state === 'warming' && ' · 预热中'}
                      {k.forwarding === 'sdk' && !k.revoked_at && a?.sdk?.state === 'ready' && ' · 就绪'}
                    </small>
                  </td>
                  <td>
                    <span className="ck-caption">今日请求 </span>
                    {usageCount(k.today)}{' '}
                    {k.daily_limit ? (
                      <>
                        <span className="ck-muted">/ {count(k.daily_limit)}</span>
                        <progress value={k.today} max={k.daily_limit} aria-label="今日请求" />
                      </>
                    ) : k.agents ? (
                      <small>共 {count(k.requests)} 次</small>
                    ) : (
                      <span className="ck-muted">/ 不限</span>
                    )}
                    {k.daily_token_limit != null && (
                      <small>
                        Token {usageCount(k.today_tokens ?? null, 'tokens')} / {count(k.daily_token_limit)}
                      </small>
                    )}
                    {k.daily_usd_limit != null && (
                      <small>
                        USD {usd(k.today_usd)} / {usd(k.daily_usd_limit, true)}
                      </small>
                    )}
                  </td>
                  <td>
                    输入 {usageCount(k.input_tokens, 'tokens')}{' '}
                    <span className="ck-muted" title="累计缓存命中 Token ÷ 累计输入 Token">
                      缓存率 {cacheRate(k)}
                    </span>
                    <small title={'缓存 ' + count(k.cached_tokens) + ' · 输出 ' + count(k.output_tokens)}>
                      缓存 {usageCount(k.cached_tokens, 'tokens')} · 输出 {usageCount(k.output_tokens, 'output')}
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
                      {a?.enabled && (k.agents ? a.sdk : k.can_edit) && !k.revoked_at && (
                        <button
                          className="ck-link"
                          onClick={() => {
                            setEditing(k);
                            setCreate(a);
                          }}
                        >
                          编辑
                        </button>
                      )}
                      {!k.agents && (
                        <button className="ck-link" onClick={() => setLog(k)}>
                          调用记录
                        </button>
                      )}
                      {!k.agents && (
                        <button className="ck-link ck-danger" onClick={() => setPendingKey(k)}>
                          {k.revoked_at ? '删除' : '作废'}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </TableFrame>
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
      {selected && !log && (
        <KeyDetails
          key={selected.id}
          item={selected}
          openCalls={() => setLog(selected)}
          account={selectedAccount}
          state={status(selected)}
          network={query.data?.network ?? (query.data?.local_only ? 'local' : 'https')}
          close={close}
          refresh={() => void query.refetch()}
        />
      )}
      {log && (
        <CustomerCalls name={log.name} url={path + '/' + log.id + '/calls'} onClose={() => setLog(undefined)}>
          <Clients id={log.id} onRefresh={() => void query.refetch()} />
        </CustomerCalls>
      )}
      {create && (
        <Dialog
          appearance="manager"
          size="lg"
          width={secret ? 740 : 592}
          initialFocus={nameInput}
          title={secret ? 'API Key 已创建' : editing?.agents ? '内部共享 Key · ' + create.name : editing ? '编辑 API Key' : '创建 API Key'}
          busy={busy}
          onClose={close}
        >
          {secret ? (
            <div className="flex flex-col gap-3 text-sm">
              <p>{create.name} · 请妥善保管密钥，签发人可在详情中再次查看。</p>
              <CopyField label="地址" value={create.base_url} />
              <CopyField label="密钥" value={secret} />
              <button className={primary + ' self-end'} onClick={close}>
                完成
              </button>
            </div>
          ) : (
            <form className="ck-create text-sm" onSubmit={submit} onChange={() => setError('')}>
              <fieldset disabled={busy} className="grid min-w-0 gap-3">
                {!editing?.agents && <div className="ck-fields">
                  <label>
                    上游账号
                    <select
                      disabled={!!editing}
                      value={create.id}
                      onChange={(e) => setCreate(byId.get(e.target.value))}
                    >
                      {available.map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Key 名称
                    <input
                      defaultValue={editing?.name}
                      ref={nameInput}
                      required
                      name="name"
                      maxLength={80}
                      placeholder="例如项目联调"
                    />
                  </label>
                </div>}
                <ForwardingFields key={'channel-' + create.id} account={create} item={editing} />
                {!editing?.agents && <ModelPicker initial={editing?.models} key={create.id} models={create.models} />}
                {!editing?.agents && <KeyLimits item={editing} />}
                <p className="ck-muted">
                  {editing
                    ? '保存后新请求立即生效。密钥、上游账号、已用额度及调用记录保持不变。'
                    : '系统会记录来源 IP 和用量，并加密保存近期请求与回复，正文仅签发人可见。'}
                </p>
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
                  {editing ? (busy ? '保存中…' : '保存') : busy ? '创建中…' : '创建'}
                </button>
              </footer>
            </form>
          )}
        </Dialog>
      )}
      {pendingKey && (
        <Dialog appearance="manager" busy={busy} onClose={close} title={action + ' API Key'}>
          <p className="break-all text-sm">
            {deleting ? (
              <>
                将永久删除「{pendingKey.name}」及其调用记录、请求和回复正文、IP
                统计。此操作不可恢复，上游账号不受影响。
              </>
            ) : (
              <>「{pendingKey.name}」将永久失效，无法恢复或发起新请求。调用记录和用量会保留。</>
            )}
          </p>
          {error && <p role="alert">{error}</p>}
          <footer className="mt-4 flex justify-end gap-2">
            <button className={button} onClick={close} disabled={busy}>
              取消
            </button>
            <button
              className={button + ' agent-management-button-danger'}
              onClick={() => void confirmKeyAction()}
              disabled={busy}
            >
              {busy ? action + '中…' : '确认' + action}
            </button>
          </footer>
        </Dialog>
      )}
    </section>
  );
}
