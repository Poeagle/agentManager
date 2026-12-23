// Only traverse unbound native spawns. A direct (even ambiguous) platform
// binding stops inheritance. Start from roots so cycles cannot claim an owner.
// Parent keys include the adapter and Engine and need no live parent file.
export const nativeUsageRoots = `
  native_links AS MATERIALIZED (
    SELECT p.* FROM statistics_native_parents p JOIN session_statistics_sources n USING(source)
    WHERE NOT EXISTS (
      SELECT 1 FROM session_statistics_events e WHERE e.source=n.source
        AND evidence='platform' AND owner_id IS NOT NULL
        AND json_extract(fact,'$.action') IN ('create','resume') AND json_extract(fact,'$.state')='accepted'
    ) AND NOT EXISTS (
      SELECT 1 FROM sessions s WHERE s.agent_id=n.agent AND COALESCE(s.agent_environment_id,'native')=n.environment
        AND s.native_session_id=n.native_id AND s.created_by_user_id IS NOT NULL
    ) AND NOT EXISTS (
      SELECT 1 FROM session_tab_usage_sources t WHERE t.source=n.source AND t.owner_id IS NOT NULL
    )
  ), native_roots(source,root,root_id) AS (
    SELECT source,parent_source,parent_native_id FROM native_links
    WHERE parent_source NOT IN (SELECT source FROM native_links)
    UNION ALL
    SELECT l.source,r.root,r.root_id FROM native_roots r JOIN native_links l ON l.parent_source=r.source
  )`;
