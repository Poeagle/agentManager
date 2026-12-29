import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus, RefreshCw } from 'lucide-react';
import { fetchJSON } from '../lib/api';
import { copyConversationText } from '../lib/conversation-clipboard';
import { estimatedServerNow, formatDisplayTimestamp } from '../lib/display-clock';
import { Dialog } from './Dialog';
import { DataTable } from './table/DataTable';
import { TableActionButton } from './table/TableActions';
import { useTableModel } from './table/use-table-model';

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
  daily_limit: number;
  today: number;
  requests: number;
  receipts: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cached_tokens: number | null;
  expires_at: number;
  revoked_at: number | null;
  last_used_at: number | null;
};
type Catalog = { accounts: Account[]; keys: Key[]; local_only: boolean };
const button = 'agent-management-button';
const primary = button + ' agent-management-button-primary';
const field = 'min-w-0 rounded border px-2 py-1 text-sm';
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
  const [grant, setGrant] = useState<Account>();
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const accounts = query.data?.accounts ?? [];
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const source = account ? byId.get(account) : accounts[0];
  const keys = query.data?.keys ?? [];
  const status = (k: Key) =>
    k.revoked_at
      ? '已撤销'
      : k.expires_at <= estimatedServerNow()
        ? '已过期'
        : !byId.get(k.account)?.enabled
          ? '账号不可用'
          : k.today >= k.daily_limit
            ? '已达日限'
            : '有效';
  const table = useTableModel(keys, [
    { key: 'name', title: '客户 / Key', value: (k) => k.name },
    { key: 'account', title: '上游账号', value: (k) => byId.get(k.account)?.name ?? k.account },
    { key: 'status', title: '状态', value: status },
    { key: 'today', title: '今日 / 日限', value: (k) => k.today },
    { key: 'receipts', title: '回执 / 请求', value: (k) => k.requests },
    { key: 'input', title: '输入', value: (k) => k.input_tokens },
    { key: 'cached', title: '缓存', value: (k) => k.cached_tokens },
    { key: 'output', title: '输出', value: (k) => k.output_tokens },
    { key: 'expires', title: '到期时间', value: (k) => k.expires_at },
  ]);
  function close() {
    setGrant(undefined);
    setCreate(undefined);
    setRevoking(undefined);
    setSecret('');
    setError('');
  }
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!create || busy) return;
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError('');
    try {
      const result = await fetchJSON<{ secret: string }>(path, {
        method: 'POST',
        body: JSON.stringify({
          account: create.id,
          name: form.get('name'),
          models: form.getAll('model'),
          authorized: form.has('authorized'),
          daily_limit: Number(form.get('limit')),
          days: Number(form.get('days')),
        }),
      });
      setSecret(result.secret);
      void query.refetch();
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : '创建结果未知，请刷新列表核对');
    } finally {
      setBusy(false);
    }
  }
  async function approve(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!grant || busy) return;
    setBusy(true);
    setError('');
    const form = new FormData(e.currentTarget);
    try {
      await fetchJSON(path + '/subscriptions/' + grant.id, {
        method: 'PUT',
        body: JSON.stringify(
          grant.enabled
            ? { enabled: false }
            : { enabled: true, reference: form.get('reference'), authorized: form.has('authorized') },
        ),
      });
      close();
      void query.refetch();
    } catch (ex) {
      setError(ex instanceof Error ? ex.message : '保存失败，请刷新核对');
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
    <section className="flex min-w-0 flex-col gap-3 pt-3 text-xs" aria-label="客户模型服务">
      <div className="flex flex-wrap items-center gap-2">
        <label htmlFor="customer-account">上游账号</label>
        <select
          id="customer-account"
          className={field + ' max-w-full'}
          value={source?.id ?? ''}
          onChange={(e) => setAccount(e.target.value)}
        >
          {!source && <option value="">请选择账号</option>}
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        {query.data && (
          <span>
            {query.data.local_only ? '仅限服务端本机' : 'HTTPS 代理'} · {keys.length} 个客户 Key
          </span>
        )}
        <button
          type="button"
          className={button + ' ml-auto'}
          onClick={() => void query.refetch()}
          disabled={query.isFetching}
        >
          <RefreshCw size={13} />
          刷新
        </button>
        <button
          type="button"
          className={primary}
          disabled={!source?.enabled || query.isError}
          onClick={() => setCreate(source)}
        >
          <Plus size={14} />
          创建客户 Key
        </button>
      </div>
      {query.isError && <p role="alert">{query.error.message}</p>}
      {query.isPending && <p role="status">正在读取账号…</p>}
      {!accounts.length && query.isSuccess && <p>请先在「API 上游」或「官方账号」配置可用的账号和模型。</p>}
      {source && (
        <>
          <CopyField key={source.id} label="地址" value={source.base_url} />
          {source.kind !== 'API' && (
            <div className="flex flex-wrap items-center gap-2">
              <span>
                {source.enabled ? '订阅已启用客户调用' : '个人订阅不对外共享。仅单独获授权的账号可开通。'}
              </span>
              <button type="button" className={button} onClick={() => setGrant(source)}>
                {source.enabled ? '关闭客户调用' : '登记授权'}
              </button>
            </div>
          )}
          <p className="break-words" style={{ color: 'var(--text-secondary)' }}>
            使用 Bearer Key 调用 GET /models 查看可用模型。
            {[...new Set(source.models.map((m) => m.protocol))].map((p) => ' POST /' + p).join(' 或 ')}{' '}
            支持流式输出。
          </p>
        </>
      )}
      <DataTable
        model={table}
        label="全部客户 Key"
        actions
        minWidth={925}
        empty={!keys.length}
        emptyMessage="暂无客户 Key"
      >
        {table.rows.map((k) => (
          <tr key={k.id}>
            <td>
              <details>
                <summary className="cursor-pointer">{k.name}</summary>
                <div className="max-w-56 whitespace-normal break-all py-1">
                  ID {k.id}
                  <br />
                  {k.models.join('、')}
                  <br />
                  最近使用 {k.last_used_at ? formatDisplayTimestamp(k.last_used_at) : '暂无'}
                </div>
              </details>
            </td>
            <td>{byId.get(k.account)?.name ?? k.account}</td>
            <td>{status(k)}</td>
            <td>
              {k.today} / {k.daily_limit}
            </td>
            <td>
              {k.receipts} / {k.requests}
            </td>
            <td>{count(k.input_tokens)}</td>
            <td>{count(k.cached_tokens)}</td>
            <td>{count(k.output_tokens)}</td>
            <td>{formatDisplayTimestamp(k.expires_at)}</td>
            <td>
              {!k.revoked_at && <TableActionButton onClick={() => setRevoking(k)}>撤销</TableActionButton>}
            </td>
          </tr>
        ))}
      </DataTable>
      <p style={{ color: 'var(--text-secondary)' }}>
        每日上限按 UTC 零点重置，转发失败也计入请求数。Token 累计仅含已收到的用量回执，缺失项显示为 —。
      </p>
      {create && (
        <Dialog
          appearance="manager"
          title={secret ? '客户 Key 已创建' : '创建客户 Key'}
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
            <form className="flex flex-col gap-3 text-sm" onSubmit={submit}>
              <p className="break-all">{create.name}</p>
              <label className="flex flex-col gap-1">
                客户 / Key 名称
                <input required name="name" maxLength={80} className={field} />
              </label>
              <div className="grid grid-cols-2 gap-2">
                <label className="flex min-w-0 flex-col gap-1">
                  每日请求上限
                  <input
                    className={field}
                    type="number"
                    min="1"
                    max="1000000"
                    name="limit"
                    defaultValue="100"
                    required
                  />
                </label>
                <label className="flex min-w-0 flex-col gap-1">
                  有效天数
                  <input
                    className={field}
                    type="number"
                    min="1"
                    max="365"
                    name="days"
                    defaultValue="30"
                    required
                  />
                </label>
              </div>
              <fieldset className="max-h-48 overflow-auto">
                <legend>授权模型</legend>
                {create.models.map((m, i) => (
                  <label className="flex items-center gap-2 break-all py-1" key={m.model}>
                    <input type="checkbox" name="model" value={m.model} defaultChecked={i === 0} />
                    {m.model} <small className="ml-auto">{m.protocol}</small>
                  </label>
                ))}
              </fieldset>
              <label className="flex items-start gap-2">
                <input type="checkbox" name="authorized" required />
                我已确认该上游允许向外部客户提供模型 API 服务。
              </label>
              {error && <p role="alert">{error}</p>}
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
      {grant && (
        <Dialog
          appearance="manager"
          title={grant.enabled ? '关闭客户调用' : '登记上游授权'}
          busy={busy}
          onClose={close}
        >
          <form onSubmit={approve} className="flex flex-col gap-3 text-sm">
            <p className="break-all">{grant.name}</p>
            {grant.enabled ? (
              <p>此账号已签发的客户 Key 将全部撤销，重新开通后也不会恢复。</p>
            ) : (
              <>
                <p>请先核对上游协议。普通个人订阅不具备向外部客户提供 API 服务的授权。</p>
                <label className="flex flex-col gap-1">
                  合同或审批编号
                  <input
                    className={field}
                    name="reference"
                    required
                    maxLength={120}
                    placeholder="仅填编号，请勿填写凭据或合同正文"
                  />
                </label>
                <label className="flex items-start gap-2">
                  <input type="checkbox" name="authorized" required />
                  我已核实上游单独授权此账号向客户提供 API 服务。
                </label>
              </>
            )}
            {error && <p role="alert">{error}</p>}
            <footer className="flex justify-end gap-2">
              <button type="button" className={button} disabled={busy} onClick={close}>
                取消
              </button>
              <button className={primary} disabled={busy}>
                {grant.enabled ? '关闭并撤销' : '保存授权'}
              </button>
            </footer>
          </form>
        </Dialog>
      )}
      {revoking && (
        <Dialog appearance="manager" busy={busy} onClose={close} title="撤销客户 Key">
          <p className="break-all text-sm">
            撤销「{revoking.name}」后，该 Key 将无法发起新请求。已记录的用量会保留。
          </p>
          {error && <p role="alert">{error}</p>}
          <footer className="mt-4 flex justify-end gap-2">
            <button className={button} onClick={close} disabled={busy}>
              取消
            </button>
            <button className={primary} onClick={() => void revoke()} disabled={busy}>
              确认撤销
            </button>
          </footer>
        </Dialog>
      )}
    </section>
  );
}
