import ts from 'typescript';
import {posix} from 'node:path';
import {ConversationRetryManager} from '../src/services/conversation-retry.js';
import {engineAccessRoutes} from '../src/routes/engine-access.js';
import {effectiveSettings} from '../src/routes/settings.js';
import {targetSupportsQuota} from '../src/services/agents/scheduling.js';
import {attachManagedAgent,observeAgentConversation,detachManagedAgents,isManagedAgentActive} from '../src/services/agents/host.js';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {readdirSync,readFileSync,mkdtempSync,writeFileSync,rmSync,mkdirSync} from 'fs';
import {join} from 'path';import {tmpdir} from 'os';
import Fastify from 'fastify';
import {registerAgent,getAgent,agentContext,agentDescriptors,agentForSession} from '../src/services/agents/index.js';
import {capabilities,type AgentDefinition,type AgentAdapter,type AgentControls} from '../src/services/agents/types.js';
import {linkConversationInputs} from '../src/services/conversation-input-links.js';
import {readConversation} from '../src/services/conversation-reader.js';
import {loadRecentPromptContext} from '../src/services/prompt-context.js';
import {nativeConversationId} from '../src/services/session-identity.js';
import {sessionClients} from '../src/services/session-clients.js';
import {createTestDatabase} from './helpers/database.js';
import {getDb} from '../src/db/index.js';
import {authHook,createUser,createSession,userCanUseToolForProject} from '../src/auth.js';
import {sessionEnvironmentRoutes} from '../src/routes/session-environments.js';
import {agentRoutes} from '../src/routes/agent.js';
import {sessionRoutes} from '../src/routes/sessions.js';
import * as manager from '../src/services/session-manager.js';
import {canUseEnvironment,canControlEnvironment} from '../src/services/agents/environment-access.js';

it('declares context breakdown independently of native usage on each registered engine',()=>{
 for (const id of ['codex','claude','opencode','pi','deepseek','freehand']) {
   const engine=getAgent(id);
   expect(engine.descriptor.capabilities.contextBreakdown).toBe(true);
   expect(engine.telemetry.contextBreakdown).toBeTypeOf('function');
 }
 const unsupported=fixture('/unused');
 unsupported.descriptor.capabilities.contextBreakdown=true;
 expect(()=>registerAgent(unsupported)).toThrow('telemetry.contextBreakdown');
});

const controls=(native_id:string):AgentControls=>({model:'future-model',effort:'standard',provider:'future-provider',cwd:null,cli_version:null,engine_version:null,installed_cli_version:null,git:null,state:'idle',permission:null,approval:null,service_tier:null,usage:null,limits:[],usage_observed_at:null,models:[{model:'future-model',name:'Future model',description:'fixture',efforts:[{value:'standard',description:''}],defaultEffort:'standard'}],loaded:true,warning:null,native_id,checked_at:new Date().toISOString()});
function fixture(path:string):AgentAdapter {
 const decode=(record:any)=>({role:record.speaker as 'user'|'assistant',phase:record.speaker==='user'?'user' as const:'final' as const,text:record.body as string,timestamp:record.when as string});
 return {
  descriptor:{sessionHost:'managed',id:'fixture_agent',label:'Fixture Agent',capabilities:capabilities(['history','runtime','controls','model','launch','resume','input','stream','attachments']),presentation:{icon:'agent',color:'#123456'}},
  identity:{read:()=>null},history:{file:{locate:async()=>path,decode:entries=>[...entries].map(decode),project:bytes=>{const entry=JSON.parse(bytes.toString());return {message:decode(entry),recordType:'native_message',imagePaths:[]};},recordLimit:()=>512*1024,questionCall:()=>null,relevant:()=>true,turns:entries=>{const messages=[...entries].map(decode);return [{user:messages[0].text,assistant:messages[1].text}];}},read:async()=>null},
  runtime:{read:async context=>({source:'fixture_events',session_id:context.nativeId,state:'idle',last_activity_at:null,observed_at:new Date().toISOString(),reason:'fixture'}),subscribe:()=>()=>{}},
  controls:{read:async context=>controls(context.nativeId!),validate:async(_context,value)=>value as {model:string;effort:string},apply:vi.fn(async(_context,value)=>value)},
  telemetry:{read:async()=>({usage:null,observed_at:null})},statistics:{read:async()=>[]},quota:{read:async()=>{throw Error('unsupported');}},retry:{retryable:()=>false,inspect:async()=>{throw Error('unsupported');},start:async()=>{throw Error('unsupported');}},
  input:{submit:vi.fn(async()=>true)},stream:{observe:()=>Object.assign(()=>{},{respond:()=>{}})},
  lifecycle:{preflight:async()=>null,bind:async()=>{},compact:async()=>{},prepareFresh:async()=> 'opaque/new/thread',release:async()=>{},interrupt:async()=>{}},
  launch:{prepare:async()=>({nativeId:'opaque/thread:1'})},
 };
}
let unregister:(()=>void)|undefined;
afterEach(()=>{detachManagedAgents();unregister?.();unregister=undefined;vi.restoreAllMocks();});
describe('provider-neutral agent features',()=>{
 it('keeps native module imports and re-exports out of all platform services and shared routes',()=>{
   for(const area of ['services','routes']){
     const dir=new URL('../src/'+area+'/',import.meta.url);
     for(const file of readdirSync(dir,{recursive:true,encoding:'utf8'})){
       if(!file.endsWith('.ts')||file.startsWith('agents/'))continue;
       // Named provider endpoints keep the published URL and own wire schema.
       if(area==='routes'&&['claude-history.ts','codex-environments.ts','codex-management.ts','codex-provider-proxy.ts'].includes(file))continue;
       const source=readFileSync(new URL(file,dir),'utf8');
       expect(source,file).not.toMatch(/(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"][^'"]*\/agents\/[\w-]+\//);
     }
   }
 });
 it('keeps shared settings, API keys and live events independent of engine names',()=>{
   const engines=agentDescriptors().map(agent=>agent.id).join('|');
   const dispatch=new RegExp("(?:[!=]==?|case|\\?\\?|\\|\\|)\\s*['\"](?:"+engines+")['\"]");
   for(const path of ['../src/services/agents/management-store.ts','../src/services/agents/api-keys.ts',
     '../src/services/agents/provider-interop.ts','../src/services/agents/shared-api.ts',
     '../src/services/agents/api-upstreams.ts','../../dashboard/src/lib/websocket.ts',
     ...['SettingsModal','AiSourceFields','AgentManagementPanel'].map(file=>'../../dashboard/src/components/'+file+'.tsx')]){
     const source=readFileSync(new URL(path,import.meta.url),'utf8');
     expect(source.match(dispatch)?.[0],path).toBeUndefined();
   }
 });
 it('rejects incomplete account switching declarations',()=>{
   const adapter=fixture('/unused');
   adapter.descriptor.environmentSelector='provider';
   expect(()=>registerAgent(adapter)).toThrow('environment.session');
   delete adapter.descriptor.environmentSelector;
   adapter.environment={canUse:()=>true,canControl:()=>false};
   adapter.launch.supportsAccountTransfer=true;
   expect(()=>registerAgent(adapter)).toThrow('launch.transferEnvironments');
 });
 it('keeps engine identifiers and adapter imports out of common launch and access paths',()=>{
  const files=[
   '../src/services/session-tab-usage.ts','../../dashboard/src/lib/websocket.ts','../../dashboard/src/components/AgentGuide.tsx',
   '../src/services/usage-queries.ts','../src/services/usage-query-worker.ts',
   ...['sessions','engine-access','session-environments','agent','scheduled-tasks','projects','stream','events','history-search','files','agent-feedback','tab-share'].map(name=>'../src/routes/'+name+'.ts'),
   ...['agent-launch','ai-source','ai-source-discovery','ai-sandbox','provider-report-worker','scheduled-task-runner','agents/scheduling','agents/background-model','engine-transfer','platform-ai/channel-session',
    'platform-ai/channel-tabs','platform-ai/agents','user-daily-usage'].map(name=>'../src/services/'+name+'.ts'),
   '../../dashboard/src/App.tsx',
   ...['ProjectView','ChannelWorkspace','ScheduledTaskEditor','ProjectSessionCreateDialog','AgentProviderStatuses','SessionAccountStatus','ConversationEnvironmentSelector','ConversationControls','ProviderModelsExpansion','SessionConversation','SharedTabPage'].map(name=>'../../dashboard/src/components/'+name+'.tsx'),
  ];
  const engines=new Set(agentDescriptors().map(agent=>agent.id));
  for(const file of files){
   const source=readFileSync(new URL(file,import.meta.url),'utf8');
   if(file.endsWith('.tsx')){
    expect(source,file).not.toMatch(/(?:from\s*|import\s*\(\s*)['"][^'"]*\/(?:Codex|Claude)[\w-]*(?:\.js)?['"]|\bapi\.(codex|claude)Environments\b/);
   }
   const literals=Array.from(source.matchAll(/['"]([a-z][a-z0-9_-]*)['"]/g),match=>match[1]);
   expect(literals.filter(id=>engines.has(id)),file).toEqual([]);
   if(!file.endsWith('/agent-launch.ts'))expect(source,file).not.toMatch(/\bspawnSession\s*\(/);
   expect(source,file).not.toMatch(/\/agents\/[\w-]+\//);
  }
 });
 it('resolves the active engine before legacy CLI and native identity fields',()=>{
   expect(agentContext({agent_id:'pi',cli_type:'claude',native_session_id:'opaque:1'}).nativeId).toBe('opaque:1');
   expect(agentForSession({agent_id:'pi',cli_type:'claude'}).descriptor.id).toBe('pi');
   expect(agentForSession({codex_session_id:'legacy'}).descriptor.id).toBe('codex');
 });
 it('routes environment actions through the registered adapter with opaque IDs and access checks',async()=>{
  const database=createTestDatabase(),app=Fastify();
  try {
   const adapter=fixture('/unused');
   const target='Tenant_42:region.alpha', change=vi.fn(async()=>({ok:true as const}));
   const catalog=()=>({models:controls('id').models,state:'ready' as const,default_model:'future-model',checked_at:null});
   adapter.environment={canUse:id=>id===target,canControl:id=>id===target,session:{
     selector:'account',historyMode:'copy',list:()=>[{id:target,name:'Fixture',kind:'provider',enabled:true,can_control:true}],
     models:catalog,preflight:async()=>({ok:true,checks:[],models:catalog().models}),switch:change,
   }};
   adapter.launch.boundEnvironmentId=()=>target;
   unregister=registerAgent(adapter);
   const user=createUser({username:'env-admin',password:'password1',role:'admin'}),headers={cookie:'agentmanager_session='+createSession(user.id)};
   const other=createUser({username:'env-other',password:'password2',role:'admin'});
   getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('env-p','Adapters',?,?)").run(database.dir,user.id);
   getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id) VALUES('env-s','env-p','Task','running','session','fixture_agent','fixture_agent','opaque/thread:1',?)").run(user.id);
   app.addHook('onRequest',authHook);await app.register(sessionEnvironmentRoutes,{prefix:'/api'});
   const url='/api/sessions/env-s/environment';
   expect((await app.inject({url:url+'s',headers})).json()).toMatchObject({current:target,environments:[{id:target}]});
   expect((await app.inject({url:url+'s',headers:{cookie:'agentmanager_session='+createSession(other.id)}})).statusCode).toBe(404);
   for(const [method,suffix] of [['GET','models'],['POST','preflight']] as const){
     const read=(id:string)=>app.inject({headers,method,url:url+'s/'+encodeURIComponent(id)+'/'+suffix});
     expect((await read(target)).json().models[0].model).toBe('future-model');
     expect((await read('forbidden')).statusCode).toBe(403);
   }
   const apply=(id:string)=>app.inject({url,headers,method:'POST',payload:{environment_id:id,model:'future-model',effort:'standard',expected_native_id:'opaque/thread:1'}});
   expect((await apply('forbidden')).statusCode).toBe(403);
   expect((await apply('..')).statusCode).toBe(400);
   const stale=await app.inject({url,headers,method:'POST',payload:{environment_id:target,model:'future-model',effort:'standard',expected_native_id:'stale'}});
   expect(stale.statusCode).toBe(409);
   expect((await apply(target)).statusCode).toBe(200);
   expect(change).toHaveBeenCalledOnce();
  }finally{await app.close();database.cleanup();}
 });
 it('registers an agent with an opaque native ID and its own log syntax, without a vendor branch',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'agent-contract-')),path=join(dir,'history.log');
  try{
   writeFileSync(path,JSON.stringify({speaker:'user',body:'question',when:'2026-11-04T00:00:00Z'})+'\n'+JSON.stringify({speaker:'assistant',body:'answer',when:'2026-11-04T00:00:01Z'})+'\n');
   const adapter=fixture(path);unregister=registerAgent(adapter);
   const binding={agent_id:adapter.descriptor.id,cli_type:adapter.descriptor.id,native_session_id:'opaque/thread:1',codex_session_id:null,claude_session_id:null,project_path:dir};
   expect(nativeConversationId(binding)).toBe('opaque/thread:1');expect(agentContext(binding).nativeId).toBe('opaque/thread:1');
   expect(sessionClients()).toContainEqual({id:'fixture_agent',label:'Fixture Agent'});
   expect((await readConversation(binding)).messages.map(message=>message.text)).toEqual(['question','answer']);
   expect(await loadRecentPromptContext(binding,1)).toEqual([{user:'question',assistant:'answer'}]);
   expect(()=>registerAgent(adapter)).toThrow('already registered');
   expect(()=>getAgent('unknown_provider')).toThrow('Unknown agent');
  }finally{rmSync(dir,{recursive:true,force:true});}
 });
 it('uses the same HTTP controls, runtime and project authorization for a third provider',async()=>{
  const database=createTestDatabase(),app=Fastify(),path=join(database.dir,'future.log');
  try{
   writeFileSync(path,'');const adapter=fixture(path);unregister=registerAgent(adapter);
   const user=createUser({username:'adapter-admin',password:'password1',role:'admin'}),cookie=`agentmanager_session=${createSession(user.id)}`;
   getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('adapter-p','Adapters',?,?)").run(database.dir,user.id);
   getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,native_session_id,created_by_user_id) VALUES('adapter-s','adapter-p','Task','running','fixture_agent','opaque/thread:1',?)").run(user.id);
   vi.spyOn(manager,'isSessionActive').mockReturnValue(true);
   app.addHook('onRequest',authHook);await app.register(agentRoutes,{prefix:'/api'});await app.register(sessionRoutes,{prefix:'/api'});await app.register(sessionEnvironmentRoutes,{prefix:'/api'});
   expect(userCanUseToolForProject(user.id,'adapter-p','session','fixture_agent')).toBe(true);
   expect(getAgent('fixture_agent').commands).not.toHaveProperty('build');
   await manager.spawnSession('adapter-s',database.dir,'Fixture task', 'fixture_agent');expect(isManagedAgentActive('adapter-s')).toBe(true);
   const read=await app.inject({url:'/api/sessions/adapter-s/controls',headers:{cookie}});expect(read.statusCode).toBe(200);expect(read.json()).toMatchObject({agent:{id:'fixture_agent'},native_id:'opaque/thread:1',can_edit:true});
   const unavailable=await app.inject({url:'/api/sessions/adapter-s/environments',headers:{cookie}});
   expect(unavailable.statusCode).toBe(409);
   expect(unavailable.json().code).toBe('unsupported');
   const unsupported=await app.inject({url:'/api/sessions/adapter-s/context-breakdown',headers:{cookie}});
   expect(unsupported.statusCode).toBe(409);
   expect(unsupported.json().code).toBe('unsupported');
   expect(read.json().agent.capabilities).toMatchObject({immediateInput:false,followUpInput:false});
   const update=await app.inject({method:'PUT',url:'/api/sessions/adapter-s/controls',headers:{cookie},payload:{model:'future-model',effort:'standard'}});expect(update.statusCode).toBe(200);expect(adapter.controls.apply).toHaveBeenCalledOnce();
   const sent=await app.inject({method:'POST',url:'/api/sessions/adapter-s/input',headers:{cookie},payload:{input:'Continue',source:'conversation',client_id:'fixture-client'}});expect(sent.statusCode).toBe(202);expect(adapter.input.submit).toHaveBeenCalledOnce();
   expect(getDb().prepare('SELECT client_id FROM conversation_input_links WHERE session_id=?').get('adapter-s')).toEqual({client_id:'fixture-client'});
   const pastes=join(database.dir,'.agentmanager','pastes');mkdirSync(pastes,{recursive:true});const image=join(pastes,'fixture.png');writeFileSync(image,Buffer.from([137,80,78,71,13,10,26,10]));
   const attached=await app.inject({method:'POST',url:'/api/sessions/adapter-s/input',headers:{cookie},payload:{input:'确认',source:'conversation',client_id:'image-client',attachments:[{kind:'image',name:'fixture.png',path:image,offset:0}]}});expect(attached.statusCode).toBe(202);
   const linked=linkConversationInputs('adapter-s','opaque/thread:1',[{id:'native-image',sequence:0,role:'user',text:'[Image #1]确认',timestamp:null}]);expect(linked[0].client_id).toBe('image-client');
   const sessions=(await app.inject({url:'/api/sessions',headers:{cookie}})).json().sessions;expect(sessions[0]).toMatchObject({agent_id:'fixture_agent',native_session_id:'opaque/thread:1',agent_runtime:{source:'fixture_events',state:'idle'}});
   const providers=(await app.inject({url:'/api/agent/capabilities?view=agents',headers:{cookie}})).json().agents;expect(providers.some((agent:any)=>agent.id==='fixture_agent')).toBe(true);
   expect(sessions[0].agent.capabilities).toEqual(read.json().agent.capabilities);
   expect(providers.find((agent:any)=>agent.id==='fixture_agent').capabilities).toEqual(read.json().agent.capabilities);
   const other=createUser({username:'adapter-other',password:'password1'});expect((await app.inject({url:'/api/sessions/adapter-s/controls',headers:{cookie:`agentmanager_session=${createSession(other.id)}`}})).statusCode).toBe(404);
  }finally{await app.close();database.cleanup();}
 });
 it('creates a session without an initial task and still accepts explicit API tasks',async()=>{
  const database=createTestDatabase(),app=Fastify();
  try{
   const adapter=fixture(join(database.dir,'history'));unregister=registerAgent(adapter);
   const user=createUser({username:'empty-admin',password:'password1',role:'admin'}),headers={cookie:`agentmanager_session=${createSession(user.id)}`};
   getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('empty-p','Empty',?,?)").run(database.dir,user.id);
   app.addHook('onRequest',authHook);await app.register(sessionRoutes,{prefix:'/api'});
   const create=(task?:unknown)=>app.inject({method:'POST',url:'/api/sessions',headers,payload:{project_path:database.dir,project_id:'empty-p',mode:'session',cli_type:'fixture_agent',...(task===undefined?{}:{task})}});
   for(const task of [undefined,'','explicit requirement']){
    const response=await create(task);expect(response.statusCode).toBe(200);expect(response.json().session.task).toBe(task??'');
    expect(isManagedAgentActive(response.json().session.id)).toBe(true);
   }
   expect((await create({bad:true})).statusCode).toBe(400);
  }finally{await app.close();database.cleanup();}
 });
 it('reads service-backed history without requiring a local file or native CLI format',async()=>{
  const adapter=fixture('/not-a-local-file');adapter.history.file={...adapter.history.file!,locate:async()=>{throw Error('Local history must not be read');}};
  adapter.history.read=async()=>({messages:[{id:'remote-message',role:'assistant',text:'Remote reply',timestamp:null,phase:'final'}],has_more:false,available:true,reset:false,generation:'service'});
  unregister=registerAgent(adapter);expect((await readConversation({cli_type:'fixture_agent',native_session_id:'remote/session',project_path:null,codex_session_id:null,claude_session_id:null})).messages[0].text).toBe('Remote reply');
 });
 it('shares one service connection, forwards failures and detaches without recreating or submitting a native task',async()=>{
  const database=createTestDatabase();
  try{
   const adapter=fixture('/unused'),stop=vi.fn();let emit:Parameters<typeof adapter.stream.observe>[1],failure:Parameters<typeof adapter.stream.observe>[2];
   const observe=vi.spyOn(adapter.stream,'observe').mockImplementation((_context,send,onFailure)=>{emit=send;failure=onFailure;return Object.assign(stop,{respond:()=>{}});});
   unregister=registerAgent(adapter);getDb().prepare("INSERT INTO sessions(id,task,status,cli_type,native_session_id) VALUES('managed-stream','Fixture','running','fixture_agent','opaque/native')").run();
   const session=manager.getSession('managed-stream')!;attachManagedAgent(session);const first=vi.fn(),second=vi.fn(),onFailure=vi.fn();
   const one=observeAgentConversation(session,first,onFailure),two=observeAgentConversation(session,second);
   emit!({type:'queue',messages:[]});failure!('failed-turn',new Error('fixture'),false);
   expect(observe).toHaveBeenCalledOnce();expect(first).toHaveBeenCalledOnce();expect(second).toHaveBeenCalledOnce();expect(onFailure).toHaveBeenCalledOnce();
   one();two();expect(isManagedAgentActive(session.id)).toBe(true);expect(adapter.input.submit).not.toHaveBeenCalled();
   detachManagedAgents();expect(stop).toHaveBeenCalledOnce();expect(isManagedAgentActive(session.id)).toBe(false);
  }finally{detachManagedAgents();database.cleanup();}
 });
 it('requires dialogue but allows a service agent to omit CLI, file codecs and optional feature implementations',async()=>{
  const base=fixture('/unused');
  const minimal:AgentDefinition={descriptor:{...base.descriptor,capabilities:capabilities(['input','stream','history','runtime'])},
   history:{read:async()=>({messages:[],has_more:false,reset:false,available:true,generation:null})},runtime:{read:base.runtime.read},input:{submit:base.input.submit},stream:base.stream};
  unregister=registerAgent(minimal);expect(getAgent('fixture_agent').history.file).toBeUndefined();
  await expect(getAgent('fixture_agent').quota.read()).rejects.toMatchObject({code:'AGENT_FEATURE_UNSUPPORTED',feature:'quota'});
  unregister();unregister=undefined;minimal.descriptor.capabilities.input=false;expect(()=>registerAgent(minimal)).toThrow('conversation capability input');
 });
 it('uses quota capabilities for a third provider and preserves terminal-task restrictions',()=>{
  const database=createTestDatabase();
  try{
   const adapter=fixture('/unused');adapter.descriptor.capabilities.quota=true;unregister=registerAgent(adapter);
   getDb().prepare("INSERT INTO sessions(id,task,status,cli_type,mode) VALUES('quota-session','Task','completed','fixture_agent','session'),('quota-terminal','Terminal','completed','fixture_agent','terminal')").run();
   expect(targetSupportsQuota({target_type:'new',new_cli_type:'fixture_agent',new_mode:'session'})).toBe(true);
   expect(targetSupportsQuota({target_type:'new',new_cli_type:'fixture_agent',new_mode:'terminal'})).toBe(false);
   expect(targetSupportsQuota({target_type:'existing',target_session_id:'quota-session'})).toBe(true);
   expect(targetSupportsQuota({target_type:'existing',target_session_id:'quota-terminal'})).toBe(false);
  }finally{database.cleanup();}
 });
 it('rejects incomplete implementations at registration, before exposing capabilities',()=>{
  const adapter=fixture('/unused');delete (adapter as any).controls;
  expect(()=>registerAgent(adapter)).toThrow('Missing agent implementation');const malformed=fixture('/unused');malformed.history.file={} as any;expect(()=>registerAgent(malformed)).toThrow('history.file.locate');expect(agentDescriptors().some(agent=>agent.id==='fixture_agent')).toBe(false);
 });
 it('uses the optional environment contract without learning adapter-owned IDs',()=>{
  const database=createTestDatabase();
  try{
   const adapter=fixture('/unused');
   adapter.environment={canUse:(id,userId)=>id==='future-env:one'&&userId==='allowed',canControl:(id,userId)=>id==='future-env:one'&&userId==='controller'};
   unregister=registerAgent(adapter);
   expect(canUseEnvironment('fixture_agent','future-env:one','allowed')).toBe(true);
   expect(canUseEnvironment('fixture_agent','future-env:one','other')).toBe(false);
   expect(canControlEnvironment('future-env:one','controller','fixture_agent')).toBe(true);
   expect(canControlEnvironment('future-env:one','other','fixture_agent')).toBe(false);
  }finally{database.cleanup();}
 });
});

describe('input capabilities', () => {
  it('publishes each registered adapter’s immediate and after-turn paths independently', () => {
    const registered = agentDescriptors();
    expect(registered.map(a => a.id)).toEqual(expect.arrayContaining(['codex','claude','pi','opencode','deepseek','freehand']));
    for (const { id, capabilities } of registered) {
      const { input } = getAgent(id);
      expect(capabilities.immediateInput, id).toBe(input.supportsImmediate === true);
      expect(capabilities.followUpInput, id).toBe(input.supportsFollowUp === true);
      if (capabilities.cancelQueuedInput) expect(input.cancelQueued, id).toBeTypeOf('function');
    }
  });
  it('rejects an advertised cancellation without an implementation', () => {
    const adapter = fixture('/unused');
    adapter.descriptor.capabilities.cancelQueuedInput = true;
    expect(() => { unregister = registerAgent(adapter); }).toThrow('input.cancelQueued');
  });
  it('rejects effort controls without an apply port', () => {
    const adapter = fixture('/unused');
    adapter.descriptor.capabilities = capabilities(['history','runtime','input','stream','controls','effort']);
    const definition: AgentDefinition = { ...adapter, controls: {read: adapter.controls.read, validate: adapter.controls.validate} };
    expect(() => { unregister = registerAgent(definition); }).toThrow('controls.apply');
  });
});

it('requires the resume preparation method even for a reload-only adapter', () => {
  const candidate = fixture('/unused');
  Object.assign(candidate.descriptor.capabilities, {reload: true, launch: false, resume: false});
  let dispose: (() => void) | undefined;
  try {
    expect(() => { dispose = registerAgent({...candidate, launch: {}}); }).toThrow(/launch.prepare/);
  } finally { dispose?.(); }
});

it('classifies retry failures using the registered adapter even with a custom inspector',()=>{
 const database=createTestDatabase();
 let retries:ConversationRetryManager|undefined;
 try{
  const candidate=fixture('/unused');
  candidate.descriptor.capabilities.retry=true;
  candidate.retry.retryable=error=>error==='transient';
  unregister=registerAgent(candidate);
  const db=getDb();
  for(const engine of ['claude','fixture_agent'])db.prepare("INSERT INTO sessions(id,task,status,agent_id,cli_type,native_session_id) VALUES(?,'Test','running',?,?,'same')").run(engine,engine,engine);
  retries=new ConversationRetryManager(db,{allowed:()=>true,inspect:vi.fn()});
  retries.failure('fixture_agent','user','same','first','transient',false);
  expect(db.prepare("SELECT session_id FROM conversation_retries").all()).toEqual([{session_id:'fixture_agent'}]);
 }finally{retries?.close();database.cleanup();}
});
it('observes the correct session even with another engine using the same native id',()=>{
 const database=createTestDatabase();
 let retries:ConversationRetryManager|undefined;
 try{
  const candidate=fixture('/unused'),observed:string[]=[];
  candidate.descriptor.capabilities.retry=true;
  candidate.stream.observe=context=>{observed.push(context.session.id!);return Object.assign(()=>{},{respond:()=>{}});};
  unregister=registerAgent(candidate);
  const db=getDb();
  for(const engine of ['claude','fixture_agent'])db.prepare("INSERT INTO sessions(id,task,status,agent_id,cli_type,native_session_id) VALUES(?,'Test','running',?,?,'same')").run(engine,engine,engine);
  retries=new ConversationRetryManager(db,{allowed:()=>true});
  retries.monitor('fixture_agent','user','same');
  expect(observed).toEqual(['fixture_agent']);
 }finally{retries?.close();database.cleanup();}
});
it('discovers registered command settings and drops unknown keys',()=>{
 const candidate=fixture('/unused');
 candidate.descriptor.launchCommand='fixture-runner';
 candidate.commands={permissions:command=>command};
 unregister=registerAgent(candidate);
 const settings=effectiveSettings([{key:'session_unknown_command',value:'ignored'}]);
 expect(settings.session_fixture_agent_command).toBe('fixture-runner');
 expect(settings).not.toHaveProperty('session_unknown_command');
});
it('lists and updates registered grants with user and settings permissions',async()=>{
 const database=createTestDatabase(),app=Fastify();
 try{
  const candidate=fixture('/unused'),id='fixture:account';
  const {environmentUserOverride}=await import('../src/services/agents/environment-access.js');
  candidate.environment={grantTargets:()=>[{id,name:'Fixture',enabled:true,kind:'account'}],
   canUse:(_,u)=>environmentUserOverride(id,u)??false,canControl:(_,u)=>environmentUserOverride(id,u,'control')??false};
  unregister=registerAgent(candidate);
  const admin=createUser({username:'grant-admin',password:'password1',role:'admin'});
  const member=createUser({username:'grant-user',password:'password2',role:'member'});
  const headers={cookie:'agentmanager_session='+createSession(admin.id)};
  const url='/api/users/'+member.id+'/codex-environments';
  app.addHook('onRequest',authHook);await app.register(engineAccessRoutes,{prefix:'/api'});
  const read=async()=> (await app.inject({url,headers})).json().environments.find((row:any)=>row.id===id);
  expect(await read()).toMatchObject({agent_id:'fixture_agent',effective:false});
  const payload={entries:[{id,access:'use'}]};
  expect((await app.inject({url,method:'PUT',headers:{cookie:'agentmanager_session='+createSession(member.id)},payload})).statusCode).toBe(403);
  expect((await app.inject({url,method:'PUT',headers,payload})).statusCode).toBe(200);
  expect(await read()).toMatchObject({effective:true,can_control:false});
 }finally{await app.close();database.cleanup();}
});

it('prevents shared modules and other adapters from importing native implementations, including via helpers',()=>{
 const root=new URL('../src/services/agents/',import.meta.url);
 const engines=new Set(agentDescriptors().map(a=>a.id));
 const violations:string[]=[];
 for(const file of readdirSync(root,{recursive:true,encoding:'utf8'})){
  if(!file.endsWith('.ts')||['index.ts','auxiliary-clients.ts'].includes(file))continue;
  const source=readFileSync(new URL(file,root),'utf8');
  for(const {fileName} of ts.preProcessFile(source,true,true).importedFiles){
   if(!fileName.startsWith('.'))continue;
   const [owner]=posix.join(posix.dirname(file),fileName).split('/');
   if(engines.has(owner)&&file.split('/')[0]!==owner)violations.push(file+' -> '+fileName);
  }
 }
 expect(violations).toEqual([]);
});
it('keeps provider HTTP operations, native events and initial input policy out of shared controls',()=>{
 for(const [path,pattern] of [
  ['../../dashboard/src/components/AgentManagementPanel.tsx',/api\.\w+Environments\b|\/codex\/environments|useCodexAccountQuota|Grok 订阅|Gemini 订阅|\.authentication\.method\.startsWith/],
  ['../../dashboard/src/components/launch-widgets.ts',/initialClientId/],
  ['../src/services/conversation-interactions.ts',/item\/tool\/|request_user_input_async/],
  ['../src/services/conversation-question-reply.ts',/My request for Codex/],
  ['../src/services/conversation-retry.ts',/codex_session_id|retryableConversationError/],
 ] as const) expect(readFileSync(new URL(path,import.meta.url),'utf8'),path).not.toMatch(pattern);
});

it('runs a registered engine through creation, input, account selection, retry, reload, compaction and deletion',async()=>{
 const database=createTestDatabase(),app=Fastify();
 let retries:ConversationRetryManager|undefined;
 try {
  const path=join(database.dir,'seventh.log'),native='opaque/thread:1';
  writeFileSync(path,'');
  const adapter=fixture(path),engine=adapter.descriptor.id;
  const {unlinkSync}=await import('node:fs');
  const attempts:string[]=[];
  Object.assign(adapter.descriptor.capabilities,{retry:true,reload:true,compact:true,statistics:true});
  adapter.identity.purgeHistory=async()=>unlinkSync(path);
  adapter.input.submit=async(_ctx,text)=>{
   writeFileSync(path,JSON.stringify({speaker:'user',body:text,when:'2026-11-04T00:00:00Z'})+'\n'+
    JSON.stringify({speaker:'assistant',body:'done',when:'2026-11-04T00:00:01Z'})+'\n');
   return true;
  };
  adapter.environment={canUse:()=>true,canControl:()=>true,session:{
   selector:'provider',historyMode:'copy',
   list:()=>[{id:'target',kind:'provider',name:'Fixture',enabled:true,can_control:true}],
   models:()=>({models:controls(native).models,state:'ready',default_model:'future-model',checked_at:null}),
   preflight:async()=>({ok:true,checks:[]}),
   switch:async(session,_user,id,preference)=>{
    if(preference?.provider!=='selected')throw Error('Missing model provider');
    getDb().prepare('UPDATE sessions SET agent_environment_id=? WHERE id=?').run(id,session.id);
    return {ok:true};
   },
  }};
  adapter.launch.boundEnvironmentId=session=>session.agent_environment_id??'original';
  adapter.lifecycle.compact=vi.fn(async()=>{});
  adapter.statistics.read=vi.fn(async()=>[]);
  let retried:string|undefined;
  adapter.retry={
   retryable:error=>error==='temporary',
   inspect:async()=>({state:'idle',queued:false,turn:{id:retried?'again':'failed',status:retried?'completed':'failed',
    retryable:!retried,has_final:!!retried,user_client_ids:retried?[retried]:[]}}),
   start:async(context,_failed,client)=>{
    attempts.push(context.session.id!);retried=client;return 'again';
   },
  };
  unregister=registerAgent(adapter);
  const user=createUser({username:'lifecycle-admin',password:'password1',role:'admin'});
  const headers={cookie:'agentmanager_session='+createSession(user.id)};
  const db=getDb();
  db.prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('life','Lifecycle',?,?)").run(database.dir,user.id);
  app.addHook('onRequest',authHook);
  for(const plugin of [sessionRoutes,agentRoutes,sessionEnvironmentRoutes])await app.register(plugin,{prefix:'/api'});
  const create=await app.inject({method:'POST',url:'/api/sessions',headers,payload:{
   project_id:'life',project_path:database.dir,mode:'session',cli_type:engine,client_id:'initial'}});
  expect(create.statusCode,create.body).toBe(200);
  const id=create.json().session.id,url='/api/sessions/'+id;
  const post=(suffix:string,payload:object)=>app.inject({method:'POST',url:url+suffix,headers,payload});
  const send=await post('/input',{source:'conversation',client_id:'question',input:'hello'});
  expect(send.statusCode,send.body).toBe(202);
  const change=await post('/environment',{environment_id:'target',expected_native_id:native,provider:'selected',model:'future-model',effort:''});
  expect(change.statusCode,change.body).toBe(200);
  expect(manager.getSession(id)?.agent_environment_id).toBe('target');
  const reload=await post('/reload',{});
  expect(reload.statusCode,reload.body).toBe(200);
  const history=await app.inject({url:url+'/conversation',headers});
  expect(history.statusCode,history.body).toBe(200);
  expect(history.json().messages.map((m:any)=>m.text)).toEqual(['hello','done']);
  expect(adapter.statistics.read).toHaveBeenCalled();
  const compact=await post('/compact',{expected_native_id:native});
  expect(compact.statusCode,compact.body).toBe(200);
  expect(adapter.lifecycle.compact).toHaveBeenCalledOnce();
  db.prepare("INSERT INTO sessions(id,task,status,agent_id,cli_type,native_session_id) VALUES('other','Test','completed','claude','claude',?)").run(native);
  retries=new ConversationRetryManager(db,{allowed:()=>true});
  vi.useFakeTimers();
  retries.failure(id,user.id,native,'failed','temporary',false);
  await vi.advanceTimersByTimeAsync(10001);
  vi.useRealTimers();
  expect(attempts).toEqual([id]);
  retries.close();
  await manager.killSession(id);
  const removed=await manager.purgeSessionRecord(id);
  expect(removed).toMatchObject({ok:true});
  expect(manager.getSession(id)).toBeFalsy();
  expect(manager.getSession('other')).toBeTruthy();
  expect(()=>readFileSync(path)).toThrow();
 }finally{vi.useRealTimers();retries?.close();await app.close();database.cleanup();}
});
