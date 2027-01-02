import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {getDb} from '../src/db/index.js';
import {createTestDatabase} from './helpers/database.js';
import {startModelPricing,stopModelPricing,initModelPricing,parseHolidayNotice,pricingSnapshot,pricingSources,refreshModelPricing,estimatePublicApiCost,parseOfficialPricing} from '../src/services/agents/model-pricing.js';
import {deepseekModelPricing,estimateDeepseekCost} from '../src/services/agents/deepseek-pricing.js';
import {estimateUsageCredits,estimateUsageUsd} from '../src/services/agents/codex/usage-credits.js';
import {apiPricingCurrency,estimateProviderApiCost,modelRate,providerBillingSnapshot,providerModelMetadata,providerMultiplier,providerRateFields,saveModelRates} from '../src/services/agents/provider-pricing.js';
import {codexApiEstimate,codexApiPricing} from '../src/services/agents/codex/statistics-cost.js';
import {readAgentManagement,updateAgentManagement,type StoredProvider} from '../src/services/agents/management-store.js';
import {refreshStoredProviderBilling} from '../src/services/agents/provider-billing.js';
import {probeProviderModels} from '../src/services/agents/codex/management.js';
import {confirmedClaudeContextWindow,confirmedClaudeInputModalities,parseClaudeModelDates} from '../src/services/agents/model-pricing.js';

let fixture:ReturnType<typeof createTestDatabase>;
beforeEach(()=>{fixture=createTestDatabase();initModelPricing();});
afterEach(()=>{vi.unstubAllGlobals();fixture.cleanup();});

it('reloads the gateway price history after a Web price sync without losing older rates',async()=>{
 const {refreshGatewayPricing}=await import('../src/services/agents/model-pricing.js');
 const save=getDb().prepare('INSERT INTO agent_model_pricing VALUES(?,?,?,?)');
 for(const time of [1,2]){
  save.run('openai',time,time,JSON.stringify({models:{'gpt-fixture':{bands:[{rates:{input:time,cached:0,output:0}}]}}}));
  refreshGatewayPricing();
  expect(pricingSnapshot('openai')?.from).toBe(time);
  expect(pricingSnapshot('openai',1)?.from).toBe(1);
 }
});

it('only decodes price versions used by the report and revalidates them on refresh',async()=>{
 const {loadModelPricing}=await import('../src/services/agents/model-pricing.js');
 const db=getDb(),save=db.prepare('INSERT OR REPLACE INTO agent_model_pricing VALUES(?,?,?,?)');
 save.run('openai',1,1,'invalid unused historical data');
 save.run('openai',2,2,'{"models":{}}');
 loadModelPricing(true);
 expect(pricingSnapshot('openai')?.data).toEqual({models:{}});
 expect(()=>pricingSnapshot('openai',1)?.data).toThrow();
 save.run('openai',1,1,'{"models":{}}');
 loadModelPricing(true);
 expect(pricingSnapshot('openai',1)?.data).toEqual({models:{}});
});

it('reuses unchanged report prices and notices same-version edits and history removal',async()=>{
 const {loadModelPricing}=await import('../src/services/agents/model-pricing.js');
 const db=getDb();
 const insert=db.prepare('INSERT OR REPLACE INTO agent_model_pricing VALUES(?,?,?,?)');
 const save=(time:number,price:number)=>insert.run('openai',time,time,
  JSON.stringify({models:{fixture:{bands:[{rates:{input:price,cached:1,output:10}}]}}}));
 save(1,2);save(2,4);
 loadModelPricing(true);
 const original=pricingSnapshot('openai')!.data;
 loadModelPricing(true);
 expect(pricingSnapshot('openai')!.data).toBe(original);
 save(1,5);
 loadModelPricing(true);
 expect(pricingSnapshot('openai',1)?.data.models.fixture.bands[0].rates.input).toBe(5);
 expect(pricingSnapshot('openai')!.data).toBe(original);
 db.prepare('DELETE FROM agent_model_pricing WHERE catalog=? AND valid_from=?').run('openai',2);
 loadModelPricing(true);
 expect(pricingSnapshot('openai')!.from).toBe(1);
});

it('shares startup with a manual sync, discovers the next hourly release and stops rescheduling on shutdown',async()=>{
 const {syncModelCatalog}=await import('../src/services/agents/model-pricing.js');
 let checks=0;
 vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
 vi.stubGlobal('fetch',async(url:string)=>url===pricingSources.glm
  ?new Response(`| GLM-${++checks} | $1 | $0.2 | - | $3 |`):new Response(null,{status:503}));
 try{
  startModelPricing();
  await syncModelCatalog();
  await vi.advanceTimersByTimeAsync(0);
  expect(checks).toBe(1);
  await vi.advanceTimersByTimeAsync(3600_000);
  expect(checks).toBe(2);
  expect(pricingSnapshot('glm')?.data.models['glm-2']).toBeDefined();
  await stopModelPricing();
  await vi.advanceTimersByTimeAsync(3600_000);
  expect(checks).toBe(2);
 }finally{
  await stopModelPricing();
  vi.useRealTimers();
 }
});

it('stops pricing while a remote document body stalls, even if stream cancellation stalls too',async()=>{
 let release!:()=>void;
 const stalled=new Promise<void>(resolve=>{release=resolve;});
 const cancelled=vi.fn(()=>stalled);
 vi.stubGlobal('fetch',vi.fn(async()=>new Response(new ReadableStream({start(c){void stalled.then(()=>{try{c.close();}catch{/* already cancelled */}});},cancel:cancelled}))));
 const repair=vi.fn();
 startModelPricing(repair);
 await new Promise<void>(resolve=>setImmediate(resolve));
 const stop=stopModelPricing();
 const stopped=vi.fn();
 void stop.then(stopped);
 try{
  await new Promise<void>(resolve=>setImmediate(resolve));
  expect(stopped).toHaveBeenCalledOnce();
  expect(cancelled).toHaveBeenCalled();
  expect(repair).not.toHaveBeenCalled();
 }finally{release();await stop;}
});

const tokens={input_tokens:1_000_000,cached_input_tokens:500_000,output_tokens:100_000};
const model='deepseek-flash';
const epoch=(value:string)=>Date.parse(value);

it.each([
 ['2026-11-23T08:59:59+08:00',0.91],['2026-11-23T09:00:00+08:00',1.82],
 ['2026-11-23T12:00:00+08:00',0.91],['2026-11-23T14:00:00+08:00',1.82],
 ['2026-11-23T18:00:00+08:00',0.91],['2026-11-22T10:00:00+08:00',0.91],
 ['2027-02-08T10:00:00+08:00',0.91],['2027-02-22T10:00:00+08:00',1.82],
 ['2028-02-21T10:00:00+08:00',null],['2026-11-17T10:00:00+08:00',null],
])('prices a request observed at %s by its Beijing billing period',(at,expected)=>{
 expect(estimateDeepseekCost(model,epoch(at),tokens)).toBe(expected);
});

it('identifies the current official ID for a documented DeepSeek legacy model alias',()=>{
 for(const alias of ['deepseek-v4-flash','deepseek-v4-flash-vision-exp']){
  expect(deepseekModelPricing('https://api.deepseek.com',alias)?.canonical_model).toBe('deepseek-flash');
 }
 expect(deepseekModelPricing('https://api.deepseek.com','deepseek-v4.1-flash')).toMatchObject({
  canonical_model:'deepseek-flash',release_date:'2026-10-17',
 });
 expect(deepseekModelPricing('https://api.deepseek.com','deepseek-flash')).toMatchObject({
  canonical_model:'deepseek-flash',release_date:'2026-10-17',
 });
});

it('uses a known DeepSeek prefix only as a gateway price reference',()=>{
 const gateway='https://gateway.example/v1',official='https://api.deepseek.com';
 const at='2026-11-23T01:30:00Z',fields={providerRateMultiplier:'0.25'};
 for(const id of ['deepseek-v4.1-flash-1214-uncensored','deepseek/deepseek-v4.1-flash-1017-uncensored']){
  const metadata=providerModelMetadata(id,gateway,fields);
  expect(metadata.api_pricing).toMatchObject({currency:'CNY',reference_only:true,provider_multiplier:0.25,peak:{input:2},off_peak:{input:1}});
  expect(metadata.release_date).toBeUndefined();
  expect(metadata.official_context_window).toBeUndefined();
  expect(estimateProviderApiCost(gateway,fields,id,at,tokens)?.amount).toBeCloseTo(0.455);
  expect(estimateProviderApiCost(gateway,fields,id,'2026-11-23T12:00:00Z',tokens)?.amount).toBeCloseTo(0.2275);
 }
 for(const id of ['deepseek-v4.1-flashlight','deepseek-v4.1-flash2','deepseek-v4.1-flash-','deepseek-v4.1-unknown','other/deepseek-flash-dev']){
  expect(providerModelMetadata(id,gateway).api_pricing).toBeUndefined();
  expect(estimateProviderApiCost(gateway,fields,id,at,tokens)).toBeNull();
 }
 const variant='deepseek-v4.1-flash-1214-uncensored';
 expect(estimateProviderApiCost(gateway,fields,'deepseek-v4-pro-0813',at,tokens)?.amount).toBeCloseTo(1.8375);
 expect(providerModelMetadata(variant,official).api_pricing).toBeUndefined();
 expect(estimateProviderApiCost(official,fields,variant,at,tokens)).toBeNull();
});

it('prefers exact and then longest DeepSeek tariffs in the applicable snapshot',()=>{
 const gateway='https://gateway.example/v1',id='deepseek-v4.1-flash-1214-uncensored';
 const tariff=(input:number)=>({bands:[{rates:{input,cached:0,output:0}},{rates:{input:input/2,cached:0,output:0}}]});
 const models={'deepseek-flash':tariff(2),'deepseek-v4.1-flash-1214':tariff(4)};
 const first=epoch('2026-11-23T01:00:00Z'),second=first+1000;
 const insert=getDb().prepare('INSERT INTO agent_model_pricing VALUES (?,?,?,?)');
 insert.run('deepseek',first,first,JSON.stringify({models}));
 insert.run('deepseek',second,second,JSON.stringify({models:{...models,[id]:tariff(6)}}));
 initModelPricing();
 const price=(model:string,time:number)=>estimateProviderApiCost(gateway,undefined,model,new Date(time).toISOString(),tokens)?.amount;
 expect(price(id,first)).toBe(2);
 expect(price(id,second)).toBe(3);
 expect(price(id+'-custom',second)).toBe(3);
 expect(providerModelMetadata(id+'-custom',gateway).api_pricing?.peak?.input).toBe(6);
 const router='https://openrouter.ai/api/v1',variant='deepseek/'+id+'-custom';
 insert.run('openrouter',first,first,JSON.stringify({models:{[variant]:{bands:[tariff(8).bands[0]]}}}));
 initModelPricing();
 const fields={providerRateMultiplier:'0.25'};
 expect(providerModelMetadata(variant,router,fields).provider_pricing?.bands?.[0].rates.input).toBe(8);
 expect(estimateProviderApiCost(router,fields,variant,new Date(second).toISOString(),tokens)).toMatchObject({unit:'USD',amount:4,multiplier:1});
});

it('recognizes only confirmed Claude text-generation families as image-capable',()=>{
 expect(confirmedClaudeInputModalities('claude-fable-5')).toEqual(['text','image']);
 expect(confirmedClaudeInputModalities('claude-opus-4-5-20251101')).toEqual(['text','image']);
 expect(confirmedClaudeInputModalities('claude-opus-4-8')).toEqual(['text','image']);
 expect(confirmedClaudeInputModalities('claude-sonnet-4-5-20250929')).toEqual(['text','image']);
 expect(confirmedClaudeInputModalities('claude-sonnet-5-5[1m]')).toEqual(['text','image']);
 expect(confirmedClaudeInputModalities('private-gateway-model')).toBeUndefined();
 expect(confirmedClaudeContextWindow('claude-fable-5')).toBe(1_000_000);
 expect(confirmedClaudeContextWindow('claude-haiku-5-5')).toBe(1_000_000);
 expect(confirmedClaudeContextWindow('claude-opus-4-8')).toBe(1_000_000);
 expect(confirmedClaudeContextWindow('claude-sonnet-5-5[1m]')).toBe(1_000_000);
 expect(confirmedClaudeContextWindow('private-gateway-model')).toBeUndefined();
});

it('maps Claude release dates only from an explicit model title and page date',()=>{
 const dates=parseClaudeModelDates('<span><time dateTime="2026-09-28">Sep 28</time></span><h3>Claude Sonnet 5.5</h3>'+
  '<div><time dateTime="2026-06-30">Jun 30</time></div><h3>Claude Sonnet 5</h3>'+
  '<div><time dateTime="2026-01-01">Jan 1</time></div><h3>Announcement without model</h3>');
 expect(Object.fromEntries(dates)).toEqual({'claude-sonnet-5-5':'2026-09-28','claude-sonnet-5':'2026-06-30'});
});

it('provides official release dates and tariffs only for known models on the official URL',()=>{
 expect(deepseekModelPricing('https://api.deepseek.com/v1/',model)).toMatchObject({release_date:'2026-10-17',api_pricing:{currency:'CNY',peak:{input:2},off_peak:{input:1}}});
 expect(deepseekModelPricing('https://api.deepseek.com','deepseek-v4.1-flash')).toMatchObject({release_date:'2026-10-17',context_window:1_000_000,api_pricing:{peak:{input:2}}});
 expect(deepseekModelPricing('https://api.deepseek.com','deepseek-v4-pro')).toMatchObject({release_date:'2026-08-13',api_pricing:{peak:{input:9}}});
 for(const url of ['https://api.deepseek.com.proxy.test','http://api.deepseek.com','https://api.deepseek.com@proxy.test','https://api.deepseek.com/gateway','https://proxy.test/v1'])expect(deepseekModelPricing(url,model)).toBeNull();
 expect(deepseekModelPricing('https://api.deepseek.com','unknown-model')).toBeNull();
 expect(estimateDeepseekCost(model,epoch('2026-11-23T01:00:00Z'),{...tokens,cached_input_tokens:null})).toBeNull();
});

it('parses DeepSeek canonical model IDs, context lengths, and documented legacy aliases',()=>{
 const source=`| 模型 | 模型 | 模型 | deepseek-flash(1) | deepseek-v4-pro |
| 模型版本 | 模型版本 | 模型版本 | DeepSeek-V4.1-Flash-1017 | DeepSeek-V4-Pro-0813 |
| 上下文长度 | 上下文长度 | 上下文长度 | 1M | 1M |
| 价格(2) | 输入（缓存命中） | 高峰时段 | 0.04元 | 0.30元 |
| 价格(2) | 输入（缓存命中） | 空闲时段 | 0.02元 | 0.15元 |
| 价格(2) | 输入（缓存未命中） | 高峰时段 | 2元 | 9元 |
| 价格(2) | 输入（缓存未命中） | 空闲时段 | 1元 | 4.5元 |
| 价格(2) | 百万tokens输出 | 高峰时段 | 8元 | 27元 |
| 价格(2) | 百万tokens输出 | 空闲时段 | 4元 | 13.5元 |
北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段。
旧模型名 \`deepseek-v4.1-flash\` 按 Flash 价格计费。`;
 const data=parseOfficialPricing('deepseek',source);
 expect(data.models['deepseek-flash']).toMatchObject({context_window:1_000_000,release_date:'2026-10-17'});
 expect(data.models['deepseek-v4.1-flash']).toBe(data.models['deepseek-flash']);
 expect(data.models['deepseek-v4-pro']).toMatchObject({context_window:1_000_000,release_date:'2026-08-13'});
});

const deepseek=(input:number)=>`| 模型 | 模型 | 模型 | deepseek-flash(1) |
| 模型版本 | 模型版本 | 模型版本 | DeepSeek-V4.1-Flash-1017 |
| 价格(2) | 输入（缓存命中） | 高峰时段 | 0.04元 |
| 价格(2) | 输入（缓存命中） | 空闲时段 | 0.02元 |
| 价格(2) | 输入（缓存未命中） | 高峰时段 | ${input}元 |
| 价格(2) | 输入（缓存未命中） | 空闲时段 | 1元 |
| 价格(2) | 百万tokens输出 | 高峰时段 | 8元 |
| 价格(2) | 百万tokens输出 | 空闲时段 | 4元 |
北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段。`;

it('charges each Codex receipt at its public context band and speed without multiplying credits twice',async()=>{
 const {recordCost,emptyCostTotals,costSnapshot}=await import('../src/services/agents/codex/statistics-cost.js');
 const bands=(m:number)=>[1,2].map(k=>({min_input_tokens:k===1?0:272001,
   rates:{input:2*k*m,cached:0.1*k*m,output:(k===1?10:15)*m}}));
 const name='gpt-6.2-sol';
 getDb().prepare('INSERT INTO agent_model_pricing VALUES (?,?,?,?)').run('openai',1,1,
   JSON.stringify({models:{[name]:{bands:bands(1),fast_bands:bands(2)}}}));
 initModelPricing();
 const total=emptyCostTotals();
 for(const input_tokens of [272000,272001]){
   const row={input_tokens,cached_input_tokens:200000,output_tokens:1000,reasoning_output_tokens:100};
   recordCost(total,name,'priority',row);
   expect(estimateUsageUsd(name,'priority',row)).toBeCloseTo(input_tokens===272000?0.348:0.686008,8);
   expect(estimateUsageCredits(name,'priority',row)).toBeCloseTo(input_tokens===272000?8.7:8.7001,6);
 }
 expect(costSnapshot(total)).toMatchObject({amount:expect.closeTo(1.034008,8),breakdown:{
   input:expect.closeTo(0.864008,8),cache:expect.closeTo(0.12,8),output:0.05,reasoning:0.005}});
});

it('persists validated versions, preserves the previous tariff on bad documents and keeps units distinct',async()=>{
 const codex=`## Speed multipliers
| GPT-6.2 Sol | 2x | 2x |
## Credits
<table>Credits per 1M tokens<tr><td>GPT-6.2 Sol</td><td>50 credits</td><td>2.5 credits</td><td>250 credits</td></tr></table>`;
 const claude=`| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |
| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok<sup>2</sup> | $10 / MTok |`;
 const openai='### Standard pricing data\n| gpt-6.2-sol | $2 | $10 | $0.10 |';
 const documents:Record<string,string>={[pricingSources.codex]:codex,[pricingSources.claude]:claude,[pricingSources.openai]:openai,[pricingSources.deepseek]:deepseek(2)};
 const fetcher=vi.fn<typeof fetch>(async url=>new Response(documents[String(url)]??'',{headers:{'content-type':'text/plain'}}));
 const first=epoch('2026-11-23T01:00:00Z'),second=first+3600000;
 await refreshModelPricing(fetcher,undefined,first);
 expect(estimateUsageCredits('gpt-6.2-sol','fast',tokens)).toBe(102.5);
 expect(estimateUsageUsd('gpt-6.2-sol','standard',tokens)).toBe(2.05);
 expect(estimateUsageUsd('gpt-6.2-sol','fast',tokens)).toBe(4.1);
 expect(estimateUsageUsd('unpriced-model','standard',tokens)).toBeNull();
 expect(estimatePublicApiCost('openai','gpt-6.2-sol',new Date(first).toISOString(),tokens)).toMatchObject({amount:2.05,breakdown:{input:1,cache:0.05,output:1,reasoning:null}});
 const claudeCost=estimatePublicApiCost('claude','claude-sonnet-5-5',new Date(first).toISOString(),tokens,[100_000,100_000]);
 expect(claudeCost?.amount).toBeCloseTo(2.3);
 expect(claudeCost?.breakdown).toMatchObject({input:1.25,cache:0.05,output:1,reasoning:null});
 documents[pricingSources.deepseek]=deepseek(4);
 await refreshModelPricing(fetcher,undefined,second);
 documents[pricingSources.deepseek]='upstream error';
 await refreshModelPricing(fetcher,undefined,second+3600000);
 initModelPricing();
 expect(pricingSnapshot('deepseek')?.checked).toBe(second);
 expect(estimateDeepseekCost(model,first,tokens)).toBe(1.82);
 expect(estimateDeepseekCost(model,second,tokens)).toBeCloseTo(2.82,10);
});

it('validates both numbers in the new OpenAI cached-input threshold and keeps the tiers separate',()=>{
 const doc=`Use **Short** for requests with up to 272,000 input tokens, including cached input. Above 272,000 input tokens, Long rates apply to all input and output tokens in that request.
### Standard pricing data
| Model | Short context input | Short context output | Short context cached input | Short context 30m write | Short context 12h write | Long context input | Long context output | Long context cached input |
| gpt-6.3-astra | $8 | $40 | $0.40 | $10 | $20 | $16 | $60 | $0.80 |
### Fast pricing data
| gpt-6.3-astra | $16 | $80 | $0.80 | - | - | $32 | $120 | $1.60 |`;
 const model=parseOfficialPricing('openai',doc).models['gpt-6.3-astra'];
 expect(model.bands[1]).toMatchObject({min_input_tokens:272001,rates:{input:16,output:60,cached:0.8}});
 expect(model.fast_bands?.[1].rates.output).toBe(120);
 expect(()=>parseOfficialPricing('openai',doc.replace('Above 272','Above 300'))).toThrow();
 expect(()=>parseOfficialPricing('openai',doc.replace('Short context output','Storage'))).toThrow();
});

it('uses Grok beta promotional prices from the new official host and requires matching bands',()=>{
 expect(new URL(pricingSources.xai).host).toBe('docs.grok.com');
 const doc=`### Text API Pricing
| grok-5-beta (Beta) (< 256k prompt tokens) | 576k | $1.00 (list price $2.00) | $0.10 (list price $0.20) | $3.00 (list price $6.00) |
| grok-5-beta (Beta) (≥ 256k prompt tokens) | 576k | $2.00 (list price $4.00) | $0.20 (list price $0.40) | $6.00 (list price $12.00) |`;
 expect(parseOfficialPricing('xai',doc).models['grok-5-beta']).toMatchObject({context_window:576000,bands:[
  {min_input_tokens:0,rates:{input:1,cached:0.1,output:3}},
  {min_input_tokens:256000,rates:{input:2,cached:0.2,output:6}},
 ]});
 expect(()=>parseOfficialPricing('xai',doc.replace('≥ 256','≥ 200'))).toThrow();
 const swapped='| Model | Context | Output / 1M tokens | Cached input / 1M tokens | Input / 1M tokens |';
 expect(()=>parseOfficialPricing('xai',doc.replace('Pricing','Pricing\n'+swapped))).toThrow();
});

it('reads only paid standard Gemini text rates from HTML and honors UTC changes, storage and long prompts',()=>{
 const table=(id:string,input:string,output:string,cache:string)=>`## Gemini {#${id}}
Standard
<table><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr>
<tr><th>Input price</th><th>$0</th><th>${input}</th></tr>
<tr><td>Output price (including thinking tokens)</td><td>$0</td><td>${output}</td></tr>
<tr><td>Context caching price</td><td>$0</td><td>${cache}\n$1.00 / 1,000,000 tokens per hour (storage price)</td></tr></table>\n`;
 const doc=table('gemini-helium','$1.50','$7.50','$0.075')
  +table('gemini-flash','$0.75 through December 31, 2026.\n$1.50 starting January 1, 2027.','$7.50','$0.15')
  +table('gemini-pro','$2, prompts &lt;= 200k tokens\n$4, prompts > 200k tokens','$12, prompts <= 200k tokens\n$18, prompts > 200k','$0.20, prompts <= 200k tokens\n$0.40, prompts > 200k')
  +table('gemini-audio','$1','$2','$3')+table('gemini-test','$1','$2','$3').replace('Standard','Batch');
 const {models}=parseOfficialPricing('gemini',doc,Date.parse('2027-01-01T00:00:00Z'));
 expect(Object.keys(models)).toEqual(['gemini-helium','gemini-flash','gemini-pro']);
 expect(models['gemini-helium'].bands[0].rates).toEqual({input:1.5,output:7.5,cached:0.075});
 expect(models['gemini-flash'].bands[0].rates.input).toBe(1.5);
 expect(models['gemini-pro'].bands[1]).toMatchObject({min_input_tokens:200001,rates:{input:4,cached:0.4,output:18}});
});

it('keeps OpenAI Fast API rates distinct from Standard and omits unsupported Fast estimates',async()=>{
 const pricing=`### Standard pricing data
| gpt-5.6-luna | $0.20 | $1.20 | $0.02 |
| gpt-6-sol | $2 | $10 | $0.20 |
| gpt-5.5 (<272K context length) | $5 | $30 | $0.50 | - | - | $10 | $45 | $1 |

### Fast pricing data
| gpt-5.6-luna | $0.40 | $2.40 | $0.04 |
| gpt-5.5 (<272K context length) | $12.50 | $75 | $1.25 |

Long context: >272K input tokens.`;
 const at=epoch('2026-11-24T01:00:00Z'),stamp=new Date(at).toISOString();
 await refreshModelPricing(async url=>String(url)===pricingSources.openai?new Response(pricing):new Response(null,{status:404}),undefined,at);
 initModelPricing();
 expect(estimatePublicApiCost('openai','gpt-5.6-luna',stamp,tokens,undefined,'fast')?.amount).toBeCloseTo(0.46);
 expect(estimatePublicApiCost('openai','gpt-5.6-luna',stamp,tokens)?.amount).toBeCloseTo(0.23);
 expect(estimatePublicApiCost('openai','gpt-6-sol',stamp,tokens,undefined,'priority')).toBeNull();
 const short={...tokens,input_tokens:272000,cached_input_tokens:0};
 expect(estimatePublicApiCost('openai','gpt-5.5',stamp,short,undefined,'priority')).not.toBeNull();
 expect(estimatePublicApiCost('openai','gpt-5.5',stamp,{...short,input_tokens:272001},undefined,'priority')).toBeNull();
});

it('keeps the last usable OpenAI prices if a refresh loses the context threshold',async()=>{
 const at=epoch('2026-12-15T17:00:00Z');
 const table=`### Standard pricing data
| gpt-6.2-sol | $2 | $10 | $0.10 | - | - | $4 | $15 | $0.20 |

### Fast pricing data
| gpt-6.2-sol | $4 | $20 | $0.20 | - | - | $8 | $30 | $0.40 |`;
 const sync=(note:string,time:number)=>refreshModelPricing(async url=>String(url)===pricingSources.openai
  ?new Response(note+'\n'+table):new Response(null,{status:404}),undefined,time);
 await sync('Long context: >272K input tokens.',at);
 await sync('See the context pricing guide.',at+1);
 await sync('Long context: >272K input tokens. Use Short for up to 300,000 input tokens. Above that, use Long.',at+1);
 initModelPricing();
 expect(pricingSnapshot('openai')?.checked).toBe(at);
 await sync('Use **Short** for up to 300,000 input tokens. Above that, use **Long** where available.',at+2);
 expect(pricingSnapshot('openai')?.checked).toBe(at+2);
 const cost=(input_tokens:number,tier:string)=>estimatePublicApiCost('openai','gpt-6.2-sol',new Date(at+2).toISOString(),
  {input_tokens,cached_input_tokens:0,output_tokens:0},undefined,tier)?.amount;
 expect(cost(300000,'standard')).toBeCloseTo(0.6);
 expect(cost(300001,'standard')).toBeCloseTo(1.200004,6);
 expect(cost(300000,'priority')).toBeCloseTo(1.2);
 expect(cost(300001,'fast')).toBeCloseTo(2.400008,6);
});

it('refreshes Gemini standard rates when the published price changes and preserves earlier estimates',async()=>{
 const id='gemini-3.8-flash';
 const document=`## Gemini 3.8 Flash {% id="${id}" %}
{% tab title="Standard" %}
  * Input price
  * Free of charge
  * $0.75 through December 31, 2026.
  $1.50 starting January 1, 2027.
  ---
  * Output price (including thinking tokens)
  * Free of charge
  * $3.75 through December 31, 2026.
  $7.50 starting January 1, 2027.
  ---
  * Context caching price
  * Free of charge
  * $0.075 through December 31, 2026.
  $0.15 starting January 1, 2027.
  $0.50 / 1,000,000 tokens per hour (storage price) through December 31, 2026.
{% /tab %}`;
 const fetcher:typeof fetch=async url=>String(url)===pricingSources.gemini?new Response(document):new Response(null,{status:404});
 const before='2026-12-31T23:59:59Z',after='2027-01-01T00:00:00Z';
 await refreshModelPricing(fetcher,undefined,epoch(before));
 await refreshModelPricing(fetcher,undefined,epoch(after));
 expect(estimatePublicApiCost('gemini',id,before,tokens)?.amount).toBeCloseTo(0.7875);
 expect(estimatePublicApiCost('gemini',id,after,tokens)?.amount).toBeCloseTo(1.575);
});

it('parses full holiday ranges without treating compensatory workdays as holidays',()=>{
 const notice='<title>国务院办公厅关于2027年部分节假日安排的通知</title><b>一、</b>元旦：1月1日（周五）至3日（周日）放假。二、春节：2月5日至2月13日放假。三、清明节：4月3日至5日放假。四、劳动节：5月1日至5日放假。五、端午节：6月9日放假。六、中秋节：9月15日放假。七、国庆节：10月1日至7日放假，10月9日上班。';
 expect(parseHolidayNotice(2027,notice)).toEqual([['01-01','01-03'],['02-05','02-13'],['04-03','04-05'],['05-01','05-05'],['06-09','06-09'],['09-15','09-15'],['10-01','10-07']]);
 expect(()=>parseHolidayNotice(2028,notice)).toThrow();
});

it('prices only the exact gateway model and applies the rate effective at the receipt time',async()=>{
 const model='gpt-6.2-sol';
 const ratesAt=epoch('2026-11-23T01:00:00Z');
 const first=ratesAt+1000,second=first+1000;
 const receiptAt=(at:number)=>new Date(at).toISOString();
 const baseUrl='https://gateway.example/v1';
 const fetcher=vi.fn<typeof fetch>(async url=>String(url)===pricingSources.openai?new Response(
   '### Standard pricing data\n| gpt-6.2-sol | $2 | $10 | $0.10 |'):new Response(null,{status:404}));
 await refreshModelPricing(fetcher,undefined,ratesAt);
 const fields:StoredProvider['fields']={baseUrl,modelRateMultipliers:[`${model}=1.2`]};
 saveModelRates(fields,undefined,first);
 const updated={...fields,modelRateMultipliers:[`${model}=1.5`]};
 saveModelRates(updated,fields,second);
 expect(modelRate(updated,model)).toBe(1.5);
 expect(estimateProviderApiCost(baseUrl,updated,model,receiptAt(first-1),tokens)?.amount).toBeCloseTo(2.05);
 expect(estimateProviderApiCost(baseUrl,updated,'unknown-model',receiptAt(first),tokens)).toBeNull();
 const estimate=estimateProviderApiCost(baseUrl,updated,model,receiptAt(first),tokens);
 expect(estimate?.amount).toBeCloseTo(2.46,10);
 expect(estimate?.breakdown).toEqual({input:1.2,cache:0.06,output:1.2,reasoning:null});
 expect(estimateProviderApiCost(baseUrl,updated,model,receiptAt(second),tokens)?.amount).toBeCloseTo(3.075,10);
 updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'gateway',name:'Gateway',kind:'responses',enabled:true,fields:updated}]}));
 const binding=codexApiPricing('provider:gateway')!;
 expect(codexApiEstimate(binding,'gateway',model,'default',receiptAt(first),tokens).amount).toBeCloseTo(2.46,10);
 expect(codexApiEstimate(binding,'other',model,'default',receiptAt(first),tokens).amount).toBeNull();
 expect(codexApiEstimate(binding,'gateway',model,'priority',receiptAt(first),tokens).amount).toBeNull();
 expect(()=>saveModelRates({baseUrl,modelRateMultipliers:[`${model}=0`]},updated,second+1)).toThrow('模型计费倍率');
 const removed={...updated,modelRateMultipliers:[]};
 saveModelRates(removed,updated,second+1);
 expect(modelRate(removed,model)).toBeUndefined();
 expect(modelRate(removed,model,first)).toBe(1.2);
});

it('uses a single gateway rate for every fallback model at the time of the receipt',()=>{
 const baseUrl='https://gateway.example/v1';
 const first=epoch('2026-11-23T01:00:00Z'), second=first+1000, third=second+1000;
 const legacy:StoredProvider['fields']={baseUrl,modelRateMultipliers:[`${model}=1.5`]};
 saveModelRates(legacy,undefined,first);
 const shared={...legacy,providerRateMultiplier:'1.2'};
 saveModelRates(shared,legacy,second);
 expect(modelRate(shared,model,second-1)).toBe(1.5);
 expect(modelRate(shared,model,second)).toBe(1.2);
 expect(modelRate(shared,'another-model',second)).toBe(1.2);
 expect(providerModelMetadata(model,baseUrl,shared).api_pricing?.provider_multiplier).toBe(1.2);
 expect(estimateProviderApiCost(baseUrl,shared,model,new Date(second).toISOString(),tokens)?.amount).toBeCloseTo(1.82*1.2);
 expect(estimateProviderApiCost('https://api.deepseek.com',shared,model,new Date(second).toISOString(),tokens)?.amount).toBeCloseTo(1.82);
 const cleared={...shared,providerRateMultiplier:''};
 saveModelRates(cleared,shared,third);
 expect(modelRate(cleared,model,third)).toBeUndefined();
 expect(modelRate(cleared,model,second)).toBe(1.2);
 expect(()=>saveModelRates({...shared,providerRateMultiplier:'0'},shared,third)).toThrow('Provider 计费倍率');
});

it.each([undefined,'0.5'])('keeps receipts priced at their original rate across multiplier-only saves (legacy rate: %s)',legacyRate=>{
 const baseUrl='https://gateway.example/v1',first=epoch('2026-11-23T01:10:00Z');
 const prior:StoredProvider['fields']={baseUrl,...legacyRate?{providerRateMultiplier:legacyRate}:{}};
 const oldCost=estimateProviderApiCost(baseUrl,prior,model,new Date(first-1).toISOString(),tokens)?.amount;
 const changed={...prior,providerRateMultiplier:'2'};
 saveModelRates(changed,prior,first);
 expect(estimateProviderApiCost(baseUrl,changed,model,new Date(first-1).toISOString(),tokens)?.amount).toBe(oldCost);
 expect(estimateProviderApiCost(baseUrl,changed,model,new Date(first).toISOString(),tokens)?.amount).toBeCloseTo(1.82*2);
 const cleared={...changed,providerRateMultiplier:''};
 saveModelRates(cleared,changed,first+1);
 expect(estimateProviderApiCost(baseUrl,cleared,model,new Date(first-1).toISOString(),tokens)?.amount).toBe(oldCost);
 expect(estimateProviderApiCost(baseUrl,cleared,model,new Date(first).toISOString(),tokens)?.amount).toBeCloseTo(1.82*2);
 expect(estimateProviderApiCost(baseUrl,cleared,model,new Date(first+1).toISOString(),tokens)?.amount).toBeCloseTo(1.82);
});

it('prices native Codex only when its runtime authentication is API mode',async()=>{
 await refreshModelPricing(async url=>String(url)===pricingSources.openai?new Response('### Standard pricing data\n| gpt-6.2-sol | $2 | $10 | $0.10 |'):new Response(null,{status:404}),undefined,epoch('2026-11-23T01:00:00Z'));
 const fields:StoredProvider['fields']={baseUrl:'https://gateway.example/v1',models:['gpt-6.2-sol'],providerRateMultiplier:'0.12',modelRateMultipliers:[]};
 updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'native',name:'Native',kind:'native',enabled:true,fields}]}));
 const at='2026-11-23T01:30:00.000Z';
 expect(codexApiPricing('native','account')).toBeNull();
 const pricing=codexApiPricing('native','api');expect(pricing).toMatchObject({provider:'native',unit:'USD'});
 expect(codexApiEstimate(pricing!,'xindu','gpt-6.2-sol','default',at,tokens).amount).toBeCloseTo(0.246,10);
});

it('keeps Sub2API billing automatic until an explicit manual multiplier replaces it',()=>{
 const baseUrl='https://xindu.xyz/v1',at=epoch('2026-11-23T01:00:00Z');
 const automatic:StoredProvider['fields']={baseUrl,providerRateMultiplier:'0.42',providerRateSource:'sub2api',
  providerBillingSnapshot:JSON.stringify({source:'sub2api',observedAt:at,resolvedRate:0.42,effectiveRate:0.42,peakEnabled:false})};
 const same=structuredClone(automatic);
 saveModelRates(same,automatic,at+1000);
 expect(same).toMatchObject({providerRateMultiplier:'0.42',providerRateSource:'sub2api'});
 expect(providerRateFields(baseUrl,same)[0]).toMatchObject({label:'Provider 自动倍率'});

 const manual={...automatic,providerRateMultiplier:'0.75'};
 saveModelRates(manual,automatic,at+2000);
 expect(manual).toMatchObject({providerRateMultiplier:'0.75',modelRateVersions:expect.any(String)});
 expect(manual.providerRateSource).toBeUndefined();
 expect(manual.providerBillingSnapshot).toBeUndefined();
 expect(modelRate(manual,model,at+2000)).toBe(0.75);
 expect(providerRateFields(baseUrl,manual)[0]).not.toHaveProperty('readOnly');
});

it('keeps a manual multiplier when a pending automatic refresh completes',async()=>{
 const at=epoch('2026-11-23T01:10:00Z'),baseUrl='https://xindu.xyz/v1';
 const provider:StoredProvider={id:'gateway',name:'Gateway',kind:'responses',enabled:true,fields:{baseUrl}};
 const save=(fields:StoredProvider['fields'])=>updateAgentManagement('codex',()=>({defaults:{},providers:[{...provider,fields}]}));
 const current=()=>readAgentManagement('codex').providers[0].fields;
 const response=()=>Response.json({billing_scope:'token',resolved_rate_multiplier:0.25,effective_rate_multiplier:0.25});
 save(provider.fields);
 await refreshStoredProviderBilling('codex',()=> 'fixture-key',{fetch:async()=>response(),now:at});
 expect(current()).toMatchObject({providerRateMultiplier:'0.25',providerRateSource:'sub2api'});
 let finish!: (value:Response)=>void;
 const fetchBilling=vi.fn(()=>new Promise<Response>(resolve=>{finish=resolve;}));
 const refresh=refreshStoredProviderBilling('codex',()=> 'fixture-key',{fetch:fetchBilling,now:at+2});
 expect(fetchBilling).toHaveBeenCalledOnce();
 const previous=current(),manual={...previous,providerRateMultiplier:'0.5'};
 saveModelRates(manual,previous,at+1);
 save(manual);
 finish(response());
 await refresh;
 expect(fetchBilling).toHaveBeenCalledOnce();
 expect(current().providerRateMultiplier).toBe('0.5');
 expect(modelRate(current(),model,at)).toBe(0.25);
 expect(modelRate(current(),model,at+1)).toBe(0.5);
});

it.each([false,true])('recovers historical context thresholds only when both tariff tiers match (price changed: %s)',async(changed)=>{
 const before=epoch('2026-11-22T05:17:43Z');
 const request='2026-11-22T06:28:14.688Z';
 const after=epoch('2026-11-22T07:00:41Z');
 const row=(longInput:string)=>`### Standard pricing data
| gpt-6.2-sol | $2 | $10 | $0.10 | $2.50 | $5 | ${longInput} | $15 | $0.20 |`;
 // Simulate a persisted snapshot from before threshold validation.
 const bands=[{rates:{input:2,cached:0.1,output:10}},{rates:{input:4,cached:0.2,output:15}}];
 const legacy={bands,fast_bands:bands};
 getDb().prepare('INSERT INTO agent_model_pricing VALUES (?,?,?,?)').run('openai',before,before,JSON.stringify({models:{'gpt-6.2-sol':legacy}}));
 initModelPricing();
 const standard=row(changed?'$5':'$4');
 const document=standard+'\n\n'+standard.replace('Standard','Fast')+'\n\nLong context: >272K input tokens.';
 const fetcher:typeof fetch=async url=>String(url)===pricingSources.openai?new Response(document):new Response(null,{status:404});
 await refreshModelPricing(fetcher,undefined,after);
 const use=(input_tokens:number)=>({input_tokens,cached_input_tokens:3564,output_tokens:1000});
 const estimate=(input:number)=>estimateProviderApiCost('https://gateway.example/v1',undefined,'gpt-6.2-sol',request,use(input));
 const fast=estimatePublicApiCost('openai','gpt-6.2-sol',request,use(272001),undefined,'priority');
 if(changed){expect(estimate(100075)).toBeNull();expect(fast).toBeNull();return;}
 expect(fast?.breakdown.input).toBeCloseTo(1.073748);
 expect(estimate(100075)?.breakdown.input).toBeCloseTo(0.193022);
 expect(estimate(100075)?.breakdown.cache).toBeCloseTo(0.0003564);
 expect(estimate(272000)?.breakdown.input).toBeCloseTo(0.536872);
 expect(estimate(272001)?.breakdown.input).toBeCloseTo(1.073748);
});

it('syncs official model metadata and applies provider rates before the manual multiplier fallback',async()=>{
 const model='gpt-6.2-sol',routerModel=`openai/${model}`;
 const now=epoch('2026-11-22T00:00:00Z'),at=new Date(now).toISOString();
 const documents:Record<string,string>={
  [pricingSources.openai]:'### Standard pricing data\n| gpt-6.2-sol | $2 | $10 | $0.10 | $2.50 | $5 | $4 | $15 | $0.20 |\n\nLong context: >272K input tokens.',
  'https://developers.openai.com/api/docs/changelog.md':'## November, 2026\n### Nov 17\nFeature · Model: gpt-6.2-sol · API: v1/responses',
  'https://developers.openai.com/api/docs/models/gpt-6.2-sol.md':'## Model details\n- Input modalities: text, image\n- 1,050,000 context window',
  [pricingSources.openrouter]:JSON.stringify({data:[{id:routerModel,context_length:500000,pricing:{prompt:'0.000003',completion:'0.000009',input_cache_read:'0.0000005'}}]}),
  [pricingSources.xai]:'### Text API Pricing\n| grok-4.7 (< 200k prompt tokens) | 500k | $2.00 | $0.50 | $6.00 |\n| grok-4.7 (≥ 200k prompt tokens) | 500k | $4.00 | $1.00 | $12.00 |',
 };
 const fetcher:typeof fetch=async url=>new Response(documents[String(url)]??'',{status:Object.hasOwn(documents,String(url))?200:404});
 await refreshModelPricing(fetcher,undefined,now);
 const official='https://api.openai.com/v1',gateway='https://gateway.example/v1',router='https://openrouter.ai/api/v1';
 expect(pricingSnapshot('openai')?.data.models[model]).toMatchObject({bands:[
  {label:'≤ 272K 输入 Token',min_input_tokens:0,rates:{input:2,cached:0.1,output:10}},
  {label:'> 272K 输入 Token',min_input_tokens:272001,rates:{input:4,cached:0.2,output:15}},
 ]});
 const fields:StoredProvider['fields']={baseUrl:gateway,modelRateMultipliers:[`${model}=1.2`,`${routerModel}=1.5`]};
 saveModelRates(fields,undefined,now);
 const usage=(input_tokens:number)=>({input_tokens,cached_input_tokens:0,output_tokens:1000});
 expect(providerModelMetadata(model,gateway,fields)).toMatchObject({release_date:'2026-11-17',official_context_window:1050000,api_pricing:{reference_only:true,provider_multiplier:1.2}});
 expect(providerModelMetadata(model,gateway,{...fields,modelContextOverrides:JSON.stringify({[model]:{context_window:250000}})}))
   .toMatchObject({official_context_window:1050000,context_window:250000});
 expect(providerModelMetadata(routerModel,router,fields)).toMatchObject({release_date:'2026-11-17',official_context_window:1050000,context_window:500000,provider_pricing:{bands:[{rates:{input:3}}]}});
 expect(providerModelMetadata(routerModel,router,fields).api_pricing?.provider_multiplier).toBeUndefined();
 expect(estimateProviderApiCost(official,fields,model,at,usage(272000))?.amount).toBeCloseTo(0.554);
 expect(estimateProviderApiCost(official,fields,model,at,usage(272001))?.amount).toBeCloseTo(1.103004);
 expect(estimateProviderApiCost(gateway,fields,model,at,usage(272001))?.amount).toBeCloseTo(1.103004*1.2);
 expect(estimateProviderApiCost(router,fields,routerModel,at,usage(272001))?.amount).toBeCloseTo(0.825003);
 const routerFields={baseUrl:router,providerRateMultiplier:'2'};
 saveModelRates(routerFields,undefined,now);
 expect(estimateProviderApiCost(router,routerFields,routerModel,at,usage(272001))?.amount).toBeCloseTo(0.825003);
 expect(providerModelMetadata(routerModel,router,routerFields).api_pricing?.provider_multiplier).toBeUndefined();
 expect(estimateProviderApiCost('https://openrouter.ai.example/api/v1',fields,routerModel,at,usage(272001))?.amount).toBeCloseTo(1.103004*1.5);
 expect(providerModelMetadata('grok-4.7',gateway)).toMatchObject({release_date:'2026-09-21',official_context_window:500000});
 expect(estimateProviderApiCost('https://api.x.ai/v1',undefined,'grok-4.7',at,usage(199999))?.amount).toBeCloseTo(0.405998);
 expect(estimateProviderApiCost(gateway,undefined,'grok-4.7',at,usage(200000))?.amount).toBeCloseTo(0.812);
 expect(estimateProviderApiCost(gateway,undefined,'grok-4.7-build-fast',at,usage(200000))).toBeNull();
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({data:[
  {id:model},
  {id:'custom',context_length:120000,architecture:{input_modalities:['text']}},
  {id:'unknown',context_window:-10,input_modalities:['INVALID']},
 ]})));
 const models=await probeProviderModels(gateway,'fixture-key');
 expect(models).toMatchObject([
  {model,context_window:1050000,input_modalities:['text','image']},
  {model:'custom',context_window:120000,input_modalities:['text']},
  {model:'unknown',context_window:undefined,input_modalities:undefined},
 ]);
});

it('captures Sub2API group pricing and versions it on group change',async()=>{
 const baseUrl='https://xindu.xyz/v1',at=epoch('2027-01-02T00:00:00Z');
 const provider:StoredProvider={id:'gateway',name:'Gateway',kind:'responses',enabled:true,fields:{baseUrl,models:[model]}};
 const save=(fields:StoredProvider['fields'])=>updateAgentManagement('codex',()=>({defaults:{},providers:[{...provider,fields}]}));
 const current=()=>readAgentManagement('codex').providers[0].fields;
 save(provider.fields);
 const urls:string[]=[];
 const billing=(rate:number,groupName:string,groupDescription?:string)=>Response.json({
  billing_scope:'token',group_rate_multiplier:rate,resolved_rate_multiplier:rate,effective_rate_multiplier:rate,
  group_name:groupName,...(groupDescription?{group_description:groupDescription}:{}),peak_rate_enabled:false,
 });
 await refreshStoredProviderBilling('codex',()=> 'fixture-key',{
  fetch:(async url=>{urls.push(String(url));return billing(0.04,'63A专属限时特惠','并发限制5 RPM60 圣诞限时福利');}) as typeof fetch,now:at,
 });
 expect(urls).toEqual(['https://xindu.xyz/v1/sub2api/billing?include=group']);
 expect(providerBillingSnapshot(current())).toMatchObject({groupRate:0.04,groupName:'63A专属限时特惠',groupDescription:'并发限制5 RPM60 圣诞限时福利',resolvedRate:0.04,effectiveRate:0.04,peakEnabled:false});
 expect(providerRateFields(baseUrl,current())[0]).toMatchObject({label:'Provider 自动倍率',readOnly:true});
 await refreshStoredProviderBilling('codex',()=> 'fixture-key',{
  fetch:(async()=>billing(0.1,'DeepSeek福利（全天峰价）')) as typeof fetch,now:at+1000,
 });
 const changed=current();
 expect(changed.providerRateMultiplier).toBe('0.1');
 expect(providerMultiplier(changed,model,at)?.billing).toMatchObject({groupName:'63A专属限时特惠',groupRate:0.04});
 expect(providerMultiplier(changed,model,at)?.rate).toBe(0.04);
 expect(providerMultiplier(changed,model,at+1000)?.billing).toMatchObject({groupName:'DeepSeek福利（全天峰价）',groupRate:0.1});
 expect(providerMultiplier(changed,model,at+1000)?.rate).toBe(0.1);
 const before=estimateProviderApiCost(baseUrl,changed,model,new Date(at).toISOString(),tokens)?.amount;
 const after=estimateProviderApiCost(baseUrl,changed,model,new Date(at+1000).toISOString(),tokens)?.amount;
 expect(after).toBeCloseTo((before??0)*2.5);
 expect(providerModelMetadata(model,baseUrl,changed).provider_billing).toMatchObject({groupName:'DeepSeek福利（全天峰价）',groupRate:0.1});
});

it('prices third-party Sub2API DeepSeek models at list price instead of the official peak schedule',()=>{
 const offPeak='2026-11-23T12:00:00Z',fields={providerRateMultiplier:'0.1'};
 expect(estimateProviderApiCost('https://api.deepseek.com',fields,model,offPeak,tokens)?.amount).toBeCloseTo(0.91);
 expect(estimateProviderApiCost('https://xindu.xyz/v1',fields,model,offPeak,tokens)?.amount).toBeCloseTo(0.182);
 const metadata=providerModelMetadata('deepseek-v4.1-flash','https://xindu.xyz/v1',fields);
 expect(metadata.api_pricing).toMatchObject({currency:'CNY',bands:[{rates:{input:2,cached:0.04,output:8}}],provider_multiplier:0.1});
 expect(metadata.api_pricing).not.toHaveProperty('off_peak');
 expect(metadata.api_pricing).not.toHaveProperty('peak');
});
