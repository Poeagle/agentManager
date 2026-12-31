import Fastify from 'fastify';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { authHook } from '../src/auth.js';
import { createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { codexProviderProxyRoutes } from '../src/routes/codex-provider-proxy.js';
import { protocolProxyRoutes } from '../src/routes/protocol-proxy.js';
import { deriveAgentSecret, sealAgentSecret, updateAgentManagement } from '../src/services/agents/management-store.js';
import { frames } from '../src/services/agents/protocol-bridge.js';
import { config } from '../src/config.js';
import { grokCliBaseUrl, saveGrokCredential } from '../src/services/agents/codex/grok-subscription.js';
import { sessionAgentContext } from '../src/services/agents/session.js';
import { visibleClaudeEnvironments, claudeRuntimeProvider, claudeProviderEnvironment } from '../src/services/agents/claude/providers.js';
import { visibleCodexEnvironments } from '../src/services/agents/codex/environments.js';
import { createTestDatabase } from './helpers/database.js';

afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const database = createTestDatabase();
  const timings: Record<string, any>[] = [];
  const firstTexts: Record<string, any>[] = [];
  const app = Fastify({ logger: { stream: { write(line: string) {
    const record = JSON.parse(line);
    if (record.msg === 'Claude bridge timing') timings.push(record);
    if (record.msg === 'Claude first text timing') firstTexts.push(record);
  } } } });
  onTestFinished(async () => {
    await app.close();
    database.cleanup();
  });
  const codexId = 'codex-fixture';
  const claudeId = 'claude-fixture';
  updateAgentManagement('codex', current => ({ ...current, providers: [{
    id: codexId, name: 'Codex fixture', kind: 'responses', enabled: true,
    fields: { baseUrl: 'https://codex.example/v1', protocol: 'responses', models: ['codex-model'] },
  }] }));
  updateAgentManagement('claude', current => ({ ...current, providers: [{
    id: claudeId, name: 'Claude fixture', kind: 'anthropic', enabled: true,
    fields: { baseUrl: 'https://claude.example/v1', models: ['claude-model'] },
  }] }));
  const saveSecret = (agentId: string, providerId: string, secret: string) => getDb().prepare(
    'INSERT INTO settings (key,value) VALUES (?,?)',
  ).run(`agent_management_${agentId}_provider_secret:${providerId}`, sealAgentSecret(secret, `${agentId}-provider:${providerId}`));
  saveSecret('codex', codexId, 'codex-fixture-key');
  saveSecret('claude', claudeId, 'claude-fixture-key');
  app.addHook('onRequest', authHook);
  await app.register(codexProviderProxyRoutes, { prefix: '/api' });
  await app.register(protocolProxyRoutes, { prefix: '/api' });
  await app.ready();
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', fetchMock);
  return { app, fetchMock, codexId, claudeId, timings, firstTexts };
}

it('separates transport setup, upload, upstream header wait and tool generation on a real HTTP stream', async () => {
  const localFetch = globalThis.fetch;
  const {app, codexId, fetchMock, timings} = await setup();
  const upstream = Fastify();
  onTestFinished(() => upstream.close());
  const call = {type:'function_call', id:'item', call_id:'call', name:'Write', arguments:'{"data":"private"}'};
  const frame = (event: unknown) => `data: ${JSON.stringify(event)}\n\n`;
  upstream.post('/v1/responses', async (_req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {'content-type':'text/event-stream'});
    reply.raw.write(frame({type:'response.function_call_arguments.delta', output_index:0, delta:call.arguments}));
    await new Promise(resolve => setImmediate(resolve));
    reply.raw.end(frame({type:'response.output_item.done', output_index:0, item:call}) +
      frame({type:'response.completed', response:{status:'completed',output:[call]}}));
  });
  const origin = await upstream.listen({host:'127.0.0.1',port:0});
  updateAgentManagement('codex', current => ({...current, providers:current.providers.map(p => ({
    ...p, fields:{...p.fields, baseUrl:origin + '/v1'},
  }))}));
  fetchMock.mockImplementation(localFetch);
  const alias = `_codex_${codexId}`;
  const user = createUser({username:'tool-owner',password:'password1',role:'admin'});
  const session = {id:'tool-tab',created_by_user_id:user.id,agent_environment_id:'claude-provider:'+alias};
  const db = getDb();
  db.prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)').run('p','test','/tmp/tool-fixture',user.id);
  db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id,agent_environment_id)
    VALUES(?,'p','test','running','session','claude','claude','original-native',?,?)`)
    .run(session.id,user.id,session.agent_environment_id);
  const provider = claudeRuntimeProvider(session)!;
  const grant = provider.bindMessages!('codex-model');
  onTestFinished(() => grant.close());
  const progress = vi.fn();
  grant.timing!.toolGeneration = progress;
  const response = await app.inject({method:'POST', url:`/api/claude-providers/${alias}/v1/messages`,
    headers:{...grant.headers,'x-api-key':provider.authToken},
    payload:{model:'codex-model',stream:true,messages:[{role:'user',content:'private'}]}});
  expect(response.statusCode).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(progress.mock.calls).toEqual([[true], [false]]);
  const [record] = timings;
  expect(record).toMatchObject({outcome:'ok',attempts:1,transportReadyMs:expect.any(Number),
    uploadMs:expect.any(Number),responseHeadersWaitMs:expect.any(Number),headersDispatchMs:expect.any(Number)});
  expect(record.transportReadyMs + record.uploadMs + record.responseHeadersWaitMs + record.headersDispatchMs)
    .toBeCloseTo(record.upstreamHeadersMs, 2);
  expect(record.firstChunkMs).toBeLessThanOrEqual(record.firstToolDeltaMs);
  expect(record.firstToolDeltaMs).toBeLessThanOrEqual(record.firstToolMs);
  expect(JSON.stringify(record)).not.toContain('private');
});

it('bridges Anthropic Messages to a Codex Responses Provider with its scoped credential', async () => {
  const { app, fetchMock, codexId, timings } = await setup();
  fetchMock.mockResolvedValueOnce(Response.json({
    id: 'response-1', model: 'codex-model', status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'ready' }] }],
    usage: { input_tokens: 12, output_tokens: 3 },
  }));
  const alias = `_codex_${codexId}`;
  const response = await app.inject({
    method: 'POST', url: `/api/claude-providers/${alias}/v1/messages`,
    headers: { 'x-api-key': deriveAgentSecret(`claude-messages-bridge:${alias}`) },
    payload: { model: 'codex-model', max_tokens: 64, system: 'Be concise', messages: [{ role: 'user', content: 'hello' }] },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ready' }], usage: { input_tokens: 12, output_tokens: 3 } });
  expect(timings).toHaveLength(1);
  expect(timings[0]).toMatchObject({ protocol: 'responses', stream: false, outcome: 'ok',
    requestConvertMs: expect.any(Number), responseProcessMs: expect.any(Number), upstreamHeadersMs: expect.any(Number) });
  expect(JSON.stringify(timings)).not.toMatch(/codex-fixture-key|hello|Be concise|ready/);
  expect(fetchMock).toHaveBeenCalledWith('https://codex.example/v1/responses', expect.objectContaining({
    headers: expect.objectContaining({ authorization: 'Bearer codex-fixture-key' }),
    body: JSON.stringify({
      model: 'codex-model',
      input: [
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Be concise' }] },
        { type: 'message', role: 'user', content: 'hello' },
      ],
      store: false, max_output_tokens: 64, stream: false,
    }),
  }));
});

it.each(['responses', 'chat_completions'])('keeps Claude cache affinity across SDK runs on %s', async protocol => {
  const { app, fetchMock, codexId, timings, firstTexts } = await setup();
  (await import('../src/services/agents/codex/subscription-usage.js')).initSubscriptionUsage(getDb());
  const model = 'codex-model';
  const chat = protocol === 'chat_completions';
  updateAgentManagement('codex', current => ({ ...current, providers: current.providers.map(provider => ({
    ...provider, fields: { ...provider.fields, protocol, models: [model, 'another-model'] },
  })) }));
  const user = createUser({ username: 'cache-owner', password: 'password1', role: 'admin' });
  const session = { id: 'claude-tab', created_by_user_id: user.id, agent_environment_id: `claude-provider:_codex_${codexId}` };
  const db = getDb();
  db.prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)').run('p', 'test', '/tmp/cache-fixture', user.id);
  db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id,agent_environment_id)
    VALUES(?,'p','test','running','session','claude','claude','original-native',?,?)`)
    .run(session.id, user.id, session.agent_environment_id);
  const provider = claudeRuntimeProvider(session)!;
  const keys: string[] = [];
  fetchMock.mockImplementation(async (_, init) => {
    const body = JSON.parse(String(init?.body));
    const headers = new Headers(init?.headers);
    const key = headers.get('session_id') ?? '';
    const cached = key && keys.includes(key) ? 24000 : 0;
    keys.push(key);
    const events = chat ? [
      { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
      { choices: [], usage: { prompt_tokens: 30000, prompt_tokens_details: { cached_tokens: cached }, completion_tokens: 2 } },
    ] : [{ type: 'response.completed', response: { id: 'r', status: 'completed', model: body.model,
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: { input_tokens: 30000, input_tokens_details: { cached_tokens: cached }, output_tokens: 2 } } }];
    return new Response(events.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''));
  });
  const ask = async (selected = model) => {
    const grant = provider.bindMessages!(selected);
    const now = performance.now();
    Object.assign(grant.timing!, { input:{requestId:'req-test',receivedAt:now-105}, runAt: now - 100, queryAt: now - 80 });
    try {
      const response = await app.inject({
        method: 'POST', url: `/api/claude-providers/${provider.id}/v1/messages`,
        headers: { ...grant.headers, 'x-api-key': provider.authToken, 'session-id': 'untrusted-' + keys.length },
        payload: { model: selected, stream: true, messages: [{ role: 'user', content: 'hello' }], prompt_cache_key: 'untrusted' },
      });
      expect(response.statusCode).toBe(200);
      for await (const event of frames(new Response(response.body))) {
        if (event.type === 'message_delta') return event.usage;
      }
      throw Error('Missing Claude usage event');
    } finally {
      await grant.close();
    }
  };
  expect(await ask()).toMatchObject({ input_tokens: 30000, cache_read_input_tokens: 0 });
  expect(await ask()).toMatchObject({ input_tokens: 6000, cache_read_input_tokens: 24000 });
  db.prepare('UPDATE sessions SET claude_session_id=native_session_id, native_session_id=NULL WHERE id=?').run(session.id);
  expect(await ask()).toMatchObject({ cache_read_input_tokens: 24000 });
  expect(await ask('another-model')).toMatchObject({ cache_read_input_tokens: 0 });
  db.prepare('UPDATE sessions SET native_session_id=? WHERE id=?').run('new-native', session.id);
  expect(await ask()).toMatchObject({ cache_read_input_tokens: 0 });
  expect(db.prepare('SELECT requests, receipts, input_tokens, cached_tokens FROM internal_model_usage').all())
    .toEqual([{ requests: 5, receipts: 5, input_tokens: 150000, cached_tokens: 48000 }]);
  expect(db.prepare("SELECT count(*) FROM subscription_receipts WHERE identity='api' AND account=?").pluck().get('provider:'+codexId)).toBe(5);
  expect(new Set(keys).size).toBe(3);
  expect(timings[0]).toMatchObject({inputReqId:'req-test',inputToSdkMs:25,sdkPrepareMs:20});
  expect(timings[0].sdkToBridgeMs).toBeGreaterThanOrEqual(79);
  for (const [index, [, init]] of fetchMock.mock.calls.entries()) {
    const headers = new Headers(init?.headers);
    expect(keys[index]).toMatch(/^[a-f0-9]{64}$/);
    expect(headers.get('session-id')).toBe(keys[index]);
    expect(headers.get('conversation_id')).toBe(keys[index]);
    expect(JSON.parse(String(init?.body)).prompt_cache_key).toBe(chat ? undefined : keys[index]);
  }
  const grant = provider.bindMessages!(model);
  try {
    const usage = chat ? { prompt_tokens: 25, completion_tokens: 3 } : { input_tokens: 25, output_tokens: 3 };
    fetchMock.mockResolvedValueOnce(Response.json(chat ? { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage }
      : { output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage }));
    const answer = await app.inject({ method: 'POST', url: `/api/claude-providers/${provider.id}/v1/messages`,
      headers: { ...grant.headers, 'x-api-key': provider.authToken },
      payload: { model, stream: false, messages: [{ role: 'user', content: 'hello' }] } });
    expect(answer.json().usage).toMatchObject({ input_tokens: 25, output_tokens: 3 });
    expect(db.prepare('SELECT requests, receipts, input_tokens, cached_tokens FROM internal_model_usage').all())
      .toEqual([{ requests: 6, receipts: 6, input_tokens: 150025, cached_tokens: 48000 }]);
    const now = performance.now();
    Object.assign(grant.timing!, {input:{requestId:'req-pair',receivedAt:now-80},runAt:now-60,queryAt:now-50});
    const send = () => app.inject({method:'POST',url:`/api/claude-providers/${provider.id}/v1/messages`,
      headers:{...grant.headers,'x-api-key':provider.authToken},
      payload:{model,stream:true,messages:[{role:'user',content:'hello'}]}});
    const replies = await Promise.all([send(), send()]);
    const ids = replies.map(reply => JSON.parse(reply.body.split('data: ')[1].split('\n')[0]).message.id);
    expect(timings.slice(-2).map(t=>t.sdkPrepareMs)).toEqual([10,10]);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(grant.timing?.firstText?.has(id)).toBe(true);
    grant.timing!.firstText!.get(ids[1])!(performance.now());
    expect(firstTexts).toHaveLength(1);
    const first = firstTexts[0];
    const bridge = timings.find(row => row.reqId === first.reqId)!;
    expect(first).toMatchObject({ inputReqId: 'req-pair', upstreamWaitMs: expect.any(Number),
      bridgeProcessMs: expect.any(Number), backpressureMs: 0, inputToSdkMs: 30 });
    expect(first.upstreamWaitMs).toBeGreaterThanOrEqual(bridge.upstreamHeadersMs);
    expect(first.bridgeProcessMs).toBeGreaterThanOrEqual(bridge.beforeUpstreamMs);
    expect(first.inputToFirstTextMs).toBeCloseTo(first.inputToSdkMs + first.sdkToBridgeMs + first.upstreamWaitMs +
      first.backpressureMs + first.bridgeProcessMs + first.bridgeToSdkMs + first.sdkPublishMs, 2);
    db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(user.id);
    const denied = await app.inject({ method: 'POST', url: `/api/claude-providers/${provider.id}/v1/messages`,
      headers: { ...grant.headers, 'x-api-key': provider.authToken },
      payload: { model, stream: true, messages: [{ role: 'user', content: 'hello' }] } });
    expect(denied.statusCode).toBe(403);
    expect(fetchMock).toHaveBeenCalledTimes(8);
  } finally {
    await grant.close();
  }
});

it('bridges Claude Code system reminders and tool history through the Grok 2 subscription route', async () => {
  const localFetch = globalThis.fetch;
  const { app, fetchMock } = await setup();
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const port = config.port;
  onTestFinished(() => { config.port = port; });
  config.port = Number(new URL(origin).port);
  const model = 'grok-4.7';
  updateAgentManagement('codex', current => ({ ...current, providers: [{
    id: 'grok-2', name: 'Grok 2', kind: 'responses', enabled: true,
    fields: { baseUrl: grokCliBaseUrl, protocol: 'responses', authMode: 'grok_subscription', models: [model] },
  }] }));
  saveGrokCredential('grok-2', { accessToken: 'fixture', refreshToken: 'fixture', expiresAt: Date.now() + 3600000, email: '' });
  const provider = claudeRuntimeProvider({ agent_environment_id: 'claude-provider:_codex_grok-2' });
  const env = (await claudeProviderEnvironment(provider, model))!;
  const url = `${env.ANTHROPIC_BASE_URL}/v1/messages`;
  expect(new URL(url).origin).toBe(origin);
  // Claude Code appends a system message even when the top-level prompt is present.
  const payload = {
    model: env.ANTHROPIC_MODEL, stream: true, max_tokens: 32,
    system: [{ type: 'text', text: 'Platform instructions' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'Brief context' }, { type: 'text', text: '你好?' }] },
      { role: 'system', content: [{ type: 'text', text: 'SDK reminder', cache_control: { type: 'ephemeral' } }] },
    ],
  };
  const denied = await app.inject({ method: 'POST', url: new URL(url).pathname, payload });
  expect(denied.statusCode).toBe(401);
  expect(fetchMock).not.toHaveBeenCalled();
  const upstream = vi.fn();
  fetchMock.mockImplementation(async (input, init) => {
    if (new URL(String(input)).origin === origin) return localFetch(input, init);
    upstream(input, init);
    const events = [
      { type: 'response.output_text.delta', delta: 'ready' },
      { type: 'response.completed', response: { id: 'ok', model, status: 'completed', output: [
        { type: 'message', content: [{ type: 'output_text', text: 'ready' }] },
      ] } },
    ];
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
  });
  const response = await localFetch(url, {
    method: 'POST', body: JSON.stringify(payload), headers: {
      'content-type': 'application/json',
      ...(env.ANTHROPIC_API_KEY && { 'x-api-key': env.ANTHROPIC_API_KEY }),
      ...(env.ANTHROPIC_AUTH_TOKEN && { authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}` }),
    },
  });
  const body = await response.text();
  expect(response.status, body).toBe(200);
  expect(body).toContain('ready');
  expect(body).toContain('event: message_stop');
  expect(upstream).toHaveBeenCalledOnce();
  expect(upstream).toHaveBeenCalledWith(`${grokCliBaseUrl}/responses`, expect.objectContaining({
    headers: expect.objectContaining({ authorization: 'Bearer fixture' }),
  }));
  const first = JSON.parse(upstream.mock.calls[0][1].body);
  expect(first).toMatchObject({ model, stream: true, input: [
    { role: 'developer', content: [{ type: 'input_text', text: 'Platform instructions\n\nSDK reminder' }] },
    { role: 'user', content: [{ type: 'input_text', text: 'Brief context' }, { type: 'input_text', text: '你好?' }] },
  ] });
  const followUp = await localFetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY },
    body: JSON.stringify({ ...payload, messages: [
      payload.messages[0],
      { role: 'system', content: 'SDK reminder' },
      { role: 'assistant', content: [{ type: 'text', text: 'ready' }] },
      { role: 'user', content: 'read file' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'file' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-1', content: 'file contents' }] },
    ] }),
  });
  expect(await followUp.text()).toContain('event: message_stop');
  expect(JSON.parse(upstream.mock.calls[1][1].body).input).toEqual([
    ...first.input,
    { type: 'message', role: 'assistant', content: 'ready' },
    { type: 'message', role: 'user', content: 'read file' },
    { type: 'function_call', call_id: 'read-1', name: 'Read', arguments: '{"file_path":"file"}' },
    { type: 'function_call_output', call_id: 'read-1', output: 'file contents' },
  ]);
});

it('bridges Codex Responses to an Anthropic Messages Provider and preserves tool output', async () => {
  const { app, fetchMock, claudeId } = await setup();
  fetchMock.mockResolvedValueOnce(Response.json({
    id: 'msg-1', type: 'message', role: 'assistant', model: 'claude-model',
    content: [{ type: 'tool_use', id: 'call-1', name: 'lookup', input: { key: 'x' } }],
    stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 9, output_tokens: 2 },
  }));
  const alias = `_claude_${claudeId}`;
  const response = await app.inject({
    method: 'POST', url: `/api/codex-providers/${alias}/v1/responses`,
    headers: { authorization: `Bearer ${deriveAgentSecret(`codex-responses-bridge:${alias}`)}` },
    payload: {
      model: 'claude-model', input: 'find x', max_output_tokens: 128,
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: { key: { type: 'string' } } } }],
    },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({ object: 'response', status: 'completed', output: [{ type: 'function_call', call_id: 'call-1', name: 'lookup', arguments: '{"key":"x"}' }] });
  expect(fetchMock).toHaveBeenCalledWith('https://claude.example/v1/messages', expect.objectContaining({
    headers: expect.objectContaining({ 'x-api-key': 'claude-fixture-key', 'anthropic-version': '2023-06-01' }),
    body: JSON.stringify({
      model: 'claude-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'find x' }] }],
      stream: false, max_tokens: 128,
      tools: [{ name: 'lookup', description: undefined, input_schema: { type: 'object', properties: { key: { type: 'string' } } } }],
      tool_choice: { type: 'auto' },
    }),
  }));
});

it('replays Codex instructions, answers and tool results on a resumed Claude Provider turn', async () => {
  const { app, fetchMock, claudeId } = await setup();
  const alias = `_claude_${claudeId}`;
  const url = `/api/codex-providers/${alias}/v1/responses`;
  const headers = { authorization: `Bearer ${deriveAgentSecret(`codex-responses-bridge:${alias}`)}` };
  const payload = {
    model: 'claude-model', instructions: 'Base', stream: true,
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Project instructions' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ready' }] },
      { type: 'message', role: 'user', content: 'read file' },
      { type: 'function_call', name: 'exec_command', call_id: 'call-1', arguments: '{"cmd":"cat fixture.txt"}' },
      { type: 'function_call_output', call_id: 'call-1', output: 'file contents' },
    ],
    tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } }],
  };
  expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(401);
  expect(fetchMock).not.toHaveBeenCalled();
  const events = [
    { type: 'message_start', message: { id: 'msg-2', role: 'assistant', model: payload.model, usage: { input_tokens: 15 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  fetchMock.mockResolvedValueOnce(new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('')));
  const response = await app.inject({ method: 'POST', url, headers, payload });
  expect(response.statusCode).toBe(200);
  expect(response.body).toContain('event: response.completed');
  expect(response.body).toContain('"delta":"done"');
  const request = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
  expect(request).toMatchObject({
    system: [{ type: 'text', text: 'Base' }, { type: 'text', text: 'Project instructions' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ready' }] },
      { role: 'user', content: [{ type: 'text', text: 'read file' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call-1', name: 'exec_command', input: { cmd: 'cat fixture.txt' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: [{ type: 'text', text: 'file contents' }] }] },
    ],
  });
});

it('bridges streamed Codex Responses events into Anthropic Messages events', async () => {
  const { app, fetchMock, codexId } = await setup();
  const alias = `_codex_${codexId}`;
  fetchMock.mockResolvedValueOnce(new Response([
    { type: 'response.created', response: { id: 'resp-1' } },
    { type: 'response.output_text.delta', delta: 'hello' },
    { type: 'response.completed', response: { id: 'resp-1', model: 'codex-model', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }], usage: { input_tokens: 4, output_tokens: 1 } } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const response = await app.inject({
    method: 'POST', url: `/api/claude-providers/${alias}/v1/messages`,
    headers: { 'x-api-key': deriveAgentSecret(`claude-messages-bridge:${alias}`) },
    payload: { model: 'codex-model', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hello' }] },
  });
  expect(response.statusCode).toBe(200);
  expect(response.body).toContain('event: message_start');
  expect(response.body).toContain('event: content_block_delta');
  expect(response.body).toContain('event: message_stop');
  expect(response.body).not.toContain('private reasoning');
});

it('bridges streamed Anthropic Messages events into Codex Responses tool calls', async () => {
  const { app, fetchMock, claudeId } = await setup();
  const alias = `_claude_${claudeId}`;
  const message = { id: 'msg-1', type: 'message', role: 'assistant', model: 'claude-model', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 8 } };
  const events = [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'call-1', name: 'lookup', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"key":"x"}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ];
  fetchMock.mockResolvedValueOnce(new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }));
  const response = await app.inject({
    method: 'POST', url: `/api/codex-providers/${alias}/v1/responses`,
    headers: { authorization: `Bearer ${deriveAgentSecret(`codex-responses-bridge:${alias}`)}` },
    payload: { model: 'claude-model', input: 'find x', stream: true },
  });
  expect(response.statusCode).toBe(200);
  expect(response.body).toContain('event: response.created');
  expect(response.body).toContain('event: response.output_item.done');
  expect(response.body).toContain('event: response.completed');
  expect(response.body).toContain('"call_id":"call-1"');
});

it('rejects invalid and disabled shared providers before contacting an upstream', async () => {
  const { app, fetchMock, codexId } = await setup();
  const alias = `_codex_${codexId}`;
  const headers = { 'x-api-key': deriveAgentSecret(`claude-messages-bridge:${alias}`) };
  const invalid = await app.inject({ method: 'POST', url: `/api/claude-providers/${alias}/v1/messages`, headers, payload: { model: 'codex-model' } });
  expect(invalid.statusCode).toBe(400);
  for (const message of [null, { role: 'other', content: 'unknown' }, { role: 'system', content: [{ type: 'tool_use' }] }]) {
    const rejected = await app.inject({
      method: 'POST', url: `/api/claude-providers/${alias}/v1/messages`, headers,
      payload: { model: 'codex-model', messages: [{ role: 'user', content: 'hello' }, message] },
    });
    expect(rejected.statusCode).toBe(400);
  }
  updateAgentManagement('codex', current => ({ ...current, providers: current.providers.map(provider => ({ ...provider, enabled: false })) }));
  const disabled = await app.inject({
    method: 'POST', url: `/api/claude-providers/${alias}/v1/messages`, headers,
    payload: { model: 'codex-model', messages: [{ role: 'user', content: 'hello' }] },
  });
  expect(disabled.statusCode).toBe(404);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('exposes shared models through each Agent environment using the source Provider access', async () => {
  const { codexId, claudeId } = await setup();
  const admin = createUser({ username: 'protocol-admin', password: 'password1', role: 'admin' });
  const claudeAlias = `_codex_${codexId}`;
  const codexAlias = `_claude_${claudeId}`;
  expect(visibleClaudeEnvironments(admin.id)).toContainEqual(expect.objectContaining({
    id: `claude-provider:${claudeAlias}`, provider: claudeAlias, name: 'Codex fixture', enabled: true,
  }));
  expect(visibleCodexEnvironments(admin.id)).toContainEqual(expect.objectContaining({
    id: `provider:${codexAlias}`, provider: codexAlias, name: 'Claude fixture', enabled: true,
  }));
  expect(claudeRuntimeProvider({ agent_environment_id: `claude-provider:${claudeAlias}` })).toMatchObject({
    id: claudeAlias, models: ['codex-model'], defaultModel: 'codex-model',
    authToken: deriveAgentSecret(`claude-messages-bridge:${claudeAlias}`),
    baseUrl: expect.stringContaining(`/api/claude-providers/${claudeAlias}`),
  });
  const member = createUser({ username: 'protocol-member', password: 'password1' });
  const owner = createUser({ username: 'protocol-owner', password: 'password1' });
  getDb().prepare(`INSERT INTO projects(id,name,path,owner_id) VALUES('protocol-project','Protocol','/tmp/protocol-project',?)`).run(owner.id);
  getDb().prepare(`INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,?,?,?,?,?,?)`).run(
    `provider:${codexId}`, 'codex', 'Codex fixture', 'provider', 1, '{}', JSON.stringify([owner.id]),
  );
  getDb().prepare(`INSERT INTO agent_environment_user_access(environment_id,user_id,allowed,can_control) VALUES(?,?,0,0)`).run(`claude-provider:${claudeId}`, member.id);
  const { canUseEnvironment } = await import('../src/services/agents/environment-access.js');
  const session = { agent_id: 'claude', agent_environment_id: `claude-provider:${claudeAlias}` };
  const resolve = (actorUserId: string) => claudeRuntimeProvider(session, sessionAgentContext(session, { actorUserId }).environmentAccess);
  expect(() => resolve(member.id)).toThrow(/无权/);
  expect(resolve(owner.id)?.id).toBe(claudeAlias);
  expect(canUseEnvironment('codex', `provider:${codexAlias}`, owner.id)).toBe(true);
  expect(canUseEnvironment('codex', `provider:${codexAlias}`, member.id)).toBe(false);
});

it.each([200,400,422,429])('requests streamed Chat usage and retries only unsupported options (%s)', async status => {
  const {app,fetchMock,codexId,timings}=await setup();
  updateAgentManagement('codex', current=>({...current,providers:current.providers.map(provider=>({
    ...provider,fields:{...provider.fields,protocol:'chat_completions'},
  }))}));
  if(status!==200) fetchMock.mockResolvedValueOnce(new Response('Unsupported stream_options',{status}));
  const frames=[{choices:[{delta:{content:'ready'},finish_reason:'stop'}]},
    {choices:[],usage:{prompt_tokens:28425,prompt_tokens_details:{cached_tokens:24000},completion_tokens:643,completion_tokens_details:{reasoning_tokens:13}}}];
  fetchMock.mockResolvedValueOnce(new Response(frames.map(frame=>`data: ${JSON.stringify(frame)}\n\n`).join('')));
  const alias=`_codex_${codexId}`;
  const response=await app.inject({method:'POST',url:`/api/claude-providers/${alias}/v1/messages`,
    headers:{'x-api-key':deriveAgentSecret(`claude-messages-bridge:${alias}`)},
    payload:{model:'codex-model',stream:true,messages:[{role:'user',content:'hello'}]}});
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).stream_options).toEqual({include_usage:true});
  const retry=status===400||status===422;
  expect(fetchMock).toHaveBeenCalledTimes(retry?2:1);
  expect(timings).toHaveLength(1);
  expect(timings[0]).toMatchObject({ attempts: retry ? 2 : 1, outcome: status === 429 ? 'error' : 'ok',
    upstreamStatus: status === 429 ? 429 : 200, protocol: 'chat_completions' });
  if (status !== 429) expect(timings[0].firstTextForwardMs).toBeGreaterThanOrEqual(0);
  if(retry) expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).not.toHaveProperty('stream_options');
  expect(response.statusCode).toBe(status===429?429:200);
  if(status!==429) expect(response.body).toContain('"cache_read_input_tokens":24000');
});

it('writes a usable tool across HTTP before the upstream finishes and logs both stages once', async () => {
  const client = globalThis.fetch;
  const { app, fetchMock, codexId, timings } = await setup();
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const alias = `_codex_${codexId}`;
  const item = { type: 'function_call', call_id: 'private-id', name: 'read', arguments: '{"path":"private-path"}' };
  const frame = (data: object) => new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`);
  let upstream!: ReadableStreamDefaultController;
  fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) {
    upstream = controller;
    controller.enqueue(frame({ type: 'response.output_item.done', item }));
  } })));
  const response = await client(`${address}/api/claude-providers/${alias}/v1/messages`, {
    method: 'POST', signal: AbortSignal.timeout(3000),
    headers: { 'content-type': 'application/json', 'x-api-key': deriveAgentSecret(`claude-messages-bridge:${alias}`) },
    body: JSON.stringify({ model: 'codex-model', stream: true, messages: [{ role: 'user', content: 'private-input' }] }),
  });
  const events = [];
  try {
    for await (const event of frames(response)) {
      events.push(event);
      if (event.type === 'content_block_stop') {
        expect(events.at(-2)?.delta.partial_json).toBe(item.arguments);
        upstream.enqueue(frame({ type: 'response.completed', response: { output: [item] } }));
        upstream.close();
      }
    }
  } finally {
    if (!timings.length) upstream.error(Error('Test finished'));
  }
  expect(events.at(-1)?.type).toBe('message_stop');
  expect(timings).toHaveLength(1);
  const [timing] = timings;
  expect(timing).toMatchObject({ stream: true, outcome: 'ok', attempts: 1, upstreamStatus: 200 });
  expect(timing.firstToolForwardMs).toBeGreaterThanOrEqual(0);
  expect(timing.firstToolMs).toBeGreaterThanOrEqual(timing.beforeUpstreamMs + timing.upstreamHeadersMs - 0.002);
  expect(timing.totalMs).toBeGreaterThanOrEqual(timing.firstToolMs);
  expect(timing.localProcessMs).toBeCloseTo(timing.beforeUpstreamMs + timing.responseProcessMs, 2);
  expect(timing.totalMs).toBeCloseTo(timing.localProcessMs + timing.upstreamHeadersMs + timing.upstreamBodyWaitMs + timing.backpressureMs, 2);
  expect(timing.firstTextMs).toBeUndefined();
  expect(JSON.stringify(timing)).not.toMatch(/private-|codex-fixture-key/);
});

it('records a failed stream once without leaking upstream data or reporting a successful message', async () => {
  const { app, fetchMock, codexId, timings } = await setup();
  const alias = `_codex_${codexId}`;
  fetchMock.mockResolvedValueOnce(new Response('data: {"type":"response.failed","error":"private-error"}\n\n'));
  const response = await app.inject({ method: 'POST', url: `/api/claude-providers/${alias}/v1/messages`,
    headers: { 'x-api-key': deriveAgentSecret(`claude-messages-bridge:${alias}`) },
    payload: { model: 'codex-model', stream: true, messages: [{ role: 'user', content: 'hello' }] } });
  expect(response.body).toContain('event: error');
  expect(response.body).not.toMatch(/message_stop|private-error/);
  expect(timings).toHaveLength(1);
  expect(timings[0]).toMatchObject({ outcome: 'error', upstreamStatus: 200 });
  expect(JSON.stringify(timings)).not.toMatch(/private-error|hello|firstToolMs|firstTextMs/);
});
