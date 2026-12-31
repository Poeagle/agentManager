import { afterEach, expect, it, vi } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config.js';
import { getDb } from '../src/db/index.js';
import { createUser } from '../src/auth.js';
import { createTestDatabase } from './helpers/database.js';
import { sealAgentSecret, writeAgentManagement } from '../src/services/agents/management-store.js';
import { agentContext, getAgent } from '../src/services/agents/index.js';
import { remoteAdapter } from '../src/services/agents/runner/client.js';
import { endpoint } from '../src/services/agents/runner/protocol.js';
import { RunnerTransport } from '../src/services/agents/runner/transport.js';
import { runnerGateway } from '../src/services/agents/runner/gateway.js';

const original = { port: config.port, host: config.host };
afterEach(() => Object.assign(config, original));

it('finishes an in-flight model stream with no platform attached, without replaying the request', async () => {
  const db = createTestDatabase();
  (await import('../src/services/agents/codex/subscription-usage.js')).initSubscriptionUsage(getDb());
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  getDb().prepare('INSERT INTO agent_model_pricing VALUES(?,?,?,?)').run('openai', 1, 1,
    JSON.stringify({models:{'gpt-fixture':{bands:[{rates:{input:8,cached:0.4,output:40}}]}}}));
  const socket = endpoint().path;
  const binary = join(db.dir, 'fixture.cjs');
  const program = readFileSync(new URL('./helpers/managed-engine.cjs', import.meta.url), 'utf8');
  writeFileSync(binary, '#!' + process.execPath + '\n' + program, { mode: 0o700 });
  let calls = 0;
  let stream: ServerResponse | undefined;
  const upstream = createServer((req, res) => {
    req.resume();
    calls++;
    stream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"response.output_text.delta","delta":"before"}\n\n');
  });
  let host: ChildProcess | undefined;
  const first = new RunnerTransport(async () => {
    host = fork(new URL('../src/services/agents/runner/main.ts', import.meta.url), [], {
      execArgv: ['--import', 'tsx'],
      env: {
        NODE_ENV: 'test',
        PATH: process.env.PATH,
        TMPDIR: db.dir,
        HOME: db.dir,
        AGENTMANAGER_DB_PATH: db.path,
        AGENTMANAGER_PI_BIN: binary,
        AGENTMANAGER_MANAGE_CODEX_ENGINES: 'false',
      },
    });
  });
  const second = new RunnerTransport(async () => {
    throw Error('host was lost');
  });
  const local = getAgent('pi');
  const before = remoteAdapter(local, first),
    after = remoteAdapter(local, second);
  try {
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const { port } = upstream.address() as { port: number };
    const user = createUser({ username: 'tester', password: 'password1' }).id;
    writeAgentManagement('pi', {
      defaults: {},
      providers: [
        {
          id: 'fixture',
          kind: 'api',
          enabled: true,
          name: 'Fixture',
          fields: {
            baseUrl: 'http://127.0.0.1:' + port + '/v1',
            protocol: 'responses',
            models: ['gpt-fixture'],
            defaultModel: 'gpt-fixture',
          },
        },
      ],
    });
    getDb()
      .prepare('INSERT INTO settings(key,value) VALUES(?,?)')
      .run('agent_management_pi_provider_secret:fixture', sealAgentSecret('fixture', 'pi-provider:fixture'));
    const c = agentContext({
      id: 'one',
      agent_id: 'pi',
      project_path: db.dir,
      agent_environment_id: 'api:pi:fixture',
      created_by_user_id: user,
    });
    c.nativeId = (await before.launch.prepare(c, '')).nativeId!;
    expect(await before.input.submit(c, 'stream', 'one')).toBe(true);
    await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5000 });
    await first.close();
    stream!.end(
      'data: {"type":"response.output_text.delta","delta":"after"}\n\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":1,"cached_tokens":0,"output_tokens":2}}}\n\ndata: [DONE]\n\n',
    );
    // Race the first Web history read with
    // receipt persistence in the other process, without reconnecting first.
    await vi.waitFor(
      async () => {
        const rows = await local.history.read(c, {});
        expect(rows?.messages.at(-1)?.text).toBe('beforeafter');
      },
      { timeout: 5000 },
    );
    expect(getDb().prepare('SELECT COUNT(*) FROM subscription_receipts').pluck().get()).toBe(1);
    expect(getDb().prepare("SELECT json_extract(estimate,'$.amount') FROM subscription_receipts").pluck().get()).toBeCloseTo(0.000088, 10);
    expect((await after.runtime.read(c)).state).toBe('idle');
    expect(await after.input.submit(c, 'stream', 'one')).toBe(true);
    expect(calls).toBe(1);
    expect((await local.history.read(c, {}))?.messages).toHaveLength(2);
    await after.lifecycle.release(c);
  } finally {
    await first.close();
    await second.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    if (host && host.exitCode === null && host.signalCode === null) {
      const exited = once(host, 'exit');
      host.kill('SIGTERM');
      const timeout = setTimeout(() => host?.kill('SIGKILL'), 8000);
      await exited;
      clearTimeout(timeout);
    }
    expect(existsSync(socket)).toBe(false);
    db.cleanup();
  }
}, 45000);

it('waits for a platform tool listener before sending and never retries after a reset', async () => {
  let calls = 0;
  const platform = createServer((req, res) => {
    calls++;
    if (calls === 2) return req.socket.destroy();
    req.pipe(res);
  });
  platform.listen(0, '127.0.0.1');
  await once(platform, 'listening');
  const { port } = platform.address() as { port: number };
  await new Promise<void>((resolve) => platform.close(() => resolve()));
  config.port = port;
  const gateway = await runnerGateway();
  const tool = () =>
    fetch('http://127.0.0.1:' + config.port + '/api/agent-docs/mcp', {
      method: 'POST',
      body: 'test',
      headers: { authorization: 'Bearer ad1.fixture' },
    });
  try {
    const waiting = tool();
    await new Promise((resolve) => setTimeout(resolve, 300));
    platform.listen(port, '127.0.0.1');
    expect(await (await waiting).text()).toBe('test');
    expect((await tool()).status).toBe(502);
    expect(calls).toBe(2);
  } finally {
    await gateway.close();
    await new Promise<void>((resolve) => platform.close(() => resolve()));
  }
}, 20000);

it('requires the installation credential and leaves a lost submission receipt unknown', async () => {
  const { serveRunner } = await import('../src/services/agents/runner/host.js');
  const { connect } = await import('node:net');
  const { default: WebSocket } = await import('ws');
  const db = createTestDatabase();
  const { path } = endpoint();
  const close = await serveRunner(async () => {});
  const transport = new RunnerTransport(async () => {
    throw Error('unexpected launch');
  });
  const local = getAgent('pi');
  let accepted!: () => void;
  let complete!: (value: boolean) => void;
  const delivered = new Promise<void>((resolve) => {
    accepted = resolve;
  });
  const receipt = new Promise<boolean>((resolve) => {
    complete = resolve;
  });
  const submit = vi.spyOn(local.input, 'submit').mockImplementation(async () => {
    accepted();
    return receipt;
  });
  try {
    const stranger = new WebSocket('ws://localhost/', { createConnection: () => connect(path) });
    const [error] = await once(stranger, 'error');
    expect(error.message).toContain('401');
    const remote = remoteAdapter(local, transport);
    const pending = remote.input.submit(agentContext({ agent_id: 'pi' }), 'once', 'one');
    const assertion = expect(pending).rejects.toMatchObject({ submission: 'unknown' });
    await delivered;
    await transport.close();
    complete(true);
    await assertion;
    expect(submit).toHaveBeenCalledTimes(1);
  } finally {
    complete(true);
    await transport.close();
    await close();
    db.cleanup();
  }
}, 15000);

it('rechecks foreground interest over the same connection and returns host timing to the Web service', async () => {
  const { serveRunner } = await import('../src/services/agents/runner/host.js');
  const db = createTestDatabase();
  const stop = await serveRunner(async () => {});
  const log = vi.fn();
  const transport = new RunnerTransport(async () => { throw Error('unexpected host launch'); }, log);
  const local = getAgent('claude');
  const decisions: boolean[] = [];
  const warm = vi.spyOn(local.lifecycle, 'warmInput').mockImplementation(async (_, check) => {
    decisions.push(await check());
  });
  const submit = vi.spyOn(local.input, 'submit').mockImplementation(async c => {
    Object.assign(c.inputTiming!, { toolsMs: 3, providerMs: 1 });
    return true;
  });
  try {
    const remote = remoteAdapter(local, transport);
    const c = agentContext({ agent_id: 'claude' });
    const timing = c.inputTiming = { requestId: 'test', receivedAt: performance.now() };
    const check = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    await remote.lifecycle.warmInput!(c, check);
    await remote.lifecycle.warmInput!(c, check);
    expect(warm.mock.calls[0][0]).not.toBe(c);
    expect(decisions).toEqual([false, true]);
    expect(check).toHaveBeenCalledTimes(2);
    expect(await remote.input.submit(c, 'test')).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(timing).toMatchObject({toolsMs: 3, providerMs: 1});
    const record = { message: 'Claude bridge timing', fields: { inputReqId: 'test', attempts: 1 } };
    stop.reportTiming(record);
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(record));
  } finally {
    await transport.close();
    await stop();
    db.cleanup();
  }
});
