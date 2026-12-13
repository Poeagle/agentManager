import {useState} from 'react';
import {useQuery,useQueryClient} from '@tanstack/react-query';
import {Check,Plus,Send} from 'lucide-react';
import {api,type Session} from '../lib/api';
import {automaticConversationContext} from '../lib/conversation-context';
import {Dialog} from './Dialog';

export function SharedHistoryReview({id,recipient,initial='',confirmLabel='确认正文',onClose,onConfirm}:{
  id:string;recipient:string;initial?:string;confirmLabel?:string;onClose:()=>void;onConfirm:(history:string)=>void;
}) {
  const [text,setText]=useState(initial);
  const history=useQuery({queryKey:['share-review',id],gcTime:0,retry:false,
    queryFn:({signal})=>api.agent.conversation(id,{limit:'40',include_runtime:'false'},signal)});
  const messages=history.data?.messages.filter(item=>item.text.trim() && !item.streaming && !item.presentation &&
    (item.role==='user' ? !automaticConversationContext(item.text) : item.role==='assistant' && item.phase==='final')) ?? [];
  return <Dialog title="确认分享内容" size="lg" onClose={onClose}>
    <div className="grid min-w-0 gap-2 text-xs">
      <p>分享给 <strong>{recipient}</strong> · 仅下方正文可见，附件、个人记忆与 Skill 除外。可操作用户在独立对话中继续。</p>
      {history.isPending ? <p role="status">正在读取最近的消息…</p> : history.isError ?
        <p role="alert">读取历史失败，可手动填写正文。 <button onClick={()=>void history.refetch()}>重试</button></p> :
        messages.length>0 && <div className="max-h-[28dvh] overflow-y-auto divide-y divide-[var(--border)]">
          {messages.map(item=>{
            const line=`${item.role==='user'?'用户':'agent'} · ${item.text}`;
            const next=text?`${text}\n\n${line}`:line;
            return <button key={item.id} type="button" title="添加到分享正文" disabled={next.length>32000}
              className="flex w-full items-center gap-2 py-2 text-left hover:bg-[var(--bg-secondary)] disabled:opacity-50" onClick={()=>setText(next)}>
              <Plus size={14} className="shrink-0"/><span className="truncate">{line}</span>
            </button>;
          })}
        </div>}
      <textarea aria-label="分享正文" placeholder="选择历史消息或填写分享正文" maxLength={32000} rows={7} value={text}
        className="w-full rounded border border-[var(--border)] bg-transparent p-2 leading-relaxed" onChange={event=>setText(event.target.value)}/>
      <footer className="flex items-center justify-end gap-3">
        <span className="mr-auto text-[var(--text-muted)]">{text.length} / 32000</span>
        <button type="button" onClick={onClose}>取消</button>
        <button type="button" disabled={!text.trim()} onClick={()=>onConfirm(text)} className="flex items-center gap-1 rounded bg-[var(--accent)] px-3 py-2 text-white disabled:opacity-50"><Check size={14}/>{confirmLabel}</button>
      </footer>
    </div>
  </Dialog>;
}

export function SharedHistoryPane({session}:{session:Session}) {
  const client=useQueryClient();
  const detail=useQuery({queryKey:['shared-history',session.id],queryFn:()=>api.sessions.get(session.id),retry:false,gcTime:0});
  const [text,setText]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  async function start() {
    if(busy||!text.trim())return;
    setBusy(true);
    setError('');
    try {await api.sessions.startShared(session.id,text);}
    catch(e){setError(e instanceof Error?e.message:'启动失败');}
    finally {
      await Promise.all([client.invalidateQueries({queryKey:['sessions']}),client.invalidateQueries({queryKey:['project-sessions',session.project_id]})]);
      setBusy(false);
    }
  }
  if(detail.isError)return <p role="alert" className="p-3 text-sm">{detail.error.message} <button onClick={()=>void detail.refetch()}>重试</button></p>;
  if(!detail.data)return <p role="status" className="p-3 text-sm">读取分享正文…</p>;
  const writable=session.my_access_level==='write' || session.my_access_level==='delete';
  return <section className="flex h-full min-h-0 flex-col gap-3 p-4 text-sm" aria-label="共享对话">
    <h3 className="text-xs text-[var(--text-secondary)]">{writable?'分享正文 · 独立对话':'分享正文 · 只读'}</h3>
    <div className="flex-1 overflow-auto whitespace-pre-wrap break-words">{detail.data.session.shared_history}</div>
    {error&&<p role="alert">{error}</p>}
    {writable && <form className="flex items-end gap-2" onSubmit={event=>{event.preventDefault();void start();}}>
      <textarea aria-label="首条消息" placeholder="基于分享正文继续对话" rows={3} maxLength={32000} disabled={busy} value={text}
        onChange={event=>setText(event.target.value)} className="min-w-0 flex-1 rounded border border-[var(--border)] bg-transparent p-2"/>
      <button disabled={busy||!text.trim()} className="flex items-center gap-1 rounded bg-[var(--accent)] px-3 py-2 text-white disabled:opacity-50"><Send size={14}/>{busy?'启动中…':'发送'}</button>
    </form>}
  </section>;
}
