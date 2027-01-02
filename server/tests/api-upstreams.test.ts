import {migrateEngineKeys,listUpstreams} from '../src/services/agents/api-upstreams.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  deriveAgentSecret,
  readAgentManagement,
  writeAgentManagement,
  sealAgentSecret,
} from '../src/services/agents/management-store.js';
import { protocolProxyPlugin } from '../src/services/agents/index.js';
import { codexProviderProxyPlugin } from '../src/services/agents/codex/responses-chat-bridge.js';
import { refreshStoredProviderBilling } from '../src/services/agents/provider-billing.js';
import { library, apiSecret, uniqueKeyChoices, apiSourceById } from '../src/services/agents/api-keys.js';
import Fastify from 'fastify';
import { createTestDatabase } from './helpers/database.js';
import { authHook, createSession, createUser } from '../src/auth.js';
import { agentRoutes } from '../src/routes/agent.js';
import { getDb } from '../src/db/index.js';
import { getAgent } from '../src/services/agents/index.js';
import { allCodexEnvironments } from '../src/services/agents/codex/environments.js';
import { visibleClaudeEnvironments } from '../src/services/agents/claude/providers.js';
import { managedProviders } from '../src/services/agents/stdio/providers.js';
import { apiKeyProbe } from '../src/services/agents/provider-probe.js';
import * as registry from '../src/services/agents/registry.js';
import { modelAccounts } from '../src/services/agents/model-accounts.js';

let db: ReturnType<typeof createTestDatabase>, app: ReturnType<typeof Fastify>, user: string, admin: string;
beforeEach(async () => {
  db = createTestDatabase();
  app = Fastify();
  await app.register(protocolProxyPlugin);
  await app.register(codexProviderProxyPlugin);
  app.addHook('onRequest', authHook);
  await app.register(agentRoutes, { prefix: '/api' });
  user = createUser({ username: 'reader', password: 'password1' }).id;
  admin = createUser({ username: 'writer', password: 'password1', role: 'admin' }).id;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await app.close();
  db.cleanup();
});
const write = (payload: object, actor = admin) =>
  app.inject({
    url: '/api/agent-management/upstreams',
    method: 'PUT',
    headers: { cookie: 'agentmanager_session=' + createSession(actor) },
    payload,
  });
const upstream = { action: 'save_upstream', name: 'Gateway', baseUrl: 'https://example.invalid/v1/' };
const choices = (agent: string) => getAgent(agent).environment!.choices!(user);
it('recovers only a confirmed retired interval and rolls back failed binding changes',async()=>{
  const {recoverApiUsage,apiUsageHistory,changeApiBindings}=await import('../src/services/agents/api-usage-history.js');
  const {changeUpstreams}=await import('../src/services/agents/api-upstreams.js');
  const input={action:'save_key',name:'sample',apiKey:'fixture-usage',fields:{protocol:'responses',models:['m']}};
  const {keyId:first}=await changeUpstreams({...input,baseUrl:upstream.baseUrl},admin);
  const {keyId:other}=await changeUpstreams({...input,baseUrl:'https://unrelated.invalid/v1'},admin);
  const window={route:'native',from:100,until:200};
  const original={url:'https://example.invalid/v1',secret:input.apiKey};
  expect(()=>recoverApiUsage(first,window,{...original,secret:'different'})).toThrow();
  expect(()=>recoverApiUsage(other,window,original)).toThrow();
  expect(()=>recoverApiUsage(first,{...window,route:other},original)).toThrow();
  expect(()=>recoverApiUsage(first,{...window,until:50},original)).toThrow();
  recoverApiUsage(first,window,original);
  recoverApiUsage(first,window,original);
  expect(()=>recoverApiUsage(first,{...window,until:300},original)).toThrow();
  expect(()=>changeApiBindings(()=>{
    writeAgentManagement(library,{providers:[],defaults:{}});
    throw Error('rollback');
  })).toThrow('rollback');
  expect(apiUsageHistory([first]).closed).toEqual([window]);
  expect(apiUsageHistory([other]).closed).toEqual([]);
  expect(apiUsageHistory([first]).starts.size).toBe(0);
  const saved=getDb().prepare("SELECT value FROM settings WHERE key GLOB 'api_usage_closed:*'").pluck().all();
  expect(saved).toHaveLength(1);
  expect(JSON.stringify(saved)).not.toContain(input.apiKey);
});

it('stores one URL and multiple group keys, with a common grant and no engine setup', async () => {
  expect((await write(upstream, user)).statusCode).toBe(403);
  const result = await write(upstream);
  expect(result.statusCode).toBe(200);
  const { id: upstreamId } = result.json().upstreams[0];
  expect((await write({ ...upstream, baseUrl: upstream.baseUrl.slice(0, -1) })).statusCode).toBe(409);
  const payload = {
    action: 'save_key',
    upstreamId,
    name: 'day',
    group: 'A',
    account: 'dev',
    apiKey: 'fake-only',
    fields: { protocol: 'responses', models: ['m1'], providerRateMultiplier: '0.07' },
  };
  const first = await write(payload);
  expect(first.statusCode).toBe(200);
  expect(first.body).not.toContain(payload.apiKey);
  const second = await write({ ...payload, name: 'night', group: 'B', apiKey: 'second-only' });
  expect(second.json().upstreams[0].keys).toHaveLength(2);
  expect((await write({ ...upstream, id: upstreamId, baseUrl: 'https://other.invalid' })).statusCode).toBe(409);
  expect((await write({ action: 'delete_upstream', id: upstreamId })).statusCode).toBe(409);
  const id = first.json().upstreams[0].keys[0].id;
  const binding = 'provider:' + id;
  const modelSource = apiSourceById(id)!;
  expect(modelSource.fields.models).toEqual(['m1']);
  (modelSource.fields.models as string[]).push('forged');
  expect(apiSourceById(id)?.fields.models).toEqual(['m1']);
  const claude = getAgent('claude').environment!;
  const environment = 'claude-provider:_codex_' + id;
  expect(claude.canUse!(environment,user)).toBe(true);
  const sharedEnv=allCodexEnvironments().find((e) => e.id === binding);
  expect(sharedEnv?.name).toBe('Gateway · dev · day · A');
  expect(sharedEnv).toMatchObject({upstreamName:'Gateway', keyName:'day'});
  const {describeCodexEnvironment}=await import('../src/services/agents/codex/session-environment.js');
  expect(describeCodexEnvironment(sharedEnv!)).toMatchObject({upstream_name:'Gateway', key_name:'day'});
  expect(visibleClaudeEnvironments(user).filter((e) => e.name.includes('Gateway'))).toHaveLength(2);
  for (const agent of ['pi', 'opencode', 'deepseek', 'freehand']) {
    expect(choices(agent).map((p) => p.id)).toContain(binding);
    expect(choices(agent).find((p) => p.id === binding)?.name).toBe('Gateway · dev · day · A');
    expect(managedProviders(agent, modelAccounts).source.route(binding).key === payload.apiKey).toBe(true);
  }
  expect((await write({ ...payload, id, apiKey: 'rotated-only' })).body).not.toContain('rotated-only');
  expect(modelAccounts.route(binding).key === 'rotated-only').toBe(true);
  getDb()
    .prepare('INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES(?,?,0)')
    .run(binding, user);
  expect(claude.canUse!(environment,user)).toBe(false);
  expect(visibleClaudeEnvironments(user).filter((e) => e.name.includes('Gateway'))).toHaveLength(1);
  for (const agent of ['pi', 'opencode', 'deepseek', 'freehand']) expect(choices(agent).map((p) => p.id)).not.toContain(binding);
  expect((await write({ ...payload, id, enabled: false })).statusCode).toBe(200);
  expect(apiSourceById(id)?.enabled).toBe(false);
  expect(claude.canUse!(environment,admin)).toBe(false);
  expect(modelAccounts.choices(admin).some((p) => p.id === binding)).toBe(false);
  expect((await write({ action: 'delete_key', id })).statusCode).toBe(200);
  expect(apiSourceById(id)).toBeUndefined();
  expect(modelAccounts.removed(binding)).toBe(true);
});

it('initializes independent defaults, retries only failures and keeps unselected engines available', async () => {
  const pi = vi.spyOn(getAgent('pi').management, 'initializeApiKey').mockResolvedValue('prepared');
  const codex = vi
    .spyOn(getAgent('codex').management, 'initializeApiKey')
    .mockRejectedValueOnce(Error())
    .mockResolvedValue('started');
  const parent = await write({ ...upstream, initialize: ['pi', 'codex'] });
  const result = await write({
    action: 'save_key',
    upstreamId: parent.json().upstreams[0].id,
    name: 'work',
    apiKey: 'mock-only',
    defaults: { pi: 'b' },
    fields: { protocol: 'responses', models: ['a', 'b'] },
  });
  const { keyId, initialization } = result.json();
  expect(initialization).toEqual([
    { agent: 'pi', status: 'prepared' },
    { agent: 'codex', status: 'failed' },
  ]);
  expect(choices('pi')[0].defaultModel).toBe('b');
  expect(choices('deepseek')[0].defaultModel).toBe('a');
  expect((await write({ action: 'initialize', id: keyId, initialize: ['codex'] })).json().initialization).toEqual([
    { agent: 'codex', status: 'started' },
  ]);
  const rename = await write({
    action: 'save_key',
    upstreamId: parent.json().upstreams[0].id,
    id: keyId,
    name: 'renamed',
    initialize: ['pi', 'codex'],
    fields: { protocol: 'responses', models: ['a', 'b'] },
  });
  expect(rename.json().initialization).toEqual([]);
  expect(pi).toHaveBeenCalledOnce();
  expect(codex).toHaveBeenCalledTimes(2);
  expect((await write({ action: 'initialize', id: keyId, initialize: ['unknown'] })).statusCode).toBe(400);
});

it.each(['responses', 'anthropic_messages'])(
  'routes %s through the loopback proxy and refuses disabled models',
  async (protocol) => {
    const parent = await write(upstream);
    const result = await write({
      action: 'save_key',
      upstreamId: parent.json().upstreams[0].id,
      name: 'work',
      apiKey: 'fixture-only',
      fields: { protocol, models: ['a'] },
    });
    const { keyId } = result.json(),
      messages = protocol === 'anthropic_messages';
    const alias = messages ? '_codex_' + keyId : keyId;
    const headers = messages
      ? { 'x-api-key': deriveAgentSecret('claude-messages-bridge:' + alias) }
      : { authorization: 'Bearer ' + deriveAgentSecret('codex-responses-bridge:' + alias) };
    const url = messages
      ? '/claude-providers/' + alias + '/v1/messages'
      : '/codex-providers/' + alias + '/v1/responses';
    const send = (model: string) =>
      app.inject({ url, method: 'POST', headers, payload: { model, messages: [], input: 'test' } });
    const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true }));
    expect((await send('disabled')).statusCode).toBe(403);
    const response = await send('a');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(String(fetcher.mock.calls[0][0])).toBe(upstream.baseUrl + (messages ? 'messages' : 'responses'));
    expect(JSON.stringify(fetcher.mock.calls[0][1]?.headers).includes('fixture-only')).toBe(true);
  },
);

it('syncs group billing without duplicating the parent URL', async () => {
  const parent = await write({ ...upstream, baseUrl: 'https://xindu.xyz/v1' });
  const saved = await write({
    action: 'save_key',
    upstreamId: parent.json().upstreams[0].id,
    name: 'work',
    apiKey: 'fixture-only',
    fields: { protocol: 'responses', models: ['deepseek-v4.1-flash'] },
  });
  await refreshStoredProviderBilling(library, (p) => apiSecret(library, p.id), {
    fetch: async () =>
      Response.json({
        billing_scope: 'token',
        resolved_rate_multiplier: 0.25,
        effective_rate_multiplier: 0.25,
      }),
  });
  const { fields } = readAgentManagement(library).providers[0];
  const list = await app.inject({url:'/api/agent-management?view=upstreams',headers:{cookie:'agentmanager_session='+createSession(admin)}});
  expect(list.json().upstreams[0].keys[0].modelPricing).toMatchObject([{
    model:'deepseek-v4.1-flash', pricing:{currency:'CNY',bands:[{rates:{input:2,cached:0.04,output:8}}],provider_multiplier:0.25},
  }]);
  expect(list.body).not.toContain('fixture-only');
  expect(fields.providerRateMultiplier).toBe('0.25');
  expect(fields.baseUrl).toBeUndefined();
  const single = allCodexEnvironments().find((e) => e.id === 'provider:' + readAgentManagement(library).providers[0].id);
  expect(single).toMatchObject({name: 'Gateway', upstreamName: 'Gateway', keyName: 'work'});
  const { configuredAccounts } = await import('../src/services/agents/shared-api.js');
  expect(configuredAccounts.metadata!('provider:' + saved.json().keyId)?.baseUrl).toBe('https://xindu.xyz/v1');
  const { codexMetadataGateway } = await import('../src/services/agents/codex/controls.js');
  const { providerModelMetadata } = await import('../src/services/agents/provider-pricing.js');
  const gateway = codexMetadataGateway(saved.json().keyId, 'http://127.0.0.1:42010/api/codex-providers/' + saved.json().keyId + '/v1');
  expect(gateway?.fields.baseUrl).toBe('https://xindu.xyz/v1');
  expect(providerModelMetadata('deepseek-v4.1-flash', gateway?.fields.baseUrl, gateway?.fields).api_pricing).toMatchObject({
    bands: [{ rates: { input: 2, cached: 0.04, output: 8 } }], provider_multiplier: 0.25,
  });
});

it('creates the first key at an existing URL atomically and never forwards saved credentials to a different URL', async () => {
  const input = {
    action: 'save_key',
    name: 'early',
    baseUrl: upstream.baseUrl,
    fields: { models: ['m'], protocol: 'responses' },
  };
  expect((await write(input)).statusCode).toBe(400);
  expect(readAgentManagement('api-upstreams').providers).toHaveLength(0);
  const first = await write({ ...input, apiKey: 'fixture-only' });
  const second = await write({ ...input, baseUrl: upstream.baseUrl.slice(0, -1), name: 'late', apiKey: 'fixture-two' });
  expect(second.json().upstreams).toHaveLength(1);
  expect(second.json().upstreams[0].keys).toHaveLength(2);
  const proxy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
  const probe = await app.inject({
    url: '/api/agent-management/upstreams/detect',
    method: 'POST',
    headers: { cookie: 'agentmanager_session=' + createSession(admin) },
    payload: { providerId: first.json().keyId, baseUrl: 'https://elsewhere.invalid' },
  });
  expect(probe.statusCode).toBe(400);
  expect(proxy).not.toHaveBeenCalled();
});

it.each(['auto','responses','chat_completions','gemini', 'anthropic_messages'])('uses the registered %s probe and enforces write permission', async (mode) => {
  const parent = await write(upstream);
  const upstreamId = parent.json().upstreams[0].id;
  const result = await write({
    action: 'save_key',
    upstreamId,
    name: 'probe',
    apiKey: 'fixture-only',
    fields: { models: ['m'], protocol: 'responses' },
  });
  const port = mode === 'anthropic_messages' ? getAgent('claude').management.apiKeyProbe! : apiKeyProbe;
  const detect = vi
    .spyOn(port, 'detect')
    .mockResolvedValue({ protocol: 'responses', models: [{ model: 'm', name: 'M' }] });
  const probe = (actor: string) =>
    app.inject({
      url: '/api/agent-management/upstreams/detect',
      method: 'POST',
      headers: { cookie: 'agentmanager_session=' + createSession(actor) },
      payload: { providerId: result.json().keyId, upstreamId, protocol: mode === 'auto' ? undefined : mode },
    });
  expect((await probe(user)).statusCode).toBe(403);
  const response = await probe(admin);
  expect(response.statusCode).toBe(200);
  expect(response.body).not.toContain('fixture-only');
  expect(detect).toHaveBeenCalledOnce();
  if (mode !== 'auto' && mode !== 'anthropic_messages') expect(detect.mock.calls[0].at(2)).toBe(mode);
  expect(detect.mock.calls[0][0]).toBe(upstream.baseUrl.slice(0, -1));
  expect(detect.mock.calls[0][1] === 'fixture-only').toBe(true);
});

it('deduplicates equivalent stored keys, keeps bindings and edits without starting an engine', async () => {
  const baseUrl = upstream.baseUrl.slice(0, -1);
  for (const [agent, name] of [
    ['codex', 'gpt'],
    ['pi', 'ds-gpt'],
    ['deepseek', 'gpt'],
  ]) {
    writeAgentManagement(agent, {
      defaults: {},
      providers: [
        {
          id: 'old',
          kind: agent === 'codex' ? 'responses' : 'api',
          enabled: agent !== 'deepseek',
          name,
          fields: { baseUrl, models: ['m'], defaultModel: 'm', protocol: 'responses' },
        },
      ],
    });
    getDb()
      .prepare('INSERT INTO settings(key,value) VALUES(?,?)')
      .run(
        'agent_management_' + agent + '_provider_secret:old',
        sealAgentSecret('same-fixture', agent + '-provider:old'),
      );
  }
  await write(upstream);
  migrateEngineKeys();
  const init = vi.spyOn(getAgent('codex').management, 'initializeApiKey');
  const result = await write({...upstream,id:readAgentManagement('api-upstreams').providers[0].id});
  const [group] = result.json().upstreams;
  expect(group.keys).toHaveLength(1);
  const id = group.keys[0].id;
  const body = {
    action: 'save_key',
    id,
    upstreamId: group.id,
    enabled: true,
    name: 'team',
    account: 'dev',
    group: 'A',
    fields: { models: ['m'], protocol: 'chat_completions' },
  };
  const updated = await write(body);
  expect(updated.statusCode).toBe(200);
  expect(updated.body).not.toContain('same-fixture');
  for (const id of ['codex','pi','deepseek']) expect(readAgentManagement(id).providers[0].fields.protocol).toBe('chat_completions');
  expect(updated.json().upstreams[0].keys).toHaveLength(1);
  expect(updated.json().upstreams[0].keys[0].name).toBe('team');
  expect(init).not.toHaveBeenCalled();
  expect(readAgentManagement('deepseek').providers[0].enabled).toBe(false);
  expect(uniqueKeyChoices(choices('pi')).filter((c) => c.name === 'Gateway · dev · team · A')).toHaveLength(1);
  expect(modelAccounts.route('provider:old').key === 'same-fixture').toBe(true);
  expect((await write({ ...body, id: undefined, account: 'another', apiKey: 'different-fixture' })).statusCode).toBe(
    409,
  );
  expect((await write({ ...body, id: undefined, name: 'other', apiKey: 'same-fixture' })).statusCode).toBe(409);
});

it('counts one name per URL without replacing conflicting credentials or leaking other grants', async () => {
  const baseUrl = upstream.baseUrl.slice(0, -1);
  for (const agent of ['codex', 'pi']) {
    writeAgentManagement(agent, {
      defaults: {},
      providers: [
        {
          id: 'old',
          kind: agent === 'codex' ? 'responses' : 'api',
          enabled: true,
          name: 'Team',
          fields: { baseUrl, models: ['m'], defaultModel: 'm', protocol: 'responses' },
        },
      ],
    });
    getDb()
      .prepare('INSERT INTO settings(key,value) VALUES(?,?)')
      .run(
        'agent_management_' + agent + '_provider_secret:old',
        sealAgentSecret('only-' + agent, agent + '-provider:old'),
      );
  }
  await write(upstream);
  migrateEngineKeys();
  const [group] = listUpstreams();
  expect(group.keys).toHaveLength(1);
  const [other] = group.keys[0].variants;
  const choices = [
    { id: 'local', api_key_id: other.id },
    { id: 'second', api_key_id: group.keys[0].id },
  ];
  expect(uniqueKeyChoices(choices)).toEqual([choices[0]]);
  expect(uniqueKeyChoices(choices,undefined,undefined,true)).toEqual([choices[0]]);
  expect(uniqueKeyChoices(choices.map(choice=>({...choice,balance_group:'same-wallet-report'})))).toHaveLength(2);
  expect(uniqueKeyChoices([choices[1]])).toEqual([choices[1]]);
  const changed = await write({
    action: 'save_key',
    id: other.id,
    upstreamId: group.id,
    name: 'Separate',
    fields: { models: ['m'], protocol: 'responses' },
  });
  expect(changed.statusCode).toBe(200);
  expect(changed.json().upstreams[0].keys).toHaveLength(2);
  expect(apiSecret('codex', 'old') === 'only-codex' && apiSecret('pi', 'old') === 'only-pi').toBe(true);
  expect(uniqueKeyChoices(choices)).toHaveLength(2);
});

it('reports refused ports and failed authentication separately without exposing upstream text',async()=>{
  const probe=vi.spyOn(apiKeyProbe,'detect');
  for(const [failure,hint] of [
    [new TypeError('fixture-only',{cause:{code:'UND_ERR_SOCKET'}}),'环境代理和 NO_PROXY'],
    [new Error('fixture-only',{cause:{code:'ECONNREFUSED'}}),'端口拒绝连接'],
    [new Error('模型探测失败 (401: fixture-only)'),'认证失败'],
    [new Error('模型探测失败 (403: fixture-only)'),'访问被拒绝'],
    [new Error('模型探测失败 (404)'),'404'],
    [new Error('模型列表格式无效'),'格式'],
    [new Error('模型 fixture-only 已列出，但 Responses 与 Chat Completions 均无法完成最小生成请求'),'生成验证'],
    [new Error('模型请求被上游拒绝 (403: fixture-only)'),'生成验证'],
  ] as const){
    probe.mockRejectedValueOnce(failure);
    const response=await app.inject({url:'/api/agent-management/upstreams/detect',method:'POST',
      headers:{cookie:'agentmanager_session='+createSession(admin)},payload:{baseUrl:'http://192.168.12.10:8080/v1',apiKey:'fixture-only'}});
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain(hint);
    expect(response.body).not.toContain('fixture-only');
  }
});

it('keeps the API window independent of discovery and the consuming engine across edits and reset', async () => {
  const model = 'gpt-6.2-sol';
  const fields = {
    models: [model], protocol: 'responses',
    modelCapabilities: JSON.stringify({ [model]: { context_window: 1050000 } }),
    modelContextOverrides: JSON.stringify({ [model]: { context_window: 250000 } }),
  };
  const payload = { action: 'save_key', baseUrl: upstream.baseUrl, name: 'configured', fields };
  const created = await write({ ...payload, apiKey: 'test-only' });
  expect(created.statusCode).toBe(200);
  const id = created.json().upstreams[0].keys[0].id;
  const binding = 'provider:' + id;
  for (const agent of ['freehand', 'pi', 'deepseek', 'opencode']) {
    expect(managedProviders(agent, modelAccounts).metadataFor(binding)(model)).toMatchObject({
      context_window: 250000, official_context_window: 1050000,
    });
  }
  const read = () => managedProviders('freehand', modelAccounts).metadataFor(binding)(model).context_window;
  expect((await write({ ...payload, id, fields: { ...fields, modelContextOverrides: undefined } })).statusCode).toBe(200);
  expect(read()).toBe(250000);
  expect((await write({ ...payload, id, fields: { ...fields, modelContextOverrides: '{}' } })).statusCode).toBe(200);
  expect(read()).toBe(1050000);
});

it('resolves the native Claude bridge independently of other engine catalogs and rechecks its live settings', async () => {
  const { canUseClaudeEnvironment, claudeProviderChoiceForEnvironment, claudeRuntimeProvider } = await import('../src/services/agents/claude/providers.js');
  const fields = {baseUrl:'https://fixture.invalid/v1', models:['m1','m2'], 'default:claude':'m2'};
  const native = {id:'native', name:'native', kind:'native', enabled:true, fields};
  writeAgentManagement('codex', {defaults:{}, providers:[native]});
  // A damaged legacy entry on another engine must not interrupt the bound route.
  getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)').run('agent_management_opencode',
    JSON.stringify({providers:[{id:'broken',kind:'api'}]}));
  const env = 'claude-provider:_codex_native';
  expect(canUseClaudeEnvironment(env, user)).toBe(true);
  expect(claudeProviderChoiceForEnvironment(env)?.defaultModel).toBe('m2');
  expect(modelAccounts.account(user,'provider:native').kind).toBe('API');
  expect(claudeRuntimeProvider({id:'tab', created_by_user_id:user, agent_environment_id:env})?.defaultModel).toBe('m2');
  writeAgentManagement('codex', {defaults:{},providers:[{...native,enabled:false}]});
  expect(canUseClaudeEnvironment(env, user)).toBe(false);
  expect(() => modelAccounts.account(user,'provider:native')).toThrow();
  writeAgentManagement('codex', {defaults:{},providers:[{...native,fields:{...fields,authMode:'account'}}]});
  expect(() => claudeProviderChoiceForEnvironment(env)).toThrow();
});

it('invalidates historical binding metadata after key and upstream edits without sharing mutable provider values', () => {
  const source = {id:'origin',name:'gateway',kind:'api',enabled:true,fields:{baseUrl:upstream.baseUrl}};
  const key = {id:'shared',name:'shared',kind:'api',enabled:true,fields:{upstreamId:source.id, models:['m']}};
  writeAgentManagement('api-upstreams', {defaults:{},providers:[source]});
  writeAgentManagement(library, {defaults:{},providers:[key]});
  writeAgentManagement('codex', {defaults:{},providers:[{...key,id:'native',fields:{sharedKeyId:key.id}}]});
  const read = () => apiSourceById('native','codex')!;
  read().fields.models = ['mutated'];
  expect(read().fields.models).toEqual(['m']);
  writeAgentManagement('api-upstreams', {defaults:{},providers:[{...source,fields:{baseUrl:'https://changed.invalid'}}]});
  expect(read().fields.baseUrl).toBe('https://changed.invalid');
  writeAgentManagement(library, {defaults:{},providers:[{...key,enabled:false}]});
  expect(read().enabled).toBe(false);
});

it('resolves a historical native API binding without a Codex runtime or its reserve', () => {
  const model = 'gpt-6.2-sol';
  const fields = { models: [model], baseUrl: upstream.baseUrl, authMode: 'api',
    modelCapabilities: JSON.stringify({ [model]: { context_window: 1050000 } }),
    modelContextOverrides: JSON.stringify({ [model]: { context_window: 250000 } }) };
  writeAgentManagement('codex', { ...readAgentManagement('codex'), providers: [
    { id: 'native', name: 'old', kind: 'native', enabled: true, fields },
  ] });
  getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('agent_management_codex_provider_secret:native',
    sealAgentSecret('native-test', 'codex-provider:native'));
  const resolve = registry.getAgent;
  vi.spyOn(registry, 'getAgent').mockImplementation(id => {
    if (id === 'codex') throw Error('engine unavailable');
    return resolve(id);
  });
  const binding = 'provider:native';
  expect(modelAccounts.route(binding).key === 'native-test').toBe(true);
  expect(modelAccounts.choices(user, binding)).toHaveLength(1);
  expect(managedProviders('freehand', modelAccounts).metadataFor(binding)(model).context_window).toBe(250000);
  getDb().prepare('INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES(?,?,0)').run('native', user);
  expect(modelAccounts.choices(user, binding)).toEqual([]);
});

it('collapses native API aliases for usage and authorized choices while keeping the original binding', async () => {
  const fields = { baseUrl: upstream.baseUrl, models:['m'], protocol:'responses' };
  for (const [agent, id] of [['codex','native'],['opencode','copy']]) {
    writeAgentManagement(agent, {defaults:{}, providers:[{id,name:id,kind:agent==='codex'?'native':'api',fields,enabled:true}]});
    getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(`agent_management_${agent}_provider_secret:${id}`,
      sealAgentSecret('alias-test', `${agent}-provider:${id}`));
  }
  const options = choices('freehand');
  expect(options).toHaveLength(2);
  expect(uniqueKeyChoices(options)).toHaveLength(1);
  expect(uniqueKeyChoices(options,undefined,'provider:native')[0].id).toBe('provider:native');
  const aliases = modelAccounts.gatewayAliases();
  expect(aliases.size).toBe(1);
  aliases.clear();
  expect(modelAccounts.gatewayAliases().size).toBe(1);
  const rotate = (secret: string) => getDb().prepare('UPDATE settings SET value=? WHERE key=?')
    .run(sealAgentSecret(secret, 'opencode-provider:copy'), 'agent_management_opencode_provider_secret:copy');
  rotate('separate');
  expect(modelAccounts.gatewayAliases().size).toBe(0);
  rotate('alias-test');
  expect(modelAccounts.gatewayAliases().size).toBe(1);
  getDb().prepare('INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES(?,?,0)').run('native',user);
  expect(uniqueKeyChoices(choices('freehand')).map(p=>p.id)).toEqual(options.filter(p=>p.id!=='provider:native').map(p=>p.id));
  migrateEngineKeys();
  expect(listUpstreams()[0].keys[0].sources).toEqual(['opencode:copy']);
});

it('moves only the confirmed native and local bindings to one editable library key', async () => {
  const {apiAlias, apiSecretName} = await import('../src/services/agents/api-keys.js');
  const {listUpstreams, migrateNativeApiKey} = await import('../src/services/agents/api-upstreams.js');
  const {providerApiKey, providerApiKeyConfigured} = await import('../src/services/agents/codex/management.js');
  const baseUrl = 'https://gateway.invalid/v1';
  const models = ['astra','sol'];
  const sources = [['codex','native'],['opencode','old'],['deepseek','other']] as const;
  const id = apiAlias('opencode','old');
  const alias = apiAlias('deepseek','other');
  const insert = getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  const seed = (agent:string, local:string, secret:string) =>
    insert.run(apiSecretName(agent,local),sealAgentSecret(secret,agent+'-provider:'+local));
  for (const [agent,local] of sources) {
    const native = agent==='codex';
    const fields = {baseUrl,modelRateVersions:JSON.stringify([{at:100,providerRate:0.04},{at:0,providerRate:native?0.35:0.1}]),models:native?models:['astra'],defaultModel:native?'sol':'astra',providerRateMultiplier:'0.04',
      ...(native?{modelContextOverrides:JSON.stringify({astra:{context_window:250000},sol:{context_window:250000}})}:{})};
    writeAgentManagement(agent,{defaults:{},providers:[{id:local,kind:native?'native':'api',name:native?'preferred':local,enabled:true,fields}]});
    seed(agent,local,agent==='deepseek'?'different':'fixture-only');
  }
  const migrate = () => migrateNativeApiKey({baseUrl,name:'preferred',opencode:'old',deepseek:'other'});
  expect(listUpstreams()).toEqual([]);
  expect(migrate).toThrow();
  expect(readAgentManagement(library).providers).toHaveLength(0);
  seed('deepseek','other','fixture-only');
  // A skipped final deletion must roll back the canonical key and all earlier bindings.
  const snapshot = () => sources.map(([agent]) => readAgentManagement(agent));
  const before = snapshot();
  getDb().exec(`CREATE TEMP TRIGGER skip_last_cleanup BEFORE DELETE ON settings
    WHEN OLD.key = 'agent_management_deepseek_provider_secret:other'
    BEGIN SELECT RAISE(IGNORE); END`);
  try {
    expect(migrate).toThrow(/旧凭据/);
  } finally {
    getDb().exec('DROP TRIGGER skip_last_cleanup');
  }
  expect(snapshot()).toEqual(before);
  expect(readAgentManagement(library).providers).toHaveLength(0);
  expect(sources.every(([agent,local]) => apiSecret(agent,local) === 'fixture-only')).toBe(true);
  expect(migrate()).toBe(id);
  expect(migrate()).toBe(id);
  expect(readAgentManagement(library).providers).toHaveLength(1);
  const [parent] = listUpstreams();
  expect(parent.keys).toMatchObject([{id,name:'preferred',models,aliases:['preferred'],sources:sources.map(pair=>pair.join(':'))}]);
  for (const [agent,local] of sources) {
    expect(getDb().prepare('SELECT 1 FROM settings WHERE key=?').get(apiSecretName(agent,local))).toBeUndefined();
    expect(apiSecret(agent,local)==='fixture-only').toBe(true);
  }
  const {modelRate} = await import('../src/services/agents/provider-pricing.js');
  expect(modelRate(modelAccounts.metadata!('provider:native'),'astra',50)).toBe(0.35);
  expect(modelRate(modelAccounts.metadata!('provider:'+id),'astra',50)).toBe(0.1);
  expect(providerApiKeyConfigured('native')).toBe(true);
  expect(modelAccounts.choices(user,'provider:native','codex')[0].defaultModel).toBe('sol');
  expect(modelAccounts.choices(user,'provider:'+id,'opencode')[0].defaultModel).toBe('astra');
  for (const [agent, defaultModel] of Object.entries({pi:'sol',freehand:'sol',opencode:'astra',deepseek:'astra'})) {
    expect(uniqueKeyChoices(choices(agent)), agent).toMatchObject([{defaultModel}]);
  }
  const picker = choices('freehand');
  expect(uniqueKeyChoices(picker,undefined,undefined,true)).toMatchObject([{binding_aliases:expect.arrayContaining(['provider:native'])}]);
  expect(uniqueKeyChoices(picker.filter(p=>p.id!=='provider:native'),undefined,undefined,true)[0]).not.toHaveProperty('binding_aliases',expect.arrayContaining(['provider:native']));
  expect(uniqueKeyChoices(picker).map(p=>p.id)).toEqual(['provider:'+id]);
  expect(uniqueKeyChoices(picker,undefined,'provider:native').map(p=>p.id)).toEqual(['provider:native']);
  expect(uniqueKeyChoices(picker.filter(p=>p.id==='provider:native')).map(p=>p.id)).toEqual(['provider:native']);
  const {writeSharedNativeCatalog} = await import('../src/services/agents/codex/management.js');
  const {readFileSync,writeFileSync} = await import('node:fs');
  // The migrated binding must be exercised with matching native API configuration.
  vi.stubEnv('CODEX_HOME',db.dir);
  writeFileSync(db.dir+'/config.toml', 'model_provider = "fixture"\n[model_providers.fixture]\nbase_url = "'+baseUrl+'"\nenv_key = "FIXTURE_KEY"\n');
  const sourceFile = db.dir+'/existing.json';
  const targetFile = db.dir+'/runtime.json';
  const original = JSON.stringify({models:[{slug:'astra',context_window:1050000,default_reasoning_level:'medium',
    supported_reasoning_levels:[],effective_context_window_percent:95,base_instructions:'fixture'}]});
  writeFileSync(sourceFile,original);
  await writeSharedNativeCatalog(targetFile,readAgentManagement('codex').providers[0],sourceFile);
  expect(JSON.parse(readFileSync(targetFile,'utf8')).models).toMatchObject(models.map(slug=>({slug,context_window:250000,effective_context_window_percent:95})));
  expect(readFileSync(sourceFile,'utf8')).toBe(original);
  const {codexEnvironmentRoutes} = await import('../src/routes/codex-environments.js');
  await app.register(codexEnvironmentRoutes,{prefix:'/api'});
  for (const [engine,alias] of [['codex','native'],['claude','claude-provider:_codex_native']]) {
    const url = `/api/${engine}/environments`;
    const result = await app.inject({url,headers:{cookie:'agentmanager_session='+createSession(admin)}});
    expect(result.statusCode).toBe(200);
    expect(result.json().environments,engine).toEqual(expect.arrayContaining([
      expect.objectContaining({api_key_id:id,binding_aliases:expect.arrayContaining([alias])}),
    ]));
    expect((await app.inject({url})).statusCode).toBe(401);
  }
  const payload = {action:'save_key',id,upstreamId:parent.id,name:'renamed',apiKey:'replacement-only',fields:{protocol:'responses',models,defaultModel:'astra'}};
  expect((await write(payload,user)).statusCode).toBe(403);
  expect((await write(payload)).statusCode).toBe(200);
  expect(providerApiKey('native')==='replacement-only').toBe(true);
  expect(readAgentManagement('codex').providers[0]).toMatchObject({name:'gateway.invalid',upstreamName:'gateway.invalid',keyName:'renamed',fields:{defaultModel:'sol',providerRateMultiplier:'0.04'}});
  for (const route of ['native',id,alias]) {
    const binding='provider:'+route;
    expect(modelAccounts.route(binding).key==='replacement-only').toBe(true);
    expect(managedProviders('freehand',modelAccounts).metadataFor(binding)('sol').context_window).toBe(250000);
  }
  for (const [agent,local] of sources.slice(1)) {
    const binding='api:'+agent+':'+local;
    const source=managedProviders(agent,modelAccounts).source;
    expect(source.route(binding).key==='replacement-only').toBe(true);
    getDb().prepare('INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES(?,?,0)').run(binding,user);
    expect(source.choices(user,binding)).toEqual([]);
    expect(modelAccounts.choices(user,'provider:'+apiAlias(agent,local))).toEqual([]);
  }
  expect((await write({action:'delete_key',id})).statusCode).toBe(409);
});

it('selects declared protocols per model without changing the Key default or retrying', async () => {
  const upstreamId=(await write(upstream)).json().upstreams[0].id;
  const base={action:'save_key',upstreamId,name:'mixed',apiKey:'fixture-only'};
  const fields={protocol:'responses',models:['a','b']};
  for (const invalid of [{x:['responses']},{a:['invalid']},{a:[]},{a:['responses','responses']}])
    expect((await write({...base,fields:{...fields,modelProtocols:JSON.stringify(invalid)}})).statusCode).toBe(400);
  const modelProtocols=JSON.stringify({a:['anthropic_messages','responses']});
  const saved=await write({...base,fields:{...fields,modelProtocols}});
  expect(saved.statusCode).toBe(200);
  const id=saved.json().keyId;
  const binding=modelAccounts.bindingFor(id);
  const managed=(model:string)=>modelAccounts.route(binding,{model,nativeMessages:true});
  expect(!!managed('a').messages).toBe(true);
  expect(!!managed('b').messages).toBe(false);
  expect(modelAccounts.route(binding,{model:'a'}).delegated).toBe(false);
  const patch={...base,id,apiKey:undefined};
  expect((await write({...patch,fields})).statusCode).toBe(200);
  expect(!!managed('a').messages).toBe(true);
  const upstreamFetch=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>Response.json({}, {status:429}));
  const send=(model:string)=>app.inject({method:'POST',url:'/claude-providers/_codex_'+id+'/v1/messages',
    headers:{'x-api-key':deriveAgentSecret('claude-messages-bridge:_codex_'+id)},
    payload:{model,messages:[{role:'user',content:'hello'}]}});
  expect((await send('a')).statusCode).toBe(429);
  expect(upstreamFetch).toHaveBeenCalledOnce();
  expect(String(upstreamFetch.mock.calls[0][0])).toBe(upstream.baseUrl+'messages');
  expect((await write({...patch,fields:{...fields,modelProtocols:'{}'}})).statusCode).toBe(200);
  expect(!!managed('a').messages).toBe(false);
});

it('keeps four independent wire protocols under one upstream across reload and edit',async()=>{
  const upstreamId=(await write(upstream)).json().upstreams[0].id;
  const protocols=['responses','chat_completions','gemini','anthropic_messages'];
  for (const protocol of protocols){
    const result=await write({action:'save_key',upstreamId,name:protocol,apiKey:'fixture-'+protocol,fields:{models:['demo'],protocol}});
    expect(result.statusCode).toBe(200);
  }
  const {listUpstreams}=await import('../src/services/agents/api-upstreams.js');
  const read=()=>listUpstreams().find(x=>x.id===upstreamId)!.keys;
  const selected=read().find(key=>key.name==='responses')!;
  expect((await write({action:'save_key',id:selected.id,upstreamId,name:selected.name,fields:{models:['demo'],protocol:'gemini'}})).statusCode).toBe(200);
  expect(read()).toHaveLength(4);
  for (const key of read()) expect(key.fields.find(f=>f.key==='protocol')?.value).toBe(key.name==='responses'?'gemini':key.name);
});

it('recovers from a listed but unavailable model and puts the working model first', async () => {
  const requests: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!init?.body) return Response.json({data:[{id:'blocked'}, {id:'usable'}]});
    const {model} = JSON.parse(String(init.body));
    requests.push(model);
    return model === 'usable' ? Response.json({output_text:'OK'})
      : Response.json({error:{code:'model_not_found'}}, {status:404});
  });
  const result = await app.inject({method:'POST',url:'/api/agent-management/upstreams/detect',
    headers:{cookie:'agentmanager_session='+createSession(admin)},
    payload:{baseUrl:upstream.baseUrl,apiKey:'fixture-only'}});
  expect(result.statusCode).toBe(200);
  expect(result.json().protocol).toBe('responses');
  expect(result.json().models.map((m:{model:string})=>m.model)).toEqual(['usable','blocked']);
  expect(requests).toEqual(['blocked','blocked','usable']);
});

it.each(['responses','chat_completions','gemini'])('attributes %s validation usage to the exact saved Key without a project',async protocol=>{
  const {initSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
  initSubscriptionUsage(getDb());
  const apiKey='fixture-'+protocol;
  let calls=0;
  vi.spyOn(globalThis,'fetch').mockImplementation(async (_,init)=>{
    if(!init?.body)return Response.json(protocol==='gemini'?{models:[{name:'models/m'}]}:{data:[{id:'m'}]});
    calls++;
    if(calls===3)return Response.json({});
    if(protocol==='gemini')return Response.json({usageMetadata:{promptTokenCount:9692,candidatesTokenCount:2,cachedContentTokenCount:9216}});
    return Response.json({id:'fixture-'+calls,usage:protocol==='responses'?
      {input_tokens:9692,output_tokens:2,input_tokens_details:{cached_tokens:9216}}:
      {prompt_tokens:9692,completion_tokens:2,prompt_tokens_details:{cached_tokens:9216}}});
  });
  const probe=()=>app.inject({method:'POST',url:'/api/agent-management/upstreams/detect',
    headers:{cookie:'agentmanager_session='+createSession(admin)},payload:{baseUrl:upstream.baseUrl,apiKey,protocol}});
  const save=(name:string,key:string,baseUrl=upstream.baseUrl)=>write({action:'save_key',name,baseUrl,apiKey:key,fields:{protocol,models:['m']}});
  const receipts=()=>getDb().prepare(`SELECT account,cwd,requests,tokens->>'$.total_tokens' total,tokens->>'$.cached_input_tokens' cached
    FROM subscription_receipts WHERE identity='api'`).all();
  const response=await probe();
  expect(response.statusCode).toBe(200);
  expect(response.body).not.toMatch(/9692|9216|fixture-/);
  await save('other','another-key');
  await save('wrong endpoint',apiKey,'https://example.invalid/other');
  expect(receipts()).toEqual([]);
  const result=await save('actual',apiKey);
  expect(result.statusCode).toBe(200);
  const row={account:'provider:'+result.json().keyId,cwd:'上游探测',requests:1,total:9694,cached:9216};
  expect(receipts()).toEqual([row]);
  expect((await probe()).statusCode).toBe(200);
  expect(receipts()).toEqual([row,row]);
  expect((await probe()).statusCode).toBe(200);
  expect(receipts()).toEqual([row,row]);
});

it.each(['codex','pi'])('rejects obsolete %s detection and counts only upstream generation', async agent => {
  const {initSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
  initSubscriptionUsage(getDb());
  const apiKey='fixture-settings-'+agent;
  const saved=await write({action:'save_key',name:'saved',baseUrl:upstream.baseUrl,apiKey,fields:{protocol:'responses',models:['m']}});
  expect(saved.statusCode).toBe(200);
  vi.spyOn(globalThis,'fetch').mockImplementation(async (_,init)=>Response.json(init?.body?
    {usage:{input_tokens:12,output_tokens:2}}:{data:[{id:'m'}]}));
  const response=await app.inject({method:'POST',url:`/api/agent-management/${agent}/detect-provider`,
    headers:{cookie:'agentmanager_session='+createSession(admin)},payload:{endpoint:upstream.baseUrl,apiKey}});
  expect(response.statusCode).toBe(404);
  const probe=await app.inject({method:'POST',url:'/api/agent-management/upstreams/detect',
    headers:{cookie:'agentmanager_session='+createSession(admin)},payload:{baseUrl:upstream.baseUrl,apiKey}});
  expect(probe.statusCode).toBe(200);
  expect(getDb().prepare(`SELECT account,requests FROM subscription_receipts WHERE identity='api'`).all())
    .toEqual([{account:'provider:'+saved.json().keyId,requests:1}]);
});

it('retains the directory for a targeted retry without disclosing upstream errors or probing arbitrary IDs', async () => {
  const requests:string[]=[];
  const models=['one','two','three','four'];
  vi.spyOn(globalThis,'fetch').mockImplementation(async (url,init)=>{
    if (!init?.body) return Response.json({data:models.map(id=>({id}))});
    const {model}=JSON.parse(String(init.body));
    requests.push(model);
    return model==='four'?Response.json({output_text:'OK'}):
      Response.json({error:{code:'fixture-only',message:'private text'}},{status: String(url).endsWith('responses')?404:400});
  });
  const probe=(probeModel?:string)=>app.inject({method:'POST',url:'/api/agent-management/upstreams/detect',
    headers:{cookie:'agentmanager_session='+createSession(admin)},
    payload:{baseUrl:upstream.baseUrl,apiKey:'fixture-only',probeModel}});
  const result=await probe();
  expect(result.statusCode).toBe(400);
  expect(result.json()).toMatchObject({code:'generation_failed',modelIds:models});
  expect(result.json().error).toMatch(/Responses 404.*Chat Completions 400/);
  expect(result.body).not.toMatch(/private text|fixture-only/);
  expect(requests).toHaveLength(6);
  expect((await probe('missing')).statusCode).toBe(400);
  expect(requests).toHaveLength(6);
  expect((await probe('four')).json().models[0].model).toBe('four');
  expect(requests.slice(6)).toEqual(['four']);
});

it('selects the native Messages upstream for an authenticated Claude turn and replaces stale launches', async () => {
  const { claudeRuntimeProvider, claudeProviderEnvironment } =
    await import('../src/services/agents/claude/providers.js');
  const { id: upstreamId } = (await write(upstream)).json().upstreams[0];
  const payload = {
    action: 'save_key',
    upstreamId,
    name: 'native',
    fields: {
      protocol: 'responses',
      models: ['m', 'r'],
      modelProtocols: JSON.stringify({ m: ['responses', 'anthropic_messages'] }),
    },
  };
  const saved = (await write({ ...payload, apiKey: crypto.randomUUID() })).json();
  const id = saved.upstreams[0].keys[0].id;
  const session = { id: 'test', created_by_user_id: admin, agent_environment_id: 'claude-provider:_codex_' + id };
  const runtime = claudeRuntimeProvider(session, () => true)!;
  const env = await claudeProviderEnvironment(runtime, 'm');
  const previousKey = runtime.direct?.('m')?.key;
  expect(env?.ANTHROPIC_BASE_URL).toBe('https://example.invalid');
  expect(!env?.ANTHROPIC_API_KEY && !env?.ANTHROPIC_AUTH_TOKEN).toBe(true);
  expect((await claudeProviderEnvironment(runtime, 'r'))?.ANTHROPIC_BASE_URL).toContain('/api/claude-providers/');
  expect((await write({ ...payload, id, apiKey: crypto.randomUUID() })).statusCode).toBe(200);
  expect(!!previousKey && previousKey !== claudeRuntimeProvider(session, () => true)?.direct?.('m')?.key).toBe(true);
});

// Expected targets are explicit, independent of the protocol selector. The
// same model ID is used everywhere so model-name guesses cannot pass.
const R = 'responses',
  C = 'chat_completions',
  M = 'anthropic_messages',
  G = 'gemini';
const protocolMatrix = [
  // Key default, per-model order, Codex, Claude, OpenCode/Pi/dsh, Freehand
  [R, [], R, R, R, R],
  [C, [], C, C, C, C],
  [M, [], M, M, M, M],
  [G, [], G, G, G, G],
  [C, [M, R], R, M, M, M],
  [M, [R, M], R, M, R, R],
  [R, [C, M], C, M, C, C],
  [M, [G, R], R, G, G, R],
  [C, [G, M, R], R, M, G, M],
] as const;

it.each(protocolMatrix)(
  'routing matrix for default %s and explicit %j',
  async (protocol, order, codex, claude, multi, freehand) => {
    const { agentContext, agentDescriptors } = await import('../src/services/agents/index.js');
    const { codexEngineBaseUrl } = await import('../src/services/agents/codex/xai-responses.js');
    const { claudeProviderEnvironment, claudeRuntimeProvider } =
      await import('../src/services/agents/claude/providers.js');
    const { openGateway } = await import('../src/services/agents/stdio/provider.js');
    const { openCode } = await import('../src/services/agents/opencode/driver.js');
    const { pi } = await import('../src/services/agents/pi/driver.js');
    const { deepSeek } = await import('../src/services/agents/deepseek/driver.js');
    const { freehand: host } = await import('../src/services/agents/freehand/driver.js');
    const drivers = { opencode: openCode, pi, deepseek: deepSeek, freehand: host };
    expect(
      agentDescriptors()
        .map((d) => d.id)
        .sort(),
    ).toEqual(['codex', 'claude', ...Object.keys(drivers)].sort());
    const baseUrl = 'https://generativelanguage.googleapis.com/v1';
    const upstreamId = (await write({ ...upstream, baseUrl })).json().upstreams[0].id;
    const key = crypto.randomUUID();
    const saved = await write({
      action: 'save_key',
      upstreamId,
      initialize: [],
      name: 'matrix',
      apiKey: key,
      fields: { protocol, models: ['m'], ...(order.length && { modelProtocols: JSON.stringify({ m: order }) }) },
    });
    expect(saved.statusCode).toBe(200);
    const id = saved.json().keyId;
    const binding = modelAccounts.bindingFor(id);
    const session = { id: 't', created_by_user_id: admin, native_session_id: 'thread', agent_environment_id: binding };
    const local = '/codex-providers/' + id + '/v1/responses';
    const endpoints = {
      [R]: '/responses',
      [C]: '/chat/completions',
      [M]: '/messages',
      [G]: '/models/m:generateContent',
    };
    const destinations: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      const target = new URL(String(url));
      if (target.hostname === '127.0.0.1' && target.pathname === '/api' + local) {
        const result = await app.inject({
          method: 'POST',
          url: local,
          headers: options!.headers as Record<string, string>,
          payload: String(options!.body),
        });
        return new Response(result.body, { status: result.statusCode });
      }
      destinations.push(target.origin + target.pathname);
      return Response.json({ error: { message: 'end' } }, { status: 400 });
    });
    const codexBase = codexEngineBaseUrl(id, apiSourceById(id)!.fields, 3210);
    if (codex === R) expect(codexBase).toBe(baseUrl);
    else {
      expect(codexBase + '/responses').toBe('http://127.0.0.1:3210/api' + local);
      await app.inject({
        method: 'POST',
        url: local,
        headers: { authorization: 'Bearer ' + deriveAgentSecret('codex-responses-bridge:' + id) },
        payload: { model: 'm', input: 'hello' },
      });
      expect(destinations.splice(0), 'Codex conversion, exactly one upstream attempt').toEqual([
        baseUrl + endpoints[codex],
      ]);
    }
    const alias = '_codex_' + id;
    const provider = claudeRuntimeProvider(
      { ...session, agent_environment_id: 'claude-provider:' + alias },
      () => true,
    )!;
    const env = await claudeProviderEnvironment(provider, 'm');
    if (claude === M && ['linux', 'darwin'].includes(process.platform)) expect(env?.ANTHROPIC_BASE_URL + '/v1').toBe(baseUrl);
    else {
      expect(env?.ANTHROPIC_BASE_URL).toContain('/api/claude-providers/');
      await app.inject({
        method: 'POST',
        url: '/claude-providers/' + alias + '/v1/messages',
        headers: { 'x-api-key': deriveAgentSecret('claude-messages-bridge:' + alias) },
        payload: { model: 'm', max_tokens: 32, messages: [{ role: 'user', content: 'hello' }] },
      });
      expect(destinations.splice(0), 'Claude bridge, exactly one upstream attempt').toEqual([
        baseUrl + endpoints[claude],
      ]);
    }
    for (const [agent, driver] of Object.entries(drivers)) {
      const source = managedProviders(agent, modelAccounts).source;
      const ctx = agentContext({ ...session, agent_id: agent });
      expect(typeof driver.directClient, agent).toBe('function');
      const target = agent === 'freehand' ? freehand : multi;
      const conversion = agent === 'freehand' && target === G;
      const upstream = source.route(binding, {
        model: 'm',
        nativeMessages: driver.nativeMessages,
        nativeGemini: driver.nativeGemini,
      });
      expect(upstream.billing?.protocol, agent).toBe(target);
      expect(!!upstream.delegated, agent).toBe(conversion);
      for (const trusted of [true, false]) {
        const gateway = await openGateway(
          source,
          ctx,
          'm',
          undefined,
          undefined,
          undefined,
          () => admin,
          driver.nativeMessages,
          { ...driver, directClient: () => trusted },
        );
        try {
          const input = gateway.messages ? M : gateway.gemini ? G : gateway.chat ? C : R;
          expect(input, agent).toBe(conversion ? R : target);
          const direct = trusted && !conversion;
          expect(!!gateway.direct, agent).toBe(direct);
          expect(gateway.url === baseUrl, agent).toBe(direct);
          expect(!!gateway.token, agent).toBe(!direct);
          expect(JSON.stringify(gateway).includes(key), agent).toBe(false);
        } finally {
          await gateway.close();
        }
      }
      await expect(openGateway(source, ctx, 'disabled')).rejects.toThrow();
      await expect(openGateway(source, { ...ctx, environmentAccess: () => false }, 'm')).rejects.toThrow();
    }
    expect(destinations).toEqual([]);
  },
);

it('keeps same-protocol isolation for mixed Codex catalogs, nonstandard Claude roots and custom Gemini relays', async () => {
  const { agentContext } = await import('../src/services/agents/index.js');
  const { codexEngineBaseUrl } = await import('../src/services/agents/codex/xai-responses.js');
  const { claudeProviderEnvironment, claudeRuntimeProvider } =
    await import('../src/services/agents/claude/providers.js');
  const { openGateway } = await import('../src/services/agents/stdio/provider.js');
  const upstreamId = (await write({ ...upstream, baseUrl: 'https://example.invalid/custom' })).json().upstreams[0].id;
  const saved = await write({
    action: 'save_key',
    upstreamId,
    initialize: [],
    name: 'mixed',
    apiKey: crypto.randomUUID(),
    fields: { models: ['r', 'm', 'g'], protocol: R, modelProtocols: JSON.stringify({ m: [M], g: [G] }) },
  });
  const id = saved.json().keyId;
  const binding = modelAccounts.bindingFor(id);
  expect(codexEngineBaseUrl(id, apiSourceById(id)!.fields, 3210)).toContain('/api/codex-providers/');
  const session = { id: 't', created_by_user_id: admin, native_session_id: 'n', agent_environment_id: binding };
  const provider = claudeRuntimeProvider(
    { ...session, agent_environment_id: 'claude-provider:_codex_' + id },
    () => true,
  )!;
  expect((await claudeProviderEnvironment(provider, 'm'))?.ANTHROPIC_BASE_URL).toContain('/api/claude-providers/');
  const targets: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    targets.push(String(url));
    return Response.json({ error: { message: 'end' } }, { status: 400 });
  });
  await app.inject({
    method: 'POST',
    url: '/codex-providers/' + id + '/v1/responses',
    headers: { authorization: 'Bearer ' + deriveAgentSecret('codex-responses-bridge:' + id) },
    payload: { model: 'r', input: 'hi' },
  });
  await app.inject({
    method: 'POST',
    url: '/claude-providers/_codex_' + id + '/v1/messages',
    headers: { 'x-api-key': deriveAgentSecret('claude-messages-bridge:_codex_' + id) },
    payload: { model: 'm', messages: [{ role: 'user', content: 'hi' }], max_tokens: 32 },
  });
  expect(targets).toEqual(['https://example.invalid/custom/responses', 'https://example.invalid/custom/messages']);
  for (const agent of ['pi', 'deepseek', 'opencode']) {
    const route = await openGateway(
      managedProviders(agent, modelAccounts).source,
      agentContext({ ...session, agent_id: agent }),
      'g',
      undefined,
      undefined,
      undefined,
      () => admin,
      true,
      { nativeGemini: true, directClient: () => true },
    );
    try {
      expect(route.gemini, agent).toBe(true);
      expect(route.direct, agent).toBeUndefined();
      expect(route.url, agent).toContain('/api/v1');
    } finally {
      await route.close();
    }
  }
});

it.each(['opencode','deepseek','pi','freehand','claude','codex'])('does not accept independent API creation on %s',async agent=>{
 const create=(actor:string)=>app.inject({method:'POST',url:`/api/agent-management/${agent}/providers`,headers:{cookie:'agentmanager_session='+createSession(actor)},payload:{id:'obsolete',kind:'api',fields:{}}});
 expect((await create(user)).statusCode).toBe(404);
 expect((await create(admin)).statusCode).toBe(404);
 for(const [method,suffix] of [['PUT',''],['PUT','/update-stream'],['DELETE','']] as const){
  const result=await app.inject({method,url:`/api/agent-management/${agent}/providers/obsolete${suffix}`,
   headers:{cookie:'agentmanager_session='+createSession(admin)},...(method==='PUT'?{payload:{fields:{baseUrl:upstream.baseUrl}}}:{})});
  expect(result.statusCode).toBe(409);
 }
 expect(readAgentManagement(agent).providers).toEqual([]);
});

it('moves engine credentials to the upstream store without rerouting old grants or duplicating keys',async()=>{

 const {apiAlias,apiSecretName}=await import('../src/services/agents/api-keys.js');
 const {storedManagement}=await import('../src/services/agents/management-store.js');
 const {canUseApiKey}=await import('../src/services/agents/provider-interop.js');
 const db=getDb();
 for(const agent of ['pi','codex','claude']){
  writeAgentManagement(agent,{defaults:{},providers:[{id:'sample',name:agent,kind:agent==='codex'?'responses':'api',enabled:true,fields:{baseUrl:'https://fixture.invalid/v1',models:['model'],defaultModel:'model',allowedUsers:[admin]}}]});
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(apiSecretName(agent,'sample'),sealAgentSecret('fixture-'+agent,agent+'-provider:sample'));
 }
 writeAgentManagement('opencode',{defaults:{},providers:[{id:'empty',name:'',kind:'api',enabled:true,fields:{models:[]}}]});
 const route=apiAlias('pi','sample');
 const access=[user,admin].map(actor=>canUseApiKey(route,actor));
 expect(listUpstreams()).toEqual([]);
 expect((await write({action:'delete_key',id:route})).statusCode).toBe(404);
 const failName=apiSecretName('pi','sample');
 db.exec(`CREATE TRIGGER reject_move BEFORE DELETE ON settings WHEN OLD.key='${failName}' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END`);
 expect(()=>migrateEngineKeys()).toThrow();
 expect(storedManagement(library).providers).toHaveLength(0);
 db.exec('DROP TRIGGER reject_move');
 migrateEngineKeys();migrateEngineKeys();
 expect(storedManagement('opencode').providers).toHaveLength(0);
 expect([user,admin].map(actor=>canUseApiKey(route,actor))).toEqual(access);
 expect(listUpstreams()).toHaveLength(1);
 expect(listUpstreams()[0].keys.map(k=>k.id).sort()).toEqual([route,'sample','_claude_sample'].sort());
 for(const agent of ['pi','codex','claude']){
  const ref=storedManagement(agent).providers[0];
  expect(ref.fields.sharedKeyId).toBeTruthy();
  expect(ref.fields.baseUrl).toBeUndefined();
  expect(db.prepare('SELECT 1 FROM settings WHERE key=?').get(apiSecretName(agent,'sample'))).toBeUndefined();
  expect(apiSecret(agent,'sample')==='fixture-'+agent).toBe(true);
 }
 const saved=await write({action:'save_key',id:route,upstreamId:listUpstreams()[0].id,name:'renamed',fields:{models:['new'],protocol:'responses'}});
 expect(saved.statusCode).toBe(200);
 expect(readAgentManagement('pi').providers[0].fields.models).toEqual(['new']);
 db.prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('fixture','Fixture','/fixture',?)").run(admin);
 db.prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,agent_environment_id) VALUES('tab','fixture','Fixture','running','session','pi',?,'api:pi:sample')").run(admin);
 expect((await write({action:'delete_key',id:route})).statusCode).toBe(409);
 db.prepare("DELETE FROM sessions WHERE id='tab'").run();
 expect((await write({action:'delete_key',id:route})).statusCode).toBe(200);
 expect(storedManagement('pi').providers).toEqual([]);
});

it('lists only upstream data and capability descriptors without inspecting engines',async()=>{
 const inspect=vi.spyOn(getAgent('codex').management,'inspect');
 const list=await app.inject({url:'/api/agent-management?view=upstreams',headers:{cookie:'agentmanager_session='+createSession(admin)}});
 expect(list.statusCode).toBe(200);
 expect(list.json().apiEngines).toContain('codex');
 expect(list.json().agents.every((a:any)=>a.agent&&!a.state)).toBe(true);
 expect(inspect).not.toHaveBeenCalled();
});

it('routes one migrated DeepSeek Key to native Responses and the official Messages endpoint', async () => {
  const { claudeRuntimeProvider } = await import('../src/services/agents/claude/providers.js');
  const { codexEngineBaseUrl } = await import('../src/services/agents/codex/xai-responses.js');
  const { messagesUrl } = await import('../src/services/agents/model-routing.js');
  const baseUrl = 'https://api.deepseek.com';
  const fields = { baseUrl, models: ['m'], defaultModel: 'm', protocol: R };
  writeAgentManagement('codex', { defaults: {}, providers: [
    { id: 'old', name: 'old', kind: 'responses', enabled: true, fields },
  ] });
  getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)')
    .run('agent_management_codex_provider_secret:old', sealAgentSecret(crypto.randomUUID(), 'codex-provider:old'));
  migrateEngineKeys();
  const edit = { action: 'save_key', id: 'old', name: 'old', upstreamId: listUpstreams()[0].id,
    fields: { models: ['m'], protocol: R, modelProtocols: JSON.stringify({ m: [R, M] }) } };
  expect((await write(edit, user)).statusCode).toBe(403);
  expect((await write(edit)).statusCode).toBe(200);
  expect(codexEngineBaseUrl('old',readAgentManagement('codex').providers[0].fields,3210)).toBe(baseUrl);
  const session = { id: 'test', created_by_user_id: admin, agent_environment_id: 'claude-provider:_codex_old' };
  const provider = claudeRuntimeProvider(session, () => true)!;
  if (['darwin','linux'].includes(process.platform)) expect(provider.direct?.('m')?.baseUrl).toBe(baseUrl + '/anthropic');
  const request = vi.spyOn(globalThis,'fetch').mockImplementation(async () => Response.json({}, {status:429}));
  const result = await app.inject({method:'POST',url:'/claude-providers/_codex_old/v1/messages',
    headers:{'x-api-key':deriveAgentSecret('claude-messages-bridge:_codex_old')},
    payload:{model:'m',messages:[{role:'user',content:'hello'}]}});
  expect(result.statusCode).toBe(429);
  expect(request).toHaveBeenCalledOnce();
  expect(String(request.mock.calls[0][0])).toBe(baseUrl + '/anthropic/v1/messages');
  for (const path of ['/v1','/anthropic']) expect(messagesUrl(baseUrl + path).href).toBe(baseUrl + '/anthropic/v1/messages');
  for (const url of [baseUrl + '/tenant/v1',baseUrl + ':8443/v1','https://xindu.xyz/v1'])
    expect(messagesUrl(url).href).toBe(url + '/messages');
});

it.each([
  ['https://api.deepseek.com','https://api.deepseek.com/anthropic'],
  ['https://api.deepseek.com/v1','https://api.deepseek.com'],
  ['https://xindu.xyz/v1','https://xindu.xyz'],
])('rejects duplicate credentials across known protocol endpoints %s and %s', async (baseUrl, alias) => {
  const add = {action:'save_key',baseUrl,name:'first',apiKey:crypto.randomUUID(),fields:{protocol:R,models:['m']}};
  expect((await write(add)).statusCode).toBe(200);
  const second = {...add,baseUrl:alias,name:'second',fields:{...add.fields,protocol:M}};
  expect((await write(second)).statusCode).toBe(409);
  expect(listUpstreams()).toHaveLength(1);
  const saved = await write({...second,apiKey:crypto.randomUUID()});
  expect(saved.statusCode).toBe(200);
  expect((await write({...second,id:saved.json().keyId})).statusCode).toBe(409);
  expect((await write({...second,baseUrl:alias+'/tenant'})).statusCode).toBe(200);
});

it.each([
  ['https://api.deepseek.com/anthropic','https://api.deepseek.com'],
  ['https://xindu.xyz','https://xindu.xyz/v1'],
  ['https://xindu.xyz/tenant','https://xindu.xyz/tenant'],
])('uses the same OpenAI base for probing, direct and bridged connections from %s', async (baseUrl, expected) => {
  const { codexEngineBaseUrl } = await import('../src/services/agents/codex/xai-responses.js');
  const { providerApiUrl } = await import('../src/services/agents/provider-probe.js');
  const fields = { protocol: M, models: ['m'], modelProtocols: JSON.stringify({ m: [C, R] }) };
  const saved = await write({action:'save_key',baseUrl,name:'shared',apiKey:crypto.randomUUID(),fields});
  const id = saved.json().keyId;
  expect(providerApiUrl(baseUrl, 'models')).toBe(expected + '/models');
  expect(codexEngineBaseUrl(id, apiSourceById(id)!.fields, 3210)).toBe(expected);
  expect(modelAccounts.route('provider:' + id, {model:'m',nativeMessages:true}).baseUrl).toBe(expected);
  const request = vi.spyOn(globalThis,'fetch').mockImplementation(async () => Response.json({}, {status:429}));
  await app.inject({method:'POST',url:'/claude-providers/_codex_'+id+'/v1/messages',
    headers:{'x-api-key':deriveAgentSecret('claude-messages-bridge:_codex_'+id)},
    payload:{model:'m',messages:[{role:'user',content:'hello'}]}});
  expect(request).toHaveBeenCalledOnce();
  expect(String(request.mock.calls[0][0])).toBe(expected + '/chat/completions');
});
it('reads a real Key via admin insights, filters by native session and denies ordinary users',async()=>{
  (await import("../src/services/agents/codex/subscription-usage.js")).initSubscriptionUsage(getDb());
  const {recordApiReceipt}=await import('../src/services/agents/gateway-receipts.js');
  const saved=await write({action:'save_key',name:'analytics',apiKey:'fixture-visible-only-on-write',baseUrl:upstream.baseUrl,fields:{protocol:'responses',models:['m']}});
  const id=saved.json().keyId,at=Date.now();
  expect(id).toBeTruthy();
  for(const session of ['n','n','other'])recordApiReceipt('provider:'+id,at,'/private',admin,'m',{input_tokens:10,total_tokens:14},session,undefined,undefined,
    {engine:'pi',native:session,stream:true,status:'success',duration:250,ttft:25,tools:2});
  const read=(actor:string,suffix='')=>app.inject({url:`/api/agent-management/upstreams/insights?key=${id}&session=n${suffix}`,headers:{cookie:'agentmanager_session='+createSession(actor)}});
  expect((await read(user)).statusCode).toBe(403);
  expect((await read(admin,'&limit=0')).statusCode).toBe(400);
  const result=await read(admin);
  expect(result.statusCode,result.body).toBe(200);
  expect(result.json()).toMatchObject({count:1,summary:{requests:1,total:14,p95:25,tools:2},rows:[{engine:'pi',session:'n',origin:'平台内'}]});
  expect(result.body).not.toMatch(/fixture-visible-only-on-write|\/private/);
});
it('limits personal insights to the authenticated actor without returning the administrator inventory',async()=>{
 (await import('../src/services/agents/codex/account-usage.js')).initAccountUsage();
 (await import('../src/services/agents/codex/subscription-usage.js')).initSubscriptionUsage(getDb());
 const {recordApiReceipt}=await import('../src/services/agents/gateway-receipts.js');
 for(const actor of [user,admin])recordApiReceipt('provider:fixture',Date.now(),'/private',actor,actor===user?'mine':'hidden',{total_tokens:1},actor);
 const get=(q:string)=>app.inject({url:'/api/agent-management/upstreams/insights?'+q,headers:{cookie:'agentmanager_session='+createSession(user)}});
 const result=await get('scope=mine&group=model');
 expect(result.statusCode,result.body).toBe(200);
 expect(result.json()).toMatchObject({summary:{requests:1},options:{model:['mine']},keys:[],points:[{groups:[{id:'mine',requests:1}]}]});
 const bundled=await get('scope=mine&breakdowns=1');
 expect(bundled.statusCode).toBe(200);
 expect(bundled.json().breakdowns.model.groups).toEqual(result.json().groups);
 expect(bundled.json().breakdowns.user).toBeUndefined();
 const ui=await get('scope=mine&breakdowns=1&interactive=1');
 expect(ui.statusCode).toBe(200);
 expect(ui.json().breakdowns.provider.groups[0].name).toContain('mine');
 expect(ui.body).not.toMatch(/hidden|private|fixture/);
 expect((await get('scope=platform&breakdowns=1&interactive=1')).statusCode).toBe(403);
 expect(bundled.body).not.toMatch(/hidden|private|fixture/);
 expect((await get('scope=platform&breakdowns=1')).statusCode).toBe(403);
 const unplaced=await get('scope=mine&group=model&interval=turn');
 expect(unplaced.json()).toMatchObject({summary:{requests:1},groups:[{name:'mine',requests:1}],points:[],unplaced:{requests:1},omittedRequests:1});
 expect(unplaced.body).not.toMatch(/hidden|private|fixture/);
 expect(result.body).not.toMatch(/hidden|private|fixture/);
 for(const q of ['scope=platform','scope=mine&user='+admin,'scope=mine&key=fixture'])expect((await get(q)).statusCode).toBe(403);
 expect((await get('scope=tab&agent=other')).statusCode).toBe(404);
 expect((await get('scope=tab&agent=other&timeline=1')).statusCode).toBe(404);
 expect((await get('scope=mine&timeline=1')).statusCode).toBe(400);
 const multi=(f:object)=>get('scope=mine&multi='+encodeURIComponent(JSON.stringify(f)));
 expect((await multi({model:['mine','hidden']})).json().summary.requests).toBe(1);
 expect((await multi({user:[admin]})).statusCode).toBe(400);
});

it('keeps Codex tool images visible on the text-required Responses route, including resumed history', async () => {
  const { codexEngineBaseUrl } = await import('../src/services/agents/codex/xai-responses.js');
  const model = 'gpt-6.3-astra';
  const baseUrl = 'https://xindu.xyz/v1';
  const saved = await write({ action:'save_key', baseUrl, name:'images', apiKey:crypto.randomUUID(),
    initialize:[], fields:{ protocol:R, models:[model] } });
  expect(saved.statusCode).toBe(200);
  const id = saved.json().keyId;
  const fields = apiSourceById(id)!.fields;
  const url = `/codex-providers/${id}/v1/responses`;
  const image = { type:'input_image', image_url:'data:image/png;base64,iVBORw0KGgo=', detail:'original' };
  const text = { type:'input_text', text:'already described' };
  const multiple = [{type:'input_text',text:'  '}, image, image];
  const input = [
    { type:'function_call', name:'view_image', call_id:'a', arguments:'{}' },
    { type:'function_call_output', call_id:'a', output:[image] },
    { role:'user', content:[image] },
    { type:'custom_tool_call_output', call_id:'b', output:[image, text] },
    { type:'function_call_output', call_id:'c', output:'done' },
    { type:'custom_tool_call_output', call_id:'d', output:multiple },
  ];
  const request = vi.spyOn(globalThis,'fetch').mockImplementation(async () => Response.json({id:'ok'}));
  const send = (payload:object, authorization = 'Bearer '+deriveAgentSecret('codex-responses-bridge:'+id)) =>
    app.inject({method:'POST', url, headers:{authorization}, payload});
  expect((await send({model,input},'Bearer invalid')).statusCode).toBe(401);
  expect((await send({model:'unlisted',input})).statusCode).toBe(403);
  expect(request).not.toHaveBeenCalled();
  expect((await send({model,input})).statusCode).toBe(200);
  expect(request).toHaveBeenCalledOnce();
  expect(String(request.mock.calls[0][0])).toBe(baseUrl+'/responses');
  const sent = JSON.parse(String(request.mock.calls[0][1]?.body));
  const label = {type:'input_text',text:'Image attached.'};
  expect(sent.input).toEqual([input[0],{...input[1],output:[label,image]},...input.slice(2,5),
    {...input[5],output:[label,...multiple]}]);
  expect(codexEngineBaseUrl(id,fields,3210)).toContain('/api/codex-providers/');
  for (const other of [baseUrl+'/tenant','https://xindu.xyz.example/v1'])
    expect(codexEngineBaseUrl(id,{...fields,baseUrl:other},3210)).toBe(other);
  expect(codexEngineBaseUrl(id,{...fields,models:['other']},3210)).toBe(baseUrl);
});
