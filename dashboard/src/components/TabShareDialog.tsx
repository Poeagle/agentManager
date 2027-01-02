import {formatDisplayTimestamp, estimatedServerNow, beijingDateTimeInput, parseBeijingDateTime} from '../lib/display-clock';
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { Dialog } from './Dialog';
import { DataTable } from './table/DataTable';
import { TableActionButton, TableActions } from './table/TableActions';
import { useTableModel } from './table/use-table-model';
import { copyConversationText } from '../lib/conversation-clipboard';
import { tabShareApi, tabShareLabels, type TabSharePermission } from '../lib/tab-share';

export function TabShareDialog({ sessionId, label, onClose }: { sessionId: string; label: string; onClose: () => void }) {
  const list = useQuery({ queryKey: ['tab-share-links', sessionId], queryFn: () => tabShareApi.list(sessionId),
    retry: false, refetchInterval: 30_000 });
  const table = useTableModel(list.data?.links ?? [], [
    { key:'link', title:'链接', value:link => link.id, interactive:false },
    { key:'permission', title:'权限', value:link => tabShareLabels[link.permission] },
    { key:'expires_at', title:'到期时间', value:link => link.expires_at, kind:'date',
      format:value => formatDisplayTimestamp(Number(value)) },
  ]);
  const [adding, setAdding] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const [permission, setPermission] = useState<TabSharePermission>('read');
  const [expires, setExpires] = useState('');
  const [createdUrls, setCreatedUrls] = useState<Record<string, string>>({});
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  function openForm() {
    setPermission('read');
    setExpires(beijingDateTimeInput(estimatedServerNow() + 24 * 60 * 60_000));
    setError('');
    setMessage('');
    setAdding(true);
  }

  async function change(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      await action();
      await list.refetch();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败');
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={`共享链接 · ${label}`} onClose={onClose} busy={busy} size="report" width={960} appearance="manager">
    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
      <p className="flex-1 text-xs text-[var(--text-secondary)]">持有链接的人无需登录即可查看此 agent 的对话。</p>
      {list.data?.can_create && <button ref={addButton} type="button" disabled={busy} aria-expanded={adding}
        className="flex items-center gap-1 rounded bg-[var(--accent)] px-3 py-2 text-xs text-white disabled:opacity-40"
        onClick={() => adding ? setAdding(false) : openForm()}><Plus size={14} aria-hidden="true" />新增链接</button>}
    </div>

    {adding && list.data?.can_create && <form aria-label="新增链接" className="mb-3 space-y-2 rounded border border-[var(--border)] p-3"
      onSubmit={event => {
        event.preventDefault();
        void change(async () => {
          const { link } = await tabShareApi.create(sessionId, permission, parseBeijingDateTime(expires));
          setCreatedUrls(urls => ({ ...urls, [link.id]: new URL(link.share_path, window.location.origin).href }));
          setAdding(false);
          setMessage('链接已创建，请在关闭窗口前复制。');
        });
      }}>
      <div className="flex flex-wrap items-end gap-2 text-xs">
        <label>链接权限<select autoFocus className="mt-1 block rounded border border-[var(--border)] bg-[var(--bg-primary)] p-2"
          value={permission} disabled={busy} onChange={event => setPermission(event.target.value as TabSharePermission)}>
          <option value="read">{tabShareLabels.read}</option>
          {list.data.can_ask && <option value="ask">{tabShareLabels.ask}</option>}
        </select></label>
        <label>到期时间<input title="北京时间（UTC+8）" type="datetime-local" required
          className="mt-1 block rounded border border-[var(--border)] bg-[var(--bg-primary)] p-2"
          value={expires} min={beijingDateTimeInput(estimatedServerNow())} max={beijingDateTimeInput(estimatedServerNow() + 30 * 24 * 60 * 60_000)}
          disabled={busy} onChange={event => setExpires(event.target.value)} /></label>
        <button type="button" disabled={busy} onClick={() => { setAdding(false); setError(''); addButton.current?.focus(); }}
          className="rounded border border-[var(--border)] px-3 py-2">取消</button>
        <button type="submit" disabled={busy || !expires || (permission === 'ask' && !list.data.can_ask)}
          className="rounded bg-[var(--accent)] px-3 py-2 text-white disabled:opacity-40">生成链接</button>
      </div>
      {permission === 'ask' && <p className="text-xs text-[var(--text-secondary)]">
        提问会进入原会话，Agent 按原会话权限执行。请仅发给可信的人。
      </p>}
    </form>}

    <DataTable label="有效链接" model={table} minWidth={470} actions
      columnWidths={['w-[29%]', 'w-[18%]', 'w-[26%]']} loading={list.isPending}
      error={list.isError ? '读取共享链接失败' : undefined} onRetry={() => void list.refetch()}
      empty={!table.rows.length} emptyMessage={list.data?.links.length ? '没有匹配的链接' : '暂无有效链接'}>
      {table.rows.map(link => {
        const shortId = link.id.slice(0, 8);
        const url = createdUrls[link.id];
        return <tr key={link.id}>
          <td>
            {url ? <input aria-label={`生成的共享链接 ${shortId}`} readOnly value={url}
              onFocus={event => event.currentTarget.select()}
              className="w-full rounded border border-[var(--border)] bg-[var(--bg-primary)] p-1.5" />
              : shortId}
          </td>
          <td>{tabShareLabels[link.permission]}</td>
          <td>{formatDisplayTimestamp(link.expires_at)}</td>
          <td>
            <TableActions>
              {confirmation === link.id ? <>
                <TableActionButton disabled={busy} onClick={() => setConfirmation(null)}>取消</TableActionButton>
                <TableActionButton disabled={busy} style={{ color:'var(--error)' }}
                  onClick={() => void change(async () => {
                    await tabShareApi.revoke(sessionId, link.id);
                    setCreatedUrls(urls => {
                      const remaining = { ...urls };
                      delete remaining[link.id];
                      return remaining;
                    });
                    setConfirmation(null);
                    setMessage('链接已撤销');
                  })}>确认撤销</TableActionButton>
              </> : <>
                {url && <TableActionButton disabled={busy} aria-label={`复制链接 ${shortId}`}
                  onClick={() => void copyConversationText(url).then(() => {
                    setError('');
                    setMessage('已复制链接');
                  }, () => setError('复制失败，请选中链接手动复制'))}>复制</TableActionButton>}
                {list.data?.can_revoke && <TableActionButton disabled={busy}
                  aria-label={`撤销 ${tabShareLabels[link.permission]}链接 ${shortId}`}
                  onClick={() => setConfirmation(link.id)}>撤销</TableActionButton>}
              </>}
            </TableActions>
          </td>
        </tr>;
      })}
    </DataTable>
    {message && <p role="status" className="mt-2 text-xs">{message}</p>}
    {error && <p role="alert" className="mt-2 text-xs text-[var(--error)]">{error}</p>}
  </Dialog>;
}
