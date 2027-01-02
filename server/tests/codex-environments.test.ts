import {seedUsageLedger} from './helpers/usage-ledger.js';
import {engineAccessRoutes} from '../src/routes/engine-access.js';
import {sessionEnvironmentRoutes} from '../src/routes/session-environments.js';
import * as stream from '../src/services/agents/codex/stream.js';
import * as usageReports from '../src/services/agents/codex/usage-reports.js';
import * as collectionJobs from '../src/services/agents/codex/usage-collection-jobs.js';
import {randomUUID} from 'crypto';
import Fastify,{type FastifyInstance} from 'fastify';
import websocket from '@fastify/websocket';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {authHook,createUser,createSession,hashApiKey,setProjectToolAccess,userCanUseSessionTool} from '../src/auth.js';
import {renameCodexProvider} from '../src/services/agents/codex/management.js';
import {getDb} from '../src/db/index.js';
import {codexEnvironmentRoutes} from '../src/routes/codex-environments.js';
import {sessionRoutes} from '../src/routes/sessions.js';
import {saveCodexEnvironment,visibleCodexEnvironments,engineForEnvironment,environmentConnection} from '../src/services/agents/codex/environments.js';
import {watchSessionEnvironment,canUseEnvironment,canControlEnvironment} from '../src/services/agents/environment-access.js';
import {engineForThread,rememberCodexThread,runInCodexEngine} from '../src/services/agents/codex/engine-context.js';
import {getAgent} from '../src/services/agents/index.js';
import {sealAgentSecret,updateAgentManagement} from '../src/services/agents/management-store.js';
import * as transport from '../src/services/agents/codex/account-transport.js';
import {join} from 'node:path';
import {stopUsageJobs} from '../src/services/agents/codex/usage-collection-jobs.js';
import {collectAccountStatus} from '../src/services/agents/codex/account-status.js';
import {collectEngineBalance,cachedEngineBalance} from '../src/services/agents/codex/engine-balance.js';
vi.mock('../src/services/agents/codex/account-transport.js',async original=>({...await original<typeof import('../src/services/agents/codex/account-transport.js')>(),ensureAccountTransport:vi.fn(async(id:string)=>({socket:'/fixture/'+id+'.sock',home:'/fixture/home'})),closeAccountTransport:vi.fn(async()=>{}),probeAccountConnection:vi.fn(async()=>({models:[{model:'fixture',name:'Fixture',description:'',efforts:[],defaultEffort:''}]})),accountCommand:vi.fn(async()=> 'ok'),checkAccountProject:vi.fn(async()=>{})}));
const connection={username:'ymchen',port:22,identityFile:'',codexCommand:'codex',codexHome:''};
describe('Codex account environments and platform ACLs',()=>{
 let app:FastifyInstance,db:ReturnType<typeof createTestDatabase>,owner:ReturnType<typeof createUser>,other:ReturnType<typeof createUser>,admin:ReturnType<typeof createUser>,cookies:Record<string,string>;
 beforeEach(async()=>{
  db=createTestDatabase();
  vi.stubEnv('CODEX_HOME',join(db.dir,'isolated-codex'));
  owner=createUser({username:'ymchen',password:'password1'});other=createUser({username:'other',password:'password1'});admin=createUser({username:'admin',password:'password1',role:'admin'});
  cookies={other:'agentmanager_session='+createSession(other.id),owner:'agentmanager_session='+createSession(owner.id),admin:'agentmanager_session='+createSession(admin.id)};
  getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('p','Project','/tmp/fixture-project',?)").run(owner.id);
  setProjectToolAccess({projectId:'p',userId:owner.id,canSession:true,canTerminal:true,sessionClients:['codex'],grantedBy:admin.id});
  app=Fastify();await app.register(websocket);app.addHook('onRequest',authHook);await app.register(engineAccessRoutes,{prefix:'/api'});await app.register(codexEnvironmentRoutes,{prefix:'/api'});await app.register(sessionEnvironmentRoutes,{prefix:'/api'});
  await app.register(sessionRoutes,{prefix:'/api'});
 });
 afterEach(async()=>{await app.close();await stopUsageJobs();db.cleanup();vi.restoreAllMocks();vi.unstubAllEnvs();vi.unstubAllGlobals();});
 it('restores only fully verified tariff models without changing historical costs or splitting turns',async()=>{
  const {initSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
  const d=getDb();initSubscriptionUsage(d);
  const insert=d.prepare(`INSERT INTO subscription_receipts(account,identity,event,at,cwd,requests,tokens,estimate)
    VALUES('provider:test','api',?,1000,'',2,?,?)`);
  const group={model:'small',requests:1,tokens:{input:4,cache:5,output:2,write5:1,write60:0}};
  for(const [id,tariffs] of [[1,[group,group]],[2,[group]],[3,[group,{...group,model:'other'}]],[4,[group,{...group,tokens:{...group.tokens,input:1}}]]] as const)
    insert.run(String(id),JSON.stringify({input_tokens:20,cached_input_tokens:10,output_tokens:4,total_tokens:24}),JSON.stringify({complete:true,amount:1,unit:'USD',tariffs}));
  const {repairSettlementModels}=await import('../src/services/agents/codex/subscription-usage.js');
  const signal=new AbortController().signal;
  d.exec(`CREATE TRIGGER abort_repair AFTER UPDATE OF model ON subscription_receipts BEGIN SELECT RAISE(ABORT,'fixture'); END`);
  await expect(repairSettlementModels(signal)).rejects.toThrow('fixture');
  expect(d.prepare('SELECT count(model) FROM subscription_receipts').pluck().get()).toBe(0);
  d.exec('DROP TRIGGER abort_repair');
  await repairSettlementModels(signal);await repairSettlementModels(signal);
  expect(d.prepare('SELECT model FROM subscription_receipts ORDER BY seq').pluck().all()).toEqual(['small',null,null,null]);
  expect(d.prepare(`SELECT sum(requests) n,sum(estimate->>'$.amount') cost FROM subscription_receipts`).get()).toEqual({n:8,cost:4});
 });
 it('persists tool evidence once per response and exposes it in personal insights',async()=>{
  const {initSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
  const {requestTimer}=await import('../src/services/agents/gateway-receipts.js');
  const {readInsights,parseInsights}=await import('../src/services/request-insights.js');
  initSubscriptionUsage(getDb());
  const at=Date.now()-500;
  for(const [i,output] of [[{type:'function_call',call_id:'one'},{type:'function_call',call_id:'one'},{type:'custom_tool_call',call_id:'two'}],[],undefined].entries()){
   const meter=requestTimer('provider:test',at+i,'',owner.id,'small',{engine:'freehand'},true);
   meter.observe({type:'response.completed',response:{output}});
   meter.record({total_tokens:10},'res'+i);meter.finish(200,true);
  }
  const report=readInsights(parseInsights({scope:'mine',from:String(at),interval:'request'})!,{viewer:owner.id});
  expect(report.points.map(p=>p.tools)).toEqual([2,0,null]);
  expect(report.summary).toMatchObject({requests:3,tools:2,toolsPartial:true});
 });
 it('requires a browser administrator to request deletion of their own Provider agents',async()=>{
  getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,cli_type,agent_environment_id,created_by_user_id)
    VALUES('my-tab','p','','running','codex','native',?)`).run(admin.id);
  const submit=(cookie:string)=>app.inject({method:'POST',url:'/api/codex/environments/native/close-tabs',headers:{cookie},
   payload:{session_ids:['my-tab'],delete_own_history:true}});
  const internal='agentmanager_session='+createSession(admin.id,{kind:'internal',ip:null,userAgent:null});
  expect((await submit(cookies.other)).statusCode).toBe(403);
  expect((await submit(internal)).statusCode).toBe(403);
  expect((await submit(cookies.admin)).json().results).toEqual([{id:'my-tab',ok:true,deletion:'pending'}]);
  await vi.waitFor(()=>expect(getDb().prepare("SELECT id FROM sessions WHERE id='my-tab'").get()).toBeUndefined());
 });
 it('groups shared Engine grants by upstream and credential while preserving each binding',async()=>{
  for(const [agent,id,secret,host] of [
   ['codex','first','fixture-a','one'],['opencode','oc','fixture-a','one'],
   ['deepseek','ds','fixture-a','one'],['pi','p','fixture-a','one'],
   ['claude','second','fixture-b','one'],['freehand','third','fixture-a','two'],
  ]){
   updateAgentManagement(agent,state=>({...state,providers:[{
    id,name:'gpt',kind:'api',enabled:true,fields:{baseUrl:'https://'+host+'.invalid/v1',models:['m']},
   }]}));
   getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)')
    .run('agent_management_'+agent+'_provider_secret:'+id,sealAgentSecret(secret,agent+'-provider:'+id));
  }
  const url=`/api/users/${other.id}/codex-environments`;
  expect((await app.inject({url,headers:{cookie:cookies.other}})).statusCode).toBe(403);
  const read=async()=>{
   const response=await app.inject({url,headers:{cookie:cookies.admin}});
   expect(response.statusCode).toBe(200);
   expect(response.body).not.toContain('fixture-');
   return response.json().environments as Array<{id:string;key_group_id?:string;source_agent_id?:string;access:string}>;
  };
  const before=await read();
  const shared=before.filter(row=>row.key_group_id==='provider:first');
  expect(shared.map(row=>row.source_agent_id).sort()).toEqual(['codex','deepseek','opencode','pi']);
  expect(shared).toEqual(Array(4).fill(expect.objectContaining({name:'one.invalid · gpt',access:'inherit'})));
  expect(new Set(before.map(row=>row.key_group_id).filter(Boolean)).size).toBe(3);
  expect(before.find(row=>row.id==='provider:_claude_second')).toMatchObject({grant_id:'claude-provider:second'});
  // Forwarded rows have no independent grant. A successful write must change the effective policy.
  const grant=(id:string)=>app.inject({method:'PUT',url,headers:{cookie:cookies.admin},payload:{entries:[{id,access:'deny'}]}});
  expect((await grant('provider:_claude_second')).statusCode).toBe(400);
  expect((await grant('claude-provider:second')).statusCode).toBe(200);
  expect((await read()).filter(row=>row.access==='deny').map(row=>row.id).sort()).toEqual(['claude-provider:second','provider:_claude_second']);
  await app.inject({method:'PUT',url,headers:{cookie:cookies.admin},payload:{entries:[{id:'claude-provider:second',access:'inherit'}]}});
  const id=shared.find(row=>row.source_agent_id==='pi')!.id;
  const result=await app.inject({method:'PUT',url,headers:{cookie:cookies.admin},payload:{entries:[{id,access:'deny'}]}});
  expect(result.statusCode).toBe(200);
  expect((await read()).filter(row=>row.access!=='inherit')).toEqual([expect.objectContaining({id,access:'deny',effective:false})]);
 });
 it.each(['codex','claude'])('keeps a non-primary current %s binding once in the account menu',async(cli)=>{
  const ids=['first','current'];
  updateAgentManagement('codex',state=>({...state,providers:ids.map(id=>({
   id,name:'Shared',kind:'responses',enabled:true,fields:{baseUrl:'https://example.invalid/v1',models:['m']},
  }))}));
  for(const id of ids)getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)')
    .run('agent_management_codex_provider_secret:'+id,sealAgentSecret('fixture','codex-provider:'+id));
  const current=cli==='codex'?'provider:current':'claude-provider:_codex_current';
  getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_environment_id,created_by_user_id)
   VALUES('menu','p','task','running','session',?,?,?)`).run(cli,current,admin.id);
  const result=await app.inject({url:'/api/sessions/menu/environments',headers:{cookie:cookies.admin}});
  expect(result.statusCode).toBe(200);
  expect(result.json().current).toBe(current);
  expect(result.json().environments.filter((e:any)=>e.name==='example.invalid · Shared').map((e:any)=>e.id)).toEqual([current]);
 });
 it('refreshes the native API wallet with the configured key despite a previous login',async()=>{
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const home=join(db.dir,'wallet');
  mkdirSync(home);
  vi.stubEnv('CODEX_HOME',home);
  writeFileSync(join(home,'config.toml'),[
   'model_provider = "native"','[model_providers.native]',
   'base_url = "https://xindu.xyz/v1"','env_key = "TEST_NATIVE_WALLET"',
  ].join('\n'));
  const prior=randomUUID();
  const current=randomUUID();
  writeFileSync(join(home,'auth.json'),JSON.stringify({OPENAI_API_KEY:prior}));
  const save=getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
  const setKey=(value:string)=>save.run('agent_management_codex_provider_secret:native',sealAgentSecret(value,'codex-provider:native'));
  setKey(current);
  updateAgentManagement('codex',state=>({...state,providers:[{id:'copy',name:'Copy',kind:'responses',enabled:true,fields:{baseUrl:'https://xindu.xyz/v1',models:['m']}}]}));
  save.run('agent_management_codex_provider_secret:copy',sealAgentSecret(current,'codex-provider:copy'));
  const engine=vi.spyOn(stream,'withCodexConnection').mockRejectedValue(Error('no engine'));
  const local=vi.spyOn(transport,'localCommandInput').mockResolvedValue(JSON.stringify({key:prior}));
  const fetch=vi.fn(async(url:URL,options:RequestInit)=>{
   if(new Headers(options.headers).get('authorization')!=='Bearer '+current)return new Response(null,{status:401});
   return Response.json(url.pathname==='/v1/usage'?{balance:81.25}:
    {billing_scope:'token',resolved_rate_multiplier:0.04,effective_rate_multiplier:0.04});
  });
  vi.stubGlobal('fetch',fetch);
  const read=(cookie:string,refresh=true)=>app.inject({url:'/api/codex/environments/native/balance'+(refresh?'?refresh=1':''),headers:{cookie}});
  expect([403,404]).toContain((await read(cookies.owner)).statusCode);
  expect(fetch).not.toHaveBeenCalled();
  await collectEngineBalance('native');
  expect(cachedEngineBalance('native')).toMatchObject({status:'available',amount:81.25,upstreamRate:0.04});
  expect(fetch).toHaveBeenCalledTimes(2);
  const response=await read(cookies.admin);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({status:'available',amount:81.25,upstreamRate:0.04});
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(engine).not.toHaveBeenCalled();
  expect(local).not.toHaveBeenCalled();
  const list=await app.inject({url:'/api/codex/environments',headers:{cookie:cookies.admin}});
  const rows=list.json().environments.filter((row:any)=>['native','provider:copy'].includes(row.id));
  expect(rows).toHaveLength(2);
  expect(rows.map((row:any)=>row.wallet_key_id)).toEqual(['native','native']);
  setKey(randomUUID());
  expect((await read(cookies.admin,false)).json()).not.toHaveProperty('amount');
  expect((await read(cookies.admin)).json()).toMatchObject({status:'unavailable',error:'unauthorized'});
 });
 it('refreshes shared Key usage directly and rejects invalid or unauthorized refreshes before contacting the upstream',async()=>{
  updateAgentManagement('codex',state=>({...state,providers:[{id:'wallet',name:'Team',kind:'responses',enabled:true,fields:{baseUrl:'https://xindu.xyz/v1',models:['m']}}]}));
  getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run('agent_management_codex_provider_secret:wallet',sealAgentSecret('fixture','codex-provider:wallet'));
  const fetch=vi.fn(async(url:URL)=>Response.json(url.pathname==='/v1/usage'?
   {balance:10,usage:{average_duration_ms:9876,today:{actual_cost:0,cost:5,cache_creation_tokens:3,requests:8},total:{actual_cost:2.5,tokens:241}},
    daily_usage:[{date:'2026-12-31',cache_write_tokens:3,actual_cost:0,requests:8},{date:'bad'}],
    model_stats:[{model:'demo',cost:5,actual_cost:0,requests:8,private_field:'fixture'},{model:'fixture'}]}:
   {billing_scope:'token',resolved_rate_multiplier:0.2,effective_rate_multiplier:0.1,group_name:'Dev'}));
  vi.stubGlobal('fetch',fetch);
  const read=(cookie:string,suffix='?refresh=1')=>app.inject({url:'/api/codex/environments/provider:wallet/balance'+suffix,headers:{cookie}});
  expect((await read(cookies.admin,'?refresh=0')).statusCode).toBe(400);
  expect((await read(cookies.owner)).statusCode).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
  const result=await read(cookies.admin);
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({amount:10,todayActualCost:0,todayRequests:8,totalActualCost:2.5,totalTokens:241,groupName:'Dev',upstreamRate:0.1,resolvedRate:0.2,rateObservedAt:expect.any(String)});
  expect(result.json()).toMatchObject({averageDurationMs:9876,todayCost:5,todayCacheWriteTokens:3,
   dailyUsage:[{date:'2026-12-31',cacheWriteTokens:3,actualCost:0,requests:8}],modelStats:[{model:'demo',cost:5,actualCost:0,requests:8}]});
  expect(result.body).not.toContain('fixture');
  expect((await read(cookies.admin,'')).json()).toEqual(result.json());
  expect(fetch).toHaveBeenCalledTimes(2);
 });
 it('coalesces wallet reads, expires stale values on upstream denial and rechecks roles',async()=>{
  const {createClaudeProvider}=await import('../src/services/agents/claude/providers.js');
  createClaudeProvider({id:'wallet',name:'Test',apiKey:'fixture',fields:{models:['test-model'],baseUrl:'https://xindu.xyz'}});
  const fetch=vi.fn().mockImplementation(async()=>Response.json({balance:12,usage:{today:{actual_cost:0}}}));
  vi.stubGlobal('fetch',fetch);
  const read=(suffix='')=>app.inject({url:'/api/claude/environments/claude-provider:wallet/balance'+suffix,headers:{cookie:cookies.admin}});
  await Promise.all([read(),read()]);
  expect((await read()).json()).toMatchObject({amount:12,todayActualCost:0});
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockRejectedValueOnce(Error('offline'));
  expect((await read('?refresh=1')).json()).toMatchObject({amount:12,stale:true,error:'network',lastSuccessAt:expect.any(String)});
  fetch.mockResolvedValueOnce(new Response(null,{status:403}));
  expect((await read('?refresh=1')).json()).not.toHaveProperty('amount');
  getDb().prepare("UPDATE users SET role='user' WHERE id=?").run(admin.id);
  expect((await read()).statusCode).toBe(403);
 });
 it('keeps readable usage independent of upstream Key status in both engines',async()=>{
  const {createClaudeProvider}=await import('../src/services/agents/claude/providers.js');
  const baseUrl='https://xindu.xyz';
  createClaudeProvider({id:'wallet',name:'Wallet',apiKey:'fixture',fields:{models:['m'],baseUrl}});
  updateAgentManagement('codex',state=>({...state,providers:[
   {id:'wallet',name:'Wallet',kind:'responses',enabled:true,fields:{baseUrl,models:['m']}},
  ]}));
  getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)')
    .run('agent_management_codex_provider_secret:wallet',sealAgentSecret('fixture','codex-provider:wallet'));
  const windows=[{window:'5h',limit:12,used:12,remaining:0}];
  const cases=[
   [{mode:'quota_limited',status:'expired',isValid:true,remaining:21},{upstreamStatus:'expired',amount:21,valid:true}],
   [{mode:'quota_limited',status:'quota_exhausted',isValid:true,remaining:0},{upstreamStatus:'quota_exhausted',amount:0,valid:true}],
   [{mode:'quota_limited',status:'active',rate_limits:windows},{upstreamStatus:'active',rateLimits:windows}],
   [{mode:'unrestricted',balance:24.68,isValid:true},{amount:24.68,valid:true}],
  ] as const;
  let payload:unknown;
  const fetch=vi.fn(async(url:URL)=>url.pathname==='/v1/usage'?Response.json(payload):new Response(null,{status:404}));
  vi.stubGlobal('fetch',fetch);
  const urls=['/api/codex/environments/provider:wallet/balance','/api/claude/environments/claude-provider:wallet/balance'];
  for(const url of urls){
   expect((await app.inject({url:url+'?refresh=1',headers:{cookie:cookies.owner}})).statusCode).toBe(403);
  }
  expect(fetch).not.toHaveBeenCalled();
  for(const [input,expected] of cases){
   payload=input;
   for(const url of urls){
    const response=await app.inject({url:url+'?refresh=1',headers:{cookie:cookies.admin}});
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({status:'available',...expected});
    if('rate_limits' in input)expect(response.json()).not.toHaveProperty('amount');
    if(!('status' in input))expect(response.json()).not.toHaveProperty('upstreamStatus');
   }
  }
  expect(fetch.mock.calls.filter(([url])=>url.pathname==='/v1/usage')).toHaveLength(8);
 });
 const create=()=>saveCodexEnvironment({name:'ymchen Codex',connection,allowed_user_ids:[owner.id]});
 it('reports authorized Claude Provider history independently from wallet availability and Codex', async()=>{
  const {createClaudeProvider}=await import('../src/services/agents/claude/providers.js');
  createClaudeProvider({id:'gateway',name:'Team',apiKey:'fixture',fields:{models:['test-model'],baseUrl:'https://example.invalid/v1'}});
  const environment='claude-provider:gateway';
  const db=getDb();
  for(const [source,agent,env] of [['a','claude',environment],['b','codex',environment],['c','claude','native']]) {
   db.prepare("INSERT INTO session_statistics_sources VALUES(?,?,?,?,100,'file',0,0,'','','',0,1,1,'null','{}','{}')").run(source,agent,source,env);
   db.prepare("INSERT INTO session_tab_usage_sources(tab_id,source,project_id,owner_id) VALUES(?,?,?,?)").run(source,source,'p',owner.id);
   for(const id of ['normal','alternate','copy']) {
    const fact={id,at:'2026-12-01T10:05:00Z',inherited:id==='copy',dimensions:{model:'test-model'},
     tokens:{input_tokens:120,cached_input_tokens:80,output_tokens:10,reasoning_output_tokens:null,total_tokens:130},
     cost:{basis:'api',unit:id==='alternate'?'USD':'CNY',amount:0.42,complete:true,breakdown:{input:0.2,cache:0.1,output:0.12,reasoning:null}}};
    db.prepare("INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,0,?)").run(source,id,JSON.stringify(fact));
   }
  }
  const base='/api/claude/environments/claude-provider%3Agateway';
  const headers={cookie:cookies.admin};
  for(const action of ['insights','balance']) {
   expect((await app.inject({url:`${base}/${action}`,headers:{cookie:cookies.owner}})).statusCode).toBe(403);
   expect((await app.inject({url:`/api/claude/environments/missing/${action}`,headers})).statusCode).toBe(404);
  }
  const balance=await app.inject({url:base+'/balance',headers});
  expect(balance.json()).toMatchObject({origin:'https://example.invalid',status:'unsupported'});
  expect(balance.body).not.toContain('fixture');
  const report=await app.inject({url:base+'/insights?granularity=hour',headers});
  expect(report.statusCode,report.body).toBe(200);
  expect(report.json().usage).toMatchObject({api_pricing:{currency:'CNY'},rows:[{project_name:'Project',hour:expect.stringContaining('T'),
   tokens:{total_tokens:260,reasoning_output_tokens:null},models:[{model:'test-model',api_cost:{amount:0.84}}]}]});
  const {updateNativeClaudeProvider}=await import('../src/services/agents/claude/providers.js');
  updateNativeClaudeProvider({apiKey:'fixture',fields:{models:['test-model'],baseUrl:'https://example.invalid/v1'}});
  const native=await app.inject({url:'/api/claude/environments/anthropic/insights',headers});
  expect(native.statusCode,native.body).toBe(200);
  expect(native.json().usage.rows).toMatchObject([{tokens:{total_tokens:260}}]);
  expect((await app.inject({url:base+'/insights?granularity=bogus',headers})).statusCode).toBe(400);
  expect((await app.inject({url:base+'/insights?dimension=model',headers})).statusCode).toBe(400);
  const daily=(await app.inject({url:base+'/insights?dimension=day',headers})).json().usage;
  expect(daily.groups).toMatchObject([{kind:'date',childKind:'project',childCount:1}]);
  const child=await app.inject({url:base+'/insights?dimension=day&version='+daily.version+'&parent='+encodeURIComponent(daily.groups[0].key),headers});
  expect(child.json().usage.groups).toMatchObject([{kind:'project',childCount:0,metrics:{tokens:{total_tokens:260}}}]);
 });
 it('keeps authorized Claude Providers available without native configuration and honors revocation',async()=>{
  setProjectToolAccess({projectId:'p',userId:owner.id,canSession:true,canTerminal:false,sessionClients:['claude'],grantedBy:admin.id});
  const {createClaudeProvider}=await import('../src/services/agents/claude/providers.js');
  for (const id of ['gateway','hidden']) createClaudeProvider({id,name:id,apiKey:'fixture',
   fields:{models:['test-model'],baseUrl:'https://example.invalid'}});
  getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_environment_id,created_by_user_id)
   VALUES('claude-tab','p','task','running','session','claude','claude-provider:gateway',?)`).run(owner.id);
  const revoke=getDb().prepare('INSERT INTO agent_environment_user_access(environment_id,user_id,allowed) VALUES(?,?,0)');
  revoke.run('claude-provider:hidden',owner.id);
  const headers={cookie:cookies.owner};
  const base='/api/sessions/claude-tab/environments';
  for(const url of [base,'/api/claude/environments']) {
   const response=await app.inject({url,headers});
   expect(response.statusCode,response.body).toBe(200);
   expect(response.json().environments).toContainEqual(expect.objectContaining({id:'claude-provider:gateway'}));
   expect(response.body).not.toContain('claude-provider:hidden');
  }
  updateAgentManagement('claude',current=>({...current,providers:[...current.providers,
   {id:'anthropic',name:'Anthropic',enabled:true,kind:'official',fields:{models:['native-model']}}]}));
  revoke.run('claude-provider:anthropic',owner.id);
  for(const id of ['anthropic','claude-provider:anthropic','claude-provider:hidden']) {
   const response=await app.inject({url:`${base}/${id}/preflight`,method:'POST',headers});
   expect(response.statusCode,response.body).toBe(403);
   expect((await app.inject({url:`${base}/${id}/models`,headers})).statusCode).toBe(403);
  }
  const allowed=await app.inject({url:`${base}/claude-provider:gateway/models`,headers});
  expect(allowed.statusCode,allowed.body).toBe(200);
  expect(allowed.json().models[0].model).toBe('test-model');
 });
 const prepareManagedAccount=()=>{
  const nativeId='019ff001-2222-7222-8222-222222222222';
  vi.spyOn(stream,'createStreamingCodexThread').mockResolvedValue(nativeId);
  const adapter=getAgent('codex');
  vi.spyOn(adapter.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond() { return false; }}));
  vi.spyOn(adapter.runtime,'read').mockResolvedValue({state:'idle'} as any);
  return nativeId;
 };
 it('lists authorized subscription plans from cached account data even without a weekly quota', async()=>{
  vi.stubEnv('CODEX_HOME',join(db.dir,'fixture-codex'));
  const account = await create();
  const insert = getDb().prepare('INSERT INTO codex_account_status(account,identity,data,checked_at) VALUES(?,?,?,?)');
  const checkedAt = new Date().toISOString();
  insert.run(account.id, JSON.stringify([connection.username,connection.codexHome]),
    JSON.stringify({account:{plan:'free',email:'fixture@example.test'},quota:null}),checkedAt);
  insert.run('native', JSON.stringify(['native',process.env.CODEX_HOME]),
    JSON.stringify({account:{plan:'pro',email:'private@example.test'},quota:null}),checkedAt);
  const read = (who:string) => app.inject({url:'/api/codex/environments',headers:{cookie:cookies[who]}});
  const member = await read('owner');
  expect(member.json().environments).toEqual(expect.arrayContaining([
    expect.objectContaining({id:account.id,subscription_plan:'free'}),
    expect.objectContaining({id:'native',subscription_plan:null}),
  ]));
  expect(member.body).not.toContain('fixture@example.test');
  expect((await read('other')).json().environments).not.toEqual(expect.arrayContaining([expect.objectContaining({id:account.id})]));
  expect((await read('admin')).json().environments).toEqual(expect.arrayContaining([
    expect.objectContaining({id:'native',subscription_plan:'pro'}),
  ]));
 });
 it('uses native Engine permission for managed launch while reserving raw terminal control',()=>{
  vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET','/fixture/native.sock');
  try{
    expect(canUseEnvironment('codex','native',other.id)).toBe(true);
    expect(canControlEnvironment('native',other.id,'codex')).toBe(false);
    expect(getAgent('codex').launch.managedAvailable?.({agent_id:'codex',cli_type:'codex',mode:'session',
      agent_environment_id:'native',created_by_user_id:other.id} as any)).toBe(true);
  }finally{vi.unstubAllEnvs();}
 });
 it.each(['claude','freehand'])('accepts the advertised shared %s Key ID for a Codex switch, retaining ownership checks',async agent=>{
  updateAgentManagement(agent,state=>({...state,providers:[{
   id:'shared',name:'Shared',kind:'api',enabled:true,fields:{baseUrl:'https://fixture.invalid/v1',models:['m']},
  }]}));
  getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)')
   .run('agent_management_'+agent+'_provider_secret:shared',sealAgentSecret('fixture',agent+'-provider:shared'));
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id) VALUES('shared-menu','p','task','running','session','codex','old',?)").run(admin.id);
  const headers={cookie:cookies.admin};
  const menu=await app.inject({url:'/api/sessions/shared-menu/environments',headers});
  const target=menu.json().environments.find((e:{id:string})=>e.id.startsWith('provider:_'));
  expect(target).toMatchObject({can_control:true});
  const url='/api/sessions/shared-menu/environment';
  const payload={environment_id:target.id,model:'m',effort:'high',expected_native_id:'old'};
  const transfer=vi.spyOn(await import('../src/services/agents/codex/environment-transfer.js'),'transferCodexEnvironment').mockResolvedValue({ok:true});
  const change=(cookie:string,environment_id=target.id)=>app.inject({method:'POST',url,headers:{cookie},payload:{...payload,environment_id}});
  expect((await change(cookies.other)).statusCode).toBe(404);
  expect((await change(cookies.admin,'provider:_unknown')).statusCode).toBe(400);
  expect(transfer).not.toHaveBeenCalled();
  expect((await change(cookies.admin)).statusCode).toBe(200);
  expect(transfer).toHaveBeenCalledExactlyOnceWith('shared-menu',admin.id,target.id,{model:'m',effort:'high'},'old');
 });
 it('reads target models from a background snapshot without connecting from the session picker', async () => {
  const account = await create();
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('chooser','p','task','running','session','codex',?)").run(owner.id);
  vi.mocked(transport.ensureAccountTransport).mockClear();
  const request = vi.fn(async (method: string) => method === 'config/read' ? {config:{model:'cached-model',model_provider:'openai'}} : {
    data:[{model:'cached-model',displayName:'Cached model',supportedReasoningEfforts:[{reasoningEffort:'medium'}],defaultReasoningEffort:'medium'}],
  });
  const connect = vi.spyOn(stream, 'withCodexConnection').mockImplementation(async action => action(request,{userAgent:null}));
  const url = `/api/sessions/chooser/environments/${encodeURIComponent(account.id)}/models`;
  let response = await app.inject({url,headers:{cookie:cookies.owner}});
  expect(response.json()).toMatchObject({models:[],state:'pending',checked_at:null});
  expect(connect).not.toHaveBeenCalled();
  expect(transport.ensureAccountTransport).not.toHaveBeenCalled();
  const preflight = (cookie:string) => app.inject({method:'POST',url:url.replace(/models$/, 'preflight'),headers:{cookie}});
  expect((await preflight(cookies.other)).statusCode).toBe(404);
  expect(connect).not.toHaveBeenCalled();
  connect.mockImplementationOnce(async action => action(async () => ({account:{type:'chatgpt'}}),{userAgent:null}));
  expect((await preflight(cookies.owner)).json()).toMatchObject({ok:true,models:[{model:'cached-model'}]});
  const { refreshEngineModelCatalog } = await import('../src/services/agents/codex/engine-balance.js');
  connect.mockRejectedValueOnce(Error('fixture cold engine'));
  await refreshEngineModelCatalog(account.id);
  expect((await app.inject({url,headers:{cookie:cookies.owner}})).json()).toMatchObject({state:'unavailable',models:[]});
  const { readEngineModelsForEnvironment } = await import('../src/services/agents/codex/controls.js');
  expect(await readEngineModelsForEnvironment(account.id)).toMatchObject([{model:'cached-model'}]);
  connect.mockClear();
  await refreshEngineModelCatalog(account.id);
  expect(connect).toHaveBeenCalledOnce();
  connect.mockClear();
  vi.mocked(transport.ensureAccountTransport).mockClear();
  response = await app.inject({url,headers:{cookie:cookies.owner}});
  expect(response.json()).toMatchObject({
    state:'ready',default_model:'cached-model',models:[{model:'cached-model'}],checked_at:expect.any(String),
  });
  expect((await app.inject({url,headers:{cookie:cookies.other}})).statusCode).toBe(404);
  expect(connect).not.toHaveBeenCalled();
  expect(transport.ensureAccountTransport).not.toHaveBeenCalled();
 });
 it('uses the displayed native Engine for legacy null bindings even if an account route was cached',async()=>{
  vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET','/fixture/native.sock');const account=await create(),native=randomUUID();
  try{
   getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,codex_session_id,created_by_user_id) VALUES('legacy','p','task','cancelled','codex',?,?)").run(native,owner.id);
   runInCodexEngine({socket:'/fixture/other.sock',environmentId:account.id},()=>rememberCodexThread({id:native,modelProvider:'openai'}));
   expect(await engineForThread(native)).toMatchObject({socket:'/fixture/native.sock'});expect((await engineForThread(native)).environmentId).toBeUndefined();
   getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,codex_session_id,created_by_user_id,agent_environment_id) VALUES('conflict','p','task','cancelled','codex',?,?,?)").run(native,owner.id,account.id);
   await expect(engineForThread(native)).rejects.toThrow('多个 Codex 环境');
  }finally{vi.unstubAllEnvs();}
 });
 it('updates one user Engine access without changing other users or inherited policy',async()=>{
  const account=await create();
  expect(canUseEnvironment('codex','native',owner.id)).toBe(true);
  expect(canUseEnvironment('codex',account.id,other.id)).toBe(false);
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,agent_environment_id) VALUES('watch','p','task','running','session','codex',?,'native')").run(other.id);
  const revoked=vi.fn();const stopWatching=watchSessionEnvironment('watch',other.id,revoked);
  const path=`/api/users/${other.id}/codex-environments`;
  expect((await app.inject({method:'PUT',url:path,headers:{cookie:cookies.other},payload:{entries:[{id:'native',access:'deny'}]}})).statusCode).toBe(403);
  const saved=await app.inject({method:'PUT',url:path,headers:{cookie:cookies.admin},payload:{entries:[{id:'native',access:'deny'},{id:account.id,access:'allow'}]}});
  expect(saved.statusCode).toBe(200);
  expect(canUseEnvironment('codex','native',other.id)).toBe(false);
  expect(revoked).toHaveBeenCalled();stopWatching();
  expect(canUseEnvironment('codex','native',owner.id)).toBe(true);
  expect(canUseEnvironment('codex',account.id,other.id)).toBe(true);
  const list=await app.inject({url:path,headers:{cookie:cookies.admin}});
  expect(list.json().environments).toEqual(expect.arrayContaining([expect.objectContaining({id:'native',access:'deny',effective:false}),expect.objectContaining({id:account.id,access:'allow',effective:true})]));
  const limited=await app.inject({method:'PUT',url:path,headers:{cookie:cookies.admin},payload:{entries:[{id:account.id,access:'use'}]}});
  expect(limited.statusCode).toBe(200);
  const refreshed=await app.inject({url:path,headers:{cookie:cookies.admin}});
  expect(refreshed.json().environments).toContainEqual(expect.objectContaining({id:account.id,access:'use',effective:true,can_control:false}));
  const reset=await app.inject({method:'PUT',url:path,headers:{cookie:cookies.admin},payload:{entries:[{id:'native',access:'inherit'},{id:account.id,access:'inherit'}]}});
  expect(reset.statusCode).toBe(200);expect(canUseEnvironment('codex','native',other.id)).toBe(true);expect(canUseEnvironment('codex',account.id,other.id)).toBe(false);
  expect((await app.inject({method:'PUT',url:path,headers:{cookie:cookies.admin},payload:{entries:[{id:'unknown',access:'allow'}]}})).statusCode).toBe(400);
 });
 it('publishes Grok weekly samples, daily and hourly shares and cycle rankings from gateway receipts',async()=>{
  const {initAccountUsage,usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
  const {initAccountStatus,cachedAccountStatus}=await import('../src/services/agents/codex/account-status.js');
  const {saveGrokCredential,grokCliBaseUrl}=await import('../src/services/agents/codex/grok-subscription.js');
  const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
  const {usageDay,usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
  initAccountUsage();initAccountStatus();
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  const id='provider:fixture',now=Date.now(),timezone=usageTimezone();
  const start=new Date(now-86400000),end=new Date(now+6*86400000);
  updateAgentManagement('codex',state=>({...state,providers:[{id:'fixture',name:'Fixture',kind:'responses',enabled:true,
    fields:{baseUrl:grokCliBaseUrl,codexHome:join(db.dir,'grok'),models:['grok-4.7']}}]}));
  saveGrokCredential('fixture',{accessToken:'fixture',refreshToken:'fixture',email:'grok@example.invalid',expiresAt:end.getTime()});
  const source=usageIdentity(getCodexEnvironment(id));
  const day=usageDay(now,timezone),checkpoint=new Date(now+1000).toISOString();
  const store=getDb();
  store.prepare('INSERT INTO codex_usage_status VALUES(?,?,NULL,0)').run(id,checkpoint);
  store.prepare('INSERT INTO codex_usage_sources VALUES(?,?)').run(id,source);
  store.prepare('INSERT INTO codex_usage_snapshots VALUES(?,1)').run(id);
  store.prepare('INSERT INTO codex_usage_dedup_status(account,ready) VALUES(?,1)').run(id);
  store.prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run(id,day,timezone);
  store.prepare('INSERT INTO codex_usage_scan_boundary VALUES(?,?)').run(id,checkpoint);
  const tokens={input_tokens:100,cached_input_tokens:50,reasoning_output_tokens:0,output_tokens:20,total_tokens:120};
  for(const amount of [3,1])store.prepare(`INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens,estimate)
    VALUES(?,'api',?,?,?,?,'grok-4.7',1,?,?)`).run(id,String(amount),now,'/tmp/project-'+amount,owner.id,JSON.stringify(tokens),JSON.stringify({unit:'USD',amount}));
  seedUsageLedger(id,{day,timezone,source,checkpoint,quota:[],history:[],current:[]});
  const upstream=vi.fn(async()=>Response.json({config:{creditUsagePercent:14,currentPeriod:{type:'USAGE_PERIOD_TYPE_WEEKLY',start,end}}}));
  vi.stubGlobal('fetch',upstream);
  await collectAccountStatus(id);
  expect(cachedAccountStatus(id)).toMatchObject({quota:{usedPercent:14,remainingPercent:86,windowDurationMins:10080}});
  store.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)').run(id,source,'grok@example.invalid',new Date(now-60000).toISOString(),Math.floor(end.getTime()/1000),12);
  const base='/api/codex/environments/'+id;
  const read=(suffix:string,cookie=cookies.admin)=>app.inject({url:base+suffix,headers:{cookie}});
  expect((await read('/grok-allowance')).json().allowance.remainingPercent).toBe(86);
  expect(upstream).toHaveBeenCalledTimes(1);
  const range='/insights?from='+day+'&to='+day;
  try{
   await usageReports.refreshUsageReports();
   for(const granularity of ['day','hour']){
    const report=(await read(range+'&view=periods&granularity='+granularity)).json().usage;
    expect(report.rows).toMatchObject([{estimated_usd:4,actual_quota:2,tokens:{total_tokens:240}}]);
   }
   expect((await read(range)).json().usage.quota_range.unallocated_reasons.no_receipt).toBe(0);
   const daily=(await read(range+'&dimension=project')).json().usage;
   expect(daily).toMatchObject({observed:2,rows:[{actual_quota:1.5,children:[{name:'ymchen'}]},{actual_quota:0.5}]});
   const cycle=(await read('/insights?view=cycle&dimension=user')).json().usage;
   expect(cycle).toMatchObject({cycle:{used_percent:14},rows:[{name:'ymchen',requests:2,actual_quota:14,estimated_usd:4}]});
   expect((await read(range+'&dimension=user',cookies.other)).statusCode).toBeGreaterThanOrEqual(403);
   upstream.mockRejectedValueOnce(Error('offline'));
   await collectAccountStatus(id);
   expect(cachedAccountStatus(id)).toMatchObject({stale:true,quota:{usedPercent:14}});
   expect((await read('/grok-allowance')).json().allowance).toMatchObject({usedPercent:14,stale:true});
   saveGrokCredential('fixture',{accessToken:'new',refreshToken:'new',email:'another@example.invalid',expiresAt:end.getTime()});
   expect(cachedAccountStatus(id)).toMatchObject({pending:true,quota:null});
   upstream.mockRejectedValueOnce(Error('offline'));
   expect((await read('/grok-allowance')).statusCode).toBe(502);
  }finally{await usageReports.stopUsageReports();}
 },30000);
 it.each([7,30])('publishes %i-day reset trees and the day total together only to authorized account readers',async days=>{
  const {initAccountUsage,usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
  const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
  const {usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
  initAccountUsage();
  (await import('../src/services/agents/codex/account-status.js')).initAccountStatus();
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  const db=getDb(),day='2026-12-28',timezone=usageTimezone(),source=usageIdentity(getCodexEnvironment('native'));
  const at=(s:number)=>new Date(Date.parse(day+'T08:11:00')+s*1000).toISOString(),checkpoint=at(120);
  db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(checkpoint);
  db.prepare("INSERT INTO codex_usage_sources VALUES('native',?)").run(source);
  db.prepare("INSERT INTO codex_usage_snapshots VALUES('native',1)").run();
  db.prepare("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1)").run();
  db.prepare("INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES('native',?,?)").run(day,timezone);
  const tokens={input_tokens:100,cached_input_tokens:50,reasoning_output_tokens:0,output_tokens:20,total_tokens:120};
  db.prepare("INSERT INTO codex_usage_scan_boundary VALUES('native',?)").run(checkpoint);
  const reset=Date.parse(at(50))/1000;
  const deadline=reset+days*86400;
  db.prepare("INSERT INTO codex_account_status VALUES('native',?,?,?,NULL)").run(source,JSON.stringify({
    quota:{windowDurationMins:days*1440,resetsAt:deadline}}),checkpoint);
  for(const [s,used] of [[-60,45],[0,64],[60,64],[90,0],[120,1]]){
    db.prepare("INSERT INTO codex_quota_samples VALUES('native',?,'fixture@example.invalid',?,?,?)")
      .run(source,at(s),s<=60?reset:deadline,used);
  }
  seedUsageLedger('native',{day,timezone,source,checkpoint,quota:[],history:[],current:[48,49,50].map(s=>
    [day,at(0),'/data/test/work','gpt-6-astra',s===49?'priority':'default',tokens,1,null,s===48?'native':'openai',at(-660),at(s),String(s)])});
  const url='/api/codex/environments/native/insights?from='+day+'&to='+day;
  try{
   await usageReports.refreshUsageReports();
   // An old API request in the same native home must not enter the subscription.
   for(const granularity of ['day','hour']){
    const result=await app.inject({url:url+'&granularity='+granularity,headers:{cookie:cookies.admin}});
    expect(result.json().usage.rows).toMatchObject([{tokens:{total_tokens:240},usd_coverage:{total:2}}]);
   }
   for(const dimension of ['project','user']){
    const query=url+'&dimension='+dimension;
    const response=await app.inject({url:query,headers:{cookie:cookies.admin}});
    expect(response.statusCode).toBe(200);
    expect(response.json().usage).toMatchObject({rows:[{requests:2,accelerated_requests:1,last_active_ms:Date.parse(at(50)),children:[{accelerated_requests:1}]}],quota_segments:[
      {quota:19,rows:[{requests:1,accelerated_requests:1,actual_quota:19,last_active_ms:Date.parse(at(49))}]},
      {start_ms:reset*1000,quota:1,rows:[{requests:1,actual_quota:1,last_active_ms:Date.parse(at(50))}]}
    ]});
    expect(response.json().usage.quota_segments[1].rows[0].accelerated_requests).toBeUndefined();
    const start=Date.parse(at(-660));
    const hourly=await app.inject({url:query+'&granularity=hour&start_ms='+start+'&end_ms='+start,headers:{cookie:cookies.admin}});
    expect(hourly.json().usage).toMatchObject({observed:20,rows:[{requests:2,actual_quota:20,accelerated_requests:1,
      last_active_ms:Date.parse(at(50)),tokens:{total_tokens:240},children:[{requests:2,actual_quota:20}]}]});
    expect(hourly.json().usage.quota_segments).toBeUndefined();
    expect((await app.inject({url:query,headers:{cookie:cookies.other}})).statusCode).toBe(404);
   }
  }finally{await usageReports.stopUsageReports();}
 },30000);
 it('links hourly account selections to both trees using the whole selected USD denominator',async()=>{
  const {initAccountUsage,usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
  const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
  const {usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
  const {localHour}=await import('../src/services/agents/codex/quota-ledger.js');
  initAccountUsage();
  (await import('../src/services/agents/codex/account-status.js')).initAccountStatus();
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  const db=getDb(),day='2026-12-31',timezone=usageTimezone(),source=usageIdentity(getCodexEnvironment('native'));
  const start=Date.parse(day+'T08:00:00'),hour=localHour(timezone);
  const at=(s:number)=>new Date(start+s*1000).toISOString(),checkpoint=at(7320);
  db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(checkpoint);
  db.prepare("INSERT INTO codex_usage_sources VALUES('native',?)").run(source);
  db.prepare("INSERT INTO codex_usage_snapshots VALUES('native',1)").run();
  db.prepare("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1)").run();
  db.prepare("INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES('native',?,?)").run(day,timezone);
  db.prepare("INSERT INTO codex_usage_scan_boundary VALUES('native',?)").run(checkpoint);
  const reset=start/1000+86400;
  for(const [sec,used] of [[1,10],[61,12],[3601,12],[3661,12]]){
   db.prepare("INSERT INTO codex_quota_samples VALUES('native',?,'fixture@example.invalid',?,?,?)")
     .run(source,at(sec),reset,used);
  }
  const receipt=(sec:number,path:string,model='gpt-6-astra')=>[day,at(sec),'/data/'+path,model,'default',
   {input_tokens:100,cached_input_tokens:50,reasoning_output_tokens:0,output_tokens:20,total_tokens:120},
   1,null,null,hour(start+sec*1000),at(sec),String(sec)];
  seedUsageLedger('native',{day,timezone,source,checkpoint,quota:[],history:[],current:[
    receipt(0,'alice/app'),receipt(20,'bob/app'),receipt(3599,'alice/docs'),receipt(3600,'alice/app'),receipt(7200,'alice/app','unpriced'),
  ]});
  const url='/api/codex/environments/native/insights?from='+day+'&to='+day;
  const read=(suffix:string,cookie=cookies.admin)=>app.inject({url:url+suffix,headers:{cookie}});
  const query=(dim:string,first=0,last=first)=>'&granularity=hour&dimension='+dim+'&start_ms='+(start+first*3600000)+'&end_ms='+(start+last*3600000);
  try{
   await usageReports.refreshUsageReports();
   const chart=(await read('&view=periods&granularity=hour')).json().usage;
   const shares='&view=rankings&granularity=hour&start_ms='+start+'&end_ms='+start;
   expect((await read(shares,cookies.other)).statusCode).toBe(404);
   const selected=(await read(shares)).json().usage.rows;
   expect(selected).toEqual(expect.arrayContaining([
    expect.objectContaining({label:'app',last_active_ms:start+20000}),
    expect.objectContaining({label:'docs',last_active_ms:start+3599000}),
   ]));
   const daily=(await read('&view=rankings')).json().usage.rows;
   expect(daily.find((row:any)=>row.label==='app').last_active_ms).toBe(start+7200000);
   const detail=(await read('&granularity=hour')).json().usage.rows;
   expect(detail.find((row:any)=>row.cwd==='/data/alice/app'&&Date.parse(row.hour)===start).last_active_ms).toBe(start);
   for(const dim of ['project','user']){
    const result=await read(query(dim));
    expect(result.statusCode,result.body).toBe(200);
    const single=result.json().usage;
    expect(single).toMatchObject({dimension:dim,start_ms:start,end_ms:start,observed:2,report_generated_at:chart.report_generated_at,total_rows:2});
    expect(single.rows[0]).toMatchObject({name:dim==='user'?'alice':'app',requests:2,tokens:{total_tokens:240}});
    expect(single.rows[0].children).toHaveLength(2);
    expect(single.rows[0].actual_quota).toBeCloseTo(4/3);
    const both=(await read(query(dim,0,1))).json().usage;
    expect(both.rows[0]).toMatchObject({requests:3,actual_quota:1.5,last_active_ms:start+3600000});
    expect(both.rows[0].children[0]).toMatchObject({requests:2,actual_quota:1});
    for(const [key,value] of [['requests',4],['actual_quota',2]] as const)
     expect(both.rows.reduce((n:number,r:any)=>n+r[key],0)).toBeCloseTo(value);
    const periods=chart.rows.filter((r:any)=>Date.parse(r.hour)<start+7200000);
    for(const metric of [(r:any)=>r.tokens.total_tokens,(r:any)=>r.tokens.cached_input_tokens,(r:any)=>r.estimated_usd])
     expect(both.rows.reduce((n:number,r:any)=>n+metric(r),0)).toBeCloseTo(periods.reduce((n:number,r:any)=>n+metric(r),0),10);
    const page=(await read(query(dim,0,1)+'&limit=1')).json().usage;
    expect(page.rows[0].actual_quota).toBeCloseTo(1.5);
    expect((await read(query(dim,0,1)+'&offset=1&version='+page.version)).json().usage.rows).toEqual(both.rows.slice(1));
    expect((await read(query(dim)+'&version='+page.version)).statusCode).toBe(409);
    expect((await read(query(dim,1))).json().usage.rows[0]).toMatchObject({requests:1,actual_quota:0});
    expect((await read(query(dim,2))).json().usage).toMatchObject({partial:true,rows:[{requests:1,estimated_usd:null,actual_quota:null}]});
    expect((await read(query(dim),cookies.other)).statusCode).toBe(404);
   }
   for(const invalid of [query('user',1,0),query('project',-24),query('user',0.5),'&dimension=user&granularity=hour',
    '&dimension=user&start_ms='+start+'&end_ms='+start,query('user')+'&view=cycle',query('project').split('&end_ms')[0]]){
    expect((await read(invalid)).statusCode,invalid).toBe(400);
   }
  }finally{await usageReports.stopUsageReports();}
 },30000);
 it('recovers only missing direct shared-key turns after the first API import, once',async()=>{
  const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
  const {importSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
  const {homeFor,Journal}=await import('../src/services/agents/stdio/history.js');
  const db=getDb(),env='provider:shared';
  // Simulate an installation which already completed the original migration.
  const write=(id:string,name:string,offset=-60000)=>{
    const log=new Journal(homeFor('freehand',id));
    try{
      const at=new Date(Date.now()+offset).toISOString();
      log.save({id:name,role:'assistant',phase:'final_answer',timestamp:at,statistics:{
        tokens:{total_tokens:110},requests:2,complete:true,item_at:at,
      }} as any);
    }finally{log.close();}
  };
  const direct=randomUUID(),linked=randomUUID();
  for(const [id,binding] of [[direct,env],[linked,'linked:freehand:shared']]){
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id,agent_environment_id)
      VALUES(?,'p','test','released','session','freehand','freehand',?,?,?)`).run(id,id,owner.id,binding);
    const log=new Journal(homeFor('freehand',id),true);
    try{log.bind({owner:owner.id,remote:'test',environment:binding,model:'m'});}finally{log.close();}
    write(id,'original');
  }
  db.exec('DROP TABLE IF EXISTS subscription_usage_import');
  initAccountStatus();
  importSubscriptionUsage(env);
  const count=()=>db.prepare(`SELECT sum(requests) FROM subscription_receipts WHERE account=?`).pluck().get(env);
  expect(count()).toBe(4);
  db.exec('DROP INDEX IF EXISTS subscription_import_account');
  write(direct,'missing');
  write(linked,'already-metered');
  initAccountStatus();
  write(direct,'after-cutoff',60000);
  importSubscriptionUsage(env);
  expect(count()).toBe(6);
  write(direct,'metered-live');
  initAccountStatus();
  importSubscriptionUsage(env);
  expect(count()).toBe(6);
 });
 it('recovers pre-upgrade login turns once in project and hourly reports without reimporting API traffic',async()=>{
  const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
  const {importSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
  const {homeFor,Journal}=await import('../src/services/agents/stdio/history.js');
  const {grokCliBaseUrl}=await import('../src/services/agents/codex/grok-subscription.js');
  const {usageDay,usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  const db=getDb(),env='provider:login';
  const start=new Date(2026,11,28,23,59).getTime();
  const at=new Date(start+120000).toISOString(),day=usageDay(start);
  updateAgentManagement('codex',()=>({defaults:{},providers:[
    {id:'login',name:'Login',kind:'responses',enabled:true,fields:{authMode:'grok_subscription',models:['grok-4.7'],baseUrl:grokCliBaseUrl}},
    {id:'key',name:'Login',kind:'responses',enabled:true,fields:{authMode:'api',models:['grok-4.7'],baseUrl:grokCliBaseUrl}},
  ]}));
  initAccountStatus();
  const tokens={input_tokens:722178,cached_input_tokens:670100,output_tokens:20100,total_tokens:742278,reasoning_output_tokens:13800};
  const write=(id:string,binding:string)=>{
    const log=new Journal(homeFor('freehand',id),true);
    try{
      log.bind({owner:owner.id,remote:'fixture',environment:binding,model:'grok-4.7'});
      log.save({id:randomUUID(),role:'assistant',phase:'final_answer',timestamp:at,statistics:{tokens,requests:25,
        complete:true,item_at:at,conclusion:{start_at:new Date(start).toISOString()},cost:{unit:'USD',amount:0.559864,complete:true}}} as any);
    }finally{log.close();}
  };
  const native=randomUUID();
  for(const [id,binding,journalBinding] of [[native,env,env],[randomUUID(),'provider:key','provider:key'],[randomUUID(),env,'provider:other']]){
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id,agent_environment_id)
      VALUES(?,'p','test','running','session','freehand','freehand',?,?,?)`).run(id,id,owner.id,binding);
    write(id,journalBinding);
  }
  db.exec('DROP INDEX IF EXISTS subscription_import_binding');
  initAccountStatus();
  const log=new Journal(homeFor('freehand',native));
  try{
    for(const phase of ['commentary','final_answer'])log.save({id:phase,role:'assistant',phase,timestamp:at,
      statistics:{tokens,requests:25,item_at:phase==='commentary'?at:new Date(Date.now()+60000).toISOString()}} as any);
  }finally{log.close();}
  importSubscriptionUsage(env);
  importSubscriptionUsage('provider:key');
  initAccountStatus();
  importSubscriptionUsage(env);
  expect(db.prepare('SELECT account,requests FROM subscription_receipts').all()).toEqual([{account:env,requests:25}]);
  db.prepare('INSERT INTO codex_usage_status VALUES(?,?,NULL,0)').run(env,new Date().toISOString());
  db.prepare('INSERT INTO codex_usage_dedup_status(account,ready) VALUES(?,1)').run(env);
  db.prepare('INSERT INTO codex_usage_snapshots VALUES(?,1)').run(env);
  db.prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run(env,day,usageTimezone());
  const {USAGE_RULE_VERSION}=await import('../src/services/agents/codex/account-usage.js');
  db.prepare("INSERT INTO codex_usage_rule_versions(account,version,state) VALUES(?,?,'ready')").run(env,USAGE_RULE_VERSION);
  // A prior day's unpriced Claude receipt must not mark the selected Freehand day incomplete.
  const previous=new Date(2026,11,27,12);
  const priorDay=usageDay(previous.getTime());
  db.prepare("INSERT INTO session_statistics_sources VALUES('login-claude','claude','thread',?,100,'file',0,0,'','','',0,1,1,'null','{}','{}')")
    .run('claude-provider:_codex_login');
  db.prepare("INSERT INTO session_tab_usage_sources(tab_id,source,project_id,owner_id) VALUES('tab','login-claude','p',?)").run(owner.id);
  db.prepare("INSERT INTO session_statistics_requests VALUES('login-claude','missing','generation',0,NULL,0,?)")
    .run(JSON.stringify({id:'missing',at:previous.toISOString(),tokens,dimensions:{model:'grok-4.7'}}));
  const url='/api/codex/environments/'+env+'/insights?from='+day+'&to='+day;
  try{
    for(const granularity of ['day','hour']){
      await usageReports.refreshUsageReports();
      const result=await app.inject({url:url+'&granularity='+granularity,headers:{cookie:cookies.admin}});
      expect(result.statusCode).toBe(200);
      expect(result.json().usage).toMatchObject({partial:false,error:null});
      const earlier=await app.inject({url:url.replaceAll(day,priorDay)+'&granularity='+granularity,headers:{cookie:cookies.admin}});
      expect(earlier.json().usage).toMatchObject({partial:true,rows:[{date:priorDay}]});
      const periods=await app.inject({url:url+'&view=periods&granularity='+granularity,headers:{cookie:cookies.admin}});
      expect(periods.json().usage.partial).toBe(false);
      const ranked=await app.inject({url:url+'&view=rankings&granularity='+granularity,headers:{cookie:cookies.admin}});
      expect(ranked.json().usage.partial).toBe(false);
      const both=await app.inject({url:url.replace(day,priorDay)+'&granularity='+granularity,headers:{cookie:cookies.admin}});
      expect(both.json().usage.partial).toBe(true);
      const {rows}=result.json().usage;
      expect(rows).toMatchObject([{date:day,project_name:'Project',tokens,api_cost:{amount:0.559864,coverage:{total:25,covered:25}}}]);
      if(granularity==='hour')expect(rows[0].hour).toContain(day+'T23:00:00');
    }
    db.prepare("UPDATE session_statistics_sources SET caught_up=0 WHERE source='login-claude'").run();
    await usageReports.refreshUsageReports();
    const incomplete=await app.inject({url,headers:{cookie:cookies.admin}});
    expect(incomplete.json().usage.partial).toBe(true);
    expect((await app.inject({url,headers:{cookie:cookies.other}})).statusCode).toBe(403);
  }finally{await usageReports.stopUsageReports();}
 },30000);
 it('excludes copied Codex receipts and pre-rotation events from both views of an API key',async()=>{
  const {changeUpstreams}=await import('../src/services/agents/api-upstreams.js');
  const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
  const {usageDay,usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
  const {localHour}=await import('../src/services/agents/codex/quota-ledger.js');
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  (await import('../src/services/agents/codex/account-usage.js')).initAccountUsage();
  initAccountStatus();
  const input={action:'save_key',baseUrl:'https://copied.invalid/v1',name:'sample',apiKey:'fixture-copy',
    fields:{protocol:'responses',models:['m']}};
  const {keyId,upstreams}=await changeUpstreams(input,admin.id);
  const account='provider:'+keyId,db=getDb(),now=Date.now()-60000;
  const day=usageDay(now),zone=usageTimezone(),cwd='/tmp/fixture-project';
  db.prepare('INSERT INTO codex_usage_status VALUES(?,?,NULL,0)').run(account,new Date().toISOString());
  db.prepare('INSERT INTO codex_usage_dedup_status(account,ready) VALUES(?,1)').run(account);
  db.prepare('INSERT INTO codex_usage_snapshots VALUES(?,1)').run(account);
  db.prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run(account,day,zone);
  const add=(id:string,provider:string,at:number,total:number)=>{
    const tokens=JSON.stringify({input_tokens:total-10,output_tokens:10,cached_input_tokens:0,total_tokens:total,
      reasoning_output_tokens:0,requests:1,_timezone:zone});
    db.prepare(`INSERT INTO codex_usage_dedup_events(account,event_key,day,hour,at,cwd,model,provider,tokens)
      VALUES(?,?,?,?,?,?,'m',?,?)`).run(account,id,usageDay(at),localHour(zone)(at),new Date(at).toISOString(),cwd,provider,tokens);
    db.prepare(`INSERT INTO codex_usage_events VALUES(?,?,?,?,'m',NULL,?)`).run(account,id,usageDay(at),cwd,tokens);
  };
  const check=async(total:number)=>{
    await usageReports.refreshUsageReports();
    for(const unit of ['day','hour']){
      const result=await app.inject({headers:{cookie:cookies.admin},url:`/api/codex/environments/${account}/insights?granularity=${unit}`});
      expect(result.statusCode).toBe(200);
      expect(result.json().usage.rows).toMatchObject([{usd_coverage:{total:1},tokens:{total_tokens:total}}]);
    }
  };
  try{
    add('copy','native',now,300);
    add('local',keyId,now,120);
    await check(120);
    await changeUpstreams({...input,baseUrl:undefined,upstreamId:upstreams[0].id,id:keyId,apiKey:'fixture-rotated'},admin.id);
    add('next',keyId,Date.now(),250);
    await check(250);
  }finally{await usageReports.stopUsageReports();}
 },30000);
 it('restores retired API receipts after re-adding a key and isolates later rotations',async()=>{
  const {changeUpstreams}=await import('../src/services/agents/api-upstreams.js');
  const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
  const {recordApiReceipt}=await import('../src/services/agents/gateway-receipts.js');
  const {usageRequestKey}=await import('../src/services/agents/codex/usage-storage.js');
  const {usageDay}=await import('../src/services/agents/codex/usage-time.js');
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  initAccountStatus();
  const db=getDb(),now=Date.now()-60000,at=new Date(now).toISOString(),day=usageDay(now);
  const save={action:'save_key',baseUrl:'https://retired.invalid/v1',name:'first',apiKey:'fixture-one',
    fields:{protocol:'responses',models:['m']}};
  const {keyId:old,upstreams}=await changeUpstreams(save,admin.id);
  const account='provider:'+old,cwd='/tmp/fixture-project';
  const tokens={input_tokens:100,cached_input_tokens:10,output_tokens:20,total_tokens:120,reasoning_output_tokens:5};
  const cost={unit:'USD',amount:0.02,complete:true,basis:'api'};
  for(const agent of ['claude','codex']){
    const environment=agent==='claude'?'claude-provider:_codex_'+old:account;
    db.prepare("INSERT INTO session_statistics_sources VALUES(?,?, 'thread',?,100,'file',0,0,'','','',0,1,1,'null','{}','{}')").run(agent,agent,environment);
    db.prepare("INSERT INTO session_tab_usage_sources(tab_id,source,project_id,owner_id) VALUES('tab',?,'p',?)").run(agent,owner.id);
    for(const id of ['original','copy','subscription'])db.prepare("INSERT INTO session_statistics_requests VALUES(?,?,'generation',0,NULL,0,?)")
      .run(agent,id,JSON.stringify({id,at,tokens,inherited:id==='copy',dimensions:{model:'m'},
        cost:id==='subscription'?{...cost,basis:'public_usd_reference'}:cost}));
  }
  db.prepare(`INSERT INTO codex_usage_dedup_events(account,event_key,day,at,cwd,model,provider,tokens)
    VALUES(?,?,?,?,?,'m',?,?)`).run(account,usageRequestKey('original'),day,at,cwd,old,JSON.stringify({...tokens,_session:'thread'}));
  recordApiReceipt(account,now,cwd,owner.id,'m',tokens,'original',cost,'claude',{engine:'claude'});
  recordApiReceipt(account,now,cwd,owner.id,'m',tokens,'auxiliary',cost,'claude',{engine:'claude'});
  recordApiReceipt(account,now,cwd,owner.id,'m',tokens,'gateway',cost,undefined,{engine:'freehand'});
  await changeUpstreams({action:'delete_key',id:old},admin.id);
  recordApiReceipt(account,Date.now()+1000,cwd,owner.id,'m',tokens,'after',cost,undefined,{engine:'freehand'});
  const edit={...save,baseUrl:undefined,upstreamId:upstreams[0].id};
  const {keyId:id}=await changeUpstreams({...edit,name:'renamed'},admin.id);
  const {keyId:other}=await changeUpstreams({...edit,apiKey:'fixture-other'},admin.id);
  const request=(route:string,cookie=cookies.admin,unit='day')=>app.inject({headers:{cookie},
    url:`/api/codex/environments/provider:${route}/insights?from=${day}&to=${day}&granularity=${unit}`});
  try{
    for(let pass=0;pass<2;pass++){
      await usageReports.refreshUsageReports();
      for(const unit of ['day','hour']){
        const response=await request(id,cookies.admin,unit);
        expect(response.statusCode).toBe(200);
        expect(response.json().usage.recovered_requests).toBe(4);
        expect(response.json().usage.rows).toMatchObject([{project_name:'Project',usd_coverage:{total:4},
          tokens:{total_tokens:480},api_cost:{amount:expect.closeTo(0.08,8)}}]);
      }
      expect((await request(other)).json().usage.rows).toEqual([]);
      expect((await request(id,cookies.owner)).statusCode).toBe(403);
      await usageReports.stopUsageReports();
    }
    const {appendApiUsage}=await import('../src/services/agents/codex/api-usage-report.js');
    const {unavailableUsage}=await import('../src/services/agents/codex/account-usage.js');
    db.prepare(`INSERT INTO session_statistics_requests VALUES('codex','missing', 'generation',0,NULL,0,?)`)
      .run(JSON.stringify({id:'missing',at,tokens,dimensions:{model:'m'},cost}));
    const daily:usageReports.UsageReport=unavailableUsage(),hourly:usageReports.UsageReport=unavailableUsage();
    const gaps=appendApiUsage(['provider:'+id],daily,hourly,100);
    expect(gaps).toEqual([hourly.rows[0].hour]);
    expect(daily.rows[0].usd_coverage.total).toBe(4);
    recordApiReceipt('provider:'+id,now,cwd,owner.id,'m',tokens,'before-rotation',cost,undefined,{engine:'freehand'});
    await changeUpstreams({...edit,id,name:'renamed',apiKey:'fixture-rotated'},admin.id);
    await usageReports.refreshUsageReports();
    expect((await request(id)).json().usage.rows).toEqual([]);
    const replacement=await changeUpstreams({...edit,name:'returned'},admin.id);
    await usageReports.refreshUsageReports();
    expect((await request(replacement.keyId)).json().usage.rows).toMatchObject([{usd_coverage:{total:5}}]);
  }finally{await usageReports.stopUsageReports();}
 },30000);
 it('combines API key usage across engines without re-counting imported turns or crossing credentials',async()=>{
  const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
  const {importSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
  const {homeFor,Journal}=await import('../src/services/agents/stdio/history.js');
  const time=await import('../src/services/agents/codex/usage-time.js');
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  const db=getDb(),env='provider:shared',now=Date.now()-60000,at=new Date(now).toISOString(),day=time.usageDay(now);
  const {mkdirSync,writeFileSync}=await import('node:fs');
  const home=process.env.CODEX_HOME!;
  mkdirSync(home,{recursive:true});
  writeFileSync(join(home,'config.toml'),[
    'model_provider = "legacy"','[model_providers.legacy]',
    'base_url = "https://fixture.invalid/v1"','env_key = "TEST_NATIVE_WALLET"',
  ].join('\n'));
  const tokens={input_tokens:100,cached_input_tokens:10,output_tokens:20,total_tokens:120,reasoning_output_tokens:5};
  updateAgentManagement('codex',()=>({defaults:{},providers:['shared','different','native'].map(id=>({
    id,name:'Same name',kind:id==='native'?'native':'responses',enabled:true,fields:{authMode:'api',models:['m'],baseUrl:'https://fixture.invalid/v1'},
  }))}));
  for(const name of ['shared','different','native'])db.prepare('INSERT INTO settings(key,value) VALUES(?,?)')
    .run('agent_management_codex_provider_secret:'+name,sealAgentSecret('fixture-'+(name==='native'?'shared':name),'codex-provider:'+name));
  for(const [agent,binding] of [['freehand',env],['pi','linked:pi:shared'],['opencode',env],['deepseek',env],['freehand','provider:different']]){
    const id=randomUUID();
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id,agent_environment_id)
      VALUES(?,'p','test','released','session',?,?,?,?,?)`).run(id,agent,agent,id,owner.id,binding);
    const log=new Journal(homeFor(agent,id),true);
    try{
      log.bind({owner:owner.id,remote:'test',environment:binding,model:'m'});
      for(const phase of ['commentary','final_answer'])log.save({id:phase,role:'assistant',phase,timestamp:at,
        statistics:{tokens,requests:3,complete:true,item_at:at,cost:{unit:'USD',amount:0.02,complete:true}}} as any);
    }finally{log.close();}
  }
  db.exec('DROP TABLE IF EXISTS subscription_usage_import');
  initAccountStatus();
  importSubscriptionUsage(env);
  importSubscriptionUsage('provider:different');
  importSubscriptionUsage(env);
  for(const account of [env,'native']){
    db.prepare('INSERT INTO codex_usage_status VALUES(?,?,NULL,0)').run(account,new Date().toISOString());
    db.prepare('INSERT INTO codex_usage_dedup_status(account,ready) VALUES(?,1)').run(account);
    db.prepare('INSERT INTO codex_usage_snapshots VALUES(?,1)').run(account);
    db.prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run(account,day,time.usageTimezone());
  }
  const {recordApiReceipt}=await import('../src/services/agents/gateway-receipts.js');
  for(let i=0;i<2;i++)recordApiReceipt(env,now,'/tmp/fixture-project',owner.id,'m',tokens,'same-response',{unit:'USD',amount:0},undefined,{engine:'freehand'});
  db.prepare("INSERT INTO session_statistics_sources VALUES('claude-api','claude','thread',?,100,'file',0,0,'','','',0,1,1,'null','{}','{}')").run('claude-provider:_codex_shared');
  db.prepare("INSERT INTO session_tab_usage_sources(tab_id,source,project_id,owner_id) VALUES('tab','claude-api','p',?)").run(owner.id);
  // One receipt later appears in native history. An auxiliary request never does.
  for(const message of ['false','auxiliary','auxiliary']){
    recordApiReceipt(env,now,'/tmp/fixture-project',owner.id,'m',tokens,message,{unit:'USD',amount:0.01},'claude-api',{engine:'claude'});
  }
  for(const inherited of [true,false]){
    db.prepare("INSERT INTO session_statistics_requests VALUES('claude-api',?,'generation',0,NULL,0,?)")
      .run(String(inherited),JSON.stringify({id:String(inherited),at,tokens,inherited,dimensions:{model:'m'},
        cost:{basis:'api',unit:'USD',amount:0.02,complete:true}}));
  }
  db.prepare("INSERT INTO codex_usage_dedup_events(account,event_key,day,hour,at,cwd,model,tokens) VALUES(?,'native',?,?,?,?,?,?)")
    .run(env,day,(await import('../src/services/agents/codex/quota-ledger.js')).localHour(time.usageTimezone())(now),at,
      '/tmp/fixture-project','m',JSON.stringify({...tokens,_timezone:time.usageTimezone()}));
  db.prepare("INSERT INTO codex_usage_events VALUES(?,'native',?,'/tmp/fixture-project','m',NULL,?)").run(env,day,JSON.stringify({...tokens,requests:1}));
  // One copied receipt and one request made only through the historical binding.
  for (const key of ['native','historical']) {
    db.prepare(`INSERT INTO codex_usage_dedup_events(account,event_key,day,hour,at,cwd,model,tokens)
      SELECT 'native',?,day,hour,at,cwd,model,tokens FROM codex_usage_dedup_events WHERE account=?`).run(key,env);
    db.prepare(`INSERT INTO codex_usage_events SELECT 'native',?,day,cwd,model,tier,tokens FROM codex_usage_events WHERE account=?`).run(key,env);
  }
  const url='/api/codex/environments/'+env+'/insights?from='+day+'&to='+day;
  try{
    for(let i=0;i<2;i++){
      await usageReports.refreshUsageReports();
      for(const granularity of ['day','hour']){
        const endpoint=i===0?url:url.replace(env,'native');
        const result=await app.inject({url:endpoint+'&granularity='+granularity,headers:{cookie:cookies.admin}});
        expect(result.statusCode).toBe(200);
        expect(result.json().sources).toHaveLength(2);
        if(day===time.usageDay())expect(result.json().usage.api_pricing.today).toMatchObject({coverage:{total:17,covered:15}});
        expect(result.json().usage.rows).toMatchObject([{project_name:'Project',usd_coverage:{total:17,covered:15},tokens:{total_tokens:1080},estimated_usd:expect.closeTo(0.11,8)}]);
      }
    }
    expect((await app.inject({url,headers:{cookie:cookies.owner}})).statusCode).toBe(403);
  }finally{await usageReports.stopUsageReports();}
 },30000);
 it('includes shared subscription receipts once in daily, hourly and both ranking orders',async()=>{
  const {initAccountUsage,usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
  const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
  const {homeFor,Journal}=await import('../src/services/agents/stdio/history.js');
  const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
  initAccountUsage();
  (await import("../src/services/agents/model-pricing.js")).initModelPricing();
  const db=getDb(),identity=usageIdentity(getCodexEnvironment('native'));
  const now=Date.now()-60000,at=new Date(now).toISOString();
  const time=await import('../src/services/agents/codex/usage-time.js');
  const day=time.usageDay(now);
  const tokens={input_tokens:100,cached_input_tokens:10,output_tokens:20,total_tokens:120,reasoning_output_tokens:5};
  for(const agent of ['opencode','deepseek','pi', 'freehand']){
   const id=randomUUID(),env='provider:_sub_native';
   db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id,agent_environment_id)
      VALUES(?,'p','test','released','session',?,?,?,?,?)`).run(id,agent,agent,id,owner.id,env);
   const log=new Journal(homeFor(agent,id),true);
   try{
    log.bind({owner:owner.id,remote:'test',environment:env,model:'gpt-6-luna'});
    log.save({id:'final',role:'assistant',timestamp:at,statistics:{tokens,requests:3,complete:true,item_at:at,
      cost:{unit:'USD',amount:0.02,complete:true,breakdown:{input:0.01,output:0.01,cache:0,reasoning:0}}}} as any);
   }finally{log.close();}
  }
  db.prepare("INSERT INTO codex_usage_sources VALUES('native',?)").run(identity);
  db.prepare("INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES('native',?,?)").run(day,time.usageTimezone());
  db.exec('DROP TABLE IF EXISTS subscription_usage_import');
  initAccountStatus();
  const {importSubscriptionUsage}=await import('../src/services/agents/codex/subscription-usage.js');
  importSubscriptionUsage('native');
  importSubscriptionUsage('native');
  db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(new Date().toISOString());
  db.exec("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1); INSERT INTO codex_usage_snapshots VALUES('native',1)");
  db.prepare("INSERT INTO codex_usage_dedup_events(account,event_key,day,hour,at,cwd,model,tokens) VALUES('native','native',?,?,?,?,?,?)")
   .run(day,(await import('../src/services/agents/codex/quota-ledger.js')).localHour(time.usageTimezone())(now),at,'/tmp/fixture-project','gpt-6-luna',JSON.stringify({...tokens,_timezone:time.usageTimezone()}));
  db.prepare("INSERT INTO codex_usage_events VALUES('native','native',?,'/tmp/fixture-project','gpt-6-luna',NULL,?)").run(day,JSON.stringify({...tokens,requests:1}));
  db.prepare("INSERT INTO codex_account_status VALUES('native',?,?,?,NULL)").run(identity,JSON.stringify({
   account:{email:'test@example.invalid'},quota:{windowDurationMins:43200,resetsAt:Math.floor(now/1000)+864000,
   usedPercent:20,remainingPercent:80}}),at);
  const url='/api/codex/environments/native/insights?from='+day+'&to='+day;
  try{
   for(let i=0;i<2;i++){
    await usageReports.refreshUsageReports();
    const read=async(suffix:string)=>(await app.inject({url:url+suffix,headers:{cookie:cookies.admin}})).json().usage;
    const cycle=await app.inject({url:'/api/codex/environments/native/insights?view=cycle&dimension=project',headers:{cookie:cookies.admin}});
    expect(cycle.json().usage.rows).toMatchObject([{requests:10,tokens:{total_tokens:480},actual_quota:20}]);
    const projects=await read('&dimension=project');
    expect(projects.rows).toMatchObject([{name:'Project',requests:10,tokens:{total_tokens:480}}]);
    expect(projects.rows[0].estimated_usd).toBeGreaterThanOrEqual(0.06);
    const users=await read('&dimension=user');
    expect(users.rows.reduce((sum:number,r:any)=>sum+r.requests,0)).toBe(10);
    expect(users.rows).toContainEqual(expect.objectContaining({name:'ymchen',requests:9}));
    for(const unit of ['day','hour']){
      const periods=await read('&view=periods&granularity='+unit);
      expect(periods.rows.reduce((sum:number,r:any)=>sum+r.tokens.total_tokens,0),unit).toBe(480);
      if(unit==='hour'){
       const stamp=Date.parse(periods.rows[0].hour);
       const picked=await read('&dimension=user&granularity=hour&start_ms='+stamp+'&end_ms='+stamp);
       expect(picked.rows).toEqual(users.rows);
      }
    }
   }
   expect((await app.inject({url:url+'&dimension=user',headers:{cookie:cookies.other}})).statusCode).toBe(404);
  }finally{await usageReports.stopUsageReports();}
 },30000);
 it.each([7,30])('ranks only receipts in the current %i-day subscription cycle, including a partial first hour',async days=>{
  (await import('../src/services/agents/codex/account-usage.js')).initAccountUsage();
  (await import('../src/services/agents/codex/account-status.js')).initAccountStatus();
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  const url='/api/codex/environments/native/insights?view=cycle';
  const read=(suffix='')=>app.inject({url:url+suffix,headers:{cookie:cookies.admin}});
  expect((await read('&from=2026-12-01')).statusCode).toBe(400);
  expect((await read()).json().usage).toMatchObject({cycle:null,rows:[]});
  const {usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
  const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
  const identity=usageIdentity(getCodexEnvironment('native'));
  const db=getDb(), start=Math.floor(Date.now()/3600000)*3600000-2*86400000+1830000;
  const at=(delta:number)=>new Date(start+delta).toISOString();
  const reset=start/1000+days*86400;
  const checked=at(86410000);
  const insertStatus=db.prepare("INSERT OR REPLACE INTO codex_account_status VALUES('native',?,?,?,NULL)");
  const status=(resetsAt:number)=>insertStatus.run(identity,JSON.stringify({account:{email:'fixture@example.invalid'},
    quota:{windowDurationMins:days*1440,resetsAt,usedPercent:41,remainingPercent:59}}),checked);
  status(reset);
  db.prepare("INSERT INTO codex_usage_sources VALUES('native',?)").run(identity);
  db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(checked);
  db.exec("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1)");
  const receipt=db.prepare(`INSERT INTO codex_usage_dedup_events(account,event_key,day,hour,at,cwd,model,tier,tokens)
   VALUES('native',?,?,?,?,?,?,?,?)`);
  const cwd='/tmp/fixture-project',model='gpt-6-astra',hour=at(-1830000);
  for(const [i,delta] of [-1,0,30000,86400000,4*86400000].entries()){
    receipt.run(String(i),at(delta).slice(0,10),hour,at(delta),i===3?'/tmp/other':cwd,i===3?'unknown':model,['priority','fast','default','ultrafast','fast'][i],
     JSON.stringify({input_tokens:100,cached_input_tokens:50,output_tokens:20,total_tokens:120,reasoning_output_tokens:0}));
  }
  const interval=db.prepare("INSERT INTO codex_usage_intervals VALUES('native',?,?,?,?)");
  for(const [a,b,points] of [[-60000,-1,30],[1,60000,2]]){
    interval.run(identity,at(b),at(a),JSON.stringify({reset,start:at(a),end:at(b),change:points,hours:[[hour,points]],shares:[[JSON.stringify([at(a).slice(0,10),hour,cwd,model]),points]]}));
  }
  const {refreshUsageReports,stopUsageReports}=await import('../src/services/agents/codex/usage-reports.js');
  try{
   await refreshUsageReports();
   // Simulate a new collection in progress. All permutations and pages must
   // still come from the last atomic publication.
   db.prepare("DELETE FROM codex_usage_dedup_events WHERE account='native'").run();
   const response=await read('&limit=1');
   expect(response.statusCode).toBe(200);
   const {usage}=response.json();
   expect(usage).toMatchObject({cycle:{start_at:at(0),reset_at:at(days*86400000),used_percent:41},total_rows:2,next_offset:1,
    rows:[{name:'Project',requests:2,tokens:{total_tokens:240,input_tokens:200,cached_input_tokens:100,output_tokens:40},actual_quota:41,estimated_usd:expect.any(Number)}]});
   expect(response.body).not.toContain('fixture@example.invalid');
   const next='&offset=1&version='+usage.version;
   expect((await read(next)).json().usage.rows).toMatchObject([{name:'other',requests:1,actual_quota:null,estimated_usd:null}]);
   const users=await read('&dimension=user');
   expect(users.json().usage).toMatchObject({dimension:'user',partial:true,total_rows:1,
    rows:[{name:'未归属',unattributed:true,requests:3,tokens:{total_tokens:360},actual_quota:41}]});
   expect((await read(next+'&dimension=user')).statusCode).toBe(409);
   expect((await read('&dimension=invalid')).statusCode).toBe(400);
   expect((await read('&secondary=user')).statusCode).toBe(400);
   expect((await read('&dimension=user&secondary=user')).statusCode).toBe(400);
   expect((await read('&dimension=model')).statusCode).toBe(400);
   expect((await read('&dimension=project&secondary=model')).statusCode).toBe(400);
   const nested=await read('&dimension=project&secondary=user');
   expect(nested.json().usage.rows[0]).toMatchObject({name:'Project',accelerated_requests:1,last_active_ms:start+30000,children:[{name:'未归属',requests:2,actual_quota:41}]});
   expect(nested.json().usage.rows[0].children[0]).not.toHaveProperty('children');
   expect(nested.json().usage.rows[0].children[0].last_active_ms).toBe(start+30000);
   expect(users.json().usage.rows[0].last_active_ms).toBe(start+86400000);
   expect(users.json().usage.rows[0].children).toMatchObject([
    {name:'Project',last_active_ms:start+30000},{name:'other',accelerated_requests:1,last_active_ms:start+86400000}
   ]);
   expect((await read('&dimension=user&secondary=project&version='+nested.json().usage.version)).statusCode).toBe(409);
   expect((await app.inject({url:url+'&dimension=user',headers:{cookie:cookies.other}})).statusCode).toBe(404);
   status(reset+60);
   await refreshUsageReports();
   expect((await read(next)).statusCode).toBe(409);
   status(Math.floor(Date.now()/1000)-1);
   await refreshUsageReports();
   expect((await read()).json().usage).toMatchObject({cycle:null,rows:[]});
  }finally{await stopUsageReports();}
 },60000);
 it('resolves the insights account once per access check and rechecks a disabled account',async()=>{
  const url='/api/codex/environments/native/insights?granularity=hour';
  const sql=vi.spyOn(getDb(),'prepare');
  const headers={cookie:cookies.admin};
  const response=await app.inject({url,headers});
  expect(response.statusCode).toBe(200);
  expect(sql.mock.calls.filter(([q])=>String(q).includes("SELECT * FROM agent_environments WHERE agent_id='codex'")).length).toBe(1);
  const rank=vi.spyOn(usageReports,'readUsageRankings').mockImplementationOnce(async()=>{
    getDb().exec("INSERT OR REPLACE INTO agent_environments(id,agent_id,name,kind,enabled) VALUES('native','codex','Test','native',0)");
    return {rows:[]} as any;
  });
  expect((await app.inject({url:url+'&view=rankings',headers})).statusCode).toBe(403);
  expect(rank).toHaveBeenCalledOnce();
 });
 it('reads all 5001 selected insights through the HTTP cursor and preserves partial on the final page',async()=>{
  vi.stubEnv('CODEX_HOME',join(db.dir,'fixture-home'));
  const {EventEmitter}=await import('node:events');
  const workers=await import('../src/services/agents/codex/worker.js');
  const path='/api/codex/environments/native/insights';
  const date='2026-12-02';
  const rows=Array.from({length:5001},(_,i)=>({date,cwd:'/'+i,tokens:{total_tokens:1}}));
  const day={initialized:true,partial:false,timezone:'UTC',rows,quota_basis:'interval',
    quota_hours:[{hour:date+'T01:00:00Z',quota:8}]};
  vi.spyOn(workers,'createCodexWorker').mockImplementation(()=>{
   const child=Object.assign(new EventEmitter(),{terminate:async()=>0});
   const key=usageReports.usageReportTarget(['native'],false).key;
   const snapshot=usageReports.packReport({key,generatedAt:'2026-12-03T01:00:00Z',
     day,hour:{...day,partial:true}} as unknown as Omit<usageReports.ReportResult,'bytes'>);
   queueMicrotask(()=>{child.emit('message',{...snapshot,bytes:JSON.stringify(snapshot).length});child.emit('exit',0);});
   return child as unknown as import('node:worker_threads').Worker;
  });
  const read=async(query:string)=>{
   const res=await app.inject({url:path+query,headers:{cookie:cookies.admin}});
   expect(res.statusCode).toBe(200);
   return res.json().usage;
  };
  try{
   await usageReports.refreshUsageReports();
   const start='?from='+date+'&to='+date+'&limit=100';
   let page=await read(start);
   const version=page.version;
   const received:string[]=[];
   for(let index=0;index<51;index++){
    expect(page).toMatchObject({version,total_rows:5001,partial:false,summary:{total_tokens:5001}});
    expect(page.rows).toHaveLength(index===50?1:100);
    received.push(...page.rows.map((row:{cwd:string})=>row.cwd));
    if(index===50)break;
    expect(page.next_offset).toBe(received.length);
    page=await read(start+'&offset='+page.next_offset+'&version='+version);
   }
   expect(page.next_offset).toBeNull();
   expect(received).toEqual(rows.map(row=>row.cwd));
   const first=await read('');
   expect(first).toMatchObject({partial:false,total_rows:5001,next_offset:5000});
   const tail=await read('?offset='+first.next_offset+'&version='+first.version);
   expect(tail).toMatchObject({next_offset:null,rows:[{cwd:'/5000'}]});
   const partial=await read('?granularity=hour&offset=5000&limit=100');
   expect(partial).toMatchObject({next_offset:null,partial:true,rows:[{cwd:'/5000'}]});
  }finally{await usageReports.stopUsageReports();}
 },30000);
 it('returns a rebuild receipt and retains the existing report while the worker is busy',async()=>{
  const path='/api/codex/environments/native/insights';
  vi.stubEnv('CODEX_HOME',join(db.dir,'empty-codex-home'));
  let release!:()=>void;
  vi.spyOn(usageReports,'refreshUsageReports').mockResolvedValueOnce();
  const worker=vi.spyOn(collectionJobs,'tryRunUsageJob').mockImplementationOnce(()=>new Promise<void>(resolve=>{release=resolve;}));
  try {
    expect((await app.inject({method:'POST',url:path+'/rebuild?background=true',headers:{cookie:cookies.owner}})).statusCode).toBe(403);
    for (let attempt=0; attempt<2; attempt++) {
      const response=await app.inject({method:'POST',url:path+'/rebuild?background=true',headers:{cookie:cookies.admin}});
      expect(response.statusCode).toBe(202);
      expect(response.json().rebuild.state).toBe('running');
    }
    expect(worker).toHaveBeenCalledOnce();
    expect((await app.inject({url:path,headers:{cookie:cookies.admin}})).json()).toMatchObject({rebuild:{state:'running'},usage:{rows:[]}});
  } finally { release?.(); worker.mockRestore(); }
  await vi.waitFor(async ()=>expect((await app.inject({url:path,headers:{cookie:cookies.admin}})).json().rebuild.state).toBe('completed'),{timeout:3000});
 });
 it('allows only administrators to rebuild cached usage and exposes hourly data',async()=>{
  const path='/api/codex/environments/native/insights/rebuild';
  expect((await app.inject({method:'POST',url:path,headers:{cookie:cookies.owner}})).statusCode).toBe(403);
  vi.stubEnv('CODEX_HOME',join(db.dir,'empty-codex-home'));
  expect((await app.inject({method:'POST',url:path,headers:{cookie:cookies.admin}})).statusCode).toBe(200);
  const key='amk_'+Buffer.alloc(32,9).toString('base64url');getDb().prepare('INSERT INTO api_keys(id,user_id,name,token_hash,grants,created_at,expires_at) VALUES(?,?,?,?,?,?,?)').run('fixture-key',admin.id,'fixture',hashApiKey(key),JSON.stringify({settings:'write',agent_api:'write'}),new Date().toISOString(),new Date(Date.now()+3600000).toISOString());
  expect((await app.inject({method:'POST',url:path,headers:{authorization:`Bearer ${key}`}})).statusCode).toBe(200);
  const hourly=await app.inject({url:'/api/codex/environments/native/insights?granularity=hour',headers:{cookie:cookies.admin}});expect(hourly.statusCode).toBe(200);expect(hourly.json().usage.rows).toEqual([]);expect(hourly.json().sources).toEqual([expect.objectContaining({history:[expect.stringMatching(/\/sessions$/),expect.stringMatching(/\/archived_sessions$/)],cache:expect.stringContaining('agentmanager.db')})]);
 });
 it('returns empty status caches without contacting Codex even on repeated or forced HTTP reads',async()=>{
  const e=await create(),read=vi.spyOn(stream,'withCodexConnection');
  for(let n=0;n<3;n++){
   const cards=await app.inject({url:`/api/codex/environments/${encodeURIComponent(e.id)}/reset-credits`,headers:{cookie:cookies.admin}});expect(cards.json()).toMatchObject({resets:null,usageCredits:null,pending:true});
   const quota=await app.inject({url:`/api/codex/environments/${encodeURIComponent(e.id)}/quota?force=true`,headers:{cookie:cookies.owner}});expect(quota.statusCode).toBe(503);
  }
  expect(read).not.toHaveBeenCalled();
 });
 it('separates wallet reports by account on one upstream, including unnamed keys and identical balances',async()=>{
  const accounts=['alice','alice','bob','', ''];
  updateAgentManagement('codex',()=>({defaults:{},providers:accounts.map((account,i)=>({
   id:'key'+i,name:'Key '+(i%2),kind:'responses',enabled:true,
   fields:{models:['m'],account,baseUrl:'https://xindu.xyz'+(i%2?'/v1/':''),envKey:'WALLET_KEY_'+i}
  }))}));
  vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(vi.fn(async()=>({account:{type:'apiKey'}})) as any));
  vi.stubGlobal('fetch',vi.fn(async(_url,init)=>Response.json({balance:12,...(init.headers.Authorization==='Bearer demo3'?{account_name:'bob'}:{})})));
  const headers={cookie:cookies.admin};
  for(const i of accounts.keys()){
   getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)')
    .run('agent_management_codex_provider_secret:key'+i,sealAgentSecret('demo'+i,'codex-provider:key'+i));
   vi.stubEnv('WALLET_KEY_'+i,'demo'+i);
   await collectEngineBalance('provider:key'+i);
  }
  const rows=(await app.inject({url:'/api/codex/environments',headers})).json().environments;
  const groups=accounts.map((_,i)=>rows.find((e:any)=>e.id==='provider:key'+i).balance_group);
  expect(new Set(groups).size).toBe(3);
  expect(groups[0]).toBe(groups[1]);
  expect(groups[2]).toBe(groups[3]);
  for(const i of accounts.keys()){
   const balance=(await app.inject({url:'/api/codex/environments/provider:key'+i+'/balance',headers})).json();
   expect(balance.groupKey).toBe(groups[i]);
   expect(balance.accountName).toBe(accounts[i]||(i===3?'bob':undefined));
   const url='/api/codex/balance-groups/'+groups[i]+'/insights';
   expect((await app.inject({url,headers})).json().sources).toHaveLength(i===4?1:2);
   expect((await app.inject({url,headers:{cookie:cookies.owner}})).statusCode).toBe(403);
  }
 });
 it('restricts upstream group statistics to administrators and serves cached data',async()=>{
  updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'gateway',name:'Gateway',kind:'responses',enabled:true,fields:{models:['m'],baseUrl:'https://xindu.xyz/v1',envKey:'WALLET_GROUP_TEST'}}]}));
  process.env.WALLET_GROUP_TEST=randomUUID();
  try{
   vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(vi.fn(async()=>({account:{type:'apiKey'}})) as any));
   vi.stubGlobal('fetch',vi.fn(async()=>new Response('{"balance":12}')));
   await collectEngineBalance('provider:gateway');const group=cachedEngineBalance('provider:gateway').groupKey;expect(group).toMatch(/^[a-f0-9]{64}$/);vi.mocked(stream.withCodexConnection).mockClear();
   const path=`/api/codex/balance-groups/${group}/insights`;
   expect((await app.inject({url:path,headers:{cookie:cookies.owner}})).statusCode).toBe(403);
   expect((await app.inject({url:path,headers:{cookie:cookies.admin}})).json()).toMatchObject({usage:{partial:true,rows:[]}});
   expect(stream.withCodexConnection).not.toHaveBeenCalled();
  }finally{delete process.env.WALLET_GROUP_TEST;vi.unstubAllGlobals();}
 });
 it('protects usage caches and reset details using the same account visibility boundary',async()=>{
  const e=await create();
  for(const endpoint of ['insights','insights?view=cycle','insights?view=cycle&dimension=user','insights?granularity=hour&view=periods','reset-credits','balance']){
   expect((await app.inject({url:`/api/codex/environments/${encodeURIComponent(e.id)}/${endpoint}`,headers:{cookie:cookies.owner}})).statusCode).toBe(403);
   expect((await app.inject({url:`/api/codex/environments/${encodeURIComponent(e.id)}/${endpoint}`,headers:{cookie:cookies.other}})).statusCode).toBe(404);
   expect((await app.inject({url:`/api/codex/environments/native/${endpoint}`,headers:{cookie:cookies.other}})).statusCode).toBe(404);
  }
  const balance=await app.inject({url:`/api/codex/environments/${encodeURIComponent(e.id)}/balance`,headers:{cookie:cookies.admin}});expect(balance.statusCode).toBe(200);expect(balance.json()).toMatchObject({auth_mode:null,status:'unavailable'});
  const cached=await app.inject({url:`/api/codex/environments/${encodeURIComponent(e.id)}/insights`,headers:{cookie:cookies.admin}});expect(cached.statusCode).toBe(200);expect(cached.json().usage.rows).toEqual([]);
  vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(vi.fn(async(method:string)=>method==='account/read'?{account:{type:'chatgpt',email:'fixture@example.invalid'}}:{
   rateLimitResetCredits:{availableCount:2,credits:null},rateLimits:{credits:{balance:'125.50',unlimited:false}},
  }) as any));
  await collectAccountStatus(e.id);vi.mocked(stream.withCodexConnection).mockClear();
  const statusUrl=`/api/codex/environments/${encodeURIComponent(e.id)}/reset-credits`;
  const resets=await app.inject({url:statusUrl,headers:{cookie:cookies.admin}});
  expect(resets.json()).toMatchObject({resets:{availableCount:2,credits:null},usageCredits:{balance:'125.50',unlimited:false}});
  const denied=await app.inject({url:statusUrl,headers:{cookie:cookies.owner}});
  expect(denied.statusCode).toBe(403);
  expect(denied.json()).not.toHaveProperty('usageCredits');
  expect(stream.withCodexConnection).not.toHaveBeenCalled();
 });
 it('returns zero credits when a subscription snapshot omits the balance after weekly exhaustion',async()=>{
  const e=await create();
  const weekly={usedPercent:100,windowDurationMins:10080,resetsAt:1800000000};
  vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(vi.fn(async(method:string)=>
   method==='account/read'?{account:{type:'chatgpt',planType:'pro'}}:{
    rateLimitsByLimitId:{codex:{secondary:weekly,credits:null}},rateLimitResetCredits:{availableCount:0,credits:[]},
   }) as any));
  await collectAccountStatus(e.id);
  const url=`/api/codex/environments/${encodeURIComponent(e.id)}/reset-credits`;
  const response=await app.inject({url,headers:{cookie:cookies.admin}});
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({usageCredits:{balance:'0',unlimited:false},windows:[weekly],resets:{availableCount:0},stale:false,pending:false});
  expect((await app.inject({url,headers:{cookie:cookies.owner}})).statusCode).toBe(403);
 });
 it('uses one reset card in the selected account and returns the newly probed quota',async()=>{
  const e=await create();
  const path=`/api/codex/environments/${encodeURIComponent(e.id)}/reset-credits`;
  const url=path+'/redeem';
  const email='fixture@example.invalid',request_id=randomUUID();
  const payload={expected_email:email,request_id};
  const key='amk_'+Buffer.alloc(32,1).toString('base64url');
  getDb().prepare('INSERT INTO api_keys(id,user_id,name,token_hash,grants,created_at,expires_at) VALUES(?,?,?,?,?,?,?)')
   .run('reset-key',admin.id,'fixture',hashApiKey(key),JSON.stringify({settings:'write',agent_api:'write'}),new Date().toISOString(),new Date(Date.now()+3600000).toISOString());
  let used=98,available=2;
  const rpc=vi.fn(async(method:string,params:unknown)=>{
   if(method==='account/read')return {account:{type:'chatgpt',email}};
   if(method==='config/read')return {config:{}};
   if(method==='account/rateLimitResetCredit/consume'){
    expect(params).toEqual({idempotencyKey:request_id});
    if(used===0)return {outcome:'alreadyRedeemed'};
    used=0;available--;
    return {outcome:'reset'};
   }
   if(method==='account/rateLimits/read')return {
    rateLimitResetCredits:{availableCount:available},
    rateLimits:{secondary:{usedPercent:used,windowDurationMins:10080,resetsAt:used===0?1900000000:1899000000}},
   };
   throw Error('Unexpected Codex request');
  });
  vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(rpc,{userAgent:null}));
  const post=(headers:Record<string,string>,body=payload)=>app.inject({method:'POST',url,headers,payload:body});
  expect((await post({cookie:cookies.owner})).statusCode).toBe(403);
  expect((await post({cookie:cookies.other})).statusCode).toBe(404);
  expect((await post({authorization:`Bearer ${key}`})).statusCode).toBe(403);
  expect((await post({cookie:cookies.admin},{...payload,request_id:'invalid'})).statusCode).toBe(400);
  expect(rpc).not.toHaveBeenCalled();
  expect((await post({cookie:cookies.admin},{...payload,expected_email:'other@example.invalid'})).statusCode).toBe(409);
  expect(rpc.mock.calls.some(([method])=>method==='account/rateLimitResetCredit/consume')).toBe(false);
  const first=await post({cookie:cookies.admin});
  expect(first.statusCode).toBe(200);
  const snapshot={windows:[{usedPercent:0,windowDurationMins:10080,resetsAt:1900000000}],resets:{availableCount:1}};
  expect(first.json()).toMatchObject({outcome:'reset',refreshed:true,status:snapshot});
  expect((await app.inject({url:path,headers:{cookie:cookies.admin}})).json()).toMatchObject(snapshot);
  expect((await app.inject({url:path.replace('/reset-credits','/quota'),headers:{cookie:cookies.owner}})).json())
   .toMatchObject({quota:{remainingPercent:100,usedPercent:0,resetsAt:1900000000}});
  expect(transport.ensureAccountTransport).toHaveBeenCalledWith(e.id,expect.objectContaining({username:'ymchen'}));
  expect((await post({cookie:cookies.admin})).json()).toMatchObject({outcome:'alreadyRedeemed',refreshed:true,status:snapshot});
 });
 it('rechecks quota when the reset result is unknown and prevents concurrent redemption',async()=>{
  const e=await create(),email='fixture@example.invalid';
  const url=`/api/codex/environments/${encodeURIComponent(e.id)}/reset-credits/redeem`;
  const post=()=>Promise.resolve(app.inject({method:'POST',url,headers:{cookie:cookies.admin},
   payload:{expected_email:email,request_id:randomUUID()}}));
  let announce!:()=>void,unblock!:()=>void;
  const submitted=new Promise<void>(resolve=>{announce=resolve;});
  const wait=new Promise<void>(resolve=>{unblock=resolve;});
  const rpc=vi.fn(async(method:string)=>{
   if(method==='account/read')return {account:{type:'chatgpt',email}};
   if(method==='config/read')return {config:{}};
   if(method==='account/rateLimitResetCredit/consume'){
    announce();await wait;
    throw Error('socket closed');
   }
   if(method==='account/rateLimits/read')return {
    rateLimitResetCredits:{availableCount:1},
    rateLimits:{secondary:{usedPercent:0,windowDurationMins:10080,resetsAt:1900000000}},
   };
  });
  vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(rpc,{userAgent:null}));
  const initial=post();
  try{
   await submitted;
   expect((await post()).statusCode).toBe(409);
  }finally{unblock();}
  expect((await initial).json()).toMatchObject({outcome:'unknown',refreshed:true,status:{resets:{availableCount:1}}});
  expect(rpc.mock.calls.filter(([method])=>method==='account/rateLimitResetCredit/consume')).toHaveLength(1);
 });
 it('reads quota through the selected account and denies unassigned, disabled and native environments',async()=>{
  const e=await create();
  const request=vi.fn(async(method:string)=>method==='account/read'?{account:{type:'chatgpt'}}:{rateLimits:{secondary:{usedPercent:30,windowDurationMins:10080}}});
  const read=vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(request as any));
  await collectAccountStatus(e.id);read.mockClear();
  const allowed=await app.inject({url:`/api/codex/environments/${encodeURIComponent(e.id)}/quota`,headers:{cookie:cookies.owner}});
  expect(allowed.statusCode).toBe(200);expect(allowed.json().quota.remainingPercent).toBe(70);
  expect(transport.ensureAccountTransport).toHaveBeenCalledWith(e.id,expect.objectContaining({username:'ymchen'}));expect(read).not.toHaveBeenCalled();
  for(const id of [e.id,'missing']){const denied=await app.inject({url:`/api/codex/environments/${encodeURIComponent(id)}/quota`,headers:{cookie:cookies.other}});expect(denied.statusCode).toBe(404);}
  getDb().prepare('UPDATE agent_environments SET enabled=0 WHERE id=?').run(e.id);
  const disabled=await app.inject({url:`/api/codex/environments/${encodeURIComponent(e.id)}/quota`,headers:{cookie:cookies.owner}});expect(disabled.statusCode).toBe(404);expect(read).not.toHaveBeenCalled();
 });
 it('shows native quota to admins but hides an unassigned host account and missing login',async()=>{
  const request=vi.fn(async(method:string)=>method==='account/read'?{account:{type:'chatgpt'}}:{rateLimits:{secondary:{usedPercent:40,windowDurationMins:10080}}});
  const read=vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(request as any));
  const hidden=await app.inject({url:'/api/codex/environments/native/quota',headers:{cookie:cookies.other}});
  expect(hidden.json()).toEqual({quota:null,reason:'not_applicable'});expect(read).not.toHaveBeenCalled();
  await collectAccountStatus('native');read.mockClear();
  const allowed=await app.inject({url:'/api/codex/environments/native/quota',headers:{cookie:cookies.admin}});
  expect(allowed.statusCode).toBe(200);expect(allowed.json().quota.remainingPercent).toBe(60);
  request.mockImplementation(async()=>({account:null}) as any);
  await collectAccountStatus('native');read.mockClear();
  const loggedOut=await app.inject({url:'/api/codex/environments/native/quota',headers:{cookie:cookies.admin}});expect(loggedOut.json()).toMatchObject({quota:null,reason:'not_applicable'});
 });
 it('keeps a legacy saved absolute command visible so administrators can correct it',async()=>{
  const environment=await create();
  getDb().prepare('UPDATE agent_environments SET config=? WHERE id=?').run(JSON.stringify({...connection,codexCommand:'/home/fixture/codex --old-flag'}),environment.id);
  const response=await app.inject({url:'/api/codex/environments?management=true',headers:{cookie:cookies.admin}});
  expect(response.statusCode).toBe(200);expect(response.json().environments.find((e:any)=>e.id===environment.id).connection.codexCommand).toContain('--old-flag');
  await expect(saveCodexEnvironment({name:environment.name,connection,allowed_user_ids:[owner.id]},environment.id)).resolves.toMatchObject({connection:{codexCommand:'codex'}});
 });
 it('uses one native and API provider name across configuration and authorized environment lists',async()=>{
  updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'gateway',name:'Old API',kind:'responses',enabled:true,fields:{models:['m'],baseUrl:'https://example.invalid/v1'}}]}));
  await saveCodexEnvironment({name:'Old native',allowed_user_ids:null},'native');
  await saveCodexEnvironment({name:'Old API',allowed_user_ids:null},'provider:gateway');
  renameCodexProvider('native','Native renamed');renameCodexProvider('gateway','API renamed');
  const response=await app.inject({url:'/api/codex/environments',headers:{cookie:cookies.admin}});
  expect(response.json().environments).toEqual(expect.arrayContaining([expect.objectContaining({id:'native',name:'Native renamed'}),expect.objectContaining({id:'provider:gateway',name:'API renamed'})]));
  await saveCodexEnvironment({name:'Native again'},'native');await saveCodexEnvironment({name:'API again'},'provider:gateway');
  expect(visibleCodexEnvironments(admin.id)).toEqual(expect.arrayContaining([expect.objectContaining({id:'native',name:'Native again'}),expect.objectContaining({id:'provider:gateway',name:'API again'})]));
 });
 it('keeps existing native and API Provider access without requiring account login',()=>{
  updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'gateway',name:'API gateway',kind:'responses',enabled:true,fields:{models:['model-a'],baseUrl:'https://example.invalid/v1'}}]}));
  const visible=visibleCodexEnvironments(other.id);expect(visible.map(e=>e.id)).toEqual(['native','provider:gateway']);expect(visible[1].kind).toBe('provider');
 });
 it('shows private accounts to administrators and allowed members while hiding them from other members',async()=>{
  const e=await create();expect(visibleCodexEnvironments(owner.id).some(x=>x.id===e.id)).toBe(true);expect(visibleCodexEnvironments(other.id).some(x=>x.id===e.id)).toBe(false);expect(visibleCodexEnvironments(admin.id).some(x=>x.id===e.id)).toBe(true);
  const r=await app.inject({url:'/api/codex/environments',headers:{cookie:cookies.other}});expect(r.statusCode).toBe(200);expect(r.body).not.toContain('ymchen Codex');expect(r.body).not.toContain('identityFile');
  const management=await app.inject({url:'/api/codex/environments?management=true',headers:{cookie:cookies.admin}});expect(management.statusCode).toBe(200);expect(management.json().environments.some((x:any)=>x.id===e.id)).toBe(true);
 });
 it('rejects environment management from a regular platform account',async()=>{
  const r=await app.inject({method:'POST',url:'/api/codex/environments',headers:{cookie:cookies.owner},payload:{name:'account',connection,allowed_user_ids:[owner.id]}});expect(r.statusCode).toBe(403);
 });
 it('rejects invalid authorization lists and account-wide public access',async()=>{
  await expect(saveCodexEnvironment({name:'x',connection,allowed_user_ids:['unknown']})).rejects.toThrow('不存在');
  await expect(saveCodexEnvironment({name:'x',connection,allowed_user_ids:null})).rejects.toThrow('明确指定');
 });
 it('blocks direct REST calls and session creation by unauthorized regular members',async()=>{
  const e=await create();getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,created_by_user_id,agent_environment_id) VALUES('s','p','work','failed','codex',?,?)").run(owner.id,e.id);
  for(const [method,path] of [['GET','/api/sessions/s/environments'],['GET',`/api/sessions/s/environments/${encodeURIComponent(e.id)}/models`],['POST','/api/sessions/s/environment']] as const){const r=await app.inject({method,url:path,headers:{cookie:cookies.other},...method==='POST'?{payload:{environment_id:e.id,model:'m',effort:'high'}}:{}});expect(r.statusCode).toBe(403);}
  const r=await app.inject({method:'POST',url:'/api/sessions',headers:{cookie:cookies.other},payload:{project_path:'/tmp/fixture-project',project_id:'p',cli_type:'codex',task:'work',environment_id:e.id}});expect(r.statusCode).toBe(403);
  expect(userCanUseSessionTool(other.id,'s','codex','session')).toBe(false);
 });
 it('allows administrators to select and create sessions with a private account without an explicit grant',async()=>{
  const nativeId=prepareManagedAccount();const e=await create();const r=await app.inject({method:'POST',url:'/api/sessions',headers:{cookie:cookies.admin},payload:{project_path:'/tmp/fixture-project',project_id:'p',cli_type:'codex',task:'admin test',environment_id:e.id}});expect(r.statusCode,r.body).toBe(200);expect(r.json().session).toMatchObject({agent_environment_id:e.id,native_session_id:nativeId,pid:null,status:'running'});
  const list=await app.inject({url:'/api/codex/environments',headers:{cookie:cookies.admin}});expect(list.json().environments.some((x:any)=>x.id===e.id)).toBe(true);
  expect(userCanUseSessionTool(admin.id,r.json().session.id,'codex','session')).toBe(true);
  const invalidated=vi.fn(),stop=watchSessionEnvironment(r.json().session.id,admin.id,invalidated);
  try{await saveCodexEnvironment({name:e.name,allowed_user_ids:[]},e.id);expect(invalidated).not.toHaveBeenCalled();expect(canUseEnvironment('codex',e.id,admin.id)).toBe(true);}finally{stop();}
 });
 it('binds an authorized new agent without creating a terminal worker',async()=>{
  const nativeId=prepareManagedAccount();const e=await create();const r=await app.inject({method:'POST',url:'/api/sessions',headers:{cookie:cookies.owner},payload:{project_path:'/tmp/fixture-project',project_id:'p',cli_type:'codex',task:'work',environment_id:e.id}});expect(r.statusCode,r.body).toBe(200);expect(r.json().session).toMatchObject({agent_environment_id:e.id,native_session_id:nativeId,pid:null,status:'running'});
 });
 it('revokes existing agents immediately and never contacts another account as a fallback',async()=>{
  const e=await create();getDb().prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,created_by_user_id,agent_environment_id) VALUES('s','p','work','failed','codex',?,?)").run(owner.id,e.id);
  const invalidated=vi.fn();const stop=watchSessionEnvironment('s',owner.id,invalidated);
  try{expect(userCanUseSessionTool(owner.id,'s','codex','session')).toBe(true);await saveCodexEnvironment({name:e.name,allowed_user_ids:[]},e.id);expect(invalidated).toHaveBeenCalledOnce();expect(userCanUseSessionTool(owner.id,'s','codex','session')).toBe(false);const r=await app.inject({url:'/api/sessions/s/environments',headers:{cookie:cookies.owner}});expect(r.statusCode).toBe(403);}finally{stop();}
 });
 it('routes two OpenAI accounts by environment identity, even after reading modelProvider=openai',async()=>{
  const a=await create();const b=await saveCodexEnvironment({name:'second',connection:{...connection,username:'xlli'},allowed_user_ids:[other.id]});
  const one='019ff001-1212-7212-8212-121212121211',two='019ff001-1212-7212-8212-121212121212';
  getDb().prepare("INSERT INTO sessions(id,task,cli_type,codex_session_id,agent_environment_id) VALUES('a','x','codex',?,?),('b','x','codex',?,?)").run(one,a.id,two,b.id);
  const engineA=await engineForEnvironment(a.id),engineB=await engineForEnvironment(b.id);
  runInCodexEngine(engineA,()=>rememberCodexThread({id:one,modelProvider:'openai'}));runInCodexEngine(engineB,()=>rememberCodexThread({id:two,modelProvider:'openai'}));
  expect((await engineForThread(one)).environmentId).toBe(a.id);expect((await engineForThread(two)).environmentId).toBe(b.id);expect((await engineForThread(one)).socket).not.toBe((await engineForThread(two)).socket);
 });
 it('does not silently reassign used environments to a different OS account',async()=>{
  const e=await create();getDb().prepare("INSERT INTO sessions(id,task,agent_environment_id) VALUES('s','x',?)").run(e.id);
  await expect(saveCodexEnvironment({name:e.name,connection:{...connection,username:'xlli'}},e.id)).rejects.toThrow('归属');
 });
 it('checks history visibility independently and warns about duplicate account sources',async()=>{
  const existing=await create();
  const probe=vi.mocked(transport.probeAccountConnection);
  probe.mockResolvedValueOnce({models:[],history:'unavailable'});
  const check=(payload:object)=>app.inject({method:'POST',url:'/api/codex/environments/check-connection',headers:{cookie:cookies.admin},payload});
  const result=(await check(connection)).json();
  expect(result.ok).toBe(true);
  expect(result.checks).toContainEqual(expect.objectContaining({stage:'usage_history',ok:false}));
  expect(result.checks).toContainEqual(expect.objectContaining({stage:'usage_duplicate',ok:false}));
  probe.mockResolvedValueOnce({models:[],history:'waiting'});
  const own=(await check({...connection,environment_id:existing.id})).json();
  expect(own.checks).not.toContainEqual(expect.objectContaining({stage:'usage_duplicate'}));
  expect(own.checks).toContainEqual(expect.objectContaining({stage:'usage_history',ok:true}));
 });
 it('reports a missing Codex login as a distinct preflight step without trying to log in',async()=>{
  vi.mocked(transport.probeAccountConnection).mockRejectedValueOnce(new transport.AccountConnectionError('codex_authentication','该系统用户尚未登录 Codex，请先运行 codex login'));
  const r=await app.inject({method:'POST',url:'/api/codex/environments/check-connection',headers:{cookie:cookies.admin},payload:connection});expect(r.statusCode).toBe(200);expect(r.json()).toMatchObject({ok:false,checks:[{stage:'codex_authentication',ok:false}]});expect(r.body).toContain('codex login');
 });
 it('encrypts SSH passwords, preserves an unchanged saved password, and never returns it to the browser',async()=>{
  const secret='dummy-ssh-password-for-tests';const e=await saveCodexEnvironment({name:'password',connection:{...connection,authMethod:'password',password:secret},allowed_user_ids:[owner.id]});
  expect(JSON.stringify(e)).not.toContain(secret);expect(e.connection).toMatchObject({authMethod:'password',passwordConfigured:true});expect(e.connection).not.toHaveProperty('password');
  const row=getDb().prepare('SELECT config FROM agent_environments WHERE id=?').get(e.id) as {config:string};expect(row.config).not.toContain(secret);expect(environmentConnection(e).password).toBe(secret);
  const updated=await saveCodexEnvironment({name:'updated',connection:{...e.connection,password:''}},e.id);expect(environmentConnection(updated).password).toBe(secret);
  const api=await app.inject({url:'/api/codex/environments?management=true',headers:{cookie:cookies.admin}});expect(api.body).not.toContain(secret);expect(api.body).not.toContain('encryptedPassword');
  await expect(saveCodexEnvironment({name:'x',connection:{...updated.connection,username:'second',password:''}},e.id)).rejects.toThrow('SSH 登录密码');
 });
 it('validates SSH settings and uses localhost, strict host checking and noninteractive key auth',()=>{
  expect(()=>transport.validateAccountConnection({...connection,username:'user;id'})).toThrow();expect(()=>transport.validateAccountConnection({...connection,port:0})).toThrow();expect(()=>transport.validateAccountConnection({...connection,codexHome:'~/.codex'})).toThrow();
  const args=transport.sshArguments({...connection,identityFile:'/tmp/test-key'});expect(args).toContain('StrictHostKeyChecking=yes');expect(args).toContain('BatchMode=yes');expect(args).toContain('/tmp/test-key');
 });
});
