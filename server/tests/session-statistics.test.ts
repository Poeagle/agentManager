import {providerUsageEvent, subscribe} from '../src/services/event-store.js';
import { createHash } from 'node:crypto';
import {createClaudeProvider} from '../src/services/agents/claude/providers.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { closeDb, getDb, initDb } from '../src/db/index.js';
import { agentContext, getAgent } from '../src/services/agents/index.js';
import { nativeItemId } from '../src/services/agents/session-fact-values.js';
import { repairSessionPrices, beginSessionAction, collectSessionStatisticsInventory, readChangedSessionStatistics, readSessionCacheDrops, readSessionMetadata, readSessionMetadataDetails,
  readSessionCacheMissCost, readSessionListUsage, readSessionProgress, readSessionUsageIntervals, stopSessionStatistics, updateSessionFacts, type SessionUsagePageQuery } from '../src/services/session-statistics.js';
import type { AgentStatisticsInterval } from '../src/services/agents/types.js';
import { createTestDatabase } from './helpers/database.js';
import { updateAgentManagement } from '../src/services/agents/management-store.js';
import {initModelPricing,pricingSources,refreshModelPricing} from '../src/services/agents/model-pricing.js';
import {saveModelRates} from '../src/services/agents/provider-pricing.js';
import type {StoredProvider} from '../src/services/agents/management-store.js';

const base = Date.parse('2026-11-20T09:00:00Z');
const stamp = (seconds: number) => new Date(base + seconds * 1000).toISOString();
const row = (seconds: number, type: string, payload: unknown) => JSON.stringify({timestamp:stamp(seconds), type, payload}) + '\n';
const event = (time: number, type: string, properties: object = {}) => row(time, 'event_msg', {type, ...properties});
const user = (time: number, id: string) => row(time, 'response_item',
  {type:'message', role:'user', id, content:[{type:'input_text', text:'private input body'}]});
const answer = (time: number, id: string, phase: string) => row(time, 'response_item',
  {type:'message', role:'assistant', id, phase, content:[{type:'output_text', text:'private output body'}]});
const tool = (time: number, id: string) => row(time, 'response_item',
  {type:'function_call', call_id:id, arguments:'private arguments'});
const tokens = (input: number, cache: number, output = 20) =>
  ({input_tokens:input, cached_input_tokens:cache, output_tokens:output, reasoning_output_tokens:5, total_tokens:input+output});
const receipt = (time: number, id: string, turn: string, usage: ReturnType<typeof tokens>) =>
  row(time, 'token_usage_record', {thread_id:'codex-session', turn_id:turn, response_id:id, usage});
const legacy = (time: number, total: number, last: ReturnType<typeof tokens>) =>
  event(time, 'token_count', {info:{total_token_usage:{total_tokens:total}, last_token_usage:last}});
const codex = agentContext({id:'tab', agent_id:'codex', native_session_id:'codex-session', project_path:'/project'});
const claude = agentContext({id:'claude-tab', agent_id:'claude', native_session_id:'claude-session', project_path:'/project'});
function expectUsageSum(total:AgentStatisticsInterval, slices:AgentStatisticsInterval[]) {
  for (const key of ['requests','tool_calls','tool_rounds'] as const)
    expect(slices.reduce((sum,usage)=>sum+usage[key],0)).toEqual(total[key]);
  for (const [field,value] of Object.entries(total.tokens??{}))
    expect(slices.reduce((sum,usage)=>sum+(usage.tokens?.[field]??0),0)).toEqual(value);
  if (total.cost?.amount!=null) expect(slices.reduce((sum,usage)=>sum+(usage.cost?.amount??0),0)).toBeCloseTo(total.cost.amount,10);
  for (const [field,value] of Object.entries(total.cost?.breakdown??{})) {
    if (value!=null) expect(slices.reduce((sum,usage)=>sum+(usage.cost?.breakdown?.[field as keyof NonNullable<typeof total.cost.breakdown>]??0),0)).toBeCloseTo(value,10);
  }
}
let fixture:ReturnType<typeof createTestDatabase>, file:string;
beforeEach(async()=>{
  fixture=createTestDatabase();
  await mkdir(join(fixture.dir,'logs'));
  file=join(fixture.dir,'logs','rollout.jsonl');
});
afterEach(async()=>{await stopSessionStatistics();vi.restoreAllMocks();vi.unstubAllEnvs();fixture.cleanup();});

describe('persisted session statistics',()=>{
  it('stops an in-flight price worker and recovers from a failed price snapshot on the next run', async () => {
    initModelPricing();
    const db=getDb();
    const controller=new AbortController();
    const pending=repairSessionPrices(controller.signal);
    controller.abort();
    expect(await pending).toBe(0);
    db.prepare('INSERT INTO agent_model_pricing VALUES(?,?,?,?)').run('openai',1,1,'invalid');
    await expect(repairSessionPrices(new AbortController().signal)).rejects.toMatchObject({name:'SyntaxError'});
    db.exec("DELETE FROM agent_model_pricing WHERE catalog='openai'");
    expect(await repairSessionPrices(new AbortController().signal)).toBe(0);
  });

  it.each([0,2])('repairs only ledger-confirmed missing API prices after rollout deletion with %i shards', async count => {
    initModelPricing();
    const model = 'deepseek-v4.1-flash-1214-uncensored';
    const environment = 'provider:ds';
    updateAgentManagement('codex', () => ({defaults:{}, providers:[{id:'ds', name:'DS', kind:'responses',
      enabled:true, fields:{baseUrl:'https://gateway.example/v1', models:[model]}}]}));
    const api = agentContext({...codex.session, agent_environment_id:environment});
    const usage = tokens(10000,9000,40);
    const ids = ['match','wrong-thread','wrong-tokens','wrong-provider','priced','absent'];
    await writeFile(file, row(0,'session_meta',{id:'codex-session',model_provider:'ds'}) +
      event(1,'task_started',{turn_id:'turn'}) + row(2,'turn_context',{turn_id:'turn',model}) +
      ids.map((id,i)=>receipt(i+3,id,'turn',usage)).join(''));
    await updateSessionFacts(api,file);
    await unlink(file);
    const db = getDb();
    const amount = () => (db.prepare("SELECT amount FROM statistics_receipts WHERE request_id='match'").get() as {amount:number}).amount;
    const expected = amount();
    expect(expected).toBeGreaterThan(0);
    db.exec(`UPDATE session_statistics_requests SET fact=json_remove(json_set(fact,'$.cost.amount',NULL,
      '$.cost.complete',json('false')),'$.cost.breakdown','$.cache_input_pricing') WHERE request_id!='priced'`);
    const insert = db.prepare(`INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,provider,tokens,at)
      VALUES(?,?,'2026-11-20','/project',?,?,?,?)`);
    ids.slice(0,-1).forEach((id,i)=>insert.run(environment,
      createHash('sha256').update(JSON.stringify(['request',id])).digest('hex'),model,id==='wrong-provider'?'other':'ds',
      JSON.stringify({...usage, reasoning_output_tokens:id==='wrong-tokens'?6:5,
        _session:id==='wrong-thread'?'other':'codex-session'}),stamp(i+3)));
    if(count)(await import('../src/db/statistics-database.js')).splitStatistics(db,count);
    expect(amount()).toBeNull();
    expect(await repairSessionPrices(AbortSignal.abort())).toBe(0);
    expect(await repairSessionPrices(new AbortController().signal)).toBe(1);
    expect(amount()).toBe(expected);
    expect(await repairSessionPrices(new AbortController().signal)).toBe(0);
    expect(db.prepare('SELECT sum(priced) priced,sum(requests) requests,sum(amount) amount FROM statistics_daily').get())
      .toEqual({priced:2, requests:6, amount:expected*2});
  });

  it('reprices legacy Sub2API gateway DeepSeek receipts from official peak/off-peak rates to the gateway list price', async () => {
    initModelPricing();
    const model = 'deepseek-v4.1-flash';
    const environment = 'provider:xindu';
    const fields: StoredProvider['fields'] = {baseUrl:'https://xindu.xyz/v1', models:[model], providerRateMultiplier:'0.1'};
    saveModelRates(fields, undefined, base - 1000);
    updateAgentManagement('codex', () => ({defaults:{}, providers:[{id:'xindu', name:'xd', kind:'responses',
      enabled:true, fields}]}));
    const api = agentContext({...codex.session, agent_environment_id:environment});
    const usage = tokens(10000,9000,40);
    await writeFile(file, row(0,'session_meta',{id:'codex-session',model_provider:'xindu'}) +
      event(1,'task_started',{turn_id:'turn'}) + row(2,'turn_context',{turn_id:'turn',model}) +
      receipt(3,'gateway','turn',usage));
    await updateSessionFacts(api,file);
    await unlink(file);
    const db = getDb();
    const read = () => JSON.parse((db.prepare("SELECT fact FROM session_statistics_requests WHERE request_id='gateway'").get() as {fact:string}).fact);
    const fixed = read();
    expect(fixed.cost).toMatchObject({unit:'CNY',basis:'api'});
    expect(fixed.cost.amount).toBeCloseTo((1000*2+9000*0.04+40*8)/1e6*0.1,12);
    db.prepare(`INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,provider,tokens,at)
      VALUES(?,?,'2026-11-20','/project',?,?,?,?)`).run(environment,
      createHash('sha256').update(JSON.stringify(['request','gateway'])).digest('hex'), model, 'xindu',
      JSON.stringify({...usage, _session:'codex-session'}), stamp(3));
    // Simulate the earlier gateway estimate that used DeepSeek's official off-peak tariff.
    const legacy = {...fixed, tariff:{...fixed.tariff, rates:{input:1,cached:0.02,output:4}},
      cost:{...fixed.cost, amount:(1000*1+9000*0.02+40*4)/1e6*0.1}};
    db.prepare("UPDATE session_statistics_requests SET fact=? WHERE request_id='gateway'").run(JSON.stringify(legacy));
    expect(await repairSessionPrices(new AbortController().signal)).toBe(1);
    const repaired = read();
    expect(repaired.cost).toMatchObject({unit:'CNY',basis:'api'});
    expect(repaired.cost.amount).toBeCloseTo(fixed.cost.amount,12);
    expect(repaired.tariff.rates).toMatchObject({input:2,cached:0.04,output:8});
    expect(await repairSessionPrices(new AbortController().signal)).toBe(0);
  });

  it('checks idle files by metadata, backs off and resumes without replaying either adapter',async()=>{
    await writeFile(file,'{}\n');
    for(const context of [claude,codex]){
      const codec=getAgent(context.session.agent_id!).statistics.facts!;
      vi.spyOn(codec,'discover').mockImplementation(async function*(){yield {context,path:file};});
    }
    const sweep=()=>collectSessionStatisticsInventory(new AbortController().signal);
    await sweep();
    const idle=await sweep();
    for(const agent of ['claude','codex'])expect(idle[agent]).toMatchObject({checked:1,changed:0,bytes:0});
    expect(await sweep()).toEqual({});
    await appendFile(file,'{}\n');
    const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+3600_000);
    try{
      const resumed=await sweep();
      for(const agent of ['claude','codex'])expect(resumed[agent]).toMatchObject({checked:1,changed:1,bytes:3});
    }finally{clock.mockRestore();}
  });
  it('includes saved requests across days in the session list usage', async () => {
    const first=tokens(1000,800), second=tokens(2000,1500);
    await writeFile(file,
      row(0,'session_meta',{id:'codex-session'})+
      event(1,'task_started',{turn_id:'first'})+row(2,'turn_context',{turn_id:'first',model:'gpt-6.1-sol'})+
      user(3,'first')+answer(4,'first-answer','final_answer')+receipt(5,'r1','first',first)+event(6,'task_complete',{turn_id:'first'})+
      event(86400,'task_started',{turn_id:'second'})+row(86401,'turn_context',{turn_id:'second',model:'gpt-6.1-sol'})+
      user(86402,'second')+answer(86403,'second-answer','final_answer')+
      receipt(86404,'r2','second',second)+event(86405,'task_complete',{turn_id:'second'}));
    await updateSessionFacts(codex,file);
    expect(readSessionListUsage([codex.session]).get('tab')).toMatchObject({
      requests:2,tokens:{total_tokens:first.total_tokens+second.total_tokens,input_tokens:3000,cached_input_tokens:2300},
    });
  });

  it('projects official API costs onto live Items, Progress and Finals, and persists them',async()=>{
    updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'ds',name:'DS',kind:'responses',enabled:true,fields:{baseUrl:'https://api.deepseek.com/v1',models:['deepseek-flash']}}]}));
    const api=agentContext({...codex.session,agent_environment_id:'provider:ds'});
    const usage=tokens(1_000_000,500_000,100_000);
    const expected={unit:'CNY',amount:1.82,tariffs:[{model:'deepseek-flash',rates:{input:2,cached:0.04,output:8},multiplier:1,tokens:{input:500000,cache:500000,output:100000}}],breakdown:{input:1,cache:0.02,output:0.8,reasoning:0.00004}};
    await writeFile(file,row(0,'session_meta',{id:'codex-session',model_provider:'ds'})+
      event(1,'task_started',{turn_id:'a'})+row(2,'turn_context',{turn_id:'a',model:'deepseek-flash'})+
      user(3,'input')+answer(4,'progress','commentary')+receipt(5,'r1','a',usage)+legacy(6,usage.total_tokens,usage));
    await updateSessionFacts(api,file);
    const surcharge=readSessionCacheMissCost(api,1_000_000,500_000);
    expect(surcharge?.unit).toBe('CNY');
    expect(surcharge?.amount).toBeCloseTo(0.98,10);
    expect(readSessionCacheMissCost(api,1_000_000,400_000)).toBeNull();
    expect(readSessionCacheMissCost(codex,1_000_000,500_000)).toBeNull();
    expect(readSessionProgress(api)?.segment?.cost).toMatchObject(expected);
    expect(readChangedSessionStatistics(api,0)[0].interval?.cost).toMatchObject(expected);
    await appendFile(file,answer(7,'final','final_answer')+receipt(8,'r2','a',usage)+event(9,'task_complete',{turn_id:'a'}));
    await updateSessionFacts(api,file);
    const saved=readSessionUsageIntervals(api);
    expect(saved?.rows[0].usage?.cost).toMatchObject({unit:'CNY',amount:3.64,tariffs:[{tokens:{cache:1000000,output:200000}}],breakdown:{input:2,cache:0.04,output:1.6}});
    closeDb();await initDb();
    expect(readSessionUsageIntervals(api)).toEqual(saved);
  });
  it.each([
    {model:'deepseek-v4.1-flash-1214-uncensored',url:'https://gateway.example/v1',unit:'CNY',costs:[0.00616,0.0142,0.01836,0.06712]},
    {model:'deepseek-flash',url:'https://api.deepseek.com/v1',unit:'CNY',costs:[0.00616,0.0142,0.01836,0.06712]},
    {model:'grok-4.7',url:'https://gateway.example/v1',unit:'USD',costs:[0.0084,0.0174,0.0222,0.0804]},
  ])('reconciles $model receipts across adjacent Progress groups, duplicate delivery and Final after reopening',async({model,url,unit,costs})=>{
    const fields:StoredProvider['fields']={baseUrl:url,models:[model]};
    if(unit==='USD'){
      initModelPricing();
      await refreshModelPricing(async url=>String(url)===pricingSources.xai?new Response('### Text API Pricing\n| grok-4.7 (< 200k prompt tokens) | 500k | $2 | $0.50 | $6 |\n| grok-4.7 (≥ 200k prompt tokens) | 500k | $4 | $1 | $12 |'):new Response(null,{status:404}),undefined,base);
      fields.modelRateMultipliers=[`${model}=1.2`];
      saveModelRates(fields,undefined,base);
    }
    updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'priced',name:'Priced',kind:'responses',enabled:true,fields}]}));
    const api=agentContext({...codex.session,agent_environment_id:'provider:priced'});
    const r1=receipt(5,'first','turn',tokens(5000,4000,500));
    const r2=receipt(9,'crossing','turn',tokens(8000,5000,1000));
    const r3=receipt(12,'second','turn',tokens(10000,9000,2000));
    const r4=receipt(15,'final','turn',tokens(12000,10000,3000));
    await writeFile(file,row(0,'session_meta',{id:'codex-session',model_provider:'priced'})+
      event(1,'task_started',{turn_id:'turn'})+row(2,'turn_context',{turn_id:'turn',model})+
      user(3,'input')+answer(4,'first','commentary')+r1+answer(6,'crossing','commentary')+tool(7,'old-tool')+user(8,'steer'));
    await updateSessionFacts(api,file);
    await appendFile(file,r2+r2+answer(10,'second','commentary')+tool(11,'new-tool')+r3+r3);
    await updateSessionFacts(api,file);
    const [first,crossing,second]=readChangedSessionStatistics(api,0);
    expect(first.interval).toMatchObject({requests:1,tool_calls:0,tokens:{total_tokens:5500}});
    expect(first.interval?.cost?.amount).toBeCloseTo(costs[0],10);
    expect(crossing.interval).toMatchObject({requests:1,tool_calls:1,tokens:{total_tokens:9000}});
    expect(second.interval).toMatchObject({requests:1,tool_calls:1,tokens:{total_tokens:12000}});
    expect(crossing.interval?.cost?.amount).toBeCloseTo(costs[1],10);
    expect(second.interval?.cost?.amount).toBeCloseTo(costs[2],10);
    expect(crossing.segment?.id).not.toBe(second.segment?.id);
    expectUsageSum({...crossing.segment!,shared_messages:1},[first.interval!,crossing.interval!]);
    expectUsageSum({...second.segment!,shared_messages:1},[second.interval!]);
    expect(readSessionProgress(api)?.segment).toEqual(second.segment);

    await appendFile(file,answer(14,'final','final_answer')+r4+r4+event(16,'task_complete',{turn_id:'turn'}));
    await updateSessionFacts(api,file);
    const final=readSessionUsageIntervals(api)!.rows[0];
    expect(final.usage).toMatchObject({requests:4,tool_calls:2,tool_rounds:2,tokens:{total_tokens:41500},cost:{unit,complete:true}});
    expect(final.usage?.cost?.amount).toBeCloseTo(costs[3],10);
    const children=readSessionUsageIntervals(api,{parent:final.id})!.rows;
    expectUsageSum(final.usage!,children.map(row=>row.usage!));
    const progress=children.filter(row=>row.kind==='progress');
    expect(progress).toHaveLength(2);
    for(const group of progress)expectUsageSum(group.usage!,readSessionUsageIntervals(api,{parent:group.id})!.rows.map(row=>row.usage!));
    closeDb();await initDb();
    expect(readSessionUsageIntervals(api,{parent:final.id})!.rows).toEqual(children);
  });
  it('shows pending usage only while an active Codex request has unaccounted work',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'input'));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)).toMatchObject({status:'complete',reasons:[]});

    await appendFile(file,answer(2,'update','commentary')+tool(3,'one')+tool(4,'two'));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)).toMatchObject({status:'pending',reasons:[]});

    await appendFile(file,receipt(5,'received','turn',tokens(5000,4200)));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)).toMatchObject({status:'complete',reasons:[],totals:{requests:1,tool_calls:2,tokens:{total_tokens:5020}}});
    expect(readSessionProgress(codex)?.segment?.end_reason).toBeNull();
    const {generation,revision}=readSessionMetadata(codex)!;
    getDb().prepare("UPDATE session_statistics_sources SET summary=json_set(summary,'$.status','pending')").run();
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)).toMatchObject({generation,revision,status:'complete',reasons:[],totals:{requests:1,tool_calls:2}});
  });
  it('reconciles primary receipts, tool rounds, completed intervals, and cache changes across restart',async()=>{
    const first=tokens(10_000,9_000), second=tokens(11_000,0), third=tokens(12_000,10_000);
    await writeFile(file,
      row(0,'session_meta',{id:'codex-session', creator_account_id:'private account'})+
      event(1,'task_started',{turn_id:'a'})+row(2,'turn_context',{turn_id:'a',model:'gpt-6.1-sol',service_tier:'default'})+
      user(3,'first')+answer(4,'progress','commentary')+tool(5,'tool-a')+tool(5,'tool-b')+tool(5,'tool-a')+
      receipt(6,'r1','a',first)+legacy(7,first.total_tokens,first)+
      answer(8,'final-a','final_answer')+receipt(9,'r2','a',third)+legacy(9,first.total_tokens+third.total_tokens,third)+
      event(10,'task_complete',{turn_id:'a'}));
    await updateSessionFacts(codex,file);
    const [progress,final]=readChangedSessionStatistics(codex,0);
    expect(progress.interval).toMatchObject({requests:1,tool_calls:2,tool_rounds:1,complete:true,tokens:{total_tokens:first.total_tokens}});
    expect(final).toMatchObject({conclusion:{requests:2,tool_calls:2,tool_rounds:1,complete:true},interval:{requests:1,tool_calls:0}});
    const before=readSessionMetadata(codex)!;
    closeDb();await initDb();
    expect(readSessionMetadata(codex)).toEqual(before);
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)).toEqual(before);
    await appendFile(file,
      row(900,'compacted',{message:'x'.repeat(800_000)})+
      event(930,'task_started',{turn_id:'b'})+row(931,'turn_context',{turn_id:'b',model:'gpt-6.1-terra',service_tier:'priority'})+
      user(932,'second')+answer(933,'final-b','final_answer')+
      receipt(934,'r3','b',second)+legacy(935,first.total_tokens+third.total_tokens,third)+
      receipt(934,'r3','b',second)+event(936,'task_complete',{turn_id:'b'}));
    await updateSessionFacts(codex,file);
    const details=readSessionMetadataDetails(codex,true)!;
    expect(details.summary).toMatchObject({status:'complete',totals:{
      requests:3,tool_calls:2,tool_rounds:1,tokens:{total_tokens:first.total_tokens+second.total_tokens+third.total_tokens},
    },user_inputs:2,completed_turns:2,cache_drop_count:1});
    expect(details.models).toMatchObject([{model:'gpt-6.1-sol',speed:'default',requests:2},{model:'gpt-6.1-terra',speed:'priority',requests:1}]);
    expect(details.cache_drops[0]).toMatchObject({at:stamp(934),elapsed_ms:929000,interval_kind:'input',
      factors:['model','speed','compact','input_gap'],previous:{request_id:'r2',input_id:nativeItemId('user','first')},current:{request_id:'r3'},confirmed_cause:null});
    expect(readChangedSessionStatistics(codex,before.revision).at(-1)?.conclusion).toMatchObject({requests:1,tokens:{total_tokens:second.total_tokens}});
    const finals=readSessionUsageIntervals(codex)!;
    expect(finals.rows.map(row=>row.usage?.requests)).toEqual([1,2]);
    const group=readSessionUsageIntervals(codex,{parent:finals.rows[1].id})!.rows;
    expect(group.map(row=>row.kind)).toEqual(['progress','item']);
    expect(group[0].usage).toMatchObject({requests:1,tool_calls:2});
    expect(group[1]).toMatchObject({phase:'final',at:stamp(8),usage:{requests:1,tool_calls:0,tokens:{total_tokens:third.total_tokens}}});
    expectUsageSum(finals.rows[1].usage!,group.map(child=>child.usage!));
    expect(readSessionUsageIntervals(codex,{parent:group[0].id})?.rows).toMatchObject([
      {kind:'item',at:stamp(4),usage:{requests:1,tokens:{total_tokens:first.total_tokens}}},
    ]);
    expect(JSON.stringify(details)).not.toContain('private');
  });

  it('compares cached input counts within one input even when the hit rate moves in the opposite direction',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'same-input')+
      answer(2,'progress','commentary')+tool(3,'first')+receipt(4,'before','turn',tokens(36_873,36_480))+
      tool(5,'growth')+receipt(7.516,'growth','turn',tokens(44_658,36_736)));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)?.cache_drop_count).toBe(0);

    const fewerHits=receipt(10,'fewer-hits','turn',tokens(40_000,36_040));
    await appendFile(file,tool(9,'next')+fewerHits+fewerHits);
    await updateSessionFacts(codex,file);
    const [drop]=readSessionMetadataDetails(codex,true)!.cache_drops;
    expect(drop).toMatchObject({at:stamp(10),elapsed_ms:2484,interval_kind:'request',
      previous:{request_id:'growth',cached_input_tokens:36_736},
      current:{request_id:'fewer-hits',cached_input_tokens:36_040,input_id:nativeItemId('user','same-input')}});
    expect(drop.current.hit_rate).toBeGreaterThan(drop.previous.hit_rate);
    expect(readSessionMetadata(codex)?.cache_drop_count).toBe(1);

    await appendFile(file,receipt(12,'reasoning-only','turn',tokens(41_000,36_039)));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)?.cache_drop_count).toBe(1);
    await appendFile(file,event(13,'task_complete',{turn_id:'turn'}));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadataDetails(codex,true)?.cache_drops).toMatchObject([
      {previous:{cached_input_tokens:36_040},current:{cached_input_tokens:36_039,request_id:'reasoning-only'}},
      {id:drop.id},
    ]);
  });

  it.each(['unlinked','ambiguous'])('compares a new turn with the previous request when its input baseline was %s',async boundary=>{
    const previous=tokens(230_594,230_400,49);
    const current=tokens(199_270,3_712,310);
    const inputs=boundary==='ambiguous'?user(0,'initial')+user(0,'superseding'):'';
    await writeFile(file,event(0,'task_started',{turn_id:'previous'})+
      inputs+answer(1,'previous-final','final_answer')+receipt(2,'previous','previous',previous)+
      event(3,'task_complete',{turn_id:'previous'})+
      event(4,'task_started',{turn_id:'current'})+user(5,'current-input')+
      answer(6,'current-final','final_answer')+receipt(7,'current','current',current)+
      event(8,'task_complete',{turn_id:'current'}));
    await updateSessionFacts(codex,file);

    const details=readSessionMetadataDetails(codex,true)!;
    expect(details.summary.cache_drop_count).toBe(1);
    expect(details.cache_drops).toMatchObject([{
      interval_kind:'input',
      previous:{request_id:'previous',input_id:boundary==='ambiguous'?nativeItemId('user','superseding'):null,cached_input_tokens:230_400},
      current:{request_id:'current',input_id:nativeItemId('user','current-input'),cached_input_tokens:3_712},
    }]);
  });

  it('reports the adjacent cache drop on an image input as soon as its first receipt arrives',async()=>{
    const turn='current', path='/fixture/upload.png';
    await writeFile(file,event(0,'task_started',{turn_id:'previous'})+user(1,'previous-input')+
      answer(2,'previous-progress','commentary')+receipt(3,'previous-first','previous',tokens(218_192,202_384))+
      answer(4,'previous-final','final_answer')+receipt(5,'previous-last','previous',tokens(260_952,244_900))+
      event(6,'task_complete',{turn_id:'previous'})+event(7,'task_started',{turn_id:turn})+
      row(8,'response_item',{type:'message',id:'rendered-input',role:'user',content:[
        {type:'input_text',text:'Check the screenshot'},
        {type:'input_text',text:`<image name=[Image #1] path="${path}">`},
        {type:'input_image',image_url:'data:image/png;base64,AA=='},
        {type:'input_text',text:'</image>'},
      ]})+event(8.1,'item_completed',{turn_id:turn,item:{type:'UserMessage',id:'terminal-input',content:[
        {type:'text',text:'Check the screenshot'},{type:'local_image',path},
      ]}})+answer(9,'current-progress','commentary')+tool(10,'current-tool'));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)).toMatchObject({user_inputs:2,cache_drop_count:0});
    await appendFile(file,receipt(11,'current-first',turn,tokens(253_826,10_937)));
    await updateSessionFacts(codex,file);
    const messageId=nativeItemId('assistant','current-progress');
    expect(readSessionCacheDrops(codex,[messageId])).toMatchObject([{
      message_id:messageId,at:stamp(11),interval_kind:'input',
      previous:{request_id:'previous-last',cached_input_tokens:244_900},
      current:{request_id:'current-first',cached_input_tokens:10_937},
    }]);
  });

  it.each(['account:fixture','provider:fixture'])('uses the active native turn for response echoes and tools in %s',async environment=>{
    const context=agentContext({...codex.session,agent_environment_id:environment});
    const progress=(at:number,id:string)=>event(at,'item_completed',{turn_id:'turn',item:{type:'AgentMessage',id,phase:'commentary',content:[{type:'Text',text:id}]}})+
      row(at,'response_item',{type:'message',role:'assistant',id,phase:'commentary',content:[{type:'output_text',text:id}],internal_chat_message_metadata_passthrough:{turn_id:'model-side-id'}});
    const call=row(3,'response_item',{type:'function_call',call_id:'command',internal_chat_message_metadata_passthrough:{turn_id:'other-model-side-id'}});
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'before')+progress(2,'first')+call+receipt(4,'first','turn',tokens(230_594,230_400))+
      user(5,'insert')+progress(6,'second')+receipt(7,'second','turn',tokens(199_270,3_712))+event(8,'task_complete',{turn_id:'turn'}));
    await updateSessionFacts(context,file);

    const [first,second]=readChangedSessionStatistics(context,0);
    expect(first).toMatchObject({turn_id:'turn',interval:{requests:1,tool_calls:1},segment:{end_at:stamp(5),end_reason:'input'}});
    expect(second).toMatchObject({turn_id:'turn',interval:{requests:1,tool_calls:0},segment:{start_at:stamp(5)}});
    expect(first.progress_id).not.toBe(second.progress_id);
    expect(readSessionMetadata(context)).toMatchObject({reasons:[],totals:{requests:2,tool_calls:1}});
  });

  it.each([['default',1],['ultrafast',3]] as const)('uses the same USD rates for %s Codex cache drops and request totals',async(speed,multiplier)=>{
    vi.spyOn(Date,'now').mockReturnValue(base);
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+
      row(1,'turn_context',{turn_id:'turn',model:'gpt-6.2-sol',service_tier:speed})+
      user(2,'input')+answer(3,'first','commentary')+receipt(4,'before','turn',tokens(101250,98560,145))+
      answer(5,'second','commentary')+receipt(6,'after','turn',tokens(102609,8064,579)));
    await updateSessionFacts(codex,file);
    const metadata=readSessionMetadataDetails(codex,true)!;
    const [drop]=metadata.cache_drops;
    expect(metadata.summary.totals?.cost?.amount).toBeCloseTo(0.2123724*multiplier,12);
    expect(drop.extra_cost?.unit).toBe('USD');
    expect(drop.extra_cost?.amount).toBeCloseTo(0.1746604*multiplier,12);
    getDb().prepare('UPDATE session_statistics_sources SET codec_version=609').run();
    getDb().prepare("UPDATE session_statistics_cache_drops SET fact=json_set(fact,'$.extra_cost.amount',4.36651)").run();
    await updateSessionFacts(codex,file);
    expect(readSessionMetadataDetails(codex,true)?.cache_drops[0]?.extra_cost?.amount).toBeCloseTo(0.1746604*multiplier,12);
  });

  it('subtracts reduced cache-read spend from the increased uncached-input cost and preserves signed savings',async()=>{
    updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'ds',name:'DS',kind:'responses',enabled:true,fields:{baseUrl:'https://api.deepseek.com/v1',models:['deepseek-flash']}}]}));
    const api=agentContext({...codex.session,agent_environment_id:'provider:ds'});
    await writeFile(file,row(0,'session_meta',{id:'codex-session',model_provider:'ds'})+
      event(1,'task_started',{turn_id:'turn'})+row(2,'turn_context',{turn_id:'turn',model:'deepseek-flash'})+
      user(3,'input')+answer(4,'first','commentary')+receipt(5,'first','turn',tokens(10000,9000,40))+
      answer(6,'second','commentary')+receipt(7,'second','turn',tokens(10000,0,2000))+
      answer(8,'third','commentary')+receipt(9,'third','turn',tokens(10000,9000,20))+
      answer(10,'fourth','commentary')+receipt(11,'fourth','turn',tokens(6000,5500,100)));
    await updateSessionFacts(api,file);
    const drops=readSessionMetadataDetails(api,true)!.cache_drops;
    expect(drops).toHaveLength(2);
    const extra=drops.find(drop=>drop.current.request_id==='second')!.extra_cost;
    expect(extra?.unit).toBe('CNY');
    expect(extra?.amount).toBeCloseTo(9000*(2-0.04)/1e6,12);
    expect(drops.find(drop=>drop.current.request_id==='fourth')?.extra_cost?.amount).toBeCloseTo((-500*2-3500*0.04)/1e6,12);
  });

  it('applies the DeepSeek gateway reference to Claude receipts while preserving the model ID',async()=>{
    initModelPricing();
    const model='deepseek-v4.1-flash-1017-uncensored';
    createClaudeProvider({id:'gateway',apiKey:'fixture-key',fields:{baseUrl:'https://gateway.example/v1',models:[model]}});
    const context=agentContext({...claude.session,agent_environment_id:'claude-provider:gateway'});
    await writeFile(file,JSON.stringify({timestamp:stamp(1),type:'assistant',message:{
      id:'gateway-reply',role:'assistant',model,stop_reason:'end_turn',content:[{type:'text',text:'Answer'}],
      usage:{input_tokens:500000,cache_read_input_tokens:500000,cache_creation_input_tokens:0,output_tokens:100000},
    }})+'\n');
    await updateSessionFacts(context,file);
    expect(readSessionMetadata(context)?.latest).toMatchObject({dimensions:{model},cost:{unit:'CNY',amount:1.82,complete:true}});
  });

  it.each([[22737,0,0.0541672],[0,22737,0.0882727]])('includes Claude cache writes at both TTLs',async(short,long,expected)=>{
    initModelPricing();
    const table='| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |\n'+
      '| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok | $10 / MTok |';
    await refreshModelPricing(async url=>String(url)===pricingSources.claude?new Response(table):new Response(null,{status:404}),undefined,base);
    createClaudeProvider({id:'official-fixture',apiKey:'fixture-key',fields:{baseUrl:'https://api.anthropic.com',models:['claude-sonnet-5-5']}});
    const context=agentContext({...claude.session,agent_environment_id:'claude-provider:official-fixture'});
    const entry=(time:number,type:string,fields:object)=>JSON.stringify({timestamp:stamp(time),type,...fields})+'\n';
    const human=(time:number,id:string)=>entry(time,'user',{uuid:id,message:{role:'user',content:'Question'}});
    const reply=(time:number,id:string,cached:number,write5:number,write60:number,output:number)=>entry(time,'assistant',{
      message:{id,role:'assistant',model:'claude-sonnet-5-5',stop_reason:'end_turn',content:[{type:'text',text:'Answer'}],usage:{
        input_tokens:4,cache_read_input_tokens:cached,cache_creation_input_tokens:write5+write60,output_tokens:output,
        cache_creation:{ephemeral_5m_input_tokens:write5,ephemeral_1h_input_tokens:write60},
      }},
    });
    await writeFile(file,human(1,'first')+reply(2,'before',21953,192,0,577));
    await updateSessionFacts(context,file);
    const saved=getDb().prepare(`SELECT fact FROM session_statistics_requests WHERE request_id='before'`).get() as {fact:string};
    const other=agentContext({...claude.session,agent_environment_id:null});
    await updateSessionFacts(other,file);
    expect(getDb().prepare(`SELECT COUNT(*) n FROM session_statistics_requests WHERE request_id='before'`).get()).toEqual({n:1});
    expect(JSON.parse(saved.fact).pricing).toMatchObject({version:expect.stringContaining('claude@'),multiplier:1});
    const original=JSON.parse(saved.fact);
    const price=original.cost.amount;
    original.cost=null;
    original.pricing.reason='rate_unavailable';
    getDb().prepare(`UPDATE session_statistics_requests SET fact=? WHERE request_id='before'`).run(JSON.stringify(original));
    const notifications: unknown[] = [];
    const unsubscribe = subscribe(event => {
      if (event.type === providerUsageEvent) notifications.push(JSON.parse(event.data!));
    });
    try {
      expect(await repairSessionPrices(new AbortController().signal)).toBe(1);
      expect(await repairSessionPrices(new AbortController().signal)).toBe(0);
      expect(notifications).toEqual([{agent:'claude',environment:'claude-provider:official-fixture'}]);
    } finally {unsubscribe();}
    expect(getDb().prepare(`SELECT json_extract(fact,'$.cost.amount') amount FROM session_statistics_requests WHERE request_id='before'`).get()).toEqual({amount:price});
    const surcharge=readSessionCacheMissCost(context,4+21953+192,21953);
    expect(surcharge?.unit).toBe('USD');
    expect(surcharge?.amount).toBeCloseTo(21953*(2-0.10)/1e6,12);
    await appendFile(file,human(3,'second')+reply(4,'after',0,short,long,471));
    await updateSessionFacts(context,file);
    const [drop]=readSessionMetadataDetails(context,true)!.cache_drops;
    expect(drop.extra_cost?.unit).toBe('USD');
    expect(drop.extra_cost?.amount).toBeCloseTo(expected,12);
  });

  it('compares hits even when new input exceeds the entire preceding input',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'same-input')+
      answer(2,'progress','commentary')+receipt(3,'before','turn',tokens(40_000,39_000))+
      tool(4,'adds-input')+receipt(5,'more-input','turn',tokens(140_000,39_000)));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)?.cache_drop_count).toBe(0);

    await appendFile(file,tool(6,'adds-more-input')+receipt(7,'fewer-hits','turn',tokens(300_000,38_999)));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadataDetails(codex,true)?.cache_drops).toMatchObject([
      {factors:['input_size'],previous:{request_id:'more-input',cached_input_tokens:39_000},
        current:{request_id:'fewer-hits',cached_input_tokens:38_999}},
    ]);
  });

  it('skips a linked context-rewrite receipt even when it arrives on the same input before the compaction event',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'same-input')+
      answer(2,'progress','commentary')+receipt(3,'normal','turn',tokens(40_000,39_000))+
      receipt(4,'rewrite','turn',tokens(40_000,0)));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)?.cache_drop_count).toBe(0);
    closeDb();await initDb();
    await appendFile(file,row(5,'compacted',{compaction_response_id:'rewrite'})+
      receipt(6,'post-compact','turn',tokens(28_000,27_000)));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadataDetails(codex,true)?.cache_drops).toMatchObject([
      {compaction_at:stamp(5),factors:['compact'],previous:{request_id:'normal'},current:{request_id:'post-compact'}},
    ]);
    expect(readSessionMetadata(codex)).toMatchObject({cache_drop_count:1,totals:{requests:3}});
  });

  it('counts a provider rewrite receipt once without settling a Final or publishing a second cache drop',async()=>{
    const wrapper='Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:';
    const turn='turn';
    const rewriteItem=row(56,'response_item',{type:'message',role:'assistant',id:'rewrite-item',phase:'final_answer',
      content:[{type:'output_text',text:'Internal summary'}],internal_chat_message_metadata_passthrough:{content_item_kinds:['unknown']}});
    await writeFile(file,event(0,'task_started',{turn_id:turn})+user(1,'input')+
      answer(2,'progress','commentary')+receipt(3,'before',turn,tokens(346988,346752,1333))+
      rewriteItem+receipt(59.166,'rewrite',turn,tokens(345318,3968,1971))+legacy(59.167,0,tokens(345318,3968,1971)));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)?.cache_drop_count).toBe(0);
    closeDb();await initDb();
    await appendFile(file,row(59.170,'compacted',{compaction_response_id:'rewrite',message:wrapper+'\nInternal summary'})+
      answer(67,'post-progress','commentary')+receipt(67.667,'after',turn,tokens(29384,15744,329)));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)).toMatchObject({cache_drop_count:1,completed_turns:0,totals:{requests:3}});
    expect(readSessionMetadataDetails(codex,true)?.cache_drops).toMatchObject([
      {compaction_at:stamp(59.170),previous:{request_id:'before',cached_input_tokens:346752},
        current:{request_id:'after',cached_input_tokens:15744}},
    ]);
    expect(readChangedSessionStatistics(codex,0)).not.toEqual(expect.arrayContaining([
      expect.objectContaining({message_id:nativeItemId('assistant','rewrite-item')}),
    ]));
    const realFinal = rewriteItem.replace('rewrite-item','actual-final').replace(stamp(56),stamp(68));
    await appendFile(file,realFinal+receipt(69,'final',turn,tokens(30000,16000))+event(70,'task_complete',{turn_id:turn}));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)).toMatchObject({cache_drop_count:1,completed_turns:1,totals:{requests:4}});
    expect(readChangedSessionStatistics(codex,0)).toEqual(expect.arrayContaining([
      expect.objectContaining({message_id:nativeItemId('assistant','actual-final'),conclusion:expect.anything()}),
    ]));
  });

  it('uses the adjacent native receipts at a compaction in the middle of one input',async()=>{
    const before=tokens(450_070,448_512),after=tokens(32_061,13_696);
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'one')+
      answer(2,'before','commentary')+receipt(3,'first','turn',tokens(400_000,390_000))+
      receipt(55.355,'before','turn',before)+row(55.363,'compacted',{compaction_response_id:'compact-one'})+
      receipt(60.309,'after','turn',after));
    await updateSessionFacts(codex,file);
    const [drop]=readSessionMetadataDetails(codex,true)!.cache_drops;
    expect(drop).toMatchObject({at:stamp(60.309),compaction_at:stamp(55.363),interval_kind:'request',elapsed_ms:4954,
      factors:['compact','input_size'],confirmed_cause:null,
      previous:{request_id:'before',input_tokens:450070,cached_input_tokens:448512},
      current:{request_id:'after',input_tokens:32061,cached_input_tokens:13696,input_id:nativeItemId('user','one')}});
    expect(drop.decrease_pp).toBeCloseTo(56.9352,3);
    expect(readSessionCacheDrops(codex,[],[stamp(55.363)])).toEqual([drop]);
    expect(readSessionProgress(codex)).toMatchObject({segment:{start_at:stamp(55.363),requests:1,tokens:{total_tokens:after.total_tokens}}});
    await appendFile(file,receipt(60.309,'after','turn',after)+receipt(62,'recovered','turn',tokens(34000,33000))+
      row(63,'compacted',{compaction_response_id:'compact-two'})+receipt(64,'high','turn',tokens(36000,35000)));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)?.cache_drop_count).toBe(1);
    expect(readSessionMetadataDetails(codex,true)?.cache_drops).toEqual([drop]);
  });

  it.each(['before','after'])('uses ordinary cache samples when a linked compaction receipt comes %s completion',async(order)=>{
    const before=tokens(336_415,335_616,548);
    const rewrite=tokens(336_983,0,1775);
    const after=tokens(32_483,13_696,602);
    await writeFile(file,event(0,'task_started',{turn_id:'previous'})+user(1,'first')+
      answer(2,'first-final','final_answer')+receipt(3,'before','previous',before)+
      event(4,'task_complete',{turn_id:'previous'})+event(1000,'task_started',{turn_id:'manual'}));
    await updateSessionFacts(codex,file);

    const rewriteReceipt=receipt(order==='before'?1041.481:1041.491,'rewrite','manual',rewrite);
    if (order==='before') {
      await appendFile(file,rewriteReceipt);
      await updateSessionFacts(codex,file);
    }
    // The native response ID follows a replacement history larger than the
    // usual per-record budget.
    await appendFile(file,row(1041.489,'compacted',{
      replacement_history:[{type:'reasoning',encrypted_content:'x'.repeat(2_100_000)}],
      compaction_response_id:'rewrite',
    })+(order==='after'?rewriteReceipt:'')+event(1041.517,'task_complete',{turn_id:'manual'}));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)).toMatchObject({cache_drop_count:0,totals:{requests:2}});

    closeDb();await initDb();
    const post=receipt(1057.877,'after','next',after);
    await appendFile(file,event(1041.915,'task_started',{turn_id:'next'})+
      user(1041.930,'next')+answer(1054,'next-final','final_answer')+post+post+
      event(1058,'task_complete',{turn_id:'next'}));
    await updateSessionFacts(codex,file);
    const details=readSessionMetadataDetails(codex,true)!;
    expect(details.summary).toMatchObject({cache_drop_count:1,totals:{requests:3,
      tokens:{total_tokens:before.total_tokens+rewrite.total_tokens+after.total_tokens}}});
    expect(details.cache_drops).toMatchObject([{
      compaction_at:stamp(1041.489),at:stamp(1057.877),interval_kind:'input',
      previous:{request_id:'before',input_tokens:336415,cached_input_tokens:335616},
      current:{request_id:'after',input_tokens:32483,cached_input_tokens:13696},
      factors:['compact','input_size','input_gap'],
    }]);
    expect(details.cache_drops[0].decrease_pp).toBeCloseTo(57.6,2);
    expect(readSessionCacheDrops(codex,[],[stamp(1041.489)])).toEqual(details.cache_drops);
  });

  it('prices omitted speed as Standard, follows a native Fast change, and restores Standard',async()=>{
    const sample={...tokens(16_571,11_392,50),reasoning_output_tokens:0};
    const round=(time:number,turn:string)=>event(time,'task_started',{turn_id:turn})+
      row(time+1,'turn_context',{turn_id:turn,model:'gpt-6-luna'})+
      user(time+2,turn+'-input')+answer(time+3,turn+'-answer','final_answer')+
      receipt(time+4,turn+'-receipt',turn,sample)+event(time+5,'task_complete',{turn_id:turn});
    const speed=(time:number,service_tier:string|null)=>
      event(time,'thread_settings_applied',{thread_settings:{model:'gpt-6-luna',service_tier}});

    await writeFile(file,round(0,'standard'));
    await updateSessionFacts(codex,file);
    const standard=readSessionMetadata(codex)!;
    expect(standard.latest?.dimensions.speed).toBe('default');
    expect(standard.totals?.cost).toMatchObject({complete:true});
    expect(standard.totals?.cost?.amount).toBeCloseTo(0.00065682,10);

    await appendFile(file,speed(6,'priority')+round(7,'fast'));
    await updateSessionFacts(codex,file);
    const fast=readSessionMetadata(codex)!;
    expect(fast.latest).toMatchObject({dimensions:{speed:'priority'},cost:{complete:true}});
    expect(fast.latest?.cost?.amount).toBeCloseTo(0.00131364,10);

    closeDb();await initDb();
    await appendFile(file,speed(13,null)+round(14,'ordinary'));
    await updateSessionFacts(codex,file);
    const details=readSessionMetadataDetails(codex,true)!;
    expect(details.summary.latest).toMatchObject({dimensions:{speed:'default'},cost:{complete:true}});
    expect(details.models).toEqual(expect.arrayContaining([
      expect.objectContaining({speed:'default',requests:2,cost:expect.objectContaining({complete:true})}),
      expect.objectContaining({speed:'priority',requests:1,cost:expect.objectContaining({complete:true})}),
    ]));
    const costs=readSessionUsageIntervals(codex)!.rows.map(row=>row.usage?.cost);
    expect(costs.every(cost=>cost?.complete)).toBe(true);
    expect(costs[2]?.amount).toBeCloseTo(0.00065682,10);
  });

  it('detects a native model and speed change in a single input, and breaks comparisons across missing receipts',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'one')+
      row(2,'turn_context',{turn_id:'turn',model:'gpt-6.1-sol',service_tier:'default'})+
      answer(3,'before','commentary')+receipt(4,'before','turn',tokens(10000,9800))+
      row(5,'turn_context',{turn_id:'turn',model:'gpt-6.1-terra',service_tier:'priority'})+
      receipt(6,'after','turn',tokens(10000,1000))+receipt(7,'recovered','turn',tokens(10000,9900))+
      row(8,'compacted',{compaction_response_id:'unobserved'})+
      row(9,'token_usage_record',{turn_id:'turn',response_id:'missing',usage:{total_tokens:1020}})+
      receipt(10,'unrelated','turn',tokens(10000,0)));
    await updateSessionFacts(codex,file);
    const metadata=readSessionMetadataDetails(codex,true)!;
    expect(metadata.summary.cache_drop_count).toBe(1);
    expect(metadata.cache_drops).toMatchObject([{at:stamp(6),interval_kind:'request',elapsed_ms:2000,
      factors:['model','speed'],previous:{request_id:'before'},current:{request_id:'after'}}]);
  });

  it('recovers a partial line and replaces stale projections when the source is rewritten',async()=>{
    const prefix=event(0,'task_started',{turn_id:'a'})+user(1,'one')+answer(2,'pending','final_answer');
    const line=receipt(3,'r1','a',tokens(10_000,9_000));
    await writeFile(file,prefix+line.slice(0,-1));
    await updateSessionFacts(codex,file);
    expect(readChangedSessionStatistics(codex,0)[0].interval).toMatchObject({coverage:'pending',tokens:null});
    expect(readSessionMetadata(codex)?.reasons).toContain('incomplete_record');
    expect(readSessionMetadata({...codex,session:{...codex.session,status:'completed'}})).toMatchObject({
      status:'pending',reasons:['incomplete_record'],
    });
    await appendFile(file,'\n'+event(4,'task_complete',{turn_id:'a'}));
    await updateSessionFacts(codex,file);
    const before=readSessionMetadata(codex);
    expect(before).toMatchObject({status:'complete',totals:{requests:1}});
    await writeFile(file+'.replacement',event(5,'task_started',{turn_id:'new'}));
    await rename(file+'.replacement',file);
    await updateSessionFacts(codex,file);
    expect(readChangedSessionStatistics(codex,0)).toEqual([]);
    expect(readSessionMetadata(codex)).toMatchObject({status:'partial',reasons:['source_replaced']});
    expect(readSessionMetadata(codex)?.generation).not.toBe(before?.generation);
    expect(getDb().prepare('SELECT request_id FROM session_statistics_requests').all()).toEqual([{request_id:'r1'}]);
  });

  it.each([codex,claude])('commits a $session.agent_id switch event and its statistics revision together',async context=>{
    await writeFile(file,context===codex?event(0,'task_started',{turn_id:'turn'}):JSON.stringify({type:'user',message:{role:'user',content:'start'}})+'\n');
    await updateSessionFacts(context,file);
    const db=getDb();
    db.exec("CREATE TRIGGER reject_change BEFORE UPDATE OF revision ON session_statistics_sources BEGIN SELECT RAISE(ABORT,'simulated write failure'); END");
    expect(()=>beginSessionAction(context,'new')).toThrow('simulated write failure');
    expect(db.prepare("SELECT count(*) FROM session_statistics_events WHERE evidence='platform'").pluck().get()).toBe(0);
  });

  it('records where an interrupt was submitted and settles confirmed late usage once',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'input')+
      answer(2,'progress','commentary')+tool(2,'call'));
    await updateSessionFacts(codex,file);
    const stop=beginSessionAction(codex,'stop',{turn_id:'turn'});
    stop('accepted');
    await appendFile(file,event(3,'turn_aborted',{turn_id:'turn'}));
    await updateSessionFacts(codex,file);
    expect(readSessionProgress(codex)?.segment).toMatchObject({end_reason:'interrupted',complete:false});
    await appendFile(file,receipt(4,'late','turn',tokens(5000,1000))+receipt(4,'late','turn',tokens(5000,1000)));
    await updateSessionFacts(codex,file);
    const details=readSessionMetadataDetails(codex,true)!;
    expect(details.events.filter(event=>event.action==='stop')).toMatchObject([
      {state:'accepted'},
      {state:'requested',execution:{turn_id:'turn',active_tool_ids:['call'],active_item_ids:[],last_item_id:nativeItemId('assistant','progress')}},
    ]);
    expect(details.events.find(event=>event.action==='interrupt')).toMatchObject({state:'completed',evidence:'native',at:stamp(3)});
    expect(details.summary.totals).toMatchObject({requests:1,tool_calls:1});
    expect(readChangedSessionStatistics(codex,0)[0]).toMatchObject({interval:{complete:true},segment:{end_reason:'interrupted',tool_calls:1}});
  });

  it('settles Claude tool usage when the next API request has no response',async()=>{
    const line=(time:number,record:object)=>JSON.stringify({timestamp:stamp(time),...record})+'\n';
    const usage={input_tokens:50000,cache_read_input_tokens:900,cache_creation_input_tokens:0,output_tokens:40};
    await writeFile(file,line(1,{type:'user',uuid:'one',message:{role:'user',content:'First'}})+
      line(2,{type:'assistant',message:{id:'tool',role:'assistant',model:'gpt-fixture',usage,stop_reason:'tool_use',content:[{type:'tool_use',id:'call'}]}})+
      line(3,{type:'user',message:{role:'user',content:[{type:'tool_result',tool_use_id:'call'}]}}));
    await updateSessionFacts(claude,file);
    await appendFile(file,line(4,{type:'api-request'}));
    await updateSessionFacts(claude,file);
    expect(readSessionMetadataDetails(claude,true)?.summary.totals).toMatchObject({requests:1,tool_calls:1,tokens:{total_tokens:50940}});
    await appendFile(file,line(5,{type:'result',subtype:'error'}));
    await updateSessionFacts(claude,file);
    expect(readSessionMetadataDetails(claude,true)?.summary.totals.requests).toBe(1);
  });

  it('deduplicates Claude content blocks and uses native cache write/read semantics',async()=>{
    const assistant=(time:number,id:string,content:unknown[],usage:object,stop_reason:string|null)=>
      JSON.stringify({timestamp:stamp(time),type:'assistant',message:{id,role:'assistant',model:'claude-test',content,usage,stop_reason}})+'\n';
    const human=(time:number,uuid:string,content:unknown)=>JSON.stringify({timestamp:stamp(time),type:'user',uuid,message:{role:'user',content}})+'\n';
    const usage={input_tokens:1000,cache_creation_input_tokens:200,cache_read_input_tokens:8800,output_tokens:10};
    await writeFile(file,human(1,'one','First')+
      assistant(2,'a',[{type:'text',text:'progress'}],usage,null)+
      assistant(3,'a',[{type:'tool_use',id:'tool-1'},{type:'tool_use',id:'tool-2'}],{...usage,output_tokens:20},'tool_use')+
      human(4,'tool-result',[{type:'tool_result',tool_use_id:'tool-1'}])+
      assistant(4.1,'a',[{type:'tool_use',id:'tool-3'}],{...usage,output_tokens:20},'tool_use')+
      human(4.2,'second-result',[{type:'tool_result',tool_use_id:'tool-3'}])+
      assistant(5,'b',[{type:'text',text:'Final'}],usage,'end_turn')+
      human(6,'two','Second')+
      assistant(8,'c',[{type:'text',text:'Other final'}],{...usage,input_tokens:9800,cache_read_input_tokens:0},'end_turn'));
    await updateSessionFacts(claude,file);
    const details=readSessionMetadataDetails(claude,true)!;
    expect(details.summary).toMatchObject({status:'complete',totals:{requests:3,tool_calls:3,tool_rounds:1,cost:null,
      tokens:{input_tokens:30000,cached_input_tokens:17600,output_tokens:40,reasoning_output_tokens:null,total_tokens:30040}},
      user_inputs:2,completed_turns:2,cache_drop_count:1});
    expect(readChangedSessionStatistics(claude,0)[1].conclusion).toMatchObject({requests:2,tool_calls:3,tool_rounds:1});
  });

  it('settles a Claude Final once when thinking and text share a terminal receipt across scans',async()=>{
    const input=(at:number,uuid:string)=>JSON.stringify({timestamp:stamp(at),type:'user',uuid,message:{role:'user',content:'Question'}})+'\n';
    const usage={input_tokens:4,cache_creation_input_tokens:563,cache_read_input_tokens:22321,output_tokens:694};
    const assistant=(at:number,id:string,uuid:string,parentUuid:string,content:object[],counts:object|null)=>
      JSON.stringify({timestamp:stamp(at),type:'assistant',uuid,parentUuid,message:{id,role:'assistant',model:'claude-test',stop_reason:'end_turn',content,usage:counts}})+'\n';

    await writeFile(file,input(1,'first')+assistant(2,'final','thought','first',[{type:'thinking',thinking:'Consider'}],usage));
    await updateSessionFacts(claude,file);
    expect(readChangedSessionStatistics(claude,0)).toEqual([]);
    expect(readSessionMetadata(claude)).toMatchObject({completed_turns:0});

    await appendFile(file,assistant(3,'final','body','thought',[{type:'text',text:'Answer'}],null));
    await updateSessionFacts(claude,file);
    const [final]=readChangedSessionStatistics(claude,0);
    expect(final).toMatchObject({turn_id:'first',item_at:stamp(3),interval:{requests:1,coverage:'complete',tokens:{total_tokens:23582}},
      conclusion:{requests:1,coverage:'complete',start_at:stamp(1),end_at:stamp(3),tokens:{total_tokens:23582}}});
    expect(final.message_id).toBe(nativeItemId('assistant','final'));

    await appendFile(file,assistant(4,'final','body-echo','body',[{type:'text',text:'Answer'}],usage)+
      input(5,'second')+assistant(6,'other','other-body','second',[{type:'text',text:'Other answer'}],null));
    await updateSessionFacts(claude,file);
    const rows=readChangedSessionStatistics(claude,0);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(final);
    expect(rows[1]).toMatchObject({turn_id:'second',interval:{coverage:'partial',reasons:['missing_usage'],requests:1,tokens:{total_tokens:null}},
      conclusion:{coverage:'partial',requests:1}});
    expect(readSessionMetadata(claude)).toMatchObject({completed_turns:2,totals:{requests:2,tokens:{total_tokens:23582}}});
  });

  it('keeps pending and completed statistics scoped to the native environment of the binding',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'a'})+user(1,'one')+answer(2,'final','final_answer')+receipt(3,'id','a',tokens(5000,1000)));
    await updateSessionFacts(codex,file);
    const other={...codex,session:{...codex.session,agent_environment_id:'provider:other'}};
    expect(readSessionMetadata(other,false)).toMatchObject({status:'unavailable',totals:null});
    expect(readChangedSessionStatistics(other,0)).toEqual([]);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM session_statistics_requests').get()).toEqual({n:1});
  });

  it('keeps a request that crosses a steer attached to its native Item and previous Progress',async()=>{
    const first=tokens(5000,4500),second=tokens(6000,0);
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'first')+
      answer(2,'progress','commentary')+tool(3,'parallel')+user(4,'steer')+
      receipt(5,'in-flight','turn',first)+answer(6,'next','commentary')+
      receipt(7,'next-run','turn',second)+event(8,'task_complete',{turn_id:'turn'}));
    await updateSessionFacts(codex,file);
    const [old,newer]=readChangedSessionStatistics(codex,0);
    expect(old).toMatchObject({interval:{requests:1,tokens:{total_tokens:5020}},
      segment:{end_reason:'input',end_at:stamp(4),complete:true,requests:1,tool_calls:1,tokens:{total_tokens:5020}}});
    expect(newer.segment).toMatchObject({start_at:stamp(4),complete:true,requests:1,tokens:{total_tokens:6020}});
    const metadata=readSessionMetadataDetails(codex,true)!;
    expect(metadata.summary.cache_drop_count).toBe(0);
    expect(metadata.events.find(fact=>fact.message_id===nativeItemId('user','steer')&&fact.state==='accepted')?.execution).toMatchObject({
      turn_id:'turn',last_item_id:nativeItemId('assistant','progress'),active_tool_ids:['parallel'],
    });
  });

  it('retains ownership when a streaming Item starts before insertion and finishes after it',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'input')+
      answer(2,'first','commentary')+receipt(3,'first','turn',tokens(1000,900))+
      event(4,'item_started',{turn_id:'turn',item:{id:'late',type:'AgentMessage'}})+user(5,'steer')+
      answer(6,'late','commentary')+receipt(7,'late','turn',tokens(2000,1800))+
      answer(8,'next','commentary')+receipt(9,'next','turn',tokens(3000,2800)));
    await updateSessionFacts(codex,file);
    const [first,late,next]=readChangedSessionStatistics(codex,0);
    expect(late.progress_id).toBe(first.progress_id);
    expect(late.segment).toMatchObject({end_reason:'input',end_at:stamp(5),requests:2,tokens:{total_tokens:3040}});
    expect(next.progress_id).not.toBe(first.progress_id);
    expect(next.segment).toMatchObject({start_at:stamp(5),requests:1,tokens:{total_tokens:3020}});
    expectUsageSum({...late.segment!,shared_messages:1},[first.interval!,late.interval!]);
    expectUsageSum({...next.segment!,shared_messages:1},[next.interval!]);
  });

  it('keeps consecutive steers additive at every Progress and Final in the usage tree',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'first')+
      row(1.5,'turn_context',{turn_id:'turn',model:'gpt-6.1-sol',service_tier:'default'})+
      answer(2,'first-item','commentary')+receipt(3,'first','turn',tokens(1000,900))+
      tool(4,'old-tool')+receipt(5,'older','turn',tokens(2000,1800))+
      user(6,'steer-1')+receipt(7,'between','turn',tokens(3000,2800))+
      user(8,'steer-2')+answer(9,'crossing-item','commentary')+receipt(10,'crossing','turn',tokens(4000,3800))+
      answer(11,'new-item','commentary')+receipt(12,'newer','turn',tokens(5000,4800))+
      answer(13,'answer','final_answer')+receipt(14,'final','turn',tokens(6000,5800))+
      event(15,'task_complete',{turn_id:'turn'}));
    await updateSessionFacts(codex,file);
    const final=readSessionUsageIntervals(codex)!.rows[0];
    expect(final.usage).toMatchObject({requests:6,tokens:{total_tokens:21120}});
    const children=readSessionUsageIntervals(codex,{parent:final.id})!.rows;
    expectUsageSum(final.usage!,children.map(row=>row.usage!));
    const progress=children.find(row=>row.kind==='progress'&&row.at===stamp(12))!;
    expect(progress.usage).toMatchObject({requests:2,tokens:{total_tokens:9040}});
    const items=readSessionUsageIntervals(codex,{parent:progress.id})!.rows;
    expect(items.map(row=>row.id)).toEqual(['item:'+nativeItemId('assistant','new-item'),'item:'+nativeItemId('assistant','crossing-item')]);
    expect(items[0].usage).toMatchObject({requests:1,tokens:{total_tokens:5020}});
    expect(items[1].usage).toMatchObject({requests:1,tokens:{total_tokens:4020}});
    for(const group of children.filter(row=>row.kind==='progress')) {
      expectUsageSum(group.usage!,readSessionUsageIntervals(codex,{parent:group.id})!.rows.map(row=>row.usage!));
    }
  });

  it('reconciles receipts beyond the last visible Item in live and closed Progress',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'first')+
      row(2,'turn_context',{turn_id:'turn',model:'gpt-6.1-sol',service_tier:'default'})+
      answer(3,'visible','commentary')+receipt(4,'visible-request','turn',tokens(1000,900))+
      tool(5,'tail-tool')+receipt(6,'tail-request','turn',tokens(2000,1800))+
      receipt(7,'reasoning-only','turn',tokens(3000,2800)));
    await updateSessionFacts(codex,file);
    const active=readSessionProgress(codex)?.segment;
    expect(active).toMatchObject({requests:3,tokens:{total_tokens:6060},
      unassigned:{requests:2,tool_calls:1,tokens:{total_tokens:5040}}});
    expect(active!.unassigned!.cost!.amount).toBeCloseTo(0.00166);
    expectUsageSum({...active!,shared_messages:1},[readChangedSessionStatistics(codex,0)[0].interval!,active!.unassigned!]);
    expect(readSessionProgress(codex)?.step).toMatchObject({after_message_id:nativeItemId('assistant','visible'),
      requests:2,tokens:{total_tokens:5040}});
    await appendFile(file,user(8,'steer')+answer(9,'final','final_answer')+
      receipt(10,'final-request','turn',tokens(4000,3800))+event(11,'task_complete',{turn_id:'turn'}));
    await updateSessionFacts(codex,file);
    const final=readSessionUsageIntervals(codex)!.rows[0];
    const progress=readSessionUsageIntervals(codex,{parent:final.id})!.rows.find(row=>row.kind==='progress')!;
    expect(progress.usage?.unassigned).toEqual(active?.unassigned);
    expect(readSessionUsageIntervals(codex,{parent:progress.id})?.rows).toMatchObject([
      {kind:'unassigned',usage:{requests:2,tokens:{total_tokens:5040}}},
      {kind:'item',usage:{requests:1,tokens:{total_tokens:1020}}},
    ]);
    // The pre-upgrade projections are replayed once and receipt identities survive.
    getDb().prepare('UPDATE session_statistics_sources SET codec_version=1').run();
    await updateSessionFacts(codex,file);
    expect(readSessionUsageIntervals(codex)!.rows).toEqual([final]);
    expect(readSessionMetadata(codex)?.totals?.requests).toBe(4);
  });

  it('keeps the promoted implicit Final receipt out of the Progress timestamp',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'input')+
      answer(2,'progress','commentary')+receipt(3,'work','turn',tokens(1000,900))+
      answer(4,'implicit','unknown')+receipt(5,'answer','turn',tokens(2000,1900))+
      event(6,'task_complete',{turn_id:'turn',last_agent_message:'private output body'}));
    await updateSessionFacts(codex,file);
    const [round]=readSessionUsageIntervals(codex)!.rows;
    expect(round).toMatchObject({kind:'final',at:stamp(4),usage:{requests:2,tokens:{total_tokens:3040}}});
    const children=readSessionUsageIntervals(codex,{parent:round.id})!.rows;
    expect(children).toEqual(expect.arrayContaining([
      expect.objectContaining({kind:'progress',at:stamp(3),usage:expect.objectContaining({requests:1})}),
      expect.objectContaining({kind:'item',phase:'final',at:stamp(4),usage:expect.objectContaining({requests:1})}),
    ]));
  });

  it('retains a tool-only interrupted Progress as usage without a fabricated Item',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'input')+
      tool(2,'call')+receipt(3,'request','turn',tokens(2000,1900))+
      event(4,'turn_aborted',{turn_id:'turn'}));
    await updateSessionFacts(codex,file);
    expect(readChangedSessionStatistics(codex,0)).toEqual([]);
    const progress=readSessionUsageIntervals(codex,{parent:'open'})!.rows[0];
    expect(progress).toMatchObject({kind:'progress',expandable:true,at:stamp(3),
      usage:{requests:1,tokens:{total_tokens:2020},unassigned:{requests:1}}});
    expect(readSessionUsageIntervals(codex,{parent:progress.id})!.rows).toMatchObject([
      {kind:'unassigned',usage:{requests:1,tool_rounds:1,tokens:{total_tokens:2020}}},
    ]);
  });

  it('pages Final rows without duplicates and exposes the unfinished tail separately',async()=>{
    const turns=Array.from({length:52},(_,i)=>{
      const turn='turn'+i, time=i*10;
      return event(time,'task_started',{turn_id:turn})+user(time+1,'input'+i)+
        answer(time+2,'answer'+i,'final_answer')+receipt(time+3,'response'+i,turn,tokens(1000+i,900))+
        event(time+4,'task_complete',{turn_id:turn});
    });
    await writeFile(file,turns.join('')+event(520,'task_started',{turn_id:'open'})+
      user(521,'pending-input')+answer(522,'pending-item','commentary'));
    await updateSessionFacts(codex,file);
    const initial=readSessionUsageIntervals(codex)!;
    expect(initial.rows).toHaveLength(51);
    expect(initial.rows[0]).toMatchObject({id:'open',kind:'open',usage:null,expandable:true});
    const pending=readSessionUsageIntervals(codex,{parent:'open'})!.rows[0];
    expect(pending).toMatchObject({kind:'progress',expandable:true});
    expect(readSessionUsageIntervals(codex,{parent:pending.id})?.rows).toMatchObject([
      {kind:'item',at:stamp(522),usage:{coverage:'pending',tokens:null}},
    ]);
    const before=JSON.parse(initial.next_before!) as SessionUsagePageQuery['before'];
    const older=readSessionUsageIntervals(codex,{before})!;
    expect(older.rows).toHaveLength(2);
    expect(older.next_before).toBeNull();
    expect(new Set([...initial.rows,...older.rows].map(row=>row.id)).size).toBe(53);
  });

  it('does not split shared usage or add non-Item requests twice when computing a Final',async()=>{
    await writeFile(file,event(0,'task_started',{turn_id:'turn'})+user(1,'first')+
      tool(2,'hidden')+receipt(3,'tools','turn',tokens(2000,1000))+
      answer(4,'same-a','commentary')+answer(4,'same-b','commentary')+
      receipt(5,'shared','turn',tokens(3000,1500))+
      answer(6,'final','final_answer')+receipt(7,'final-request','turn',tokens(4000,2000))+
      event(8,'task_complete',{turn_id:'turn'}));
    await updateSessionFacts(codex,file);
    const [a,b,final]=readChangedSessionStatistics(codex,0);
    expect(a.interval).toMatchObject({shared_messages:2,requests:2,tokens:{total_tokens:5040}});
    expect(b.interval).toMatchObject({shared_messages:2,shared_reference:true,requests:0,tokens:null});
    expectUsageSum({...b.segment!,shared_messages:1},[a.interval!,b.interval!]);
    expect(final.conclusion).toMatchObject({requests:3,tokens:{total_tokens:9060},tool_calls:1});
  });

  it('backfills an unopened native session and records progress across a bounded batch',async()=>{
    const native='019ff001-1212-7212-8212-121212122345';
    const directory=join(fixture.dir,'sessions');
    const path=join(directory,`rollout-${native}.jsonl`);
    await mkdir(directory);
    vi.stubEnv('CODEX_HOME',fixture.dir);
    vi.spyOn(getAgent('claude').statistics.facts!,'discover').mockImplementation(async function*(){});
    const output=row(3,'response_item',{type:'function_call_output',output:'x'.repeat(640*1024)});
    await writeFile(path,row(0,'session_meta',{id:native})+event(1,'task_started',{turn_id:'turn'})+user(2,'input')+
      output.repeat(14)+answer(4,'final','final_answer')+receipt(5,'response','turn',tokens(2000,1500))+
      event(6,'task_complete',{turn_id:'turn'}));
    const context=agentContext({agent_id:'codex',native_session_id:native});
    const {signal}=new AbortController();
    await collectSessionStatisticsInventory(signal);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({n:0});
    expect(readSessionMetadata(context)).toMatchObject({status:'pending',reasons:['backfill']});
    await collectSessionStatisticsInventory(signal);
    expect(readSessionMetadata(context)).toMatchObject({status:'complete',totals:{requests:1,tokens:{total_tokens:2020}}});
  });

  it('keeps a missing receipt visible after rebuilding a replacement across multiple batches',async()=>{
    const start=event(0,'task_started',{turn_id:'turn'})+user(1,'input');
    const final=answer(4,'final','final_answer');
    const end=event(6,'task_complete',{turn_id:'turn'});
    await writeFile(file,start+final+receipt(5,'old-request','turn',tokens(2000,1500))+end);
    await updateSessionFacts(codex,file,false);
    const toolOutput=row(3,'response_item',{type:'function_call_output',output:'x'.repeat(640*1024)});
    await writeFile(file+'.replacement',start+toolOutput.repeat(14)+final+
      receipt(5,'new-request','turn',tokens(3000,1500))+end);
    await rename(file+'.replacement',file);
    await updateSessionFacts(codex,file,false);
    expect(readSessionMetadata(codex)?.reasons).toContain('backfill');
    await updateSessionFacts(codex,file,false);
    expect(readSessionMetadata(codex)).toMatchObject({
      status:'partial',reasons:['source_replaced'],totals:{requests:1,tokens:{total_tokens:3020}},
    });
    expect(getDb().prepare('SELECT request_id FROM session_statistics_requests ORDER BY request_id').all())
      .toEqual([{request_id:'new-request'},{request_id:'old-request'}]);
  });

  it('does not let a duplicate modern receipt suppress a subsequent legacy request',async()=>{
    const first=tokens(5000,4500),next=tokens(5100,4500);
    await writeFile(file,event(0,'task_started',{turn_id:'t'})+
      answer(1,'update','commentary')+receipt(2,'modern','t',first)+legacy(3,first.total_tokens,first)+
      receipt(4,'modern','t',first)+answer(5,'final','final_answer')+legacy(6,first.total_tokens+next.total_tokens,next)+
      event(7,'task_complete',{turn_id:'t'}));
    await updateSessionFacts(codex,file);
    expect(readSessionMetadata(codex)).toMatchObject({status:'complete',totals:{requests:2,tokens:{total_tokens:10140}}});
  });
});

it('excludes legacy counts with a zero breakdown and positive total from session and daily totals',async()=>{
  const invalid={...tokens(0,0,0),reasoning_output_tokens:0,total_tokens:700};
  await writeFile(file,row(0,'session_meta',{id:'codex-session'})+legacy(1,700,invalid)+legacy(2,730,tokens(10,0)));
  await updateSessionFacts(codex,file);
  expect(getDb().prepare('SELECT count(*) n,sum(total_tokens) t FROM statistics_receipts').get()).toEqual({n:1,t:30});
  expect(getDb().prepare('SELECT sum(requests) n,sum(total_tokens) t FROM statistics_daily').get()).toEqual({n:1,t:30});
  expect(JSON.parse(getDb().prepare('SELECT summary FROM session_statistics_sources').pluck().get() as string).totals)
    .toMatchObject({requests:1,tokens:{total_tokens:30}});
});

it('prices two Claude requests through the shared provider once, including cache hits and reasoning',async()=>{
  initModelPricing();
  const model='gpt-6.3-astra';
  const table=`### Standard pricing data\n| ${model} | $0.80 | $4 | $0.08 |`;
  await refreshModelPricing(async url=>String(url)===pricingSources.openai?new Response(table):new Response(null,{status:404}),undefined,base);
  updateAgentManagement('codex',current=>({...current,providers:[{id:'native',name:'Fixture',kind:'native',enabled:true,
    fields:{baseUrl:'https://fixture.example/v1',models:[model],providerRateMultiplier:'0.5'}}]}));
  const context=agentContext({...claude.session,agent_environment_id:'claude-provider:_codex_native'});
  const reply=(time:number,usage:object)=>JSON.stringify({timestamp:stamp(time),type:'assistant',message:{id:`a-${time}`,role:'assistant',model,
    stop_reason:'end_turn',content:[{type:'text',text:'ok'}],usage}})+'\n';
  await writeFile(file,reply(1,{input_tokens:28387,cache_read_input_tokens:0,output_tokens:23,output_tokens_details:{thinking_tokens:0}}));
  await updateSessionFacts(context,file);
  expect(readSessionMetadata(context)?.latest?.cost?.amount).toBeCloseTo(0.0228016 * 0.5,10);
  await appendFile(file,reply(2,{input_tokens:4425,cache_read_input_tokens:24000,output_tokens:643,output_tokens_details:{thinking_tokens:13}}));
  await updateSessionFacts(context,file);
  await updateSessionFacts(context,file);
  const metadata=readSessionMetadata(context)!;
  expect(metadata.latest?.cost?.amount).toBeCloseTo(0.008032 * 0.5,10);
  expect(metadata.latest?.cost?.breakdown?.reasoning).toBeCloseTo(0.000052 * 0.5,10);
  expect(metadata.totals).toMatchObject({requests:2,tokens:{input_tokens:56812,cached_input_tokens:24000,output_tokens:666,reasoning_output_tokens:13,total_tokens:57478}});
  expect(metadata.totals.cost?.amount).toBeCloseTo(0.0308336 * 0.5,10);
});

it('prices a shared Claude provider in Codex and leaves writes with unknown TTL unpriced',async()=>{
  initModelPricing();
  const model='claude-sonnet-5-5';
  const table='| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |\n'+
    '| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok | $10 / MTok |';
  await refreshModelPricing(async url=>String(url)===pricingSources.claude?new Response(table):new Response(null,{status:404}),undefined,base);
  createClaudeProvider({id:'fixture',apiKey:'fixture',fields:{baseUrl:'https://api.anthropic.com',models:[model]}});
  const provider='_claude_fixture';
  const context=agentContext({...codex.session,agent_environment_id:`provider:${provider}`});
  await writeFile(file,row(0,'session_meta',{id:'codex-session',model_provider:provider})+
    event(1,'task_started',{turn_id:'turn'})+row(2,'turn_context',{turn_id:'turn',model})+
    receipt(3,'first','turn',tokens(10000,9000,40)));
  await updateSessionFacts(context,file);
  expect(readSessionMetadata(context)?.latest?.cost?.amount).toBeCloseTo(0.0033,10);
  await appendFile(file,row(4,'token_usage_record',{response_id:'second',turn_id:'turn',usage:{...tokens(10000,9000,40),cache_write_input_tokens:100}}));
  await updateSessionFacts(context,file);
  expect(readSessionMetadata(context)?.latest).toMatchObject({tokens:{total_tokens:10040},cost:{complete:false,amount:null}});
});

it.each([codex,claude])('commits $session.agent_id scans off-thread and publishes changes only after commit',async context=>{
  const service=await import('../src/services/session-statistics.js');
  const log=context===codex ? receipt(1,'first','turn',tokens(80,10)) : JSON.stringify({
    timestamp:stamp(1),type:'assistant',uuid:'final',message:{id:'first',role:'assistant',model:'claude-sonnet-4-6',
      stop_reason:'end_turn',content:[{type:'text',text:'Done'}],usage:{input_tokens:70,cache_read_input_tokens:10,output_tokens:20}},
  })+'\n';
  await writeFile(file,log);
  const codec=getAgent(context.session.agent_id!).statistics.facts!;
  const decode=vi.spyOn(codec,'decode');
  const notifications:number[]=[];
  const off=service.subscribeSessionFacts(context,()=>notifications.push(readSessionMetadata(context)!.totals!.requests));
  try {
    service.startSessionStatistics();
    await Promise.all([updateSessionFacts(context,file),updateSessionFacts(context,file)]);
    expect(decode).not.toHaveBeenCalled();
    expect(notifications).toEqual([1]);
    expect(readSessionMetadata(context)?.totals?.tokens?.total_tokens).toBe(100);
    await updateSessionFacts(context,file);
    expect(notifications).toEqual([1]);
    await unlink(file);
    await expect(updateSessionFacts(context,file)).rejects.toMatchObject({code:'ENOENT'});
  } finally {off();}
},20000);

it('scans legacy conversation heads without synchronous reads on the server',async()=>{
  vi.stubEnv('HOME',fixture.dir);
  const folder=join(fixture.dir,'.claude','projects','-sample');
  await mkdir(folder,{recursive:true});
  await writeFile(join(folder,'12121212.jsonl'),JSON.stringify({type:'user',message:{content:'fixture'}})+'\n');
  const service=await import('../src/services/session-statistics.js');
  const fs=await import('node:fs');
  const {scanProjectHistory}=await import('../src/services/session-scanner.js');
  service.startSessionStatistics();
  const sync=vi.spyOn(fs.default,'readdirSync');
  expect(await scanProjectHistory('claude','/sample')).toMatchObject([{nativeId:'12121212',title:'fixture'}]);
  expect(sync.mock.calls.some(([path])=>path===folder)).toBe(false);
},20000);

it.each([[100,0],[1000,1],[1000,2],[1000,4]])('accepts %i simultaneous native sources and duplicate updates with %i statistics files',async (count,writers)=>{
  if(writers){
    const {splitStatistics}=await import('../src/db/statistics-database.js');
    splitStatistics(getDb(),writers);
  }
  const service=await import('../src/services/session-statistics.js');
  const sources=Array.from({length:count},(_,i)=>{
    const id='agent-'+i,agent_id=i%2?'codex':'claude';
    return {context:agentContext({id,agent_id,native_session_id:id,project_path:fixture.dir}),path:join(fixture.dir,id+'.jsonl')};
  });
  await Promise.all(sources.map(({context,path})=>writeFile(path,context.session.agent_id==='codex'
    ?receipt(1,'first','turn',tokens(80,10)).replace('codex-session',context.nativeId!)
    :JSON.stringify({timestamp:stamp(1),type:'assistant',uuid:'final',message:{id:'first',role:'assistant',model:'claude-sonnet-4-6',
      stop_reason:'end_turn',content:[{type:'text',text:'Done'}],usage:{input_tokens:70,cache_read_input_tokens:10,output_tokens:20}}})+'\n')));
  service.startSessionStatistics();
  await Promise.all(sources.flatMap(({context,path})=>[updateSessionFacts(context,path),updateSessionFacts(context,path)]));
  for(const {context} of sources)expect(readSessionMetadata(context)?.totals?.tokens?.total_tokens).toBe(100);
},30000);

it.each([codex,claude])('deduplicates concurrent $session.agent_id receipts after an environment transfer across shards',async context=>{
  const {splitStatistics,statisticsIndex}=await import('../src/db/statistics-database.js');
  const {factId}=await import('../src/services/agents/session-fact-values.js');
  const {startSessionStatistics}=await import('../src/services/session-statistics.js');
  splitStatistics(getDb(),2);
  const index=(env:string)=>statisticsIndex(factId(context.session.agent_id,env,context.nativeId),2);
  const dest=Array.from({length:64},(_,i)=>'provider:fixture-'+i).find(s=>index(s)!==index('native'));
  expect(dest).toBeDefined();
  const moved=agentContext({...context.session,agent_environment_id:dest});
  const log=context===codex?receipt(1,'one','turn',tokens(80,10)):JSON.stringify({
    timestamp:stamp(1),type:'assistant',uuid:'final',message:{id:'one',role:'assistant',model:'claude-sonnet-4-6',
      stop_reason:'end_turn',content:[{type:'text',text:'Done'}],usage:{input_tokens:70,cache_read_input_tokens:10,output_tokens:20}},
  })+'\n';
  await writeFile(file,log);
  startSessionStatistics();
  await Promise.all([context,moved].map(c=>updateSessionFacts(c,file)));
  expect(getDb().prepare('SELECT count(*) FROM session_statistics_sources').pluck().get()).toBe(2);
  expect(getDb().prepare('SELECT sum(total_tokens) FROM statistics_receipts').pluck().get()).toBe(100);
},30000);
