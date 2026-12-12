import {useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api,type AuthUser,type MyPermissions,type UserEngineAccess} from '../lib/api';
import {featureAllowed,hasPermission} from '../lib/permissions';
import {DataTable} from './table/DataTable';
import {useTableModel} from './table/use-table-model';
import {Check, RotateCcw} from 'lucide-react';

import {UserProjects} from './ProjectPermissionTable';

export function UserResourcePermissions({user,permissions,engine,editing}:{user:AuthUser;permissions:MyPermissions;engine:boolean;editing:boolean}) {
  return <>
    {!engine&&hasPermission(permissions,'project_access')&&<UserProjects user={user} readPolicy={!!permissions.features?.length && hasPermission(permissions,'roles')} canWrite={editing && hasPermission(permissions,'project_access','write')}/>}
    {engine&&hasPermission(permissions,'settings')&&<EnginePermission user={user} canWrite={editing && featureAllowed(permissions,'engine_access','write')&&hasPermission(permissions,'settings','write')&&hasPermission(permissions,'users','write')&&(!user.role_ids?.some(id=>id!=='member')||hasPermission(permissions,'roles','write'))}/>}
  </>;
}
const policies = { inherit: '遵循默认策略', use: '仅使用', allow: '允许控制', deny: '禁止' };
const kinds = { native: '原生', provider: 'Provider', account: '账号' };

function EnginePermission({user, canWrite}: {user: AuthUser; canWrite: boolean}) {
  const client = useQueryClient();
  const query = useQuery({queryKey: ['user-engine-access', user.id], queryFn: () => api.users.engineAccess(user.id), retry: false});
  const [draft, setDraft] = useState<Record<string, UserEngineAccess['access']>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const editable = canWrite && !query.data?.administrator && !user.disabled;
  const rows = (query.data?.environments ?? []).map(engine => ({
    ...engine, policy: editable ? draft[engine.id] ?? engine.access : engine.access,
    usage: engine.effective && !user.disabled ? '可使用' : '不可使用',
    control: engine.can_control && !user.disabled ? '可控制' : '不可控制',
  }));
  const changed = rows.filter(row => row.policy !== row.access);
  const model = useTableModel(rows, [
    {key:'name', title:'Engine 名称', value: row => row.name},
    {key:'agent', title:'Agent', value: row => row.agent_id},
    {key:'kind', title:'类型', value: row => kinds[row.kind]},
    {key:'usage', title:'使用权', description:'当前能否启动托管会话', value: row => row.usage},
    {key:'control', title:'控制权', description:'当前能否打开账号的原始终端', value: row => row.control},
    {key:'policy', title:'授权策略', value: row => policies[row.policy]},
  ]);
  async function save() {
    if (!editable || saving || !changed.length) return;
    setSaving(true);
    setError('');
    try {
      await api.users.setEngineAccess(user.id, changed.map(row => ({id: row.id, access: row.policy})));
      await Promise.all([query.refetch(), client.invalidateQueries({queryKey:['codex-environments']}),
        client.invalidateQueries({queryKey:['session-environments']}),client.invalidateQueries({queryKey:['session-access']})]);
      setDraft({});
      setNotice('Engine 权限已保存');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败');
    } finally { setSaving(false); }
  }
  return <section aria-label="Engine 权限">
    <DataTable label="Engine 权限" model={model} fitWidth className="engine-access-table"
      loading={query.isPending} error={query.error?.message} onRetry={() => void query.refetch()}
      empty={!model.rows.length} emptyMessage={rows.length ? '没有匹配的 Engine' : '暂无 Engine'}>
      {model.rows.map(row => <tr key={row.id} data-changed={row.access !== row.policy}>
        <td><strong>{row.name}</strong>{!row.enabled && <small> · 已停用</small>}
          <small className="permission-compact">{[row.agent_id, kinds[row.kind]].filter(Boolean).join(' · ')}</small></td>
        <td>{row.agent_id || '—'}</td><td>{kinds[row.kind]}</td>
        <td><span className="permission-state" data-on={row.effective}>{row.usage}</span>
          <small className="permission-compact narrow">{row.control}</small></td>
        <td><span className="permission-state" data-on={row.can_control}>{row.control}</span></td>
        <td>{!editable ? policies[row.policy] : <select aria-label={`${row.name} Engine 权限`} value={row.policy} disabled={saving}
          onChange={event => {
            setError(''); setNotice('');
            const next = {...draft};
            if (event.target.value === row.access) delete next[row.id];
            else next[row.id] = event.target.value as UserEngineAccess['access'];
            setDraft(next);
          }}>
          {Object.entries(policies).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>}</td>
      </tr>)}
    </DataTable>
    {editable && rows.length > 0 && <div className="permission-footer">
      {error && <span role="alert">{error}</span>}{notice && <span role="status">{notice}</span>}
      {!!changed.length && <button type="button" disabled={saving} onClick={() => {setDraft({}); setError('');}}>
        <RotateCcw size={14}/>撤销更改（{changed.length}）</button>}
      <button type="button" disabled={saving || !changed.length} className="permission-save" onClick={() => void save()}>
        <Check size={15}/>{saving ? '保存中…' : '保存 Engine 权限'}</button>
    </div>}
  </section>;
}
