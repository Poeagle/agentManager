import {apiAlias} from '../src/services/agents/api-keys.js';
import {migrateEngineKeys} from '../src/services/agents/api-upstreams.js';
import { config } from '../src/config.js';
import { runnerGateway } from '../src/services/agents/runner/gateway.js';
import {sessionEnvironmentRoutes} from '../src/routes/session-environments.js';
import { scheduledTaskRoutes } from '../src/routes/scheduled-tasks.js';
vi.mock('../src/services/agents/environment-store.js', async original => ({
  ...await original<typeof import('../src/services/agents/environment-store.js')>(),
  readManagedEnvironment: () => ({}),
}));
import { listenModelGateway } from './helpers/model-gateway.js';
import { readActivityCommand, redactText } from '../src/services/conversation-activity.js';
import { Rpc } from '../src/services/agents/stdio/rpc.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { mkdirSync, readFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { agentContext, getAgent } from '../src/services/agents/index.js';
import { captureTabConversationMemory, listTabConversationMemory } from '../src/services/tab-conversation-memory.js';
import { ensureSuperAgentWorkspace, tabFileDirectory, tabStoragePath } from '../src/services/tab-storage.js';
import { loadRecentPromptContext } from '../src/services/prompt-context.js';
import { agentDocsLaunch, withAgentDocsHandoff } from '../src/services/agent-docs.js';
import { agentDocsRoutes } from '../src/routes/agent-docs.js';
import { freehand, freehandCodec } from '../src/services/agents/freehand/driver.js';
import { pi } from '../src/services/agents/pi/driver.js';
import { deepSeek } from '../src/services/agents/deepseek/driver.js';
import { openCode } from '../src/services/agents/opencode/driver.js';
import { providerStream } from '../src/services/agents/stdio/stream.js';
import { agentRoutes } from '../src/routes/agent.js';
import { projectRoutes } from '../src/routes/projects.js';
import { sessionRoutes } from '../src/routes/sessions.js';
import { authHook, createSession, createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { detachManagedAgents } from '../src/services/agents/host.js';
import { sealAgentSecret, readAgentManagement, writeAgentManagement } from '../src/services/agents/management-store.js';
import type { AgentStreamSnapshot } from '../src/services/agents/events.js';
import { managedProviders } from '../src/services/agents/stdio/providers.js';
import { TurnUsage } from '../src/services/agents/stdio/usage.js';
import { openGateway, startupInstructions } from '../src/services/agents/stdio/provider.js';
import { modelAccounts } from '../src/services/agents/model-accounts.js';
import { Journal, homeFor } from '../src/services/agents/stdio/history.js';
import { createTestDatabase } from './helpers/database.js';
import * as manager from '../src/services/session-manager.js';

// The fake executables speak the wire protocol. No access to a local CLI or live models.
const program =
  '#!' +
  process.execPath +
  '\n' +
  readFileSync(new URL('./helpers/managed-engine.cjs', import.meta.url), 'utf8');

describe.each(['opencode', 'deepseek', 'pi', 'freehand'])('%s managed sessions', (agent) => {
  let db: ReturnType<typeof createTestDatabase>, app: FastifyInstance, user: string, cookie: string;
  const engine = getAgent(agent);
  const binding = 'api:' + agent + ':fixture';
  const other = agent === 'opencode' ? 'deepseek' : 'opencode';
  let origin: string;
  let write: { cookie: string };
  const path = '/api/agent-management/' + agent + '/providers';
  const data = {
    id: 'fixture',
    name: 'Fixture',
    kind: 'api',
    apiKey: 'test-key-only',
    fields: {
      protocol: 'responses',
      models: ['model1', 'model2'],
      defaultModel: 'model1',
      baseUrl: 'http://127.0.0.1:1/v1',
    },
  };
  // Historical route IDs exercise restore and access checks. New writes use the upstream API.
  function seedBinding(input:typeof data, target=agent){
    const {apiKey,...record}=input;
    const current=readAgentManagement(target);
    current.providers.push({...record,enabled:true});
    writeAgentManagement(target,current);
    getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('agent_management_'+target+'_provider_secret:'+input.id,sealAgentSecret(apiKey,target+'-provider:'+input.id));
  }
  const saveKey=(fields:Record<string,unknown>,headers=write,id='fixture',extra:object={})=>{
    migrateEngineKeys();
    const prior=readAgentManagement(agent).providers.find(p=>p.id===id)!;
    const models=fields.models as string[]??prior.fields.models as string[];
    const defaultModel=models.includes(String(prior.fields.defaultModel))?prior.fields.defaultModel:models[0];
    const {baseUrl,...patch}=fields;
    return app.inject({url:'/api/agent-management/upstreams',method:'PUT',headers,payload:{action:'save_key',id:apiAlias(agent,id),name:prior.name,baseUrl:baseUrl??prior.fields.baseUrl,...extra,
      fields:{models,defaultModel,protocol:prior.fields.protocol??'responses',...patch}}});
  };
  beforeEach(async () => {
    db = createTestDatabase();
    const binary = join(db.dir, 'agent.cjs');
    writeFileSync(binary, program, { mode: 0o700 });
    vi.stubEnv('AGENTMANAGER_OPENCODE_BIN', binary);
    vi.stubEnv('AGENTMANAGER_DSH_BIN', binary);
    vi.stubEnv('AGENTMANAGER_PI_BIN', binary);
    if (agent === 'freehand') {
      vi.stubEnv('FIXTURE_FREEHAND', binary);
      vi.spyOn(freehand, 'command').mockImplementation(() => process.env.FIXTURE_FREEHAND!);
      vi.spyOn(freehand, 'program').mockImplementation(({gateway,env}) => ({
        command: freehand.command!(), args: ['acp'], codec: freehandCodec(),
        env: {...env, FAKE_ACP_LOAD: JSON.stringify({model:gateway.model,baseURL:gateway.url,
          headers:gateway.headers,apiKey:gateway.token})},
      }));
    }
    user = createUser({ username: 'fixture', password: 'password1' }).id;
    cookie = 'agentmanager_session=' + createSession(user);
    getDb()
      .prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('test','Project',?,?)")
      .run(db.dir, user);
    writeAgentManagement('codex', {
      defaults: {},
      providers: [
        {
          name: 'Fixture',
          id: 'fixture',
          enabled: true,
          kind: 'responses',
          fields: {
            models: ['model1', 'model2'],
            baseUrl: 'http://127.0.0.1:1/v1',
            defaultModel: 'model1',
            protocol: 'responses',
          },
        },
      ],
    });
    getDb()
      .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
      .run(
        'agent_management_codex_provider_secret:fixture',
        sealAgentSecret(randomUUID(), 'codex-provider:fixture'),
      );
    app = Fastify();
    app.addHook('onRequest', authHook);
    await app.register(projectRoutes, { prefix: '/api' });
    await app.register(sessionEnvironmentRoutes,{prefix:'/api'});
  await app.register(sessionRoutes, { prefix: '/api' });
    await app.register(agentRoutes, { prefix: '/api' });
    await app.register(agentDocsRoutes, { prefix: '/api' });
    await app.register(scheduledTaskRoutes, {prefix: '/api'});
    origin = await listenModelGateway(app);
    write = {
      cookie:
        'agentmanager_session=' +
        createSession(createUser({ username: 'manager', password: 'password1', role: 'admin' }).id),
    };
    seedBinding(data);
  });
  afterEach(async () => {
    detachManagedAgents();
    await engine.stream.shutdown?.();
    await app?.close();
    vi.unstubAllEnvs();
    db.cleanup();
  });
  const create = (environment_id?: string, model = 'model2', project_path = db.dir) =>
    app.inject({
      url: '/api/sessions',
      method: 'POST',
      headers: { cookie },
      payload: {
        project_id: 'test',
        project_path,
        cli_type: agent,
        environment_id,
        mode: 'session',
        launch_preference: { model_id: model },
      },
    });
  const deny = () =>
    getDb()
      .prepare('INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES(?,?,0)')
      .run(binding, user);
  if (agent !== 'freehand') it('launches the configured executable ahead of the environment default', async () => {
    const scope = {projectId:'test',path:db.dir,environment:binding,userId:user};
    const pool = engine.launch.idlePool!;
    expect(await pool.warm(scope)).toBe(true);
    const binary = join(db.dir, 'configured agent');
    writeFileSync(binary, program, { mode: 0o700 });
    for (const name of ['OPENCODE', 'DSH', 'PI']) vi.stubEnv(`AGENTMANAGER_${name}_BIN`, join(db.dir, 'missing'));
    getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(`session_${agent}_command`, binary);
    expect(pool.claim(scope)).toBeUndefined();
    const result = await create(binding);
    expect(result.statusCode).toBeLessThan(300);
    const context = agentContext({...result.json().session,project_path:db.dir});
    expect((await engine.controls.read(context)).model).toBe('model2');
  });

  it('limits a bound input lookup to the selected account and rechecks access', async () => {
    const second = {...data, id:'second', name:'Second', apiKey:'second-fixture'};
    seedBinding(second);
    const {source} = managedProviders(agent, modelAccounts);
    const ids = (id?:string) => source.choices(user,id).map(item => item.id);
    expect(ids()).toEqual(expect.arrayContaining([binding, 'api:'+agent+':second']));
    expect(ids(binding)).toEqual([binding]);
    deny();
    expect(ids(binding)).toEqual([]);
    expect(ids('api:'+agent+':missing')).toEqual([]);
    expect(ids('api:'+agent+':second')).toEqual(['api:'+agent+':second']);
  });

  it('offers the same model efforts in project creation and collaboration', async () => {
    const model = 'gpt-6.3-astra';
    const fields = {...data.fields, defaultModel: model, models: [model, 'model2']};
    expect((await saveKey(fields)).statusCode).toBe(200);
    const catalog = (await app.inject({url: '/api/projects', headers: {cookie}})).json().agents;
    const route = 'provider:' + apiAlias(agent, 'fixture');
    const choices = catalog.find((a: {id:string}) => a.id === agent).launch_providers;
    const provider = choices.find((p: {id:string}) => p.id === route);
    expect(provider?.binding_aliases).toContain(binding);
    expect(choices.some((p: {id:string}) => p.id === binding)).toBe(false);
    const [option] = await engine.launch.modelOptions!(user, 'test', false, binding);
    expect(option.models[0].reasoning_efforts).toContain('medium');
    expect(provider.reasoning_efforts?.[model]).toEqual(option.models[0].reasoning_efforts);
    const query = new URLSearchParams({project_id:'test',agent_id:agent,environment_id:binding});
    const lookup = () => app.inject({url:'/api/sessions/launch-models?'+query, headers:{cookie}});
    expect((await lookup()).json().models).toEqual(option.models);
    query.set('environment_id',route);
    expect((await lookup()).json().models).toEqual(option.models);
    deny();
    expect((await lookup()).statusCode).toBe(404);
    query.set('environment_id',binding);
    expect((await lookup()).statusCode).toBe(404);
  });

  it('binds scheduled creation like project creation and rechecks access before every launch', async () => {
    expect((await create(binding)).statusCode).toBe(200);
    const url = '/api/scheduled-tasks';
    const payload = {project_id: 'test', name: 'Sample', prompt: 'verify', schedule_kind: 'daily',
      schedule_value: '09:00', timezone: 'UTC', target_type: 'new', new_mode: 'session', new_cli_type: agent, enabled: false};
    const save = (details: object) => app.inject({method: 'POST', url, headers: {cookie}, payload: {...payload, ...details}});
    expect((await save({})).statusCode).toBe(400);
    expect((await save({new_environment_id: binding, new_model_preference: {model:'unknown', effort:''}})).statusCode).toBe(400);
    const bound = await save({new_environment_id: binding});
    expect(bound.statusCode).toBe(200);
    const target = url+'/'+bound.json().task.id;
    const preference = {model: 'model2', effort: ''};
    const updated = await app.inject({method:'PATCH', url:target, headers:{cookie}, payload:{new_model_preference:preference}});
    expect(updated.json().task).toMatchObject({new_environment_id:binding, new_model_preference:preference});
    const run = async () => (await app.inject({method:'POST',url:target+'/run',headers:{cookie}})).json().run;
    const first = await run();
    expect(first.status, first.error).toBe('success');
    expect(getDb().prepare('SELECT agent_environment_id FROM sessions WHERE id=?').get(first.session_id)).toEqual({agent_environment_id:binding});
    deny();
    expect((await run()).status).toBe('failed');
    expect((await save({new_environment_id:binding})).statusCode).toBe(400);
  });

  it('delivers pasted images and files with the native prompt and restores attachments after release', async () => {
    const project = join(db.dir, 'project');
    mkdirSync(project);
    getDb().prepare("UPDATE projects SET path=? WHERE id='test'").run(project);
    const { session } = (await create(binding, 'model2', project)).json();
    const c = agentContext({ ...session, project_path: project });
    const dir = tabFileDirectory(session.id, 'attachments', true);
    const image = { kind: 'image', name: 'shot.png', path: join(dir, 'shot.png'), offset: 1 };
    const file = { kind: 'file', name: 'note.txt', path: join(dir, 'note.txt') };
    writeFileSync(image.path, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
    writeFileSync(file.path, 'fixture note');
    const send = (input: string, client_id: string, attachments: unknown[], headers = {cookie}) => app.inject({
      method: 'POST', url: '/api/sessions/' + session.id + '/input', headers,
      payload: { source: 'conversation', input, client_id, attachments },
    });
    expect((await send('', 'denied', [image], {cookie:''})).statusCode).toBe(401);
    expect((await send('', 'invalid', [{...image, path:join(db.dir, 'agent.cjs')}])).statusCode).toBe(400);
    const response = await send('看图', 'mixed', [image, file]);
    expect(response.statusCode, response.body).toBe(202);
    expect(engine.descriptor.capabilities.attachments).toBe(true);
    await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    expect((await send('看图', 'mixed', [image, file])).statusCode).toBe(202);
    expect((await send('看图', 'mixed', [file])).statusCode).toBe(409);
    expect((await send('', 'only', [image])).statusCode).toBe(202);
    await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    await engine.lifecycle.release(c);
    const { messages } = (await app.inject({url:'/api/sessions/'+session.id+'/conversation', headers:{cookie}})).json();
    expect(messages.map((m: any) => m.text)).toEqual(['看图', 'image and file received', '请查看附件。', 'image received']);
    expect(messages[0].attachments).toEqual([image, file]);
    expect(messages[2].attachments).toEqual([image]);
    expect(JSON.stringify(messages)).not.toContain('iVBOR');
    if (agent === 'pi' || agent === 'freehand') {
      expect((await send('partial', 'active', [])).statusCode).toBe(202);
      await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('running'));
      expect((await send('', 'steer-image', [image])).statusCode).toBe(202);
      await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
      const history = (await engine.history.read(c, {}))!.messages;
      expect(history.at(-1)?.text).toBe('image received');
      expect(history.at(-2)).toMatchObject({client_id:'steer-image', attachments:[image]});
    }
  });
  it('shows one account for shared engine aliases and retains the current route', async () => {
    getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(user);
    const {session} = (await create(binding)).json();
    for (const id of ['codex', 'opencode', 'deepseek', 'pi', 'freehand']) {
      if (id === agent) continue;
      const kind = id === 'codex' ? 'responses' : 'api';
      writeAgentManagement(id, {defaults:{},providers:[{
        id:'fixture', name:'Fixture', kind, enabled:true, fields:data.fields,
      }]});
      getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
        .run('agent_management_'+id+'_provider_secret:fixture', sealAgentSecret(data.apiKey,id+'-provider:fixture'));
    }
    const controls = async () => (await app.inject({url:'/api/sessions/'+session.id+'/controls',headers:{cookie}})).json();
    const current = await controls();
    expect(current.account_target).toEqual({current:binding,name:'127.0.0.1:1 · Fixture',environments:[]});
    expect(current.engine_targets).toHaveLength(5);
    for (const target of current.engine_targets)
      expect(target.environments.filter((e:any)=>e.name==='127.0.0.1:1 · Fixture'),target.id).toHaveLength(1);
    const listing = (await app.inject({url:'/api/agent-management/customer-keys',headers:write})).json();
    expect(listing.accounts.filter((a:any)=>a.name==='127.0.0.1:1 · Fixture')).toHaveLength(1);
    expect(listing.internal_keys.every((key:any)=>key.agents.length>0)).toBe(true);
    const tokens = new Set<string>();
    for (const id of ['opencode', 'deepseek', 'pi', 'freehand']) {
      const source = managedProviders(id,modelAccounts).source;
      const local = 'api:'+id+':fixture';
      const connection = await openGateway(source, {
        ...agentContext({id,agent_id:id,created_by_user_id:user,agent_environment_id:local}),nativeId:id,
      }, 'model1');
      try {
        tokens.add(connection.token);
        const active = (await app.inject({url:'/api/agent-management/customer-keys',headers:write})).json();
        expect(active.internal_keys).toHaveLength(1);
        expect(active.internal_keys[0]).toMatchObject({base_url:connection.url,account:listing.accounts[0].id});
        expect(source.account(user,local).environment).toBe(local);
      } finally { await connection.close(); }
    }
    expect(tokens.size).toBe(1);
    seedBinding({...data,id:'second',name:'Second',apiKey:'fixture-second'});
    expect((await controls()).account_target.environments.map((e:any)=>e.name)).toEqual(['127.0.0.1:1 · Second']);
  });
  it('switches the account in the same engine and keeps public history and permissions',async()=>{
    const headers={cookie};
    const {session}= (await create(binding)).json();
    const root='/api/sessions/'+session.id;
    const controls=async()=>(await app.inject({url:root+'/controls',headers})).json();
    const environment_id='api:'+agent+':second';
    seedBinding({...data,id:'second',name:'Second',apiKey:'fixture-second',fields:{...data.fields,models:['model2'],defaultModel:'model2'}});
    expect((await controls()).account_target).toMatchObject({current:binding,environments:[]});
    getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(user);
    const before=await controls();
    expect(before.account_target.environments).toContainEqual(expect.objectContaining({id:environment_id,name:'127.0.0.1:1 · Second'}));
    expect(before.engine_targets.some((item:any)=>item.id===agent)).toBe(false);
    const menu=await app.inject({url:root+'/environments',headers});
    expect(menu.json()).toMatchObject({history_mode:'full',preserve_settings:false,current:binding,environments:expect.arrayContaining([expect.objectContaining({id:environment_id,can_control:true})])});
    const account=root+'/environments/'+encodeURIComponent(environment_id);
    const readModels=()=>app.inject({url:account+'/models',headers});
    expect((await readModels()).json()).toMatchObject({state:'ready',models:[{model:'model2'}]});
    expect((await app.inject({url:account+'/preflight',method:'POST',headers,payload:{model:'model2'}})).json().ok).toBe(true);
    const change=()=>app.inject({url:root+'/environment',method:'POST',headers,payload:{
      expected_native_id:before.native_id,environment_id,model:'model2',effort:'',
    }});
    const url=root+'/engine-models?agent_id='+agent+'&environment_id='+environment_id;
    expect((await app.inject({url,headers})).json().models.map((m:any)=>m.model_id)).toEqual(['model2']);
    const transfer=(overrides={},prepare=false)=>app.inject({url:root+(prepare?'/engine/prepare':'/engine'),method:'POST',headers,payload:{
      expected_agent_id:agent,expected_native_id:before.native_id,agent_id:agent,environment_id,model_id:'model2',mode:'full',...overrides,
    }});
    expect((await transfer({environment_id:binding})).statusCode).toBe(403);
    expect((await transfer({model_id:'model1'})).statusCode).toBe(409);
    expect((await transfer({},true)).json()).toEqual({ready:true});
    expect((await controls()).native_id).toBe(before.native_id);
    getDb().prepare('INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES(?,?,0)').run(environment_id,user);
    expect((await app.inject({url,headers})).statusCode).toBe(403);
    expect((await readModels()).statusCode).toBe(403);
    expect((await change()).statusCode).toBe(403);
    expect((await transfer({},true)).statusCode).toBe(403);
    expect((await transfer()).statusCode).toBe(403);
    getDb().prepare('DELETE FROM agent_environment_user_access WHERE environment_id=? AND user_id=?').run(environment_id,user);
    const c=agentContext({...session,project_path:db.dir});
    await engine.input.submit(c,'source-question');
    await vi.waitFor(async()=>expect((await engine.runtime.read(c)).state).toBe('idle'));
    const result=await change();
    expect(result.statusCode,result.body).toBe(200);
    expect(result.json().session).toMatchObject({id:session.id,agent_id:agent,agent_environment_id:environment_id});
    expect((await transfer()).statusCode).toBe(409);
    expect(await controls()).toMatchObject({model:'model2',provider:'Second',account_target:{current:environment_id}});
    const fresh=agentContext({...result.json().session,project_path:db.dir});
    await engine.input.submit(fresh,'check-import');
    await vi.waitFor(async()=>expect((await engine.runtime.read(fresh)).state).toBe('idle'));
    expect((await app.inject({url:root+'/conversation',headers})).json().messages.at(-1).text).toBe('imported');
  });
  it('switches engines with a validated model and restores imported history exactly once', async () => {
    getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(user);
    const target = agent === 'pi' ? 'opencode' : agent === 'deepseek' ? 'pi' : 'deepseek';
    const next = getAgent(target);
    const environment_id = 'api:' + target + ':fixture';
    const headers = { cookie };
    const { session } = (await create(binding)).json();
    const root = '/api/sessions/' + session.id;
    const controls = async () => (await app.inject({ url: root + '/controls', headers })).json();
    expect((await controls()).engine_targets.map((a: any) => a.id)).toContain(target);
    seedBinding(data,target);
    try {
      const before = await controls();
      expect(before.engine_targets).toContainEqual(expect.objectContaining({ id: target, environments: expect.arrayContaining([{id: environment_id, name:'127.0.0.1:1 · Fixture'}]) }));
      const url = root + '/engine-models?agent_id=' + target + '&environment_id=' + environment_id;
      expect((await app.inject({url, headers})).json().models.map((m:any) => m.model_id)).toContain('model2');
      const c = agentContext({ ...session, project_path: db.dir });
      await engine.input.submit(c, 'source-question');
      await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
      const payload = { expected_agent_id: agent, expected_native_id: before.native_id, agent_id: target,
        environment_id, model_id:'model2', mode:'full' };
      const transfer = () => app.inject({ url:root+'/engine', method:'POST', headers, payload });
      getDb().prepare('INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES(?,?,0)').run(environment_id,user);
      expect((await app.inject({url, headers})).statusCode).toBe(403);
      expect((await transfer()).statusCode).toBe(403);
      getDb().prepare('DELETE FROM agent_environment_user_access WHERE environment_id=? AND user_id=?').run(environment_id,user);
      const switched = await transfer();
      expect(switched.statusCode, switched.body).toBe(200);
      expect((await transfer()).statusCode).toBe(409);
      expect(await controls()).toMatchObject({agent:{id:target}, model:'model2',engine_transfer:{mode:'full'}});
      const fresh = agentContext({ ...switched.json().session, project_path: db.dir });
      await next.lifecycle.release(fresh);
      for (const expected of ['imported','missing']) {
        await next.input.submit(fresh, 'check-import');
        await vi.waitFor(async () => expect((await next.runtime.read(fresh)).state).toBe('idle'));
        const page = (await app.inject({url:root+'/conversation', headers})).json();
        expect(page.messages.at(-1).text).toBe(expected);
        expect(page.messages.at(-2).text).toBe('check-import');
      }
    } finally { await next.stream.shutdown?.(); }
  });
  it('advertises usable sources and rejects missing, unavailable and revoked environments', async () => {
    const choices = async () =>
      (await app.inject({ url: '/api/projects', headers: { cookie } }))
        .json()
        .agents.find((a: any) => a.id === agent).launch_providers;
    expect(await choices()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: binding, name: '127.0.0.1:1 · Fixture', models: ['model1', 'model2'], defaultModel: 'model1' }),
    ]));
    expect(getAgent(other).environment!.choices!(user).some(p=>p.id.startsWith('provider:_key_'))).toBe(true);
    expect((await create()).statusCode).toBe(400);
    expect((await create('provider:missing')).statusCode).toBe(403);
    expect((await create('api:' + other + ':fixture')).statusCode).toBe(403);
    expect((await create(binding, 'unavailable')).statusCode).toBe(409);
    deny();
    expect((await choices()).map((p:any)=>p.id)).toEqual(['provider:fixture']);
    expect(getAgent(other).environment!.choices!(user).map(p=>p.id)).toEqual(['provider:fixture']);
    expect((await create(binding)).statusCode).toBe(403);
  });
  it('launches a project agent with a shared key and prevents deletion during use', async () => {
    const update = (payload:object) => app.inject({
      url:'/api/agent-management/upstreams', method:'PUT', headers:write, payload,
    });
    const saved = await update({
      action:'save_key', name:'Shared', baseUrl:data.fields.baseUrl, apiKey:randomUUID(),
      initialize:[agent], fields:{protocol:'responses', models:['model1','model2']},
    });
    expect(saved.statusCode).toBe(200);
    const {keyId,initialization} = saved.json();
    expect(initialization).toEqual([{agent,status:'prepared'}]);
    const response = await create('provider:'+keyId);
    expect(response.statusCode).toBeLessThan(300);
    const session = response.json().session;
    expect(session.agent_environment_id).toBe('provider:'+keyId);
    const context=agentContext({...session,project_path:db.dir});
    expect((await engine.controls.read(context)).model).toBe('model2');
    expect((await update({action:'delete_key',id:keyId})).statusCode).toBe(409);
  });
  it('rotates the shared key without changing the historical binding or other credentials', async () => {
    migrateEngineKeys();
    expect((await app.inject({url:path,method:'POST',headers:{cookie},payload:data})).statusCode).toBe(404);
    expect((await app.inject({url:path,method:'POST',headers:write,payload:data})).statusCode).toBe(404);
    expect((await saveKey({baseUrl:'https://other.invalid'})).statusCode).toBe(400);
    const own = managedProviders(agent, modelAccounts).source;
    expect(own.route(binding).key === data.apiKey).toBe(true);
    const saved=await saveKey({models:['model2'],defaultModel:'model2',availableModels:['model1','model2'],protocol:'chat_completions'},write,'fixture',{name:'Edited',apiKey:'rotated-fixture'});
    expect(saved.body).not.toContain('rotated-fixture');
    expect(own.route(binding).key === 'rotated-fixture').toBe(true);
    expect(own.route(binding).chat).toBe(true);
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(data.apiKey);
    expect(engine.environment!.choices!(user)[0]).toMatchObject({ id: binding, name: '127.0.0.1:1 · Edited', models: ['model2'] });
    expect(modelAccounts.choices(user)[0]).toMatchObject({ id: 'provider:fixture', name: '127.0.0.1:1 · Fixture', models: ['model1', 'model2'] });
    expect((await app.inject({url:'/api/agent-management/upstreams',method:'PUT',headers:write,payload:{action:'delete_key',id:apiAlias(agent,'fixture')}})).statusCode).toBe(200);
    expect(engine.environment!.choices!(user).map(p=>p.id)).toEqual(['provider:fixture']);
  });
  it('records shared provider requests once under the selected API key and project', async () => {
    (await import('../src/services/agents/codex/account-status.js')).initAccountStatus();
    const context = { ...agentContext({ id: 'perf-tab', agent_id: agent, created_by_user_id: user,
      agent_environment_id: 'provider:fixture', project_path: db.dir }), nativeId: 'perf-native' };
    const send = globalThis.fetch;
    const usage = new TurnUsage(undefined, 'perf-turn');
    const gateway = await openGateway(managedProviders(agent, modelAccounts).source, context, 'model1',
      () => usage, undefined, undefined, () => user);
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      'data: {"type":"response.created"}\n\ndata: {"type":"response.output_text.delta","delta":"do not log"}\n\n' +
      'data: ' + JSON.stringify({ type: 'response.completed', response: {
        id: 'shared-result', output: [{type:'function_call',call_id:'tool-1'}], usage: { input_tokens: 100, output_tokens: 10 },
      } }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } }));
    try {
      for (let i = 0; i < 2; i++) {
        const response = await send(gateway.url + '/responses', { method: 'POST',
          headers: { ...gateway.headers, Authorization: 'Bearer ' + gateway.token },
          body: JSON.stringify({ model: 'model1', stream: true }) });
        await response.text();
        expect(response.status).toBe(200);
      }
      expect(usage.last?.total_tokens).toBe(110);
      expect(getDb().prepare(`SELECT account, cwd, actor, requests, tokens->>'$.total_tokens' tokens
        FROM subscription_receipts WHERE identity='api'`).all()).toEqual([
        { account: 'provider:fixture', cwd: db.dir, actor: user, requests: 1, tokens: 110 },
      ]);
      const receipts = () => getDb().prepare(`SELECT identity,tokens,telemetry FROM subscription_receipts ORDER BY seq`)
        .all() as {identity:string;tokens:string;telemetry:string}[];
      expect(JSON.parse(receipts()[0].telemetry)).toMatchObject({engine:agent, origin:'平台内', requestId:expect.any(String), tab:'perf-tab', native:'perf-native',
        turn:'perf-turn', tools:1, status:'success', http:200, ttft:expect.any(Number), duration:expect.any(Number), stream:true});
      upstream.mockResolvedValueOnce(new Response('secret',{status:429}))
        .mockResolvedValueOnce(new Response('data: {"type":"response.output_text.delta","delta":"secret"}\n\n',
          {headers:{'content-type':'text/event-stream'}}))
        .mockRejectedValueOnce(Error('secret'));
      for (const status of [429,200,502]) {
        const response = await send(gateway.url + '/responses', { method:'POST',
          headers:{...gateway.headers, Authorization:'Bearer '+gateway.token},body:JSON.stringify({model:'model1',stream:true}) });
        await response.text();
        expect(response.status).toBe(status);
      }
      const rows = receipts();
      expect(rows).toHaveLength(4);
      expect(rows.slice(1).map(r=>[r.identity,r.tokens])).toEqual(Array(3).fill(['attempt','{}']));
      expect(rows.slice(1).map(r=>JSON.parse(r.telemetry))).toMatchObject([
        {status:'failed',http:429}, {status:'interrupted',http:200}, {status:'failed'},
      ]);
      expect(JSON.stringify(rows)).not.toMatch(/secret|do not log/);
    } finally {
      upstream.mockRestore();
      await gateway.close();
    }
  });
  it('meters only valid bounded HTTP failure receipts without exposing or replaying the error', async () => {
    (await import('../src/services/agents/codex/account-status.js')).initAccountStatus();
    const model = 'gpt-6.2-sol';
    expect((await saveKey({ models: [model] })).statusCode).toBe(200);
    const context = agentContext({ agent_id: agent, created_by_user_id: user, agent_environment_id: binding });
    const meter = new TurnUsage();
    const gateway = await openGateway(managedProviders(agent, modelAccounts).source, context, model, () => meter);
    const send = globalThis.fetch;
    const privateText = randomUUID();
    const usage = { input_tokens: 51, output_tokens: 0 };
    const upstream = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: { message: privateText }, response: { usage } },
        { status: 403, headers: { 'x-request-id': 'req_example123' } }))
      .mockResolvedValueOnce(Response.json({ usage: { input_tokens: 51 } },
        { status: 429, headers: { 'request-id': 'invalid ' + privateText } }))
      .mockResolvedValueOnce(Response.json({ usage, error: 'x'.repeat(65536) }, { status: 503 }));
    try {
      for (const status of [403, 429, 503]) {
        const response = await send(gateway.url + '/responses', { method: 'POST',
          headers: { ...gateway.headers, Authorization: 'Bearer ' + gateway.token }, body: JSON.stringify({ model, stream: true }) });
        expect(response.status).toBe(status);
        expect(await response.json()).toEqual({ error: { message: 'Provider HTTP ' + status } });
      }
      expect(upstream).toHaveBeenCalledTimes(3);
      const rows = getDb().prepare(`SELECT identity, tokens, telemetry FROM subscription_receipts WHERE model=? ORDER BY seq`).all(model) as { identity:string;tokens:string;telemetry:string }[];
      expect(JSON.stringify(rows)).not.toContain(privateText);
      expect(rows.map(row => ({ identity: row.identity, tokens: JSON.parse(row.tokens), ...JSON.parse(row.telemetry) }))).toMatchObject([
        { identity: 'api', status: 'failed', http: 403, tokens: { ...usage, cached_input_tokens: null }, upstreamRequestId: 'req_example123' },
        { identity: 'attempt', status: 'failed', http: 429, tokens: {} },
        { identity: 'attempt', status: 'failed', http: 503, tokens: {} },
      ]);
      expect(meter.progress('turn', null)).toMatchObject({ tokens: usage, requests: 3, complete: false });
    } finally {
      upstream.mockRestore();
      await gateway.close();
    }
  });
  it('records the same zero-hit xindu estimate on the reply and the shared API receipt', async () => {
    (await import('../src/services/agents/codex/account-status.js')).initAccountStatus();
    const model = 'claude-haiku-5-5';
    const saved = await app.inject({
      url: '/api/agent-management/upstreams', method: 'PUT', headers: write,
      payload: { action: 'save_key', name: 'Haiku', baseUrl: 'https://xindu.xyz/v1', apiKey: randomUUID(),
        initialize: [agent], fields: { protocol: 'responses', models: [model], providerRateMultiplier: '0.85' } },
    });
    expect(saved.statusCode).toBe(200);
    const account = 'provider:' + saved.json().keyId;
    const context = agentContext({ agent_id: agent, created_by_user_id: user, agent_environment_id: account });
    const send = globalThis.fetch;
    const meter = new TurnUsage();
    const gateway = await openGateway(managedProviders(agent, modelAccounts).source, context, model, () => meter);
    const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({
      id: 'haiku', usage: { input_tokens: 170437, output_tokens: 143 },
    }));
    try {
      const response = await send(gateway.url + '/responses', { method: 'POST',
        headers: { ...gateway.headers, Authorization: 'Bearer ' + gateway.token }, body: JSON.stringify({ model }) });
      await response.text();
      expect(response.status).toBe(200);
      const turn = meter.snapshot('turn', 'answer', null, new Date().toISOString())!;
      expect(turn.tokens?.cached_input_tokens).toBe(0);
      expect(turn.cost?.amount).toBeCloseTo(0.0727396, 10);
      const rows = getDb().prepare("SELECT tokens->>'$.cached_input_tokens' cached, estimate->>'$.amount' amount FROM subscription_receipts WHERE account=? AND identity='api'").all(account);
      expect(rows).toEqual([{ cached: 0, amount: turn.cost?.amount }]);
    } finally {
      upstream.mockRestore();
      await gateway.close();
    }
  });
  it('validates Provider rates and prices each gateway request at its own rate', async () => {
    (await import('../src/services/agents/codex/account-status.js')).initAccountStatus();
    const change=saveKey;
    const rate = (providerRateMultiplier: unknown) => change({ providerRateMultiplier });
    expect((await change({ providerRateMultiplier: '2' }, { cookie })).statusCode).toBe(403);
    for (const value of ['0', '1.1234567', -1, null])
      expect((await rate(value)).statusCode).toBe(400);
    const model = 'gpt-6.2-sol';
    const saved = await change({ models: [model], providerRateMultiplier: '0.09' });
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(data.apiKey);
    const managed = managedProviders(agent, modelAccounts);
    const multiplier = () => managed.metadataFor(binding)(model).api_pricing?.provider_multiplier;
    expect(multiplier()).toBe(0.09);
    const context = agentContext({ agent_id: agent, created_by_user_id: user, agent_environment_id: binding });
    const send = globalThis.fetch;
    const usage = new TurnUsage();
    const gateway = await openGateway(managed.source, context, model, () => usage);
    const tokens = { input_tokens: 100, input_tokens_details: { cached_tokens: 20 }, output_tokens: 10,
      output_tokens_details: { reasoning_tokens: 3 } };
    const upstream = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ usage: tokens }))
      .mockResolvedValueOnce(new Response('data: ' + JSON.stringify({ usage: tokens }) + '\n\n',
        { headers: { 'content-type': 'text/event-stream' } }));
    const request = async (stream: boolean) => {
      const result = await send(gateway.url + '/responses', { method: 'POST',
        headers: { ...gateway.headers, Authorization: 'Bearer ' + gateway.token }, body: JSON.stringify({ model, stream }) });
      await result.text();
      expect(result.status).toBe(200);
      return usage.snapshot('t', 'm', null, new Date().toISOString())!.cost!;
    };
    try {
      const first = await request(false);
      expect(first.amount).toBeCloseTo(0.000262 * 0.09, 10);
      expect((await rate('2')).statusCode).toBe(200);
      expect((await change({ defaultModel: model })).statusCode).toBe(200);
      expect(multiplier()).toBe(2);
      const total = await request(true);
      expect(total.tariffs).toMatchObject([0.09,2].map(multiplier=>({model,multiplier,
        rates:{input:2,cached:0.1,output:10},tokens:{input:80,cache:20,output:10,reasoning:3}})));
      expect(first.tariffs).toHaveLength(1);
      expect(total.amount).toBeCloseTo(0.000262 * 2.09, 10);
      const key = managed.source.choices(user,binding).find(p=>p.id===binding)!.api_key_id;
      const recorded = getDb().prepare(`SELECT count(*) n,sum(estimate->>'$.amount') cost,
        sum(tokens->>'$.total_tokens') tokens FROM subscription_receipts WHERE account=? AND identity='api'`)
        .get('provider:'+key) as {n:number;cost:number;tokens:number};
      expect(recorded).toMatchObject({n:2,tokens:220});
      expect(recorded.cost).toBeCloseTo(total.amount!,10);
      expect(total.breakdown!.cache).toBeCloseTo(first.breakdown!.cache * 2.09 / 0.09, 10);
      expect((await rate('')).statusCode).toBe(200);
      expect(multiplier()).toBeUndefined();
    } finally {
      upstream.mockRestore();
      await gateway.close();
    }
  });
  it('applies the latest successful gateway rate after a temporary manual change', async () => {
    const model = 'gpt-6.2-sol';
    seedBinding({...data,id:'auto',name:'Auto',fields:{...data.fields,baseUrl:'https://xindu.xyz/v1',models:[model],defaultModel:model}});
    migrateEngineKeys();
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({ billing_scope: 'token', resolved_rate_multiplier: 0.4, effective_rate_multiplier: 0.4 }));
    try {
      const read = () => managedProviders(agent, modelAccounts).metadataFor('api:' + agent + ':auto')(model);
      await engine.management.refreshProviderBilling!('auto');
      expect(read().api_pricing?.provider_multiplier).toBe(0.4);
      expect((await saveKey({providerRateMultiplier:'0.6'},write,'auto')).statusCode).toBe(200);
      expect(read().api_pricing?.provider_multiplier).toBe(0.6);
      await engine.management.refreshProviderBilling!('auto');
      expect(upstream).toHaveBeenCalledTimes(2);
      expect(read().api_pricing?.provider_multiplier).toBe(0.4);
      expect(read().provider_billing).toBeDefined();
    } finally {
      upstream.mockRestore();
    }
  });
  it('retains old links without allowing a new independent credential', async () => {
    writeAgentManagement(agent, {
      defaults: {},
      providers: [{ id: 'fixture', name: 'Old', kind: 'shared_api', enabled: true, fields: {} }],
    });
    const own = managedProviders(agent, modelAccounts).source;
    const option='linked:'+agent+':fixture';
    expect((await app.inject({url:path+'/fixture',method:'PUT',headers:write,payload:{kind:'api'}})).statusCode).toBe(409);
    expect(own.route(option).key===modelAccounts.route('provider:fixture').key).toBe(true);
    expect((await create(option)).statusCode).toBe(200);
  });
  if (agent === 'pi') it('refuses to launch without the per-call approval hook', async () => {
    const binary = join(db.dir, 'no-approval.cjs');
    writeFileSync(binary, program.replace("commands: [{ name: 'octo-approval' }]", 'commands: []'), { mode: 0o700 });
    vi.stubEnv('AGENTMANAGER_PI_BIN', binary);
    const context = agentContext({
      id: 'no-approval', agent_id: agent, created_by_user_id: user, agent_environment_id: binding, project_path: db.dir,
    });
    await expect(engine.launch.prepare(context, '')).rejects.toThrow('审批未就绪');
    expect(readdirSync(join(homeFor(agent, randomUUID()), '..'))).toEqual([]);
  });
  it('rejects a failed handshake before dispatch and cleans its isolated home', async () => {
    const missing = join(db.dir, 'missing-cli');
    vi.stubEnv('AGENTMANAGER_OPENCODE_BIN', missing);
    vi.stubEnv('AGENTMANAGER_DSH_BIN', missing);
    vi.stubEnv('AGENTMANAGER_PI_BIN', missing);
    vi.stubEnv('FIXTURE_FREEHAND', missing);
    const context = agentContext({
      id: 'no-engine',
      agent_id: agent,
      created_by_user_id: user,
      agent_environment_id: binding,
      project_path: db.dir,
    });
    await expect(engine.launch.prepare(context, 'never sent')).rejects.toMatchObject({
      submission: 'rejected',
    });
    const parent = join(homeFor(agent, randomUUID()), '..');
    expect(readdirSync(parent)).toEqual([]);
  });
  it('forwards stream headers and reports the connection before the first body byte', async () => {
    const c = agentContext({ agent_id: agent, created_by_user_id: user, agent_environment_id: binding });
    const source = managedProviders(agent, modelAccounts).source;
    const send = globalThis.fetch;
    const progress = vi.fn(), preview = vi.fn();
    const usage = new TurnUsage();
    const gateway = await openGateway({ ...source, route: id => ({ ...source.route(id), chat: false }) },
      c, 'model1', () => usage, () => ({ progress, preview, failed: vi.fn() }));
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(new ReadableStream<Uint8Array>({ start(controller) { body = controller; } }),
        { headers: { 'content-type': 'text/event-stream' } }));
    const request = send(gateway.url + '/responses', {
      method: 'POST', headers: { ...gateway.headers, Authorization: 'Bearer ' + gateway.token },
      body: JSON.stringify({ model: 'model1', stream: true, tools: [{ type: 'function', name: 'read' }], input: 'hello' }),
    });
    let headers = false;
    void request.then(() => { headers = true; }, () => {});
    try {
      await vi.waitFor(() => expect(headers).toBe(true), { timeout: 2000 });
      expect(progress.mock.calls.flat()).toEqual(['已连接模型服务，等待正文']);
      expect(preview).not.toHaveBeenCalled();
      body.enqueue(Buffer.from('data: {"type":"response.output_text.delta","delta":"首字"}\n\n'));
      await vi.waitFor(() => expect(preview).toHaveBeenCalledWith('首字'));
    } finally {
      body?.close();
      upstream.mockRestore();
      await request.then(res => res.text()).finally(() => gateway.close());
    }
  });
  it('sends compatible platform tool schemas while preserving fields, tool inputs and unrelated tools', async () => {
    const c = agentContext({ agent_id: agent, created_by_user_id: user, agent_environment_id: binding });
    const source = managedProviders(agent, modelAccounts).source;
    const send = globalThis.fetch;
    const received: any[] = [];
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      received.push(JSON.parse(String(init?.body)));
      return new Response('{}', { headers: { 'content-type': 'application/json' } });
    });
    const parameters = {
      type: 'object',
      properties: { action: { type: 'string', enum: ['whoami'] }, dependencies: { type: 'string' } },
      required: ['action'],
      additionalProperties: false,
    };
    const schema = { ...parameters, dependencies: { action: { oneOf: [{ required: ['action'] }] } } };
    const input = [{ role: 'user', content: 'dependencies' }];
    try {
      for (const chat of [true, false]) {
        const progress = vi.fn();
        const usage = new TurnUsage();
        const gateway = await openGateway(
          { ...source, route: (id) => ({ ...source.route(id), chat }) },
          c,
          'model1',
          () => usage,
          () => ({ progress, failed: vi.fn() }),
        );
        try {
          const tools = [agent !== 'opencode' ? 'mcp__agent_manager__agents' : 'agent_manager_agents', 'external'].map(name => {
            const spec = { name, parameters: schema };
            return chat ? { type: 'function', function: spec } : { type: 'function', ...spec };
          });
          const result = await send(gateway.url + (chat ? '/chat/completions' : '/responses'), {
            method: 'POST',
            headers: { ...gateway.headers, Authorization: 'Bearer ' + gateway.token },
            body: JSON.stringify({ model: 'model1', tools, input }),
          });
          expect(await result.text()).toBe('{}');
          expect(progress).not.toHaveBeenCalledWith('等待模型响应');
          const body = received.at(-1);
          expect(body.input).toEqual(input);
          expect(body.tools[1]).toEqual(tools[1]);
          expect((chat ? body.tools[0].function : body.tools[0]).parameters).toEqual(parameters);
        } finally {
          await gateway.close();
        }
      }
    } finally {
      upstream.mockRestore();
    }
  });
  if (agent === 'opencode') it('disables extra first-turn native title generation without disabling the main model', async () => {
    const program = await openCode.program({
      events: { text: vi.fn(), activity: vi.fn(), ask: vi.fn(), cancelQuestion: vi.fn(), error: vi.fn() },
      active: () => false,
      context: agentContext({ agent_id: agent }),
      env: { XDG_CONFIG_HOME: db.dir },
      home: db.dir,
      gateway: { headers:{'x-octo-runtime':'test'}, url: 'http://127.0.0.1:1/v1', model: 'model1', chat: false, token: 'fixture', close: async () => {} },
    });
    expect(JSON.parse(program.env.OPENCODE_CONFIG_CONTENT)).toMatchObject({
      model: 'octo/model1',
      agent: { title: { disable: true } },
      provider: { octo: { models: { model1: { attachment: true, modalities: { input: ['text','image'] } } } } },
    });
  });
  it('routes native Messages through the private runner and meters cache reads and writes once', async () => {
    const model = 'claude-haiku-5-5';
    const apiKey = randomUUID();
    const saved = await app.inject({
      url: '/api/agent-management/upstreams', method: 'PUT', headers: write,
      payload: { action: 'save_key', name: 'Shared', baseUrl: 'https://xindu.xyz/v1', apiKey,
        initialize: [agent], fields: { protocol: 'anthropic_messages', models: [model] } },
    });
    expect(saved.statusCode).toBe(200);
    const source = managedProviders(agent, modelAccounts).source;
    const session = agentContext({ id: 'tab', agent_id: agent, created_by_user_id: user,
      agent_environment_id: 'provider:' + saved.json().keyId });
    const previous = {port: config.port, host: config.host};
    (await import('../src/services/agents/model-pricing.js')).initModelPricing();
    (await import('../src/services/agents/codex/subscription-usage.js')).initSubscriptionUsage(getDb());
    const reports = vi.fn();
    const runner = await runnerGateway(reports);
    const turn = new TurnUsage();
    const driver = {opencode:openCode,deepseek:deepSeek,pi,freehand}[agent]!;
    const gateway = await openGateway(source, {...session,nativeId:'thread'}, model, () => turn,
      undefined, undefined, undefined, driver.nativeMessages);
    const body = {model, stream:true, max_tokens:64, system:'system', tools:[],
      messages:[{role:'user', content:[{type:'text', text:'test', cache_control:{type:'ephemeral'}}]}]};
    const wire = [
      {type:'message_start',message:{id:'msg_fixture',usage:{input_tokens:4,cache_read_input_tokens:4500,cache_creation_input_tokens:32,output_tokens:1}}},
      {type:'message_delta',usage:{output_tokens:12}},
      {type:'message_stop'}, {type:'message_stop'},
    ].map(event=>'data: '+JSON.stringify(event)+'\n\n').join('');
    const send = globalThis.fetch;
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(wire,{headers:{'content-type':'text/event-stream'}}));
    try {
      expect(gateway.messages).toBe(true);
      if (agent !== 'freehand') {
        const client = await driver.program({gateway,home:db.dir,context:agentContext({agent_id:agent}),
          env:{XDG_CONFIG_HOME:db.dir}} as Parameters<typeof driver.program>[0]);
        const config = agent === 'opencode' ? JSON.parse(client.env.OPENCODE_CONFIG_CONTENT).provider.octo
          : agent === 'pi' ? JSON.parse(readFileSync(join(db.dir,'.pi','agent','models.json'),'utf8')).providers.octo
          : JSON.parse(readFileSync(join(db.dir,'cordis.patch.yml'),'utf8'))
              .find((plugin:{id:string})=>plugin.id==='llm-pi-ai').config.providers.octo;
        if (agent === 'opencode') expect(config).toMatchObject({npm:'@ai-sdk/anthropic',options:{baseURL:gateway.url}});
        else expect(config).toMatchObject({api:'anthropic-messages',
          [agent === 'pi' ? 'baseUrl':'baseURL']:gateway.url.replace(/\/v1$/,'')});
      }
      const url = gateway.url + '/messages?beta=true';
      const headers = {...gateway.headers, 'x-api-key':gateway.token, 'content-type':'application/json'};
      expect((await send(url,{method:'POST',headers:{...headers,'x-api-key':'invalid'},body:'{}'})).status).toBe(401);
      expect((await send(url,{method:'POST',headers,body:JSON.stringify({...body,model:'other'})})).status).toBe(403);
      const result = await send(url,{method:'POST',headers,body:JSON.stringify(body)});
      expect(await result.text()).toBe(wire);
      expect(upstream).toHaveBeenCalledTimes(1);
      const [target,init] = upstream.mock.lastCall!;
      expect(String(target)).toBe('https://xindu.xyz/v1/messages');
      expect(new Headers(init?.headers).get('x-api-key')).toBe(apiKey);
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      expect(JSON.parse(String(init?.body))).toEqual(body);
      const traces = reports.mock.calls.map(([report])=>report.fields);
      expect(traces).toEqual([expect.objectContaining({agent,inputProtocol:'anthropic_messages',
        outputProtocol:'anthropic_messages',converted:false,cacheRead:4500,cacheWrite:32,inputTokens:4536,outputTokens:12})]);
      expect(JSON.stringify(traces)).not.toContain(apiKey);
      expect(JSON.stringify(traces)).not.toContain('system');
      expect(turn.last).toMatchObject({input_tokens:4536, cached_input_tokens:4500, output_tokens:12,total_tokens:4548});
    } finally {
      upstream.mockRestore();
      await gateway.close();
      await runner.close();
      Object.assign(config,previous);
    }
  });
  if (agent !== 'freehand') it('uses native Gemini with a runtime-bound key and the selected model only',async()=>{
    (await import("../src/services/agents/model-pricing.js")).initModelPricing();
    (await import("../src/services/agents/codex/subscription-usage.js")).initSubscriptionUsage(getDb());
    const model='gemini-test';
    const apiKey=randomUUID();
    const saved=await app.inject({method:'PUT',url:'/api/agent-management/upstreams',headers:write,
      payload:{action:'save_key',name:'Gem',baseUrl:'https://example.org/v1beta',apiKey,initialize:[agent],
        fields:{protocol:'responses',models:[model],modelProtocols:JSON.stringify({[model]:['gemini','responses']})}}});
    expect(saved.statusCode).toBe(200);
    const source=managedProviders(agent,modelAccounts).source;
    const session=agentContext({id:'tab',agent_id:agent,created_by_user_id:user,agent_environment_id:'provider:'+saved.json().keyId});
    const previous={port:config.port,host:config.host};
    const runner=await runnerGateway();
    const turn=new TurnUsage();
    const driver=agent==='pi'?pi:agent==='opencode'?openCode:deepSeek;
    const gateway=await openGateway(source,session,model,()=>turn,undefined,undefined,undefined,true,driver);
    const send=globalThis.fetch;
    const wire='data: '+JSON.stringify({responseId:'g1',candidates:[{finishReason:'STOP',content:{parts:[{text:'answer'}]}}],
      usageMetadata:{promptTokenCount:52,cachedContentTokenCount:40,candidatesTokenCount:8,totalTokenCount:60}})+'\n\n';
    const upstream=vi.spyOn(globalThis,'fetch').mockImplementation(async()=>new Response(wire,{headers:{'content-type':'text/event-stream'}}));
    try {
      expect(gateway.gemini).toBe(true);
      const program = await driver.program({gateway,home:db.dir,context:session,
        env:{XDG_CONFIG_HOME:db.dir}} as Parameters<typeof driver.program>[0]);
      const settings = agent === 'opencode' ? program.env.OPENCODE_CONFIG_CONTENT :
        readFileSync(join(db.dir,agent === 'pi' ? '.pi/agent/models.json' : 'cordis.patch.yml'),'utf8');
      expect(settings.includes(apiKey) || JSON.stringify(program).includes(apiKey)).toBe(false);
      expect(settings).toContain(agent === 'opencode' ? '@ai-sdk/google' : 'google-generative-ai');
      const body=JSON.stringify({contents:[{role:'user',parts:[{text:'hello'}]}]});
      const ask=(name:string,token=gateway.token)=>send(gateway.url+'/models/'+name+':streamGenerateContent?alt=sse',
        {method:'POST',headers:{...gateway.headers,'x-goog-api-key':token,'content-type':'application/json'},body});
      expect((await ask('other')).status).toBe(403);
      expect((await ask(model,'invalid')).status).toBe(401);
      expect(upstream).not.toHaveBeenCalled();
      expect(await (await ask(model)).text()).toBe(wire);
      expect(upstream).toHaveBeenCalledOnce();
      const [url,init]=upstream.mock.lastCall!;
      expect(String(url)).toBe('https://example.org/v1beta/models/gemini-test:streamGenerateContent?alt=sse');
      expect(String(init?.body)).toBe(body);
      expect(turn.last).toMatchObject({input_tokens:52,cached_input_tokens:40,output_tokens:8});
    } finally {
      upstream.mockRestore();
      await gateway.close();
      await runner.close();
      Object.assign(config,previous);
    }
  });
  it('stabilizes xindu Responses routing across missing and rotating SDK keys and reconnects', async () => {
    const model = 'claude-haiku-5-5';
    const saved = await app.inject({
      url: '/api/agent-management/upstreams', method: 'PUT', headers: write,
      payload: { action: 'save_key', name: 'Shared', baseUrl: 'https://xindu.xyz/v1', apiKey: randomUUID(),
        initialize: [agent], fields: { protocol: 'responses', models: [model, 'gpt-6.3-astra'] } },
    });
    expect(saved.statusCode).toBe(200);
    const source = managedProviders(agent, modelAccounts).source;
    const session = agentContext({ id: 'tab', agent_id: agent, created_by_user_id: user,
      agent_environment_id: 'provider:' + saved.json().keyId });
    const send = globalThis.fetch;
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
    async function request(nativeId: string, key?: string, selected = model) {
      const gateway = await openGateway(source, { ...session, nativeId }, selected);
      try {
        const result = await send(gateway.url + '/responses', {
          method: 'POST', headers: { ...gateway.headers, authorization: 'Bearer ' + gateway.token, 'session-id': 'untrusted' },
          body: JSON.stringify({ model: selected, prompt_cache_key: key, tools: [{ type: 'function', name: 'read' }] }),
        });
        await result.text();
        expect(result.status).toBe(200);
        const [url, init] = upstream.mock.lastCall!;
        expect(String(url)).toBe('https://xindu.xyz/v1/responses');
        const cache = JSON.parse(String(init?.body)).prompt_cache_key;
        expect(cache).toMatch(/^[a-f0-9]{64}$/);
        for (const name of ['session-id', 'session_id', 'conversation_id'])
          expect(new Headers(init?.headers).get(name)).toBe(cache);
        return cache;
      } finally {
        await gateway.close();
      }
    }
    try {
      const key = randomUUID();
      const cache = await request('thread');
      expect(await request('thread', key)).toBe(cache);
      expect(await request('thread', randomUUID())).toBe(cache);
      expect(await request('other', key)).not.toBe(cache);
      expect(await request('thread', key, 'gpt-6.3-astra')).not.toBe(cache);
    } finally {
      upstream.mockRestore();
    }
  });
  it('reuses the native Responses cache identity without forwarding arbitrary client headers', async () => {
    const model = 'gpt-6.3-astra';
    const c = agentContext({ agent_id: agent, created_by_user_id: user, agent_environment_id: binding });
    const source = managedProviders(agent, modelAccounts).source;
    const gateway = await openGateway({
      ...source,
      choices: (owner, id) => source.choices(owner, id).map(p => ({ ...p, models: [model] })),
    }, c, model);
    const send = globalThis.fetch;
    const received: Headers[] = [];
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      received.push(new Headers(init?.headers));
      return new Response('{}');
    });
    try {
      const key = randomUUID();
      for (const identity of [key, key, 'invalid key', undefined]) {
        await (await send(gateway.url + '/responses', {
          method: 'POST',
          headers: { ...gateway.headers, authorization: 'Bearer ' + gateway.token, 'session-id': 'untrusted' },
          body: JSON.stringify({ model, prompt_cache_key: identity, tools: [{ type: 'function', name: 'read' }] }),
        })).text();
      }
      for (const name of ['session-id', 'session_id'])
        expect(received.map(h => h.get(name))).toEqual([key, key, null, null]);
    } finally {
      upstream.mockRestore();
      await gateway.close();
    }
  });
  it('shares the platform port and isolates simultaneous sessions, cancellation and revocation', async () => {
    const source = managedProviders(agent, modelAccounts).source;
    const open = (id: string) => openGateway(source, {
      ...agentContext({id,agent_id:agent, created_by_user_id:user, agent_environment_id:binding}), nativeId:id,
    },'model1');
    const a = await open('first'), b = await open('second');
    const send = globalThis.fetch;
    const upstream = vi.spyOn(globalThis,'fetch').mockImplementation(async () => Response.json({ok:true}));
    const post = (g:typeof a, url=a.url, headers={}) => send(url+'/responses',{
      method:'POST', headers:{authorization:'Bearer '+g.token,...g.headers,...headers}, body:JSON.stringify({model:'model1'}),
    });
    try {
      expect(new URL(a.url).origin).toBe(origin);
      expect(a.url).toBe(b.url);
      expect(a.token===b.token).toBe(true);
      expect(a.headers).not.toEqual(b.headers);
      expect(redactText(a.headers['x-octo-runtime'])).toBe('[隐藏]');
      expect(redactText(a.token)).toBe('[隐藏]');
      expect((await post({...a,headers:{}})).status).toBe(401);
      expect((await post(a,a.url,{'x-forwarded-for':'203.0.113.1'})).status).toBe(403);
      expect(new URL(a.url).pathname).toBe('/api/v1');
      expect((await post({...a,token:a.token.slice(0,-1)+(a.token.endsWith('x')?'y':'x')})).status).toBe(401);
      await Promise.all([a,b].map(async g=>expect((await post(g)).status).toBe(200)));
      const ids=upstream.mock.calls.map(([,opts])=>new Headers(opts?.headers).get('session-id'));
      expect(ids[0]).toBeTruthy();
      expect(ids[0]).not.toBe(ids[1]);
      let started!:()=>void;
      const ready = new Promise<void>(resolve=>{started=resolve});
      upstream.mockImplementationOnce(async (_,opts)=>new Promise((_,reject)=>{
        opts!.signal!.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true});
        started();
      }));
      const pending=post(a).then(r=>r.ok,()=>false);
      await ready;
      await a.close();
      expect(await pending).toBe(false);
      expect((await post(a)).status).toBe(401);
      expect((await post(b)).status).toBe(200);
      expect(upstream).toHaveBeenCalledTimes(4);
      expect(JSON.stringify(upstream.mock.calls)).not.toContain('x-octo-runtime');
      const listing=await app.inject({url:'/api/agent-management/customer-keys',headers:write});
      const record=listing.json().internal_keys.find((k:any)=>k.agents.some((link:{agent_id:string})=>link.agent_id===agent));
      expect(record.base_url).toBe(b.url);
      expect(record).toMatchObject({requests:4,agents:[{agent_id:agent,model:'model1'}]});
      expect(listing.body.includes(a.token)).toBe(false);
      await b.close();
      const idle=await app.inject({url:'/api/agent-management/customer-keys',headers:write});
      expect(idle.json().internal_keys.some((k:any)=>k.id===record.id)).toBe(false);
      expect(idle.json().internal_usage).toContainEqual(expect.objectContaining({account:record.account,requests:4}));
    } finally {
      upstream.mockRestore();
      await Promise.all([a.close(),b.close()]);
    }
  });
  it('denies mismatched gateway credentials, routes, models and revoked bindings', async () => {
    const context = agentContext({
      agent_id: agent,
      created_by_user_id: user,
      agent_environment_id: binding,
    });
    const gateway = await openGateway(managedProviders(agent, modelAccounts).source, context, 'model1');
    const post = (model: string, token = gateway.token, path = '/responses') =>
      fetch(gateway.url + path, {
        method: 'POST',
        headers: { ...gateway.headers, Authorization: 'Bearer ' + token },
        body: JSON.stringify({ model }),
      });
    try {
      expect((await post('model1', 'invalid')).status).toBe(401);
      expect((await post('model2')).status).toBe(403);
      expect((await post('model1', gateway.token, '/other')).ok).toBe(false);
      deny();
      expect((await post('model1')).status).toBe(403);
    } finally {
      await gateway.close();
    }
    expect((await post('model1')).status).toBe(401);
  });
  it('restores idle, stopped and unfinished signals and usage without launching the CLI', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    // Simulate a server restart before populating the journal outside the stream.
    detachManagedAgents();
    await engine.lifecycle.release(c);
    const check = async (state: string) => expect((await engine.runtime.read(c)).state).toBe(state);
    await check('ready');
    const log = new Journal(homeFor(agent, c.nativeId!));
    const save = (phase?: 'commentary' | 'final' | 'error', text = 'reply', unit: string | null = 'USD') => {
      const id = randomUUID().replaceAll('-', '');
      log.save({ id, turn_id: id, role: phase ? 'assistant' : 'user', text, timestamp: new Date().toISOString(),
        phase, ...(phase === 'final' || phase === 'commentary' ? { statistics: {
          turn_id: id, message_id: id, sequence: 0, complete: true, requests: 1, tool_calls: 0, tool_rounds: 0,
          cost: unit ? { amount: 0.125, unit, basis: 'api', complete: true } : null,
          tokens: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 7, total_tokens: 107 },
        } } : {}) });
    };
    try {
      save();
      await check('interrupted');
      save('commentary');
      expect(log.receipt()).toBeUndefined();
      save('final');
      await check('idle');
      const legacy = new Database(join(log.home, 'public.sqlite'), { fileMustExist: true });
      try {
        legacy.exec("UPDATE usage SET body=json_remove(body,'$.costs')");
        expect((await engine.controls.read(c)).usage).toMatchObject({costs:[{amount:0.125,unit:'USD',complete:true}]});
        legacy.exec('DROP TABLE IF EXISTS usage');
      } finally { legacy.close(); }
      expect((await engine.controls.read(c)).usage?.total.total_tokens).toBe(107);
      save('error');
      await check('failed');
      save('error', '任务已停止');
      await check('interrupted');
      save('commentary');
      expect(log.receipt()?.total.total_tokens).toBe(107);
      save('final');
      await check('idle');
      const expected = { costs:[{amount:0.25,unit:'USD',basis:'api',complete:true}], total: { total_tokens: 214, cached_input_tokens: 100 }, last: { total_tokens: 107 } };
      expect((await engine.controls.read(c)).usage).toMatchObject(expected);
      expect((await engine.telemetry.read(c)).usage).toMatchObject(expected);
      const frames: unknown[] = [];
      engine.stream.observe(c, frame => { if (frame.type === 'usage') frames.push(frame); })();
      expect(frames).toMatchObject([{ native_id: c.nativeId, usage: expected }]);
      const url = `/api/sessions/${session.id}/controls`;
      expect((await app.inject({ url, headers: { cookie } })).json().usage).toMatchObject(expected);
      expect((await app.inject({ url })).statusCode).toBe(401);
      const outsider = createUser({username:'other-reader',password:'password2'}).id;
      const denied = await app.inject({url, headers:{cookie:'agentmanager_session='+createSession(outsider)}});
      expect(denied.statusCode).toBe(404);
      expect(denied.body).not.toContain('costs');
      save('final','unpriced',null);
      save('final','another currency','CNY');
      expect(log.receipt()?.costs).toEqual([
        {unit:'USD',basis:'api',amount:0.25,complete:false},
        {unit:'CNY',basis:'api',amount:0.125,complete:false},
      ]);
      await expect(engine.telemetry.read({ ...c, session: { ...c.session, created_by_user_id: 'someone-else' } })).rejects.toThrow();
    } finally {
      log.close();
    }
  });
  it('reads bound context counters for only the latest confirmed model request after release',async()=>{
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    const read = () => app.inject({url:'/api/sessions/'+session.id+'/context-breakdown',headers:{cookie}});
    const empty=await read();
    expect(empty.statusCode).toBe(200);
    expect(empty.json().context.categories).toEqual([]);
    expect(engine.descriptor.capabilities.contextBreakdown).toBe(true);
    const original = globalThis.fetch;
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
      String(url) === data.fields.baseUrl + '/responses'
        ? Promise.resolve(new Response('data: '+JSON.stringify({type:'response.completed',response:{usage:{input_tokens:120,output_tokens:5,total_tokens:125}}})+'\n\ndata: [DONE]\n\n', {headers:{'content-type':'text/event-stream'}}))
        : original(url, init));
    try {
      for(const input of ['1','在不在啊']){
        await engine.input.submit(c,input);
        await vi.waitFor(async()=>expect((await engine.runtime.read(c)).state).toBe('idle'));
      }
      const expectedWindow = ['pi','deepseek'].includes(agent) ? 128000 : 250000;
      await saveKey({
        modelCapabilities: JSON.stringify({model2:{context_window:1050000}}),
        modelContextOverrides: JSON.stringify({model2:{context_window:250000}}),
      });
      const {resourceMeter} = await import('../src/services/agent-resource-meter.js');
      expect((await resourceMeter(session)).context_window).toBe(expectedWindow);
      expect((await engine.controls.read(c)).usage?.window).toBe(expectedWindow);
      expect((await read()).json().context.usage.window).toBe(expectedWindow);
      const select = async (model:string) => engine.controls.apply(c,{model,effort:''});
      await select('model1');
      expect((await engine.controls.read(c)).usage?.window).toBe(['pi','deepseek'].includes(agent) ? 128000 : null);
      await select('model2');
      await engine.lifecycle.release(c);
      const response=await read();
      expect(response.statusCode).toBe(200);
      expect((await resourceMeter(session)).context_window).toBe(expectedWindow);
      expect(response.json().context).toMatchObject({source:'model_request',exact:false,usage:{window:expectedWindow,last:{total_tokens:125},total:{total_tokens:250}},
        categories:expect.arrayContaining([expect.objectContaining({id:'system',count:1}),expect.objectContaining({id:'user',count:1}),expect.objectContaining({id:'tools',count:2})])});
      expect(response.body).not.toMatch(/hide-me|native instructions|not a system instruction|在不在啊|test-key-only/);
      await expect(engine.telemetry.contextBreakdown!({...c,session:{...c.session,created_by_user_id:'different'}})).rejects.toThrow();
    } finally { upstream.mockRestore(); }
  });
  it('refreshes memory guidance and channel role on resume without resending the catalog or rewriting history', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    await engine.input.submit(c, 'resume-check');
    await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    await engine.lifecycle.release(c);
    const role = (name: string) => `<agents_channel_role>\n${name}\n</agents_channel_role>`;
    const catalog = '<agents_platform_skills>\nSkill catalog\n</agents_platform_skills>';
    const guidance = (rule: string) => `<agents_record_guidance>\n${rule}\n</agents_record_guidance>`;
    const startup = (rule: string, name: string) =>
      [catalog, `<agents_tab_identity>\n${guidance(rule)}\n</agents_tab_identity>`, role(name)].join('\n\n');
    const journal = new Journal(homeFor(agent, c.nativeId!));
    try {
      journal.saveStartup([{ id: 'startup:platform', role: 'user', timestamp: null, text: startup('旧记忆规则', 'old') }]);
    } finally { journal.close(); }
    await engine.launch.prepare({ ...c, platformSkillInstructions: startup('主动记录', 'current') }, '', true);
    const calls = vi.spyOn(Rpc.prototype, 'call');
    for (const text of ['next', 'again']) {
      await engine.input.submit(c, text);
      await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    }
    const prompts = calls.mock.calls.filter(([method]) => method === 'session/prompt' || method === 'prompt')
      .map(([, params]: any) => params.message ?? (params.prompt ?? params.contentBlocks)[0].text);
    expect(prompts).toEqual([[guidance('主动记录'), role('current'), 'next'].join('\n\n'), 'again']);
    const page = await engine.history.read(c, { includeContext: true });
    expect(page!.startup_context?.[0].text).toBe(startup('旧记忆规则', 'old'));
    expect(page!.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(['resume-check', 'next', 'again']);
  });
  it('restores only the first sanitized startup context outside the transcript', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    const url = '/api/sessions/' + session.id + '/conversation';
    const read = (suffix = '') => app.inject({ url: url + suffix, headers: { cookie } });
    const original = globalThis.fetch;
    const upstream = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
      String(url) === data.fields.baseUrl + '/responses'
        ? Promise.resolve(new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }))
        : original(url, init));
    try {
      for (const input of ['1', '在不在啊']) {
        await engine.input.submit(c, input);
        await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
      }
      await engine.lifecycle.release(c);
      const { messages, startup_context: records } = (await read('?include_context=true')).json();
      const visible = await engine.telemetry.contextBreakdown!(c);
      expect(visible).toMatchObject({source:'journal',partial:true,exact:false,usage:null});
      expect(visible.categories).toEqual(expect.arrayContaining([
        expect.objectContaining({id:'user',count:2}),expect.objectContaining({id:'assistant',count:2}),
      ]));
      expect(JSON.stringify(visible)).not.toMatch(/hide-me|在不在啊|first reply|second reply/);
      expect(records?.[0]).toMatchObject({ startup_kind: 'system', text: 'native instructions 1 token=[隐藏]' });
      expect(records.at(-1).text).toContain('<agents_tab_identity>');
      expect(JSON.stringify(records)).not.toMatch(/hide-me|not a system instruction|在不在啊|test-key-only/);
      expect(messages.map((m: any) => m.text)).toEqual(['1', 'first reply', '在不在啊', 'second reply']);
      expect((await read()).json()).not.toHaveProperty('startup_context');
      expect((await read('?include_context=true&after=' + messages[0].id)).json()).not.toHaveProperty('startup_context');
      expect((await app.inject({ url: url + '?include_context=true' })).statusCode).toBe(401);
    } finally { upstream.mockRestore(); }
  });
  if (agent === 'pi' || agent === 'freehand') {
    it('steers a running prompt over HTTP once, retaining the original turn and streamed text', async () => {
      const { session } = (await create(binding)).json();
      const c = agentContext({ ...session, project_path: db.dir });
      const send = (input: string, client_id = input) => app.inject({
        method: 'POST', url: '/api/sessions/' + session.id + '/input', headers: { cookie },
        payload: { source: 'conversation', input, client_id },
      });
      let frame: AgentStreamSnapshot | undefined;
      const detach = engine.stream.observe(c, f => { if (f.type === 'snapshot') frame = f; });
      try {
        expect((await send('partial')).statusCode).toBe(202);
        await vi.waitFor(() => expect(frame?.messages.at(-1)?.text).toBe('working'));
        const turn = frame!.turn_id;
        expect(turn).toBeTruthy();
        const denied = await app.inject({
          method: 'POST', url: '/api/sessions/' + session.id + '/input',
          payload: { source: 'conversation', input: 'blocked', client_id: 'forbidden' },
        });
        expect(denied.statusCode).toBe(401);
        const reply = await send('不能上网？', 'follow');
        expect(reply.statusCode, reply.body).toBe(202);
        expect(reply.json().status).toBe('submitted');
        await vi.waitFor(() => expect(frame?.busy).toBe(false));
        expect((await send('不能上网？', 'follow')).statusCode).toBe(202);
        const history = (await engine.history.read(c, {}))!.messages;
        expect(history.map(m => m.text)).toEqual(['partial', 'working', '不能上网？', 'received 不能上网？']);
        expect(history.map(m => m.id)).toEqual(frame!.messages.map(m => m.id));
        expect(history.every(m => m.turn_id === turn)).toBe(true);
        expect(history[1].phase).toBe('commentary');
        expect(history[2].client_id).toBe('follow');
        expect(history[3].phase).toBe('final');
      } finally { detach(); }
    });
    it('keeps the original stop target after steering and isolates rejected inputs', async () => {
      const { session } = (await create(binding)).json();
      const c = { ...agentContext({ ...session, project_path: db.dir }), actorUserId: user };
      await engine.input.submit(c, 'wait');
      let frame: AgentStreamSnapshot | undefined;
      const detach = engine.stream.observe(c, f => { if (f.type === 'snapshot') frame = f; });
      try {
        const turn = frame!.turn_id!;
        expect(await engine.input.submit({ ...c, actorUserId: 'other' }, 'other')).toBe(false);
        expect(await engine.input.submit(c, 'later', 'later', [], { afterCurrentTurn: true })).toBe(false);
        await expect(engine.input.submit(c, 'refuse', 'mid')).rejects.toMatchObject({ submission: 'rejected' });
        expect(await engine.input.submit(c, 'hold', 'mid')).toBe(true);
        expect(await engine.input.submit(c, 'hold', 'mid')).toBe(true);
        expect(frame!.turn_id).toBe(turn);
        expect(await engine.lifecycle.stopTurn(c, turn)).toBe(true);
        await vi.waitFor(() => expect(frame?.busy).toBe(false));
        expect((await engine.history.read(c, {}))!.messages.map(m => m.text)).toEqual(['wait', 'hold', '任务已停止']);
      } finally { detach(); }
    });
    it.each(['lost-steer', 'late'])('does not replay or falsely confirm a steering input on %s', async text => {
      const { session } = (await create(binding)).json();
      const c = agentContext({ ...session, project_path: db.dir });
      await engine.input.submit(c, 'wait');
      for (let i = 0; i < 2; i++)
        await expect(engine.input.submit(c, text, 'follow')).rejects.toMatchObject({ submission: 'unknown' });
      expect((await engine.history.read(c, {}))!.messages.some(m => m.text === text)).toBe(false);
      await engine.input.submit(c, 'resume-check');
      await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    });
  }
  if (!engine.input.supportsImmediate) it('stores a busy reply and resumes an idle assignment owner exactly once over the managed transport',async()=>{
    const {session:owner}=(await create(binding)).json();
    const {session:peer}=(await create(binding)).json();
    const current=agentContext({...owner,project_path:db.dir});
    const send=async(id:string,payload:object)=>{
      const auth=agentDocsLaunch(manager.getSession(id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
      const response=await app.inject({method:'POST',url:'/api/agent-docs/messages',headers:{authorization:'Bearer '+auth},payload});
      expect(response.statusCode,response.body).toBe(200);
      return response.json().result.results[0];
    };
    await engine.input.submit(current,'wait');
    const task=await send(owner.id,{request_id:'dispatch',target_tab_ids:[peer.id],intent:'task',text:'verify'});
    expect(task).toMatchObject({status:'submitted'});
    const reply_to=task.message_id;
    expect(await send(peer.id,{request_id:'status',intent:'progress',reply_to,text:'stored progress'}))
      .toMatchObject({status:'stored',wake_status:'not_attempted'});
    expect((await engine.runtime.read(current)).state).toBe('running');
    await engine.lifecycle.stopTurn(current);
    await vi.waitFor(async()=>expect((await engine.runtime.read(current)).state).not.toBe('running'));
    await engine.lifecycle.release(current);
    const result={request_id:'deliver',intent:'result',reply_to,text:'verified once'};
    const receipt=await send(peer.id,result);
    expect(receipt).toMatchObject({status:'submitted'});
    expect(await send(peer.id,result)).toEqual(receipt);
    await vi.waitFor(async()=>expect((await engine.runtime.read(current)).state).toBe('idle'));
    const messages=(await engine.history.read(current,{}))!.messages;
    expect(messages.filter(item=>item.text.includes('verified once'))).toHaveLength(1);
    expect(messages.some(item=>item.text.includes('stored progress'))).toBe(false);
  });
  it('retains the same active turn across a platform restart', async () => {
    const { serveRunner } = await import('../src/services/agents/runner/host.js');
    const { remoteAdapter } = await import('../src/services/agents/runner/client.js');
    const { RunnerTransport } = await import('../src/services/agents/runner/transport.js');
    const stop = await serveRunner(async () => {});
    const connect = () => new RunnerTransport(async () => { throw Error('unexpected second host'); });
    const first = connect(), second = connect(), third = connect();
    const before = remoteAdapter(engine, first);
    const after = remoteAdapter(engine, second);
    const next = remoteAdapter(engine, third);
    const c = agentContext({id:'restart',agent_id:agent,created_by_user_id:user,
      agent_environment_id:binding,project_path:db.dir});
    try {
      c.nativeId = (await before.launch.prepare(c,'')).nativeId!;
      let snapshot: AgentStreamSnapshot | undefined;
      const read = (f:AgentStreamSnapshot) => { if (f.type === 'snapshot') snapshot = f; };
      before.stream.observe(c,read);
      expect(await before.input.submit(c,'wait','one')).toBe(true);
      await vi.waitFor(()=>expect(snapshot?.busy).toBe(true));
      const turn = snapshot!.turn_id!;
      await before.stream.shutdown?.();
      await first.close();
      expect((await after.runtime.read(c)).state).toBe('running');
      snapshot = undefined;
      after.stream.observe(c,read);
      await vi.waitFor(()=>expect(snapshot?.turn_id).toBe(turn));
      expect(await after.lifecycle.stopTurn(c,turn)).toBe(true);
      await vi.waitFor(()=>expect(snapshot?.busy).toBe(false));
      expect(await after.input.submit(c,'approve','two')).toBe(true);
      await vi.waitFor(()=>expect(snapshot?.interactions).toHaveLength(1));
      const question = snapshot!.interactions[0].id;
      await second.close(); // abrupt disconnect without unsubscribing
      snapshot = undefined;
      const watch = next.stream.observe(c,read);
      await vi.waitFor(()=>expect(snapshot?.interactions[0]?.id).toBe(question));
      await watch.respond(question,{decision:'accept'});
      await vi.waitFor(()=>expect(snapshot?.messages.at(-1)?.text).toBe('approved'));
      await expect(watch.respond(question,{decision:'accept'})).rejects.toThrow();
      const rows = (await next.history.read(c,{}))!.messages;
      expect(rows.filter(m=>m.role==='user').map(m=>m.text)).toEqual(['wait','approve']);
      expect(rows.some(m=>m.text.includes('服务关闭'))).toBe(false);
      deny();
      await expect(next.input.submit(c,'revoked')).rejects.toThrow();
    } finally {
      await Promise.all([first.close(),second.close(),third.close()]);
      if (c.nativeId) await engine.lifecycle.release(c);
      await stop();
    }
  },20000);
  it('drains an active turn before server shutdown and respects the deadline', async () => {
    const {session} = (await create(binding)).json();
    const c = agentContext({...session, project_path:db.dir});
    await engine.input.submit(c,'wait');
    const deadline = new AbortController();
    let drained = false;
    const pending = engine.lifecycle.drainForShutdown!(deadline.signal).then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    await engine.lifecycle.stopTurn(c);
    await pending;
    expect(drained).toBe(true);
    expect(await engine.input.submit(c,'new')).toBe(false);
    await engine.stream.shutdown?.();
    await engine.input.submit(c,'wait');
    const timed = engine.lifecycle.drainForShutdown!(deadline.signal);
    deadline.abort();
    await timed;
    expect((await engine.runtime.read(c)).state).toBe('running');
  });
  it('distinguishes a local 502 from an upstream 502, then continues without replay', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    const upstream = vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(Object.assign(new TypeError('sensitive address'), { cause: { code: 'ECONNRESET' } }))
      .mockResolvedValueOnce(new Response('sensitive body', { status: 502 }))
      .mockResolvedValueOnce(new Response('{}'));
    const read = async () => (await engine.history.read(c, {}))!.messages;
    try {
      for (const [index, expected] of [/本机网关.*502.*连接重置.*未知/, /上游服务返回 HTTP 502/].entries()) {
        expect(await engine.input.submit(c, 'reject')).toBe(true);
        await vi.waitFor(async () => expect((await read()).filter(m => m.phase === 'error')).toHaveLength(index + 1));
        expect((await read()).at(-1)?.text).toMatch(expected);
        expect(upstream).toHaveBeenCalledTimes(index + 1);
      }
      await engine.lifecycle.release(c);
      expect(await engine.input.submit(c, '1')).toBe(true);
      await vi.waitFor(async () => expect((await read()).at(-1)?.text).toBe('first reply'));
      expect((await read()).filter(m => m.role === 'user').map(m => m.text)).toEqual(['reject', 'reject', '1']);
      expect(JSON.stringify(await read())).not.toContain('sensitive');
      expect(upstream).toHaveBeenCalledTimes(3);
    } finally { upstream.mockRestore(); }
  });
  it('distinguishes missing upstream routes, user stops and server shutdown without replay', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    const upstream = vi.spyOn(globalThis,'fetch').mockImplementation(async () => new Response('sensitive upstream', {status:404}));
    const read = async () => (await engine.history.read(c, {}))?.messages.at(-1);
    try {
      await engine.input.submit(c,'reject');
      await vi.waitFor(async () => expect((await read())?.text).toMatch(/HTTP 404.*Responses/));
      expect((await read())?.text).not.toContain('sensitive');
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally { upstream.mockRestore(); }
    await engine.input.submit(c,'wait');
    await engine.lifecycle.stopTurn(c);
    await vi.waitFor(async () => expect((await read())?.text).toBe('任务已停止'));
    await engine.input.submit(c,'wait');
    await engine.stream.shutdown?.();
    expect((await read())?.text).toContain('服务关闭');
    expect((await engine.runtime.read(c)).state).toBe('interrupted');
    await engine.input.submit(c,'resume-check');
    await vi.waitFor(async () => expect((await read())?.text).toBe('done'));
    expect((await engine.history.read(c,{}))?.messages.filter(m=>m.text==='wait')).toHaveLength(2);
  });
  it('reconciles repeated inputs and supports HTTP cursors in both directions', async () => {
    const { session } = (await create(binding)).json();
    const root = '/api/sessions/' + session.id;
    const context = agentContext({ ...session, project_path: db.dir });
    const read = (suffix = '') => app.inject({ url: root + '/conversation' + suffix, headers: { cookie } });
    for (const id of ['first', 'second']) {
      const post = await app.inject({
        url: root + '/input',
        method: 'POST',
        headers: { cookie },
        payload: { input: 'same', client_id: id, source: 'conversation' },
      });
      expect(post.statusCode).toBe(202);
      await vi.waitFor(async () => expect((await engine.runtime.read(context)).state).toBe('idle'));
    }
    const rows = (await read()).json().messages;
    expect(rows.map((m: any) => m.text)).toEqual(['same', 'done', 'same', 'done']);
    const page = await read('?after=' + rows[0].id);
    expect(page.statusCode).toBe(200);
    expect(page.json().messages).toEqual(rows.slice(1));
    expect((await read('?before=' + rows[2].id)).json().messages).toEqual(rows.slice(0, 2));
    expect(rows.map((m: any) => m.sequence)).toEqual([1, 2, 3, 4]);
    expect(rows.filter((m: any) => m.role === 'user').map((m: any) => m.client_id)).toEqual([
      'first',
      'second',
    ]);
    expect((await read('?after=not-a-cursor')).statusCode).toBe(400);
  });
  it('journals a new binding and accepted input in WAL and recovers it on release', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path:db.dir });
    await engine.input.submit(c,'model','same');
    await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    await engine.lifecycle.release(c);
    const file = new Database(join(homeFor(agent,c.nativeId!), 'public.sqlite'), {fileMustExist:true});
    try {
      expect(file.pragma('journal_mode', {simple:true})).toBe('wal');
      expect(file.prepare('SELECT COUNT(*) FROM messages WHERE accepted=1').pluck().get()).toBe(1);
    } finally { file.close(); }
    expect((await engine.history.read(c,{}))?.messages.map(m=>m.text)).toEqual(['model','model2']);
  });

  it('uses the engine icon and exposes safe shell commands through the live socket preview', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    await engine.input.submit(c, 'shell');
    await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    const frames: AgentStreamSnapshot[] = [];
    engine.stream.observe(c, frame => { if (frame.type === 'snapshot') frames.push(frame); })();
    const tool = frames[0].activities[0];
    expect.soft(session.agent.presentation.icon).toBe(agent);
    expect(tool.input_preview).toMatch(/^printf start/);
    expect(tool.command_preview?.cwd).toBe('/work');
    expect(readActivityCommand(tool.command_preview)).toMatch(/^printf start --token \[隐藏\] .* end$/);
    expect(JSON.stringify(frames)).not.toContain('hidden-input');
    await engine.lifecycle.release(c);
    expect(readActivityCommand(tool.command_preview)).toBeUndefined();
  });

  it('claims isolated blanks for creation, new and brief without another handshake or replay', async () => {
    const payload = { project_id: 'test', project_path: db.dir, cli_type: agent, environment_id: binding,
      launch_preference: { model_id: 'model2' } };
    const post = (url: string, extra = {}) => app.inject({ method: 'POST', url: '/api/sessions' + url,
      headers: { cookie }, payload: { ...payload, ...extra } });
    const calls = vi.spyOn(Rpc.prototype, 'call');
    try {
      const starts = () => calls.mock.calls.filter(([method]) => ['initialize', 'get_state'].includes(method)).length;
      expect((await post('/prepare')).json()).toMatchObject({ready:true,count:1});
      expect((await post('/prepare')).statusCode).toBe(200);
      expect(getDb().prepare('SELECT id FROM sessions').all()).toHaveLength(0);
      expect((await post('', {require_prepared:true,launch_preference:{model_id:'model1'}})).statusCode).toBe(409);
      const response = await post('', {require_prepared:true});
      expect(response.statusCode, response.json().error).toBe(200);
      const {session} = response.json();
      expect(starts()).toBe(1);
      expect((await post('', {require_prepared:true})).statusCode).toBe(409);
      for (const brief of [false, true]) {
        const c = agentContext({...manager.getSession(session.id)!, project_path:db.dir}, {actorUserId:user});
        await engine.input.submit(c, 'model');
        await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
        expect((await engine.history.read(c, {}))?.messages.at(-1)?.text).toBe('model2');
        await engine.lifecycle.warmFresh!(c, 'active');
        const homes = readdirSync(join(homeFor(agent,c.nativeId!), '..'));
        expect(homes).toHaveLength(2);
        const before = starts();
        const receipt = await manager.newSessionConversation(session.id, undefined, undefined, c.nativeId!, undefined, {brief});
        expect(receipt).toMatchObject({ok:true});
        const next = agentContext({...manager.getSession(session.id)!, project_path:db.dir});
        expect(next.nativeId).not.toBe(c.nativeId);
        expect(homes).toContain(next.nativeId);
        expect((await engine.history.read(next, {}))?.messages).toEqual([]);
        expect(starts()).toBeLessThanOrEqual(before + 1); // Only the next refill may start.
        expect((await manager.purgeSessionRecord(receipt.history_id!, {background:true})).ok).toBe(true);
        expect(existsSync(homeFor(agent,c.nativeId!))).toBe(false);
      }
    } finally { calls.mockRestore(); }
  });

  it('detaches an idle source before process exit but waits for it before deleting files', async () => {
    const {session} = (await create(binding)).json();
    const c = agentContext({...session,project_path:db.dir},{actorUserId:user});
    await engine.lifecycle.warmFresh!(c, 'active');
    let finish!:()=>void, stopping!:()=>void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    const stopped = new Promise<void>(resolve => { stopping = resolve; });
    const stop = Rpc.prototype.stop;
    const spy = vi.spyOn(Rpc.prototype, 'stop').mockImplementationOnce(async function(this:Rpc) {
      stopping();
      await gate;
      return stop.call(this);
    });
    const change = manager.newSessionConversation(session.id, undefined, undefined, c.nativeId!, undefined, {deferArchive:true});
    try {
      await stopped;
      const receipt = await Promise.race([change, new Promise<null>(resolve=>setTimeout(()=>resolve(null),1000))]);
      expect(receipt).toMatchObject({ok:true});
      const purge = manager.purgeSessionRecord(receipt!.history_id!, {background:true});
      await new Promise(resolve=>setImmediate(resolve));
      expect(existsSync(homeFor(agent,c.nativeId!))).toBe(true);
      finish();
      expect(await purge).toMatchObject({ok:true});
      expect(existsSync(homeFor(agent,c.nativeId!))).toBe(false);
    } finally { finish(); await change; spy.mockRestore(); }
  });

  it('prepares a long-idle automatic brief before the user returns, without starting another process on send', async () => {
    const {warmAutomaticSwitches} = await import('../src/services/agents/automatic-standbys.js');
    const fields = {...data.fields, modelCapabilities:JSON.stringify({model2:{context_window:1050000}}),
      modelContextOverrides:JSON.stringify({model2:{context_window:128000}})};
    expect((await saveKey(fields)).statusCode).toBe(200);
    getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(user);
    const {session} = (await create(binding)).json();
    const c = agentContext({...session, project_path:db.dir});
    // No live source or foreground hint survives a restart.
    await engine.stream.shutdown?.();
    const log = new Journal(homeFor(agent,c.nativeId!));
    const timestamp = new Date(Date.now()-189*60_000).toISOString();
    const id = randomUUID();
    try {
      log.save({id,role:'user',text:'111',turn_id:id,timestamp});
      log.save({id:randomUUID(),role:'assistant',phase:'final',text:'reply',turn_id:id,timestamp,
        statistics:{turn_id:id,sequence:0,requests:1,tool_calls:0,tool_rounds:0,complete:true,item_at:timestamp,
          tokens:{input_tokens:20854,output_tokens:195,total_tokens:21049}}},
        {input_tokens:20854,total_tokens:21049},'model2');
    } finally { log.close(); }
    const policy = (minutes:number) => getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
      .run('conversation_send_guard',JSON.stringify({enabled:true,rules:[{action:'brief',conditions:{operator:'and',
        conditions:[{type:'idle_minutes',value:minutes},{type:'context_percent',value:5}]}}]}));
    const signal = new AbortController().signal;
    const homes = () => readdirSync(join(homeFor(agent,c.nativeId!), '..'));
    const spy = vi.spyOn(Rpc.prototype,'call');
    const starts = () => spy.mock.calls.filter(([method])=>['initialize','get_state'].includes(method)).length;
    try {
      policy(240);
      await warmAutomaticSwitches(signal);
      expect(homes()).toEqual([c.nativeId]);
      policy(120);
      deny();
      await warmAutomaticSwitches(signal);
      expect(homes()).toEqual([c.nativeId]);
      getDb().prepare('DELETE FROM agent_environment_user_access WHERE environment_id=? AND user_id=?').run(binding,user);
      await warmAutomaticSwitches(signal);
      const ready = homes().find(home=>home!==c.nativeId);
      expect(ready).toBeDefined();
      expect(manager.getSession(session.id)?.native_session_id).toBe(c.nativeId);
      await warmAutomaticSwitches(signal);
      expect(starts()).toBe(1);
      const url = '/api/sessions/'+session.id;
      const post = (action:string,payload:Record<string,unknown>) =>
        app.inject({method:'POST',url:url+'/'+action,headers:{cookie},payload});
      const draft = {source:'conversation',input:'123221',client_id:randomUUID()};
      const blocked = await post('input',draft);
      expect(blocked.statusCode).toBe(409);
      expect(blocked.json().send_guard).toMatchObject({required_action:'brief',native_id:c.nativeId,can_new:true});
      const brief = await app.inject({url:url+'/conversation/brief?expected_native_id='+c.nativeId+'&draft_bytes=6',headers:{cookie}});
      expect(brief.json().prefix).toContain('111');
      expect(brief.json().prefix.endsWith('\n</agentmanager_brief_context>\n\n当前需求：\n')).toBe(true);
      const input = brief.json().prefix + draft.input;
      const switched = await post('new-conversation',{expected_native_id:c.nativeId,brief:true,brief_check_input:input});
      expect(switched.json()).toMatchObject({ok:true,send_guard:{native_id:ready,required_action:null}});
      const next = agentContext({...manager.getSession(session.id)!,project_path:db.dir});
      expect(next.nativeId).toBe(ready);
      expect((await engine.history.read(next,{}))?.messages).toEqual([]);
      const sent = await post('input',{...draft,input,expected_native_id:ready,guard_token:switched.json().send_guard.token});
      expect(sent.statusCode).toBe(202);
      await vi.waitFor(async()=>expect((await engine.runtime.read(next)).state).toBe('idle'));
      expect((await engine.history.read(next,{}))?.messages.filter(m=>m.role==='user').map(m=>m.text)).toEqual([input]);
    } finally { spy.mockRestore(); }
  });

  it('renews a visible blank past idle shutdown and releases it when interest stops', async () => {
    const {session} = (await create(binding)).json();
    const c = agentContext({...session,project_path:db.dir},{actorUserId:user});
    const homes = () => readdirSync(join(homeFor(agent,c.nativeId!), '..')).sort();
    const calls = vi.spyOn(Rpc.prototype,'call');
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    try {
      await engine.lifecycle.warmFresh!(c,'active');
      const initial = homes();
      expect(initial).toHaveLength(2);
      for (let i=0;i<4;i++) {
        await vi.advanceTimersByTimeAsync(100_000);
        await engine.lifecycle.warmFresh!(c,'active');
      }
      expect(homes()).toEqual(initial);
      expect(calls.mock.calls.filter(([method])=>['initialize','get_state'].includes(method))).toHaveLength(1);
      expect(engine.descriptor.freshInterestIntervalMs).toBe(100_000);
      await vi.advanceTimersByTimeAsync(150_001);
    } finally { vi.useRealTimers(); calls.mockRestore(); }
    await vi.waitFor(()=>expect(homes()).toEqual([c.nativeId]));
  });
  it('discards a disconnected standby without creating a hidden session', async () => {
    const payload = { project_id:'test', project_path:db.dir, cli_type:agent, environment_id:binding };
    const headers = {cookie};
    const pool = engine.launch.idlePool!;
    const scope = {projectId:'test',path:db.dir,environment:binding,userId:user};
    const spy = vi.spyOn(Rpc.prototype,'call');
    try {
      expect((await app.inject({method:'POST',url:'/api/sessions/prepare',headers,payload})).statusCode).toBe(200);
      await (spy.mock.instances[0] as Rpc).stop();
      expect(pool.claim(scope)).toBeUndefined();
      expect(await pool.warm(scope)).toBe(true);
      const reserved = pool.claim(scope);
      expect(reserved).toBeDefined();
      reserved!.release();
      await engine.stream.shutdown?.();
      expect(getDb().prepare('SELECT id FROM sessions').all()).toEqual([]);
      expect(readdirSync(join(homeFor(agent,randomUUID()),'..'))).toEqual([]);
    } finally { spy.mockRestore(); }
  });

  it('refuses reserved creation after the provider is revoked and releases unused storage', async () => {
    const payload = { project_id:'test', project_path:db.dir, cli_type:agent, environment_id:binding };
    const headers = {cookie};
    expect((await app.inject({method:'POST',url:'/api/sessions/prepare',headers,payload})).statusCode).toBe(200);
    deny();
    expect((await app.inject({method:'POST',url:'/api/sessions',headers,payload:{...payload,require_prepared:true}})).statusCode).toBe(403);
    await engine.stream.shutdown?.();
    expect(readdirSync(join(homeFor(agent,randomUUID()),'..'))).toEqual([]);
  });

  it.each(['progress', 'tool-failure'])('merges safe live tool details for %s across subscriptions', async mode => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    const frames: AgentStreamSnapshot[] = [];
    const watch = () => engine.stream.observe(c, frame => {
      if (frame.type === 'snapshot') frames.push(frame);
    });
    const stop = watch();
    try {
      await engine.input.submit(c, mode);
      await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
      const running = frames.flatMap(f => f.activities).find(a => a.status === 'running' && a.arguments_preview?.includes('list'));
      expect(running).toMatchObject({ tool_name: 'agent_manager_agents', label: 'agent_manager_agents' });
      const before = frames.length;
      watch()();
      expect(frames).toHaveLength(before + 1);
      expect(frames.at(-1)?.activities).toMatchObject([{
        id: 'one', tool_name: 'agent_manager_agents', started_at: running?.started_at,
        arguments_preview: running?.arguments_preview, status: mode === 'progress' ? 'completed' : 'failed',
        result_preview: mode === 'progress' ? 'Project agents' : 'Permission denied',
      }]);
      expect(JSON.stringify(frames)).not.toMatch(/hidden-input|hidden-data/);
      expect(JSON.stringify((await engine.history.read(c, {}))?.messages)).not.toContain('agent_manager_agents');
    } finally {
      stop();
    }
  });
  it('keeps both sides of a tool call and includes only the final reply in prompt context', async () => {
    const { session } = (await create(binding)).json();
    const current = { ...session, project_path: db.dir };
    const c = agentContext(current);
    await engine.input.submit(c, 'progress', 'progress-id');
    await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    const rows = (await engine.history.read(c, {}))!.messages;
    expect(rows.map((m) => [m.phase, m.text])).toEqual([
      [undefined, 'progress'],
      ['commentary', 'prelude'],
      ['final', 'done'],
    ]);
    expect(new Set(rows.map((m) => m.id)).size).toBe(3);
    expect(new Set(rows.map((m) => m.turn_id)).size).toBe(1);
    expect(await loadRecentPromptContext(current, 1)).toEqual([{ user: 'progress', assistant: 'done' }]);
  });
  it('accepts stop-and-wait for the just-finished turn but never another turn', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    const stop = (turn_id: string) =>
      app.inject({
        method: 'POST',
        headers: { cookie },
        url: '/api/sessions/' + session.id + '/conversation/stop',
        payload: { expected_native_id: c.nativeId, turn_id, wait_for_idle: true },
      });
    await engine.input.submit(c, 'first');
    await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    const turn = (await engine.history.read(c, {}))!.messages.at(-1)!.turn_id!;
    expect((await stop(turn)).statusCode).toBe(200);
    await engine.input.submit(c, 'second');
    await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    expect((await stop(turn)).statusCode).toBe(409);
  });
  it('publishes the same input modes in the session, controls and capability catalog', async () => {
    const { session } = (await create(binding)).json();
    const read = async (url: string) => (await app.inject({ url, headers: { cookie } })).json();
    const controls = await read('/api/sessions/' + session.id + '/controls');
    const catalog = await read('/api/agent/capabilities?view=agents');
    const descriptor = catalog.agents.find((item: { id: string }) => item.id === agent);
    expect(descriptor.capabilities).toMatchObject({
      immediateInput: agent === 'pi' || agent === 'freehand', followUpInput: false, cancelQueuedInput: false,
    });
    expect(session.agent.capabilities).toEqual(descriptor.capabilities);
    expect(controls.agent.capabilities).toEqual(descriptor.capabilities);
  });
  it('clears a confirmed launch preference in the composer', async () => {
    const { session } = (await create(binding)).json();
    const data = await app.inject({ url: '/api/sessions/' + session.id + '/controls', headers: { cookie } });
    expect(data.json()).toMatchObject({ loaded: true, model: 'model2', pending: null, pending_status: null });
  });
  it('supports historic user and assistant IDs on restore without resubmission', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    await engine.lifecycle.release(c);
    const legacy = new Database(join(homeFor(agent,c.nativeId!), 'public.sqlite'), {fileMustExist:true});
    try { legacy.pragma('user_version=0'); } finally { legacy.close(); }
    const log = new Journal(homeFor(agent, c.nativeId!));
    try {
      log.save({ id: 'user-old', role: 'user', text: 'previous', timestamp: null });
      log.accept('user-old');
      log.save({
        id: randomUUID(),
        role: 'assistant',
        phase: 'final',
        text: 'previous reply',
        timestamp: null,
      });
    } finally {
      log.close();
    }
    const rows = (await engine.history.read(c, {}))!.messages;
    expect(rows[0].client_id).toBe('old');
    expect(rows.every((m) => /^[a-f0-9]{32}$/.test(m.id))).toBe(true);
    expect((await engine.history.read(c, { after: rows[0].id }))!.messages).toEqual(rows.slice(1));
    expect(await engine.input.submit(c, 'previous', 'old')).toBe(true);
    expect((await engine.history.read(c, {}))!.messages).toHaveLength(2);
  });
  it('pages through long legacy histories in stable order across migration batches', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    await engine.lifecycle.release(c);
    // Seed the legacy schema in one transaction. The test covers migration
    // and ordering, without requiring 144 synchronous disk commits.
    const legacy = new Database(join(homeFor(agent, c.nativeId!), 'public.sqlite'), { fileMustExist: true });
    try {
      const insert = legacy.prepare('INSERT INTO messages(id,body) VALUES(?,?)');
      legacy.transaction(() => {
        legacy.pragma('user_version=0');
        for (let i = 0; i < 72; i++) {
          const userId = 'user-line-' + i;
          const replyId = randomUUID();
          insert.run(userId, JSON.stringify({ id: userId, role: 'user', text: 'same', timestamp: null }));
          insert.run(
            replyId,
            JSON.stringify({
              id: replyId,
              role: 'assistant',
              phase: 'final',
              text: 'answer ' + i,
              timestamp: null,
            }),
          );
        }
      })();
    } finally {
      legacy.close();
    }
    const read = async (before?: string) => (await engine.history.read(c, { limit: 60, before }))!;
    const end = await read(),
      middle = await read(end.messages[0].id),
      start = await read(middle.messages[0].id);
    expect([end.has_more, middle.has_more, start.has_more]).toEqual([true, true, false]);
    const all = [...start.messages, ...middle.messages, ...end.messages];
    expect(new Set(all.map((m) => m.id)).size).toBe(144);
    expect(all.every((m, i) => m.sequence === i + 1 && /^[a-f0-9]{32}$/.test(m.id))).toBe(true);
    expect((await engine.history.read(c, { after: middle.messages.at(-1)!.id }))!.messages).toEqual(
      end.messages,
    );
  });
  it('uses the configured engine window for the footer and keeps the official capacity separate', async () => {
    const model = 'gpt-6.2-sol';
    const fields = { ...data.fields, models: [model], defaultModel: model };
    expect((await saveKey(fields)).statusCode).toBe(200);
    const { session } = (await create(binding, model)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    detachManagedAgents();
    await engine.lifecycle.release(c);
    const log = new Journal(homeFor(agent, c.nativeId!));
    const id = randomUUID().replaceAll('-', '');
    try {
      log.save({ id, timestamp: new Date().toISOString(), role: 'assistant', text: 'reply', phase: 'final',
        statistics: { sequence: 0, turn_id: id, message_id: id, requests: 1, tool_calls: 0,
          tool_rounds: 0, complete: true, tokens: { input_tokens: 12000, output_tokens: 800, total_tokens: 12800 } },
      }, undefined, model);
    } finally { log.close(); }
    const controls = await engine.controls.read(c);
    const capacity = agent === 'opencode' || agent === 'freehand' ? 1050000 : 128000;
    expect(controls.models[0]).toMatchObject({ context_window: capacity, official_context_window: 1050000 });
    expect(controls.usage?.window).toBe(capacity);
    expect((await engine.telemetry.read(c)).usage?.window).toBe(capacity);
    if (agent === 'pi' || agent === 'deepseek') expect(controls.models[0].max_output_tokens).toBe(agent === 'pi' ? 16384 : 8192);
  });
  it('shows the model catalog and respects provider-specific limits in controls', async () => {
    const model = 'gpt-6.2-sol';
    const fields = {
      ...data.fields,
      models: ['model1', model],
      modelCapabilities: JSON.stringify({ [model]: { context_window: 65000, input_modalities: ['text'] } }),
    };
    expect((await saveKey(fields)).statusCode).toBe(200);
    const { session } = (await create(binding, model)).json();
    const response = await app.inject({ url: '/api/sessions/' + session.id + '/controls', headers: write });
    expect(response.statusCode).toBe(200);
    const [unknown, known] = response.json().models;
    expect(known).toMatchObject({
      model, release_date: '2026-11-17', input_modalities: ['text'],
      api_pricing: { currency: 'USD', reference_only: true },
      context_window: 65000, official_context_window: 1050000,
    });
    expect(known.description).not.toContain('从下一轮');
    expect(unknown.api_pricing).toBeUndefined();
    expect(unknown.official_context_window).toBeUndefined();
    expect(unknown.context_window).toBe(agent === 'opencode' || agent === 'freehand' ? undefined : 128000);
    expect(unknown.input_modalities).toBeUndefined();
    const context = agentContext({ ...session, project_path: db.dir });
    const image = {kind:'image' as const, name:'shot.png', path:join(db.dir, 'missing.png')};
    await expect(engine.input.submit(context, 'look', 'text-only', [image]))
      .rejects.toMatchObject({submission:'rejected', message:expect.stringContaining('当前模型不支持图片')});
    expect((await engine.history.read(context, {}))!.messages).toEqual([]);
  });
  it('dispatches an effort-only first task on the provider default without a model lookup by the caller', async () => {
    const model = 'gpt-6.3-astra';
    const fields = { ...data.fields, defaultModel: model, models: [model, 'model2'] };
    expect((await saveKey(fields)).statusCode).toBe(200);
    const { session } = (await create(binding)).json();
    const token = agentDocsLaunch(manager.getSession(session.id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
    const dispatch = async (request_id: string, reasoning_effort: string) => {
      const response = await app.inject({ method: 'POST', url: '/api/agent-docs/tabs',
        headers: { authorization: 'Bearer ' + token },
        payload: { request_id, name: 'Review', execution: { reasoning_effort }, initial_message: 'verify' } });
      expect(response.statusCode).toBe(200);
      return response.json().result;
    };
    expect(await dispatch('invalid-effort', 'invalid')).toMatchObject({
      launch_status: 'rejected', initial_message_status: 'rejected',
    });
    const result = await dispatch('valid-effort', 'medium');
    expect(result, result.reason).toMatchObject({
      launch_status: 'ready', applied_execution: { agent_id: agent, model_id: model, reasoning_effort: 'medium' },
      initial_message_status: 'submitted', initial_message_id: expect.any(String),
    });
    expect(await dispatch('valid-effort', 'medium')).toEqual(result);
    const read = engine.controls.read.bind(engine.controls);
    const controls = vi.spyOn(engine.controls, 'read').mockImplementation(async context =>
      ({ ...await read(context), effort: 'low' }));
    try {
      expect(await dispatch('mismatched-effort', 'medium')).toMatchObject({
        launch_status: 'ready', applied_execution: { model_id: model, reasoning_effort: 'low' },
        initial_message_status: 'rejected', reason: '启动配置尚未确认',
      });
    } finally { controls.mockRestore(); }
    const options = async () => (await app.inject({ url: '/api/agent-docs/execution-options',
      headers: { authorization: 'Bearer ' + token } })).json().environments[0];
    expect(await options()).toMatchObject({ default_model_id: model, models: [
      { model_id: model, reasoning_efforts: ['default', 'low', 'medium', 'high'] },
      { model_id: 'model2', reasoning_efforts: [] },
    ] });
    expect((await saveKey({...fields,protocol:'chat_completions'})).statusCode).toBe(200);
    expect((await options()).models[0].reasoning_efforts).toEqual([]);
    expect(await dispatch('unsupported-effort', 'medium')).toMatchObject({
      launch_status: 'rejected', initial_message_status: 'rejected',
    });
  });
  it('offers faster reasoning only on compatible Responses models and restores the selection', async () => {
    const model = 'gpt-6.3-astra';
    const edit=(protocol:string)=>saveKey({...data.fields,protocol,models:[...data.fields.models,model]});
    expect((await edit('responses')).statusCode).toBe(200);
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    const token = agentDocsLaunch(manager.getSession(session.id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
    const headers = { authorization: 'Bearer ' + token };
    const url = '/api/agent-docs/tabs/' + session.id + '/controls';
    const read = async () => (await app.inject({ url, headers })).json();
    const set = async (execution: object) => (await app.inject({
      method: 'POST', url, headers, payload: { request_id: randomUUID(), execution },
    })).json().result;
    expect((await read()).models.at(-1)).toMatchObject({
      model_id: model, reasoning_efforts: ['default', 'low', 'medium', 'high'],
    });
    expect(await set({ model_id: model, reasoning_effort: 'low' })).toMatchObject({
      status: 'applied', execution: { model_id: model, reasoning_effort: 'low' },
    });
    expect(await set({ reasoning_effort: 'invalid' })).toMatchObject({ status: 'rejected' });
    await engine.lifecycle.release(c);
    expect((await read()).execution.reasoning_effort).toBe('low');
    await engine.input.submit(c, 'model');
    await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    expect((await read()).execution.reasoning_effort).toBe('low');
    await engine.lifecycle.release(c);
    const legacy = new Database(join(homeFor(agent, c.nativeId!), 'public.sqlite'), { fileMustExist: true });
    try {
      legacy.exec('ALTER TABLE binding DROP COLUMN effort');
    } finally {
      legacy.close();
    }
    expect((await read()).execution.reasoning_effort).toBe('default');
    expect(await set({ reasoning_effort: 'medium' })).toMatchObject({ status: 'applied' });
    expect((await read()).execution.reasoning_effort).toBe('medium');
    expect(await set({ reasoning_effort: 'default' })).toMatchObject({ status: 'applied' });
    expect(await set({ model_id: 'model1' })).toMatchObject({ status: 'applied' });
    expect(await set({ reasoning_effort: 'low' })).toMatchObject({ status: 'unsupported' });
    await engine.lifecycle.release(c);
    expect((await edit('chat_completions')).statusCode).toBe(200);
    expect((await read()).models.at(-1).reasoning_efforts).toEqual([]);
  });
  it('exposes model-only controls to the authorized agent and rejects unsupported settings', async () => {
    const { session } = (await create(binding)).json();
    const token = agentDocsLaunch(manager.getSession(session.id)!)!.environment
      .AGENT_MANAGER_COLLABORATION_SESSION;
    const headers = { authorization: 'Bearer ' + token };
    const url = '/api/agent-docs/tabs/' + session.id + '/controls';
    expect((await app.inject({ url, headers })).json()).toMatchObject({
      can_update: true,
      supported: { model: true, reasoning_effort: false, service_tier: false },
      models: [
        { model_id: 'model1', reasoning_efforts: [] },
        { model_id: 'model2', reasoning_efforts: [] },
      ],
    });
    const update = async (execution: object) =>
      (
        await app.inject({
          url,
          headers,
          method: 'POST',
          payload: { request_id: randomUUID(), execution },
        })
      ).json().result;
    expect(await update({ reasoning_effort: 'high' })).toMatchObject({ status: 'unsupported' });
    expect(await update({ model_id: 'missing' })).toMatchObject({ status: 'rejected' });
    expect(await update({ model_id: 'model1' })).toMatchObject({
      status: 'applied',
      execution: { model_id: 'model1' },
    });
    expect((await app.inject({ url, headers })).json().execution.model_id).toBe('model1');
  });
  if (agent === 'deepseek') it('allows writes only to this agent’s own artifact directory outside the workspace', async () => {
    const project = join(db.dir, 'project');
    mkdirSync(project);
    getDb().prepare('UPDATE projects SET path=? WHERE id=?').run(project, 'test');
    const root = join(db.dir, 'tabs');
    vi.stubEnv('AGENTMANAGER_TAB_STORAGE_DIR', root);
    const c = agentContext({
      id: 'same-agent',
      agent_id: agent,
      created_by_user_id: user,
      agent_environment_id: binding,
      project_id: 'test',
      project_path: project,
    });
    const { nativeId } = await engine.launch.prepare(c, '');
    const profile = JSON.parse(readFileSync(join(homeFor(agent, nativeId!), 'cordis.patch.yml'), 'utf8'));
    const artifacts = join(root, 'same-agent', 'artifacts');
    expect(profile.find((plugin: { id: string }) => plugin.id === 'sandbox-policy')?.config).toEqual({
      mode: 'workspace-write',
      workspaceRoot: project,
      additionalWritableRoots: [artifacts],
    });
    expect(existsSync(artifacts)).toBe(true);
  });
  it('changes only the next turn on this binding and restores the selected model', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    if (agent === 'opencode') {
      expect(readFileSync(join(homeFor(agent, c.nativeId!), '.config/opencode/.npmrc'), 'utf8')).toContain(
        'offline=true',
      );
      expect(existsSync(join(db.dir, '.npmrc'))).toBe(false);
    }
    const url = '/api/sessions/' + session.id + '/controls';
    const read = async () => (await app.inject({ url, headers: { cookie } })).json();
    const set = (payload: object, auth = cookie) =>
      app.inject({ url, method: 'PUT', headers: { cookie: auth }, payload });
    expect(await read()).toMatchObject({
      can_edit: true,
      model: 'model2',
      models: [{ model: 'model1' }, { model: 'model2' }],
    });
    const change = { model: 'model1', effort: '' };
    const outsider = createUser({ username: 'other', password: 'password2' }).id;
    expect([403, 404]).toContain(
      (await set(change, 'agentmanager_session=' + createSession(outsider))).statusCode,
    );
    for (const invalid of [
      { model: 'missing' },
      { effort: 'high' },
      { provider: 'other' },
      { service_tier: 'fast' },
    ])
      expect((await set({ ...change, ...invalid })).statusCode).toBeGreaterThanOrEqual(400);
    await engine.input.submit(c, 'wait');
    expect((await set(change)).json()).toMatchObject({ ok: true, model: 'model1', pending: null });
    expect((await engine.runtime.read(c)).state).toBe('running');
    await engine.lifecycle.stopTurn(c);
    await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('interrupted'));
    await engine.input.submit(c, 'model');
    await vi.waitFor(async () =>
      expect((await engine.history.read(c, {}))!.messages.at(-1)?.text).toBe('model1'),
    );
    await engine.lifecycle.release(c);
    expect(await read()).toMatchObject({ model: 'model1', pending: null });
    const patch = {
      expected_native_id: c.nativeId,
      expected_environment_id: binding,
      execution: { model_id: 'model2' },
    };
    expect((await set({ ...patch, expected_native_id: 'stale' })).statusCode).toBe(409);
    expect((await set(patch)).json()).toMatchObject({ ok: true, model: 'model2' });
    await engine.input.submit(c, 'model');
    await vi.waitFor(async () =>
      expect((await engine.history.read(c, {}))!.messages.at(-1)?.text).toBe('model2'),
    );
    expect((await engine.history.read(c, {}))!.messages.slice(-4).map((m) => m.text)).toEqual([
      'model',
      'model1',
      'model',
      'model2',
    ]);
  }, 15000);
  it('creates via HTTP, streams, paginates and restores without sending on reattach', async () => {
    const response = await create(binding);
    expect(response.statusCode, response.body.slice(0, 240)).toBeLessThan(300);
    const session = response.json().session;
    const context = agentContext({ ...session, project_path: db.dir });
    expect((await engine.controls.read(context)).model).toBe('model2');
    const input = await app.inject({
      url: '/api/sessions/' + session.id + '/input',
      method: 'POST',
      headers: { cookie },
      payload: { input: 'hello', source: 'conversation', client_id: 'hello-1' },
    });
    expect(input.statusCode, input.body.slice(0, 240)).toBe(202);
    await vi.waitFor(async () =>
      expect((await engine.history.read(context, {}))?.messages.map((m) => m.text)).toEqual([
        'hello',
        'done',
      ]),
      { timeout: 5000 },
    );
    const latest = await engine.history.read(context, { limit: 1 });
    expect(latest?.has_more).toBe(true);
    expect((await engine.history.read(context, { before: latest!.messages[0].id }))?.messages[0].role).toBe(
      'user',
    );
    detachManagedAgents();
    await engine.lifecycle.release(context);
    await manager.cleanupStaleRunningSessions();
    expect((await engine.controls.read(context)).model).toBe('model2');
    let state: AgentStreamSnapshot | undefined;
    const watch = engine.stream.observe(context, (frame) => {
      if (frame.type === 'snapshot') state = frame;
    });
    try {
      expect(state?.messages).toHaveLength(2);
      expect(state?.messages[0].client_id).toBe('hello-1');
      await engine.input.submit(context, 'next', 'next');
      // A streaming snapshot can already show the reply before it is journaled.
      await vi.waitFor(() => {
        expect(state?.messages).toHaveLength(4);
        expect(state?.busy).toBe(false);
      });
      expect(state?.messages.map((m) => m.text)).toEqual(['hello', 'done', 'next', 'done']);
      expect(await engine.input.submit(context, 'next', 'next')).toBe(true);
      expect((await engine.history.read(context, {}))?.messages).toHaveLength(4);
      await expect(engine.input.submit(context, 'changed', 'next')).rejects.toThrow();
      deny();
      await expect(engine.input.submit(context, 'blocked')).rejects.toThrow();
    } finally {
      watch();
    }
  });
  it.each(['encrypted', 'legacy'])('keeps archived answers paired with receipts after deleting the old journal (%s)', async format => {
    if (format === 'encrypted') {
      const key = join(db.dir, 'archive.key');
      writeFileSync(key, randomBytes(32), { mode: 0o600 });
      vi.stubEnv('AGENTMANAGER_ARCHIVE_KEY_FILE', key);
    } else vi.stubEnv('AGENTMANAGER_ARCHIVE_KEY_FILE', '');
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    const home = homeFor(agent, c.nativeId!);
    const journal = new Journal(home);
    try {
      // Repeated text and equal timestamps must not transfer a receipt to a different answer.
      for (let i = 0; i < 83; i++) {
        const id = randomUUID().replaceAll('-', '');
        const time = '2026-01-01T01:00:00.000Z';
        const stats = {
          requests: i + 1, tool_calls: 1, tool_rounds: 1, tokens: { total_tokens: i + 100 },
          complete: i !== 0, cost: i ? { amount: 0.25, unit: 'USD', complete: true } : null,
        };
        journal.save({
          id, turn_id: id, role: 'assistant', phase: 'final', text: 'same', timestamp: time,
          content_blocks: [{ type: 'thinking', index: 0, text: 'summary' }],
          statistics: i === 1 ? undefined : {
            ...stats, sequence: i + 1, message_id: id, turn_id: id,
            conclusion: { ...stats, shared_messages: 1, elapsed_ms: 1234, start_at: null, end_at: time },
          },
        });
      }
    } finally {
      journal.close();
    }
    const expected = (await engine.history.read(c, { limit: 100 }))!.messages.map(m => m.statistics);
    if (format === 'legacy') {
      // Previous releases could have indexed all text already, including the current head.
      await captureTabConversationMemory(c);
      const path = join(tabStoragePath(session.id), 'index.json');
      const index = JSON.parse(readFileSync(path, 'utf8'));
      delete index.sources[0].separateAnswers;
      index.entries.splice(1, 1);
      delete index.sources[0].inlineStatistics;
      for (const item of index.entries) delete item.statistics;
      writeFileSync(path, JSON.stringify(index));
    }
    const receipt = await manager.newSessionConversation(session.id, undefined, undefined, c.nativeId!);
    expect(receipt).toMatchObject({ ok: true, previous_conversation_deletion: 'pending' });
    expect(await manager.purgeSessionRecord(receipt.history_id!, { background: true })).toMatchObject({ ok: true });
    expect(existsSync(home)).toBe(false);
    const current = manager.getSession(session.id)!;
    const url = '/api/sessions/' + session.id + '/conversation/archive?expected_native_id=' + current.native_session_id;
    const read = async (suffix = '') => (await app.inject({ url: url + suffix, headers: { cookie } })).json();
    const newest = await read();
    expect(newest.before).toBeTruthy();
    const older = await read('&before=' + newest.before);
    const oldest = await read('&before=' + older.before);
    expect(oldest.before).toBeNull();
    const rows = [...oldest.rows, ...older.rows, ...newest.rows].filter(row => row.kind === 'final');
    expect(rows).toHaveLength(83);
    expect((await listTabConversationMemory(session.id, { limit: 1 })).messages[0]).not.toHaveProperty('statistics');
    for (const [i, row] of rows.entries()) expect(row.statistics).toEqual(expected[i]);
    expect((await read()).rows).toEqual(newest.rows);
    expect((await app.inject({ url, headers: write })).statusCode).toBe(404);
  });
  it.each(['brief', 'new'])('keeps public answers with separate thinking blocks across %s and purge', async action => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir });
    const home = homeFor(agent, c.nativeId!);
    const log = new Journal(home);
    const turn_id = randomUUID(), timestamp = new Date().toISOString();
    const blocks = [{type:'thinking' as const, index:0, text:'private reasoning'}];
    const base = {turn_id,timestamp,role:'assistant' as const,content_blocks:blocks};
    try {
      log.save({id:randomUUID(),role:'user',text:'question',turn_id,timestamp});
      log.save({...base,id:randomUUID(),phase:'commentary',text:''});
      log.save({...base,id:randomUUID(),phase:'commentary',text:'public update'});
      log.save({...base,id:randomUUID(),phase:'final',text:'public answer'});
    } finally { log.close(); }
    const result = await manager.newSessionConversation(session.id,undefined,undefined,c.nativeId!,undefined,{brief:action==='brief'});
    expect(result.ok).toBe(true);
    expect((await manager.purgeSessionRecord(result.history_id!, {background:true})).ok).toBe(true);
    expect(existsSync(home)).toBe(false);
    const url = '/api/sessions/'+session.id+'/conversation/archive?expected_native_id='+manager.getSession(session.id)!.native_session_id;
    const { rows } = (await app.inject({url,headers:{cookie}})).json();
    expect(rows.map(({kind,text}:{kind:string;text?:string})=>[kind,text])).toEqual([
      ['user','question'],['progress','public update'],['final','public answer'],[action,undefined],
    ]);
    expect(JSON.stringify(rows)).not.toContain('private reasoning');
  });
  it('keeps adjacent request counts across brief, new and native cleanup', async () => {
    const { session } = (await create(binding)).json();
    const read = async () => {
      const native = manager.getSession(session.id)!.native_session_id;
      const url = '/api/sessions/' + session.id + '/conversation/archive?expected_native_id=' + native;
      return (await app.inject({ url, headers:{cookie} })).json().rows.filter((r:{kind:string})=>['brief','new'].includes(r.kind));
    };
    for (const brief of [true,false]) {
      const c = agentContext({...manager.getSession(session.id)!,project_path:db.dir});
      const log = new Journal(homeFor(agent,c.nativeId!));
      try {
        for (const n of [100,200]) {
          const id = randomUUID(), timestamp = new Date().toISOString();
          log.save({id,role:'user',text:'question',turn_id:id,timestamp});
          const stats = {
            turn_id:id, sequence:0, requests:2, tool_calls:1, tool_rounds:1, complete:true,
            tokens:{input_tokens:n*3,output_tokens:30,total_tokens:n*3+30},
            first_input_tokens:n,last_total_tokens:n*2+20,
          };
          log.save({id:randomUUID(),role:'assistant',phase:'final',text:'reply',turn_id:id,timestamp,statistics:stats},
            {input_tokens:n*2,total_tokens:n*2+20}, 'model2');
        }
      } finally { log.close(); }
      const result = await manager.newSessionConversation(session.id,undefined,undefined,c.nativeId!,undefined,{brief});
      expect(result.ok).toBe(true);
      expect((await manager.purgeSessionRecord(result.history_id!, {background:true})).ok).toBe(true);
      expect((await read()).at(-1)).toMatchObject({kind:brief?'brief':'new',before_tokens:420});
      const current=manager.getSession(session.id)!;
      const statistics=await import('../src/services/session-statistics.js');
      const expected={requests:brief?4:8,tokens:{total_tokens:brief?960:1920}};
      expect(statistics.readSessionListUsage([current]).get(session.id)).toMatchObject(expected);
      const report=statistics.readTabUsageReport(agentContext(current),{view:'total',timezone:'UTC',offset:0});
      expect(report?.rows[0]?.usage).toMatchObject(expected);
    }
    expect((await read())[0]).toMatchObject({kind:'brief',before_tokens:420,after_tokens:100});
  });
  it('creates an independent replacement, archives the previous binding and cleans its storage', async () => {
    const created = await create(binding);
    expect(created.statusCode).toBeLessThan(300);
    const { session } = created.json();
    const c = agentContext({ ...session, project_path: db.dir });
    await engine.input.submit(c, 'old turn');
    await vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    const receipt = await manager.newSessionConversation(session.id, undefined, undefined, c.nativeId!);
    expect(receipt).toMatchObject({ ok: true, previous_conversation_deletion: 'pending' });
    const active = manager.getSession(session.id)!;
    expect(active.native_session_id).not.toBe(c.nativeId);
    expect(await engine.history.read(agentContext(active), {})).toMatchObject({ messages: [] });
    expect((await engine.controls.read(agentContext(active))).model).toBe('model2');
    const result = await manager.purgeSessionRecord(receipt.history_id!, { background: true });
    expect(result).toMatchObject({ ok: true });
    expect(existsSync(homeFor(agent, c.nativeId!))).toBe(false);
    expect(manager.getSession(receipt.history_id!)).toBeNull();
    expect(manager.isSessionActive(session.id)).toBe(true);
  });
  if (agent === 'freehand') it('applies the configured window on launch and refreshes only between turns on the same session', async () => {
    const setWindow = (value: number | null) => saveKey({
      modelContextOverrides: JSON.stringify(value === null ? {} : {model2:{context_window:value}}),
    });
    await setWindow(256000);
    const {session} = (await create(binding)).json();
    const c = agentContext({...session, project_path:db.dir});
    const launches = () => vi.mocked(freehand.program).mock.calls.map(([setup]) => setup)
      .filter(setup => setup.context.nativeId === c.nativeId);
    const windows = () => launches().map(setup => setup.contextWindow);
    const idle = () => vi.waitFor(async () => expect((await engine.runtime.read(c)).state).toBe('idle'));
    expect(windows()).toEqual([256000]);
    expect(await engine.input.submit(c, 'partial')).toBe(true);
    await setWindow(192000);
    expect(await engine.input.submit(c, 'continue')).toBe(true);
    await idle();
    expect(windows()).toEqual([256000]);
    for (let i = 0; i < 2; ++i) {
      expect(await engine.input.submit(c, 'model')).toBe(true);
      await idle();
    }
    expect(windows()).toEqual([256000,192000]);
    await setWindow(null);
    expect(await engine.input.submit(c, 'model')).toBe(true);
    await idle();
    expect(windows()).toEqual([256000,192000,null]);
    expect(launches().slice(1).map(setup => setup.remote)).toEqual(['opaque/remote:1','opaque/remote:1']);
    const history = await engine.history.read(c, {});
    expect(history?.messages.filter(m => m.role === 'user').map(m => m.text))
      .toEqual(['partial','continue','model','model','model']);
  });
  if (agent === 'freehand') it('uses authenticated host access for the initial HTTP task and the next input', async () => {
    getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(user);
    const result = await app.inject({url:'/api/sessions',method:'POST',headers:{cookie},payload:{
      project_id:'test', project_path:db.dir, cli_type:agent, environment_id:binding, mode:'session', task:'hello',
    }});
    expect(result.statusCode).toBe(200);
    const {session} = result.json();
    const c = agentContext({...session,project_path:db.dir}, {actorUserId:user});
    const launches = () => vi.mocked(freehand.program).mock.calls.map(([setup])=>setup)
      .filter(setup=>setup.context.nativeId===c.nativeId);
    expect(launches().at(-1)?.executionMode).toBe('host');
    await vi.waitFor(async()=>expect((await engine.runtime.read(c)).state).toBe('idle'));
    const follow = await app.inject({method:'POST',url:'/api/sessions/'+session.id+'/input',headers:{cookie},
      payload:{source:'conversation',client_id:'continue',input:'continue'}});
    expect(follow.statusCode,follow.body).toBe(202);
    await vi.waitFor(async()=>expect((await engine.runtime.read(c)).state).toBe('idle'));
    expect(launches()).toHaveLength(1);
    expect(await engine.input.submit(c,'background')).toBe(true);
    await vi.waitFor(async()=>expect((await engine.runtime.read(c)).state).toBe('idle'));
    expect(launches().at(-1)?.executionMode).toBe('sandbox');
  });
  if (agent === 'freehand') it('runs owned project automation on the host after a sandbox worker, then drops access', async () => {
    getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(user);
    const {session} = (await create(binding)).json();
    const c = agentContext({...session,project_path:db.dir},{actorUserId:user});
    const mode = () => vi.mocked(freehand.program).mock.calls.map(([setup])=>setup)
      .filter(setup=>setup.context.nativeId===c.nativeId).at(-1)?.executionMode;
    let frame: AgentStreamSnapshot | undefined;
    const stop = engine.stream.observe(c, f => { if (f.type === 'snapshot') frame = f; });
    try {
      await vi.waitFor(()=>expect(frame?.busy).toBe(false));
      expect(mode()).toBe('sandbox');
      const post = (client_id:string) => app.inject({method:'POST',url:'/api/sessions/'+session.id+'/input',headers:{cookie},
        payload:{source:'conversation',client_id,input:'approve'}});
      const child = manager.createSession(db.dir,'child','test',agent,user,'session',session.id);
      const reply = await withAgentDocsHandoff({targetId:session.id,userId:user,clientId:'blocker',label:'child',projectSourceId:child.id},
        async()=>post('blocker'));
      expect(reply.statusCode,reply.body).toBe(202);
      expect(mode()).toBe('host');
      await vi.waitFor(()=>expect(frame?.messages.at(-1)?.text).toBe('approved'));
      await vi.waitFor(()=>expect(frame?.busy).toBe(false));
      expect(await engine.input.submit({...c,actorUserId:undefined},'approve','schedule',[],{projectAutomation:{userId:user,projectId:"test"}})).toBe(true);
      await vi.waitFor(()=>expect(frame?.messages.filter(m=>m.text==='approved')).toHaveLength(2));
      await vi.waitFor(()=>expect(frame?.busy).toBe(false));
      expect(mode()).toBe('host');
      const channel = await withAgentDocsHandoff({targetId:session.id,userId:user,clientId:'remote-fake',label:'channel'},
        async()=>post('remote-fake'));
      expect(channel.statusCode,channel.body).toBe(202);
      await vi.waitFor(()=>expect(frame?.interactions).toHaveLength(1));
      expect(mode()).toBe('sandbox');
      await stop.respond(frame!.interactions[0].id,{decision:'decline'});
      await vi.waitFor(()=>expect(frame?.busy).toBe(false));
    } finally { stop(); }
  });
  if (agent === 'freehand') it('auto-approves private browser commands across turns but prompts a worker with the same actor', async () => {
    const sql = getDb();
    sql.prepare("UPDATE users SET role='admin' WHERE id=?").run(user);
    sql.prepare("INSERT INTO sessions(id,task,cli_type,created_by_user_id) VALUES('web','','freehand',?)").run(user);
    sql.prepare("INSERT INTO platform_ai_conversations(id,user_id,external_chat_id,external_user_id,session_id) VALUES('chat',?,'manager:chat','user','web')").run(user);
    sql.prepare("INSERT INTO platform_ai_channel_tabs(id,user_id,conversation_id) VALUES('web',?,'chat')").run(user);
    const c = agentContext({id:'web',agent_id:agent,created_by_user_id:user,agent_environment_id:binding,
      project_path:ensureSuperAgentWorkspace('web')}, {actorUserId:user});
    c.nativeId = (await engine.launch.prepare(c, '')).nativeId!;
    let frame: AgentStreamSnapshot | undefined;
    const watch = engine.stream.observe(c, f => { if (f.type === 'snapshot') frame = f; });
    const mode = () => vi.mocked(freehand.program).mock.calls.at(-1)?.[0].executionMode;
    try {
      expect(mode()).toBe('sandbox');
      for (const count of [1,2]) {
        expect(await engine.input.submit(c,'approve',undefined,[],{directBrowser:engine.input.browserInput!(c)})).toBe(true);
        await vi.waitFor(()=>expect(frame?.messages.filter(m=>m.text==='approved')).toHaveLength(count),{timeout:5000});
        expect(frame?.interactions).toHaveLength(0);
        expect(mode()).toBe('host');
      }
      const browser = {directBrowser:engine.input.browserInput!(c)};
      expect(await engine.input.submit(c,'partial','active',[],browser)).toBe(true);
      await vi.waitFor(()=>expect(frame?.messages.at(-1)?.text).toBe('working'),{timeout:5000});
      expect(await engine.input.submit(c,'worker steering')).toBe(false);
      expect(await engine.input.submit(c,'finish','follow',[],browser)).toBe(true);
      await vi.waitFor(()=>expect(frame?.busy).toBe(false));
      expect(await engine.input.submit(c,'approve')).toBe(true);
      await vi.waitFor(()=>expect(frame?.interactions).toHaveLength(1),{timeout:5000});
      expect(mode()).toBe('sandbox');
      await watch.respond(frame!.interactions[0].id,{decision:'decline'});
      await vi.waitFor(()=>expect(frame?.busy).toBe(false));
    } finally {
      watch();
      await engine.identity.purgeHistory!(c);
    }
  });
  if (agent === 'freehand') it('isolates browser directory access from steering, recovery and later inputs', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir }, { actorUserId: user });
    const scoped = `sandbox-read:${db.dir}/Sample` as const;
    const options = {directBrowser: {userId:user}};
    vi.spyOn(freehand,'executionMode').mockImplementation((_c,actor,request) =>
      actor === user && request?.userId === user ? scoped : 'sandbox');
    const launches = () => vi.mocked(freehand.program).mock.calls.map(([setup])=>setup)
      .filter(setup=>setup.context.nativeId===c.nativeId);
    let frame: AgentStreamSnapshot | undefined;
    const detach = engine.stream.observe(c, f => { if (f.type === 'snapshot') frame = f; });
    try {
      expect(await engine.input.submit(c,'partial','private',[],options)).toBe(true);
      await vi.waitFor(()=>expect(frame?.messages.at(-1)?.text).toBe('working'),{timeout:5000});
      expect(launches().at(-1)?.executionMode).toBe(scoped);
      expect(await engine.input.submit(c,'same account via worker')).toBe(false);
      expect(await engine.input.submit(c,'normal browser','ordinary',[],{directBrowser:{userId:'other'}})).toBe(false);
      expect(await engine.input.submit(c,'finish','follow',[],options)).toBe(true);
      await vi.waitFor(()=>expect(frame?.busy).toBe(false));
      const count = launches().length;
      expect(await engine.input.submit(c,'hello','new-private',[],options)).toBe(true);
      await vi.waitFor(()=>expect(frame?.busy).toBe(false));
      expect(launches()).toHaveLength(count+1);
      expect(await engine.input.submit(c,'hello','external')).toBe(true);
      await vi.waitFor(()=>expect(frame?.busy).toBe(false));
      expect(launches().at(-1)?.executionMode).toBe('sandbox');
      expect(launches().at(-1)?.remote).toBeTruthy();
    } finally { detach(); }
  });
  if (agent === 'freehand') it('rechecks host access on reuse, actor changes and revocation without changing native sessions', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir }, { actorUserId: user });
    const delegate = createUser({username:'delegate',password:'password2',role:'admin'}).id;
    let frame: AgentStreamSnapshot | undefined;
    const watch = engine.stream.observe(c, f => { if (f.type === 'snapshot') frame = f; });
    const send = async (actorUserId:string, expected:string) => {
      expect(await engine.input.submit({...c,actorUserId}, 'hello',undefined,[],{directBrowser:{userId:actorUserId}})).toBe(true);
      await vi.waitFor(()=>expect(frame?.busy).toBe(false),{timeout:5000});
      const calls = vi.mocked(freehand.program).mock.calls.map(([setup])=>setup)
        .filter(setup=>setup.context.nativeId===c.nativeId);
      expect(calls.at(-1)?.executionMode).toBe(expected);
      if (calls.length>1) expect(calls.at(-1)?.remote).toBeTruthy();
    };
    try {
      await send(user,'sandbox');
      getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(user);
      await send(user,'host');
      await send(delegate,'sandbox');
      await send(user,'host');
      getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(user);
      await send(user,'sandbox');
    } finally { watch(); }
  });
  it('auto-approves consecutive commands for authenticated admin input on the same owned agent', async () => {
    getDb().prepare("UPDATE users SET role='admin' WHERE id=?").run(user);
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir }, { actorUserId: user });
    let frame: AgentStreamSnapshot | undefined;
    const watch = engine.stream.observe(c, f => { if(f.type === 'snapshot') frame = f; });
    try {
      for (const count of [1,2]) {
        expect(await engine.input.submit(c,'approve',undefined,[],{directBrowser:{userId:user}})).toBe(true);
        await vi.waitFor(()=>expect(frame?.messages.filter(m=>m.text==='approved')).toHaveLength(count),{timeout:5000});
        expect(frame?.interactions).toHaveLength(0);
      }
    } finally {watch();}
  });
  it('requires approval on delegated or non-admin input even when the runtime is already attached', async () => {
    const { session } = (await create(binding)).json();
    const c = agentContext({ ...session, project_path: db.dir }, { actorUserId: user });
    const otherAdmin = createUser({ username: 'delegate', password: 'password2', role: 'admin' }).id;
    let frame: AgentStreamSnapshot | undefined;
    const watch = engine.stream.observe(c, (f) => {
      if (f.type === 'snapshot') frame = f;
    });
    try {
      for (const actorUserId of [user, otherAdmin]) {
        await engine.input.submit({ ...c, actorUserId }, 'approve');
        await vi.waitFor(() => expect(frame?.interactions[0]?.kind).toBe('command'),{timeout:5000});
        await watch.respond(frame!.interactions[0].id, { decision: 'accept' });
        await vi.waitFor(() => expect(frame?.busy).toBe(false));
      }
    } finally {
      watch();
    }
  });
  it('round-trips interactions, cancels exactly the active turn and purges isolated storage', async () => {
    const session = {
      id: 'local',
      agent_id: agent,
      created_by_user_id: user,
      agent_environment_id: binding,
      project_path: db.dir,
    };
    const c = agentContext(session);
    const { nativeId } = await engine.launch.prepare(c, '');
    c.nativeId = nativeId!;
    const home = homeFor(agent, nativeId!);
    let frame: AgentStreamSnapshot | undefined;
    const watch = engine.stream.observe(c, (f) => {
      if (f.type === 'snapshot') frame = f;
    });
    try {
      await engine.input.submit(c, 'approve');
      await vi.waitFor(() => expect(frame?.interactions).toHaveLength(1));
      if (agent === 'pi' || agent === 'freehand') expect(await engine.input.submit(c, 'pending approval')).toBe(false);
      const id = frame!.interactions[0].id;
      expect(() => watch.respond(id, { answers: {} })).toThrow('请选择');
      expect(() => watch.respond(id, { decision: 'always' })).toThrow('请选择');
      await watch.respond(id, { decision: 'accept' });
      expect(() => watch.respond(id, { decision: 'accept' })).toThrow();
      await vi.waitFor(() => expect(frame?.messages.at(-1)?.text).toBe('approved'));
      if (agent === 'pi') {
        await engine.input.submit(c, 'approve');
        await vi.waitFor(() => expect(frame?.interactions[0]?.kind).toBe('command'));
        await watch.respond(frame!.interactions[0].id, { decision: 'decline' });
        await vi.waitFor(() => expect(frame?.messages.at(-1)?.text).toBe('denied'));
      }
      if (agent === 'pi' || agent === 'deepseek') {
        await engine.input.submit(c, 'ask');
        await vi.waitFor(() => expect(frame?.interactions[0]?.kind).toBe('question'));
        await watch.respond(frame!.interactions[0].id, { answers: { q: { answers: ['custom'] } } });
        await vi.waitFor(() => expect(frame?.messages.at(-1)?.text).toBe('custom'));
      }
      await engine.input.submit(c, 'wait');
      if (agent !== 'pi' && agent !== 'freehand') expect(await engine.input.submit(c, 'duplicate')).toBe(false);
      expect(await engine.lifecycle.stopTurn(c, 'wrong')).toBe(false);
      expect(await engine.lifecycle.stopTurn(c, frame!.turn_id!)).toBe(true);
      await vi.waitFor(() => expect(frame?.busy).toBe(false));
      if (agent === 'pi' || agent === 'deepseek') {
        for (let i = 0; i < 2; i++)
          await expect(engine.input.submit(c, 'lost', 'unknown')).rejects.toMatchObject({
            submission: 'unknown',
          });
        expect((await engine.history.read(c, {}))?.messages.filter((m) => m.text === 'lost')).toHaveLength(1);
      }
      await engine.input.submit(c, 'crash');
      await vi.waitFor(() => expect(frame?.messages.at(-1)?.phase).toBe('error'));
    } finally {
      watch();
      await engine.identity.purgeHistory!(c);
    }
    expect(existsSync(home)).toBe(false);
  });
});

describe('managed model receipts', () => {
  async function request(usage: TurnUsage, stream: boolean, body: string) {
    const tap = usage.request('https://fixture.invalid/v1', 'gpt-6.2-sol', stream);
    const bytes = Buffer.from(body);
    tap.write(bytes.subarray(0, 13));
    tap.write(bytes.subarray(13, 55));
    tap.end(bytes.subarray(55));
    const chunks: Buffer[] = [];
    for await (const chunk of tap) chunks.push(chunk);
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
  }
  it('prices xindu Responses without cache details as misses and charges reported cache writes once', async () => {
    const at = '2027-01-01T00:00:00Z';
    const meter = new TurnUsage();
    const receipt = vi.fn();
    const send = async (usage: object, stream = true, endpoint = 'https://xindu.xyz/v1/') => {
      const tap = meter.request(endpoint, 'claude-haiku-5-5', stream, { providerRateMultiplier: '0.85' }, at, receipt);
      const data = JSON.stringify({ type: 'response.completed', response: { usage } });
      const bytes = Buffer.from(stream ? 'data: ' + data + '\n\n' : data);
      tap.write(bytes.subarray(0, 34));
      tap.end(bytes.subarray(34));
      const chunks: Buffer[] = [];
      for await (const chunk of tap) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(bytes);
    };
    await send({ input_tokens: 173225, output_tokens: 124 });
    const first = meter.snapshot('turn', 'answer', at, at)!;
    expect(first.tokens).toMatchObject({ input_tokens: 173225, cached_input_tokens: 0, reasoning_output_tokens: null });
    expect(first.cost?.amount).toBeCloseTo(0.073884125, 10);
    expect(receipt.mock.lastCall![2].amount).toBe(first.cost?.amount);
    await send({ input_tokens: 111396, output_tokens: 4, cache_creation_input_tokens: 111392 }, false);
    await send({ input_tokens: 111409, output_tokens: 4, cache_creation_input_tokens: 13,
      input_tokens_details: { cached_tokens: 111392 } });
    const result = meter.snapshot('turn', 'answer', at, at)!;
    expect(result.cost?.complete).toBe(true);
    expect(result.cost!.amount! - first.cost!.amount!).toBeCloseTo(0.06393846625, 10);
    expect(result.cost?.tariffs?.[0].tokens).toMatchObject({ input: 173233, cache: 111392, write5: 111405 });
    expect(result.tokens?.cached_input_tokens).toBe(111392);
    await send({ input_tokens: 100, output_tokens: 1, input_tokens_details: { cached_tokens: 120 } });
    expect(meter.last?.cached_input_tokens).toBeNull();
    expect(receipt.mock.lastCall![2]).toBeUndefined();
    await send({ input_tokens: 100, output_tokens: 1, cache_creation_input_tokens: 120 });
    expect(receipt.mock.lastCall![2]).toBeUndefined();
    await send({ input_tokens: 100, output_tokens: 1 }, false, 'https://xindu.xyz.example.org/v1');
    expect(meter.last?.cached_input_tokens).toBeNull();
    expect(receipt.mock.lastCall![2]).toBeUndefined();
    const split = { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 80 };
    await send({ input_tokens: 100, output_tokens: 1, cache_creation: split, cache_creation_input_tokens: 100 });
    expect(receipt.mock.lastCall![2].amount).toBeCloseTo((20 * 0.125 + 80 * 0.2 + 0.5) * 0.85 / 1e6, 10);
    await send({ input_tokens: 100, output_tokens: 1, cache_creation: split, cache_creation_input_tokens: 50 });
    expect(receipt.mock.lastCall![2]).toBeUndefined();
    await send({ input_tokens: 100 });
    expect(meter.last).toBeUndefined();
    expect(receipt).toHaveBeenCalledTimes(8);
  });
  it('reads DeepSeek hit/miss and thinking counts without inventing zero', async () => {
    for (const [hit,miss,thinking,cache,reasoning] of [[14,20,7,14,7],[0,34,0,0,0],[35,0,19,null,null],[5,20,1,null,1]]) {
      const meter = new TurnUsage();
      await request(meter,false,JSON.stringify({usage:{prompt_tokens:34,completion_tokens:9,
        prompt_cache_hit_tokens:hit,prompt_cache_miss_tokens:miss,completion_thinking_tokens:thinking}}));
      expect(meter.last).toMatchObject({input_tokens:34,cached_input_tokens:cache,reasoning_output_tokens:reasoning});
    }
  });
  it('aggregates Responses and Chat Completions once per request and prices per request', async () => {
    const usage = new TurnUsage();
    const raw = {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 20 },
      output_tokens: 10,
      output_tokens_details: { reasoning_tokens: 3 },
    };
    const event =
      'data: ' + JSON.stringify({ type: 'response.completed', response: { usage: raw } }) + '\r\n\r\n';
    await request(usage, true, 'data: not json\n' + event + event);
    usage.tool('one');
    usage.tool('one');
    usage.tool('two');
    await request(
      usage,
      false,
      JSON.stringify({
        usage: {
          prompt_tokens: 100,
          prompt_tokens_details: { cached_tokens: 20 },
          completion_tokens: 10,
          completion_tokens_details: { reasoning_tokens: 3 },
        },
      }),
    );
    const stats = usage.snapshot('turn', 'reply', null, new Date().toISOString())!;
    expect(stats).toMatchObject({
      complete: true,
      requests: 2,
      tool_calls: 2,
      tool_rounds: 1,
      tokens: {
        total_tokens: 220,
        input_tokens: 200,
        cached_input_tokens: 40,
        reasoning_output_tokens: 6,
        output_tokens: 20,
      },
    });
    expect(usage.last?.total_tokens).toBe(110);
    expect(stats).toMatchObject({first_input_tokens: raw.input_tokens, last_total_tokens: 110});
    expect(stats.cost?.amount).toBeCloseTo(0.000524, 8);
  });
  it('keeps commentary receipts immutable and separates item usage from the whole answer', async () => {
    const usage = new TurnUsage();
    const at = new Date().toISOString();
    const record = (n: number) => request(usage, false, JSON.stringify({
      usage: { input_tokens: n, output_tokens: 10, cached_tokens: 20 },
    }));
    await record(100);
    usage.tool('read');
    const first = usage.finishStep('turn', 'one', at, at)!;
    expect(first.conclusion).toBeUndefined();
    await record(200);
    usage.tool('write');
    usage.tool('write');
    const second = usage.finishStep('turn', 'two', at, at)!;
    await record(300);
    const final = usage.snapshot('turn', 'answer', at, at)!;
    expect(first.segment).toMatchObject({ id: 'turn', tokens: { total_tokens: 110 }, tool_calls: 1 });
    expect(second.segment).toMatchObject({ id: 'turn', tokens: { total_tokens: 320 }, tool_calls: 2 });
    expect(second.interval).toMatchObject({ requests: 1, tokens: { total_tokens: 210 }, tool_calls: 1 });
    expect(final.interval).toMatchObject({ requests: 1, tokens: { total_tokens: 310 }, tool_calls: 0 });
    expect(final.conclusion).toMatchObject({ requests: 3, tokens: { total_tokens: 630 }, tool_calls: 2 });
    expect(final.cost?.amount).toBeCloseTo([first, second, final].reduce((n, s) => n + s.interval!.cost!.amount!, 0), 8);
  });
  it('keeps unknown counters and incomplete usage distinct from zero', async () => {
    const usage = new TurnUsage();
    await request(usage, true, 'data: [DONE]\n');
    await request(
      usage,
      true,
      'data: ' + JSON.stringify({ usage: { prompt_tokens: 2, completion_tokens: 1 } }) + '\n',
    );
    expect(usage.snapshot('turn', 'reply', null, new Date().toISOString())).toMatchObject({
      complete: false,
      requests: 2,
      tokens: { total_tokens: 3, cached_input_tokens: null, reasoning_output_tokens: null },
      cost: null,
    });
    expect(usage.last?.total_tokens).toBe(3);
    await request(usage, true, 'data: [DONE]\n');
    expect(usage.last).toBeUndefined();
    expect(usage.snapshot('turn','reply',null,new Date().toISOString())).toMatchObject({
      first_input_tokens:null,last_total_tokens:null,
    });
  });
});

describe('managed provider events', () => {
  it('extracts only bounded launch instructions from Responses and Chat Completions', () => {
    const input = [
      { role: 'system', content: 'base' },
      { role: 'developer', content: [{ type: 'input_text', text: 'rules' }, { type: 'image', text: 'ignored' }] },
      { role: 'user', content: 'private task' },
      { role: 'system', content: 'later' },
    ];
    expect(startupInstructions({ instructions: 'native', input }, false)).toBe('native\n\nbase\n\nrules');
    expect(startupInstructions({ messages: input, instructions: 'ignored' }, true)).toBe('base\n\nrules');
    expect(startupInstructions({ instructions: 'x'.repeat(262145) }, false)).toBe('');
    expect(startupInstructions({ input: 'private task' }, false)).toBe('');
  });
  it('separates visible summary events from text, encrypted reasoning and tools across both protocols', async () => {
    const preview = vi.fn(),
      progress = vi.fn(),
      failed = vi.fn();
    const thinking = vi.fn();
    const tap = providerStream({ preview, progress, failed, thinking });
    const frames = [
      'event: ping',
      ': PING',
      'event: keepalive\ndata: ping',
      'data: {"type":"response.created"}',
      'data: {"type":"response.output_item.added","item":{"type":"reasoning"}}',
      'data: {"type":"response.reasoning_summary_text.delta","delta":"计划😀"}',
      'data: {"type":"response.reasoning_text.delta","delta":"private"}',
      'data: {"type":"response.function_call_arguments.delta","delta":"private"}',
      'data: {"type":"response.output_text.delta","delta":"正文😀"}',
      'data: {"choices":[{"delta":{"reasoning_content":"可见摘要","content":"追加"}}]}',
      'data: [DONE]  ',
    ];
    for (const byte of Buffer.from(frames.join('\r\n\r\n'))) tap.write(Buffer.from([byte]));
    tap.end();
    let forwarded = '';
    for await (const bytes of tap) forwarded += bytes;
    expect(forwarded).not.toContain('event: ping');
    expect(forwarded).toContain('private');
    expect(forwarded).toContain('data: [DONE]\n\n');
    expect(thinking.mock.calls).toEqual([['计划😀'], ['可见摘要']]);
    expect(preview.mock.calls).toEqual([['正文😀'], ['追加']]);
    expect(progress.mock.calls.flat()).toEqual([
      '已连接模型服务，等待正文',
      '已连接模型服务，等待正文 · 上游心跳 1 次',
      '已连接模型服务，等待正文 · 上游心跳 2 次',
      '已连接模型服务，等待正文 · 上游心跳 3 次',
      '模型已响应，等待正文',
      '模型正在推理',
      '正在生成工具参数 · 已接收 7 个字符',
    ]);
    expect(failed).not.toHaveBeenCalled();
  });
  it('reports real gaps after public text, including empty keepalives, without previewing tool inputs', async () => {
    const progress = vi.fn(), preview = vi.fn();
    const tap = providerStream({ progress, preview, failed: vi.fn() });
    tap.end([
      'data: {"type":"response.output_text.delta","delta":"正文"}',
      'data: {"type":"response.output_text.done"}',
      ': PING',
      'event: ping',
      'data: {"type":"response.output_item.added","item":{"type":"custom_tool_call"}}',
      'data: {"type":"response.custom_tool_call_input.delta","delta":"私密😀"}',
      'data: {"type":"response.custom_tool_call_input.delta","delta":"HTML"}',
      'data: {"type":"response.custom_tool_call_input.done","input":"私密😀HTML"}',
      'data: [DONE]',
      ': PING',
    ].join('\n\n'));
    await tap.toArray();
    expect(preview.mock.calls).toEqual([['正文']]);
    expect(progress.mock.calls.flat()).toEqual([
      '已连接模型服务，等待正文',
      '等待模型继续输出',
      '等待模型继续输出 · 上游心跳 1 次',
      '等待模型继续输出 · 上游心跳 2 次',
      '正在生成工具参数',
      '正在生成工具参数 · 已接收 3 个字符',
      '正在生成工具参数 · 已接收 7 个字符',
    ]);
  });
  it.each(['chat', 'responses'])('shows only declared tool names while %s generates arguments', async protocol => {
    const progress = vi.fn();
    const tap = providerStream({ progress, failed: vi.fn() }, new Set(['write']));
    const frames = protocol === 'chat' ? [
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'write', arguments: '秘密' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '😀' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 1, function: { name: 'private', arguments: 'X' } }] } }] },
    ] : [
      { type: 'response.output_item.added', item: { type: 'function_call', name: 'write' } },
      { type: 'response.function_call_arguments.delta', delta: '秘密😀' },
      { type: 'response.output_item.added', item: { type: 'function_call', name: 'private' } },
      { type: 'response.function_call_arguments.delta', delta: 'X' },
    ];
    tap.end(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]');
    await tap.toArray();
    expect(progress.mock.calls.flat()).toContain('正在生成 write 的调用参数 · 已接收 3 个字符');
    expect(progress.mock.calls.at(-1)).toEqual(['正在生成工具参数 · 已接收 4 个字符']);
    expect(JSON.stringify(progress.mock.calls)).not.toMatch(/秘密|private/);
  });
  it.each(['chat','responses'])('previews only declared write content while %s arguments are incomplete', async protocol => {
    const progress = vi.fn(), preview = vi.fn();
    const tap = providerStream({ progress, preview, failed:vi.fn() }, new Set(['write']));
    const send = (frame:unknown) => tap.write('data: '+JSON.stringify(frame)+'\n\n');
    const start = (name:string,index:number) => protocol==='chat'
      ? send({choices:[{delta:{tool_calls:[{index,function:{name}}]}}]})
      : send({type:'response.output_item.added',item:{type:'function_call',name}});
    const args = (delta:string) => protocol==='chat'
      ? send({choices:[{delta:{tool_calls:[{index:0,function:{arguments:delta}}]}}]})
      : send({type:'response.function_call_arguments.delta',delta});
    start('write',0);
    args('{"path":"demo.html","content":"<html>首段\\n密钥 token=hide-me\\');
    expect(progress.mock.calls.at(-1)?.[1]).toContain('<html>首段\n密钥 token=[隐藏]');
    args('n追加😀","password":"private"}');
    tap.end('data: [DONE]\n\n');
    await tap.toArray();
    expect(progress.mock.calls.at(-1)?.[1]).toContain('\n追加😀');
    expect(JSON.stringify(progress.mock.calls)).not.toMatch(/private|hide-me/);
    expect(preview).not.toHaveBeenCalled();
  });
  it.each(['read','write','undeclared'])('does not project unrelated or nested %s arguments',async name=>{
    const progress=vi.fn();
    const tap=providerStream({progress,failed:vi.fn()},new Set(['read','write']));
    const args=name==='write'?{other:{content:'private'}}:{content:'private'};
    tap.end('data: '+JSON.stringify({choices:[{delta:{tool_calls:[{index:0,function:{name,arguments:JSON.stringify(args)}}]}}]})+'\n\n');
    await tap.toArray();
    expect(JSON.stringify(progress.mock.calls)).not.toContain('private');
  });
  it('never joins parallel argument streams even when both calls start before any text',async()=>{
    const progress=vi.fn();
    const tap=providerStream({progress,failed:vi.fn()},new Set(['write','read']));
    const frames=[
      {type:'response.output_item.added',item:{type:'function_call',name:'read',id:'a'}},
      {type:'response.output_item.added',item:{type:'function_call',name:'write',id:'b'}},
      {type:'response.function_call_arguments.delta',item_id:'a',delta:'{"content":"private'},
    ];
    tap.end(frames.map(frame=>'data: '+JSON.stringify(frame)+'\n\n').join(''));
    await tap.toArray();
    expect(JSON.stringify(progress.mock.calls)).not.toContain('private');
  });
  it('bounds the write preview after redaction and falls back to counts for sensitive or oversized files',async()=>{
    for(const args of [
      {content:'x'.repeat(5006)+'<footer>尾部',filePath:'index.html'},
      {file_path:'/work/.env.local',content:'private'},
      {path:'demo.txt',content:'x'.repeat(131072)+'private'},
    ]){
      const progress=vi.fn();
      const tap=providerStream({progress,failed:vi.fn()},new Set(['write']));
      const call={index:0,function:{name:'write',arguments:JSON.stringify(args)}};
      tap.end('data: '+JSON.stringify({choices:[{delta:{tool_calls:[call]}}]})+'\n\n');
      await tap.toArray();
      const [label,draft]=progress.mock.calls.at(-1)!;
      expect(label).toContain('个字符');
      if(args.filePath){
        expect(draft).toHaveLength(2000);
        expect(draft).toMatch(/^…x+<footer>尾部$/);
      }else expect(draft).toBeUndefined();
    }
  });
  it('coalesces chat tool chunks and flushes the real total without repeating private data', async () => {
    const progress = vi.fn(), preview = vi.fn();
    const tap = providerStream({ progress, preview, failed: vi.fn() });
    const delta = { tool_calls: [{ function: { arguments: '秘密' } }, { function: { arguments: '😀' } }] };
    tap.end(('data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n').repeat(100) + 'data: [DONE]');
    await tap.toArray();
    expect(preview).not.toHaveBeenCalled();
    expect(progress.mock.calls.flat()).toEqual([
      '已连接模型服务，等待正文',
      '正在生成工具参数 · 已接收 3 个字符',
      '正在生成工具参数 · 已接收 300 个字符',
    ]);
  });
  it('identifies provider schema failures without leaking the rejected tool payload', async () => {
    const failed = vi.fn();
    const tap = providerStream({ progress: vi.fn(), failed });
    tap.end('data: {"type":"response.failed","response":{"error":{"code":"invalid_json_schema","message":"secret"}}}');
    await tap.toArray();
    expect(failed.mock.calls).toEqual([['Provider 不支持当前工具的参数格式']]);
  });
  it('fails on damaged model data without exposing the payload', async () => {
    const failed = vi.fn();
    const tap = providerStream({ progress: vi.fn(), failed });
    tap.end('data: {"private":\n\n');
    await expect(tap.toArray()).rejects.toThrow('Invalid provider event');
    expect(failed).toHaveBeenCalledWith('Provider 的流式响应格式无效，请检查接口协议');
  });
});

it('counts chat and Responses input without echoing fields, images or tool names',async()=>{
  const { countRequest, countJournal }=await import('../src/services/agents/stdio/context-breakdown.js');
  const chat=countRequest({messages:[
    {role:'developer',content:'private'},
    {role:'user',content:[{type:'text',text:'hello'},{type:'image_url',image_url:'private'}]},
    {role:'assistant',content:'OK',tool_calls:[{function:{name:'private',arguments:'private'}}]},
    {role:'tool',content:'private'},
  ]},true,256);
  expect(chat.partial).toBe(true);
  expect(Object.keys(chat.counts).sort()).toEqual(['assistant','calls','images','results','system','user']);
  const responses=countRequest({previous_response_id:'private',input:[
    {type:'function_call',arguments:'private'},{type:'function_call_output',output:'private'},
    {role:'user',content:[{type:'input_text',text:'one'}]},
  ]},false,256);
  expect(responses).toMatchObject({partial:true,counts:{user:{characters:3},calls:{count:1},results:{count:1}}});
  expect(countRequest({input:Array(9000).fill({role:'user',content:'a'})},false,512000))
    .toMatchObject({partial:true,counts:{user:{count:8192}}});
  const body=JSON.stringify({role:'user',text:'private'});
  const history=countJournal([-1,0,1].map(accepted=>({body,accepted})));
  expect(history.counts.user?.count).toBe(1);
  expect(JSON.stringify([history,chat,responses])).not.toContain('private');
});
