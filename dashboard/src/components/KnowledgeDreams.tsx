import {formatDisplayTimestamp} from '../lib/display-clock';
import { useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Moon, RotateCcw } from 'lucide-react';
import type { DreamCommand, DreamProposal, DreamRun, DreamSettings, DreamSummary, DreamTopic } from '../../../server/src/shared/knowledge-dreams';
import { knowledgeApi, type KnowledgeScope } from '../lib/shared-knowledge';

import { DataTable } from './table/DataTable';
import { useTableModel, type TableColumn } from './table/use-table-model';

const labels = { simplify:'精简', merge:'合并', split:'拆分', skill:'升级 Skill', archive:'归档', review:'分歧与遗漏' };
const modes = { suggest:'仅预览', smart:'智能整理', auto:'自动整理' };
const triggers = { manual:'手动整理', daily:'每日整理', changes:'变更触发' };
const status = { preview:'预览', applied:'已应用', undone:'已撤销', retained:'保留来源' };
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
        onChange={e=>set({...draft,ai:e.target.checked})}/>AI 按主题整理</label>
      <button className={button+' text-[var(--accent)]'} disabled={!changed || busy}>保存设置</button>
    </fieldset>
    <div className={muted+' leading-relaxed'}>
      <p>{draft.mode==='suggest' ? '仅预览整理效果，不修改记忆或 Skill。' : draft.ai ?
        '由 AI 按主题合并互补内容、归档过时记录，保留重要条件和例外。' : draft.mode==='smart' ?
        '合并用途一致、原文已覆盖的记忆，清除相邻重复段落。' :
        '自动合并同用途、内容重复的记忆，并清理正文中的重复段落和多余空行。'}有冲突或依据不足时保留原文。</p>
      <p>普通工作步骤保留为记忆。只有多个任务验证过、复用收益明确的完整流程才升级为 Skill。</p>
      {draft.onChanges && <p>开启自动整理后，累计 10 条变化、首次达到 40 条或新增及更新的正文超过 1,000 字时提前检查。</p>}
      {draft.ai && <p>优先使用平台辅助模型，未启用时使用已授权账号的默认模型。</p>}
      {changed && <p role="status">尚未保存，立即整理仍使用已保存设置。</p>}
    </div>
  </form>;
}

function Proposal({p,index,run,send,busy}: {p:DreamProposal;index:number;run:string;send:Send;busy:boolean}) {
  const documents = (docs:DreamProposal['before']) => docs.map(doc=><div key={doc.kind+doc.id}>
    <p className="mb-1 font-medium">{doc.title} <span className={muted}>{doc.kind==='skill'?'Skill':'记忆'} · {doc.id}</span></p>
    <p className={muted}>{doc.description}</p>
    <pre className="whitespace-pre-wrap font-sans leading-relaxed">{doc.content}</pre>
  </div>);
  return <details className="border-t border-[var(--border)] [overflow-wrap:anywhere]">
    <summary className="group flex cursor-pointer list-none items-center gap-2 py-3">
      <ChevronRight className="shrink-0 group-open:rotate-90" size={13}/>
      <span className="shrink-0 font-medium">{labels[p.action]}</span>
      <span className="min-w-0 flex-1">{[...new Set(p.before.map(d=>d.title))].join('、')}</span>
      <span className={muted}>{status[p.status]}</span>
    </summary>
    <div className="space-y-3 pb-4">
      <p>{p.reason}</p>
      {p.verification && <p className={muted}>复核依据 · {p.verification}</p>}
      <div className="grid gap-2 md:grid-cols-2">
        {p.status==='retained' ? p.before.map(d=><div key={d.id}>{documents([d])}</div>) : <>
        <div className="min-w-0 space-y-2 rounded bg-[var(--bg-secondary)] p-3"><p className={muted}>整理前</p>{documents(p.before)}</div>
        <div className="min-w-0 space-y-2 rounded bg-[var(--bg-secondary)] p-3">
          <p className={muted}>{p.status==='preview'?'预览结果':'整理后'}</p>
          {p.action==='archive' && !p.after.length ? '归档该条记忆，可从整理记录撤销。' : documents(p.after)}
        </div></>}
      </div>
      <div className="flex flex-wrap gap-2">
        {p.status==='applied' && <button className={button} disabled={busy} onClick={()=>send({action:'undo',run,index})}>撤销此项</button>}
      </div>
    </div>
  </details>;
}

function DreamDetails({scope,projectId,userId}:{scope:KnowledgeScope;projectId:string;userId?:string}) {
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
  const inventory = data.inventory;
  const quiet = data.runs.filter(r=>r.trigger==='daily' && !r.proposals.length && !r.warning);
  const older = quiet.slice(1);
  const busy = mutation.isPending;
  const send = mutation.mutate;
  return <div className="w-full min-w-0 space-y-3 text-xs">
    <section className="space-y-3 rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] p-3 sm:p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold"><Moon size={16}/>梦境</h3>
        <span className={'flex-1 '+muted}>{inventory?.memories===0 && data.next ? '暂无可整理记忆，新增记忆后按计划检查' : data.next?'下次（北京时间）'+time(data.next):'自动整理已关闭'} · 配置时区 {data.timezone}</span>
        <button className={primary} disabled={busy} onClick={()=>send({action:'run'})}>
          {busy && mutation.variables.action==='run'?'整理中…':'立即整理'}</button>
      </div>
      <Settings key={JSON.stringify(data.settings)} value={data.settings} save={send} busy={busy}/>
    </section>
    {mutation.error && <p className="sticky top-0 bg-[var(--bg-primary)] p-2 text-[var(--error)]" role="alert">{mutation.error.message} 请刷新核对结果。</p>}
    {mutation.isSuccess && <p role="status">{mutation.variables.action==='settings'?'设置已保存':'梦境记录已更新'}</p>}
    {inventory && <div className="flex flex-wrap gap-x-4 gap-y-1">
      <span>可整理记忆 {inventory.memories} 条 · 其中新增或更新 {inventory.pending} 条</span>
      <span>现有 Skill {inventory.skills} 个 · 新增或更新 {inventory.changedSkills} 个</span>
      {data.checked && data.runs[0] && data.checked>data.runs[0].at &&
        <span className={muted}>上次检查没有新增或更新，未生成新记录</span>}
    </div>}
    {!!data.related?.length && <details className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3">
      <summary className="cursor-pointer py-3 font-medium">当前相近主题 · {data.related.length} 对可对照</summary>
      <p className={muted}>按标题关联，最多展示 12 对。标题相近不能证明内容重复，展开可对照适用条件和原文。</p>
      {data.related.map(pair=><TopicPair key={JSON.stringify(pair.map(d=>d.id))} pair={pair}
        scope={scope} projectId={projectId} userId={userId}/>)}
    </details>}
    <div className={'flex flex-wrap justify-between gap-1 '+muted}>
      <span>整理记录 · 最多保留最近 20 次{data.checked && ' · 上次检查 '+time(data.checked)}</span>
      <span>跳过个人偏好和按人授权的条目</span>
    </div>
    {!data.runs.length && <p className={'py-10 text-center '+muted}>暂无整理记录。{inventory?.memories ? '可立即检查当前范围的记忆与 Skill。' : ''}</p>}
    {data.runs.filter(r=>!older.includes(r)).map((run,i)=><Run key={run.id} run={run} first={!i} time={time(run.at)} send={send} busy={busy}/>)}
    {!!older.length && <details className={muted}><summary className="cursor-pointer">更早的无变更检查 · {older.length} 次</summary>
      {older.map(r=><p key={r.id}>{time(r.at)} · 当时共 {r.count} 条记忆 · 无变更</p>)}
    </details>}
  </div>;
}

function Run({run,first,time,send,busy}:{run:DreamRun;first:boolean;time:string;send:Send;busy:boolean}) {
  const [open,setOpen] = useState(first);
  const applied = run.proposals.filter(p=>p.status==='applied');
  const delta = applied.reduce((sum,p)=>sum+p.after.filter(d=>d.kind==='memory').length-p.before.filter(d=>d.kind==='memory').length,0);
  const counts = new Map<string,number>();
  for (const p of applied) counts.set(labels[p.action],(counts.get(labels[p.action]) ?? 0)+1);
  const effects = Array.from(counts,([label,n])=>label+' '+n+(label==='合并'?' 组':' 项'));
  const retained = run.proposals.filter(p=>p.status==='retained').length;
  const previews = run.proposals.filter(p=>p.status==='preview').length;
  if (previews) effects.push('预览 '+previews+' 项');
  if (retained) effects.push('保留来源 '+retained+' 组');
  if (run.proposals.some(p=>p.status==='undone')) effects.push('已撤销');
  const reviewed = run.reviewed===undefined ? '当时共 '+run.count+' 条' :
    (run.incremental?'增量检查 ':'全量检查 ')+run.reviewed+' 条';
  return <section className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-3 sm:px-4">
    <div className="flex flex-wrap items-center gap-2 py-3">
      <button aria-expanded={open} className="flex flex-1 flex-wrap items-center gap-2 text-left" onClick={()=>setOpen(!open)}>
        <ChevronRight size={14} className={open?'rotate-90':''}/>
        <span className="font-semibold">{time} · {triggers[run.trigger]}</span>
        <span className={muted}>{modes[run.mode]} · {reviewed} · 记忆 {run.count} → {run.count+delta} · {effects.join(' · ') || '无变更'}</span>
      </button>
      {!!applied.length && <button disabled={busy} className={button+' inline-flex items-center gap-1'}
        onClick={()=>send({action:'undo',run:run.id})}><RotateCcw size={12}/>撤销本次整理</button>}
    </div>
    {open && <>
      {run.modelSource && <p className={'pb-2 '+muted}>{run.modelSource==='account'?'账号模型':'平台辅助模型'} {run.model}</p>}
      {run.warning && <p className="pb-3 text-[var(--error)]">{run.warning}</p>}
      {!run.proposals.length && <p className={'pb-3 '+muted}>{run.warning?'本次没有应用变更。':run.reviewed===undefined?'旧记录仅保存当时的记忆总数，未记录检查条数。':'本次没有可安全执行的合并、精简或升级。'}{run.validated===0 && !!run.reviewed && '检查范围内没有记忆满足跨任务复验要求。'}未改写或复制原文。</p>}
      {run.proposals.map((p,index)=><Proposal key={index+p.status} p={p} index={index} run={run.id} send={send} busy={busy}/>)}
    </>}
  </section>;
}

const time = (v:string)=>formatDisplayTimestamp(v).slice(5,16);
type ProjectRef = {id:string;name:string};
type Row = ProjectRef & {data?:DreamSummary;result:string;error?:string};

function resultText(data:DreamSummary) {
  const {inventory,latest,checked,settings} = data;
  if (!inventory.memories && !latest?.applied) return '暂无可整理记忆';
  if (latest?.warning) return '检查有提示';
  if (!checked) return settings.enabled ? '待首次检查' : '尚未检查';
  if (!latest) return '已检查';
  if (checked>latest.at) return '无新增或更新';
  if (latest.retained) return (latest.applied?'已应用 '+latest.applied+' 项 · ':'')+'保留 '+latest.retained+' 组';
  if (latest.applied) return '已应用 '+latest.applied+' 项';
  if (latest.preview) return '仅预览 '+latest.preview+' 项';
  if (latest.undone) return '已撤销';
  return '未发现可安全变更项';
}

const columns:TableColumn<Row>[] = [
  {key:'project',title:'所属项目',value:r=>r.name,filterMode:'text'},
  {key:'result',title:'检查结果',value:r=>r.result,filterMode:'enum'},
  {key:'memories',title:'可整理记忆',value:r=>r.data?.inventory.memories,kind:'number'},
  {key:'pending',title:'待检查记忆',value:r=>r.data?.inventory.pending,kind:'number'},
  {key:'skills',title:'现有 Skill',value:r=>r.data?.inventory.skills,kind:'number'},
  {key:'checked',title:'上次检查',value:r=>r.data?.checked,kind:'date'},
  {key:'applied',title:'最近生效',value:r=>r.data?.lastApplied,kind:'date',description:'保留记录中最近一次仍有生效变更的时间'},
  {key:'mode',title:'整理模式',value:r=>r.data && modes[r.data.settings.mode],filterMode:'enum'},
  {key:'next',title:'下次检查',value:r=>r.data?.next,kind:'date'},
];

export function KnowledgeDreams({scope,projects,userId}:{
  scope:KnowledgeScope;projects:readonly ProjectRef[];userId?:string;
}) {
  const [selected,setSelected] = useState<string>();
  const platform = scope==='platform' || scope==='private-platform';
  const queries = useQueries({queries: (platform ? [] : projects).map(p=>({
    queryKey:['shared-knowledge',p.id,scope,userId,'dream-summary'],
    queryFn:({signal}:{signal:AbortSignal})=>knowledgeApi.dreamSummary(scope,p.id,signal),
    retry:false,gcTime:0,
  }))});
  const rows = queries.map(({data,error},i)=>({
    ...projects[i],data:error ? undefined : data,error:error?.message,
    result:error ? '读取失败' : data ? resultText(data) : '读取中…',
  }));
  const model = useTableModel<Row>(rows,columns,{key:'memories',direction:'desc'});
  const active = projects.find(p=>p.id===selected);
  if (platform) return <DreamDetails scope={scope} projectId="" userId={userId}/>;
  if (active) return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-3 text-xs">
      <button type="button" className={button} onClick={()=>setSelected(undefined)}>返回总表</button>
      <strong className="[overflow-wrap:anywhere]">{active.name}</strong>
    </div>
    <DreamDetails scope={scope} projectId={active.id} userId={userId}/>
  </div>;
  return <>
    <DataTable label="项目梦境" model={model} minWidth={1140} empty={!model.rows.length}
      className="bg-[var(--bg-primary)]" actions actionsWidth={88} emptyMessage="暂无匹配项目">
      {model.rows.map(({id,name,data,result,error})=><tr key={id}>
        <td><button type="button" className="block max-w-full truncate font-medium text-[var(--accent)] hover:underline"
          disabled={!data} title={name} onClick={()=>setSelected(id)}>{name}</button></td>
        <td className="whitespace-normal" title={error ?? data?.latest?.warning}>{error ?? result}</td>
        <td className="tabular-nums">{data?.inventory.memories ?? '—'}</td>
        <td className="tabular-nums">{data?.inventory.pending ?? '—'}</td>
        <td className="tabular-nums">{data?.inventory.skills ?? '—'}</td>
        <td>{data?.checked ? time(data.checked) : '—'}</td>
        <td>{data?.lastApplied ? time(data.lastApplied) : '—'}</td>
        <td>{data ? modes[data.settings.mode]+(data.settings.ai?' + AI':'') : '—'}</td>
        <td>{!data ? '—' : !data.next ? '已关闭' : data.inventory.memories ? time(data.next) : '等待记忆'}</td>
        <td><button className={button} disabled={!data} onClick={()=>setSelected(id)}>详情</button></td>
      </tr>)}
    </DataTable>
    <p className={'mt-2 text-xs '+muted}>时间为北京时间。待检查记忆指新增或更新的条目。最近生效只统计保留记录中尚未撤销的变更。</p>
  </>;
}

function TopicPair({pair,scope,projectId,userId}:{
  pair:DreamTopic[];scope:KnowledgeScope;projectId:string;userId?:string;
}) {
  const [open,setOpen] = useState(false);
  const queries = useQueries({queries:pair.map(d=>({
    queryKey:['shared-knowledge',projectId,scope,userId,'dream-topic',d.id],
    queryFn:()=>knowledgeApi.read(scope,projectId,'memory',d.id),
    enabled:open,retry:false,gcTime:0,
  }))});
  return <details className="my-2 border-t border-[var(--border)] pt-2 [overflow-wrap:anywhere]"
    onToggle={e=>setOpen(e.currentTarget.open)}>
    <summary className="cursor-pointer">{pair.map(d=>d.title).join(' / ')}</summary>
    {open && <div className="mt-2 grid gap-3 md:grid-cols-2">
      {pair.map((d,i)=><article key={d.id} className="min-w-0 leading-relaxed">
        <strong>{d.title}</strong><p className={muted}>{d.description}</p>
        <p className="mt-2 whitespace-pre-wrap">{queries[i].error?.message ??
          (queries[i].isPending?'正在读取…':queries[i].data?.content ?? '无法预览原文')}</p>
      </article>)}
    </div>}
  </details>;
}
