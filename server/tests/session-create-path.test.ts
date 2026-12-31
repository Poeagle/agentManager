import { getAgent } from '../src/services/agents/index.js';
import { installPlatformApiRegistry } from '../src/services/platform-ai/api-registry.js';
import { buildAgentDocsApiSearch } from '../src/services/agent-docs-api-search.js';
import * as agentSession from '../src/services/agents/session.js';
import * as codexStream from '../src/services/agents/codex/stream.js';
import * as previews from '../src/services/conversation-preview.js';
import Fastify, { type FastifyInstance } from 'fastify';
import { mkdirSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHook, createSession as createAuthSession, createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { sessionRoutes } from '../src/routes/sessions.js';
import * as sessionManager from '../src/services/session-manager.js';
import { createTestDatabase } from './helpers/database.js';
import { createClaudeProvider, nativeClaudeProviderState, updateNativeClaudeProvider } from '../src/services/agents/claude/providers.js';
import * as accountTransport from '../src/services/agents/codex/account-transport.js';
import { saveCodexEnvironment } from '../src/services/agents/codex/environments.js';

describe('session creation project identity', () => {
  let app: FastifyInstance;
  let cleanup: () => void;
  let cookie: string;
  let adminId: string;
  let projectPath: string;

  beforeEach(async () => {
    const database = createTestDatabase();
    cleanup = database.cleanup;
    projectPath = join(database.dir, 'project');
    mkdirSync(projectPath);

    const admin = createUser({ username: 'session-path-admin', password: 'password1', role: 'admin' });
    adminId = admin.id;
    cookie = `agentmanager_session=${createAuthSession(admin.id)}`;
    getDb().prepare('INSERT INTO projects (id, name, path, owner_id) VALUES (?, ?, ?, ?)')
      .run('project-1', 'Project', projectPath, admin.id);

    app = Fastify({ logger: false });
    installPlatformApiRegistry(app);
    app.addHook('onRequest', authHook);
    await app.register(sessionRoutes, { prefix: '/api' });
  });

  afterEach(async () => {
    await app.close();
    cleanup();
    vi.restoreAllMocks();
  });

  it('returns an App Server Codex conversation ready before any terminal connects', async () => {
    vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET', '/tmp/codex-managed-test.sock');
    const nativeId = '019ff001-1111-7111-8111-111111111111';
    const create = vi.spyOn(codexStream, 'createStreamingCodexThread').mockResolvedValue(nativeId);
    const adapter = getAgent('codex');
    vi.spyOn(adapter.stream, 'observe').mockReturnValue(Object.assign(() => {}, {respond() { return false; }}));
    vi.spyOn(adapter.runtime, 'read').mockResolvedValue({state:'idle',source:'fixture',session_id:nativeId} as any);
    try {
      const response = await app.inject({method:'POST', url:'/api/sessions', headers:{cookie},
        payload:{project_id:'project-1',project_path:projectPath,mode:'session',cli_type:'codex'}});
      expect(response.statusCode).toBe(200);
      const {session} = response.json();
      expect(session).toMatchObject({status:'running',pid:null,native_session_id:nativeId,agent:{sessionHost:'managed'}});
      expect(sessionManager.isSessionActive(session.id)).toBe(true);
      expect(create).toHaveBeenCalledOnce();
    } finally { vi.unstubAllEnvs(); }
  });

  it('forwards the first input identity declared by every launch adapter', async()=>{
    const client='623fab0a-9985-4599-9aa1-2d5d3edb0682';
    for(const descriptor of (await import('../src/services/agents/index.js')).agentDescriptors()){
      const agent=getAgent(descriptor.id);
      if(!agent.launch.supportsInitialClientId)continue;
      const session=sessionManager.createSession(projectPath,'hello','project-1',descriptor.id,adminId);
      const prepare=vi.spyOn(agent.launch,'prepare').mockRejectedValueOnce(new Error('fixture stop'));
      await expect(sessionManager.spawnSession(session.id,projectPath,'hello',descriptor.id,client)).rejects.toThrow('fixture stop');
      expect(prepare.mock.calls[0][3],descriptor.id).toBe(client);
      expect(sessionManager.getSession(session.id)?.status).toBe('failed');
      prepare.mockRestore();
    }
  });

  it.each(['codex','claude'])('rolls back repeated rejected %s launches including the saved tab name',async cli_type=>{
    const prepare=vi.spyOn(getAgent(cli_type).launch,'prepare').mockRejectedValue(Error('fixture unavailable'));
    for (let attempt=0; attempt<2; attempt++) {
      const response=await app.inject({method:'POST',url:'/api/sessions',headers:{cookie},
        payload:{project_id:'project-1',project_path:projectPath,cli_type,tab_name:'Temporary agent'}});
      expect(response.statusCode).toBe(409);
      expect(response.json().error).toBe('fixture unavailable');
      expect(getDb().prepare('SELECT id FROM sessions').all()).toEqual([]);
      expect(getDb().prepare("SELECT key FROM user_ui_state WHERE value LIKE '%Temporary agent%'").all()).toEqual([]);
    }
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it('keeps a lost first-input acknowledgement distinct from failed startup',async()=>{
    const {AgentSubmissionError}=await import('../src/services/agents/submission.js');
    const prepare=vi.spyOn(getAgent('claude').launch,'prepare').mockRejectedValueOnce(new AgentSubmissionError('receipt missing','unknown'));
    const response=await app.inject({method:'POST',url:'/api/sessions',headers:{cookie},
      payload:{project_id:'project-1',project_path:projectPath,task:'hello',cli_type:'claude'}});
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({submission:'unknown',session_id:expect.any(String)});
    expect(sessionManager.getSession(response.json().session_id)?.status).toBe('pending');
    expect(prepare).toHaveBeenCalledOnce();
  });

  it('keeps pre-binding MCP initialization separate from tool authorization',async()=>{
    const {agentDocsRoutes}=await import('../src/routes/agent-docs.js');
    const {agentDocsEnvironment,withStandbyHandshake}=await import('../src/services/agent-docs.js');
    const mcp=Fastify({logger:false});
    await mcp.register(agentDocsRoutes,{prefix:'/api'});
    const identity={id:'reserved',created_by_user_id:adminId,project_id:'project-1',cli_type:'codex'};
    const token=agentDocsEnvironment(identity).AGENT_MANAGER_COLLABORATION_SESSION;
    const call=(method:string,suffix='')=>mcp.inject({method:'POST',url:'/api/agent-docs/mcp',
      headers:{authorization:'Bearer '+token+suffix,accept:'application/json, text/event-stream'},
      payload:{jsonrpc:'2.0',id:1,method,params:{}}});
    try{
      expect((await call('tools/list')).statusCode).toBe(401);
      await withStandbyHandshake(identity,async()=>{
        expect((await call('tools/list')).statusCode).toBe(200);
        expect((await call('tools/list','x')).statusCode).toBe(401);
        expect((await call('tools/call')).statusCode).toBe(401);
        expect(getDb().prepare('SELECT id FROM sessions').all()).toEqual([]);
      });
      expect((await call('tools/list')).statusCode).toBe(401);
    }finally{await mcp.close();}
  });

  it.each([false,true])('compares native settings by value even when the server reorders keys (changed=%s)',async changed=>{
    const {idlePool,closeIdlePool}=await import('../src/services/agents/codex/idle-pool.js');
    const {agentDocsEnvironment}=await import('../src/services/agent-docs.js');
    const scope={projectId:'project-1',path:projectPath,userId:adminId,environment:'native'};
    const nativeId=crypto.randomUUID();
    let reads=0,writes=0;
    vi.spyOn(codexStream,'withCodexConnection').mockImplementation(async action=>{
      const thread={id:nativeId,cwd:projectPath,model:'alpha',status:{type:'idle'}};
      return action(async method=>{
        if(method==='config/read')return {config:++reads===1?{mode:1,tools:{a:true,b:false}}:{tools:{b:changed,a:true},mode:1}};
        if(method==='thread/queue/list')return {data:[]};
        if(method==='thread/turns/list')throw new codexStream.CodexRpcError('thread '+nativeId+' is not materialized yet');
        if(method==='thread/inject_items')writes++;
        return {thread};
      },{closed:new Promise(()=>{}),userAgent:null});
    });
    try{
      expect(await idlePool.warm(scope)).toBe(true);
      const lease=idlePool.claim(scope)!;
      try{
        const session={id:lease.sessionId,created_by_user_id:adminId,project_id:'project-1',cli_type:'codex'};
        const result=lease.activate(agentSession.sessionAgentContext(session,{platformToolEnvironment:agentDocsEnvironment(session)}));
        if(changed)await expect(result).rejects.toThrow('预备线程已变化');
        else await expect(result).resolves.toMatchObject({nativeId,sessionHost:'managed'});
        expect(writes).toBe(changed?0:1);
      }finally{lease.release();}
    }finally{await closeIdlePool();}
  });

  it('shares preparation, claims once per identity, expands after use and releases only verified unused blanks',async()=>{
    const {idlePool,closeIdlePool}=await import('../src/services/agents/codex/idle-pool.js');
    const scope={projectId:'project-1',path:projectPath,userId:adminId,environment:'native'};
    const starts:string[]=[],removed:string[]=[],used=new Set<string>();
    const calls:string[]=[];
    vi.spyOn(codexStream,'withCodexConnection').mockImplementation(async action=>{
      const id=crypto.randomUUID();
      const thread={id,cwd:projectPath,model:'alpha',status:{type:'idle'}};
      return action(async(method:string)=>{
        calls.push(method);
        if(method==='thread/start'){starts.push(id);return {thread};}
        if(method==='thread/read')return {thread};
        if(method==='thread/queue/list')return {data:[]};
        if(method==='thread/turns/list'){
          if(used.has(id))return {data:[]};
          throw new codexStream.CodexRpcError('thread '+id+' is not materialized yet');
        }
        if(method==='thread/delete')removed.push(id);
        return {};
      },{closed:new Promise(()=>{}),userAgent:null});
    });
    try{
      expect(await idlePool.warm(scope,51)).toBe(false);
      expect(await Promise.all([idlePool.warm(scope),idlePool.warm(scope)])).toEqual([true,true]);
      expect(starts).toHaveLength(1);
      expect(idlePool.claim({...scope,environment:'another'})).toBeUndefined();
      expect(idlePool.claim({...scope,userId:'another'})).toBeUndefined();
      expect(idlePool.claim({...scope,path:'elsewhere'})).toBeUndefined();
      const first=idlePool.claim(scope)!;
      expect(first).toBeDefined();
      expect(idlePool.claim(scope)).toBeUndefined();
      used.add(starts[0]);
      first.release();
      await vi.waitFor(()=>expect(starts.length).toBe(3));
      await idlePool.warm(scope);
      const second=idlePool.claim(scope)!;
      const third=idlePool.claim(scope)!;
      expect(new Set([first.sessionId,second.sessionId,third.sessionId]).size).toBe(3);
      expect(idlePool.claim(scope)).toBeUndefined();
      second.release();third.release();
      await idlePool.warm(scope);
      const batch=await app.inject({method:'POST',url:'/api/sessions/prepare',headers:{cookie},payload:{
        project_id:'project-1',project_path:projectPath,cli_type:'codex',environment_id:'native',count:50}});
      expect(batch.json()).toEqual({ready:true,count:50});
      const before=starts.length;
      const claimed=await Promise.all(Array.from({length:50},async()=>idlePool.claim(scope)));
      expect(starts).toHaveLength(before);
      try{
        expect(claimed.every(Boolean)).toBe(true);
        expect(new Set(claimed.map(lease=>lease!.sessionId)).size).toBe(50);
        expect(idlePool.claim(scope)).toBeUndefined();
      }finally{for(const lease of claimed)lease?.release();}
      await idlePool.warm(scope);
    }finally{await closeIdlePool();}
    expect(removed.sort()).toEqual(starts.slice(1).sort());
    expect(calls.some(m=>m==='turn/start'||m==='thread/inject_items')).toBe(false);
    expect(idlePool.claim(scope)).toBeUndefined();
  });

  async function controlledIdlePool() {
    const {idlePool,closeIdlePool}=await import('../src/services/agents/codex/idle-pool.js');
    const scope={projectId:'project-1',path:projectPath,userId:adminId,environment:'native'};
    let running=0,peak=0,unblock!:()=>void;
    const gate=new Promise<void>(resolve=>{unblock=resolve;});
    const starts:string[]=[];
    vi.spyOn(codexStream,'withCodexConnection').mockImplementation(async action=>{
      const id=crypto.randomUUID();let effort:string|undefined;
      return action(async(method,args:any)=>{
        if(method==='thread/start'){
          starts.push(id); effort=args?.config?.model_reasoning_effort;
          peak=Math.max(peak,++running);
          await gate;
          running--;
        }
        if(method==='thread/queue/list')return {data:[]};
        if(method==='thread/turns/list')throw new codexStream.CodexRpcError('thread '+id+' is not materialized yet');
        return {thread:{id,cwd:projectPath,model:args?.model??'alpha',reasoningEffort:effort,status:{type:'idle'}}};
      },{closed:new Promise(()=>{}),userAgent:null});
    });
    return {idlePool,closeIdlePool,scope,unblock,starts,peak:()=>peak};
  }

  it('prioritizes an explicit reservation over background replenishment', async () => {
    const {idlePool,closeIdlePool,scope,unblock,starts}=await controlledIdlePool();
    try {
      unblock();
      expect(await idlePool.warm(scope,50)).toBe(true);
      const leases=Array.from({length:50},()=>idlePool.claim(scope)!);
      leases.forEach(lease=>lease.release());
      await vi.waitFor(()=>expect(starts).toHaveLength(100),{timeout:10000});
      const other={...scope,preference:{model:'alpha',effort:'medium'}};
      expect(await idlePool.warm(other,15)).toBe(true);
      const prepared=Array.from({length:15},()=>idlePool.claim(other));
      try {
        expect(prepared.every(Boolean)).toBe(true);
        expect(new Set(prepared.map(lease=>lease!.sessionId)).size).toBe(15);
        expect(starts).toHaveLength(115);
      } finally {
        for(const lease of prepared)lease?.release();
      }
    } finally {
      await closeIdlePool();
    }
  });

  it('queues independent preparation requests behind three starts and shrinks a replenished burst', async () => {
    const {idlePool,closeIdlePool,scope,unblock,starts,peak}=await controlledIdlePool();
    try{
      const other={...scope,preference:{model:'alpha',effort:'medium'}};
      const first=idlePool.warm(scope,6);
      await vi.waitFor(()=>expect(starts).toHaveLength(3));
      const second=idlePool.warm(other);
      expect(idlePool.claim(other)).toBeUndefined();
      unblock();
      expect(await Promise.all([first,second])).toEqual([true,true]);
      const leases=Array.from({length:6},()=>idlePool.claim(scope)!);
      expect(new Set(leases.map(l=>l.sessionId)).size).toBe(6);
      for(const lease of leases)lease.release();
      await vi.waitFor(()=>expect(starts.length).toBeGreaterThanOrEqual(13));
      expect(peak()).toBe(3);
      const now=Date.now();
      vi.spyOn(Date,'now').mockReturnValue(now+31_000);
      const remaining=idlePool.claim(scope)!;
      expect(remaining).toBeDefined();
      expect(idlePool.claim(scope)).toBeUndefined();
      const before=starts.length;
      const closed=closeIdlePool();
      remaining.release();
      await closed;
      await new Promise(resolve=>setImmediate(resolve));
      await new Promise(resolve=>setImmediate(resolve));
      expect(starts).toHaveLength(before);
      expect(idlePool.claim(scope)).toBeUndefined();
    }finally{unblock();await closeIdlePool();}
  });

  it('requires a ready standby, never launching inline on a miss or persisting a guessed identity',async()=>{
    const pool=getAgent('codex').launch.idlePool!;
    const warm=vi.spyOn(pool,'warm').mockResolvedValue(true);
    const claim=vi.spyOn(pool,'claim').mockReturnValue(undefined);
    const start=vi.spyOn(sessionManager,'spawnSession').mockResolvedValue(undefined);
    const payload={project_id:'project-1',project_path:projectPath,mode:'session',cli_type:'codex',environment_id:'native'};
    const prepare=(headers:{cookie:string})=>app.inject({method:'POST',url:'/api/sessions/prepare',headers,payload});
    const outsider=createUser({username:'not-the-owner',password:'password1',role:'member'});
    expect((await prepare({cookie:'agentmanager_session='+createAuthSession(outsider.id)})).statusCode).toBe(403);
    expect(warm).not.toHaveBeenCalled();
    const ready=await prepare({cookie});
    expect(ready.json()).toEqual({ready:true,count:1});
    expect(warm).toHaveBeenCalledWith(expect.objectContaining({projectId:'project-1',userId:adminId,path:projectPath,environment:'native'}),1);
    const miss=await app.inject({method:'POST',url:'/api/sessions',headers:{cookie},payload:{...payload,require_prepared:true}});
    expect(miss.statusCode).toBe(409);
    expect(claim).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
    expect(getDb().prepare('SELECT id FROM sessions').all()).toEqual([]);
  });

  it('rolls back creation when startup preferences cannot be persisted',async()=>{
    getDb().exec("CREATE TRIGGER fail_name BEFORE INSERT ON user_ui_state WHEN NEW.key='project:project-1' BEGIN SELECT RAISE(ABORT,'cannot store name'); END");
    const launch=vi.spyOn(sessionManager,'spawnSession').mockResolvedValue(undefined);
    const response=await app.inject({method:'POST',url:'/api/sessions',headers:{cookie},
      payload:{project_id:'project-1',project_path:projectPath,mode:'session',cli_type:'codex',tab_name:'one',allow_private_knowledge:false}});
    expect(response.statusCode).toBe(500);
    expect(launch).not.toHaveBeenCalled();
    expect(getDb().prepare("SELECT id FROM sessions WHERE project_id='project-1'").all()).toEqual([]);
  });

  it('acknowledges an idle managed agent before the native thread is ready and reports failure', async () => {
    let rejectLaunch!: (error:Error)=>void;
    const adapter = getAgent('claude');
    vi.spyOn(adapter.launch, 'prepare').mockImplementationOnce(async () =>
      new Promise((_resolve,reject) => { rejectLaunch = reject; }));
    const response = await app.inject({method:'POST',url:'/api/sessions',headers:{cookie},
      payload:{project_id:'project-1',project_path:projectPath,mode:'session',cli_type:'claude',background_start:true}});
    try {
      expect(response.statusCode).toBe(202);
      expect(response.json().session).toMatchObject({status:'launching',agent:{sessionHost:'managed'}});
      expect(sessionManager.getSession(response.json().session.id)?.status).toBe('launching');
    } finally {
      await vi.waitFor(() => expect(rejectLaunch).toBeDefined());
      rejectLaunch(new Error('fixture native startup failure'));
    }
    await vi.waitFor(() => expect(sessionManager.getSession(response.json().session.id)?.status).toBe('failed'));
  });

  it('keeps empty and healthy records visible when one native runtime is unavailable',async()=>{
    vi.spyOn(previews,'readConversationPreview').mockResolvedValue(null);
    vi.spyOn(agentSession,'readAgentRuntime').mockRejectedValue(new Error('Thread has no history yet'));
    const insert=getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,native_session_id,created_by_user_id) VALUES(?,'project-1',?,'running','codex',?,?)");
    insert.run('empty','','unstarted-native',adminId);insert.run('healthy','Existing work',null,adminId);
    const response=await app.inject({url:'/api/sessions?project_id=project-1',headers:{cookie}});
    expect(response.statusCode).toBe(200);
    expect(response.json().sessions).toEqual(expect.arrayContaining([expect.objectContaining({id:'empty',task:''}),expect.objectContaining({id:'healthy'})]));
    expect(response.json().sessions.find((s:{id:string})=>s.id==='empty')).not.toHaveProperty('agent_runtime');
  });

  it.each(['codex','claude'])('publishes scoped %s native subagents and rechecks the parent binding before returning replies', async (agent) => {
    const other = createUser({username: 'another-member', password: 'password1', role: 'member'});
    const otherCookie = `agentmanager_session=${createAuthSession(other.id)}`;
    const port = getAgent(agent).nativeChildren!;
    const list = vi.spyOn(port, 'list').mockResolvedValue([{id: 'child', parent_id: null, name: 'Ada', role: null, model: null, status: 'running', updated_at: null}]);
    const replies = vi.spyOn(port, 'recentReplies').mockImplementation(async (_context, id) => id === 'child' ? ['Found'] : null);
    const insert = getDb().prepare("INSERT INTO sessions(id,project_id,task,mode,status,cli_type,native_session_id,created_by_user_id) VALUES(?,'project-1','','session','running',?,'root',?)");
    insert.run('parent', agent, adminId);
    insert.run('unsupported', agent, adminId);
    getDb().prepare("UPDATE sessions SET native_session_id=NULL WHERE id='unsupported'").run();
    const url = '/api/sessions/parent/native-children';
    expect(await app.inject({url, headers: {cookie: otherCookie}})).toMatchObject({statusCode: 404});
    expect(list).not.toHaveBeenCalled();
    const accessible = await app.inject({url, headers: {cookie}});
    expect(accessible.statusCode).toBe(200);
    expect(accessible.json()).toMatchObject({children: [{id: 'child', status: 'running'}]});
    expect((await app.inject({url: url+'?child_id=child', headers: {cookie}})).json()).toEqual({replies: ['Found']});
    expect((await app.inject({url: url+'?child_id=foreign', headers: {cookie}})).statusCode).toBe(404);
    expect((await app.inject({url: '/api/sessions/unsupported/native-children', headers: {cookie}})).statusCode).toBe(409);
    replies.mockImplementationOnce(async () => {
      getDb().prepare("UPDATE sessions SET native_session_id='new-root' WHERE id='parent'").run();
      return ['Stale'];
    });
    expect((await app.inject({url: url+'?child_id=child', headers: {cookie}})).statusCode).toBe(404);
    const search = buildAgentDocsApiSearch(app);
    expect(search.search(`查看 ${getAgent(agent).descriptor.label} 原生子 Agent`, {agent_api: 'read'}, 1)[0]?.endpoint_id)
      .toBe('GET /api/sessions/:id/native-children');
  });

  it('rejects a project_id paired with a different filesystem path', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie },
      payload: {
        project_id: 'project-1',
        project_path: join(projectPath, 'not-the-registered-root'),
        mode: 'session',
        task: 'Terminal',
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'project_path does not match project_id' });
    expect((getDb().prepare('SELECT COUNT(*) AS count FROM sessions').get() as { count: number }).count).toBe(0);
  });

  it('rejects the retired shell before inserting a record', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie },
      payload: {
        project_id: 'project-1',
        project_path: projectPath,
        mode: 'terminal',
        task: 'Terminal',
      },
    });

    expect(response.statusCode).toBe(400);
    expect(getDb().prepare('SELECT count(*) FROM sessions').pluck().get()).toBe(0);
  });

  it.each([
    {title:'replaces a stale environment default',env:{ANTHROPIC_MODEL:'opus'},models:['sonnet'],defaultModel:'sonnet'},
    {title:'keeps an explicitly selected default',env:{ANTHROPIC_MODEL:'opus'},models:['sonnet','opus'],defaultModel:'sonnet',selected:'sonnet'},
    {title:'retains a matching environment default',env:{ANTHROPIC_MODEL:'sonnet'},models:['sonnet','opus'],defaultModel:'sonnet'},
  ])('normalizes the native Claude Provider before a managed session starts: $title', async ({env:environment,models,defaultModel,selected}) => {
    vi.stubEnv('ANTHROPIC_MODEL',environment.ANTHROPIC_MODEL);
    updateNativeClaudeProvider({apiKey:'fixture-native-token',fields:{baseUrl:'https://native.example',models,...selected?{defaultModel:selected}:{}}});
    const provider=nativeClaudeProviderState();
    expect(provider.models).toEqual(models);
    expect(provider.defaultModel).toBe(defaultModel);
    vi.spyOn(sessionManager, 'spawnSession').mockResolvedValue(undefined);
    const response = await app.inject({
      method: 'POST',
      url: '/api/sessions',
      headers: { cookie },
      payload: {
        project_id: 'project-1',
        project_path: projectPath,
        mode: 'session',
        cli_type: 'claude',
        environment_id: 'anthropic',
        task: 'Reply exactly OK.',
      },
    });

    expect(response.statusCode).toBe(200);
    const sessionId = response.json().session.id as string;
    expect(getDb().prepare('SELECT agent_environment_id FROM sessions WHERE id=?').get(sessionId)).toEqual({
      agent_environment_id: 'claude-provider:anthropic',
    });
    expect(sessionManager.spawnSession).toHaveBeenCalledWith(
      sessionId, projectPath, 'Reply exactly OK.', 'claude',
      undefined, undefined, adminId,
    );
  });

  it('keeps the regular session list scoped to the current admin account', async () => {
    const otherAdmin = createUser({ username: 'other-session-admin', password: 'password2', role: 'admin' });
    const insert = getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES (?, 'project-1', ?, 'running', 'session', 'claude', ?)
    `);
    insert.run('own-session', 'Own work', adminId);
    insert.run('other-session', 'Other admin work', otherAdmin.id);
    getDb().prepare("UPDATE sessions SET updated_at='2026-08-05 06:30:00' WHERE id='own-session'").run();

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().sessions).toEqual([
      expect.objectContaining({
        id: 'own-session',
        last_activity_at: '2026-08-05T06:30:00Z',
        content_summary: 'Own work',
      }),
    ]);
  });

  it('lists every runtime for the requested project without mixing in other projects', async () => {
    const insert = getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES (?, ?, ?, 'completed', ?, ?, ?)
    `);
    insert.run('claude-session', 'project-1', 'Review API', 'session', 'claude', adminId);
    insert.run('codex-session', 'project-1', 'Implement agents', 'session', 'codex', adminId);
    insert.run('future-session', 'project-1', 'Run migration', 'session', 'codex', adminId);
    getDb().prepare('INSERT INTO projects (id, name, path, owner_id) VALUES (?, ?, ?, ?)')
      .run('project-2', 'Other project', join(projectPath, 'other'), adminId);
    insert.run('other-project-session', 'project-2', 'Do not show', 'session', 'claude', adminId);

    const response = await app.inject({
      method: 'GET',
      url: '/api/sessions?project_id=project-1',
      headers: { cookie },
    });

    expect(response.statusCode).toBe(200);
    const ids = response.json().sessions.map((session: { id: string }) => session.id);
    expect(ids).toHaveLength(3);
    expect(ids).toEqual(expect.arrayContaining([
      'future-session',
      'codex-session',
      'claude-session',
    ]));
  });

  it('exposes the configured account name for bound Codex and Claude sessions', async () => {
    const codex = await saveCodexEnvironment({
      name: 'Review account', connection: { username: 'review', port: 22 }, allowed_user_ids: [adminId],
    });
    vi.spyOn(accountTransport,'ensureAccountTransport').mockResolvedValue({socket:'/tmp/codex-managed-account.sock',home:projectPath});
    vi.spyOn(codexStream,'createStreamingCodexThread').mockResolvedValue('019ff001-2222-7222-8222-222222222222');
    vi.spyOn(getAgent('codex').stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond() { return false; }}));
    vi.spyOn(getAgent('codex').runtime,'read').mockResolvedValue({state:'idle'} as any);
    createClaudeProvider({ id: 'fixture', name: 'Claude Gateway', apiKey: 'fixture-token',
      fields: { baseUrl: 'https://fixture.example', models: ['fixture-model'] } });
    const created = await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie }, payload: {
      project_id: 'project-1', project_path: projectPath, cli_type: 'codex', environment_id: codex.id,
    } });
    expect(created.statusCode).toBe(200);
    expect(created.json().session).toHaveProperty('agent_account_label', 'Review account');
    const insert = getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, agent_environment_id, created_by_user_id)
      VALUES (?, 'project-1', 'Review', 'completed', ?, ?, ?, ?)
    `);
    insert.run('bound-codex', 'session', 'codex', codex.id, adminId);
    insert.run('bound-claude', 'session', 'claude', 'claude-provider:fixture', adminId);
    insert.run('unbound-claude', 'session', 'claude', null, adminId);
    insert.run('plain-terminal', 'terminal', 'codex', null, adminId);

    const response = await app.inject({ url: '/api/sessions?project_id=project-1', headers: { cookie } });
    expect(response.statusCode).toBe(200);
    const byId = new Map(response.json().sessions.map((session: { id: string }) => [session.id, session]));
    for (const [id, name] of [['bound-codex', 'Review account'], ['bound-claude', 'Claude Gateway']]) {
      expect(byId.get(id)).toHaveProperty('agent_account_label', name);
      const detail = await app.inject({ url: `/api/sessions/${id}`, headers: { cookie } });
      expect(detail.json().session).toHaveProperty('agent_account_label', name);
    }
    expect(byId.get('unbound-claude')).not.toHaveProperty('agent_account_label');
    expect(byId.get('plain-terminal')).not.toHaveProperty('agent_account_label');
    expect(response.body).not.toContain('fixture-token');

    const member = createUser({ username: 'session-codex-member', password: 'password1', role: 'member' });
    const memberCookie = `agentmanager_session=${createAuthSession(member.id)}`;
    getDb().prepare(`
      INSERT INTO sessions (id, task, status, mode, cli_type, agent_environment_id, created_by_user_id)
      VALUES ('restricted-codex', 'Review', 'completed', 'session', 'codex', ?, ?)
    `).run(codex.id, member.id);
    const detail = await app.inject({ url: '/api/sessions/restricted-codex', headers: { cookie: memberCookie } });
    expect(detail.statusCode).toBe(200);
    expect(detail.body).not.toContain('Review account');
    const memberList = await app.inject({ url: '/api/sessions', headers: { cookie: memberCookie } });
    expect(memberList.statusCode).toBe(200);
    expect(memberList.json().sessions).toEqual([expect.objectContaining({id:'restricted-codex'})]);
  });

  it('keeps healthy sessions visible when a Claude Provider-bound record is unavailable', async () => {
    const insert = getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, agent_environment_id, created_by_user_id)
      VALUES (?, 'project-1', ?, 'cancelled', 'session', ?, ?, ?)
    `);
    insert.run('healthy-codex', 'Keep working', 'codex', null, adminId);
    insert.run('orphaned-claude', 'Old Claude work', 'claude', 'claude-provider:removed', adminId);

    const response = await app.inject({
      url: '/api/sessions?project_id=project-1',
      headers: { cookie },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'healthy-codex' }),
      expect.objectContaining({ id: 'orphaned-claude' }),
    ]));
  });
});
