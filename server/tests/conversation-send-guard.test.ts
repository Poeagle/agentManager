import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import {beforeEach,afterEach,expect,it,vi} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {authHook,createUser,createSession,setProjectToolAccess} from '../src/auth.js';
import {getDb} from '../src/db/index.js';
import {settingsRoutes} from '../src/routes/settings.js';
import {agentRoutes} from '../src/routes/agent.js';
import {sessionRoutes} from '../src/routes/sessions.js';
import {agentDescriptors,getAgent} from '../src/services/agents/index.js';
const codexAdapter=getAgent('codex');
import {DEFAULT_SEND_GUARD,SEND_GUARD_KEY} from '../src/services/send-guard-policy.js';
import {validGuardToken,guardToken,inspectSendGuard} from '../src/services/conversation-send-guard.js';
import * as stream from '../src/services/agents/codex/stream.js';
import * as manager from '../src/services/session-manager.js';
import {updateAgentManagement} from '../src/services/agents/management-store.js';
import {initAccountStatus} from '../src/services/agents/codex/account-status.js';
import * as environments from '../src/services/agents/codex/environments.js';
import * as history from '../src/services/conversation-reader.js';
import {AgentAccountHandoffError,AgentQuotaExhaustedError,AgentSubmissionError} from '../src/services/agents/submission.js';
import {linkConversationInputs,rememberInputHandoffAccounts,readInputHandoffAccounts} from '../src/services/conversation-input-links.js';
import {parseBriefContext,prepareBriefSend} from '../src/shared/conversation-brief.js';
import {readQuotaHandoffProgress,resumeQuotaFailedTurn} from '../src/services/conversation-quota-handoff.js';
import {setRoleGrants,setUserRoles} from '../src/services/rbac.js';
let app:ReturnType<typeof Fastify>,cleanup:()=>void,cookie:string,userId:string;
beforeEach(async()=>{
 ({cleanup}=createTestDatabase());const owner=createUser({username:'owner',password:'password1',role:'admin'});userId=owner.id;cookie=`agentmanager_session=${createSession(owner.id)}`;
 getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('p','fixture','/fixture',?)").run(owner.id);setProjectToolAccess({projectId:'p',userId:owner.id,canSession:true,canTerminal:true,sessionClients:['codex'],grantedBy:owner.id});
 getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES('s','p','fixture','running','terminal','codex','native',?)").run(owner.id);
 vi.spyOn(codexAdapter.telemetry,'read').mockResolvedValue({usage:{total:{total_tokens:2000},last:{total_tokens:800},window:1000},observed_at:new Date().toISOString()});
 vi.spyOn(codexAdapter.runtime,'read').mockResolvedValue({source:'fixture',session_id:'native',state:'idle',last_turn_ended_at:new Date(Date.now()-40*60000).toISOString(),last_activity_at:new Date(Date.now()-40*60000).toISOString(),observed_at:new Date().toISOString(),reason:'fixture'});
 vi.spyOn(manager,'isSessionActive').mockReturnValue(true);vi.spyOn(stream,'submitStreamingCodexInput').mockResolvedValue(true);vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET','/fixture/socket');
 app=Fastify();await app.register(websocket);app.addHook('onRequest',authHook);await app.register(settingsRoutes,{prefix:'/api'});await app.register(agentRoutes,{prefix:'/api'});await app.register(sessionRoutes,{prefix:'/api'});await app.ready();
});
afterEach(async()=>{await app.close();vi.restoreAllMocks();vi.unstubAllEnvs();cleanup();});
const input={input:'hello',source:'conversation',client_id:'client'};
it('rejects invalid or stale expected identities on the internal new-conversation route',async()=>{
 const invalid=await app.inject({method:'POST',url:'/api/sessions/s/new-conversation',headers:{cookie},payload:{expected_native_id:[]}});
 expect(invalid.statusCode).toBe(400);
 const stale=await app.inject({method:'POST',url:'/api/sessions/s/new-conversation',headers:{cookie},payload:{expected_native_id:'other'}});
 expect(stale.statusCode).toBe(409);expect(stale.json().error).toContain('原生会话已变化');expect(manager.getSession('s')?.codex_session_id).toBe('native');
 const missing=await app.inject({method:'POST',url:'/api/sessions/s/new-conversation',headers:{cookie},payload:{environment_id:'native'}});
 expect(missing.statusCode).toBe(400);
 const denied=await app.inject({method:'POST',url:'/api/sessions/s/new-conversation',headers:{cookie},payload:{environment_id:'account:missing',expected_native_id:'native'}});
 expect(denied.statusCode).toBe(409);expect(manager.getSession('s')?.codex_session_id).toBe('native');
});
it('keeps Codex fresh conversation available when the bound account reports an empty model catalog',async()=>{
 vi.spyOn(codexAdapter.controls,'read').mockResolvedValue({
  models:[],loaded:true,model:'model-a',effort:'high',supports_fresh_model:true,
 } as Awaited<ReturnType<typeof codexAdapter.controls.read>>);
 const response=await app.inject({url:'/api/sessions/s/controls',headers:{cookie}});
 expect(response.statusCode,response.body).toBe(200);
 expect(response.json()).toMatchObject({can_edit:false,can_edit_features:{newConversation:true,model:false,effort:false}});
});
it('requires brief before the first idle input after a Codex resume with a missing end event',async()=>{
 const {readCodexRuntime}=await import('../src/services/agents/codex/runtime.js');
 const {mkdtempSync,mkdirSync,writeFileSync,rmSync}=await import('node:fs');
 const {tmpdir}=await import('node:os');
 const {join}=await import('node:path');
 const root=mkdtempSync(join(tmpdir(),'guard-resume-'));
 try{
  vi.stubEnv('CODEX_HOME',root);
  const native='019ff002-1111-7111-8111-111111111111';
  mkdirSync(join(root,'sessions'));
  const event=(type:string,turn_id:string,minutes:number)=>JSON.stringify({
    timestamp:new Date(Date.now()-minutes*60000).toISOString(),type:'event_msg',payload:{type,turn_id},
  })+'\n';
  writeFileSync(join(root,'sessions','rollout-test-'+native+'.jsonl'),
    event('task_started','lost',267)+event('task_started','recovered',248)+event('task_complete','recovered',236));
  vi.mocked(codexAdapter.runtime.read).mockImplementation(()=>readCodexRuntime(native));
  vi.mocked(codexAdapter.telemetry.read).mockResolvedValue({usage:{total:{},last:{total_tokens:195828},window:258400},observed_at:null});
  const policy={enabled:true,rules:[{action:'brief',conditions:{operator:'and',conditions:[
    {type:'idle_minutes',value:120},{type:'context_percent',value:5}]}}]};
  getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify(policy));
  const response=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:input});
  expect(response.statusCode).toBe(409);
  expect(response.json()).toMatchObject({submission:'rejected',send_guard:{required_action:'brief',can_new:true}});
  expect(stream.submitStreamingCodexInput).not.toHaveBeenCalled();
 }finally{rmSync(root,{recursive:true,force:true});}
});
function enableReminders(){
 getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({...DEFAULT_SEND_GUARD,enabled:true}));
}
it('requires confirmation before dispatch and binds tokens to the exact user/native/policy/payload',async()=>{
 enableReminders();
 const check=await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});expect(check.statusCode).toBe(200);expect(check.json()).toMatchObject({needs_confirmation:true,context_percent:80,can_compact:true,can_new:true});expect(stream.submitStreamingCodexInput).not.toHaveBeenCalled();
 const denied=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:input});expect(denied.statusCode).toBe(409);expect(denied.json()).toMatchObject({submission:'rejected',send_guard:{needs_confirmation:true}});expect(stream.submitStreamingCodexInput).not.toHaveBeenCalled();
 const changed=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{...input,input:'different',guard_token:check.json().token}});expect(changed.statusCode).toBe(409);
 const accepted=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{...input,guard_token:check.json().token}});expect(accepted.statusCode).toBe(202);expect(stream.submitStreamingCodexInput).toHaveBeenCalledOnce();
 const session=manager.getSession('s')!,payload={input:'hello',attachments:[],batch:null},token=guardToken(session,userId,payload);expect(validGuardToken(token,session,userId,payload)).toBe(true);expect(validGuardToken(token,session,'someone',payload)).toBe(false);expect(validGuardToken(token,{...session,native_session_id:'other',codex_session_id:'other'},userId,payload)).toBe(false);expect(validGuardToken(token,session,userId,payload,Date.now()+6*60000)).toBe(false);
 getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({...DEFAULT_SEND_GUARD,enabled:true,conditions:{operator:'and',conditions:[{type:'context_percent',value:99}]}}));expect(validGuardToken(token,session,userId,payload)).toBe(false);
});
it('only permits administrators to update rules even when a member has settings-write permission',async()=>{
 const member=createUser({username:'member',password:'password1'});getDb().prepare("INSERT INTO rbac_roles(id,name,builtin) VALUES('settings-writer','writer',0)").run();setRoleGrants('settings-writer',{settings:'write'});setUserRoles(member.id,['settings-writer']);const headers={cookie:`agentmanager_session=${createSession(member.id)}`};
 const denied=await app.inject({method:'PUT',url:'/api/settings',headers,payload:{settings:{[SEND_GUARD_KEY]:JSON.stringify(DEFAULT_SEND_GUARD)}}});expect(denied.statusCode).toBe(403);
 const invalid=await app.inject({method:'PUT',url:'/api/settings',headers:{cookie},payload:{settings:{[SEND_GUARD_KEY]:JSON.stringify({enabled:true,conditions:{operator:'or',conditions:[]}})}}});expect(invalid.statusCode).toBe(400);
 const saved=await app.inject({method:'PUT',url:'/api/settings',headers:{cookie},payload:{settings:{[SEND_GUARD_KEY]:JSON.stringify({...DEFAULT_SEND_GUARD,enabled:false})}}});expect(saved.statusCode).toBe(200);expect(JSON.parse(saved.json().settings[SEND_GUARD_KEY]).enabled).toBe(false);
});
it('keeps the reminder preset dormant until an administrator enables it',async()=>{
 const settings=await app.inject({url:'/api/settings',headers:{cookie}});
 const preset=JSON.parse(settings.json().settings[SEND_GUARD_KEY]);
 expect(preset.enabled).toBe(false);
 const saved=await app.inject({method:'PUT',url:'/api/settings',headers:{cookie},payload:{settings:{[SEND_GUARD_KEY]:JSON.stringify({...preset,enabled:true})}}});
 expect(saved.statusCode).toBe(200);
 vi.mocked(codexAdapter.telemetry.read).mockResolvedValue({usage:{total:{},last:{total_tokens:300},window:1000},observed_at:null});
 const response=await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});
 expect(response.json()).toMatchObject({needs_confirmation:true,context_percent:30});
});
function bindEngine(id:string){
 const adapter=getAgent(id);
 getDb().prepare("UPDATE sessions SET cli_type=?,agent_id=?,mode='session',native_session_id='native',codex_session_id=?,claude_session_id=? WHERE id='s'").run(id,id,id==='codex'?'native':null,id==='claude'?'native':null);
 setProjectToolAccess({projectId:'p',userId,canSession:true,canTerminal:true,sessionClients:[id],grantedBy:userId});
 return adapter;
}

it.each(agentDescriptors().map(agent=>agent.id))('continues the original %s session without reading guard telemetry by default',async id=>{
 const adapter=bindEngine(id);
 const now=new Date().toISOString();
 if(adapter.telemetry.indexedGuard)vi.spyOn(adapter.telemetry,'indexedGuard').mockResolvedValue(undefined);
 const usage=vi.spyOn(adapter.telemetry,'read').mockResolvedValue({usage:{total:{},last:{total_tokens:950},window:1000},observed_at:now});
 const runtime=vi.spyOn(adapter.runtime,'read').mockResolvedValue({source:'fixture',session_id:'native',state:'idle',
   last_turn_ended_at:new Date(Date.now()-60*60000).toISOString(),last_activity_at:now,observed_at:now,reason:'fixture'});
 const submit=vi.spyOn(adapter.input,'submit').mockResolvedValue(true);
 const check=await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:input.input}});
 expect(check.json()).toMatchObject({enabled:false,needs_confirmation:false,required_action:null,native_id:'native',context_tokens:null});
 const sent=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{...input,expected_native_id:'native'}});
 expect(sent.statusCode,sent.body).toBe(202);
 expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({nativeId:'native'}),input.input,input.client_id,[],
  adapter.input.browserInput?{directBrowser:{userId}}:undefined);
 if(adapter.telemetry.indexedGuard)expect(adapter.telemetry.indexedGuard).not.toHaveBeenCalled();
 expect(usage).not.toHaveBeenCalled();
 expect(runtime).not.toHaveBeenCalled();
});

it.each(agentDescriptors().map(agent=>agent.id))('allows one live browser correction on %s and checks brief again when idle',async id=>{
 const adapter=bindEngine(id);
 const conditions={operator:'and',conditions:[{type:'context_percent',value:80}]};
 const policy={enabled:true,rules:[{action:'brief',conditions}]};
 getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify(policy));
 const now=new Date().toISOString();
 const runtime={source:'fixture',session_id:'native',observed_at:now,last_activity_at:now,reason:'fixture'};
 if(adapter.telemetry.indexedGuard)vi.spyOn(adapter.telemetry,'indexedGuard').mockResolvedValue(undefined);
 vi.spyOn(adapter.telemetry,'read').mockResolvedValue({usage:{total:{},last:{total_tokens:860},window:1000},observed_at:now});
 const state=vi.spyOn(adapter.runtime,'read').mockResolvedValue({...runtime,state:'running'});
 const submit=vi.spyOn(adapter.input,'submit').mockResolvedValue(true);
 const send=(payload:object)=>app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload});
 const check=await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:input.input}});
 expect(check.json()).toMatchObject({context_percent:86,can_new:false,needs_confirmation:false,required_action:null,token:expect.any(String)});
 const sent=await send(input);
 expect(sent.statusCode,sent.body).toBe(202);
 expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({nativeId:'native'}),input.input,input.client_id,[],
  adapter.input.browserInput?{directBrowser:{userId}}:undefined);
 state.mockResolvedValue({...runtime,state:'idle',last_turn_ended_at:now});
 const idle=await send({...input,client_id:'idle',guard_token:check.json().token});
 expect(idle.statusCode).toBe(409);
 expect(idle.json()).toMatchObject({submission:'rejected',send_guard:{required_action:'brief',can_new:true}});
 expect(submit).toHaveBeenCalledOnce();
});

it('does not fabricate idle time while a turn is running',async()=>{
 enableReminders();
 vi.mocked(codexAdapter.runtime.read).mockResolvedValue({source:'fixture',session_id:'native',state:'running',last_activity_at:new Date(Date.now()-99999999).toISOString(),observed_at:new Date().toISOString(),reason:'fixture'});
 const result=await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});expect(result.json()).toMatchObject({idle_minutes:null,can_compact:false,can_new:false});
});

it('invalidates checks when policy changes during telemetry collection',async()=>{
 enableReminders();
 let release!:(value:any)=>void;vi.mocked(codexAdapter.telemetry.read).mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
 const session=manager.getSession('s')!,payload={input:'hello',attachments:[],batch:null};const pending=inspectSendGuard(session,userId,payload);
 getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({enabled:true,conditions:{operator:'or',conditions:[{type:'context_percent',value:10}]}}));
 release({usage:{last:{total_tokens:200},total:{total_tokens:200},window:1000},observed_at:null});const result=await pending;
 expect(result.needs_confirmation).toBe(false);expect(validGuardToken(result.token,session,userId,payload)).toBe(false);
 const response=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{...input,guard_token:result.token}});expect(response.statusCode).toBe(409);expect(stream.submitStreamingCodexInput).not.toHaveBeenCalled();
});
it('skips reminders for unknown history metrics without substituting activity for turn-end time',async()=>{
 enableReminders();
 vi.mocked(codexAdapter.telemetry.read).mockResolvedValue({usage:{total:{},last:{total_tokens:600},window:1000},observed_at:null});
 vi.mocked(codexAdapter.runtime.read).mockResolvedValue({source:'fixture',session_id:'native',state:'idle',last_activity_at:new Date(Date.now()-60*60000).toISOString(),observed_at:new Date().toISOString(),reason:'no end event'});
 const response=await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});expect(response.json()).toMatchObject({needs_confirmation:false,idle_minutes:null,last_completed_at:null});
});
it('does not warn before the first turn of a newly created session',async()=>{
 enableReminders();
 vi.mocked(codexAdapter.telemetry.read).mockRejectedValue(Error('no usage yet'));
 vi.mocked(codexAdapter.runtime.read).mockRejectedValue(Error('runtime not connected yet'));
 const response=await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});
 expect(response.statusCode).toBe(200);expect(response.json()).toMatchObject({needs_confirmation:false,matched:null,context_tokens:null,context_window:null,last_completed_at:null});
});
it('does not warn when usage exists but the provider omits its context window',async()=>{
 enableReminders();
 vi.mocked(codexAdapter.telemetry.read).mockResolvedValue({usage:{total:{total_tokens:35564},last:{total_tokens:35564},window:null},observed_at:new Date().toISOString()});
 vi.mocked(codexAdapter.runtime.read).mockResolvedValue({source:'fixture',session_id:'native',state:'idle',last_activity_at:new Date().toISOString(),observed_at:new Date().toISOString(),reason:'fixture'});
 const response=await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});
 expect(response.json()).toMatchObject({needs_confirmation:false,matched:null,context_tokens:35564,context_window:null,context_percent:null});
 const sent=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:input});
 expect(sent.statusCode).toBe(202);
});

it.each(['wrong-native',''])('rejects stale or invalid notification native binding %s before submission',async expected=>{
 const response=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{input:'hello',source:'conversation',expected_native_id:expected}});
 expect(response.statusCode).toBe(expected?409:400);expect(response.json().submission).toBe('rejected');expect(stream.submitStreamingCodexInput).not.toHaveBeenCalled();
});

it('rejects a notification whose Agent environment has changed',async()=>{
 const response=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{input:'hello',source:'conversation',expected_native_id:'native',expected_environment_id:'other-environment'}});
 expect(response.statusCode).toBe(409);expect(response.json().submission).toBe('rejected');expect(stream.submitStreamingCodexInput).not.toHaveBeenCalled();
});

it('rechecks the expected native binding after waiting for another input submission',async()=>{
 getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({...DEFAULT_SEND_GUARD,enabled:false}));
 let release!:(value:boolean)=>void;
 vi.mocked(stream.submitStreamingCodexInput).mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
 const first=app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{input:'first',source:'conversation'}}).then(r=>r);
 await vi.waitFor(()=>expect(stream.submitStreamingCodexInput).toHaveBeenCalledOnce());
 const second=app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{input:'reply',source:'conversation',expected_native_id:'native'}}).then(r=>r);
 // Let the second request reach the shared input queue before changing the binding.
 await new Promise(resolve=>setImmediate(resolve));
 getDb().prepare("UPDATE sessions SET codex_session_id='replacement' WHERE id='s'").run();release(true);
 await first;const response=await second;expect(response.statusCode).toBe(409);expect(response.json().submission).toBe('rejected');expect(stream.submitStreamingCodexInput).toHaveBeenCalledOnce();
});

it.each(['codex','claude'] as const)('enforces ordered automatic rules for %s even with a token from before telemetry changed',async agentId=>{
 const adapter=getAgent(agentId);
 const submit=vi.spyOn(adapter.input,'submit');
 if(agentId==='claude'){
  getDb().prepare("UPDATE sessions SET cli_type='claude',codex_session_id=NULL,claude_session_id='native' WHERE id='s'").run();
  vi.spyOn(adapter.telemetry,'read').mockImplementation(codexAdapter.telemetry.read);
  vi.spyOn(adapter.runtime,'read').mockImplementation(codexAdapter.runtime.read);
 }
 const group=(value:number)=>({operator:'and',conditions:[{type:'context_percent',value}]});
 const policy={enabled:true,conditions:group(20),automatic_rules:[
  {action:'brief',conditions:group(90)},
  {action:'new',conditions:group(80)},
 ]};
 const settings=await app.inject({method:'PUT',url:'/api/settings',headers:{cookie},payload:{settings:{[SEND_GUARD_KEY]:JSON.stringify(policy)}}});
 expect(settings.statusCode).toBe(200);
 const preflight=()=>app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});
 const telemetry=(tokens:number)=>({usage:{last:{total_tokens:tokens},total:{},window:1000},observed_at:null});
 vi.mocked(adapter.telemetry.read).mockResolvedValue(telemetry(500));
 const before=(await preflight()).json();
 expect(before).toMatchObject({needs_confirmation:true,required_action:null,token:expect.any(String)});
 vi.mocked(adapter.telemetry.read).mockResolvedValue(telemetry(800));
 expect((await preflight()).json()).toMatchObject({needs_confirmation:true,required_action:'new',token:null});
 vi.mocked(adapter.telemetry.read).mockResolvedValue(telemetry(950));
 for(const token of [undefined,before.token]){
  const denied=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{...input,guard_token:token}});
  expect(denied.statusCode).toBe(409);
  expect(denied.json()).toMatchObject({submission:'rejected',send_guard:{required_action:'brief',token:null}});
 }
 expect(submit).not.toHaveBeenCalled();
});

it('submits on the current account at zero quota without checking backup accounts',async()=>{
 initAccountStatus();
 vi.stubEnv('CODEX_HOME','/fixture/native-codex');
 getDb().prepare('INSERT INTO codex_account_status(account,identity,data,checked_at) VALUES(?,?,?,?)').run(
  'native',JSON.stringify(['native','/fixture/native-codex']),JSON.stringify({
   official_subscription:true,account:{email:'source@example.invalid'},windows:[{usedPercent:100,resetsAt:Date.now()/1000+3600}],
  }),new Date().toISOString());
 const alternate=vi.spyOn(codexAdapter.quota,'handoffAccounts').mockReturnValue([]);
 const verify=vi.spyOn(codexAdapter.quota,'verifyHandoffAccount').mockResolvedValue(undefined);
 getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({enabled:true,rules:[]}));
 const sent=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:input});
 expect(sent.statusCode).toBe(202);
 expect(stream.submitStreamingCodexInput).toHaveBeenCalledOnce();
 expect(vi.mocked(stream.submitStreamingCodexInput).mock.calls[0].slice(0,3)).toEqual(['native',input.input,input.client_id]);
 expect(alternate).not.toHaveBeenCalled();
 expect(verify).not.toHaveBeenCalled();
});

it('ignores legacy quota-only rules and rules requiring quota alongside context',async()=>{
 const quota={type:'account_remaining_percent',value:0};
 const policy={...DEFAULT_SEND_GUARD,enabled:true,reminder_enabled:false,automatic_rules:[{
  action:'brief',target:'available_account',conditions:{operator:'and',conditions:[quota]},
 },{
  action:'new',conditions:{operator:'and',conditions:[{type:'context_percent',value:80},{operator:'or',conditions:[quota]}]},
 }]};
 getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify(policy));
 const preflight=()=>app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});
 const check=(await preflight()).json();
 expect(check).toMatchObject({needs_confirmation:false,required_action:null,token:expect.any(String)});
 expect(check).not.toHaveProperty('switch_account');
 expect(check).not.toHaveProperty('target_account');
 expect(check).not.toHaveProperty('account_remaining_percent');
 expect((await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:input})).statusCode).toBe(202);
});

it.each(['accepted','expired snapshot','quota rejected','unknown'] as const)('tries a backup with zero reported quota and respects its actual result (%s)',async outcome=>{
 initAccountStatus();
 vi.stubEnv('CODEX_HOME','/fixture/native-codex');
 const db=getDb(),now=new Date(),reset=now.getTime()/1000+3600;
 const source='account:depleted';
 db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,'codex','fixture','account',1,?,'[]')")
  .run(source,JSON.stringify({host:'127.0.0.1',username:'depleted',codexHome:'/fixture/depleted',port:22,authMethod:'key'}));
 db.prepare("UPDATE sessions SET agent_environment_id=? WHERE id='s'").run(source);
 const sample=db.prepare('INSERT INTO codex_account_status(account,identity,data,checked_at) VALUES(?,?,?,?)');
 sample.run(source,JSON.stringify(['depleted','/fixture/depleted']),JSON.stringify({
  official_subscription:true,account:{email:`depleted-${outcome}@example.invalid`},windows:[{usedPercent:100,resetsAt:reset}],
 }),now.toISOString());
 sample.run('native',JSON.stringify(['native','/fixture/native-codex']),JSON.stringify({
  official_subscription:true,account:{email:`backup-${outcome}@example.invalid`},windows:[{usedPercent:100,resetsAt:reset}],
 }),new Date(now.getTime()-(outcome==='expired snapshot'?11*60_000:0)).toISOString());
 vi.mocked(codexAdapter.runtime.read).mockResolvedValue({
  source:'fixture',session_id:'native',state:'failed',last_turn_ended_at:now.toISOString(),
  last_activity_at:now.toISOString(),observed_at:now.toISOString(),reason:'usage limit',
 });
 db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({enabled:false,rules:[]}));
 vi.spyOn(environments,'engineForEnvironment').mockResolvedValue({socket:'/fixture/source-socket',environmentId:source});
 vi.mocked(stream.submitStreamingCodexInput).mockRejectedValueOnce(new AgentQuotaExhaustedError());
 const verify=vi.spyOn(codexAdapter.quota,'verifyHandoffAccount').mockResolvedValue(undefined);
 const replace=vi.spyOn(manager,'newSessionConversation').mockImplementation(async(id,_model,_replacement,expected,environment,options)=>{
   expect([expected,environment]).toEqual(['native','native']);
   await options?.verifySource?.();
   db.prepare("UPDATE sessions SET native_session_id='fresh',codex_session_id='fresh',agent_environment_id=? WHERE id=?").run(environment,id);
   return {ok:true};
 });
 vi.spyOn(history,'readConversation').mockResolvedValue({available:true,has_more:false,reset:false,generation:'fixture',
   messages:[{id:'previous',role:'user',text:'整理项目文件',timestamp:null}],statistics:[],metadata:null,cache_drops:[]});
 const submit=vi.mocked(stream.submitStreamingCodexInput);
 if(outcome==='quota rejected')submit.mockRejectedValueOnce(new AgentQuotaExhaustedError());
 if(outcome==='unknown')submit.mockRejectedValueOnce(new Error('socket closed'));
 const result=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:input});
 expect(result.statusCode).toBe(outcome==='unknown'?503:outcome==='quota rejected'?409:202);
 expect(manager.getSession('s')).toMatchObject({agent_environment_id:'native',codex_session_id:'fresh'});
 expect(replace).toHaveBeenCalledOnce();
 expect(submit.mock.calls.map(([native,_text,clientId])=>[native,clientId])).toEqual([['native',input.client_id],['fresh',input.client_id]]);
 if(outcome==='quota rejected')expect(result.json()).toMatchObject({submission:'rejected',error:expect.stringContaining('备用订阅账号均未能接续')});
 if(outcome==='unknown')expect(result.json()).toMatchObject({submission:'unknown'});
 expect(verify).toHaveBeenCalledOnce();
});

function stubQuotaHandoff() {
 const page:Awaited<ReturnType<typeof history.readConversation>>={available:true,has_more:false,reset:false,generation:'fixture',
   messages:[{id:'previous',role:'user',text:'整理项目文件',timestamp:null,turn_id:'last-turn'}],statistics:[],metadata:null,cache_drops:[]};
 const read=vi.spyOn(history,'readConversation').mockResolvedValue(page);
 const candidate={id:'account:backup',label:'备用账号'};
 getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES (?,'codex',?,'account',1,?,?)")
   .run(candidate.id,candidate.label,JSON.stringify({username:'fixture'}),JSON.stringify([userId]));
 vi.spyOn(environments,'engineForEnvironment').mockResolvedValue({socket:'/fixture/backup-socket',environmentId:candidate.id});
 vi.spyOn(codexAdapter.quota,'handoffAccounts').mockReturnValue([candidate]);
 vi.spyOn(codexAdapter.quota,'handoffReason').mockImplementation((_context,error)=>error instanceof AgentAccountHandoffError?error.reason:undefined);
 vi.spyOn(codexAdapter.quota,'verifyHandoffAccount').mockResolvedValue(undefined);
 const replace=vi.spyOn(manager,'newSessionConversation').mockImplementation(async(id,_model,_replacement,expected,environment,options)=>{
   expect(read).toHaveBeenCalled();
   expect(expected).toBe('native');
   expect(options?.automated).toBe(true);
   await options?.verifySource?.();
   getDb().prepare("UPDATE sessions SET native_session_id='fresh',codex_session_id='fresh',agent_environment_id=? WHERE id=?").run(environment,id);
   return {ok:true};
 });
 return {read,replace,candidate,page};
}

it.each(['offline candidate','quota rejected','model rejected','other rejected','unknown'] as const)('tries another account only with a definitive account rejection or unavailable candidate (%s)',async outcome=>{
 const {candidate,replace}=stubQuotaHandoff();
 const db=getDb(),spare={id:'account:second',label:'Second'};
 db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({enabled:false,rules:[]}));
 db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES (?,'codex',?,'account',1,?,'[]')")
  .run(spare.id,spare.label,JSON.stringify({username:'second'}));
 vi.mocked(codexAdapter.quota.handoffAccounts!).mockReturnValue([candidate,spare]);
 replace.mockImplementation(async(id,_model,_replacement,_native,environment,options)=>{
   if(environment===candidate.id&&outcome==='offline candidate')return {ok:false,error:'Engine offline'};
   await options?.verifySource?.();
   const native=environment===spare.id?'second-native':'first-native';
   db.prepare('UPDATE sessions SET native_session_id=?,codex_session_id=?,agent_environment_id=? WHERE id=?').run(native,native,environment,id);
   return {ok:true};
 });
 const submit=vi.mocked(stream.submitStreamingCodexInput);
 submit.mockRejectedValueOnce(new AgentQuotaExhaustedError());
 if(outcome==='quota rejected')submit.mockRejectedValueOnce(new AgentQuotaExhaustedError());
 if(outcome==='model rejected')submit.mockRejectedValueOnce(new AgentAccountHandoffError('model_unsupported'));
 if(outcome==='other rejected')submit.mockRejectedValueOnce(new AgentSubmissionError('Model access rejected','rejected'));
 if(outcome==='unknown')submit.mockRejectedValueOnce(new AgentSubmissionError('Socket disappeared','unknown'));
 const result=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:input});
 const movedToSpare=['quota rejected','model rejected','offline candidate'].includes(outcome);
 expect(result.statusCode).toBe(movedToSpare?202:outcome==='other rejected'?409:503);
 expect(replace.mock.calls.map(call=>call[4])).toEqual(movedToSpare?[candidate.id,spare.id]:[candidate.id]);
 if(movedToSpare)expect(readInputHandoffAccounts('s','second-native',[input.client_id])).toEqual(new Set(['native',candidate.id,spare.id]));
});

it('does not return to an account tried before a later native quota failure',async()=>{
 const {replace,candidate}=stubQuotaHandoff();
 rememberInputHandoffAccounts('s','native','original',new Set(['native',candidate.id]));
 vi.spyOn(codexAdapter.retry,'inspect').mockResolvedValue({state:'idle',queued:false,turn:{
   id:'last-turn',status:'failed',account_handoff_reason:'quota_exhausted' as const,retryable:false,has_final:false,user_client_ids:['original'],
 }});
 const job={session_id:'s',native_id:'native',root_turn_id:'last-turn',failed_turn_ids:['last-turn'],user_id:userId,
   action:'quota_handoff',attempt:1,max_attempts:1,status:'submitting',client_id:'quota-handoff-test',
   next_retry_at:null,retry_turn_id:null} as const;
 await expect(resumeQuotaFailedTurn({...job,failed_turn_ids:[...job.failed_turn_ids]},()=>true)).rejects.toMatchObject({reason:'quota_accounts_failed'});
 expect(replace).not.toHaveBeenCalled();
 expect(stream.submitStreamingCodexInput).not.toHaveBeenCalled();
});

it.each(['native rejection','unsupported model','uncertain'] as const)('handles a Codex input with %s evidence',async evidence=>{
 const {replace,candidate}=stubQuotaHandoff();
 const checked=await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});
 if(evidence==='native rejection')vi.mocked(stream.submitStreamingCodexInput).mockRejectedValueOnce(new AgentQuotaExhaustedError());
 if(evidence==='unsupported model')vi.mocked(stream.submitStreamingCodexInput).mockRejectedValueOnce(new AgentAccountHandoffError('model_unsupported'));
 if(evidence==='uncertain')vi.mocked(stream.submitStreamingCodexInput).mockRejectedValueOnce(new Error('socket closed'));
 const result=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{...input,expected_native_id:'native',guard_token:checked.json().token}});
 if(evidence==='uncertain'){
   expect(result.statusCode).toBe(503);
   expect(replace).not.toHaveBeenCalled();
   expect(stream.submitStreamingCodexInput).toHaveBeenCalledOnce();
   return;
 }
 expect(result.statusCode).toBe(202);
 expect(result.json()).toMatchObject({native_id:'fresh',guard_action:'brief',status:'submitted'});
 expect(manager.getSession('s')?.agent_environment_id).toBe(candidate.id);
 expect(replace).toHaveBeenCalledOnce();
 expect(stream.submitStreamingCodexInput).toHaveBeenCalledTimes(2);
 const [native,text,client]=vi.mocked(stream.submitStreamingCodexInput).mock.calls.at(-1)!;
 expect([native,client]).toEqual(['fresh',input.client_id]);
 expect(parseBriefContext(text)).toMatchObject({input:'hello',context:{turns:[{input:'整理项目文件'}]}});
});

it('reports the model rejection when no authorized backup is available',async()=>{
 const {replace}=stubQuotaHandoff();
 getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({enabled:false,rules:[]}));
 vi.mocked(codexAdapter.quota.handoffAccounts!).mockReturnValue([]);
 const submit=vi.mocked(stream.submitStreamingCodexInput);
 submit.mockRejectedValueOnce(new AgentAccountHandoffError('model_unsupported'));
 const result=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:input});
 expect(result.statusCode).toBe(409);
 expect(result.json()).toMatchObject({submission:'rejected',error:'当前账号不支持所选模型，没有可尝试的其他订阅账号，消息尚未发送'});
 expect(replace).not.toHaveBeenCalled();
 expect(submit).toHaveBeenCalledOnce();
});

it.each(['quota_exhausted','model_unsupported'] as const)('streams the authorized account names after %s and replays the actual outcome',async reason=>{
 const {read,page}=stubQuotaHandoff();
 getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({enabled:false,rules:[]}));
 vi.mocked(stream.submitStreamingCodexInput).mockRejectedValueOnce(new AgentAccountHandoffError(reason));
 vi.spyOn(codexAdapter.identity,'accountLabel').mockReturnValue('原订阅账号');
 vi.spyOn(codexAdapter.stream,'observe').mockImplementation(()=>Object.assign(()=>{}, {respond:async()=>{}}));
 let releaseHistory!:()=>void;
 const historyGate=new Promise<void>(resolve=>{releaseHistory=resolve;});
 read.mockImplementation(async()=>{await historyGate;return page;});
 const frames: any[]=[];
 const connect=(received:any[],auth=cookie)=>app.injectWS('/api/sessions/s/conversation/stream?protocol=2',{headers:{cookie:auth}},{
   onInit:ws=>ws.on('message',bytes=>{const frame=JSON.parse(bytes.toString());if(frame.type==='quota_handoff')received.push(frame.quota_handoff);}),
 });
 const socket=await connect(frames);
 const pending=app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:input}).then(response=>response);
 try{
   await vi.waitFor(()=>expect(frames.filter(Boolean).map(frame=>frame.stage)).toEqual(['checking','preparing']),{timeout:1500});
   expect(frames.at(-1)).toMatchObject({reason,source_account:'原订阅账号',target_account:'备用账号'});
   const otherAdmin=createUser({username:'other-admin',password:'password1',role:'admin'});
   expect(readQuotaHandoffProgress(manager.getSession('s')!,otherAdmin.id)).toBeNull();
   const resumed:any[]=[];
   const second=await connect(resumed);
   try {
     await vi.waitFor(()=>expect(resumed.at(-1)).toMatchObject({stage:'preparing',target_account:'备用账号'}));
   } finally {second.terminate();}
   releaseHistory();
   await vi.waitFor(()=>expect(frames).toContainEqual(expect.objectContaining({stage:'switching',target_account:'备用账号'})));
 }finally {
   releaseHistory();
   socket.terminate();
   await pending;
 }
 expect((await pending).statusCode).toBe(202);
 const resumed:any[]=[];
 const rebound=await connect(resumed);
 try {
   await vi.waitFor(()=>expect(resumed.at(-1)).toMatchObject({stage:'switched',source_account:'原订阅账号',target_account:'备用账号'}));
 } finally {rebound.terminate();}
});

it.each(['unfinished','scheduled model unsupported','scheduled receipt unknown','failure details pending','status pending','backup identity unavailable','has final','queued','newer turn','stale history'] as const)('resumes an account-rejected task only when safe (%s)',async condition=>{
 const {replace,read}=stubQuotaHandoff();
 const scheduled=condition==='scheduled model unsupported'||condition==='scheduled receipt unknown';
 const originalInput='核对调度输入，保留原通知和任务要求。';
 if(scheduled){
   getDb().prepare("INSERT INTO conversation_input_sources(session_id,client_id,kind,label) VALUES('s','original','scheduled','早晨巡检')").run();
   read.mockResolvedValue({available:true,has_more:false,reset:false,generation:'fixture',
     messages:[{id:'scheduled-input',role:'user',text:originalInput,timestamp:null,turn_id:'last-turn',client_id:'original'}],
     statistics:[],metadata:null,cache_drops:[]});
 }
 if(condition==='scheduled receipt unknown')
   vi.mocked(stream.submitStreamingCodexInput).mockRejectedValueOnce(new AgentSubmissionError('回执丢失','unknown'));
 if(condition==='backup identity unavailable')
   vi.mocked(codexAdapter.quota.verifyHandoffAccount!).mockRejectedValue(new Error('备用账号不可连接'));
 if(condition==='stale history')read.mockResolvedValue({available:true,has_more:false,reset:false,generation:'fixture',
   messages:[{id:'previous',role:'user',text:'另一个轮次的任务',timestamp:null,turn_id:'older'}],statistics:[],metadata:null,cache_drops:[]});
 const turn={id:condition==='newer turn'?'another':'last-turn',status:'failed' as const,
   account_handoff_reason:scheduled?'model_unsupported' as const:'quota_exhausted' as const,retryable:false,has_final:condition==='has final',user_client_ids:['original']};
 const inspect=vi.spyOn(codexAdapter.retry,'inspect').mockResolvedValue({state:'idle',queued:condition==='queued',turn});
 if(condition==='failure details pending'||condition==='status pending'){
   inspect.mockResolvedValueOnce({state:'idle',queued:false,turn:{...turn,
     status:condition==='status pending'?'unknown':'failed',account_handoff_reason:undefined}});
 }
 const job={session_id:'s',native_id:'native',root_turn_id:'last-turn',failed_turn_ids:['last-turn'],user_id:userId,
   action:'quota_handoff',attempt:1,max_attempts:1,status:'submitting',client_id:'quota-handoff-test',
   next_retry_at:null,retry_turn_id:null} as const;
 if(condition==='scheduled receipt unknown'){
   await expect(resumeQuotaFailedTurn({...job,failed_turn_ids:[...job.failed_turn_ids]},()=>true)).rejects.toMatchObject({submission:'unknown'});
   expect(replace).toHaveBeenCalledOnce();
   expect(stream.submitStreamingCodexInput).toHaveBeenCalledOnce();
   expect(getDb().prepare("SELECT label FROM conversation_input_sources WHERE session_id='s' AND client_id=?").get(job.client_id))
     .toEqual({label:'早晨巡检'});
   return;
 }
 if(!['unfinished','failure details pending','status pending','scheduled model unsupported'].includes(condition)){
   await expect(resumeQuotaFailedTurn({...job,failed_turn_ids:[...job.failed_turn_ids]},()=>true)).rejects.toThrow();
   expect(replace).not.toHaveBeenCalled();
   expect(stream.submitStreamingCodexInput).not.toHaveBeenCalled();
   if(condition==='backup identity unavailable')expect(codexAdapter.quota.verifyHandoffAccount).toHaveBeenCalledOnce();
   return;
 }
 await resumeQuotaFailedTurn({...job,failed_turn_ids:[...job.failed_turn_ids]},()=>true);
 expect(replace).toHaveBeenCalledOnce();
 const [native,text,client]=vi.mocked(stream.submitStreamingCodexInput).mock.calls.at(-1)!;
 expect([native,client]).toEqual(['fresh','quota-handoff-test']);
 if(scheduled){
   const [message]=linkConversationInputs('s',native,[{id:'received',role:'user',client_id:client,text,timestamp:null}]);
   expect(message.input_source).toEqual({kind:'scheduled',label:'早晨巡检'});
 }
 expect(parseBriefContext(text)).toMatchObject({input:expect.stringContaining(scheduled?'原账号不支持当前模型':'避免重复执行'),context:{turns:[scheduled?{input:originalInput,scheduled_task:'早晨巡检'}:{input:'整理项目文件'}]}});
});

it('restores scheduled attribution for a recorded older handoff, scoped to its native receipt',async()=>{
 const db=getDb(),client='quota-handoff-legacy';
 const {input:text}=await prepareBriefSend('s','old',{input:'请接续原轮次'},async()=>({
   session_id:'s',native_id:'old',available:true,generation:'old',reset:false,has_more:false,
   messages:[{id:'original',role:'user',text:'旧定时任务提示词',timestamp:null,input_source:{kind:'scheduled',label:'旧巡检'}}],
 }));
 db.prepare("INSERT INTO conversation_retries(session_id,native_id,root_turn_id,data) VALUES('s','old','failed-turn',?)")
   .run(JSON.stringify({action:'quota_handoff',client_id:client,status:'succeeded'}));
 rememberInputHandoffAccounts('s','native',client,new Set(['account:old','native']));
 rememberInputHandoffAccounts('s','native','quota-handoff-other',new Set(['account:old','native']));
 const message={id:'old-continuation',role:'user' as const,text,timestamp:null,client_id:client};
 expect(linkConversationInputs('s','different-thread',[message])[0].input_source).toBeUndefined();
 expect(linkConversationInputs('s','native',[{...message,client_id:'quota-handoff-other'}])[0].input_source).toBeUndefined();
 expect(linkConversationInputs('s','native',[message])[0].input_source).toEqual({kind:'scheduled',label:'旧巡检'});
});

it.each([
 ['codex','new'],
 ['codex','compact'],
 ['claude','new'],
] as const)('preserves an independent context branch for the %s %s rule',async(agentId,action)=>{
 const adapter=getAgent(agentId);
 const alternate=vi.fn(()=>[{id:'account:backup',label:'备用账号'}]);
 if(agentId==='claude'){
  getDb().prepare("UPDATE sessions SET cli_type='claude',codex_session_id=NULL,claude_session_id='native' WHERE id='s'").run();
  vi.spyOn(adapter.telemetry,'read').mockImplementation(codexAdapter.telemetry.read);
  vi.spyOn(adapter.runtime,'read').mockImplementation(codexAdapter.runtime.read);
 }else{
  vi.spyOn(codexAdapter.quota,'handoffAccounts').mockImplementation(alternate);
 }
 const policy={enabled:true,rules:[{
  action,conditions:{operator:'or',conditions:[
   {type:'context_percent',value:80},{type:'account_remaining_percent',value:0},
  ]},
 }]};
 getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify(policy));
 const check=await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});
 expect(check.statusCode).toBe(200);
 expect(check.json()).toMatchObject({required_action:action,can_new:true,token:null});
 expect(alternate).not.toHaveBeenCalled();
});

it('rejects automatic compaction when the original conversation was replaced',async()=>{
 const compact=vi.spyOn(codexAdapter.lifecycle,'compact');
 const result=await app.inject({method:'POST',url:'/api/sessions/s/compact',headers:{cookie},payload:{expected_native_id:'old'}});
 expect(result.statusCode).toBe(409);
 expect(result.json()).toMatchObject({submission:'rejected'});
 expect(compact).not.toHaveBeenCalled();
});

it.each(['codex','claude'] as const)('estimates the cached input at risk for the %s reminder from neutral telemetry',async agentId=>{
 enableReminders();
 const adapter=getAgent(agentId);
 if(agentId==='claude'){
  getDb().prepare("UPDATE sessions SET cli_type='claude',codex_session_id=NULL,claude_session_id='native' WHERE id='s'").run();
  vi.spyOn(adapter.telemetry,'read');
 }
 const check=()=>app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});
 const telemetry=(cached_input_tokens:number|null,total_tokens=800)=>({usage:{total:{},last:{input_tokens:760,cached_input_tokens,total_tokens},window:1000},observed_at:null});
 vi.mocked(adapter.telemetry.read).mockResolvedValue(telemetry(540));
 expect((await check()).json()).toMatchObject({needs_confirmation:true,cache_miss_estimate:{tokens:540,cost:null}});
 for(const cached of [null,0,761]){
  vi.mocked(adapter.telemetry.read).mockResolvedValue(telemetry(cached));
  expect((await check()).json()).toMatchObject({needs_confirmation:true,cache_miss_estimate:null});
 }
 vi.mocked(adapter.telemetry.read).mockResolvedValue(telemetry(540,760));
 getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({...DEFAULT_SEND_GUARD,enabled:true,reminder_enabled:false}));
 expect((await check()).json()).toMatchObject({needs_confirmation:false,cache_miss_estimate:null});
});


it.each(['codex','claude'] as const)('matches whole rules only for selected Provider bindings on %s',async agentId=>{
 for(const id of ['codex','claude']){
  updateAgentManagement(id,()=>({defaults:{},providers:['shared','backup','other'].map(id=>({id,name:id,kind:'fixture',enabled:true,fields:{}}))}));
 }
 const adapter=getAgent(agentId);
 if(agentId==='claude'){
  getDb().prepare("UPDATE sessions SET cli_type='claude',codex_session_id=NULL,claude_session_id='native' WHERE id='s'").run();
  vi.spyOn(adapter.telemetry,'read').mockImplementation(codexAdapter.telemetry.read);
  vi.spyOn(adapter.runtime,'read').mockImplementation(codexAdapter.runtime.read);
 }
 const submit=vi.spyOn(adapter.input,'submit');
 const prefix=agentId==='codex'?'provider:':'claude-provider:';
 const bind=(id:string)=>getDb().prepare("UPDATE sessions SET agent_environment_id=? WHERE id='s'").run(prefix+id);
 const conditions={operator:'and',conditions:[{type:'context_percent',value:80}]};
 const settings={enabled:true,rules:[
  {action:'compact',provider_ids:[`${agentId==='codex'?'claude':'codex'}:shared`],conditions},
  {action:'new',provider_ids:['codex:backup','claude:backup'],conditions},
  {action:'remind',provider_ids:['codex:shared','claude:shared'],conditions},
 ]};
 bind('shared');
 const saved=await app.inject({method:'PUT',url:'/api/settings',headers:{cookie},payload:{settings:{[SEND_GUARD_KEY]:JSON.stringify(settings)}}});
 expect(saved.statusCode).toBe(200);
 const check=()=>app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});
 const reminder=(await check()).json();
 expect(reminder).toMatchObject({needs_confirmation:true,required_action:null,token:expect.any(String)});
 bind('backup');
 expect((await check()).json()).toMatchObject({needs_confirmation:true,required_action:'new',token:null});
 const denied=await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},payload:{...input,guard_token:reminder.token}});
 expect(denied.statusCode).toBe(409);
 expect(denied.json()).toMatchObject({submission:'rejected',send_guard:{required_action:'new'}});
 expect(submit).not.toHaveBeenCalled();
 bind('other');
 vi.mocked(adapter.telemetry.read).mockClear();
 vi.mocked(adapter.runtime.read).mockClear();
 expect((await check()).json()).toMatchObject({needs_confirmation:false,required_action:null,context_tokens:null});
 expect(adapter.telemetry.read).not.toHaveBeenCalled();
 expect(adapter.runtime.read).not.toHaveBeenCalled();
});

it('avoids repeating native telemetry after an acknowledged reminder', async () => {
  const policy = {enabled:true,conditions:{operator:'or',conditions:[{type:'context_percent',value:10}]}};
  getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify(policy));
  const checked = await app.inject({method:'POST',url:'/api/sessions/s/input-check',headers:{cookie},payload:{input:'hello'}});
  expect(checked.json()).toMatchObject({needs_confirmation:true,required_action:null,token:expect.any(String)});
  expect(codexAdapter.telemetry.read).toHaveBeenCalledTimes(1);
  expect(codexAdapter.runtime.read).toHaveBeenCalledTimes(1);
  const sent = await app.inject({method:'POST',url:'/api/sessions/s/input',headers:{cookie},
    payload:{input:'hello',source:'conversation',guard_token:checked.json().token}});
  expect(sent.statusCode).toBe(202);
  expect(codexAdapter.telemetry.read).toHaveBeenCalledTimes(1);
  expect(codexAdapter.runtime.read).toHaveBeenCalledTimes(1);
});
