import { it, expect, vi } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { wireAddress } from '../src/shared/remote-pairing.js';

it('requires a secure endpoint or an explicit private address, never URL credentials or redirects', () => {
  for (const value of [
    'http://public.example',
    'https://example.org/api',
    'ws://127.0.0.1/?secret',
    'http://user:pass@localhost',
    'file:///tmp',
  ])
    expect(() => wireAddress(value)).toThrow();
  expect(wireAddress('https://example.org')).toBe('wss://example.org/api/remote-instances/socket');
  expect(wireAddress('http://192.168.0.104:42010')).toBe('ws://192.168.0.104:42010/api/remote-instances/socket');
});

it('pairs independent servers, authorizes only selected agents and delivers each task, receipt and reply once across reconnects', async () => {
  const children: ChildProcess[] = [],
    clients: Client[] = [];
  const root = mkdtempSync(join(tmpdir(), 'octo-remote-test-'));
  async function start() {
    const home = mkdtempSync(join(root, 'home-'));
    const worker = fork(new URL('./helpers/remote-instance.ts', import.meta.url), [], {
      execArgv: ['--import', 'tsx'],
      env: {
        HOME: home,
        TMPDIR: home,
        PATH: process.env.PATH,
        NODE_ENV: 'test',
        AGENTMANAGER_MANAGE_CODEX_ENGINES: 'false',
      },
    });
    children.push(worker);
    const [setup] = await Promise.race([
      once(worker, 'message'),
      once(worker, 'exit').then(() => {
        throw Error('worker failed to start');
      }),
    ]);
    async function control(key: string) {
      const response = once(worker, 'message');
      worker.send(key);
      return (await response)[0];
    }
    const request = async (
      path: string,
      method = 'GET',
      body?: object,
      headers: Record<string, string> = { cookie: setup.cookie },
    ) => {
      const res = await fetch(setup.origin + '/api/' + path, {
        method,
        headers: { ...headers, ...(body && { 'content-type': 'application/json' }) },
        body: JSON.stringify(body),
      });
      return { ...(await res.json()), status: res.status };
    };
    const client = new Client({ name: 'fixture', version: '1' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(setup.origin + '/api/agent-docs/mcp'), {
        requestInit: { headers: { authorization: setup.auth } },
      }),
    );
    const call = async (action: string, args: object = {}) => {
      const result = await client.callTool({ name: 'agents', arguments: { action, ...args } });
      const data = JSON.parse((result.content as any)[0].text);
      if (result.isError) throw Error('MCP failure: ' + data.error);
      return data;
    };
    return { control, request, call, ...setup };
  }
  try {
    const [a, b] = await Promise.all([start(), start()]);
    const path = 'remote-instances',
      pair = { tab_id: 'local', label: 'Peer', trust: true };
    expect((await a.request(path, 'POST', pair, { cookie: a.denied })).status).toBe(403);
    expect((await a.request(path, 'POST', { ...pair, trust: false })).status).toBe(400);
    expect((await a.request(path, 'POST', pair, { cookie: a.internal })).status).toBe(403);
    const short = await a.request(path, 'POST', { ...pair, join: { address: b.origin, code: 'x'.repeat(15) } });
    expect(short).toMatchObject({ status: 400, code: 'invalid_invite' });
    expect(JSON.stringify(short)).not.toContain('x'.repeat(15));
    const invite = await a.request(path, 'POST', pair);
    await a.control('expire');
    expect((await a.request(path)).links[0].status).toBe('disabled');
    const { code, link_id } = await a.request(path, 'POST', pair);
    expect((await a.request(path)).links.some((l: any) => l.link_id === invite.link_id)).toBe(false);
    expect(typeof code).toBe('string');
    expect(JSON.stringify(await a.request(path))).not.toContain(code);
    await a.control('inspect:' + code.split('.')[1]);
    const join = { ...pair, join: { code, address: a.origin } };
    expect(
      await b.request(path, 'POST', { ...pair, join: { code, address: 'http://public.example' } }),
    ).toMatchObject({ status: 400, code: 'invalid_address' });
    expect((await b.request(path, 'POST', join)).status).toBe(200);
    expect(await b.request(path, 'POST', join)).toMatchObject({ status: 409, code: 'duplicate_link' });
    const wait = async (fn: () => Promise<void>) => vi.waitFor(fn, { timeout: 15000, interval: 100 });
    await wait(async () => expect((await b.call('remote_list')).links[0].status).toBe('online'));
    expect((await a.call('remote_list')).links[0]).toMatchObject({
      status: 'online',
      remote_tab_id: 'local',
      remote_name: 'Remote Finance',
      remote_engine: 'claude',
    });
    const task = { link_id, intent: 'task', text: 'Run a fixture', request_id: 'work' };
    expect((await a.request('agent-docs/remote', 'POST', task, { authorization: a.other })).status).toBe(403);
    expect(
      (await a.request('agent-docs/remote?link_id=' + link_id, 'GET', undefined, { authorization: a.other }))
        .status,
    ).toBe(403);
    expect(
      (await b.request('agent-docs/remote', 'POST', { ...task, intent: 'result' }, { authorization: b.auth }))
        .status,
    ).toBe(409);
    const catalog = await a.request('agent-docs/apis?resource=remote&operation=send', 'GET', undefined, {
      authorization: a.auth,
    });
    expect(JSON.stringify(catalog)).toContain('/api/agent-docs/remote');
    const first = await a.call('remote_send', task);
    expect(first.status).toBe('queued');
    const status = async (who: typeof a, message_id: string) =>
      (await who.call('remote_list', { link_id, message_id })).messages[0].status;
    await wait(async () => expect(await status(a, first.message_id)).toBe('submitted'));
    expect((await a.call('remote_send', task)).message_id).toBe(first.message_id);
    expect(
      (await a.request('agent-docs/remote', 'POST', { ...task, text: 'changed' }, { authorization: a.auth }))
        .status,
    ).toBe(409);
    expect(await b.control('submitted')).toEqual([expect.stringContaining('Run a fixture')]);
    expect(await b.control('verified')).toBe(true);
    const progress = await b.call('remote_send', {
      ...task,
      text: 'encrypted fixture',
      intent: 'progress',
      reply_to: first.message_id,
      request_id: 'progress',
    });
    await wait(async () => expect(await status(b, progress.message_id)).toBe('inbox'));
    const wire = await a.control('wire');
    expect(wire).toMatchObject({ plaintext: false, storedPlaintext: false });
    expect(wire.observed).toBeGreaterThanOrEqual(3);
    expect((await a.call('remote_list', { link_id, message_id: progress.message_id })).messages[0].text).toBe(
      'encrypted fixture',
    );
    await a.control('disconnect');
    const result = await b.call('remote_send', {
      ...task,
      intent: 'result',
      text: 'Done',
      request_id: 'complete',
      reply_to: first.message_id,
    });
    await wait(async () => expect(await status(b, result.message_id)).toBe('submitted'));
    expect(await a.control('submitted')).toEqual([expect.stringContaining('Done')]);
    expect(
      (
        await b.request(
          'agent-docs/remote',
          'POST',
          { ...task, intent: 'result', request_id: 'duplicate-result', reply_to: first.message_id },
          { authorization: b.auth },
        )
      ).status,
    ).toBe(409);
    const lost = await b.call('remote_send', { ...task, text: 'drop-ack', request_id: 'ack-lost' });
    await wait(async () => expect(await status(b, lost.message_id)).toBe('submitted'));
    expect((await a.control('submitted')).filter((s: string) => s.endsWith('drop-ack'))).toHaveLength(1);
    await a.control('restart');
    await wait(async () => expect((await a.call('remote_list')).links[0].status).toBe('online'));
    expect(await status(a, first.message_id)).toBe('submitted');
    expect((await a.call('remote_send', task)).message_id).toBe(first.message_id);
    expect(await b.control('submitted')).toHaveLength(1);
    await a.control('disable');
    expect((await a.request('agent-docs/remote', 'POST', task, { authorization: a.auth })).status).toBe(403);
    await a.control('restore');
    expect((await a.request(path + '/' + link_id, 'DELETE')).status).toBe(200);
    expect((await a.call('remote_list')).links).toEqual([]);
    expect((await a.request('agent-docs/remote', 'POST', task, { authorization: a.auth })).status).toBe(403);
    await wait(async () => expect((await b.request(path)).links[0].status).toBe('disabled'));
    expect((await b.call('remote_list')).links).toEqual([]);
    expect((await b.request('agent-docs/remote', 'POST', task, { authorization: b.auth })).status).toBe(403);
    const webPair = await a.request(path, 'POST', { ...pair, tab_id: 'web' });
    expect(webPair.status).toBe(200);
    expect(
      (await b.request(path, 'POST', { ...pair, join: { code: webPair.code, address: a.origin } })).status,
    ).toBe(200);
    const webTask = { ...task, link_id: webPair.link_id, request_id: 'to-web' };
    await wait(async () => expect((await b.call('remote_list')).links[0].remote_name).toBe('Coordinator'));
    expect((await a.request('agent-docs/remote', 'POST', webTask, { authorization: a.web })).status).toBe(403);
    const sent = await b.call('remote_send', webTask);
    await wait(async () =>
      expect(
        (await b.call('remote_list', { link_id: webPair.link_id, message_id: sent.message_id })).messages[0]
          .status,
      ).toBe('submitted'),
    );
    expect(
      (
        await a.request(
          'agent-docs/remote',
          'POST',
          { ...webTask, reply_to: sent.message_id, intent: 'result', text: 'Done' },
          { authorization: a.web },
        )
      ).status,
    ).toBe(200);
    await wait(async () => expect(await b.control('submitted')).toHaveLength(2));
    await b.control('disable');
    expect((await b.request(path)).status).toBe(403);
  } finally {
    await Promise.allSettled(clients.map((c) => c.close()));
    await Promise.all(
      children.map(async (worker) => {
        if (worker.exitCode !== null || worker.signalCode) return;
        const done = once(worker, 'exit');
        if (worker.connected) worker.send('stop');
        const force = setTimeout(() => worker.kill('SIGKILL'), 6000);
        await done;
        clearTimeout(force);
      }),
    );
    rmSync(root, { recursive: true, force: true });
  }
}, 90000);
