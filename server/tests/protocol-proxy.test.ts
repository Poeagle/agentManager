import Fastify from 'fastify';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { authHook } from '../src/auth.js';
import { createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { codexProviderProxyRoutes } from '../src/routes/codex-provider-proxy.js';
import { protocolProxyRoutes } from '../src/routes/protocol-proxy.js';
import { deriveAgentSecret, sealAgentSecret, updateAgentManagement } from '../src/services/agents/management-store.js';
import { config } from '../src/config.js';
import { grokCliBaseUrl, saveGrokCredential } from '../src/services/agents/codex/grok-subscription.js';
import { sessionAgentContext } from '../src/services/agents/session.js';
import { visibleClaudeEnvironments, claudeRuntimeProvider, claudeProviderEnvironment } from '../src/services/agents/claude/providers.js';
import { visibleCodexEnvironments } from '../src/services/agents/codex/environments.js';
import { createTestDatabase } from './helpers/database.js';

afterEach(() => vi.unstubAllGlobals());

async function setup() {
  const database = createTestDatabase();
  const app = Fastify();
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
  return { app, fetchMock, codexId, claudeId };
}

it('bridges Anthropic Messages to a Codex Responses Provider with its scoped credential', async () => {
  const { app, fetchMock, codexId } = await setup();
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

it('uses the Claude SDK environment and the Codex subscription bridge for Grok 2', async () => {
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
  const env = claudeProviderEnvironment(provider, model)!;
  const url = `${env.ANTHROPIC_BASE_URL}/v1/messages`;
  expect(new URL(url).origin).toBe(origin);
  const payload = { model: env.ANTHROPIC_MODEL, stream: true, max_tokens: 32, messages: [{role: 'user', content: 'hello'}] };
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
  expect(JSON.parse(upstream.mock.calls[0][1].body)).toMatchObject({ model, stream: true });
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
