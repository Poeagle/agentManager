import { getDb } from '../db/index.js';

export const LEGACY_FRESH_SESSION_TASK = '新会话';

/** A task starts from the first real conversation input when a session was
 * opened idle, including sessions reset by earlier versions. */
export function rememberFirstSessionTask(sessionId: string, input: string): string | null {
  const label = input.trim().replace(/\s+/g, ' ').slice(0, 100);
  if (!label || label === LEGACY_FRESH_SESSION_TASK) return null;
  const result = getDb()
    .prepare("UPDATE sessions SET task=?, updated_at=datetime('now') WHERE id=? AND TRIM(COALESCE(task,'')) IN ('', ?)")
    .run(label, sessionId, LEGACY_FRESH_SESSION_TASK);
  return result.changes ? label : null;
}
