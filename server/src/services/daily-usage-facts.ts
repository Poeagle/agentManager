import type Database from 'better-sqlite3';
import {statisticsSchemas} from '../db/statistics-database.js';
import {tokenColumns} from '../db/statistics-storage.js';

// Cache only compiled SQL. All identities, permissions and time windows
// are evaluated again inside the caller's transaction.
const plans=new WeakMap<Database.Database,Map<string,Database.Statement>>();
export function dailyStatement(db:Database.Database,sql:string):Database.Statement {
 let entries=plans.get(db);
 if(!entries)plans.set(db,entries=new Map());
 const existing=entries.get(sql);
 if(existing)return existing;
 const statement=db.prepare(sql);
 if(entries.size>=10)entries.delete(entries.keys().next().value!);
 entries.set(sql,statement);
 return statement;
}

// Match one row per receipt. A verified message has a unique turn and
// recovery is keyed by the receipt. Correlated subqueries inside GROUP BY
// otherwise rescan the recovery table for each aggregate.
export const dailyAttribution=`LEFT JOIN tracked t ON t.source=r.source
   LEFT JOIN proven p ON p.source=r.source AND p.message=r.input_id
   LEFT JOIN recovered f ON f.source=r.source AND f.request_id=r.request_id`;
export function dailyActor(binding:string) {
 return `CASE WHEN r.at_ms>=t.since THEN COALESCE(p.actor,f.actor) ELSE ${binding}.binding_owner END`;
}
export const dayRange='BETWEEN CAST(@start/86400000 AS INTEGER) AND CAST((@end-1)/86400000 AS INTEGER)';
// SQL aliases b and t are the bucket and its immutable template.
export const completeDailyEvidence = `evidence->>'invalid'=0 AND evidence->>'parts' IN (0,requests)
    AND evidence->>'reasoningKnown' IN (0,requests)
    AND ${tokenColumns.map((_,i)=>`json_extract(evidence,'$.known[${i}]') IN (0,requests)`).join(' AND ')}`;
export const dailyFact = `CASE WHEN json_type(t.shape,'$.cost')='object' THEN
    json_set(t.shape,${tokenColumns.map(k=>`'$.tokens.${k}',b.${k}`)},
     '$.cost.amount',b.amount,'$.cost.breakdown',CASE WHEN b.evidence->>'parts'>0 THEN
     json_object('input',b.evidence->>'input','cache',b.evidence->>'cache','output',b.evidence->>'output',
       'reasoning',CASE WHEN b.evidence->>'reasoningKnown'>0 THEN b.evidence->>'reasoning' END) END)
    ELSE json_set(t.shape,${tokenColumns.map(k=>`'$.tokens.${k}',b.${k}`)}) END`;

// Each source/template/UTC day is represented exactly once. A dirty source-day
// is read directly, including new templates absent from the previous rollup.
export function dailyFacts(db:Database.Database,ledgerAgent?:string){
 const projects=!!ledgerAgent;
 const schemas=statisticsSchemas(db);
 const sources=projects?'source_projects':'owned';
 // Probe physical primary keys. A JOIN with the cross-shard view expands
 // all historical receipts. A UNION of fallback queries compiles the full
 // attribution graph once per shard even when the result is materialized.
 const lookups=schemas.map(schema=>`(SELECT r.fact FROM ${schema}.statistics_request_details r
     WHERE r.source=f.source AND r.request_id=f.request_id)`);
 // Prove ownership from narrow receipt columns before inflating details.
 // A mixed bucket must still use row-level authorization. A transfer or
 // corrected attempt is visible immediately in this same read transaction.
 return `, attributed AS MATERIALIZED (
   SELECT r.source,r.request_id,r.at_ms/86400000 AS day,r.template,r.at,r.amount,r.tool_calls,p.project,
     ${dailyActor('s')} actor ${projects?',s.project AS original_project':''}
   FROM day_receipts r JOIN ${sources} s ON s.source=r.source
   ${dailyAttribution}
 ), credited AS MATERIALIZED (
   SELECT source,day,template,count(*) seen,
     count(*) FILTER (WHERE actor=@owner
       ${projects?'AND (project IS NULL OR project IS original_project)':''}) AS mine
   FROM attributed GROUP BY source,day,template
 ), buckets AS MATERIALIZED (
   SELECT d.*,CASE WHEN first_ms>=@start AND last_ms<@end AND priced IN (0,requests)
    AND c.seen=d.requests AND c.mine=d.requests
    AND ${completeDailyEvidence}
    ${projects?`AND (s.project IS NOT NULL OR s.agent<>'${ledgerAgent!.replaceAll("'","''")}' OR s.engine IS NULL)`:''}
    THEN 1 ELSE 0 END usable
   FROM statistics_daily d JOIN ${sources} s USING(source)
   LEFT JOIN credited c USING(source,day,template)
   WHERE day ${dayRange} AND last_ms>=@start AND first_ms<@end
    AND NOT EXISTS(SELECT 1 FROM statistics_day_changes c WHERE c.day=d.day AND c.source=d.source)
 ), fallback AS MATERIALIZED (
   SELECT a.* FROM attributed a
   LEFT JOIN buckets b ON b.source=a.source AND b.day=a.day AND b.template=a.template AND b.usable=1
   WHERE a.actor=@owner AND b.source IS NULL
 ), details AS MATERIALIZED (
   SELECT f.*, ${lookups.length===1?lookups[0]:`coalesce(${lookups})`} AS fact
   FROM fallback f
 ), facts AS MATERIALIZED (
   SELECT NULL actor_project,b.source,NULL request_id,NULL at,b.requests,b.tool_calls,b.tool_rounds,b.amount,
    t.shape->>'$.cost.unit' unit,t.shape->>'$.cost.basis' basis,t.shape->>'$.cost.complete' complete,
    ${dailyFact} fact
   FROM buckets b JOIN statistics_templates t ON t.id=b.template WHERE b.usable=1
   UNION ALL
   SELECT project,source,request_id,at,1,tool_calls,tool_calls>0,amount,
     fact->>'$.cost.unit',fact->>'$.cost.basis',fact->>'$.cost.complete',fact FROM details
 )`;
}
