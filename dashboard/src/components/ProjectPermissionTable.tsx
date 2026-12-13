import {StatusToggle} from './StatusToggle';
import {Fragment,useState, type ReactNode} from 'react';
import {useQueries, useQuery, useQueryClient} from '@tanstack/react-query';
import {Check, ChevronLeft, ChevronRight, RotateCcw, Search,Undo2} from 'lucide-react';
import {api, type AuthUser, type MyPermissions, type Project, type ProjectToolPermissions, type SessionClient, type UserFeaturePolicy} from '../lib/api';
import {featureAllowed,hasPermission} from '../lib/permissions';
import {DataTable,TableDetailRow,TableExpandButton} from './table/DataTable';
import {AgentPermissions,canViewAgents,type AgentChange} from './AgentPermissions';
import {useTableModel} from './table/use-table-model';

const levels = {read:'只读', write:'可操作', delete:'可删除'};
const pageSize = 10;
type Access = Awaited<ReturnType<typeof api.projects.access>>;
type Row = {
  id: string; name: string; detail: string; projectId: string; userId: string;
  access?: Access; inherited?: boolean; disabled?:boolean; policy?:UserFeaturePolicy; error?: Error | null; retry?: () => void;
  readAccess?:boolean;writeAccess?:boolean;owner?:boolean;
};

function projectAccess(id: string) {
  return {queryKey:['project-access', id], queryFn:() => api.projects.access(id), retry:false};
}

type PermissionProject = Pick<Project,'id'|'name'|'path'|'owner'|'owner_id'> & {readAccess:boolean;writeAccess:boolean};

export function canViewProjectPermissions(permissions:MyPermissions) {
  const projects = hasPermission(permissions,'project_access') || hasPermission(permissions,'agent_api');
  return canViewAgents(permissions) || (projects && featureAllowed(permissions,'projects'));
}

export function usePermissionProjects(permissions:MyPermissions,currentUserId:string) {
  const directory = featureAllowed(permissions,'projects');
  const projects = useQuery({queryKey:['projects'],queryFn:()=>api.projects.list(),enabled:directory,retry:false});
  const sessions = useQuery({queryKey:['manageable-sessions',''],enabled:!directory && canViewAgents(permissions),
    queryFn:({signal})=>api.sessions.list(undefined,undefined,signal,'summary'),retry:false});
  if (!directory) {
    const names = new Map<string,string>();
    for (const tab of sessions.data?.sessions ?? []) {
      if (tab.can_manage_access && !tab.tab_closed && tab.project_id) names.set(tab.project_id,tab.project_name || tab.project_id);
    }
    return {...sessions,projects:[...names].map<PermissionProject>(([id,name])=>({id,name,path:'',readAccess:false,writeAccess:false}))};
  }
  const allowed = (projects.data?.projects ?? []).map<PermissionProject>(project=>{
    const owner = project.owner_id===currentUserId;
    return {...project,readAccess:owner || hasPermission(permissions,'project_access'),writeAccess:owner || hasPermission(permissions,'project_access','write')};
  }).filter(project=>project.readAccess || canViewAgents(permissions));
  return {...projects,projects:allowed};
}

type Agents = {user:AuthUser;currentUserId:string;editable:boolean;expanded:Set<string>;toggle:(id:string)=>void};

export function UserProjects({user,permissions,editing,currentUserId,revision}: {user:AuthUser;permissions:MyPermissions;editing:boolean;currentUserId:string;revision?:number}) {
  const readPolicy = hasPermission(permissions,'roles') && (!!permissions.features?.length || canViewAgents(permissions));
  const policy = useQuery({queryKey:['user-features',user.id],queryFn:()=>api.rbac.userFeatures(user.id),enabled:!!readPolicy,retry:false});
  const projects = usePermissionProjects(permissions,currentUserId);
  const [expanded,setExpanded] = useState(new Set<string>());
  function toggle(id:string) {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setExpanded(next);
  }
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const matches = projects.projects.filter(project =>
    `${project.name} ${project.path}`.toLowerCase().includes(search.trim().toLowerCase()));
  const pages = Math.ceil(matches.length / pageSize);
  const current = Math.max(0, Math.min(page, pages - 1));
  // Each project has its own access endpoint. Bound the number of active requests.
  const visible = matches.slice(current * pageSize, (current + 1) * pageSize);
  const queries = useQueries({queries:visible.map(project => ({...projectAccess(project.id),enabled:project.readAccess}))});
  const rows = visible.map((project, index) => {
    const query = queries[index];
    const owner = project.owner_id === user.id && !query.data?.access.some(item => item.user_id === user.id);
    return {id:project.id, name:project.name, detail:project.path, projectId:project.id, userId:user.id,
      access:project.readAccess?query.data:undefined, inherited:user.role === 'admin' || owner, disabled:!!user.disabled, policy:policy.data,
      owner:project.owner_id===user.id,readAccess:project.readAccess,writeAccess:project.writeAccess,
      error:query.error, retry:() => void query.refetch()};
  });
  return <section aria-label="项目与工具权限">
    <ProjectPermissionTable key={revision} rows={rows} canWrite={editing && user.role !== 'admin' && !user.disabled && projects.projects.some(project=>project.writeAccess)}
      agents={canViewAgents(permissions)?{user,currentUserId,expanded,toggle,editable:editing && user.role!=='admin' && canViewAgents(permissions,'write')}:undefined}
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

export function ProjectMembers({project, canWrite}: {project:Pick<Project,'id'|'owner_id'>; canWrite:boolean}) {
  const query = useQuery(projectAccess(project.id));
  const rows = (query.data?.users ?? []).filter(user => user.role === 'member' && user.id !== project.owner_id)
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

function ProjectPermissionTable({rows, members = false, canWrite, loading, error, retry, children,agents}: {
  rows:Row[]; members?:boolean; canWrite:boolean; loading:boolean; error:Error | null; retry:() => void; children?:ReactNode;agents?:Agents;
}) {
  const client = useQueryClient();
  const [drafts, setDrafts] = useState<Record<string, Change>>({});
  const [agentDrafts,setAgentDrafts] = useState<Record<string,AgentChange>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [saving, setSaving] = useState(false);
  const tools = new Map<string, SessionClient>();
  const grants = members ? new Map(rows[0]?.access?.access.map(item => [item.user_id, item])) : undefined;
  const data = rows.map(row => {
    for (const tool of row.access?.clients ?? []) tools.set(tool.id, tool);
    const existing = grants ? grants.get(row.userId) : row.access?.access.find(item => item.user_id === row.userId);
    const original = currentGrant(row, existing);
    const editable = canWrite && row.writeAccess!==false;
    const draft = editable ? drafts[row.id] : undefined;
    const grant = !editable ? effectiveTools(row,original) : draft ? draft.grant ?? currentGrant(row) : original;
    return {...row,existing,original,grant,draft,editable};
  });
  const clients = [...tools.values()];
  const model = useTableModel(data, [
    {key:'name', title:members ? '成员' : '项目', value:row => row.name, interactive:members},
    {key:'level', title:'项目权限', value:row => row.grant.access_level ? levels[row.grant.access_level] : '无权限', interactive:members},
    ...clients.map(tool => ({key:`client-${tool.id}`, title:`新建 ${tool.label}`, interactive:false,
      value:(row:typeof data[number]) => row.grant.session_clients.includes(tool.id)})),
    {key:'terminal', title:'新建 Terminal', interactive:false, value:row => row.grant.can_terminal},
  ]);
  const changes = canWrite ? Object.entries(drafts) : [];
  const agentChanges = agents?.editable ? Object.values(agentDrafts) : [];
  const count = changes.length + agentChanges.length;
  const failedNames = [...Object.keys(failures).map(id=>drafts[id].name),...agentChanges.filter(change=>change.error).map(change=>change.name)];
  function editAgent(change:AgentChange,original:AgentChange['level']) {
    const next = {...agentDrafts};
    if (original===change.level) delete next[change.id];
    else next[change.id]=change;
    setAgentDrafts(next);
    setNotice('');
  }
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
    if (saving || !count) return;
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
    const pending:Record<string,AgentChange> = {};
    if (agents) for (const change of agentChanges) {
      const {id,projectId,level} = change;
      if (failed[projectId]) {
        pending[id]={...change,error:'请先保存项目权限'};
        continue;
      }
      try {
        if (level && change.history) await api.sessions.setAccess(id,agents.user.id,level,change.history);
        else if (level) await api.sessions.setAccess(id,agents.user.id,level);
        else await api.sessions.removeAccess(id,agents.user.id);
        if (!updated.size) await client.invalidateQueries({queryKey:['session-access',id]});
      } catch (failure) {
        pending[id]={...change,error:failure instanceof Error ? failure.message : '保存失败'};
      }
    }
    for (const id of updated) {
      await client.invalidateQueries({queryKey:['project-access', id]});
      void client.invalidateQueries({queryKey:['project-sessions', id]});
    }
    if (updated.size) {
      void client.invalidateQueries({queryKey:['projects']});
      void client.invalidateQueries({queryKey:['personal-knowledge-access']});
      void client.invalidateQueries({queryKey:['manageable-sessions']});
      await client.invalidateQueries({queryKey:['session-access']});
    }
    setAgentDrafts(pending);
    setDrafts(failed);
    setFailures(errors);
    setSaving(false);
    if (!Object.keys(errors).length && !Object.keys(pending).length) setNotice('项目权限已保存');
  }
  return <>
    {(children || canWrite) && <div className="permission-tools">
      {children}
      {notice && <span role="status">{notice}</span>}
      {!!failedNames.length && <span role="alert">保存失败 · {failedNames.join('、')}</span>}
      {(canWrite || agents?.editable) && <div className="permission-footer ml-auto">
        {!!changes.length && <small>保存会关闭相关用户的活动会话</small>}
        {!!count && <button disabled={saving} title="撤销更改" aria-label="撤销更改" onClick={() => {setDrafts({});setAgentDrafts({});setFailures({});}}><RotateCcw size={14}/></button>}
        <button className="permission-save" aria-label="保存项目权限" disabled={saving || !count} onClick={() => void save()}>
          <Check size={15}/>{saving ? '保存中…' : count ? `保存（${count}）` : '保存'}</button>
      </div>}
    </div>}
    <DataTable label={members ? '项目成员授权' : '项目与工具权限'} model={model} className="project-permission-table"
      fitWidth actions={members && canWrite} actionsWidth={94} loading={loading} error={error?.message} onRetry={retry}
      empty={!model.rows.length} emptyMessage={members ? '暂无可授权成员' : '暂无匹配的项目'}>
      {model.rows.map(row => {
        const {grant} = row;
        const disabled = !row.editable || saving || !!row.error;
        const open = agents?.expanded.has(row.id);
        const revoke = row.draft?.grant===null?'取消撤销':'撤销授权';
        const toolsDisabled = disabled || !grant.access_level || grant.access_level === 'read';
        return <Fragment key={row.id}><tr data-open={open} data-changed={!!row.draft || agentChanges.some(change=>change.projectId===row.id)}>
          <td title={row.detail}><div className="project-permission-name">
            {agents && <TableExpandButton expanded={!!open} label={`项目 ${row.name}`} onClick={()=>agents.toggle(row.id)}/>}
            <strong>{row.name}</strong>{members && row.detail!==`@${row.name}` && <small> {row.detail}</small>}
            {row.draft && <small className="permission-pending">待保存</small>}
            {!members && row.editable && row.existing && !row.owner && <button disabled={disabled} title={revoke} aria-label={revoke}
              onClick={()=>edit(row,row.draft?.grant===null?row.original:null)}><Undo2 size={14}/></button>}
            </div>
            {failures[row.id] && <span className="block" role="alert">{failures[row.id]}</span>}</td>
          {row.readAccess===false ? <td colSpan={clients.length+2}>仅可管理 agent</td> : row.error || !row.access ? <td colSpan={clients.length + 2 + Number(members && canWrite)}>
            {row.error ? <span role="alert">读取失败 <button onClick={row.retry}>重试</button></span> : '读取中…'}
          </td> : <>
            <td>{!row.editable ? (grant.access_level ? levels[grant.access_level] : '无权限') : <select aria-label="项目权限级别" disabled={disabled} value={grant.access_level ?? ''} onChange={event => {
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
            <td><label><StatusToggle states={['禁止','允许']} aria-label="Terminal" disabled={toolsDisabled} checked={grant.can_terminal}
              onChange={event => edit(row, {...grant, can_terminal:event.target.checked})}/></label></td>
            {members && canWrite && <td>{row.existing && <button disabled={saving} className="text-[var(--error)]"
              onClick={() => edit(row, row.draft?.grant === null ? row.original : null)}>
              {row.draft?.grant === null ? '取消撤销' : '撤销授权'}</button>}</td>}
          </>}
        </tr>
          {agents && open && <TableDetailRow columnCount={model.columns.length}>
            <AgentPermissions projectId={row.projectId} readOnly={!agents.editable} editor={{user:agents.user,currentUserId:agents.currentUserId,
              policy:row.policy,projectLevel:row.access?row.original.access_level:undefined,drafts:agentDrafts,saving,onEdit:editAgent}}/>
          </TableDetailRow>}
        </Fragment>;
      })}
    </DataTable>
  </>;
}
