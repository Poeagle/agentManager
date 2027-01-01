import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {randomUUID} from 'crypto';
import {mkdtempSync,rmSync,writeFileSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import {createTestDatabase} from './helpers/database.js';
import {getDb} from '../src/db/index.js';
import {startProviderBillingSync,stopProviderBillingSync} from '../src/services/agents/codex/provider-billing-sync.js';
import {applyProviderRate} from '../src/services/agents/provider-pricing.js';
import {readAgentManagement,sealAgentSecret,updateAgentManagement} from '../src/services/agents/management-store.js';
import * as stream from '../src/services/agents/codex/stream.js';
import * as transport from '../src/services/agents/codex/account-transport.js';
import {initEngineBalance,collectEngineBalance,cachedEngineBalance} from '../src/services/agents/codex/engine-balance.js';
vi.mock('../src/services/agents/codex/environments.js',async original=>({...await original<typeof import('../src/services/agents/codex/environments.js')>(),engineForEnvironment:vi.fn(async(id:string)=>({environmentId:id}))}));
describe('engine balance snapshots',()=>{
 let db:ReturnType<typeof createTestDatabase>;
 let home:string,oldHome:string|undefined;
 beforeEach(()=>{oldHome=process.env.CODEX_HOME;home=mkdtempSync(join(tmpdir(),'engine-balance-'));process.env.CODEX_HOME=home;db=createTestDatabase();initEngineBalance();updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'one',name:'One',kind:'responses',enabled:true,fields:{baseUrl:'https://sub.wanzhao.top/v1',models:['m'],envKey:'FIXTURE_WALLET_KEY'}},{id:'two',name:'Two',kind:'responses',enabled:true,fields:{baseUrl:'https://xindu.xyz/v1',models:['m'],envKey:'FIXTURE_WALLET_KEY'}}]}));process.env.FIXTURE_WALLET_KEY=randomUUID();vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(vi.fn(async()=>({account:{type:'apiKey'}})) as any));});
 afterEach(()=>{delete process.env.FIXTURE_WALLET_KEY;if(oldHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=oldHome;rmSync(home,{recursive:true,force:true});vi.unstubAllGlobals();vi.restoreAllMocks();db.cleanup();});
 it('keeps the usage source stable before sampling and across cache misses but isolates an endpoint change',async()=>{
  const {usageReportTarget}=await import('../src/services/agents/codex/usage-reports.js');
  const source=()=>usageReportTarget(['provider:two'],false).key;
  const before=source();
  vi.stubGlobal('fetch',vi.fn(async()=>new Response('{}',{status:503})));
  await collectEngineBalance('provider:two');
  expect(cachedEngineBalance('provider:two','upstream').groupKey).toBeTruthy();
  expect(source()).toBe(before);
  getDb().prepare('DELETE FROM codex_engine_balance WHERE id=?').run('provider:two');
  const endpoint=(baseUrl:string)=>updateAgentManagement('codex',state=>({...state,providers:state.providers.map(p=>
   p.id==='two'?{...p,fields:{...p.fields,baseUrl}}:p)}));
  endpoint('https://xindu.xyz/');
  expect(source()).toBe(before);
  endpoint('https://fixture.invalid/v1');
  expect(source()).not.toBe(before);
 });
 it('samples each upstream credential once every 30 seconds across bindings and versions the rate for new requests',async()=>{
  vi.useFakeTimers();
  try{
   const first=randomUUID(),second=randomUUID();
   const providers=[['one',first],['copy',first],['two',second]];
   updateAgentManagement('codex',state=>({...state,providers:providers.map(([id])=>({
    id,name:id,kind:'responses',enabled:true,fields:{baseUrl:'https://xindu.xyz/v1',models:['m'],providerRateMultiplier:'0.8'},
   }))}));
   for(const [id,value] of providers)getDb().prepare('INSERT INTO settings(key,value) VALUES (?,?)')
    .run('agent_management_codex_provider_secret:'+id,sealAgentSecret(value,'codex-provider:'+id));
   let rate=0.04;
   const fetch=vi.fn(async(url:URL,options:RequestInit)=>{
    const same=new Headers(options.headers).get('authorization')==='Bearer '+first;
    const effective=same?rate:0.25;
    if(url.pathname==='/v1/usage')return Response.json({balance:same?80:20,account_name:'common',
      usage:{today:{requests:470,actual_cost:12},total:{actual_cost:same?145:30}}});
    return Response.json({billing_scope:'token',observed_at:new Date(Date.now()-5000).toISOString(),
     resolved_rate_multiplier:effective/2,effective_rate_multiplier:effective,peak_rate_enabled:true,
     peak_rate_multiplier:2,peak_start:'00:00',peak_end:'23:59',timezone:'UTC'});
   });
   vi.stubGlobal('fetch',fetch);
   const start=Date.now();
   const price=(at:number)=>applyProviderRate(readAgentManagement('codex').providers[0].fields,'m',at,{input:1,cache:0,output:0,reasoning:null}).amount;
   startProviderBillingSync();
   await vi.advanceTimersByTimeAsync(29999);
   expect(fetch).toHaveBeenCalledTimes(4);
   for(const id of ['one','copy'])expect(cachedEngineBalance('provider:'+id)).toMatchObject({amount:80,upstreamRate:0.04,resolvedRate:0.02,peakRateEnabled:true,todayRequests:470,todayActualCost:12,totalActualCost:145});
   expect(cachedEngineBalance('provider:two')).toMatchObject({amount:20,todayRequests:470,todayActualCost:12,totalActualCost:30,upstreamRate:0.25});
   rate=0.02;
   await vi.advanceTimersByTimeAsync(1);
   expect(fetch).toHaveBeenCalledTimes(8);
   expect(price(start-1)).toBe(0.8);
   expect(price(start+1)).toBe(0.04);
   expect(price(start+29999)).toBe(0.04);
   expect(price(start+30001)).toBe(0.02);
   expect(cachedEngineBalance('provider:copy').upstreamRate).toBe(0.02);
   fetch.mockImplementation(async url=>url.pathname==='/v1/usage'?Response.json({balance:0}):new Response(null,{status:503}));
   await vi.advanceTimersByTimeAsync(30000);
   expect(cachedEngineBalance('provider:copy')).toMatchObject({amount:0,status:'available'});
   expect(price(start+60001)).toBe(0.02);
   await stopProviderBillingSync();
   await vi.advanceTimersByTimeAsync(30000);
   expect(fetch).toHaveBeenCalledTimes(12);
  }finally{await stopProviderBillingSync();vi.useRealTimers();}
 });
 it('coalesces concurrent collection, isolates engines and makes cache reads inert',async()=>{
  const fetch=vi.fn(async(url:URL)=>new Response(JSON.stringify({balance:url.hostname==='xindu.xyz'?9:6,usage:{today:{actual_cost:2}}})));vi.stubGlobal('fetch',fetch);
  expect(cachedEngineBalance('provider:one').auth_mode).toBeNull();
  await Promise.all([collectEngineBalance('provider:one'),collectEngineBalance('provider:one'),collectEngineBalance('provider:two')]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(cachedEngineBalance('provider:one')).toMatchObject({auth_mode:'api',amount:6,todayActualCost:2,status:'available'});
  expect(cachedEngineBalance('provider:two')).toMatchObject({auth_mode:'api',amount:9,status:'available'});
  for(let i=0;i<3;i++)cachedEngineBalance('provider:one');expect(fetch).toHaveBeenCalledTimes(2);
 });
 it('keeps the prior snapshot stale on errors and discards it when credentials change',async()=>{
  const fetch=vi.fn().mockResolvedValueOnce(new Response('{"balance":7}')).mockResolvedValueOnce(new Response('',{status:401}));vi.stubGlobal('fetch',fetch);
  await collectEngineBalance('provider:one');const checkedAt=cachedEngineBalance('provider:one').checkedAt;
  await collectEngineBalance('provider:one');expect(cachedEngineBalance('provider:one')).toMatchObject({amount:7,status:'stale',error:'unauthorized',checkedAt});
  process.env.FIXTURE_WALLET_KEY=randomUUID();expect(cachedEngineBalance('provider:one')).toMatchObject({auth_mode:null,status:'unavailable'});
 });
 it('recognizes an account from the runtime without calling a wallet service',async()=>{
  vi.mocked(stream.withCodexConnection).mockImplementation(async callback=>callback(vi.fn(async()=>({account:{type:'chatgpt'}})) as any));
  const fetch=vi.fn();vi.stubGlobal('fetch',fetch);await collectEngineBalance('provider:one');
  expect(cachedEngineBalance('provider:one')).toMatchObject({auth_mode:'account',status:'unsupported'});expect(fetch).not.toHaveBeenCalled();
 });
 it('recognizes a host API key from runtime and reads its own configured wallet',async()=>{
  vi.spyOn(transport,'localCommandInput').mockResolvedValue(JSON.stringify({base:'https://sub.wanzhao.top/v1',key:randomUUID()}));
  vi.stubGlobal('fetch',vi.fn(async()=>new Response('{"balance":12}')));
  await collectEngineBalance('native');expect(cachedEngineBalance('native')).toMatchObject({auth_mode:'api',status:'available',amount:12});
 });
 it('uses the live native provider URL and reads the key without requiring TOML support',async()=>{
  vi.mocked(stream.withCodexConnection).mockImplementation(async callback=>callback(vi.fn(async(method:string)=>method==='account/read'?{account:{type:'apiKey'}}:{config:{model_provider:'wz',model_providers:{wz:{base_url:'https://sub.wanzhao.top/v1'}}}}) as any));
  const command=vi.spyOn(transport,'localCommandInput').mockResolvedValue(JSON.stringify({key:randomUUID()}));
  vi.stubGlobal('fetch',vi.fn(async()=>new Response('{"balance":12}')));
  await collectEngineBalance('native');expect(cachedEngineBalance('native')).toMatchObject({auth_mode:'api',providerId:'wz',status:'available',amount:12,origin:'https://sub.wanzhao.top'});
  expect(JSON.parse(command.mock.calls[0][1] as string)).toMatchObject({runtime_provider:'wz'});
  expect(command.mock.calls[0][0]).not.toMatch(/^import .*tomllib/m);
 });
 it('uses the active runtime provider authentication even when an OAuth account also exists',async()=>{
  vi.mocked(stream.withCodexConnection).mockImplementation(async callback=>callback(vi.fn(async(method:string)=>method==='account/read'?{account:{type:'chatgpt'}}:{config:{model_provider:'one',model_providers:{one:{env_key:'FIXTURE_WALLET_KEY'}}}}) as any));
  vi.stubGlobal('fetch',vi.fn(async()=>new Response('{"balance":8}')));await collectEngineBalance('provider:one');
  expect(cachedEngineBalance('provider:one')).toMatchObject({auth_mode:'api',status:'available',amount:8});
 });
 it('recognizes a native API provider from config when runtime authentication is unavailable',async()=>{
  writeFileSync(join(home,'config.toml'),[
   'model_provider = "fixture"',
   'model = "fixture-model"',
   '[model_providers.fixture]',
   'name = "Fixture"',
   'base_url = "https://xindu.xyz/v1"',
   'env_key = "FIXTURE_WALLET_KEY"',
   '',
  ].join('\n'));
  vi.mocked(stream.withCodexConnection).mockRejectedValue(Error('Engine unavailable'));
  process.env.FIXTURE_WALLET_KEY=randomUUID();
  const fetch=vi.fn(async()=>new Response('{"balance":15}'));
  vi.stubGlobal('fetch',fetch);
  await collectEngineBalance('native');
  expect(cachedEngineBalance('native')).toMatchObject({
   auth_mode:'api',
   providerId:'fixture',
   origin:'https://xindu.xyz',
   status:'available',
   amount:15,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
 });
});
