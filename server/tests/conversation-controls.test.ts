import {initAccountStatus,collectAccountStatus} from '../src/services/agents/codex/account-status.js';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import Fastify,{type FastifyInstance} from 'fastify';
import websocket from '@fastify/websocket';
import {createServer,type Server} from 'http';
import {execFileSync} from 'child_process';
import {WebSocketServer} from 'ws';
import {mkdirSync,writeFileSync,appendFileSync} from 'fs';
import {join} from 'path';
import {createTestDatabase} from './helpers/database.js';
import {authHook,createUser,createSession,setProjectToolAccess} from '../src/auth.js';
import {getDb} from '../src/db/index.js';
import {agentDocsLaunch} from '../src/services/agent-docs.js';
import {agentDocsRoutes} from '../src/routes/agent-docs.js';
import {agentRoutes} from '../src/routes/agent.js';
import * as manager from '../src/services/session-manager.js';
import {prepareCodexModelRecovery,readConversationTelemetry,readModelPreference,saveModelPreference,readCodexModels} from '../src/services/agents/codex/controls.js';
import {saveCodexEnvironment} from '../src/services/agents/codex/environments.js';
import {rememberCodexProvider,runInCodexEngine} from '../src/services/agents/codex/engine-context.js';
import {getAgent} from '../src/services/agents/index.js';
import * as accountTransport from '../src/services/agents/codex/account-transport.js';
import {setRoleGrants,setUserRoles} from '../src/services/rbac.js';

const native='019ff001-9999-7999-8999-999999999999';
let app:FastifyInstance,server:Server,wss:WebSocketServer,cleanup:()=>void,cookie:string,owner:string,dir:string,log:string;
let inputs:any[],methods:string[],resumes:any[],active:boolean,loaded:boolean,fail:boolean,noModels:boolean,modelCatalogIds:string[],model:string,effort:string,tier:string,nativeCwd:string,catalogProvider:string|undefined;
const record=(type:string,payload:unknown)=>JSON.stringify({type,payload,timestamp:'2026-10-31T02:00:00Z'})+'\n';
beforeEach(async()=>{
  const fixture=createTestDatabase();initAccountStatus();cleanup=fixture.cleanup;dir=fixture.dir;vi.stubEnv('CODEX_HOME',dir);vi.stubEnv('AGENTMANAGER_CODEX_PROVIDER_ENGINES','');const socket=join(dir,'controls.sock');vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET',socket);
  writeFileSync(join(dir,'models_cache.json'),JSON.stringify({models:[{slug:'model-a',context_window:128000,input_modalities:['text','image'],release_date:'2026-01-01',private_token:'PRIVATE MODEL SECRET'}]}));
  mkdirSync(join(dir,'sessions'));log=join(dir,'sessions',`rollout-${native}.jsonl`);
  writeFileSync(log,record('turn_context',{model:'model-a',effort:'high',approval_policy:'never',sandbox_policy:{type:'workspace-write',private:'PRIVATE CONFIG'},service_tier:'priority'})+record('event_msg',{type:'token_count',info:{total_token_usage:{input_tokens:1000000,cached_input_tokens:900000,output_tokens:12000,total_tokens:1012000},last_token_usage:{input_tokens:11000,cached_input_tokens:9000,output_tokens:1000,total_tokens:12000},model_context_window:40000},rate_limits:{primary:{used_percent:25,window_minutes:10080,resets_at:1900000000},credits:{balance:'PRIVATE BALANCE'}}})+record('response_item',{type:'function_call_output',output:'PRIVATE TOOL OUTPUT'}));
  inputs=[];methods=[];resumes=[];active=false;loaded=true;fail=false;noModels=false;modelCatalogIds=[];model='model-a';effort='high';tier='default';nativeCwd='/project';catalogProvider=undefined;server=createServer();wss=new WebSocketServer({server});
  wss.on('connection',ws=>ws.on('message',bytes=>{const f=JSON.parse(bytes.toString());if(!f.method||!f.id)return;methods.push(f.method);let result:any={};
    if(f.method==='config/read'&&catalogProvider)result={config:{model_provider:catalogProvider}};
    if(f.method==='thread/read')result={thread:{id:native,status:{type:loaded?active?'active':'idle':'notLoaded'},model,reasoningEffort:effort,modelProvider:'openai',cwd:nativeCwd,cliVersion:'0.test'}};
    if(f.method==='model/list')result={data:[{model:'model-a',displayName:'Model A',supportedReasoningEfforts:[{reasoningEffort:'high'},{reasoningEffort:'max'}],defaultReasoningEffort:'high',serviceTiers:[{id:'priority',name:'Fast',description:'Faster requests'}]},{model:'model-b',displayName:'Model B',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'}],defaultReasoningEffort:'low'},{model:'hidden',displayName:'Hidden',hidden:true,supportedReasoningEfforts:[{reasoningEffort:'low'}]}]};
    if(f.method==='model/list'&&noModels)result={data:[]};
    if(f.method==='model/list'&&modelCatalogIds.length)result={data:modelCatalogIds.map(model=>({model,displayName:model,supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'}))};
    if(f.method==='thread/resume'){resumes.push(f.params);loaded=true;result={thread:{id:native,status:{type:'idle'}},serviceTier:tier};}
    if(f.method==='account/read')result={account:{type:'chatgpt',email:'fixture@example.invalid'}};
    if(f.method==='account/rateLimits/read')result={rateLimits:{primary:{usedPercent:30,windowDurationMins:10080,resetsAt:1900000000},credits:{balance:'PRIVATE BALANCE'}}};
    if(f.method==='thread/settings/update'){if(fail){ws.send(JSON.stringify({id:f.id,error:{message:'failed'}}));return;}model=f.params.model;effort=f.params.effort;if(f.params.serviceTier!==undefined)tier=f.params.serviceTier;}
    if(f.method==='turn/start'){inputs.push(f.params);if(fail){ws.send(JSON.stringify({id:f.id,error:{message:'failed'}}));return;}if(f.params.model)model=f.params.model;if(f.params.effort)effort=f.params.effort;}
    ws.send(JSON.stringify({id:f.id,result}));
  }));await new Promise<void>(r=>server.listen(socket,r));
  owner=createUser({username:'owner',password:'password1',role:'admin'}).id;cookie=`agentmanager_session=${createSession(owner)}`;
  getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES ('p','Project',?,?)").run(dir,owner);
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES ('s','p','Task','running','terminal','codex',?,?)").run(native,owner);
  vi.spyOn(manager,'isSessionActive').mockReturnValue(true);
  app=Fastify();await app.register(websocket);app.addHook('onRequest',authHook);await app.register(agentRoutes,{prefix:'/api'});await app.register(agentDocsRoutes,{prefix:'/api'});
});
afterEach(async()=>{await app.close();for(const ws of wss.clients)ws.terminate();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));vi.restoreAllMocks();vi.unstubAllEnvs();cleanup();});
const get=()=>app.inject({url:'/api/sessions/s/controls',headers:{cookie}});
const set=(value:any)=>app.inject({method:'PUT',url:'/api/sessions/s/controls',headers:{cookie,'content-type':'application/json'},payload:JSON.stringify(value)});
const send=()=>app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{input:'继续',source:'conversation'}});
describe('native conversation controls',()=>{
 it('keeps tools on a managed settings attach without returning credentials to the viewer',async()=>{
  getDb().prepare("UPDATE sessions SET mode='session',agent_session_host='managed' WHERE id='s'").run();
  const response=await get();
  expect(response.statusCode).toBe(200);
  expect(resumes.at(-1)?.config?.shell_environment_policy?.set?.AGENT_MANAGER_COLLABORATION_SESSION?.startsWith('ad1.s.')).toBe(true);
  expect(response.body).not.toContain('ad1.s.');
  expect(inputs).toHaveLength(0);
 });
 it('reattaches to the active native thread without changing its model or replaying the turn',async()=>{
  active=true;
  await prepareCodexModelRecovery(native,{model:'model-b',effort:'medium',service_tier:'default'});
  expect(methods).toContain('thread/read');
  expect(methods).not.toContain('thread/resume');
  expect(methods).not.toContain('thread/settings/update');
  expect(inputs).toEqual([]);
 });
 it('rejects a different thread returned by the Engine',async()=>{
  await expect(prepareCodexModelRecovery('019ff001-3434-7434-8434-343434343434',null)).rejects.toThrow('未找到原生会话');
  expect(methods).not.toContain('thread/resume');
  expect(inputs).toEqual([]);
 });
 it.each([null,{model:'model-b',effort:'medium',service_tier:'default' as const}])('retains the agent collaboration scope when cold-resuming Codex with preference %j',async preference=>{
  loaded=false;
  getDb().prepare("UPDATE sessions SET mode='session' WHERE id='s'").run();
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES ('peer','p','Peer','running','session','codex','peer-thread',?)").run(owner);
  const environment=agentDocsLaunch(manager.getSession('s')!)!.environment;
  const peer=agentDocsLaunch(manager.getSession('peer')!)!.environment;
  // The native engine only consumes thread configuration on its first resume.
  await prepareCodexModelRecovery(native,preference,environment);
  expect(resumes[0]).toMatchObject({threadId:native,excludeTurns:true});
  const restoredEnvironment=resumes[0].config?.shell_environment_policy?.set;
  expect(Object.entries(environment).every(([key,value])=>restoredEnvironment?.[key]===value)).toBe(true);
  if(preference)expect(resumes[0]).toMatchObject({model:preference.model,config:{model_reasoning_effort:preference.effort}});
  const restored=restoredEnvironment.AGENT_MANAGER_COLLABORATION_SESSION;
  expect(restored===peer.AGENT_MANAGER_COLLABORATION_SESSION).toBe(false);
  expect(resumes[0].config['mcp_servers.agent_manager']).toEqual({ url: environment.AGENT_MANAGER_MCP_URL,
    http_headers: { Authorization: `Bearer ${restored}` } });
  const tabs=await app.inject({url:'/api/agent-docs/tabs',headers:{authorization:`Bearer ${restored}`}});
  expect(tabs.statusCode).toBe(200);
  expect(tabs.json().tabs).toEqual(expect.arrayContaining([expect.objectContaining({tab_id:'peer'})]));
  const codex=getAgent('codex');
  const submit=vi.spyOn(codex.input,'submit').mockResolvedValue(true);
  vi.spyOn(codex.runtime,'read').mockResolvedValue({state:'idle'} as any);
  const send=await app.inject({method:'POST',url:'/api/agent-docs/messages',headers:{authorization:`Bearer ${restored}`},
    payload:{request_id:'restored-collaboration',intent:'note',target_tab_ids:['peer'],text:'验证恢复后的跨标签投递'}});
  expect(send.json()).toMatchObject({result:{results:[{tab_id:'peer',status:'submitted'}]}});
  expect(submit).toHaveBeenCalledOnce();
  expect(methods).not.toContain('turn/start');
 });
 it('reads the authorized project Git status when ownership differs',async()=>{
  execFileSync('git',['init','-q','-b','fixture',dir]);writeFileSync(join(dir,'new.txt'),'new');nativeCwd=dir;vi.stubEnv('GIT_TEST_ASSUME_DIFFERENT_OWNER','1');
  const response=await get();expect(response.statusCode).toBe(200);expect(response.json().git).toMatchObject({branch:'fixture'});expect(response.json().git.changes).toBeGreaterThan(0);
 });
 it('exposes only safe metadata from the matching Engine catalog',async()=>{
  const response=await get();expect(response.statusCode).toBe(200);
  expect(response.json().models.find((m:any)=>m.model==='model-a')).toMatchObject({context_window:128000,input_modalities:['text','image'],release_date:'2026-01-01'});
  expect(response.body).not.toContain('PRIVATE MODEL SECRET');
 });
 it('exposes the same GPT-6.2 Standard credit rates and verification date in model metadata',async()=>{
  modelCatalogIds=['gpt-6.2-sol','gpt-6.2-astra'];const response=await get();expect(response.statusCode).toBe(200);
  expect(response.json().models).toMatchObject([
   {model:'gpt-6.2-sol',reference_credits:{input:50,cached:2.5,output:250,as_of:'2026-11-22'}},
   {model:'gpt-6.2-astra',reference_credits:{input:200,cached:10,output:1000,as_of:'2026-11-22'}},
  ]);
 });
 it('includes bundled Gemini release dates and official reference prices alongside Engine capabilities',async()=>{
  modelCatalogIds=['gemini-3.8-flash','gemini-4-argon','gemini-4-carbon','gemini-4-hydrogen','gemini-4-neon','gemini-private'];
  writeFileSync(join(dir,'models_cache.json'),JSON.stringify({models:modelCatalogIds.map(slug=>({
   slug,context_window:272000,input_modalities:['text'],
  }))}));
  const response=await get();expect(response.statusCode).toBe(200);
  const choices=response.json().models;
  expect(choices.map((choice:any)=>choice.model)).toEqual(modelCatalogIds);
  for(const model of choices.slice(0,5))expect(model).toMatchObject({
   release_date:expect.stringMatching(/^2026-\d\d-\d\d$/),
   official_context_window:1048576,context_window:272000,input_modalities:['text'],
   api_pricing:{currency:'USD',reference_only:true,bands:[{rates:{input:expect.any(Number),output:expect.any(Number)}}]},
  });
  expect(choices.find((model:any)=>model.model==='gemini-private')).not.toHaveProperty('api_pricing');
 });
 it('reads account model metadata through the selected system account and does not expose other fields',async()=>{
  const env=await saveCodexEnvironment({name:'Fixture',allowed_user_ids:[owner],connection:{username:'fixture',port:22,authMethod:'key',identityFile:'',codexHome:'',codexCommand:'codex'}});
  const remote=vi.spyOn(accountTransport,'accountCommand').mockResolvedValue(JSON.stringify([{slug:'model-a',context_window:256000,input_modalities:['text','image'],private:'NEVER EXPOSE'}]));
  const models=await runInCodexEngine({socket:join(dir,'controls.sock'),environmentId:env.id,accountHome:'/home/fixture/.codex'},()=>readCodexModels(true,owner));
  expect(remote).toHaveBeenCalledOnce();expect(models.find(m=>m.model==='model-a')).toMatchObject({context_window:256000,input_modalities:['text','image']});
  expect(JSON.stringify(models)).not.toContain('NEVER EXPOSE');
 });
 it('reads context category counters without submitting or resuming a model turn',async()=>{
  const response=await app.inject({url:'/api/sessions/s/context-breakdown',headers:{cookie}});expect(response.statusCode).toBe(200);expect(response.json()).toMatchObject({context:{source:'jsonl',exact:false,usage:{last:{total_tokens:12000}}}});expect(response.body).not.toContain('PRIVATE');expect(methods).not.toContain('thread/resume');expect(methods).not.toContain('turn/start');expect(methods).not.toContain('model/list');expect(methods).not.toContain('account/rateLimits/read');
 });
 it('distinguishes failed and busy context reads without exposing provider details',async()=>{
  const read=vi.spyOn(getAgent('codex').telemetry,'contextBreakdown')
   .mockRejectedValueOnce(Error('PRIVATE')).mockRejectedValueOnce(Object.assign(Error('PRIVATE'),{statusCode:429}));
  try {
   for(const status of [503,429]) {
    const result=await app.inject({url:'/api/sessions/s/context-breakdown',headers:{cookie}});
    expect(result.statusCode).toBe(status);
    expect(result.body).not.toContain('PRIVATE');
   }
  } finally {read.mockRestore();}
 });
 it('protects context statistics with session permissions and validates refresh flags',async()=>{
  const other=createUser({username:'context-member',password:'password1'}),otherCookie='agentmanager_session='+createSession(other.id);
  expect((await app.inject({url:'/api/sessions/s/context-breakdown',headers:{cookie:otherCookie}})).statusCode).toBe(404);
  expect((await app.inject({url:'/api/sessions/missing/context-breakdown',headers:{cookie}})).statusCode).toBe(404);
  expect((await app.inject({url:'/api/sessions/s/context-breakdown?refresh=false',headers:{cookie}})).statusCode).toBe(400);
 });
 it('uses the cached models after five minutes while an explicit refresh queries the catalog',async()=>{
  let now=Date.now();vi.spyOn(Date,'now').mockImplementation(()=>now);
  await get();methods=[];now+=120000;
  appendFileSync(log,record('event_msg',{type:'token_count',info:{last_token_usage:{total_tokens:2400},model_context_window:40000}}));
  const local=await get();expect(local.json().usage.last.total_tokens).toBe(2400);
  expect(methods).not.toContain('model/list');expect(methods).not.toContain('account/rateLimits/read');
  methods=[];now+=180001;
  expect((await get()).json().models.map((m: {model:string})=>m.model)).toEqual(['model-a','model-b']);
  expect(methods).not.toContain('model/list');
  const fresh=await app.inject({url:'/api/sessions/s/controls?refresh=true',headers:{cookie}});
  expect(fresh.statusCode).toBe(200);
  expect(methods).toContain('model/list');expect(methods).not.toContain('account/rateLimits/read');
 });
 it('waits for a complete appended usage record rather than caching a partial JSON line',async()=>{
  await readConversationTelemetry(native);
  const next=record('event_msg',{type:'token_count',info:{last_token_usage:{total_tokens:2400},model_context_window:40000}});
  appendFileSync(log,next.slice(0,40));expect((await readConversationTelemetry(native)).usage?.last.total_tokens).toBe(12000);
  appendFileSync(log,next.slice(40));expect((await readConversationTelemetry(native)).usage?.last.total_tokens).toBe(2400);
 });
 it('reads the same persisted quota as account pages without any additional account request',async()=>{
  await collectAccountStatus('native');methods=[];
  for(let i=0;i<3;i++)expect((await get()).json()).toMatchObject({limits:[{used_percent:30}]});
  expect(methods).not.toContain('account/rateLimits/read');expect(methods).not.toContain('account/read');
 });
 it('returns actual dynamic model capabilities and allowlisted counters without tools, credentials or quota balances',async()=>{
  const response=await get();expect(response.statusCode).toBe(200);expect(response.json()).toMatchObject({model:'model-a',effort:'high',can_edit:true,usage:{last:{total_tokens:12000},window:40000},limits:[]});expect(response.json().models.map((m:any)=>m.model)).toEqual(['model-a','model-b']);expect(response.body).not.toContain('PRIVATE');expect(methods.filter(m=>m==='thread/resume')).toHaveLength(1);expect(methods).not.toContain('turn/start');
 });
 it('does not cache an empty model catalog as a successful result and recovers on the next read',async()=>{
  noModels=true;const first=await get();expect(first.json()).toMatchObject({can_edit:false,models:[]});noModels=false;const second=await get();expect(second.json()).toMatchObject({can_edit:true,models:[{model:'model-a'},{model:'model-b'}],limits:[]});expect(methods.filter(m=>m==='model/list')).toHaveLength(2);
 });
 it('applies settings immediately through the TUI settings-only RPC without submitting a user turn',async()=>{
  expect((await set({model:'model-b',effort:'medium'})).statusCode).toBe(200);expect(inputs).toHaveLength(0);expect(methods).toContain('thread/settings/update');expect((await get()).json()).toMatchObject({model:'model-b',effort:'medium',pending:null});expect(readModelPreference(owner,'s')).toBeNull();
  expect((await send()).statusCode).toBe(202);expect(inputs[0]).not.toHaveProperty('model');
 });
 it('changes a running child in place through the agent credential, preserving omitted fields',async()=>{
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,native_session_id) VALUES ('parent','p','Parent','running','session','codex',?,?)").run(owner,'parent-native');
  getDb().prepare("UPDATE sessions SET mode='session',parent_session_id='parent' WHERE id='s'").run();
  const token=agentDocsLaunch(manager.getSession('parent')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  const headers={authorization:'Bearer '+token};
  const url='/api/agent-docs/tabs/s/controls';
  const update=(request_id:string,execution:object)=>app.inject({method:'POST',url,headers,payload:{request_id,execution}});
  active=true;
  expect((await app.inject({url,headers})).json()).toMatchObject({can_update:true,execution:{model_id:'model-a',reasoning_effort:'high'},models:[
   {model_id:'model-a',reasoning_efforts:['high','max'],service_tiers:['default','priority']},{model_id:'model-b'},
  ]});
  const fast=await update('enable-fast',{service_tier:'priority'});
  expect(fast.json()).toMatchObject({state:'settled',result:{tab_id:'s',status:'applied',execution:{model_id:'model-a',reasoning_effort:'high',service_tier:'priority'}}});
  expect((await update('enable-fast',{service_tier:'priority'})).json()).toEqual(fast.json());
  expect((await update('enable-fast',{service_tier:'default'})).statusCode).toBe(409);
  expect((await update('raise-effort',{reasoning_effort:'max'})).json())
   .toMatchObject({result:{status:'applied',execution:{model_id:'model-a',reasoning_effort:'max',service_tier:'priority'}}});
  expect((await update('no-tiers',{model_id:'model-b'})).json()).toMatchObject({result:{status:'rejected'}});
  expect((await update('change-model',{model_id:'model-b',service_tier:'default'})).json())
   .toMatchObject({result:{status:'applied',execution:{model_id:'model-b',reasoning_effort:'low',service_tier:'default'}}});
  expect((await update('bad-effort',{reasoning_effort:'max'})).json()).toMatchObject({result:{status:'rejected'}});
  expect((await get()).json()).toMatchObject({model:'model-b',effort:'low',service_tier:'default',native_id:native});
  expect(getDb().prepare('SELECT id,parent_session_id,codex_session_id,status FROM sessions WHERE id=?').get('s'))
   .toEqual({id:'s',parent_session_id:'parent',codex_session_id:native,status:'running'});
  expect(methods.filter(method=>method==='thread/settings/update')).toHaveLength(3);
  expect(methods).not.toContain('thread/start');
  expect(methods).not.toContain('turn/interrupt');
  expect(inputs).toHaveLength(0);
 });
 it('lets a Codex agent change its own model through its agent credential', async () => {
  getDb().prepare("UPDATE sessions SET mode='session' WHERE id='s'").run();
  const token = agentDocsLaunch(manager.getSession('s')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  const headers = { authorization: 'Bearer ' + token };
  const url = '/api/agent-docs/tabs/s/controls';
  expect((await app.inject({ url, headers })).json()).toMatchObject({ can_update: true });
  const response = await app.inject({ method: 'POST', url, headers, payload: {
    request_id: 'own-model', execution: { model_id: 'model-b', service_tier: 'default' },
  } });
  expect(response.json()).toMatchObject({ result: { status: 'applied', execution: { model_id: 'model-b' } } });
  expect((await get()).json()).toMatchObject({ model: 'model-b', native_id: native });
  expect(inputs).toHaveLength(0);
 });
 it('reports recovery settings separately and treats a native write failure as unknown',async()=>{
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,native_session_id) VALUES ('parent','p','Parent','running','session','codex',?,?)").run(owner,'parent-native');
  getDb().prepare("UPDATE sessions SET mode='session',parent_session_id='parent' WHERE id='s'").run();
  const headers={authorization:'Bearer '+agentDocsLaunch(manager.getSession('parent')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION};
  const url='/api/agent-docs/tabs/s/controls';
  const update=(request_id:string)=>app.inject({method:'POST',url,headers,payload:{request_id,execution:{model_id:'model-b',service_tier:'default'}}});
  loaded=false;
  expect((await update('offline')).json()).toMatchObject({result:{status:'saved',execution:{model_id:'model-b',reasoning_effort:'low'}}});
  expect((await app.inject({url,headers})).json()).toMatchObject({loaded:false,execution:{model_id:'model-a'},
    pending_status:'saved',pending_execution:{model_id:'model-b'}});
  expect(methods).not.toContain('thread/settings/update');
  loaded=true;fail=true;
  const unknown=await update('uncertain');
  expect(unknown.json()).toMatchObject({state:'settled',result:{status:'unknown',tab_id:'s'}});
  expect((await update('uncertain')).json()).toEqual(unknown.json());
  expect(methods.filter(method=>method==='thread/settings/update')).toHaveLength(1);
 });
 it('sets and cancels Fast using catalog tier IDs, verifies native receipts, and never submits a turn',async()=>{
  const enabled=await set({model:'model-a',effort:'high',service_tier:'priority'});expect(enabled.statusCode).toBe(200);expect(enabled.json().service_tier).toBe('priority');expect((await get()).json().service_tier).toBe('priority');
  const disabled=await set({model:'model-a',effort:'high',service_tier:'default'});expect(disabled.statusCode).toBe(200);expect((await get()).json().service_tier).toBe('default');
  expect((await set({model:'model-b',effort:'low',service_tier:'priority'})).statusCode).toBe(400);expect(inputs).toHaveLength(0);expect(methods).not.toContain('turn/start');
 });
 it('toggles Fast using an account Engine catalog after the native provider was refreshed',async()=>{
  const environment=await saveCodexEnvironment({
   name:'Account fixture',allowed_user_ids:[owner],
   connection:{username:'fixture',port:22,authMethod:'key',identityFile:'',codexHome:'',codexCommand:'codex'},
  });
  const accountSocket=join(dir,'controls.sock'),nativeSocket=join(dir,'native.sock');
  vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET',nativeSocket);
  vi.spyOn(accountTransport,'ensureAccountTransport').mockResolvedValue({socket:accountSocket,home:dir});
  vi.spyOn(accountTransport,'accountCommand').mockResolvedValue('[]');
  getDb().prepare("UPDATE sessions SET agent_environment_id=? WHERE id='s'").run(environment.id);
  catalogProvider='openai';
  expect((await get()).json()).toMatchObject({
   provider:'openai',can_edit:true,models:[{model:'model-a',provider:'openai',service_tiers:[{id:'priority'}]},{model:'model-b'}],
  });
  runInCodexEngine({socket:nativeSocket},()=>rememberCodexProvider('another-provider'));
  const value={model:'model-a',effort:'high',provider:'openai'};

  const enabled=await set({...value,service_tier:'priority'});
  expect(enabled.statusCode,enabled.body).toBe(200);
  expect((await get()).json()).toMatchObject({native_id:native,provider:'openai',service_tier:'priority'});
  expect((await set({...value,provider:'another-provider',service_tier:'priority'})).statusCode).toBe(400);
  expect((await set({...value,service_tier:'default'})).statusCode).toBe(200);
  expect((await get()).json()).toMatchObject({native_id:native,provider:'openai',service_tier:'default'});
  expect(getDb().prepare("SELECT agent_environment_id FROM sessions WHERE id='s'").pluck().get()).toBe(environment.id);
  expect(methods.filter(method=>method==='thread/settings/update')).toHaveLength(2);
  expect(inputs).toHaveLength(0);
 });
 it('updates settings while a task is active without interrupting it or waiting for another task',async()=>{
  active=true;expect((await set({model:'model-b',effort:'low'})).statusCode).toBe(200);expect(inputs).toHaveLength(0);expect(methods).not.toContain('turn/interrupt');expect((await get()).json()).toMatchObject({model:'model-b',effort:'low',pending:null});
 });
 it('does not claim a failed update applied or send it through the terminal, and clears legacy pending state only on success',async()=>{
  saveModelPreference(owner,'s',{model:'model-b',effort:'low'});fail=true;expect((await set({model:'model-b',effort:'low'})).statusCode).toBe(503);expect(readModelPreference(owner,'s')).not.toBeNull();expect(inputs).toHaveLength(0);fail=false;expect((await set({model:'model-b',effort:'low'})).statusCode).toBe(200);expect(readModelPreference(owner,'s')).toBeNull();
 });
 it('manual refresh updates the catalog without querying account quota',async()=>{
  await get();methods=[];const response=await app.inject({url:'/api/sessions/s/controls?refresh=true',headers:{cookie}});expect(response.statusCode).toBe(200);expect(methods).toContain('model/list');expect(methods).not.toContain('account/rateLimits/read');
 });
 it('rejects unsupported effort, hidden models and permission injection, and allows undo',async()=>{
  for(const value of [{model:'model-b',effort:'high'},{model:'hidden',effort:'low'},{model:'model-a',effort:'high',approvalPolicy:'never'}])expect((await set(value)).statusCode).toBe(400);
  await set({model:'model-b',effort:'low'});const reset=await app.inject({method:'PUT',url:'/api/sessions/s/controls',headers:{cookie,'content-type':'application/json'},payload:'null'});expect(reset.statusCode).toBe(200);expect(readModelPreference(owner,'s')).toBeNull();
 });
 it('allows an unloaded session to save a recovery model without loading a second engine',async()=>{
  loaded=false;const response=await get();expect(response.json()).toMatchObject({loaded:false,can_edit:true,model:'model-a'});const saved=await set({model:'model-b',effort:'low'});expect(saved.statusCode).toBe(200);expect(saved.json()).toMatchObject({pending:{model:'model-b',effort:'low'},pending_status:'saved'});expect(methods).not.toContain('thread/resume');expect(methods).not.toContain('thread/settings/update');expect(inputs).toHaveLength(0);
 });
 it('lets an Engine user change their managed agent settings',async()=>{
  getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(owner);getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('controls','Controls')").run();setRoleGrants('controls',{agent_api:'write'});setUserRoles(owner,['controls']);setProjectToolAccess({projectId:'p',userId:owner,canSession:true,canTerminal:true,sessionClients:['codex'],grantedBy:owner});
  const response=await get();expect(response.statusCode).toBe(200);expect(response.json()).toMatchObject({can_edit:true,limits:[]});expect(response.json().models).toEqual(expect.arrayContaining([expect.objectContaining({model:'model-a'})]));expect((await set({model:'model-a',effort:'high'})).statusCode).toBe(200);
 });
 it('rejects an unshared peer tab before any native request',async()=>{
  const other=createUser({username:'other',password:'password1',role:'admin'});
  getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(owner);
  getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('peer-denied','Peer denied')").run();
  setRoleGrants('peer-denied',{agent_api:'write'});setUserRoles(owner,['peer-denied']);
  setProjectToolAccess({projectId:'p',userId:owner,canSession:true,canTerminal:true,sessionClients:['codex'],grantedBy:owner});
  getDb().prepare('UPDATE sessions SET created_by_user_id=? WHERE id=?').run(other.id,'s');
  const response=await set({model:'model-b',effort:'low'});expect([403,404]).toContain(response.statusCode);expect(methods).toHaveLength(0);
 });
 it('updates counters on append and does not fabricate missing values',async()=>{
  await readConversationTelemetry(native);appendFileSync(log,record('event_msg',{type:'token_count',info:{last_token_usage:{total_tokens:20000},model_context_window:40000}}));const value=await readConversationTelemetry(native);expect(value.usage?.last.total_tokens).toBe(20000);expect(value.usage?.last.input_tokens).toBeNull();expect(value.usage?.total.total_tokens).toBeNull();appendFileSync(log,JSON.stringify({type:'event_msg',timestamp:'2030-01-01T00:00:00Z',payload:{type:'token_count',info:null,rate_limits:{primary:{used_percent:55,window_minutes:10080}}}})+'\n');const unchanged=await readConversationTelemetry(native);expect(unchanged.observed_at).toBe('2026-10-31T02:00:00Z');expect(unchanged.limits[0].used_percent).toBe(55);
 });
});

it('prepares guard facts during execution reads but checks current policy, payload, time and file changes on every send',async()=>{
 const {readCodexRuntime}=await import('../src/services/agents/codex/runtime.js');
 const {SEND_GUARD_KEY}=await import('../src/services/send-guard-policy.js');
 const adapter=getAgent('codex');
 const policy=(minutes:number)=>getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
   .run(SEND_GUARD_KEY,JSON.stringify({enabled:true,rules:[{action:'brief',conditions:{operator:'and',conditions:[
     {type:'context_percent',value:20},{type:'idle_minutes',value:minutes}]}}]}));
 const now=Date.now(),ended=new Date(now-10*60000).toISOString();
 appendFileSync(log,JSON.stringify({timestamp:ended,type:'event_msg',payload:{type:'task_complete',turn_id:'last'}})+'\n');
 await readCodexRuntime(native);
 const telemetry=vi.spyOn(adapter.telemetry,'read');
 const check=async(input:string)=>{
   const response=await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input}});
   expect(response.statusCode).toBe(200);
   return response.json();
 };
 policy(15);
 const first=await check('one');
 expect(first).toMatchObject({context_tokens:12000,context_percent:30,last_completed_at:ended,required_action:null});
 expect(telemetry).not.toHaveBeenCalled();
 expect((await check('two')).token).not.toBe(first.token);
 policy(5);
 expect((await check('one')).required_action).toBe('brief');
 policy(15);
 const clock=vi.spyOn(Date,'now').mockReturnValue(now+6*60000);
 try{expect((await check('one')).required_action).toBe('brief');}finally{clock.mockRestore();}
 appendFileSync(log,record('event_msg',{type:'token_count',info:{last_token_usage:{total_tokens:2400},model_context_window:40000}}));
 expect(await check('one')).toMatchObject({context_tokens:2400,context_percent:6,required_action:null});
 expect(telemetry).toHaveBeenCalledOnce();
});
