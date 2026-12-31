// Indexed usage lookups first match COALESCE(agent_id,cli_type). Only
// pre-registry rows without either field need this native-column fallback.
export const legacySessionAgentSql =
    "CASE WHEN COALESCE(codex_session_id,'')<>'' AND COALESCE(claude_session_id,'')='' THEN 'codex' ELSE 'claude' END";
