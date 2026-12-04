import { homedir } from 'node:os';
import { join } from 'node:path';
import { workerData } from 'node:worker_threads';
import { closeDb, getDb, openWorkerDatabase } from '../../../db/index.js';
import { selectCodexRolloutCandidate, type CodexRolloutCandidate } from './identity-parsing.js';
import { collectCodexRollouts } from './rollout-candidates.js';

type LegacyTab = {
  id: string;
  task: string;
  created_at: string;
  started_at_ms: number;
  project_path: string;
};

const matchWindow = 5 * 60 * 1000;
// The local rollout directory identifies only local terminal conversations.
const eligibleTab = `
  codex_session_id IS NULL AND claude_session_id IS NULL AND native_session_id IS NULL
  AND (COALESCE(agent_id, cli_type) = 'codex'
    OR (task = 'Terminal' AND COALESCE(agent_id, cli_type, 'claude') = 'claude'))
  AND COALESCE(NULLIF(agent_environment_id, ''), 'native') = 'native'
  AND (mode = 'terminal' OR COALESCE(agent_session_host, 'terminal') = 'terminal')
`;

function backfillLegacyCodexSessionIds(startedBefore: number): void {
  const db = getDb();
  const unbound = db.prepare(`
    SELECT s.id, s.task, s.created_at, unixepoch(s.created_at, 'subsec') * 1000 AS started_at_ms,
           p.path AS project_path
    FROM sessions s JOIN projects p ON p.id = s.project_id
    WHERE ${eligibleTab} AND unixepoch(s.created_at) < ?
  `).all(startedBefore) as LegacyTab[];
  if (unbound.length === 0) return;

  const tabsByProject = new Map<string, number[]>();
  for (const tab of unbound) {
    const starts = tabsByProject.get(tab.project_path) ?? [];
    starts.push(tab.started_at_ms);
    tabsByProject.set(tab.project_path, starts);
  }
  const rollouts: CodexRolloutCandidate[] = [];
  const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
  collectCodexRollouts(join(codexHome, 'sessions'), rollouts, candidate =>
    tabsByProject.get(candidate.cwd)?.some(at => Math.abs(candidate.startedAt - at) <= matchWindow) ?? false);
  if (rollouts.length === 0) return;

  const used = new Set((db.prepare(`
    SELECT codex_session_id AS native_id FROM sessions WHERE codex_session_id IS NOT NULL
    UNION
    SELECT native_session_id FROM sessions
      WHERE COALESCE(agent_id, cli_type) = 'codex' AND native_session_id IS NOT NULL
  `).all() as { native_id: string }[]).map(row => row.native_id));
  // Recheck ownership and eligibility at write time. A running API can remove
  // a tab, change its environment, or capture an authoritative binding.
  const bind = db.prepare(`
    UPDATE sessions SET cli_type = 'codex', codex_session_id = @native_id, updated_at = datetime('now')
    WHERE id = @id AND ${eligibleTab}
      AND created_at = @created_at AND task = @task
      AND project_id IN (SELECT id FROM projects WHERE path = @project_path)
      AND NOT EXISTS (
        SELECT 1 FROM sessions WHERE codex_session_id = @native_id
          OR (COALESCE(agent_id, cli_type) = 'codex' AND native_session_id = @native_id)
      )
  `);
  let captured = 0;
  let ambiguous = 0;
  for (const tab of unbound) {
    const expectedPrompt = tab.task === 'Terminal' ? '' : tab.task.replace(/^Agent \(.*?\): /, '');
    const nativeId = selectCodexRolloutCandidate(tab.started_at_ms, tab.project_path, rollouts, used, expectedPrompt, matchWindow);
    if (!nativeId) {
      const possible = rollouts.filter(rollout => !used.has(rollout.id)
        && rollout.cwd === tab.project_path && Math.abs(rollout.startedAt - tab.started_at_ms) <= matchWindow);
      if (possible.length > 1) ambiguous++;
      continue;
    }
    const { changes } = bind.run({ ...tab, native_id: nativeId });
    if (changes) {
      used.add(nativeId);
      captured++;
    }
  }
  if (captured > 0) console.log(`  Backfilled ${captured} legacy Codex conversation binding(s)`);
  if (ambiguous > 0) console.warn(`  Left ${ambiguous} legacy Codex session(s) unbound because multiple conversations matched`);
}

const { path, startedBefore } = workerData as { path: string; startedBefore: number };
openWorkerDatabase(path, false);
try {
  backfillLegacyCodexSessionIds(startedBefore);
} finally {
  closeDb();
}
