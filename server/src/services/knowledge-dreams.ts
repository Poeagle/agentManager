import {needsDreamCheck} from './shared-knowledge.js';
import { randomUUID } from 'node:crypto';
import { findUserById, userHasProjectLevel } from '../auth.js';
import { getDb } from '../db/index.js';
import { nextScheduledAt } from '../shared/schedule.js';
import type { DreamSettings, DreamRun, DreamProposal, DreamState, DreamCommand, DreamDocument, DreamSummary } from '../shared/knowledge-dreams.js';
import { deniedFeature, featureLimits } from './feature-permissions.js';
import { userHasPermission } from './rbac.js';
import { localDateKey } from './scheduled-task-conditions.js';
import { commitDream, dreamInventory, dreamSnapshot, knowledgeLocations, KnowledgeError, readDreamLog, watchKnowledgeWrites,
  type KnowledgeScope, type KnowledgeChange } from './shared-knowledge.js';
import { agentDescriptors, getAgent } from './agents/registry.js';
import { planDream, refineDream, relatedMemories } from './dream-planner.js';

export type DreamLog = Pick<DreamState, 'version' | 'settings' | 'runs' | 'checked'> & {
  actor?: string;
  daily?: string;
  format: 2;
  policy?: 1|2;
  cursor?: string;
  nextCheck?: Record<string,number>;
  seen: Record<string, number>;
};
const defaults: DreamSettings = { enabled:true, time:'03:00', mode:'smart', ai:false, onChanges:false };
const timezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const stale = () => new KnowledgeError(409,'梦境或原条目已变化，请刷新后核对');
const key = (doc: DreamDocument) => doc.kind + ':' + doc.id;

function requireAccess(scope: KnowledgeScope, userId: string) {
  const user = findUserById(userId);
  if (!user || user.disabled || ('userId' in scope && scope.userId !== userId) ||
    ('projectId' in scope && (!userHasProjectLevel(userId,scope.projectId,'write') ||
      !getDb().prepare('SELECT 1 FROM projects WHERE id=?').get(scope.projectId))) ||
    !userHasPermission(userId,'agent_api','read') ||
    !userHasPermission(userId,scope.scope === 'platform' ? 'settings' : 'agent_api','write') ||
    deniedFeature(featureLimits(userId),['knowledge'],'write')) throw new KnowledgeError(403,'缺少此范围的梦境管理权限');
}

// Old automatic runs persisted the old defaults. Only an actor marks an
// explicit choice. Never opt a private scope or an explicit opt-out into AI.
function effective(scope: KnowledgeScope, log?: DreamLog) {
  const settings = log?.settings ?? defaults;
  return scope.scope==='project' && !log?.actor ? {...settings,ai:true} : settings;
}

function view(scope:KnowledgeScope,log?: DreamLog): DreamState {
  const settings = effective(scope,log);
  const zone = timezone();
  let next = settings.enabled ? nextScheduledAt('daily',settings.time,zone) : null;
  if (next && localDateKey(Date.parse(next),zone) === log?.daily)
    next = nextScheduledAt('daily',settings.time,zone,Date.parse(next));
  return {settings,timezone:zone,next,checked:log?.checked,version:log?.version ?? 0,runs:log?.runs ?? []};
}

async function availableModels(userId:string) {
  const choices = await Promise.all(agentDescriptors().map(async ({id}) => {
    const adapter = getAgent(id);
    if (!adapter.backgroundModel || !adapter.backgroundModels) return [];
    const models = await adapter.backgroundModels(userId).catch(() => []);
    return models.map(modelId => ({agentId:id,modelId}));
  }));
  return choices.flat();
}

export async function readDream(scope: KnowledgeScope, userId: string) {
  requireAccess(scope,userId);
  const {log,memories,inventory} = await dreamInventory(scope);
  if (log && !log.settings.ai && effective(scope,log).ai) inventory.pending=inventory.memories;
  return {...view(scope,log),availableModels:await availableModels(userId),inventory,related:relatedMemories(memories)};
}

export async function readDreamSummary(scope: KnowledgeScope, userId: string): Promise<DreamSummary> {
  requireAccess(scope,userId);
  const {log,inventory} = await dreamInventory(scope);
  const {settings,timezone,checked,next,runs} = view(scope,log);
  if (log && !log.settings.ai && settings.ai) inventory.pending=inventory.memories;
  const latest = runs[0];
  return {settings,timezone,checked,next,inventory,
    lastApplied:runs.find(r=>r.proposals.some(p=>p.status==='applied'))?.at,
    latest:latest && {at:latest.at,warning:latest.warning,
      applied:latest.proposals.filter(p=>p.status==='applied').length,
      preview:latest.proposals.filter(p=>p.status==='preview').length,
      retained:latest.proposals.filter(p=>p.status==='retained').length,
      undone:latest.proposals.filter(p=>p.status==='undone').length}};
}

type Write = (input: KnowledgeChange | {operation:'verify';kind:'skill';item_id:string;base_revision:number}) => Promise<void>;
function base(doc: DreamDocument, reason: string, offset = 0) {
  return {kind:doc.kind,item_id:doc.id,base_revision:doc.revision+offset,request_id:randomUUID(),reason};
}
function body(doc: DreamDocument) {
  const {title,description,startup,keywords,content} = doc;
  return {title,description,startup,keywords,content};
}

async function apply(p: DreamProposal, write: Write) {
  const [original,second] = p.before;
  const reason = '梦境整理 · ' + p.reason;
  if (p.action === 'merge') {
    await write({...base(original,reason), operation:'merge',...body(p.after[0]),
      merge_sources:p.before.slice(1).map(d=>({item_id:d.id,revision:d.revision}))});
    return;
  }
  if (p.action === 'archive') {
    if (second) await write({operation:'verify',kind:'skill',item_id:second.id,base_revision:second.revision});
    await write({...base(original,reason),operation:'archive'});
    return;
  }
  if (p.action === 'skill') {
    const [skill] = p.after;
    if (skill.kind !== 'skill' || skill.revision || skill.content !== original.content) throw stale();
    await write({...base(original,reason),operation:'archive'});
  }
  for (const doc of p.after) await write({...base(doc,reason),operation:'write',...body(doc)});
}

// Check every resulting revision. New documents are archived, never permanently deleted.
async function undo(p: DreamProposal, write: Write) {
  const reason = '撤销梦境整理';
  for (const doc of p.before) {
    if (doc.kind === 'skill' && p.action === 'archive') continue;
    await write({...base(doc,reason,1),operation:'write',...body(doc)});
  }
  for (const doc of p.after) if (!doc.revision) await write({...base(doc,reason,1),operation:'archive'});
  p.status = 'undone';
}

async function undoRun(log: DreamLog, cmd: Extract<DreamCommand,{action:'undo'}>, write: Write) {
  const run = log.runs.find(r => r.id === cmd.run);
  if (!run) throw stale();
  const applied = run.proposals.filter((p,i) => (cmd.index === undefined || i === cmd.index) && p.status === 'applied');
  if (!applied.length) throw stale();
  for (const p of applied) {
    await undo(p,write);
    // Preserve an explicit undo across later automatic checks of this scope.
    for (const d of p.after) if (!d.revision) delete log.seen[key(d)];
    for (const d of p.before) {
      log.seen[key(d)] = d.revision + (p.action==='archive' && d.kind==='skill' ? 0 : 2);
      if (log.nextCheck) delete log.nextCheck[key(d)];
    }
  }
}

const busy = new Set<string>();
export async function changeDream(scope: KnowledgeScope, userId: string, version: number, cmd: DreamCommand,
  trigger: DreamRun['trigger'] = 'manual', now = Date.now(), checkActor?: () => void) {
  const authorize = () => { requireAccess(scope,userId); checkActor?.(); };
  authorize();
  const id = JSON.stringify([scope.scope,'projectId' in scope && scope.projectId,'userId' in scope && scope.userId]);
  if (busy.has(id)) throw new KnowledgeError(409,'此范围正在整理，请稍后刷新');
  busy.add(id);
  try {
    let run: DreamRun | undefined;
    let token: string | undefined;
    let nextCheck:Record<string,number>={};
    const checked = new Map<string,boolean>();
    let cursor:string|undefined;
    let seen: DreamLog['seen'] = {};
    const today = localDateKey(now,timezone());
    if (cmd.action === 'settings' && cmd.settings.model) {
      const choice = cmd.settings.model;
      const models = await availableModels(userId);
      if (!models.some(m => m.agentId === choice.agentId && m.modelId === choice.modelId))
        throw new KnowledgeError(403,'无权使用该整理模型或模型已停用');
    }
    if (cmd.action === 'run') {
      if (cmd.items && cmd.pendingOnly) throw new KnowledgeError(400,'指定条目与增量检查不能同时使用');
      if (trigger!=='manual' || cmd.pendingOnly) {
        const {log,inventory}=await dreamInventory(scope,now);
        if ((log?.version ?? 0)!==version) throw stale();
        const settings=effective(scope,log);
        if (trigger!=='manual' && (!settings.enabled || (trigger==='daily' && log?.daily===today))) return view(scope,log);
        if (!inventory.pending && !inventory.changedSkills && !(settings.ai && log && !log.settings.ai)) {
          if (trigger==='changes' || trigger==='daily' && !log) return view(scope,log);
          return view(scope,await commitDream(scope,userId,version,authorize,async previous=>({
            ...(previous ?? {format:2 as const,settings,seen:{},runs:[]}),...(trigger==='daily' && {daily:today}),checked:new Date(now).toISOString(),version:version+1,
          })));
        }
      }
      const snapshot = await dreamSnapshot(scope);
      authorize();
      const {docs,log} = snapshot;
      if ((log?.version ?? 0) !== version) throw stale();
      token = snapshot.token;
      const settings = effective(scope,log);
      const initialReview = settings.ai && log && !log.settings.ai;
      const changed = docs.filter(d => initialReview || needsDreamCheck(log,key(d),d.revision,now));
      const memories = docs.filter(d => d.kind === 'memory');
      if (trigger !== 'manual' && (!settings.enabled || (trigger === 'daily' && log?.daily === today) ||
        (trigger === 'changes' && (!settings.onChanges || (changed.length < 10 &&
          !changed.some(d => d.kind === 'memory' && (d.content.length > 1000 || snapshot.evidence.has(d.id))) &&
          !(memories.length >= 40 && Object.keys(log?.seen ?? {}).filter(k=>k.startsWith('memory:')).length < 40)))))) return view(scope,log);
      if (!memories.length && trigger !== 'manual' && !log) return view(scope);
      const selection = cmd.items;
      const selected = selection && memories.filter(d=>selection.some(s=>s.id===d.id && s.revision===d.revision));
      if (selected && selected.length!==selection?.length) throw stale();
      const full = trigger === 'manual' && !cmd.pendingOnly && !selection;
      const all = full || changed.some(d=>d.kind==='skill');
      // Rotate through pending IDs, so a timeout or malformed first result cannot starve the tail.
      const queue = selected ?? (all ? memories : changed);
      const start = log?.policy===2 ? Math.max(0,queue.findIndex(d=>d.id===log.cursor)) : 0;
      const ordered = [...queue.slice(start),...queue.slice(0,start)];
      const batch = settings.ai && !full ? ordered.slice(0,24) : ordered;
      cursor=ordered[batch.length]?.id;
      const outstanding = new Set(ordered.slice(batch.length).map(key));
      seen = Object.fromEntries(docs.filter(d=>!outstanding.has(key(d))).map(d=>[key(d),d.revision]));
      if (selected) {
        cursor=log?.cursor;
        for (const d of changed) if (!selected.includes(d)) delete seen[key(d)];
      }
      if (selected || full || changed.length) {
        run = {id:randomUUID(),at:new Date(now).toISOString(),mode:settings.mode,trigger,count:memories.length,skipped:0,proposals:[]};
        const incremental = batch.length < memories.length ? new Set(batch.map(d=>d.id)) : undefined;
        const reviewed = batch;
        run.targets=batch.map(({id,revision})=>({id,revision}));
        nextCheck={...log?.nextCheck};
        for (const d of reviewed) delete nextCheck[key(d)];
        run.incremental = !!incremental && reviewed.length < memories.length;
        // Exact duplicates of verified Skills need no model rewrite.
        const eligible = docs.filter(d=>d.kind==='skill' || ((!selected || selected.includes(d)) && !snapshot.evidence.get(d.id)?.disputed));
        planDream(eligible,run,incremental,snapshot.validated,settings.ai);
        for (const doc of reviewed) if (snapshot.evidence.get(doc.id)?.disputed && run.proposals.length<100)
          run.proposals.push({action:'review',reason:'当前版本有失败、纠正或失效反馈，需核实后修订。',before:[doc],after:[],status:'retained'});
        const pending = settings.ai && memories.length
          ? await refineDream(eligible,run,userId,run.incremental && !selected ? incremental : undefined,authorize,log?.runs,settings.model,snapshot.evidence,nextCheck)
          : new Set<string>();
        for (const id of pending) delete seen['memory:'+id];
        for (const p of run.proposals) if (p.status!=='retained')
          for (const d of p.before) if (d.kind==='memory' && !reviewed.includes(d)) {
            checked.set(key(d),snapshot.validated.has(d.id));
            seen[key(d)]=d.revision;
          }
        // Revisit unchanged historical material on a bounded cadence. Explicit deferrals take priority.
        if (settings.ai) for (const d of reviewed) if (!pending.has(d.id))
          nextCheck[key(d)] ??= now + 90*86400000;
        for (const d of reviewed) if (!pending.has(d.id)) checked.set(key(d), snapshot.validated.has(d.id));
        run.skipped = memories.length - run.proposals.filter(p=>p.status!=='retained').reduce((n,p) => n+p.before.filter(d => d.kind==='memory').length,0);
      }
    }
    const updated = await commitDream(scope,userId,version,authorize,async (previous,write,changedKeys) => {
      const log: DreamLog = previous ?? {format:2,version:0,settings:defaults,runs:[],seen:{}};
      if (cmd.action === 'settings') {
        const previousModel = log.settings.model;
        const nextModel = cmd.settings.model;
        if (log.settings.ai !== cmd.settings.ai || (log.actor && log.actor!==userId) ||
          previousModel?.agentId !== nextModel?.agentId || previousModel?.modelId !== nextModel?.modelId) {log.seen = {};delete log.nextCheck;}
        // A preview decision to keep remains valid. Revisit unapplied edits
        // only, including previews from earlier incremental runs.
        else if (log.settings.mode==='suggest' && cmd.settings.mode!=='suggest') {
          for (const r of log.runs) for (const p of r.proposals) if (p.status==='preview') {
            for (const d of p.before) if (log.seen[key(d)]===d.revision) delete log.seen[key(d)];
          }
        }
        log.settings = cmd.settings;
        log.actor = userId;
      } else if (cmd.action === 'run') {
        log.settings = effective(scope,previous);
        log.checked = new Date(now).toISOString();
        if (trigger === 'daily') log.daily = today;
        if (run) {
          log.policy=2;
          log.cursor=cursor;
          if (changedKeys.size) {
            const skillsChanged=[...changedKeys].some(k=>k.startsWith('skill:'));
            for (const k of changedKeys) delete seen[k];
            run.proposals=run.proposals.filter(p=>{
              if (!p.before.some(d=>changedKeys.has(key(d))) && !(skillsChanged && p.action==='skill')) return true;
              for (const d of p.before) delete seen[key(d)];
              return false;
            });
            run.warning='整理期间部分条目或授权已变化，相关组留待下次检查。'+(run.warning ?? '');
            run.skipped=run.count-run.proposals.filter(p=>p.status!=='retained').reduce((n,p)=>n+p.before.filter(d=>d.kind==='memory').length,0);
          }
          for (const k of checked.keys()) if (seen[k]===undefined) checked.delete(k);
          if (run.targets) run.targets=run.targets.filter(t=>checked.has('memory:'+t.id));
          run.reviewed = checked.size;
          run.validated = [...checked.values()].filter(Boolean).length;
          for (const p of run.proposals) if (p.status === 'applied') {
            await apply(p,write);
            for (const d of p.before) delete seen[key(d)];
            for (const d of p.after) seen[key(d)] = d.revision + (p.action==='archive' ? 0 : 1);
          }
          // A quiet day must not push a reversible change out of the 20 most recent records.
          if (run.trigger==='daily' && !run.proposals.length && !run.warning) {
            log.runs = log.runs.filter(r=>r.trigger!=='daily' || r.proposals.length || r.warning);
          }
          log.runs.unshift(run);
        }
        log.nextCheck=Object.fromEntries(Object.entries(nextCheck).filter(([key])=>seen[key]!==undefined));
        log.seen = run?.warning && !run.modelSource ? {} : seen;
      } else if (cmd.action === 'undo') await undoRun(log,cmd,write);
      else throw new KnowledgeError(400,'不支持此梦境操作');
      log.version++;
      while (log.runs.length > 20 || (log.runs.length > 1 && Buffer.byteLength(JSON.stringify(log.runs)) > 900000)) log.runs.pop();
      return log;
    },token);
    if (cmd.action === 'settings') reschedule?.(scope,updated.settings);
    return view(scope,updated);
  } finally { busy.delete(id); }
}

function defaultActor(scope: KnowledgeScope) {
  if ('userId' in scope) return scope.userId;
  const row = 'projectId' in scope
    ? getDb().prepare('SELECT owner_id AS id FROM projects WHERE id=?').get(scope.projectId)
    : getDb().prepare("SELECT id FROM users WHERE role='admin' AND disabled=0 ORDER BY created_at,id LIMIT 1").get();
  return (row as {id:string}|undefined)?.id;
}

export async function scheduledDream(scope: KnowledgeScope, trigger:'daily'|'changes', at: number,catchUp=false) {
  const current = await readDreamLog(scope);
  const settings = effective(scope,current);
  if (!settings.enabled || (trigger === 'changes' && !settings.onChanges)) return;
  if (trigger === 'daily') {
    const local = new Date(at);
    const time = [local.getHours(),local.getMinutes()].map(v=>String(v).padStart(2,'0')).join(':');
    if ((catchUp ? settings.time > time : settings.time !== time) || current?.daily === localDateKey(at,timezone())) return;
  }
  const actor = current?.actor ?? defaultActor(scope);
  if (actor) await changeDream(scope,actor,current?.version ?? 0,{action:'run'},trigger,at);
}

let reschedule: ((scope:KnowledgeScope, settings:DreamSettings) => void) | undefined;

// One alarm per distinct local time. Discover new default scopes at 03:00.
export function startDreamScheduler() {
  const alarms = new Map<string,NodeJS.Timeout>();
  const overrides = new Map<string,{scope:KnowledgeScope;settings:DreamSettings}>();
  const pending = new Map<string,NodeJS.Timeout>();
  const identity = (s:KnowledgeScope) => [s.scope,'projectId' in s ? s.projectId : '','userId' in s ? s.userId : ''].join(':');
  let stopped = false;
  // Two workers bound concurrent background calls. Discovery applies backpressure.
  const active=new Set<Promise<void>>();
  async function enqueue(fn:()=>Promise<void>) {
    while (active.size>=2) await Promise.race(active);
    if (stopped) return;
    const job=fn().catch(()=>console.warn('梦境整理失败，请在共享知识中检查设置与权限'));
    active.add(job);
    void job.finally(()=>active.delete(job));
  }
  const scans=new Set<Promise<void>>();
  function scan(fn:()=>Promise<void>) {
    const job=fn().catch(()=>console.warn('无法加载梦境设置'));
    scans.add(job);
    void job.finally(()=>scans.delete(job));
  }
  function alarm(time:string) {
    if (stopped || alarms.has(time)) return;
    const at = Date.parse(nextScheduledAt('daily',time,timezone()));
    alarms.set(time,setTimeout(() => {
      alarms.delete(time);
      if (time === defaults.time || [...overrides.values()].some(o => o.settings.enabled && o.settings.time === time)) alarm(time);
      scan(async () => {
        async function visit(scope:KnowledgeScope) {
          try { await enqueue(()=>scheduledDream(scope,'daily',at)); }
          catch { console.warn('梦境计划未能执行，请检查知识状态与授权'); }
        }
        if (time === defaults.time) {
          for await (const scope of knowledgeLocations()) { if (stopped) break; await visit(scope); }
        } else for (const {scope,settings} of overrides.values()) {
          if (!stopped && settings.time === time && settings.enabled) await visit(scope);
        }
      });
    },Math.max(0,at-Date.now())).unref());
  }
  reschedule = (scope,settings) => {
    overrides.set(identity(scope),{scope,settings});
    if (settings.enabled) alarm(settings.time);
  };
  alarm(defaults.time);
  scan(async () => {
    for await (const scope of knowledgeLocations()) {
      if (stopped) break;
      try {
        const log = await readDreamLog(scope);
        if (log?.actor && !overrides.has(identity(scope))) reschedule?.(scope,log.settings);
        const settings=effective(scope,log);
        const now=Date.now();
        if (settings.enabled && log?.daily!==localDateKey(now,timezone()) && new Date(now).toTimeString().slice(0,5)>=settings.time)
          await enqueue(()=>scheduledDream(scope,'daily',now,true));
      } catch { console.warn('无法加载梦境设置'); }
    }
  });
  watchKnowledgeWrites(scope => {
    const id = identity(scope);
    const settings = overrides.get(id)?.settings;
    if (!settings?.enabled || !settings.onChanges || pending.has(id)) return;
    pending.set(id,setTimeout(() => {
      pending.delete(id);
      enqueue(async () => { await scheduledDream(scope,'changes',Date.now()); });
    },3000).unref());
  });
  return async () => {
    stopped = true;
    watchKnowledgeWrites(undefined);
    reschedule = undefined;
    for (const timer of [...alarms.values(),...pending.values()]) clearTimeout(timer);
    await Promise.all(scans);
    await Promise.all(active);
  };
}
