import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import * as transport from '../src/services/agents/codex/subscription-transport.js';
import { subscriptionWebSocket } from '../src/services/agents/codex/subscription-websocket.js';
import { Agent, buildConnector } from 'undici';
import { expect, it, vi } from 'vitest';
import { subscriptionConnector } from '../src/services/agents/codex/subscription-transport.js';

const failure = (code: string) => Object.assign(new Error('private network details'), { code });

it('retries two transient connection failures but delivers just one POST, never replaying a lost response', async () => {
  const posted: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    posted.push(body);
    if (body === 'lost') res.destroy();
    else res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const real = buildConnector({});
  let attempts = 0;
  const dispatcher = new Agent({
    connect: subscriptionConnector((options, cb) => {
      attempts++;
      if (attempts <= 2) return cb(failure(attempts === 1 ? 'ECONNRESET' : 'UND_ERR_CONNECT_TIMEOUT'), null);
      real(options, cb);
    }),
  });
  const post = (body: string) => {
    const init = { method: 'POST', body, dispatcher };
    return fetch('http://127.0.0.1:' + (server.address() as any).port, init);
  };
  try {
    expect(await (await post('first')).text()).toBe('ok');
    expect(attempts).toBe(3);
    await expect(post('lost')).rejects.toThrow();
    expect(posted).toEqual(['first', 'lost']);
  } finally {
    await dispatcher.destroy();
    server.close();
    await once(server, 'close');
  }
});

it('bounds real TLS handshake drops and passes a safe, typed cause to fetch', async () => {
  let hellos = 0;
  const server = tcpServer((s) => {
    s.on('error', () => {});
    s.once('data', () => {
      hellos++;
      s.destroy();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const dispatcher = new Agent({ connect: subscriptionConnector() });
  try {
    const init = { method: 'POST', body: 'never posted', dispatcher };
    await expect(fetch('https://127.0.0.1:' + (server.address() as any).port, init)).rejects.toMatchObject({
      cause: { stage: 'connect_reset', attempts: 3 },
    });
    expect(hellos).toBe(3);
  } finally {
    await dispatcher.destroy();
    server.close();
    await once(server, 'close');
  }
});

it.each([
  ['ERR_TLS_CERT_ALTNAME_INVALID', 'certificate', 1],
  ['ENOTFOUND', 'dns', 1],
  ['EAI_AGAIN', 'dns', 3],
  ['ECONNREFUSED', 'connect', 3],
  ['UND_ERR_CONNECT_TIMEOUT', 'connect_timeout', 3],
  ['OTHER', 'connect', 1],
] as const)('classifies %s without exposing the original error', async (code, stage, count) => {
  const dial = vi.fn((_opts, cb) => cb(failure(code), null));
  const err = await new Promise<Error | null>((resolve) =>
    subscriptionConnector(dial)({ hostname: 'local.invalid', protocol: 'https:', port: '443' }, (e) =>
      resolve(e),
    ),
  );
  expect(err).toMatchObject({ stage, attempts: count });
  expect(String(err)).not.toContain('private');
  expect(dial).toHaveBeenCalledTimes(count);
});

it('does not deliver a cancelled request when the next connection succeeds', async () => {
  const posted: string[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    posted.push(body);
    res.end('ok');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const real = buildConnector({});
  const controller = new AbortController();
  let attempts = 0;
  const dispatcher = new Agent({
    connections: 1,
    connect: subscriptionConnector((options, cb) => {
      if (++attempts === 1) {
        cb(failure('ECONNRESET'), null);
        queueMicrotask(() => controller.abort());
      } else real(options, cb);
    }),
  });
  const post = (body: string, signal?: AbortSignal) => {
    const init = { method: 'POST', body, dispatcher, signal };
    return fetch('http://127.0.0.1:' + (server.address() as any).port, init);
  };
  try {
    await expect(post('cancel', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(await (await post('next')).text()).toBe('ok');
    expect(posted).toEqual(['next']);
  } finally {
    await dispatcher.destroy();
    server.close();
    await once(server, 'close');
  }
});

it('checks access again after the upgrade and releases stalled sockets on cancellation', async () => {
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const address = server.address();
  if (typeof address !== 'object' || !address) throw Error('Missing server port');
  const connect = vi.spyOn(transport, 'openSubscriptionSocket').mockImplementation(
    () => new WebSocket('ws://127.0.0.1:' + address.port),
  );
  const received = vi.fn();
  server.on('connection', (client) => client.on('message', received));
  try {
    const abort = new AbortController();
    await expect(subscriptionWebSocket({}, {}, abort.signal, () => { throw Error('revoked'); }))
      .rejects.toThrow('revoked');
    await vi.waitFor(() => expect(server.clients.size).toBe(0));
    expect(received).not.toHaveBeenCalled();
    const result = await subscriptionWebSocket({}, {}, abort.signal, () => {});
    await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(1));
    abort.abort();
    await expect(result!.text()).rejects.toMatchObject({ name: 'AbortError' });
    await vi.waitFor(() => expect(server.clients.size).toBe(0));
  } finally {
    connect.mockRestore();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
