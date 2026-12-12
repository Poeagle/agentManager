import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {api,type SessionAccessLevel} from '../lib/api';
import {Dialog} from './Dialog';

const labels:Record<SessionAccessLevel,string>={read:'只读',write:'可操作',delete:'可删除'};

export function TabAccessDialog({sessionId,label,onClose,readOnly}:{sessionId:string;label:string;onClose?:()=>void;readOnly?:boolean}){
  const query=useQuery({queryKey:['session-access',sessionId],queryFn:()=>api.sessions.access(sessionId),retry:false});
  const [selected,setSelected]=useState(''),[level,setLevel]=useState<SessionAccessLevel>('read');
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const userId=selected||query.data?.users[0]?.id||'';
  async function change(action:()=>Promise<unknown>){if(busy)return;setBusy(true);setError('');setNotice('');try{await action();setNotice('授权已更新');void query.refetch();}catch(e){setError(e instanceof Error?e.message:'授权更新失败');}finally{setBusy(false);}}
  const form = <fieldset className="min-w-0" disabled={readOnly}>
    <p className="mb-3 text-xs" style={{color:'var(--text-secondary)'}}>接收者需已有项目访问权限。项目权限会限制 agent 最终权限。</p>
    {query.isPending?<p role="status" className="text-sm">读取中…</p>:query.isError?<p role="alert" className="text-sm">无法读取 agent 授权，请关闭后重试。</p>:<>
      <div className="flex flex-wrap items-end gap-2 text-xs">
        <label className="min-w-0 flex-1">用户<select aria-label="授权用户" value={userId} onChange={e=>setSelected(e.target.value)} className="mt-1 block w-full rounded border p-2" style={{borderColor:'var(--border)',background:'var(--bg-primary)'}}>{query.data?.users.map(user=><option key={user.id} value={user.id}>{user.display_name||user.username}</option>)}</select></label>
        <label>权限<select aria-label="agent 权限级别" value={level} onChange={e=>setLevel(e.target.value as SessionAccessLevel)} className="mt-1 block w-full rounded border p-2" style={{borderColor:'var(--border)',background:'var(--bg-primary)'}}>{Object.entries(labels).map(([value,text])=><option key={value} value={value}>{text}</option>)}</select></label>
        <button type="button" disabled={!userId||busy} onClick={()=>void change(()=>api.sessions.setAccess(sessionId,userId,level))} className="rounded border px-3 py-2 disabled:opacity-40" style={{borderColor:'var(--border)'}}>保存授权</button>
      </div>
      <div className="mt-4 space-y-2" aria-label="已授权用户">
        {query.data?.grants.length?query.data.grants.map(grant=><div key={grant.user_id} className="flex flex-wrap items-center gap-2 text-xs"><span className="min-w-0 flex-1 truncate">{grant.display_name||grant.username}</span><span title={`授权者：${grant.granted_by||'未知'} · 更新：${grant.updated_at}`}>授予：{labels[grant.level]} · 有效：{grant.effective_level?labels[grant.effective_level]:'无'}</span><button type="button" disabled={busy} onClick={()=>void change(()=>api.sessions.removeAccess(sessionId,grant.user_id))} className="rounded border px-2 py-1 disabled:opacity-40" style={{borderColor:'var(--border)'}}>撤销</button></div>):<p className="text-xs" style={{color:'var(--text-secondary)'}}>尚未单独授权</p>}
      </div>
    </>}
    {notice&&<p role="status" className="mt-3 text-xs">{notice}</p>}{error&&<p role="alert" className="mt-3 text-xs" style={{color:'var(--error)'}}>{error}</p>}
  </fieldset>;
  return onClose ? <Dialog title={`agent 授权 · ${label}`} onClose={onClose} busy={busy}>{form}</Dialog> : form;
}
