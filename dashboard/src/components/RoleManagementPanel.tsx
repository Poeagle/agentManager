import { useTableModel } from './table/use-table-model';
import { DataTable } from './table/DataTable';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Trash2 } from 'lucide-react';
import { api, type FeatureLimits, type MyPermissions, type PermissionDefinition, type PermissionGrants, type PermissionLevel, type PlatformRole } from '../lib/api';
import { hasPermission } from '../lib/permissions';
import { ConfirmModal } from './ConfirmModal';
import {FeatureEditor, PermissionDirectory} from './PermissionEditor';

const fieldStyle = { background: 'var(--bg-primary)', color: 'var(--text-primary)', border: '1px solid var(--border)' };
const levelLabels = { read: '查看', write: '修改', delete: '删除' };

export function RoleManagementPanel({ permissions }: { permissions: MyPermissions }) {
  const query = useQuery({ queryKey: ['rbac-roles'], queryFn: api.rbac.roles });
  const [notice, setNotice] = useState('');
  const roles = query.data?.roles ?? [];
  async function onSaved() { await query.refetch(); setNotice('角色已保存'); }
  async function onDeleted() { await query.refetch(); setNotice('角色已删除'); }
  if (query.isPending) return <p role="status">正在读取角色…</p>;
  if (query.error) return <p role="alert">{query.error.message} <button onClick={()=>void query.refetch()}>重试</button></p>;
  const props = {catalog:query.data.catalog, permissions, onDeleted};
  return <PermissionDirectory label="角色" items={roles} message={notice && <span role="status">{notice}</span>}
    columns={[
      {key:'type',title:'类型',value:role=>role.builtin?'内置':'自定义'},
      {key:'members',title:'成员数',value:role=>role.member_count},
      {key:'grants',title:'基础授权',value:role=>Object.keys(role.permissions).length},
      {key:'limits',title:'受限功能',value:role=>Object.keys(role.feature_limits ?? {}).length},
      {key:'description',title:'说明',value:role=>role.description || '—'},
    ]}
    create={hasPermission(permissions,'roles','write') ? done => <RoleEditor {...props} onSaved={async id=>{await onSaved();done(id);}}/> : undefined}>
    {role => <RoleEditor role={role} {...props} onSaved={onSaved}/>}
  </PermissionDirectory>;
}

function RoleEditor({ role, catalog, permissions, onSaved, onDeleted }: {
  role?: PlatformRole; catalog: PermissionDefinition[]; permissions: MyPermissions;
  onSaved: (id: string) => Promise<void>; onDeleted: () => Promise<void>;
}) {
  const client = useQueryClient();
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [grants, setGrants] = useState<PermissionGrants>(role?.permissions ?? {});
  const [limits,setLimits] = useState<FeatureLimits>(role?.feature_limits ?? {});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [features, setFeatures] = useState(false);
  const readOnly = !!role?.builtin || !hasPermission(permissions, 'roles', 'write');
  const grantsTable = useTableModel(catalog, [
    { key: 'feature', title: '平台功能', value: (item) => item.label },
    { key: 'grant', title: '授权级别', value: (item) => grants[item.key] ? levelLabels[grants[item.key]!] : '无权限' },
  ]);
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy || readOnly) return;
    setBusy(true); setError('');
    try {
      const data = { name, description, permissions: grants, feature_limits:limits };
      const result = role ? await api.rbac.updateRole(role.id, data) : await api.rbac.createRole(data);
      await onSaved(result.role.id);
      await client.invalidateQueries({ queryKey: ['rbac-me'] });
      await client.invalidateQueries({ queryKey: ['rbac-assignable-roles'] });
      await client.invalidateQueries({ queryKey: ['user-features'] });
    } catch (failure) { setError(failure instanceof Error ? failure.message : '保存角色失败'); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (!role || busy) return;
    setBusy(true); setError('');
    try { await api.rbac.deleteRole(role.id); await onDeleted(); await client.invalidateQueries({ queryKey: ['rbac-assignable-roles'] }); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '删除角色失败'); }
    finally { setBusy(false); setConfirmDelete(false); }
  }
  return (
    <div className="space-y-3">
      {!readOnly && <form className="permission-fields" onSubmit={event=>void save(event)}>
        <label>角色名称<input disabled={busy} required maxLength={64} value={name} onChange={event=>setName(event.target.value)}/></label>
        <label>说明<input disabled={busy} maxLength={500} value={description} onChange={event=>setDescription(event.target.value)}/></label>
        <button type="submit" className="permission-save" disabled={busy || !name.trim()}><Check size={15}/>{busy ? '保存中…' : '保存角色'}</button>
        {role && hasPermission(permissions, 'roles', 'delete') && <button type="button" disabled={busy || role.member_count > 0} title={role.member_count ? '请先解除成员分配' : '删除角色'} className="p-2" style={{ color: 'var(--error)' }} onClick={() => setConfirmDelete(true)} aria-label="删除角色"><Trash2 size={16}/></button>}
      </form>}
      {error && <p role="alert">{error}</p>}
      <div className="permission-tabs">
        <button type="button" aria-pressed={!features} onClick={()=>setFeatures(false)}>基础授权</button>
        <button type="button" aria-pressed={features} onClick={()=>setFeatures(true)}>功能上限</button>
        {readOnly && <small className="ml-auto">{role?.builtin ? '内置角色 · 只读' : '只读'}</small>}
      </div>
      {features ? <FeatureEditor features={permissions.features ?? []} limits={limits} onChange={setLimits} disabled={readOnly || busy}/> :
        <DataTable label="角色授权" model={grantsTable} fitWidth empty={!grantsTable.rows.length} emptyMessage="暂无权限项">
          {grantsTable.rows.map(item => <tr key={item.key}><td>{item.label}</td><td>
            {readOnly ? levelLabels[grants[item.key]] ?? '无权限' :
              <select disabled={busy} aria-label={`${item.label}授权级别`} value={grants[item.key] ?? ''} onChange={event => {
                const next = {...grants};
                if (event.target.value) next[item.key] = event.target.value as PermissionLevel;
                else delete next[item.key];
                setGrants(next);
              }} style={fieldStyle}>
                <option value="">无权限</option>
                {item.levels.map(level => <option key={level} value={level}>{levelLabels[level]}{level !== 'read' && item.levels.includes('read') ? '（含查看）' : ''}</option>)}
              </select>}
          </td></tr>)}
        </DataTable>}
      {confirmDelete && <ConfirmModal title="删除角色" message={`确定删除“${role?.name}”吗？`} confirmLabel="删除" cancelLabel="取消" variant="danger" onConfirm={() => { void remove(); }} onCancel={() => setConfirmDelete(false)} />}
    </div>
  );
}
