import { beforeEach } from 'vitest';

process.env.AGENTMANAGER_MANAGE_CODEX_ENGINES = 'false';

/** Tests inherit the invoking Codex/tmux process environment. Never allow a
 * nested server under test to listen on the developer instance's socket or
 * reuse its persistent CODEX_HOME. Individual tests opt in with vi.stubEnv. */
const RUNTIME_KEYS = [
  'AGENTMANAGER_CODEX_SUBSCRIPTION_TRANSPORT',
  'AGENTMANAGER_CODEX_SUBSCRIPTION_ZSTD',
  'AGENTMANAGER_CODEX_STREAM_SOCKET',
  'AGENTMANAGER_CODEX_PROVIDER_ENGINES',
  'AGENTMANAGER_RUNTIME_NAMESPACE',
  'CODEX_HOME',
  'AGENTMANAGER_ARCHIVE_KEY_FILE',
] as const;

beforeEach(() => {
  for (const key of RUNTIME_KEYS) delete process.env[key];
});
