import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createServer,type Server} from 'http';
import {mkdtempSync,rmSync} from 'fs';
import {tmpdir} from 'os';
import {join} from 'path';
import {WebSocketServer,type WebSocket} from 'ws';
import {invalidateCodexPlatformSkills,createStreamingCodexThread,interruptStreamingCodexThread,configureStreamingPlatformSkills,notifyStreamingKnowledge,submitStreamingCodexInput,observeCodexConversation,type ConversationStreamFrame} from '../src/services/agents/codex/stream.js';
import {codexNativeChildren} from '../src/services/agents/codex/native-children.js';
import {compactCodexConversation} from '../src/services/agents/codex/actions.js';
import {conversationMessageId} from '../src/services/conversation-reader.js';
import {AGENT_FEEDBACK_PROMPT} from '../src/services/agent-feedback.js';
import {createTestDatabase} from './helpers/database.js';
import {historyTarget,omittedHistoryItems} from '../src/services/agents/codex/history-compatibility.js';
import {runInCodexEngine} from '../src/services/agents/codex/engine-context.js';

let server:Server,wss:WebSocketServer,peer:WebSocket,dir:string,stop:(()=>void)|undefined;
let submissions:any[],requests:string[],frames:ConversationStreamFrame[],loaded:boolean;
let active=false,oversizedSummary=false,dropDispatch=false;
let missingThread=false,persistFailure=false,preparationDisconnects=0;
let humanRequests:any[]=[],humanResponses:any[]=[];
let baselineItems:any[]=[];
let baselineFailure:any=null;
let queueEntries:any[]=[],turnStartFailure:string|null=null,queueAddFailure:string|null=null;
let requestParams: Array<{method:string;params:any}> = [];
beforeEach(async()=>{
  missingThread=false;persistFailure=false;preparationDisconnects=0;dir=mkdtempSync(join(tmpdir(),'chat-stream-'));const path=join(dir,'sock');vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET',path);
  server=createServer();wss=new WebSocketServer({server});submissions=[];requests=[];frames=[];loaded=true;active=false;baselineItems=[];baselineFailure=null;queueEntries=[];turnStartFailure=null;queueAddFailure=null;humanRequests=[];humanResponses=[];requestParams=[];oversizedSummary=false;dropDispatch=false;
  wss.on('connection',socket=>{
    peer=socket;socket.on('message',bytes=>{
      const frame=JSON.parse(bytes.toString());const {id,method,params}=frame;if(!method){humanResponses.push(frame);return;}requests.push(method);requestParams.push({method,params});if(method==='thread/resume')for(const request of humanRequests)socket.send(JSON.stringify(request));if(method==='turn/start'||method==='turn/steer')submissions.push(params);if(!id) return;
      if(method==='thread/read'&&preparationDisconnects>0){preparationDisconnects--;socket.terminate();return;}
      if(method==='thread/read'&&missingThread){socket.send(JSON.stringify({id,error:{message:`thread not loaded: ${params.threadId}`,code:-32600}}));return;}
      if(method==='thread/inject_items'&&persistFailure){socket.send(JSON.stringify({id,error:{message:'Storage unavailable',code:-32600}}));return;}
      if(method==='turn/steer'&&active&&baselineItems.some(item=>item.type==='contextCompaction'&&item.status!=='completed')){socket.send(JSON.stringify({id,error:{message:'cannot steer a compact turn',code:-32600}}));return;}
      const submissionFailure=method==='thread/queue/add'?queueAddFailure:method==='turn/start'||method==='turn/steer'?turnStartFailure:null;
      if(submissionFailure){socket.send(JSON.stringify({id,error:{message:submissionFailure,code:-32600}}));return;}
      if((method==='turn/start'||method==='turn/steer')&&dropDispatch){socket.terminate();return;}
      if(method==='thread/queue/add')queueEntries.push({id:`queued-${queueEntries.length}`,clientUserMessageId:params.clientUserMessageId,input:params.input});
      if(method==='thread/queue/add'||method==='thread/queue/list'){socket.send(JSON.stringify({id,result:method==='thread/queue/add'?{queuedSubmission:queueEntries.at(-1)}:{data:queueEntries}}));return;}
      const result=method==='turn/steer'?{turnId:params.expectedTurnId}:method==='thread/start'?{thread:{id:'019ff001-8888-7888-8888-888888888888'}}:method==='thread/resume'?{thread:{id:params.threadId,status:{type:'idle'}}}:method==='thread/read'?{thread:{status:{type:active?'active':loaded?'idle':'notLoaded'}}}:method==='thread/items/list'?{data:[{item:{type:'userMessage',clientId:'long-receipt'}}],nextCursor:null}:method==='thread/turns/list'?{data:active?[{id:'turn',status:'inProgress',items:params.itemsView==='notLoaded'&&baselineItems[0]?.id==='paged'?[]:params.itemsView==='summary'&&!oversizedSummary?baselineItems.map(item=>{const {aggregatedOutput,...summary}=item;return summary;}):baselineItems}]:baselineFailure?[{id:'turn',status:'failed',error:baselineFailure,completedAt:baselineFailureCompletedAt,items:[]}]:[]}:{};
      socket.send(JSON.stringify({id,result}));
    });
  });
  await new Promise<void>(resolve=>server.listen(path,resolve));
});
afterEach(async()=>{stop?.();stop=undefined;for(const client of wss.clients) client.terminate();await new Promise<void>(resolve=>wss.close(()=>resolve()));await new Promise<void>(resolve=>server.close(()=>resolve()));vi.unstubAllEnvs();rmSync(dir,{recursive:true,force:true});});
let baselineFailureCompletedAt = 1793340000;
const send=(method:string,params:unknown)=>peer.send(JSON.stringify({method,params}));
describe('native Codex conversation streaming',()=>{
  it('updates the workspace of a loaded channel thread on the next turn without changing regular threads',async()=>{
    const cwd=join(dir,'workspaces','web');
    await submitStreamingCodexInput('thread','test','channel',[],undefined,false,false,undefined,undefined,undefined,cwd);
    await submitStreamingCodexInput('another','test','regular');
    expect(submissions[0]).toMatchObject({threadId:'thread',cwd});
    expect(submissions[1]).not.toHaveProperty('cwd');
  });
  it('learns a definitive rejection for the original turn model exactly once without resubmitting',async()=>{
    const db=createTestDatabase();
    try {
      const engine={socket:join(dir,'sock'),environmentId:'provider:test',provider:'test'};
      const original=historyTarget(engine.environmentId,engine.provider,'one');
      stop=runInCodexEngine(engine,()=>observeCodexConversation('thread',frame=>frames.push(frame)));
      await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
      const update=(model:string)=>send('thread/settings/updated',{threadId:'thread',threadSettings:{model}});
      update('one');
      send('turn/started',{threadId:'thread',turn:{id:'turn'}});
      update('two');
      const error={message:JSON.stringify({error:{type:'invalid_request_error',message:'unsupported upstream content block "reasoning_text"; input was not sent upstream'}})};
      send('error',{threadId:'thread',turnId:'turn',error,willRetry:true});
      await vi.waitFor(()=>expect(frames.some(frame=>frame.type==='snapshot'&&frame.native_retry)).toBe(true));
      expect(omittedHistoryItems(original,false)).toEqual([]);
      send('error',{threadId:'thread',turnId:'turn',error,willRetry:false});
      send('turn/completed',{threadId:'thread',turn:{id:'turn',status:'failed',error}});
      await vi.waitFor(()=>expect(omittedHistoryItems(original,false)).toEqual(['reasoning_text']));
      expect(omittedHistoryItems(historyTarget(engine.environmentId,engine.provider,'two'),false)).toEqual([]);
      expect(submissions).toEqual([]);
    }finally{stop?.();stop=undefined;db.cleanup();}
  });
  it('passes only the new thread shell its tab credential and retains model settings',async()=>{
    await createStreamingCodexThread('/project','initial',{model:'chosen',effort:'high'},undefined,{
      AGENT_MANAGER_COLLABORATION_SESSION:'private-fixture',
      AGENT_MANAGER_MCP_URL:'http://127.0.0.1:1/api/agent-docs/mcp',
    }, 'Discover agent-docs');
    const started=requestParams.find(entry=>entry.method==='thread/start')!.params;
    expect(started).toMatchObject({config:{
      model_reasoning_effort:'high',shell_environment_policy:{set:{AGENT_MANAGER_COLLABORATION_SESSION:'private-fixture'}},
      'mcp_servers.agent_manager': {url:'http://127.0.0.1:1/api/agent-docs/mcp',http_headers:{Authorization:'Bearer private-fixture'}},
    }});
    expect(requestParams.find(entry=>entry.method==='thread/inject_items')?.params.items[0].content[0].text).toBe('Discover agent-docs');
    expect(JSON.stringify(submissions)).not.toContain('private-fixture');
    await createStreamingCodexThread('/project','unbound',{model:'chosen'});
    const unbound=requestParams.filter(entry=>entry.method==='thread/start').at(-1)!.params;
    expect(unbound.config).not.toHaveProperty(['mcp_servers.agent_manager']);
  });
  it('signals changes for both Codex subagent event formats on the observed root', async () => {
    const changed = vi.fn();
    const unsubscribe = codexNativeChildren.subscribe({nativeId: 'thread', session: {}, projectPath: null}, changed);
    try {
      stop = observeCodexConversation('thread', frame => frames.push(frame));
      await vi.waitFor(() => expect(requests).toContain('thread/turns/list'));
      send('item/completed', {threadId: 'unrelated', turnId: 'turn', item: {type: 'subAgentActivity', kind: 'started'}});
      send('item/completed', {threadId: 'thread', turnId: 'turn', item: {type: 'collabAgentToolCall', tool: 'spawnAgent'}});
      send('item/completed', {threadId: 'thread', turnId: 'turn', item: {type: 'subAgentActivity', kind: 'completed'}});
      await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    } finally { unsubscribe(); }
  });
  it('streams bounded tool previews with their progress boundary, without inserting tool output into messages',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));
    await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    send('turn/started',{threadId:'thread',turn:{id:'turn'}});
    send('item/completed',{threadId:'thread',turnId:'turn',item:{id:'fourth',type:'agentMessage',phase:'commentary',text:'Fourth update'}});
    send('item/started',{threadId:'thread',turnId:'turn',item:{id:'tool',type:'commandExecution',command:'npm test',source:'unifiedExecStartup'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({activities:[{id:'tool',status:'running',tool_name:'exec_command',after_message_id:conversationMessageId('turn','assistant','fourth')}]}));
    send('item/commandExecution/outputDelta',{threadId:'thread',turnId:'turn',itemId:'tool',delta:'Compiling… token=private-'});
    send('item/commandExecution/outputDelta',{threadId:'thread',turnId:'turn',itemId:'tool',delta:'secret'});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({activities:[{after_message_id:conversationMessageId('turn','assistant','fourth'),turn_id:'turn',result_preview:'Compiling… token=[隐藏]'}]}));
    send('item/commandExecution/outputDelta',{threadId:'thread',turnId:'wrong',itemId:'tool',delta:'WRONG_TURN'});
    send('item/completed',{threadId:'thread',turnId:'turn',item:{id:'tool',type:'commandExecution',command:'npm test',status:'completed',aggregatedOutput:'All tests passed'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({activities:[{status:'completed',tool_name:'exec_command',result_preview:'All tests passed',after_message_id:conversationMessageId('turn','assistant','fourth')}]}));
    const messages=frames.flatMap(frame=>frame.type==='snapshot'?frame.messages:[]);
    expect(JSON.stringify(messages)).not.toMatch(/Compiling|All tests passed|private-secret|WRONG_TURN/);
    send('item/completed',{threadId:'thread',turnId:'turn',item:{id:'fifth',type:'agentMessage',phase:'commentary',text:'Fifth update'}});
    send('item/started',{threadId:'thread',turnId:'turn',item:{id:'next',type:'mcpToolCall',server:'tools',tool:'exec',arguments:{action:'check',apiKey:'private-credential'}}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({activities:[{id:'tool'},{id:'next',tool_name:'exec',
      arguments_preview:JSON.stringify({action:'check',apiKey:'[隐藏]'},null,2),after_message_id:conversationMessageId('turn','assistant','fifth')}]}));
    send('item/completed',{threadId:'thread',turnId:'turn',item:{id:'next',type:'mcpToolCall',server:'tools',tool:'exec',
      status:'completed',result:{content:[{type:'text',text:'{"checked":true}'}]}}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({activities:[{id:'tool'},{id:'next',status:'completed',
      arguments_preview:expect.stringContaining('"action": "check"'),result_preview:JSON.stringify({checked:true},null,2)}]}));
    expect(JSON.stringify(frames)).not.toContain('private-credential');
  });
  it('keeps a durable progress completion time across attach and later tool completions',async()=>{
    const completed=Date.now()-61000;
    active=true;baselineItems=[{type:'agentMessage',id:'previous-progress',text:'已完成的进展',phase:'commentary',startedAtMs:completed-1500,completedAtMs:completed},{type:'commandExecution',id:'next-tool',command:'true',status:'inProgress'}];
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({messages:[{timestamp:new Date(completed).toISOString(),streaming:false}]}));
    send('item/completed',{threadId:'thread',turnId:'turn',completedAtMs:Date.now(),item:{type:'commandExecution',id:'next-tool',command:'true',status:'completed'}});
    await vi.waitFor(()=>expect((frames.at(-1) as any).activities.at(-1).status).toBe('completed'));
    expect((frames.at(-1) as any).messages[0].timestamp).toBe(new Date(completed).toISOString());
  });
  it('records assistant completion time rather than its start timestamp',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    send('turn/started',{threadId:'thread',turn:{id:'work'}});
    const started=Date.now()-5000,completed=Date.now();
    send('item/started',{threadId:'thread',turnId:'work',startedAtMs:started,item:{type:'agentMessage',id:'progress',phase:'commentary',text:'正在核查'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({messages:[{streaming:true}]}));
    send('item/completed',{threadId:'thread',turnId:'work',startedAtMs:started,completedAtMs:completed,item:{type:'agentMessage',id:'progress',phase:'commentary',text:'核查完成'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({messages:[{streaming:false,timestamp:new Date(completed).toISOString()}]}));
  });
  it('preserves an already completed compaction timestamp and duration when later work ends',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    const start=Date.now()-20000,end=start+1000;
    send('turn/started',{threadId:'thread',turn:{id:'work'}});
    send('item/completed',{threadId:'thread',turnId:'work',item:{id:'done-compact',type:'contextCompaction',startedAtMs:start,completedAtMs:end,durationMs:1000}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({compaction:{completed_at:new Date(end).toISOString(),duration_ms:1000}}));
    send('turn/completed',{threadId:'thread',turn:{id:'work',status:'completed',completedAt:Date.now()/1000}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({busy:false,compaction:{completed_at:new Date(end).toISOString(),duration_ms:1000}}));
  });
  it('flushes accepted queued user echoes before a rapid next turn clears the batch',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    for(const id of ['one','two']){send('turn/started',{threadId:'thread',turn:{id}});send('item/completed',{threadId:'thread',turnId:id,item:{type:'userMessage',id:`user-${id}`,clientId:id,content:[{type:'text',text:id}]}});send('turn/completed',{threadId:'thread',turn:{id,status:'completed'}});}
    await vi.waitFor(()=>{for(const id of ['one','two'])expect(frames.some(f=>f.type==='snapshot'&&f.messages.some(m=>m.client_id===id))).toBe(true);});
  });
  it('accepts messages during compaction into the native queue once and retains image inputs',async()=>{
    active=true;baselineItems=[{id:'compact',type:'contextCompaction'}];const image={kind:'image' as const,name:'image.png',path:'/tmp/image.png'};
    const [first,repeat]=await Promise.all([submitStreamingCodexInput('thread','after compaction','same-client',[image]),submitStreamingCodexInput('thread','after compaction','same-client',[image])]);expect(first).toBe('queued');expect(repeat).toBe('queued');expect(requests.filter(m=>m==='thread/queue/add')).toHaveLength(1);expect(requests).not.toContain('turn/start');expect(queueEntries[0]).toMatchObject({clientUserMessageId:'same-client',input:[{type:'text',text:'after compaction[Image #1]'},{type:'localImage',path:image.path}]});
    await submitStreamingCodexInput('thread','second','second-client');expect(queueEntries.map(q=>q.input[0].text)).toEqual(['after compaction[Image #1]','second']);
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(frames.some(frame=>frame.type==='queue'&&frame.messages.length===2&&frame.messages[0].queued)).toBe(true));
    queueEntries=[];send('thread/queue/changed',{threadId:'thread'});await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'queue',messages:[]}));
  });
  it('handles the compaction-start race through the queue but never retries an unrelated rejection as another input',async()=>{
    turnStartFailure='Thread is busy compacting context';expect(await submitStreamingCodexInput('thread','one','race-client')).toBe('queued');expect(queueEntries).toHaveLength(1);
    turnStartFailure='Model access rejected';await expect(submitStreamingCodexInput('thread','two','rejected-client')).rejects.toThrow('Model access rejected');expect(queueEntries).toHaveLength(1);
    expect(submissions.filter(input=>input.clientUserMessageId==='rejected-client')).toHaveLength(6);
  });
  it('rejects an immediate input that cannot steer during compaction without queueing it', async () => {
    active = true;
    baselineItems = [{ id: 'compact', type: 'contextCompaction' }];
    await expect(submitStreamingCodexInput('thread', 'Urgent handoff', 'handoff-now', [], undefined, false, true))
      .rejects.toMatchObject({ submission: 'rejected' });
    expect(requests).toContain('turn/steer');
    expect(requests).not.toContain('thread/queue/add');
    expect(queueEntries).toHaveLength(0);
  });
  it.each([false, true])('steers running work using a summary without queueing (immediate=%s)',async(immediate)=>{
    active=true;baselineItems=[{type:'userMessage',id:'old',clientId:'previous',content:[]},{type:'commandExecution',id:'huge',aggregatedOutput:'x'.repeat(3*1024*1024)}];
    expect(await submitStreamingCodexInput('thread','insert now','steer-client',[],undefined,false,immediate)).toBe(true);
    expect(requestParams.find(p=>p.method==='thread/turns/list')?.params.itemsView).toBe('summary');
    expect(requestParams.find(p=>p.method==='turn/steer')?.params).toMatchObject({expectedTurnId:'turn',clientUserMessageId:'steer-client',input:[{text:'insert now'}]});
    expect(requests).not.toContain('thread/queue/add');expect(requests).not.toContain('turn/start');
  });
  it('enqueues a scheduled follow-up once without steering or interrupting the active turn', async () => {
    active = true;
    const send = () => submitStreamingCodexInput('thread','run after this turn','scheduled-client',[],undefined,true);
    expect(await Promise.all([send(),send()])).toEqual(['queued','queued']);
    expect(queueEntries).toMatchObject([{clientUserMessageId:'scheduled-client',input:[{type:'text',text:'run after this turn'}]}]);
    expect(requests.filter(method=>method==='thread/queue/add')).toHaveLength(1);
    expect(requests).not.toContain('turn/steer');
    expect(requests).not.toContain('turn/interrupt');
    expect(requests).not.toContain('turn/start');
  });
  it('skips a scheduled follow-up while the native queue is occupied and accepts one after it clears', async () => {
    active = true;
    queueEntries = [{id:'existing',clientUserMessageId:'other-client',input:[{type:'text',text:'Already waiting'}]}];
    const submit = () => submitStreamingCodexInput('thread','Run the scheduled check','next-schedule',[],undefined,true);
    await expect(submit()).rejects.toMatchObject({submission:'rejected',message:'目标 agent 已有排队消息，跳过本次发送'});
    expect(queueEntries).toHaveLength(1);
    expect(queueEntries[0].clientUserMessageId).toBe('other-client');
    expect(requests).not.toContain('thread/queue/add');
    queueEntries = [];
    await expect(submit()).resolves.toBe('queued');
    expect(queueEntries).toMatchObject([{clientUserMessageId:'next-schedule'}]);
  });
  it('uses the existing live turn receipt to insert without reading any history',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(frames.some(frame=>frame.type==='snapshot')).toBe(true));
    send('turn/started',{threadId:'thread',turn:{id:'running-now',status:'inProgress'}});await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({busy:true,turn_id:'running-now'}));
    requestParams=[];requests=[];expect(await submitStreamingCodexInput('thread','right now','live-insert')).toBe(true);
    expect(requestParams.find(p=>p.method==='turn/steer')?.params.expectedTurnId).toBe('running-now');expect(requests).not.toContain('thread/turns/list');expect(requests).not.toContain('thread/read');
  });
  it('recovers the first brief send on a fresh native thread after a preparation disconnect',async()=>{
    const id=await createStreamingCodexThread('/project','');
    requests=[];preparationDisconnects=1;
    const results=await Promise.all([
      submitStreamingCodexInput(id,'brief context','brief-first'),
      submitStreamingCodexInput(id,'brief context','brief-first'),
    ]);
    expect(results).toEqual([true,true]);
    expect(requests.filter(method=>method==='thread/read')).toHaveLength(2);
    expect(requests).not.toContain('thread/start');
    expect(submissions).toEqual([{threadId:id,clientUserMessageId:'brief-first',input:[{type:'text',text:'brief context',text_elements:[]}]}]);
  });
  it('stops after five preparation retries if the engine is still unavailable',async()=>{
    preparationDisconnects=6;
    await expect(submitStreamingCodexInput('thread','draft','prep-unreachable')).rejects.toMatchObject({submission:'rejected'});
    expect(requests.filter(method=>method==='thread/read')).toHaveLength(6);
    expect(submissions).toEqual([]);
  });
  it('finds a receipt through item pages when a turn summary exceeds the socket limit',async()=>{
    active=true;oversizedSummary=true;baselineItems=[{type:'commandExecution',id:'paged',aggregatedOutput:'x'.repeat(3*1024*1024)}];
    await expect(submitStreamingCodexInput('long-thread','received','long-receipt')).resolves.toBe(true);
    expect(requests).toContain('thread/items/list');
    expect(submissions).toHaveLength(0);
  });
  it('reports a preparation disconnect as unsent and a post-dispatch disconnect as unknown',async()=>{
    active=true;oversizedSummary=true;baselineItems=[{type:'commandExecution',id:'large',aggregatedOutput:'x'.repeat(3*1024*1024)}];
    await expect(submitStreamingCodexInput('thread','not sent','prep-client')).rejects.toMatchObject({submission:'rejected'});expect(submissions).toHaveLength(0);
    requests=[];oversizedSummary=false;baselineItems=[];dropDispatch=true;
    await expect(submitStreamingCodexInput('thread','ambiguous','dispatch-client')).rejects.toMatchObject({submission:'unknown'});expect(submissions).toHaveLength(1);expect(requests.filter(method=>method==='initialize')).toHaveLength(6);expect(requests).not.toContain('thread/queue/add');
    await expect(submitStreamingCodexInput('thread','ambiguous','dispatch-client')).rejects.toMatchObject({submission:'unknown'});
    expect(submissions).toHaveLength(1);
    expect(requests.filter(method=>method==='initialize')).toHaveLength(6);
  },9000);
  it('skips same-account retries after a definitive subscription quota rejection',async()=>{
    turnStartFailure="You've hit your usage limit.";
    await expect(submitStreamingCodexInput('thread','continue','quota-client')).rejects.toMatchObject({code:'usage_limit_exceeded'});
    expect(submissions).toHaveLength(1);
  });
  it.each(['turn/start', 'turn/steer', 'thread/queue/add'])('returns a definitive account model rejection from %s', async method => {
    active=method==='turn/steer';
    const rejection="The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account.";
    if(method==='thread/queue/add')queueAddFailure=rejection;
    else turnStartFailure=rejection;
    await expect(submitStreamingCodexInput('thread','continue','model-client',[],undefined,method==='thread/queue/add'))
      .rejects.toMatchObject({code:'account_model_unsupported',submission:'rejected'});
    expect(requests.filter(request=>request===method)).toHaveLength(1);
  });
  it('recovers a lost submission receipt from the native turn without dispatching again',async()=>{
    active=true;dropDispatch=true;
    const input=submitStreamingCodexInput('thread','continue','late-receipt');
    await vi.waitFor(()=>expect(submissions).toHaveLength(1));
    baselineItems=[{type:'userMessage',clientId:'late-receipt'}];
    await expect(input).resolves.toBe(true);
    expect(submissions).toHaveLength(1);
  });
  it('streams compaction start, real token usage and completion without model text or extra requests',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    send('turn/started',{threadId:'thread',turn:{id:'compact'}});send('item/started',{threadId:'thread',turnId:'compact',item:{id:'compact-item',type:'contextCompaction'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',busy:true,stage:'tools',messages:[],compaction:{id:'compact-item',status:'running'}}));
    send('thread/tokenUsage/updated',{threadId:'other',tokenUsage:{private:'PRIVATE'}});
    send('thread/tokenUsage/updated',{threadId:'thread',tokenUsage:{total:{totalTokens:1000000,private:'PRIVATE'},last:{totalTokens:2000,inputTokens:1800},modelContextWindow:40000,private:'PRIVATE'}});
    await vi.waitFor(()=>expect(frames.some(frame=>frame.type==='usage'&&frame.usage.last.total_tokens===2000)).toBe(true));expect(JSON.stringify(frames)).not.toContain('PRIVATE');
    send('item/completed',{threadId:'thread',turnId:'compact',item:{id:'compact-item',type:'contextCompaction'}});send('turn/completed',{threadId:'thread',turn:{id:'compact',status:'completed'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({busy:false,compaction:{status:'completed',duration_ms:expect.any(Number)}}));expect(requests).not.toContain('turn/start');
  });
  it('restores active compaction on reconnect and distinguishes an interrupted compaction from success',async()=>{
    active=true;baselineItems=[{id:'compact-item',type:'contextCompaction'}];stop=observeCodexConversation('thread',frame=>frames.push(frame));
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({busy:true,compaction:{status:'running',started_at:null}}));
    send('turn/completed',{threadId:'thread',turn:{id:'turn',status:'interrupted'}});await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({busy:false,compaction:{status:'interrupted'}}));
  });
  it('pushes only changed allowlisted usage for this thread and releases a stale busy state after compaction',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));
    await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    const params={threadId:'thread',turnId:'turn',tokenUsage:{total:{totalTokens:900000,inputTokens:800000,cachedInputTokens:790000},last:{totalTokens:2400,inputTokens:2200,cachedInputTokens:2100},modelContextWindow:40000,private:'PRIVATE_DATA'}};
    send('thread/tokenUsage/updated',{...params,threadId:'other'});send('thread/tokenUsage/updated',params);send('thread/tokenUsage/updated',params);
    await vi.waitFor(()=>expect(frames.filter(frame=>frame.type==='usage')).toHaveLength(1));
    expect(frames.find(frame=>frame.type==='usage')).toMatchObject({native_id:'thread',usage:{last:{total_tokens:2400,cached_input_tokens:2100},window:40000}});
    expect(JSON.stringify(frames)).not.toContain('PRIVATE_DATA');
    send('turn/started',{threadId:'thread',turn:{id:'compaction'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',busy:true}));
    send('thread/status/changed',{threadId:'thread',status:{type:'idle'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',busy:false,stage:'idle'}));
    expect(requests).not.toContain('turn/start');
  });
  it('checks native state on completed compaction but never marks automatic compaction as an idle task',async()=>{
    active=true;stop=observeCodexConversation('thread',frame=>frames.push(frame));
    await vi.waitFor(()=>expect(frames.some(frame=>frame.type==='snapshot')).toBe(true));
    send('turn/started',{threadId:'thread',turn:{id:'working'}});
    send('item/completed',{threadId:'thread',turnId:'working',item:{type:'contextCompaction',id:'compact'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',busy:true}));
    active=false;send('thread/compacted',{threadId:'thread',turnId:'working'});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',busy:false}));
  });
  it('forwards native settings immediately without leaking other thread settings or private fields',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    send('thread/settings/updated',{threadId:'other',threadSettings:{model:'private',effort:'high'}});
    send('thread/settings/updated',{threadId:'thread',threadSettings:{model:'chosen',effort:'medium',private:'PRIVATE'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toEqual({type:'settings',model:'chosen',effort:'medium'}));
    expect(JSON.stringify(frames)).not.toContain('PRIVATE');expect(submissions).toHaveLength(0);
  });
  it('streams nonblocking question metadata on the actual AgentMessage item without creating a blocking RPC request',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    const questions=[{title:'想去哪里？',options:['太空','深海','森林']}];
    send('turn/started',{threadId:'thread',turn:{id:'turn'}});
    send('item/completed',{threadId:'thread',turnId:'turn',item:{type:'agentMessage',id:'call-question',phase:'final_answer',text:'想去哪里？',delivery:'async',questions}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',interactions:[],messages:[{id:conversationMessageId('turn','assistant','call-question'),async_questions:questions}]}));
    send('turn/completed',{threadId:'thread',turn:{id:'turn',status:'completed'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({busy:false,messages:[{async_questions:questions,streaming:false}]}));
  });
  it('streams an async notice as progress and keeps the real Final in the same turn',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));
    await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    const turnId='with-async-notice';
    send('turn/started',{threadId:'thread',turn:{id:turnId}});
    send('item/completed',{threadId:'thread',turnId,item:{
      type:'agentMessage',id:'notice',phase:'final_answer',delivery:'async',text:'执行中说明',
    }});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({busy:true,stage:'tools',messages:[
      {id:conversationMessageId(turnId,'assistant','notice'),phase:'commentary',text:'执行中说明'},
    ]}));
    send('item/completed',{threadId:'thread',turnId,item:{
      type:'agentMessage',id:'answer',phase:'final_answer',text:'正式答复',
    }});
    await vi.waitFor(()=>expect(frames.at(-1)?.messages?.at(-1)).toMatchObject({phase:'final',text:'正式答复'}));
    send('turn/completed',{threadId:'thread',turn:{id:turnId,status:'completed'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({busy:false}));
  });
  it('replays genuine native questions on resume and answers exactly once on the subscribed socket',async()=>{
    const native={id:3,method:'item/tool/requestUserInput',params:{threadId:'thread',turnId:'turn',itemId:'ask',isBlocking:true,questions:[{id:'q',header:'范围',question:'选择部署范围',isOther:false,isSecret:false,options:[{label:'试用',description:'隔离环境'},{label:'正式',description:'日常环境'}]}]}};
    humanRequests=[native];
    const observer=observeCodexConversation('thread',frame=>frames.push(frame));stop=observer;
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',interactions:[{id:'3',kind:'question',submitted:false}]}));
    expect(requests).toContain('thread/turns/list'); // Native request id collides with our resume RPC id.
    expect(()=>observer.respond('3',{answers:{q:{answers:['伪造']}}})).toThrow('提供的选项');
    observer.respond('3',{answers:{q:{answers:['试用']}}});
    expect(()=>observer.respond('3',{answers:{q:{answers:['正式']}}})).toThrow('已提交');
    await vi.waitFor(()=>expect(humanResponses).toEqual([{id:3,result:{answers:{q:{answers:['试用']}}}}]));
    send('serverRequest/resolved',{threadId:'other',requestId:3});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({interactions:[{submitted:true}]}));
    send('serverRequest/resolved',{threadId:'thread',requestId:3});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({interactions:[]}));
    expect(()=>observer.respond('3',{answers:{q:{answers:['试用']}}})).toThrow('失效');
    expect(requests).not.toContain('turn/start');
  });
  it('restores still-pending approvals after reconnect, and never turns text or another thread into controls',async()=>{
    humanRequests=[{id:'approval',method:'item/commandExecution/requestApproval',params:{threadId:'thread',turnId:'turn',command:'echo test',cwd:'/project'}}];
    let observer=observeCodexConversation('thread',frame=>frames.push(frame));stop=observer;
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({interactions:[{id:'"approval"',kind:'command'}]}));
    observer();observer=observeCodexConversation('thread',frame=>frames.push(frame));stop=observer;
    await vi.waitFor(()=>expect(requests.filter(m=>m==='thread/resume')).toHaveLength(2));
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({interactions:[{submitted:false}]}));
    peer.send(JSON.stringify({id:8,method:'item/tool/requestUserInput',params:{threadId:'other',turnId:'turn',questions:[{id:'q',question:'private'}]}}));
    observer.respond('"approval"',{decision:'decline'});
    await vi.waitFor(()=>expect(humanResponses).toEqual([{id:'approval',result:{decision:'decline'}}]));
    send('turn/completed',{threadId:'thread',turn:{id:'turn',status:'completed'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({interactions:[]}));
  });
  it('shows a public failure immediately, stops streaming, and deduplicates its completion echo',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    send('turn/started',{threadId:'thread',turn:{id:'turn'}});
    send('item/started',{threadId:'thread',turnId:'turn',item:{type:'agentMessage',id:'progress',phase:'commentary',text:'正在处理'}});
    const error={message:'Selected model is at capacity. Please try a different model.',codexErrorInfo:'serverOverloaded',additionalDetails:'PRIVATE'};
    send('error',{threadId:'other',turnId:'turn',error,willRetry:false});
    send('error',{threadId:'thread',turnId:'turn',error,willRetry:false});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',busy:false,stage:'idle',messages:[{text:'正在处理',streaming:false},{phase:'error',error:{code:'server_overloaded',will_retry:false}}]}));
    send('turn/completed',{threadId:'thread',turn:{id:'turn',status:'failed',error}});
    await vi.waitFor(()=>{const frame=frames.at(-1);expect(frame?.type==='snapshot'&&frame.messages.filter(message=>message.phase==='error')).toHaveLength(1);});
    expect(JSON.stringify(frames)).not.toContain('PRIVATE');
  });
  it('keeps an upstream retry active through older tool completion and clears it on new model output', async () => {
    const failure = vi.fn();
    stop = observeCodexConversation('thread', frame => frames.push(frame), failure);
    await vi.waitFor(() => expect(requests).toContain('thread/turns/list'));
    send('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
    const tool = { id: 'running-tool', type: 'commandExecution', command: 'npm test' };
    send('item/started', { threadId: 'thread', turnId: 'turn', item: tool });
    const error = { message: 'Reconnecting... 1/5', codexErrorInfo: 'serverOverloaded' };
    send('error', { threadId: 'thread', turnId: 'turn', error, willRetry: true });
    await vi.waitFor(() => expect(frames.at(-1)).toMatchObject({
      busy: true, native_retry: { message_id: expect.any(String), started_at: expect.any(String) },
    }));
    const retry = (frames.at(-1) as any).native_retry;
    send('item/completed', { threadId: 'thread', turnId: 'turn', item: tool });
    await vi.waitFor(() => expect(frames.at(-1)).toMatchObject({
      native_retry: retry, activities: [{ id: tool.id, status: 'completed' }],
    }));
    send('item/agentMessage/delta', { threadId: 'thread', turnId: 'turn', itemId: 'answer', delta: 'Continuing' });
    await vi.waitFor(() => expect(frames.at(-1)).toMatchObject({
      busy: true, native_retry: null, messages: expect.arrayContaining([expect.objectContaining({ text: 'Continuing' })]),
    }));
    expect(failure).toHaveBeenCalledExactlyOnceWith('turn', error, true);
    expect(submissions).toEqual([]);
  });
  it('restores the latest failed turn on reconnect without executing anything',async()=>{
    baselineFailure={message:'Selected model is at capacity. Please try a different model.',codexErrorInfo:'serverOverloaded'};
    const failure = vi.fn();
    stop=observeCodexConversation('thread',frame=>frames.push(frame),failure);
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',busy:false,messages:[{phase:'error',error:{code:'server_overloaded',will_retry:false}}]}));
    expect(failure).not.toHaveBeenCalled();
    expect(requests).not.toContain('turn/start');
  });
  it('reports a recent confirmed capacity failure after the native connection missed it', async () => {
    baselineFailure = { message: 'Selected model is at capacity.', codexErrorInfo: 'serverOverloaded' };
    baselineFailureCompletedAt = Math.floor(Date.now() / 1000) - 1;
    const failure = vi.fn();
    try {
      stop = observeCodexConversation('thread', frame => frames.push(frame), failure);
      await vi.waitFor(() => expect(failure).toHaveBeenCalledExactlyOnceWith('turn', baselineFailure, false));
      expect(requests).not.toContain('turn/start');
    } finally {
      baselineFailureCompletedAt = 1793340000;
    }
  });
  it('keeps native automatic retries busy and updates the same error when retrying finally fails',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    send('turn/started',{threadId:'thread',turn:{id:'retry'}});
    const error={message:'Network connection interrupted',codexErrorInfo:{responseStreamDisconnected:{httpStatusCode:503}}};
    send('error',{threadId:'thread',turnId:'retry',error,willRetry:true});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',busy:true,messages:[{phase:'error',error:{code:'response_stream_disconnected',will_retry:true}}]}));
    send('error',{threadId:'thread',turnId:'retry',error,willRetry:false});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',busy:false,messages:[{phase:'error',error:{will_retry:false}}]}));
  });
  it('does not mark already completed progress as streaming when reconnecting during tool execution',async()=>{
    active=true;baselineItems=[{type:'agentMessage',id:'item-resumed',phase:'commentary',text:'正在检查。\n'},{type:'commandExecution',id:'tool',status:'inProgress',command:'private'}];
    stop=observeCodexConversation('thread',frame=>frames.push(frame));
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',busy:true,stage:'tools',messages:[{text:'正在检查。\n',streaming:false,timestamp:null}]}));
    expect(JSON.stringify(frames.flatMap(frame=>frame.type==='snapshot'?frame.messages:[]))).not.toContain('private');
    expect(frames.at(-1)).toMatchObject({activities:[{label:'运行命令 · private',status:'running',started_at:null}]});
  });
  it('submits conversation followups to the existing engine without terminal menus or a second thread',async()=>{
    expect(await submitStreamingCodexInput('thread','能否再详细一下')).toBe(true);
    expect(requests.filter(method=>method==='turn/start')).toHaveLength(1);expect(requests).not.toContain('thread/start');expect(requests).not.toContain('thread/resume');
  });
  it('carries client identity through native user echoes in causal order with the matching answer',async()=>{
    await submitStreamingCodexInput('thread','继续','client-one');expect(submissions[0].clientUserMessageId).toBe('client-one');
    stop=observeCodexConversation('thread',frame=>frames.push(frame));
    await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    send('turn/started',{threadId:'thread',turn:{id:'turn'}});
    send('item/completed',{threadId:'thread',turnId:'turn',item:{type:'userMessage',id:'prompt',clientId:'client-one',content:[{type:'text',text:'继续'}]}});
    send('item/started',{threadId:'thread',turnId:'turn',item:{type:'agentMessage',id:'answer',phase:'final_answer',text:'回答'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',messages:[{id:conversationMessageId('turn','user','prompt'),role:'user',client_id:'client-one',text:'继续',streaming:false},{role:'assistant',text:'回答'}]}));
  });
  it('submits images as native localImage inputs and keeps file references in user text',async()=>{
    const attachments=[{kind:'image' as const,name:'截图.png',path:'/project/.agentmanager/pastes/image.png'},{kind:'file' as const,name:'报告.txt',path:'/project/.agentmanager/pastes/report.txt'}];
    expect(await submitStreamingCodexInput('thread','看看附件','client-image',attachments)).toBe(true);
    expect(submissions[0].input).toEqual([{type:'text',text:expect.stringContaining('报告.txt'),text_elements:[{byteRange:{start:12,end:22},placeholder:'[Image #1]'}]},{type:'localImage',path:attachments[0].path}]);
    expect(submissions[0].input[0].text).not.toContain('agentmanager_attachments');
    await submitStreamingCodexInput('thread','仅图片','image-only',attachments.slice(0,1));
    expect(submissions[1].input[0].text).toBe('仅图片[Image #1]');
  });
  it('retains the terminal input path for an embedded CLI',async()=>{
    loaded=false;expect(await submitStreamingCodexInput('thread','followup')).toBe(false);expect(requests).not.toContain('turn/start');
  });
  it('allows cleanup when the engine confirms the thread is not loaded',async()=>{
    missingThread=true;await expect(interruptStreamingCodexThread('missing')).resolves.toBeUndefined();
    expect(requests).not.toContain('turn/interrupt');expect(requests).not.toContain('thread/resume');
  });
  it('rejects an unpersisted empty thread and reclaims only the newly created thread',async()=>{
    persistFailure=true;await expect(createStreamingCodexThread('/project','')).rejects.toThrow('Storage unavailable');
    expect(requests).toContain('thread/archive');expect(submissions).toEqual([]);
  });
  it('interrupts a running engine when its terminal session is explicitly stopped',async()=>{
    active=true;await interruptStreamingCodexThread('thread');
    expect(requests).toContain('turn/interrupt');expect(requests).not.toContain('thread/resume');expect(requests).not.toContain('turn/start');
  });
  it('persists imported history as quoted user content without starting a Codex turn',async()=>{
    await createStreamingCodexThread('/project','',undefined,undefined,undefined,undefined,'previous context');
    expect(requestParams.find(frame=>frame.method==='thread/inject_items')?.params.items).toMatchObject([
      {role:'user',content:[{type:'input_text',text:expect.stringContaining('previous context')}]},
    ]);
    expect(requests).not.toContain('turn/start');
  });
  it.each(['', '   '])('creates an idle thread without submitting blank input %j',async task=>{
    const id=await createStreamingCodexThread('/project',task);
    expect(id).toBe('019ff001-8888-7888-8888-888888888888');
    expect(requests).toContain('thread/start');expect(requests).toContain('thread/inject_items');expect(requests).toContain('thread/resume');expect(submissions).toEqual([]);
    expect(requestParams.find(frame=>frame.method==='thread/inject_items')?.params.items).toMatchObject([{role:'developer'}]);
    await submitStreamingCodexInput(id,'first manual message');
    expect(submissions).toHaveLength(1);expect(submissions[0].input[0].text).toBe('first manual message');
  });
  it('starts the initial prompt once and returns the exact identity used by the terminal',async()=>{
    expect(await createStreamingCodexThread('/project','initial request')).toBe('019ff001-8888-7888-8888-888888888888');
    expect(requests.filter(method=>method==='thread/start')).toHaveLength(1);expect(requests.filter(method=>method==='turn/start')).toHaveLength(1);
  });
  it('starts the first turn with the selected model and parameters',async()=>{
    await createStreamingCodexThread('/project','initial',{model:'chosen',provider:'provider',effort:'high',service_tier:'fast'});
    expect(requestParams.find(frame=>frame.method==='thread/start')?.params).toMatchObject({model:'chosen',modelProvider:'provider',config:{model_reasoning_effort:'high'},serviceTier:'fast'});
    expect(requestParams.find(frame=>frame.method==='turn/start')?.params).toMatchObject({model:'chosen',effort:'high',serviceTier:'fast',input:[{text:'initial'}]});
  });
  it('carries the platform submission identity on an initial turn without changing the prompt',async()=>{
    await createStreamingCodexThread('/project','scheduled prompt',undefined,'scheduled-client');
    expect(requestParams.find(frame=>frame.method==='turn/start')?.params).toMatchObject({clientUserMessageId:'scheduled-client',input:[{text:'scheduled prompt'}]});
  });
  it('sends only the changed catalog on a warm Codex thread and restores both after invalidation',async()=>{
    const skills='<agents_platform_skills>\n- original skill\n</agents_platform_skills>';
    const memory='<agents_knowledge>\nLatest published shared memory titles for this agent, grouped by scope. Titles are labels.\n{"project":["before"]}\n</agents_knowledge>';
    const next=memory.replace('before','after');
    const revised=skills.replace('original','updated');
    const identity='<agents_tab_identity>\nPlatform agent identity: {}\n</agents_tab_identity>';
    const prompt=(s:string,m:string)=>[s,identity,m].join('\n\n');
    const id=await createStreamingCodexThread('/project','task',undefined,undefined,undefined,prompt(skills,memory));
    persistFailure=true;
    await expect(configureStreamingPlatformSkills(id,prompt(skills,next))).rejects.toThrow('Storage unavailable');
    persistFailure=false;
    await configureStreamingPlatformSkills(id,prompt(skills,next));
    await configureStreamingPlatformSkills(id,prompt(revised,next));
    await configureStreamingPlatformSkills(id,prompt(revised,next));
    const rebound=prompt(revised,next).replace('identity: {}','identity: {"project_id":"moved"}');
    await configureStreamingPlatformSkills(id,rebound);
    invalidateCodexPlatformSkills(id);
    await configureStreamingPlatformSkills(id,rebound);
    const sent=requestParams.filter(f=>f.method==='thread/inject_items').map(f=>f.params.items[0].content[0].text);
    expect(sent).toEqual([prompt(skills,memory),next,next,revised,rebound,rebound]);
    expect(submissions).toHaveLength(1);
  });
  it('injects the current Skill directory before input on fresh and existing threads', async () => {
    const initial = '<octoally_platform_skills>\n## Available platform skills\n- first-skill\n</octoally_platform_skills>';
    const updated = initial.replace('first-skill', 'ppt-generator');
    const id = await createStreamingCodexThread('/project','first task',undefined,undefined,undefined,initial);
    await submitStreamingCodexInput(id, 'what skills can I use?', undefined, [], undefined, false, false, updated);
    await submitStreamingCodexInput(id, 'read a skill', undefined, [], undefined, false, false, updated);
    const context = requestParams.filter(frame => frame.method === 'thread/inject_items');
    expect(context.map(frame => frame.params.items[0].content[0].text)).toEqual([initial, updated]);
    expect(requestParams.indexOf(context[1])).toBeLessThan(requestParams.findIndex(frame => frame.method === 'turn/start' && frame.params.input[0].text === 'what skills can I use?'));
    expect(submissions.map(turn => turn.input[0].text)).toEqual(['first task', 'what skills can I use?', 'read a skill']);
  });
  it('adds a passive run reference only at the next idle input without another model turn',async()=>{
    const acknowledge=vi.fn(),text='task_id=x run_id=y';
    const send=(id:string)=>submitStreamingCodexInput('notice-thread',id,id,[],undefined,false,false,undefined,undefined,()=>({text,acknowledge}));
    active=true;
    await send('busy');
    expect(acknowledge).not.toHaveBeenCalled();
    active=false;
    await send('ready');
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(requestParams.filter(f=>f.method==='thread/inject_items')).toMatchObject([{params:{items:[{role:'developer',content:[{text}]}]}}]);
    expect(submissions.map(s=>s.input[0].text)).toEqual(['busy','ready']);
  });
  it('refreshes the Skill catalog only on the reopened Codex thread without starting a turn', async () => {
    const catalog = '<octoally_platform_skills>\n- current skill\n</octoally_platform_skills>';
    await configureStreamingPlatformSkills('reopened-thread', catalog);
    await configureStreamingPlatformSkills('reopened-thread', catalog);
    expect(requestParams.filter(frame => frame.method === 'thread/resume').map(frame => frame.params.threadId))
      .toEqual(['reopened-thread']);
    expect(requestParams.filter(frame => frame.method === 'thread/inject_items')).toMatchObject([
      { params: { threadId: 'reopened-thread', items: [{ role: 'developer', content: [{ text: catalog }] }] } },
    ]);
    expect(requests).not.toContain('skills/extraRoots/set');
    expect(submissions).toEqual([]);
  });
  it('sends only a changed entry to an active Codex thread and skips the catalog on continuation', async () => {
    await configureStreamingPlatformSkills('connected-thread', 'Startup catalog', false);
    requestParams.length = requests.length = 0;
    const notice = 'Memory recent-rule changed to revision 2';
    await notifyStreamingKnowledge('connected-thread', notice);
    expect(requests).not.toContain('thread/resume');
    expect(requestParams.find(frame => frame.method === 'thread/inject_items')?.params).toMatchObject({
      threadId: 'connected-thread', items: [{ role: 'developer', content: [{ text: notice }] }],
    });
    expect(submissions).toEqual([]);
    const catalog = vi.fn().mockResolvedValue('Latest full catalog');
    await submitStreamingCodexInput('connected-thread', 'continue', undefined, [], undefined, false, false, {load:catalog, recordGuidance:undefined});
    expect(catalog).not.toHaveBeenCalled();
    expect(requests.filter(method => method === 'thread/inject_items')).toHaveLength(1);
    expect(submissions).toHaveLength(1);
  });
  it('refreshes a changed superAgent role once without changing the project guidance', async () => {
    const role = (name:string) => `<octoally_channel_role>
` + name + '\n</octoally_channel_role>';
    await configureStreamingPlatformSkills('connected-thread', role('old'), false);
    requestParams.length = requests.length = 0;
    const load = vi.fn().mockResolvedValue(role('new'));
    for (const input of ['scheduled patrol','follow-up'])
      await submitStreamingCodexInput('connected-thread', input, undefined, [], undefined, false, false,
        {load, recordGuidance:undefined, channelRole:role('new')});
    expect(load).toHaveBeenCalledOnce();
    expect(requestParams.find(frame => frame.method === 'thread/inject_items')?.params.items[0].content[0].text).toBe(role('new'));
  });
  it('refreshes recording guidance before the next managed turn on a loaded thread', async () => {
    const identity = '<octoally_tab_identity>\nPlatform agent identity: {}\n';
    const guidance = '<octoally_record_guidance>\n' + AGENT_FEEDBACK_PROMPT + '\n</octoally_record_guidance>';
    const before = identity + '<octoally_record_guidance>\n已补回归和仅补交的情况都可提交。\n</octoally_record_guidance>\n</octoally_tab_identity>';
    const after = identity + guidance + '\n</octoally_tab_identity>';
    await configureStreamingPlatformSkills('connected-thread', before, false);
    requestParams.length = requests.length = 0;

    const catalog = vi.fn().mockResolvedValue(after);
    const continueWork = (text: string) => submitStreamingCodexInput('connected-thread', text, undefined, [],
      undefined, false, false, {load:catalog, recordGuidance:guidance});
    await continueWork('scheduled patrol');
    await continueWork('usual follow-up');

    expect(catalog).toHaveBeenCalledOnce();
    const update = requestParams.find(frame => frame.method === 'thread/inject_items');
    expect(update?.params.items[0]).toMatchObject({role:'developer', content:[{text:after}]});
    expect(requestParams.indexOf(update!)).toBeLessThan(requestParams.findIndex(frame => frame.method === 'turn/start'));
    expect(requests).not.toContain('thread/resume');
    expect(requests).not.toContain('turn/interrupt');
    expect(submissions.map(turn => turn.input[0].text)).toEqual(['scheduled patrol', 'usual follow-up']);
  });
  it('does not inject knowledge when another turn has started since the idle snapshot', async () => {
    await configureStreamingPlatformSkills('busy-thread', 'Startup catalog', false);
    requests.length = 0;
    active = true;
    await notifyStreamingKnowledge('busy-thread', 'Updated entry');
    expect(requests).not.toContain('thread/inject_items');
    active = false;
    const load = vi.fn().mockResolvedValue('Updated catalog');
    await submitStreamingCodexInput('busy-thread', 'continue', undefined, [], undefined, false, false, {load, recordGuidance:undefined});
    expect(load).toHaveBeenCalledOnce();
    expect(requests.indexOf('thread/inject_items')).toBeGreaterThan(-1);
    expect(requests.indexOf('thread/inject_items')).toBeLessThan(requests.indexOf('turn/start'));
    expect(submissions).toHaveLength(1);
  });
  it('recovers a missed Codex notice before submitting the next user message', async () => {
    await configureStreamingPlatformSkills('retry-thread', 'Startup catalog', false);
    persistFailure = true;
    await expect(notifyStreamingKnowledge('retry-thread', 'Missed update')).rejects.toThrow();
    persistFailure = false;
    const catalog = vi.fn().mockResolvedValue('Latest catalog after missed update');
    await submitStreamingCodexInput('retry-thread', 'continue', undefined, [], undefined, false, false, {load:catalog, recordGuidance:undefined});
    expect(catalog).toHaveBeenCalledOnce();
    expect(requestParams.findLast(frame => frame.method === 'thread/inject_items')?.params.items[0].content[0].text)
      .toBe('Latest catalog after missed update');
    expect(submissions).toHaveLength(1);
  });
  it.each(['platform action', 'native notification'] as const)('restores the agent context after compaction from %s', async mode => {
    const identity = '<octoally_tab_identity>\nPlatform agent identity: {"source_tab_id":"agent","project_id":"project"}\n</octoally_tab_identity>';
    await configureStreamingPlatformSkills('thread', identity);
    if (mode === 'platform action') await compactCodexConversation('thread');
    else {
      stop = observeCodexConversation('thread', frame => frames.push(frame));
      await vi.waitFor(() => expect(requests).toContain('thread/turns/list'));
      const reads = requests.filter(method => method === 'thread/read').length;
      send('thread/compacted', {threadId:'thread'});
      await vi.waitFor(() => expect(requests.filter(method => method === 'thread/read').length).toBeGreaterThan(reads));
    }
    const afterCompaction = requestParams.length;
    await submitStreamingCodexInput('thread', 'Operate on this agent', undefined, [], undefined, false, false, identity);
    const next = requestParams.slice(afterCompaction);
    const context = next.find(frame => frame.method === 'thread/inject_items');
    expect(context?.params.items[0].content[0].text).toBe(identity);
    expect(next.indexOf(context!)).toBeLessThan(next.findIndex(frame => frame.method === 'turn/start'));
    expect(submissions).toHaveLength(1);
  });
  it('loads the platform guidance only once before the first user turn and skips unchanged recovery', async () => {
    const catalog = 'Discover agent-docs only when needed.\n\nUse these platform tools in this agent.';
    const thread = await createStreamingCodexThread('/project', 'actual user task', undefined, undefined, undefined, catalog);
    expect(requestParams.find(frame => frame.method === 'thread/start')?.params).not.toHaveProperty('developerInstructions');
    expect(requestParams.filter(frame => frame.method === 'thread/inject_items')).toHaveLength(1);
    expect(requestParams.find(frame => frame.method === 'thread/inject_items')?.params.items[0].content[0].text).toBe(catalog);
    expect(requests.indexOf('thread/inject_items')).toBeLessThan(requests.indexOf('turn/start'));
    expect(submissions).toHaveLength(1);
    expect(JSON.stringify(submissions)).not.toContain(catalog);
    const before = requestParams.length;
    await configureStreamingPlatformSkills(thread, catalog);
    expect(requestParams).toHaveLength(before);
    const revised = catalog + '\n' + AGENT_FEEDBACK_PROMPT;
    await Promise.all([configureStreamingPlatformSkills('thread', revised), configureStreamingPlatformSkills('thread', revised)]);
    expect(requestParams.filter(frame => frame.method === 'thread/inject_items' && frame.params.threadId === 'thread')).toMatchObject([
      {params: {items: [{role: 'developer', content: [{text: revised}]}]}},
    ]);
    expect(submissions).toHaveLength(1);
  });
  it('streams real deltas into one stable message, includes intermediate progress, excludes tools/reasoning and settles without duplication',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));
    await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    send('turn/started',{threadId:'thread',turn:{id:'turn'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',messages:[],stage:'waiting',turn_id:'turn',busy:true}));
    send('item/started',{threadId:'thread',turnId:'turn',item:{type:'agentMessage',id:'comment',phase:'commentary',text:'正在检查'}});
    send('item/agentMessage/delta',{threadId:'thread',turnId:'turn',itemId:'comment',delta:'项目结构'});
    send('item/started',{threadId:'thread',turnId:'turn',item:{type:'commandExecution',id:'tool',command:'secret command'}});
    send('item/started',{threadId:'thread',turnId:'turn',item:{type:'agentMessage',id:'answer',phase:'final_answer',text:''}});
    send('item/agentMessage/delta',{threadId:'thread',turnId:'turn',itemId:'answer',delta:'逐段'});
    await vi.waitFor(()=>expect(frames.some(frame=>frame.type==='snapshot' && frame.messages.some(message=>message.text==='逐段' && message.streaming))).toBe(true));
    expect(frames.some(frame=>frame.type==='snapshot' && frame.messages.some(message=>message.text==='正在检查项目结构' && message.phase==='commentary'))).toBe(true);
    send('item/agentMessage/delta',{threadId:'other',turnId:'turn',itemId:'answer',delta:'OTHER THREAD'});
    send('item/agentMessage/delta',{threadId:'thread',turnId:'turn',itemId:'answer',delta:'输出'});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',stage:'answering',messages:[{text:'正在检查项目结构',phase:'commentary',streaming:true},{id:conversationMessageId('turn','assistant','answer'),text:'逐段输出',phase:'final',streaming:true}]}));
    send('item/completed',{threadId:'thread',turnId:'turn',item:{type:'agentMessage',id:'answer',phase:'final_answer',text:'逐段输出'}});
    send('turn/completed',{threadId:'thread',turn:{id:'turn'}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({type:'snapshot',busy:false,messages:[{text:'正在检查项目结构',streaming:false},{text:'逐段输出',streaming:false}]}));
    expect(JSON.stringify(frames.flatMap(frame=>frame.type==='snapshot'?frame.messages:[]))).not.toMatch(/secret command|OTHER THREAD/);
    expect(requests).not.toContain('turn/start');expect(requests).not.toContain('thread/start');
  });
  it('preserves distinct answer items when a followup joins a still-active turn',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));
    await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    send('turn/started',{threadId:'thread',turn:{id:'same-turn'}});
    send('item/completed',{threadId:'thread',turnId:'same-turn',item:{type:'agentMessage',id:'first-answer',phase:'final_answer',text:'第一段回答'}});
    send('item/started',{threadId:'thread',turnId:'same-turn',item:{type:'agentMessage',id:'followup-answer',phase:'final_answer',text:''}});
    send('item/agentMessage/delta',{threadId:'thread',turnId:'same-turn',itemId:'followup-answer',delta:'追问的回答'});
    await vi.waitFor(()=>{
      const frame=frames.at(-1);expect(frame?.type).toBe('snapshot');
      if(frame?.type==='snapshot') {expect(frame.messages.map(item=>item.text)).toEqual(['第一段回答','追问的回答']);expect(new Set(frame.messages.map(item=>item.id)).size).toBe(2);}
    });
  });
  it('promotes an unphased assistant message when its turn completes normally',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    send('turn/started',{threadId:'thread',turn:{id:'turn'}});
    send('item/started',{threadId:'thread',turnId:'turn',item:{type:'agentMessage',id:'answer',text:''}});
    send('item/agentMessage/delta',{threadId:'thread',turnId:'turn',itemId:'answer',delta:'自我介绍'});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({messages:[{text:'自我介绍',phase:'commentary',streaming:true}]}));
    send('item/completed',{threadId:'thread',turnId:'turn',completedAtMs:Date.now(),item:{type:'agentMessage',id:'answer',text:'自我介绍'}});
    send('turn/completed',{threadId:'thread',turn:{id:'turn',status:'completed',completedAt:Date.now()/1000}});
    await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({busy:false,messages:[{id:conversationMessageId('turn','assistant','answer'),text:'自我介绍',phase:'final',streaming:false}]}));
  });
  it('does not promote an unphased final on failed, interrupted, or explicitly commentary turns',async()=>{
    stop=observeCodexConversation('thread',frame=>frames.push(frame));await vi.waitFor(()=>expect(requests).toContain('thread/turns/list'));
    for(const [turn,status,phase] of [['failed','failed',undefined],['interrupted','interrupted',undefined],['explicit','completed','commentary']] as const){
      send('turn/started',{threadId:'thread',turn:{id:turn}});
      send('item/completed',{threadId:'thread',turnId:turn,item:{type:'agentMessage',id:`${turn}-answer`,text:turn,...(phase?{phase}:{})}});
      send('turn/completed',{threadId:'thread',turn:{id:turn,status}});
      await vi.waitFor(()=>expect(frames.at(-1)).toMatchObject({busy:false,messages:[{text:turn,phase:'commentary'}]}));
    }
  });
  it('never resumes an embedded or unloaded thread into a second engine',async()=>{
    loaded=false;stop=observeCodexConversation('thread',frame=>frames.push(frame));
    await vi.waitFor(()=>expect(frames.at(-1)?.type).toBe('unavailable'));
    expect(requests).not.toContain('thread/resume');expect(requests).not.toContain('turn/start');
  });
});
