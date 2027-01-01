import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { expect, it } from 'vitest';
import { config } from '../src/config.js';
import { agentContext } from '../src/services/agents/index.js';
import { routeDiagnostics } from '../src/services/agents/model-trace.js';
import { openGateway } from '../src/services/agents/stdio/provider.js';
import { TurnUsage } from '../src/services/agents/stdio/usage.js';
import { createTestDatabase } from './helpers/database.js';
import type { ModelSource } from '../src/services/agents/model-source.js';
import type { Duplex } from 'node:stream';

it('sends host SDK requests to the bound upstream across reuse and recovery, never to the model gateway', async () => {
  const db = createTestDatabase();
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  const previous = config.port;
  const traces: unknown[] = [];
  const stop = routeDiagnostics((r) => traces.push(r.fields));
  let forwarded = 0,
    calls = 0,
    allowed = true,
    key = randomUUID();
  const sessions = new Set<string>();
  const proxy = createServer((_, res) => {
    forwarded++;
    res.writeHead(500).end();
  });
  const upstream = createServer(async (req, res) => {
    calls++;
    let body = '';
    for await (const part of req) body += part;
    sessions.add(String(req.headers.session_id));
    if (
      req.url !== '/v1/responses' ||
      req.headers.authorization !== 'Bearer ' + key ||
      JSON.parse(body).prompt_cache_key !== 'native-cache-key'
    )
      return res.writeHead(403).end();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(
      'data: ' +
        JSON.stringify({
          type: 'response.completed',
          response: {
            id: 'r' + calls,
            usage: { input_tokens: 4001, output_tokens: 2, input_tokens_details: { cached_tokens: 4000 } },
          },
        }) +
        '\n\n',
    );
  });
  try {
    for (const server of [proxy, upstream]) {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
    }
    config.port = (proxy.address() as any).port;
    const baseUrl = 'http://127.0.0.1:' + (upstream.address() as any).port + '/v1';
    const source = {
      choices: () => (allowed ? [{ id: 'provider:p', models: ['m'] }] : []),
      account: () => ({ id: 'a', kind: 'API' }),
      gatewayAliases: () => new Map(),
      route: () => ({ key, baseUrl, chat: false }),
    } as unknown as ModelSource;
    const context = {
      ...agentContext({
        id: 'tab',
        agent_id: 'freehand',
        created_by_user_id: 'u',
        agent_environment_id: 'provider:p',
      }),
      nativeId: 'thread',
    };
    const turn = new TurnUsage();
    for (const cold of [true, false]) {
      const route = await openGateway(
        source,
        context,
        'm',
        () => turn,
        undefined,
        undefined,
        () => 'u',
        true,
        { directClient: () => true },
      );
      try {
        expect(route.url).toBe(baseUrl);
        expect(JSON.stringify(route).includes(key)).toBe(false);
        const child = spawn(
          'python3',
          [
            '-I',
            '-B',
            '-c',
            `
import runpy, sys, os, subprocess, urllib.request, json
m = runpy.run_path('src/data/freehand_acp.py')
channel = m['DirectChannel']()
client = channel.opener(urllib.request.build_opener(urllib.request.ProxyHandler({})))
for line in sys.stdin:
    body = json.dumps(dict(model=line.strip(),stream=True,prompt_cache_key='native-cache-key',input='x'*65536)).encode()
    req = urllib.request.Request(sys.argv[1]+'/responses',data=body)
    try:
        with client.open(req,timeout=3) as r:
            list(r)
        print('ok',flush=True)
    except OSError:
        print('denied',flush=True)
subprocess.check_call([sys.executable,'-I','-c','import os; assert not os.path.exists("/proc/self/fd/3")'],close_fds=False)
`,
            baseUrl,
          ],
          { env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
        );
        const exit = once(child, 'close');
        try {
          route.direct!(child.stdio[3] as Duplex);
          const send = async (model: string) => {
            child.stdin.write(model + '\n');
            const line = await Promise.race([once(child.stdout, 'data'), exit]);
            return String(line[0]).trim();
          };
          expect(await send('m')).toBe('ok');
          if (cold) {
            key = randomUUID();
            expect(await send('m')).toBe('ok');
            expect(await send('other')).toBe('denied');
            allowed = false;
            expect(await send('m')).toBe('denied');
            allowed = true;
          }
          child.stdin.end();
          expect((await exit)[0]).toBe(0);
        } finally {
          child.kill();
          await exit;
        }
      } finally {
        await route.close();
      }
    }
    expect({ forwarded, calls }).toEqual({ forwarded: 0, calls: 3 });
    expect(sessions.size).toBe(1);
    expect(sessions.has('undefined')).toBe(false);
    expect(turn.progress('turn', null)).toMatchObject({
      requests: 3,
      complete: true,
      tokens: { cached_input_tokens: 12000 },
    });
    expect(traces).toHaveLength(3);
    expect(traces[0]).toMatchObject({ path: 'direct', upstreamStatus: 200 });
    expect(JSON.stringify(traces).includes(key)).toBe(false);
  } finally {
    stop();
    config.port = previous;
    for (const server of [proxy, upstream])
      if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    db.cleanup();
  }
});

it('keeps the default Responses protocol even on previously special-cased models', async () => {
  const db = createTestDatabase();
  try {
    const model = 'DeepSeek-V4.1-Flash';
    const source = {
      choices: () => [{ id: 'provider:p', models: [model] }],
      account: () => ({ id: 'a', kind: 'API' }),
      gatewayAliases: () => new Map(),
      route: () => ({ key: randomUUID(), baseUrl: 'https://xindu.xyz/v1/', chat: false }),
    } as unknown as ModelSource;
    const context = agentContext({ id: 't', created_by_user_id: 'u', agent_environment_id: 'provider:p' });
    const route = await openGateway(source, context, model);
    try {
      expect(route.chat).toBe(false);
    } finally {
      await route.close();
    }
  } finally {
    db.cleanup();
  }
});

it.each(['messages', 'chat'])(
  'preserves %s cache controls and only meters completed responses',
  async (protocol) => {
    const db = createTestDatabase();
    const stop = routeDiagnostics(() => {});
    const key = randomUUID();
    const messages = protocol === 'messages';
    const source = {
      choices: () => [{ id: 'p', models: ['m'] }],
      account: () => ({ id: 'a', kind: 'API' }),
      gatewayAliases: () => new Map(),
      route: () => ({ key, baseUrl: 'https://xindu.xyz/v1', chat: !messages, messages }),
    } as unknown as ModelSource;
    try {
      (await import('../src/services/agents/model-pricing.js')).initModelPricing();
      const context = {
        ...agentContext({ id: 'tab', agent_id: 'freehand', created_by_user_id: 'u', agent_environment_id: 'p' }),
        nativeId: 'thread',
      };
      const turn = new TurnUsage();
      const route = await openGateway(
        source,
        context,
        'm',
        () => turn,
        undefined,
        undefined,
        () => 'u',
        true,
        { directClient: () => true },
      );
      try {
        const child = spawn(
          'python3',
          [
            '-I',
            '-B',
            '-c',
            `
import runpy, sys, json, os
channel = runpy.run_path('src/data/freehand_acp.py')['DirectChannel']()
url = sys.argv[1]
sessions = set()
for n in range(4):
    body = dict(model='m',stream=True,messages=[dict(role='user',content='same prefix')])
    if n == 0:
        body['system']=[dict(type='text',text='system',cache_control=dict(type='ephemeral',ttl='1h'))]
    r, headers, data = channel.start(url,json.dumps(body).encode())
    sessions.add(headers['session_id'])
    payload = json.loads(data)
    if url.endswith('messages'):
        assert 'x-api-key' in headers and 'Authorization' not in headers
        if n == 0:
            assert 'cache_control' not in payload and payload['system']==body['system']
        else:
            assert payload['cache_control']==dict(type='ephemeral')
        events = [dict(type='message_start',message=dict(id=str(n),usage=dict(input_tokens=10,
                  cache_read_input_tokens=4000,cache_creation_input_tokens=20,output_tokens=1)))]
        if n < 3:
            events.extend([dict(type='message_delta',usage=dict(output_tokens=4)),dict(type='message_stop')])
    else:
        assert 'Authorization' in headers and payload['stream_options']['include_usage']
        events = [dict(id=str(n),usage=dict(prompt_tokens=4030,completion_tokens=4,
                  prompt_tokens_details=dict(cached_tokens=4000)))] if n < 3 else []
    for event in events:
        r.feed(b'data: '+json.dumps(event).encode()+b'\\n\\n')
    r.close(200,n < 3)
assert len(sessions)==1
`,
            route.url + (messages ? '/v1/messages' : '/chat/completions'),
          ],
          { env: { PATH: process.env.PATH }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
        );
        const exit = once(child, 'close');
        child.stderr.resume();
        route.direct!(child.stdio[3] as Duplex);
        expect((await exit)[0]).toBe(0);
        expect(turn.progress('turn', null)).toMatchObject({
          requests: 4,
          complete: false,
          tokens: {
            input_tokens: 12090,
            output_tokens: 12,
            cached_input_tokens: 12000,
          },
        });
        expect(turn.last).toBeUndefined();
      } finally {
        await route.close();
      }
    } finally {
      stop();
      db.cleanup();
    }
  },
);
