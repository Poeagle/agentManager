import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {createServer,type Server} from 'http';
import {WebSocketServer} from 'ws';
import {mkdtempSync,rmSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import {compactCodexConversation,prepareFreshCodexConversation,releaseCodexConversation} from '../src/services/agents/codex/actions.js';
import {prepareCodexModelRecovery, readCodexModels, refreshCodexLaunchCatalogs, validateModelPreference} from '../src/services/agents/codex/controls.js';
import {createStreamingCodexThread} from '../src/services/agents/codex/stream.js';
import {runInCodexEngine} from '../src/services/agents/codex/engine-context.js';
import {AgentAccountHandoffError} from '../src/services/agents/submission.js';
let server:Server,wss:WebSocketServer,dir:string,calls:{method:string;params:any}[],active:boolean,systemError:boolean;
let emptyCatalog:boolean,authType:string,startRejection:string|undefined;
let holdCatalog: boolean;
const old='019ff001-1111-7111-8111-111111111111',fresh='019ff001-2222-7222-8222-222222222222';
beforeEach(async()=>{dir=mkdtempSync(join(tmpdir(),'native-actions-'));vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET',join(dir,'s'));calls=[];active=false;systemError=false;emptyCatalog=false;authType='chatgpt';startRejection=undefined;holdCatalog=false;server=createServer();wss=new WebSocketServer({server});wss.on('connection',ws=>ws.on('message',bytes=>{const f=JSON.parse(bytes.toString());if(!f.id)return;calls.push(f);const thread={id:f.params.threadId||fresh,status:{type:active?'active':systemError?'systemError':'idle'},model:'model-a',reasoningEffort:'high',modelProvider:'openai'};let result:any={};if(f.method==='config/read')result={config:{model_provider:'openai',model:'model-a'}};if(f.method==='account/read')result={account:{type:authType}};
if(f.method==='model/list'&&holdCatalog)return;
if(f.method==='model/list')result={data:emptyCatalog?[]:[{model:'model-a',displayName:'Model A',supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'}]};if(f.method==='thread/read')result={thread};if(f.method==='thread/resume')result={thread,approvalPolicy:'on-request',sandbox:{type:'readOnly',networkAccess:false},runtimeWorkspaceRoots:['/work']};if(f.method==='thread/start'&&startRejection){ws.send(JSON.stringify({id:f.id,error:{message:startRejection}}));return;}
if(f.method==='thread/start')result={thread:{id:fresh}};ws.send(JSON.stringify({id:f.id,result}));}));await new Promise<void>(r=>server.listen(join(dir,'s'),r));});
afterEach(async()=>{for(const ws of wss.clients)ws.terminate();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));vi.restoreAllMocks();vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});});
it('uses native compaction only when idle',async()=>{await compactCodexConversation(old);expect(calls.map(c=>c.method)).toContain('thread/compact/start');expect(calls.map(c=>c.method)).not.toContain('turn/start');active=true;await expect(compactCodexConversation(old)).rejects.toThrow('当前任务');expect(calls.filter(c=>c.method==='thread/compact/start')).toHaveLength(1);});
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
