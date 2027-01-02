import {tokenColumns} from '../db/statistics-storage.js';
import {hasStatisticsDatabase,statisticsSchema,statisticsSchemas,perSource} from '../db/statistics-database.js';
import {scanFacts,closeScanner} from './session-scanner.js';
export {startSessionStatistics} from './session-scanner.js';
import { createServiceWorker } from './service-worker.js';
import type { PriceRepairReply } from './price-repair-worker.js';
import { constants } from 'node:fs';
import { open, lstat, type FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { getDb } from '../db/index.js';
import { settledTotal } from './session-tab-usage.js';
import { agentDescriptors, agentForSession, getAgent } from './agents/index.js';
import { factId, factTime, consistentUsage } from './agents/session-fact-values.js';
import type {
  AgentSessionFactsPort, NativeSessionFact, NativeRequestFact, RequestDimensions, SessionAction, SessionActionState, SessionCacheDrop,
  SessionCoverageReason, SessionLifecycleFact, SessionMetadata, SessionMetadataDetails,
  SessionUsageIntervalPage, SessionUsageIntervalRow,
} from './agents/session-facts.js';
import type { AgentContext, AgentSession, AgentStatistics } from './agents/types.js';
import { activityContext, modelTotals, newProjection, projectProgress, projectSummary,
  SessionStatisticsProjection, type ProjectionSink, type SessionProjectionState } from './session-statistics-projection.js';
import { countRequest, emptyCounter, type StatisticsCounter } from './session-statistics-totals.js';
import { nativeConversationId } from './session-identity.js';
import { affectedUsageTabs,notifyTabUsage } from './session-tab-usage.js';
import { dailyUsageRecipients,notifyDailyUserUsage } from './user-daily-usage.js';
import {broadcastEphemeral,providerUsageEvent} from './event-store.js';
import {
  readTabRequestUsageReport, readUsageReportPage, usageFactsSql, registerUsageAggregate, registerUsageReportTime, tabUsageSourcesSql,
  type TabUsageReportQuery, type UsageReportPage, type UsageReportMetrics,
} from './session-usage-report.js';

const RECORD_MAX = 16 * 1024 * 1024;
const CHUNK = 256 * 1024;
const BATCH = 8 * 1024 * 1024;
const RECORDS = 4000;
const CHECKPOINT_PROJECTION_VERSION = 9;
const checkpointVersion = (codec: AgentSessionFactsPort) => codec.revision * 100 + CHECKPOINT_PROJECTION_VERSION;

interface SourceRow {
  file_id: string;
  codec_version: number;
  offset: number;
  length: number;
  stamp: string;
  first_anchor: string;
  end_anchor: string;
  skipping: number;
  caught_up: number;
  revision: number;
  adapter_state: string;
  projection_state: string;
  summary: string;
}
interface CachedFile {
  path: string;
  context: AgentContext;
}
interface Source {
  key: string;
  id: string;
  agent: string;
  environment: string;
  owner: string | null;
  codec: AgentSessionFactsPort;
  db: Database.Database;
}

const json = JSON.stringify;
const readJson = <T>(value: string): T => JSON.parse(value) as T;

function sourceFor(context: AgentContext): Source | null {
  const adapter = agentForSession(context.session);
  const codec = adapter.statistics.facts;
  const id = context.nativeId;
  if (!id || !codec) return null;
  const agent = adapter.descriptor.id;
  const environment = context.session.agent_environment_id || 'native';
  try {
    return {key: factId(agent, environment, id), agent, id, environment, codec, db: getDb(), owner: context.session.created_by_user_id ?? null};
  } catch {
    // File-only consumers can use the adapter without a platform database.
    return null;
  }
}
const rowFor = (source: Source) => source.db.prepare(
  `SELECT * FROM ${statisticsSchema(source.db,source.key)}.session_statistics_sources WHERE source=?`,
).get(source.key) as SourceRow | undefined;
const workKey = (source: Source) => json([source.db.name, source.key]);
const locks = new Map<string, Promise<void>>();
const listeners = new Map<string, Set<() => void>>();
const backlog = new Map<string, CachedFile>();
const backfills=new Set<Promise<void>>();
let stopping = false;
type Sweep = {checked:number;changed:number;failed:number;limited:boolean;bytes:number};
type Inventory = {iterator?:AsyncIterator<CachedFile|null>;idle:number;due:number;busy:boolean;pending:Map<string,CachedFile>};
const inventory = new Map<string, Inventory>();

function notify(source: Source) {
  for (const changed of listeners.get(workKey(source)) ?? []) changed();
}

function notifyProvider(source:Source){
  const environment=source.codec.providerEnvironment?.(source.environment);
  if(environment)broadcastEphemeral({type:providerUsageEvent,data:{agent:source.agent,environment}});
}

export function subscribeSessionFacts(context: AgentContext, changed: () => void) {
  const source = sourceFor(context);
  if (!source) return () => {};
  const key = workKey(source);
  const group = listeners.get(key) ?? new Set();
  listeners.set(key, group);
  group.add(changed);
  return () => {
    group.delete(changed);
    if (!group.size) listeners.delete(key);
  };
}

interface Batch {
  records: Array<{offset: number; bytes: Buffer; oversized?: boolean}>;
  end: number;
  skipping: boolean;
  caughtUp: boolean;
  incomplete: boolean;
}

async function readBatch(file: FileHandle, codec: AgentSessionFactsPort, start: number, size: number, skip: boolean, sweep?:Pick<Sweep,'bytes'>, recordLimit=RECORDS): Promise<Batch> {
  const records: Batch['records'] = [];
  let position = start, end = start, lineStart = start, pieces: Buffer[] = [];
  let length = 0, limit = RECORD_MAX, header = Buffer.alloc(0);
  let stop = false;
  while (position < size && !stop && (position - start < BATCH || length > 0)) {
    const chunk = Buffer.allocUnsafe(Math.min(recordLimit<RECORDS?32*1024:CHUNK, size - position));
    const {bytesRead} = await file.read(chunk, 0, chunk.length, position);
    if(sweep)sweep.bytes+=bytesRead;
    if (!bytesRead) break;
    for (let i = 0; i < bytesRead;) {
      const newline = chunk.indexOf(10, i);
      const complete = newline >= 0 && newline < bytesRead;
      const next = complete ? newline + 1 : bytesRead;
      const fragment = chunk.subarray(i, complete ? newline : next);
      if (!skip) {
        if (header.length < 1024 && fragment.length) {
          header = Buffer.concat([header,fragment.subarray(0,1024-header.length)]);
          limit = Math.min(RECORD_MAX, codec.recordLimit?.(header) ?? 512 * 1024);
        }
        length += fragment.length;
        if (length > limit) {
          records.push({offset: lineStart, bytes: header, oversized: true});
          skip = true;
          pieces = [];
          length = 0;
        } else if (fragment.length) pieces.push(fragment);
      }
      if (complete) {
        if (!skip && length) records.push({offset: lineStart, bytes: pieces.length === 1 ? pieces[0] : Buffer.concat(pieces, length)});
        end = position + next;
        lineStart = end;
        skip = false;
        pieces = [];
        length = 0;
        header = Buffer.alloc(0);
        if (records.length >= recordLimit || end - start >= BATCH) { stop = true; break; }
      } else if (skip) end = position + next;
      i = next;
    }
    position += bytesRead;
  }
  const caughtUp = end >= size || !stop && position >= size;
  return {records, end, skipping: skip, caughtUp, incomplete: caughtUp && (end < size || skip)};
}

async function anchor(file: FileHandle, start: number, size: number) {
  if (!size) return '';
  const bytes = Buffer.alloc(size);
  const {bytesRead} = await file.read(bytes, 0, size, start);
  return createHash('sha256').update(bytes.subarray(0, bytesRead)).digest('hex');
}

// These statements depend only on the database connection. Prepare once,
// outside the writer lock, including the receipt view and its triggers.
function prepareProjection(db:Database.Database,schema:string){
  const identity = db.prepare(`INSERT OR IGNORE INTO ${schema}.session_statistics_identities VALUES(?,?)`);
  // Match a native receipt within each physical shard. Joining two global
  // views would expand a single deduplication lookup to N squared joins.
  const priorReceipt=db.prepare(statisticsSchemas(db).map(part=>`SELECT 1 FROM ${part}.session_statistics_sources s
    JOIN ${part}.statistics_receipts r USING(source) WHERE s.agent=@agent AND s.native_id=@native AND s.source<>@key
    AND r.request_id=@id AND r.inherited IS NOT 1
    AND (@provider OR (r.at=@at AND ${tokenColumns.map(k=>'r.'+k+' IS @'+k).join(' AND ')}))`).join(' UNION ALL ')+' LIMIT 1');
  const request = db.prepare(`INSERT INTO ${schema}.session_statistics_requests SELECT ?1,?2,?3,?4,?5,?6,?7
    WHERE NOT EXISTS(SELECT 1 FROM ${schema}.statistics_receipts WHERE source=?1 AND request_id=?2 AND generation=?3)
    RETURNING request_id`);
  const readItem = db.prepare(`SELECT facts FROM ${schema}.statistics_message_details WHERE source=? AND item_id=?`);
  const saveItem = db.prepare(`INSERT INTO ${schema}.session_statistics_items VALUES(?,?,?,?,?)`);
  const event = db.prepare(`INSERT OR IGNORE INTO ${schema}.session_statistics_events VALUES(?,?,?,?,?,NULL,?)`);
  const anomaly = db.prepare(`INSERT OR IGNORE INTO ${schema}.session_statistics_cache_drops VALUES(?,?,?,?,?,?)`);
  const lookupModel = db.prepare(`SELECT counter FROM ${schema}.session_statistics_models WHERE source=? AND dimensions=?`);
  const saveModel = db.prepare(`INSERT OR REPLACE INTO ${schema}.session_statistics_models VALUES(?,?,?)`);
  return {identity,priorReceipt,request,readItem,saveItem,event,anomaly,lookupModel,saveModel};
}
const projections=new WeakMap<Database.Database,Map<string,ReturnType<typeof prepareProjection>>>();
function statementsFor(db:Database.Database,schema:string){
  let cache=projections.get(db);
  if(!cache)projections.set(db,cache=new Map());
  let statements=cache.get(schema);
  if(!statements)cache.set(schema,statements=prepareProjection(db,schema));
  return statements;
}

function projectionSink(source: Source, revision: number, generation: string): ProjectionSink & { flush: () => void; recentRequests: string[] } {
  const {db, key} = source;
  const {identity,priorReceipt,request,readItem,saveItem,event,anomaly,lookupModel,saveModel}=statementsFor(db,statisticsSchema(db,key));
  const models = new Map<string, StatisticsCounter>();
  const recent = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();
  const recentRequests: string[] = [];
  return {
    recentRequests,
    seen: (kind, id) => identity.run(key, kind + ':' + id).changes === 0,
    request(fact, offset, inputId, tools) {
      // Provider-specific identities already deduplicate across environments.
      // Other adapters require explicit request evidence and matching counters
      // and time. Synthetic legacy IDs cannot establish a cross-file match.
      const provider=source.codec.providerEnvironment?1:0;
      if(!fact.inherited&&(provider||fact.evidence==='request'&&fact.at&&fact.tokens)&&priorReceipt.get({
        agent:source.agent,native:source.id,key,id:fact.id,provider,at:fact.at,
        input_tokens:fact.tokens?.input_tokens??null,cached_input_tokens:fact.tokens?.cached_input_tokens??null,
        output_tokens:fact.tokens?.output_tokens??null,reasoning_output_tokens:fact.tokens?.reasoning_output_tokens??null,
        total_tokens:fact.tokens?.total_tokens??null,
      }))return false;
      const changed = !!request.get({1:key,2:fact.id,3:generation,4:offset,5:inputId,6:tools,7:json(fact)});
      if (changed && !fact.inherited && fact.at && fact.at >= recent) recentRequests.push(fact.id);
      return changed;
    },
    readItem(id) {
      const row = readItem.get(key, id) as {facts: string} | undefined;
      return row && readJson<AgentStatistics>(row.facts);
    },
    saveItem: stat => { saveItem.run(key, stat.message_id, stat.sequence, revision, json({...stat, revision})); },
    event: (fact, offset) => !!event.run(key, fact.id, fact.at, offset, 'native', json(fact)).changes,
    anomaly: (fact, offset) => {
      const anchor = fact.compaction_at ? 'compact:'+fact.compaction_at : fact.message_id ?? fact.current.input_id ?? '';
      anomaly.run(key, fact.id, anchor, fact.at, offset, json(fact));
    },
    model(fact, tools) {
      const dimensions = json(fact.dimensions);
      let counts = models.get(dimensions);
      if (!counts) {
        const row = lookupModel.get(key, dimensions) as {counter: string} | undefined;
        counts = row ? readJson<StatisticsCounter>(row.counter) : emptyCounter();
        models.set(dimensions, counts);
      }
      countRequest(counts, fact, tools);
      if (!consistentUsage(fact.tokens)) counts.gaps.missing_usage = (counts.gaps.missing_usage ?? 0) + 1;
    },
    flush() {
      for (const [dimensions, counter] of models) saveModel.run(key, dimensions, json(counter));
    },
  };
}

type ScanChanges={tab:boolean;recipients?:string[];tabs?:ReturnType<typeof affectedUsageTabs>};
export type ScanResult={bytes:number;changes?:ScanChanges;more:boolean;error?:string};
export type ScanRequest={session:AgentSession;nativeId:string;projectPath:string|null;actor?:string;path:string};
export async function scanStatisticsFile(context:AgentContext,path:string,schedule?:<T>(fn:()=>Promise<T>)=>Promise<T>):Promise<ScanResult>{
  const source=sourceFor(context);
  if(!source)throw Error('Statistics source unavailable');
  const result:ScanResult={bytes:0,more:false};
  const recentRequests:string[]=[];
  // Only one writer can own SQLite at a time. Keep writer batches short
  // and release the lock before another background slice.
  // Keep the existing first-read budget across commits. Returning after
  // just one slice would expose a truncated first page to the caller.
  const slice=schedule?16:RECORDS;
  for(let remaining=RECORDS;remaining>0&&result.bytes<BATCH;remaining-=slice){
    const bytes=result.bytes;
    const next=()=>{
      // A retry reads the same slice again. Charge its bytes only once.
      result.bytes=bytes;
      return scan(source,context,path,result,Math.min(slice,remaining),recentRequests);
    };
    result.more=await (schedule?schedule(next):next());
    if(!result.more||result.bytes===bytes)break;
  }
  if(result.changes&&recentRequests.length)result.changes.recipients=dailyUsageRecipients(source.db,source.key,recentRequests);
  if(result.changes?.tab)result.changes.tabs=affectedUsageTabs(source.key,source.agent,source.environment,source.id);
  return result;
}

async function scan(source: Source, context: AgentContext, path: string,result:ScanResult,recordLimit:number,recentRequests:string[]): Promise<boolean> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw Error('Statistics source is not a file');
    const {db, id, key, codec} = source;
    const old = rowFor(source);
    const fileId = json([stat.dev, stat.ino]);
    const stamp = json([stat.mtimeMs, stat.ctimeMs]);
    const version = checkpointVersion(codec);
    const sameFile = old?.file_id === fileId && old.codec_version === version && old.length <= stat.size;
    const sameVersion = sameFile && old.stamp === stamp && old.length === stat.size;
    if (sameVersion && old.caught_up) return false;
    let tabUsageChanged = false;
    const canAppend = sameFile && (sameVersion || old.length < stat.size &&
      old.first_anchor === await anchor(handle, 0, Math.min(256, old.offset)) &&
      old.end_anchor === await anchor(handle, Math.max(0, old.offset - 256), Math.min(256, old.offset)));
    const start = canAppend ? old.offset : 0;
    const batch = await readBatch(handle, codec, start, stat.size, !!(canAppend && old.skipping),result,recordLimit);
    const first = await anchor(handle, 0, Math.min(256, batch.end));
    const end = await anchor(handle, Math.max(0, batch.end - 256), Math.min(256, batch.end));
    const check = await handle.stat();
    // The current snapshot excludes bytes appended during this read. A
    // truncation or same-length rewrite makes that snapshot unsafe to commit.
    if (check.size < stat.size || check.size === stat.size && check.mtimeMs !== stat.mtimeMs)
      return true;
    const state = canAppend ? readJson<SessionProjectionState>(old.projection_state) : newProjection();
    if (!canAppend && old) state.replacingSource = true;
    let adapterState: unknown = canAppend ? readJson(old.adapter_state) : null;
    const prior = old ? readJson<SessionMetadata>(old.summary) : null;
    const receiptTime = batch.records.length ? new Date().toISOString() : prior?.observed_at ?? null;
    const extras: SessionCoverageReason[] = batch.caughtUp ? [] : ['backfill'];
    if (batch.incomplete) extras.push('incomplete_record');
    // Decode before BEGIN IMMEDIATE. No other source needs to wait for
    // JSON parsing or adapter-specific work while competing for a write.
    const facts:Array<[NativeSessionFact,number]>=[];
    let parentId:string|undefined;
    for(const record of batch.records){
      if(record.oversized){
        for(const fact of codec.oversized?.(record.bytes,context)??[{kind:'gap',reason:'unreadable_record'}] as const)
          facts.push([fact,record.offset]);
        continue;
      }
      let parsed:Record<string,any>;
      try {
        parsed=JSON.parse(record.bytes.toString('utf8'));
        if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw Error('Invalid record');
      } catch {
        facts.push([{kind:'gap',reason:'unreadable_record'},record.offset]);
        continue;
      }
      const decoded=codec.decode(parsed,{offset:record.offset,at:factTime(parsed.timestamp),context},adapterState);
      adapterState=decoded.state;
      if(record.offset===0&&decoded.usageParentId&&decoded.usageParentId!==id)parentId=decoded.usageParentId;
      for(const fact of decoded.facts)facts.push([fact,fact.source_offset??record.offset]);
    }
    const schema=statisticsSchema(db,key);
    statementsFor(db,schema);
    const apply = db.transaction(() => {
      // BEGIN IMMEDIATE reserves every attached database. Reserve only
      // the statistics writer before reading the current revision.
      if(hasStatisticsDatabase(db))db.exec(`UPDATE ${schema}.session_statistics_sources SET revision=revision WHERE 0`);
      const revision = Math.max(Date.now(), (rowFor(source)?.revision ?? 0) + 1);
      const generation = (canAppend ? prior?.generation : undefined) ?? factId('statistics', key, revision);
      if (!canAppend) {
        // Keep already observed receipts for lifetime consumption. Mutable
        // view projections are rebuilt from the new source generation.
        if (old) {
          db.prepare(`DELETE FROM ${schema}.statistics_native_parents WHERE source=?`).run(key);
          for (const table of ['items','identities','models','cache_drops'])
            db.prepare(`DELETE FROM ${schema}.session_statistics_${table} WHERE source=?`).run(key);
        } else {
          db.prepare(`INSERT INTO ${schema}.session_statistics_sources VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
            key, source.agent, id, source.environment, version, fileId, 0, 0, '', '', '', 0, 0, revision, '{}', '{}', '{}',
          );
        }
        db.prepare(`DELETE FROM ${schema}.session_statistics_events WHERE source=? AND evidence='native'`).run(key);
      }
      const sink = projectionSink(source, revision, generation);
      const projection = new SessionStatisticsProjection(state, sink);
      if(parentId)db.prepare(`INSERT INTO ${schema}.statistics_native_parents VALUES(?,?,?)`)
        .run(key,factId(source.agent,source.environment,parentId),parentId);
      for(const [fact,offset] of facts)projection.accept(fact,offset);
      sink.flush();
      if (state.replacingSource && batch.caughtUp) {
        const missing = db.prepare(`SELECT 1 FROM ${schema}.statistics_receipts WHERE source=? AND generation!=? LIMIT 1`)
          .get(key, generation);
        if (missing) state.reasons.push('source_replaced');
        delete state.replacingSource;
      }
      const summary = projectSummary(state, id, revision, receiptTime, extras);
      summary.generation = generation;
      const previous = old && readJson<SessionMetadata>(old.summary);
      tabUsageChanged = json([previous?.totals,previous?.status]) !== json([summary.totals,summary.status]);
      db.prepare(`UPDATE ${schema}.session_statistics_sources
        SET codec_version=?,file_id=?,offset=?,length=?,stamp=?,first_anchor=?,end_anchor=?,skipping=?,
          caught_up=?,revision=?,adapter_state=?,projection_state=?,summary=? WHERE source=?`).run(
        version, fileId, batch.end, stat.size, stamp, first, end, Number(batch.skipping),
        Number(batch.caughtUp), revision, json(adapterState ?? null), json(state), json(summary), key,
      );
      return sink.recentRequests;
    });
    recentRequests.push(...(hasStatisticsDatabase(db)?apply():apply.immediate()));
    result.changes={tab:tabUsageChanged||!!result.changes?.tab};
    return !batch.caughtUp || check.size > stat.size;
  } finally {
    await handle.close();
  }
}

function queue(source: Source, file: CachedFile) {
  if (stopping) return;
  const key = workKey(source);
  if (backlog.size < 128 || backlog.has(key)) backlog.set(key, file);
  if (backfills.size>=statisticsSchemas(source.db).length) return;
  const work = (async () => {
    while (backlog.size) {
      await new Promise<void>(resolve => setImmediate(resolve));
      const entry = backlog.entries().next().value;
      if (!entry) break;
      const [id, queued] = entry;
      backlog.delete(id);
      await updateSessionFacts(queued.context, queued.path).catch(() => {});
    }
  })().finally(() => { backfills.delete(work); });
  backfills.add(work);
}

/** Only the reader of this native binding or the shared collector advances its
 * checkpoint. Observer updates, request facts and aggregates commit together. */
export async function updateSessionFacts(context: AgentContext, path: string, background = true,sweep?:Sweep): Promise<boolean> {
  const source = sourceFor(context);
  if (!source) return false;
  const key = workKey(source);
  const existing = locks.get(key);
  if (existing) { await existing; return true; }
  const work = (async()=>{
    const {id,project_id,created_by_user_id,agent_environment_id,cli_type,mode}=context.session;
    // Pass only the binding. Never clone the launch environment, credentials
    // or conversation body into the queue.
    const result=await scanFacts(key,source.key,{
      session:{id,project_id,created_by_user_id,agent_environment_id,cli_type,mode,agent_id:source.agent},
      nativeId:source.id,projectPath:context.projectPath,path,
      actor:context.environmentAccess?context.actorUserId||created_by_user_id||undefined:undefined,
    },()=>scanStatisticsFile(context,path));
    if(result.error)throw Object.assign(Error('Session statistics unavailable'),{code:result.error});
    if(sweep)sweep.bytes+=result.bytes;
    if(result.changes){
      for(const user of result.changes.recipients??[])notifyDailyUserUsage(source.db,source.key,user);
      notifyProvider(source);
      notify(source);
      if(result.changes.tab)notifyTabUsage(source.key,source.agent,source.environment,source.id,result.changes.tabs);
    }
    if(result.more&&background)queue(source,{context,path});
  })();
  locks.set(key, work);
  try {
    await work;
    return true;
  } finally {
    if (locks.get(key) === work) locks.delete(key);
  }
}

export async function stopSessionStatistics() {
  stopping = true;
  backlog.clear();
  await Promise.allSettled([...locks.values(), ...backfills]);
  backlog.clear();
  for (const state of inventory.values()) await state.iterator?.return?.();
  inventory.clear();
  await closeScanner();
  stopping = false;
}

// The pricing scheduler awaits this one-shot worker before scheduling its next
// refresh. Wait for exit, including on cancellation, before closing the main DB.
export async function repairSessionPrices(signal: AbortSignal): Promise<number> {
  if (signal.aborted) return 0;
  const worker = createServiceWorker(import.meta.url, 'price-repair-worker', {}, 256);
  return new Promise<number>((resolve, reject) => {
    let changed: number | undefined;
    let failure: Error | undefined;
    let timer: NodeJS.Timeout;
    function cancel() {
      worker.postMessage('stop');
      clearTimeout(timer);
      timer = setTimeout(() => void worker.terminate(), 1500).unref();
    }
    timer = setTimeout(() => {
      failure = Object.assign(new Error('Price repair timed out'), {code:'PRICE_REPAIR_TIMEOUT'});
      cancel();
    }, 10 * 60_000).unref();
    signal.addEventListener('abort', cancel, {once:true});
    worker.on('message', (reply: PriceRepairReply) => {
      if ('changed' in reply) changed = reply.changed;
      else broadcastEphemeral({type:providerUsageEvent, data:reply});
    });
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (signal.aborted) resolve(changed ?? 0);
      else if (failure || code !== 0 || changed === undefined) reject(failure ?? new Error('Price repair interrupted'));
      else resolve(changed);
    });
  });
}

export async function collectSessionStatisticsInventory(signal: AbortSignal) {
  const results:Record<string,Sweep>={};
  const agents=agentDescriptors();
  const db=getDb();
  const upgrade=perSource(db,schema=>db.prepare(`UPDATE ${schema}.session_statistics_sources SET codec_version=? WHERE source=? AND codec_version=?`));
  const checkpoint=db.prepare('SELECT codec_version,file_id,stamp,length,caught_up FROM session_statistics_sources WHERE source=?');
  for (const {id} of agents) {
    const codec=getAgent(id).statistics.facts;
    if (!codec?.discover || signal.aborted) continue;
    const state:Inventory=inventory.get(id)??{idle:0,due:0,busy:false,pending:new Map()};
    if (state.due>Date.now()) continue;
    inventory.set(id,state);
    const sweep:Sweep=results[id]={checked:0,changed:0,failed:0,limited:true,bytes:0};
    const deadline=Date.now()+Math.floor(15_000/agents.length);
    const queued=[...state.pending.values()];
    const visited=new Set<string>();
    try {
      state.iterator??=codec.discover()[Symbol.asyncIterator]();
      while (!signal.aborted && Date.now()<deadline && sweep.checked<400 && sweep.bytes<4*BATCH) {
        const next=queued.length?{value:queued.shift(),done:false}:await state.iterator.next();
        if (next.done) {state.iterator=undefined;sweep.limited=state.pending.size>0;break;}
        const file=next.value;
        if (!file) break;
        if (visited.has(file.path)) continue;
        visited.add(file.path);
        state.pending.delete(file.path);
        sweep.checked++;
        try {
          const source=sourceFor(file.context);
          if(!source)continue;
          const stat=await lstat(file.path);
          if(!stat.isFile())continue;
          const old=checkpoint.get(source.key) as SourceRow|undefined;
          const unchanged=old?.caught_up && old.length===stat.size &&
            old.file_id===json([stat.dev,stat.ino]) && old.stamp===json([stat.mtimeMs,stat.ctimeMs]);
          if(unchanged && old.codec_version===checkpointVersion(codec))continue;
          if(codec.acceptInventoryFile && !codec.acceptInventoryFile(file.path))continue;
          if(unchanged && old.codec_version%100===CHECKPOINT_PROJECTION_VERSION &&
              codec.canReuseCheckpoint?.(Math.floor(old.codec_version/100),file.path)){
            upgrade(source.key).run(checkpointVersion(codec),source.key,old.codec_version);
            continue;
          }
          sweep.changed++;
          await updateSessionFacts(file.context,file.path,false,sweep);
          if(!(checkpoint.get(source.key) as SourceRow|undefined)?.caught_up && state.pending.size<128)
            state.pending.set(file.path,file);
        } catch { sweep.failed++; }
      }
    } catch { state.iterator=undefined;sweep.limited=false;sweep.failed++; }
    if(signal.aborted)break;
    state.busy ||= !!(sweep.changed || sweep.failed || state.pending.size);
    if(!sweep.limited){
      state.idle=state.busy?0:Math.min(4,state.idle+1);
      state.due=state.idle?Date.now()+Math.min(3600_000,300_000*2**state.idle):0;
      state.busy=false;
    }
    db.prepare(`INSERT INTO statistics_inventory(agent,success_at,result) VALUES(?,?,?)
      ON CONFLICT(agent) DO UPDATE SET result=excluded.result,success_at=COALESCE(excluded.success_at,success_at)`)
      .run(id,sweep.failed?null:new Date().toISOString(),json(sweep));
  }
  return results;
}

// Correlated primary-key probes avoid materializing all attached source
// tables just to check the revisions of one visible agent.
const reportStamp=`group_concat(t.source||':'||EXISTS(
  SELECT 1 FROM session_statistics_sources s WHERE s.source=t.source
)||hex((SELECT revision FROM statistics_report_versions v WHERE v.source=t.source)), ',' ORDER BY t.source)`;
const listSources=`
    WITH requested AS (
      SELECT json_extract(value,'$.id') AS id, json_extract(value,'$.project') AS project,
        json_extract(value,'$.owner') AS owner, json_extract(value,'$.source') AS source
      FROM json_each(?)
    ), sources AS (
      SELECT id,source FROM requested
      UNION
      SELECT r.id,h.source FROM requested r JOIN session_tab_usage_sources h
        ON h.tab_id=r.id AND h.project_id IS r.project AND h.owner_id IS r.owner AND h.source<>''
    )`;
export type ListUsageCache=Map<string,{revision:string;usage:UsageReportMetrics}>;

interface ListStatements {layout:string;stamps:Database.Statement;rows:Database.Statement;summaries:Database.Statement}
const listQueries=new WeakMap<Database.Database,ListStatements>();
export function prepareListUsage(db:Database.Database):ListStatements{
  const layout=statisticsSchemas(db).join();
  const hit=listQueries.get(db);
  if(hit?.layout===layout)return hit;
  registerUsageAggregate(db);
  const stamps=db.prepare(`${listSources}
      SELECT t.id,${reportStamp} AS revision FROM sources t GROUP BY t.id
    `);
  const rows=db.prepare(`${listSources}, tab_sources AS MATERIALIZED (SELECT DISTINCT source FROM sources),
    selected AS (${usageFactsSql(db,'lifetime')})
    SELECT sources.id,tab_usage_aggregate(json_set(fact,'$.report_tools',tool_calls),requests,tool_rounds) AS usage
    FROM selected CROSS JOIN sources USING(source)
    GROUP BY sources.id
  `);
  const summaries=db.prepare(
    "SELECT json_extract(requested.value,'$.id') AS id, s.summary FROM json_each(?) requested " +
    "JOIN session_statistics_sources s ON s.source=json_extract(requested.value,'$.source') " +
    "WHERE NOT EXISTS (SELECT 1 FROM statistics_receipts r WHERE r.source=s.source)",
  );
  const queries={layout,stamps,rows,summaries};
  listQueries.set(db,queries);
  return queries;
}

/** Aggregate the same retained, non-inherited requests as the agent usage report. */
export function readSessionListUsage(sessions: readonly (AgentSession & {id:string})[], cache?:ListUsageCache) {
  let requested = sessions.flatMap(session => {
    const adapter = agentForSession(session);
    const native = nativeConversationId(session);
    return native && adapter.statistics.facts
      ? [{id:session.id, project:session.project_id ?? null, owner:session.created_by_user_id ?? null,
        source:factId(adapter.descriptor.id, session.agent_environment_id || 'native', native)}]
      : [];
  });
  const db = getDb();
  const result=new Map<string,UsageReportMetrics>();
  for(const session of sessions){
    if(!agentForSession(session).statistics.settledTurns)continue;
    const usage=settledTotal(session);
    if(usage)result.set(session.id,usage);
  }
  if(!requested.length)return result;
  const queries=prepareListUsage(db);
  const versions=new Map<string,string>();
  // The worker pins one snapshot across version lookup and aggregation.
  if(cache&&db.inTransaction){
    const stamps=queries.stamps.all(json(requested)) as {id:string;revision:string}[];
    for(const {id,revision} of stamps){
      const hit=cache.get(id);
      if(hit?.revision===revision)result.set(id,hit.usage);
      else versions.set(id,revision);
    }
    requested=requested.filter(row=>!result.has(row.id));
  }
  if(!requested.length)return result;
  const rows = queries.rows.all(json(requested)) as {id:string;usage:string}[];
  for(const row of rows){
    const usage=readJson<UsageReportMetrics>(row.usage);
    result.set(row.id,usage);
    const revision=versions.get(row.id);
    if(cache&&revision&&revision.length+row.usage.length<=16384){
      cache.delete(row.id);
      if(cache.size>=256)cache.delete(cache.keys().next().value!);
      cache.set(row.id,{revision,usage});
    }
  }
  // Legacy summaries can predate individual saved request facts.
  const missing = requested.filter(row => !result.has(row.id));
  if(!missing.length)return result;
  const summaries = queries.summaries.all(json(missing)) as {id:string;summary:string}[];
  for (const row of summaries) {
    const {totals, status, reasons} = readJson<SessionMetadata>(row.summary);
    if (totals && (totals.tokens || totals.requests || totals.tool_calls || totals.cost))
      result.set(row.id, {...totals, shared_messages:1, complete:status==='complete', coverage:status, reasons});
  }
  return result;
}

export function readSessionMetadata(context: AgentContext, available = true): SessionMetadata | null {
  const source = sourceFor(context);
  if (!source) return null;
  const row = rowFor(source);
  let saved = row ? readJson<SessionMetadata>(row.summary) : projectSummary(newProjection(), source.id, 0, null,
    [available ? 'backfill' : 'source_unavailable']);
  // Older summaries marked every open turn pending, even after its receipt.
  if (row?.codec_version === checkpointVersion(source.codec) && saved.status === 'pending' && !saved.reasons.length) {
    const projection = readJson<SessionProjectionState>(row.projection_state);
    saved = {...projectSummary(projection, source.id, row.revision, saved.observed_at, []), generation: saved.generation};
  }
  if (available) {
    if (saved.status === 'pending' && !saved.reasons.length &&
        ['cancelled','failed','completed'].includes(context.session.status ?? ''))
      return {...saved, status:'partial', reasons:[...new Set([...saved.reasons,'ambiguous_boundary' as const])]};
    return saved;
  }
  if (saved.reasons.includes('source_unavailable')) return saved;
  return {...saved, status: saved.totals ? 'partial' : 'unavailable', reasons: [...saved.reasons, 'source_unavailable']};
}

/** Estimate the ordinary-input surcharge using the matching request's recorded rates. */
export function readSessionCacheMissCost(context: AgentContext, inputTokens: number, cachedTokens: number) {
  const source = sourceFor(context);
  if (!source) return null;
  const row = source.db.prepare(`
    SELECT json_extract(projection_state, '$.latest') AS request
    FROM session_statistics_sources
    WHERE source=? AND codec_version=? AND caught_up=1
  `).get(source.key, checkpointVersion(source.codec)) as {request:string|null} | undefined;
  if (!row?.request) return null;
  const request = readJson<NativeRequestFact>(row.request);
  const pricing = request.cache_input_pricing;
  if (request.inherited || !pricing || !request.cost?.complete ||
      request.tokens?.input_tokens !== inputTokens || request.tokens.cached_input_tokens !== cachedTokens) return null;
  const delta = pricing.uncached_per_token - pricing.cached_per_token;
  const amount = cachedTokens * delta;
  return Number.isFinite(amount) && amount >= 0 ? {amount, unit:request.cost.unit} : null;
}

export function readSessionProgress(context: AgentContext) {
  const source = sourceFor(context);
  const row = source && rowFor(source);
  if (!row || row.codec_version !== checkpointVersion(source.codec)) return null;
  const progress = projectProgress(readJson<SessionProjectionState>(row.projection_state));
  return progress && {...progress,revision:row.revision};
}

export function readSessionItemStatistics(context: AgentContext, items: Array<{id: string; offset: number}>): AgentStatistics[] {
  const source = sourceFor(context);
  if (!source || !items.length) return [];
  const lookup = source.db.prepare('SELECT facts FROM statistics_message_details WHERE source=? AND item_id=?');
  const byOffset = source.db.prepare("SELECT facts FROM statistics_message_details WHERE source=? AND position=? AND has_interval=1 LIMIT 1");
  return items.flatMap(item => {
    const row = (lookup.get(source.key, item.id) ?? byOffset.get(source.key, item.offset)) as {facts: string} | undefined;
    return row ? [readJson<AgentStatistics>(row.facts)] : [];
  });
}

export function readChangedSessionStatistics(context: AgentContext, since: number): AgentStatistics[] {
  const source = sourceFor(context);
  if (!source) return [];
  const where = since ? ' AND revision>?' : '';
  return (source.db.prepare("SELECT facts FROM statistics_message_details WHERE source=? AND has_interval=1"+where+
    ' ORDER BY position DESC LIMIT 160').all(...(since ? [source.key, since] : [source.key])) as {facts: string}[])
    .reverse().map(row => readJson<AgentStatistics>(row.facts));
}

interface IntervalAnchor { position: number; item_id: string }
interface IntervalProjection extends IntervalAnchor {
  facts: string;
  kind: 'final' | 'progress' | 'item';
  segment_id: string | null;
  last_item: number | null;
}
type IntervalCursor = [number, string, IntervalProjection['kind']];
export interface SessionUsagePageQuery {
  parent?: string;
  before?: IntervalCursor;
}
export interface TabUsagePageQuery extends SessionUsagePageQuery {
  source?: string;
}
type IntervalSource = Pick<Source,'db'|'key'>;
interface TabIntervalRoot {
  historical: boolean;
  copiedFrom: string | null;
  copiedThrough: number | null;
}
interface IntervalLevel { rows: SessionUsageIntervalRow[]; before: IntervalCursor | null }

const finalBoundary = "is_final=1";
const upperBound = {position: Number.MAX_SAFE_INTEGER, item_id: ''};
const lowerBound = {position:-1, item_id:''};

function previousFinal(source: IntervalSource, before: IntervalAnchor): IntervalAnchor {
  return source.db.prepare(`SELECT position,item_id FROM statistics_message_details WHERE source=@source
    AND ${finalBoundary} AND (position,item_id) < (@position,@item_id) ORDER BY position DESC,item_id DESC LIMIT 1`)
    .get({source:source.key,...before}) as IntervalAnchor | undefined ?? lowerBound;
}

function intervalWithin(alias: string) {
  return `${alias}.source=@source AND (${alias}.position,${alias}.item_id) > (@low,@low_id)
    AND (${alias}.position,${alias}.item_id) <= (@high,@high_id)`;
}

function intervalChildren(source: IntervalSource, parent: string) {
  const [kind, boundary, segment] = parent.split(':');
  const rootId = kind === 'final' ? boundary : kind === 'progress' ? boundary : 'open';
  const upper = rootId === 'open' ? upperBound :
    source.db.prepare(`SELECT position,item_id FROM statistics_message_details
      WHERE source=? AND item_id=? AND ${finalBoundary}`).get(source.key, rootId) as IntervalAnchor | undefined;
  if (!upper) return null;
  const lower = previousFinal(source, upper);
  const segmentId = (alias: string) => `${alias}.segment_id`;
  // Multiple Items can carry snapshots of a Progress. Choose the latest one.
  const progress = `WITH progress AS (
    SELECT i.position,i.item_id,i.facts,'progress' kind,${segmentId('i')} segment_id,
      (SELECT MAX(s.position) FROM statistics_message_details s WHERE ${intervalWithin('s')}
        AND s.progress_id=${segmentId('i')}) last_item
    FROM statistics_message_details i WHERE ${intervalWithin('i')} AND ${segmentId('i')} IS NOT NULL
      AND i.item_id=(SELECT s.item_id FROM statistics_message_details s WHERE s.source=i.source
        AND ${segmentId('s')}=${segmentId('i')} ORDER BY s.revision DESC,s.position DESC,s.item_id DESC LIMIT 1)
  )`;
  const member = "i.progress_id=p.segment_id";
  const items = `SELECT i.position,i.item_id,i.facts,'item' kind,NULL segment_id,NULL last_item
    FROM statistics_message_details i WHERE ${intervalWithin('i')} AND i.has_interval=1`;
  const select = kind === 'progress'
    ? `${items} AND EXISTS(SELECT 1 FROM progress p WHERE p.segment_id=@segment AND ${member})`
    : `SELECT p.position,p.item_id,p.facts,p.kind,p.segment_id,
      p.last_item FROM progress p
      UNION ALL ${items} AND NOT EXISTS(SELECT 1 FROM progress p WHERE ${member})`;
  return {progress, select, rootId, params:{
    low:lower.position,low_id:lower.item_id,high:upper.position,high_id:upper.item_id,
    ...(kind === 'progress' ? {segment} : {}),
  }};
}

export function readSessionUsageIntervals(context: AgentContext, {parent,before}:SessionUsagePageQuery={}): SessionUsageIntervalPage | null {
  const source = sourceFor(context);
  if (!source) return null;
  const saved = rowFor(source);
  const generation = saved ? readJson<SessionMetadata>(saved.summary).generation : undefined;
  const page = {native_id:source.id,generation,revision:saved?.revision ?? 0};
  if (saved?.codec_version !== checkpointVersion(source.codec)) return {...page,rows:[],next_before:null};
  const level = readUsageLevel(source,{parent,before});
  return {...page,rows:level.rows,next_before:level.before && json(level.before)};
}

function readUsageLevel(source: IntervalSource, {parent,before}:SessionUsagePageQuery,
  limit=50, tabRoot?: TabIntervalRoot): IntervalLevel {
  const children = parent ? intervalChildren(source, parent) : null;
  if (parent && !children) return {rows:[], before:null};
  const copy = tabRoot?.copiedFrom && tabRoot.copiedThrough!=null
    ? {original:tabRoot.copiedFrom,through:tabRoot.copiedThrough} : null;
  const copiedItem = (terminal: boolean) => copy ? `AND NOT (
    i.position<=@through AND EXISTS (
      SELECT 1 FROM statistics_message_details original WHERE original.source=@original AND original.item_id=i.item_id
        ${terminal ? 'AND '+finalBoundary : ''}
    )
  )` : '';
  const select = children?.select ?? `SELECT position,item_id,facts,'final' kind,NULL segment_id,NULL last_item
    FROM statistics_message_details i WHERE source=@source AND ${finalBoundary} ${copiedItem(true)}`;
  const cursor = before ? 'WHERE (position,item_id,kind) < (@cursor_position,@cursor_id,@cursor_kind)' : '';
  const results = source.db.prepare(`${children?.progress ?? ''} SELECT * FROM (${select}) ${cursor}
    ORDER BY position DESC,item_id DESC,kind DESC LIMIT @limit`)
    .all({source:source.key,limit:limit+1,...copy,...children?.params,...(before ? {
      cursor_position:before[0],cursor_id:before[1],cursor_kind:before[2],
    } : {})}) as IntervalProjection[];
  const rows: SessionUsageIntervalRow[] = [];
  if (!parent && !before) {
    // Copied Finals still separate the original prefix from this binding's open tail.
    const latest = (copy ? previousFinal(source,upperBound) : results[0]) ?? lowerBound;
    const open = source.db.prepare(`SELECT facts FROM statistics_message_details i WHERE source=@source
      AND (position,item_id) > (@position,@item_id) ${copiedItem(false)} ORDER BY position DESC,item_id DESC LIMIT 1`)
      .get({source:source.key,position:latest.position,item_id:latest.item_id,...copy}) as {facts:string}|undefined;
    if (open) {
      const stat = readJson<AgentStatistics>(open.facts);
      rows.push({id:'open',kind:'open',at:tabRoot?.historical ? stat.segment?.last_request_at ?? stat.item_at ?? stat.segment?.end_at ?? stat.segment?.start_at ?? null : null,
        usage:null,expandable:true,...(tabRoot?.historical ? {historical:true} : {})});
    }
  }
  // The native-only reader has always included the open tail in addition to its Final page.
  const take = limit - (tabRoot ? rows.length : 0);
  rows.push(...results.slice(0,take).map((row):SessionUsageIntervalRow => {
    const stat = readJson<AgentStatistics>(row.facts);
    if (row.kind === 'progress') {
      const {id,end_at,start_at,last_request_at,elapsed_ms,end_reason,...usage} = stat.segment!;
      return {id:`progress:${children!.rootId}:${id}`,kind:row.kind,at:last_request_at ?? end_at ?? start_at,usage:{...usage,shared_messages:1},
        expandable:row.last_item!==null||!!usage.unassigned};
    }
    if (row.kind === 'final') {
      const {end_at,start_at,elapsed_ms,...usage} = stat.conclusion!;
      return {id:`final:${row.item_id}`,kind:row.kind,at:end_at,usage,expandable:true};
    }
    return {id:`item:${row.item_id}`,kind:row.kind,at:stat.item_at ?? stat.conclusion?.end_at ?? null,
      ...(stat.conclusion ? {phase:'final' as const} : {}),usage:stat.interval!,expandable:false};
  }));
  if (parent?.startsWith('progress:') && children && !before) {
    const row = source.db.prepare(`${children.progress} SELECT facts FROM progress WHERE segment_id=@segment`)
      .get({source:source.key,...children.params}) as {facts:string}|undefined;
    const tail = row && readJson<AgentStatistics>(row.facts).segment?.unassigned;
    if (tail) rows.unshift({id:parent+':unassigned',kind:'unassigned',at:null,usage:tail,expandable:false});
  }
  const last = results[take-1];
  const next: IntervalCursor = last ? [last.position,last.item_id,last.kind] : [upperBound.position,'~','final'];
  return {rows,before:results.length>take ? next : null};
}

const tabIntervalBindings = `${tabUsageSourcesSql}, ordered AS MATERIALIZED (
    SELECT s.source, s.source=@current AS active, s.source AS sequence, COALESCE((
      SELECT occurred_at FROM session_statistics_events e WHERE e.source=s.source AND e.evidence='platform'
        AND e.owner_id IS @owner AND json_extract(e.fact,'$.platform_session_id')=@tab
        AND json_extract(e.fact,'$.action') IN ('create','resume') AND json_extract(e.fact,'$.state')='accepted'
      ORDER BY occurred_at LIMIT 1
    ),(
      SELECT occurred_at FROM session_statistics_events e WHERE e.source=s.source AND e.occurred_at IS NOT NULL
      ORDER BY occurred_at LIMIT 1
    ),'') AS started,
    (SELECT MAX(r.position) FROM statistics_receipts r
      WHERE r.source=s.source AND r.generation=json_extract(s.summary,'$.generation')
        AND r.inherited=1) AS copiedThrough,
    (SELECT original.source FROM session_statistics_events e
      JOIN session_statistics_sources original ON original.agent=s.agent
        AND original.native_id=json_extract(e.fact,'$.related_native_id')
      JOIN tab_sources origin ON origin.source=original.source
      WHERE e.source=s.source AND e.evidence='platform' AND e.owner_id IS @owner
        AND json_extract(e.fact,'$.platform_session_id')=@tab
        AND json_extract(e.fact,'$.action')='environment' AND json_extract(e.fact,'$.state')='completed'
        AND original.source<>s.source
      ORDER BY e.occurred_at DESC LIMIT 1) AS copiedFrom
    FROM tab_sources t JOIN session_statistics_sources s ON s.source=t.source
    WHERE EXISTS (SELECT 1 FROM statistics_messages i WHERE i.source=s.source)
  )`;

/** Read previous bindings from their saved projections, independently of the native files. */
export function readTabUsageIntervals(context: AgentContext, {source,parent,before}:TabUsagePageQuery): SessionUsageIntervalPage | null {
  const current = sourceFor(context);
  if (!current) return null;
  const {db,key} = current;
  const saved = rowFor(current);
  const page = {native_id:current.id,generation:saved && readJson<SessionMetadata>(saved.summary).generation,revision:saved?.revision ?? 0};
  const scope = {current:key,tab:context.session.id??null,project:context.session.project_id??null,owner:current.owner};
  if (parent) {
    if (!source || !db.prepare(tabUsageSourcesSql+'SELECT 1 FROM tab_sources WHERE source=@source').get({...scope,source}))
      return null;
    const level = readUsageLevel({db,key:source},{parent,before});
    return {...page,rows:level.rows.map(row=>({...row,id:source+':'+row.id})),
      next_before:level.before && json([source,level.before])};
  }
  const sources = db.prepare(`${tabIntervalBindings}
  SELECT source,copiedFrom,copiedThrough FROM ordered
  WHERE @source IS NULL OR (active,started,sequence) <= (
    SELECT active,started,sequence FROM ordered WHERE source=@source
  )
  ORDER BY active DESC,started DESC,sequence DESC LIMIT 51`).all({...scope,source:source??null}) as Array<Pick<TabIntervalRoot,'copiedFrom'|'copiedThrough'> & {source:string}>;
  if (source && sources[0]?.source !== source) return null;
  const rows: SessionUsageIntervalRow[] = [];
  for (const [index,binding] of sources.slice(0,50).entries()) {
    const id = binding.source;
    const level = readUsageLevel({db,key:id},{before:id===source ? before : undefined},50-rows.length,
      {...binding,historical:id!==key});
    rows.push(...level.rows.map(row=>({...row,id:id+':'+row.id})));
    if (level.before || rows.length >= 50) {
      const next = sources[index+1]?.source;
      const next_before = level.before ? json([id,level.before]) : next ? json([next,null]) : null;
      return {...page,rows,next_before};
    }
  }
  const next = sources[50]?.source;
  return {...page,rows,next_before:next ? json([next,null]) : null};
}

// Decoding a file requires a codec; reading already recorded requests does not.
export function reportSource(context: AgentContext):{db:Database.Database;key:string;owner:string|null}|null {
  if (!context.nativeId) return null;
  const agent = agentForSession(context.session).descriptor.id;
  const key = factId(agent, context.session.agent_environment_id || 'native', context.nativeId);
  return {db:getDb(), key, owner:context.session.created_by_user_id ?? null};
}

/** Read in the same transaction as the aggregate, including retained bindings
 * without receipts and sources predating the revision triggers. */
export function tabReportRevision(context: AgentContext) {
  // A separate journal can advance without updating the native receipt revision.
  if (agentForSession(context.session).statistics.settledTurns) return null;
  const current=reportSource(context);
  if(!current)return null;
  const {db,key}=current;
  const scope={current:key,tab:context.session.id??null,project:context.session.project_id??null,owner:current.owner};
  return db.prepare(tabUsageSourcesSql+`
    SELECT ${reportStamp} FROM tab_sources t`).pluck().get(scope) as string;
}

/** Sort and filter across every retained binding. Expand historical rows through the same scoped ids. */
export function readTabUsageReport(context: AgentContext, query: TabUsageReportQuery): UsageReportPage | null {
  const current=reportSource(context);
  if (!current) return null;
  const {db,key}=current;
  const scope={current:key,tab:context.session.id??null,project:context.session.project_id??null,owner:current.owner};
  if (query.view!=='interval') {
    const turns=agentForSession(context.session).statistics.settledTurns?.(context);
    return turns===null ? null : readTabRequestUsageReport(db,scope,query,turns);
  }
  if (query.parent) {
    const match=/^([a-f0-9]{32}):(open|final:[a-f0-9]{32}|progress:(?:open|[a-f0-9]{32}):\d+)$/.exec(query.parent);
    if (!match) return null;
    const [,source,parent]=match;
    if (!db.prepare(tabUsageSourcesSql+'SELECT 1 FROM tab_sources WHERE source=@source').get({...scope,source})) return null;
    const children=intervalChildren({db,key:source},parent);
    if (!children) return {rows:[],next_offset:null};
    const stamp=`CASE WHEN kind='progress'
      THEN COALESCE(json_extract(facts,'$.segment.last_request_at'),json_extract(facts,'$.segment.end_at'),json_extract(facts,'$.segment.start_at'))
      ELSE COALESCE(json_extract(facts,'$.item_at'),json_extract(facts,'$.conclusion.end_at')) END`;
    const parentTail=parent.startsWith('progress:') ? `
      UNION ALL SELECT @parentId||':unassigned','unassigned',NULL,NULL,position,
        json_extract(facts,'$.segment.unassigned'),NULL,0
      FROM progress WHERE segment_id=@segment AND json_type(facts,'$.segment.unassigned')='object'
    ` : '';
    const sql=`${children.progress}, intervals AS (
      SELECT @source||':'||CASE WHEN kind='progress' THEN 'progress:'||@rootId||':'||segment_id ELSE 'item:'||item_id END AS id,
        kind,${stamp} AS at,NULL AS label,position,
        CASE WHEN kind='progress' THEN json_set(json_extract(facts,'$.segment'),'$.shared_messages',1)
          ELSE json_extract(facts,'$.interval') END AS usage,
        CASE WHEN kind='item' AND json_type(facts,'$.conclusion')='object' THEN 'final' END AS phase,
        kind='progress' AND (last_item IS NOT NULL OR json_type(facts,'$.segment.unassigned')='object') AS expandable
      FROM (${children.select})${parentTail}
    ), report_rows AS (
      SELECT *,NULL AS detail,json_object('id',id,'kind',kind,'at',at,'usage',json(usage),'phase',phase,
        'expandable',json(CASE WHEN expandable THEN 'true' ELSE 'false' END)) AS payload FROM intervals
    )`;
    return readUsageReportPage(db,sql,{source,rootId:children.rootId,parentId:query.parent,...children.params},query,
      {filter:false,defaultOrder:"kind='unassigned' DESC,position DESC,id DESC"});
  }
  registerUsageReportTime(db,query.timezone);
  const copied=(terminal:boolean)=>`NOT (
    b.copiedFrom IS NOT NULL AND b.copiedThrough IS NOT NULL AND i.position<=b.copiedThrough
    AND EXISTS (SELECT 1 FROM statistics_messages original WHERE original.source=b.copiedFrom
      AND original.item_id=i.item_id ${terminal?'AND '+finalBoundary:''})
  )`;
  // Seek from each retained source into its local indexes. While walking
  // backwards, a final (even a copied one) closes every earlier open item.
  const intervals=statisticsSchemas(db).map(schema=>`
    SELECT b.source||':final:'||i.item_id AS id,'final' AS kind,json_extract(i.facts,'$.conclusion.end_at') AS at,
      json_extract(i.facts,'$.conclusion') AS usage,0 AS historical
    FROM ordered b CROSS JOIN ${schema}.statistics_message_details i ON i.source=b.source
    WHERE ${finalBoundary} AND ${copied(true)}
    UNION ALL
    SELECT b.source||':open','open',
      COALESCE(json_extract(i.facts,'$.segment.last_request_at'),json_extract(i.facts,'$.item_at'),
        json_extract(i.facts,'$.segment.end_at'),json_extract(i.facts,'$.segment.start_at')),
      NULL,b.source<>@current
    FROM ordered b CROSS JOIN ${schema}.statistics_message_details i ON i.source=b.source AND i.is_final IS NOT 1 AND i.item_id=(
      SELECT i.item_id FROM ${schema}.statistics_messages i
      WHERE i.source=b.source AND (i.is_final=1 OR ${copied(false)})
      ORDER BY i.position DESC,i.item_id DESC LIMIT 1
    )
  `).join(' UNION ALL ');
  const sql=`${tabIntervalBindings}, intervals AS MATERIALIZED (${intervals}  ), report_rows AS (
    SELECT *,NULL AS label,NULL AS detail,json_object('id',id,'kind',kind,'at',at,'usage',json(usage),
      'historical',json(CASE WHEN historical THEN 'true' ELSE 'false' END),'expandable',json('true')) AS payload
    FROM intervals
    WHERE (@from IS NULL OR tab_usage_period(at,'day')>=@from) AND
      (@to IS NULL OR (at IS NOT NULL AND tab_usage_period(at,'day')<=@to))
  )`;
  return readUsageReportPage(db,sql,{...scope,from:query.from??null,to:query.to??null},query);
}

export function readSessionCacheDrops(context: AgentContext, messageIds: string[], compactionTimes: string[] = [], inputIds: string[] = []): SessionCacheDrop[] {
  const source = sourceFor(context);
  if (!source) return [];
  const query = source.db.prepare('SELECT fact FROM session_statistics_cache_drops WHERE source=? AND input_id=?');
  const anchors = new Set([...messageIds,...compactionTimes.flatMap(at => {
    const timestamp = factTime(at);
    return timestamp ? ['compact:'+timestamp] : [];
  })]);
  const byInput = source.db.prepare(`SELECT fact FROM session_statistics_cache_drops WHERE source=?
    AND json_extract(fact, '$.current.input_id')=?`);
  const drops = new Map<string, SessionCacheDrop>();
  const rows = [...Array.from(anchors, id => query.all(source.key, id)),
    ...inputIds.map(id => byInput.all(source.key, id))].flat() as {fact: string}[];
  for (const row of rows) {
    const drop = readJson<SessionCacheDrop>(row.fact);
    drops.set(drop.id, drop);
  }
  return [...drops.values()];
}

export function readRecentSessionCacheDrops(context: AgentContext): SessionCacheDrop[] {
  const source = sourceFor(context);
  if (!source) return [];
  return (source.db.prepare('SELECT fact FROM session_statistics_cache_drops WHERE source=? ORDER BY occurred_at DESC,position DESC LIMIT 160')
    .all(source.key) as {fact: string}[]).map(row => readJson<SessionCacheDrop>(row.fact));
}

export function readSessionMetadataDetails(
  context: AgentContext, available: boolean, cursor: {event?: string; cache?: string} = {},
): SessionMetadataDetails | null {
  const source = sourceFor(context);
  const summary = readSessionMetadata(context, available);
  if (!source || !summary) return null;
  const {db, key} = source;
  const models = (db.prepare('SELECT dimensions,counter FROM session_statistics_models WHERE source=?').all(key) as Array<{
    dimensions: string; counter: string;
  }>).map(row => modelTotals(readJson<RequestDimensions>(row.dimensions), readJson(row.counter)))
    .sort((a, b) => b.requests - a.requests);

  const events = db.prepare(`SELECT id,fact FROM session_statistics_events e WHERE source=@source AND (evidence='native' OR owner_id IS @owner) AND (
    @id IS NULL OR (COALESCE(e.occurred_at,''),e.position,e.id) <
      (SELECT COALESCE(occurred_at,''),position,id FROM session_statistics_events WHERE source=@source AND id=@id)
    ) ORDER BY COALESCE(occurred_at,'') DESC, position DESC, id DESC LIMIT 51`).all({source: key, id: cursor.event ?? null, owner:source.owner}) as Array<{id: string; fact: string}>;
  const drops = db.prepare(`SELECT id,fact FROM session_statistics_cache_drops d WHERE source=@source AND (
    @id IS NULL OR (d.occurred_at,d.position,d.id) < (SELECT occurred_at,position,id FROM session_statistics_cache_drops WHERE source=@source AND id=@id)
    ) ORDER BY occurred_at DESC,position DESC,id DESC LIMIT 51`).all({source: key, id: cursor.cache ?? null}) as Array<{id: string; fact: string}>;
  return {
    summary, models, events: events.slice(0, 50).map(row => readJson(row.fact)),
    cache_drops: drops.slice(0, 50).map(row => readJson(row.fact)),
    next_event: events.length > 50 ? events[49].id : null,
    next_cache_drop: drops.length > 50 ? drops[49].id : null,
  };
}

export function sessionFactsEnabled(context: AgentContext): boolean {
  return !!sourceFor(context);
}

type PlatformEvent = SessionLifecycleFact & {at:string};
type OperationFacts = Partial<Pick<SessionLifecycleFact, 'message_id' | 'client_id' | 'turn_id' | 'related_native_id' | 'dimensions'>>;
export function beginSessionAction(context: AgentContext, action: SessionAction, details: OperationFacts = {}) {
  const source = sourceFor(context);
  if (!source) return (_state: SessionActionState, _details?: OperationFacts, _afterCommit?:Array<()=>void>) => {};
  const operationId = randomUUID();
  const binding = context.session;
  const append = (state: SessionActionState, more: OperationFacts = {}, afterCommit?:Array<()=>void>) => {
    const at = new Date().toISOString();
    const projection=state==='requested' ? lifecycleQueries(source).projection.get(source.key) as string|undefined : undefined;
    const execution=projection ? activityContext(readJson<SessionProjectionState>(projection)) : undefined;
    const fact: PlatformEvent = {
      id: factId(operationId, state), at, action, state, evidence: 'platform',
      ...(binding.project_id && state==='accepted' && (action==='create'||action==='resume') ? {platform_project_id:binding.project_id} : {}),
      operation_id: operationId, platform_session_id: binding.id, ...details, ...more, ...(execution ? {execution} : {}),
    };
    const changed=lifecycleQueries(source).write(source,fact,context.actorUserId??null,binding.project_id??null);
    const publish=()=>{
      if(changed && state==='accepted' && (action==='create'||action==='resume'))notifyProvider(source);
      notify(source);
    };
    if(afterCommit)afterCommit.push(publish);else publish();
  };
  append('requested');
  return append;
}

export function recordSessionBinding(session: AgentSession, nativeId: string, previous: string | null, afterCommit?:Array<()=>void>) {
  const source = sourceFor({session, projectPath: session.project_path ?? null, nativeId});
  if (!source || nativeId === previous) return;
  const at = new Date().toISOString();
  const fact: PlatformEvent = {
    id: factId('bind', session.id, nativeId), at, action: previous ? 'resume' : 'create',
    state: 'accepted', evidence: 'platform', platform_session_id: session.id,
    ...(session.project_id ? {platform_project_id: session.project_id} : {}),
    ...(previous ? {related_native_id: previous} : {}),
  };
  const changed=lifecycleQueries(source).write(source,fact,null,null);
  const publish=()=>{
    if(changed)notifyProvider(source);
    if(changed || source.db.prepare('SELECT 1 FROM statistics_native_parents WHERE parent_source=?').get(source.key))
      notifyDailyUserUsage(source.db, source.key);
  };
  if(afterCommit)afterCommit.push(publish);else publish();
}

// Reuse statements only within one connection and physical shard. Commit
// the event, optional input attribution and revision together before notifying.
function prepareLifecycle(db:Database.Database,schema:string){
  const projection=db.prepare(`SELECT projection_state FROM ${schema}.session_statistics_sources
    WHERE source=? AND caught_up=1`).pluck();
  const event=db.prepare(`INSERT OR IGNORE INTO ${schema}.session_statistics_events
    SELECT ?,?,?,COALESCE(MAX(position),0)+1,'platform',?,?
    FROM ${schema}.session_statistics_events WHERE source=? AND evidence='platform' AND occurred_at=?`);
  const revise=db.prepare(`UPDATE ${schema}.session_statistics_sources
    SET revision=max(?,revision+1),summary=json_set(summary,'$.revision',max(?,revision+1))
    WHERE source=?`);
  const attempt=db.prepare(`INSERT INTO ${schema}.statistics_input_attempts VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(source,operation) DO UPDATE SET state=excluded.state`);
  const write=db.transaction((source:Source,fact:PlatformEvent,actor:string|null,project:string|null)=>{
    event.run(source.key,fact.id,fact.at,source.owner,json(fact),source.key,fact.at);
    if(fact.action==='input'&&source.codec.inputAttribution)
      attempt.run(source.key,fact.operation_id,actor,project,fact.client_id??null,fact.message_id??null,Date.parse(fact.at),fact.state);
    const now=Date.now();
    return revise.run(now,now,source.key).changes;
  });
  return {projection,write};
}
const lifecycleByShard=new WeakMap<Database.Database,Map<string,ReturnType<typeof prepareLifecycle>>>();
function lifecycleQueries({db,key}:Source){
  let cache=lifecycleByShard.get(db);
  if(!cache)lifecycleByShard.set(db,cache=new Map());
  const schema=statisticsSchema(db,key);
  let query=cache.get(schema);
  if(!query)cache.set(schema,query=prepareLifecycle(db,schema));
  return query;
}

/** Stop/flush callers advance all complete records before they allow a native
 * history deletion. A missing source has no new records to publish. */
export async function flushSessionFactsBeforeDelete(context: AgentContext, locatedPath?: string) {
  const source = sourceFor(context);
  if (!source) return;
  const path = locatedPath ?? await agentForSession(context.session).history.file?.locate(context);
  if (!path) return;
  const expiry = Date.now() + 30_000;
  const key = workKey(source);
  backlog.delete(key);
  for (;;) {
    try {
      await updateSessionFacts(context, path, false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const row = rowFor(source);
    if (row?.caught_up) {
      const summary=readJson<SessionMetadata>(row.summary);
      if (summary.reasons.includes('incomplete_record')) throw Error('原生历史还有未写完的记录，用量已保存，原始历史已保留');
      return;
    }
    if (Date.now() >= expiry) throw Error('用量尚未持久化，原始历史已保留');
  }
}
