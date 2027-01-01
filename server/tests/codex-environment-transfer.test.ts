import {mkdir,readFile,writeFile,copyFile,unlink} from 'fs/promises';
import {join} from 'path';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {Client as McpClient} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {authHook,createSession,createUser} from '../src/auth.js';
import {getDb} from '../src/db/index.js';
import {sessionEnvironmentRoutes} from '../src/routes/session-environments.js';
import {agentDocsRoutes} from '../src/routes/agent-docs.js';
import {agentRoutes} from '../src/routes/agent.js';
import {config} from '../src/config.js';
import {getAgent} from '../src/services/agents/index.js';
import {sessionPlatformTools} from '../src/services/agents/session.js';
import {installPlatformApiRegistry} from '../src/services/platform-ai/api-registry.js';
import {saveCodexEnvironment} from '../src/services/agents/codex/environments.js';
import {currentCodexEngine} from '../src/services/agents/codex/engine-context.js';
import {transferCodexEnvironment} from '../src/services/agents/codex/environment-transfer.js';
import {checkAccountProject,checkAccountArtifacts,checkAccountAttachments} from '../src/services/agents/codex/account-transport.js';
import {usageOrigins} from '../src/services/agents/codex/usage-provenance.js';
import {updateAgentManagement} from '../src/services/agents/management-store.js';
import {preparePagedHistory} from '../src/services/agents/codex/history-bundle.js';
import {stageEnvironmentHistory} from '../src/services/agents/codex/account-files.js';
import {historyTarget,omittedHistoryItems,rememberHistoryRejection} from '../src/services/agents/codex/history-compatibility.js';
const fixture=vi.hoisted(()=>({sourceFile:'',targetFile:'',cleanup:vi.fn(),rpc:vi.fn(),lifecycle:vi.fn()}));
vi.mock(import('../src/services/agents/codex/history-bundle.js'),async original=>({
 ...await original(),
 preparePagedHistory:vi.fn(async()=>{await copyFile(fixture.sourceFile,fixture.targetFile);return {path:fixture.targetFile,importedIds:['import-parent'],finish:async(keep:boolean)=>fixture.cleanup(keep)};}),
}));
vi.mock('../src/services/agents/codex/account-transport.js',async original=>({...await original<typeof import('../src/services/agents/codex/account-transport.js')>(),ensureAccountTransport:vi.fn(async(id:string)=>({socket:'/fixture/'+id,home:'/fixture/home'})),closeAccountTransport:vi.fn(),checkAccountProject:vi.fn(),checkAccountArtifacts:vi.fn(),checkAccountAttachments:vi.fn()}));
vi.mock('../src/services/agents/codex/controls.js',()=>({readEngineModelsForEnvironment:vi.fn(async()=>[{model:'fixture-model',provider:'openai',efforts:[{value:'high'}],defaultEffort:'high'}])}));
vi.mock('../src/services/agents/codex/rollout.js',()=>({findCodexRollout:vi.fn(async()=>fixture.sourceFile)}));
vi.mock(import('../src/services/agents/codex/account-files.js'),async original=>({
 ...await original(),
 stageEnvironmentHistory:vi.fn(async()=>{await copyFile(fixture.sourceFile,fixture.targetFile);return {path:fixture.targetFile,cleanup:async()=>{fixture.cleanup();await unlink(fixture.targetFile);}};}),
}));
vi.mock('../src/services/agents/codex/stream.js',()=>({withCodexConnection:vi.fn(async(action:any)=>action(fixture.rpc))}));
vi.mock('../src/services/session-manager.js',async original=>({
 ...await original<typeof import('../src/services/session-manager.js')>(),
 newSessionConversation:async(id:string,_preference:unknown,replacement:any)=>{
  fixture.lifecycle();
  try{
   const session=getDb().prepare('SELECT * FROM sessions WHERE id=?').get(id) as Parameters<typeof sessionPlatformTools>[0];
   const nativeId=await replacement.prepare({session,projectPath:'/fixture/project',...await sessionPlatformTools(session,false)});
   getDb().prepare("UPDATE sessions SET agent_environment_id=?,codex_session_id=?,native_session_id=?,status='running' WHERE id=?")
    .run(replacement.environmentId,nativeId,nativeId,id);
   return {ok:true};
  }catch(e){return {ok:false,error:(e as Error).message};}
 },
}));
let db:ReturnType<typeof createTestDatabase>,owner:string,sourceId:string,targetId:string;
const native='019ff001-1111-7111-8111-111111111111',fresh='019ff001-2222-7222-8222-222222222222';
const preference={model:'fixture-model',provider:'openai',effort:'high'};
let active:boolean,paginated:boolean,sourceLoaded:boolean,failResume:boolean,dropHistory:boolean,reads:number;
beforeEach(async()=>{
 vi.clearAllMocks();vi.mocked(checkAccountProject).mockResolvedValue(undefined);vi.mocked(checkAccountAttachments).mockResolvedValue(undefined);db=createTestDatabase();owner=createUser({username:'owner',password:'password1'}).id;
 const c={username:'fixture',port:22,identityFile:'',codexCommand:'codex',codexHome:''};
 sourceId=(await saveCodexEnvironment({name:'source',connection:c,allowed_user_ids:[owner]})).id;
 targetId=(await saveCodexEnvironment({name:'target',connection:{...c,username:'second'},allowed_user_ids:[owner]})).id;
 getDb().prepare("INSERT INTO sessions(id,task,cli_type,codex_session_id,created_by_user_id,agent_environment_id) VALUES('s','work','codex',?,?,?)").run(native,owner,sourceId);
 fixture.sourceFile=join(db.dir,'source.jsonl');fixture.targetFile=join(db.dir,'staged.jsonl');
 await writeFile(fixture.sourceFile,[{type:'session_meta',payload:{id:native}},{type:'response_item',payload:{type:'function_call',name:'exec_command',arguments:'pwd'}},{type:'response_item',payload:{type:'function_call_output',output:'/fixture/project'}},{type:'event_msg',payload:{type:'agent_message',message:'All context'}}].map(x=>JSON.stringify(x)+'\n').join(''));
 active=false;paginated=false;sourceLoaded=true;failResume=false;dropHistory=false;reads=0;
 fixture.rpc.mockImplementation(async(method:string,params:any)=>{
  const target=currentCodexEngine().environmentId===targetId;
  if(method==='thread/read'){reads++;return {thread:{id:native,path:fixture.sourceFile,model:'fixture-model',reasoningEffort:'high',status:{type:active?'active':sourceLoaded?'idle':'notLoaded'},historyMode:paginated?'paginated':'legacy'}};}
  if(method==='thread/resume'&&!target){sourceLoaded=true;return {sandbox:{type:'workspaceWrite',writableRoots:['/fixture/project'],networkAccess:false},approvalPolicy:'on-request'};}
  if(method==='thread/fork'){expect(params.path).toBe(fixture.targetFile);expect(await readFile(params.path,'utf8')).toBe(await readFile(fixture.sourceFile,'utf8'));return {thread:{id:fresh}};}
  if(method==='thread/resume'&&target){if(failResume)throw Error('target disconnected');return {thread:{id:fresh,status:{type:'idle'},model:'fixture-model'}};}
  if(method==='thread/turns/list')return {data:target&&dropHistory?[]:[{id:'existing'}]};
  return {};
 });
});
afterEach(()=>{vi.unstubAllEnvs();db.cleanup();});
describe('full native environment transfer preparation',()=>{
 it('keeps the original delivery failure available when history hints cannot be saved',()=>{
  const target=historyTarget('native','fixture','one');
  const warning=vi.spyOn(console,'warn').mockImplementation(()=>{});
  getDb().pragma('query_only = ON');
  try{
   rememberHistoryRejection(target,{type:'invalid_request_error',message:'unsupported input item "reasoning"'});
   expect(warning).toHaveBeenCalledOnce();
   expect(omittedHistoryItems(target,false)).toEqual([]);
  }finally{getDb().pragma('query_only = OFF');warning.mockRestore();}
 });
 it('uses declared bridge capabilities and scopes optional history rejections to the target configuration',()=>{
  const configure=(baseUrl:string,protocol:string)=>{
   updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'gateway',name:'Gateway',kind:'responses',enabled:true,
    fields:{models:[preference.model],baseUrl,protocol}}]}));
   return historyTarget('provider:gateway','gateway',preference.model);
  };
  const endpoint='https://new-gateway.invalid/v1';
  const target=configure(endpoint,'responses');
  expect(omittedHistoryItems(target,false)).toEqual([]);
  rememberHistoryRejection(target,'unsupported item type "reasoning"');
  rememberHistoryRejection(target,{type:'invalid_request_error',message:'unsupported input item "message"'});
  expect(omittedHistoryItems(target,false)).toEqual([]);
  rememberHistoryRejection(target,{type:'invalid_request_error',message:'unsupported input item "reasoning"'});
  const restored=historyTarget('provider:gateway','gateway',preference.model);
  expect(omittedHistoryItems(restored,false)).toEqual(['reasoning']);
  expect(omittedHistoryItems(configure(endpoint,'chat_completions'),true)).toEqual(['reasoning_text']);
  expect(omittedHistoryItems(configure(endpoint,'gemini'),true)).toEqual(['reasoning_text']);
  expect(omittedHistoryItems(configure('https://other.invalid/v1','responses'),false)).toEqual([]);
 });
 it.each(['legacy','paginated'])('switches a %s conversation to a new Responses provider with portable history',async mode=>{
  paginated=mode==='paginated';
  const home=join(db.dir,'source');
  vi.stubEnv('CODEX_HOME',home);
  await mkdir(join(home,'sessions'),{recursive:true});
  fixture.sourceFile=join(home,'sessions',`rollout-source-${native}.jsonl`);
  const rows=[
   {type:'session_meta',payload:{id:native,history_mode:mode}},
   {type:'response_item',payload:{type:'reasoning',content:[{type:'reasoning_text',text:'prior reasoning'}]}},
   {type:'response_item',payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'answer'}]}},
  ];
  const original=rows.map((row,ordinal)=>JSON.stringify(paginated?{...row,ordinal}:row)+'\n').join('');
  await writeFile(fixture.sourceFile,original);
  await saveCodexEnvironment({allowed_user_ids:[owner]},'native');
  getDb().prepare("UPDATE sessions SET agent_environment_id='native' WHERE id='s'").run();
  targetId='provider:gateway';
  updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'gateway',name:'Gateway',kind:'responses',enabled:true,
   fields:{models:[preference.model],baseUrl:'https://new-gateway.invalid/v1',codexHome:join(db.dir,'target')}}]}));
  await saveCodexEnvironment({allowed_user_ids:[owner]},targetId);
  if(paginated){
   const real=await vi.importActual<typeof import('../src/services/agents/codex/history-bundle.js')>('../src/services/agents/codex/history-bundle.js');
   vi.mocked(preparePagedHistory).mockImplementationOnce(real.preparePagedHistory);
  }else{
   const real=await vi.importActual<typeof import('../src/services/agents/codex/account-files.js')>('../src/services/agents/codex/account-files.js');
   vi.mocked(stageEnvironmentHistory).mockImplementationOnce(real.stageEnvironmentHistory);
  }
  const base=fixture.rpc.getMockImplementation()!;
  let staged='';
  fixture.rpc.mockImplementation(async(method,params)=>{
   if(method!=='thread/fork')return base(method,params);
   staged=await readFile(params.path,'utf8');
   return {thread:{id:fresh}};
  });
  const result=await transferCodexEnvironment('s',owner,targetId,preference);
  expect(result).toMatchObject({ok:true});
  expect(staged).toContain('answer');
  expect(staged).not.toContain('reasoning_text');
  expect(await readFile(fixture.sourceFile,'utf8')).toBe(original);
 });
 it.each(['legacy','paginated'])('discovers and reaches collaboration as the same agent after a %s fork',async historyMode=>{
  paginated=historyMode==='paginated';
  sourceLoaded=!paginated;
  const projectPath=join(db.dir,'project');
  await mkdir(projectPath);
  getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('project','Fixture',?,?)").run(projectPath,owner);
  getDb().prepare("UPDATE sessions SET project_id='project',mode='session',status='running',agent_session_host='managed' WHERE id='s'").run();
  const workflowNative='019ff001-3333-7333-8333-333333333333';
  getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_session_host,created_by_user_id,native_session_id)
    VALUES('workflow','project','workflow','running','session','codex','managed',?,?)`).run(owner,workflowNative);
  const agent=getAgent('codex');
  const submit=vi.spyOn(agent.input,'submit').mockResolvedValue(true);
  vi.spyOn(agent.runtime,'read').mockResolvedValue({
   source:'fixture',session_id:workflowNative,state:'idle',observed_at:'2026-12-06T00:00:00.000Z',last_activity_at:null,
  });
  const app=Fastify();installPlatformApiRegistry(app);app.addHook('onRequest',authHook);
  const mcp=new McpClient({name:'switch-fixture',version:'1'});
  const previousPort=config.port;
  try{
   await app.register(sessionEnvironmentRoutes,{prefix:'/api'});
   await app.register(agentRoutes,{prefix:'/api'});
   await app.register(agentDocsRoutes,{prefix:'/api'});
   const address=await app.listen({host:'127.0.0.1',port:0});
   config.port=Number(new URL(address).port);
   const switched=await app.inject({method:'POST',url:'/api/sessions/s/environment',
    headers:{cookie:'agentmanager_session='+createSession(owner)},payload:{environment_id:targetId,...preference}});
   expect(switched.statusCode,switched.json().error).toBe(200);
   expect(switched.json().session).toMatchObject({id:'s',agent_environment_id:targetId,native_session_id:fresh});
   const forkConfig=fixture.rpc.mock.calls.find(([method])=>method==='thread/fork')?.[1].config;
   const registration=forkConfig['mcp_servers.agent_manager'];
   const environment=forkConfig.shell_environment_policy?.set;
   expect(Boolean(registration&&environment)).toBe(true);
   const sourceResume=fixture.rpc.mock.calls.find(([method,params])=>method==='thread/resume'&&params.threadId===native);
   expect(sourceResume?.[1].config?.shell_environment_policy?.set?.AGENT_MANAGER_COLLABORATION_SESSION===environment.AGENT_MANAGER_COLLABORATION_SESSION).toBe(true);
   expect(sourceResume?.[1].config?.['mcp_servers.agent_manager']?.url).toBe(registration.url);
   expect(registration.url).toBe(address+'/api/agent-docs/mcp');
   await mcp.connect(new StreamableHTTPClientTransport(new URL(registration.url),{requestInit:{headers:registration.http_headers}}));
   expect((await mcp.listTools()).tools.map(({name})=>name)).toContain('agents');
   const identity={source_tab_id:'s',project_id:'project',user:{id:owner}};
   const whoami=await mcp.callTool({name:'agents',arguments:{action:'whoami'}});
   expect(whoami.structuredContent).toMatchObject(identity);
   const tabs=await mcp.callTool({name:'agents',arguments:{action:'list',project_id:'project'}});
   expect(tabs.structuredContent).toMatchObject({tabs:expect.arrayContaining([expect.objectContaining({tab_id:'workflow'})])});
   const send={action:'send',request_id:'workflow-feedback',target_tab_ids:['workflow'],text:'Fixture workflow feedback'};
   const receipt=await mcp.callTool({name:'agents',arguments:send});
   expect(receipt.structuredContent).toMatchObject({result:{results:[{tab_id:'workflow',status:'submitted',message_id:expect.any(String)}]}});
   expect(submit).toHaveBeenCalledWith(expect.objectContaining({nativeId:workflowNative}),
    expect.stringContaining('source_tab_id=s'),expect.any(String),[],expect.anything());
   expect(await mcp.callTool({name:'agents',arguments:send})).toEqual(receipt);
   expect(submit).toHaveBeenCalledTimes(1);
   const path=fileURLToPath(new URL('../src/data/agent-skills/agent-docs/scripts/platform_api.py',import.meta.url));
   const {stdout}=await promisify(execFile)('python3',[path,'capabilities'],{env:{...process.env,...environment},timeout:3000});
   expect(JSON.parse(stdout)).toMatchObject(identity);
   getDb().prepare("UPDATE sessions SET status='cancelled' WHERE id='s'").run();
   const denied=await app.inject({url:'/api/agent-docs/capabilities',headers:registration.http_headers});
   expect(denied.statusCode).toBe(401);
  }finally{
   config.port=previousPort;
   await mcp.close();
   await app.close();
  }
 });
 it('does not pass collaboration credentials for a tab outside its permission scope',async()=>{
  expect(await transferCodexEnvironment('s',owner,targetId,preference)).toMatchObject({ok:true});
  const forkConfig=fixture.rpc.mock.calls.find(([method])=>method==='thread/fork')?.[1].config;
  expect(forkConfig).toHaveProperty('model_reasoning_effort','high');
  expect(Object.keys(forkConfig)).not.toContain('mcp_servers.agent_manager');
  expect(forkConfig).not.toHaveProperty('shell_environment_policy');
 });
 it('accepts the listed account ID through preflight and copies history through the switch API',async()=>{
  const app=Fastify();app.addHook('onRequest',authHook);await app.register(sessionEnvironmentRoutes,{prefix:'/api'});
  const headers={cookie:'agentmanager_session='+createSession(owner)};
  const url='/api/sessions/s/environment';
  try{
   const list=await app.inject({url:`${url}s`,headers});
   expect(list.statusCode).toBe(200);
   const target=list.json().environments.find((environment:{id:string})=>environment.id===targetId);
   expect(target).toMatchObject({kind:'account',can_control:true,system_username:'second'});
   expect(target).not.toHaveProperty('connection');
   fixture.rpc.mockImplementationOnce(async()=>({account:{type:'chatgpt'}}));
   const preflight=await app.inject({method:'POST',url:`${url}s/${encodeURIComponent(target.id)}/preflight`,headers,payload:{}});
   expect(preflight.json()).toMatchObject({ok:true,models:[expect.objectContaining({model:preference.model})]});
   const privateAccount=await saveCodexEnvironment({name:'private',connection:{username:'private',port:22},allowed_user_ids:[]});
   const visible=(await app.inject({url:`${url}s`,headers})).json().environments;
   expect(visible).not.toContainEqual(expect.objectContaining({id:privateAccount.id}));
   const denied=await app.inject({method:'POST',url,headers,payload:{environment_id:privateAccount.id,...preference}});
   expect(denied.statusCode).toBe(403);
   const invalid=await app.inject({method:'POST',url,headers,payload:{environment_id:target.id,...preference,model:`${preference.model}\n`}});
   expect(invalid.statusCode).toBe(400);
   expect(fixture.rpc).not.toHaveBeenCalledWith('thread/fork',expect.anything());
   const switched=await app.inject({method:'POST',url,headers,payload:{environment_id:target.id,...preference}});
   expect(switched.statusCode,switched.body).toBe(200);
   expect(switched.json()).toMatchObject({ok:true});
   expect(fixture.rpc).toHaveBeenCalledWith('thread/fork',expect.objectContaining({threadId:native,model:preference.model}));
  }finally{await app.close();}
 });
 it('copies tool and conversation records, preserves permissions and never submits a turn',async()=>{
  expect(await transferCodexEnvironment('s',owner,targetId,preference)).toMatchObject({ok:true});
  expect(fixture.rpc).toHaveBeenCalledWith('thread/fork',expect.objectContaining({model:'fixture-model',modelProvider:'openai',sandbox:'workspace-write',approvalPolicy:'on-request',deferGoalContinuation:true}));
  expect(fixture.rpc.mock.calls.map(c=>c[0])).not.toContain('turn/start');expect(fixture.cleanup).toHaveBeenCalledOnce();expect(reads).toBe(2);
  expect(usageOrigins(targetId)[fresh]).toEqual({after:expect.any(String)});
 });
 it('keeps the native model and reasoning effort for an account-only switch',async()=>{
  const app=Fastify();app.addHook('onRequest',authHook);await app.register(sessionEnvironmentRoutes,{prefix:'/api'});
  const headers={cookie:'agentmanager_session='+createSession(owner)};
  try{
   const switched=await app.inject({method:'POST',url:'/api/sessions/s/environment',headers,
    payload:{environment_id:targetId,expected_native_id:native}});
   expect(switched.statusCode,switched.body).toBe(200);
   expect(fixture.rpc).toHaveBeenCalledWith('thread/fork',expect.objectContaining({model:'fixture-model',config:expect.objectContaining({model_reasoning_effort:'high'})}));
  }finally{await app.close();}
 });
 it('rejects an account-only switch if the target cannot preserve the source settings',async()=>{
  const base=fixture.rpc.getMockImplementation()!;
  fixture.rpc.mockImplementation(async (method,params)=>{
   const result=await base(method,params);
   if(method==='thread/read')result.thread.reasoningEffort='low';
   return result;
  });
  expect(await transferCodexEnvironment('s',owner,targetId,undefined)).toMatchObject({ok:false,error:expect.stringContaining('原模型或推理强度')});
  expect(fixture.rpc).not.toHaveBeenCalledWith('thread/fork',expect.anything());
 });
 it('checks deduplicated history attachments separately from project access',async()=>{
  const attachments=JSON.stringify([{path:'/fixture/expired.png'},{path:'/fixture/expired.png'},{path:'/fixture/retained.png'}]);
  getDb().prepare("INSERT INTO conversation_attachments(session_id,client_id,input_key,input_text,attachments) VALUES('s','input','key','text',?)").run(attachments);
  expect(await transferCodexEnvironment('s',owner,targetId,preference)).toMatchObject({ok:true});
  expect(checkAccountProject).toHaveBeenCalledWith(expect.anything(),'/fixture/project');
  expect(checkAccountAttachments).toHaveBeenCalledWith(expect.anything(),['/fixture/expired.png','/fixture/retained.png']);
 });
 it('preserves the source and does not fork when a retained attachment is inaccessible',async()=>{
  vi.mocked(checkAccountAttachments).mockRejectedValueOnce(Error('目标系统用户无法读取仍存在的历史附件'));
  expect(await transferCodexEnvironment('s',owner,targetId,preference)).toMatchObject({ok:false,error:expect.stringContaining('历史附件')});
  expect(fixture.rpc.mock.calls.map(c=>c[0])).not.toContain('thread/fork');expect(fixture.cleanup).not.toHaveBeenCalled();
  expect(getDb().prepare("SELECT agent_environment_id,codex_session_id FROM sessions WHERE id='s'").get()).toEqual({agent_environment_id:sourceId,codex_session_id:native});
 });
 it('returns the artifact access blocker before copying a conversation',async()=>{
  vi.stubEnv('AGENTMANAGER_TAB_STORAGE_DIR',join(db.dir,'tabs'));
  try{
   const path=join(db.dir,'tabs','s','artifacts');
   vi.mocked(checkAccountArtifacts).mockRejectedValueOnce(Error('目标系统用户无法读写 agent 产物目录：'+path));
   expect(await transferCodexEnvironment('s',owner,targetId,undefined)).toMatchObject({ok:false,error:expect.stringContaining(path)});
   expect(checkAccountArtifacts).toHaveBeenCalledWith(expect.anything(),path);
   expect(fixture.rpc).not.toHaveBeenCalledWith('thread/fork',expect.anything());
  }finally{vi.unstubAllEnvs();}
 });
 it('refuses an active source before copying any history',async()=>{active=true;expect(await transferCodexEnvironment('s',owner,targetId,preference)).toMatchObject({ok:false,error:expect.stringContaining('仍在执行')});expect(fixture.cleanup).not.toHaveBeenCalled();});
 it('archives a partially created target on resume failure and preserves source ownership',async()=>{failResume=true;expect(await transferCodexEnvironment('s',owner,targetId,preference)).toMatchObject({ok:false,error:'target disconnected'});expect(fixture.rpc).toHaveBeenCalledWith('thread/archive',{threadId:fresh});expect(fixture.cleanup).toHaveBeenCalledOnce();expect(getDb().prepare("SELECT agent_environment_id,codex_session_id FROM sessions WHERE id='s'").get()).toEqual({agent_environment_id:sourceId,codex_session_id:native});});
 it('rejects a fork when the target cannot read inherited paginated turns',async()=>{paginated=true;dropHistory=true;expect(await transferCodexEnvironment('s',owner,targetId,preference)).toMatchObject({ok:false,error:expect.stringContaining('无法完整读取复制后的会话历史')});expect(fixture.cleanup).toHaveBeenCalledWith(false);expect(fixture.rpc).toHaveBeenCalledWith('thread/archive',{threadId:fresh});expect(getDb().prepare("SELECT agent_environment_id,codex_session_id FROM sessions WHERE id='s'").get()).toEqual({agent_environment_id:sourceId,codex_session_id:native});});
 it('checks every page and rejects a partially inherited history',async()=>{
  paginated=true;const base=fixture.rpc.getMockImplementation()!;
  fixture.rpc.mockImplementation(async(method,params)=>{if(method!=='thread/turns/list')return base(method,params);const target=currentCodexEngine().environmentId===targetId;if(!params.cursor)return {data:Array.from({length:100},(_,i)=>({id:'turn-'+i})),nextCursor:'next'};return {data:target?[]:[{id:'last-turn'}]};});
  expect(await transferCodexEnvironment('s',owner,targetId,preference)).toMatchObject({ok:false,error:expect.stringContaining('无法完整读取')});expect(fixture.rpc).toHaveBeenCalledWith('thread/turns/list',expect.objectContaining({cursor:'next'}));expect(fixture.cleanup).toHaveBeenCalledWith(false);
 });
 it('imports paginated lineage and archives only generated ancestors while keeping their files for cold restoration',async()=>{paginated=true;expect(await transferCodexEnvironment('s',owner,targetId,preference)).toMatchObject({ok:true});expect(fixture.rpc).toHaveBeenCalledWith('thread/archive',{threadId:'import-parent'});expect(fixture.rpc).not.toHaveBeenCalledWith('thread/archive',{threadId:native});expect(fixture.cleanup).toHaveBeenCalledWith(true);expect(usageOrigins(targetId)['import-parent']).toEqual({exclude:true});});
 it('checks model support before staging a destination file',async()=>{expect(await transferCodexEnvironment('s',owner,targetId,{...preference,model:'unavailable'})).toMatchObject({ok:false,error:expect.stringContaining('不支持')});expect(fixture.cleanup).not.toHaveBeenCalled();});
 it('rejects an unauthorized destination before starting the lifecycle',async()=>{await saveCodexEnvironment({name:'target',allowed_user_ids:[]},targetId);await expect(transferCodexEnvironment('s',owner,targetId,preference)).rejects.toThrow('无权');expect(fixture.lifecycle).not.toHaveBeenCalled();});
 it('rechecks the source after copying and refuses a task started during the transfer',async()=>{const base=fixture.rpc.getMockImplementation()!;fixture.rpc.mockImplementation(async(method,params)=>{const result=await base(method,params);if(method==='thread/fork')active=true;return result;});expect(await transferCodexEnvironment('s',owner,targetId,preference)).toMatchObject({ok:false,error:expect.stringContaining('开始了新任务')});expect(fixture.rpc).toHaveBeenCalledWith('thread/archive',{threadId:fresh});});
});
