import { useTableModel } from './table/use-table-model';
import { DataTable } from './table/DataTable';
import { Activity, useEffect, useRef, useState, type ReactNode } from 'react';
import { Ban, Check, CircleCheck, KeyRound, Plus, Search, Trash2, X, type LucideIcon } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { UserFeatures } from './PermissionEditor';
import { api, type AuthUser, type MyPermissions } from '../lib/api';
import { featureAllowed, hasPermission } from '../lib/permissions';
import { ConfirmModal } from './ConfirmModal';
import { UserResourcePermissions } from './UserResourcePermissions';

const fieldStyle = { background: 'var(--bg-primary)', color: 'var(--text-primary)', border: '1px solid var(--border)' };

function userAccess(user: AuthUser | undefined, permissions: MyPermissions) {
  const canRoles = hasPermission(permissions, 'roles', 'write');
  const protectedUser = !!user && (user.role === 'admin' || user.role_ids?.some((id) => id !== 'member'));
  return {
    canRoles,
    canWrite: hasPermission(permissions, 'users', 'write') && (!protectedUser || canRoles),
    canDelete: hasPermission(permissions, 'users', 'delete') && (!protectedUser || canRoles),
  };
}

export function UserManagementPanel({ currentUser, permissions, resources = [] }: {
  currentUser: AuthUser; permissions: MyPermissions;
  resources?: Array<{name: string; icon: LucideIcon; content: ReactNode}>;
}) {
  const client = useQueryClient();
  const canListUsers = hasPermission(permissions, 'users');
  const query = useQuery({ queryKey: ['users'], queryFn: api.users.list, enabled: canListUsers });
  const rolesQuery = useQuery({ queryKey: ['rbac-assignable-roles'], queryFn: api.rbac.assignableRoles, enabled: canListUsers });
  const [view, setView] = useState('');
  const resource = resources.find(item => item.name === view) ?? (canListUsers ? undefined : resources[0]);
  const [search, setSearch] = useState('');
  const [creating, setCreating] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [visited, setVisited] = useState(new Set<string>());
  const [feedback, setFeedback] = useState<{id: string; message: string; error?: boolean}>();
  const [busyUserId, setBusyUserId] = useState<string | null>(null);
  const [deletingUser, setDeletingUser] = useState<AuthUser | null>(null);
  const users = canListUsers ? query.data?.users ?? [] : [];
  const roles = rolesQuery.data?.roles ?? [];
  const error = query.error ?? rolesQuery.error;
  const term = search.trim().toLowerCase();
  const items = users.map(user => ({
    ...user,
    name: user.display_name || user.username,
    roleNames: (user.role_ids ?? [user.role]).map(id => roles.find(role => role.id === id)?.name ?? id).join('、') || '无角色',
    status: user.disabled ? '已禁用' : '正常',
  }));
  const matches = items.filter(user => [user.name, user.username, user.roleNames, user.status, user.role === 'admin' ? '不限' : user.max_tabs]
    .some(value => String(value ?? '').toLowerCase().includes(term)));
  const selected = matches.find(user => user.id === selectedId) ?? matches.find(user => !user.disabled && user.role !== 'admin') ?? matches[0];
  const activeId = creating || resource ? undefined : selected?.id;
  const activeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!activeId) return;
    setSelectedId(activeId);
    setVisited(previous => previous.has(activeId) ? previous : new Set(previous).add(activeId));
    activeButton.current?.scrollIntoView?.({block:'nearest', inline:'nearest'});
  }, [activeId]);

  async function onSaved(id: string) {
    await query.refetch();
    await client.invalidateQueries({queryKey:['user-features',id]});
    setFeedback({id, message:'用户信息已保存'});
  }
  async function runUserAction(user: AuthUser, action: 'toggle' | 'delete') {
    const access = userAccess(user, permissions);
    if (busyUserId || user.id === currentUser.id || !(action === 'delete' ? access.canDelete : access.canWrite)) return;
    setBusyUserId(user.id); setFeedback(undefined);
    try {
      if (action === 'delete') await api.users.delete(user.id);
      else await api.users.update(user.id, { disabled: !user.disabled });
      await query.refetch();
      await client.invalidateQueries({ queryKey: ['rbac-me'] });
      await client.invalidateQueries({ queryKey: ['rbac-roles'] });
      setFeedback({id: action === 'delete' ? '' : user.id, message: action === 'delete' ? '用户已删除' : user.disabled ? '账户已启用' : '账户已禁用'});
    } catch (failure) { setFeedback({id:user.id, error:true, message:failure instanceof Error ? failure.message : '操作失败'}); }
    finally { setBusyUserId(null); }
  }
  function selectView(name: string) {
    setView(name);
    setCreating(false);
    setFeedback(undefined);
  }
  const createLabel = creating ? '取消新建' : '新建用户';
  return <div className="permission-users">
    <aside aria-label={canListUsers ? '用户列表' : '权限视图'} className="permission-users-sidebar">
      <div className="permission-tools">
        {resources.length > 0 && <select className="permission-view-picker" aria-label="权限视图" value={resource?.name ?? ''}
          onChange={event => selectView(event.target.value)}>
          {canListUsers && <option value="">用户权限</option>}
          {resources.map(item => <option key={item.name}>{item.name}</option>)}
        </select>}
        {canListUsers && <label className="permission-search"><Search size={15}/>
          <input type="search" className="bg-transparent" aria-label="搜索用户" placeholder="搜索用户" value={search}
            onChange={event => {setSearch(event.target.value); setView(''); setFeedback(undefined);}}/>
        </label>}
        {hasPermission(permissions,'users','write') && <button type="button" className="permission-create" title={createLabel} aria-label={createLabel}
          onClick={() => {setView(''); setCreating(!creating); setFeedback(undefined);}}>{creating ? <X size={16}/> : <Plus size={16}/>}</button>}
      </div>
      {canListUsers && <div className="permission-user-list">
        {error ? <p role="alert">{error.message} <button onClick={()=>{void query.refetch();void rolesQuery.refetch();}}>重试</button></p>
          : query.isPending || rolesQuery.isPending ? <p role="status">正在读取用户…</p>
          : !matches.length && <small>暂无匹配的用户</small>}
        {matches.map(user => <button key={user.id} type="button" aria-label={user.username} aria-pressed={activeId === user.id}
          ref={activeId === user.id ? activeButton : undefined} title={`${user.name} @${user.username} · ${user.roleNames}`}
          onClick={() => {setSelectedId(user.id); selectView('');}}>
          <strong>{user.name}</strong>
          {!!user.disabled && <small>已禁用</small>}
          {user.name !== user.username && <small className="permission-user-handle">@{user.username}</small>}
        </button>)}
      </div>}
      {feedback?.id === '' && <span role="status">{feedback.message}</span>}
      {resources.length > 0 && <nav className="permission-resource-list" aria-label="资源权限">
        {resources.map(({name,icon:Icon}) => <button key={name} type="button" aria-pressed={resource?.name === name}
          onClick={() => selectView(name)}><Icon size={15}/>{name}</button>)}
      </nav>}
    </aside>
    <div className="permission-user-content">
      {resource && <section key={resource.name} className="permission-resource" aria-label={resource.name}>{resource.content}</section>}
      {creating && !resource && hasPermission(permissions,'users','write') && <section className="permission-detail" aria-label="新建用户">
        <UserDetails roles={roles} permissions={permissions} onSaved={async id => {
          await onSaved(id);
          setSearch(''); setSelectedId(id); setCreating(false);
        }}/>
      </section>}
      {items.filter(user => visited.has(user.id) || activeId === user.id).map(user =>
        <Activity key={user.id} mode={activeId === user.id ? 'visible' : 'hidden'}>
          <section className="permission-detail" aria-label={`${user.username} 权限`}>
            <UserDetails user={user} permissions={permissions} roles={roles} onSaved={onSaved} current={user.id===currentUser.id}
              actionBusy={!!busyUserId} toggle={()=>void runUserAction(user,'toggle')} remove={()=>setDeletingUser(user)}
              feedback={feedback?.id === user.id ? feedback : undefined}/>
          </section>
        </Activity>)}
    </div>
    {deletingUser && <ConfirmModal title="删除用户" message={`确定删除“${deletingUser.display_name || deletingUser.username}”吗？该用户的活动会话会关闭，历史记录会保留。`} confirmLabel="删除" cancelLabel="取消" variant="danger" onCancel={() => setDeletingUser(null)} onConfirm={() => { setDeletingUser(null); void runUserAction(deletingUser, 'delete'); }} />}
  </div>;
}

function UserDetails({ user, permissions, roles, onSaved, current, actionBusy, toggle, remove, feedback }: {
  user?: AuthUser & {name: string; roleNames: string; status: string}; permissions: MyPermissions;
  feedback?: {message: string; error?: boolean};
  roles: Array<{ id: string; name: string }>;
  onSaved: (id: string) => Promise<void>;
  current?:boolean; actionBusy?:boolean; toggle?:()=>void; remove?:()=>void;
}) {
  const client = useQueryClient();
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [maxTabs, setMaxTabs] = useState(user?.max_tabs ?? 10);
  const [roleIds, setRoleIds] = useState(user?.role_ids ?? [user?.role ?? 'member']);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const { canRoles, canWrite, canDelete } = userAccess(user, permissions);
  const passwordInput = useRef<HTMLInputElement>(null);
  const tabs = [
    ...(user?.role!=='admin' && permissions.features?.length && hasPermission(permissions,'roles') ? ['功能权限'] : []),
    '角色与额度',
    ...(hasPermission(permissions,'project_access') && featureAllowed(permissions,'projects') ? ['项目与工具'] : []),
    ...(hasPermission(permissions,'settings') && featureAllowed(permissions,'engine_access') ? ['Engine'] : []),
    ...(canWrite ? ['重置密码'] : []),
  ];
  const [tab,setTab] = useState(tabs[0]);
  const active = tabs.includes(tab) ? tab : tabs[0];
  const [visited,setVisited] = useState(new Set([active]));
  useEffect(()=>{if (active==='重置密码') passwordInput.current?.focus();},[active]);
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError(''); setNotice('');
    try { await action(); await client.invalidateQueries({ queryKey: ['rbac-me'] }); await client.invalidateQueries({ queryKey: ['rbac-roles'] }); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '保存失败'); }
    finally { setBusy(false); }
  }
  const rolesTable = useTableModel(roles, [
    { key: 'selected', title: '选择', value: (role) => roleIds.includes(role.id) },
    { key: 'role', title: '角色', value: (role) => role.name },
  ]);
  if (!user) return (
    <form onSubmit={(event) => { event.preventDefault(); void run(async () => { const result = await api.users.create({ username, display_name: displayName, password, max_tabs: maxTabs }); await onSaved(result.user.id); }); }} className="w-full space-y-4">
      <h3 className="text-base font-semibold">新建用户</h3>
      <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>新用户默认是普通成员，创建后可以分配角色和项目访问权限。</p>
      <fieldset disabled={busy || !canWrite} className="space-y-4">
        <label className="block text-xs">用户名<input required maxLength={64} autoComplete="off" value={username} onChange={(event) => setUsername(event.target.value)} className="mt-2 block w-full rounded-md px-3 py-2 text-sm" style={fieldStyle} /></label>
        <label className="block text-xs">显示名称<input maxLength={64} value={displayName} onChange={(event) => setDisplayName(event.target.value)} className="mt-2 block w-full rounded-md px-3 py-2 text-sm" style={fieldStyle} /></label>
        <label className="block text-xs">初始密码<input required type="password" minLength={6} maxLength={256} autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} className="mt-2 block w-full rounded-md px-3 py-2 text-sm" style={fieldStyle} /></label>
        <button className="rounded-md px-4 py-2 text-sm" style={{ background: 'var(--accent)', color: 'white' }}>创建用户</button>
      </fieldset>
      {error && <p role="alert" className="text-xs" style={{ color: 'var(--error)' }}>{error}</p>}
    </form>
  );
  return (
    <div className="w-full space-y-3">
      <div className="permission-user-heading">
        <strong>{user.name}</strong>
        {user.name !== user.username && <small>@{user.username}</small>}
        <span className="permission-state" data-on={!user.disabled}>{user.status}</span>
        <small>{user.roleNames}</small>
        <small>agent 额度 {user.role === 'admin' ? '不限' : user.max_tabs ?? '—'}</small>
        {feedback && <span role={feedback.error ? 'alert' : 'status'}>{feedback.message}</span>}
        <div className="permission-actions">
          {current && <small>当前账户</small>}
          {canWrite && <button aria-label="重置密码" title="重置密码" aria-pressed={active==='重置密码'} onClick={()=>{
            setTab('重置密码'); passwordInput.current?.focus();
          }}><KeyRound size={14}/></button>}
          {!current && canWrite && <button disabled={actionBusy} aria-label={user.disabled?'启用':'禁用'} title={user.disabled?'启用':'禁用'} onClick={toggle}>{user.disabled?<CircleCheck size={14}/>:<Ban size={14}/>}</button>}
          {!current && canDelete && <button disabled={actionBusy} aria-label="删除" title="删除" style={{color:'var(--error)'}} onClick={remove}><Trash2 size={14}/></button>}
        </div>
      </div>
      <div className="permission-tabs">{tabs.filter(name=>name!=='重置密码').map(name=><button key={name} aria-pressed={active===name} onClick={()=>{
        setTab(name); setVisited(previous=>new Set(previous).add(name));
        setPassword('');
      }}>{name}</button>)}</div>
      {['功能权限','项目与工具','Engine'].filter(name=>tabs.includes(name) && (visited.has(name) || active===name)).map(name=>
        <Activity key={name} mode={active===name?'visible':'hidden'}>
          {name==='功能权限' ? <UserFeatures userId={user.id} permissions={permissions}/> :
            <UserResourcePermissions user={user} permissions={permissions} engine={name==='Engine'}/>}
        </Activity>)}
      {active==='角色与额度' && <section>
        <div className="permission-tools">
          <form onSubmit={event=>{
            event.preventDefault();
            void run(async () => {await api.users.update(user.id,{max_tabs:maxTabs}); await onSaved(user.id);});
          }} className="permission-actions">
            <label className="flex items-center gap-2 text-xs">最多活动 agent
              <input aria-label="最多活动 agent" type="number" min={0} max={100} disabled={!canWrite || busy || user.role==='admin'}
                value={maxTabs} onChange={event=>setMaxTabs(Number(event.target.value))} className="w-20"/>
            </label>
            {user.role==='admin' ? <small>管理员不限额</small> : <>
              {canWrite && <button disabled={busy}>保存额度</button>}
              {!maxTabs && <small>禁止创建会话</small>}
            </>}
          </form>
          {canRoles && <button disabled={busy} onClick={()=>void run(async () => {
            await api.rbac.assignRoles(user.id,roleIds); await onSaved(user.id);
          })} className="permission-save ml-auto"><Check size={15}/>保存角色分配</button>}
        </div>
        <DataTable label="用户角色分配" model={rolesTable} fitWidth columnWidths={['w-28', '']} empty={rolesTable.rows.length === 0} emptyMessage="暂无可分配角色">{rolesTable.rows.map((role) => <tr key={role.id}><td><input disabled={!canRoles || busy} type="checkbox" aria-label={role.name} checked={roleIds.includes(role.id)} onChange={(event) => setRoleIds(event.target.checked ? [...roleIds, role.id] : roleIds.filter((id) => id !== role.id))} /></td><td>{role.name}</td></tr>)}</DataTable>
      </section>}
      {canWrite && active==='重置密码' && <form onSubmit={(event) => { event.preventDefault(); void run(async () => { await api.users.update(user.id, { password }); setPassword(''); setNotice('密码已重置，现有登录和活动会话已关闭'); }); }} className="flex flex-wrap gap-3"><input ref={passwordInput} aria-label="新密码" type="password" minLength={6} maxLength={256} required autoComplete="new-password" placeholder="新密码（至少 6 位）" value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy} className="min-w-0 flex-1 rounded-md px-3 py-2 text-sm" style={fieldStyle} /><button disabled={busy} className="rounded-md border px-3 py-2 text-xs" style={{ borderColor: 'var(--border)' }}>确认重置密码</button></form>}
      {notice && <p role="status" className="text-xs" style={{ color: 'var(--success)' }}>{notice}</p>}
      {error && <p role="alert" className="text-xs" style={{ color: 'var(--error)' }}>{error}</p>}
    </div>
  );
}
