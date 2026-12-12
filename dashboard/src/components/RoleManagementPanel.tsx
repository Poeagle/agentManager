import { useTableModel } from './table/use-table-model';
import { DataTable } from './table/DataTable';
import { useState } from 'react';
import { Check, Pencil, Trash2, X } from 'lucide-react';
import { api, type AuthUser, type FeatureLimits, type MyPermissions, type PermissionDefinition, type PermissionGrants, type PermissionLevel, type PlatformRole } from '../lib/api';
import { hasPermission } from '../lib/permissions';
import { ConfirmModal } from './ConfirmModal';
import {EffectivePermissions, FeatureEditor, PermissionTabs} from './PermissionEditor';

const fieldStyle = { background: 'var(--bg-primary)', color: 'var(--text-primary)', border: '1px solid var(--border)' };
const levelLabels = { read: '查看', write: '修改', delete: '删除' };

export function RoleManagementPanel({permissions, role, catalog, members, selectMember, onChanged, notice, resources}: {
  permissions:MyPermissions; role?:PlatformRole; catalog:PermissionDefinition[]; members:AuthUser[];
  selectMember:(id:string,tab?:string)=>void; onChanged:(id?:string)=>Promise<void>; notice:string; resources:string[];
}) {
  const [editing,setEditing] = useState(false);
  const [tab,setTab] = useState('功能权限');
  const canEdit = !role?.builtin && hasPermission(permissions,'roles','write');
  const memberTable = useTableModel(members,[
    {key:'name',title:'成员',value:user=>user.display_name || user.username},
    {key:'username',title:'用户名',value:user=>user.username},
    {key:'status',title:'状态',value:user=>user.disabled?'已禁用':'正常'},
  ]);
  return <div className="space-y-3">
    <div className="permission-user-heading">
      <strong>{role?.name ?? '新建角色'}</strong>
      {role && <><small>{role.builtin?'内置':'自定义'} · {role.member_count} 人</small><small>{role.description}</small></>}
      {notice && !editing && <span role="status">{notice}</span>}
      {role && canEdit && <div className="permission-actions"><button className={editing?'':'permission-save'} onClick={()=>setEditing(!editing)}>
        {editing?<><X size={14}/>退出编辑</>:<><Pencil size={14}/>编辑</>}
      </button></div>}
    </div>
    {!role || (editing && canEdit) ? <RoleEditor role={role} permissions={permissions} catalog={catalog}
      onSaved={async id=>{await onChanged(id);setEditing(false);setTab('功能权限');}} onDeleted={()=>onChanged()}/> : <>
      <PermissionTabs names={hasPermission(permissions,'users')?['功能权限','成员',...resources]:['功能权限']} active={tab} select={setTab}/>
      {tab!=='功能权限' ? <DataTable label="角色成员" model={memberTable} fitWidth empty={!memberTable.rows.length} emptyMessage="暂无成员" actions={tab!=='成员'} actionsWidth={132}>
        {memberTable.rows.map(user=><tr key={user.id}><td><button className="permission-name" onClick={()=>selectMember(user.id)}>{user.display_name || user.username}</button></td>
          <td>{user.username}</td><td>{user.disabled?'已禁用':'正常'}</td>
          {tab!=='成员' && <td><button className="text-[var(--accent)]" onClick={()=>selectMember(user.id,tab)}>查看{tab}</button></td>}</tr>)}
      </DataTable> : <EffectivePermissions permissions={permissions} role grants={role.permissions} limits={role.feature_limits ?? {}}/>}
    </>}
  </div>;
}

function RoleEditor({ role, catalog, permissions, onSaved, onDeleted }: {
  role?: PlatformRole; catalog: PermissionDefinition[]; permissions: MyPermissions;
  onSaved: (id: string) => Promise<void>; onDeleted: () => Promise<void>;
}) {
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
    } catch (failure) { setError(failure instanceof Error ? failure.message : '保存角色失败'); }
    finally { setBusy(false); }
  }
  async function remove() {
    if (!role || busy) return;
    setBusy(true); setError('');
    try { await api.rbac.deleteRole(role.id); await onDeleted(); }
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
      <PermissionTabs names={['基础授权','功能上限']} active={features?'功能上限':'基础授权'} select={name=>setFeatures(name==='功能上限')}/>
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
