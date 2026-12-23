import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Moon, RotateCcw } from 'lucide-react';
import type { DreamCommand, DreamProposal, DreamRun, DreamSettings } from '../../../server/src/shared/knowledge-dreams';
import { knowledgeApi, type KnowledgeScope } from '../lib/shared-knowledge';

const labels = { simplify:'精简', merge:'合并', split:'拆分', skill:'升级 Skill', archive:'归档', review:'核对冲突' };
const modes = { suggest:'仅建议', smart:'智能整理', auto:'自动整理' };
const triggers = { manual:'手动整理', daily:'每日整理', changes:'变更触发' };
const status = { pending:'待确认', dismissed:'已保留', applied:'已应用', undone:'已撤销' };
const field = 'min-w-0 rounded border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 disabled:opacity-50';
const button = field + ' hover:bg-[var(--bg-tertiary)] whitespace-nowrap';
const primary = 'rounded bg-[var(--accent)] px-3 py-1.5 text-white disabled:opacity-50 whitespace-nowrap';
const muted = 'text-[var(--text-secondary)]';
type Send = (command:DreamCommand)=>void;

function Settings({value,save,busy}: {value:DreamSettings;save:Send;busy:boolean}) {
  const [draft,set] = useState(value);
  const changed = JSON.stringify(draft)!==JSON.stringify(value);
  return <form className="space-y-2" onSubmit={e=>{e.preventDefault();save({action:'settings',settings:draft});}}>
    <fieldset disabled={busy} className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
      <label className="flex items-center gap-1.5"><input type="checkbox" checked={draft.enabled}
        onChange={e=>set({...draft,enabled:e.target.checked})}/>每天自动整理</label>
      <input className={field} type="time" required aria-label="每日整理时间" value={draft.time}
        onChange={e=>set({...draft,time:e.target.value})}/>
      <select className={field} aria-label="整理模式" value={draft.mode}
        onChange={e=>set({...draft,mode:e.target.value as DreamSettings['mode']})}>
        {Object.entries(modes).map(([v,name])=><option key={v} value={v}>{name}</option>)}
      </select>
      <label className="flex items-center gap-1.5"><input type="checkbox" checked={draft.onChanges}
        onChange={e=>set({...draft,onChanges:e.target.checked})}/>变更时提前整理</label>
      <label className="flex items-center gap-1.5"><input type="checkbox" checked={draft.ai}
        onChange={e=>set({...draft,ai:e.target.checked})}/>平台 AI 辅助</label>
      <button className={button+' text-[var(--accent)]'} disabled={!changed || busy}>保存设置</button>
    </fieldset>
    <div className={muted+' leading-relaxed'}>
      <p>{draft.mode==='suggest' ? '仅生成建议，逐项确认后生效。' : draft.mode==='smart' ?
        '自动合并用途与正文完全一致的记忆，精简全文重复的段落。其他建议逐项确认。' :
        '在智能整理基础上，自动去除混合正文中的重复段落与多余空行。冲突、拆分、Skill 和归档仍需确认。'}</p>
      {draft.onChanges && <p>开启自动整理后，累计 10 条变化、首次达到 40 条或新增及更新的正文超过 1,000 字时提前检查。</p>}
      {draft.ai && <p>将本范围内符合条件的记忆和 Skill 正文发给已配置的平台 AI。模型只提供建议。</p>}
      {changed && <p role="status">尚未保存，立即整理仍使用已保存设置。</p>}
    </div>
  </form>;
}

function Proposal({p,index,run,send,busy}: {p:DreamProposal;index:number;run:string;send:Send;busy:boolean}) {
  const [retain,setRetain] = useState('');
  const [verification,verify] = useState('');
  const [content,edit] = useState(p.after[0]?.content ?? '');
  const pending = p.status==='pending';
  const needsProof = ['skill','archive'].includes(p.action);
  const editable = pending && !['split','archive'].includes(p.action);
  const documents = (docs:DreamProposal['before']) => docs.map(doc=><div key={doc.kind+doc.id}>
    <p className="mb-1 font-medium">{doc.title} <span className={muted}>{doc.kind==='skill'?'Skill':'记忆'} · {doc.id}</span></p>
    <pre className="whitespace-pre-wrap font-sans leading-relaxed">{doc.content}</pre>
  </div>);
  return <details className="border-t border-[var(--border)] [overflow-wrap:anywhere]">
    <summary className="group flex cursor-pointer list-none items-center gap-2 py-3">
      <ChevronRight className="shrink-0 group-open:rotate-90" size={13}/>
      <span className="w-16 shrink-0 font-medium">{labels[p.action]}</span>
      <span className="min-w-0 flex-1">{[...new Set(p.before.map(d=>d.title))].join('、')}</span>
      <span className={pending ? 'text-[var(--accent)]' : muted}>{pending && needsProof ? '待复验' : status[p.status]}</span>
    </summary>
    <div className="space-y-3 pb-4">
      <p>{p.reason}</p>
      <div className="grid gap-2 md:grid-cols-2">
        <div className="min-w-0 space-y-2 rounded bg-[var(--bg-secondary)] p-3"><p className={muted}>整理前</p>{documents(p.before)}</div>
        <div className="min-w-0 space-y-2 rounded bg-[var(--bg-secondary)] p-3">
          <p className={muted}>{pending?'建议内容':'整理方案'}{needsProof && !retain && !p.after.some(d=>d.kind==='memory') && ' · 复验通过后归档来源记忆'}</p>
          {editable ? <>
            <p>{p.after[0]?.title ?? p.before[0].title}</p>
            <textarea className={field+' w-full leading-relaxed'} aria-label="建议正文" rows={8} value={content}
              placeholder="核实规则后填写合并正文，也可保留原文" onChange={e=>edit(e.target.value)}/>
          </> : documents(p.after)}
        </div>
      </div>
      {p.verification && <p>复验依据 · {p.verification}</p>}
      {pending && p.action==='skill' && <label className="block">保留为记忆的独立约定（选填，留空将归档原记忆）
        <textarea className={field+' mt-1 w-full'} value={retain} onChange={e=>setRetain(e.target.value)} maxLength={2400}/>
      </label>}
      {pending && needsProof && <label className="block">确认代表性任务通过、原文完整覆盖、原读者均可访问
        <input className={field+' mt-1 w-full'} placeholder="填写复验任务与结果" value={verification} maxLength={300}
          onChange={e=>verify(e.target.value)}/></label>}
      <div className="flex flex-wrap gap-2">
        {pending && <>
          <button className={primary} disabled={busy || (needsProof && !verification.trim()) || (editable && !content.trim())}
            onClick={()=>send({action:'apply',index,run,...(needsProof && {verification}),...(retain.trim() && {retain}),...(editable && {content})})}>
            {needsProof?(retain.trim()?'发布并保留约定':'确认复验并归档来源'):p.action==='review'?'确认合并':'应用建议'}</button>
          <button className={button} disabled={busy} onClick={()=>send({action:'dismiss',index,run})}>保留原文</button>
        </>}
        {p.status==='applied' && <button className={button} disabled={busy} onClick={()=>send({action:'undo',run,index})}>撤销此项</button>}
      </div>
    </div>
  </details>;
}

export function KnowledgeDreams({scope,projectId,userId}:{scope:KnowledgeScope;projectId:string;userId?:string}) {
  const client = useQueryClient();
  const key = ['shared-knowledge',projectId,scope,userId,'dreams'];
  const query = useQuery({queryKey:key,queryFn:({signal})=>knowledgeApi.dreams(scope,projectId,signal),retry:false,gcTime:0});
  const data = query.data;
  const mutation = useMutation({
    mutationFn:(cmd:DreamCommand)=>knowledgeApi.changeDream(scope,projectId,data!.version,cmd),
    onSuccess:result=>{
      client.setQueryData(key,result);
      void client.invalidateQueries({queryKey:['shared-knowledge',projectId,scope]});
    },
  });
  if (query.error) return <p role="alert">{query.error.message}</p>;
  if (!data) return <p role="status">正在读取梦境…</p>;
  const time = (v:string)=>new Date(v).toLocaleString('zh-CN',{timeZone:data.timezone,hour12:false,month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
  const busy = mutation.isPending;
  const send = mutation.mutate;
  return <div className="mx-auto max-w-5xl space-y-3 text-xs">
    <section className="space-y-3 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold"><Moon size={16}/>梦境</h3>
        <span className={'flex-1 '+muted}>{data.next?'下次 '+time(data.next):'自动整理已关闭'} · {data.timezone}</span>
        <button className={primary} disabled={busy} onClick={()=>send({action:'run'})}>
          {busy && mutation.variables.action==='run'?'整理中…':'立即整理'}</button>
      </div>
      <Settings key={JSON.stringify(data.settings)} value={data.settings} save={send} busy={busy}/>
    </section>
    {mutation.error && <p className="sticky top-0 bg-[var(--bg-primary)] p-2 text-[var(--error)]" role="alert">{mutation.error.message} 请刷新核对结果。</p>}
    {mutation.isSuccess && <p role="status">{mutation.variables.action==='settings'?'设置已保存':'梦境记录已更新'}</p>}
    <div className={'flex flex-wrap justify-between gap-1 '+muted}>
      <span>整理记录 · 最多保留最近 20 次{data.checked && ' · 上次检查 '+time(data.checked)}</span>
      <span>跳过个人偏好和按人授权的条目</span>
    </div>
    {!data.runs.length && <p className={'py-10 text-center '+muted}>暂无整理记录。可立即检查当前范围的记忆与 Skill。</p>}
    {data.runs.map((run,i)=><Run key={run.id} run={run} first={!i} time={time(run.at)} send={send} busy={busy}/>)}
  </div>;
}

function Run({run,first,time,send,busy}:{run:DreamRun;first:boolean;time:string;send:Send;busy:boolean}) {
  const [open,setOpen] = useState(first);
  const applied = run.proposals.filter(p=>p.status==='applied');
  const delta = applied.reduce((sum,p)=>sum+p.after.filter(d=>d.kind==='memory').length-p.before.filter(d=>d.kind==='memory').length,0);
  return <section className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 sm:px-4">
    <div className="flex flex-wrap items-center gap-2 py-3">
      <button aria-expanded={open} className="flex flex-1 flex-wrap items-center gap-2 text-left" onClick={()=>setOpen(!open)}>
        <ChevronRight size={14} className={open?'rotate-90':''}/>
        <span className="font-semibold">{time} · {triggers[run.trigger]}</span>
        <span className={muted}>{modes[run.mode]} · 记忆 {run.count} → {run.count+delta} · Skill {applied.filter(p=>p.action==='skill').length} · 应用 {applied.length} · 待处理 {run.proposals.filter(p=>p.status==='pending').length}</span>
      </button>
      {!!applied.length && <button disabled={busy} className={button+' inline-flex items-center gap-1'}
        onClick={()=>send({action:'undo',run:run.id})}><RotateCcw size={12}/>撤销本次整理</button>}
    </div>
    {open && <>
      {run.warning && <p className="pb-3 text-[var(--error)]">{run.warning}</p>}
      {!run.proposals.length && <p className={'pb-3 '+muted}>未发现需要处理的条目。</p>}
      {run.proposals.map((p,index)=><Proposal key={index+p.status} p={p} index={index} run={run.id} send={send} busy={busy}/>)}
    </>}
  </section>;
}
