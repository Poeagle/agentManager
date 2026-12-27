import type Database from 'better-sqlite3';
import {statisticsSchemas} from '../db/statistics-database.js';
// Restrict native input matching to sources in the requested window. A
// follow-up turn is attributable only when every input has the same owner
// and project. Never let a missing or ambiguous match disappear in a join.
export const inputEvidence = (db:Database.Database)=>`attempts AS MATERIALIZED (
   ${statisticsSchemas(db).map(schema=>`SELECT a.* FROM today CROSS JOIN ${schema}.statistics_input_attempts a USING(source)`).join(' UNION ALL ')}
 ), tracked AS MATERIALIZED (
   SELECT source,min(started) AS since FROM attempts GROUP BY source
 ), inputs AS MATERIALIZED (
   ${statisticsSchemas(db).map(schema=>`SELECT e.source,e.fact->>'$.turn_id' turn,e.fact->>'$.message_id' message,
     e.fact->>'$.client_id' client
   FROM tracked CROSS JOIN ${schema}.session_statistics_events e USING(source)
   WHERE e.evidence='native' AND e.fact->>'$.action'='input' AND e.fact->>'$.state'='accepted'`).join(' UNION ALL ')}
 ), unique_messages AS (
   SELECT source,message FROM inputs GROUP BY source,message
   HAVING count(DISTINCT turn)=1 AND count(turn)=count(*)
 ), candidates AS MATERIALIZED (
   SELECT i.source,i.turn,i.message,min(a.actor) actor,min(a.project) project,
     min(a.operation) operation,min(a.state) state
   FROM inputs i JOIN unique_messages USING(source,message)
   JOIN attempts a ON a.source=i.source AND a.state<>'failed'
     AND ((a.client IS NOT NULL AND a.client=i.client) OR (a.message IS NOT NULL AND a.message=i.message))
   GROUP BY i.source,i.turn,i.message HAVING count(DISTINCT a.operation)=1
 ), verified AS MATERIALIZED (
   SELECT source,min(turn) turn,min(message) message,min(actor) actor,min(project) project,min(state) state
   FROM candidates GROUP BY source,operation HAVING count(*)=1
 ), eligible_turns AS (
   SELECT i.source,i.turn FROM inputs i LEFT JOIN verified v USING(source,turn,message)
   GROUP BY i.source,i.turn
   HAVING count(*)=count(v.message) AND (count(DISTINCT i.message)=1 OR (
     min(v.state)='accepted' AND max(v.state)='accepted'
     AND count(v.actor)=count(*) AND count(DISTINCT v.actor)=1
     AND (count(v.project)=0 OR (count(v.project)=count(*) AND count(DISTINCT v.project)=1))))
 ), proven AS MATERIALIZED (
   SELECT v.source,v.turn,v.message,v.actor,v.project
   FROM verified v JOIN eligible_turns USING(source,turn)
 )`;
