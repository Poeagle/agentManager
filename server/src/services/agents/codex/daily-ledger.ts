import {tokenColumns} from '../../../db/statistics-storage.js';
import {usageDay} from './usage-time.js';
import {subscriptionEstimate} from './subscription-report.js';
import type {Fact} from '../../request-insights.js';
import {usageRequestKey,usesUsageDatabase} from './usage-storage.js';
import {receiptUsdEstimate} from './usage-credits.js';
import {directoryUser} from './usage-directory-user.js';
import {receiptDigest} from '../gateway-receipts.js';

import {keyInventory} from '../api-keys.js';
import {unindexedGatewayReceipt} from '../gateway-receipts.js';
import type Database from 'better-sqlite3';
import {realpathSync} from 'node:fs';
import {ledgerMatch,prepareQuotaMatch,quotaPrice,registerUsageLedger} from './usage-sources.js';
import {workspaceAgentId} from '../../super-agent-usage.js';
import {dailyActor,dailyAttribution,dailyStatement,dayRange} from '../../daily-usage-facts.js';
import {dailyBindings,dailyReceipts,projectBindings} from '../../daily-usage-bindings.js';
import {statisticsSchemas} from '../../../db/statistics-database.js';
import {userProjectIds} from '../../../auth.js';

// Only match a missing sender when both the native receipt and the workspace agree.
function dailyEvidence(db:Database.Database,priceFilter?:string,narrow=false,live=false,scoped=false,details=false) {
  const bindings = dailyReceipts(db,priceFilter,narrow,scoped,details);
  const empty='recovered(source,request_id,actor) AS (SELECT NULL,NULL,NULL WHERE 0)';
  if(!db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_conflicts'").get())return bindings+', '+empty;
  registerUsageLedger(db);
  if(!workspaceRegistered.has(db)){
    const identify=workspaceAgentId();
    db.function('daily_workspace_agent',{deterministic:true},(cwd:unknown)=>typeof cwd==='string'?identify(cwd)?.id??null:null);
    workspaceRegistered.add(db);
  }
  return `${bindings}, ${projectBindings('b.binding_owner',true,'bound_projects')},
    missing_turns AS MATERIALIZED (
      SELECT i.source,i.turn,b.binding_owner actor,b.project,b.channel,b.original_tab,b.environment,b.receipt_native_id native_id
      FROM inputs i JOIN bound_projects b ON b.receipt_source=i.source
      LEFT JOIN unique_messages u USING(source,message)
      LEFT JOIN attempts a ON a.source=i.source AND (a.client=i.client OR a.message=i.message)
      LEFT JOIN verified v ON v.source=i.source AND v.turn=i.turn AND v.message=i.message
      WHERE b.agent='codex' AND b.binding_owner IS NOT NULL AND (b.project IS NOT NULL OR b.channel IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM eligible_turns e WHERE e.source=i.source AND e.turn=i.turn)
      GROUP BY i.source,i.turn
      HAVING count(u.message)=count(*) AND count(*) FILTER(WHERE a.operation IS NOT NULL AND
        (v.message IS NULL OR a.actor IS NOT b.binding_owner OR a.project IS NOT b.project OR a.state='failed'))=0
    ), recovered AS MATERIALIZED (
      SELECT DISTINCT s.source,r.request_id,s.actor
      FROM missing_turns s JOIN (SELECT DISTINCT source,turn,message FROM inputs) i USING(source,turn)
      CROSS JOIN day_receipts r ON r.source=s.source AND r.input_id=i.message
      CROSS JOIN codex_usage_records l ON ${ledgerMatch('s.environment')}
      WHERE r.inherited IS NOT 1 AND r.at_ms>=@start AND r.at_ms<@end AND l.metadata->>'$._turn'=s.turn
        AND (EXISTS(SELECT 1 FROM projects d WHERE d.id=s.project AND d.path=l.cwd)
          OR (s.channel IS NOT NULL AND daily_workspace_agent(l.cwd)=s.original_tab))
    )`;
}
// Join only unique receipt matches back to the account ledger. Ambiguous
// matches stay in the denominator without attributing them to a user.
// A null binding may also mean multiple owners. Keep such sessions out
// of the directory fallback, including retained tabs after deletion.
// Begin with the native ids present in the ledger. Keep the time and account
// checks on the same physical shard as the source, including dirty days.
function accountSourcesSql(db:Database.Database,scoped:boolean,versions=false){
  if(scoped)return `WITH requested AS MATERIALIZED (
    SELECT DISTINCT value FROM json_each(@sessions) WHERE value IS NOT NULL
  ), today AS MATERIALIZED (
    ${statisticsSchemas(db).map(schema=>`SELECT s.source,s.agent,s.environment,s.native_id${versions?',s.revision,hex(v.revision) AS receipt_revision':''}
      FROM requested q CROSS JOIN ${schema}.session_statistics_sources s
      ${versions?`LEFT JOIN ${schema}.statistics_report_versions v ON v.source=s.source`:''}
      WHERE s.agent='codex' AND s.environment=@account AND s.native_id=q.value
        AND (EXISTS(SELECT 1 FROM ${schema}.statistics_daily d WHERE d.source=s.source
          AND d.day ${dayRange} AND d.last_ms>=@start AND d.first_ms<@end)
          OR EXISTS(SELECT 1 FROM ${schema}.statistics_day_changes c WHERE c.source=s.source AND c.day ${dayRange}))`).join(' UNION ALL ')}
  )`;
  return `WITH today AS MATERIALIZED (
    SELECT source FROM (
      SELECT source FROM statistics_daily WHERE day ${dayRange} AND last_ms>=@start AND first_ms<@end
      UNION SELECT source FROM statistics_day_changes WHERE day ${dayRange}
    ) JOIN session_statistics_sources USING(source) WHERE agent='codex' AND environment=@account
  )`;
}
const platformSessions=`platform_sessions AS MATERIALIZED (
    SELECT b.receipt_native_id AS native_id FROM bindings b
    LEFT JOIN tracked t ON t.source=b.receipt_source
    WHERE b.binding_owner IS NOT NULL OR t.source IS NOT NULL
      OR EXISTS(SELECT 1 FROM sessions s WHERE s.agent_id=b.agent AND s.native_session_id=b.native_id
        AND COALESCE(s.agent_environment_id,'native')=b.environment AND s.created_by_user_id IS NOT NULL)
      OR EXISTS(SELECT 1 FROM session_tab_usage_sources h WHERE h.source=b.source AND h.owner_id IS NOT NULL)
  )`;

// The scanner and platform lifecycle writer advance the source revision
// with input evidence. Receipt corrections have their own version. Resolve
// mutable ownership (including ancestors and retained tabs) on every pass.
export function accountSenderVersions(db:Database.Database){
  return `${accountSourcesSql(db,true,true)}, ${dailyBindings(db,true)}, ${platformSessions},
    ${projectBindings('b.binding_owner',true,'bound_projects')}
    SELECT b.receipt_native_id id,json_group_array(json_array(
      b.receipt_source,s.revision,s.receipt_revision,b.binding_owner,b.project,b.original_tab,b.channel,
      EXISTS(SELECT 1 FROM platform_sessions p WHERE p.native_id=b.receipt_native_id)
    )) version
    FROM bound_projects b JOIN today s ON s.source=b.receipt_source
    GROUP BY b.receipt_native_id`;
}
export function accountSenders(db:Database.Database,narrow=false,scoped=false,live=false){
  return `${accountSourcesSql(db,scoped)}, ${dailyEvidence(db,undefined,narrow,live,scoped)}, ${platformSessions}, senders AS MATERIALIZED (
    SELECT l.event_id,l.day,${dailyActor('s')} actor
    FROM (SELECT receipt_source source,receipt_native_id native_id,binding_owner FROM bindings) s
    CROSS JOIN day_receipts r USING(source)
    ${dailyAttribution}
    CROSS JOIN codex_usage_records l ON ${ledgerMatch()}
    WHERE l.metadata->>'$._turn' IS NULL OR p.turn IS NULL OR l.metadata->>'$._turn'=p.turn
    GROUP BY l.event_id HAVING count(*)=1
  )`;
}
const workspaceRegistered=new WeakSet<Database.Database>();
function ledgerProject(db: Database.Database) {
  if (!db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_records'").get()) return 'NULL';
  registerUsageLedger(db);
  // Use the preserved usage receipt only when the original project binding is
  // missing. The Engine, native thread and request must all agree.
  return `(SELECT CASE WHEN COUNT(*)=1 THEN MIN(project.id) END
    FROM codex_usage_records ledger JOIN projects project ON project.path=ledger.cwd
    WHERE p.agent='codex' AND p.engine IS NOT NULL
      AND ledger.account=p.environment AND ledger.event_id=unhex(ledger_request_key(r.request_id)) AND ledger.day IS NOT NULL
      AND json_extract(ledger.metadata,'$._session')=p.native_id
      AND julianday(ledger.at)=julianday(r.at))`;
}

function projectReceipts(db:Database.Database,params:{owner:string;start:number;end:number},external:boolean,accounts:Array<{id:string;name:string}>) {
  if(!db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_conflicts'").get())return [];

  if(!accounts.length)return [];
  const projects=db.prepare('SELECT id,name,path,owner_id FROM projects WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify([...userProjectIds(params.owner)])) as {id:string;name:string;path:string;owner_id:string|null}[];
  const paths=new Map<string,string|null>();
  for(const {id,path} of projects){
    const aliases=new Set([path]);
    try{aliases.add(realpathSync(path));}catch{/* A removed root can still match its registered path. */}
    for(const alias of aliases)paths.set(alias,paths.has(alias)?null:id);
  }
  const rows=dailyStatement(db,`WITH today AS MATERIALIZED (
    SELECT source FROM statistics_daily WHERE day ${dayRange} AND last_ms>=@start AND first_ms<@end
    UNION SELECT source FROM statistics_day_changes WHERE day ${dayRange}
  ), ${dailyEvidence(db,"price.shape->>'$.cost.basis'='public_usd_reference' AND price.shape->>'$.cost.complete'=1")}, directories AS MATERIALIZED (
    SELECT key cwd,value project FROM json_each(@paths) WHERE value IS NOT NULL
  ), scoped AS MATERIALIZED (
    SELECT s.environment,l.event_id,d.project,${dailyActor('s')} actor,r.amount
      ${external?',s.source,s.native_id,t.since': ''}
    FROM (SELECT receipt_source source,receipt_native_id native_id,environment,binding_owner FROM bindings
      WHERE agent='codex' AND environment IN (SELECT value FROM json_each(@accounts))) s
    CROSS JOIN day_receipts r USING(source)
    ${dailyAttribution}
    CROSS JOIN codex_usage_records l ON ${ledgerMatch('s.environment')}
    CROSS JOIN directories d ON d.cwd=l.cwd
    WHERE r.inherited IS NOT 1 AND r.at_ms>=@start AND r.at_ms<@end AND r.amount IS NOT NULL
    GROUP BY s.environment,l.event_id HAVING count(*)=1
  ) SELECT environment,project,count(*) requests, sum(amount) total_usd,
    total(amount) FILTER(WHERE actor=@owner) mine_usd,total(amount) FILTER(WHERE actor<>@owner) others_usd,
    total(amount) FILTER(WHERE actor IS NULL) pending_usd,count(*) FILTER(WHERE actor IS NULL) pending_requests
    FROM scoped q ${external?`WHERE actor IS NULL AND since IS NULL
      AND NOT EXISTS(SELECT 1 FROM session_statistics_events e WHERE e.source=q.source AND e.evidence='platform')
      AND NOT EXISTS(SELECT 1 FROM sessions t WHERE t.agent_id='codex' AND t.native_session_id=q.native_id)
      AND NOT EXISTS(SELECT 1 FROM session_tab_usage_sources z WHERE z.source=q.source)
      AND NOT EXISTS(SELECT 1 FROM statistics_native_parents n WHERE n.source=q.source)`:''}
    GROUP BY environment,project ORDER BY total_usd DESC`)
    .all({...params,accounts:JSON.stringify(accounts.map(e=>e.id)),paths:JSON.stringify(Object.fromEntries(paths))}) as
    {environment:string;project:string;requests:number;total_usd:number;mine_usd:number;others_usd:number;pending_usd:number;pending_requests:number}[];
  return rows.filter(row=>!external||projects.find(p=>p.id===row.project)?.owner_id===params.owner)
    .map(({environment,project,...metrics})=>({
      environment,project_id:project,project:projects.find(p=>p.id===project)!.name,
      account:accounts.find(e=>e.id===environment)!.name, ...metrics,
    }));
}


// Only merge bindings already visible to this user. Never grant access by
// matching a display name or by sharing an upstream wallet.
function engineGroups(engines:Array<{id:string;enabled:boolean}>) {
  const allowed=new Map(engines.map(e=>[e.id,e]));
  const groups=new Map<string,string>();
  for(const keys of keyInventory().all){
    const ids=keys.flatMap(({route})=>[
      route==='native'?'native':'provider:'+route,
      'claude-provider:'+(route.startsWith('_claude_')?route.slice(8):'_codex_'+route),
    ]).filter(id=>allowed.has(id));
    const preferred=ids.find(id=>allowed.get(id)?.enabled)??ids[0];
    for(const id of ids)groups.set(id,preferred);
  }
  return groups;
}

function gatewayReceipts(db:Database.Database,projects=false) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_receipts'").get())return '';
  const project=projects?`(SELECT CASE WHEN count(*)=1 THEN min(id) END FROM projects WHERE path=j.cwd AND j.cwd<>''),NULL,`:'';
  return `UNION ALL
    SELECT j.requests,0,json_object('tokens',json(j.tokens),'dimensions',json_object('model',j.model),
        'cost',CASE WHEN j.estimate IS NOT NULL THEN json_set(j.estimate,'$.complete',
          json(coalesce(j.estimate->'$.complete','true'))) END),0,
      j.estimate->>'$.unit',j.estimate->>'$.amount','api',coalesce(j.estimate->>'$.complete',1),
      ${project} mapping.value->>2,NULL${projects?'':',NULL'}
    FROM subscription_receipts j LEFT JOIN json_each(@engineSources) mapping
      ON mapping.value->>0='codex' AND mapping.value->>1=CASE j.account WHEN 'provider:native' THEN 'native' ELSE j.account END
    WHERE j.identity='api' AND j.actor=@owner AND j.at>=@start AND j.at<@end AND ${unindexedGatewayReceipt}`;
}

// Subscription forwarding is a separate journal from API keys and native rollouts.
// Use the ledger's active identity, never a path or key name as proof of ownership.
function* sharedReceipts(db:Database.Database,params:{start:number;end:number;limit:number;owner:string},global:boolean):Generator<Fact>{
  if(params.limit<=0||!db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_sources'").get())return;
  const rows=dailyStatement(db,`SELECT j.seq,j.account,j.at,j.model,j.tokens,j.estimate,j.requests,j.actor,j.telemetry,
    (SELECT CASE WHEN count(*)=1 THEN min(id) END FROM projects WHERE path=j.cwd AND j.cwd<>'') project
    FROM codex_usage_sources s CROSS JOIN subscription_receipts j ON j.account=s.account AND j.identity=s.identity
    WHERE (s.account='native' OR s.account LIKE 'account:%') AND j.identity NOT IN ('api','attempt')
    AND j.at>=@start AND j.at<@end ${global?'':'AND j.actor=@owner AND j.customer_key_id IS NULL'}
    ORDER BY j.at DESC LIMIT @limit`);
  for(const row of rows.iterate(params) as Iterable<{seq:number;account:string;at:number;model:string|null;
      tokens:string;estimate:string|null;requests:number;actor:string|null;project:string|null;telemetry:string|null}>){
    const tokens=JSON.parse(row.tokens);
    const estimate=subscriptionEstimate(row,tokens);
    const m=row.telemetry?JSON.parse(row.telemetry):undefined;
    yield {engine:m?.engine,tools:m?.tools,settled:m?.settled,id:'g'+row.seq,account:row.account,at:row.at,model:row.model??undefined,tokens,requests:row.requests,
      project:row.project??undefined,user:global?row.actor??undefined:undefined,key:'',
      cost:estimate?{unit:'USD',amount:estimate.amount,breakdown:estimate.breakdown}:undefined,
      quotaWeight:estimate?.amount??null};
  }
}

export const dailyLedger = {
  sharedReceipts,
  externalReceipts,
  // Personal and tab queries must not import external rows or infer ownership.
  // Resolve only an already-authorized receipt, at the account ledger tariff.
  quotaLookup(db:Database.Database) {
    if(!db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_records'").get() ||
       !db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_conflicts'").get())return;
    const lookup=dailyStatement(db,`SELECT model,tier FROM codex_usage_records l
      WHERE account=@account AND event_id=unhex(@key) AND day IS NOT NULL
        AND (@account<>'native' OR provider IS NOT 'native') AND metadata->>'$._session'=@session
        AND (@turn IS NULL OR metadata->>'$._turn' IS NULL OR metadata->>'$._turn'=@turn)
        AND julianday(at)=julianday(@at) AND ${tokenColumns.map(k=>`${k} IS @${k}`).join(' AND ')}
        AND NOT EXISTS(SELECT 1 FROM codex_usage_conflicts c WHERE c.account=l.account AND c.event_id=l.event_id)`);
    return (account:string,key:string,fact:Fact)=>{
      if(!fact.session)return null;
      const row=lookup.get({account,key,session:fact.session,turn:fact.turn??null,at:new Date(fact.at).toISOString(),
        ...Object.fromEntries(tokenColumns.map(k=>[k,fact.tokens[k]??null]))}) as {model:string|null;tier:string|null}|undefined;
      return row ? receiptUsdEstimate(row.model,row.tier,fact.tokens)?.amount??null : null;
    };
  },
  warmReceipts(db: Database.Database,start:number,end:number,limit:number) {
    if(!usesUsageDatabase(db))return;
    for(const _row of externalRows(db,{start,end,limit},true)) { /* populate immutable archive blocks */ }
  },
  // Only sources relying on ledger recovery depend on these revisions.
  recoveryVersions(db:Database.Database) {
    const versions=new Map<string,Map<string,string>>();
    if(db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_day_versions'").get()){
      for(const [id,day,revision] of db.prepare('SELECT account,day,revision FROM codex_usage_day_versions').raw().iterate() as Iterable<[string,string,string]>){
        if(!versions.has(id))versions.set(id,new Map());
        versions.get(id)!.set(day,revision);
      }
    }
    const conflicts=new Map<string,string>();
    if(db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_conflicts'").get()){
      for(const [id,stamp] of db.prepare('SELECT account,json_array(count(*),max(detected_at)) FROM codex_usage_conflicts GROUP BY account').raw().iterate() as Iterable<[string,string]>)
        conflicts.set(id,stamp);
    }
    return (id:string,days:Set<string>)=>{
      const revisions=versions.get(id);
      return JSON.stringify([conflicts.get(id),revisions?.get('*'),...Array.from(days,d=>revisions?.get(d))]);
    };
  },
  usageDay,
  routeAccount: (key:string)=>key==='native'?'native':'provider:'+key,
  requestKey: usageRequestKey,
  engineGroups,
  gatewayReceipts,
  agent: 'codex',
  evidence: dailyEvidence,
  insightEvidence:(db:Database.Database)=>dailyEvidence(db,undefined,false,false,false,true),
  project: ledgerProject,
  projectReceipts,
  quotaPrice,
  prepare(db:Database.Database, bindings:()=>string) {
    if(db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_intervals'").get())
      prepareQuotaMatch(db,{bindings:bindings()});
  },
  reports: () => import('./usage-reports.js'),
};

type LedgerRecord = {
  account:string;event_key:string;at:string;cwd:string;model:string|null;tier:string|null;tokens:string;
};
function unpackRow(r:LedgerRecord,t=JSON.parse(r.tokens)) {
  return {account:r.account,event_key:r.event_key,
    id:receiptDigest('account',r.account,r.event_key).slice(0,24),at:Date.parse(r.at),cwd:r.cwd,model:r.model,tier:r.tier,t,
    session:typeof t._session==='string'?t._session:undefined,turn:typeof t._turn==='string'?t._turn:undefined};
}
type LedgerRow=ReturnType<typeof unpackRow>;
const archives=new WeakMap<Database.Database,Map<string,LedgerRow[]>>();
// A read transaction rechecks visibility, conflicts and ownership. Only the
// original observations of an unchanged hour may survive between queries.
function* sqlRows(db:Database.Database,params:{start:number;end:number;limit:number},warm:boolean) {
 let cache=archives.get(db);
 if(!cache)archives.set(db,cache=new Map());
 let count=0,seen=0;
 for(const rows of cache.values())count+=rows.length;
 const windows=dailyStatement(db,`SELECT hour,account,hex(revision) version FROM usage_hours
   WHERE hour BETWEEN ? AND ? AND (account='native' OR account LIKE 'account:%') ORDER BY hour DESC`);
 const read=dailyStatement(db,`SELECT account,event_id,at,cwd,model,tier,metadata,request_key,expanded,${tokenColumns}
   FROM codex_usage_records INDEXED BY usage_hour_lookup WHERE day IS NOT NULL AND account=? AND CAST(unixepoch(at) / 3600 AS INTEGER)=?
   AND provider IS NOT 'native' ORDER BY julianday(at) DESC LIMIT ?`);
 const rejected=new Map<string,Set<string>>();
 if(!warm)for(const [account,key] of db.prepare('SELECT account,lower(hex(event_id)) FROM codex_usage_conflicts').raw().iterate() as Iterable<[string,string]>){
   if(!rejected.has(account))rejected.set(account,new Set());
   rejected.get(account)!.add(key);
 }
 const from=Math.floor(params.start/3600000),last=Math.floor((params.end-1)/3600000);
 for(const {account,hour,version} of windows.iterate(from,last) as Iterable<{account:string;hour:number;version:string}>){
  const key=account+'/'+hour+'/'+version;
  let block=cache.get(key);
  if(block){
    if(warm)continue;
    cache.delete(key);
    cache.set(key,block);
  }else{
    block=[];
    for(const r of read.iterate(account,hour,350001) as Iterable<Omit<LedgerRecord,'tokens'|'event_key'> & {
      metadata:string;request_key:Buffer|null;event_id:Buffer|string;expanded:number
    } & Record<string,unknown>>){
      const t=JSON.parse(r.metadata);
      if(r.expanded){
        for(const field of tokenColumns)t[field]=r[field];
        if(r.request_key)t._request_key=r.request_key.toString('hex');
      }
      const event_key=Buffer.isBuffer(r.event_id)?r.event_id.toString('hex'):r.event_id;
      block.push(unpackRow({...r,event_key,tokens:r.metadata},t));
    }
    if(block.length<=350000){
      cache.set(key,block);
      count+=block.length;
      while(cache.size>4096||count>350000){
        const first=cache.keys().next().value!;
        count-=cache.get(first)!.length;
        cache.delete(first);
      }
    }else throw Object.assign(Error('Too many hourly usage records'),{statusCode:503});
  }
  if(warm)continue;
  const conflicts=rejected.get(account);
  for(const row of block){
    if(!Number.isFinite(row.at)||row.at<params.start||row.at>=params.end||conflicts?.has(row.event_key))continue;
    yield row;
    if(++seen>=params.limit)return;
  }
 }
}

function* externalRows(db:Database.Database,params:{start:number;end:number;limit:number},warm=false){
  if(usesUsageDatabase(db)){yield* sqlRows(db,params,warm);return;}
  const conflict=!!db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_conflicts'").get();
  const allowed="(account='native' OR account LIKE 'account:%') AND provider IS NOT 'native'";
  const days="day BETWEEN date(@start/1000,'unixepoch','-1 day') AND date(@end/1000,'unixepoch','+1 day')";
  const rows = db.prepare(`SELECT account,event_key,at,cwd,model,tier,tokens FROM codex_usage_dedup_events e
    WHERE ${allowed} AND ${days} AND julianday(at)>=julianday(@start/1000.0,'unixepoch') AND julianday(at)<julianday(@end/1000.0,'unixepoch')
    ${conflict ? 'AND NOT EXISTS(SELECT 1 FROM codex_usage_conflicts c WHERE c.account=e.account AND c.event_id=unhex(e.event_key))' : ''}
    ORDER BY at DESC LIMIT @limit`);
  let seen=0;
  if(!warm)for (const r of rows.iterate(params) as Iterable<LedgerRecord>) {
    const row=unpackRow(r);
    if (Number.isFinite(row.at)) {yield row;if(++seen>=params.limit)return;}
  }
}

function* externalReceipts(
  db: Database.Database,
  params: { start: number; end: number; limit: number },
  indexed: Iterable<[string, Fact, string?]>,
  markIncomplete: () => void,
): Generator<Fact> {
  if (!db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_dedup_events'").get()) return;
  const ids = new Map<string,Map<string,Map<string,Fact>>>();
  function sessionIndex(account:string,session:string){
    let sessions=ids.get(account);
    if(!sessions)ids.set(account,sessions=new Map());
    let calls=sessions.get(session);
    if(!calls)sessions.set(session,calls=new Map());
    return calls;
  }
  for (const [id, f, key] of indexed) {
    const k = key ?? usageRequestKey(id);
    if (k && f.session && f.account) sessionIndex(f.account,f.session).set(k, f);
  }
  const projects = (
    db.prepare('SELECT id,path FROM projects ORDER BY length(path) DESC').all() as {
      id: string;
      path: string;
    }[]
  ).filter((p) => p.path && p.path !== '/home/xlli/ymchen');
  const users = new Map(
    (db.prepare('SELECT id,username FROM users').all() as { id: string; username: string }[]).map((r) => [
      r.username,
      r.id,
    ]),
  );
  // Repeated requests usually share the same directory. Resolve it once per
  // query so ownership changes are visible without caching names or grants.
  const directories=new Map<string,{user?:string;project?:string}>();
  function directory(cwd:string) {
    let entry=directories.get(cwd);
    if(!entry){
      const user=directoryUser(cwd),path=cwd.replace(/\/+$/, '');
      const project=projects.find(p=>path===p.path||path.startsWith(p.path+'/'))?.id??path.split('/').pop();
      entry={user:user?(users.get(user)??user):undefined,project:project||undefined};
      directories.set(cwd,entry);
    }
    return entry;
  }
  const rows = externalRows(db,params);
  for (const row of rows) {
    const { at,t,session,turn } = row;
    const calls = session && ids.get(row.account)?.get(session);
    const existing = calls && (calls.get(t._request_key ?? row.event_key) ?? calls.get(row.event_key));
    if (existing && existing.account === row.account && existing.session === session) {
      // One identity contributes once. A conflict cannot prove a turn, sender
      // or quota share even when the total token count happens to agree.
      if(existing.at!==at || (existing.turn && turn && existing.turn!==turn) ||
          tokenColumns.some(k=>(existing.tokens[k]??null)!==(t[k]??null))) {
        existing.origin='未确认';
        existing.quotaConflict=true;
        markIncomplete();
        continue;
      }
      existing.turn ??= turn;
      if (existing.quotaWeight !== undefined)
        existing.quotaWeight=receiptUsdEstimate(row.model,row.tier,t)?.amount??null;
      if(existing.unbound && !existing.user && !existing.agent && !existing.project) {
        const attribution=directory(row.cwd);
        existing.origin='平台外';
        existing.user=attribution.user;
        existing.project=attribution.project;
      }
      continue;
    }
    const {user,project}=directory(row.cwd);
    const tokens = {
      input_tokens: t.input_tokens ?? null,
      cached_input_tokens: t.cached_input_tokens ?? null,
      output_tokens: t.output_tokens ?? null,
      reasoning_output_tokens: t.reasoning_output_tokens ?? null,
      total_tokens: t.total_tokens ?? null,
    };
    const cost = receiptUsdEstimate(row.model, row.tier, tokens);
    yield {
      id: row.id,
      account: row.account,
      quotaWeight: cost?.amount ?? null,
      session,
      turn,
      engine: 'codex',
      origin: session ? '平台外' : '未确认',
      model: row.model ?? undefined,
      requests: 1,
      at,
      key: '',
      tokens,
      user,
      project,
      cost: cost ? { unit: 'USD', amount: cost.amount, breakdown: cost.breakdown } : undefined,
    };
  }
}
