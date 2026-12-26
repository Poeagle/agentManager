import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { isAdmin } from './auth.js';
import { config } from './config.js';
import { getReconnectStatus } from './services/session-manager.js';

export function registerStartupRoutes(app: FastifyInstance, shutdown: (code: number) => Promise<void>) {
  // Version check via GitHub releases — used by dashboard and desktop app
  // Supports ?channel=stable|beta|canary query param (default: stable)
  // - stable: prefer newest non-prerelease; fall back to newest prerelease if no stable exists
  // - beta: newest prerelease
  // - canary: newest release of any kind
  const GITHUB_RELEASES_URL = 'https://api.github.com/repos/ai-genius-automations/agentmanager/releases?per_page=20';
  const _versionCache = new Map<string, { version: string; name: string; url: string; prerelease: boolean; checkedAt: number }>();

  interface GitHubRelease {
    tag_name?: string;
    name?: string;
    html_url?: string;
    prerelease?: boolean;
    draft?: boolean;
  }

  app.get('/api/version-check', async (req, reply) => {
    const requestedChannel = (req.query as Record<string, string>).channel || 'stable';
    if (!['stable', 'beta', 'canary'].includes(requestedChannel)) {
      return reply.code(400).send({ error: 'channel must be stable, beta, or canary' });
    }
    const channel = requestedChannel;
    try {
      const now = Date.now();
      const cached = _versionCache.get(channel);
      if (cached && (now - cached.checkedAt) < 300_000) {
        return { current: serverVersion, latest: cached.version, name: cached.name, url: cached.url, prerelease: cached.prerelease, channel, updateAvailable: cached.version !== '' && cached.version !== serverVersion };
      }

      const resp = await fetch(GITHUB_RELEASES_URL, {
        headers: { 'Accept': 'application/vnd.github+json', 'User-Agent': 'AgentManager' },
        signal: AbortSignal.timeout(5000),
      });

      if (!resp.ok) {
        const fallback = cached;
        return {
          current: serverVersion,
          latest: fallback?.version || '',
          name: fallback?.name || '',
          url: fallback?.url || '',
          prerelease: fallback?.prerelease || false,
          channel,
          updateAvailable: !!fallback?.version && fallback.version !== serverVersion,
          unavailable: true,
        };
      }

      const releases = (await resp.json() as GitHubRelease[]).filter(r => !r.draft);

      let pick: GitHubRelease | undefined;
      if (channel === 'stable') {
        // Prefer first non-prerelease; fall back to newest prerelease if no stable exists
        pick = releases.find(r => !r.prerelease) || releases[0];
      } else if (channel === 'beta') {
        pick = releases.find(r => r.prerelease) || releases[0];
      } else {
        // alpha/canary — newest of any kind
        pick = releases[0];
      }

      const latestVersion = (pick?.tag_name || '').replace(/^v/, '');
      const entry = { version: latestVersion, name: pick?.name || '', url: pick?.html_url || '', prerelease: pick?.prerelease || false, checkedAt: now };
      _versionCache.set(channel, entry);

      return {
        current: serverVersion,
        latest: latestVersion,
        name: entry.name,
        url: entry.url,
        prerelease: entry.prerelease,
        channel,
        updateAvailable: latestVersion !== '' && latestVersion !== serverVersion,
      };
    } catch {
      const fallback = _versionCache.get(channel);
      return {
        current: serverVersion,
        latest: fallback?.version || '',
        name: fallback?.name || '',
        url: fallback?.url || '',
        prerelease: fallback?.prerelease || false,
        channel,
        updateAvailable: !!fallback?.version && fallback.version !== serverVersion,
        unavailable: true,
      };
    }
  });

  // Return the update command — the dashboard handles copy-to-clipboard.
  app.get('/api/update-command', async () => {
    return {
      command: 'npx -y agentmanager@latest',
    };
  });

  // Health check — read version from package.json
  let serverVersion = '0.0.0';
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json',import.meta.url), 'utf-8'));
    serverVersion = pkg.version || '0.0.0';
  } catch {}

  app.get('/api/health', { logLevel: 'silent' }, async () => {
    const reconnect = getReconnectStatus();
    return {
      name: 'agentmanager',
      version: serverVersion,
      status: 'running',
      uptime: process.uptime(),
      reconnecting: reconnect.reconnecting,
      reconnectTotal: reconnect.total,
      reconnectDone: reconnect.done,
    };
  });

  // Restart server — exits the process so the parent (CLI/systemd/Electron) can relaunch
  app.post('/api/restart', async (req, reply) => {
    if (!isAdmin(req.user!.id)) return reply.status(403).send({ error: 'Admin only' });
    setTimeout(() => { void shutdown(0); }, 500);
    return { ok: true, message: 'Server restarting...' };
  });

  // Network info — returns local IP addresses for the settings UI hint
  app.get('/api/network-info', async () => {
    const { networkInterfaces } = await import('os');
    const nets = networkInterfaces();
    const addresses: string[] = [];
    for (const iface of Object.values(nets)) {
      if (!iface) continue;
      for (const net of iface) {
        if (!net.internal && net.family === 'IPv4') {
          addresses.push(net.address);
        }
      }
    }
    return { addresses, port: config.port };
  });
}
