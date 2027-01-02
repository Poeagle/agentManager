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
import { directChannel } from '../src/services/agents/stdio/direct.js';

it('recovers a transient Freehand connection failure without replaying a submitted POST', async () => {
  const db = createTestDatabase();
  const traces: unknown[] = [];
  const failures: string[] = [];
  const stop = routeDiagnostics((r) => traces.push(r.fields));
  const key = randomUUID();
  const turn = new TurnUsage();
  const submissions: string[] = [];
  let tunnels = 0;
  const upstream = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const { input } = JSON.parse(body);
    submissions.push(input);
    if (input === 'unpaired') return res.writeHead(400).end(JSON.stringify({
      error: { type: 'invalid_request_error', message: `No tool call found for function call output with call_id ${key}` },
    }));
    if (input === 'lost') return req.socket.destroy();
    if (input === 'denied') return res.writeHead(403, { 'x-request-id': 'req_billed123' }).end(JSON.stringify({
      error: { message: key }, usage: { input_tokens: 19, output_tokens: 0 },
    }));
    if (input === 'truncated') return res.writeHead(200, { 'content-length': 100 }).end('{');
    res.end(JSON.stringify({ id: 'r', usage: { input_tokens: 10, output_tokens: 2 } }));
  });
  upstream.on('connect', (_, socket) => {
    tunnels++;
    socket.end('HTTP/1.1 503 Unavailable\r\n\r\n');
  });
  try {
    (await import('../src/services/agents/model-pricing.js')).initModelPricing();
    const { getDb } = await import('../src/db/index.js');
    (await import('../src/services/agents/codex/subscription-usage.js')).initSubscriptionUsage(getDb());
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const baseUrl = 'http://127.0.0.1:' + (upstream.address() as any).port + '/v1';
    const route = directChannel({
      agent: 'freehand',
      binding: 'p',
      key,
      model: 'm',
      protocol: 'responses',
      url: baseUrl + '/responses',
      cwd: db.dir,
      effort: () => undefined,
      receipt: () => ({
        account: 'provider:test',
        turn,
        route: { baseUrl, key, chat: false },
        events: { progress() {}, failed: (message) => failures.push(message) },
      }),
    });
    const child = spawn(
      'python3',
      [
        '-I',
        '-B',
        '-c',
        `
import http.client, runpy, socket, ssl, json, urllib.request
from unittest.mock import patch
channel = runpy.run_path('src/data/freehand_acp.py')['DirectChannel']()
def check_cancel():
    if (scenario == 'cancel' and count) or (scenario == 'cancel-wait' and delay >= 1.75):
        raise OSError('cancelled')
client = channel.opener(urllib.request.build_opener(urllib.request.ProxyHandler({})), check_cancel)
original = socket.create_connection
for scenario in ('recover', 'tls', 'outage', 'dns', 'nxdomain', 'certificate', 'lost', 'denied',
                 'proxy', 'truncated', 'cancel', 'cancel-wait', 'unpaired'):
    timeout = 90 if scenario == 'tls' else 2
    count = 0
    delay = 0
    attempts = []
    def sleep(seconds):
        global delay
        delay += seconds
    def connect(*args, **kwargs):
        global count
        count += 1
        assert args[1] == min(10, timeout)
        attempts.append(round(delay, 3))
        if scenario in ('recover', 'cancel') and count == 1:
            raise ConnectionResetError(channel.launch['key'])
        if scenario in ('outage', 'cancel-wait') or (scenario == 'tls' and count <= 2):
            raise ssl.SSLEOFError(channel.launch['key'])
        if scenario == 'dns':
            raise socket.gaierror(socket.EAI_AGAIN, channel.launch['key'])
        if scenario == 'nxdomain':
            raise socket.gaierror(socket.EAI_NONAME, channel.launch['key'])
        if scenario == 'certificate':
            raise ssl.SSLCertVerificationError(channel.launch['key'])
        return original(*args, **kwargs)
    req = urllib.request.Request(channel.launch['url'], data=json.dumps(dict(model='m', input=scenario)).encode())
    if scenario == 'proxy':
        req._tunnel_host = 'example.invalid:443'
    def submit(self, *args, **kwargs):
        assert self.sock.gettimeout() == timeout
        return original_request(self, *args, **kwargs)
    original_request = http.client.HTTPConnection.request
    watch_request = patch.object(http.client.HTTPConnection, 'request', submit)
    with patch.object(socket, 'create_connection', connect), patch('time.sleep', sleep), watch_request:
        try:
            with client.open(req, timeout=timeout) as response:
                response.read()
            print(scenario, 'ok', count)
        except urllib.error.HTTPError as exc:
            with exc:
                assert exc.code == 400 and scenario == 'unpaired'
                assert json.load(exc)['error']['message'] == 'No tool call found for function call output'
                print(scenario, 'rejected', count)
        except (OSError, http.client.IncompleteRead) as exc:
            assert channel.launch['key'] not in str(exc)
            print(scenario, 'error', count)
    if scenario == 'outage':
        print('attempts', attempts)
    if scenario == 'cancel-wait':
        print('cancelled', round(delay, 3))
    assert not req.has_header('Authorization')
`,
      ],
      { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] },
    );
    const exit = once(child, 'close');
    let result = '';
    try {
      child.stdout.on('data', (chunk) => (result += chunk));
      child.stderr.resume();
      route.direct(child.stdio[3] as Duplex);
      expect((await exit)[0]).toBe(0);
    } finally {
      child.kill();
      await exit;
      await route.close();
    }
    expect(result.trim().split('\n')).toEqual([
      'recover ok 2',
      'tls ok 3',
      'outage error 6',
      'attempts [0, 0.5, 1.5, 3.5, 7.5, 15.5]',
      'dns error 6',
      'nxdomain error 1',
      'certificate error 1',
      'lost error 1',
      'denied error 1',
      'proxy error 6',
      'truncated error 1',
      'cancel error 1',
      'cancel-wait error 3',
      'cancelled 1.75',
      'unpaired rejected 1',
    ]);
    const rows = getDb().prepare(`SELECT identity, tokens, telemetry FROM subscription_receipts WHERE account='provider:test'`).all() as any[];
    const receipts = rows.map(row => ({ identity: row.identity, tokens: JSON.parse(row.tokens), ...JSON.parse(row.telemetry) }));
    expect.soft(receipts).toContainEqual(expect.objectContaining({
      identity: 'attempt', failurePhase: 'tls', failureReason: 'closed', retry: 5, tokens: {},
    }));
    expect.soft(receipts).toContainEqual(expect.objectContaining({
      identity: 'attempt', failurePhase: 'headers', failureReason: 'closed', retry: 0,
    }));
    expect.soft(receipts.filter(r => r.http === 403)).toMatchObject([{
      identity: 'api', status: 'failed', upstreamRequestId: 'req_billed123', tokens: { input_tokens: 19, output_tokens: 0 },
    }]);
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(tunnels).toBe(6);
    expect(submissions).toEqual(['recover', 'tls', 'lost', 'denied', 'truncated', 'unpaired']);
    expect(traces).toMatchObject([
      { finished: true, status: 200, connectRetries: 1, retryReason: 'reset' },
      { finished: true, status: 200, connectRetries: 2, retryPhase: 'tls', retryReason: 'closed' },
      { finished: false, failurePhase: 'tls', failureReason: 'closed', connectRetries: 5 },
      { finished: false, failurePhase: 'connect', failureReason: 'dns', connectRetries: 5 },
      { finished: false, failureReason: 'dns' },
      { finished: false, failureReason: 'certificate' },
      { finished: false, failurePhase: 'headers', failureReason: 'closed' },
      { finished: false, status: 403 },
      { finished: false, failurePhase: 'proxy', failureReason: 'proxy_unavailable', connectRetries: 5 },
      { finished: false, failurePhase: 'stream', failureReason: 'closed' },
      { finished: false, failurePhase: 'connect' },
      { finished: false, failurePhase: 'tls', connectRetries: 2 },
      { finished: false, status: 400 },
    ]);
    expect(failures).toEqual([
      'Provider TLS 握手时连接提前关闭，已重连 5 次，模型请求未发送',
      expect.stringMatching(/域名解析.*已重连 5 次.*未发送/),
      'Provider 建立连接时域名解析失败，模型请求未发送',
      expect.stringMatching(/证书.*未发送/),
      expect.stringMatching(/响应头.*结果未知/),
      'Provider 请求失败（HTTP 403）',
      expect.stringMatching(/代理隧道.*未发送/),
      expect.stringMatching(/接收响应.*结果未知/),
      expect.stringMatching(/未发送/),
      expect.stringMatching(/已重连 2 次.*未发送/),
      'Provider 请求失败（HTTP 400）',
    ]);
    expect(turn.progress('turn', null)).toMatchObject({ requests: 13, complete: false });
    expect(JSON.stringify({ traces, failures })).not.toContain(key);
  } finally {
    stop();
    if (upstream.listening) await new Promise<void>((done) => upstream.close(() => done()));
    db.cleanup();
  }
});

it('sends host SDK requests to the bound upstream across reuse and recovery, never to the model gateway', async () => {
  const db = createTestDatabase();
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  const previous = config.port;
  const traces: unknown[] = [];
  const stop = routeDiagnostics((r) => traces.push(r.fields));
  let reads = 0;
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
      route: () => {
        reads++;
        return { key, baseUrl, chat: false };
      },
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
          const before = reads;
          expect(await send('m')).toBe('ok');
          if (cold) {
            expect(await send('m')).toBe('ok');
            expect(await send('other')).toBe('denied');
            expect(reads).toBe(before);
            key = randomUUID();
            expect(route.matchesProtocol()).toBe(false);
            allowed = false;
            expect(() => route.matchesProtocol()).toThrow();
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
    const context = agentContext({ id: 't', agent_id: 'freehand', created_by_user_id: 'u', agent_environment_id: 'provider:p' });
    await expect(openGateway(source,{...context, session:{...context.session,agent_id:null}},model)).rejects.toThrow('缺少 Agent 身份');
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

it.each(['messages', 'chat'])('preserves %s cache controls and only meters completed responses', async (protocol) => {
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
          route.url + (messages ? '/messages' : '/chat/completions'),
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
});

it.runIf(['linux', 'darwin'].includes(process.platform)).each(['pi', 'deepseek', 'opencode'])(
  'launches %s with an upstream URL and a startup-only credential',
  async (agent) => {
    const db = createTestDatabase();
    const { openCode } = await import('../src/services/agents/opencode/driver.js');
    const { pi } = await import('../src/services/agents/pi/driver.js');
    const { deepSeek } = await import('../src/services/agents/deepseek/driver.js');
    const { mkdirSync, writeFileSync, readFileSync, symlinkSync, copyFileSync, linkSync, unlinkSync } = await import('node:fs');
    const { join } = await import('node:path');
    const dir = join(db.dir, 'managed-tools');
    const isOpen = agent === 'opencode';
    const isPi = agent === 'pi',
      driver = isOpen ? openCode : isPi ? pi : deepSeek;
    const bin = isOpen ? 'opencode' : isPi ? 'pi' : 'dsh';
    const mac = process.platform === 'darwin';
    const pkg = isOpen ? `opencode-${process.platform}-${process.arch}` : isPi ? '@earendil-works/pi-coding-agent' : '@deepseek-ai/dsh';
    const entry = isOpen ? 'bin/opencode' : isPi ? 'dist/bundle/cli.js' : 'lib/bin.js';
    const modules = join(dir, 'node_modules');
    const wrapper = join(modules, 'opencode-ai');
    const root = join(isOpen && mac ? join(wrapper, 'node_modules') : modules, pkg);
    const key = randomUUID();
    const turn = new TurnUsage();
    let requests = 0,
      proxied = 0;
    const proxy = createServer((_, res) => {
      proxied++;
      res.writeHead(500).end();
    });
    const upstream = createServer(async (req, res) => {
      requests++;
      let raw = '';
      for await (const chunk of req) raw += chunk;
      if (req.headers.authorization !== 'Bearer ' + key || req.url !== '/v1/responses' || JSON.parse(raw).model !== 'm')
        return res.writeHead(403).end();
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"type":"response.');
      res.end('completed","response":{"id":"resp' + requests + '","usage":{"input_tokens":11,"output_tokens":4}}}\n\n');
    });
    const oldPort = config.port;
    try {
      (await import('../src/services/agents/model-pricing.js')).initModelPricing();
      for (const server of [proxy, upstream]) {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
      }
      config.port = (proxy.address() as any).port;
      const baseUrl = 'http://127.0.0.1:' + (upstream.address() as any).port + '/v1';
      mkdirSync(join(dir, 'bin'), { recursive: true });
      mkdirSync(join(root, entry, '..'), { recursive: true });
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({
          name: pkg,
          version: isOpen ? '1.19.6' : isPi ? '1.12.0' : mac ? '0.4.0-rc.2' : '0.4.0-rc.1',
          bin: { [bin]: entry },
        }),
      );
      writeFileSync(
        join(root, entry),
        `#!${process.execPath}
const {spawnSync}=require('node:child_process');
const fs=require('node:fs');
(async()=>{
 const pi=!!process.env.PI_CODING_AGENT_DIR;
 const open=!!process.env.OPENCODE_CONFIG_CONTENT;
 const cfg=JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || fs.readFileSync(pi?process.env.PI_CODING_AGENT_DIR+'/models.json':process.env.DSH_HOME+'/cordis.patch.yml','utf8'));
 if(open)await import(cfg.plugin[0]);
 const provider=open?cfg.provider.octo.options:pi?cfg.providers.octo:cfg.find(v=>v.id==='llm-pi-ai').config.providers.octo;
 const name=pi?provider.apiKey.slice(2,-1):provider.apiKeyEnv;
 if(!open && !process.env[name]) process.exit(2);
 if(spawnSync(process.execPath,['-e',"process.exit(process.env.OCTO_KEY && process.env.OCTO_KEY!=='managed'?1:0)"]).status)process.exit(3);
 const send=model=>fetch((provider.baseUrl??provider.baseURL)+'/responses',{
  method:'POST',body:JSON.stringify({model,stream:true}),headers:{authorization:'Bearer '+process.env[name]}
 });
 try{await send('other');process.exit(4)}catch{}
 for(let i=0;i<2;i++) {
  const result=await send('m');
  if(!result.ok||!(await result.text()).includes('completed'))process.exit(5);
 }
 process.exit(0)
})().catch(()=>process.exit(6));
`,
        { mode: 0o700 },
      );
      const launch = join(dir, 'bin', bin);
      if (isOpen && mac) {
        mkdirSync(join(wrapper, 'bin'));
        writeFileSync(join(wrapper, 'package.json'), JSON.stringify({ name: 'opencode-ai', version: '1.19.6' }));
        const exe = join(wrapper, 'bin/opencode.exe');
        symlinkSync(exe, launch);
        copyFileSync(join(root, entry), exe);
        expect(driver.directClient?.()).toBe(false);
        unlinkSync(exe);
        linkSync(join(root, entry), exe);
      } else symlinkSync(join(root, entry), launch);
      if (agent === 'deepseek') {
        expect(driver.directClient?.()).toBe(false);
        if (mac) {
          const name = process.arch === 'arm64' ? 'node-bin-darwin-arm64' : 'node-darwin-x64';
          const runtime = join(dir, 'node24/node_modules', name);
          mkdirSync(join(runtime, 'bin'), { recursive: true });
          copyFileSync(process.execPath, join(runtime, 'bin/node'));
          writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name, version: '22.0.0' }));
          expect(driver.directClient?.()).toBe(false);
          writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name, version: '24.24.0' }));
        } else {
          mkdirSync(join(modules, '.bin'));
          const runtime = join(modules, 'node');
          mkdirSync(join(runtime, 'bin'), { recursive: true });
          writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: 'node', version: '24.24.0' }));
          copyFileSync(process.execPath, join(runtime, 'bin/node'));
          symlinkSync('../node/bin/node', join(modules, '.bin/node'));
        }
      }
      expect(driver.directClient?.()).toBe(true);
      const context = {
        ...agentContext({ id: 't', agent_id: agent, created_by_user_id: 'u', agent_environment_id: 'p' }),
        nativeId: 'thread',
      };
      const source = {
        choices: () => [{ id: 'p', models: ['m'] }],
        account: () => ({ id: 'a', kind: 'API' }),
        route: () => ({ key, baseUrl, chat: false }),
      } as unknown as ModelSource;
      const route = await openGateway(
        source,
        context,
        'm',
        () => turn,
        undefined,
        undefined,
        () => 'u',
        true,
        driver,
      );
      try {
        const program = await driver.program({
          context,
          env: { PATH: process.env.PATH!, XDG_CONFIG_HOME: db.dir },
          home: db.dir,
          gateway: route,
        } as any);
        const file = isOpen
          ? program.env.OPENCODE_CONFIG_CONTENT
          : readFileSync(join(db.dir, isPi ? '.pi/agent/models.json' : 'cordis.patch.yml'), 'utf8');
        expect(file.includes(key) || program.args.join(' ').includes(key)).toBe(false);
        expect(file.includes(baseUrl) && (isOpen || file.includes('OCTO_KEY'))).toBe(true);
        expect(JSON.stringify(program.env).includes(key)).toBe(false);
        const child = spawn(program.command, program.args, {
          cwd: db.dir,
          env: program.env,
          stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        });
        const exit = once(child, 'close');
        try {
          child.stdout.resume();
          child.stderr.resume();
          program.control!(child.stdio[3] as Duplex);
          expect((await exit)[0]).toBe(0);
        } finally {
          child.kill();
          await exit;
        }
        writeFileSync(join(root, 'package.json'), JSON.stringify({ name: pkg, version: '99.0.0' }));
        expect(driver.directClient?.()).toBe(false);
        expect(route.matchesProtocol()).toBe(false);
        expect({ requests, proxied }).toEqual({ requests: 2, proxied: 0 });
        expect(turn.progress('t', null)).toMatchObject({ requests: 2, complete: true, tokens: { total_tokens: 30 } });
      } finally {
        await route.close();
      }
    } finally {
      config.port = oldPort;
      for (const server of [proxy, upstream])
        if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      db.cleanup();
    }
  },
);

it('retires an idle direct client on a key change without launching a replacement on observation', async () => {
  const db = createTestDatabase();
  const { Runtime } = await import('../src/services/agents/stdio/runtime.js');
  const { environmentAccessChanged } = await import('../src/services/agents/environment-access.js');
  const { initModelPricing } = await import('../src/services/agents/model-pricing.js');
  initModelPricing();
  let key = randomUUID(),
    starts = 0,
    allowed = true;
  const context = {
    ...agentContext({ id: 't', agent_id: 'freehand', created_by_user_id: 'u', agent_environment_id: 'p' }),
    nativeId: 'thread',
    projectPath: db.dir,
  };
  const source = {
    choices: () => (allowed ? [{ id: 'p', models: ['m'] }] : []),
    account: () => ({ id: 'a', kind: 'API' }),
    route: () => ({ key, baseUrl: 'https://example.invalid/v1', chat: false }),
  } as unknown as ModelSource;
  const driver = {
    directClient: () => true,
    nativeMessages: true,
    program: ({ gateway }: any) => {
      starts++;
      return { command: process.execPath, args: ['-e', 'process.stdin.resume();'], control: gateway.direct, env: {} };
    },
    start: async () => 'thread',
  };
  const journal = { home: db.dir, page: () => ({ messages: [] }), bind() {}, close() {} };
  const runtime = new Runtime(
    driver as any,
    source,
    context,
    journal as any,
    'm',
    '',
    () => {},
    () => undefined,
  );
  try {
    await runtime.start(undefined, 'u');
    expect(runtime.isBlank()).toBe(true);
    environmentAccessChanged();
    expect(runtime.isBlank()).toBe(true);
    key = randomUUID();
    environmentAccessChanged();
    expect(runtime.isBlank()).toBe(false);
    expect(starts).toBe(1);
    await runtime.start(undefined, 'u');
    expect(starts).toBe(2);
    allowed = false;
    environmentAccessChanged();
    expect(runtime.isBlank()).toBe(false);
    await expect(runtime.start(undefined, 'u')).rejects.toThrow();
    expect(starts).toBe(2);
  } finally {
    await runtime.close();
    db.cleanup();
  }
});

it('limits direct project credentials to an admin using their own project and session', async () => {
  const { Runtime } = await import('../src/services/agents/stdio/runtime.js');
  const { openCode } = await import('../src/services/agents/opencode/driver.js');
  const { pi } = await import('../src/services/agents/pi/driver.js');
  const { deepSeek } = await import('../src/services/agents/deepseek/driver.js');
  const { createUser } = await import('../src/auth.js');
  const { getDb } = await import('../src/db/index.js');
  const db = createTestDatabase();
  try {
    const admin = createUser({ username: 'owner', password: randomUUID(), role: 'admin' }).id;
    const member = createUser({ username: 'member', password: randomUUID(), role: 'member' }).id;
    for (const id of [admin, member])
      getDb().prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)').run(id, id, db.dir + '/' + id, id);
    const key = randomUUID();
    const source = {
      choices: () => [{ id: 'p', models: ['m'] }],
      account: () => ({ id: 'a', kind: 'API' }),
      gatewayAliases: () => new Map(),
      route: () => ({ key, baseUrl: 'https://example.invalid/v1', chat: false }),
    } as unknown as ModelSource;
    for (const [agent, driver] of Object.entries({ opencode: openCode, pi, deepseek: deepSeek })) {
      for (const [actor, owner, project, direct] of [
        [admin, admin, admin, true],
        [admin, admin, member, false],
        [member, member, member, false],
        [member, admin, admin, false],
      ] as const) {
        const context = {
          ...agentContext({ id: 't', agent_id: agent, created_by_user_id: owner, agent_environment_id: 'p', project_id: project }),
          nativeId: 'thread', projectPath: db.dir + '/' + project,
        };
        const runtime = new Runtime({
          ...driver, directClient: () => true,
          program({ gateway }) {
            expect(!!gateway.direct, agent).toBe(direct);
            expect(!!gateway.token, agent).toBe(!direct);
            throw Error('checked before launch');
          },
        }, source, context, { home: db.dir, page: () => ({ messages: [] }), close() {} } as any,
        'm', '', () => {}, () => undefined);
        try {
          await expect(runtime.start(undefined, actor)).rejects.toThrow('checked before launch');
        } finally {
          await runtime.close();
        }
      }
    }
  } finally {
    db.cleanup();
  }
});

it('retries explicit Freehand overloads before output, reports the limit and never replays ambiguous failures', async () => {
  const db = createTestDatabase();
  const failures: string[] = [];
  const progress: string[] = [];
  const traces: unknown[] = [];
  const stop = routeDiagnostics((r) => traces.push(r.fields));
  const turn = new TurnUsage();
  const key = randomUUID();
  const calls: Record<string, string[]> = {};
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { input } = JSON.parse(raw);
    const attempt = (calls[input] ??= []).push(raw);
    const error = {
      type: 'service_unavailable_error',
      code: 'server_error',
      message: `Our servers are currently overloaded. Please try again later. ${key}`,
    };
    if (input === 'http' && attempt === 1)
      return res.writeHead(503, { 'Retry-After': '8' }).end(JSON.stringify({ error }));
    if (input === 'later') res.setHeader('Retry-After', '3600');
    res.setHeader('Content-Type', 'text/event-stream');
    const send = (type: string, data: any = {}) => res.write(`data: ${JSON.stringify({ type, ...data })}\n\n`);
    send('response.created', { response: { output: [] } });
    if ((input === 'recover' && attempt > 1) || input === 'http') {
      send('response.completed', { response: { id: input, usage: { input_tokens: 11, output_tokens: 3 } } });
    } else {
      if (input === 'partial') send('response.output_text.delta', { delta: 'part' });
      if (input === 'tool') send('response.output_item.added', { item: { type: 'function_call', name: 'bash' } });
      if (input === 'generic') error.message = key;
      if (input === 'limit') send('error', { error: { code: 'server_overloaded', message: key } });
      else
        send('response.failed', {
          response: {
            error,
            ...(input === 'recover' && { usage: { input_tokens: 23, output_tokens: 0 } }),
            ...(input === 'usage' && {
              usage: { input_tokens: 61, output_tokens: 2 },
              output: [{ type: 'message' }],
            }),
          },
        });
    }
    res.end();
  });
  try {
    (await import('../src/services/agents/model-pricing.js')).initModelPricing();
    upstream.listen(0, '127.0.0.1');
    await once(upstream, 'listening');
    const baseUrl = 'http://127.0.0.1:' + (upstream.address() as any).port + '/v1';
    const channel = directChannel({
      agent: 'freehand',
      binding: 'p',
      key,
      model: 'm',
      protocol: 'responses',
      url: baseUrl + '/responses',
      cwd: db.dir,
      effort: () => undefined,
      receipt: () => ({
        turn,
        route: { baseUrl, key, chat: false },
        events: { progress: (label) => progress.push(label), failed: (message) => failures.push(message) },
      }),
    });
    const child = spawn(
      'python3',
      [
        '-I',
        '-B',
        '-c',
        `
import json, runpy, urllib.request
from types import SimpleNamespace
from unittest.mock import patch
bridge = runpy.run_path('src/data/freehand_acp.py')
channel = bridge['DirectChannel']()
def check():
    if scenario == 'cancel' and waited:
        raise InterruptedError('cancelled')
def post(agent, url, headers, body, read_stream):
    client = channel.opener(urllib.request.build_opener(urllib.request.ProxyHandler({})), check)
    req = urllib.request.Request(url, data=json.dumps(body).encode())
    with client.open(req, timeout=2) as response:
        for line in response:
            if line.startswith(b'data:'):
                kind = json.loads(line[5:])['type']
                if kind in ('error', 'response.failed'):
                    raise ValueError('stream failure')
                if kind == 'response.completed':
                    return 'ok'
    raise ValueError('unexpected EOF')
providers = SimpleNamespace(_post=post)
bridge['install_overload_retry'](providers)
for scenario in ('recover', 'http', 'limit', 'partial', 'tool', 'usage', 'generic', 'later', 'cancel'):
    waited = []
    with patch('time.sleep', waited.append):
        try:
            status = providers._post(SimpleNamespace(_check_cancel=check), channel.launch['url'], {},
                dict(model='m', stream=True, input=scenario), None)
        except (OSError, ValueError):
            status = 'failed'
        print(scenario, status, sum(waited))
`,
      ],
      { env: { PATH: process.env.PATH }, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] },
    );
    const exit = once(child, 'close');
    let result = '';
    try {
      child.stdout.on('data', (data) => (result += data));
      child.stderr.resume();
      channel.direct(child.stdio[3] as Duplex);
      expect((await exit)[0]).toBe(0);
    } finally {
      child.kill();
      await exit;
      await channel.close();
    }
    expect(result.trim().split('\n')).toEqual([
      'recover ok 5.0',
      'http ok 8.0',
      'limit failed 35.0',
      'partial failed 0',
      'tool failed 0',
      'usage failed 0',
      'generic failed 0',
      'later failed 0',
      'cancel failed 0.25',
    ]);
    expect(Object.values(calls).map((bodies) => bodies.length)).toEqual([2, 2, 4, 1, 1, 1, 1, 1, 1]);
    for (const bodies of Object.values(calls)) expect(new Set(bodies).size).toBe(1);
    expect(progress.filter((label) => label.includes('过载'))).toHaveLength(6);
    expect(progress).toContainEqual(expect.stringMatching(/过载.*8 秒.*1\/3/));
    expect(failures).toEqual([
      expect.stringMatching(/过载.*已重试 3 次/),
      ...Array(3).fill(expect.stringMatching(/过载.*未自动重试/)),
      expect.stringMatching(/执行错误/),
      expect.stringMatching(/过载.*稍后/),
    ]);
    expect(traces).toHaveLength(14);
    expect(traces[0]).toMatchObject({ finished: false, overload: 'retry', inputTokens: 23, cacheRead: null });
    expect(traces[1]).toMatchObject({ finished: true, overloadRetries: 1, inputTokens: 11 });
    expect(traces[7]).toMatchObject({ finished: false, overload: 'exhausted', overloadRetries: 3 });
    expect(turn.progress('turn', null)).toMatchObject({
      requests: 14,
      complete: false,
      tokens: { input_tokens: 106, output_tokens: 8, cached_input_tokens: null },
    });
    expect(traces[10]).toMatchObject({ finished: false, inputTokens: 61, outputTokens: 2 });
    expect(JSON.stringify({ failures, progress, traces })).not.toContain(key);
  } finally {
    stop();
    if (upstream.listening) await new Promise<void>((resolve) => upstream.close(() => resolve()));
    db.cleanup();
  }
});

it.each([undefined, 0, 42])(
  'keeps failed Responses cache attribution %s distinct and counts the receipt once',
  (cached) => {
    const turn = new TurnUsage();
    const meter = turn.request('https://xindu.xyz/v1', 'fixture', true);
    meter.resume();
    const failure = {
      type: 'response.failed',
      response: {
        usage: {
          input_tokens: 61,
          output_tokens: 0,
          input_tokens_details: { cached_tokens: cached },
        },
      },
    };
    meter.end(`data: ${JSON.stringify(failure)}\n\ndata: ${JSON.stringify(failure)}\n\n`);
    expect(turn.progress('turn', null)).toMatchObject({
      requests: 1,
      tokens: { input_tokens: 61, cached_input_tokens: cached ?? null, output_tokens: 0 },
    });
  },
);
