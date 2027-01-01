import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import {openAgentSecret, readAgentManagement, sealAgentSecret, updateAgentManagement} from '../src/services/agents/management-store.js';
import {runtimeProviders} from '../src/services/agents/provider-interop.js';
import { codexManagement, ensureManagedProviderCatalog, ensureSharedEngine, readModelConfigsForProvider, removeManagedProviderStorage, renameCodexProvider } from '../src/services/agents/codex/management.js';
import { delimiter, join } from 'path';
import { tmpdir } from 'os';
import { authHook, createSession, createUser, hashApiKey } from '../src/auth.js';
import { agentRoutes } from '../src/routes/agent.js';
import { registerAgent } from '../src/services/agents/index.js';
import { capabilities, type AgentDefinition, type AgentManagementPort, type AgentProviderState } from '../src/services/agents/types.js';
import { createTestDatabase } from './helpers/database.js';
import * as cli from '../src/services/agents/management-cli.js';
import { commonManagement } from '../src/services/agents/management-common.js';
import { getDb } from '../src/db/index.js';

vi.mock('../src/services/agents/codex/native-engine.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/agents/codex/native-engine.js')>(),
  restartNativeCodexEngine: vi.fn(),
}));

const configFiles = (root: string) => [
  { path: join(root, 'config.toml'), format: 'TOML', description: 'test config' },
  { path: join(root, 'settings.json'), format: 'JSON', description: 'test settings' },
];

function management(root: string): AgentManagementPort {
  const base = commonManagement({
    descriptor: { id: 'management_fixture', label: 'Managed Fixture', sessionHost: 'managed',
      capabilities: capabilities(['history', 'runtime', 'input', 'stream']), presentation: { icon: 'agent', color: '#888' } },
    executable: '/bin/true', versionArgs: ['--version'], installCommand: '', updateCommand: 'true',
    configFiles: configFiles(root),
    authentication: async () => ({ status: 'authenticated', method: 'fixture', detail: 'fixture' }),
  });
  const state = async () => ({
    agent: { id: 'management_fixture', label: 'Managed Fixture', sessionHost: 'managed' as const,
      capabilities: capabilities(['history', 'runtime', 'input', 'stream']), presentation: { icon: 'agent', color: '#888' } },
    installation: { status: 'ready' as const, executable: '/bin/true', version: '1.0.0', latestVersion: null,
      updateAvailable: false, installCommand: '', updateCommand: '' },
    authentication: { status: 'authenticated' as const, method: 'fixture', detail: 'fixture' },
    defaults: [], providers: [], configFiles: configFiles(root).map(file => ({ ...file, exists: false, writable: true, purpose: file.description })),
    diagnostics: [], actions: [], providerManagement: { create: false, update: false, delete: false, actions: [], fields: [] },
    applySemantics: { settings: 'immediate' as const, providers: 'immediate' as const, detail: 'fixture' }, checkedAt: new Date().toISOString(),
  });
  const provider: AgentProviderState = {
    id: 'provider-a', name: 'Provider A', kind: 'responses', enabled: true, managed: true,
    status: 'ready', statusText: 'Engine running', authentication: { status: 'authenticated', method: 'fixture' },
    models: ['model-a'], defaultModel: 'model-a', socket: join(root, 'provider.sock'), pid: 42,
    launchCommand: 'codex app-server --listen unix://provider.sock', launchArgs: ['app-server', '--listen', `unix://${join(root, 'provider.sock')}`],
    fields: [],
  };
  return {
    inspect: state, update: state, action: state, createProvider: state, updateProvider: state,
    deleteProvider: state,
    inspectProvider: async providerId => providerId === provider.id ? provider : null,
    providerAction: async (_providerId, _action, report) => {
      report?.({ stage: 'spawn', message: 'Starting Engine', progress: 50 });
      return state();
    },
    readConfigFile: async file => ({ path: file.path, content: readFileSync(file.path, 'utf8'), exists: true, format: 'TOML' }),
    writeConfigFile: async file => {
      if (file.expectedContent !== undefined && file.expectedContent !== null) {
        const current = readFileSync(file.path, 'utf8');
        if (current !== file.expectedContent) throw Object.assign(Error('stale'), { statusCode: 409 });
      }
      writeFileSync(file.path, file.content);
      return { path: file.path, content: file.content, exists: true, format: 'TOML' };
    },
    inspect: base.inspect,
  };
}

let codexFixture: string;
beforeEach(() => {
  vi.clearAllMocks();
  codexFixture = mkdtempSync(join(tmpdir(), 'codex-model-catalog-fixture-'));
  const catalog = JSON.stringify({ models: [{
    base_instructions: 'Fixture Codex instructions',
    model_messages: { instructions_template: 'Fixture model template' },
  }] });
  writeFileSync(join(codexFixture, 'codex'), `#!/bin/sh
case "$*" in
  "--version") printf '%s\n' 'codex-cli 0.167.0' ;;
  "debug models --bundled") printf '%s\n' '${catalog}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  vi.stubEnv('PATH', [codexFixture, process.env.PATH].filter(Boolean).join(delimiter));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(codexFixture, { recursive: true, force: true });
});

describe('agent management routes', () => {
  let app: FastifyInstance, root: string, database: ReturnType<typeof createTestDatabase>, unregister: () => void;
  let admin: { cookie: string }, member: { cookie: string };
  beforeEach(async () => {
    database = createTestDatabase();
    vi.stubEnv('CODEX_HOME', database.dir);
    root = mkdtempSync(join(tmpdir(), 'agent-management-'));
    writeFileSync(join(root, 'config.toml'), 'model = "test"\n');
    writeFileSync(join(root, 'settings.json'), '{}\n');
    unregister = registerAgent({
      descriptor: { sessionHost: 'managed', id: 'management_fixture', label: 'Managed Fixture',
        capabilities: capabilities(['history', 'runtime', 'input', 'stream']), presentation: { icon: 'agent', color: '#888' } },
      history: { read: async () => ({ messages: [], has_more: false, reset: false, available: true, generation: null }) },
      runtime: { read: async () => ({ source: 'fixture', session_id: null, state: 'idle', last_activity_at: null,
        observed_at: new Date().toISOString(), reason: 'fixture' }) },
      input: { submit: async () => true },
      stream: { observe: () => Object.assign(() => {}, { respond: () => {} }) },
      management: management(root),
    } satisfies AgentDefinition);
    const adminUser = createUser({ username: 'management-admin', password: 'password1', role: 'admin' });
    const memberUser = createUser({ username: 'management-member', password: 'password2' });
    admin = { cookie: `agentmanager_session=${createSession(adminUser.id)}` };
    member = { cookie: `agentmanager_session=${createSession(memberUser.id)}` };
    app = Fastify({ logger: false });
    app.addHook('onRequest', authHook);
    await app.register(agentRoutes, { prefix: '/api' });
  });
  afterEach(async () => {
    await app?.close(); unregister?.(); database?.cleanup(); rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('shares concurrent version checks and bypasses the cached result when forced',async()=>{
    const marker=join(root,'seen');
    const script=`require('fs').appendFileSync(${JSON.stringify(marker)},'x');console.log('version 1.2.3')`;
    const inspect=(force=false)=>cli.probeCliVersion(process.execPath,['-e',script],force);
    const versions=await Promise.all([inspect(),inspect()]);
    expect(versions).toEqual([{ok:true,version:'1.2.3'},{ok:true,version:'1.2.3'}]);
    await inspect();
    expect(readFileSync(marker,'utf8')).toBe('x');
    await inspect(true);
    expect(readFileSync(marker,'utf8')).toBe('xx');
  });

  it('returns the bundled official model catalog without configured Provider models', async () => {
    expect((await app.inject({url:'/api/agent-management/model-catalog'})).statusCode).toBe(401);
    const response = await app.inject({ url: '/api/agent-management/model-catalog', headers: admin });
    expect(response.statusCode).toBe(200);
    const models = response.json().models as Array<{ vendor: string; model: string; providers: string[]; official_context_window?: number; api_pricing?: { currency: string } }>;
    expect(models.find(model => model.model === 'gpt-6.2-sol')).toMatchObject({
      vendor: 'OpenAI', updated_at:expect.stringMatching(/^2026-11-/), providers: [], official_context_window: 1_050_000, api_pricing: { currency: 'USD' },
    });
    expect(models.find(model => model.model === 'claude-haiku-5-5')).toMatchObject({
      vendor: 'Anthropic', providers: [], official_context_window: 1_000_000,
    });
    expect(models.find(model => model.model === 'deepseek-flash')).toMatchObject({
      vendor: 'DeepSeek', providers: [], api_pricing: { currency: 'CNY' },
    });
    expect(models.some(model => model.model === 'deepseek-v4.1-flash')).toBe(false);
  });

  it('shares a live catalog refresh between writers, keeps GET local and denies read-only refreshes',async()=>{
    const {initModelPricing,pricingSources}=await import('../src/services/agents/model-pricing.js');
    initModelPricing();
    const path='/api/agent-management/model-catalog';
    const refresh=(headers:typeof admin)=>app.inject({method:'POST',url:path+'/refresh',headers});
    const fetcher=vi.fn<typeof fetch>(async url=>{
      if(String(url)!==pricingSources.openai)return new Response(null,{status:503});
      await new Promise(resolve=>setTimeout(resolve,30));
      return new Response('### Standard pricing data\n| gpt-new-model | $1 | $3 | $0.1 |');
    });
    vi.stubGlobal('fetch',fetcher);
    try{
      expect((await app.inject({url:path,headers:member})).json().sources).toHaveLength(7);
      expect((await refresh(member)).statusCode).toBe(403);
      expect(fetcher).not.toHaveBeenCalled();
      const responses=await Promise.all([refresh(admin),refresh(admin)]);
      for(const response of responses){
        expect(response.statusCode).toBe(200);
        expect(response.json().sources).toContainEqual(expect.objectContaining({vendor:'OpenAI',error:null,stale:false}));
      }
      const catalog=await app.inject({url:path,headers:member});
      expect(catalog.json().models).toContainEqual(expect.objectContaining({model:'gpt-new-model',providers:[]}));
      expect(fetcher.mock.calls.filter(([url])=>url===pricingSources.openai)).toHaveLength(1);
    }finally{vi.unstubAllGlobals();}
  });

  it('allows members to inspect but not edit Agent files', async () => {
    expect((await app.inject({ url: '/api/agent-management', headers: member })).statusCode).toBe(200);
    const read = await app.inject({ method: 'POST', url: '/api/agent-management/management_fixture/config-file', headers: member,
      payload: { path: join(root, 'config.toml') } });
    expect(read.statusCode).toBe(200);
    expect(read.json().file.content).toContain('model');
    const write = await app.inject({ method: 'PUT', url: '/api/agent-management/management_fixture/config-file', headers: member,
      payload: { path: join(root, 'config.toml'), content: 'changed' } });
    expect(write.statusCode).toBe(403);
    expect(readFileSync(join(root, 'config.toml'), 'utf8')).toContain('model');
  });

  it('requires both selected key grants on actual Agent management routes', async () => {
    const adminId=(getDb().prepare("SELECT id FROM users WHERE username='management-admin'").get() as {id:string}).id;
    const key='amk_'+Buffer.alloc(32,7).toString('base64url');
    getDb().prepare('INSERT INTO api_keys(id,user_id,name,token_hash,grants,created_at,expires_at) VALUES(?,?,?,?,?,?,?)').run('test-key',adminId,'test',hashApiKey(key),JSON.stringify({settings:'write',agent_api:'read'}),new Date().toISOString(),new Date(Date.now()+3600000).toISOString());
    const headers={authorization:`Bearer ${key}`};
    expect((await app.inject({url:'/api/agent-management/management_fixture',headers})).statusCode).toBe(200);
    expect((await app.inject({method:'PUT',url:'/api/agent-management/upstreams',headers,payload:{action:'save_upstream',name:'sample',baseUrl:'https://gateway.invalid'}})).statusCode).toBe(403);
    getDb().prepare('UPDATE api_keys SET grants=? WHERE id=?').run(JSON.stringify({settings:'write',agent_api:'write'}),'test-key');
    expect((await app.inject({method:'PUT',url:'/api/agent-management/upstreams',headers,payload:{action:'save_upstream',name:'sample',baseUrl:'https://gateway.invalid'}})).statusCode).toBe(200);
  });

  it('reads and writes declared files and reports state', async () => {
    const read = await app.inject({ method: 'POST', url: '/api/agent-management/management_fixture/config-file', headers: admin,
      payload: { path: join(root, 'config.toml') } });
    expect(read.statusCode).toBe(200);
    const write = await app.inject({ method: 'PUT', url: '/api/agent-management/management_fixture/config-file', headers: admin,
      payload: { path: join(root, 'settings.json'), content: '{"a":1}\n', expectedContent: '{}\n' } });
    expect(write.statusCode).toBe(200);
    expect(readFileSync(join(root, 'settings.json'), 'utf8')).toBe('{"a":1}\n');
  });

  it('rejects stale writes and paths outside the Agent whitelist', async () => {
    const stale = await app.inject({ method: 'PUT', url: '/api/agent-management/management_fixture/config-file', headers: admin,
      payload: { path: join(root, 'settings.json'), content: '{}', expectedContent: 'old contents' } });
    expect(stale.statusCode).toBe(409);
    const outside = await app.inject({ method: 'POST', url: '/api/agent-management/management_fixture/config-file', headers: admin,
      payload: { path: join(root, '..', 'outside.toml') } });
    expect(outside.statusCode).toBe(400);
  });

  it('uses the declared ConfigFile purpose and sensitive flag', async () => {
    const state = (await app.inject({ url: '/api/agent-management/management_fixture', headers: admin })).json();
    expect(state.state.configFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: join(root, 'config.toml'), purpose: 'test config', writable: true }),
    ]));
  });

  it('returns one Provider state and streams Engine operation progress', async () => {
    const read = await app.inject({ url: '/api/agent-management/management_fixture/providers/provider-a', headers: member });
    expect(read.statusCode).toBe(200);
    expect(read.json().provider).toMatchObject({ id: 'provider-a', status: 'ready', pid: 42 });
    const denied = await app.inject({
      method: 'POST',
      url: '/api/agent-management/management_fixture/providers/provider-a/action-stream',
      headers: member,
      payload: { action: 'start' },
    });
    expect(denied.statusCode).toBe(403);

    const stream = await app.inject({
      method: 'POST',
      url: '/api/agent-management/management_fixture/providers/provider-a/action-stream',
      headers: admin,
      payload: { action: 'start' },
    });
    expect(stream.statusCode).toBe(200);
    const events = stream.body.trim().split('\n').map(line => JSON.parse(line));
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'progress', stage: 'spawn', progress: 50 }),
      expect.objectContaining({ type: 'complete', provider: expect.objectContaining({ id: 'provider-a' }) }),
    ]));
  });
});

describe('agent management secrets', () => {
  it('round-trips an API key with authenticated encryption', () => {
    const secret = 'sk-test-provider-key';
    const sealed = sealAgentSecret(secret, 'codex-provider:wz-gork1');
    expect(sealed).not.toContain(secret);
    expect(openAgentSecret(sealed, 'codex-provider:wz-gork1')).toBe(secret);
    expect(() => openAgentSecret(sealed, 'codex-provider:other')).toThrow();
  });
});

describe('codex provider deletion', () => {
  it('removes the encrypted secret, stored provider and managed directory together', async () => {
    const database = createTestDatabase();
    const home = join(database.dir, 'codex-agentmanager', 'delete-me');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, 'config.toml'), 'model = "test"\n');
    updateAgentManagement('codex', current => ({
      ...current,
      providers: [...current.providers, {
        id: 'delete-me', name: 'Delete Me', kind: 'responses', enabled: false,
        fields: { baseUrl: 'https://example.com/v1', codexHome: home, models: ['model-a'] },
      }],
    }));
    getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(
      'agent_management_codex_provider_secret:delete-me',
      sealAgentSecret('sk-delete-test', 'codex-provider:delete-me'),
    );
    try {
      const {initAccountUsage}=await import('../src/services/agents/codex/account-usage.js');
      initAccountUsage();
      const db=getDb();
      db.exec(`INSERT INTO codex_usage_csv_pending VALUES('provider:delete-me','2026-11-30',1);
        INSERT INTO codex_usage_records(account,event_id,seen_day) VALUES('provider:delete-me',zeroblob(32),'2026-11-30')`);
      await removeManagedProviderStorage('delete-me');
      expect(db.prepare('SELECT account FROM codex_usage_csv_pending').all()).toEqual([]);
      expect(db.prepare('SELECT account FROM codex_usage_records').pluck().get()).toBe('provider:delete-me');
      expect(readAgentManagement('codex').providers.some(provider => provider.id === 'delete-me')).toBe(false);
      expect(existsSync(home)).toBe(false);
      expect(getDb().prepare('SELECT 1 FROM settings WHERE key=?').get('agent_management_codex_provider_secret:delete-me')).toBeUndefined();
    } finally {
      database.cleanup();
    }
  });
});

describe('codex provider catalog migration', () => {
  it('prepares a shared Claude model catalog in the existing Codex runtime home', async () => {
    const database = createTestDatabase();
    vi.stubEnv('HOME', database.dir);
    try {
      updateAgentManagement('claude', current => ({ ...current, providers: [{
        id: 'fixture', name: 'Fixture', enabled: true, kind: 'anthropic',
        fields: { baseUrl: 'https://claude.example/v1', models: ['fixture-model'], contextWindow:'180000' },
      }] }));
      const provider = runtimeProviders('codex').find(item => item.id === '_claude_fixture')!;
      const home = join(database.dir, '.codex-agentmanager', provider.id);
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'config.toml'), 'model = "fixture-model"\n');
      await ensureManagedProviderCatalog(provider);
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toContain(`model_catalog_json = "${join(home, 'model-catalog.json')}"`);
      expect(await readModelConfigsForProvider(provider.id)).toMatchObject([{
        model:'fixture-model',contextWindow:180000,maxContextWindow:180000,effectiveContextWindowPercent:100,
      }]);
      await ensureManagedProviderCatalog({...provider,fields:{...provider.fields,contextWindow:'160000'}});
      expect(await readModelConfigsForProvider(provider.id)).toMatchObject([{
        model:'fixture-model',contextWindow:160000,maxContextWindow:160000,effectiveContextWindowPercent:100,
      }]);
      expect(existsSync(join(database.dir, `.codex-${provider.id}`))).toBe(false);
      const file = join(home, 'config.toml');
      const expected = readFileSync(file, 'utf8');
      expect(expected).toContain('shell_environment_policy.exclude = ["AGENTMANAGER_PROVIDER_API_KEY","AGENTMANAGER_CODEX_API_KEY"]');
      writeFileSync(file, expected.replace(/base_url = .*/, 'base_url = "http://127.0.0.1:1/stale"'));
      const current = {...provider,fields:{...provider.fields,contextWindow:'160000'}};
      expect(await ensureManagedProviderCatalog(current)).toBe(true);
      expect(readFileSync(file,'utf8')).toBe(expected);
      expect(await ensureManagedProviderCatalog(current)).toBe(false);
    } finally { database.cleanup(); }
  });

  it('waits for an idle legacy shared Engine before replacing its unconfigured catalog', async () => {
    const database = createTestDatabase();
    vi.stubEnv('HOME', database.dir);
    const id = '_claude_legacy';
    const home = join(database.dir, '.codex-agentmanager', id);
    const socket = join(database.dir, 'codex-providers', `${id}.sock`);
    const lifecycle = await import('../src/services/agents/codex/process-lifecycle.js');
    const usage = await import('../src/services/agents/codex/environment-usage.js');
    const native = await import('../src/services/agents/codex/native-engine.js');
    const alive = vi.spyOn(lifecycle, 'processAlive').mockImplementation(pid => pid === 99999999);
    const stop = vi.spyOn(lifecycle, 'terminateDetachedProcess').mockResolvedValue(undefined);
    const idle = vi.spyOn(usage, 'assertEnvironmentIdle').mockRejectedValueOnce(Error('busy'));
    const probe = vi.spyOn(native, 'probeCodexEngineSocket').mockResolvedValue('ready');
    try {
      updateAgentManagement('claude', current => ({ ...current, providers: [{
        id: 'legacy', name: 'Legacy', enabled: true, kind: 'anthropic',
        fields: { baseUrl: 'https://claude.example/v1', models: ['legacy-model'] },
      }] }));
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, 'config.toml'), 'model = "legacy-model"\n');
      // A partial upgrade can leave the catalog on disk without a config entry.
      writeFileSync(join(home, 'model-catalog.json'), JSON.stringify({ models: [{ slug: 'legacy-model' }] }));
      writeFileSync(join(codexFixture, 'ps'), `#!/bin/sh
printf '%s\\n' '99999999 codex app-server --listen unix://${socket} -c model_provider="${id}"'
`, { mode: 0o700 });
      await expect(ensureSharedEngine(id)).rejects.toThrow('busy');
      expect(stop).not.toHaveBeenCalled();
      await ensureSharedEngine(id);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(home, 'config.toml'), 'utf8')).toContain(`model_catalog_json = "${join(home, 'model-catalog.json')}"`);
    } finally {
      alive.mockRestore();
      stop.mockRestore();
      idle.mockRestore();
      probe.mockRestore();
      (await import('../src/services/agents/codex/provider-config.js')).clearManagedCodexRuntimeSocket(id);
      database.cleanup();
    }
  });

  it('fills fields required by the installed Codex while preserving model capabilities', async () => {
    const database = createTestDatabase();
    const home = join(database.dir, 'catalog-provider');
    mkdirSync(home, { recursive: true });
    const catalogPath = join(home, 'model-catalog.json');
    writeFileSync(catalogPath, JSON.stringify({
      models: [{
        slug: 'custom-model', display_name: 'Custom Model', context_window: 1_000_000,
        max_context_window: 1_000_000, effective_context_window_percent: 95,
        input_modalities: ['text', 'image'],
      }],
    }));
    try {
      const changed = await ensureManagedProviderCatalog({
        id: 'catalog-provider', name: 'Catalog Provider', kind: 'responses', enabled: false,
        fields: { baseUrl: 'https://example.com', codexHome: home, models: ['custom-model'] },
      });
      expect(changed).toBe(true);
      const model = JSON.parse(readFileSync(catalogPath, 'utf8')).models[0];
      expect(model).toMatchObject({
        context_window: 1_000_000,
        max_context_window: 1_000_000,
        effective_context_window_percent: 95,
        input_modalities: ['text', 'image'],
        truncation_policy: { mode: 'tokens', limit: 10_000 },
        support_verbosity: true,
        default_verbosity: 'low',
      });
      expect(typeof model.base_instructions).toBe('string');
      expect(typeof model.model_messages.instructions_template).toBe('string');
    } finally {
      database.cleanup();
    }
  });

  it('keeps a Provider’s web search mode when saving a new model list', async () => {
    const database = createTestDatabase();
    const home = join(database.dir, 'catalog-provider');
    const configFile = join(home, 'config.toml');
    mkdirSync(home, { recursive: true });
    writeFileSync(configFile, 'web_search = "disabled"\n');
    updateAgentManagement('codex', current => ({ ...current, providers: [{
      id: 'catalog-provider', name: 'Catalog Provider', kind: 'responses', enabled: false,
      fields: { baseUrl: 'https://example.com/v1', codexHome: home, models: ['model-a'] },
    }] }));
    try {
      const management = codexManagement({id:'codex',label:'Codex'} as any);
      await management.updateProvider('catalog-provider', {
        fields: { models: ['model-a', 'model-b'], availableModels: ['model-a', 'model-b'] },
      });
      expect(readFileSync(configFile, 'utf8').split('[model_providers.', 1)[0]).toContain('web_search = "disabled"');
      const catalog = JSON.parse(readFileSync(join(home, 'model-catalog.json'), 'utf8'));
      expect(catalog.models.map((model: {slug: string}) => model.slug)).toEqual(['model-a', 'model-b']);
    } finally {
      database.cleanup();
    }
  });
});

describe('Codex provider display names', () => {
 it('renames native and configured providers without changing their engine settings', () => {
  const db=createTestDatabase();
  try {
   updateAgentManagement('codex',current=>({...current,providers:[{id:'one',name:'Old',kind:'responses',enabled:true,fields:{baseUrl:'https://example.invalid',models:['m']}}]}));
   renameCodexProvider('native','  本机  ');renameCodexProvider('one','新名称');
   const state=readAgentManagement('codex');expect(state.defaults.nativeDisplayName).toBe('本机');expect(state.providers[0]).toMatchObject({id:'one',name:'新名称',fields:{models:['m']}});
   expect(()=>renameCodexProvider('one','  ')).toThrow();expect(()=>renameCodexProvider('missing','x')).toThrow();
  } finally { db.cleanup(); }
 });
});

describe('native Codex Provider connection editing', () => {
 it('probes a native API provider against its configured endpoint and key', async () => {
  const database=createTestDatabase();
  const home=join(database.dir,'native-probe');
  mkdirSync(home,{recursive:true});
  writeFileSync(join(home,'config.toml'),[
   'model_provider = "wanzhao"',
   'model = "gpt-current"',
   '',
   '[model_providers.wanzhao]',
   'name = "Wanzhao"',
   'base_url = "https://xindu.xyz/v1"',
   'env_key = "AGENTMANAGER_CODEX_API_KEY"',
   '',
  ].join('\n'));
  vi.stubEnv('CODEX_HOME',home);
  getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(
   'agent_management_codex_provider_secret:native',
   sealAgentSecret('sk-native-probe','codex-provider:native'),
  );
  const fetchMock=vi.fn().mockResolvedValue(new Response(JSON.stringify({data:[
   {id:'gpt-current',name:'GPT Current'},
   {id:'gpt-other',name:'GPT Other'},
  ]}),{status:200,headers:{'content-type':'application/json'}}));
  vi.stubGlobal('fetch',fetchMock);
  try{
   const management=codexManagement({id:'codex',label:'Codex'} as any);
   const models=await management.detectModels?.({providerId:'native'});
   expect(models?.map(model=>model.model)).toEqual(['gpt-current','gpt-other']);
   expect(fetchMock).toHaveBeenCalledWith('https://xindu.xyz/v1/models',expect.objectContaining({
    headers:expect.objectContaining({Authorization:'Bearer sk-native-probe'}),
   }));
  }finally{
   database.cleanup();
  }
 });
 it('rejects native model probing before API or account initialization', async () => {
  const database=createTestDatabase();
  const home=join(database.dir,'native-uninitialized');
  mkdirSync(home,{recursive:true});
  writeFileSync(join(home,'config.toml'),'model = "gpt-current"\n');
  vi.stubEnv('CODEX_HOME',home);
  try{
   const management=codexManagement({id:'codex',label:'Codex'} as any);
   await expect(management.detectModels?.({providerId:'native'})).rejects.toThrow('尚未初始化');
  }finally{
   database.cleanup();
  }
 });
 it('writes connection settings through the Provider form and keeps the key encrypted', async () => {
  const database=createTestDatabase();
  const home=join(database.dir,'native-codex');
  mkdirSync(home,{recursive:true});
  const catalog=join(home,'model-catalog.json');
  writeFileSync(join(home,'config.toml'),[
   'model_provider = "wanzhao"',
   'model = "model-a"',
   `model_catalog_json = ${JSON.stringify(catalog)}`,
   '',
   '[model_providers.wanzhao]',
   'name = "Wanzhao"',
   'base_url = "https://old.example/v1"',
   'wire_api = "responses"',
   '',
  ].join('\n'));
  writeFileSync(join(home,'auth.json'),'{"OPENAI_API_KEY":"fixture-account-credential"}\n',{mode:0o600});
  writeFileSync(catalog,JSON.stringify({models:[
   {slug:'model-a',display_name:'Old A',context_window:100000},
  ]}));
  const previous=process.env.CODEX_HOME;
  vi.stubEnv('CODEX_HOME',home);
  try{
   const management=codexManagement({id:'codex',label:'Codex'} as any);
   await expect(management.updateProvider('native',{fields:{models:['model-a']}})).rejects.toMatchObject({statusCode:409});
   await expect(management.updateModelConfigs!([{provider:'native',model:'model-a',contextWindow:50000}])).rejects.toMatchObject({statusCode:409});
   const state=await management.updateProvider('native',{
    apiKey:'sk-native-secret',
    fields:{baseUrl:'https://new.example/v1',models:['model-a','model-b'],defaultModel:'model-b'},
   });
   const config=readFileSync(join(home,'config.toml'),'utf8');
   expect(config).toContain('model = "model-b"');
   expect(config).toContain('base_url = "https://new.example/v1"');
   expect(config).toContain('env_key = "AGENTMANAGER_CODEX_API_KEY"');
   expect(config).not.toContain('sk-native-secret');
   expect(readFileSync(join(home,'auth.json'),'utf8')).toBe('{"OPENAI_API_KEY":"fixture-account-credential"}\n');
   expect(JSON.parse(readFileSync(catalog,'utf8')).models.map((model:{slug:string})=>model.slug)).toEqual(['model-a','model-b']);
   expect(JSON.parse(readFileSync(catalog,'utf8')).models[0]).toMatchObject({
    slug:'model-a',
    display_name:'Old A',
    context_window:100000,
    default_reasoning_level:'medium',
    supported_reasoning_levels:expect.arrayContaining([expect.objectContaining({effort:'high'})]),
   });
   expect(JSON.parse(readFileSync(catalog,'utf8')).models[1]).toMatchObject({
    slug:'model-b',
    default_reasoning_level:'medium',
    supported_reasoning_levels:expect.arrayContaining([expect.objectContaining({effort:'high'})]),
   });
   const stored=getDb().prepare('SELECT value FROM settings WHERE key=?')
    .get('agent_management_codex_provider_secret:native') as {value:string};
   expect(stored.value).not.toContain('sk-native-secret');
   expect(openAgentSecret(stored.value,'codex-provider:native')).toBe('sk-native-secret');
   expect(state.providers.find(provider=>provider.id==='native')).toMatchObject({
    defaultModel:'model-b',
    models:['model-a','model-b'],
    fields:expect.arrayContaining([
     expect.objectContaining({key:'baseUrl',value:'https://new.example/v1'}),
     expect.objectContaining({key:'envKey',value:'',configured:true}),
    ]),
   });
  }finally{
   if(previous===undefined)vi.unstubAllEnvs();else vi.stubEnv('CODEX_HOME',previous);
   database.cleanup();
  }
 });
 it('saves the native API multiplier without writing Codex files or restarting the Engine', async () => {
  const database=createTestDatabase(),configPath=join(database.dir,'config.toml');
  const config=[
   'model_provider = "gateway"',
   'model = "model-a"',
   '[model_providers.gateway]',
   'base_url = "https://fixture.example/v1"',
   'env_key = "FIXTURE_API_KEY"',
  ].join('\n');
  writeFileSync(configPath,config);
  vi.stubEnv('CODEX_HOME',database.dir);
  const restart=vi.spyOn(await import('../src/services/agents/codex/native-engine.js'),'restartNativeCodexEngine');
  try{
   const management=codexManagement({id:'codex',label:'Codex'} as any);
   const result=await management.updateProvider('native',{fields:{providerRateMultiplier:'0.5'}});
   expect(result.providers.find(provider=>provider.id==='native')?.fields).toContainEqual(expect.objectContaining({key:'providerRateMultiplier',value:'0.5'}));
   expect(readAgentManagement('codex').providers[0].fields).toMatchObject({baseUrl:'https://fixture.example/v1',models:['model-a'],providerRateMultiplier:'0.5'});
   expect(readFileSync(configPath,'utf8')).toBe(config);
   expect(restart).not.toHaveBeenCalled();

   writeFileSync(configPath,'model = "model-a"\n');
   writeFileSync(join(database.dir,'auth.json'),'{}');
   await expect(management.updateProvider('native',{fields:{providerRateMultiplier:'2'}})).rejects.toThrow('仅 API Provider');
   expect(readAgentManagement('codex').providers[0].fields.providerRateMultiplier).toBe('0.5');
  }finally{
   restart.mockRestore();
   vi.unstubAllEnvs();
   database.cleanup();
  }
 });
 it('updates only models from the model table without requiring a connection payload', async () => {
  const database=createTestDatabase();
  const home=join(database.dir,'native-models');
  mkdirSync(home,{recursive:true});
  const catalog=join(home,'model-catalog.json');
  writeFileSync(join(home,'config.toml'),[
   'model_provider = "wanzhao"',
   'model = "model-a"',
   `model_catalog_json = ${JSON.stringify(catalog)}`,
   '',
   '[model_providers.wanzhao]',
   'name = "Wanzhao"',
   'env_key = "FIXTURE_API_KEY"',
   'base_url = "https://existing.example/v1"',
   'wire_api = "responses"',
   '',
  ].join('\n'));
  writeFileSync(catalog,JSON.stringify({models:[
   {slug:'model-a',display_name:'Model A',context_window:100000},
   {slug:'model-b',display_name:'Model B',context_window:100000,input_modalities:['text','image']},
  ]}));
  vi.stubEnv('CODEX_HOME',home);
  vi.stubEnv('FIXTURE_API_KEY','fixture');
  try{
   const management=codexManagement({id:'codex',label:'Codex'} as any);
   const before=await management.inspectProvider?.('native');
   const state=await management.updateProvider('native',{
    name:'Native API',fields:{models:['model-a'],defaultModel:'model-a',availableModels:['model-a','model-b'],
     modelContextOverrides:JSON.stringify({'model-a':{context_window:320000}}),modelImageOverrides:JSON.stringify({'model-a':true})},
   });
   const config=readFileSync(join(home,'config.toml'),'utf8');
   expect(config).toContain('base_url = "https://existing.example/v1"');
   expect(config).toContain('model = "model-a"');
   expect(JSON.parse(readFileSync(catalog,'utf8')).models.map((model:{slug:string})=>model.slug)).toEqual(['model-a']);
   expect(JSON.parse(readFileSync(catalog,'utf8')).models[0]).toMatchObject({context_window:320000,max_context_window:320000,input_modalities:['text','image']});
   const models=(await management.readModelConfigs!()).filter(model=>model.provider==='native');
   expect(models.map(model=>model.model)).toEqual(['model-a','model-b']);
   expect(models[0]).toMatchObject({contextWindow:320000,supportsImages:true});
   expect(models[1]).toMatchObject({contextWindow:100000,supportsImages:true});
   const edited=await management.updateModelConfigs!([{provider:'native',model:'model-a',contextWindow:200000,supportsImages:false}]);
   const {modelAccounts}=await import('../src/services/agents/model-accounts.js');
   const {managedProviders}=await import('../src/services/agents/stdio/providers.js');
   const window=()=>managedProviders('freehand',modelAccounts).metadataFor('provider:native')('model-a').context_window;
   expect(window()).toBe(200000);
   expect(edited.filter(model=>model.provider==='native').map(model=>model.model)).toEqual(['model-a','model-b']);
   expect((await management.readModelConfigs!())[0]).toMatchObject({contextWindow:200000,supportsImages:false});
   await management.updateProvider('native',{fields:{models:['model-a'],availableModels:['model-a','model-b'],
     modelContextOverrides:JSON.stringify({'model-a':null}),modelCapabilities:JSON.stringify({'model-a':{context_window:1050000}})}});
   expect(window()).toBe(1050000);
   expect((await management.readModelConfigs!())[0].contextWindow).toBe(1050000);
   expect(state.providers.find(provider=>provider.id==='native')).toMatchObject({
    name:'Native API',
    status:before?.status,
    fields:expect.arrayContaining([
     expect.objectContaining({key:'baseUrl',value:'https://existing.example/v1'}),
     expect.objectContaining({key:'models',value:['model-a']}),
    ]),
   });
  }finally{
   database.cleanup();
  }
 });
});

describe('Codex hosted tools', () => {
  it.each([
    ['https://xindu.xyz/v1/', ['DeepSeek-V4.1-Flash', 'deepseek-v4-pro'], 'responses', true],
    ['https://xindu.xyz/v1', ['gpt-6.2-sol'], 'responses', false],
    ['https://xindu.xyz/v1', ['deepseek-v4-pro', 'gpt-6.2-sol'], 'responses', false],
    ['https://xindu.xyz/v1', ['deepseek-v4-pro'], 'chat_completions', false],
    ['https://xindu.xyz.example.org/v1', ['deepseek-v4-pro'], 'responses', false],
  ] as const)('scopes launch overrides to compatible models at %s %s %s', async (baseUrl, models, protocol, disable) => {
    const db = createTestDatabase();
    try {
      updateAgentManagement('codex', current => ({...current, providers: [{
        id:'compat', name:'Compat', kind:'responses', enabled:false,
        fields:{baseUrl, models:[...models], protocol, codexHome:join(db.dir,'compat')},
      }]}));
      const state = await codexManagement({id:'codex',label:'Codex'} as any).inspectProvider!('compat');
      expect(state?.launchArgs?.includes('web_search="disabled"')).toBe(disable);
      expect(state?.launchArgs?.includes('features.image_generation=false')).toBe(disable);
    } finally { db.cleanup(); }
  });
});
