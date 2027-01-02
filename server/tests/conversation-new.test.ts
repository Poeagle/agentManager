import Database from 'better-sqlite3';
import {splitStatistics} from '../src/db/statistics-database.js';
import {factId} from '../src/services/agents/session-fact-values.js';
vi.mock('../src/services/agents/codex/account-transport.js',async original=>({...await original<typeof import('../src/services/agents/codex/account-transport.js')>(),ensureAccountTransport:vi.fn(async()=>({socket:'/fake-target',home:'/fake-home'})),closeAccountTransport:vi.fn()}));
vi.mock('../src/services/agents/codex/controls.js',()=>({readModelPreference:vi.fn(()=>null),prepareCodexModelRecovery:vi.fn().mockResolvedValue(undefined),readConversationControls:vi.fn(),validateModelPreference:vi.fn(async(value:unknown)=>value)}));
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
vi.mock('../src/services/agents/codex/version.js',()=>({prepareCodexReload:vi.fn().mockResolvedValue('0.166.0')}));
vi.mock('../src/services/agents/codex/actions.js',()=>({prepareFreshCodexConversation:vi.fn().mockResolvedValue('019ff001-3333-7333-8333-333333333333'),releaseCodexConversation:vi.fn().mockResolvedValue(undefined),compactCodexConversation:vi.fn().mockResolvedValue(undefined)}));
vi.mock('../src/services/agents/codex/stream.js',()=>({interruptStreamingCodexThread:vi.fn().mockResolvedValue(undefined),withCodexConnection:vi.fn(),submitStreamingCodexInput:vi.fn(),configureStreamingPlatformSkills:vi.fn().mockResolvedValue(undefined)}));
vi.mock('child_process',async original=>{
 const actual=await original<typeof import('child_process')>(),{EventEmitter}=await import('events');
 return {...actual,fork:vi.fn(()=>{const worker:any=new EventEmitter();worker.connected=true;worker.exitCode=null;worker.signalCode=null;worker.kill=vi.fn(()=>{worker.connected=false;worker.exitCode=0;queueMicrotask(()=>worker.emit('exit',0));});worker.send=vi.fn((message:any)=>{if(message.type==='spawn')queueMicrotask(()=>worker.emit('message',{type:'ready',pid:90000001}));if(message.type==='kill')worker.kill();});queueMicrotask(()=>worker.emit('message',{type:'worker-ready'}));return worker;})};
});
import {fork} from 'child_process';
import {EventEmitter} from 'node:events';
import {appendFileSync,existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import Fastify from 'fastify';
import * as claudeSdk from '../src/services/agents/claude/sdk-runtime.js';
import * as claudeArchive from '../src/services/agents/claude/archive.js';
import {createClaudeProvider} from '../src/services/agents/claude/providers.js';
import {sessionRoutes} from '../src/routes/sessions.js';
import {engineTargets,prepareEngineHistory,readEngineHistory,saveEngineHistory} from '../src/services/engine-transfer.js';
import {agentDocsRoutes} from '../src/routes/agent-docs.js';
import {sharedKnowledgeRoutes} from '../src/routes/shared-knowledge.js';
import {agentDocsLaunch} from '../src/services/agent-docs.js';
import {CONVERSATION_HISTORY_HINT} from '../src/shared/conversation-brief.js';
import {previousTabConversations,listTabConversationMemory} from '../src/services/tab-conversation-memory.js';
import {writeKnowledge} from '../src/services/shared-knowledge.js';
import {NotificationObserver} from '../src/services/notification-observer.js';
import { subscribe } from '../src/services/event-store.js';
import type {AgentStreamFrame} from '../src/services/agents/events.js';
import {getDb} from '../src/db/index.js';
import {config} from '../src/config.js';
import {createTestDatabase} from './helpers/database.js';
import { initAccountUsage } from '../src/services/agents/codex/account-usage.js';
import { stopUsageJobs } from '../src/services/agents/codex/usage-collection-jobs.js';
import {newSessionConversation,getSession,killSession,compactSessionConversation,purgeSessionRecord,reloadAgentSessionById,resumeSessionById,isSessionActive,waitForSessionLifecycle,attachTerminal} from '../src/services/session-manager.js';
import {prepareFreshCodexConversation,releaseCodexConversation,compactCodexConversation} from '../src/services/agents/codex/actions.js';
import {prepareCodexReload} from '../src/services/agents/codex/version.js';
import {AgentAccountHandoffError,AgentSubmissionError} from '../src/services/agents/submission.js';
import {currentCodexEngine} from '../src/services/agents/codex/engine-context.js';
import {prepareCodexModelRecovery,readConversationControls,validateModelPreference} from '../src/services/agents/codex/controls.js';
import {getAgent} from '../src/services/agents/index.js';
import {updateAgentManagement} from '../src/services/agents/management-store.js';
import {initWorkingMemory,replaceWorkingMemory} from '../src/services/agent-working-memory.js';
import {sessionAgentContext,sessionPlatformTools} from '../src/services/agents/session.js';
import {readTabUsageIntervals, updateSessionFacts} from '../src/services/session-statistics.js';
import {withCodexConnection,submitStreamingCodexInput,configureStreamingPlatformSkills} from '../src/services/agents/codex/stream.js';
import {ConversationRetryManager,type AgentRetryObserver,type ConversationRetry} from '../src/services/conversation-retry.js';
import {matchesQuotaHandoff,resumeQuotaFailedTurn} from '../src/services/conversation-quota-handoff.js';
import {initAccountStatus} from '../src/services/agents/codex/account-status.js';
import {parseBriefContext} from '../src/shared/conversation-brief.js';
import * as tabMemory from '../src/services/tab-conversation-memory.js';
import * as conversationReader from '../src/services/conversation-reader.js';
import {authHook,createUser,createSession as createAuthSession,setProjectToolAccess} from '../src/auth.js';
import {createSessionRecordDeletionWorker,sessionRecordDeletionState} from '../src/services/session-record-deletion.js';

import {freehand} from '../src/services/agents/freehand/driver.js';
import {sealAgentSecret} from '../src/services/agents/management-store.js';
import {listenModelGateway} from './helpers/model-gateway.js';
import {randomUUID} from 'node:crypto';
let cleanup:()=>void;
let historyDir:string;
const defaultFresh='019ff001-3333-7333-8333-333333333333';
const rollout=(id:string)=>join(historyDir,`rollout-${id}.jsonl`);
const codexRecord=(type:string,payload:object,timestamp='2026-11-26T10:00:00Z')=>JSON.stringify({type,payload,timestamp})+'\n';
const codexMessage=(id:string,phase:'commentary'|'final_answer',text:string,timestamp?:string)=>
 codexRecord('response_item',{type:'message',id,role:'assistant',phase,content:[{type:'output_text',text}]},timestamp);
const archivePath=()=>join(historyDir,'..','tab-memory','new-test','conversation.md');
function startCleanupWorker() {
  let complete!: (result: Awaited<ReturnType<typeof purgeSessionRecord>>) => void;
  const result = new Promise<Awaited<ReturnType<typeof purgeSessionRecord>>>(resolve => { complete = resolve; });
  const worker = createSessionRecordDeletionWorker(async id => {
    const outcome = await purgeSessionRecord(id, { background: true });
    complete(outcome);
    return outcome;
  }, error => { if (error instanceof Error && !error.message.startsWith('session=')) throw error; });
  worker.wake();
  return { close: worker.close, result };
}
function observeRecordDeletion(id: string) {
  let stop = () => {};
  const receipt = new Promise<unknown>(resolve => {
    stop = subscribe(event => {
      if (event.type !== 'session.record-deletion' || event.session_id !== id) return;
      stop();
      resolve(event.data ? JSON.parse(event.data).state : undefined);
    });
  });
  return { receipt, stop };
}
const saved={useTmux:config.useTmux,useDtach:config.useDtach},native='019ff001-3434-7434-8434-343434343434';
beforeEach(()=>{vi.useFakeTimers({toFake:['setTimeout','clearTimeout','setInterval','clearInterval']});vi.clearAllMocks();vi.mocked(prepareCodexModelRecovery).mockReset().mockResolvedValue(undefined);vi.mocked(withCodexConnection).mockReset();const db=createTestDatabase();cleanup=db.cleanup;vi.stubEnv('CODEX_HOME',db.dir);historyDir=join(db.dir,'sessions');mkdirSync(historyDir);config.useTmux=false;config.useDtach=false;vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET','/fake');getDb().prepare("INSERT INTO projects(id,name,path) VALUES('new-project','New',?)").run(db.dir);getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id) VALUES('new-test','new-project','Do not submit old task','running','session','codex',?)").run(native);getDb().prepare("INSERT INTO conversation_attachments(session_id,client_id,input_key,input_text,attachments) VALUES('new-test','attachment','k','text','[]')").run();initAccountUsage();});
afterEach(async()=>{await stopUsageJobs();await killSession('new-test');vi.clearAllTimers();vi.useRealTimers();vi.unstubAllEnvs();Object.assign(config,saved);cleanup();});
describe('fresh conversation in the same agent',()=>{
 it.each([0,1,2].flatMap(shards=>['snapshot','activation'].map(phase=>({shards,phase}))))(
  'opens once under a competing WAL write during $phase ($shards statistics files)',async({shards,phase})=>{
   const db=getDb();
   if(shards)splitStatistics(db,shards);
   const owner=createUser({username:'switch-owner',password:'password1',role:'admin'});
   db.prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(owner.id);
   const cookie='agentmanager_session='+createAuthSession(owner.id);
   const app=Fastify();
   app.addHook('onRequest',authHook);
   await app.register(sessionRoutes,{prefix:'/api'});
   const writer=new Database(db.name,{fileMustExist:true,timeout:0});
   const update=writer.prepare("UPDATE projects SET name='Concurrent' WHERE id='new-project'");
   // Schedule a real second connection between the read and the first write.
   // If the switch already owns the writer, the competing job can run afterwards.
   const match=phase==='snapshot'?/INSERT INTO sessions /:/INSERT INTO .*session_tab_usage_sources/;
   let attempted=false;
   const prepare=db.prepare.bind(db);
   const hook=vi.spyOn(db,'prepare').mockImplementation(sql=>{
    if(!attempted && db.inTransaction && match.test(sql)){
     attempted=true;
     try{update.run();}catch(error){
      if(!(error instanceof Database.SqliteError && error.code==='SQLITE_BUSY'))throw error;
     }
    }
    return prepare(sql);
   });
   try{
    const response=await app.inject({method:'POST',url:'/api/sessions/new-test/new-conversation',payload:{},headers:{cookie}});
    expect(attempted).toBe(true);
    expect(response.statusCode,response.body).toBe(200);
    const result=response.json();
    expect(result).toMatchObject({ok:true,session:{id:'new-test',codex_session_id:defaultFresh,status:'running'}});
    expect(getSession(result.history_id)?.codex_session_id).toBe(native);
    expect(db.prepare("SELECT session_id FROM conversation_attachments").pluck().all()).toEqual([result.history_id]);
    expect(db.prepare("SELECT count(*) FROM events WHERE type='conversation_new'").pluck().get()).toBe(1);
    expect(prepareFreshCodexConversation).toHaveBeenCalledTimes(1);
    expect(update.run().changes).toBe(1);
   }finally{hook.mockRestore();writer.close();await app.close();}
  });

 it('publishes a switch only after both statistics records and the boundary commit',async()=>{
  const db=getDb(),owner=createUser({username:'receipt-owner',password:'password1',role:'admin'});
  db.prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(owner.id);
  const {subscribe}=await import('../src/services/event-store.js');
  const observed:unknown[]=[];
  const stop=subscribe(event=>{
   if(event.type!=='conversation_new')return;
   observed.push([db.inTransaction,db.prepare('SELECT count(*) FROM pending_conversation_boundaries').pluck().get(),
     db.prepare("SELECT count(*) FROM session_statistics_events WHERE evidence='platform'").pluck().get()]);
  });
  try{
   const result=await newSessionConversation('new-test',undefined,undefined,undefined,undefined,{deferArchive:true});
   expect(result.ok).toBe(true);
   const count=db.prepare("SELECT count(*) FROM session_statistics_events WHERE evidence='platform'").pluck().get();
   expect(count).toBeGreaterThanOrEqual(3);
   expect(observed).toEqual([[false,1,count]]);
  }finally{stop();}
 });

 it('does not publish or retain a false success when the final binding write fails',async()=>{
  const db=getDb(),owner=createUser({username:'failed-owner',password:'password1',role:'admin'});
  db.prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(owner.id);
  const {subscribe}=await import('../src/services/event-store.js');
  const observed:string[]=[];
  const stop=subscribe(event=>{if(event.type==='conversation_new')observed.push(event.type);});
  const interrupt=vi.spyOn(getAgent('codex').lifecycle,'interrupt').mockResolvedValue(undefined);
  const key=factId('bind','new-test','019ff001-3333-7333-8333-333333333333');
  db.exec(`CREATE TRIGGER fail_binding BEFORE INSERT ON session_statistics_events WHEN NEW.id='${key}'
    BEGIN SELECT RAISE(ABORT,'statistics unavailable'); END`);
  try{
   const result=await newSessionConversation('new-test');
   expect(result.ok).toBe(false);
   expect(getSession('new-test')?.codex_session_id).toBe(native);
   expect(observed).toEqual([]);
   expect(db.prepare("SELECT id FROM events WHERE type='conversation_new'").all()).toEqual([]);
   expect(db.prepare('SELECT id FROM pending_conversation_boundaries').all()).toEqual([]);
   expect(db.prepare('SELECT tab FROM tab_usage_transitions').all()).toEqual([]);
  }finally{stop();interrupt.mockRestore();}
 });

 it('keeps an existing channel agent workspace through native conversation replacement',async()=>{
  const db=getDb();
  const owner=createUser({username:'workspace-owner',password:'password1',role:'admin'});
  db.prepare("UPDATE projects SET path=? WHERE id='new-project'").run(join(historyDir,'project'));
  db.prepare("UPDATE sessions SET project_id=NULL,created_by_user_id=? WHERE id='new-test'").run(owner.id);
  db.prepare("INSERT INTO platform_ai_conversations(id,user_id,external_chat_id,external_user_id,session_id) VALUES('web',?,'manager:web','user','new-test')").run(owner.id);
  const expected=join(config.dbPath,'..','workspaces','new-test');
  const {prepareSuperAgentWorkspaces}=await import('../src/services/tab-storage.js');
  expect(prepareSuperAgentWorkspaces()).toBe(0);
  writeFileSync(join(expected,'work.txt'),'in progress');
  expect(await newSessionConversation('new-test')).toMatchObject({ok:true});
  expect(vi.mocked(prepareFreshCodexConversation).mock.calls[0][1]).toBe(expected);
  expect(sessionAgentContext(getSession('new-test')!).projectPath).toBe(expected);
  expect(readFileSync(join(expected,'work.txt'),'utf8')).toBe('in progress');
 });

 it('looks up the engine and checks fresh identities without scanning unrelated sessions',()=>{
  const db=getDb();
  for(const [predicate,args] of [
   ['native_session_id=? OR codex_session_id=?',[native,native]],
   ['COALESCE(agent_id,cli_type)=? AND COALESCE(native_session_id,codex_session_id,claude_session_id)=?',['codex',native]],
  ] as const){
   const plan=db.prepare('EXPLAIN QUERY PLAN SELECT id FROM sessions WHERE '+predicate).all(...args) as {detail:string}[];
   expect(plan.map(step=>step.detail)).not.toContainEqual(expect.stringMatching(/SCAN sessions/));
  }
 });
 it.each(['tasks','scheduled_task_runs','platform_ai_tasks','user_ui_state'])('moves only the old conversation records in %s',table=>{
  const column=table==='user_ui_state'?'key':'session_id';
  const plan=getDb().prepare('EXPLAIN QUERY PLAN UPDATE '+table+' SET '+column+'=? WHERE '+column+'=?')
   .all('history','new-test') as {detail:string}[];
  expect(plan.map(step=>step.detail)).toContainEqual(expect.stringContaining('SEARCH '+table+' '));
 });
 it('carries public context across successive transfers and fails closed on missing or oversized history', async()=>{
  const context=sessionAgentContext(getSession('new-test')!);
  const page={available:true,has_more:false,reset:false,generation:'source',messages:[
   {role:'user',id:'1',text:'previous input',timestamp:null},
   {role:'assistant',id:'p',text:'public progress',phase:'commentary',timestamp:null},
   {role:'assistant',id:'s',text:'private summary',presentation:'compaction_summary',phase:'commentary',timestamp:null},
   {role:'assistant',id:'2',text:'previous answer',phase:'final',timestamp:null,content_blocks:[
    {type:'thinking',text:'internal reasoning',index:0}, {type:'tool_use',name:'public tool',id:'sample',index:1},
   ]},
  ]};
  const reader=vi.spyOn(conversationReader,'readConversation').mockResolvedValue(page as any);
  try {
   const direct=await prepareEngineHistory(context,'brief');
   expect(parseBriefContext(direct)?.context.turns[0].progress).toBe('public progress');
   const full=await prepareEngineHistory(context,'full');
   expect(full).not.toContain('private summary');
   expect(full).toContain('public tool');
   expect(full).not.toContain('internal reasoning');
   saveEngineHistory('new-test',native,full,'Previous','full');
   reader.mockResolvedValue({...page,available:false,messages:[]} as any);
   const brief=await prepareEngineHistory(context,'brief');
   expect(parseBriefContext(brief)?.context.turns).toMatchObject([{input:'previous input',conclusion:'previous answer'}]);
   getDb().prepare('INSERT INTO conversation_input_links(session_id,native_id,client_id,input_hash,after_offset) VALUES(?,?,?,?,0)')
    .run('new-test',native,'later-input','hash');
   await expect(prepareEngineHistory(context,'full')).rejects.toThrow('历史读取不完整');
   reader.mockResolvedValue({...page,messages:[{...page.messages[0],text:'字'.repeat(90000)}]} as any);
   await expect(prepareEngineHistory(context,'full')).rejects.toThrow('256 KiB');
  } finally {reader.mockRestore();}
 });
 it('offers an enabled Codex API Provider and its models as a Claude target',async()=>{
  const owner=createUser({username:'shared-provider-owner',password:'password1',role:'admin'});
  setProjectToolAccess({projectId:'new-project',userId:owner.id,canSession:true,canTerminal:false,sessionClients:['claude'],grantedBy:owner.id});
  getDb().prepare("UPDATE sessions SET created_by_user_id=?,agent_session_host='managed',agent_id='codex' WHERE id='new-test'").run(owner.id);
  updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'gateway',name:'Codex Gateway',kind:'responses',enabled:true,
   fields:{baseUrl:'https://example.invalid/v1',models:['existing-model']}}]}));

  expect(getAgent('claude').launch.transferEnvironments?.(owner.id)).toContainEqual({id:'claude-provider:_codex_gateway',name:'Codex Gateway',api_key_id:'gateway'});
  expect(engineTargets(getSession('new-test')!,owner.id).find(target=>target.id==='claude')?.environments)
   .toContainEqual({id:'claude-provider:_codex_gateway',name:'Codex Gateway'});
  const options=await getAgent('claude').launch.modelOptions!(owner.id,'new-project',false,'claude-provider:_codex_gateway');
  expect(options[0]?.models).toContainEqual({model_id:'existing-model',reasoning_efforts:[],service_tiers:[]});
  expect(await getAgent('claude').launch.validateSelection!(owner.id,'new-project',{
   environment_id:'claude-provider:_codex_gateway',model_id:'existing-model',
  })).toMatchObject({preference:{model:'existing-model'}});
 });
 it('moves a Claude agent with the original model and public brief in the target runtime',async()=>{
  const owner=createUser({username:'move-claude',password:'password1',role:'admin'});
  const db=getDb(),target=join(historyDir,'claude-target');
  mkdirSync(target);
  db.prepare("INSERT INTO projects(id,name,path) VALUES('target','Target',?)").run(target);
  db.prepare("UPDATE sessions SET cli_type='claude',codex_session_id=NULL,claude_session_id=?,created_by_user_id=? WHERE id='new-test'").run(native,owner.id);
  const ts='2026-11-26T10:00:00Z';
  writeFileSync(join(historyDir,native+'.jsonl'),[
   {type:'user',uuid:'input',message:{role:'user',content:'检查键盘操作'}},
   {type:'assistant',uuid:'answer',parentUuid:'input',message:{model:'sonnet',role:'assistant',id:'api-final',stop_reason:'end_turn',content:[{type:'text',text:'键盘操作通过'}]}},
  ].map(row=>JSON.stringify({...row,timestamp:ts})).join('\n')+'\n');
  const agent=getAgent('claude');
  const ensure=vi.spyOn(claudeSdk,'ensureClaudeRuntime');
  const spies=[
   vi.spyOn(claudeArchive,'resolveClaudeDir').mockImplementation(path=>path===target ? target : historyDir),
   vi.spyOn(agent.runtime,'read').mockResolvedValue({state:'idle'} as any),
   vi.spyOn(agent.lifecycle,'preflight').mockResolvedValue(null),
   vi.spyOn(agent.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond:()=>{}})),
  ];
  const app=Fastify();
  app.addHook('onRequest',authHook);
  try {
   await app.register(sessionRoutes,{prefix:'/api'});
   const response=await app.inject({method:'POST',url:'/api/sessions/new-test/move-project',
    headers:{cookie:'agentmanager_session='+createAuthSession(owner.id)},
    payload:{source_project_id:'new-project',target_project_id:'target',expected_native_id:native}});
   expect(response.statusCode,response.body).toBe(200);
   const args=ensure.mock.calls[0];
   expect(args[1]).toBe(target);
   expect(args[3]?.model).toBe('sonnet');
   expect(args[10]).toContain('键盘操作通过');
   expect(response.json().session).toMatchObject({project_id:'target',claude_session_id:args[0]});
   expect(readFileSync(archivePath(),'utf8')).toContain('检查键盘操作');
  }finally{
   await app.close();
   if(ensure.mock.calls.length)claudeSdk.releaseClaudeRuntime(ensure.mock.calls[0][0]);
   ensure.mockRestore();
   for(const spy of spies)spy.mockRestore();
  }
 });
 it.each(['success','rollback','commit failure','denied','busy','queued','shared','scheduled','stale','missing'])('moves a project agent with brief history: %s',async scenario=>{
  const owner=createUser({username:'move-owner',password:'password1',role:'admin'});
  const db=getDb(), target=join(historyDir,'target');
  if(scenario!=='missing')mkdirSync(target);
  db.prepare("INSERT INTO projects(id,name,path) VALUES('target','Target',?)").run(target);
  db.prepare("UPDATE sessions SET created_by_user_id=?,agent_session_host='managed',agent_id='codex' WHERE id='new-test'").run(owner.id);
  db.prepare("INSERT INTO user_ui_state(user_id,key,value) VALUES(?,'project:new-project',?)").run(owner.id,JSON.stringify({terminalInstances:[{id:'new-test',customLabel:'修表格'}]}));
  if(scenario==='shared')db.prepare("INSERT INTO session_share_links(id,session_id,created_by,token_hash,permission,created_at,expires_at) VALUES('link','new-test',?,'fake','read',1,?)").run(owner.id,Date.now()+50000);
  if(scenario==='scheduled')db.prepare("INSERT INTO scheduled_tasks(id,user_id,project_id,name,prompt,schedule_kind,schedule_value,target_type,target_session_id) VALUES('job',?,'new-project','test','test','daily','12:00','existing','new-test')").run(owner.id);
  writeFileSync(rollout(native),codexRecord('event_msg',{type:'user_message',message:'Old prompt'})+
    codexMessage('answer','final_answer','Old answer'));
  const agent=getAgent('codex');
  const spies=[
   vi.spyOn(agent.runtime,'read').mockResolvedValue({state:scenario==='busy'?'running':'idle'} as any),
   vi.spyOn(agent.input,'hasQueuedFollowUp').mockResolvedValue(scenario==='queued'),
   vi.spyOn(agent.launch,'prepare').mockImplementation(async context=>{
     if(context.projectPath===target && scenario==='rollback')throw Error('fixture failed activation');
     return {nativeId:context.nativeId!,sessionHost:'managed'};
   }),
   vi.spyOn(agent.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond:()=>{}})),
  ];
  const app=Fastify();
  app.addHook('onRequest',authHook);
  try {
   await app.register(sessionRoutes,{prefix:'/api'});
   await app.register(agentDocsRoutes,{prefix:'/api'});
   if(scenario==='success'){
    expect(replaceWorkingMemory('new-test',owner.id,'new-project',0,'private source notes').status).toBe('saved');
    expect((await sessionPlatformTools(getSession('new-test')!)).platformSkillInstructions).toContain('private source notes');
   }
   let initializing=0, premature=0, earlyTool=0;
   const before=agentDocsLaunch(getSession('new-test')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
   const capabilities=(token:string)=>app.inject({url:'/api/agent-docs/capabilities',headers:{authorization:'Bearer '+token}});
   if(scenario==='success')vi.mocked(prepareFreshCodexConversation).mockImplementationOnce(async (_id,_cwd,_model,_engine,env)=>{
    const token=env!.AGENT_MANAGER_COLLABORATION_SESSION;
    const handshake=await app.inject({method:'POST',url:'/api/agent-docs/mcp',
     headers:{authorization:'Bearer '+token,accept:'application/json, text/event-stream'},
     payload:{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'move-fixture',version:'1'}}}});
    initializing=handshake.statusCode;
    premature=(await capabilities(token)).statusCode;
    earlyTool=(await app.inject({method:'POST',url:'/api/agent-docs/mcp',
     headers:{authorization:'Bearer '+token,accept:'application/json, text/event-stream'},
     payload:{jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'agents',arguments:{action:'whoami'}}}})).statusCode;
    return defaultFresh;
   });
   const actor=scenario==='denied'?createUser({username:'other-owner',password:'password1',role:'admin'}):owner;
   const headers={cookie:'agentmanager_session='+createAuthSession(actor.id)};
   const request={method:'POST' as const,url:'/api/sessions/new-test/move-project',headers,payload:{
    source_project_id:'new-project',target_project_id:'target',expected_native_id:scenario==='stale'?'old':native,
   }};
   if(scenario==='commit failure') {
    db.exec("CREATE TEMP TRIGGER fail_move BEFORE INSERT ON user_ui_state WHEN NEW.key='project:target' BEGIN SELECT RAISE(ABORT,'simulated destination insert failure'); END");
   }
   const observed:string[]=[];
   const stop=subscribe(e=>{if(e.type==='conversation_new'||e.type==='user.tab_state')observed.push(e.type);});
   const response=await app.inject(request).finally(stop);
   if(scenario!=='success'){
    expect(response.statusCode,response.body).toBe(scenario==='denied'?403:409);
    if(scenario==='rollback')expect(response.json().error).toContain('fixture failed activation');
    else if(scenario==='commit failure') {
     expect(response.json().error).toContain('simulated destination insert failure');
     expect(observed).toEqual([]);
     expect(db.prepare('SELECT count(*) FROM pending_conversation_boundaries').pluck().get()).toBe(0);
     expect(db.prepare("SELECT count(*) FROM events WHERE type='conversation_new'").pluck().get()).toBe(0);
    } else expect(prepareFreshCodexConversation).not.toHaveBeenCalled();
    expect(getSession('new-test')).toMatchObject({project_id:'new-project',codex_session_id:native});
    expect(readEngineHistory('new-test',defaultFresh)).toBeUndefined();
    return;
   }
   expect(response.statusCode,response.body).toBe(200);
   expect(response.json()).toMatchObject({previous_conversation_deletion:'pending',session:{
    id:'new-test',project_id:'target',codex_session_id:defaultFresh,status:'running'}});
   const args=vi.mocked(prepareFreshCodexConversation).mock.calls[0];
   expect(initializing).toBe(200);
   expect(premature).toBe(401);
   expect(earlyTool).toBe(401);
   expect((await capabilities(before)).statusCode).toBe(401);
   expect((await capabilities(args[4]!.AGENT_MANAGER_COLLABORATION_SESSION)).json()).toMatchObject({project_id:'target'});
   expect(args[1]).toBe(target);
   expect(args[5]).toContain('"project_id":"target"');
   expect(args[6]).toContain('Old prompt');
   expect([args[5],args[6]].join(' ')).not.toContain('private source notes');
   expect(readEngineHistory('new-test',defaultFresh)).toContain('Old answer');
   expect(readFileSync(archivePath(),'utf8')).toContain('Old answer');
   const tabs=(key:string)=>JSON.parse((db.prepare('SELECT value FROM user_ui_state WHERE user_id=? AND key=?').get(owner.id,'project:'+key) as {value:string}).value).terminalInstances;
   expect(tabs('new-project')).toEqual([]);
   expect(tabs('target')).toMatchObject([{id:'new-test',customLabel:'修表格'}]);
   expect((await app.inject(request)).statusCode).toBe(409);
  }finally{await app.close();for(const spy of spies)spy.mockRestore();}
 });
 it.each([false,true,'in-flight'])('transfers to the selected Freehand account without opening other engines: %s',async warm=>{
  const count=3;
  vi.useRealTimers();
  const owner=createUser({username:'engine-owner',password:'password1',role:'admin'});
  const db=getDb();
  db.prepare("UPDATE sessions SET created_by_user_id=?,agent_session_host='managed',agent_id='codex' WHERE id='new-test'").run(owner.id);
  writeFileSync(rollout(native),Array.from({length:400},(_,i)=>codexRecord('event_msg',{type:'user_message',message:'Old prompt '+i})+
    codexMessage('answer'+i,'final_answer','Old answer '+i+'x'.repeat(10000))).join(''));
  const target=getAgent('freehand'),source=getAgent('codex');
  const binary=join(historyDir,'agent.cjs');
  writeFileSync(binary,'#!'+process.execPath+'\n'+readFileSync(new URL('./helpers/managed-engine.cjs',import.meta.url),'utf8'),{mode:0o700});
  updateAgentManagement('codex',()=>({defaults:{},providers:Array.from({length:count},(_,i)=>({id:'fixture'+i,name:'Fixture'+i,kind:'responses',enabled:true,
   fields:{baseUrl:'http://127.0.0.1:1/v1',models:['model1'],defaultModel:'model1',protocol:'responses'}}))}));
  for(let i=0;i<count;i++)db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run('agent_management_codex_provider_secret:fixture'+i,sealAgentSecret(randomUUID(),'codex-provider:fixture'+i));
  const unrelated=vi.spyOn(getAgent('pi').launch,'transferEnvironments');
  const spies=[unrelated,
   vi.spyOn(freehand,'command').mockReturnValue(binary),
   vi.spyOn(freehand,'program').mockImplementation(({gateway,env})=>({command:binary,args:['acp'],env:{...env,FAKE_ACP_LOAD:JSON.stringify({model:gateway.model,baseURL:gateway.url,headers:gateway.headers,apiKey:gateway.token})}})),
   vi.spyOn(source.runtime,'read').mockResolvedValue({state:'idle'} as any),
   vi.spyOn(source.input,'hasQueuedFollowUp').mockResolvedValue(false),
   vi.spyOn(source.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond:()=>{}})),
  ];
  const app=Fastify();app.addHook('onRequest',authHook);
  try {
   await app.register(sessionRoutes,{prefix:'/api'});
   await listenModelGateway(app);
   const headers={cookie:'agentmanager_session='+createAuthSession(owner.id)};
   const payload={expected_agent_id:'codex',expected_native_id:native,agent_id:'freehand',environment_id:'provider:fixture0',model_id:'model1',mode:'brief'};
   const request={method:'POST' as const,url:'/api/sessions/new-test/engine/prepare',headers,payload};
   expect((await app.inject({...request,payload:{...payload,expected_native_id:'stale'}})).statusCode).toBe(409);
   const reservation=warm?Promise.resolve(app.inject(request)):null;
   if(warm==='in-flight') await vi.waitFor(()=>expect(freehand.program).toHaveBeenCalledTimes(1),{interval:1});
   if(warm===true){
    const ready=(await reservation)!;
    expect(ready.statusCode,ready.body).toBe(200);
    expect(ready.json()).toEqual({ready:true});
    expect(db.prepare('SELECT agent_id FROM sessions WHERE id=?').pluck().get('new-test')).toBe('codex');
    expect(freehand.program).toHaveBeenCalledTimes(1);
   }
   const response=await app.inject({...request,url:'/api/sessions/new-test/engine'});
   if(reservation) expect((await reservation).statusCode).toBe(200);
   expect(response.statusCode,response.body).toBe(200);
   expect(response.json().session).toMatchObject({agent_id:'freehand',agent_environment_id:'provider:fixture0',status:'running'});
   expect(readEngineHistory('new-test',response.json().session.native_session_id)).toContain('Old prompt 399');
   expect(freehand.program).toHaveBeenCalledTimes(1);
   expect(unrelated).not.toHaveBeenCalled();
  }finally{
   const history=db.prepare("SELECT id FROM sessions WHERE id!='new-test'").pluck().get() as string|undefined;
   if(history&&sessionRecordDeletionState(history)==='pending')await observeRecordDeletion(history).receipt;
   await target.stream.shutdown?.();await app.close();for(const spy of spies)spy.mockRestore();
  }
 },30000);
 it.each(['full','brief','empty','rollback','denied','queued','stale','shared-codex-provider'])('transfers an idle agent across engines: %s',async scenario=>{
  const owner=createUser({username:'engine-owner',password:'password1',role:'admin'});
  const other=createUser({username:'engine-other',password:'password1',role:'admin'});
  const db=getDb();
  db.prepare("UPDATE sessions SET created_by_user_id=?,agent_session_host='managed',agent_id='codex' WHERE id='new-test'").run(owner.id);
  writeFileSync(rollout(native),codexRecord('event_msg',{type:'user_message',message:'Old prompt'})+
    codexMessage('answer','final_answer','Old answer'));
  const source=getAgent('codex'), target=getAgent('claude');
  createClaudeProvider({id:'switch-fixture',name:'Test',apiKey:'fixture',fields:{
   models:['selected'],baseUrl:'https://example.invalid',
  }});
  const sharedCodexProvider=scenario==='shared-codex-provider';
  if(sharedCodexProvider) updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'grok',name:'Grok 2',kind:'responses',enabled:true,
   fields:{baseUrl:'https://example.invalid/v1',models:['selected']}}]}));
  const environment=sharedCodexProvider?'claude-provider:_codex_grok':'claude-provider:switch-fixture';
  const spies=[
   vi.spyOn(source.runtime,'read').mockResolvedValue({state:'idle'} as any),
   vi.spyOn(source.input,'hasQueuedFollowUp').mockResolvedValue(scenario==='queued'),
   vi.spyOn(source.launch,'prepare').mockResolvedValue({nativeId:native,sessionHost:'managed'}),
   vi.spyOn(source.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond:()=>{}})),
   vi.spyOn(target.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond:()=>{}})),
   vi.spyOn(target.lifecycle,'preflight').mockResolvedValue(null),
  ];
  const capture=tabMemory.captureTabConversationMemory;
  let activeAtArchive:string|null|undefined;
  const archive=vi.spyOn(tabMemory,'captureTabConversationMemory').mockImplementation((...args)=>{
   activeAtArchive=getSession('new-test')?.agent_id;
   return capture(...args);
  });
  const ensure=vi.spyOn(claudeSdk,'ensureClaudeRuntime');
  const prepare=vi.spyOn(target.launch,'prepare');
  if (!sharedCodexProvider) prepare.mockImplementation(async(context,task,resume)=>{
   if (scenario==='rollback' && resume) throw Error('fixture failed activation');
   return {nativeId:defaultFresh,sessionHost:'managed'};
  });
  const app=Fastify();
  app.addHook('onRequest',authHook);
  try {
   await app.register(sessionRoutes,{prefix:'/api'});
   const headers={cookie:'agentmanager_session='+createAuthSession(scenario==='denied'?other.id:owner.id)};
   const models=await app.inject({url:`/api/sessions/new-test/engine-models?agent_id=claude&environment_id=${environment}`,headers});
   expect(models.statusCode,models.body).toBe(scenario==='denied'?403:200);
   if (scenario!=='denied') expect(models.json()).toMatchObject({models:[{model_id:'selected'}]});
   const response=await app.inject({method:'POST',url:'/api/sessions/new-test/engine',headers,payload:{
    expected_agent_id:'codex',expected_native_id:scenario==='stale'?'stale':native,agent_id:'claude',environment_id:environment,
    model_id:'selected',mode:['empty','brief'].includes(scenario)?scenario:'full',
   }});
   if (['denied','queued','stale','rollback'].includes(scenario)) {
    expect(response.statusCode,response.body).toBe(scenario==='denied'?403:409);
    expect(getDb().prepare('SELECT tab FROM tab_usage_transitions').all()).toEqual([]);
    if (scenario==='rollback') expect(response.json().error).toContain('fixture failed activation');
    else expect(prepare).not.toHaveBeenCalled();
    expect(getSession('new-test')).toMatchObject({agent_id:'codex',codex_session_id:native});
    expect(readEngineHistory('new-test',defaultFresh)).toBeUndefined();
    return;
   }
   expect(response.statusCode,response.body).toBe(200);
   const transition=getDb().prepare('SELECT events FROM tab_usage_transitions').pluck().get() as string;
   expect(JSON.parse(transition).events).toContainEqual(expect.objectContaining({kind:'engine',before:'codex',after:'claude'}));
   const freshId=sharedCodexProvider ? ensure.mock.calls[0][0] : defaultFresh;
   expect(response.json().session).toMatchObject({id:'new-test',agent_id:'claude',cli_type:'claude',agent_environment_id:environment,
    native_session_id:freshId,claude_session_id:freshId,codex_session_id:null,status:'running'});
   {
    expect(response.json().previous_conversation_deletion).toBe('pending');
    const {history_id: historyId} = response.json();
    if (getSession(historyId)) {
     const deletion = observeRecordDeletion(historyId);
     try { expect(await deletion.receipt).toBe('deleted'); }
     finally { deletion.stop(); }
    }
    expect(getSession(historyId)).toBeNull();
    expect(activeAtArchive).toBe('claude');
    expect(readFileSync(archivePath(),'utf8')).toContain('Old answer');
   }
   const [context,task]=prepare.mock.calls[0];
   expect(task).toBe('');
   expect(context.engineTransfer?.preference.model).toBe('selected');
   if (sharedCodexProvider) {
    const current=sessionAgentContext(getSession('new-test')!);
    expect(await target.controls.read(current)).toMatchObject({provider:'_codex_grok',model:'selected'});
    for (const resume of [false,true]) {
     if (resume) {
      claudeSdk.releaseClaudeRuntime(freshId);
      await target.launch.prepare(current,'',true);
     }
     const runtime=claudeSdk.claudeRuntime(freshId)!;
     const submit=vi.spyOn(runtime,'submit').mockResolvedValue(true);
     expect(await target.input.submit(current,'hello')).toBe(true);
     expect(submit).toHaveBeenCalledOnce();
     expect(ensure.mock.calls.at(-1)?.[5]?.id).toBe('_codex_grok');
    }
    expect(ensure.mock.calls.every(call=>call[5]?.id==='_codex_grok')).toBe(true);
   }
   const history=readEngineHistory('new-test',freshId);
   expect(history).toBe(context.engineTransfer?.history);
   if (scenario==='empty') expect(history).toBe('');
   else {
    expect(history).toContain('Old prompt');
    expect(history).toContain('Old answer');
    if (scenario==='brief') expect(parseBriefContext(history!)?.context.turns).toHaveLength(1);
   }
   if (scenario==='full') {
    const back='019ff001-4444-7444-8444-444444444444';
    const runtime=vi.spyOn(target.runtime,'read').mockResolvedValue({state:'ready'} as any);
    const validate=vi.spyOn(source.launch,'validateSelection').mockResolvedValue({preference:{model:'reverse',effort:'high'}});
    const launch=vi.mocked(source.launch.prepare).mockResolvedValue({nativeId:back,sessionHost:'managed'});
    try {
     const reverse=await app.inject({method:'POST',url:'/api/sessions/new-test/engine',headers,payload:{
      expected_agent_id:'claude',expected_native_id:defaultFresh,agent_id:'codex',environment_id:'native',
      model_id:'reverse',mode:'full',
     }});
     expect(reverse.statusCode,reverse.body).toBe(200);
     expect(reverse.json().session).toMatchObject({id:'new-test',agent_id:'codex',native_session_id:back,claude_session_id:null});
     expect(launch.mock.calls[0][0].engineTransfer?.history).toBe(history);
    } finally {runtime.mockRestore();validate.mockRestore();}
   }
  } finally {
   await app.close();
   if (sharedCodexProvider && ensure.mock.calls.length) claudeSdk.releaseClaudeRuntime(ensure.mock.calls[0][0]);
   archive.mockRestore();
   ensure.mockRestore();
   prepare.mockRestore();
   for (const spy of spies) spy.mockRestore();
  }
 });
 it.each([false,true])('authorizes the MCP startup of a history-preserving replacement (failure: %s)',async fails=>{
  const user=createUser({username:'transfer-owner',password:'password1',role:'admin'});
  const projectPath=join(historyDir,'project');
  mkdirSync(projectPath);
  getDb().prepare("UPDATE projects SET path=?,owner_id=? WHERE id='new-project'").run(projectPath,user.id);
  getDb().prepare("UPDATE sessions SET status='failed',created_by_user_id=?,agent_session_host='managed' WHERE id='new-test'").run(user.id);
  writeFileSync(rollout(native),codexRecord('session_meta',{id:native}));
  writeFileSync(rollout(defaultFresh),codexRecord('session_meta',{id:defaultFresh}));
  const agent=getAgent('codex');
  vi.spyOn(agent.runtime,'read').mockResolvedValue({state:'idle'} as any);
  vi.spyOn(agent.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond:()=>{}}));
  const app=Fastify();
  app.addHook('onRequest',authHook);
  let authorization:string|undefined;
  const capabilities=()=>app.inject({url:'/api/agent-docs/capabilities',headers:authorization?{authorization}:{}});
  try{
   await app.register(agentDocsRoutes,{prefix:'/api'});
   const checkStartup=async()=>{
    expect(getSession('new-test')?.status).toBe('launching');
    const handshake=await app.inject({method:'POST',url:'/api/agent-docs/mcp',headers:{
     authorization,accept:'application/json, text/event-stream',
    },payload:{jsonrpc:'2.0',id:1,method:'initialize',params:{
     protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fork-fixture',version:'1'},
    }}});
    expect(handshake.statusCode).toBe(200);
    const response=await capabilities();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({source_tab_id:'new-test',project_id:'new-project',user:{id:user.id}});
   };
   expect((await capabilities()).statusCode).toBe(401);
   const launch=vi.spyOn(agent.launch,'prepare').mockImplementation(async ()=>{
    await checkStartup();
    return {nativeId:defaultFresh,sessionHost:'managed'};
   });
   const replacement={environmentId:'native',copiesHistory:true,prepare:async(context:Parameters<typeof agent.launch.prepare>[0])=>{
    authorization='Bearer '+context.platformToolEnvironment?.AGENT_MANAGER_COLLABORATION_SESSION;
    await checkStartup();
    if(fails)throw Error('fixture fork failed');
    return defaultFresh;
   }};
   const result=await newSessionConversation('new-test',undefined,replacement,native);
   if(fails){
    expect(result).toMatchObject({ok:false,error:'fixture fork failed'});
    expect(getSession('new-test')).toMatchObject({status:'failed',codex_session_id:native});
    expect((await capabilities()).statusCode).toBe(401);
    expect(launch).not.toHaveBeenCalled();
   }else{
    expect(result.ok,result.error).toBe(true);
    expect(getSession('new-test')).toMatchObject({status:'running',native_session_id:defaultFresh});
    expect((await capabilities()).statusCode).toBe(200);
   }
  }finally{await app.close();}
 });
 it.each(['new', 'brief', 'reload', 'compact'] as const)('keeps the platform identity through %s', async operation => {
  const catalog=vi.spyOn(await import('../src/services/platform-skills.js'),'platformSkillCatalog');
  const user = createUser({username:'tab-owner',password:'password1',role:'admin'});
  initWorkingMemory();
  const notes='目标导出 PDF，硬约束只读，中文字体未验收，原始回执 test-receipt';
  expect(replaceWorkingMemory('new-test',user.id,'new-project',0,notes).status).toBe('saved');
  getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(user.id);
  writeFileSync(rollout(native),codexRecord('session_meta',{id:native})+
   codexRecord('event_msg',{type:'task_started',turn_id:'turn'})+
   codexRecord('event_msg',{type:'user_message',turn_id:'turn',message:'归档问题'})+
   codexMessage('archive-final','final_answer','归档答复')+
   codexRecord('token_usage_record',{turn_id:'turn',response_id:'receipt',usage:{input_tokens:100,cached_input_tokens:30,output_tokens:10,total_tokens:110}})+
   codexRecord('event_msg',{type:'task_complete',turn_id:'turn'}));
  if(operation!=='brief') await updateSessionFacts(sessionAgentContext(getSession('new-test')!),rollout(native));
  const runtime = vi.spyOn(getAgent('codex').runtime,'read').mockResolvedValue({state:'idle'} as any);
  const identity = 'Platform agent identity: {"source_tab_id":"new-test","project_id":"new-project"}';
  const replaces = operation === 'new' || operation === 'brief';
  try {
   const result = replaces
     ? await newSessionConversation('new-test',undefined,undefined,native,undefined,{automated:operation==='brief',brief:operation==='brief'})
     : operation === 'reload' ? await reloadAgentSessionById('new-test')
     : await compactSessionConversation('new-test',native);
   expect(result).toMatchObject({ok:true});
   if(replaces){
     expect(catalog).toHaveBeenCalledOnce();
     expect(prepareCodexModelRecovery).toHaveBeenCalledWith(defaultFresh,null,expect.objectContaining({
       AGENT_MANAGER_COLLABORATION_SESSION:expect.any(String),
     }));
     expect(runtime.mock.calls.filter(([c])=>c.nativeId===native&&c.executionOnly)).toHaveLength(2);
   }
   const current = getSession('new-test')!;
   const transitions=getDb().prepare(`SELECT json_extract(events,'$.events[0].kind') FROM tab_usage_transitions WHERE tab='new-test'`).pluck().all();
   expect(transitions).toEqual(replaces?[operation]:[]);
   expect(current).toMatchObject({id:'new-test',project_id:'new-project',codex_session_id:replaces?defaultFresh:native});
   expect(current.task).toBe(operation === 'new' ? '' : 'Do not submit old task');
   expect(readTabUsageIntervals(sessionAgentContext(current),{})?.rows).toMatchObject([
    {kind:'final',usage:{requests:1,tokens:{total_tokens:110}}},
   ]);
   const instructions = (await sessionPlatformTools(current)).platformSkillInstructions;
   expect(instructions).toContain(identity);
   expect(instructions).not.toContain(CONVERSATION_HISTORY_HINT);
   expect(instructions).toContain(notes);
   expect(instructions).toContain('自主决定');
   expect(instructions).not.toContain('复杂任务先复述');
   expect((await listTabConversationMemory('new-test',{limit:10})).messages.map(message=>message.text)).toEqual(['归档问题','归档答复']);
   if (replaces) {
    const archived = await previousTabConversations(sessionAgentContext(current));
    expect(archived?.rows.find(row => row.kind === 'final')?.statistics?.conclusion).toMatchObject({
     requests:1,tokens:{total_tokens:110},
    });
    const launchInstructions = vi.mocked(prepareFreshCodexConversation).mock.calls[0][5];
    expect(launchInstructions).toContain(identity);
    expect(launchInstructions).toMatch(/history 用 find.*用户指定或确有需要.*global.*search 查归档.*read 按 message_id/);
    expect(launchInstructions).not.toContain('归档问题');
   }
   if (operation === 'reload') expect(configureStreamingPlatformSkills).toHaveBeenCalledWith(
    native,expect.stringContaining(identity),true,expect.objectContaining({
     AGENT_MANAGER_COLLABORATION_SESSION:expect.any(String),
     AGENT_MANAGER_COLLABORATION_URL:expect.any(String),
    }),
   );
  } finally { runtime.mockRestore(); }
 });
 it.each([
  ['codex','new'], ['codex','brief'], ['claude','new'], ['claude','brief'],
 ] as const)('scopes %s knowledge cards to the conversation after %s', async (agent, operation) => {
  const user = createUser({username:'knowledge-owner',password:'password1',role:'admin'});
  getDb().prepare("UPDATE sessions SET cli_type=?,codex_session_id=?,claude_session_id=?,created_by_user_id=? WHERE id='new-test'")
   .run(agent,agent==='codex'?native:null,agent==='claude'?native:null,user.id);
  const adapter = getAgent(agent);
  vi.spyOn(adapter.runtime,'read').mockResolvedValue({state:'idle'} as any);
  if (agent === 'claude') {
   vi.spyOn(claudeArchive,'resolveClaudeDir').mockReturnValue(historyDir);
   vi.spyOn(adapter.lifecycle,'preflight').mockResolvedValue(null);
   vi.spyOn(adapter.lifecycle,'prepareFresh').mockResolvedValue(defaultFresh);
   vi.spyOn(adapter.launch,'prepare').mockResolvedValue({nativeId:defaultFresh});
   vi.spyOn(adapter.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond:()=>{}}));
   writeFileSync(join(historyDir,`${native}.jsonl`),'{}\n');
  } else {
   writeFileSync(rollout(native),'{}\n');
  }
  const app = Fastify();
  app.addHook('onRequest',authHook);
  await app.register(agentDocsRoutes,{prefix:'/api'});
  await app.register(sharedKnowledgeRoutes,{prefix:'/api'});
  const headers = {cookie:`agentmanager_session=${createAuthSession(user.id)}`};
  const authorization = 'Bearer ' + agentDocsLaunch(getSession('new-test')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  const cardPath = '/api/knowledge/tabs/new-test/changes';
  const cards = async () => (await app.inject({url:cardPath,headers})).json().changes;
  const write = async (kind: 'memory' | 'skill', item_id: string) => app.inject({method:'POST',
   url:'/api/agent-docs/knowledge/project/revisions',headers:{authorization},payload:{
    operation:'write',kind,item_id,request_id:item_id,base_revision:0,title:item_id,
    description:'Knowledge card fixture',reason:'Verified in isolation',content:'Knowledge body.',
   }});
  try {
   expect((await write('memory','old-memory')).statusCode).toBe(200);
   expect((await write('skill','old-skill')).statusCode).toBe(200);
   await writeKnowledge({scope:'platform'},{
    operation:'write',kind:'memory',item_id:'legacy-memory',base_revision:0,request_id:'legacy-memory',
    title:'Legacy memory',description:'Revision saved before conversation scoping',reason:'Compatibility fixture',
    content:'Existing platform knowledge.',keywords:[],startup:false,
   },{user_id:user.id,project_id:'new-project',tab_id:'new-test'});
   expect(await cards()).toEqual(expect.arrayContaining([
    expect.objectContaining({id:'old-memory'}), expect.objectContaining({id:'old-skill'}),
    expect.objectContaining({id:'legacy-memory',scope:'platform'}),
   ]));
   const result = await newSessionConversation('new-test',undefined,undefined,native,undefined,{automated:operation==='brief',brief:operation==='brief'});
   expect(result.ok).toBe(true);
   expect(await cards()).toEqual([]);
   expect((await write('memory','old-memory')).statusCode).toBe(200);
   expect((await write('skill','new-skill')).statusCode).toBe(200);
   expect(await cards()).toEqual([expect.objectContaining({id:'new-skill'})]);
   const shared = await app.inject({url:'/api/knowledge?project_id=new-project',headers});
   expect(shared.json().items).toEqual(expect.arrayContaining([
    expect.objectContaining({id:'old-memory'}), expect.objectContaining({id:'old-skill'}),
   ]));
  } finally {
   await app.close();
   vi.restoreAllMocks();
  }
 });
 it('starts a managed conversation without spawning a PTY',async()=>{
  const adapter=getAgent('codex');
  const observe=vi.spyOn(adapter.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond:()=>{}}));
  try {
    expect((await newSessionConversation('new-test')).ok).toBe(true);
    expect(fork).not.toHaveBeenCalled();
    expect(isSessionActive('new-test')).toBe(true);
    expect(getSession('new-test')).toMatchObject({codex_session_id:defaultFresh,status:'running',pid:null,agent:{sessionHost:'managed'}});
  } finally {observe.mockRestore();}
 });
 it('rejects a stale native identity before touching the current conversation',async()=>{
  const result=await newSessionConversation('new-test',undefined,undefined,'replaced-native');
  expect(result.ok).toBe(false);expect(result.error).toContain('原生会话已变化');
  expect(prepareCodexReload).not.toHaveBeenCalled();expect(prepareFreshCodexConversation).not.toHaveBeenCalled();expect(fork).not.toHaveBeenCalled();
  expect(getSession('new-test')?.codex_session_id).toBe(native);
 });
 it('does not replace an expected conversation that started running after the send check',async()=>{
  const runtime=vi.spyOn(getAgent('codex').runtime,'read').mockResolvedValue({state:'running'} as any);
  try{
   const result=await newSessionConversation('new-test',undefined,undefined,native);
   expect(result.ok).toBe(false);expect(result.error).toContain('尚未结束');expect(prepareCodexReload).not.toHaveBeenCalled();expect(fork).not.toHaveBeenCalled();
   expect(getSession('new-test')?.codex_session_id).toBe(native);
  }finally{runtime.mockRestore();}
 });
 it.each(['idle','ready'] as const)('creates a fresh conversation when the expected identity is %s',async state=>{
  const runtime=vi.spyOn(getAgent('codex').runtime,'read').mockResolvedValue({state} as any);
  try{
   const result=await newSessionConversation('new-test',undefined,undefined,native);
   expect(result.ok).toBe(true);expect(getSession('new-test')?.codex_session_id).not.toBe(native);expect(prepareFreshCodexConversation).toHaveBeenCalledOnce();
  }finally{runtime.mockRestore();}
 });
 it('rejects a changed source environment even if its native ID is unchanged',async()=>{
  const adapter=getAgent('codex'),runtime=vi.spyOn(adapter.runtime,'read').mockResolvedValue({state:'idle'} as any);
  const discard=vi.spyOn(adapter.lifecycle,'discardFresh').mockResolvedValue();
  vi.mocked(prepareFreshCodexConversation).mockImplementationOnce(async()=>{getDb().prepare("UPDATE sessions SET agent_environment_id='other' WHERE id='new-test'").run();return '019ff001-3333-7333-8333-333333333333';});
  try{const result=await newSessionConversation('new-test',undefined,undefined,native);expect(result).toMatchObject({ok:false,error:'原会话已变化，未发送简要历史'});expect(discard).toHaveBeenCalledOnce();expect(fork).not.toHaveBeenCalled();}
  finally{getDb().prepare("UPDATE sessions SET agent_environment_id=NULL WHERE id='new-test'").run();runtime.mockRestore();discard.mockRestore();}
 });
 it.each(['success','no-match','unknown','other-error','unauthorized'] as const)('handles an unavailable Codex model during new conversation creation (%s)',async scenario=>{
  initAccountStatus();
  const owner=createUser({username:'fresh-owner',password:'password1',role:'admin'});
  const other=createUser({username:'fresh-other',password:'password1',role:'admin'});
  getDb().prepare("UPDATE sessions SET created_by_user_id=?,agent_session_host='managed' WHERE id='new-test'").run(owner.id);
  writeFileSync(rollout(native),codexRecord('event_msg',{type:'user_message',message:'Old prompt'}));
  const candidates=['account:first','account:second'];
  for(const id of candidates){
   getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config) VALUES(?,'codex',?,'account',1,?)")
    .run(id,id,JSON.stringify({username:id.slice(8),port:22,codexCommand:'codex',codexHome:''}));
  }
  const agent=getAgent('codex');
  const listed=vi.spyOn(agent.quota,'handoffAccounts').mockReturnValue(candidates.map(id=>({id,label:id})));
  const verified=vi.spyOn(agent.quota,'verifyHandoffAccount').mockResolvedValue(undefined);
  const source=vi.spyOn(agent.lifecycle,'prepareFresh').mockRejectedValue(scenario==='other-error'
   ? Error('模型目录暂时离线') : new AgentAccountHandoffError('model_unsupported'));
  const target=vi.spyOn(agent.lifecycle,'prepareFreshInEnvironment').mockImplementation(async (_context,id)=>{
   if(scenario==='unknown')throw new AgentSubmissionError('新原生会话是否创建尚未确认','unknown');
   if(id===candidates[0]||scenario==='no-match')throw Error('该模型或推理强度当前不可用');
   return defaultFresh;
  });
  const launch=vi.spyOn(agent.launch,'prepare').mockResolvedValue({nativeId:defaultFresh,sessionHost:'managed'});
  const observe=vi.spyOn(agent.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond:()=>{}}));
  const app=Fastify();
  app.addHook('onRequest',authHook);
  try{
   await app.register(sessionRoutes,{prefix:'/api'});
   const cookie='agentmanager_session='+createAuthSession(scenario==='unauthorized'?other.id:owner.id);
   const response=await app.inject({method:'POST',url:'/api/sessions/new-test/new-conversation',headers:{cookie},payload:{}});
   if(scenario==='success'){
    expect(response.statusCode,response.body).toBe(200);
    expect(response.json()).toMatchObject({ok:true,session:{id:'new-test',native_session_id:defaultFresh,agent_environment_id:candidates[1]},
     account_handoff:{native_id:defaultFresh,environment_id:candidates[1]}});
    expect(target.mock.calls.map(([,id,model])=>[id,model])).toEqual(candidates.map(id=>[id,undefined]));
    expect(launch).toHaveBeenCalledOnce();
   }else{
    expect(response.statusCode,response.body).toBe(scenario==='unauthorized'?404:scenario==='unknown'?503:409);
    expect(getSession('new-test')).toMatchObject({codex_session_id:native,agent_environment_id:null,status:'running'});
    expect(existsSync(rollout(native))).toBe(true);
    expect(getDb().prepare('SELECT count(*) n FROM sessions').get()).toEqual({n:1});
    expect(launch).not.toHaveBeenCalled();
    expect(target).toHaveBeenCalledTimes(scenario==='no-match'?2:scenario==='unknown'?1:0);
   }
   if(scenario==='unauthorized'){
    expect(source).not.toHaveBeenCalled();expect(listed).not.toHaveBeenCalled();
   }
   expect(submitStreamingCodexInput).not.toHaveBeenCalled();
  }finally{
   await app.close();
   source.mockRestore();target.mockRestore();listed.mockRestore();verified.mockRestore();launch.mockRestore();observe.mockRestore();
  }
 });
 it('checks brief text only after switching, binds confirmation to the exact text and refuses other users',async()=>{
  const owner=createUser({username:'brief-owner',password:'password1',role:'admin'});
  const other=createUser({username:'not-owner',password:'password1',role:'admin'});
  const db=getDb();
  db.prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(owner.id);
  const app=Fastify();
  app.addHook('onRequest',authHook);
  await app.register(sessionRoutes,{prefix:'/api'});
  const headers={cookie:'agentmanager_session='+createAuthSession(owner.id)};
  const runtime=vi.spyOn(getAgent('codex').runtime,'read').mockResolvedValue({state:'idle'} as any);
  const url='/api/sessions/new-test/new-conversation';
  const payload={brief:true,expected_native_id:native,brief_check_input:'上下文和草稿'};
  try{
   expect((await app.inject({method:'POST',url,payload,headers:{cookie:'agentmanager_session='+createAuthSession(other.id)}})).statusCode).toBe(404);
   for(const invalid of [{brief:false},{expected_native_id:undefined},{brief_check_input:12},{brief_check_input:'量'.repeat(22000)}]){
    expect((await app.inject({method:'POST',url,payload:{...payload,...invalid},headers})).statusCode).toBe(400);
   }
   expect(prepareFreshCodexConversation).not.toHaveBeenCalled();
   const reply=await app.inject({method:'POST',url,payload,headers});
   expect(reply.statusCode).toBe(200);
   const {session,send_guard}=reply.json();
   expect(send_guard).toMatchObject({native_id:defaultFresh,token:expect.any(String)});
   const {validGuardToken}=await import('../src/services/conversation-send-guard.js');
   const input={input:payload.brief_check_input,attachments:[],batch:null};
   expect(validGuardToken(send_guard.token,session,owner.id,input)).toBe(true);
   expect(validGuardToken(send_guard.token,session,owner.id,{...input,input:'changed'})).toBe(false);
   expect(validGuardToken(send_guard.token,session,other.id,input)).toBe(false);
   expect(submitStreamingCodexInput).not.toHaveBeenCalled();
  }finally{runtime.mockRestore();await app.close();}
 });

 it('returns a ready conversation while its old history is still being archived', async () => {
  const user = createUser({ username: 'archive-owner', password: 'password1', role: 'admin' });
  getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(user.id);
  writeFileSync(rollout(native), codexRecord('event_msg', { type: 'user_message', message: 'Previous prompt' }) +
    codexMessage('archive-finish', 'final_answer', 'Previous reply'));
  writeFileSync(rollout(defaultFresh), '{}\n');

  let pause!: () => void, resume!: () => void;
  const started = new Promise<void>(resolve => { pause = resolve; });
  const released = new Promise<void>(resolve => { resume = resolve; });
  const readConversation = conversationReader.readConversation;
  const reader = vi.spyOn(conversationReader, 'readConversation').mockImplementation(async (binding, query) => {
    if (binding.native_session_id === native && query?.plainText) { pause(); await released; }
    return readConversation(binding, query);
  });
  const app = Fastify();
  app.addHook('onRequest', authHook);
  await app.register(sessionRoutes, { prefix: '/api' });
  await app.register(agentDocsRoutes, { prefix: '/api' });
  for(const payload of [{preparation_ms:30},{brief:true,preparation_ms:-1},{brief:true,preparation_ms:120001}]){
    const invalid=await app.inject({method:'POST',url:'/api/sessions/new-test/new-conversation',
      payload,headers:{cookie:'agentmanager_session='+createAuthSession(user.id)}});
    expect(invalid.statusCode).toBe(400);
  }
  const response = app.inject({ method: 'POST', url: '/api/sessions/new-test/new-conversation',
    payload: {brief:true,preparation_ms:430}, headers: { cookie: `agentmanager_session=${createAuthSession(user.id)}` } });
  let stopObserving = () => {};
  try {
    await started;
    expect(getSession('new-test')).toMatchObject({ codex_session_id: defaultFresh, status: 'running' });
    const reply = await response;
    expect(reply.statusCode).toBe(200);
    const result = reply.json();
    expect(result.previous_conversation_deletion).toBe('pending');
    expect(getSession(result.history_id)).toMatchObject({ codex_session_id: native, status: 'cancelled' });
    expect(existsSync(rollout(native))).toBe(true);
    expect(existsSync(archivePath())).toBe(false);
    const credentials=agentDocsLaunch(getSession('new-test')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
    const memory = () => app.inject({ url: '/api/agent-docs/memory', headers: { authorization: 'Bearer ' + credentials } });
    expect((await memory()).json()).toMatchObject({ messages: [], archive_state: 'pending' });

    const deletion = observeRecordDeletion(result.history_id);
    stopObserving = deletion.stop;
    resume();
    expect(await deletion.receipt).toBe('deleted');
    expect(getSession(result.history_id)).toBeNull();
    expect(existsSync(rollout(native))).toBe(false);
    const archive = (await memory()).json();
    expect(archive).not.toHaveProperty('archive_state');
    const boundary=(await previousTabConversations(sessionAgentContext(getSession('new-test')!)))?.rows.at(-1);
    expect(boundary?.kind).toBe('brief');
    expect(boundary?.duration_ms).toBeGreaterThanOrEqual(430);
    expect(archive.messages.map((row: {text: string}) => row.text)).toEqual(['Previous prompt', 'Previous reply']);
    expect(getSession('new-test')).toMatchObject({ codex_session_id: defaultFresh, status: 'running' });
  } finally {
    stopObserving();
    resume();
    await response;
    await app.close();
    reader.mockRestore();
  }
 });

 it('retains old history on a background archive failure and archives it before a retry can delete it', async () => {
  const user = createUser({ username: 'retry-owner', password: 'password1', role: 'admin' });
  getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(user.id);
  writeFileSync(rollout(native), codexRecord('event_msg', { type: 'user_message', message: 'Retryable history' }) +
    codexMessage('archive-retry', 'final_answer', 'History before cleanup'));
  writeFileSync(rollout(defaultFresh), '{}\n');
  const original = conversationReader.readConversation;
  const reader = vi.spyOn(conversationReader, 'readConversation').mockImplementation((binding, query) => {
    if (binding.native_session_id === native && query?.plainText) return Promise.reject(Object.assign(Error('fixture archive failure'),{code:'EACCES'}));
    return original(binding, query);
  });
  const app = Fastify();
  app.addHook('onRequest', authHook);
  await app.register(sessionRoutes, { prefix: '/api' });
  await app.register(agentDocsRoutes, { prefix: '/api' });
  const headers = {cookie: `agentmanager_session=${createAuthSession(user.id)}`};
  let stopObserving = () => {};
  try {
    const reply = await app.inject({ method:'POST', url:'/api/sessions/new-test/new-conversation', payload:{}, headers });
    expect(reply.statusCode).toBe(200);
    const { history_id } = reply.json();
    await vi.waitFor(() => expect(sessionRecordDeletionState(history_id)).toBe('failed'));
    expect(existsSync(rollout(native))).toBe(true);
    expect(getSession(history_id)?.codex_session_id).toBe(native);
    const credentials = agentDocsLaunch(getSession('new-test')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
    const receipt = await app.inject({ url:'/api/agent-docs/memory', headers:{authorization:'Bearer '+credentials} });
    expect(receipt.json()).toMatchObject({ archive_state:'failed' });

    reader.mockRestore();
    const deletion = observeRecordDeletion(history_id);
    stopObserving = deletion.stop;
    const retry = await app.inject({ method:'DELETE', url:`/api/sessions/${history_id}/record?stop=true&background=true`, headers });
    expect(retry.statusCode).toBe(202);
    expect(await deletion.receipt).toBe('deleted');
    expect(getSession(history_id)).toBeNull();
    expect(readFileSync(archivePath(),'utf8')).toContain('History before cleanup');
    expect(existsSync(rollout(native))).toBe(false);
    expect(getSession('new-test')?.codex_session_id).toBe(defaultFresh);
  } finally {
    stopObserving();
    await app.close();
    reader.mockRestore();
  }
 });

 it('returns the new tab through HTTP before purging the old Codex rollout and platform history',async()=>{
  writeFileSync(rollout(native),codexRecord('event_msg',{type:'user_message',message:'修表格焦点'},'2026-11-26T10:00:00Z')
   +codexMessage('table-progress','commentary','正在检查表格。','2026-11-26T10:01:00Z')
   +codexRecord('response_item',{type:'function_call_output',output:'raw_tool_omit'})
   +codexMessage('table-final','final_answer','已完成焦点回归。','2026-11-26T10:02:00Z'));
  writeFileSync(rollout(defaultFresh),'{}\n');
  getDb().prepare("INSERT INTO tasks(id,title,session_id) VALUES('old-task','Old task','new-test')").run();
  const user=createUser({username:'new-owner',password:'password1',role:'admin'});
  getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(user.id);
  let releaseUsage!:()=>void;
  const preserve=vi.spyOn(getAgent('codex').statistics.facts!,'preserveAccountUsage')
   .mockReturnValueOnce(new Promise(resolve=>{releaseUsage=resolve;}));
  const app=Fastify();
  app.addHook('onRequest',authHook);
  await app.register(sessionRoutes,{prefix:'/api'});
  await app.register(agentDocsRoutes,{prefix:'/api'});
  let stopObserving = () => {};
  try{
   const response=await app.inject({method:'POST',url:'/api/sessions/new-test/new-conversation',payload:{},
    headers:{cookie:`agentmanager_session=${createAuthSession(user.id)}`}});
   expect(response.statusCode).toBe(200);
   const result=response.json();
   expect(result).toMatchObject({ok:true,previous_conversation_deletion:'pending',
    session:{id:'new-test',codex_session_id:defaultFresh,status:'running'}});
   expect(getSession(result.history_id)).toMatchObject({codex_session_id:native,status:'cancelled'});
   expect(sessionRecordDeletionState(result.history_id)).toBe('pending');
   expect(existsSync(rollout(native))).toBe(true);
   const deletion = observeRecordDeletion(result.history_id);
   stopObserving = deletion.stop;
   releaseUsage();
   expect(await deletion.receipt).toBe('deleted');
   expect(getSession(result.history_id)).toBeNull();
   expect(getDb().prepare('SELECT id FROM sessions').all()).toEqual([{id:'new-test'}]);
   expect(getDb().prepare('SELECT session_id FROM conversation_attachments').all()).toEqual([]);
   expect(getDb().prepare("SELECT session_id FROM tasks WHERE id='old-task'").get()).toEqual({session_id:null});
   expect(existsSync(rollout(native))).toBe(false);
   expect(existsSync(rollout(defaultFresh))).toBe(true);
   const text=readFileSync(archivePath(),'utf8');
   expect(text).toContain('修表格焦点');expect(text).toContain('正在检查表格。');expect(text).toContain('已完成焦点回归。');
   expect(text).not.toContain('raw_tool_omit');
   vi.useRealTimers();
   const credentials=agentDocsLaunch(getSession('new-test')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
   const memory=async(query:string)=>app.inject({url:'/api/agent-docs/memory'+query,headers:{authorization:'Bearer '+credentials}});
   const scoped=await memory('?from=2026-11-26T10:01:00Z&to=2026-11-26T10:02:00Z');
   expect(scoped.json().messages).toEqual([expect.objectContaining({phase:'commentary',entry_number:2,text:'正在检查表格。'})]);
   const keyword=(await memory('?q='+encodeURIComponent('焦点')+'&limit=1')).json();
   expect(keyword.messages).toEqual([expect.objectContaining({phase:'final',entry_number:3})]);
   expect((await memory('?q='+encodeURIComponent('焦点')+'&before='+keyword.next_before)).json().messages)
    .toEqual([expect.objectContaining({role:'user',entry_number:1})]);
   const regex=await memory('?from_entry=2&to_entry=3&regex='+encodeURIComponent('完成.+回归'));
   expect(regex.json().messages).toEqual([expect.objectContaining({entry_number:3,text:'已完成焦点回归。'})]);
   expect((await memory('?regex=%5B')).statusCode).toBe(422);
   expect((await memory('/'+regex.json().messages[0].id)).json()).toMatchObject({text:'已完成焦点回归。',next_offset:null});
   expect((await memory('?tab_id=unrelated')).statusCode).toBe(404);
   expect((await memory('?target_tab_id=unrelated')).statusCode).toBe(400);
   expect((await app.inject({url:'/api/agent-docs/memory'})).statusCode).toBe(401);
   const historyTool=async(args:Record<string,unknown>)=>(await app.inject({method:'POST',url:'/api/agent-docs/mcp',
    headers:{authorization:'Bearer '+credentials,accept:'application/json, text/event-stream'},
    payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'platform_api',
     arguments:{action:'invoke_tool',tool:'history',arguments:args}}}})).json().result;
   const recent = (await historyTool({action:'search',limit:2})).structuredContent;
   expect(recent.messages).toHaveLength(2);
   expect((await historyTool({action:'search',query:' ',limit:2})).structuredContent).toEqual(recent);
   expect((await memory('?q=&limit=2')).json()).toEqual(recent);
   expect((await historyTool({action:'search',query:'焦点',limit:1})).structuredContent).toEqual(keyword);
   expect((await historyTool({action:'read',message_id:regex.json().messages[0].id})).structuredContent)
    .toMatchObject({text:'已完成焦点回归。',next_offset:null});
   expect(await historyTool({action:'search',regex:'['})).toMatchObject({isError:true,structuredContent:{status_code:422}});
   expect(releaseCodexConversation).toHaveBeenCalledWith(native);
   expect(getSession('new-test')).toMatchObject({pid:null,agent:{sessionHost:'managed'}});
   expect(fork).not.toHaveBeenCalled();
  }finally{stopObserving();releaseUsage();await app.close();preserve.mockRestore();}
 });
 it('purges the original Claude log after the managed replacement is ready',async()=>{
  const user=createUser({username:'claude-archive-owner',password:'password1',role:'admin'});
  getDb().prepare("UPDATE sessions SET cli_type='claude',codex_session_id=NULL,claude_session_id=?,created_by_user_id=? WHERE id='new-test'").run(native,user.id);
  const oldFile=join(historyDir,`${native}.jsonl`),newFile=join(historyDir,`${defaultFresh}.jsonl`);
  const ts='2026-11-26T10:00:00Z';
  const line=(record:object)=>JSON.stringify({timestamp:ts,...record})+'\n';
  writeFileSync(oldFile,line({type:'user',uuid:'claude-input',message:{role:'user',content:'检查键盘操作'}})
   +line({type:'assistant',uuid:'claude-progress',parentUuid:'claude-input',message:{role:'assistant',id:'api-progress',stop_reason:'tool_use',content:[
    {type:'thinking',thinking:'internal_thinking_omit'},{type:'text',text:'开始检查'},
    {type:'tool_use',id:'api-tool',name:'Bash',input:{command:'internal_command_omit'}}]}})
   +line({type:'assistant',uuid:'claude-final',parentUuid:'claude-input',message:{role:'assistant',id:'api-final',stop_reason:'end_turn',usage:{input_tokens:120,output_tokens:10,cache_read_input_tokens:0,cache_creation_input_tokens:0},content:[{type:'text',text:'键盘操作通过'}]}}));
  writeFileSync(newFile,'{}\n');
  vi.spyOn(claudeArchive,'resolveClaudeDir').mockReturnValue(historyDir);
  const adapter=getAgent('claude');
  vi.spyOn(adapter.lifecycle,'preflight').mockResolvedValue(null);
  vi.spyOn(adapter.lifecycle,'prepareFresh').mockResolvedValue(defaultFresh);
  const launch = vi.spyOn(adapter.launch,'prepare').mockResolvedValue({nativeId:defaultFresh});
  vi.spyOn(adapter.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond:()=>{}}));
  const result=await newSessionConversation('new-test',undefined,undefined,undefined,undefined,{deferArchive:true});
  expect(result).toMatchObject({ok:true,previous_conversation_deletion:'pending'});
  expect(getSession('new-test')).toMatchObject({native_session_id:defaultFresh,status:'running'});
  const [launchContext, task] = launch.mock.calls[0];
  expect(task).toBe('');
  expect(launchContext.platformToolInstructions).toContain('read 按 message_id');
  expect(launchContext.platformToolInstructions).not.toContain('检查键盘操作');
  expect(existsSync(oldFile)).toBe(true);
  expect(existsSync(archivePath())).toBe(false);
  const worker=startCleanupWorker();
  try{
   expect(await worker.result).toEqual({ ok: true });
   expect(getSession(result.history_id!)).toBeNull();
   expect(existsSync(oldFile)).toBe(false);
   expect(existsSync(newFile)).toBe(true);
   expect((await listTabConversationMemory('new-test',{limit:10})).messages.map(message=>[message.phase,message.text]))
    .toEqual([[null,'检查键盘操作'],['commentary','开始检查'],['final','键盘操作通过']]);
   expect(readFileSync(archivePath(),'utf8')).not.toMatch(/internal_thinking_omit|internal_command_omit/);
   const timeline=await previousTabConversations(sessionAgentContext(getSession('new-test')!));
   expect(timeline?.rows.map(row=>row.kind)).toEqual(['user','progress','final','new']);
   expect(timeline?.rows.find(row=>row.kind==='final')?.statistics?.conclusion?.tokens?.total_tokens).toBe(130);
   expect(JSON.stringify(timeline)).not.toMatch(/internal_thinking_omit|internal_command_omit/);
  }finally{await worker.close();}
 });
 it('appends incrementally to the same archive across native compactions and a new conversation',async()=>{
  const user=createUser({username:'incremental-archive-owner',password:'password1',role:'admin'});
  getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(user.id);
  writeFileSync(rollout(native),codexMessage('one','final_answer','阶段一，第一条。'));
  expect((await compactSessionConversation('new-test',native)).ok).toBe(true);
  const first=readFileSync(archivePath(),'utf8');
  appendFileSync(rollout(native),codexRecord('compacted',{message:'内部压缩摘要'})+codexMessage('two','final_answer','阶段一，第二条。'));
  expect((await compactSessionConversation('new-test',native)).ok).toBe(true);
  const second=readFileSync(archivePath(),'utf8');
  expect(second.startsWith(first)).toBe(true);
  expect((await newSessionConversation('new-test')).ok).toBe(true);
  writeFileSync(rollout(defaultFresh),codexMessage('three','final_answer','阶段二，第一条。'));
  expect((await compactSessionConversation('new-test',defaultFresh)).ok).toBe(true);
  const third=readFileSync(archivePath(),'utf8');
  expect(third.startsWith(second)).toBe(true);
  expect(third.match(/## 会话阶段/g)).toHaveLength(2);
  expect(third).not.toContain('内部压缩摘要');
  const timeline=await previousTabConversations(sessionAgentContext(getSession('new-test')!));
  expect(timeline?.rows.map(row=>row.kind)).toEqual(['final','compact','final','new']);
  expect(JSON.stringify(timeline)).not.toContain('内部压缩摘要');
  expect((await listTabConversationMemory('new-test',{limit:10})).messages.map(message=>message.text))
   .toEqual(['阶段一，第一条。','阶段一，第二条。','阶段二，第一条。']);
 });
 function compactionFixture() {
  const owner=createUser({username:'compact-owner',password:'password1',role:'admin'});
  getDb().prepare("UPDATE sessions SET created_by_user_id=?,agent_session_host='managed' WHERE id='new-test'").run(owner.id);
  const stamp=new Date().toISOString();
  const compaction={id:'live-compaction',status:'completed' as const,started_at:stamp,completed_at:stamp,duration_ms:42};
  writeFileSync(rollout(native),codexRecord('session_meta',{id:native})+
   codexRecord('event_msg',{type:'task_started',turn_id:'t'},stamp)+
   codexRecord('event_msg',{type:'user_message',turn_id:'t',message:'需要归档的问题'},stamp)+codexMessage('prior','final_answer','仅旧记录')+
   codexRecord('compacted',{message:'原生压缩',latest_token_usage_record:{usage:{input_tokens:987654}},
    replacement_history:[{type:'compaction',encrypted_content:'sealed-context'}]},stamp)+
   codexRecord('event_msg',{type:'item_completed',thread_id:native,item:{type:'ContextCompaction',id:compaction.id}},stamp)+
   codexMessage('later','final_answer','压缩后继续的工作',stamp)+
   codexRecord('token_usage_record',{turn_id:'t',response_id:'receipt',usage:{input_tokens:100,cached_input_tokens:30,output_tokens:10,total_tokens:110}},stamp)+
   codexRecord('event_msg',{type:'task_complete',turn_id:'t'},stamp));
  writeFileSync(rollout(defaultFresh),'{}\n');
  const queue:object[]=[],deleted:string[]=[];
  vi.mocked(withCodexConnection).mockImplementation(action=>action(async (method,params)=>{
   if(method==='thread/delete'){deleted.push((params as {threadId:string}).threadId);return {};}
   if(method==='thread/read')return {thread:{id:native,status:{type:'idle'}}};
   if(method==='thread/queue/list'||method==='thread/list')return {data:queue};
   if(method==='thread/archive')return {};
   throw Error(method);
  },{userAgent:null}));
  return {compaction,queue,deleted};
 }
 function knowledgeNotice(text='<agents_knowledge_update>\n{"changes":[]}\n</agents_knowledge_update>',role='developer'){
  return codexRecord('response_item',{type:'message',role,content:[{type:'input_text',text}]});
 }
 it('retains idle knowledge updates after task_complete during compaction without another submission',async()=>{
  const {compaction}=compactionFixture();
  const notice='<agents_knowledge_update>\n{"changes":[{"id":"one"}]}\n</agents_knowledge_update>';
  appendFileSync(rollout(native),knowledgeNotice(notice)+knowledgeNotice());
  const result=await newSessionConversation('new-test',undefined,undefined,native,undefined,{compaction});
  expect(result).toMatchObject({ok:true});
  expect(getSession('new-test')?.codex_session_id).toBe(defaultFresh);
  expect(prepareFreshCodexConversation).toHaveBeenCalledOnce();
  expect(vi.mocked(prepareFreshCodexConversation).mock.calls[0][7]?.items).toMatchObject([
   {type:'compaction'},{id:'later'},{role:'developer',content:[{text:notice}]},{role:'developer'},
  ]);
  expect(submitStreamingCodexInput).not.toHaveBeenCalled();
 });
 it('rotates after live native compaction only at idle, retaining the tail and archiving before purge',async()=>{
  let done!:()=>void;
  const switched=new Promise<void>(resolve=>{done=resolve;});
  const stop=subscribe(event=>{if(event.type==='conversation_new'&&event.session_id==='new-test')done();});
  const adapter=getAgent('codex');
  let emit!:(frame:AgentStreamFrame)=>void;
  const stream=vi.spyOn(adapter.stream,'observe').mockImplementation((_context,callback)=>{
   emit=callback;return Object.assign(()=>{},{respond:vi.fn()});
  });
  const {compaction}=compactionFixture();
  const {attachManagedAgent}=await import('../src/services/agents/host.js');
  attachManagedAgent(getSession('new-test')!);
  try{
   expect(emit).toBeDefined();
   const state={type:'snapshot' as const,compaction,busy:false,connected:true,turn_id:'t',started_at:null,
    completed_at:compaction.completed_at,stage:'idle' as const,messages:[],activities:[],interactions:[]};
   emit({...state,baseline:true});
   emit({...state,compaction:{...compaction,started_at:new Date().toISOString(),completed_at:new Date().toISOString()},busy:true,stage:'tools'});
   await vi.advanceTimersByTimeAsync(1200);
   expect(prepareFreshCodexConversation).not.toHaveBeenCalled();
   emit({...state,compaction:null});
   emit({...state,compaction:null});
   await vi.advanceTimersByTimeAsync(1000);
   vi.useRealTimers();
   await switched;
   await waitForSessionLifecycle('new-test');
   expect(getSession('new-test')?.codex_session_id).toBe(defaultFresh);
   expect(prepareFreshCodexConversation).toHaveBeenCalledTimes(1);
   const seed=vi.mocked(prepareFreshCodexConversation).mock.calls[0][7]?.items;
   expect(seed).toMatchObject([{type:'compaction',encrypted_content:'sealed-context'},{id:'later'}]);
   expect(JSON.stringify(seed)).not.toMatch(/987654|仅旧记录/);
   expect(submitStreamingCodexInput).not.toHaveBeenCalled();
   expect(getSession('new-test')?.task).toBe('Do not submit old task');
   const worker=startCleanupWorker();
   try{expect(await worker.result).toEqual({ok:true});}finally{await worker.close();}
   expect(existsSync(rollout(native))).toBe(false);
   expect(existsSync(rollout(defaultFresh))).toBe(true);
   expect(readFileSync(archivePath(),'utf8')).toContain('压缩后继续的工作');
   const context=sessionAgentContext(getSession('new-test')!);
   expect(readTabUsageIntervals(context,{})?.rows.some(row=>row.usage?.tokens?.total_tokens===110)).toBe(true);
   const previous=await previousTabConversations(context);
   expect(previous?.rows.filter(row=>row.kind==='compact')).toHaveLength(1);
   expect(previous?.rows.some(row=>row.kind==='new'||row.kind==='switch')).toBe(false);
   expect(getDb().prepare('SELECT session_id FROM conversation_attachments').get()).toBeUndefined();
  }finally{stop();stream.mockRestore();}
 },15000);
 it('accepts only owned manual compression and leaves the original intact at dispatch',async()=>{
  const owner=createUser({username:'compact-authorized',password:'password1',role:'admin'});
  const other=createUser({username:'compact-other',password:'password1',role:'admin'});
  getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(owner.id);
  const app=Fastify();
  app.addHook('onRequest',authHook);
  await app.register(sessionRoutes,{prefix:'/api'});
  const compact=(user:string,expected_native_id:string,before_send?:unknown)=>app.inject({method:'POST',url:'/api/sessions/new-test/compact',
   payload:{expected_native_id,before_send},headers:{cookie:'agentmanager_session='+createAuthSession(user)}});
  try{
   expect((await compact(owner.id,native,'yes')).statusCode).toBe(400);
   expect((await compact(other.id,native)).statusCode).toBe(404);
   expect((await compact(owner.id,defaultFresh)).statusCode).toBe(409);
   expect(compactCodexConversation).not.toHaveBeenCalled();
   expect((await compact(owner.id,native)).statusCode).toBe(200);
   expect(compactCodexConversation).toHaveBeenCalledOnce();
   expect(getSession('new-test')?.codex_session_id).toBe(native);
   expect(getDb().prepare('SELECT 1 FROM session_record_deletions').get()).toBeUndefined();
  }finally{await app.close();}
 });
 it('rehydrates a multiblock plaintext checkpoint without replaying inherited prompts, answers or tool activity',async()=>{
  const {compaction}=compactionFixture();
  const text='原生摘要'.repeat(50000);
  const before=readFileSync(rollout(native),'utf8').split('\n').map(line=>{
   if(!line)return '';
   const record=JSON.parse(line);
   if(record.type==='compacted')record.payload={message:text,replacement_history:[
    {type:'additional_tools',role:'developer',tools:[]},
    {type:'message',role:'developer',content:[{type:'input_text',text:'old system prompt'}],
      internal_chat_message_metadata_passthrough:{content_item_kinds:['model.base_instructions']}},
    {type:'message',role:'developer',content:[{type:'input_text',text:'old tools'}],
      internal_chat_message_metadata_passthrough:{content_item_kinds:['permissions.instructions','tools.deferred_namespaces']}},
    {type:'message',role:'user',content:[{type:'input_text',text}]},
    {type:'function_call',name:'command',call_id:'test'},
   ]};
   return JSON.stringify(record);
  });
  writeFileSync(rollout(native),before.join('\n'));
  const adapter=getAgent('codex');
  const context=sessionAgentContext(getSession('new-test')!);
  const scope=new AbortController();
  const stage=await adapter.lifecycle.prepareCompacted!(context,compaction,scope.signal);
  expect(prepareFreshCodexConversation).not.toHaveBeenCalled();
  const staged=await stage(context);
  const items=vi.mocked(prepareFreshCodexConversation).mock.calls[0][7]!.items as any[];
  expect(items.map(item=>item.type)).toEqual(['message','function_call','message']);
  expect(items[0].content[0].text).toBe(text);
  const records=items.map(item=>codexRecord('response_item',item));
  writeFileSync(rollout(defaultFresh),codexRecord('session_meta',{id:defaultFresh})+records.join(''));
  const {parseCodexMessage}=await import('../src/services/agents/codex/history.js');
  const {extractCodexPromptContext}=await import('../src/services/agents/codex/prompt-context.js');
  const {readCodexRuntime}=await import('../src/services/agents/codex/runtime.js');
  expect(records.every(record=>!parseCodexMessage(Buffer.from(record)))).toBe(true);
  expect(extractCodexPromptContext(records.map(line=>JSON.parse(line)),5)).toEqual([]);
  expect((await readCodexRuntime(defaultFresh,{executionOnly:true})).state).toBe('ready');
  await staged.discard();
  scope.abort();
 });
 it('prepares one standby while compacting and switches on the idle event without a timer',async()=>{
  const {compaction}=compactionFixture();
  const {watchCompaction}=await import('../src/services/agents/compaction-handoff.js');
  const monitor=watchCompaction(getSession('new-test')!,native);
  const replace=vi.spyOn(await import('../src/services/session-manager.js'),'newSessionConversation').mockResolvedValue({ok:true});
  const warm=vi.spyOn(getAgent('codex').lifecycle,'warmFresh').mockResolvedValue();
  const probe=vi.spyOn(getAgent('codex').lifecycle,'probeFresh').mockImplementation(()=>{});
  try{
   const state={type:'snapshot' as const,busy:true,connected:true as const,turn_id:'t',started_at:null,
    completed_at:null,stage:'tools' as const,messages:[],activities:[],interactions:[],
    compaction:{...compaction,status:'running' as const,completed_at:null}};
   monitor.observe({...state,baseline:true});
   expect(warm).not.toHaveBeenCalled();
   monitor.observe(state);monitor.observe(state);
   await vi.advanceTimersByTimeAsync(0);
   expect(warm).toHaveBeenCalledTimes(1);
   expect(warm).toHaveBeenCalledWith(expect.objectContaining({actorUserId:getSession('new-test')!.created_by_user_id}),'compaction');
   expect(replace).not.toHaveBeenCalled();
   const idle={...state,busy:false,stage:'idle' as const,compaction:{...compaction,completed_at:new Date().toISOString()}};
   monitor.observe({...idle,busy:true,stage:'tools'});
   expect(probe).toHaveBeenCalledTimes(1);
   expect(replace).not.toHaveBeenCalled();
   monitor.observe(idle);monitor.observe(idle);
   await vi.advanceTimersByTimeAsync(0);
   expect(replace).toHaveBeenCalledTimes(1);
  }finally{monitor.stop();replace.mockRestore();warm.mockRestore();probe.mockRestore();}
 });
 it('protects a declared send after compaction and switches immediately once its turn ends',async()=>{
  const {compaction}=compactionFixture();
  const {watchCompaction}=await import('../src/services/agents/compaction-handoff.js');
  const monitor=watchCompaction(getSession('new-test')!,native);
  const replace=vi.spyOn(await import('../src/services/session-manager.js'),'newSessionConversation').mockResolvedValue({ok:true});
  try{
   monitor.beforeSend();
   const state={type:'snapshot' as const,busy:false,connected:true as const,turn_id:'t',started_at:null,
    completed_at:null,stage:'idle' as const,messages:[],activities:[],interactions:[],
    compaction:{...compaction,completed_at:new Date().toISOString()}};
   monitor.observe(state);
   await vi.advanceTimersByTimeAsync(500);
   expect(replace).not.toHaveBeenCalled();
   monitor.observe({...state,busy:true,stage:'tools',compaction:null,turn_id:'next'});
   await vi.advanceTimersByTimeAsync(1000);
   expect(replace).not.toHaveBeenCalled();
   monitor.observe({...state,compaction:null,turn_id:'next'});
   await vi.advanceTimersByTimeAsync(0);
   expect(replace).toHaveBeenCalledOnce();
  }finally{monitor.stop();replace.mockRestore();}
 });
 it('ignores a replay and warns the owner when a live checkpoint cannot be transferred safely',async()=>{
  const {compaction}=compactionFixture();
  const {watchCompaction}=await import('../src/services/agents/compaction-handoff.js');
  const monitor=watchCompaction(getSession('new-test')!,native);
  const replace=vi.spyOn(await import('../src/services/session-manager.js'),'newSessionConversation').mockResolvedValue({ok:false});
  try{
   const state={type:'snapshot' as const,compaction:{...compaction,completed_at:new Date().toISOString()},
    busy:false,connected:true as const,turn_id:'t',started_at:null,completed_at:null,stage:'idle' as const,
    messages:[],activities:[],interactions:[]};
   monitor.observe({...state,baseline:true});
   await vi.advanceTimersByTimeAsync(8000);
   expect(replace).not.toHaveBeenCalled();
   monitor.observe(state);
   await vi.advanceTimersByTimeAsync(8000);
   await vi.waitFor(()=>expect(replace).toHaveBeenCalledTimes(3));
   await vi.waitFor(()=>expect(getDb().prepare("SELECT title FROM notifications WHERE user_id=?").pluck()
    .get(getSession('new-test')!.created_by_user_id)).toBe('压缩后未完成会话切换'));
  }finally{monitor.stop();replace.mockRestore();}
 });
 it('rolls back native compaction if durable cleanup cannot be scheduled',async()=>{
  const {compaction,deleted}=compactionFixture();
  getDb().exec("CREATE TRIGGER no_queue BEFORE INSERT ON session_record_deletions BEGIN SELECT RAISE(ABORT,'full'); END");
  const interrupt=vi.spyOn(getAgent('codex').lifecycle,'interrupt').mockResolvedValue(undefined);
  try{
   const result=await newSessionConversation('new-test',undefined,undefined,native,undefined,{compaction});
   expect(result).toMatchObject({ok:false,error:'full'});
   expect(deleted).toEqual([defaultFresh]);
   expect(getSession('new-test')?.codex_session_id).toBe(native);
   expect(existsSync(rollout(native))).toBe(true);
   expect(getDb().prepare("SELECT 1 FROM events WHERE type='conversation_new'").get()).toBeUndefined();
   expect(getDb().prepare("SELECT session_id FROM conversation_attachments").pluck().get()).toBe('new-test');
  }finally{interrupt.mockRestore();}
 });
 it.each([
  'queue','incomplete','changed','permission','stale','mismatch','rollback','missing','newer',
  'user','pending-user','unclosed','unrelated','unfinished','missing-end',
 ])('preserves original on unsafe native compaction handoff (%s)',async reason=>{
  const {compaction,queue,deleted}=compactionFixture();
  if(reason==='user')appendFileSync(rollout(native),knowledgeNotice(undefined,'user')+knowledgeNotice());
  if(reason==='pending-user')appendFileSync(rollout(native),codexRecord('event_msg',{type:'user_message',message:'next'})+knowledgeNotice());
  if(reason==='unclosed')appendFileSync(rollout(native),knowledgeNotice('<agents_knowledge_update>\npartial'));
  if(reason==='unrelated')appendFileSync(rollout(native),knowledgeNotice('unrelated instructions'));
  if(reason==='unfinished')appendFileSync(rollout(native),codexRecord('event_msg',{type:'task_started',turn_id:'next'})+knowledgeNotice());
  if(reason==='missing-end')writeFileSync(rollout(native),readFileSync(rollout(native),'utf8').replace(/^.*"task_complete".*$/m,'')+knowledgeNotice());
  if(reason==='mismatch')compaction.id='different';
  if(reason==='rollback')appendFileSync(rollout(native),codexRecord('event_msg',{type:'thread_rolled_back'}));
  if(reason==='missing')writeFileSync(rollout(native),readFileSync(rollout(native),'utf8').replace('replacement_history','other'));
  if(reason==='newer')appendFileSync(rollout(native),codexRecord('compacted',{replacement_history:[{type:'compaction',encrypted_content:'other'}]},compaction.completed_at));
  if(reason==='queue')queue.push({id:'pending'});
  if(reason==='incomplete')appendFileSync(rollout(native),'{"type":"response_item"');
  if(reason==='permission')getDb().prepare("UPDATE sessions SET created_by_user_id=NULL WHERE id='new-test'").run();
  if(reason==='stale')compaction.started_at=compaction.completed_at=new Date(Date.now()+30000).toISOString();
  if(reason==='changed')vi.mocked(prepareFreshCodexConversation).mockImplementationOnce(async()=>{
    appendFileSync(rollout(native),codexMessage('another','final_answer','又有新消息'));return defaultFresh;
  });
  const result=await newSessionConversation('new-test',undefined,undefined,native,undefined,{compaction});
  expect(result.ok).toBe(false);
  expect(prepareFreshCodexConversation).toHaveBeenCalledTimes(reason==='changed'?1:0);
  expect(deleted).toEqual(reason==='changed'?[defaultFresh]:[]);
  expect(getSession('new-test')?.codex_session_id).toBe(native);
  expect(existsSync(rollout(native))).toBe(true);
 });
 it.each(['codex','claude'])('captures %s self-compaction from live and file events without a browser',async agent=>{
  vi.useRealTimers();
  const user=createUser({username:'native-archive-owner',password:'password1',role:'admin'});
  getDb().prepare("UPDATE sessions SET cli_type=?,codex_session_id=?,claude_session_id=?,created_by_user_id=? WHERE id='new-test'")
   .run(agent,agent==='codex'?native:null,agent==='claude'?native:null,user.id);
  const adapter=getAgent(agent);
  const claude=vi.spyOn(claudeArchive,'resolveClaudeDir').mockReturnValue(historyDir);
  const runtime=vi.spyOn(adapter.runtime,'read').mockResolvedValue({state:'idle',session_id:native} as any);
  let emit:((frame:AgentStreamFrame)=>void)|undefined;
  const stream=vi.spyOn(adapter.stream,'observe').mockImplementation((_context,callback)=>{
   emit=callback;return Object.assign(()=>{},{respond:vi.fn()});
  });
  const file=agent==='codex'?rollout(native):join(historyDir,native+'.jsonl');
  const stamp='2026-11-26T10:00:00Z';
  const claudeLine=(record:object)=>JSON.stringify({timestamp:stamp,...record})+'\n';
  const answer=(id:string,text:string)=>agent==='codex'?codexMessage(id,'final_answer',text):claudeLine({type:'assistant',uuid:id,
   message:{id,role:'assistant',stop_reason:'end_turn',content:[{type:'text',text}]}});
  const observer=new NotificationObserver(vi.fn(),async()=>{});
  writeFileSync(file,answer('first','压缩前公开答复'));
  observer.start();
  try{
   await expect.poll(()=>!!emit).toBe(true);
   emit!({type:'snapshot',compaction:{id:'native-compaction',status:'running',started_at:stamp,completed_at:null,duration_ms:null},
    busy:true,connected:true,turn_id:'compact-turn',started_at:stamp,completed_at:null,stage:'tools',messages:[],activities:[],interactions:[]});
   const messages=async()=>(await listTabConversationMemory('new-test',{limit:20})).messages.map(message=>message.text);
   await expect.poll(messages).toEqual(['压缩前公开答复']);
   const summary=agent==='codex'?codexRecord('compacted',{message:'原生摘要，不归档'}):claudeLine({type:'system',
    subtype:'compact_boundary',uuid:'native-boundary',content:'原生摘要，不归档',compactMetadata:{trigger:'auto',preTokens:100}});
   appendFileSync(file,answer('second','压缩时落盘的公开答复')+summary);
   await expect.poll(messages,{timeout:5000}).toEqual(['压缩前公开答复','压缩时落盘的公开答复']);
   expect(readFileSync(archivePath(),'utf8')).not.toContain('原生摘要，不归档');
  }finally{await observer.stop();stream.mockRestore();runtime.mockRestore();claude.mockRestore();}
 });
 it('cleans up the old conversation and attachments after scheduled brief compaction',async()=>{
  writeFileSync(rollout(native),'{}\n');
  const reader=vi.spyOn(getAgent('codex').runtime,'read').mockResolvedValue({state:'idle'} as any);
  try{
   const result=await newSessionConversation('new-test',undefined,undefined,native,undefined,{automated:true});
   expect(result).toMatchObject({ok:true,history_id:expect.any(String)});
   expect(getSession('new-test')).toMatchObject({status:'running',codex_session_id:defaultFresh});
   expect(getSession(result.history_id!)).toMatchObject({status:'cancelled',codex_session_id:native});
   expect(sessionRecordDeletionState(result.history_id!)).toBe('pending');
   const worker=startCleanupWorker();
   try {
    expect(await worker.result).toEqual({ok:true});
    expect(getSession(result.history_id!)).toBeNull();
    expect(existsSync(rollout(native))).toBe(false);
    expect(getDb().prepare('SELECT session_id FROM conversation_attachments').get()).toBeUndefined();
    expect(getSession('new-test')?.codex_session_id).toBe(defaultFresh);
   } finally {await worker.close();}
  }finally{reader.mockRestore();}
 });
 it('drops the unactivated snapshot after a failed stop without purging the source',async()=>{
  getDb().prepare("UPDATE sessions SET status='running' WHERE id='new-test'").run();
  vi.spyOn(getAgent('codex').lifecycle,'interrupt').mockRejectedValueOnce(Error('stop failed'));
  const result=await newSessionConversation('new-test');
  expect(result).toMatchObject({ok:false,error:'stop failed'});
  expect(getDb().prepare('SELECT id,codex_session_id FROM sessions').all()).toEqual([{id:'new-test',codex_session_id:native}]);
 });
 it('restores the original thread, file and attachments if the managed engine is unavailable',async()=>{
  vi.mocked(prepareCodexModelRecovery).mockRejectedValueOnce(Error('replacement unavailable'));
  writeFileSync(rollout(native),'{}\n');
  expect((await newSessionConversation('new-test')).ok).toBe(false);
  expect(getSession('new-test')).toMatchObject({codex_session_id:native,status:'running',task:'Do not submit old task'});
  expect(getDb().prepare('SELECT session_id FROM conversation_attachments').get()).toEqual({session_id:'new-test'});
  expect(getDb().prepare('SELECT count(*) n FROM sessions').get()).toEqual({n:1});
  expect(existsSync(rollout(native))).toBe(true);
 });
 it('keeps a retryable old record when native deletion fails after the switch',async()=>{
  const purge=vi.spyOn(getAgent('codex').identity,'purgeHistory').mockRejectedValueOnce(Object.assign(Error('filesystem unavailable'),{code:'EACCES'}));
  const result=await newSessionConversation('new-test');
  expect(result).toMatchObject({ok:true,previous_conversation_deletion:'pending'});
  const worker=startCleanupWorker();
  try{
   expect(await worker.result).toMatchObject({ ok: false });
   await vi.waitFor(()=>expect(sessionRecordDeletionState(result.history_id!)).toBe('failed'));
   expect(purge).toHaveBeenCalledOnce();
   expect(getSession('new-test')).toMatchObject({codex_session_id:defaultFresh,status:'running'});
   expect(getSession(result.history_id!)).toMatchObject({codex_session_id:native,status:'cancelled'});
   await expect(purgeSessionRecord(result.history_id!)).resolves.toEqual({ok:true});
   expect(getSession(result.history_id!)).toBeNull();
  }finally{await worker.close();purge.mockRestore();}
 });
 it('rejects a reused native identity without releasing or deleting the source',async()=>{
  writeFileSync(rollout(native),'{}\n');
  vi.mocked(prepareFreshCodexConversation).mockResolvedValueOnce(native);
  expect(await newSessionConversation('new-test')).toMatchObject({ok:false});
  expect(getSession('new-test')).toMatchObject({codex_session_id:native,status:'running'});
  expect(existsSync(rollout(native))).toBe(true);
  expect(releaseCodexConversation).not.toHaveBeenCalled();
  expect(fork).not.toHaveBeenCalled();
 });
 it('removes recovery preferences for the old conversation',async()=>{
  getDb().prepare("INSERT INTO user_ui_state(user_id,key,value) VALUES('owner','session-control:new-test',?)").run(JSON.stringify({model:'old-model',effort:'high',provider:'old-provider'}));
  const result=await newSessionConversation('new-test');
  expect(result).toMatchObject({ok:true,previous_conversation_deletion:'pending'});
  const worker=startCleanupWorker();
  try{
   expect(await worker.result).toEqual({ ok: true });
   expect(getSession(result.history_id!)).toBeNull();
   expect(getDb().prepare("SELECT value FROM user_ui_state WHERE key LIKE 'session-control:%'").all()).toEqual([]);
  }finally{await worker.close();}
 });
 it('retains the running conversation when preparation fails',async()=>{vi.mocked(prepareFreshCodexConversation).mockRejectedValueOnce(Error('prepare failed'));expect(await newSessionConversation('new-test')).toMatchObject({ok:false,error:'prepare failed'});expect(getSession('new-test')).toMatchObject({status:'running',codex_session_id:native});expect(fork).not.toHaveBeenCalled();expect(getDb().prepare('SELECT count(*) n FROM sessions').get()).toEqual({n:1});});
 it('restores adapter-owned settings when preparing the new conversation fails',async()=>{
  const lifecycle=getAgent('codex').lifecycle,previous=lifecycle.freshRollback,restore=vi.fn();
  lifecycle.freshRollback=()=>restore;vi.mocked(prepareFreshCodexConversation).mockRejectedValueOnce(Error('prepare failed'));
  try{expect((await newSessionConversation('new-test')).ok).toBe(false);expect(restore).toHaveBeenCalledOnce();}
  finally{lifecycle.freshRollback=previous;}
 });
 it('validates a fresh model without loading the full session controls view',async()=>{
  const preference={model:'fixture-model',effort:'high'};
  const result=await newSessionConversation('new-test',preference);expect(result.ok).toBe(true);expect(readConversationControls).not.toHaveBeenCalled();expect(validateModelPreference).toHaveBeenCalledWith(preference,{currentEngineOnly:true,forFresh:undefined});expect(vi.mocked(prepareFreshCodexConversation).mock.calls[0][2]).toEqual(preference);
 });
 it('does not replace the current session when fresh model validation fails',async()=>{
  vi.mocked(validateModelPreference).mockRejectedValueOnce(Error('invalid model'));
  expect(await newSessionConversation('new-test',{model:'missing',effort:'high'})).toMatchObject({ok:false,error:'invalid model'});expect(prepareFreshCodexConversation).not.toHaveBeenCalled();expect(getSession('new-test')).toMatchObject({status:'running',codex_session_id:native});
 });
 it('keeps the controls fallback for adapters without a static declaration',async()=>{
  const lifecycle=getAgent('codex').lifecycle,previous=lifecycle.supportsFreshModel;
  lifecycle.supportsFreshModel=undefined;vi.mocked(readConversationControls).mockResolvedValueOnce({supports_fresh_model:true} as any);
  try{expect((await newSessionConversation('new-test',{model:'fixture-model',effort:'high'})).ok).toBe(true);expect(readConversationControls).toHaveBeenCalledOnce();}
  finally{lifecycle.supportsFreshModel=previous;}
 });
 it('serializes new and compact requests before affecting runtimes',async()=>{let release!:(v:string)=>void,entered!:()=>void;const ready=new Promise<void>(r=>entered=r);vi.mocked(prepareCodexReload).mockImplementationOnce(()=>new Promise(r=>{release=r;entered();}));const first=newSessionConversation('new-test');await ready;expect((await newSessionConversation('new-test')).ok).toBe(false);expect((await compactSessionConversation('new-test')).ok).toBe(false);release('0.166.0');expect((await first).ok).toBe(true);expect(fork).not.toHaveBeenCalled();});
 it('compacts through the native action without creating or replacing a thread',async()=>{expect((await compactSessionConversation('new-test')).ok).toBe(true);expect(compactCodexConversation).toHaveBeenCalledWith(native);expect(fork).not.toHaveBeenCalled();expect(getSession('new-test')?.codex_session_id).toBe(native);});
});

describe('environment replacement lifecycle',()=>{
 const fresh='019ff001-4444-7444-8444-444444444444';
 function target(){getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES('account:fixture','codex','Fixture','account',1,?, '[]')").run(JSON.stringify({username:'fixture',port:22,identityFile:'',codexCommand:'codex',codexHome:''}));}
 it.each([false,true])('keeps the bound account and uses live native settings (brief=%s)',async brief=>{
  target();
  getDb().prepare("UPDATE sessions SET agent_environment_id='account:fixture' WHERE id='new-test'").run();
  const warm=vi.spyOn(getAgent('codex').lifecycle,'warmFresh').mockResolvedValue(undefined);
  const prepare=vi.mocked(prepareFreshCodexConversation).mockImplementationOnce(async(id,_cwd,choice,engine)=>{
   expect(id).toBe(native);
   expect(choice).toBeUndefined();
   expect(engine).toBeUndefined();
   expect(currentCodexEngine()).toMatchObject({environmentId:'account:fixture',socket:'/fake-target'});
   return fresh;
  });
  const result=await newSessionConversation('new-test',undefined,undefined,undefined,undefined,{brief,deferArchive:true});
  expect(result.error).toBeUndefined();
  expect(result.ok).toBe(true);
  expect(prepare).toHaveBeenCalledOnce();
  expect(getSession('new-test')).toMatchObject({native_session_id:fresh,agent_environment_id:'account:fixture'});
  expect(warm).toHaveBeenCalledWith(expect.objectContaining({nativeId:fresh}),'switch');
  warm.mockRestore();
 });
 it.each(['idle','busy','rollback'] as const)('reloads a legacy terminal agent in place as a fully connected conversation (%s)',async scenario=>{
  target();
  const owner=createUser({username:'promotion-owner',password:'password1',role:'admin'}).id;
  getDb().prepare("UPDATE projects SET owner_id=? WHERE id='new-project'").run(owner);
  getDb().prepare("UPDATE sessions SET mode='terminal',agent_session_host='managed',agent_environment_id='account:fixture',created_by_user_id=? WHERE id='new-test'").run(owner);
  const agent=getAgent('codex');
  const runtime=vi.spyOn(agent.runtime,'read').mockResolvedValue({state:scenario==='busy'?'running':'idle'} as any);
  vi.spyOn(agent.input,'hasQueuedFollowUp').mockResolvedValue(false);
  let emit:((frame:AgentStreamFrame)=>void)|undefined;
  vi.spyOn(agent.stream,'observe').mockImplementation((_context,notify)=>{
   emit=notify;
   return Object.assign(()=>{}, {respond:()=>{}});
  });
  const app=Fastify();
  app.addHook('onRequest',authHook);
  let authorization='';
  let forked=false;
  const rpc=vi.fn(async(method:string,params:any)=>{
   if(method==='thread/read')return {thread:{id:native,model:'fixture-model',reasoningEffort:'high',modelProvider:'openai',
    historyMode:'paginated',status:{type:'idle'}}};
   if(method==='thread/turns/list')return {data:[{id:'old-turn'}]};
   if(method==='thread/resume')return {thread:{id:params.threadId,status:{type:'idle'}},model:'fixture-model',
    reasoningEffort:'high',sandbox:{type:'dangerFullAccess'},approvalPolicy:'never'};
   if(method==='thread/fork'){
    forked=true;
    expect(params.threadId).toBe(native);
    expect(currentCodexEngine().environmentId).toBe('account:fixture');
    authorization=params.config['mcp_servers.agent_manager'].http_headers.Authorization;
    expect(authorization==='Bearer '+params.config.shell_environment_policy.set.AGENT_MANAGER_COLLABORATION_SESSION).toBe(true);
    const handshake=await app.inject({method:'POST',url:'/api/agent-docs/mcp',headers:{authorization,accept:'application/json, text/event-stream'},
     payload:{jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'promotion-fixture',version:'1'}}}});
    expect(handshake.statusCode).toBe(200);
    expect(getSession('new-test')?.mode).toBe('terminal');
    return {thread:{id:fresh}};
   }
   throw Error('Unexpected request '+method);
  });
  vi.mocked(withCodexConnection).mockImplementation(async action=>action(rpc,{userAgent:'codex/0.167.0'}));
  try{
   await app.register(sessionRoutes,{prefix:'/api'});
   await app.register(agentDocsRoutes,{prefix:'/api'});
   if(scenario==='rollback')vi.mocked(prepareCodexModelRecovery).mockRejectedValueOnce(Error('target startup failed'));
   const response=await app.inject({method:'POST',url:'/api/sessions/new-test/reload',
    headers:{cookie:'agentmanager_session='+createAuthSession(owner)}});
   expect(response.statusCode,response.body).toBe(scenario==='busy'?202:scenario==='rollback'?409:200);
   if(scenario==='busy'){
    expect(response.json()).toMatchObject({ok:true,scheduled:true,session:{id:'new-test',mode:'terminal',native_session_id:native}});
    expect(forked).toBe(false);
    expect(rpc).not.toHaveBeenCalledWith('turn/interrupt',expect.anything());
    runtime.mockResolvedValue({state:'idle'} as any);
    emit?.({type:'snapshot',busy:false,stage:'idle',messages:[]} as AgentStreamFrame);
    await vi.waitFor(()=>expect(getSession('new-test')).toMatchObject({mode:'session',status:'running'}));
    // The new session is visible before the queued reload has finished archiving.
    // Wait for its completion before the next fixture reuses the same session ID.
    expect(await waitForSessionLifecycle('new-test')).toBe(true);
    await vi.waitFor(()=>expect(getDb().prepare(
      "SELECT 1 FROM events WHERE session_id='new-test' AND type='session_reload'"
    ).get()).toBeTruthy());
   }
   if(scenario==='rollback'){
    expect(prepareCodexModelRecovery).toHaveBeenCalled();
    expect(getSession('new-test')).toMatchObject({id:'new-test',mode:'terminal',agent_environment_id:'account:fixture',native_session_id:native});
    expect((await app.inject({url:'/api/agent-docs/capabilities',headers:{authorization}})).statusCode).toBe(401);
    return;
   }
   expect(getSession('new-test')).toMatchObject({id:'new-test',mode:'session',agent_environment_id:'account:fixture',
    native_session_id:fresh,status:'running',agent:{sessionHost:'managed'}});
   expect(forked).toBe(true);
   const capabilities=await app.inject({url:'/api/agent-docs/capabilities',headers:{authorization}});
   expect(capabilities.json()).toMatchObject({source_tab_id:'new-test',project_id:'new-project',user:{id:owner}});
   expect(capabilities.json().operations).toContain('send-message');
   expect(getDb().prepare("SELECT count(*) n FROM conversation_attachments WHERE session_id='new-test'").get()).toEqual({n:1});
   expect(rpc).not.toHaveBeenCalledWith('turn/start',expect.anything());
  }finally{await app.close();}
 });
 it('reloads a legacy Claude terminal with the same native conversation and platform tools',async()=>{
  const owner=createUser({username:'claude-promotion-owner',password:'password1',role:'admin'}).id;
  getDb().prepare("UPDATE projects SET owner_id=? WHERE id='new-project'").run(owner);
  getDb().prepare("UPDATE sessions SET mode='terminal',agent_session_host='terminal',cli_type='claude',claude_session_id=?,codex_session_id=NULL,created_by_user_id=? WHERE id='new-test'").run(native,owner);
  const agent=getAgent('claude');
  vi.spyOn(agent.lifecycle,'preflight').mockResolvedValue(null);
  vi.spyOn(agent.runtime,'read').mockResolvedValue({state:'idle'} as any);
  vi.spyOn(agent.stream,'observe').mockReturnValue(Object.assign(()=>{}, {respond:()=>{}}));
  const prepare=vi.spyOn(agent.launch,'prepare').mockResolvedValue({nativeId:native});
  expect(await reloadAgentSessionById('new-test',{promoteForUser:owner})).toMatchObject({ok:true});
  expect(prepare).toHaveBeenCalledOnce();
  expect(prepare.mock.calls[0][0]).toMatchObject({nativeId:native,session:{mode:'session'},
   platformToolInstructions:expect.stringContaining('<agents_tab_identity>'),
   platformToolEnvironment:{AGENT_MANAGER_COLLABORATION_SESSION:expect.any(String)}});
  expect(getSession('new-test')).toMatchObject({id:'new-test',mode:'session',native_session_id:native,status:'running',agent:{sessionHost:'managed'}});
 });
 it.each(['resume','auto-reconnect','reload','switch'] as const)('uses the bound Engine to %s a Codex conversation that began in a terminal',async operation=>{
  target();
  getDb().prepare("UPDATE sessions SET mode='terminal',status='completed',agent_environment_id=? WHERE id='new-test'")
   .run(operation==='switch'?null:'account:fixture');
  const nativeId=operation==='switch'?fresh:native;
  vi.mocked(prepareCodexModelRecovery).mockImplementationOnce(async id=>{
   expect(id).toBe(nativeId);
   expect(currentCodexEngine()).toMatchObject({environmentId:'account:fixture',socket:'/fake-target'});
  });
  if(operation==='auto-reconnect'){
   const owner=createUser({username:'recovery-owner',password:'password1',role:'admin'}).id;
   getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(owner);
   const app=Fastify();
   app.addHook('onRequest',authHook);
   try{
    await app.register(sessionRoutes,{prefix:'/api'});
    const cookie='agentmanager_session='+createAuthSession(owner);
    const recover=(expected_native_id:string)=>app.inject({
     method:'POST',url:'/api/sessions/new-test/resume',headers:{cookie},payload:{automatic:true,expected_native_id},
    });
    expect((await recover(fresh)).statusCode).toBe(409);
    expect(prepareCodexModelRecovery).not.toHaveBeenCalled();
    const responses=await Promise.all([recover(native),recover(native)]);
    for(const response of responses){
     expect(response.statusCode,response.body).toBe(200);
     expect(response.json()).toMatchObject({ok:true,session:{id:'new-test',native_session_id:native}});
    }
   }finally{await app.close();}
  }else{
   const result=operation==='resume'?await resumeSessionById('new-test')
    :operation==='reload'?await reloadAgentSessionById('new-test')
    :await newSessionConversation('new-test',undefined,{environmentId:'account:fixture',copiesHistory:true,prepare:async()=>fresh});
   expect(result).toMatchObject({ok:true});
  }
  expect(prepareCodexModelRecovery).toHaveBeenCalledOnce();
  expect(fork).not.toHaveBeenCalled();
  expect(getSession('new-test')).toMatchObject({mode:'terminal',status:'running',native_session_id:nativeId,
   agent_environment_id:'account:fixture',agent:{sessionHost:'managed'}});
  expect(getDb().prepare("SELECT count(*) n FROM conversation_attachments WHERE session_id='new-test'").get()).toEqual({n:1});
 });
 it('keeps an explicitly stopped bound thread stopped until asked to resume',async()=>{
  target();
  getDb().prepare("UPDATE sessions SET mode='terminal',status='cancelled',agent_environment_id='account:fixture' WHERE id='new-test'").run();
  expect(getSession('new-test')?.can_recover_on_open).toBeUndefined();
  expect(await resumeSessionById('new-test',true,true)).toMatchObject({ok:false});
  expect(prepareCodexModelRecovery).not.toHaveBeenCalled();
 });
 it('keeps the bound history when the account Engine is unavailable',async()=>{
  target();
  getDb().prepare("UPDATE sessions SET mode='terminal',status='completed',agent_environment_id='account:fixture' WHERE id='new-test'").run();
  vi.mocked(prepareCodexModelRecovery).mockRejectedValueOnce(Error('target engine unavailable'));
  await expect(resumeSessionById('new-test')).rejects.toThrow('target engine unavailable');
  expect(fork).not.toHaveBeenCalled();
  expect(getSession('new-test')).toMatchObject({mode:'terminal',status:'completed',native_session_id:native,
   agent_environment_id:'account:fixture',agent:{sessionHost:'terminal'}});
 });
 const bindingSources=()=>getDb().prepare("SELECT source FROM session_statistics_events WHERE evidence='platform' AND id=?")
  .pluck().all(factId('bind','new-test',fresh));
 it('retires a verified account copy without duplicating its archive or deleting its new binding',async()=>{
  target();
  const result=await newSessionConversation('new-test',undefined,{environmentId:'account:fixture',copiesHistory:true,prepare:async()=>fresh});
  expect(result).toMatchObject({ok:true,previous_conversation_deletion:'pending'});
  const purge=vi.spyOn(getAgent('codex').identity,'purgeHistory').mockResolvedValue(undefined);
  const worker=startCleanupWorker();
  try {
   expect(await worker.result).toEqual({ok:true});
   expect(getSession(result.history_id!)).toBeNull();
   expect(purge.mock.calls.map(([context])=>context.nativeId)).toEqual([native]);
   expect(getSession('new-test')?.native_session_id).toBe(fresh);
   expect(getDb().prepare('SELECT session_id FROM conversation_attachments').all()).toEqual([{session_id:'new-test'}]);
  } finally {await worker.close();purge.mockRestore();}
 });
 it('commits environment and native identity together, keeping source history and attachments',async()=>{
  target();const prepare=vi.fn(async()=>fresh);const result=await newSessionConversation('new-test',undefined,{environmentId:'account:fixture',prepare});
  expect(result.error).toBeUndefined();expect(result).toMatchObject({ok:true});expect(getSession('new-test')).toMatchObject({agent_environment_id:'account:fixture',codex_session_id:fresh,task:'Do not submit old task'});
  expect(result.previous_conversation_deletion).toBe('pending');
  expect(getSession(result.history_id!)).toMatchObject({agent_environment_id:null,codex_session_id:native});
  expect(getDb().prepare('SELECT session_id FROM conversation_attachments ORDER BY session_id').all()).toEqual(expect.arrayContaining([{session_id:'new-test'},{session_id:result.history_id}]));
  expect(prepareFreshCodexConversation).not.toHaveBeenCalled();
  expect(bindingSources()).toEqual([factId('codex','account:fixture',fresh)]);
 });
 it('restores source environment, native identity and attachments when target activation fails',async()=>{
  target();vi.mocked(prepareCodexModelRecovery).mockRejectedValueOnce(Error('target engine unavailable'));
  const result=await newSessionConversation('new-test',undefined,{environmentId:'account:fixture',prepare:async()=>fresh});expect(result.ok).toBe(false);
  expect(getSession('new-test')).toMatchObject({agent_environment_id:null,codex_session_id:native,status:'running'});
  expect(getDb().prepare('SELECT session_id FROM conversation_attachments').all()).toEqual([{session_id:'new-test'}]);
  expect(getDb().prepare('SELECT count(*) n FROM sessions').get()).toEqual({n:1});
  expect(bindingSources()).toEqual([]);
 });
});

it('creates an empty conversation in the selected account without copying old attachments',async()=>{
 const user=createUser({username:'brief-owner',password:'password1',role:'admin'}).id;
 getDb().prepare('UPDATE sessions SET created_by_user_id=? WHERE id=?').run(user,'new-test');
 writeFileSync(rollout(native),codexMessage('before-account-switch','final_answer','账号切换前的答复'));
 getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES('account:brief','codex','Brief','account',1,?, '[]')").run(JSON.stringify({username:'fixture',port:22,identityFile:'',codexCommand:'codex',codexHome:''}));
 const adapter=getAgent('codex'),runtime=vi.spyOn(adapter.runtime,'read').mockResolvedValue({state:'idle'} as any);
 const prepare=vi.spyOn(adapter.lifecycle,'prepareFreshInEnvironment').mockResolvedValue('019ff001-4444-7444-8444-444444444444');
 try{
  const preference={model:'fixture-model',effort:'high'};
  const result=await newSessionConversation('new-test',preference,undefined,native,'account:brief');
  expect(result).toMatchObject({ok:true});expect(prepare).toHaveBeenCalledOnce();
  expect(prepare.mock.calls[0][1]).toBe('account:brief');expect(prepare.mock.calls[0][2]).toEqual(preference);
  expect(getSession('new-test')?.agent_environment_id).toBe('account:brief');
  expect(result).toMatchObject({previous_conversation_deletion:'pending'});
  expect(getSession(result.history_id!)).toMatchObject({native_session_id:native,agent_environment_id:null});
  const worker=startCleanupWorker();
  try{
   expect(await worker.result).toEqual({ ok: true });
   expect(getSession(result.history_id!)).toBeNull();
   expect(getDb().prepare('SELECT id FROM sessions').all()).toEqual([{id:'new-test'}]);
   expect(getDb().prepare('SELECT session_id FROM conversation_attachments').all()).toEqual([]);
  }finally{await worker.close();}
 }finally{runtime.mockRestore();prepare.mockRestore();}
});

it('leaves the previous native binding recoverable when its history is unavailable',async()=>{
 const user=createUser({username:'archive-unavailable-owner',password:'password1',role:'admin'}).id;
 getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(user);
 const result=await newSessionConversation('new-test');
 expect(result).toMatchObject({ok:true,previous_conversation_deletion:'pending'});
 expect(getDb().prepare('SELECT archive_tab_id FROM session_record_deletions WHERE session_id=?').pluck().get(result.history_id)).toBe('new-test');
 expect(getSession(result.history_id!)?.codex_session_id).toBe(native);
 expect(getSession('new-test')?.codex_session_id).toBe(defaultFresh);
});

it('rejects an unauthorized target account before preparing a conversation',async()=>{
 const user=createUser({username:'brief-member',password:'password1'}).id;
 getDb().prepare('UPDATE sessions SET created_by_user_id=? WHERE id=?').run(user,'new-test');
 getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES('account:private','codex','Private','account',1,'{}','[]')").run();
 const prepare=vi.spyOn(getAgent('codex').lifecycle,'prepareFreshInEnvironment');
 try{
  const result=await newSessionConversation('new-test',undefined,undefined,native,'account:private');
  expect(result.ok).toBe(false);expect(prepare).not.toHaveBeenCalled();
  expect(getSession('new-test')).toMatchObject({codex_session_id:native,agent_environment_id:null});
 }finally{prepare.mockRestore();}
});

it('restores the source binding and discards the target if target startup fails',async()=>{
 const user=createUser({username:'brief-rollback',password:'password1',role:'admin'}).id;
 getDb().prepare('UPDATE sessions SET created_by_user_id=? WHERE id=?').run(user,'new-test');
 getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES('account:rollback','codex','Rollback','account',1,?, '[]')").run(JSON.stringify({username:'fixture',port:22,identityFile:'',codexCommand:'codex',codexHome:''}));
 const adapter=getAgent('codex'),runtime=vi.spyOn(adapter.runtime,'read').mockResolvedValue({state:'idle'} as any);
 const prepare=vi.spyOn(adapter.lifecycle,'prepareFreshInEnvironment').mockResolvedValue('019ff001-4444-7444-8444-444444444444');
 const discard=vi.spyOn(adapter.lifecycle,'discardFresh').mockResolvedValue();
 vi.mocked(prepareCodexModelRecovery).mockRejectedValueOnce(Error('target startup failed'));
 try{
  const result=await newSessionConversation('new-test',undefined,undefined,native,'account:rollback');
  expect(result.ok).toBe(false);expect(discard).toHaveBeenCalledOnce();
  expect(getSession('new-test')).toMatchObject({codex_session_id:native,agent_environment_id:null});
  expect(getDb().prepare('SELECT session_id FROM conversation_attachments').all()).toEqual([{session_id:'new-test'}]);
 }finally{runtime.mockRestore();prepare.mockRestore();discard.mockRestore();}
});

it('does not replace a conversation that starts running while the target is prepared',async()=>{
 const user=createUser({username:'brief-race',password:'password1',role:'admin'}).id;
 getDb().prepare('UPDATE sessions SET created_by_user_id=? WHERE id=?').run(user,'new-test');
 getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES('account:race','codex','Race','account',1,?, '[]')").run(JSON.stringify({username:'fixture',port:22,identityFile:'',codexCommand:'codex',codexHome:''}));
 const adapter=getAgent('codex'),runtime=vi.spyOn(adapter.runtime,'read').mockResolvedValueOnce({state:'idle'} as any).mockResolvedValueOnce({state:'running'} as any);
 const prepare=vi.spyOn(adapter.lifecycle,'prepareFreshInEnvironment').mockResolvedValue('019ff001-4444-7444-8444-444444444444');
 const discard=vi.spyOn(adapter.lifecycle,'discardFresh').mockResolvedValue();
 try{
  const result=await newSessionConversation('new-test',undefined,undefined,native,'account:race');
  expect(result).toMatchObject({ok:false,error:'准备期间原会话开始运行，未发送简要历史'});
  expect(discard).toHaveBeenCalledOnce();expect(getSession('new-test')?.codex_session_id).toBe(native);expect(fork).not.toHaveBeenCalled();
 }finally{runtime.mockRestore();prepare.mockRestore();discard.mockRestore();}
});

it.each(['quota', 'unsupported model','incompatible backup'])('handles %s after native queue consumption without using cached quota to exclude a backup',async(reason)=>{
 const db=getDb(),adapter=getAgent('codex'),owner=createUser({username:'quota-owner',password:'password1',role:'admin'}).id;
 const target='account:quota-backup',queuedClient='queued-client',latestTurn='quota-follow-up';
 db.prepare("UPDATE sessions SET created_by_user_id=? WHERE id='new-test'").run(owner);
 db.prepare("UPDATE projects SET owner_id=? WHERE id='new-project'").run(owner);
 setProjectToolAccess({projectId:'new-project',userId:owner,canSession:true,canTerminal:true,sessionClients:['codex'],grantedBy:owner});
 db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,'codex','Backup','account',1,?, '[]')")
   .run(target,JSON.stringify({username:'quota-backup',port:22,codexHome:'/fixture/backup'}));
 initAccountStatus();
 const sample=db.prepare('INSERT INTO codex_account_status(account,identity,data,checked_at) VALUES(?,?,?,?)');
 const reset=Date.now()/1000+3600;
 sample.run('native',JSON.stringify(['native',process.env.CODEX_HOME]),JSON.stringify({official_subscription:true,account:{email:'depleted@example.invalid'},windows:[{usedPercent:100,resetsAt:reset}]}),new Date().toISOString());
 sample.run(target,JSON.stringify(['quota-backup','/fixture/backup']),JSON.stringify({official_subscription:true,account:{email:'funded@example.invalid'},windows:[{usedPercent:100,resetsAt:reset}]}),new Date().toISOString());
 db.prepare('INSERT INTO agent_queued_inputs VALUES(?,?,?,?)').run('codex','/fake',native,queuedClient);
 writeFileSync(rollout(native),'{}\n');
 const originalError=reason!=='unsupported model'
   ?{codexErrorInfo:'usageLimitExceeded',message:"You've hit your usage limit."}
   :{codexErrorInfo:'badRequest',message:"The 'gpt-6.2-sol' model is not supported when using Codex with a ChatGPT account."};
 const latest={id:latestTurn,status:'failed',error:originalError,items:[{type:'userMessage',clientId:queuedClient}]};
 let firstRead=true;
 vi.mocked(withCodexConnection).mockImplementation(action=>action(async method=>{
   if(method==='thread/read')return {thread:{status:{type:'systemError'}}};
   if(method==='thread/queue/list'||method==='thread/list')return {data:[]};
   if(method==='thread/turns/list'){
     const turn=firstRead?{...latest,error:undefined}:latest;
     firstRead=false;
     return {data:[turn]};
   }
   throw Error(method);
 },{userAgent:null}));
 vi.mocked(submitStreamingCodexInput).mockResolvedValue(true);
 const verify=vi.spyOn(adapter.quota,'verifyHandoffAccount').mockResolvedValue(undefined);
 const runtime=vi.spyOn(adapter.runtime,'read').mockResolvedValue({state:'failed'} as Awaited<ReturnType<typeof adapter.runtime.read>>);
 const prepare=vi.spyOn(adapter.lifecycle,'prepareFreshInEnvironment').mockResolvedValue(defaultFresh);
 if(reason==='incompatible backup')prepare.mockRejectedValue(new AgentAccountHandoffError('model_unsupported'));
 const history=vi.spyOn(conversationReader,'readConversation').mockResolvedValue({available:true,has_more:false,reset:false,generation:'source',
   messages:[{id:'queued-user',role:'user',text:'执行已排队的检查',timestamp:null,turn_id:latestTurn,client_id:queuedClient}],statistics:[],metadata:null,cache_drops:[]});
 let onFailure:Parameters<AgentRetryObserver>[2];
 const retries=new ConversationRetryManager(db,{
   allowed:(id,_user,expected)=>getSession(id)?.codex_session_id===expected,
   observe:(_id,_emit,callback)=>{onFailure=callback;return Object.assign(()=>{}, {respond:()=>{}});},
   quotaHandoff:{matches:(id,error)=>matchesQuotaHandoff(getSession(id)!,error),run:resumeQuotaFailedTurn},
 });
 try{
  retries.monitor('new-test',owner,native);
  onFailure!(latestTurn,originalError,false);
  onFailure!(latestTurn,originalError,false);
  const row=()=>db.prepare('SELECT data FROM conversation_retries WHERE root_turn_id=?').get(latestTurn) as {data:string};
  if(reason==='incompatible backup'){
   await vi.waitFor(()=>expect(JSON.parse(row().data)).toMatchObject({status:'cancelled',stop_reason:'quota_model_unavailable'}),{timeout:3000});
   expect(prepare).toHaveBeenCalledOnce();
   expect(getSession('new-test')).toMatchObject({codex_session_id:native,agent_environment_id:null});
   expect(submitStreamingCodexInput).not.toHaveBeenCalled();
   return;
  }
  await vi.waitFor(()=>expect(JSON.parse(row().data).status).toBe('succeeded'),{timeout:3000});
  const job:ConversationRetry=JSON.parse(row().data);
  expect(getSession('new-test')).toMatchObject({codex_session_id:defaultFresh,agent_environment_id:target,status:'running'});
  expect(db.prepare('SELECT status,agent_environment_id FROM sessions WHERE codex_session_id=?').get(native)).toEqual({status:'cancelled',agent_environment_id:null});
  expect(db.prepare('SELECT 1 FROM agent_queued_inputs').all()).toEqual([]);
  expect(existsSync(rollout(native))).toBe(true);
  expect(prepare).toHaveBeenCalledOnce();
  expect(prepare.mock.calls[0][0].platformSkillInstructions).toContain('<agents_platform_skills>');
  expect(submitStreamingCodexInput).toHaveBeenCalledExactlyOnceWith(defaultFresh,expect.any(String),job.client_id,undefined,expect.any(Function),undefined,true,
    expect.objectContaining({load:expect.any(Function),recordGuidance:expect.stringContaining('<agents_record_guidance>')}),expect.any(Function),expect.any(Function),undefined);
  expect((await previousTabConversations(sessionAgentContext(getSession('new-test')!)))?.rows.at(-1)?.kind).toBe('brief');
  expect(parseBriefContext(vi.mocked(submitStreamingCodexInput).mock.calls[0][1])).toMatchObject({
    context:{turns:[{input:'执行已排队的检查'}]},input:expect.stringContaining(reason==='quota'?'避免重复执行':'当前模型'),
  });
 }finally{retries.close();history.mockRestore();runtime.mockRestore();prepare.mockRestore();verify.mockRestore();}
});
