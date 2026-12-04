import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {getDb} from '../src/db/index.js';
import * as stream from '../src/services/agents/codex/stream.js';
import {currentCodexEngine} from '../src/services/agents/codex/engine-context.js';
import * as accountStatus from '../src/services/agents/codex/account-status.js';
import {initAccountStatus,collectAccountStatus,cachedAccountStatus,stopAccountStatus,codexHandoffAccounts,codexSubscriptionExhausted} from '../src/services/agents/codex/account-status.js';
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
 await Promise.all([collectAccountStatus('native'),collectAccountStatus('native')]);expect(read).toHaveBeenCalledTimes(3);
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
 [undefined, null],
])('normalizes legacy single-bucket credit details (%j)', async (credits, expected) => {
 read.mockImplementation(async (method: string) => method === 'account/read'
  ? {account: {type: 'chatgpt'}} : method === 'config/read' ? {config: {}} : {rateLimits: {credits}});
 await collectAccountStatus('native');
 expect(cachedAccountStatus('native').usageCredits).toEqual(expected);
});

it.each(['available','unreachable','slow'] as const)('refreshes an expired backup once for simultaneous handoffs (%s)',async outcome=>{
 vi.useFakeTimers();
 vi.stubEnv('CODEX_HOME',fixture.dir);
 const owner=createUser({username:'handoff-owner',password:'test-password',role:'admin'});
 const db=getDb(),reset=Date.now()/1000+3600;
 const context={session:{agent_environment_id:'native'},actorUserId:owner.id} as AgentContext;
 const add=db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,'codex',?,'account',?,?,'[]')");
 const sample=db.prepare('INSERT INTO codex_account_status(account,identity,data,checked_at) VALUES(?,?,?,?)');
 for(const [name,enabled] of [['backup',1],['disabled',0]] as const){
  add.run(`account:${name}`,name,enabled,JSON.stringify({host:'127.0.0.1',username:name,codexHome:fixture.dir,port:22,authMethod:'key'}));
 }
 sample.run('native',JSON.stringify(['native',fixture.dir]),JSON.stringify({official_subscription:true,account:{email:'source@example.invalid'},windows:[{usedPercent:100,resetsAt:reset}]}),new Date().toISOString());
 sample.run('account:backup',JSON.stringify(['backup',fixture.dir]),JSON.stringify({official_subscription:true,account:{email:'backup@example.invalid'},windows:[{usedPercent:20,resetsAt:reset}]}),new Date(Date.now()-11*60000).toISOString());
 let finishSlowRead=()=>{};
 const slowRead=new Promise<void>(resolve=>{finishSlowRead=resolve;});
 read.mockImplementation(async(method:string)=>{
  expect(currentCodexEngine().environmentId).toBe('account:backup');
  if(outcome==='unreachable')throw Error('fixture upstream timeout');
  if(outcome==='slow'&&method==='account/read')await slowRead;
  if(method==='account/read')return {account:{type:'chatgpt',email:'backup@example.invalid'}};
  if(method==='config/read')return {config:{}};
  return {rateLimits:{secondary:{usedPercent:40,windowDurationMins:10080,resetsAt:reset}}};
 });
 expect(codexHandoffAccounts(context)).toEqual([]);
 expect(read).not.toHaveBeenCalled();
 try {
  const handoffs=Promise.all([accountStatus.refreshCodexHandoffQuota(context),accountStatus.refreshCodexHandoffQuota(context)]);
  if(outcome==='slow')await vi.advanceTimersByTimeAsync(8000);
  await handoffs;
  expect(read.mock.calls.filter(([method])=>method==='account/read')).toHaveLength(1);
  expect(codexHandoffAccounts(context)).toEqual(outcome==='available'?[{id:'account:backup',label:'backup'}]:[]);
  if(outcome==='unreachable'){
   await accountStatus.refreshCodexHandoffQuota(context);
   expect(read).toHaveBeenCalledOnce();
   expect(cachedAccountStatus('account:backup').stale).toBe(true);
  }
 } finally {
  finishSlowRead();
 }
});
it('records bounded weekly samples without persisting unrelated account fields',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
 read.mockImplementation(async(method:string)=>method==='account/read'?{account:{type:'chatgpt',email:'fixture@example.invalid',secret:'never-cache'}}:{rateLimits:{secondary:{usedPercent:30,windowDurationMins:10080,resetsAt:Date.parse('2026-01-08T00:00:00Z')/1000}}});
 await collectAccountStatus('native');vi.advanceTimersByTime(300000);await collectAccountStatus('native');
 const samples=getDb().prepare('SELECT * FROM codex_quota_samples').all();expect(samples).toHaveLength(2);expect(JSON.stringify(samples)).not.toContain('never-cache');
});
it('allocates the observed quota by each model’s displayed USD amount after both collectors finish',async()=>{
 const {initAccountUsage,cachedAccountUsage,cachedGroupUsage}=await import('../src/services/agents/codex/account-usage.js');initAccountUsage();
 const {initModelPricing,pricingSources,refreshModelPricing}=await import('../src/services/agents/model-pricing.js');
 vi.stubEnv('TZ','UTC');
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
 initModelPricing();
 const prices=`### Standard pricing data
| gpt-6.1-sol | $2 | $10 | $0.10 |
| gpt-6-luna | $0.10 | $0.50 | $0.01 |

### Fast pricing data
| gpt-6-luna | $0.20 | $1.00 | $0.02 |`;
 await refreshModelPricing(async url=>String(url)===pricingSources.openai?new Response(prices):new Response(null,{status:404}));
 let used=10;read.mockImplementation(async(method:string)=>method==='account/read'?{account:{type:'chatgpt',email:'fixture@example.invalid'}}:{rateLimits:{secondary:{usedPercent:used,windowDurationMins:10080,resetsAt:Date.parse('2026-01-08T00:00:00Z')/1000}}});
 await collectAccountStatus('native');vi.advanceTimersByTime(300000);used=12;await collectAccountStatus('native');
 const db=getDb(),tokens=JSON.stringify({input_tokens:100,cached_input_tokens:0,output_tokens:0,reasoning_output_tokens:0,total_tokens:100,requests:1});
 db.prepare('INSERT INTO codex_usage_events VALUES(?,?,?,?,?,?,?)').run('native','aggregate','2026-01-01','/project','gpt-6.1-sol',null,tokens);
 db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?,?)').run('native','event','2026-01-01','/project','gpt-6.1-sol',null,tokens,'2026-01-01T00:00:00+00:00','2026-01-01T00:02:00+00:00');
 db.prepare('INSERT INTO codex_usage_events VALUES(?,?,?,?,?,?,?)').run('native','aggregate-fast','2026-01-01','/project','gpt-6-luna','priority',tokens);
 db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?,?)').run('native','event-fast','2026-01-01','/project','gpt-6-luna','priority',tokens,'2026-01-01T00:00:00+00:00','2026-01-01T00:03:00+00:00');
 db.prepare('INSERT INTO codex_usage_status VALUES(?,?,?,?)').run('native','2026-01-01T00:06:00.000Z',null,0);
 db.prepare('INSERT INTO codex_usage_scan_boundary VALUES(?,?)').run('native','2026-01-01T00:06:00.000Z');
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

it('uses the most constrained live window and chooses an enabled, distinct account without fetching quota',async()=>{
 const owner=createUser({username:'quota-test',password:'test-password',role:'admin'});
 const context={session:{agent_environment_id:null},actorUserId:owner.id} as AgentContext;
 vi.useFakeTimers();
 vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
 vi.stubEnv('CODEX_HOME',fixture.dir);
 try {
  const db=getDb(),future=Date.now()/1000+3600;
  const row=db.prepare('INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,?,?, ?,?,?,?)');
  const sample=db.prepare('INSERT INTO codex_account_status(account,identity,data,checked_at,error) VALUES(?,?,?,?,NULL)');
  sample.run('native',JSON.stringify(['native',fixture.dir]),JSON.stringify({official_subscription:true,account:{email:'source@example.invalid'},windows:[{usedPercent:100,resetsAt:future},{usedPercent:25,resetsAt:future}]}),new Date().toISOString());
  function add(id:string,email:string,used:number,reset:number,enabled=true,age=0){
   const home=`/home/${id}/.codex`;
   row.run(`account:${id}`,'codex',id,'account',Number(enabled),JSON.stringify({host:'127.0.0.1',username:id,codexHome:home,port:22,authMethod:'key'}),'[]');
   sample.run(`account:${id}`,JSON.stringify([id,home]),JSON.stringify({official_subscription:true,account:{email},windows:[{usedPercent:used,resetsAt:reset}]}),new Date(Date.now()-age).toISOString());
  }
  add('same','SOURCE@example.invalid',0,future);
  add('expired','expired@example.invalid',0,Date.now()/1000-1);
  add('stale','stale@example.invalid',0,future,true,601000);
  add('disabled','disabled@example.invalid',0,future,false);
  add('full','full@example.invalid',100,future);
  add('lower','lower@example.invalid',55,future);
  add('backup-alias','BACKUP@example.invalid',100,future);
  add('backup','backup@example.invalid',25,future);
  expect(codexHandoffAccounts(context).map(account=>account.id)).toEqual(
   ['account:backup','account:lower','account:backup-alias','account:expired','account:full']);
  accountStatus.observeCodexExhaustion({session:{agent_environment_id:'account:backup'},actorUserId:owner.id} as AgentContext);
  expect(codexHandoffAccounts(context).map(account=>account.id)).toEqual(
   ['account:lower','account:expired','account:full']);
  expect(read).not.toHaveBeenCalled();
 } finally {vi.unstubAllEnvs();}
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
 const error={codexErrorInfo:'usageLimitExceeded'};
 expect(codexSubscriptionExhausted(context('native'),error)).toBe(true);
 expect(codexHandoffAccounts(context('native'))).toEqual([{id:'account:backup',label:'account:backup'}]);
 accounts['account:backup'].used=25;
 await collectAccountStatus('account:backup');
 expect(codexHandoffAccounts(context('native'))).toEqual([{id:'account:backup',label:'account:backup'}]);
 for(const id of ['account:custom','account:proxy','account:api','account:unknown','account:legacy']){
  expect(codexSubscriptionExhausted(context(id),error)).toBe(false);
  expect(codexHandoffAccounts(context(id))).toEqual([]);
 }
});
