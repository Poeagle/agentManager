import {useRef,useState} from 'react';
import {Power,Trash2} from 'lucide-react';
import {Dialog} from './Dialog';
import {ApiError} from '../lib/api';

interface CloseTabModalProps {
  label:string;type:'session'|'terminal'|'agent'|'project';sessionCount?:number;
  onStop:()=>Promise<void>;onDelete?:()=>Promise<void>;onCancel:()=>void;
  scheduledTasksEnabled?: boolean;
  onOpenScheduledTasks?: () => void;
}
export function CloseTabModal({label,type,sessionCount,onStop,onDelete,onCancel,scheduledTasksEnabled,onOpenScheduledTasks}:CloseTabModalProps) {
  const cancel=useRef<HTMLButtonElement>(null),lock=useRef(false);
  const [busy,setBusy]=useState<'stop'|'delete'|null>(null),[error,setError]=useState<unknown>();
  const blocked = scheduledTasksEnabled || (error instanceof ApiError && error.code === 'scheduled_tasks_enabled');
  async function act(action:'stop'|'delete') {
    if (lock.current || blocked) return;
    lock.current=true;setBusy(action);setError(undefined);
    try {await (action==='delete'?onDelete!():onStop());}
    catch(failure){setError(failure ?? new Error('操作失败，请重试'));}
    finally{lock.current=false;setBusy(null);}
  }
  return <Dialog title={`关闭“${label}”`} onClose={onCancel} busy={!!busy} initialFocus={cancel}>
    <p className="text-sm leading-relaxed">{type==='project'?`此项目有 ${sessionCount??0} 个会话正在运行。停止并关闭会结束这些会话的运行，保留会话历史。`:'停止并关闭：结束当前运行，保留会话记录，之后可查看或恢复。'}</p>
    {onDelete&&<p className="mt-2 text-sm leading-relaxed" style={{color:'var(--text-secondary)'}}>删除会话：停止后关闭标签页，后台永久删除平台记录、保存的输出和 Agent 原始对话文件。失败可在项目会话记录中重试。</p>}
    {(blocked || error !== undefined) && <p role="alert" className="mt-3 text-sm" style={{color:'var(--error)'}}>
      {blocked ? '此标签页有已启用的定时任务，请先停用所有关联任务，再关闭或删除标签页。'
        : error instanceof Error ? error.message : '操作失败，请重试'}
    </p>}
    <footer className="mt-5 flex flex-wrap justify-end gap-2 text-xs">
      <button ref={cancel} type="button" disabled={!!busy} onClick={onCancel} className="rounded-md border px-3 py-2 disabled:opacity-50" style={{borderColor:'var(--border)'}}>取消</button>
      {blocked && onOpenScheduledTasks && <button type="button" disabled={!!busy} onClick={onOpenScheduledTasks} className="rounded-md px-3 py-2 text-[var(--accent)]">前往定时任务</button>}
      <button type="button" disabled={!!busy || blocked} onClick={()=>void act('stop')} className="flex items-center gap-1.5 rounded-md border px-3 py-2 disabled:opacity-50" style={{borderColor:'var(--border)',background:'var(--bg-secondary)'}}><Power size={13}/>{busy==='stop'?'正在停止…':'停止并关闭'}</button>
      {onDelete&&<button type="button" disabled={!!busy || blocked} onClick={()=>void act('delete')} className="flex items-center gap-1.5 rounded-md px-3 py-2 text-white disabled:opacity-50" style={{background:'var(--error,#ef4444)'}}><Trash2 size={13}/>{busy==='delete'?'正在提交…':'删除会话'}</button>}
    </footer>
  </Dialog>;
}
