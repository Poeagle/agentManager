import {engine} from '../usage-native.js';
import {accountIndex} from '../../../db/account-index.js';
import type Database from 'better-sqlite3';
import { tokenFields } from '../../conversation-usage.js';

type Tokens = Record<(typeof tokenFields)[number], number | null>;
type Candidate = {
  key: string;
  hour?:string;
  previous_day?: string;
  before_baseline?: boolean;
  alias_key: string | null;
  request_key: string | null;
  day: string;
  cwd: string;
  model: string | null;
  tier: string | null;
  tokens: Tokens;
};
type UsageRow = Pick<Candidate, 'day' | 'cwd' | 'model' | 'tier' | 'tokens'> & { requests: number };
const identity = /^[a-f0-9]{64}$/;

/** Resolve the scanner's native and legacy aliases against the existing ledger.
 * Only identities in this rollout cross the SQLite boundary. */
export function resolveTargetUsage(db: Database.Database, account: string, candidates: Candidate[], replay = false) {
  const requested = new Set<string>();
  for (const event of candidates) {
    if (!identity.test(event.key) || event.alias_key !== null && !identity.test(event.alias_key)
      || event.request_key !== null && !identity.test(event.request_key)
      || event.key !== (event.request_key ?? event.alias_key) || !event.tokens
      || tokenFields.some(field => event.tokens[field] !== null && (!Number.isSafeInteger(event.tokens[field]) || event.tokens[field]! < 0))) {
      throw Error('Invalid target usage identities');
    }
    requested.add(event.key);
    if (event.alias_key) requested.add(event.alias_key);
  }
  const known = new Set<string>();
  const prior=new Map<string,Tokens>();
  const active=!!accountIndex(db.name);
  if(active&&requested.size){
    const days=new Set(candidates.flatMap(event=>event.previous_day?[event.day,event.previous_day]:[event.day]));
    const select=db.prepare(`SELECT r.event_id,${tokenFields.map(k=>'r.'+k)}
      FROM usage_partitions p CROSS JOIN usage_partition_rows(p.account,p.file) r
      WHERE p.account=? AND p.day=? AND r.seen_day IS NOT NULL`);
    for(const day of days)for(const entry of select.iterate(account,day) as Iterable<Tokens&{event_id:Buffer}>){
      const key=entry.event_id.toString('hex');
      if(requested.has(key)){known.add(key);prior.set(key,entry);}
    }
  }
  const ids = [...requested];
  for (let index = 0; index < ids.length; index += 500) {
    const chunk = ids.slice(index, index + 500);
    const rows = db.prepare(`SELECT event_id FROM ${active?'codex_usage_live':'codex_usage_event_ids'} WHERE account=? ${active?'AND seen_day IS NOT NULL':''}
      AND event_id IN (${chunk.map(() => '?').join(',')})`).all(account, ...chunk.map(key => Buffer.from(key, 'hex'))) as { event_id: Buffer }[];
    for (const row of rows) known.add(row.event_id.toString('hex'));
  }

  const added = new Map<string,Tokens>();
  const conflicts:Array<{key:string;tokens:Tokens}>=[];
  const retained=db.prepare('SELECT '+tokenFields.join(',')+' FROM '+(active?'codex_usage_live':'codex_usage_records')+' WHERE account=? AND event_id=unhex(?) AND day IS NOT NULL');
  if(engine){
    if(!replay)for(const event of candidates){
      const key=event.request_key;
      if(!key||!known.has(key)||prior.has(key))continue;
      const row=retained.get(account,key) as Tokens|undefined;
      if(row)prior.set(key,row);
    }
    const data=engine.resolveCandidates(JSON.stringify({candidates,known:[...known],prior:Object.fromEntries(prior)}),replay);
    return data===null?null:JSON.parse(data) as {
      events:Omit<Candidate,'alias_key'>[];conflicts?:{key:string;tokens:Tokens}[];rows:UsageRow[];event_keys:Record<string,string>
    };
  }
  const groups = new Map<string, UsageRow>();
  const dayKeys = new Map<string, Buffer[]>();
  const events = [];
  for (const { alias_key: alias, ...event } of candidates) {
    // Alias choice uses the ledger at the start of the scan. A duplicate
    // encountered later within this rollout must not change that choice.
    const key = event.request_key && alias && known.has(alias) && !known.has(event.request_key) ? alias : event.key;
    if ((!replay && known.has(key)) || added.has(key)) {
      if(event.request_key===key){
        const old=added.get(key)??prior.get(key)??retained.get(account,key) as Tokens|undefined;
        if(old&&tokenFields.some(k=>old[k]!=null&&event.tokens[k]!=null&&old[k]!==event.tokens[k])){
          conflicts.push({key,tokens:Object.fromEntries(tokenFields.map(k=>[k,event.tokens[k]])) as Tokens});
        }
      }
      continue;
    }
    added.set(key,event.tokens);
    events.push({ ...event, key, ...(event.previous_day ? {previously_seen:known.has(key)} : {}) });
    const keys = dayKeys.get(event.day) ?? [];
    if (!dayKeys.has(event.day)) dayKeys.set(event.day, keys);
    keys.push(Buffer.from(key, 'hex'));
    const groupKey = JSON.stringify([event.day, event.cwd, event.model, event.tier, tokenFields.map(field => event.tokens[field] !== null)]);
    const row = groups.get(groupKey);
    if (!row) {
      groups.set(groupKey, { day: event.day, cwd: event.cwd, model: event.model, tier: event.tier, requests: 1, tokens: { ...event.tokens } });
    } else {
      row.requests++;
      for (const field of tokenFields) {
        const previous = row.tokens[field], next = event.tokens[field];
        const total = previous === null || next === null ? null : previous + next;
        // The original scanner adds Python integers before JSON serialization.
        if (total !== null && !Number.isSafeInteger(total)) return null;
        row.tokens[field] = total;
      }
    }
  }
  return {
    ...(conflicts.length?{conflicts}:{}), events, rows: [...groups.values()],
    event_keys: Object.fromEntries([...dayKeys].map(([day, keys]) => [day, Buffer.concat(keys).toString('base64')])),
  };
}
