import type Database from 'better-sqlite3';
import {statisticsLocalId,statisticsSchemas} from '../db/statistics-database.js';
import {tokenColumns} from '../db/statistics-storage.js';

export function dailyActor(binding:string) {
 return `CASE WHEN r.at_ms>=t.since THEN COALESCE(p.actor,
   (SELECT f.actor FROM recovered f WHERE f.source=r.source AND f.request_id=r.request_id))
   ELSE ${binding}.binding_owner END`;
}
export const dayRange='BETWEEN CAST(@start/86400000 AS INTEGER) AND CAST((@end-1)/86400000 AS INTEGER)';
// SQL aliases b and t are the daily bucket and its immutable template.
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
export function dailyFacts(db:Database.Database,projects=false){
 const schemas=statisticsSchemas(db);
 const sources=projects?'source_projects':'owned';
 return `, buckets AS MATERIALIZED (
   SELECT d.*,CASE WHEN first_ms>=@start AND last_ms<@end AND priced IN (0,requests)
    AND s.binding_owner=@owner AND NOT EXISTS(SELECT 1 FROM tracked t WHERE t.source=d.source AND d.last_ms>=t.since)
    AND ${completeDailyEvidence}
    ${projects?"AND (s.project IS NOT NULL OR s.agent<>'codex' OR s.engine IS NULL)":''}
    THEN 1 ELSE 0 END usable
   FROM statistics_daily d JOIN ${sources} s USING(source)
   WHERE day ${dayRange} AND last_ms>=@start AND first_ms<@end
    AND NOT EXISTS(SELECT 1 FROM statistics_day_changes c WHERE c.day=d.day AND c.source=d.source)
 ), fallback AS MATERIALIZED (
   SELECT DISTINCT source,day FROM buckets WHERE usable=0 UNION
   SELECT source,day FROM statistics_day_changes JOIN ${sources} USING(source) WHERE day ${dayRange}
 ), facts AS MATERIALIZED (
   SELECT NULL actor_project,b.source,NULL request_id,NULL at,b.requests,b.tool_calls,b.tool_rounds,b.amount,
    t.shape->>'$.cost.unit' unit,t.shape->>'$.cost.basis' basis,t.shape->>'$.cost.complete' complete,
    ${dailyFact} fact
   FROM buckets b JOIN statistics_templates t ON t.id=b.template WHERE b.usable=1
   UNION ALL
   ${schemas.map((schema,i)=>`SELECT p.project actor_project,r.source,r.request_id,r.at,1,r.tool_calls,r.tool_calls>0,r.amount,r.unit,r.basis,r.complete,r.fact
   FROM fallback f CROSS JOIN ${schema}.statistics_request_details r
   JOIN ${sources} owner ON owner.source=f.source
   LEFT JOIN tracked t ON t.source=r.source
   LEFT JOIN proven p ON p.source=r.source AND p.message=r.input_id
   WHERE (${dailyActor('owner')})=@owner AND r.source=f.source AND r.at_ms>=max(@start,f.day*86400000) AND r.at_ms<min(@end,(f.day+1)*86400000)
    AND r.inherited IS NOT 1 AND NOT EXISTS(SELECT 1 FROM buckets b WHERE b.source=f.source
     AND b.day=f.day AND b.template=${statisticsLocalId('r.template',i,schemas.length)} AND b.usable=1)`).join(' UNION ALL ')}
 )`;
}
