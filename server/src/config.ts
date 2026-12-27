import dotenv from 'dotenv';
import { dirname, join } from 'path';
import { homedir } from 'os';
import { mkdirSync } from 'fs';
dotenv.config();

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Keep the server loopback-only unless LAN access is explicitly requested. */
export function resolveListenHost(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HOST?.trim()) return env.HOST.trim();
  return env.AGENTMANAGER_ALLOW_LAN === 'true' ? '::' : '127.0.0.1';
}

const dbPath = process.env.AGENTMANAGER_DB_PATH || (() => {
  const dir = join(homedir(), '.agentmanager');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, 'agentmanager.db');
})();

export const config = {
  port: parseInt(process.env.PORT || '42010', 10),
  host: resolveListenHost(),
  isDev: process.env.NODE_ENV !== 'production',
  logLevel: process.env.LOG_LEVEL || 'info',
  authToken: process.env.AGENTMANAGER_TOKEN || null,
  secureCookies: process.env.AGENTMANAGER_HTTPS === 'true',
  hookSecret: process.env.AGENTMANAGER_HOOK_SECRET?.trim() || null,
  allowLegacyLocalHooks: process.env.AGENTMANAGER_ALLOW_LEGACY_LOCAL_HOOKS !== 'false',
  loginRateLimitMax: positiveInt(process.env.AGENTMANAGER_LOGIN_RATE_LIMIT_MAX, 5),
  loginRateLimitWindowMs: positiveInt(process.env.AGENTMANAGER_LOGIN_RATE_LIMIT_WINDOW_MS, 15 * 60 * 1000),
  loginBlockMs: positiveInt(process.env.AGENTMANAGER_LOGIN_BLOCK_MS, 60 * 1000),
  eventRateLimitPerMinute: positiveInt(process.env.AGENTMANAGER_EVENT_RATE_LIMIT_PER_MINUTE, 300),
  eventRetentionMax: positiveInt(process.env.AGENTMANAGER_EVENT_RETENTION_MAX, 50_000),
  eventRetentionDays: positiveInt(process.env.AGENTMANAGER_EVENT_RETENTION_DAYS, 30),
  dbPath,
  /** Native Codex Engine socket managed by AgentManager. */
  nativeCodexSocket: process.env.AGENTMANAGER_CODEX_STREAM_SOCKET?.trim()
    || join(dirname(dbPath), 'codex-engine', 'codex.sock'),
  /** Start and recover Codex Engines with the AgentManager process lifecycle. */
  manageCodexEngines: process.env.AGENTMANAGER_MANAGE_CODEX_ENGINES !== 'false',
  /** Disable legacy launchd Engine jobs when the production platform starts. */
  takeoverCodexLaunchAgents: process.env.AGENTMANAGER_TAKEOVER_CODEX_LAUNCH_AGENTS !== 'false',
};
