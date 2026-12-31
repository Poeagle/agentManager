import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createServer,type Server} from 'http';
import {WebSocketServer} from 'ws';
import {mkdtempSync,rmSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import {standbyGaps,standbyCoverage,syncStandbySources,closeFreshCodexConversations,forgetFreshCodexConversation} from '../src/services/agents/codex/fresh-reservation.js';
import {warmFreshCodexConversation,compactCodexConversation,prepareFreshCodexConversation,releaseCodexConversation} from '../src/services/agents/codex/actions.js';
import {prepareCodexModelRecovery, readCodexModels, refreshCodexLaunchCatalogs, validateModelPreference} from '../src/services/agents/codex/controls.js';
import {createStreamingCodexThread,withCodexConnection} from '../src/services/agents/codex/stream.js';
import {runInCodexEngine} from '../src/services/agents/codex/engine-context.js';
import {AgentAccountHandoffError} from '../src/services/agents/submission.js';
let server:Server,wss:WebSocketServer,dir:string,calls:{method:string;params:any}[],active:boolean,systemError:boolean;
let emptyCatalog:boolean,authType:string,startRejection:string|undefined;
let releaseBlankRead:(()=>void)|undefined;
let blockBlankRead=false;
let holdCatalog: boolean;
let tier='priority';
let differentReceipt=false;
let uniqueStarts=false;
let blockedStarts:Array<()=>void>|undefined;
let holdTurns: Array<()=>void>|undefined;
let effort:string|null='high';
let coldSource: 'cold'|'mismatch'|undefined;
let reservedState:'changed'|'blank'|'queued'|'used'|'materialized'|'active'='blank';
const old='019ff001-1111-7111-8111-111111111111',fresh='019ff001-2222-7222-8222-222222222222';
beforeEach(async()=>{coldSource=undefined;blockedStarts=undefined;uniqueStarts=false;differentReceipt=false;tier='priority';effort='high';reservedState='blank';dir=mkdtempSync(join(tmpdir(),'native-actions-'));vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET',join(dir,'s'));calls=[];active=false;systemError=false;emptyCatalog=false;authType='chatgpt';startRejection=undefined;holdCatalog=false;server=createServer();wss=new WebSocketServer({server});wss.on('connection',ws=>ws.on('message',bytes=>{const f=JSON.parse(bytes.toString());if(!f.id)return;calls.push(f);const thread={id:f.params.threadId||fresh,cwd:'/work',status:{type:active?'active':systemError?'systemError':'idle'},model:'model-a',reasoningEffort:'high',modelProvider:'openai'};let result:any={};if(f.method==='config/read')result={config:{model_provider:'openai',model:'model-a'}};if(f.method==='account/read')result={account:{type:authType}};
if(f.method==='model/list'&&holdCatalog)return;
if(f.method==='model/list')result={data:emptyCatalog?[]:[{model:'model-a',displayName:'Model A',supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'}]};if(f.method==='thread/read')result={thread};if(f.method==='thread/resume')result={thread:{...thread,reasoningEffort:effort},serviceTier:differentReceipt&&f.params.threadId===fresh?'default':tier,approvalPolicy:'on-request',sandbox:{type:'readOnly',networkAccess:false},runtimeWorkspaceRoots:['/work']};if(f.method==='thread/start'&&startRejection){ws.send(JSON.stringify({id:f.id,error:{message:startRejection}}));return;}
if(f.method==='thread/settings/update'&&f.params.threadId===fresh)effort=f.params.effort;
if(f.method==='thread/read')result={thread:{...thread,reasoningEffort:effort}};
if(coldSource&&f.params.threadId===old){
 if(f.method==='thread/read')result.thread.status.type='notLoaded';
 if(f.method==='thread/resume'&&coldSource==='mismatch')result.thread.id=fresh;
}
if(f.method==='thread/read'&&f.params.threadId===fresh&&reservedState==='changed')result.thread.model='other';
if(f.method==='thread/read'&&f.params.threadId===fresh&&reservedState==='active')result.thread.status.type='active';
if(blockBlankRead&&f.method==='thread/read'&&f.params.threadId===fresh){
 releaseBlankRead=()=>ws.send(JSON.stringify({id:f.id,result}));return;
}
if(f.method==='thread/turns/list'){
 if(reservedState==='blank'||reservedState==='changed'){
  const respond=()=>ws.send(JSON.stringify({id:f.id,error:{message:'thread '+f.params.threadId+' is not materialized yet; thread/turns/list is unavailable'}}));
  if(holdTurns)holdTurns.push(respond);else respond();return;
 }
 result={data:reservedState==='used'?[{id:'used'}]:[],nextCursor:null};
}
if(f.method==='thread/queue/list')result={data:reservedState==='queued'?[{id:'queued'}]:[],nextCursor:null};
if(f.method==='thread/start'){
 result={thread:{...thread,id:uniqueStarts?crypto.randomUUID():fresh}};
 if(blockedStarts){blockedStarts.push(()=>ws.send(JSON.stringify({id:f.id,result})));return;}
}
ws.send(JSON.stringify({id:f.id,result}));}));await new Promise<void>(r=>server.listen(join(dir,'s'),r));});
afterEach(async()=>{await closeFreshCodexConversations();for(const ws of wss.clients)ws.terminate();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));vi.restoreAllMocks();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});});
it('uses one connection for a staged handoff and releases it when the scope ends',async()=>{
 const scope=new AbortController();
 try {
  const request=await withCodexConnection(async rpc=>rpc,scope.signal);
  await request('thread/read',{threadId:old});
  await request('thread/queue/list',{threadId:old,limit:1});
  expect(wss.clients.size).toBe(1);
  scope.abort();
  await vi.waitFor(()=>expect(wss.clients.size).toBe(0));
  await expect(request('thread/read',{threadId:old})).rejects.toThrow('关闭');
 }finally{scope.abort();}
});

it('uses native compaction only when idle',async()=>{await compactCodexConversation(old);expect(calls.map(c=>c.method)).toContain('thread/compact/start');expect(calls.map(c=>c.method)).not.toContain('turn/start');active=true;await expect(compactCodexConversation(old)).rejects.toThrow('当前任务');expect(calls.filter(c=>c.method==='thread/compact/start')).toHaveLength(1);});
it('injects the native checkpoint and tail into a distinct idle thread without another model turn',async()=>{
 const items=[{type:'compaction',encrypted_content:'x'.repeat(700000)},
   {type:'message',role:'assistant',content:[{type:'output_text',text:'y'.repeat(500000)}]}];
 expect(await prepareFreshCodexConversation(old,'/work',undefined,undefined,undefined,'catalog',undefined,{items})).toBe(fresh);
 const blocks=calls.filter(call=>call.method==='thread/inject_items');
 expect(blocks.map(block=>block.params.threadId)).toEqual([fresh,fresh]);
 expect(blocks.flatMap(block=>block.params.items)).toMatchObject([{role:'developer'},...items]);
 expect(calls.filter(call=>call.method==='thread/resume').map(call=>call.params.threadId)).toEqual([old,fresh]);
 expect(calls.some(call=>call.method==='turn/start'||call.method==='thread/fork')).toBe(false);
});
it('discards only a staged checkpoint if the settings receipt is inconsistent',async()=>{
 differentReceipt=true;
 await expect(prepareFreshCodexConversation(old,'/work',undefined,undefined,undefined,undefined,undefined,
   {items:[{type:'compaction',encrypted_content:'context'}]})).rejects.toThrow('设置');
 expect(calls.filter(call=>call.method==='thread/delete').map(call=>call.params.threadId)).toEqual([fresh]);
});
it('loads one platform context on fresh startup without a user turn', async () => {
  const catalog = 'Discover agent-docs only when needed.\n\nUse these platform tools in this agent.';
  await prepareFreshCodexConversation(old, '/work', undefined, undefined, undefined, catalog);
  expect(calls.find(call => call.method === 'thread/start')?.params).not.toHaveProperty('developerInstructions');
  const injections = calls.filter(call => call.method === 'thread/inject_items');
  expect(injections.map(call => call.params.items[0].content[0].text).filter(text => text === catalog)).toHaveLength(1);
  expect(calls.some(call => call.method === 'turn/start')).toBe(false);
});
it('prepares a durable fresh thread preserving settings and permissions without a user turn',async()=>{expect(await prepareFreshCodexConversation(old,'/work')).toBe(fresh);expect(calls.find(c=>c.method==='thread/start')?.params).toMatchObject({model:'model-a',modelProvider:'openai',approvalPolicy:'on-request',sandbox:'read-only',config:{model_reasoning_effort:'high'}});expect(calls.filter(c=>c.method==='thread/resume').map(c=>c.params.threadId)).toEqual([old,fresh]);expect(calls.find(c=>c.method==='thread/inject_items')?.params.items[0].role).toBe('developer');expect(calls.map(c=>c.method)).not.toContain('turn/start');await releaseCodexConversation(old);expect(calls.slice(-2).map(c=>c.method)).toEqual(['thread/backgroundTerminals/clean','thread/unsubscribe']);expect(calls.map(c=>c.method)).not.toContain('thread/archive');});

it('uses the last verified model catalog for fresh, empty and recovered sessions during a slow refresh', async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  await readCodexModels();
  clock.mockReturnValue(now + 300_001);
  holdCatalog = true;
  const refresh = refreshCodexLaunchCatalogs(new AbortController().signal);
  try {
    await vi.waitFor(() => expect(calls.filter(call => call.method === 'model/list')).toHaveLength(2));
    await expect(prepareFreshCodexConversation(old, '/work')).resolves.toBe(fresh);
    await expect(prepareFreshCodexConversation(old, '/work', {model: 'model-a', effort: 'high', provider: 'openai'})).resolves.toBe(fresh);
    await expect(createStreamingCodexThread('/work', '')).resolves.toBe(fresh);
    await expect(prepareCodexModelRecovery(old, null)).resolves.toBeUndefined();
    expect(calls.filter(call => call.method === 'model/list')).toHaveLength(2);
    expect(calls.filter(call => call.method === 'thread/start')).toHaveLength(3);
  } finally {
    for (const ws of wss.clients) ws.terminate();
    await refresh;
  }
}, 2000);

it('does not use another environment model snapshot even if both use the same socket', async () => {
  await readCodexModels();
  emptyCatalog = true;
  const engine = {socket: join(dir, 's'), environmentId: 'account:other'};
  await expect(runInCodexEngine(engine, () => createStreamingCodexThread('/work', '')))
    .rejects.toThrow('不在当前模型服务');
  expect(calls.some(call => call.method === 'thread/start')).toBe(false);
});

it('allows recovery compaction in native systemError without creating another user turn',async()=>{systemError=true;await compactCodexConversation(old);expect(calls.map(c=>c.method)).toContain('thread/compact/start');expect(calls.map(c=>c.method)).not.toContain('turn/start');});

it.each(['chatgpt','apiKey'])('classifies a missing original model after checking the native catalog and %s login',async type=>{
 emptyCatalog=true;authType=type;
 const caught=await prepareFreshCodexConversation(old,'/work').catch(error=>error);
 expect(caught.message).toBe('原模型当前不可用，请先选择新会话的模型');
 expect(caught instanceof AgentAccountHandoffError).toBe(type==='chatgpt');
 expect(calls.filter(call=>call.method==='model/list')).toHaveLength(2);
 expect(calls.some(call=>call.method==='thread/start'||call.method==='turn/start')).toBe(false);
});

it('allows the same explicit model to be checked on a backup when the source catalog no longer lists it',async()=>{
 emptyCatalog=true;
 await expect(validateModelPreference({model:'model-a',effort:'high',provider:'openai'},{currentEngineOnly:true,forFresh:true}))
  .rejects.toMatchObject({reason:'model_unsupported',submission:'rejected'});
 await expect(validateModelPreference({model:'model-a',effort:'high',provider:'custom'},{currentEngineOnly:true,forFresh:true}))
  .rejects.not.toHaveProperty('reason');
});

it('classifies a native account rejection at thread start without starting a turn',async()=>{
 startRejection="The 'model-a' model is not supported when using Codex with a ChatGPT account.";
 await expect(prepareFreshCodexConversation(old,'/work')).rejects.toMatchObject({reason:'model_unsupported',submission:'rejected'});
 expect(calls.some(call=>call.method==='turn/start'||call.method==='thread/archive')).toBe(false);
});

it('creates an empty thread on the selected engine using its model catalog and source permissions',async()=>{
 const targetPath=join(dir,'target'),targetServer=createServer(),targetWss=new WebSocketServer({server:targetServer}),targetCalls:{method:string;params:any}[]=[];
 targetWss.on('connection',ws=>ws.on('message',bytes=>{const f=JSON.parse(bytes.toString());if(!f.id)return;targetCalls.push(f);let result:any={};
  if(f.method==='config/read')result={config:{model_provider:'target-provider',model:'target-model'}};
  if(f.method==='model/list')result={data:[{model:'target-model',displayName:'Target',supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'}]};
  if(f.method==='thread/start'||f.method==='thread/resume')result={thread:{id:fresh,status:{type:'idle'},model:'target-model',modelProvider:'target-provider'}};
  ws.send(JSON.stringify({id:f.id,result}));
 }));
 await new Promise<void>(resolve=>targetServer.listen(targetPath,resolve));
 try{
  expect(await prepareFreshCodexConversation(old,'/work',{model:'target-model',provider:'target-provider',effort:'high'},{socket:targetPath,provider:'target-provider',environmentId:'account:fixture'})).toBe(fresh);
  expect(targetCalls.find(c=>c.method==='thread/start')?.params).toMatchObject({model:'target-model',modelProvider:'target-provider',approvalPolicy:'on-request',sandbox:'read-only'});
  expect(calls.some(c=>c.method==='thread/start'||c.method==='thread/fork')).toBe(false);
  expect(targetCalls.some(c=>c.method==='thread/fork'||c.method==='turn/start')).toBe(false);
  await expect(prepareFreshCodexConversation(old,'/work',undefined,{socket:targetPath,provider:'target-provider',environmentId:'account:fixture'})).rejects.toThrow('该模型或推理强度当前不可用');
  expect(targetCalls.filter(c=>c.method==='thread/start')).toHaveLength(1);
 }finally{for(const ws of targetWss.clients)ws.terminate();await new Promise<void>(resolve=>targetWss.close(()=>resolve()));await new Promise<void>(resolve=>targetServer.close(()=>resolve()));}
});

it('falls back to the current settings when Fast changes after preparation',async()=>{
 await warmFreshCodexConversation(old,'/work',{});
 tier='default';
 await prepareFreshCodexConversation(old,'/work',undefined,undefined,{});
 const starts=calls.filter(c=>c.method==='thread/start');
 expect(starts.map(c=>c.params.serviceTier)).toEqual(['priority','default']);
 expect(starts[1].params).toMatchObject({model:'model-a',modelProvider:'openai',config:{model_reasoning_effort:'high'}});
});

it('rejects a replacement when the engine did not preserve the service tier',async()=>{
 differentReceipt=true;
 await expect(prepareFreshCodexConversation(old,'/work')).rejects.toThrow('新会话设置');
 expect(calls.filter(c=>c.method==='thread/archive').map(c=>c.params.threadId)).toEqual([fresh]);
});

it('renews active blanks beyond their initial expiry without restarting them',async()=>{
 const now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now);
 await warmFreshCodexConversation(old,'/work',{});
 clock.mockReturnValue(now+25*60_000);
 await warmFreshCodexConversation(old,'/work',{});
 clock.mockReturnValue(now+35*60_000);
 startRejection='missed renewal';
 expect(await prepareFreshCodexConversation(old,'/work',undefined,undefined,{})).toBe(fresh);
});

it('continues a managed switch once when startup has not filled the pool', async()=>{
 syncStandbySources(new Set([old]));
 expect(await prepareFreshCodexConversation(old,'/work',undefined,undefined,{})).toBe(fresh);
 expect(calls.filter(c=>c.method==='thread/start')).toHaveLength(1);
 expect(calls.filter(c=>c.method==='thread/inject_items')).toHaveLength(1);
 expect(calls.some(c=>c.method==='turn/start')).toBe(false);
});

it.each(['changed','settings','tools'] as const)('repairs a stale managed blank before input after %s',async change=>{
 const now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now);
 syncStandbySources(new Set([old]));
 await warmFreshCodexConversation(old,'/work',{});
 clock.mockReturnValue(now+60_000);
 uniqueStarts=true;
 if(change==='changed')reservedState='changed';
 if(change==='settings')tier='default';
 const tools:Record<string,string>=change==='tools'?{TEST_SCOPE:'new'}:{};
 await warmFreshCodexConversation(old,'/work',tools);
 expect(calls.filter(c=>c.method==='thread/start')).toHaveLength(2);
 expect(calls.some(c=>c.method==='thread/inject_items')).toBe(false);
 startRejection='unexpected foreground launch';
 expect(await prepareFreshCodexConversation(old,'/work',undefined,undefined,tools)).not.toBe(fresh);
 expect(calls.filter(c=>c.method==='thread/inject_items')).toHaveLength(1);
});

it('uses a healthy second blank when the first changes after the background check',async()=>{
 syncStandbySources(new Set([old]));
 await warmFreshCodexConversation(old,'/work',{});
 uniqueStarts=true;
 await warmFreshCodexConversation(old,'/work',{},()=>true,true);
 reservedState='changed';
 startRejection='unexpected foreground launch';
 expect(await prepareFreshCodexConversation(old,'/work',undefined,undefined,{})).not.toBe(fresh);
 expect(calls.filter(c=>c.method==='thread/inject_items')).toHaveLength(1);
 expect(calls.some(c=>c.method==='thread/delete'&&c.params.threadId===fresh)).toBe(false);
});

it('signals a lost subscription before any foreground interaction',async()=>{
 const lost=vi.fn();
 syncStandbySources(new Set([old]),lost);
 await warmFreshCodexConversation(old,'/work',{});
 await vi.waitFor(()=>expect(wss.clients.size).toBe(1));
 for(const client of wss.clients)client.terminate();
 await vi.waitFor(()=>expect(lost).toHaveBeenCalledTimes(1));
 expect(standbyCoverage()).toEqual({target:1,ready:0});
 await warmFreshCodexConversation(old,'/work',{});
 startRejection='unexpected foreground launch';
 expect(await prepareFreshCodexConversation(old,'/work',undefined,undefined,{})).toBe(fresh);
 expect(lost).toHaveBeenCalledTimes(1);
});

it('does not block a claim on a pending background inspection or retire the claimed thread',async()=>{
 const now=Date.now(),clock=vi.spyOn(Date,'now').mockReturnValue(now);
 syncStandbySources(new Set([old]));
 await warmFreshCodexConversation(old,'/work',{});
 clock.mockReturnValue(now+60_000);
 blockBlankRead=true;
 const inspection=warmFreshCodexConversation(old,'/work',{});
 try{
  await vi.waitFor(()=>expect(releaseBlankRead).toBeDefined());
  blockBlankRead=false;
  startRejection='unexpected foreground launch';
  expect(await prepareFreshCodexConversation(old,'/work',undefined,undefined,{})).toBe(fresh);
 }finally{
  blockBlankRead=false;
  releaseBlankRead?.();releaseBlankRead=undefined;
  await inspection;
 }
 expect(calls.filter(c=>c.method==='thread/start')).toHaveLength(1);
 expect(calls.filter(c=>c.method==='thread/inject_items')).toHaveLength(1);
 expect(calls.some(c=>c.method==='thread/delete')).toBe(false);
});

it('finishes a switch before a stalled speculative launch and releases its late blank',async()=>{
 uniqueStarts=true;
 syncStandbySources(new Set([old]));
 const held:Array<()=>void>=[];
 blockedStarts=held;
 const preparing=warmFreshCodexConversation(old,'/work',{});
 try{
  await vi.waitFor(()=>expect(held).toHaveLength(1));
  blockedStarts=undefined;
  const next=await prepareFreshCodexConversation(old,'/work',undefined,undefined,{});
  expect(calls.filter(c=>c.method==='thread/inject_items').map(c=>c.params.threadId)).toEqual([next]);
  held.shift()!();
  await preparing;
  await vi.waitFor(()=>expect(calls.filter(c=>c.method==='thread/delete')).toHaveLength(1));
  expect(calls.some(c=>c.method==='thread/delete'&&c.params.threadId===next)).toBe(false);
 }finally{
  blockedStarts=undefined;
  for(const unblock of held)unblock();
  await preparing;
 }
});

it('holds one dedicated blank per active agent above the old ceiling and retires only removed sources',async()=>{
 uniqueStarts=true;
 const sources=Array.from({length:57},()=>crypto.randomUUID());
 syncStandbySources(new Set(sources));
 const fill=()=>Promise.all(sources.map(source=>warmFreshCodexConversation(source,'/work',{})));
 await fill();await fill();
 expect(standbyCoverage()).toEqual({target:57,ready:57});
 expect(calls.filter(c=>c.method==='thread/start')).toHaveLength(sources.length);
 const remaining=sources.slice(7);
 syncStandbySources(new Set(remaining));
 expect(standbyCoverage()).toEqual({target:50,ready:50});
 await vi.waitFor(()=>expect(calls.filter(c=>c.method==='thread/delete')).toHaveLength(7));
 startRejection='must not launch synchronously';
 const taken=await Promise.all(remaining.map(source=>prepareFreshCodexConversation(source,'/work',undefined,undefined,{})));
 expect(new Set(taken).size).toBe(remaining.length);
 expect(calls.filter(c=>c.method==='turn/start')).toEqual([]);
});

it('keeps a recently used source warm under eviction pressure and drains concurrent requests',async()=>{
 uniqueStarts=true;
 const ids=Array.from({length:12},()=>crypto.randomUUID());
 await warmFreshCodexConversation(old,'/work',{});
 await Promise.all(ids.map(id=>warmFreshCodexConversation(id,'/work',{})));
 expect(calls.filter(c=>c.method==='thread/start')).toHaveLength(13);
 await warmFreshCodexConversation(old,'/work',{});
 for(let i=0;i<6;i++)await warmFreshCodexConversation(crypto.randomUUID(),'/work',{});
 await vi.waitFor(()=>expect(wss.clients.size).toBeLessThanOrEqual(16));
 startRejection='evicted';
 await expect(prepareFreshCodexConversation(old,'/work',undefined,undefined,{})).resolves.toBeTruthy();
 await expect(prepareFreshCodexConversation(ids[0],'/work',undefined,undefined,{})).rejects.toThrow('evicted');
});

it('prepares the two independent blanks in parallel when idle and joins an in-flight launch',async()=>{
 uniqueStarts=true;
 blockedStarts=[];
 const preparing=warmFreshCodexConversation(old,'/work',{},()=>true,true);
 let simultaneous=0;
 try{
  await vi.waitFor(()=>expect(blockedStarts?.length).toBeGreaterThan(0));
  simultaneous=blockedStarts.length;
  startRejection='duplicated a pending launch';
  const applying=prepareFreshCodexConversation(old,'/work',undefined,undefined,{});
  await vi.waitFor(()=>expect(calls.filter(c=>c.method==='thread/resume'&&c.params.threadId===old)).toHaveLength(2));
  for(const unblock of blockedStarts.splice(0).reverse())unblock();
  await preparing;
  const next=await applying;
  expect(await prepareFreshCodexConversation(next,'/work',undefined,undefined,{})).not.toBe(next);
  expect(simultaneous).toBe(2);
 }finally{for(const unblock of blockedStarts.splice(0))unblock();}
});
it('carries an independent second blank across rapid fresh clicks without sending a turn',async()=>{
 uniqueStarts=true;
 await warmFreshCodexConversation(old,'/work',{},()=>true,true);
 startRejection='cold start blocked';
 const one=await prepareFreshCodexConversation(old,'/work',undefined,undefined,{});
 const two=await prepareFreshCodexConversation(one,'/work',undefined,undefined,{});
 expect(two).not.toBe(one);
 expect(calls.filter(c=>c.method==='thread/start')).toHaveLength(2);
 expect(calls.filter(c=>c.method==='turn/start')).toHaveLength(0);
});

it('checks the blank, queue and persisted turns concurrently before injecting any context',async()=>{
 await warmFreshCodexConversation(old,'/work',{});
 blockBlankRead=true;
 const work=prepareFreshCodexConversation(old,'/work',undefined,undefined,{});
 try{
   await vi.waitFor(()=>expect(calls.some(c=>c.method==='thread/turns/list'&&c.params.threadId===fresh)).toBe(true),{timeout:500});
   expect(calls.some(c=>c.method==='thread/queue/list'&&c.params.threadId===fresh)).toBe(true);
   expect(calls.some(c=>c.method==='thread/inject_items')).toBe(false);
 }finally{blockBlankRead=false;releaseBlankRead?.();releaseBlankRead=undefined;await work;}
});

it('joins only a pending reservation probe, and still checks identity and queue at adoption',async()=>{
 const {probeFresh}=await import('../src/services/agents/codex/fresh-reservation.js');
 await warmFreshCodexConversation(old,'/work',{});
 holdTurns=[];
 let work:Promise<string>|undefined;
 try{
  probeFresh(old);probeFresh(old);
  await vi.waitFor(()=>expect(holdTurns).toHaveLength(1));
  work=prepareFreshCodexConversation(old,'/work',undefined,undefined,{});
  await vi.waitFor(()=>expect(calls.some(c=>c.method==='thread/queue/list'&&c.params.threadId===fresh)).toBe(true));
  expect(calls.some(c=>c.method==='thread/read'&&c.params.threadId===fresh)).toBe(true);
  expect(holdTurns).toHaveLength(1);
  expect(calls.some(c=>c.method==='thread/inject_items')).toBe(false);
 }finally{
  const pending=holdTurns;holdTurns=undefined;
  for(const send of pending)send();
  if(work)expect(await work).toBe(fresh);
 }
});

it('joins the pending probe when staging begins even if settings arrive later',async()=>{
 const {probeFresh}=await import('../src/services/agents/codex/fresh-reservation.js');
 await warmFreshCodexConversation(old,'/work',{});
 const clock=vi.spyOn(performance,'now').mockReturnValue(42);
 try {
  holdTurns=[];
  const pending=probeFresh(old);
  await vi.waitFor(()=>expect(holdTurns).toHaveLength(1));
  const [respond]=holdTurns;
  holdTurns=undefined;
  const stage=prepareFreshCodexConversation(old,'/work',undefined,undefined,{},undefined,undefined,
    {items:[{type:'compaction',encrypted_content:'checkpoint'}]});
  respond();await pending;
  expect(await stage).toBe(fresh);
  expect(calls.filter(c=>c.method==='thread/turns/list')).toHaveLength(1);
  expect(calls.some(c=>c.method==='thread/queue/list'&&c.params.threadId===fresh)).toBe(true);
 }finally{clock.mockRestore();holdTurns=undefined;}
});

it('does not reuse a completed empty-thread probe after materialization',async()=>{
 const {probeFresh}=await import('../src/services/agents/codex/fresh-reservation.js');
 await warmFreshCodexConversation(old,'/work',{});
 await probeFresh(old);
 reservedState='materialized';
 startRejection='cold start blocked';
 await expect(prepareFreshCodexConversation(old,'/work',undefined,undefined,{})).rejects.toThrow('cold start blocked');
 expect(calls.filter(c=>c.method==='thread/turns/list').length).toBeGreaterThanOrEqual(2);
 expect(calls.some(c=>c.method==='thread/inject_items')).toBe(false);
});

it('takes a prepared empty thread once without waiting for another cold start',async()=>{
 await warmFreshCodexConversation(old,'/work',{});
 expect(calls.map(c=>c.method)).toContain('thread/start');
 expect(calls.map(c=>c.method)).not.toContain('thread/inject_items');
 // An unowned blank thread can be reclaimed after a minute of native inactivity.
 await vi.waitFor(()=>expect(wss.clients.size).toBe(1));
 startRejection='cold start blocked';
 expect(await prepareFreshCodexConversation(old,'/work',undefined,undefined,{},'current skills')).toBe(fresh);
 expect(calls.filter(c=>c.method==='thread/start')).toHaveLength(1);
 expect(calls.filter(c=>c.method==='thread/inject_items')).toHaveLength(1);
 expect(calls.filter(c=>c.method==='thread/inject_items').map(c=>c.params.items).flat()[0].content[0].text).toBe('current skills');
 expect(calls.some(c=>c.method==='turn/start')).toBe(false);
 await expect(prepareFreshCodexConversation(old,'/work',undefined,undefined,{})).rejects.toThrow('cold start blocked');
});

it('separates warm probes, settings and durable writes without logging thread or project data',async()=>{
 effort=null;
 await warmFreshCodexConversation(old,'/work',{});
 const log=vi.spyOn(console,'info').mockImplementation(()=>{});
 try{
   await prepareFreshCodexConversation(old,'/work',{model:'model-a',provider:'openai',effort:'high'},undefined,{},'private instructions');
   const details=log.mock.calls.find(([label])=>label==='[Codex fresh]')?.[1];
   expect(details).toMatchObject({warm:true,probes:2,blankReadMs:expect.any(Number),queueMs:expect.any(Number),
     turnsMs:expect.any(Number),settingsMs:expect.any(Number),injectMs:expect.any(Number),verifyMs:expect.any(Number)});
   expect(Object.values(details).every(value=>typeof value==='number'||typeof value==='boolean')).toBe(true);
 }finally{log.mockRestore();}
});

it('applies the explicit toolbar effort to a blank prepared with the implicit engine default',async()=>{
 effort=null;
 await warmFreshCodexConversation(old,'/work',{});
 startRejection='cold start blocked';
 const choice={model:'model-a',provider:'openai',effort:'high'};
 await expect(prepareFreshCodexConversation(old,'/work',choice,undefined,{})).resolves.toBe(fresh);
 expect(calls.find(c=>c.method==='thread/settings/update')?.params).toEqual({threadId:fresh,model:'model-a',effort:'high'});
 expect(calls.filter(c=>c.method==='thread/start')).toHaveLength(1);
});

it.each(['changed','active','queued','used','materialized'] as const)('does not claim or delete a %s reservation',async state=>{
 await warmFreshCodexConversation(old,'/work',{});
 reservedState=state;
 startRejection='cold fallback';
 await expect(prepareFreshCodexConversation(old,'/work',undefined,undefined,{})).rejects.toThrow('cold fallback');
 await closeFreshCodexConversations();
 expect(calls.some(c=>['thread/inject_items','thread/delete','turn/start'].includes(c.method))).toBe(false);
});

it.each(['project','tools','account','expiry'] as const)('retires an unused reservation after a change to %s',async change=>{
 await Promise.all([warmFreshCodexConversation(old,'/work',{}),warmFreshCodexConversation(old,'/work',{})]);
 expect(calls.filter(c=>c.method==='thread/start')).toHaveLength(1);
 if(change==='expiry')vi.spyOn(Date,'now').mockReturnValue(Date.now()+31*60_000);
 startRejection='cold fallback';
 const start=()=>prepareFreshCodexConversation(old,change==='project'?'/other':'/work',undefined,undefined,
   change==='tools'?{EXAMPLE:'updated'}:{});
 const attempt=change==='account'?runInCodexEngine({socket:join(dir,'s'),environmentId:'account:other'},start):start();
 await expect(attempt).rejects.toThrow('cold fallback');
 await closeFreshCodexConversations();
 expect(calls.filter(c=>c.method==='thread/delete').map(c=>c.params.threadId)).toEqual([fresh]);
 expect(calls.some(c=>c.method==='thread/inject_items')).toBe(false);
});

it('drops cancelled preparation, never launches on lost permission, releases a blank on shutdown',async()=>{
 await warmFreshCodexConversation(old,'/work',{},()=>false);
 expect(calls.some(c=>c.method==='thread/start')).toBe(false);
 const pending=warmFreshCodexConversation(old,'/work',{});
 forgetFreshCodexConversation(old);
 await pending;
 expect(calls.some(c=>c.method==='thread/start')).toBe(false);
 await warmFreshCodexConversation(old,'/work',{});
 await closeFreshCodexConversations();
 await vi.waitFor(()=>expect(wss.clients.size).toBe(0));
 expect(calls.filter(c=>c.method==='thread/delete').map(c=>c.params.threadId)).toEqual([fresh]);
});

it('keeps unchanged settings on a loaded model and rechecks explicit tier preferences',async()=>{
 const preference={model:'model-a',provider:'openai',effort:'high'};
 await prepareCodexModelRecovery(old,preference);
 expect(calls.filter(c=>c.method==='thread/settings/update')).toHaveLength(0);
 expect(calls.filter(c=>c.method==='thread/read')).toHaveLength(1);
 tier='default';
 await prepareCodexModelRecovery(old,{...preference,service_tier:'default'});
 expect(calls.some(c=>c.method==='thread/resume')).toBe(true);
 expect(calls.filter(c=>c.method==='thread/settings/update')).toHaveLength(0);
 tier='priority';
 await expect(prepareCodexModelRecovery(old,{...preference,service_tier:'default'})).rejects.toThrow('Fast');
 expect(calls.filter(c=>c.method==='thread/settings/update')).toHaveLength(1);
});

it('warms a cold managed binding using its own model and tool environment, without injecting a turn',async()=>{
 coldSource='cold';
 syncStandbySources(new Set([old]));
 const tools={TEST_SCOPE:'owner'};
 await warmFreshCodexConversation(old,'/work',tools);
 expect(standbyCoverage()).toEqual({target:1,ready:1});
 const resumes=calls.filter(c=>c.method==='thread/resume');
 expect(resumes).toHaveLength(1);
 expect(resumes[0].params).toMatchObject({threadId:old,model:'model-a',excludeTurns:true,
   config:{model_reasoning_effort:'high',shell_environment_policy:{set:tools}}});
 expect(calls.filter(c=>['turn/start','thread/inject_items'].includes(c.method))).toEqual([]);
});

it('never wakes an unregistered source or adopts a changed recovery receipt',async()=>{
 coldSource='mismatch';
 await warmFreshCodexConversation(old,'/work',{});
 expect(calls.some(c=>c.method==='thread/resume')).toBe(false);
 syncStandbySources(new Set([old]));
 await warmFreshCodexConversation(old,'/work',{});
 expect(calls.some(c=>c.method==='thread/resume')).toBe(true);
 expect(calls.some(c=>c.method==='thread/start')).toBe(false);
 expect(standbyCoverage()).toEqual({target:1,ready:0});
 expect(standbyGaps()).toEqual({recovery:1});
 syncStandbySources(new Set());
 expect(standbyGaps()).toEqual({});
});

it('prepares an explicitly selected model in the background before a managed switch',async()=>{
 syncStandbySources(new Set([old]));
 const preference={model:'model-a',provider:'openai',effort:'high'};
 const start=()=>prepareFreshCodexConversation(old,'/work',preference,undefined,{});
 const starts=calls.filter(call=>call.method==='thread/start').length;
 expect(starts).toBe(0);
 await warmFreshCodexConversation(old,'/work',{},()=>true,false,preference);
 expect(standbyCoverage()).toEqual({target:1,ready:1});
 expect(await start()).toBe(fresh);
 expect(calls.filter(call=>call.method==='thread/start')).toHaveLength(1);
});
