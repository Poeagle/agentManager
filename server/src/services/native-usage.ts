export const unboundNativeSource = `NOT EXISTS (
      SELECT 1 FROM session_statistics_events e INDEXED BY session_statistics_owner_bindings WHERE e.source=n.source
        AND evidence='platform' AND owner_id IS NOT NULL
        AND json_extract(fact,'$.action') IN ('create','resume') AND json_extract(fact,'$.state')='accepted'
    ) AND NOT EXISTS (
      SELECT 1 FROM sessions s WHERE s.agent_id=n.agent AND COALESCE(s.agent_environment_id,'native')=n.environment
        AND s.native_session_id=n.native_id AND s.created_by_user_id IS NOT NULL
    ) AND NOT EXISTS (
      SELECT 1 FROM session_tab_usage_sources t WHERE t.source=n.source AND t.owner_id IS NOT NULL
    )`;

// Traverse only unbound native spawns. A direct (even ambiguous) platform
// binding stops inheritance. Keep the joins driven by the requested sources:
// a full scan of the statistics table on every streamed receipt stalls the UI.
export const nativeUsageLinks = `
  native_links AS NOT MATERIALIZED (
    SELECT p.* FROM statistics_native_parents p CROSS JOIN session_statistics_sources n USING(source)
    WHERE ${unboundNativeSource}
  )`;

// Walk up only from the selected day or notification. UNION deduplicates
// repeated edges. Cycles have no terminal binding and produce no root.
export const nativeUsageRoots = `${nativeUsageLinks}, paths(source,ancestor,ancestor_id) AS (
    SELECT t.source,l.parent_source,l.parent_native_id FROM today t CROSS JOIN native_links l ON l.source=t.source
    UNION
    SELECT r.source,l.parent_source,l.parent_native_id FROM paths r CROSS JOIN native_links l ON l.source=r.ancestor
  ), native_roots(source,root,root_id) AS (
    SELECT source,ancestor,ancestor_id FROM paths
    WHERE NOT EXISTS (SELECT 1 FROM native_links l WHERE l.source=paths.ancestor)
  )`;
