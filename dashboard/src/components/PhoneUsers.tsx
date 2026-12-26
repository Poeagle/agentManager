import {useState,type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {Check, ChevronDown, Users} from 'lucide-react';
import {api, ApiError, type AuthUser} from '../lib/api';
import {reloadAfterLogin} from '../lib/browser-login';
import {confirmDiscardAllEditors} from '../lib/unsaved-files';

export function PhoneUsers({current,toolbar}:{
  current:AuthUser;
  toolbar:(multiple:boolean)=>ReactNode;
}) {
  const saved=useQuery({
    queryKey:['browser-accounts',current.id],
    queryFn:({signal})=>api.auth.accounts(signal),retry:false,gcTime:0,
  });
  const [open,setOpen]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  async function change(action:'add'|'switch'|'logout',id:string,password?:string) {
    if(busy || (action!=='logout' && !confirmDiscardAllEditors()))return;
    setBusy(true);
    setError('');
    try {
      if(action==='add'){
        await api.auth.login({username:id,password:password!,keep_user_id:current.id});
      }else{
        await api.auth.savedAccount(action,id);
      }
      if(action!=='logout')return reloadAfterLogin();
      await saved.refetch();
    } catch(err) {
      setError(err instanceof ApiError && err.status===401?'用户名或密码不正确':
        err instanceof ApiError && err.status===429?'尝试过于频繁，请稍后再试':
        err instanceof Error?err.message:'操作失败，请稍后重试');
      await saved.refetch();
    }
    setBusy(false);
  }
  return <>{toolbar(!!saved.data?.accounts.length)}
  <section className="phone-switch">
    <button type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>
      <Users size={18}/>切换用户<ChevronDown size={16}/>
    </button>
    {open && <>
      <div className="phone-switch-row"><span>{current.username}</span><Check size={16} aria-label="当前用户"/></div>
      {saved.isPending && <p role="status">正在读取…</p>}
      {saved.isError && <button type="button" onClick={()=>void saved.refetch()}>读取失败，点此重试</button>}
      {saved.data?.accounts.map(user=><div className="phone-switch-row" key={user.id}>
        <button className="phone-user-select" type="button" disabled={busy} aria-label={'切换到 '+user.username}
          onClick={()=>void change('switch',user.id)}>
          {user.display_name && user.display_name!==user.username ? user.display_name+' @'+user.username : user.username}
        </button>
        <button type="button" disabled={busy} aria-label={'退出 '+user.username}
          onClick={()=>void change('logout',user.id)}>退出</button>
      </div>)}
      <form className="phone-user-add" onSubmit={event=>{
        event.preventDefault();
        const form=new FormData(event.currentTarget);
        void change('add',String(form.get('username')).trim(),String(form.get('password')));
      }}>
        <input name="username" aria-label="用户名" placeholder="用户名" autoCapitalize="none" autoCorrect="off" autoComplete="username" required maxLength={64}/>
        <input name="password" aria-label="密码" placeholder="密码" type="password" autoComplete="current-password" required maxLength={256}/>
        <button type="submit" disabled={busy}>添加用户</button>
      </form>
      {busy && <span role="status">处理中…</span>}
      {error && <p role="alert">{error}</p>}
    </>}
  </section></>;
}
