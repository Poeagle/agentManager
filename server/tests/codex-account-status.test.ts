import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {getDb} from '../src/db/index.js';
import {subscribe} from '../src/services/event-store.js';
import * as stream from '../src/services/agents/codex/stream.js';
import {currentCodexEngine} from '../src/services/agents/codex/engine-context.js';
import {initAccountStatus,collectAccountStatus,cachedAccountStatus,stopAccountStatus,codexHandoffAccounts,codexSubscriptionHandoffReason,verifyCodexHandoffAccount,preferredChannelCodexAccount} from '../src/services/agents/codex/account-status.js';
import type {AgentContext} from '../src/services/agents/types.js';
import {createUser} from '../src/auth.js';
vi.mock('../src/services/agents/codex/environments.js',async original=>({...await original<typeof import('../src/services/agents/codex/environments.js')>(),engineForEnvironment:vi.fn(async(id:string)=>({environmentId:id,socket:'/fixture/codex.sock'}))}));
let fixture:ReturnType<typeof createTestDatabase>;
const read=vi.fn();
beforeEach(()=>{vi.clearAllMocks();fixture=createTestDatabase();initAccountStatus();read.mockImplementation(async(method:string)=>method==='account/read'?{account:{type:'chatgpt',email:'fixture@example.invalid',planType:'pro',secret:'never-cache'}}:method==='config/read'?{config:{}}:{rateLimits:{secondary:{usedPercent:30,windowDurationMins:10080,resetsAt:123}},rateLimitResetCredits:{availableCount:2,credits:[{expiresAt:456,grantedAt:123,status:'available',secret:'never-cache'}]}});vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(read));});
afterEach(async()=>{
 const usage=await import('../src/services/agents/codex/account-usage.js');
 await usage.stopUsageScans();
 await stopAccountStatus();
 fixture.cleanup();
 vi.restoreAllMocks();
 vi.unstubAllEnvs();
 vi.useRealTimers();
});
it('keeps all cache reads inert, and sanitizes a shared quota/reset snapshot after one background collection',async()=>{
 for(let n=0;n<5;n++)expect(cachedAccountStatus('native')).toMatchObject({quota:null,resets:null,pending:true});expect(read).not.toHaveBeenCalled();
 const observed: number[] = [];
 const unsubscribe = subscribe(event => {
  if (event.type === 'codex.account-status.updated') observed.push(cachedAccountStatus('native').quota?.remainingPercent);
 });
 try {
  await Promise.all([collectAccountStatus('native'),collectAccountStatus('native')]);
  expect(observed).toEqual([70]);
 } finally {
  unsubscribe();
 }
 expect(read).toHaveBeenCalledTimes(3);
 for(let n=0;n<5;n++)expect(cachedAccountStatus('native')).toMatchObject({pending:false,quota:{remainingPercent:70},resets:{availableCount:2,credits:[{expiresAt:456,grantedAt:123,status:'available'}]}});
 expect(read).toHaveBeenCalledTimes(3);expect((getDb().prepare('SELECT data FROM codex_account_status').get() as any).data).not.toContain('never-cache');
});
it('retains successful data on failures, marks it stale and replaces it when logged out',async()=>{
 await collectAccountStatus('native');const checked=cachedAccountStatus('native').checked_at;
 read.mockRejectedValueOnce(Error('private failure'));await collectAccountStatus('native');expect(cachedAccountStatus('native')).toMatchObject({checked_at:checked,stale:true,quota:{remainingPercent:70,stale:true},resets:{availableCount:2},error:'账号状态采集失败，保留上次成功数据'});
 read.mockResolvedValueOnce({account:null});await collectAccountStatus('native');expect(cachedAccountStatus('native')).toMatchObject({reason:'not_applicable',quota:null,resets:null});
});
it('never refreshes on cache reads, even after the five minute interval',async()=>{
 vi.useFakeTimers();await collectAccountStatus('native');expect(read).toHaveBeenCalledTimes(3);
 await vi.advanceTimersByTimeAsync(900000);
 for(let n=0;n<10;n++)expect(cachedAccountStatus('native').stale).toBe(true);
 expect(read).toHaveBeenCalledTimes(3);
});

it('collects exact consumption credits independently of reset cards and quota windows', async () => {
 const balance = '1250.075';
 const limits = {
  rateLimits: {credits: {balance: '10', unlimited: false}},
  rateLimitsByLimitId: {codex: {credits: {balance, unlimited: false, secret: 'never-cache'}}},
  rateLimitResetCredits: {availableCount: 2, credits: null},
 };
 read.mockImplementation(async (method: string) => method === 'account/read'
  ? {account: {type: 'chatgpt'}} : method === 'config/read' ? {config: {}} : limits);
 await collectAccountStatus('native');
 expect(cachedAccountStatus('native')).toMatchObject({
  usageCredits: {balance, unlimited: false}, resets: {availableCount: 2}, windows: [],
 });
 expect(cachedAccountStatus('native').usageCredits).toEqual({balance, unlimited: false});
 expect(read.mock.calls.filter(([method]) => method === 'account/rateLimits/read')).toHaveLength(1);

 read.mockRejectedValueOnce(Error('upstream unavailable'));
 await collectAccountStatus('native');
 expect(cachedAccountStatus('native')).toMatchObject({usageCredits: {balance}, stale: true});

 read.mockResolvedValueOnce({account: {type: 'apiKey'}});
 await collectAccountStatus('native');
 expect(cachedAccountStatus('native')).toMatchObject({usageCredits: null, pending: false});
});

it.each([
 [{balance: '0', hasCredits: false, unlimited: false}, {balance: '0', unlimited: false}],
 [{balance: null, hasCredits: true, unlimited: true}, {balance: null, unlimited: true}],
 [{balance: null, hasCredits: true}, null],
 [{balance: 'unexpected'}, null],
 [{balance: null, hasCredits: false, unlimited: false}, {balance: '0', unlimited: false}],
 [null, {balance: '0', unlimited: false}],
 [undefined, {balance: '0', unlimited: false}],
])('normalizes legacy single-bucket credit details (%j)', async (credits, expected) => {
 read.mockImplementation(async (method: string) => method === 'account/read'
  ? {account: {type: 'chatgpt'}} : method === 'config/read' ? {config: {}} : {rateLimits: {credits}});
 await collectAccountStatus('native');
 expect(cachedAccountStatus('native').usageCredits).toEqual(expected);
});

it('keeps credits unknown without a rate-limit snapshot or on an initial collection failure', async () => {
 read.mockRejectedValueOnce(Error('unavailable'));
 await collectAccountStatus('native');
 expect(cachedAccountStatus('native')).toMatchObject({usageCredits: null, pending: true, stale: true});
 read.mockImplementation(async (method: string) => method === 'account/read' ? {account: {type: 'chatgpt'}} : {});
 await collectAccountStatus('native');
 expect(cachedAccountStatus('native')).toMatchObject({usageCredits: null, pending: false});
});

it.each(['expired','unavailable','missing'] as const)('tries an authorized backup without reading quota (%s)',async state=>{
 vi.stubEnv('CODEX_HOME',fixture.dir);
 const owner=createUser({username:'handoff-owner',password:'test-password',role:'admin'});
 const db=getDb();
 const context={session:{agent_environment_id:'native'},actorUserId:owner.id} as AgentContext;
 const add=db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,'codex',?,'account',?,?,'[]')");
 for(const [name,enabled] of [['backup',1],['disabled',0]] as const){
  add.run(`account:${name}`,name,enabled,JSON.stringify({host:'127.0.0.1',username:name,codexHome:fixture.dir,port:22,authMethod:'key'}));
 }
 if(state!=='missing'){
  db.prepare('INSERT INTO codex_account_status(account,identity,data,checked_at,error) VALUES(?,?,?,?,?)').run(
   'account:backup',JSON.stringify(['backup',fixture.dir]),JSON.stringify({official_subscription:true,account:{email:'backup@example.invalid'},windows:[{usedPercent:100}]}),
   new Date(Date.now()-11*60000).toISOString(),state==='unavailable'?'采集失败':null);
 }
 read.mockImplementation(async(method:string)=>{
  expect(currentCodexEngine().environmentId).toBe('account:backup');
  if(method==='account/read')return {account:{type:'chatgpt',email:'backup@example.invalid'}};
  if(method==='config/read')return {config:{}};
  throw Error('额度查询不可用');
 });
 expect(codexHandoffAccounts(context)).toEqual([{id:'account:backup',label:'backup'}]);
 expect(read).not.toHaveBeenCalled();
 await verifyCodexHandoffAccount(context,'account:backup');
 expect(read.mock.calls.map(([method])=>method).sort()).toEqual(['account/read','config/read']);
});
it.each([7,30])('records bounded %i-day samples without persisting unrelated account fields',async days=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
 read.mockImplementation(async(method:string)=>method==='account/read'?{account:{type:'chatgpt',email:'fixture@example.invalid',secret:'never-cache'}}:{rateLimits:{secondary:{usedPercent:30,windowDurationMins:days*1440,resetsAt:Date.now()/1000+days*86400}}});
 await collectAccountStatus('native');vi.advanceTimersByTime(300000);await collectAccountStatus('native');
 const samples=getDb().prepare('SELECT * FROM codex_quota_samples').all();expect(samples).toHaveLength(2);expect(JSON.stringify(samples)).not.toContain('never-cache');
});
it.each(['flat','tiered'])('allocates the observed quota by each model’s displayed USD amount with %s pricing',async kind=>{
 const {initAccountUsage,cachedAccountUsage,cachedGroupUsage}=await import('../src/services/agents/codex/account-usage.js');initAccountUsage();
 const {initModelPricing,pricingSources,refreshModelPricing}=await import('../src/services/agents/model-pricing.js');
 vi.stubEnv('TZ','UTC');
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
 initModelPricing();
 const prices=kind==='tiered'?`Use **Short** for up to 272,000 input tokens. Above that, use **Long** where available.

### Standard pricing data
| gpt-6.1-sol | $2 | $10 | $0.10 | - | - | $4 | $15 | $0.20 |
| gpt-6-luna | $0.10 | $0.50 | $0.01 | - | - | $0.20 | $0.75 | $0.02 |

### Fast pricing data
| gpt-6-luna | $0.20 | $1.00 | $0.02 | - | - | $0.40 | $1.50 | $0.04 |`:`### Standard pricing data
| gpt-6.1-sol | $2 | $10 | $0.10 |
| gpt-6-luna | $0.10 | $0.50 | $0.01 |

### Fast pricing data
| gpt-6-luna | $0.20 | $1.00 | $0.02 |`;
 await refreshModelPricing(async url=>String(url)===pricingSources.openai?new Response(prices):new Response(null,{status:404}));
 let used=10;read.mockImplementation(async(method:string)=>method==='account/read'?{account:{type:'chatgpt',email:'fixture@example.invalid'}}:{rateLimits:{secondary:{usedPercent:used,windowDurationMins:10080,resetsAt:Date.parse('2026-01-08T00:00:00Z')/1000}}});
 await collectAccountStatus('native');vi.advanceTimersByTime(300000);used=12;await collectAccountStatus('native');
 vi.advanceTimersByTime(300000);await collectAccountStatus('native');
 const db=getDb(),tokens=JSON.stringify({input_tokens:100,cached_input_tokens:0,output_tokens:0,reasoning_output_tokens:0,total_tokens:100,requests:1});
 db.prepare('INSERT INTO codex_usage_events VALUES(?,?,?,?,?,?,?)').run('native','aggregate','2026-01-01','/project','gpt-6.1-sol',null,tokens);
 db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?,?)').run('native','event','2026-01-01','/project','gpt-6.1-sol',null,tokens,'2026-01-01T00:00:00+00:00','2026-01-01T00:02:00+00:00');
 db.prepare('INSERT INTO codex_usage_events VALUES(?,?,?,?,?,?,?)').run('native','aggregate-fast','2026-01-01','/project','gpt-6-luna','priority',tokens);
 db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?,?)').run('native','event-fast','2026-01-01','/project','gpt-6-luna','priority',tokens,'2026-01-01T00:00:00+00:00','2026-01-01T00:08:00+00:00');
 db.prepare('INSERT INTO codex_usage_status VALUES(?,?,?,?)').run('native','2026-01-01T00:11:00.000Z',null,0);
 db.prepare('INSERT INTO codex_usage_scan_boundary VALUES(?,?)').run('native','2026-01-01T00:11:00.000Z');
 db.prepare('INSERT INTO codex_usage_snapshots VALUES(?,1)').run('native');db.prepare('INSERT INTO codex_usage_dedup_status(account,ready) VALUES(?,1)').run('native');
 const accountUsage=cachedAccountUsage('native');
 expect(accountUsage.quota_hours).toEqual([{hour:'2026-01-01T00:00:00+00:00',quota:2}]);
 for(const usage of [accountUsage,cachedGroupUsage(['native'],'hour',true)]){
  const models=usage.rows[0].models;
  expect(models.find(model=>model.model==='gpt-6.1-sol')?.actual_quota).toBeCloseTo(20/11,10);
  expect(models.find(model=>model.model==='gpt-6-luna')?.actual_quota).toBeCloseTo(2/11,10);
 }
 db.prepare('UPDATE codex_usage_status SET partial=1,error=? WHERE account=?').run('部分记录不可读取或缺少统计字段','native');
 const partial=cachedAccountUsage('native');expect(partial.partial).toBe(true);
 expect(partial.rows[0].models.find(model=>model.model==='gpt-6.1-sol')?.actual_quota).toBeCloseTo(20/11,10);
});

it('keeps account selection independent of weekly usage, including the initial Channel account',async()=>{
 const owner=createUser({username:'quota-test',password:'test-password',role:'admin'});
 const context={session:{agent_environment_id:null},actorUserId:owner.id} as AgentContext;
 vi.stubEnv('CODEX_HOME',fixture.dir);
 const db=getDb(),now=new Date().toISOString();
 db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES('account:backup','codex','Backup','account',1,?,'[]')")
  .run(JSON.stringify({host:'127.0.0.1',username:'backup',codexHome:'/backup',port:22,authMethod:'key'}));
 const sample=db.prepare('INSERT INTO codex_account_status(account,identity,data,checked_at) VALUES(?,?,?,?)');
 sample.run('native',JSON.stringify(['native',fixture.dir]),JSON.stringify({official_subscription:true,account:{email:'source@example.invalid'},windows:[{usedPercent:100}]}),now);
 sample.run('account:backup',JSON.stringify(['backup','/backup']),JSON.stringify({official_subscription:true,account:{email:'backup@example.invalid'},windows:[{usedPercent:0}]}),now);
 expect(codexHandoffAccounts(context)).toEqual([{id:'account:backup',label:'Backup'}]);
 expect(preferredChannelCodexAccount(owner.id)?.id).toBe('native');
 expect(read).not.toHaveBeenCalled();
});

it('skips confirmed exhausted subscriptions only for automatic background work and still enforces grants',async()=>{
 const {runAccountModel}=await import('../src/services/agents/codex/background-model.js');
 const controls=await import('../src/services/agents/codex/controls.js');
 const owner=createUser({username:'background-admin',password:'test-password',role:'admin'});
 const member=createUser({username:'background-member',password:'test-password'});
 vi.stubEnv('CODEX_HOME',fixture.dir);
 const db=getDb(),now=Date.now();
 db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES('account:backup','codex','Backup','account',1,?,'[]')")
   .run(JSON.stringify({username:'backup',codexHome:'/backup',port:22,authMethod:'key'}));
 const sample=db.prepare('INSERT OR REPLACE INTO codex_account_status(account,identity,data,checked_at) VALUES(?,?,?,?)');
 const primary=(usedPercent=100,resetsAt=now/1000+600,age=0)=>sample.run('native',JSON.stringify(['native',fixture.dir]),
   JSON.stringify({official_subscription:true,account:{email:'source@example.invalid'},windows:[{usedPercent,resetsAt}]}),new Date(now-age).toISOString());
 primary();
 sample.run('account:backup',JSON.stringify(['backup','/backup']),JSON.stringify({official_subscription:true,account:{email:'backup@example.invalid'},windows:[{usedPercent:35}]}),new Date(now).toISOString());
 const catalog=vi.spyOn(controls,'loadEnvironmentModelCatalog').mockRejectedValue(Error('fixture stops before credentials'));
 const select=async(userId:string)=>{
   catalog.mockClear();
   await runAccountModel(userId,[],AbortSignal.timeout(5000)).catch(()=>undefined);
   return catalog.mock.calls.map(([id])=>id);
 };
 expect(preferredChannelCodexAccount(owner.id)?.id).toBe('native');
 expect(await select(owner.id)).toEqual(['account:backup']);
 expect(await select(member.id)).toEqual([]);
 primary(99.9);
 expect(await select(owner.id)).toEqual(['native']);
 primary(100,now/1000-1);
 expect(await select(owner.id)).toEqual(['native']);
 primary(100,now/1000+600,660000);
 expect(await select(owner.id)).toEqual(['native']);
});

it('runs automatic background work with the authorized subscription only and rechecks the actor before returning',async()=>{
 const {writeFileSync}=await import('node:fs');
 const {join}=await import('node:path');
 const {runAccountModel}=await import('../src/services/agents/codex/background-model.js');
 const controls=await import('../src/services/agents/codex/controls.js');
 const client=await import('../src/services/ai-source.js');
 const owner=createUser({username:'background-owner',password:'test-password',role:'admin'});
 vi.stubEnv('CODEX_HOME',fixture.dir);
 writeFileSync(join(fixture.dir,'auth.json'),JSON.stringify({tokens:{access_token:'fixture-only',refresh_token:'omit'}}));
 const db=getDb();
 db.prepare('INSERT INTO codex_account_status(account,identity,data,checked_at) VALUES(?,?,?,?)')
   .run('native',JSON.stringify(['native',fixture.dir]),JSON.stringify({official_subscription:true,account:{email:'owner@example.invalid'}}),new Date().toISOString());
 vi.spyOn(controls,'loadEnvironmentModelCatalog').mockResolvedValue({models:[],default_model:'fixture-default'});
 const invoke=vi.spyOn(client,'runAiClient').mockResolvedValue({role:'assistant',content:'标题'});
 const ask=()=>runAccountModel(owner.id,[{role:'user',content:'示例'}],AbortSignal.timeout(5000));
 expect(await ask()).toEqual({model:'fixture-default',content:'标题'});
 const [,input,,,account]=invoke.mock.calls[0];
 expect(input).toMatchObject({tool_choice:'none',model:'fixture-default'});
 expect(account).toMatchObject({background:true,credentials:{tokens:{access_token:'fixture-only',refresh_token:''}}});
 const {codexClient}=await import('../src/services/agents/codex/auxiliary.js');
 const login=codexClient.sandbox.accessOnly(account?.credentials) as {last_refresh:string};
 const issued=login.last_refresh;
 expect(new Date(issued).toISOString()).toBe(issued);
 invoke.mockRejectedValueOnce(new client.AiClientQuotaError());
 await expect(ask()).rejects.toThrow('账号模型额度已用完');
 invoke.mockRejectedValueOnce(new client.AiClientUnavailableError('PRIVATE_FIXTURE'));
 await expect(ask()).rejects.toMatchObject({message:'账号模型客户端运行失败，请检查登录、模型权限及客户端版本'});
 invoke.mockImplementationOnce(async()=>{
   db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(owner.id);
   return {role:'assistant',content:'已撤权'};
 });
 await expect(ask()).rejects.toMatchObject({statusCode:403});
 expect(await ask()).toBeUndefined();
 expect(invoke).toHaveBeenCalledTimes(4);
});

it('limits handoff to confirmed official subscriptions regardless of quota capacity',async()=>{
 const owner=createUser({username:'official-quota-test',password:'test-password',role:'admin'});
 vi.stubEnv('CODEX_HOME',fixture.dir);
 const db=getDb(),future=Date.now()/1000+3600;
 const context=(id:string)=>({session:{agent_environment_id:id},actorUserId:owner.id} as AgentContext);
 const addAccount=db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,'codex',?,'account',1,?,'[]')");
 const accounts={
  native:{type:'chatgpt',used:100,config:{model_provider:'openai'}},
  'account:backup':{type:'chatgptAuthTokens',used:100,config:{}},
  'account:custom':{type:'chatgpt',used:0,config:{model_provider:'third-party'}},
  'account:proxy':{type:'chatgpt',used:0,config:{model_provider:'openai',chatgpt_base_url:'https://proxy.example.invalid'}},
  'account:api':{type:'apiKey',used:0,config:{}},
  'account:unknown':{type:'chatgpt',used:0,config:null},
  'account:legacy':{type:'chatgpt',used:0,config:{}},
 };
 for(const id of Object.keys(accounts).filter(id=>id!=='native')){
  const username=id.split(':')[1];
  addAccount.run(id,id,JSON.stringify({host:'127.0.0.1',username,codexHome:`/${username}`,port:22,authMethod:'key'}));
 }
 db.prepare('INSERT INTO codex_account_status(account,identity,data,checked_at) VALUES(?,?,?,?)').run(
  'account:legacy',JSON.stringify(['legacy','/legacy']),
  JSON.stringify({account:{email:'legacy@example.invalid'},windows:[{usedPercent:0,resetsAt:future}]}),new Date().toISOString(),
 );
 read.mockImplementation(async(method:string)=>{
  const id=currentCodexEngine().environmentId as keyof typeof accounts;
  const {type,used,config}=accounts[id];
  if(method==='account/read')return {account:{type,email:`${id}@example.invalid`}};
  if(method==='config/read')return {config};
  return {rateLimits:{secondary:{usedPercent:used,windowDurationMins:10080,resetsAt:future}}};
 });
 for(const id of Object.keys(accounts).filter(id=>id!=='account:legacy'))await collectAccountStatus(id);
 const quotaError={codexErrorInfo:'usageLimitExceeded'};
 const modelError={message:"The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account."};
 expect(codexSubscriptionHandoffReason(context('native'),quotaError)).toBe('quota_exhausted');
 expect(codexSubscriptionHandoffReason(context('native'),modelError)).toBe('model_unsupported');
 for(const message of ['The model is not supported by this Provider', 'Selected model is at capacity', 'Invalid model configuration']){
   expect(codexSubscriptionHandoffReason(context('native'),{message})).toBeUndefined();
 }
 await expect(verifyCodexHandoffAccount(context('native'),'account:backup')).resolves.toBeUndefined();
 for(const id of ['account:custom','account:proxy','account:api','account:unknown']){
  await expect(verifyCodexHandoffAccount(context('native'),id)).rejects.toThrow('未确认使用官方 Codex 订阅');
 }
 for(const id of ['account:custom','account:proxy','account:api']){
  expect(codexSubscriptionHandoffReason(context(id),quotaError)).toBeUndefined();
  expect(codexSubscriptionHandoffReason(context(id),modelError)).toBeUndefined();
 }
 read.mockImplementation(async(method:string)=>method==='account/read'?{account:{type:'chatgpt',email:'NATIVE@example.invalid'}}:{config:{}});
 await expect(verifyCodexHandoffAccount(context('native'),'account:backup')).rejects.toThrow('同一个 Codex 订阅账号');
});
