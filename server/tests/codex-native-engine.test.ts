import { createServer, type Server } from 'http';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { createRequire } from 'module';
import { spawn, spawnSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { config } from '../src/config.js';
import { getDb } from '../src/db/index.js';
import {
  ensureNativeCodexEngine,
  inspectNativeCodexEngine,
  nativeCodexEngineSocket,
  nativeCodexModelCachePath,
  restartNativeCodexEngine,
  startNativeCodexEngineRecovery,
  stopNativeCodexEngine,
} from '../src/services/agents/codex/native-engine.js';
import { resolveUnixSocketPath, terminateDetachedProcess } from '../src/services/agents/codex/process-lifecycle.js';
import { configuredCodexEngines } from '../src/services/agents/codex/engine-context.js';
import { codexManagement, restoreManagedCodexProviders } from '../src/services/agents/codex/management.js';
import { managedCodexSocket } from '../src/services/agents/codex/provider-config.js';
import { updateAgentManagement } from '../src/services/agents/management-store.js';
import { capabilities } from '../src/services/agents/types.js';
import { createTestDatabase } from './helpers/database.js';

const require = createRequire(import.meta.url);
const fakeInitialize = `wss.on('connection', client => client.on('message', input => {
  const request = JSON.parse(input.toString());
  if (request.method === 'initialize') client.send(JSON.stringify({ id: request.id, result: { userAgent: 'fixture' } }));
}));`;

describe('AgentManager-managed Codex Engines', () => {
  let root = '';
  let server: Server | null = null;
  let sockets: WebSocketServer | null = null;
  let cleanupDatabase: (() => void) | null = null;
  let enginePids: number[] = [];
  let stopRecovery: (() => Promise<void>) | undefined;
  const priorTakeover = config.takeoverCodexLaunchAgents;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'codex-native-engine-'));
    enginePids = [];
    config.takeoverCodexLaunchAgents = false;
    vi.stubEnv('CODEX_HOME', join(root, 'native-home'));
  });

  afterEach(async () => {
    await stopRecovery?.();
    stopRecovery = undefined;
    if (sockets) {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>(resolve => sockets!.close(() => resolve()));
    }
    if (server) {
      await new Promise<void>(resolve => server!.close(() => resolve()));
    }
    for (const pid of enginePids) {
      await terminateDetachedProcess(pid, 'test Engine');
      expect(() => process.kill(pid, 0)).toThrow();
    }
    cleanupDatabase?.();
    cleanupDatabase = null;
    vi.unstubAllEnvs();
    config.takeoverCodexLaunchAgents = priorTakeover;
    rmSync(root, { recursive: true, force: true });
  });

  it('reports a live native Engine as managed when AgentManager owns its metadata', async () => {
    const socket = join(root, 'codex.sock');
    // lsof on macOS can omit the owner of a temporary Unix socket.
    const lsof = join(root, 'lsof');
    writeFileSync(lsof, `#!/bin/sh\n[ "$3" = "${realpathSync(root)}/codex.sock" ] && echo p${process.pid}\n`, {mode:0o755});
    vi.stubEnv('PATH', `${root}${delimiter}${process.env.PATH || ''}`);
    vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET', socket);
    server = createServer();
    sockets = new WebSocketServer({ server });
    sockets.on('connection', client => client.on('message', input => {
      const request = JSON.parse(input.toString());
      client.send(JSON.stringify({ id: request.id, result: { userAgent: 'fixture' } }));
    }));
    await new Promise<void>(resolve => server!.listen(socket, resolve));
    writeFileSync(join(root, 'engine.json'), JSON.stringify({
      owner: 'agentmanager',
      pid: process.pid,
      socket,
      startedAt: '2026-11-09T00:00:00.000Z',
      executable: '/test/codex',
    }));

    expect(nativeCodexEngineSocket()).toBe(socket);
    expect(await inspectNativeCodexEngine()).toMatchObject({
      socket,
      pid: process.pid,
      startedAt: '2026-11-09T00:00:00.000Z',
      status: 'ready',
      managed: true,
    });
  });

  it('does not report an Engine ready when a stale socket and live metadata PID remain', async () => {
    const socket = join(root, 'codex.sock');
    vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET', socket);
    const listener = createServer();
    await new Promise<void>(resolve => listener.listen(socket, resolve));
    // Closing the listener unlinks its original path, so move the inode first.
    renameSync(socket, socket + '.stale');
    await new Promise<void>(resolve => listener.close(() => resolve()));
    renameSync(socket + '.stale', socket);
    writeFileSync(join(root, 'engine.json'), JSON.stringify({
      owner: 'agentmanager',
      pid: process.pid,
      socket,
      startedAt: '2026-11-09T00:00:00.000Z',
      executable: '/test/codex',
    }));

    expect((await inspectNativeCodexEngine()).status).not.toBe('ready');
  });

  it('resolves Codex daemon socket symlinks before process inspection', () => {
    const target = join(root, 'daemon.sock');
    const socket = join(root, 'codex.sock');
    writeFileSync(target, '');
    symlinkSync(target, socket);
    expect(resolveUnixSocketPath(socket)).toBe(realpathSync(target));
  });

  it('prefers an AgentManager-managed Provider route over a legacy environment route', () => {
    const database = createTestDatabase();
    cleanupDatabase = database.cleanup;
    mkdirSync(join(database.dir, 'providers'));
    updateAgentManagement('codex', current => ({
      ...current,
      providers: [{
        id: 'xindu',
        name: 'xindu',
        kind: 'responses',
        enabled: true,
        fields: {
          baseUrl: 'https://example.com/v1',
          models: ['model-a'],
        },
      }],
    }));
    vi.stubEnv('AGENTMANAGER_CODEX_PROVIDER_ENGINES', JSON.stringify([{
      provider: 'xindu',
      socket: join(root, 'legacy.sock'),
      models: ['model-a'],
    }]));

    const route = configuredCodexEngines().find(engine => engine.provider === 'xindu');
    expect(route?.socket).toBe(managedCodexSocket('xindu'));
  });

  it('updates duplicate model ids only in the selected Provider catalog', async () => {
    const database = createTestDatabase();
    cleanupDatabase = database.cleanup;
    const nativeHome = join(database.dir, 'native');
    const providerHome = join(database.dir, 'provider');
    mkdirSync(nativeHome);
    mkdirSync(providerHome);
    const catalog = () => JSON.stringify({ models: [{
      slug: 'shared-model',
      display_name: 'Shared Model',
      context_window: 100,
      max_context_window: 100,
      effective_context_window_percent: 90,
      input_modalities: ['text'],
    }] });
    const nativeCatalog = join(nativeHome, 'models.json');
    const providerCatalog = join(providerHome, 'model-catalog.json');
    writeFileSync(nativeCatalog, catalog());
    writeFileSync(providerCatalog, catalog());
    writeFileSync(join(nativeHome, 'config.toml'), `model_catalog_json = ${JSON.stringify(nativeCatalog)}\n`);
    writeFileSync(join(providerHome, 'config.toml'), `model_catalog_json = ${JSON.stringify(providerCatalog)}\n`);
    vi.stubEnv('CODEX_HOME', nativeHome);
    updateAgentManagement('codex', current => ({
      ...current,
      providers: [{
        id: 'provider-a',
        name: 'Provider A',
        kind: 'responses',
        enabled: true,
        fields: {
          baseUrl: 'https://example.com/v1',
          codexHome: providerHome,
          models: ['shared-model'],
        },
      }],
    }));
    const management = codexManagement({
      id: 'codex',
      label: 'Codex',
      sessionHost: 'terminal',
      capabilities: capabilities(['history', 'runtime', 'input', 'stream']),
      presentation: { icon: 'codex', color: '#000' },
    });

    await management.updateModelConfigs?.([{
      provider: 'provider-a',
      model: 'shared-model',
      contextWindow: 200,
    }]);

    expect(JSON.parse(readFileSync(nativeCatalog, 'utf8')).models[0].context_window).toBe(100);
    expect(JSON.parse(readFileSync(providerCatalog, 'utf8')).models[0].context_window).toBe(200);
  });

  const supportsCatalogIsolation = process.platform === 'linux' &&
    spawnSync('/usr/bin/bwrap', ['--cap-drop', 'ALL', '--bind', '/', '/', '--', '/bin/true'], {
      stdio: 'ignore', timeout: 2_000,
    }).status === 0;

  it.runIf(supportsCatalogIsolation)('isolates the managed native model catalog while sharing settings and history', async () => {
    const database = createTestDatabase();
    cleanupDatabase = database.cleanup;
    const bin = join(root, 'bin');
    const home = process.env.CODEX_HOME!;
    const socket = join(root, 'engine', 'codex.sock');
    mkdirSync(bin);
    mkdirSync(home);
    writeFileSync(join(home, 'config.toml'), 'model = "fixture"\n');
    writeFileSync(join(home, 'models_cache.json'), '{"client_version":"external","models":[]}');
    mkdirSync(join(home, 'sessions'));
    const executable = join(bin, 'codex');
    writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const {WebSocketServer} = require(${JSON.stringify(require.resolve('ws'))});
const home = process.env.CODEX_HOME;
const socket = process.argv[process.argv.indexOf('--listen') + 1].slice('unix://'.length);
if (!fs.readFileSync(path.join(home, 'config.toml'), 'utf8').includes('fixture')) process.exit(1);
fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({client_version: 'managed', models: []}));
fs.writeFileSync(path.join(home, 'sessions', 'fixture'), 'shared history');
const wss = new WebSocketServer({server: require('node:http').createServer().listen(socket)});
${fakeInitialize}
`, {mode: 0o755});
    vi.stubEnv('PATH', bin + delimiter + process.env.PATH);
    vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET', socket);

    const engine = await ensureNativeCodexEngine(false);
    if (engine.pid) enginePids.push(engine.pid);
    try {
      expect(engine).toMatchObject({status: 'ready', managed: true});
      const sharedCache = join(home, 'models_cache.json');
      expect(JSON.parse(readFileSync(sharedCache, 'utf8')).client_version).toBe('external');
      writeFileSync(sharedCache, '{"client_version":"external-next","models":[]}');
      expect(JSON.parse(readFileSync(nativeCodexModelCachePath(), 'utf8')).client_version).toBe('managed');
      expect(readFileSync(join(home, 'sessions', 'fixture'), 'utf8')).toBe('shared history');
      expect(await ensureNativeCodexEngine(false)).toMatchObject({pid: engine.pid, managed: true});
    } finally {
      await stopNativeCodexEngine();
    }
  });

  it('finds and removes an orphan Engine when neither socket nor metadata remains', async () => {
    const database = createTestDatabase();
    cleanupDatabase = database.cleanup;
    const bin = join(root, 'bin');
    const socket = join(root, 'engine', 'codex.sock');
    mkdirSync(bin);
    const executable = join(bin, 'codex');
    const wsModule = require.resolve('ws');
    writeFileSync(executable, `#!${process.execPath}
const {createServer}=require('http');
const {WebSocketServer}=require(${JSON.stringify(wsModule)});
const {unlinkSync}=require('fs');
const args=process.argv.slice(2);
if(args[0]!=='app-server'){process.exit(0);}
if(process.env.FAKE_ORPHAN==='1'){setInterval(()=>{},1000);}else{
  const listen=args.indexOf('--listen');
  const socket=args[listen+1].replace(/^unix:\\/\\//,'');
  const server=createServer(),wss=new WebSocketServer({server});
  ${fakeInitialize}
  const close=()=>{for(const client of wss.clients)client.terminate();server.close(()=>{try{unlinkSync(socket)}catch{}process.exit(0)});};
  process.once('SIGTERM',close);process.once('SIGINT',close);server.listen(socket);
}
`, { mode: 0o755 });
    updateAgentManagement('codex', current => ({
      ...current,
      defaults: { ...current.defaults, nativeEngineCommand: executable },
    }));
    vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET', socket);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH || ''}`);
    const orphan = spawn(executable, ['app-server', '--listen', `unix://${socket}`], {
      detached: true,
      env: { ...process.env, FAKE_ORPHAN: '1' },
      stdio: 'ignore',
    });
    orphan.unref();
    enginePids.push(orphan.pid!);
    await new Promise(resolve => setTimeout(resolve, 100));

    const managed = await ensureNativeCodexEngine(false);

    expect(managed.status).toBe('ready');
    expect(managed.pid).not.toBe(orphan.pid);
    await vi.waitFor(() => expect(() => process.kill(orphan.pid!, 0)).toThrow());
    enginePids.push(managed.pid!);
    await stopNativeCodexEngine();
  }, 15_000);

  it.each(['startup', 'manual'] as const)('recovers an independent Provider through %s', async method => {
    const database = createTestDatabase();
    cleanupDatabase = database.cleanup;
    const bin = join(root, 'bin');
    const providerHome = join(root, 'provider-home');
    const socket = join(database.dir, 'codex-providers', 'provider-a.sock');
    mkdirSync(bin);
    mkdirSync(providerHome);
    const executable = join(bin, 'codex');
    const wsModule = require.resolve('ws');
    writeFileSync(executable, `#!${process.execPath}
const {createServer}=require('http');
const {WebSocketServer}=require(${JSON.stringify(wsModule)});
const {unlinkSync}=require('fs');
const args=process.argv.slice(2);
if(args[0]!=='app-server'){process.exit(0);}
if(process.env.FAKE_ORPHAN==='1'){setInterval(()=>{},1000);}else{
  const listen=args.indexOf('--listen');
  const socket=args[listen+1].replace(/^unix:\\/\\//,'');
  const server=createServer(),wss=new WebSocketServer({server});
  ${fakeInitialize}
  const close=()=>{for(const client of wss.clients)client.terminate();server.close(()=>{try{unlinkSync(socket)}catch{}process.exit(0)});};
  process.once('SIGTERM',close);process.once('SIGINT',close);server.listen(socket);
}
`, { mode: 0o755 });
    writeFileSync(join(providerHome, 'model-catalog.json'), JSON.stringify({
      models: [{
        slug: 'model-a',
        base_instructions: 'test',
        support_verbosity: true,
        default_verbosity: 'low',
        truncation_policy: { mode: 'tokens', limit: 1000 },
      }],
    }));
    updateAgentManagement('codex', current => ({
      ...current,
      providers: [{
        id: 'provider-a',
        name: 'Provider A',
        kind: 'responses',
        enabled: true,
        fields: {
          baseUrl: 'https://example.com/v1',
          codexHome: providerHome,
          command: executable,
          models: ['model-a'],
          defaultModel: 'model-a',
        },
      }],
    }));
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH || ''}`);
    const orphan = spawn(executable, [
      'app-server',
      '--listen',
      `unix://${socket}`,
      '-c',
      'model_provider="provider-a"',
    ], {
      detached: true,
      env: { ...process.env, CODEX_HOME: providerHome, FAKE_ORPHAN: '1' },
      stdio: 'ignore',
    });
    orphan.unref();
    enginePids.push(orphan.pid!);
    await new Promise(resolve => setTimeout(resolve, 100));

    const management = codexManagement({
      id: 'codex',
      label: 'Codex',
      sessionHost: 'terminal',
      capabilities: capabilities(['history', 'runtime', 'input', 'stream']),
      presentation: { icon: 'codex', color: '#000' },
    });
    if (method === 'startup') {
      await restoreManagedCodexProviders();
    } else {
      const attemptedStart = management.providerAction('provider-a', 'start').then(state => {
        const pid = state.providers.find(provider => provider.id === 'provider-a')?.pid;
        if (pid) enginePids.push(pid);
        return state;
      });
      await expect(attemptedStart).rejects.toThrow('进程仍在运行');
      expect(() => process.kill(orphan.pid!, 0)).not.toThrow();
      await terminateDetachedProcess(orphan.pid!, 'test Engine');
      getDb().prepare(`INSERT INTO sessions(id, task, mode, status, cli_type, agent_environment_id, native_session_id)
        VALUES ('bound-provider-tab', 'fixture', 'session', 'running', 'codex', 'provider:provider-a', 'fixture-thread')`).run();
      await expect(management.providerAction('provider-a', 'restart')).rejects.toThrow('无法确认占用 agent');
      await Promise.all([management.providerAction('provider-a', 'start'), management.providerAction('provider-a', 'start')]);
    }
    const providerState = await management.inspectProvider?.('provider-a');
    if (providerState?.pid) enginePids.push(providerState.pid);
    expect(providerState).toMatchObject({
      status: 'ready',
    });
    await vi.waitFor(() => expect(() => process.kill(orphan.pid!, 0)).toThrow());
    await management.providerAction('provider-a', 'start');
    expect((await management.inspectProvider?.('provider-a'))?.pid).toBe(providerState?.pid);
    if (method === 'startup') {
      const catalogPath = join(providerHome, 'model-catalog.json');
      const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
      delete catalog.models[0].support_verbosity;
      writeFileSync(catalogPath, JSON.stringify(catalog));
      await restoreManagedCodexProviders();
      expect(JSON.parse(readFileSync(catalogPath, 'utf8')).models[0].support_verbosity).toBe(true);
      expect((await management.inspectProvider?.('provider-a'))?.pid).toBe(providerState?.pid);
    }
  }, 15_000);

  it('reports which Provider failed during startup while retaining its configuration', async () => {
    const database = createTestDatabase();
    cleanupDatabase = database.cleanup;
    vi.stubEnv('PATH', root);
    updateAgentManagement('codex', current => ({
      ...current,
      providers: [{id:'ds', name:'DS fixture', kind:'responses', enabled:true, fields:{
        baseUrl:'https://fixture.invalid/v1', models:['model-a'],
        codexHome:join(root, 'ds-home'), command:join(root, 'missing-codex'),
      }}],
    }));
    const report = vi.fn();
    await restoreManagedCodexProviders(report);
    expect(report).toHaveBeenCalledExactlyOnceWith('ds', expect.stringContaining('Engine 命令不可执行'));
    expect(configuredCodexEngines()).toContainEqual(expect.objectContaining({provider:'ds', models:['model-a']}));
  });

  it('starts, restarts and recovers a detached native Engine while respecting an explicit stop', async () => {
    const bin = join(root, 'bin');
    const socket = join(root, 'engine', 'codex.sock');
    mkdirSync(bin);
    const executable = join(bin, 'codex');
    const database = createTestDatabase();
    cleanupDatabase = database.cleanup;
    updateAgentManagement('codex', current => ({
      ...current,
      defaults: {
        ...current.defaults,
        nativeEngineCommand: executable,
        nativeEngineArgs: ['-c', 'feature.test=true'],
      },
    }));
    const wsModule = require.resolve('ws');
    writeFileSync(executable, `#!${process.execPath}
const {createServer}=require('http');
const {WebSocketServer}=require(${JSON.stringify(wsModule)});
const {unlinkSync,writeFileSync}=require('fs');
const args=process.argv.slice(2);
writeFileSync(${JSON.stringify(join(root,'args.json'))},JSON.stringify(args));
const listen=args.indexOf('--listen');
const socket=args[listen+1].replace(/^unix:\\/\\//,'');
const server=createServer();
const wss=new WebSocketServer({server});
${fakeInitialize}
const close=()=>{for(const client of wss.clients)client.terminate();server.close(()=>{try{unlinkSync(socket)}catch{}process.exit(0)});};
process.once('SIGTERM',close);
process.once('SIGINT',close);
server.listen(socket);
`, { mode: 0o755 });
    chmodSync(executable, 0o755);
    vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET', socket);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH || ''}`);

    const first = await ensureNativeCodexEngine(false);
    expect(first).toMatchObject({ status: 'ready', managed: true });
    expect(first.pid).toBeTypeOf('number');
    enginePids.push(first.pid!);
    expect(JSON.parse(readFileSync(join(root, 'args.json'), 'utf8'))).toEqual(expect.arrayContaining([
      'app-server',
      '--listen',
      `unix://${socket}`,
      '-c',
      'feature.test=true',
    ]));

    expect((await ensureNativeCodexEngine(false)).pid).toBe(first.pid);

    const second = await restartNativeCodexEngine();
    expect(second).toMatchObject({ status: 'ready', managed: true });
    expect(second.pid).not.toBe(first.pid);
    expect(() => process.kill(first.pid!, 0)).toThrow();
    enginePids.push(second.pid!);

    const onError = vi.fn();
    const onRecovered = vi.fn(({pid}: {pid: number | null}) => {
      if (pid) enginePids.push(pid);
    });
    stopRecovery = startNativeCodexEngineRecovery({onError, onRecovered}, 100);
    const offline = executable + '.offline';
    renameSync(executable, offline);
    process.kill(second.pid!, 'SIGKILL');
    try {
      await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({message: expect.stringContaining('命令不可执行')}),
      ));
    } finally {
      renameSync(offline, executable);
    }
    await vi.waitFor(() => expect(onRecovered).toHaveBeenCalledTimes(1), {timeout: 5_000});
    const replacement = await inspectNativeCodexEngine();
    expect(replacement).toMatchObject({socket, status: 'ready', managed: true});
    expect(replacement.pid).not.toBe(second.pid);
    expect(() => process.kill(second.pid!, 0)).toThrow();

    await stopNativeCodexEngine();
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(await inspectNativeCodexEngine()).toMatchObject({
      socket,
      pid: null,
      status: 'unavailable',
      managed: false,
    });
    expect(onRecovered).toHaveBeenCalledTimes(1);
    expect(() => process.kill(replacement.pid!, 0)).toThrow();
  }, 15_000);
});
