import {describe,it,expect,vi} from 'vitest';
import {balanceProtocol,parseWallet,readWallet} from '../src/services/agents/balance-protocol.js';

describe('wallet provider protocols',()=>{
 it('requires an explicitly registered origin',()=>{
  expect(balanceProtocol('https://sub.wanzhao.top/v1')).toBe('sub2api');
  expect(balanceProtocol('https://xindu.xyz/v1')).toBe('sub2api');
  expect(balanceProtocol('https://api.deepseek.com/v1')).toBe('deepseek');
  expect(balanceProtocol('https://example.com/v1')).toBeNull();
 });
 it('reads actual wallet and provider costs without fabricating missing values',()=>{
  expect(parseWallet('sub2api',{balance:66.81,unit:'USD',mode:'unrestricted',usage:{today:{actual_cost:1.2,requests:3},total:{actual_cost:5}}})).toEqual({status:'available',amount:66.81,currency:'USD',mode:'unrestricted',todayActualCost:1.2,todayRequests:3,totalActualCost:5});
  expect(parseWallet('sub2api',{quota:{remaining:14}})).toMatchObject({status:'available',amount:14,currency:'USD',todayActualCost:null});
  expect(parseWallet('deepseek',{balance_infos:[{currency:'CNY',total_balance:'81.61'}]})).toMatchObject({status:'available',amount:81.61,currency:'CNY'});
  expect(parseWallet('sub2api',{})).toEqual({status:'unavailable',error:'invalid_response'});
 });
 it('sends credentials only to the registered origin and distinguishes failures',async()=>{
  const request=vi.fn(async()=>new Response('{"remaining":2}',{status:200}));
  expect(await readWallet('https://xindu.xyz/v1','test-key',{fetch:request as typeof fetch})).toMatchObject({status:'available',amount:2});
  expect(String(request.mock.calls[0][0])).toBe('https://xindu.xyz/v1/usage');
  expect((request.mock.calls[0][1] as RequestInit).redirect).toBe('error');
  expect(await readWallet('https://xindu.xyz/v1','')).toMatchObject({error:'missing_key'});
  for(const [status,error] of [[401,'unauthorized'],[403,'unauthorized'],[404,'unsupported']] as const){
   expect(await readWallet('https://xindu.xyz','key',{fetch:(async()=>new Response('',{status})) as typeof fetch})).toMatchObject({error});
  }
  expect(await readWallet('https://xindu.xyz','key',{fetch:(async()=>new Response('bad')) as typeof fetch})).toMatchObject({error:'invalid_response'});
  expect(await readWallet('https://xindu.xyz','key',{fetch:(async()=>new Response('123456')) as typeof fetch,maxBytes:4})).toMatchObject({error:'too_large'});
  expect(await readWallet('https://xindu.xyz','key',{timeoutMs:1,fetch:((_url:unknown,init:RequestInit)=>new Promise((_resolve,reject)=>init.signal?.addEventListener('abort',()=>reject(Error('aborted'))))) as typeof fetch})).toMatchObject({error:'timeout'});
 });
});

it('keeps only public Sub2API key and usage fields, including zero values',async()=>{
 const payload={balance:10,group:{name:'Team'},key_name:'dev',expires_at:'2030-01-01T00:00:00Z',isValid:true,
  usage:{today:{requests:0,tokens:0,actual_cost:0},total:{requests:50,tokens:700,actual_cost:2.3}},api_key:'private-data'};
 const result=await readWallet('https://xindu.xyz/v1','private-data',{fetch:async()=>Response.json(payload)});
 expect(result).toMatchObject({keyName:'dev',groupName:'Team',expiresAt:new Date(payload.expires_at).toISOString(),valid:true,todayTokens:0,totalTokens:700,totalRequests:50});
 expect(JSON.stringify(result)).not.toContain('private-data');
});

it('reports a rate-limited key with no wallet amount and honors an exhausted status',()=>{
 const result=parseWallet('sub2api',{mode:'quota_limited',isValid:true,status:'quota_exhausted',
  usage:{rpm:0,tpm:20,today:{cache_read_tokens:42},total:{input_tokens:177,output_tokens:100}}});
 expect(result).toMatchObject({status:'available',upstreamStatus:'quota_exhausted',todayCacheReadTokens:42,totalInputTokens:177,totalOutputTokens:100,rpm:0,tpm:20});
 expect(result).not.toHaveProperty('amount');
});

it('reads a Sub2API rolling window without a scalar balance or isValid flag', async () => {
 const payload = {mode:'quota_limited',status:'active',rate_limits:[
  {window:'5h',limit:12,used:12,remaining:0,reset_at:'2030-01-01T05:00:00Z'},
  {window:'1d',limit:30,used:12,remaining:18,window_start:null},
  {window:'7d',limit:0,used:0,remaining:0},
  {window:'unexpected',limit:10,used:0,remaining:10},
 ]};
 const result = await readWallet('https://xindu.xyz/v1','test-key',{fetch:async()=>Response.json(payload)});
 expect(result).toMatchObject({status:'available',upstreamStatus:'active',rateLimits:[
  {window:'5h',limit:12,used:12,remaining:0,resetAt:'2030-01-01T05:00:00.000Z'},
  {window:'1d',limit:30,used:12,remaining:18},
 ]});
 expect(result).not.toHaveProperty('amount');
 expect(parseWallet('sub2api',{mode:'quota_limited',rate_limits:[{window:'5h',remaining:0}]}))
  .toEqual({status:'unavailable',error:'invalid_response'});
});
