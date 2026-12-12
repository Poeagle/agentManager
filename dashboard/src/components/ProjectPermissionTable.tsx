import {useState, type ReactNode} from 'react';
import {useQueries, useQuery, useQueryClient} from '@tanstack/react-query';
import {Check, ChevronLeft, ChevronRight, RotateCcw, Search} from 'lucide-react';
import {api, type AuthUser, type Project, type ProjectToolPermissions, type SessionClient, type UserFeaturePolicy} from '../lib/api';
import {DataTable} from './table/DataTable';
import {useTableModel} from './table/use-table-model';

const levels = {read:'只读', write:'可操作', delete:'可删除'};
const pageSize = 10;
type Access = Awaited<ReturnType<typeof api.projects.access>>;
type Row = {
  id: string; name: string; detail: string; projectId: string; userId: string;
  access?: Access; inherited?: boolean; disabled?:boolean; policy?:UserFeaturePolicy; error?: Error | null; retry?: () => void;
};

function projectAccess(id: string) {
  return {queryKey:['project-access', id], queryFn:() => api.projects.access(id), retry:false};
}

export function UserProjects({user, canWrite,readPolicy}: {user:AuthUser; canWrite:boolean;readPolicy?:boolean}) {
  const policy = useQuery({queryKey:['user-features',user.id],queryFn:()=>api.rbac.userFeatures(user.id),enabled:!!readPolicy,retry:false});
  const projects = useQuery({queryKey:['projects'], queryFn:() => api.projects.list(), retry:false});
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const matches = (projects.data?.projects ?? []).filter(project =>
    `${project.name} ${project.path}`.toLowerCase().includes(search.trim().toLowerCase()));
  const pages = Math.ceil(matches.length / pageSize);
  const current = Math.max(0, Math.min(page, pages - 1));
  // Each project has its own access endpoint. Bound the number of active requests.
  const visible = matches.slice(current * pageSize, (current + 1) * pageSize);
  const queries = useQueries({queries:visible.map(project => projectAccess(project.id))});
  const rows = visible.map((project, index) => {
    const query = queries[index];
    const owner = project.owner_id === user.id && !query.data?.access.some(item => item.user_id === user.id);
    return {id:project.id, name:project.name, detail:project.path, projectId:project.id, userId:user.id,
      access:query.data, inherited:user.role === 'admin' || owner, disabled:!!user.disabled, policy:policy.data,
      error:query.error, retry:() => void query.refetch()};
  });
  return <section aria-label="项目与工具权限">
    <ProjectPermissionTable rows={rows} canWrite={canWrite && user.role !== 'admin' && !user.disabled}
      loading={projects.isPending || (!!readPolicy && policy.isPending)} error={projects.error ?? policy.error} retry={() => void (policy.error?policy.refetch():projects.refetch())}>
      <label className="permission-search"><Search size={15}/><input type="search" className="bg-transparent" placeholder="搜索项目或路径"
        aria-label="搜索项目" value={search} onChange={event => {setSearch(event.target.value); setPage(0);}}/></label>
      {pages > 1 && <div className="permission-actions">
        <button aria-label="上一页" disabled={!current} onClick={() => setPage(current - 1)}><ChevronLeft size={15}/></button>
        {current + 1} / {pages}
        <button aria-label="下一页" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}><ChevronRight size={15}/></button>
      </div>}
    </ProjectPermissionTable>
  </section>;
}

export function ProjectMembers({project, canWrite, recipient}: {project:Project; canWrite:boolean; recipient?:AuthUser}) {
  const query = useQuery(projectAccess(project.id));
  const rows = (query.data?.users ?? []).filter(user => (!recipient || user.id===recipient.id) && user.role === 'member' && user.id !== project.owner_id)
    .map(user => ({id:user.id, name:user.display_name || user.username, detail:`@${user.username}`,
      projectId:project.id, userId:user.id, access:query.data}));
  return <ProjectPermissionTable members rows={rows} canWrite={canWrite} loading={query.isPending}
    error={query.error} retry={() => void query.refetch()}/>;
}

function currentGrant(row:Row, existing?:ProjectToolPermissions):ProjectToolPermissions {
  if (row.inherited && row.access) return {access_level:'delete', can_terminal:true, can_session:true,
    session_clients:row.access.clients.map(client => client.id)};
  return {access_level:existing?.access_level ?? null, can_terminal:!!existing?.can_terminal,
    can_session:!!existing?.can_session, session_clients:existing?.session_clients ?? []};
}

type Change = Pick<Row,'projectId'|'userId'|'name'> & {grant:ProjectToolPermissions | null};

function effectiveTools(row:Row, grant:ProjectToolPermissions):ProjectToolPermissions {
  if (row.disabled) return {access_level:null,can_session:false,can_terminal:false,session_clients:[]};
  if (!row.policy) return grant;
  const limits = row.policy.effective_limits;
  const canCreate = row.policy.permissions.agent_api==='write' && limits.sessions!=='none' && limits.sessions!=='read'
    && limits.session_create!=='none' && !!grant.access_level && grant.access_level!=='read';
  return {...grant,can_terminal:canCreate && limits.terminal!=='none' && grant.can_terminal,
    can_session:canCreate && grant.can_session,session_clients:canCreate && grant.can_session?grant.session_clients:[]};
}

function ProjectPermissionTable({rows, members = false, canWrite, loading, error, retry, children}: {
  rows:Row[]; members?:boolean; canWrite:boolean; loading:boolean; error:Error | null; retry:() => void; children?:ReactNode;
}) {
  const client = useQueryClient();
  const [drafts, setDrafts] = useState<Record<string, Change>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const tools = new Map<string, SessionClient>();
  const grants = members ? new Map(rows[0]?.access?.access.map(item => [item.user_id, item])) : undefined;
  const data = rows.map(row => {
    for (const tool of row.access?.clients ?? []) tools.set(tool.id, tool);
    const existing = grants ? grants.get(row.userId) : row.access?.access.find(item => item.user_id === row.userId);
    const original = currentGrant(row, existing);
    const draft = canWrite ? drafts[row.id] : undefined;
    const grant = !canWrite ? effectiveTools(row,original) : draft ? draft.grant ?? currentGrant(row) : original;
    return {...row, existing, original, grant, draft};
  });
  const clients = [...tools.values()];
  const model = useTableModel(data, [
    {key:'name', title:members ? '成员' : '项目', value:row => row.name, interactive:members},
    {key:'level', title:'权限级别', value:row => row.grant.access_level ? levels[row.grant.access_level] : '无权限', interactive:members},
    ...clients.map(tool => ({key:`client-${tool.id}`, title:tool.label, interactive:false,
      value:(row:typeof data[number]) => row.grant.session_clients.includes(tool.id)})),
    {key:'terminal', title:'Terminal', interactive:false, value:row => row.grant.can_terminal},
  ]);
  const changes = Object.entries(drafts);
  function edit(row:typeof data[number], grant:ProjectToolPermissions | null) {
    const original = row.original;
    const same = grant && original.access_level === grant.access_level && original.can_terminal === grant.can_terminal
      && original.session_clients.length === grant.session_clients.length
      && original.session_clients.every(id => grant.session_clients.includes(id));
    const next = {...drafts};
    if (same) delete next[row.id];
    else next[row.id] = {projectId:row.projectId, userId:row.userId, name:row.name, grant};
    setDrafts(next);
    const remaining = {...failures};
    delete remaining[row.id];
    setFailures(remaining);
    setNotice('');
  }
  async function save() {
    if (!canWrite || saving || !changes.length) return;
    setSaving(true);
    setNotice('');
    const failed:Record<string, Change> = {};
    const errors:Record<string, string> = {};
    const updated = new Set<string>();
    for (const [id, change] of changes) {
      const {projectId, userId, grant} = change;
      try {
        if (grant) await api.projects.setAccess(projectId, userId, grant);
        else await api.projects.removeAccess(projectId, userId);
        updated.add(projectId);
      } catch (failure) {
        failed[id] = change;
        errors[id] = failure instanceof Error ? failure.message : '保存失败';
      }
    }
    for (const id of updated) {
      await client.invalidateQueries({queryKey:['project-access', id]});
      void client.invalidateQueries({queryKey:['project-sessions', id]});
    }
    if (updated.size) {
      void client.invalidateQueries({queryKey:['projects']});
      void client.invalidateQueries({queryKey:['session-access']});
    }
    setDrafts(failed);
    setFailures(errors);
    setSaving(false);
    if (!Object.keys(errors).length) setNotice('项目权限已保存');
  }
  return <>
    {(children || canWrite) && <div className="permission-tools">
      {children}
      {notice && <span role="status">{notice}</span>}
      {Object.keys(failures).length > 0 && <span role="alert">保存失败 · {Object.keys(failures).map(id => drafts[id].name).join('、')}</span>}
      {canWrite && <div className="permission-footer ml-auto">
        {!!changes.length && <><small>保存会关闭相关用户的活动会话</small>
          <button disabled={saving} title="撤销更改" aria-label="撤销更改" onClick={() => {setDrafts({}); setFailures({});}}><RotateCcw size={14}/></button></>}
        <button className="permission-save" aria-label="保存项目权限" disabled={saving || !changes.length} onClick={() => void save()}>
          <Check size={15}/>{saving ? '保存中…' : changes.length ? `保存（${changes.length}）` : '保存'}</button>
      </div>}
    </div>}
    <DataTable label={members ? '项目成员授权' : '项目与工具权限'} model={model} className="project-permission-table"
      fitWidth actions={members && canWrite} actionsWidth={94} loading={loading} error={error?.message} onRetry={retry}
      empty={!model.rows.length} emptyMessage={members ? '暂无可授权成员' : '暂无匹配的项目'}>
      {model.rows.map(row => {
        const {grant} = row;
        const disabled = !canWrite || saving || !!row.error;
        const toolsDisabled = disabled || !grant.access_level || grant.access_level === 'read';
        return <tr key={row.id} data-changed={!!row.draft}>
          <td title={row.detail}><strong>{row.name}</strong>{members && row.detail!==`@${row.name}` && <small> {row.detail}</small>}
            {failures[row.id] && <span className="block" role="alert">{failures[row.id]}</span>}</td>
          {row.error || !row.access ? <td colSpan={clients.length + 2 + Number(members && canWrite)}>
            {row.error ? <span role="alert">读取失败 <button onClick={row.retry}>重试</button></span> : '读取中…'}
          </td> : <>
            <td>{!canWrite ? (grant.access_level ? levels[grant.access_level] : '无权限') : <select aria-label="项目权限级别" disabled={disabled} value={grant.access_level ?? ''} onChange={event => {
              const level = (event.target.value || null) as ProjectToolPermissions['access_level'];
              edit(row, {...grant, access_level:level, ...(!level || level === 'read' ? {can_session:false, can_terminal:false, session_clients:[]} : {})});
            }}>
              <option value="">无权限</option>
              {Object.entries(levels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>}</td>
            {clients.map(tool => <td key={tool.id}><input type="checkbox" aria-label={tool.label}
              disabled={toolsDisabled || !row.access?.clients.some(entry => entry.id === tool.id)}
              checked={grant.session_clients.includes(tool.id)} onChange={event => {
                const ids = event.target.checked ? [...grant.session_clients, tool.id] : grant.session_clients.filter(id => id !== tool.id);
                edit(row, {...grant, session_clients:ids, can_session:ids.length > 0});
              }}/></td>)}
            <td><input type="checkbox" aria-label="Terminal" disabled={toolsDisabled} checked={grant.can_terminal}
              onChange={event => edit(row, {...grant, can_terminal:event.target.checked})}/></td>
            {members && canWrite && <td>{row.existing && <button disabled={saving} className="text-[var(--error)]"
              onClick={() => edit(row, row.draft?.grant === null ? row.original : null)}>
              {row.draft?.grant === null ? '取消撤销' : '撤销授权'}</button>}</td>}
          </>}
        </tr>;
      })}
    </DataTable>
  </>;
}
