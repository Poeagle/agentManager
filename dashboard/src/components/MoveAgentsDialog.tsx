import {useNotices,effectiveTargets} from './NoticeSettings';
import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { api, ApiError, type Project, type Session } from '../lib/api';
import { TableActionButton } from './table/TableActions';
import { Dialog } from './Dialog';
import './ProjectOpenDialog.css';

export type AgentMove = {
  source: string;
  target?: string;
  items: {id:string; label:string; native:string | null}[];
};

export function MoveAgentsDialog({move,projects,onClose,onFinish,onNotices}:{
  onNotices?:()=>void;
  move:AgentMove;
  projects:Project[];
  onClose:()=>void;
  onFinish:(last:Session|undefined,target:string)=>Promise<void>;
}) {
  const settings=useNotices();
  const [action,setAction]=useState(move.target||move.items.length===1||!onNotices?'move':'choose');
  const [target,setTarget] = useState(move.target ?? '');
  const [progress,setProgress] = useState<number>();
  const [report,setReport] = useState<{count:number;messages:string[]}>();
  const choices = projects.filter(project=>project.id!==move.source && project.tool_access!==null &&
    project.tool_access?.access_level!=='read' && project.tool_access?.can_session!==false);
  const destination = choices.find(project=>project.id===target);
  const busy = progress!==undefined;
  const total = move.items.length;
  async function submit() {
    if (busy || !destination) return;
    const messages:string[] = [];
    let count=0, last:Session|undefined;
    for (const [index,item] of move.items.entries()) {
      setProgress(index+1);
      if (!item.native) {
        messages.push(item.label+' · 请先连接原生会话');
        continue;
      }
      try {
        const result=await api.sessions.moveProject(item.id,move.source,target,item.native);
        last=result.session;
        count++;
        if (result.warning) messages.push(item.label+' · '+result.warning);
      } catch (error) {
        const known=error instanceof ApiError && error.status<500;
        messages.push(item.label+' · '+(known?error.message:'结果待确认，请刷新并核对归属后再操作'));
      }
    }
    await onFinish(last,target);
    setProgress(undefined);
    if (!messages.length) onClose();
    else setReport({count,messages});
  }
  if(action==='choose')return <Dialog title={'已选择 '+total+' 个 agent'} width={312} onClose={onClose}>
    <div className="grid gap-1 text-sm">
      <button className="rounded p-2 text-left hover:bg-[var(--bg-secondary)]" type="button" onClick={()=>setAction('move')}>移动到项目</button>
      <button className="rounded p-2 text-left hover:bg-[var(--bg-secondary)]" type="button" onClick={onNotices}>批量设置通知</button>
    </div>
  </Dialog>;
  return <Dialog title={`移动到项目 · ${total} 个 agent`} busy={busy} onClose={onClose} width={440}>
    <form className="project-open-form space-y-3" onSubmit={event=>{event.preventDefault();if(!report)void submit();}}>
      {report ? <>
        <p role="status">已移动 {report.count} / {total} 个 agent</p>
        <ul role="alert" className="max-h-56 overflow-auto text-xs break-words">
          {report.messages.map((message,index)=><li key={index}>{message}</li>)}
        </ul>
      </> : <>
        <p className="max-h-28 overflow-auto text-sm break-words">{projects.find(p=>p.id===move.source)?.name} · {move.items.map(item=>item.label).join('、')}</p>
        <div className="project-open-mode">
          <label htmlFor="agent-move-target">目标项目</label>
          <div className="project-open-select-wrap">
            <select id="agent-move-target" value={target} disabled={busy} onChange={event=>setTarget(event.target.value)}>
              <option value="">{choices.length?'请选择项目':'暂无可用项目'}</option>
              {choices.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
            <ChevronDown size={15} aria-hidden="true"/>
          </div>
        </div>
        {destination && <p className="text-xs break-all">{destination.path}</p>}
        <p className="text-xs leading-5" style={{color:'var(--text-secondary)'}}>
          保留对话历史、附件和产物，简要压缩后在目标目录继续，使用目标项目的记忆和 Skills。原项目文件留在原处。
          继承项目的 agent 将改用目标项目渠道，独立设置仅保留有效授权。
          {destination&&<span className="block">目标项目默认通知 · {settings.data?effectiveTargets(settings.data,target).map(t=>t.name).join('、')||'未设置':'待核对'}</span>}
          {total>1 && '逐个移动，跳过无法移动的 agent。'}
        </p>
      </>}
      <footer className="project-open-footer">
        <TableActionButton disabled={busy} onClick={onClose}>{report?'关闭':'取消'}</TableActionButton>
        {!report && <TableActionButton type="submit" disabled={!destination || busy}
          style={{background:'var(--accent)',borderColor:'var(--accent)',color:'#fff'}}>
          {busy?`正在移动 ${progress} / ${total}`:'确认移动'}
        </TableActionButton>}
      </footer>
    </form>
  </Dialog>;
}
