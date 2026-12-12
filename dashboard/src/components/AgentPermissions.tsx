import {useState} from 'react';
import {useQueries, useQuery, useQueryClient} from '@tanstack/react-query';
import {Check, ChevronLeft, ChevronRight, RotateCcw, Search} from 'lucide-react';
import {api, type AuthUser, type MyPermissions, type SessionAccessLevel} from '../lib/api';
import {featureAllowed,hasPermission} from '../lib/permissions';
import {PermissionDirectory} from './PermissionEditor';
import {TabAccessDialog} from './TabAccessDialog';
import {DataTable} from './table/DataTable';
import {useTableModel} from './table/use-table-model';

const labels = {read:'只读',write:'可操作',delete:'可删除','':'未授权'};
const pageSize = 12;
type Level = SessionAccessLevel | '';
type Tab = {id:string; name:string; project:string; type:string; owner?:string|null; ownLevel?:SessionAccessLevel|null; private:boolean};

export function AgentPermissions({user, readOnly, permissions, currentUserId, revision}: {
  user?:AuthUser; readOnly:boolean; permissions:MyPermissions; currentUserId:string; revision?:number;
}) {
  const [projectId,setProjectId] = useState('');
  const projects = useQuery({queryKey:['projects'],queryFn:()=>api.projects.list(),enabled:featureAllowed(permissions,'projects')});
  const query = useQuery({queryKey:['manageable-sessions',projectId],queryFn:({signal})=>api.sessions.list(undefined,projectId || undefined,signal,'summary')});
  const tabs = (query.data?.sessions ?? []).filter(item=>item.can_manage_access && item.project_id && !item.tab_closed).map(item=>({
    id:item.id, project:item.project_name || item.project_id!, owner:item.created_by_user_id,
    ownLevel:user?.id===currentUserId?item.my_access_level:undefined,private:item.private_knowledge_state==='used',
    name:item.tab_name || item.native_title || item.task || item.id,
    type:item.mode==='terminal'?'Terminal':item.agent_id || item.cli_type || item.mode || '—',
  }));
  const picker = !!projects.data?.projects.length && <select aria-label="筛选项目" value={projectId} onChange={event=>setProjectId(event.target.value)}>
    <option value="">近期 agent</option>
    {projects.data.projects.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}
  </select>;
  const state = query.isPending ? <p role="status">正在读取 agent…</p> : query.error && <p role="alert">{query.error.message} <button onClick={()=>void query.refetch()}>重试</button></p>;
  if (!user) return <>{state}<PermissionDirectory label="agent" items={tabs} message={picker} columns={[
    {key:'project',title:'项目',value:item=>item.project}, {key:'type',title:'类型',value:item=>item.type},
  ]}>{item=><TabAccessDialog sessionId={item.id} label={item.name} readOnly={readOnly}/>}</PermissionDirectory></>;
  return <UserAgents key={revision} tabs={tabs} user={user} readOnly={readOnly} canReadPolicy={hasPermission(permissions,'roles')} picker={picker} state={state}/>;
}

function UserAgents({tabs,user,readOnly,canReadPolicy,picker,state}: {
  tabs:Tab[];user:AuthUser;readOnly:boolean;canReadPolicy:boolean;picker:React.ReactNode;state:React.ReactNode;
}) {
  const client = useQueryClient();
  const [search,setSearch] = useState('');
  const [page,setPage] = useState(0);
  const [drafts,setDrafts] = useState<Record<string,Level>>({});
  const [failures,setFailures] = useState<Record<string,string>>({});
  const [saving,setSaving] = useState(false);
  const [notice,setNotice] = useState('');
  const policy = useQuery({queryKey:['user-features',user.id],queryFn:()=>api.rbac.userFeatures(user.id),enabled:canReadPolicy,retry:false});
  const term = search.trim().toLowerCase();
  const matches = tabs.filter(tab=>[tab.project,tab.name,tab.type,tab.id].some(text=>text.toLowerCase().includes(term)));
  const editable = !readOnly && user.role!=='admin';
  const model = useTableModel(matches,[
    {key:'project',title:'项目',value:tab=>tab.project},
    {key:'agent',title:'agent',value:tab=>tab.name},
    {key:'type',title:'类型',value:tab=>tab.type},
    {key:'grant',title:editable?'授权':'来源',interactive:false,value:()=>''},
    {key:'effective',title:'生效',interactive:false,value:()=>''},
  ]);
  const pages = Math.ceil(model.rows.length/pageSize);
  const current = Math.max(0,Math.min(page,pages-1));
  const visible = model.rows.slice(current*pageSize,(current+1)*pageSize);
  const queries = useQueries({queries:visible.map(tab=>({queryKey:['session-access',tab.id],queryFn:()=>api.sessions.access(tab.id),retry:false}))});
  const changes = Object.entries(drafts);
  function edit(id:string,level:Level,original:Level) {
    const next = {...drafts};
    if (level===original) delete next[id];
    else next[id]=level;
    const errors = {...failures};
    delete errors[id];
    setDrafts(next); setFailures(errors); setNotice('');
  }
  async function save() {
    if (!editable || saving || !changes.length) return;
    setSaving(true); setNotice('');
    const pending:Record<string,Level> = {};
    const errors:Record<string,string> = {};
    for (const [id,level] of changes) {
      try {
        if (level) await api.sessions.setAccess(id,user.id,level);
        else await api.sessions.removeAccess(id,user.id);
        await client.invalidateQueries({queryKey:['session-access',id]});
      } catch (failure) {
        pending[id]=level;
        errors[id]=failure instanceof Error ? failure.message : '保存失败';
      }
    }
    setDrafts(pending); setFailures(errors); setSaving(false);
    if (!Object.keys(errors).length) setNotice('agent 授权已保存');
  }
  function result(tab:Tab,level:SessionAccessLevel|null|undefined) {
    if (user.disabled) return '已禁用';
    if (tab.private && tab.owner!==user.id) return '无权限';
    if (tab.ownLevel!==undefined) return tab.ownLevel?labels[tab.ownLevel]:'无权限';
    if (user.role==='admin') return tab.owner===user.id?'可删除':'可操作';
    const data = policy.data;
    if (canReadPolicy && !data) return policy.error?'读取失败':'读取中…';
    if (data && (!data.permissions.agent_api || data.effective_limits.sessions==='none')) return '无权限';
    if (tab.owner===user.id) return '按项目权限';
    if (!level) return level===null?'无权限':'未授权';
    if (data?.permissions.agent_api==='read' || data?.effective_limits.sessions==='read') return '只读';
    if (level==='delete' && data?.effective_limits.sessions==='write') return '可操作';
    return labels[level];
  }
  return <>
    <div className="permission-tools">
      {picker}
      <label className="permission-search"><Search size={15}/><input type="search" aria-label="搜索 agent" placeholder="搜索项目、agent 或类型"
        value={search} onChange={event=>{setSearch(event.target.value);setPage(0);}}/></label>
      {model.active && <button onClick={model.reset}>重置筛选</button>}
      {pages>1 && <div className="permission-actions">
        <button aria-label="上一页" disabled={!current} onClick={()=>setPage(current-1)}><ChevronLeft size={15}/></button>
        {current+1} / {pages}
        <button aria-label="下一页" disabled={current+1>=pages} onClick={()=>setPage(current+1)}><ChevronRight size={15}/></button>
      </div>}
      {editable && <div className="permission-footer ml-auto">
        {notice && <span role="status">{notice}</span>}
        {!!Object.keys(failures).length && <span role="alert">{Object.keys(failures).length} 项保存失败</span>}
        {!!changes.length && <button disabled={saving} aria-label="撤销更改" title="撤销更改" onClick={()=>{setDrafts({});setFailures({});}}><RotateCcw size={14}/></button>}
        <button className="permission-save" aria-label="保存 agent 授权" disabled={saving || !changes.length} onClick={()=>void save()}>
          <Check size={14}/>{saving?'保存中…':changes.length?`保存（${changes.length}）`:'保存'}
        </button>
      </div>}
    </div>
    {state || <DataTable label="agent列表" model={model} fitWidth className="agent-permission-table" empty={!visible.length} emptyMessage="暂无匹配的 agent">
      {visible.map((tab,index)=>{
        const query = queries[index];
        const grant = query.data?.grants.find(item=>item.user_id===user.id);
        const allowed = !user.disabled && !tab.private && query.data?.users.some(item=>item.id===user.id);
        const original = grant?.level ?? '';
        const level = drafts[tab.id] ?? original;
        const source = tab.owner===user.id?'创建者':user.role==='admin'?'管理员':grant?'个人':'—';
        return <tr key={tab.id} data-changed={editable && original!==level}>
          <td title={tab.project}>{tab.project}</td><td title={tab.name}>{tab.name}<small className="permission-compact">{tab.type}</small>
            {editable && failures[tab.id] && <span role="alert" className="block">{failures[tab.id]}</span>}</td>
          <td>{tab.type}</td>
          {query.error || !query.data ? <td colSpan={2}>{query.error?<span role="alert">读取失败 <button onClick={()=>void query.refetch()}>重试</button></span>:'读取中…'}</td> : <>
            <td>{!editable || tab.owner===user.id ? source : !allowed && !grant ? <small>{tab.private?'含个人知识':user.disabled?'已禁用':'需项目或 Engine 权限'}</small> :
              <select aria-label={`${tab.name} 授权`} disabled={saving} value={level} onChange={event=>edit(tab.id,event.target.value as Level,original)}>
                <option value="">未授权</option>
                {(['read','write','delete'] as const).map(value=><option key={value} value={value} disabled={!allowed}>{labels[value]}</option>)}
              </select>}</td>
            <td>{result(tab,grant?.effective_level)}</td>
          </>}
        </tr>;
      })}
    </DataTable>}
  </>;
}
