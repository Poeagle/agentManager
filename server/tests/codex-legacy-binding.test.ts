import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { getDb } from '../src/db/index.js';
import { getAgent } from '../src/services/agents/index.js';
import { persistCodexBinding } from '../src/services/agents/codex/identity.js';
import { createTestDatabase } from './helpers/database.js';

it('recovers hook bindings before startup and matches legacy history on a separate connection', async () => {
  const fixture = createTestDatabase();
  const app = Fastify();
  const abort = new AbortController();
  let recovery: Promise<void> | undefined;
  try {
    const home = join(fixture.dir, 'codex');
    const rollouts = join(home, 'sessions', '2026', '01', '01');
    mkdirSync(rollouts, { recursive: true });
    vi.stubEnv('CODEX_HOME', home);
    vi.stubEnv('AGENTMANAGER_DB_PATH', fixture.path);
    vi.stubEnv('AGENTMANAGER_MANAGE_CODEX_ENGINES', 'false');

    const db = getDb();
    const paths = ['/hook', '/unique', '/ambiguous', '/remote', '/prompt', '/in-use', '/managed', '/fresh', '/neutral-only', '/neutral-in-use'];
    for (const path of paths) {
      db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run(path, path, path);
      db.prepare(`
        INSERT INTO sessions (id, project_id, cli_type, task, status, created_at)
        VALUES (?, ?, 'codex', ?, 'completed', '2026-01-01 00:00:00')
      `).run(path.slice(1) + '-tab', path, path === '/prompt' ? 'Agent (Codex): recover this task' : 'Terminal');
    }
    db.prepare("UPDATE sessions SET agent_environment_id = 'account:other' WHERE id = 'remote-tab'").run();
    db.prepare("UPDATE sessions SET agent_session_host = 'managed' WHERE id = 'managed-tab'").run();
    db.prepare("UPDATE sessions SET created_at = datetime('now') WHERE id = 'fresh-tab'").run();
    const writeRollout = (cwd: string, prompt = '', instructionSize = 0, timestamp = '2026-01-01T00:00:02Z') => {
      const id = randomUUID();
      writeFileSync(join(rollouts, `rollout-test-${id}.jsonl`), [
        JSON.stringify({ type: 'session_meta', payload: { id, cwd, timestamp, instructions: 'i'.repeat(instructionSize) } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: prompt } }),
      ].join('\n'));
      return id;
    };
    const hookId = writeRollout('/in-use');
    const neutralId = writeRollout('/neutral-in-use');
    db.prepare("UPDATE sessions SET native_session_id = ? WHERE id = 'neutral-only-tab'").run(neutralId);
    db.prepare("UPDATE sessions SET agent_environment_id = '' WHERE id = 'unique-tab'").run();
    const uniqueId = writeRollout('/unique');
    const promptId = writeRollout('/prompt', 'recover this task', 30_000);
    writeRollout('/prompt', 'other prompt');
    writeRollout('/ambiguous');
    writeRollout('/ambiguous');
    writeRollout('/remote');
    writeRollout('/managed');
    writeRollout('/fresh', '', 0, new Date().toISOString());
    await expect(persistCodexBinding('hook-tab', hookId)).resolves.toBeUndefined();
    const before = new Map([['/hook', hookId], ['/neutral-only', neutralId]]);
    const bindings = () => db.prepare('SELECT id, native_session_id AS nativeId FROM sessions ORDER BY id').all();
    getAgent('codex').identity.recover?.();
    expect(bindings()).toEqual(paths.map(path => ({
      id: path.slice(1) + '-tab',
      nativeId: before.get(path) ?? null,
    })).sort((a, b) => a.id.localeCompare(b.id)));

    // This connection can serve requests during the scan and cannot write the recovered bindings.
    db.pragma('query_only = ON');
    app.get('/bindings', bindings);
    await app.ready();
    const identity = getAgent('codex').identity;
    const cancelled = new AbortController();
    const beforeRecovery = bindings();
    const interrupted = identity.recoverInBackground?.(cancelled.signal);
    cancelled.abort();
    await interrupted;
    expect(bindings()).toEqual(beforeRecovery);

    recovery = identity.recoverInBackground?.(abort.signal);
    expect(recovery).toBeInstanceOf(Promise);
    const [response] = await Promise.all([app.inject('/bindings'), recovery]);
    expect(response.statusCode).toBe(200);
    const after = new Map([...before, ['/unique', uniqueId], ['/prompt', promptId]]);
    expect(bindings()).toEqual(paths.map(path => ({
      id: path.slice(1) + '-tab',
      nativeId: after.get(path) ?? null,
    })).sort((a, b) => a.id.localeCompare(b.id)));
  } finally {
    abort.abort();
    await recovery?.catch(() => {});
    await app.close();
    fixture.cleanup();
    vi.unstubAllEnvs();
  }
}, 15_000);
