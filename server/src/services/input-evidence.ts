// Restrict native input matching to sources in the requested window. A
// duplicate client identity or an overlapping turn cannot confer ownership.
export const inputEvidence = `attempts AS MATERIALIZED (
   SELECT a.* FROM today CROSS JOIN statistics_input_attempts a USING(source)
 ), tracked AS MATERIALIZED (
   SELECT source,min(started) AS since FROM attempts GROUP BY source
 ), inputs AS MATERIALIZED (
   SELECT e.source,e.fact->>'$.turn_id' turn,e.fact->>'$.message_id' message,
     e.fact->>'$.client_id' client
   FROM tracked CROSS JOIN session_statistics_events e USING(source)
   WHERE e.evidence='native' AND e.fact->>'$.action'='input' AND e.fact->>'$.state'='accepted'
 ), unique_turns AS (
   SELECT source,turn,min(message) message FROM inputs WHERE turn IS NOT NULL
   GROUP BY source,turn HAVING count(DISTINCT message)=1
 ), unique_messages AS (
   SELECT source,message FROM inputs GROUP BY source,message HAVING count(DISTINCT turn)=1
 ), matches_by_turn AS (
   SELECT i.source,i.turn,i.message,min(a.actor) actor,min(a.project) project,min(a.operation) operation
   FROM inputs i JOIN unique_turns USING(source,turn,message) JOIN unique_messages USING(source,message)
   JOIN attempts a ON a.source=i.source AND a.state<>'failed'
     AND ((a.client IS NOT NULL AND a.client=i.client) OR (a.message IS NOT NULL AND a.message=i.message))
   GROUP BY i.source,i.turn,i.message HAVING count(DISTINCT a.operation)=1
 ), proven AS MATERIALIZED (
   SELECT source,min(turn) turn,min(message) message,min(actor) actor,min(project) project
   FROM matches_by_turn GROUP BY source,operation HAVING count(*)=1
 )`;
