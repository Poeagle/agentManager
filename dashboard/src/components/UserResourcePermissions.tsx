import {Fragment, useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api,type AuthUser,type MyPermissions,type UserEngineAccess} from '../lib/api';
import {featureAllowed,hasPermission} from '../lib/permissions';
import {DataTable, TableExpandButton} from './table/DataTable';
import {useTableModel} from './table/use-table-model';
import {Check, RotateCcw} from 'lucide-react';

import {UserProjects} from './ProjectPermissionTable';

export function UserResourcePermissions({user,permissions,engine,editing,currentUserId,revision}:{user:AuthUser;permissions:MyPermissions;engine:boolean;editing:boolean;currentUserId:string;revision:number}) {
  return <>
    {!engine && <UserProjects user={user} permissions={permissions} editing={editing} currentUserId={currentUserId} revision={revision}/>}
    {engine&&hasPermission(permissions,'settings')&&<EnginePermission user={user} canWrite={editing && featureAllowed(permissions,'engine_access','write')&&hasPermission(permissions,'settings','write')&&hasPermission(permissions,'users','write')&&(!user.role_ids?.some(id=>id!=='member')||hasPermission(permissions,'roles','write'))}/>}
  </>;
}
const policies = { inherit: '遵循默认策略', use: '仅使用', allow: '允许控制', deny: '禁止' };
const kinds = { native: '原生', provider: 'Provider', account: '账号' };

type Binding = UserEngineAccess & {policy: UserEngineAccess['access']};

function accessRow(bindings: Binding[]) {
  const first = bindings[0];
  const state = (field: 'effective' | 'can_control', text: string) =>
    bindings.every(item => item[field]) ? text : bindings.some(item => item[field]) ? '部分' + text : '不' + text;
  return {
    bindings, name: first.name, kind: first.kind,
    agent: [...new Set(bindings.map(item => item.agent_id).filter(Boolean))].join(' · '),
    usage: state('effective', '可使用'), control: state('can_control', '可控制'),
    policy: bindings.every(item => item.policy === first.policy) ? policies[first.policy] : '策略不同',
    changed: bindings.some(item => item.policy !== item.access),
    disabled: bindings.every(item => !item.enabled),
  };
}

function EnginePermission({user, canWrite}: {user: AuthUser; canWrite: boolean}) {
  const client = useQueryClient();
  const query = useQuery({queryKey: ['user-engine-access', user.id], queryFn: () => api.users.engineAccess(user.id), retry: false});
  const [draft, setDraft] = useState<Record<string, UserEngineAccess['access']>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const editable = canWrite && !query.data?.administrator && !user.disabled;
  const [expanded, setExpanded] = useState('');
  const environments = query.data?.environments ?? [];
  const ids = new Set(environments.map(item => item.id));
  const groups = new Map<string, Binding[]>();
  const changed: Binding[] = [];
  for (const engine of environments) {
    // The source row already owns the grant for a forwarded environment.
    if (engine.grant_id && ids.has(engine.grant_id)) continue;
    const binding = {
      ...engine, policy: editable ? draft[engine.id] ?? engine.access : engine.access,
      effective: engine.effective && !user.disabled, can_control: engine.can_control && !user.disabled,
    };
    if (binding.policy !== engine.access) changed.push(binding);
    const key = engine.key_group_id ?? engine.id;
    const group = groups.get(key);
    if (group) group.push(binding);
    else groups.set(key, [binding]);
  }
  const rows = Array.from(groups.values(), accessRow);
  const model = useTableModel(rows, [
    {key:'name', title:'Engine 名称', value: row => row.name},
    {key:'agent', title:'Agent', value: row => row.agent},
    {key:'kind', title:'类型', value: row => kinds[row.kind]},
    {key:'usage', title:'使用权', description:'当前能否启动托管会话', value: row => row.usage},
    {key:'control', title:'控制权', description:'当前能否操作该账号', value: row => row.control},
    {key:'policy', title:'授权策略', value: row => row.policy},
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
  function renderRow(row: ReturnType<typeof accessRow>, source?: string) {
    const binding = row.bindings[0];
    const shared = row.bindings.length > 1;
    const name = source ? row.name + ' · ' + source : row.name;
    const open = expanded === binding.id;
    return <tr key={binding.id} className={source?'tree-child':undefined} data-changed={row.changed}>
      <td className={source?'tree-label':undefined} title={name}>
        {shared && <span><TableExpandButton label={row.name + ' 的绑定'} expanded={open}
          onClick={() => setExpanded(open ? '' : binding.id)}/></span>}
        {source ? <small>来源 · {source}</small> : <strong>{row.name}</strong>}
        {shared && <small> · {row.bindings.length} 个绑定</small>}
        {row.disabled && <small> · 已停用</small>}
        <small className="permission-compact">{[row.agent, kinds[row.kind]].filter(Boolean).join(' · ')}</small>
      </td>
      <td>{row.agent || '—'}</td><td>{kinds[row.kind]}</td>
      <td><span className="permission-state" data-on={row.usage === '可使用'}>{row.usage}</span>
        <small className="permission-compact narrow">{row.control}</small></td>
      <td><span className="permission-state" data-on={row.control === '可控制'}>{row.control}</span></td>
      <td>{!editable || shared ? row.policy : <select aria-label={`${name} Engine 权限`} value={binding.policy} disabled={saving}
        onChange={event => {
          setError(''); setNotice('');
          const next = {...draft};
          if (event.target.value === binding.access) delete next[binding.id];
          else next[binding.id] = event.target.value as UserEngineAccess['access'];
          setDraft(next);
        }}>
        {Object.entries(policies).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>}</td>
    </tr>;
  }
  return <section aria-label="Engine 权限">
    <DataTable label="Engine 权限" model={model} fitWidth className="engine-access-table"
      loading={query.isPending} error={query.error?.message} onRetry={() => void query.refetch()}
      empty={!model.rows.length} emptyMessage={rows.length ? '没有匹配的 Engine' : '暂无 Engine'}>
      {model.rows.map(row => <Fragment key={row.bindings[0].id}>
        {renderRow(row)}
        {row.bindings.length > 1 && expanded === row.bindings[0].id && row.bindings.map(binding => {
          const source = binding.source_agent_id ?? '共享库';
          const sameSource = row.bindings.filter(item => item.source_agent_id === binding.source_agent_id);
          return renderRow(accessRow([binding]), sameSource.length > 1 ? source + ' · ' + binding.id : source);
        })}
      </Fragment>)}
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
