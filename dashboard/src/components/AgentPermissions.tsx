import {useState} from 'react';
import {useQueries,useQuery} from '@tanstack/react-query';
import {SharedHistoryReview} from './SharedHistory';
import {api,type AuthUser,type SessionAccessLevel,type UserFeaturePolicy} from '../lib/api';
import {PermissionDirectory} from './PermissionEditor';
import {TabAccessDialog} from './TabAccessDialog';
import {BranchTools} from './table/BranchTools';
import {DataTable,TableStateRow,TableSpanningCell} from './table/DataTable';
import {useTableModel} from './table/use-table-model';
import {tablePageRows,useTablePagination} from './table/TablePagination';
import {readTablePermission} from '../lib/table-permission-reads';

const labels = {read:'只读',write:'可操作',delete:'可删除'};
type Level = SessionAccessLevel | '';
export type AgentChange = {id:string;projectId:string;name:string;level:Level;error?:string;history?:string};
type AgentEditor = {
  user:AuthUser; currentUserId:string; policy?:UserFeaturePolicy; projectLevel?:SessionAccessLevel|null;
  drafts:Record<string,AgentChange>; saving:boolean; onEdit:(change:AgentChange,original:Level)=>void;
};

export function AgentPermissions({projectId,readOnly,editor,columnCount}:{columnCount?:number;projectId:string;readOnly:boolean;editor?:AgentEditor}) {
  const query = useQuery({queryKey:['manageable-sessions',projectId],queryFn:({signal})=>api.sessions.list(undefined,projectId,signal,'summary')});
  const tabs = (query.data?.sessions ?? []).filter(item=>item.project_id===projectId && item.can_manage_access && !item.tab_closed).map(item=>({
    id:item.id,owner:item.created_by_user_id,ownLevel:item.my_access_level,private:item.private_knowledge_state==='used',
    name:item.tab_name || item.native_title || item.task || item.id,
    type:item.mode==='terminal'?'Terminal':item.agent_id || item.cli_type || item.mode || '—',
  }));
  const [review,setReview] = useState<AgentChange>();
  const columns = [
    {key:'agent',title:'已有 agent',value:(tab:typeof tabs[number])=>tab.name},
    {key:'type',title:'类型',value:(tab:typeof tabs[number])=>tab.type},
  ];
  const model = useTableModel(tabs,[...columns,
    {key:'grant',title:readOnly?'权限来源':'单独授权',interactive:false,value:()=>''},
    {key:'effective',title:'当前权限',interactive:false,value:()=>''},
  ]);
  const pagination = useTablePagination(model.rows.length, {resetKey:JSON.stringify([model.sort,model.filters])});
  const visible = tablePageRows(model.rows,pagination);
  const queries = useQueries({queries:editor ? visible.map(tab=>({queryKey:['session-access',tab.id],queryFn:({signal})=>readTablePermission(signal,()=>api.sessions.access(tab.id,signal)),retry:false})) : []});
  if (columnCount && (query.isPending || query.error || !visible.length)) return <TableStateRow columnCount={columnCount}
    loading={query.isPending} error={!!query.error} onRetry={()=>void query.refetch()}>
    <BranchTools label="已有 agent" model={model} page={pagination}/>
    {query.error?.message??(query.isPending?'正在读取 agent…':'暂无匹配的 agent')}
  </TableStateRow>;
  if (query.isPending) return <p role="status">正在读取 agent…</p>;
  if (query.error) return <p role="alert">{query.error.message} <button onClick={()=>void query.refetch()}>重试</button></p>;
  if (!editor) return <PermissionDirectory label="agent" items={tabs} columns={[columns[1]]}>
    {item=><TabAccessDialog sessionId={item.id} label={item.name} readOnly={readOnly}/>}
  </PermissionDirectory>;
  const {user,currentUserId,projectLevel,policy,drafts,saving,onEdit} = editor;
  function result(tab:typeof tabs[number],level:SessionAccessLevel|null|undefined) {
    if (user.disabled) return '已禁用';
    if (policy && (!policy.permissions.agent_api || policy.effective_limits.sessions==='none')) return '无权限';
    if (user.id===currentUserId && tab.ownLevel!==undefined) level=tab.ownLevel;
    else if (user.role==='admin' && !tab.private) level=tab.owner===user.id?'delete':'write';
    else if (tab.owner===user.id) {
      if (projectLevel===undefined) return '按项目权限';
      level=projectLevel && projectLevel!=='read'?'delete':projectLevel;
    }
    if (!level) return level===null?'无权限':'未授权';
    if (policy?.permissions.agent_api==='read' || policy?.effective_limits.sessions==='read') return '只读';
    if (level==='delete' && policy?.effective_limits.sessions==='write') return '可操作';
    return labels[level];
  }
  const rows=<>{review && !readOnly && <SharedHistoryReview id={review.id} recipient={user.display_name||user.username}
      initial={review.history} onClose={()=>setReview(undefined)} onConfirm={history=>{onEdit({...review,history},'');setReview(undefined);}}/>}
      {visible.map((tab,index)=>{
        const access = queries[index];
        const grant = access.data?.grants.find(item=>item.user_id===user.id);
        const allowed = !user.disabled && access.data?.users.some(item=>item.id===user.id);
        const original = grant?.level ?? '';
        const draft = readOnly ? undefined : drafts[tab.id];
        const source = tab.owner===user.id?'创建者':tab.private?(grant?'独立对话':'—'):user.role==='admin'?'管理员':grant?'个人':'—';
        return <tr key={tab.id} className={columnCount?'tree-child agent-grant-row':undefined} data-changed={!!draft}>
          <td className="tree-label" title={tab.name+' · '+tab.type}>{columnCount && index===0 && <BranchTools label="已有 agent" model={model} page={pagination}/>}{tab.name}{draft && <small className="permission-pending">待保存</small>}<small className="permission-compact">{tab.type}</small>
            {draft?.history && <button type="button" className="ml-2 text-[var(--accent)]" onClick={()=>setReview(draft)}>查看正文</button>}
            {draft?.error && <span role="alert" className="block">{draft.error}</span>}</td>
          {!columnCount && <td>{tab.type}</td>}
          {access.error || !access.data ? <TableSpanningCell columnCount={columnCount?columnCount-1:2}>{access.error?<span role="alert">读取失败 <button onClick={()=>void access.refetch()}>重试</button></span>:'读取中…'}</TableSpanningCell> : <>
            <td>{readOnly || tab.owner===user.id ? source : !allowed && !grant ? <small>{user.disabled?'已禁用':'需项目或 Engine 权限'}</small> :
              <select aria-label={`${tab.name} 授权`} disabled={saving} value={draft?.level ?? original}
                onChange={event=>{
                  const change={id:tab.id,name:tab.name,projectId,level:event.target.value as Level,history:draft?.history};
                  if ((tab.private||access.data?.requires_review)&&!grant&&change.level&&!change.history) setReview(change);
                  else onEdit(change,original);
                }}>
                <option value="">未授权</option>
                {(['read','write','delete'] as const).map(value=><option key={value} value={value} disabled={!allowed}>{labels[value]}</option>)}
              </select>}</td>
            {columnCount && columnCount>3 && <TableSpanningCell columnCount={columnCount-3} className="text-[var(--text-secondary)]">{tab.type} · 当前权限</TableSpanningCell>}
            <td>{result(tab,grant?.effective_level)}</td>
          </>}
        </tr>;
      })}
  </>;
  if (columnCount) return rows;
  return <DataTable label="agent列表" model={model} pagination={pagination} fitWidth className="agent-permission-table" empty={!visible.length} emptyMessage="暂无匹配的 agent">{rows}</DataTable>;
}
