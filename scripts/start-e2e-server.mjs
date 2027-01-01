import { appendFileSync, existsSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'url';
import { createE2eWorkspace } from './e2e-workspace.mjs';
import { superviseE2eProcess } from './e2e-process.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
async function startFixtureServer(testRoot, scratch) {
  const interruptSetup = () => process.exit(0);
  process.once('SIGINT', interruptSetup);
  process.once('SIGTERM', interruptSetup);
  process.once('disconnect', () => {
    // The supervisor is gone. This instance owns the workspace until it exits.
    process.once('exit', () => {
      rmSync(scratch, { recursive: true, force: true });
      rmSync(testRoot, { recursive: true, force: true });
    });
    process.kill(process.pid, 'SIGTERM');
  });

  const attachmentRoot = join(scratch, 'attachments');
  const fakeHome = join(testRoot, 'home');
  const fixtureBin = join(testRoot, 'bin');
  const projectPaths = [
    join(testRoot, 'persistence-project'),
    join(testRoot, 'prompt-copy-project'),
  ];

  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(fixtureBin, { recursive: true });
  const managedEngine = join(fixtureBin, 'managed-engine.cjs');
  writeFileSync(managedEngine, '#!' + process.execPath + '\n' +
    readFileSync(join(repoRoot, 'server/tests/helpers/managed-engine.cjs'), 'utf8'), {mode:0o700});
  // Reload verifies the installed client version before attaching the fake TUI.
  // The browser suite supplies that version without launching an installed CLI.
  writeFileSync(join(fixtureBin, 'codex'), `#!/bin/sh
  case "$*" in
    --version) echo 'codex-cli 0.167.0' ;;
    'debug models --bundled') echo '{"models":[{"model_messages":{"instructions_template":"Fixture instructions"}}]}' ;;
    *) exit 1 ;;
  esac
  `, {mode:0o700});
  for (const projectPath of projectPaths) mkdirSync(projectPath, { recursive: true });
  Object.assign(process.env, {
    // The isolated home has no browser install. Keep the test bundle away from deployed assets.
    PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || join(process.platform === 'darwin'
      ? join(homedir(), 'Library/Caches') : process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ms-playwright'),
    AGENTMANAGER_DIAGRAM_ASSETS: join(repoRoot, 'dashboard/.test-data', 'renderer-' + (process.env.E2E_API_PORT || '43110')),
    HOME: fakeHome,
    AGENTMANAGER_OPENCODE_BIN: managedEngine,
    AGENTMANAGER_DSH_BIN: managedEngine,
    AGENTMANAGER_PI_BIN: managedEngine,
    TMPDIR: scratch,
    XDG_CONFIG_HOME: join(scratch, 'config'),
    AGENTMANAGER_ARCHIVE_KEY_FILE: 'auto',
    PATH: fixtureBin + ':' + (process.env.PATH || ''),
    CODEX_HOME: join(fakeHome, '.codex'),
    PORT: process.env.E2E_API_PORT || '43110',
    HOST: '127.0.0.1',
    LOG_LEVEL: 'silent',
    NODE_ENV: 'development',
    AGENTMANAGER_ATTACHMENTS_DIR: attachmentRoot,
    AGENTMANAGER_TAB_STORAGE_DIR: join(scratch, 'tabs'),
    AGENTMANAGER_DB_PATH: join(testRoot, 'agentmanager.db'),
    AGENTMANAGER_CODEX_STREAM_SOCKET: join(testRoot, 'codex.sock'),
    AGENTMANAGER_MANAGE_CODEX_ENGINES: 'false',
    AGENTMANAGER_TEST_INLINE_AGENTS: '1',
    AGENTMANAGER_SKIP_UPDATE_CHECK: '1',
  });

  await import('../server/src/index.ts');
  // Keep background requests inside the browser fixture, even if a CLI is installed.
  const {getAgent} = await import('../server/src/services/agents/registry.ts');
  const accountFile = join(testRoot, 'background-account.json');
  getAgent('codex').backgroundModel = async (userId, messages, signal) => {
    if (signal.aborted || !existsSync(accountFile)) return;
    const account = JSON.parse(readFileSync(accountFile, 'utf8'));
    if (userId !== account.userId) return;
    appendFileSync(accountFile + '.requests', JSON.stringify({userId, messages}) + '\n');
    return {content:account.content, model:'account-fixture'};
  };
  // Substitute the ACP process for both host and sandbox execution in this fixture server.
  const { freehand, freehandCodec } = await import('../server/src/services/agents/freehand/driver.ts');
  freehand.command = () => managedEngine;
  // The fixture has no native direct-client receipt pipe. Meter its HTTP calls in the gateway.
  freehand.directClient = () => false;
  freehand.program = ({ env, gateway, contextWindow }) => ({
    command: managedEngine, args: ['acp'], codec: freehandCodec(),
    env: { ...env, FAKE_ACP_LOAD: JSON.stringify({
      model: gateway.model, baseURL: gateway.url, headers: gateway.headers, apiKey: gateway.token, contextWindow,
    }) },
  });
  process.off('SIGINT', interruptSetup);
  process.off('SIGTERM', interruptSetup);
}

if (process.argv[2] === '--fixture-server' && process.send) {
  await startFixtureServer(process.argv[3], process.argv[4]);
} else {
  const workspace = createE2eWorkspace(repoRoot);
  process.once('exit', workspace.cleanup);
  superviseE2eProcess(fileURLToPath(import.meta.url), ['--fixture-server', workspace.testRoot, workspace.scratch]);
}
