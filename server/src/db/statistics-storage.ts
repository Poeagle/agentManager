import type Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

// Persisted codec v1. Keep this dictionary immutable when adding a new codec.
const dictionary = Buffer.from('{"tokens":{"input_tokens":0,"cached_input_tokens":0,"output_tokens":0,"reasoning_output_tokens":0,"total_tokens":0},"requests":0,"tool_calls":0,"tool_rounds":0,"cost":{"unit":"USD","basis":"public_usd_reference","rate_date":"2026-","amount":0,"complete":true,"breakdown":{"input":0,"cache":0,"output":0,"reasoning":0}},"complete":true,"shared_messages":0,"coverage":"complete","reasons":[],"sequence":0,"item_at":null,"turn_id":"","message_id":"","progress_id":"","interval":{},"revision":1,"conclusion":{},"id":"","start_at":null,"end_at":null,"last_request_at":null,"end_reason":null,"elapsed_ms":null,"unassigned":{}}');
function pack(value: unknown) {
  return deflateRawSync(JSON.stringify(value), { dictionary, level: 3 });
}
function unpack(data: unknown) {
  return JSON.parse(inflateRawSync(data as Buffer, { dictionary }).toString());
}

export const tokenColumns = ['input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens','total_tokens'];
const fixed = ['id','at','turn_id','cache_write_tokens'];

// Intern the immutable dimensions, pricing and evidence together. Null placeholders
// distinguish keys present with unknown values from keys absent in older receipts.
function template(raw: unknown) {
  const f = JSON.parse(String(raw));
  for (const k of fixed) if (k in f) f[k] = null;
  if (f.tokens) for (const k of tokenColumns) if (k in f.tokens) f.tokens[k] = null;
  if (f.cost) for (const k of ['amount','breakdown']) if (k in f.cost) f.cost[k] = null;
  return JSON.stringify(f);
}

// Only homogeneous, valid receipts can be combined without losing evidence.
// Mixed pricing, missing counters and anomalous rows keep the exact detail path.
type DailyEvidence={known:number[];invalid:number;parts:number;input:number;cache:number;output:number;reasoning:number;reasoningKnown:number};
function dailyEvidence():DailyEvidence{
  return {known:tokenColumns.map(()=>0),invalid:0,parts:0,input:0,cache:0,output:0,reasoning:0,reasoningKnown:0};
}
// Read only the pricing parts without expanding the full request template.
export function receiptDimensions(details:unknown) {
  const {turn,write}=receiptDetails(details);
  return {turn,write};
}
export function receiptDetails(details:unknown) {
  const [turn,write,breakdown]=Buffer.isBuffer(details)?unpack(details):JSON.parse(String(details));
  return {breakdown:breakdown??undefined,turn:typeof turn==='string'?turn:undefined,write:Array.isArray(write)?write.reduce((s,x)=>s+x,0):null};
}
export function receiptCostBreakdown(details:unknown) {
  return (Buffer.isBuffer(details)?unpack(details):JSON.parse(String(details)))[2] ?? undefined;
}
function addEvidence(state:DailyEvidence,details:unknown,values:unknown[]){
  const parts=receiptCostBreakdown(details);
  if(parts){
    state.parts++;
    for(const key of ['input','cache','output'] as const)state[key]+=parts[key];
    if(parts.reasoning!=null){state.reasoning+=parts.reasoning;state.reasoningKnown++;}
  }
  const [input,cached,output,reasoning,total]=values as (number|null)[];
  values.forEach((v,i)=>{if(v!=null)state.known[i]++;});
  if(input==null||cached==null||output==null||input+output!==total||cached>input||reasoning!=null&&reasoning>output)state.invalid++;
  return state;
}

export function registerStatisticsCodec(db: Database.Database) {
  const options = {deterministic:true};
  db.function('daily_evidence_add',{...options,varargs:true},(...args:unknown[])=>{
    const [prior,details,...values]=args;
    return JSON.stringify(addEvidence(prior?JSON.parse(String(prior)):dailyEvidence(),details,values));
  });
  db.aggregate<DailyEvidence>('daily_evidence_total',{
    start:dailyEvidence,varargs:true,
    step:(state,details,...values)=>addEvidence(state,details,values),result:state=>JSON.stringify(state)
  });
  db.function('receipt_epoch', options, (at: unknown) => {
    const ms = typeof at==='string' ? Date.parse(at) : NaN;
    return Number.isFinite(ms) ? ms : null;
  });
  db.function('receipt_template', options, template);
  db.function('receipt_amount', options, (raw: unknown) => JSON.parse(String(raw)).cost?.amount ?? null);
  db.function('receipt_details', options, (raw: unknown, id: unknown) => {
    const f = JSON.parse(String(raw));
    const details = [f.turn_id, f.cache_write_tokens, f.cost?.breakdown, ...(f.id === id ? [] : [f.id])];
    const plain = JSON.stringify(details);
    if (plain.length < 64) return plain;
    const compressed = pack(details);
    return compressed.length < plain.length ? compressed : plain;
  });
  db.function('decode_receipt', {...options,varargs:true}, (...args: unknown[]) => {
    const [shape, key, at, amount, details, ...tokens] = args;
    const f = JSON.parse(String(shape));
    const extra = Buffer.isBuffer(details) ? unpack(details) : JSON.parse(String(details));
    if ('id' in f) f.id = extra.length === 4 ? extra[3] : key;
    if ('at' in f) f.at = at;
    if ('turn_id' in f) f.turn_id = extra[0];
    if ('cache_write_tokens' in f) f.cache_write_tokens = extra[1];
    if (f.cost && 'breakdown' in f.cost) f.cost.breakdown = extra[2];
    if (f.cost && 'amount' in f.cost) f.cost.amount = amount;
    if (f.tokens) tokenColumns.forEach((k,i) => { if (k in f.tokens) f.tokens[k] = tokens[i]; });
    return JSON.stringify(f);
  });
  db.function('pack_message', options, (raw: unknown) => {
    const f = JSON.parse(String(raw));
    if (f.segment) delete f.segment;
    // Message totals duplicate interval counters on many older messages.
    const same = Object.keys(f.interval ?? {}).filter(k => Object.hasOwn(f,k) &&
      JSON.stringify(f[k]) === JSON.stringify(f.interval[k]));
    for (const k of same) delete f[k];
    return pack([f,same]);
  });
  db.function('pack_segment', options, (raw: unknown) => pack(JSON.parse(String(raw)).segment));
  db.function('segment_digest', options, (raw: unknown) => {
    const segment = JSON.parse(String(raw)).segment;
    return segment ? createHash('sha256').update(JSON.stringify(segment)).digest() : null;
  });
  db.function('decode_message', options, (payload: unknown, segment: unknown) => {
    const [f,same] = unpack(payload);
    for (const k of same) Object.defineProperty(f,k,{value:f.interval[k], enumerable:true});
    if (segment) f.segment = unpack(segment);
    return JSON.stringify(f);
  });
}

export const decodedFact = `decode_receipt(t.shape,request_id,at,amount,details,${tokenColumns})`;

export function createStatisticsStorage(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS statistics_templates(id INTEGER PRIMARY KEY, shape TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS statistics_receipts(
      source TEXT NOT NULL REFERENCES session_statistics_sources(source) ON DELETE CASCADE,
      request_id TEXT NOT NULL, generation TEXT NOT NULL, position INTEGER NOT NULL, input_id TEXT,
      tool_calls INTEGER NOT NULL, template INTEGER NOT NULL REFERENCES statistics_templates(id),
      at_ms INTEGER, original_at TEXT,
      at TEXT GENERATED ALWAYS AS (coalesce(original_at,strftime('%Y-%m-%dT%H:%M:%fZ',at_ms/1000.0,'unixepoch'))) VIRTUAL,
      inherited INTEGER, provider_hour TEXT, missing_price INTEGER, amount REAL, details BLOB NOT NULL,
      ${tokenColumns.map(k => k+' INTEGER').join(',')}, PRIMARY KEY(source,request_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS statistics_segments(id INTEGER PRIMARY KEY, digest BLOB NOT NULL UNIQUE, payload BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS statistics_messages(
      source TEXT NOT NULL REFERENCES session_statistics_sources(source) ON DELETE CASCADE,
      item_id TEXT NOT NULL, position INTEGER NOT NULL, revision INTEGER NOT NULL,
      progress_id TEXT, segment_id TEXT, has_interval INTEGER, is_final INTEGER,
      segment INTEGER REFERENCES statistics_segments(id), payload BLOB NOT NULL,
      PRIMARY KEY(source,item_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS statistics_segment_refs ON statistics_messages(segment) WHERE segment IS NOT NULL;
    CREATE VIEW IF NOT EXISTS statistics_request_details AS
      SELECT r.*,${decodedFact} AS fact,
        json_extract(t.shape,'$.cost.unit') AS unit,json_extract(t.shape,'$.cost.basis') AS basis,
        json_extract(t.shape,'$.cost.complete') AS complete
      FROM statistics_receipts r JOIN statistics_templates t ON t.id=r.template;
    CREATE VIEW IF NOT EXISTS statistics_message_details AS
      SELECT m.*,decode_message(m.payload,s.payload) AS facts FROM statistics_messages m
      LEFT JOIN statistics_segments s ON s.id=m.segment;
    CREATE TRIGGER IF NOT EXISTS release_segment_delete AFTER DELETE ON statistics_messages
      WHEN OLD.segment IS NOT NULL BEGIN
      DELETE FROM statistics_segments WHERE id=OLD.segment AND NOT EXISTS (SELECT 1 FROM statistics_messages WHERE segment=OLD.segment);
    END;
    CREATE TRIGGER IF NOT EXISTS release_segment_update AFTER UPDATE OF segment ON statistics_messages
      WHEN OLD.segment IS NOT NULL AND OLD.segment IS NOT NEW.segment BEGIN
      DELETE FROM statistics_segments WHERE id=OLD.segment AND NOT EXISTS (SELECT 1 FROM statistics_messages WHERE segment=OLD.segment);
    END;
  `);
}

// The staging views use the very same codecs and validation as live writes.
export function createStatisticsViews(db: Database.Database, staging = false) {
  const prefix = staging ? 'stage_' : '';
  const requests = prefix + 'session_statistics_requests';
  const items = prefix + 'session_statistics_items';
  db.exec(`
    CREATE VIEW IF NOT EXISTS ${requests} AS
      SELECT source,request_id,generation,position,input_id,tool_calls,fact FROM statistics_request_details;
    CREATE VIEW IF NOT EXISTS ${items} AS SELECT source,item_id,position,revision,facts FROM statistics_message_details;
    CREATE TRIGGER IF NOT EXISTS ${items}_insert INSTEAD OF INSERT ON ${items} BEGIN
      INSERT INTO statistics_segments(digest,payload)
        SELECT segment_digest(NEW.facts),pack_segment(NEW.facts) WHERE segment_digest(NEW.facts) IS NOT NULL
        ON CONFLICT(digest) DO NOTHING;
      INSERT INTO statistics_messages VALUES(NEW.source,NEW.item_id,NEW.position,NEW.revision,
        json_extract(NEW.facts,'$.progress_id'),json_extract(NEW.facts,'$.segment.id'),
        json_type(NEW.facts,'$.interval')='object',json_type(NEW.facts,'$.conclusion')='object',
        (SELECT id FROM statistics_segments WHERE digest=segment_digest(NEW.facts)),pack_message(NEW.facts))
        ON CONFLICT(source,item_id) DO UPDATE SET payload=excluded.payload,revision=excluded.revision,
          progress_id=excluded.progress_id,segment_id=excluded.segment_id,segment=excluded.segment,
          has_interval=excluded.has_interval,is_final=excluded.is_final;
    END;
    CREATE TRIGGER IF NOT EXISTS ${items}_delete INSTEAD OF DELETE ON ${items} BEGIN
      DELETE FROM statistics_messages WHERE source=OLD.source AND item_id=OLD.item_id;
    END;
    CREATE TRIGGER IF NOT EXISTS ${requests}_delete INSTEAD OF DELETE ON ${requests} BEGIN
      DELETE FROM statistics_receipts WHERE source=OLD.source AND request_id=OLD.request_id;
    END;
  `);
  for (const action of ['INSERT','UPDATE']) db.exec(`
    CREATE TRIGGER IF NOT EXISTS ${requests}_${action} INSTEAD OF ${action} ON ${requests} BEGIN
      INSERT INTO statistics_templates(shape) VALUES(receipt_template(NEW.fact)) ON CONFLICT(shape) DO NOTHING;
      INSERT INTO statistics_receipts VALUES(NEW.source,NEW.request_id,NEW.generation,NEW.position,NEW.input_id,NEW.tool_calls,
        (SELECT id FROM statistics_templates WHERE shape=receipt_template(NEW.fact)),
        receipt_epoch(json_extract(NEW.fact,'$.at')),
        CASE WHEN json_extract(NEW.fact,'$.at') IS NOT strftime('%Y-%m-%dT%H:%M:%fZ',
          receipt_epoch(json_extract(NEW.fact,'$.at'))/1000.0,'unixepoch') THEN json_extract(NEW.fact,'$.at') END,
        json_extract(NEW.fact,'$.inherited'),
        (SELECT COALESCE(strftime('%Y-%m-%dT%H',json_extract(NEW.fact,'$.at')),'')
          FROM session_statistics_sources WHERE source=NEW.source AND agent='claude' AND json_extract(NEW.fact,'$.inherited') IS NOT 1),
        json_extract(NEW.fact,'$.pricing.reason')='rate_unavailable',
        receipt_amount(NEW.fact),receipt_details(NEW.fact,NEW.request_id),
        ${tokenColumns.map(k => `json_extract(NEW.fact,'$.tokens.${k}')`)})
        ON CONFLICT(source,request_id) DO UPDATE SET generation=excluded.generation,position=excluded.position,
          input_id=excluded.input_id,tool_calls=excluded.tool_calls,template=excluded.template,at_ms=excluded.at_ms,original_at=excluded.original_at,
          inherited=excluded.inherited,provider_hour=excluded.provider_hour,missing_price=excluded.missing_price,amount=excluded.amount,details=excluded.details,
          ${tokenColumns.map(k => `${k}=excluded.${k}`)};
    END;
  `);
}
