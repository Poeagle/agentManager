import {getDb, mainWrite} from '../../db/index.js';
import {apiSecret, keyInventory, routingSnapshot, type KeyRef} from './api-keys.js';
import {openAgentSecret, sealAgentSecret} from './management-store.js';

export type UsageWindow = {route:string; from:number; until:number};
const prefix = 'api_usage_closed:';

// The credential is authenticated as associated data, never included in the
// payload. Every closed interval has a fresh random nonce and no searchable
// credential digest. Opening it requires both the local store and the same key.
function scope(key:KeyRef) {
  return JSON.stringify(['api-usage', key.url, apiSecret(key.agent,key.record.id)]);
}

function lastBoundary(route:string) {
  return getDb().prepare(`SELECT max(value->>'$.until') FROM settings
    WHERE key GLOB 'api_usage_closed:*' AND value->>'$.route'=?`).pluck().get(route) as number|null;
}

function closeWindow(purpose:string, window:UsageWindow) {
  const {route,from,until}=window;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from<0 || until<=from || until>Date.now())
    throw Error('无效的历史计量时段');
  const name=prefix+JSON.stringify([route,until]);
  const body=JSON.stringify(window);
  const db=getDb();
  const existing=db.prepare("SELECT value->>'$.body' FROM settings WHERE key=?").pluck().get(name) as string|undefined;
  if (existing && openAgentSecret(existing,purpose)===body) return;
  if (from<(lastBoundary(route)??0)) throw Error('历史计量时段重叠');
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(name,
    JSON.stringify({route,until,body:sealAgentSecret(body,purpose)}));
}

// Capture the old binding in the same transaction as the configuration edit.
// Re-encryption, renaming, model changes and grants do not rotate a key.
export function changeApiBindings<T>(change:()=>T):T {
  const db=getDb();
  return mainWrite(db,()=>{
    const prior=keyInventory().all.flat().map(key=>({key,purpose:scope(key)}));
    const until=Date.now();
    const result=change();
    const next=new Map(keyInventory().all.flat().map(key=>[key.route,scope(key)]));
    for (const {key,purpose} of prior) {
      if (next.get(key.route)===purpose) continue;
      const from=lastBoundary(key.route)??0;
      if (from<until) closeWindow(purpose,{route:key.route,from,until});
    }
    return result;
  });
}

// Explicit local maintenance for installations predating closed intervals.
// The operator supplies the independently confirmed old route and time span.
export function recoverApiUsage(target:string, window:UsageWindow, original:{url:string;secret:string}) {
  mainWrite(getDb(),()=>{
    const bindings=keyInventory().all.flat();
    const key=bindings.find(entry=>entry.route===target && entry.record.enabled);
    if (!key || !window.route || bindings.some(entry=>entry.route===window.route)) throw Error('请核实新旧绑定');
    if (key.url!==original.url || !original.secret || apiSecret(key.agent,key.record.id)!==original.secret)
      throw Error('历史计量凭据不匹配');
    closeWindow(scope(key),window);
  });
}

const history=routingSnapshot('aliases',()=>{
  const rows=getDb().prepare(`SELECT value->>'$.route' route,value->>'$.until' until,value->>'$.body' body
    FROM settings WHERE key GLOB 'api_usage_closed:*' ORDER BY key`).all() as {route:string;until:number;body:string}[];
  const since=new Map<string,number>();
  const windows=new Map<string,UsageWindow[]>();
  for (const row of rows) since.set(row.route,Math.max(since.get(row.route)??0,row.until));
  if (rows.length) for (const group of keyInventory().all) {
    const purpose=scope(group[0]);
    const matched:UsageWindow[]=[];
    for (const row of rows) {
      let body:string;
      try {body=openAgentSecret(row.body,purpose);} catch {continue;}
      const item=JSON.parse(body) as UsageWindow;
      if (item.route!==row.route || item.until!==row.until) throw Error('历史计量边界不一致');
      matched.push(item);
    }
    for (const key of group) windows.set(key.route,matched);
  }
  return {since,windows};
});

export function apiUsageHistory(routes:string[]) {
  const {since,windows}=history();
  return {
    starts:new Map(routes.filter(route=>since.has(route)).map(route=>[route,since.get(route)!])),
    closed:[...new Set(routes.flatMap(route=>windows.get(route)??[]))],
  };
}
