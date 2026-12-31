import {dreamQueries} from '../lib/workspace-queries';
import {formatDisplayTimestamp} from '../lib/display-clock';
import { useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ChevronRight, CircleAlert, CircleCheck, Clock3, LoaderCircle, Moon, Play, RotateCcw, Settings2 } from 'lucide-react';
import type { DreamCommand, DreamModel, DreamProposal, DreamRun, DreamSettings, DreamSummary, DreamTopic } from '../../../server/src/shared/knowledge-dreams';
import { knowledgeApi, type KnowledgeScope } from '../lib/shared-knowledge';

import { KnowledgeMarkdown } from './KnowledgeMarkdown';
import { Dialog } from './Dialog';
import { DataTable } from './table/DataTable';
import { useTableModel, type TableColumn } from './table/use-table-model';

const labels = { simplify:'精简', merge:'合并', split:'拆分', skill:'升级 Skill', archive:'归档', review:'分歧与遗漏' };
function methodLabel(settings:DreamSettings) {
  const method = settings.ai ? 'AI 按主题整理' : settings.mode==='auto' ? '本地深度去重' : '本地去重';
  return settings.mode==='suggest' ? method+' · 仅预览' : method;
}
const triggers = { manual:'手动整理', daily:'每日整理', changes:'变更触发' };
const status = { preview:'预览', applied:'已应用', undone:'已撤销', retained:'保留来源' };
const field = 'rounded-md border border-[var(--border)] bg-[var(--bg-primary)] px-2 py-1.5 disabled:opacity-50';
const button = field+' inline-flex items-center justify-center gap-1.5 hover:bg-[var(--bg-tertiary)] whitespace-nowrap';
const primary = 'inline-flex items-center justify-center gap-1.5 rounded-md bg-[var(--accent)] px-4 py-2 font-medium text-white hover:brightness-95 disabled:opacity-50 whitespace-nowrap';
const muted = 'text-[var(--text-secondary)]';
const time = (v:string)=>formatDisplayTimestamp(v).slice(5,16);
const scheduled = (v:string)=>time(v).replace(/^(\d+)-(\d+)/,(_,m,d)=>Number(m)+' 月 '+Number(d)+' 日');
type Send = (command:DreamCommand)=>void;

function Settings({value,models=[],timezone,save,busy,close,error}: {
  value:DreamSettings; models?:DreamModel[]; timezone:string; save:Send; busy:boolean; close:()=>void; error?:string;
}) {
  const [draft,set] = useState(value);
  const selected = models.findIndex(m=>m.agentId===draft.model?.agentId && m.modelId===draft.model.modelId);
  const unavailable = draft.ai && !!draft.model && selected<0;
  const changed = JSON.stringify(draft)!==JSON.stringify(value);
  const [localMode,setLocalMode] = useState<'auto'|'smart'>(value.mode==='auto'?'auto':'smart');
  const preview = draft.mode==='suggest';
  return <Dialog title="整理设置" onClose={close} busy={busy}>
    <form className="text-ui-13 leading-relaxed" onSubmit={e=>{e.preventDefault();if(changed) save({action:'settings',settings:draft});}}>
      <fieldset disabled={busy} className="min-w-0 space-y-4">
        <div>
          <label className="flex flex-wrap items-center justify-between gap-2 font-medium">整理方式
            <select className={field} value={draft.ai?'ai':draft.mode==='auto'?'auto':'smart'} aria-label="整理方式"
              onChange={e=>{
                const ai=e.target.value==='ai';
                const local=e.target.value==='auto'?'auto':'smart';
                if(!ai) setLocalMode(local);
                set({...draft,ai,model:ai?draft.model:undefined,mode:preview?'suggest':ai?'smart':local});
              }}>
              <option value="ai">AI 按主题整理</option>
              <option value="smart">本地去重</option>
              {!preview && <option value="auto">本地深度去重</option>}
            </select>
          </label>
          {draft.ai && (models.length>0 || draft.model) && <label className="mt-2 flex flex-wrap items-center justify-between gap-2 font-medium">整理模型
            <select className={field+' min-w-0 max-w-full'} aria-label="整理模型" value={unavailable?'missing':selected}
              onChange={e=>set({...draft,model:models[Number(e.target.value)]})}>
              <option value={-1}>自动选择</option>
              {unavailable && <option value="missing" disabled>{draft.model?.modelId}（不可用）</option>}
              {models.map((m,i)=><option key={m.agentId+':'+m.modelId} value={i}>{m.agentId} · {m.modelId}</option>)}
            </select>
          </label>}
          <p className={'mt-1.5 text-xs leading-relaxed '+muted}>
            {unavailable?'请选择可用模型或切回自动选择。'
              : draft.ai && draft.model?'手动和自动整理均使用所选模型。调用失败时，未完成的记忆留待下次检查。'
              : draft.ai?'优先使用平台辅助模型，未启用时使用已授权账号的默认模型。'
              : draft.mode==='auto'?'合并重复记忆，并清理正文中的重复段落和多余空行。':'合并重复记忆，清理相邻的重复段落。'}
          </p>
        </div>
        <label className="flex items-start gap-2">
          <input className="mt-1" type="checkbox" checked={preview}
            onChange={e=>set({...draft,mode:e.target.checked?'suggest':draft.ai?'smart':localMode})}/>
          <span>仅预览，不修改记忆和 Skill</span>
        </label>
        <div className="space-y-3 border-t border-[var(--border)] pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2 font-medium">
              <input type="checkbox" checked={draft.enabled} onChange={e=>set({...draft,enabled:e.target.checked})}/>
              {preview?'每天自动预览':'每天自动整理'}
            </label>
            <input className={field} type="time" required disabled={!draft.enabled} aria-label="每日整理时间"
              value={draft.time} onChange={e=>set({...draft,time:e.target.value})}/>
          </div>
          {draft.enabled && <>
            <p className={'text-xs '+muted}>计划时区 · {timezone}</p>
            <label className="flex items-start gap-2">
              <input className="mt-1" type="checkbox" checked={draft.onChanges}
                onChange={e=>set({...draft,onChanges:e.target.checked})}/>
              积累较多变更时提前检查
            </label>
            {draft.onChanges && <p className={'text-xs leading-relaxed '+muted}>累计 10 条变更、首次达到 40 条记忆，或单条新增或更新的记忆超过 1,000 字时触发。</p>}
          </>}
        </div>
        {error && <p role="alert" className="text-[var(--error)]">{error}</p>}
        <div className="flex justify-end gap-2 border-t border-[var(--border)] pt-3">
          <button type="button" className={button+' px-3'} onClick={close}>取消</button>
          <button type="submit" className={primary} disabled={!changed || unavailable}>{busy?'保存中…':'保存设置'}</button>
        </div>
      </fieldset>
    </form>
  </Dialog>;
}

function Proposal({p,index,run,send,busy}: {p:DreamProposal;index:number;run:string;send:Send;busy:boolean}) {
  const [expanded,setExpanded]=useState(false);
  const documents = (docs:DreamProposal['before']) => docs.map(doc=><div key={doc.kind+doc.id}>
    <p className="mb-1 font-medium">{doc.title}</p>
    <p className={muted}>{doc.description}</p>
    <KnowledgeMarkdown content={doc.content} />
  </div>);
  return <details onToggle={e=>setExpanded(e.currentTarget.open)} className="group border-t border-[var(--border)] [overflow-wrap:anywhere]">
    <summary className="flex cursor-pointer list-none items-center gap-2 py-3">
      <ChevronRight className="shrink-0 group-open:rotate-90" size={13}/>
      <span className="shrink-0 font-medium">{labels[p.action]}</span>
      <span className="min-w-0 flex-1">{p.action==='merge' && p.after[0] ? p.after[0].title : [...new Set(p.before.map(d=>d.title))].join('、')}</span>
      <span className={muted}>{status[p.status]}</span>
    </summary>
    {expanded && <div className="space-y-3 pb-4">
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
    </div>}
  </details>;
}

function DreamDetails({scope,projectId,userId,name,back}:{
  scope:KnowledgeScope; projectId:string; userId?:string; name:string; back?:()=>void;
}) {
  const client = useQueryClient();
  const key = ['shared-knowledge',projectId,scope,userId,'dreams'];
  const query = useQuery({queryKey:key,queryFn:({signal})=>knowledgeApi.dreams(scope,projectId,signal),retry:false,gcTime:0});
  const data = query.data;
  const [settingsOpen,setSettingsOpen] = useState(false);
  const [compare,setCompare] = useState(false);
  const mutation = useMutation({
    mutationFn:(cmd:DreamCommand)=>knowledgeApi.changeDream(scope,projectId,data!.version,cmd),
    onSuccess:async (_,cmd)=>{
      if (cmd.action==='settings') setSettingsOpen(false);
      setCompare(false);
      // Only GET includes the inventory. Keep the action busy until the totals are current.
      await client.invalidateQueries({queryKey:['shared-knowledge',projectId,scope]});
    },
  });
  const navigation = <div className="flex min-w-0 items-center gap-2 text-sm">
    {back && <>
      <button type="button" className={'inline-flex shrink-0 items-center gap-1 py-1.5 hover:text-[var(--accent)] '+muted}
        onClick={back} aria-label="返回总表"><ArrowLeft size={15}/>所有项目</button>
      <ChevronRight size={14} className={muted+' shrink-0'}/>
    </>}
    <strong className="truncate font-semibold" title={name}>{name}</strong>
  </div>;
  if (query.error || !data) return <>{navigation}{query.error
    ? <p role="alert">{query.error.message} <button className={button} onClick={()=>void query.refetch()}>重新加载</button></p>
    : <p role="status">正在读取梦境…</p>}</>;
  const {inventory,settings,runs,checked,next} = data;
  const busy = mutation.isPending;
  const running = busy && mutation.variables.action==='run';
  const preview = settings.mode==='suggest';
  const pending = inventory?.pending;
  const empty = inventory?.memories===0;
  const warning = runs[0]?.warning;
  const error = mutation.error && mutation.error.message+' 请刷新核对结果。';
  const action = preview?'预览':'整理';
  const title = running ? (preview?'正在生成预览':'正在整理记忆') : empty ? '暂无可整理的记忆' :
    warning ? '上次整理未完整执行' : pending ? pending+' 条记忆待'+action :
    inventory?.changedSkills ? 'Skill 已更新，等待检查' : preview ? '预览已完成' : '记忆已检查';
  const ready = !!pending || !!inventory?.changedSkills || !!warning;
  const schedule = !next ? '自动'+action+'已关闭' : scheduled(next)+' 自动'+(ready?action:'检查');
  const description = running ? '完成后会在下方显示结果。' : empty ?
    (next?'新增记忆后会按计划自动检查。':'新增记忆后可手动检查。') :
    preview ? '仅生成预览，不会修改记忆或 Skill。' :
    !ready ? '暂无待整理内容。重新整理会检查全部记忆并应用变更。' :
    settings.ai ? '每批检查最多 24 个目标，按用途合并，归档无独特价值的内容。可在记录中撤销。' : '使用本地规则清理重复记忆，变更可撤销。';
  const topics = data.related ?? [];
  const showTopics = compare && topics.length>0;
  const changes = runs.filter(r=>r.proposals.length || r.warning);
  const unchanged = runs.filter(r=>!r.proposals.length && !r.warning);
  const checkOnly = checked && (!runs.length || checked>runs[0].at);
  const quiet = (checkOnly || unchanged.length>0) &&
    <QuietChecks checks={unchanged} checked={checkOnly ? checked : undefined}/>;
  const quietFirst = checkOnly || runs[0]===unchanged[0];
  const buttonTab = (active:boolean)=>'border-b-2 py-3 font-medium '+(active
    ? 'border-[var(--accent)] text-[var(--accent)]' : 'border-transparent hover:text-[var(--text-primary)] '+muted);
  const send = mutation.mutate;
  return <div className="min-w-0 text-ui-13 leading-relaxed [overflow-wrap:anywhere]">
    <div className="mb-3 flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
      {navigation}
      <button type="button" className={button} disabled={busy} aria-haspopup="dialog"
        onClick={()=>{mutation.reset();setSettingsOpen(true);}}><Settings2 size={15}/>整理设置</button>
    </div>
    <section className="overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--bg-primary)]">
      <div className="flex flex-wrap items-center gap-x-9 gap-y-3 px-4 py-5 sm:px-6 sm:py-6">
        <div className="min-w-0 flex-[1_1_320px]">
          <h3 className="flex items-center gap-2 text-[1.125rem] font-semibold leading-7" aria-live="polite">
            {running ? <LoaderCircle className="animate-spin text-[var(--accent)]" size={20}/> :
              warning && !empty ? <CircleAlert size={20} className="text-[var(--error)]"/> :
              !pending && !empty && !inventory?.changedSkills ? <CircleCheck size={20} className="text-[var(--success)]"/> :
              <Moon size={20} className="shrink-0 text-[var(--accent)]"/>}
            {title}
          </h3>
          <p className={'mt-1 text-pretty leading-5 '+muted}>{description}</p>
        </div>
        {!empty && !running && <div className="flex items-start gap-2">
          <Clock3 size={16} className={'mt-0.5 shrink-0 '+muted}/>
          <p className="font-medium">{schedule}<span className={'block text-xs leading-5 font-normal '+muted}>
            {next?'北京时间 · 无需手动操作':'可在整理设置中开启'}
          </span></p>
        </div>}
        <button className={(ready || running ? primary : button)+' w-full sm:w-auto'} disabled={busy || empty || !inventory}
          onClick={()=>send({action:'run',...(ready && {pendingOnly:true})})}>
          {running ? <LoaderCircle className="animate-spin" size={15}/> : <Play size={14}/>}
          {running ? action+'中…' : ready || empty ? '立即'+action : preview ? '重新预览' : '重新整理'}
        </button>
      </div>
      {error && !settingsOpen && <p className="px-4 pb-3 text-[var(--error)] sm:px-6" role="alert">{error}</p>}
      {mutation.isSuccess && mutation.variables.action==='settings' &&
        <p role="status" className="px-4 pb-3 text-[var(--accent)] sm:px-6">设置已保存</p>}
      <div className="flex flex-wrap items-center justify-between gap-x-4 border-y border-[var(--border)] px-4 sm:px-6">
        <div className="flex items-center gap-5">
          <button className={buttonTab(!showTopics)} aria-pressed={!showTopics} onClick={()=>setCompare(false)}>整理记录</button>
          {!!topics.length && <button className={buttonTab(showTopics)} aria-pressed={showTopics}
            onClick={()=>setCompare(true)}>相近记忆 · {topics.length} 对</button>}
        </div>
        {inventory && <span className={muted+' py-1.5 text-xs'}>共 {inventory.memories} 条记忆 · {inventory.skills} 个 Skill</span>}
      </div>
      <div className="divide-y divide-[var(--border)] px-4 sm:px-6">
        {showTopics ? <>
          <p className={muted+' py-3'}>标题相近的记忆可展开对照，无需逐条处理。</p>
          {topics.map(pair=><TopicPair key={JSON.stringify(pair.map(d=>d.id))} pair={pair}
            scope={scope} projectId={projectId} userId={userId}/>)}
        </> : <>
          {!runs.length && !checked && <p className={'py-8 text-center '+muted}>暂无整理记录</p>}
          {quietFirst && quiet}
          {changes.map((run,i)=><Run key={run.id} run={run} first={!i} send={send} busy={busy}/>)}
          {!quietFirst && quiet}
        </>}
      </div>
    </section>
    {settingsOpen && <Settings value={settings} models={data.availableModels} timezone={data.timezone} save={send} busy={busy}
      error={error || undefined} close={()=>{mutation.reset();setSettingsOpen(false);}}/>}
  </div>;
}

function QuietChecks({checks,checked}:{checks:DreamRun[];checked?:string}) {
  const latest=checked ?? checks[0].at;
  const reviewed=checked ? undefined : checks[0].reviewed;
  const row=<>
    <CircleCheck size={16} className="shrink-0 text-[var(--success)]"/>
    <span>{checked ? '上次检查时没有新内容' : reviewed===undefined ? '检查完成，没有变更' : '检查了 '+reviewed+' 条记忆，没有变更'}</span>
    <time className={'ml-auto text-xs tabular-nums '+muted} dateTime={latest}>{time(latest)}</time>
  </>;
  const style="flex flex-wrap items-center gap-2 py-4";
  if (!checks.length) return <div className={style}>{row}</div>;
  return <details className="group">
    <summary className={style+' cursor-pointer list-none'}>{row}
      <ChevronRight size={15} className={'group-open:rotate-90 '+muted}/>
    </summary>
    {checks.map(r=><p key={r.id} className={'flex justify-between gap-3 pb-3 pl-6 pr-6 text-xs '+muted}>
      <span>{triggers[r.trigger]}{r.modelSource && (r.modelSource==='account'?' · 账号模型':' · 平台辅助模型')}
        {r.reviewed!==undefined && ' · 检查 '+r.reviewed+' 条'} · 无变更</span><time className="shrink-0" dateTime={r.at}>{time(r.at)}</time>
    </p>)}
  </details>;
}

function Run({run,first,send,busy}:{run:DreamRun;first:boolean;send:Send;busy:boolean}) {
  const [open,setOpen] = useState(first);
  const applied = run.proposals.filter(p=>p.status==='applied');
  const delta = applied.reduce((sum,p)=>sum+p.after.filter(d=>d.kind==='memory').length-p.before.filter(d=>d.kind==='memory').length,0);
  const counts = new Map<string,number>();
  for (const p of applied) counts.set(labels[p.action],(counts.get(labels[p.action]) ?? 0)+1);
  const effects = Array.from(counts,([label,n])=>label+' '+n+(label==='合并'?' 组':' 项'));
  const retained = run.proposals.filter(p=>p.status==='retained').length;
  const previews = run.proposals.filter(p=>p.status==='preview').length;
  if (previews) effects.push('预览 '+previews+' 项');
  if (retained) effects.push('保留原文 '+retained+' 组');
  if (run.proposals.some(p=>p.status==='undone')) effects.push('已撤销');
  return <section>
    <div className="flex flex-wrap items-center gap-x-4 py-2.5">
      <button aria-expanded={open} className="flex min-w-0 flex-auto flex-wrap items-center gap-x-2 gap-y-1 py-1 text-left"
        onClick={()=>setOpen(!open)}>
        <ChevronRight size={15} className={open?'rotate-90':''}/>
        <span className="font-semibold">{effects.join(' · ') || '整理未完成'}</span>
        {!!delta && <span className={muted}>记忆 {run.count} → {run.count+delta}</span>}
        <time dateTime={run.at} className={muted+' ml-auto text-xs tabular-nums'}>{time(run.at)}</time>
      </button>
      {!!applied.length && <button disabled={busy} className={'inline-flex items-center gap-1 py-1 text-xs hover:text-[var(--accent)] '+muted}
        onClick={()=>send({action:'undo',run:run.id})}><RotateCcw size={13}/>撤销本次整理</button>}
    </div>
    {open && <div className="pb-2 sm:pl-6">
      <p className={muted+' pb-3 text-xs'}>{triggers[run.trigger]}
        {run.reviewed!==undefined && ' · '+(run.incremental?'增量检查 ':run.warning && run.reviewed<run.count?'已检查 ':'全量检查 ')+run.reviewed+' 条'}
        {run.modelSource && ' · '+(run.modelSource==='account'?'账号模型':'平台辅助模型')+' '+(run.model ?? '')}
        {run.calls!==undefined && ' · '+run.calls+' 次调用'}
        {run.elapsedMs!==undefined && ' · '+Math.ceil(run.elapsedMs/1000)+' 秒'}
      </p>
      {run.warning && <p className="pb-3 text-[var(--error)]">{run.warning}</p>}
      {run.proposals.map((p,index)=><Proposal key={index+p.status} p={p} index={index} run={run.id} send={send} busy={busy}/>)}
    </div>}
  </section>;
}

type ProjectRef = {id:string;name:string};
type Row = ProjectRef & {data?:DreamSummary;result:string;error?:string};

function resultText(data:DreamSummary) {
  const {inventory,latest,checked,settings} = data;
  if (!inventory.memories && !latest?.applied) return '暂无可整理记忆';
  if (latest?.warning) return latest.applied ? '已应用 '+latest.applied+' 项 · 有提示' : '检查有提示';
  if (!checked) return settings.enabled ? '待首次检查' : '尚未检查';
  if (!latest) return inventory.pending ? '待检查' : '已检查';
  if (checked>latest.at) return '无新增或更新';
  if (latest.retained) return (latest.applied?'已应用 '+latest.applied+' 项 · ':'')+'保留 '+latest.retained+' 组';
  if (latest.applied) return '已应用 '+latest.applied+' 项';
  if (latest.preview) return '仅预览 '+latest.preview+' 项';
  if (latest.undone) return '已撤销';
  return inventory.pending ? '待检查' : '未发现可安全变更项';
}

const columns:TableColumn<Row>[] = [
  {key:'project',title:'所属项目',value:r=>r.name,filterMode:'text'},
  {key:'result',title:'上次检查结果',value:r=>r.result,filterMode:'enum'},
  {key:'memories',title:'记忆总数',value:r=>r.data?.inventory.memories,kind:'number'},
  {key:'pending',title:'待检查记忆',value:r=>r.data?.inventory.pending,kind:'number'},
  {key:'checked',title:'上次检查',value:r=>r.data?.checked,kind:'date'},
  {key:'mode',title:'整理方式',value:r=>r.data && methodLabel(r.data.settings),filterMode:'enum'},
  {key:'next',title:'下次检查',value:r=>r.data?.next,kind:'date'},
];

export function KnowledgeDreams({scope,projects,userId}:{
  scope:KnowledgeScope;projects:readonly ProjectRef[];userId?:string;
}) {
  const [selected,setSelected] = useState<string>();
  const platform = scope==='platform' || scope==='private-platform';
  const queries = useQueries({queries: dreamQueries(platform ? [] : projects,scope,userId)});
  const rows = queries.map(({data,error},i)=>({
    ...projects[i],data:error ? undefined : data,error:error?.message,
    result:error ? '读取失败' : data ? resultText(data) : '读取中…',
  }));
  const model = useTableModel<Row>(rows,columns,{key:'memories',direction:'desc'});
  const active = projects.find(p=>p.id===selected);
  if (platform || active) return <DreamDetails scope={scope} projectId={active?.id ?? ''} userId={userId}
    name={active?.name ?? '全平台'} back={active ? ()=>setSelected(undefined) : undefined}/>;
  return <>
    <DataTable label="项目梦境" model={model} minWidth={890} empty={!model.rows.length}
      className="bg-[var(--bg-primary)]" actions actionsWidth={88} emptyMessage="暂无匹配项目">
      {model.rows.map(({id,name,data,result,error})=><tr key={id}>
        <td><button type="button" className="block max-w-full truncate font-medium text-[var(--accent)] hover:underline"
          disabled={!data} title={name} onClick={()=>setSelected(id)}>{name}</button></td>
        <td className="whitespace-normal" title={error ?? data?.latest?.warning}>{error ?? result}
          {data?.lastApplied && data.lastApplied!==data.checked &&
            <div className={muted+' text-xs'}>上次应用 {time(data.lastApplied)}</div>}
        </td>
        <td className="tabular-nums">{data?.inventory.memories ?? '—'}</td>
        <td className="tabular-nums">{data?.inventory.pending ?? '—'}</td>
        <td>{data?.checked ? time(data.checked) : '—'}</td>
        <td>{data ? methodLabel(data.settings) : '—'}</td>
        <td>{!data ? '—' : !data.next ? '已关闭' : data.inventory.memories ? time(data.next) : '等待记忆'}</td>
        <td><button className={button} disabled={!data} onClick={()=>setSelected(id)}>查看详情</button></td>
      </tr>)}
    </DataTable>
    <p className={'mt-2 text-xs '+muted}>时间均为北京时间。</p>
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
  return <details className="py-3 [overflow-wrap:anywhere]"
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
