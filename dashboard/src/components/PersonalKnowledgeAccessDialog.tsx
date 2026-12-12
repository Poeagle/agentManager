import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { personalKnowledgeAccessApi, type PersonalKnowledgeAccess } from '../lib/shared-knowledge';
import { Dialog } from './Dialog';
import {DataTable} from './table/DataTable';
import {useTableModel} from './table/use-table-model';

const button = 'rounded border border-[var(--border)] px-2.5 py-1.5 hover:bg-[var(--bg-tertiary)] disabled:opacity-50';

export function PersonalKnowledgeAccessDialog({ target, title, archived, onClose, readOnly, recipientId }: {
  recipientId?: string;
  target: PersonalKnowledgeAccess; title: string; archived?: boolean; onClose?: () => void;readOnly?:boolean;
}) {
  const client = useQueryClient();
  const queryKey = ['personal-knowledge-access', target] as const;
  const access = useQuery({ queryKey, queryFn: () => personalKnowledgeAccessApi.list(target), retry: false });
  const [selectedId, setSelectedId] = useState('');
  const edit = useMutation({
    mutationFn: ({ id, allowed }: { id: string; allowed: boolean }) => personalKnowledgeAccessApi.set(target, id, allowed),
    onSuccess: data => { client.setQueryData(queryKey, data); setSelectedId(''); },
  });
  const data = access.data;
  const grants = data?.grants.filter(grant=>!recipientId || grant.id===recipientId) ?? [];
  const table = useTableModel(grants, [
    {key:'user', title:'已授权用户', value:user=>user.display_name || user.username},
    {key:'access', title:'读取状态', value:user=>user.active ? '可读取' : '当前不可用'},
  ]);
  const candidates = data?.users.filter(user => (!recipientId || user.id===recipientId) && !data.grants.some(grant => grant.id === user.id)) ?? [];
  const selected = candidates.find(user => user.id === (recipientId ?? selectedId))?.id ?? '';
  const form = <fieldset className="min-w-0" disabled={readOnly}>
    {(onClose || archived) && <p className="mb-2 text-xs text-[var(--text-secondary)]">
      {archived ? '条目已归档。你可以撤销已有授权。' : `获授权的用户和他们的个人 Agent 可以读取。${target.scope === 'private-project' ? '接收者还需要已有项目访问权限。' : ''}`}
    </p>}
    {access.isPending && <p role="status" className="text-xs">正在读取授权…</p>}
    {access.isError && <p role="alert" className="text-xs text-[var(--error)]">{access.error.message}</p>}
    {data && <>
      {!archived && <form className="access-controls mb-2 flex flex-wrap items-end gap-2 text-xs" onSubmit={event => {
        event.preventDefault();
        if (selected) edit.mutate({ id: selected, allowed: true });
      }}>
        {!recipientId && <label className="min-w-0 flex-1">选择用户
          <select value={selected} onChange={event => setSelectedId(event.target.value)} disabled={!candidates.length || edit.isPending}
            className="mt-1 block w-full rounded border border-[var(--border)] bg-[var(--bg-primary)] p-1.5">
            <option value="">{candidates.length ? '请选择' : '没有可添加的用户'}</option>
            {candidates.map(user => <option key={user.id} value={user.id}>{user.display_name || user.username}{user.display_name && ` (${user.username})`}</option>)}
          </select>
        </label>}
        <button type="submit" className={button} disabled={!selected || edit.isPending}>授予读取权</button>
      </form>}
      <DataTable label="已授权用户" model={table} fitWidth actions actionsWidth={62} empty={!table.rows.length}
        emptyMessage={grants.length ? '没有匹配的用户' : '尚未授权'}>
        {table.rows.map(user => <tr key={user.id}>
          <td>{user.display_name || user.username}</td><td>{user.active ? '可读取' : '当前不可用'}</td>
          <td><button type="button" className="text-[var(--error)]" aria-label={`撤销 ${user.username} 的授权`} disabled={edit.isPending}
            onClick={() => edit.mutate({ id: user.id, allowed: false })}>撤销</button></td>
        </tr>)}
      </DataTable>
    </>}
    {edit.isError && <p role="alert" className="mt-2 text-xs text-[var(--error)]">{edit.error.message}</p>}
    {edit.isSuccess && <p role="status" className="mt-2 text-xs">授权已更新</p>}
  </fieldset>;
  return onClose ? <Dialog title={`按人授权 · ${title}`} onClose={onClose} busy={edit.isPending} appearance="manager">{form}</Dialog> : form;
}
