import {loginFor} from './api-login.js';
import {readAgentManagement} from '../management-store.js';
import {apiSourceAgents,apiSources} from '../api-keys.js';
import Database from 'better-sqlite3';
import {type ForwardUsage,receiptDigest as digest} from '../gateway-receipts.js';
import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { lstatSync } from 'node:fs';
import { getDb } from '../../../db/index.js';
import { config } from '../../../config.js';
import { NATIVE_SESSION_ID_RE } from '../native-identifiers.js';
import { subscriptionAlias } from './environments.js';
import { responseUsage } from '../response-usage.js';
import type { AgentStatistics } from '../types.js';

// Tariff group names are the actual request models, not the current binding.
// Never assign one model to a mixed turn or a partially priced settlement.
function settledModel({tokens,requests,cost}: Pick<AgentStatistics,'tokens'|'requests'|'cost'>) {
  const groups=cost?.tariffs;
  if(!tokens || !cost?.complete || !Array.isArray(groups) || !groups.length) return null;
  const model=groups[0]?.model;
  if(typeof model!=='string' || !model.trim()) return null;
  let n=0,input=0,cache=0,output=0;
  for(const g of groups){
    const t=g?.tokens;
    if(g?.model!==model || !t || !Number.isSafeInteger(g.requests) || g.requests<=0 ||
      ![t.input,t.cache,t.write5,t.write60,t.output].every(v=>Number.isSafeInteger(v)&&v>=0)) return null;
    n+=g.requests;
    input+=t.input+t.cache+t.write5+t.write60;
    cache+=t.cache;
    output+=t.output;
  }
  return n===requests && input===tokens.input_tokens && cache===tokens.cached_input_tokens &&
    output===tokens.output_tokens && (tokens.total_tokens==null || input+output===tokens.total_tokens) ? model : null;
}

// The shared gateway bypasses CODEX_HOME. This is the only durable request
// source for those calls, including after a session is closed or replaced.
export function initSubscriptionUsage(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS subscription_receipts(
    seq INTEGER PRIMARY KEY, account TEXT NOT NULL, identity TEXT NOT NULL, event TEXT NOT NULL,
    at INTEGER NOT NULL, cwd TEXT NOT NULL, actor TEXT, model TEXT, requests INTEGER NOT NULL,
    tokens TEXT NOT NULL, estimate TEXT, customer_key_id TEXT, UNIQUE(account,identity,event));
    CREATE INDEX IF NOT EXISTS subscription_api_actor_time ON subscription_receipts(actor,at) WHERE identity='api';
    CREATE INDEX IF NOT EXISTS subscription_analysis_time ON subscription_receipts(at) WHERE identity IN ('api','attempt');
    CREATE INDEX IF NOT EXISTS subscription_time ON subscription_receipts(account,identity,at);
    CREATE INDEX IF NOT EXISTS subscription_sequence ON subscription_receipts(account,identity,seq);
    CREATE TABLE IF NOT EXISTS subscription_usage_import AS
      SELECT s.agent_id agent,s.native_session_id native,s.agent_environment_id binding,
        s.created_by_user_id owner,p.path cwd,0 cursor,unixepoch('subsec')*1000 cutoff,
        EXISTS(SELECT 1 FROM session_user_access a WHERE a.session_id=s.id) shared
      FROM sessions s JOIN projects p ON p.id=s.project_id
      WHERE s.agent_id IN ('deepseek','opencode','pi') AND s.agent_environment_id GLOB 'provider:_sub_*'
        AND s.native_session_id IS NOT NULL;`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('subscription_receipts') WHERE name='telemetry'").get())
    db.exec('ALTER TABLE subscription_receipts ADD COLUMN telemetry TEXT');
  db.exec(`CREATE INDEX IF NOT EXISTS subscription_tab_time ON subscription_receipts(json_extract(telemetry,'$.tab'),at)
    WHERE telemetry IS NOT NULL AND identity IN ('api','attempt')`);
  // Each index marks the rollout of live metering for another set of routes.
  // Revisit only the missing bindings. Existing imports deduplicate by journal sequence.
  const hasIndex=db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?");
  const directMetered=!!hasIndex.get('subscription_import_account');
  if (!directMetered || !hasIndex.get('subscription_import_binding')) {
    db.transaction(()=>{
      const upgrade=!!db.prepare("SELECT 1 FROM pragma_table_info('subscription_usage_import') WHERE name='api_account'").get();
      if(!upgrade)db.exec('ALTER TABLE subscription_usage_import ADD COLUMN api_account TEXT');
      db.exec(`CREATE INDEX IF NOT EXISTS subscription_import_account ON subscription_usage_import(api_account);
        CREATE INDEX IF NOT EXISTS subscription_import_binding ON subscription_usage_import(binding)`);
      const logins=readAgentManagement('codex').providers
        .filter(p=>loginFor(p.id,p.fields)).map(p=>'provider:'+p.id);
      const aliases=apiSources().flatMap(p=>typeof p.fields.sourceBinding==='string'
        ? [{binding:p.fields.sourceBinding,account:'provider:'+p.id}] : []);
      db.prepare(`INSERT INTO subscription_usage_import
        WITH bindings AS (
          SELECT s.id,s.agent_id,s.native_session_id,s.agent_environment_id,s.created_by_user_id,s.project_id,
            coalesce(a.value->>'$.account',CASE
            WHEN s.agent_environment_id LIKE 'linked:'||s.agent_id||':%'
              THEN 'provider:'||substr(s.agent_environment_id,length('linked:'||s.agent_id||':')+1)
            ELSE s.agent_environment_id END) AS target_account
          FROM sessions s LEFT JOIN json_each(@aliases) a ON a.value->>'$.binding'=s.agent_environment_id
          WHERE s.native_session_id IS NOT NULL AND s.agent_id IN (SELECT value FROM json_each(@agents))
        )
        SELECT s.agent_id,s.native_session_id,s.agent_environment_id,s.created_by_user_id,p.path,0,@cutoff,
          EXISTS(SELECT 1 FROM session_user_access a WHERE a.session_id=s.id),s.target_account
        FROM bindings s JOIN projects p ON p.id=s.project_id
        WHERE s.target_account GLOB 'provider:*' AND s.target_account NOT GLOB 'provider:_sub_*'
          AND ((NOT @directMetered AND (NOT @upgrade OR s.agent_environment_id GLOB 'provider:*'))
               OR s.target_account IN (SELECT value FROM json_each(@logins)))`)
        .run({directMetered:Number(directMetered),logins:JSON.stringify(logins),
          upgrade:Number(upgrade),agents:JSON.stringify(apiSourceAgents()),aliases:JSON.stringify(aliases),cutoff:Date.now()});
    })();
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('subscription_receipts') WHERE name='customer_key_id'").get()) {
    db.transaction(() => {
      db.exec('ALTER TABLE subscription_receipts ADD COLUMN customer_key_id TEXT');
      // Old forwarding did not record a key. Require a unique match in both
      // directions across the retained calls, scoped to the subscription.
      db.exec(`WITH matches AS (
        SELECT r.seq,c.key_id,count(*) OVER (PARTITION BY r.seq) nr,count(*) OVER (PARTITION BY c.id) nc
        FROM customer_model_calls c
        JOIN customer_model_keys k ON k.id=c.key_id
        JOIN subscription_receipts r ON r.at BETWEEN c.started_at AND c.started_at+100
          AND r.model=c.model AND k.binding='provider:_sub_'||replace(r.account,':','_')
        WHERE r.cwd='客户 API' AND r.actor IS NULL AND r.requests=1
          AND c.input_tokens=json_extract(r.tokens,'$.input_tokens')
          AND c.output_tokens=json_extract(r.tokens,'$.output_tokens')
          AND c.cached_tokens IS json_extract(r.tokens,'$.cached_input_tokens')
          AND c.reasoning_tokens IS json_extract(r.tokens,'$.reasoning_output_tokens')
      )
      UPDATE subscription_receipts SET customer_key_id=m.key_id
      FROM matches m WHERE subscription_receipts.seq=m.seq AND m.nr=1 AND m.nc=1`);
    })();
  }
  // Keep background reconciliation off the full receipt table.
  db.exec(`CREATE INDEX IF NOT EXISTS subscription_unresolved_model ON subscription_receipts(seq)
    WHERE identity='api' AND model IS NULL AND estimate IS NOT NULL`);
}

// Repair only missing metadata, outside startup migrations. Preserve the original
// counters and pricing evidence and commit each bounded page atomically.
export async function repairSettlementModels(signal:AbortSignal) {
  const db=getDb();
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_receipts'").get())return;
  const read=db.prepare(`SELECT seq,requests,tokens,estimate FROM subscription_receipts
    WHERE identity='api' AND model IS NULL AND estimate IS NOT NULL AND seq>? AND json_valid(tokens)
      AND CASE WHEN json_valid(estimate) THEN json_type(estimate,'$.tariffs')='array' END ORDER BY seq LIMIT 64`);
  const save=db.prepare(`UPDATE subscription_receipts SET model=?,telemetry=json_set(coalesce(telemetry,'{}'),'$.settled',json('true'))
      WHERE seq=? AND model IS NULL AND requests=? AND tokens=? AND estimate=?`);
  let cursor=0;
  while(!signal.aborted){
    const rows=read.all(cursor) as {seq:number;requests:number;tokens:string;estimate:string}[];
    if(!rows.length)break;
    db.transaction(()=>{
      for(const row of rows){
        const model=settledModel({requests:row.requests,tokens:JSON.parse(row.tokens),cost:JSON.parse(row.estimate)});
        if(model)save.run(model,row.seq,row.requests,row.tokens,row.estimate);
        cursor=row.seq;
      }
    })();
    if(rows.length<64)break;
    await new Promise<void>(resolve=>setImmediate(resolve));
  }

}

export function observeSubscription(response:Response, account:string, model:string, at:number,
                                    context:ForwardUsage) {
  if (!response.body) return response;
  const identity = getDb().prepare('SELECT identity FROM codex_account_status WHERE account=?').pluck().get(account);
  if (typeof identity !== 'string') return response;
  const requestId=context.attribution?.requestId??randomUUID();
  const telemetry=JSON.stringify(context.customerKeyId!=null ? {origin:'外部 API',requestId} :
    {origin:'平台内',...context.attribution,requestId});
  const observer = responseUsage(true, (tokens,id) => {
    try {
      getDb().prepare(`INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens,estimate,customer_key_id,telemetry)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account,identity,event) DO NOTHING`).run(
        account,identity,digest('response',id || requestId),at,context.cwd,
        context.actor ?? null,model,1,JSON.stringify(tokens),null,context.customerKeyId??null,telemetry);
    } catch {
      console.warn('Unable to persist shared subscription receipt');
    }
  });
  const body = response.body.pipeThrough(new TransformStream<Uint8Array,Uint8Array>({
    transform(bytes,controller) { observer.write(bytes); controller.enqueue(bytes); },
    flush() { observer.end(); },
  }));
  return new Response(body,{status:response.status,headers:response.headers});
}

type ImportJob = {rowid:number;native:string;agent:string;binding:string;owner:string;cwd:string;
  cursor:number;cutoff:number;shared:number};

// Capture only pre-upgrade final-answer counters, never the message text.
// Historical turns may span several requests. Keep their original count and
// recorded estimate together instead of inventing per-request token splits.
export function importSubscriptionUsage(account:string) {
  const db=getDb();
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_usage_import'").get())return;
  const api=account.startsWith('provider:');
  const binding=api?account:'provider:'+subscriptionAlias(account);
  const jobs=db.prepare(`SELECT rowid,* FROM subscription_usage_import WHERE ${api?'api_account':'binding'}=? LIMIT 8`).all(binding) as ImportJob[];
  if(!jobs.length)return;
  const identity=api?'api':db.prepare('SELECT identity FROM codex_account_status WHERE account=?').pluck().get(account)
    ??db.prepare('SELECT identity FROM codex_usage_sources WHERE account=?').pluck().get(account);
  if(typeof identity!=='string')return;
  const save=db.prepare(`INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens,estimate,telemetry)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account,identity,event) DO NOTHING`);
  const done=db.prepare('DELETE FROM subscription_usage_import WHERE rowid=?');
  for(const job of jobs){
    let journal:Database.Database|undefined;
    try {
      if(!NATIVE_SESSION_ID_RE.test(job.native)){done.run(job.rowid);continue;}
      let path=dirname(config.dbPath);
      for(const part of ['managed-sessions',job.agent,job.native,'public.sqlite']){
        path=join(path,part);
        if(lstatSync(path).isSymbolicLink())throw Error('Unexpected journal link');
      }
      journal=new Database(path,{readonly:true,fileMustExist:true,timeout:100});
      if(!journal.prepare('SELECT 1 FROM binding WHERE owner=? AND environment=?').get(job.owner,job.binding)){
        done.run(job.rowid);continue;
      }
      const rows=journal.prepare(`SELECT seq,CASE WHEN body->>'$.role'='assistant'
        AND coalesce(body->>'$.phase','')!='commentary' THEN body->'$.statistics' END stats
        FROM messages WHERE seq>? ORDER BY seq LIMIT 128`).all(job.cursor) as {seq:number;stats:string|null}[];
      db.transaction(()=>{
        for(const row of rows){
          if(!row.stats)continue;
          const stats=JSON.parse(row.stats) as AgentStatistics;
          const at=Date.parse(stats.conclusion?.start_at??stats.item_at??'');
          if(api&&!(Date.parse(stats.item_at??'')<job.cutoff))continue;
          if(!(at<job.cutoff)||!stats.tokens||!stats.requests)continue;
          const estimate=stats.cost?.complete&&(api||stats.cost.unit==='USD')?JSON.stringify(stats.cost):null;
          save.run(account,identity,digest(job.agent,job.native,row.seq),at,job.cwd,job.shared?null:job.owner,
            settledModel(stats),stats.requests,JSON.stringify(stats.tokens),estimate,
            JSON.stringify({engine:job.agent,native:job.native,origin:'平台内',settled:true,tools:Number.isSafeInteger(stats.tool_calls)&&stats.tool_calls>=0?stats.tool_calls:undefined}));
        }
        if(rows.length<128)done.run(job.rowid);
        else db.prepare('UPDATE subscription_usage_import SET cursor=? WHERE rowid=?').run(rows.at(-1)!.seq,job.rowid);
      })();
    }catch(error){
      if((error as NodeJS.ErrnoException).code==='ENOENT')done.run(job.rowid);
      else console.warn('Shared subscription usage import pending');
    }finally{journal?.close();}
  }
}
