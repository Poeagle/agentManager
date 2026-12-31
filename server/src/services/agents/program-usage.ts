import { getDb } from '../../db/index.js';

// A transfer or resume can depend on a program before the new binding is persisted.
const preparing = new Map<string, number>();
const uninstalling = new Set<string>();

export function assertProgramAvailable(id: string) {
  if (uninstalling.has(id)) throw Object.assign(Error('此 Agent 程序正在卸载'), { statusCode: 409 });
}

export async function withProgramUse<T>(id: string, operation: () => Promise<T>): Promise<T> {
  assertProgramAvailable(id);
  preparing.set(id, (preparing.get(id) ?? 0) + 1);
  try {
    return await operation();
  } finally {
    const remaining = preparing.get(id)! - 1;
    if (remaining) preparing.set(id, remaining);
    else preparing.delete(id);
  }
}

export function programsInUse() {
  const rows = getDb().prepare(`
    WITH bound(id) AS (
      SELECT session_id FROM platform_ai_conversations WHERE session_id IS NOT NULL
      UNION SELECT target_session_id FROM scheduled_tasks WHERE target_type='existing' AND enabled=1
      UNION SELECT json_extract(tab.value, '$.id') FROM user_ui_state state,
        json_each(CASE WHEN json_valid(state.value) THEN state.value ELSE '{}' END, '$.terminalInstances') tab
        WHERE state.key LIKE 'project:%' AND tab.type='object'
    )
    SELECT DISTINCT COALESCE(agent_id,cli_type) AS agent FROM sessions
    WHERE status IN ('pending','launching','running','detached','released') OR id IN (SELECT id FROM bound)
  `).all() as { agent: string }[];
  return new Set([...preparing.keys(), ...rows.map(row => row.agent)]);
}

export async function withUnusedProgram<T>(id: string, operation: () => Promise<T>) {
  if (programsInUse().has(id)) throw Object.assign(Error('仍有 agent 使用此程序，请先切换或关闭相关 agent'), { statusCode: 409 });
  uninstalling.add(id);
  try {
    return await operation();
  } finally {
    uninstalling.delete(id);
  }
}
