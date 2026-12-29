import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { lstatSync } from 'node:fs';
import { getDb } from '../../../db/index.js';
import { config } from '../../../config.js';
import { NATIVE_SESSION_ID_RE } from '../native-identifiers.js';
import { subscriptionAlias } from './environments.js';
import { responseUsage } from '../response-usage.js';
import type { AgentStatistics } from '../types.js';

// The shared gateway bypasses CODEX_HOME. This is the only durable request
// source for those calls, including after a session is closed or replaced.
export function initSubscriptionUsage(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS subscription_receipts(
    seq INTEGER PRIMARY KEY, account TEXT NOT NULL, identity TEXT NOT NULL, event TEXT NOT NULL,
    at INTEGER NOT NULL, cwd TEXT NOT NULL, actor TEXT, model TEXT, requests INTEGER NOT NULL,
    tokens TEXT NOT NULL, estimate TEXT, customer_key_id TEXT, UNIQUE(account,identity,event));
    CREATE INDEX IF NOT EXISTS subscription_time ON subscription_receipts(account,identity,at);
    CREATE INDEX IF NOT EXISTS subscription_sequence ON subscription_receipts(account,identity,seq);
    CREATE TABLE IF NOT EXISTS subscription_usage_import AS
      SELECT s.agent_id agent,s.native_session_id native,s.agent_environment_id binding,
        s.created_by_user_id owner,p.path cwd,0 cursor,unixepoch('subsec')*1000 cutoff,
        EXISTS(SELECT 1 FROM session_user_access a WHERE a.session_id=s.id) shared
      FROM sessions s JOIN projects p ON p.id=s.project_id
      WHERE s.agent_id IN ('deepseek','opencode','pi') AND s.agent_environment_id GLOB 'provider:_sub_*'
        AND s.native_session_id IS NOT NULL;`);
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
}

const insert = `INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens,estimate,customer_key_id)
 VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account,identity,event) DO NOTHING`;
const digest = (...parts:unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export function observeSubscription(response:Response, account:string, model:string, at:number,
                                    context:{cwd:string;actor?:string;customerKeyId?:string}) {
  if (!response.body) return response;
  const identity = getDb().prepare('SELECT identity FROM codex_account_status WHERE account=?').pluck().get(account);
  if (typeof identity !== 'string') return response;
  const observer = responseUsage(true, (tokens,id) => {
    try {
      getDb().prepare(insert).run(account,identity,digest('response',id || randomUUID()),at,context.cwd,
        context.actor ?? null,model,1,JSON.stringify(tokens),null,context.customerKeyId??null);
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
  const alias='provider:'+subscriptionAlias(account);
  const jobs=db.prepare('SELECT rowid,* FROM subscription_usage_import WHERE binding=? LIMIT 8').all(alias) as ImportJob[];
  if(!jobs.length)return;
  const identity=db.prepare('SELECT identity FROM codex_account_status WHERE account=?').pluck().get(account)
    ??db.prepare('SELECT identity FROM codex_usage_sources WHERE account=?').pluck().get(account);
  if(typeof identity!=='string')return;
  const save=db.prepare(insert);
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
      if(!journal.prepare('SELECT 1 FROM binding WHERE owner=? AND environment=?').get(job.owner,alias)){
        done.run(job.rowid);continue;
      }
      const rows=journal.prepare(`SELECT seq,body->'$.statistics' stats FROM messages
        WHERE seq>? ORDER BY seq LIMIT 128`).all(job.cursor) as {seq:number;stats:string|null}[];
      db.transaction(()=>{
        for(const row of rows){
          if(!row.stats)continue;
          const stats=JSON.parse(row.stats) as AgentStatistics;
          const at=Date.parse(stats.conclusion?.start_at??stats.item_at??'');
          if(!(at<job.cutoff)||!stats.tokens||!stats.requests)continue;
          const estimate=stats.cost?.unit==='USD'&&stats.cost.complete?JSON.stringify(stats.cost):null;
          save.run(account,identity,digest(job.agent,job.native,row.seq),at,job.cwd,job.shared?null:job.owner,
            null,stats.requests,JSON.stringify(stats.tokens),estimate,null);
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
