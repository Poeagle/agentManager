import {formatDisplayTimestamp} from '../lib/display-clock';
import {StatusToggle} from './StatusToggle';
import {useEffect,useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {api,type ProjectToolPermissions,type SessionAccessLevel} from '../lib/api';
import {Dialog} from './Dialog';

const empty=():ProjectToolPermissions=>({access_level:null,can_session:false,can_terminal:false,session_clients:[]});
const levels:Record<SessionAccessLevel,string>={read:'只读',write:'可操作',delete:'可删除'};

export function ProjectAccessDialog({projectId,name,ownerId,onClose,readOnly}:{projectId:string;name:string;ownerId:string|null;onClose?:()=>void;readOnly?:boolean}){
  const client=useQueryClient();
  const query=useQuery({queryKey:['project-access',projectId],queryFn:()=>api.projects.access(projectId),retry:false});
  const [selected,setSelected]=useState(''),[draft,setDraft]=useState<ProjectToolPermissions>(empty);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const users=query.data?.users.filter(user=>user.role==='member'&&user.id!==ownerId)??[];
  const userId=selected||users[0]?.id||'';
  const current=query.data?.access.find(access=>access.user_id===userId);
  useEffect(()=>{setDraft(current?{access_level:current.access_level??null,can_session:current.can_session,
    can_terminal:current.can_terminal,session_clients:current.session_clients}:empty());},[query.data,userId]);
  async function change(action:()=>Promise<unknown>){if(busy)return;setBusy(true);setError('');setNotice('');try{
    await action();
    setNotice('项目权限已更新');
    void query.refetch();
    void client.invalidateQueries({queryKey:['projects']});
    void client.invalidateQueries({queryKey:['project-sessions',projectId]});
  }catch(e){setError(e instanceof Error?e.message:'项目授权更新失败');}finally{setBusy(false);}}
  const form = <fieldset className="min-w-0" disabled={readOnly}>
    <p className="mb-3 text-xs" style={{color:'var(--text-secondary)'}}>项目权限是 agent 权限的上限。修改权限会停止该用户正在运行的会话。</p>
    {query.isPending?<p role="status">读取中…</p>:query.isError?<p role="alert">读取项目授权失败，请关闭后重试。</p>:<>
      <div className="flex flex-wrap items-end gap-2 text-xs">
        <label className="min-w-0 flex-1">用户<select aria-label="项目授权用户" value={userId} onChange={e=>setSelected(e.target.value)} className="mt-1 block w-full rounded border p-2" style={{borderColor:'var(--border)',background:'var(--bg-primary)'}}>{users.map(user=><option key={user.id} value={user.id}>{user.display_name||user.username}</option>)}</select></label>
        <label>级别<select aria-label="项目权限级别" value={draft.access_level??''} onChange={e=>setDraft(old=>{const level=e.target.value as SessionAccessLevel|'';return {...old,access_level:level||null,...(!level||level==='read'?{can_session:false,can_terminal:false,session_clients:[]}:{})};})} className="mt-1 block w-full rounded border p-2" style={{borderColor:'var(--border)',background:'var(--bg-primary)'}}><option value="">无权限</option>{Object.entries(levels).map(([level,label])=><option key={level} value={level}>{label}</option>)}</select></label>
      </div>
      <fieldset disabled={!draft.access_level||draft.access_level==='read'||busy} className="mt-3 flex flex-wrap gap-3 text-xs"><legend>创建能力</legend>
        {query.data?.clients.map(entry=><label key={entry.id} className="flex items-center gap-1"><input type="checkbox" checked={draft.session_clients.includes(entry.id)} onChange={e=>setDraft(old=>{const clients=e.target.checked?[...old.session_clients,entry.id]:old.session_clients.filter(id=>id!==entry.id);return {...old,session_clients:clients,can_session:clients.length>0};})}/>{entry.label}</label>)}
        <label className="flex items-center gap-1">Terminal<StatusToggle aria-label="Terminal" checked={draft.can_terminal} onChange={e=>setDraft(old=>({...old,can_terminal:e.target.checked}))}/></label>
      </fieldset>
      <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
        <button type="button" disabled={!userId||busy} onClick={()=>void change(()=>api.projects.setAccess(projectId,userId,draft))} className="rounded border px-3 py-2 disabled:opacity-40" style={{borderColor:'var(--border)'}}>保存授权</button>
        {current&&<button type="button" disabled={busy} onClick={()=>void change(()=>api.projects.removeAccess(projectId,userId))} className="rounded border px-3 py-2 disabled:opacity-40" style={{borderColor:'var(--border)'}}>撤销授权</button>}
        {current&&<span title={`授权者：${current.granted_by||'未知'} · 更新：${formatDisplayTimestamp(current.updated_at)}`}>当前：{current.access_level?levels[current.access_level]:'无'}</span>}
      </div>
    </>}
    {notice&&<p role="status" className="mt-3 text-xs">{notice}</p>}{error&&<p role="alert" className="mt-3 text-xs" style={{color:'var(--error)'}}>{error}</p>}
  </fieldset>;
  return onClose ? <Dialog title={`项目授权 · ${name}`} onClose={onClose} busy={busy}>{form}</Dialog> : form;
}
