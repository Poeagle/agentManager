import { randomUUID } from 'node:crypto';
import { getDb } from '../db/index.js';

export const agentDocsBatchLimits = {
  batch_tasks: 32, active_batches: 8, batch_timeout_default: 1800, batch_timeout_max: 86400,
};

type WakeWhen={event:'any'|'dependencies'|'budget'|'evidence';message_ids?:string[];remaining_seconds?:number};
export interface AgentDocsBatch {
  started_at:number|null;
  milestone_id:string|null;
  milestone_status:string|null;
  milestone_error:string|null;
  milestone_at:number|null;
  wake_when:string|null;
  id: string;
  tab_id: string;
  native_id: string;
  environment_id: string;
  deadline: number;
  task_count: number;
  sealed: number;
  wake_status: string;
  wake_reason: string | null;
  wake_error: string | null;
}

type Delivery = { tab_id?: string; message_id?: string; status?: string; reason?: string };
type Dispatch = Delivery & {
  results?: Delivery[];
  launch_status?: string;
  initial_message_id?: string;
  initial_message_status?: string;
  initial_message_reason?: string;
};

export function initAgentDocsBatches() {
  const db = getDb();
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_docs_batches (
        id TEXT PRIMARY KEY, tab_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        native_id TEXT NOT NULL, environment_id TEXT NOT NULL, deadline INTEGER NOT NULL,
        task_count INTEGER NOT NULL DEFAULT 0, sealed INTEGER NOT NULL DEFAULT 0,
        wake_status TEXT NOT NULL DEFAULT 'waiting', wake_reason TEXT, wake_error TEXT
      );
      CREATE INDEX IF NOT EXISTS agent_docs_batch_deadline ON agent_docs_batches(wake_status,deadline);
      CREATE INDEX IF NOT EXISTS agent_docs_batch_owner ON agent_docs_batches(tab_id,wake_status);
    `);
    const add = (table: string, column: string, type: string) => {
      if (!(db.pragma(`table_info(${table})`) as Array<{ name: string }>).some(item => item.name === column))
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    };
    // A pending operation from a previous process is no longer dispatching.
    // Recover durable per-target receipts, never repeat an uncertain submission.
    const interrupted=db.prepare("SELECT tab_id,request_id,result FROM agent_docs_operations WHERE state='pending'").all() as
      {tab_id:string;request_id:string;result:string|null}[];
    const reconcile=db.prepare("UPDATE agent_docs_operations SET state='settled',result=? WHERE tab_id=? AND request_id=?");
    const receipts=db.prepare("SELECT target_tab_id tab_id,id message_id,status FROM agent_docs_handoffs WHERE source_tab_id=? AND request_id=?");
    for(const op of interrupted){
      const partial=op.result ? JSON.parse(op.result) ?? {} : {};
      const sent=receipts.all(op.tab_id,op.request_id) as Delivery[];
      if(Array.isArray(partial.results)){
        partial.results=partial.results.map((r:Delivery)=>sent.find(s=>s.tab_id===r.tab_id)??{
          ...r,...(!r.status || r.status==='pending'?{status:'unknown'}:{})
        });
      }
      else if(partial.tab_id && sent.length===1 && sent[0].tab_id===partial.tab_id){
        partial.initial_message_id=sent[0].message_id;
        partial.initial_message_status=sent[0].status;
      } else if(sent.length)partial.results=sent;
      reconcile.run(JSON.stringify({...partial,status:'unknown',interrupted:true,error:'服务重启，请核对各项目回执，未自动重发'}),op.tab_id,op.request_id);
    }
    add('agent_docs_operations', 'batch_id', 'TEXT');
    add('agent_docs_operations', 'batch_size', 'INTEGER');
    for (const column of ['milestone_id','milestone_status','milestone_error','wake_when']) add('agent_docs_batches',column,'TEXT');
    add('agent_docs_batches','milestone_at','INTEGER');
    add('agent_docs_batches','started_at','INTEGER');
    for (const column of ['task_key','delivery','verdict','review_evidence','meter']) add('agent_docs_handoffs',column,'TEXT');
    add('agent_docs_handoffs', 'batch_id', 'TEXT');
    add('agent_docs_handoffs', 'channel_direct', 'INTEGER NOT NULL DEFAULT 0');
    add('agent_docs_handoffs', 'channel_request_id', 'TEXT');
    add('agent_docs_handoffs', 'cleanup_state', 'TEXT');
    add('agent_docs_handoffs', 'cleanup_native_id', 'TEXT');
    add('agent_docs_handoffs', 'reviewed_at', 'TEXT');
    add('agent_docs_handoffs', 'reviewed_by', 'TEXT');
    db.exec("UPDATE agent_docs_handoffs SET content='',source_label='',delivery=NULL,review_evidence=NULL WHERE created_at<datetime('now','-7 days') AND (content<>'' OR source_label<>'')");
    db.exec(`
      CREATE INDEX IF NOT EXISTS agent_docs_sender_request ON agent_docs_handoffs(source_tab_id,request_id);
      CREATE INDEX IF NOT EXISTS agent_docs_operation_batch ON agent_docs_operations(batch_id);
      CREATE INDEX IF NOT EXISTS agent_docs_handoff_batch ON agent_docs_handoffs(batch_id,source_tab_id,request_id);
      UPDATE agent_docs_batches SET milestone_status='unknown',milestone_at=NULL WHERE milestone_status='submitting';
      UPDATE agent_docs_batches SET wake_status='unknown' WHERE wake_status='submitting';
    `);
  })();
}

export function openAgentDocsBatch(tabId: string, nativeId: string, environmentId: string, seconds: number) {
  const db = getDb();
  const id = randomUUID(), deadline = Date.now() + seconds * 1000;
  const insert = db.prepare(`INSERT INTO agent_docs_batches(id,tab_id,native_id,environment_id,deadline,started_at)
    SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM agent_docs_batches WHERE tab_id=? AND wake_status='waiting') < ?`)
    .run(id, tabId, nativeId, environmentId, deadline, Date.now(), tabId, agentDocsBatchLimits.active_batches);
  return insert.changes ? { batch_id: id, deadline_at: new Date(deadline).toISOString() } : undefined;
}

export function getAgentDocsBatch(id: string, tabId: string) {
  return getDb().prepare('SELECT * FROM agent_docs_batches WHERE id=? AND tab_id=?').get(id, tabId) as AgentDocsBatch | undefined;
}

/** Only platform-initiated brief handoffs continue active batches in the fresh conversation. */
export function rebindActiveAgentDocsBatches(tabId: string, oldNative: string, newNative: string, environmentId: string, newEnvironmentId=environmentId) {
  if(!getDb().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_docs_batches'").get())return;
  getDb().prepare(`UPDATE agent_docs_batches SET native_id=?,environment_id=? WHERE tab_id=? AND native_id=?
    AND environment_id=? AND wake_status IN ('waiting','submitting')`).run(newNative, newEnvironmentId, tabId, oldNative, environmentId);
}

/** Called within the same transaction that records the idempotent dispatch operation. */
export function reserveAgentDocsBatch(id: string, tabId: string, count: number) {
  return getDb().prepare(`UPDATE agent_docs_batches SET task_count=task_count+? WHERE id=? AND tab_id=?
    AND sealed=0 AND wake_status='waiting' AND deadline>? AND task_count+?<=?`)
    .run(count, id, tabId, Date.now(), count, agentDocsBatchLimits.batch_tasks).changes > 0;
}

export function sealAgentDocsBatch(id:string,tabId:string,rule?:WakeWhen) {
  const db=getDb();
  const batch=getAgentDocsBatch(id,tabId);
  if (!batch || batch.wake_status!=='waiting' || batch.deadline<=Date.now()) return false;
  if (!rule) {
    db.prepare('UPDATE agent_docs_batches SET sealed=1 WHERE id=? AND tab_id=?').run(id,tabId);
    return true;
  }
  if (batch.milestone_status==='submitting') return false;
  if (rule.message_ids) {
    const dependencies = [...new Set(rule.message_ids)].sort();
    const tasks=agentDocsBatchSnapshot(batch).tasks;
    if (dependencies.some(id=>!tasks.some(t=>t.message_id===id && t.state!=='unavailable'))) return false;
    rule = {...rule,message_ids:dependencies};
  }
  if (batch.wake_when===JSON.stringify(rule)) return true;
  db.prepare(`UPDATE agent_docs_batches SET sealed=1,wake_when=?,milestone_id=?,milestone_status='waiting',
    milestone_error=NULL,milestone_at=? WHERE id=? AND tab_id=?`)
    .run(JSON.stringify(rule),randomUUID(),rule.remaining_seconds ? batch.deadline-rule.remaining_seconds*1000 : null,id,tabId);
  return true;
}

export function agentDocsBatchSnapshot(batch: AgentDocsBatch) {
  const db = getDb();
  const operations = db.prepare(`SELECT request_id,state,result,batch_size FROM agent_docs_operations
    WHERE batch_id=? AND tab_id=? ORDER BY rowid`).all(batch.id, batch.tab_id) as
    Array<{ request_id: string; state: string; result: string | null; batch_size: number }>;
  // Load the bounded batch once. No per-assignment SQL and no message bodies.
  const latestResult=new Map<string,{id:string;source_tab_id:string;source_label:string;delivery:string|null;verdict:string|null;review_evidence:string|null}>();
  const progress=new Map<string,{message_id:string;delivery:unknown}>();
  const updates=db.prepare(`SELECT id,reply_to,delivery,max(rowid) FROM agent_docs_handoffs
    WHERE batch_id=? AND target_tab_id=? AND intent='progress' AND status='stored' AND delivery IS NOT NULL
    AND created_at>=datetime('now','-7 days') GROUP BY reply_to`)
    .all(batch.id,batch.tab_id) as {id:string;reply_to:string;delivery:string}[];
  for (const row of updates) progress.set(row.reply_to,{message_id:row.id,delivery:JSON.parse(row.delivery)});
  const outgoing=new Map<string,Map<string,Delivery>>();
  const receipts=db.prepare(`SELECT id,source_tab_id,target_tab_id,request_id,status,reply_to,verdict,
    CASE WHEN created_at>=datetime('now','-7 days') THEN delivery END delivery,
    CASE WHEN created_at>=datetime('now','-7 days') THEN review_evidence END review_evidence,
    CASE WHEN created_at>=datetime('now','-7 days') THEN source_label ELSE '' END source_label
    FROM agent_docs_handoffs WHERE batch_id=@batch AND (
      (source_tab_id=@parent AND intent='task' AND reply_to IS NULL)
      OR (target_tab_id=@parent AND intent='result' AND status='stored' AND reply_to IS NOT NULL)
    ) ORDER BY rowid`).all({batch:batch.id,parent:batch.tab_id}) as Array<{
      id:string;source_tab_id:string;target_tab_id:string;request_id:string;status:string;reply_to:string|null;source_label:string;delivery:string|null;verdict:string|null;review_evidence:string|null;
    }>;
  for(const row of receipts){
    if(row.reply_to){latestResult.set(row.reply_to,row);continue;}
    let group=outgoing.get(row.request_id);
    if(!group)outgoing.set(row.request_id,group=new Map());
    group.set(row.target_tab_id,{message_id:row.id,tab_id:row.target_tab_id,status:row.status});
  }
  const tasks = operations.flatMap(operation => {
    const dispatch: Dispatch | null = operation.result ? JSON.parse(operation.result) : null;
    const deliveries = dispatch?.results || [{
      tab_id: dispatch?.tab_id, message_id: dispatch?.initial_message_id,
      status: dispatch?.initial_message_status ?? dispatch?.launch_status,
      reason: dispatch?.initial_message_reason ?? dispatch?.reason,
    }];
    // The handoff can be committed before the operation has recorded its receipt.
    const sent = outgoing.get(operation.request_id);
    return Array.from({ length: operation.batch_size }, (_, index) => {
      const receipt = deliveries[index];
      const handoff = receipt?.tab_id ? sent?.get(receipt.tab_id) : undefined;
      const messageId = receipt?.message_id ?? handoff?.message_id;
      const status = handoff?.status ?? receipt?.status;
      const reply=messageId ? latestResult.get(messageId) : undefined;
      const response=reply?.source_tab_id===receipt?.tab_id ? reply : undefined;
      return { request_id: operation.request_id, tab_id: receipt?.tab_id ?? null, message_id: messageId ?? null,
        state: response ? 'result' : status === 'rejected' ? 'unavailable' : 'pending',
        ...(messageId && progress.has(messageId) && {progress:progress.get(messageId)}),
        ...(response && {delivery:response.delivery ? JSON.parse(response.delivery) : null,
          acceptance:response.verdict ?? 'pending',review_evidence:response.review_evidence}),
        delivery_status: status ?? 'unknown', reason: receipt?.reason ?? null,
        result_message_id: response?.id ?? null, source_tab_id: response?.source_tab_id ?? null, source_label: response?.source_label ?? null };
    });
  });
  return {
    ...(batch.wake_when && {wake_when:JSON.parse(batch.wake_when),milestone_status:batch.milestone_status,milestone_error:batch.milestone_error}),
    elapsed_ms:batch.started_at===null ? null : Math.max(0,Date.now()-batch.started_at),
    remaining_ms:Math.max(0,batch.deadline-Date.now()),
    batch_id: batch.id, deadline_at: new Date(batch.deadline).toISOString(), sealed: !!batch.sealed,
    wake_status: batch.wake_status, wake_reason: batch.wake_reason, wake_error: batch.wake_error,
    dispatching: operations.some(operation => operation.state === 'pending'),
    task_count: batch.task_count, tasks,
  };
}

type Wake = (batch: AgentDocsBatch, text: string, eventId:string) => Promise<{ status: string; reason?: string }>;
type QueueWake = (batch: AgentDocsBatch, snapshot: ReturnType<typeof agentDocsBatchSnapshot>, reason: 'complete' | 'deadline' | 'milestone') =>
  { status: 'queued' | 'rejected'; reason?: string } | undefined;

/** One deadline timer per server. Reply/seal events handle ready batches without polling. */
export function agentDocsBatchScheduler(wake: Wake, logError: (error: unknown) => void, queueWake?: QueueWake) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let recovery: ReturnType<typeof setImmediate> | undefined;
  let stopped = false;
  const active = new Set<Promise<void>>();

  async function notify(batch: AgentDocsBatch) {
    const db = getDb();
    const snapshot = agentDocsBatchSnapshot(batch);
    const deadlineReached = batch.deadline <= Date.now();
    const ready = batch.sealed && snapshot.tasks.length === batch.task_count
      && snapshot.tasks.every(task => task.state !== 'pending');
    const early=!deadlineReached && !ready;
    if (early) {
      if (batch.milestone_status!=='waiting' || !batch.wake_when || !batch.sealed) return;
      const rule:WakeWhen=JSON.parse(batch.wake_when);
      const received=new Set(snapshot.tasks.filter(t=>t.state==='result').map(t=>t.message_id));
      if (rule.event==='any' && !received.size) return;
      if (rule.event==='dependencies' && !rule.message_ids?.every(id=>received.has(id))) return;
      if (rule.event==='budget' && (!batch.milestone_at || batch.milestone_at>Date.now())) return;
      if (rule.event==='evidence' && !db.prepare(`SELECT 1 FROM agent_docs_handoffs WHERE batch_id=? AND target_tab_id=?
          AND intent IN ('progress','result') AND status='stored' AND delivery IS NOT NULL LIMIT 1`).get(batch.id,batch.tab_id)) return;
    }
    const reason=early ? 'milestone' : ready ? 'complete' : 'deadline';
    const status=batch.task_count ? 'submitting' : 'skipped';
    const finish=(state:string,error?:string)=>{
      if (early) db.prepare(`UPDATE agent_docs_batches SET milestone_status=?,milestone_error=?
        WHERE id=? AND milestone_id=? AND milestone_status='submitting'`).run(state,error ?? null,batch.id,batch.milestone_id);
      else db.prepare(`UPDATE agent_docs_batches SET wake_status=?,wake_error=? WHERE id=? AND wake_status='submitting'`)
        .run(state,error ?? null,batch.id);
    };
    const submit=db.transaction(()=>{
      const claim=early ? db.prepare(`UPDATE agent_docs_batches SET milestone_status=?,milestone_at=NULL
        WHERE id=? AND milestone_id=? AND milestone_status='waiting' AND wake_status='waiting'`).run(status,batch.id,batch.milestone_id)
        : db.prepare(`UPDATE agent_docs_batches SET wake_status=?,wake_reason=?,milestone_at=NULL,
          milestone_status=CASE WHEN milestone_status='waiting' THEN 'skipped' ELSE milestone_status END
          WHERE id=? AND wake_status='waiting'`).run(status,reason,batch.id);
      if (!claim.changes || status==='skipped') return false;
      const queued=queueWake?.(batch,snapshot,reason);
      if (!queued) return true;
      finish(queued.status,queued.reason);
      return false;
    })();
    if (!submit) return;

    const resultCount = snapshot.tasks.filter(task => task.state === 'result').length;
    const unavailable = snapshot.tasks.filter(task => task.state === 'unavailable').length;
    const pending = batch.task_count - resultCount - unavailable;
    const text = `协作批次 ${batch.id}${early ? '已满足提前通知条件，请核对依赖和证据' : ready ? '已收齐' : '已到等待时限'}。结果 ${resultCount} 项，待回传 ${pending} 项，未能投递 ${unavailable} 项。\n`
      + `用 agents 的 read_batch 查询 batch_id=${batch.id} 核对结果，MCP 未加载时用 agent-docs 的 read-batch。验收后立即关闭已空闲且无后续工作的子 agent，保留历史，再汇总。`;
    const receipt = await wake(batch, text,early ? batch.milestone_id! : batch.id).catch(error => {
      logError(error);
      return { status: 'unknown', reason: undefined };
    });
    finish(receipt.status,receipt.reason);
  }

  function check(batch: AgentDocsBatch) {
    if (stopped || batch.wake_status !== 'waiting') return Promise.resolve();
    const task = notify(batch).catch(logError);
    active.add(task);
    void task.then(() => active.delete(task));
    return task;
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    if (stopped) return;
    const next = getDb().prepare("SELECT COALESCE(milestone_at,deadline) deadline FROM agent_docs_batches WHERE wake_status='waiting' ORDER BY 1 LIMIT 1")
      .get() as { deadline: number } | undefined;
    if (!next) return;
    timer = setTimeout(() => {
      try {
        const due = getDb().prepare("SELECT * FROM agent_docs_batches WHERE wake_status='waiting' AND COALESCE(milestone_at,deadline)<=? ORDER BY deadline LIMIT 16")
          .all(Date.now()) as AgentDocsBatch[];
        void Promise.all(due.map(check)).then(schedule).catch(logError);
      } catch (error) { logError(error); }
    }, Math.max(0, next.deadline - Date.now()));
    timer.unref();
  }

  function recover(after = '') {
    recovery = setImmediate(() => {
      if (stopped) return;
      try {
        const sealed = getDb().prepare("SELECT * FROM agent_docs_batches WHERE wake_status='waiting' AND sealed=1 AND id>? ORDER BY id LIMIT 16")
          .all(after) as AgentDocsBatch[];
        void Promise.all(sealed.map(check)).then(() => {
          if (!stopped && sealed.length === 16) recover(sealed[15].id);
        }).catch(logError);
      } catch (error) { logError(error); }
    });
    recovery.unref();
  }

  return {
    start() {
      schedule();
      recover();
    },
    schedule,
    async check(batchId: string, tabId: string) {
      const batch = getAgentDocsBatch(batchId, tabId);
      if (batch) await check(batch);
      schedule();
    },
    async close() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (recovery) clearImmediate(recovery);
      await Promise.all(active);
    },
  };
}
