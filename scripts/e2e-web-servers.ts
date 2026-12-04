import { join } from 'node:path';
import type { PlaywrightTestConfig } from '@playwright/test';

type WebServer = Exclude<NonNullable<PlaywrightTestConfig['webServer']>, readonly unknown[]>;
const gracefulShutdown = { signal: 'SIGTERM', timeout: 7_000 } as const;

export function e2eUiServer(uiPort: number, apiPort?: number, timeout = 60_000): WebServer {
  return {
    command: 'node ../scripts/start-e2e-ui.mjs',
    cwd: join(import.meta.dirname, '..', 'dashboard'),
    env: {
      VITE_CACHE_DIR: `.test-data/node_modules/.vite-e2e-${uiPort}`,
      VITE_PORT: String(uiPort),
      ...(apiPort === undefined ? {} : { VITE_API_TARGET: `http://127.0.0.1:${apiPort}` }),
    },
    url: `http://127.0.0.1:${uiPort}`,
    timeout,
    reuseExistingServer: false,
    gracefulShutdown,
  };
}

export function e2eWebServers(apiPort: number, uiPort: number, timeout = 60_000): WebServer[] {
  return [
    {
      command: 'node --import ./server/node_modules/tsx/dist/loader.mjs scripts/start-e2e-server.mjs',
      url: `http://127.0.0.1:${apiPort}/api/health`,
      timeout,
      reuseExistingServer: false,
      gracefulShutdown,
    },
    e2eUiServer(uiPort, apiPort, timeout),
  ];
}
