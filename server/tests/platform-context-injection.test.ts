import { it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createTestDatabase } from './helpers/database.js';
import { getDb } from '../src/db/index.js';
import { configureStreamingPlatformSkills } from '../src/services/agents/codex/stream.js';

it('does not resend the platform catalog after a process restart when the durable hash matches', async () => {
  const fixture = createTestDatabase();
  const socket = '/tmp/no-rpc-needed-for-persisted-context';
  const native = 'persisted-thread';
  const text = 'Discover agent-docs when needed.';
  vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET', socket);
  try {
    getDb().prepare('INSERT INTO shared_resource_injections (scope_key,content_hash) VALUES (?,?)')
      .run(`${socket}:${native}:platform-skills`, createHash('sha256').update(text).digest('hex'));
    await expect(configureStreamingPlatformSkills(native, text)).resolves.toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
    fixture.cleanup();
  }
});
