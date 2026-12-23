import { randomUUID } from 'node:crypto';
import { findUserById, userOwnsProject } from '../auth.js';
import { getDb } from '../db/index.js';
import { nextScheduledAt } from '../shared/schedule.js';
import type { DreamSettings, DreamRun, DreamProposal, DreamState, DreamCommand, DreamDocument } from '../shared/knowledge-dreams.js';
import { deniedFeature, featureLimits } from './feature-permissions.js';
import { userHasPermission } from './rbac.js';
import { localDateKey } from './scheduled-task-conditions.js';
import { commitDream, dreamSnapshot, knowledgeLocations, KnowledgeError, readDreamLog, watchKnowledgeWrites,
  type KnowledgeScope, type KnowledgeChange } from './shared-knowledge.js';
import { planDream, refineDream } from './dream-planner.js';

export type DreamLog = Pick<DreamState, 'version' | 'settings' | 'runs' | 'checked'> & {
  actor?: string;
  daily?: string;
  seen: Record<string, number>;
};
const defaults: DreamSettings = { enabled:true, time:'03:00', mode:'smart', ai:false, onChanges:false };
const timezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const stale = () => new KnowledgeError(409,'梦境或原条目已变化，请刷新后核对');
const key = (doc: DreamDocument) => doc.kind + ':' + doc.id;

function requireAccess(scope: KnowledgeScope, userId: string) {
  const user = findUserById(userId);
  if (!user || user.disabled || ('userId' in scope && scope.userId !== userId) ||
    ('projectId' in scope && (!userOwnsProject(userId,scope.projectId) ||
      !getDb().prepare('SELECT 1 FROM projects WHERE id=?').get(scope.projectId))) ||
    !userHasPermission(userId,'agent_api','read') ||
    !userHasPermission(userId,scope.scope === 'platform' ? 'settings' : 'agent_api','write') ||
    deniedFeature(featureLimits(userId),['knowledge'],'write')) throw new KnowledgeError(403,'缺少此范围的梦境管理权限');
}

function view(log?: DreamLog): DreamState {
  const settings = log?.settings ?? defaults;
  const zone = timezone();
  let next = settings.enabled ? nextScheduledAt('daily',settings.time,zone) : null;
  if (next && localDateKey(Date.parse(next),zone) === log?.daily)
    next = nextScheduledAt('daily',settings.time,zone,Date.parse(next));
  return {settings,timezone:zone,next,checked:log?.checked,version:log?.version ?? 0,runs:log?.runs ?? []};
}

export async function readDream(scope: KnowledgeScope, userId: string) {
  requireAccess(scope,userId);
  return view(await readDreamLog(scope));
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
  const reason = '梦境整理 · ' + p.reason + (p.verification ? ' 复验依据：' + p.verification : '');
  if (p.action === 'merge' || p.action === 'review') {
    await write({...base(original,reason), operation:'merge',...body(p.after[0]),
      merge_sources:[{item_id:second.id,revision:second.revision}]});
  } else {
    if (p.action === 'skill' || p.action === 'archive') {
      if (!p.verification) throw new KnowledgeError(400,'请先复验代表性任务、完整覆盖及访问权限，填写复验依据');
      if (p.action === 'archive') await write({operation:'verify',kind:'skill',item_id:second.id,base_revision:second.revision});
      if (p.action === 'skill') {
        const skill = p.after[0];
        if (!skill.content.includes(original.content) || !skill.content.includes('## 操作与验收') ||
          (second && !skill.content.includes(second.content))) throw new KnowledgeError(400,'Skill 草稿未完整保留原有内容');
      }
      if (!p.after.some(d=>d.kind==='memory')) await write({...base(original,reason),operation:'archive'});
    }
    if (p.action !== 'archive') {
      for (const doc of p.after) await write({...base(doc,reason),operation:'write',...body(doc)});
    }
  }
  p.status = 'applied';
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

async function decide(log: DreamLog, cmd: Exclude<DreamCommand,{action:'run'|'settings'}>, write: Write) {
  const run = log.runs.find(r => r.id === cmd.run);
  if (!run) throw stale();
  if (cmd.action === 'undo') {
    const applied = run.proposals.filter((p,i) => (cmd.index === undefined || i === cmd.index) && p.status === 'applied');
    if (!applied.length) throw stale();
    for (const p of applied) {
      await undo(p,write);
      // Preserve an explicit undo across later automatic checks of this scope.
      for (const d of p.after) if (!d.revision) delete log.seen[key(d)];
      for (const d of p.before) log.seen[key(d)] = d.revision + (p.action==='archive' && d.kind==='skill' ? 0 : 2);
    }
    return;
  }
  const p = run.proposals[cmd.index];
  if (!p || p.status !== 'pending') throw stale();
  if (cmd.action === 'dismiss') { p.status = 'dismissed'; return; }
  if (cmd.content && ['simplify','merge','review','skill'].includes(p.action)) {
    p.after = [{...(p.after[0] ?? p.before[0]),content:cmd.content}];
  }
  if (!p.after.length || (p.action === 'simplify' && p.after[0].content.length >= p.before[0].content.length))
    throw new KnowledgeError(400,'请填写精简后的正文');
  if (cmd.retain) {
    if (p.action !== 'skill') throw new KnowledgeError(400,'仅升级 Skill 时可保留独立约定');
    p.after.push({...p.before[0],content:cmd.retain});
  }
  p.verification = cmd.verification;
  await apply(p,write);
  for (const d of p.before) delete log.seen[key(d)];
  for (const d of p.after) log.seen[key(d)] = d.revision + (p.action==='archive' ? 0 : 1);
}

const busy = new Set<string>();
export async function changeDream(scope: KnowledgeScope, userId: string, version: number, cmd: DreamCommand,
  trigger: DreamRun['trigger'] = 'manual', now = Date.now()) {
  const authorize = () => requireAccess(scope,userId);
  authorize();
  const id = JSON.stringify([scope.scope,'projectId' in scope && scope.projectId,'userId' in scope && scope.userId]);
  if (busy.has(id)) throw new KnowledgeError(409,'此范围正在整理，请稍后刷新');
  busy.add(id);
  try {
    let run: DreamRun | undefined;
    let token: string | undefined;
    let seen: DreamLog['seen'] = {};
    const today = localDateKey(now,timezone());
    if (cmd.action === 'run') {
      const snapshot = await dreamSnapshot(scope);
      const {docs,log} = snapshot;
      if ((log?.version ?? 0) !== version) throw stale();
      token = snapshot.token;
      const settings = log?.settings ?? defaults;
      const changed = docs.filter(d => log?.seen[key(d)] !== d.revision);
      const memories = docs.filter(d => d.kind === 'memory');
      if (trigger !== 'manual' && (!settings.enabled || (trigger === 'daily' && log?.daily === today) ||
        (trigger === 'changes' && (!settings.onChanges || (changed.length < 10 &&
          !changed.some(d => d.kind === 'memory' && d.content.length > 1000) &&
          !(memories.length >= 40 && Object.keys(log?.seen ?? {}).filter(k=>k.startsWith('memory:')).length < 40)))))) return view(log);
      if (!memories.length && trigger !== 'manual' && !log) return view();
      seen = Object.fromEntries(docs.map(d => [key(d),d.revision]));
      if (trigger === 'manual' || changed.length) {
        run = {id:randomUUID(),at:new Date(now).toISOString(),mode:settings.mode,trigger,count:memories.length,skipped:0,proposals:[]};
        const incremental = trigger !== 'manual' && !changed.some(d=>d.kind==='skill')
          ? new Set(changed.map(d => d.id)) : undefined;
        planDream(docs,run,incremental);
        if (settings.ai && memories.length) {
          authorize();
          await refineDream(docs,run,userId,incremental);
        }
        run.skipped = memories.length - run.proposals.reduce((n,p) => n+p.before.filter(d => d.kind==='memory').length,0);
      }
    }
    const updated = await commitDream(scope,userId,version,authorize,async (previous,write) => {
      const log: DreamLog = previous ?? {version:0,settings:defaults,runs:[],seen:{}};
      if (cmd.action === 'settings') {
        if (log.settings.ai !== cmd.settings.ai || log.settings.mode !== cmd.settings.mode) log.seen = {};
        log.settings = cmd.settings;
        log.actor = userId;
      } else if (cmd.action === 'run') {
        log.checked = new Date(now).toISOString();
        if (trigger === 'daily') log.daily = today;
        if (run) {
          for (const p of run.proposals) if (p.status === 'applied') {
            await apply(p,write);
            for (const d of p.before) delete seen[key(d)];
            for (const d of p.after) seen[key(d)] = d.revision+1;
          }
          log.runs.unshift(run);
        }
        log.seen = run?.warning ? {} : seen;
      } else await decide(log,cmd,write);
      log.version++;
      while (log.runs.length > 20 || (log.runs.length > 1 && Buffer.byteLength(JSON.stringify(log.runs)) > 900000)) log.runs.pop();
      return log;
    },token);
    if (cmd.action === 'settings') reschedule?.(scope,updated.settings);
    return view(updated);
  } finally { busy.delete(id); }
}

function defaultActor(scope: KnowledgeScope) {
  if ('userId' in scope) return scope.userId;
  const row = 'projectId' in scope
    ? getDb().prepare('SELECT owner_id AS id FROM projects WHERE id=?').get(scope.projectId)
    : getDb().prepare("SELECT id FROM users WHERE role='admin' AND disabled=0 ORDER BY created_at,id LIMIT 1").get();
  return (row as {id:string}|undefined)?.id;
}

export async function scheduledDream(scope: KnowledgeScope, trigger:'daily'|'changes', at: number) {
  const current = await readDreamLog(scope);
  const settings = current?.settings ?? defaults;
  if (!settings.enabled || (trigger === 'changes' && !settings.onChanges)) return;
  if (trigger === 'daily') {
    const local = new Date(at);
    const time = [local.getHours(),local.getMinutes()].map(v=>String(v).padStart(2,'0')).join(':');
    if (settings.time !== time || current?.daily === localDateKey(at,timezone())) return;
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
  let queue = Promise.resolve();
  function enqueue(fn:()=>Promise<void>) {
    queue = queue.then(() => { if (!stopped) return fn(); }).catch(() => console.warn('梦境整理失败，请在共享知识中检查设置与权限'));
  }
  function alarm(time:string) {
    if (stopped || alarms.has(time)) return;
    const at = Date.parse(nextScheduledAt('daily',time,timezone()));
    alarms.set(time,setTimeout(() => {
      alarms.delete(time);
      if (time === defaults.time || [...overrides.values()].some(o => o.settings.enabled && o.settings.time === time)) alarm(time);
      enqueue(async () => {
        async function visit(scope:KnowledgeScope) {
          try { await scheduledDream(scope,'daily',at); }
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
  enqueue(async () => {
    for await (const scope of knowledgeLocations()) {
      if (stopped) break;
      try {
        const log = await readDreamLog(scope);
        if (log?.actor && !overrides.has(identity(scope))) reschedule?.(scope,log.settings);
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
    await queue;
  };
}
