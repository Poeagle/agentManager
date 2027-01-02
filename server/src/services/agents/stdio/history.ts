import { countJournal, type VisibleCounts } from './context-breakdown.js';
import { conversationMessageId } from '../../conversation-reader.js';
import { publicTokenCounters, tokenFields, type ConversationUsage } from '../../conversation-usage.js';
import Database from 'better-sqlite3';
import { join, dirname } from 'node:path';
import { stat } from 'node:fs/promises';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { config } from '../../../config.js';
import { NATIVE_SESSION_ID_RE } from '../native-identifiers.js';
import type { AgentContext, AgentHistoryQuery, AgentMessage, SettledTurn } from '../types.js';

// The platform handle names an isolated installation home. The engine's opaque
// ID stays in the journal, never in a filesystem path.
export function homeFor(agent: string, id: string) {
  if (!NATIVE_SESSION_ID_RE.test(id)) throw Error('无效的会话标识');
  return join(dirname(config.dbPath), 'managed-sessions', agent, id);
}
export type Binding = { owner: string; remote: string; model: string; effort?: string; environment: string };
export type Receipt = {
  visible?: VisibleCounts;
  history?: VisibleCounts;
  costs?: ConversationUsage['costs'];
  total: ConversationUsage['total'];
  last: ConversationUsage['last'];
  observed_at: string | null;
  model?: string;
};

function addReceipt(previous: Receipt | undefined, message: AgentMessage, last?: Record<string, number | null>, model?: string) {
  const stats = message.statistics;
  // Commentary carries a running snapshot. Only the closing reply settles the turn.
  if (message.phase === 'commentary' || !stats?.tokens) return previous;
  const total = publicTokenCounters(stats.tokens);
  if (previous) {
    for (const key of tokenFields) {
      const a = previous.total[key], b = total[key];
      total[key] = a === null || b === null ? null : a + b;
    }
  }
  // Use only the closing turn snapshot. Step and conclusion statistics overlap it.
  const costs = previous?.costs?.map(cost => ({ ...cost })) ?? [];
  const estimate = stats.cost;
  const amount = estimate?.amount;
  const known = amount != null && Number.isFinite(amount) && amount >= 0;
  const complete = (!previous || (costs.length > 0 && costs.every(cost => cost.complete)))
    && known && estimate?.complete === true && stats.complete;
  for (const cost of costs) cost.complete = complete;
  if (known && estimate) {
    const { unit, basis } = estimate;
    const same = costs.find(cost => cost.unit === unit && cost.basis === basis);
    if (same) same.amount = (same.amount ?? 0) + amount;
    else costs.push({ unit, basis, amount, complete });
  }
  return {
    costs,
    total,
    last: publicTokenCounters(last ?? (stats.requests === 1 ? stats.tokens : null)),
    observed_at: stats.item_at ?? message.timestamp,
    model,
  };
}

export class Journal {
  private db: Database.Database;
  constructor(
    readonly home: string,
    create = false,
  ) {
    if (create) mkdirSync(home, { recursive: true, mode: 0o700 });
    this.db = new Database(join(home, 'public.sqlite'), { fileMustExist: !create, timeout: 200 });
    // Keep the pre-dispatch write and the native acceptance receipt durable.
    // WAL avoids creating and unlinking a rollback journal for every message.
    try {
      if (create) this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = FULL');
      if (create) this.db.transaction(() => {
        this.db.exec('CREATE TABLE binding(owner TEXT,remote TEXT,model TEXT,environment TEXT,effort TEXT)');
        this.db.exec('CREATE TABLE messages(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,body TEXT NOT NULL, accepted INTEGER NOT NULL DEFAULT 0)');
        this.db.exec('CREATE TABLE startup(id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
        // New journals already use canonical IDs. The first Web read must
        // never compete with the runner for the writer lock.
        this.db.pragma('user_version=1');
      })();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  bind(b: Binding) {
    this.db.prepare('INSERT INTO binding(owner,remote,model,environment,effort) VALUES(@owner,@remote,@model,@environment,@effort)')
      .run({ ...b, effort: b.effort ?? '' });
  }
  binding(c: AgentContext, upgrade = true) {
    const b = this.db.prepare('SELECT * FROM binding').get() as Binding | undefined;
    if (!b || b.owner !== c.session.created_by_user_id || b.environment !== c.session.agent_environment_id)
      throw Error('无法确认原生会话归属');
    if (upgrade) this.upgradeMessageIds();
    return b;
  }
  selectModel(c: AgentContext, model: string, effort: string) {
    // Existing journals need no migration on read or resume.
    if (this.binding(c).effort === undefined) this.db.exec("ALTER TABLE binding ADD COLUMN effort TEXT DEFAULT ''");
    const result = this.db
      .prepare('UPDATE binding SET model=?,effort=? WHERE owner=? AND environment=?')
      .run(model, effort, c.session.created_by_user_id, c.session.agent_environment_id);
    if (result.changes !== 1) throw Error('无法确认原生会话归属');
  }
  // Older journals used user-<client_id> and UUIDs. Re-key the index only
  // after checking ownership. Keep the original body and acceptance receipt.
  private upgradeMessageIds() {
    if (this.db.pragma('user_version', { simple: true }) !== 0) return;
    // A Web reader may upgrade IDs while the runner commits the final
    // receipt. Reserve the writer before reading to avoid a stale WAL snapshot.
    this.db.transaction(() => {
      const rows = this.db.prepare('SELECT seq,id FROM messages WHERE seq>? ORDER BY seq LIMIT 128');
      const update = this.db.prepare('UPDATE messages SET id=? WHERE seq=?');
      let last = 0;
      while (true) {
        const batch = rows.all(last) as { seq: number; id: string }[];
        for (const { seq, id } of batch) {
          last = seq;
          if (/^[a-f0-9]{32}$/.test(id)) continue;
          const client = id.startsWith('user-') ? id.slice(5) : undefined;
          update.run(conversationMessageId('', client ? 'user' : 'assistant', client ?? id), seq);
        }
        if (batch.length < 128) break;
      }
      this.db.pragma('user_version=1');
    }).immediate();
  }
  prior(id: string) {
    const row = this.db.prepare('SELECT body,accepted FROM messages WHERE id=?').get(id) as
      { body: string; accepted: number } | undefined;
    return row ? { message: JSON.parse(row.body) as AgentMessage, accepted: row.accepted === 1 } : undefined;
  }
  // Reserve the identity across reconnects, but never expose an unconfirmed
  // steering request as a user echo. Its public sequence is assigned on receipt.
  reserveInput(message: AgentMessage) {
    this.db.prepare('INSERT INTO messages(id,body,accepted) VALUES(?,?,-1)').run(message.id, JSON.stringify(message));
  }
  discardReservation(id: string) {
    this.db.prepare('DELETE FROM messages WHERE id=? AND accepted=-1').run(id);
  }
  confirmInput(message: AgentMessage) {
    return this.db.transaction(() => {
      this.discardReservation(message.id);
      const sequence = this.save(message);
      this.accept(message.id);
      return sequence;
    }).immediate();
  }
  accept(id: string) {
    this.db.prepare('UPDATE messages SET accepted=1 WHERE id=?').run(id);
  }
  receipt(): Receipt | undefined {
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'").get()) {
      const row = this.db.prepare('SELECT body FROM usage WHERE id=1').get() as { body: string } | undefined;
      if (!row) return;
      const receipt: Receipt = JSON.parse(row.body);
      if (!receipt.costs) receipt.costs = this.legacyReceipt()?.costs ?? [];
      return receipt;
    }
    return this.legacyReceipt();
  }
  private legacyReceipt() {
    // Old journals contain per-turn counters only. A truncated page must never
    // be presented as the whole session. New writes checkpoint totals atomically.
    const page = this.page('', { limit: 500 });
    let result: Receipt | undefined;
    for (const message of page.messages) result = addReceipt(result, message);
    if (result && page.has_more) {
      result.total = publicTokenCounters(null);
      for (const cost of result.costs ?? []) cost.complete = false;
    }
    return result;
  }
  contextReceipt(): Receipt {
    // No transcript scan for a current receipt. Legacy history is a separate,
    // explicitly partial sample, never an estimate of the current window.
    let receipt: Receipt | undefined;
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='usage'").get()) {
      const body = this.db.prepare('SELECT body FROM usage WHERE id=1 AND length(CAST(body AS BLOB))<=16384').pluck().get();
      if (typeof body !== 'string') throw Error('用量记录异常');
      receipt = JSON.parse(body);
      if (receipt?.visible) return receipt;
    }
    const rows = this.db.prepare(`
      SELECT accepted, CASE WHEN length(CAST(body AS BLOB))<=65536 THEN body END AS body
      FROM messages ORDER BY seq DESC LIMIT 32
    `).iterate() as Iterable<{accepted:number;body:string|null}>;
    return {total:publicTokenCounters(null), last:publicTokenCounters(null), observed_at:null, ...receipt, history:countJournal(rows)};
  }
  save(message: AgentMessage, last?: Record<string, number | null>, model?: string, visible?:VisibleCounts) {
    const insert = () => Number(
      this.db.prepare('INSERT INTO messages(id,body) VALUES(?,?)').run(message.id, JSON.stringify(message))
        .lastInsertRowid,
    );
    if (message.phase === 'commentary' || !message.statistics?.tokens) return insert();
    return this.db.transaction(() => {
      const receipt = addReceipt(this.receipt(), message, last, model);
      if (receipt && visible) receipt.visible = visible;
      const sequence = insert();
      this.db.exec('CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
      this.db.prepare('INSERT OR REPLACE INTO usage VALUES(1, ?)').run(JSON.stringify(receipt));
      return sequence;
    }).immediate();
  }
  saveStartup(records: AgentMessage[]) {
    if (!records.length) return;
    this.db.exec('CREATE TABLE IF NOT EXISTS startup(id INTEGER PRIMARY KEY, body TEXT NOT NULL)');
    this.db.prepare('INSERT OR IGNORE INTO startup VALUES(1, ?)').run(JSON.stringify(records));
  }
  private startup(): AgentMessage[] {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='startup'").get()) return [];
    const body = this.db.prepare('SELECT body FROM startup WHERE id=1').pluck().get() as string | undefined;
    return body ? JSON.parse(body) : [];
  }
  page(generation: string, q: AgentHistoryQuery = {}) {
    const limit = Math.max(1, Math.min(q.limit || 60, 500));
    const cursor = q.after || q.before;
    const row = cursor
      ? (this.db.prepare('SELECT seq FROM messages WHERE accepted>=0 AND id=?').get(cursor) as { seq: number } | undefined)
      : undefined;
    const forward = !!q.after && !!row;
    const sql = forward ? 'seq>? ORDER BY seq ASC' : 'seq<? ORDER BY seq DESC';
    const records = this.db
      .prepare('SELECT seq,id,body FROM messages WHERE accepted>=0 AND ' + sql + ' LIMIT ?')
      .iterate(row?.seq ?? Number.MAX_SAFE_INTEGER, limit + 1);
    const messages: AgentMessage[] = [];
    let size = 0,
      has_more = false;
    for (const entry of records) {
      const { seq, id, body } = entry as { seq: number; id: string; body: string };
      if (messages.length === limit || (messages.length && size + body.length > 4 * 1024 * 1024)) {
        has_more = true;
        break;
      }
      size += body.length;
      const message: AgentMessage = JSON.parse(body);
      if (message.role === 'user' && !message.client_id && message.id.startsWith('user-'))
        message.client_id = message.id.slice(5);
      if (message.statistics) message.statistics.sequence = seq;
      messages.push({ ...message, id, sequence: seq });
    }
    if (!forward) messages.reverse();
    return {
      messages, has_more, reset: !!cursor && !row, available: true, generation,
      ...(q.includeContext && !cursor ? { startup_context: this.startup() } : {}),
    };
  }
  close() {
    this.db.close();
  }
}

export function storedContext(agent: string, c: AgentContext) {
  if (!c.nativeId) throw Error('原生会话未绑定');
  const log = new Journal(homeFor(agent,c.nativeId));
  try {
    log.binding(c,false);
    return log.contextReceipt();
  } finally { log.close(); }
}
// The report worker never upgrades journals or loads message content. Keep the
// same closing-reply boundary as addReceipt and reject a mismatched binding.
export function settledTurns(agent:string, c:AgentContext) {
  if (!c.nativeId || !NATIVE_SESSION_ID_RE.test(c.nativeId)) return [];
  const path=join(homeFor(agent,c.nativeId),'public.sqlite');
  if (!existsSync(path)) return [];
  const db=new Database(path,{readonly:true,fileMustExist:true,timeout:200});
  try {
    return db.transaction(()=>{
      const binding=db.prepare('SELECT owner,environment FROM binding').get() as Binding | undefined;
      if (!binding || binding.owner!==c.session.created_by_user_id || binding.environment!==c.session.agent_environment_id) return null;
      const rows=db.prepare(`SELECT json_object(
        'turn_id',coalesce(json_extract(body,'$.statistics.turn_id'),json_extract(body,'$.turn_id')),
        'item_at',coalesce(json_extract(body,'$.statistics.item_at'),json_extract(body,'$.timestamp')),
        'tokens',json_extract(body,'$.statistics.tokens'),'cost',json_extract(body,'$.statistics.cost'),
        'requests',json_extract(body,'$.statistics.requests'),'tool_calls',json_extract(body,'$.statistics.tool_calls'),
        'tool_rounds',json_extract(body,'$.statistics.tool_rounds'))
        FROM messages WHERE accepted>=0 AND json_extract(body,'$.role')='assistant'
          AND json_extract(body,'$.phase') IS NOT 'commentary' AND json_extract(body,'$.statistics.requests')>0
        ORDER BY seq LIMIT 10001`).pluck().all() as string[];
      if (rows.length>10000) return null;
      return rows.map(row=>JSON.parse(row) as SettledTurn);
    })();
  } finally { db.close(); }
}

export function storedReceipt(agent: string, c: AgentContext) {
  if (!c.nativeId || !NATIVE_SESSION_ID_RE.test(c.nativeId) || !existsSync(join(homeFor(agent, c.nativeId), 'public.sqlite'))) return;
  const log = new Journal(homeFor(agent, c.nativeId));
  try {
    log.binding(c);
    return log.receipt();
  } finally {
    log.close();
  }
}
export function storedModel(agent: string, c: AgentContext) {
  if (!c.nativeId) return;
  const log = new Journal(homeFor(agent, c.nativeId));
  try {
    const { model, effort } = log.binding(c);
    return { model, effort: effort ?? '' };
  } finally {
    log.close();
  }
}
// A live writer can append or reuse WAL frames without touching the main file.
// Check both identities around a verified page read, including checkpoint/removal.
export async function searchRevision(agent: string, context: AgentContext) {
  if (!context.nativeId || !NATIVE_SESSION_ID_RE.test(context.nativeId)) return;
  const path = join(homeFor(agent, context.nativeId), 'public.sqlite');
  const stamp = async (file: string) => {
    const s = await stat(file, { bigint: true });
    return `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}`;
  };
  const [main, wal] = await Promise.all([
    stamp(path),
    stamp(path + '-wal').catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    }),
  ]);
  return JSON.stringify([path, main, wal]);
}

export function readPage(agent: string, c: AgentContext, q: AgentHistoryQuery) {
  if (!c.nativeId || !NATIVE_SESSION_ID_RE.test(c.nativeId)) return null;
  const path = homeFor(agent, c.nativeId);
  if (!existsSync(join(path, 'public.sqlite'))) return null;
  const log = new Journal(path);
  try {
    log.binding(c);
    return log.page(c.nativeId, q);
  } finally {
    log.close();
  }
}
export function purge(agent: string, c: AgentContext) {
  if (!c.nativeId) return;
  const path = homeFor(agent, c.nativeId);
  if (!existsSync(path)) return;
  const log = new Journal(path);
  try {
    log.binding(c);
  } finally {
    log.close();
  }
  rmSync(path, { recursive: true, force: true });
}

// Verification is identical to the settlement reader. Never open an unbound native journal.
export function verifiedTrace(agent:string,c:AgentContext,read:NonNullable<import('./protocol.js').Driver['callTrace']>){
  if (!c.nativeId || !NATIVE_SESSION_ID_RE.test(c.nativeId)) return;
  const home=homeFor(agent,c.nativeId),path=join(home,'public.sqlite');
  if(!existsSync(path))return;
  const db=new Database(path,{readonly:true,fileMustExist:true,timeout:200});
  try{
    const b=db.prepare('SELECT owner,remote,environment FROM binding LIMIT 1').get() as Binding|undefined;
    if(b && b.owner===c.session.created_by_user_id && b.environment===c.session.agent_environment_id)return read(home,b.remote);
  } finally { db.close(); }
}
