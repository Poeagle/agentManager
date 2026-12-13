import {useState} from 'react';
import {useQueries,useQuery} from '@tanstack/react-query';
import {ChevronLeft,ChevronRight,CircleHelp,LockKeyhole} from 'lucide-react';
import {api,type AuthUser,type MyPermissions,type SessionAccessLevel,type UserFeaturePolicy} from '../lib/api';
import {featureAllowed,hasPermission} from '../lib/permissions';
import {PermissionDirectory} from './PermissionEditor';
import {TabAccessDialog} from './TabAccessDialog';
import {DataTable} from './table/DataTable';
import {useTableModel} from './table/use-table-model';

const labels = {read:'只读',write:'可操作',delete:'可删除'};
type Level = SessionAccessLevel | '';
export type AgentChange = {id:string;projectId:string;name:string;level:Level;error?:string};
type AgentEditor = {
  user:AuthUser; currentUserId:string; policy?:UserFeaturePolicy; projectLevel?:SessionAccessLevel|null;
  drafts:Record<string,AgentChange>; saving:boolean; onEdit:(change:AgentChange,original:Level)=>void;
};

export function canViewAgents(permissions:MyPermissions,level:'read'|'write'='read') {
  return hasPermission(permissions,'agent_api',level) && featureAllowed(permissions,'sessions',level) && featureAllowed(permissions,'session_access',level);
}

export function AgentPermissions({projectId,readOnly,editor}:{projectId:string;readOnly:boolean;editor?:AgentEditor}) {
  const query = useQuery({queryKey:['manageable-sessions',projectId],queryFn:({signal})=>api.sessions.list(undefined,projectId,signal,'summary')});
  const tabs = (query.data?.sessions ?? []).filter(item=>item.project_id===projectId && item.can_manage_access && !item.tab_closed).map(item=>({
    id:item.id,owner:item.created_by_user_id,ownLevel:item.my_access_level,private:item.private_knowledge_state==='used',
    name:item.tab_name || item.native_title || item.task || item.id,
    type:item.mode==='terminal'?'Terminal':item.agent_id || item.cli_type || item.mode || '—',
  }));
  const [showSharing,setShowSharing] = useState(false);
  const [page,setPage] = useState(0);
  const columns = [
    {key:'agent',title:'已有 agent',value:(tab:typeof tabs[number])=>tab.name},
    {key:'type',title:'类型',value:(tab:typeof tabs[number])=>tab.type},
  ];
  const model = useTableModel(tabs,[...columns,
    {key:'grant',title:readOnly?'权限来源':'单独授权',interactive:false,value:()=>''},
    {key:'effective',title:'当前权限',interactive:false,value:()=>''},
  ]);
  const pages = Math.ceil(model.rows.length/12);
  const current = Math.max(0,Math.min(page,pages-1));
  const visible = model.rows.slice(current*12,(current+1)*12);
  const queries = useQueries({queries:editor ? visible.map(tab=>({queryKey:['session-access',tab.id],queryFn:()=>api.sessions.access(tab.id),retry:false})) : []});
  if (query.isPending) return <p role="status">正在读取 agent…</p>;
  if (query.error) return <p role="alert">{query.error.message} <button onClick={()=>void query.refetch()}>重试</button></p>;
  if (!editor) return <PermissionDirectory label="agent" items={tabs} columns={[columns[1]]}>
    {item=><TabAccessDialog sessionId={item.id} label={item.name} readOnly={readOnly}/>}
  </PermissionDirectory>;
  const {user,currentUserId,projectLevel,policy,drafts,saving,onEdit} = editor;
  const privateCount = visible.filter(tab=>tab.private && tab.owner!==user.id).length;
  function result(tab:typeof tabs[number],level:SessionAccessLevel|null|undefined) {
    if (user.disabled) return '已禁用';
    if (tab.private && tab.owner!==user.id) return '无权限';
    if (policy && (!policy.permissions.agent_api || policy.effective_limits.sessions==='none')) return '无权限';
    if (user.id===currentUserId && tab.ownLevel!==undefined) level=tab.ownLevel;
    else if (user.role==='admin') level=tab.owner===user.id?'delete':'write';
    else if (tab.owner===user.id) {
      if (projectLevel===undefined) return '按项目权限';
      level=projectLevel && projectLevel!=='read'?'delete':projectLevel;
    }
    if (!level) return level===null?'无权限':'未授权';
    if (policy?.permissions.agent_api==='read' || policy?.effective_limits.sessions==='read') return '只读';
    if (level==='delete' && policy?.effective_limits.sessions==='write') return '可操作';
    return labels[level];
  }
  return <div className="project-agents">
    {(model.active || pages>1) && <div className="permission-tools">
      {model.active && <button onClick={model.reset}>重置筛选</button>}
      {pages>1 && <div className="permission-actions">
        <button aria-label="上一页" disabled={!current} onClick={()=>setPage(current-1)}><ChevronLeft size={15}/></button>
        {current+1} / {pages}
        <button aria-label="下一页" disabled={current+1>=pages} onClick={()=>setPage(current+1)}><ChevronRight size={15}/></button>
      </div>}
    </div>}
    {privateCount>0 && <div className="agent-sharing-status">
      <strong>{pages>1 && '本页 '}{privateCount} 个 agent 无法共享给 {user.display_name || user.username}</strong>
      <span>已使用个人记忆或 Skill，仅创建者可访问。</span>
      <button type="button" aria-expanded={showSharing} onClick={()=>setShowSharing(!showSharing)}>
        <CircleHelp size={14} aria-hidden="true"/>共享条件
      </button>
      {showSharing && <span className="basis-full">可共享的新 agent 需关闭「使用个人记忆与 Skill」。接收人需有项目访问权和对应 Engine 的使用权。</span>}
    </div>}
    <DataTable label="agent列表" model={model} fitWidth className="agent-permission-table" empty={!visible.length} emptyMessage="暂无匹配的 agent">
      {visible.map((tab,index)=>{
        const access = queries[index];
        const grant = access.data?.grants.find(item=>item.user_id===user.id);
        const allowed = !user.disabled && !tab.private && access.data?.users.some(item=>item.id===user.id);
        const original = grant?.level ?? '';
        const draft = readOnly ? undefined : drafts[tab.id];
        const source = tab.owner===user.id?'创建者':user.role==='admin'?'管理员':grant?'个人':'—';
        const privateOnly = tab.private && tab.owner!==user.id && !grant;
        return <tr key={tab.id} data-changed={!!draft}>
          <td title={tab.name}>{tab.name}{draft && <small className="permission-pending">待保存</small>}<small className="permission-compact">{tab.type}</small>
            {draft?.error && <span role="alert" className="block">{draft.error}</span>}</td>
          <td>{tab.type}</td>
          {access.error || !access.data ? <td colSpan={2}>{access.error?<span role="alert">读取失败 <button onClick={()=>void access.refetch()}>重试</button></span>:'读取中…'}</td> : <>
            <td>{privateOnly ? <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
              <LockKeyhole size={13} aria-hidden="true"/>不可共享
            </span> : readOnly || tab.owner===user.id ? source : !allowed && !grant ? <small>{user.disabled?'已禁用':'需项目或 Engine 权限'}</small> :
              <select aria-label={`${tab.name} 授权`} disabled={saving} value={draft?.level ?? original}
                onChange={event=>onEdit({id:tab.id,name:tab.name,projectId,level:event.target.value as Level},original)}>
                <option value="">未授权</option>
                {(['read','write','delete'] as const).map(value=><option key={value} value={value} disabled={!allowed}>{labels[value]}</option>)}
              </select>}</td>
            <td>{result(tab,grant?.effective_level)}</td>
          </>}
        </tr>;
      })}
    </DataTable>
  </div>;
}
