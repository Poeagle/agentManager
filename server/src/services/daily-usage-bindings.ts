import type Database from 'better-sqlite3';
import {statisticsSchemas, statisticsLocalId} from '../db/statistics-database.js';
import {tokenColumns} from '../db/statistics-storage.js';
import {inputEvidence} from './input-evidence.js';
import {nativeUsageRoots} from './native-usage.js';
import {superAgentChannelSql} from './super-agent-usage.js';

// A source belongs to its original accepted binding. Older sessions without
// binding events are attributable only when current and retained bindings agree.
export const firstBinding = (column: 'owner_id'|'fact',schema='') => `(
  SELECT ${column} FROM ${schema}session_statistics_events e WHERE e.source=n.source
    AND evidence='platform' AND owner_id IS NOT NULL
    AND json_extract(fact,'$.action') IN ('create','resume') AND json_extract(fact,'$.state')='accepted'
  ORDER BY occurred_at,id LIMIT 1
)`;
// A source and its binding events reside on exactly one shard. ORDER BY
// over the union view otherwise walks each binding index for every source.
function bindingLookup(db:Database.Database,column:'owner_id'|'fact'){
  const probes=statisticsSchemas(db).map(schema=>firstBinding(column,schema+'.'));
  return probes.length===1?probes[0]:`coalesce(${probes.join(',')})`;
}
export const sourceOwner = (db:Database.Database)=>`COALESCE(${bindingLookup(db,'owner_id')},(
  SELECT CASE WHEN MIN(owner)=MAX(owner) THEN MIN(owner) END FROM (
    SELECT created_by_user_id AS owner FROM sessions s WHERE s.agent_id=n.agent
      AND COALESCE(s.agent_environment_id,'native')=n.environment AND s.native_session_id=n.native_id
      AND s.created_by_user_id IS NOT NULL
    UNION ALL
    SELECT owner_id FROM session_tab_usage_sources t WHERE t.source=n.source AND t.owner_id IS NOT NULL
  )
))`;

export const sourceProject = (owner:'@owner'|'b.binding_owner') => `CASE WHEN binding_tab IS NOT NULL THEN COALESCE(
  json_extract(binding, '$.platform_project_id'),
  (SELECT project_id FROM sessions WHERE id=binding_tab AND created_by_user_id=${owner}),
  (SELECT project_id FROM session_tab_usage_sources WHERE tab_id=binding_tab AND source=b.source AND owner_id=${owner})
) ELSE (
  SELECT CASE WHEN MIN(project)=MAX(project) THEN NULLIF(MIN(project),'') END FROM (
    SELECT COALESCE(project_id,'') AS project FROM sessions s WHERE s.agent_id=b.agent
      AND COALESCE(s.agent_environment_id,'native')=b.environment AND s.native_session_id=b.native_id ${owner==='@owner'?'AND s.created_by_user_id=@owner':''}
    UNION ALL
    SELECT COALESCE(project_id,'') FROM session_tab_usage_sources t WHERE t.source=b.source ${owner==='@owner'?'AND t.owner_id=@owner':''}
  )
) END`;

// Without a lifecycle event, current and retained identities must agree on
// one tab. Directory names alone cannot establish a private channel binding.
const originalTab = `coalesce(b.binding_tab, (
  SELECT CASE WHEN min(tab)=max(tab) THEN min(tab) END FROM (
    SELECT id tab FROM sessions s WHERE s.agent_id=b.agent
      AND coalesce(s.agent_environment_id,'native')=b.environment AND s.native_session_id=b.native_id
      AND s.created_by_user_id=b.binding_owner
    UNION ALL
    SELECT tab_id FROM session_tab_usage_sources t WHERE t.source=b.source AND t.owner_id=b.binding_owner
  )
))`;

export function projectBindings(owner:'@owner'|'b.binding_owner', withTabs=false,name='project_bindings') {
  return `${name} AS MATERIALIZED (
    SELECT b.receipt_source,b.binding_owner,b.agent,b.environment,b.receipt_native_id,
      b.project,${withTabs ? 'b.original_tab,' : ''}CASE WHEN b.project IS NULL AND b.binding_owner=${owner}
        THEN (${superAgentChannelSql(withTabs?'b.original_tab':originalTab,'b.binding_owner')}) END AS channel
    FROM (
      SELECT b.*, ${sourceProject(owner)} project${withTabs ? ', '+originalTab+' original_tab' : ''}
      FROM (SELECT *,binding->>'$.platform_session_id' binding_tab FROM bindings) b
      ${owner==='@owner' ? 'JOIN owned o ON o.source=b.receipt_source' : ''}
    ) b
  )`;
}

// Keep the original source for receipt joins, resolve only the binding through
// the ancestor. Both the admin audit and the user's totals use this mapping.
export const dailyBindings = (db:Database.Database,scoped=false)=>`${inputEvidence(db)}, ${nativeUsageRoots}, origins AS (
    SELECT s.source AS receipt_source, s.native_id AS receipt_native_id, s.agent, s.environment,
      coalesce(r.root,s.source) AS source, coalesce(r.root_id,s.native_id) AS native_id
    FROM ${scoped?'today s':'today JOIN session_statistics_sources s USING(source)'} LEFT JOIN native_roots r USING(source)
  ), bindings AS MATERIALIZED (
    SELECT n.*, ${sourceOwner(db)} AS binding_owner, ${bindingLookup(db,'fact')} AS binding FROM origins n
  )`;

// A directory identifies a project, never a sender. A missing client receipt
// can use the original session owner only when the ledger and scope agree.
// Keep this separate from proven, which is evidence of platform submission.
export function dailyReceipts(db:Database.Database,priceFilter?:string,narrow=false,scoped=false,details=false) {
  // Bound receipt joins before combining shards. The global union can
  // otherwise expand all historical rows when even one day is dirty.
  const schemas=statisticsSchemas(db);
  const bindings=`${dailyBindings(db,scoped)}, day_receipts AS MATERIALIZED (
    ${schemas.map((schema,i)=>`SELECT r.source,r.request_id,r.input_id,r.at,r.at_ms,r.amount,r.tool_calls,
      r.inherited,${details?'r.details,price.shape,':''}${statisticsLocalId('r.template',i,schemas.length)} AS template,${tokenColumns.map(k=>'r.'+k)}
      FROM today t CROSS JOIN ${schema}.statistics_receipts r USING(source)
      ${details||priceFilter?`CROSS JOIN ${schema}.statistics_templates price ON price.id=r.template AND ${priceFilter||'1'}`:''}
      WHERE r.inherited IS NOT 1 AND r.at_ms>=${narrow?'@receiptStart':'@start'} AND r.at_ms<${narrow?'@receiptEnd':'@end'}`).join(' UNION ALL ')}
  )`;
  return bindings;
}
