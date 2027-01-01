import {receiptLookup} from './usage-partitions.js';
import type Database from 'better-sqlite3';
import {statisticsSchema,statisticsSchemas} from '../../../db/statistics-database.js';
import {quotaShare} from '../../../shared/account-metrics.js';
import {estimateUsageUsd} from './usage-credits.js';
import {getDb} from '../../../db/index.js';
import {tokenColumns} from '../../../db/statistics-storage.js';
import {dailyActor,dailyAttribution,dailyStatement} from '../../daily-usage-facts.js';
import {inputEvidence} from '../../input-evidence.js';
import {usageRequestKey} from './usage-storage.js';

const registered=new WeakSet<ReturnType<typeof getDb>>();

export function registerUsageLedger(db:ReturnType<typeof getDb>):ReturnType<typeof getDb>{
  if(!registered.has(db)){
    db.function('ledger_request_key',{deterministic:true},usageRequestKey);
    registered.add(db);
  }
  return db;
}

export const ledgerMatch=(account='@account')=>`l.account=${account} AND l.event_id=unhex(ledger_request_key(r.request_id))
        AND l.day IS NOT NULL AND julianday(l.at)=julianday(r.at)
        AND l.metadata->>'$._session'=s.native_id
        AND ${tokenColumns.map(k=>'l.'+k+' IS r.'+k).join(' AND ')}
      AND NOT EXISTS(SELECT 1 FROM codex_usage_conflicts c WHERE c.account=l.account AND c.event_id=l.event_id)`;

// Count the intersection once. The session receipt is evidence for the
// ledger entry, never a second contribution to the account total.
export function accountSources(account:string,total:number,subscription=true){
  const db=registerUsageLedger(getDb());
  const platform=db.prepare(`WITH today AS MATERIALIZED (
      SELECT s.source,s.native_id FROM session_statistics_sources s
      WHERE s.agent='codex' AND s.environment=@account
        AND EXISTS(SELECT 1 FROM statistics_input_attempts a WHERE a.source=s.source)
    ), ${inputEvidence(db)}, candidates_by_event AS (
      ${statisticsSchemas(db).map(schema=>`SELECT l.event_id,l.total_tokens
      FROM proven p JOIN today s USING(source)
      CROSS JOIN ${schema}.statistics_receipts r ON r.source=p.source AND r.input_id=p.message AND r.inherited IS NOT 1
      JOIN ${receiptLookup(db)} l ON ${ledgerMatch()}
        ${subscription&&account==='native'?"AND l.provider IS NOT 'native'":''}
        AND (l.metadata->>'$._turn' IS NULL OR l.metadata->>'$._turn'=p.turn)
      `).join(' UNION ALL ')}
    ), matched AS (
      SELECT event_id,min(total_tokens) tokens FROM candidates_by_event GROUP BY event_id HAVING COUNT(*)=1
    ) SELECT coalesce(sum(tokens),0) FROM matched`).pluck().get({account}) as number;
  // Unmatched receipts may be delayed. No reliable per-turn negative
  // evidence is available from the local CLI.
  if(!Number.isSafeInteger(total)||platform>total)return null;
  return {platform,pending:total-platform,external:null};
}

// Both selectors run against the same request index. Daily totals restrict
// ownership before matching. A conversation segment uses native file positions.
// The day query checks this on the local shard, before namespacing template IDs.
export const quotaPrice=`(price.shape->>'$.cost.unit'='credits' OR
  (price.shape->>'$.cost.unit'='USD' AND price.shape->>'$.cost.basis'='public_usd_reference'))`;

export type QuotaScope =
  | {source:string;after:number;through:number}
  | {bindings:string;owner:string;projects:Map<string|null,number>;visible?:Set<string>};

export function prepareQuotaMatch(db:Database.Database,scope:{bindings:string;visible?:Set<string>}|{source:string}):Database.Statement{
  registerUsageLedger(db);
  const daily='bindings' in scope;
  const selection=daily?scope.bindings:`WITH eligible AS (
    SELECT source,native_id,NULL project FROM session_statistics_sources
    WHERE source=@source AND agent='codex' AND environment=@account
  )`;
  const project=daily&&scope.visible
    ?'coalesce(p.project,s.project,(SELECT CASE WHEN count(*)=1 THEN min(id) END FROM projects WHERE path=l.cwd))'
    :'NULL';
  // Match eligible requests against the account, independently of which
  // minute recorded a jump. The report cutoff bounds the numerator.
  const receipts=daily?'day_receipts':statisticsSchema(db,scope.source)+'.statistics_receipts';
  const priceFilter=daily?'':`AND EXISTS(SELECT 1 FROM ${statisticsSchema(db,scope.source)}.statistics_templates price
    WHERE price.id=r.template AND ${quotaPrice})`;
  return dailyStatement(db,`${selection}
    SELECT l.model,l.tier,${tokenColumns.map(k=>'l.'+k)},
      ${project} project
    FROM eligible s CROSS JOIN ${receipts} r USING(source)
    ${daily?dailyAttribution:''}
    CROSS JOIN ${receiptLookup(db)} l ON ${ledgerMatch()}
      AND (@account<>'native' OR l.provider IS NOT 'native')
    WHERE r.inherited IS NOT 1 AND r.at_ms>=@start AND r.at_ms<@end
      AND ${daily?`(${dailyActor('s')})=@owner
        AND (l.metadata->>'$._turn' IS NULL OR p.turn IS NULL OR l.metadata->>'$._turn'=p.turn)`
        :'r.position>@after AND r.position<=@through'}
      ${priceFilter}
      AND r.at_ms<=@published
    GROUP BY l.event_id HAVING count(*)=1`);
}

export function matchedQuota(account:string,published:string,start:number,end:number,scope:QuotaScope,
  basis:{accountUsd:number;quota:number}){
  const daily='bindings' in scope;
  const rows=prepareQuotaMatch(getDb(),scope).iterate({
      account,published:Date.parse(published),start,end,...daily?{owner:scope.owner}:scope
    }) as Iterable<{model:string|null;tier:string|null;project:string|null;
      input_tokens:number|null;cached_input_tokens:number|null;output_tokens:number|null}>;
  let total:number|null=null;
  const amounts=new Map<string|null,number>();
  for(const row of rows){
    const amount=estimateUsageUsd(row.model,row.tier,{input_tokens:row.input_tokens,
      cached_input_tokens:row.cached_input_tokens,output_tokens:row.output_tokens});
    if(amount==null||!Number.isFinite(amount)||amount<0)continue;
    total=(total??0)+amount;
    if(daily&&scope.visible){
      const key=row.project&&scope.visible.has(row.project)?row.project:null;
      amounts.set(key,(amounts.get(key)??0)+amount);
    }
  }
  const share=quotaShare(total,basis.accountUsd,basis.quota);
  if(share!=null&&daily)for(const [key,amount] of amounts){
    const value=quotaShare(amount,basis.accountUsd,basis.quota);
    if(value!=null)scope.projects.set(key,value);
  }
  return share;
}
