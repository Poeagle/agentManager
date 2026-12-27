import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { agentContext, getAgent } from '../src/services/agents/index.js';
import { agentRoutes } from '../src/routes/agent.js';
import { projectRoutes } from '../src/routes/projects.js';
import { sessionRoutes } from '../src/routes/sessions.js';
import { authHook, createSession, createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { detachManagedAgents } from '../src/services/agents/host.js';
import { sealAgentSecret, writeAgentManagement } from '../src/services/agents/management-store.js';
import type { AgentStreamSnapshot } from '../src/services/agents/events.js';
import { managedProviders } from '../src/services/agents/stdio/providers.js';
import { openGateway } from '../src/services/agents/stdio/provider.js';
import { sharedApi } from '../src/services/agents/codex/shared-api.js';
import { homeFor } from '../src/services/agents/stdio/history.js';
import { createTestDatabase } from './helpers/database.js';
import * as manager from '../src/services/session-manager.js';

// Both fake executables speak the wire protocol. No access to a local CLI or live models.
const program = `#!${process.execPath}
const sdk=process.argv.includes('sdk');
const send=frame=>console.log(JSON.stringify({jsonrpc:'2.0',...frame}));
let turn,sessionId;
const update=update=>send({method:'session/update',params:{sessionId,update}});
function finish(text){
 if(sdk){
   send({method:'session.event',params:{sessionId,event:{type:'assistant/message',data:{message:{content:[{type:'text',text}]}}}}});
 }else update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
 send({id:turn,result:sdk?{}:{stopReason:'end_turn'}});
}
let mode;
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
 const {method,id,params:p,result}=JSON.parse(line);
 if(method==='initialize')return send({id,result:sdk?{serverInfo:{name:'deepseek-harness-sdk-runtime'}}:
   {protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}},mcpCapabilities:{http:true}}}});
 if(!method)return finish(result.outcome==='allowed-once'||result.outcome?.optionId==='once'?'approved':result.answers?.[0].custom||'denied');
 if(method==='session/new')return send({id,result:{sessionId:'opaque/remote:1'}});
 if(method==='session/resume'&&!sdk&&p.sessionId!=='opaque/remote:1')process.exit(4);
 if(method==='session/cancel')return send({id:turn,result:{stopReason:'cancelled'}});
 if(method==='session/prompt'){
   sessionId=p.sessionId;
   mode=(p.prompt??p.contentBlocks)[0].text.split('\\n').at(-1);
   if(sdk&&mode==='lost')return process.exit(5);
   if(sdk)return send({id,result:{messageId:'receipt'}});
 }else if(method!=='session/wait')return send({id,result:{}});
 turn=id;
 if(mode==='wait')return;
 if(mode==='crash')return process.exit(3);
 if(mode==='approve')return send({id:100,method:sdk?'approval/request':'session/request_permission',params:{
   sessionId,toolName:'read',toolCall:{title:'read'},options:[{kind:'allow_once',optionId:'once'}]}});
 if(mode==='ask')return send({id:101,method:'user-question/ask',params:{sessionId,questions:[{id:'q',question:'Which?'}]}});
 finish('done');
});
`;

describe.each(['opencode', 'deepseek'])('%s managed sessions', (agent) => {
  let db: ReturnType<typeof createTestDatabase>, app: FastifyInstance, user: string, cookie: string;
  const engine = getAgent(agent);
  const binding = 'api:' + agent + ':fixture';
  const other = agent === 'opencode' ? 'deepseek' : 'opencode';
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
  beforeEach(async () => {
    db = createTestDatabase();
    const binary = join(db.dir, 'agent.cjs');
    writeFileSync(binary, program, { mode: 0o700 });
    vi.stubEnv('AGENTMANAGER_OPENCODE_BIN', binary);
    vi.stubEnv('AGENTMANAGER_DSH_BIN', binary);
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
    await app.register(sessionRoutes, { prefix: '/api' });
    await app.register(agentRoutes, { prefix: '/api' });
    write = {
      cookie:
        'agentmanager_session=' +
        createSession(createUser({ username: 'manager', password: 'password1', role: 'admin' }).id),
    };
    const response = await app.inject({ url: path, method: 'POST', headers: write, payload: data });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(data.apiKey);
  });
  afterEach(async () => {
    detachManagedAgents();
    await engine.stream.shutdown?.();
    await app.close();
    vi.unstubAllEnvs();
    db.cleanup();
  });
  const create = (environment_id?: string, model = 'model2') =>
    app.inject({
      url: '/api/sessions',
      method: 'POST',
      headers: { cookie },
      payload: {
        project_id: 'test',
        project_path: db.dir,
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
  it('advertises usable sources and rejects missing, unavailable and revoked environments', async () => {
    const choices = async () =>
      (await app.inject({ url: '/api/projects', headers: { cookie } }))
        .json()
        .agents.find((a: any) => a.id === agent).launch_providers;
    expect(await choices()).toEqual([
      { id: binding, name: 'Fixture', models: ['model1', 'model2'], defaultModel: 'model1' },
    ]);
    expect(getAgent(other).environment!.choices!(user)).toEqual([]);
    expect((await create()).statusCode).toBe(400);
    expect((await create('provider:fixture')).statusCode).toBe(403);
    expect((await create('api:' + other + ':fixture')).statusCode).toBe(403);
    expect((await create(binding, 'unavailable')).statusCode).toBe(409);
    deny();
    expect(await choices()).toEqual([]);
    expect((await create(binding)).statusCode).toBe(403);
  });
  it('owns credentials and model edits independently without changing the source or other engines', async () => {
    const url = path + '/fixture';
    const update = (payload: unknown) =>
      app.inject({ url, method: 'PUT', headers: write, payload: payload as any });
    expect(
      (await app.inject({ url: path, method: 'POST', headers: { cookie }, payload: data })).statusCode,
    ).toBe(403);
    expect((await app.inject({ url: path, method: 'POST', headers: write, payload: data })).statusCode).toBe(
      409,
    );
    expect((await update({ fields: { baseUrl: 'https://other.invalid' } })).statusCode).toBe(400);
    expect(
      (
        await app.inject({
          url: path.replace('providers', 'detect-provider'),
          method: 'POST',
          headers: write,
          payload: { providerId: 'fixture', endpoint: 'https://other.invalid' },
        })
      ).statusCode,
    ).toBe(400);
    const own = managedProviders(agent, sharedApi).source;
    expect(own.route(binding).key === data.apiKey).toBe(true);
    const saved = await update({
      name: 'Edited',
      apiKey: 'rotated-fixture',
      fields: {
        models: ['model2'],
        defaultModel: 'model2',
        availableModels: ['model1', 'model2'],
        protocol: 'chat_completions',
      },
    });
    expect(saved.body).not.toContain('rotated-fixture');
    expect(own.route(binding).key === 'rotated-fixture').toBe(true);
    expect(own.route(binding).chat).toBe(true);
    expect(saved.statusCode).toBe(200);
    expect(saved.body).not.toContain(data.apiKey);
    expect(engine.environment!.choices!(user)).toMatchObject([{ name: 'Edited', models: ['model2'] }]);
    expect(sharedApi.choices(user)).toMatchObject([{ name: 'Fixture', models: ['model1', 'model2'] }]);
    expect((await app.inject({ url, method: 'DELETE', headers: write })).statusCode).toBe(200);
    expect(engine.environment!.choices!(user)).toEqual([]);
  });
  it('converts old links once without breaking the saved session handle', async () => {
    writeAgentManagement(agent, {
      defaults: {},
      providers: [{ id: 'fixture', name: 'Old', kind: 'shared_api', enabled: true, fields: {} }],
    });
    const url = path + '/fixture';
    const convert = () => app.inject({ url, method: 'PUT', headers: write, payload: { kind: 'api' } });
    const own = managedProviders(agent, sharedApi).source;
    const oldKey = sharedApi.route('provider:fixture').key;
    await expect(
      engine.management.updateProvider('fixture', { kind: 'api' }, undefined, user),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect((await convert()).statusCode).toBe(200);
    writeAgentManagement('codex', { defaults: {}, providers: [] });
    const option = engine.environment!.choices!(user)[0];
    expect(own.route(option.id).key === oldKey).toBe(true);
    expect(own.choices(createUser({ username: 'late', password: 'password1' }).id)).toEqual([]);
    expect(option).toMatchObject({ name: 'Old', id: 'linked:' + agent + ':fixture' });
    expect((await create(option.id)).statusCode).toBe(200);
    expect((await app.inject({ url, method: 'DELETE', headers: write })).statusCode).toBe(409);
  });
  it('rejects a failed handshake before dispatch and cleans its isolated home', async () => {
    const missing = join(db.dir, 'missing-cli');
    vi.stubEnv('AGENTMANAGER_OPENCODE_BIN', missing);
    vi.stubEnv('AGENTMANAGER_DSH_BIN', missing);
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
  it('denies mismatched gateway credentials, routes, models and revoked bindings', async () => {
    const context = agentContext({
      agent_id: agent,
      created_by_user_id: user,
      agent_environment_id: binding,
    });
    const gateway = await openGateway(managedProviders(agent, sharedApi).source, context, 'model1');
    const post = (model: string, token = gateway.token, path = '/responses') =>
      fetch(gateway.url + path, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token },
        body: JSON.stringify({ model }),
      });
    try {
      expect((await post('model1', 'invalid')).status).toBe(403);
      expect((await post('model2')).status).toBe(403);
      expect((await post('model1', gateway.token, '/other')).status).toBe(403);
      deny();
      expect((await post('model1')).status).toBe(403);
    } finally {
      await gateway.close();
    }
    await expect(post('model1')).rejects.toThrow();
  });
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
      await engine.input.submit(context, 'next', 'next');
      await vi.waitFor(() => expect(state?.messages).toHaveLength(4));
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
      const id = frame!.interactions[0].id;
      expect(() => watch.respond(id, { decision: 'always' })).toThrow();
      await watch.respond(id, { decision: 'accept' });
      expect(() => watch.respond(id, { decision: 'accept' })).toThrow();
      await vi.waitFor(() => expect(frame?.messages.at(-1)?.text).toBe('approved'));
      if (agent === 'deepseek') {
        await engine.input.submit(c, 'ask');
        await vi.waitFor(() => expect(frame?.interactions[0]?.kind).toBe('question'));
        await watch.respond(frame!.interactions[0].id, { answers: { q: { answers: ['custom'] } } });
        await vi.waitFor(() => expect(frame?.messages.at(-1)?.text).toBe('custom'));
      }
      await engine.input.submit(c, 'wait');
      expect(await engine.input.submit(c, 'duplicate')).toBe(false);
      expect(await engine.lifecycle.stopTurn(c, 'wrong')).toBe(false);
      expect(await engine.lifecycle.stopTurn(c, frame!.turn_id!)).toBe(true);
      await vi.waitFor(() => expect(frame?.busy).toBe(false));
      if (agent === 'deepseek') {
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
