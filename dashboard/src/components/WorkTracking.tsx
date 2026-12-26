import { useQuery, useMutation } from '@tanstack/react-query';
import { fetchJSON } from '../lib/api';
import { formatDisplayTimestamp as time, useDisplayClock } from '../lib/display-clock';
import { executionLabels, programLabels } from '../lib/scheduled-tasks';
import { Dialog } from './Dialog';

type Task = {
  id:string; created_at:string; peer:string; outgoing:number; status:string; body:string|null;
  reviewed_at:string|null; reviewed_by:string|null; result_id:string|null; result:string|null;
  blocker:string|null; result_status:string|null; deadline:number|null;
};
type Run = {
  id:string; name:string; status:string; started_at:string; discovered_at:string|null; dispatch_started_at:string|null; scheduled_for:string; program:number;
  execution:keyof typeof executionLabels|null; message_id:string|null; error:string|null; notice_reason:string|null;
};
type Tracking = {tasks:Task[]; runs:Run[]; can_review:boolean};
const labels:Record<string,string> = {queued:'已排队',submitted:'已投递',stored:'已收存',rejected:'已拒绝',
  unknown:'待核对',success:'已派发',failed:'派发失败',running:'派发中',skipped:'已跳过',stopped:'已停止'};
const button='rounded border border-[var(--border)] px-2 py-1 text-xs disabled:opacity-50';
const row='border-b border-[var(--border)] py-2 leading-6 [overflow-wrap:anywhere]';
const muted='text-xs text-[var(--text-secondary)]';

export function WorkTracking({session,onClose}:{session:string; onClose:()=>void}) {
  useDisplayClock();
  const url='/notifications/tracking/'+encodeURIComponent(session);
  const list=useQuery({queryKey:['work-tracking',session],queryFn:({signal})=>fetchJSON<Tracking>(url,{signal}),
    retry:false,gcTime:0});
  const review=useMutation({mutationFn:(task:Task)=>fetchJSON(url,{method:'POST',
    body:JSON.stringify({task_id:task.id,result_id:task.result_id})}),onSuccess:async()=>{await list.refetch();}});
  const data=list.data;
  return <Dialog title="任务跟踪" onClose={onClose} busy={review.isPending} size="lg"
    actions={<button type="button" className={button} onClick={()=>void list.refetch()} disabled={list.isFetching}>刷新</button>}>
    <div className="max-h-[72dvh] overflow-auto px-4 pb-4 text-sm">
      <p className={muted}>最近各 50 条 · 委派关联保留 90 天，正文保留 7 天。验收只记录本人确认。</p>
      {list.isPending && <p role="status">读取中…</p>}
      {(list.error || review.error) && <p role="alert">{(list.error ?? review.error)?.message}</p>}
      {data && !list.error && <>
        <h3 className="mt-4 font-semibold">协作委派</h3>
        {!data.tasks.length && <p className={muted}>暂无委派</p>}
        {data.tasks.map(t=><details key={t.id} className={row}>
          <summary className="cursor-pointer">
            <strong>{t.reviewed_at?'已验收':t.result_status==='unknown'?'回传待核对':t.result_id?'已收到结果':t.blocker?'遇到阻塞':labels[t.status]??t.status}</strong>
            {' · '}{t.outgoing?'发给':'来自'} {t.peer} · {time(t.created_at)} {t.body?.slice(0,56)}
          </summary>
          <p className={muted}>委派 {t.id}{t.deadline?' · 汇总截止 '+time(t.deadline):''}</p>
          <p className="whitespace-pre-wrap">{t.body || '委派正文已过期'}</p>
          {t.blocker && !t.result_id && <p className="whitespace-pre-wrap">{t.blocker}</p>}
          {t.result_id && <>
            <p className={muted}>结果 {t.result_id} · {labels[t.result_status!]??t.result_status}</p>
            <p className="whitespace-pre-wrap">{t.result || '结果正文已过期，请按结果 ID 核对原记录'}</p>
            {t.reviewed_at ? <p className={muted}>{t.reviewed_by} 于 {time(t.reviewed_at)} 验收</p>
              : !!t.outgoing && data.can_review && <button className={button} type="button" disabled={review.isPending}
                onClick={()=>review.mutate(t)}>我已核对，确认验收</button>}
          </>}
        </details>)}
        <h3 className="mt-4 font-semibold">定时执行</h3>
        {!data.runs.length && <p className={muted}>暂无运行记录</p>}
        {data.runs.map(r=><details className={row} key={r.id}>
          <summary className="cursor-pointer">{r.name} · {time(r.started_at)} · {(r.program?(programLabels as Record<string,string>):labels)[r.status]??r.status}
            {r.execution && ' · '+executionLabels[r.execution]}</summary>
          <p className={muted}>计划 {time(r.scheduled_for)}
            {r.discovered_at && ' · 发现 '+time(r.discovered_at)}
            {r.dispatch_started_at && ' · 开始派发 '+time(r.dispatch_started_at)}</p>
          <p className={muted}>运行 {r.id}{r.message_id && ' · 回答 '+r.message_id}</p>
          {r.error && <p>{r.error}</p>}{r.notice_reason && <p>通知 · {r.notice_reason}</p>}
        </details>)}
      </>}
    </div>
  </Dialog>;
}
