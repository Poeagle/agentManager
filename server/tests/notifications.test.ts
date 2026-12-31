import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {readConversation} from '../src/services/conversation-reader.js';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import {createTestDatabase} from './helpers/database.js';
import {getDb,closeDb,initDb} from '../src/db/index.js';
import {authHook,createUser,createSession} from '../src/auth.js';
import {Journal,homeFor} from '../src/services/agents/stdio/history.js';
import {agentContext,registerAgent,getAgent} from '../src/services/agents/index.js';
import {capabilities,type AgentMessage,type AgentRuntime} from '../src/services/agents/types.js';
import type {AgentStreamFrame,AgentStreamSnapshot} from '../src/services/agents/events.js';
import {observeConversationFile} from '../src/services/conversation-file-stream.js';
import {notificationRoutes} from '../src/routes/notifications.js';
import {streamRoutes} from '../src/routes/stream.js';
import {broadcastEphemeral,subscribe} from '../src/services/event-store.js';
import {rememberInputSource} from '../src/services/conversation-input-links.js';
import {receiveMessage} from '../src/services/platform-ai/store.js';
import {savedSessionTabName,rememberNewTabName} from '../src/services/session-tabs.js';
import {saveNativeSessionTitle} from '../src/services/native-session-titles.js';

import {listNotifications,notificationSession,putNotification,pruneNotifications,notificationInputBoundary,settleNotificationsForInput} from '../src/services/notifications.js';

vi.mock('../src/services/conversation-file-stream.js',()=>({observeConversationFile:vi.fn()}));
let dbDir:string;
let cleanup:()=>void,unregister:()=>void,app:ReturnType<typeof Fastify>,owner:string,other:string,cookie:string,otherCookie:string;
const streams=new Map<string,(frame:AgentStreamFrame)=>void>(),files=new Map<string,Parameters<typeof observeConversationFile>[1]>();
const stopped=vi.fn(),submit=vi.fn();
const stored=(kind:string)=>getDb().prepare('SELECT * FROM notifications WHERE kind=? ORDER BY id DESC').all(kind) as Array<{id:number;state:string;source_id:string}>;
const now=()=>new Date(Date.now()+100).toISOString();
const message=(id:string,extra:Partial<AgentMessage>={}):AgentMessage=>({id,role:'assistant',phase:'final',text:'本轮结果',timestamp:now(),turn_id:'turn',...extra});
const snapshot=(extra:Partial<AgentStreamSnapshot>={}):AgentStreamSnapshot=>({type:'snapshot',messages:[],interactions:[],activities:[],compaction:null,busy:false,connected:true,turn_id:'turn',started_at:null,completed_at:null,stage:'idle',...extra});
const runtime=(extra:Partial<AgentRuntime>={}):AgentRuntime=>({source:'fixture',session_id:'opaque/thread',state:'idle',last_activity_at:null,observed_at:now(),reason:'native',pending_questions:[],...extra});
function history(raw:AgentRuntime,messages:AgentMessage[]=[]) {files.get('s')!({type:'history',runtime:raw,messages});}
beforeEach(async()=>{
  const db=createTestDatabase();dbDir=db.dir;cleanup=db.cleanup;streams.clear();files.clear();vi.clearAllMocks();
  unregister=registerAgent({descriptor:{id:'notice_fixture',label:'Fixture',sessionHost:'managed',presentation:{icon:'agent',color:'#123456'},capabilities:capabilities(['history','runtime','input','stream'])},
    history:{read:async()=>null},runtime:{read:async()=>runtime(),subscribe:()=>()=>{}},input:{submit},
    stream:{observe:(context,emit)=>{streams.set(context.session.id!,emit);return Object.assign(()=>stopped(context.session.id),{respond:vi.fn()});}},
  });
  vi.mocked(observeConversationFile).mockImplementation((session,emit)=>{files.set((session as {id?:string}).id!,emit);return()=>stopped('file');});
  owner=createUser({username:'notice-owner',password:'password1',role:'admin'}).id;
  other=createUser({username:'notice-other',password:'password1',role:'admin'}).id;
  cookie=`agentmanager_session=${createSession(owner)}`;otherCookie=`agentmanager_session=${createSession(other)}`;
  getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('p','项目 A','/fixture/project',?)").run(owner);
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id) VALUES('s','p','后端修复','running','session','notice_fixture','opaque/thread',?)").run(owner);
  await startApp();
});
async function startApp(){
  app=Fastify();await app.register(websocket);app.addHook('onRequest',authHook);
  await app.register(notificationRoutes,{prefix:'/api'});await app.register(streamRoutes,{prefix:'/api'});await app.ready();
}
afterEach(async()=>{await app.close();await getAgent('notice_fixture').stream.shutdown?.();unregister();vi.unstubAllEnvs();cleanup();});

it('batches authorization for personal notifications and rechecks when the user is disabled',()=>{
  const db=getDb();
  for(let i=0;i<55;i++){
    const id='batch-'+i;
    db.prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id) VALUES(?,'p','Test','running','session','notice_fixture',?,?)").run(id,id,owner);
    putNotification(notificationSession(id)!,{kind:'question',state:'pending',source_id:id,title:'Question',body:id});
  }
  const sql=vi.spyOn(db,'prepare');
  let result;
  try{
    result=listNotifications(owner);
    const perSession=sql.mock.calls.filter(([s])=>String(s).includes('SELECT * FROM sessions WHERE id=?'));
    expect(perSession.length).toBeLessThan(3);
  }finally{sql.mockRestore();}
  expect(result).toMatchObject({pending:55,unread:55,has_more:true});
  expect(result.notifications).toHaveLength(50);
  expect(result.notifications[0].body).toBe('batch-54');
  expect(listNotifications(owner,{before:result.notifications[49].id}).notifications).toHaveLength(5);
  db.prepare("UPDATE users SET disabled=1 WHERE id=?").run(owner);
  expect(listNotifications(owner)).toMatchObject({notifications:[],unread:0,pending:0});
});

it('only notifies errors, questions and completed execution; quiet/open sessions and progress do not create entries',()=>{
  const emit=streams.get('s')!;
  emit(snapshot({messages:[message('old',{timestamp:'2020-01-01T00:00:00Z'})]}));
  expect(listNotifications(owner).notifications).toHaveLength(0);
  emit(snapshot({busy:true,stage:'tools',messages:[message('progress',{phase:'commentary'})]}));
  emit(snapshot({busy:true,stage:'answering',messages:[message('result')]}));
  expect(listNotifications(owner).notifications).toHaveLength(0);
  emit(snapshot({messages:[message('result')],completed_at:now()}));
  emit(snapshot({messages:[message('result')],completed_at:now()}));
  expect(listNotifications(owner)).toMatchObject({unread:1,pending:0,notifications:[{kind:'result',title:'本轮运行完成',message_id:'result'}]});
  expect(submit).not.toHaveBeenCalled();
});

it.each(['live first','history first'])('retires only the superseded result when a knowledge update revises an answer (%s)',async order=>{
  const id='019ff001-6666-7666-8666-666666666666';
  vi.stubEnv('CODEX_HOME',dbDir);
  mkdirSync(join(dbDir,'sessions'),{recursive:true});
  const stamp='2020-01-01T00:00:00Z';
  const record=(type:string,payload:unknown)=>JSON.stringify({type,timestamp:stamp,payload})+'\n';
  const answer=(id:string)=>record('response_item',{type:'message',id,role:'assistant',phase:'final_answer',
    content:[{type:'output_text',text:id}],internal_chat_message_metadata_passthrough:{turn_id:'turn'}});
  writeFileSync(join(dbDir,'sessions',`rollout-test-${id}.jsonl`),
    record('event_msg',{type:'task_started',turn_id:'turn'})+answer('first')+
    record('event_msg',{type:'user_message',message:'follow up'})+answer('draft')+
    record('response_item',{type:'message',role:'developer',content:[{type:'input_text',text:'<octoally_knowledge_update>changed</octoally_knowledge_update>'}]})+
    answer('revised')+record('event_msg',{type:'task_complete',turn_id:'turn',last_agent_message:'revised'}));
  const {messages}=await readConversation({cli_type:'codex',codex_session_id:id,claude_session_id:null,project_path:'/project'});
  const answers=messages.filter(m=>m.role==='assistant');
  expect(answers.map(m=>m.phase)).toEqual(['final','commentary','final']);
  const [first,draft,revised]=answers;
  const emit=()=>streams.get('s')!(snapshot({messages:answers.map(m=>message(m.id)),completed_at:now()}));
  if(order==='live first'){
    emit();
    const read=await app.inject({method:'POST',url:'/api/notifications/read-visible',headers:{cookie},
      payload:{session_id:'s',native_id:'opaque/thread',message_ids:[revised.id],question_ids:[]}});
    expect(read.statusCode).toBe(200);
    expect(listNotifications(owner).notifications.map(n=>n.message_id).sort()).toEqual([first.id,draft.id].sort());
  }
  history(runtime(),messages);
  emit();
  const remaining=order==='live first'?[first.id]:[first.id,revised.id];
  expect(listNotifications(owner).notifications.map(n=>n.message_id).sort()).toEqual(remaining.sort());
  const read=await app.inject({method:'POST',url:'/api/notifications/read-visible',headers:{cookie},
    payload:{session_id:'s',native_id:'opaque/thread',message_ids:[first.id,revised.id],question_ids:[]}});
  expect(read.statusCode).toBe(200);
  history(runtime(),messages);
  emit();
  expect(listNotifications(owner)).toMatchObject({unread:0,unread_by_project:{},unread_by_session:{},notifications:[]});
  expect(stored('result').some(n=>n.source_id===draft.id&&n.state==='info')).toBe(false);
});

it('keeps reading separate from answering and follows queued answers, cancellation and original-view answers',async()=>{
  const q={id:'opaque/question',title:'兼容旧版本吗？',options:['是','否']};
  history(runtime({pending_questions:[{id:'group',questions:[q],timestamp:now()}]}));
  const first=listNotifications(owner);expect(first.pending).toBe(1);
  await app.inject({method:'POST',url:'/api/notifications/read',headers:{cookie},payload:{ids:[first.notifications[0].id]}});
  expect(listNotifications(owner)).toMatchObject({pending:0,unread:0,notifications:[]});
  expect(stored('question')[0].state).toBe('pending');
  history(runtime({submitted_question_ids:[q.id],queued_answer_count:1}));
  expect(stored('question')[0].state).toBe('submitted');expect(listNotifications(owner).notifications).toEqual([]);
  history(runtime({pending_questions:[{id:'group',questions:[q],timestamp:now()}]}));
  expect(listNotifications(owner).pending).toBe(1);
  history(runtime());expect(stored('question')[0].state).toBe('resolved');expect(listNotifications(owner).notifications).toEqual([]);
});

it('clears a previously read legacy notice without answering its question',async()=>{
  const session=notificationSession('s')!;
  putNotification(session,{kind:'question',state:'pending',source_id:'legacy',title:'问题',body:'需要回答'});
  const row=stored('question')[0];getDb().prepare("UPDATE notifications SET read_at='2026-01-01T00:00:00Z' WHERE id=?").run(row.id);
  await app.inject({method:'POST',url:'/api/notifications/read',headers:{cookie:otherCookie},payload:{ids:[row.id]}});
  expect(listNotifications(owner).notifications).toHaveLength(1);
  await app.inject({method:'POST',url:'/api/notifications/read',headers:{cookie},payload:{ids:[row.id]}});
  expect(listNotifications(owner).notifications).toEqual([]);expect(stored('question')[0].state).toBe('pending');
  putNotification(session,{kind:'question',state:'pending',source_id:'legacy',title:'问题',body:'需要回答'});
  expect(listNotifications(owner).notifications).toEqual([]);
});

it('clears exact visible messages even outside the first page, with user and native-session isolation',async()=>{
  const session=notificationSession('s')!;
  putNotification(session,{kind:'result',state:'info',source_id:'older',message_id:'older-message',title:'结果',body:'旧结果'});
  putNotification(session,{kind:'question',state:'pending',source_id:'question:visible-q',title:'问题',body:'需要回答'});
  for(let i=0;i<55;i++)putNotification(session,{kind:'result',state:'info',source_id:`new-${i}`,message_id:`new-${i}`,title:'结果',body:'较新的结果'});
  expect(listNotifications(owner).notifications.some(row=>row.source_id==='older')).toBe(false);
  const payload={session_id:'s',native_id:'opaque/thread',message_ids:['older-message'],question_ids:['visible-q']};
  expect((await app.inject({method:'POST',url:'/api/notifications/read-visible',headers:{cookie:otherCookie},payload})).statusCode).toBe(404);
  expect((await app.inject({method:'POST',url:'/api/notifications/read-visible',headers:{cookie},payload:{...payload,native_id:'stale'}})).statusCode).toBe(404);
  expect((await app.inject({method:'POST',url:'/api/notifications/read-visible',headers:{cookie},payload})).statusCode).toBe(200);
  const rows=getDb().prepare("SELECT source_id,dismissed_at,state FROM notifications WHERE source_id IN ('older','question:visible-q','new-0') ORDER BY source_id").all() as Array<{source_id:string;dismissed_at:string|null;state:string}>;
  expect(rows.find(row=>row.source_id==='older')?.dismissed_at).toBeTruthy();
  expect(rows.find(row=>row.source_id==='question:visible-q')).toMatchObject({state:'pending',dismissed_at:expect.any(String)});
  expect(rows.find(row=>row.source_id==='new-0')?.dismissed_at).toBeNull();
});

it('settles persisted approvals after observer restart and a complete idle snapshot',async()=>{
  streams.get('s')!(snapshot({interactions:[{id:'request:1',turn_id:'turn',kind:'command',title:'确认执行命令',blocking:true,submitted:false}]}));
  expect(listNotifications(owner)).toMatchObject({pending:1,unread:1});
  await app.close();
  streams.clear();
  await startApp();
  streams.get('s')!(snapshot());
  expect(listNotifications(owner)).toMatchObject({pending:0,unread:0,notifications:[]});
  expect(stored('approval')[0].state).toBe('resolved');
});

it('preserves active requests, personal scope and unrelated messages across partial recovery',async()=>{
  const request={id:'same',turn_id:'old',kind:'question' as const,title:'确认',blocking:true,submitted:false};
  const active={...request,turn_id:'new',kind:'command' as const};
  streams.get('s')!(snapshot({interactions:[request,active]}));
  const session=notificationSession('s')!;
  putNotification(session,{kind:'question',state:'pending',source_id:'question:async',title:'异步',body:'问题'});
  putNotification(session,{kind:'result',state:'info',source_id:'answer',title:'回复',body:'完成'});
  getDb().prepare(`INSERT INTO notifications(user_id,session_id,native_id,kind,state,source_id,title,body,created_at,updated_at)
    SELECT ?,session_id,native_id,kind,state,source_id,title,body,created_at,updated_at FROM notifications WHERE kind='question' AND source_id GLOB 'interaction:*'`).run(other);
  await app.close();
  await startApp();
  const emit=streams.get('s')!;
  emit({type:'unavailable',reason:'offline'});
  emit({type:'patch',upserts:[],deltas:[]});
  emit({...snapshot(),baseline:true});
  emit({...snapshot(),connected:false} as unknown as AgentStreamFrame);
  history(runtime({state:'unknown'}));
  history(runtime({state:'idle',pending_questions:undefined}));
  expect(listNotifications(owner)).toMatchObject({pending:3,unread:4});
  emit(snapshot({busy:true,stage:'tools',interactions:[active]}));
  expect(listNotifications(owner)).toMatchObject({pending:2,unread:3});
  expect(stored('approval')[0].state).toBe('pending');
  expect(getDb().prepare('SELECT state FROM notifications WHERE user_id=?').get(other)).toEqual({state:'pending'});
  emit({type:'unavailable',reason:'offline'});
  emit({...snapshot(),baseline:true});
  expect(stored('approval')[0].state).toBe('pending');
});

it.each(['freehand','pi','opencode','deepseek'])('settles only the closed turn from %s durable recovery without a stream frame',async agent=>{
  await app.close();
  const native='12345678-1234-1234-1234-123456789abc';
  getDb().prepare('UPDATE sessions SET cli_type=?,native_session_id=? WHERE id=?').run(agent,native,'s');
  const session=notificationSession('s')!;
  const log=new Journal(homeFor(agent,native),true);
  try{
    log.bind({owner,remote:'fixture',model:'fixture',environment:session.agent_environment_id!,effort:''});
    log.save(message('closed',{phase:'error',error:{code:'session_closed',will_retry:false}}));
  }finally{log.close();}
  for(const turn of ['turn','later'])putNotification(session,{kind:'approval',state:'pending',turn_id:turn,
    source_id:'interaction:'+JSON.stringify([turn,'cmd']),title:'确认',body:'执行'});
  const engine=getAgent(agent),context=agentContext(session);
  const raw=await engine.runtime.read(context);
  expect(raw.state).toBe('interrupted');
  const page=await engine.history.read(context,{limit:8});
  const observe=vi.spyOn(engine.stream,'observe').mockImplementation(()=>Object.assign(()=>{}, {respond:vi.fn()}));
  try{
    await startApp();
    history({...raw,session_id:'wrong'},page!.messages);
    history(raw,[]);
    expect(stored('approval').map(row=>row.state)).toEqual(['pending','pending']);
    history(raw,page!.messages);
    expect(stored('approval').map(row=>row.state)).toEqual(['pending','resolved']);
  }finally{observe.mockRestore();}
});

it('updates live approvals in place and rejects malformed read/preference requests',async()=>{
  const emit=streams.get('s')!;
  emit(snapshot({interactions:[{id:'request:1',turn_id:'turn',kind:'command',title:'确认执行命令',detail:'运行测试',blocking:true,submitted:false}]}));
  expect(listNotifications(owner).pending).toBe(1);
  emit(snapshot({interactions:[]}));expect(listNotifications(owner)).toMatchObject({pending:0,notifications:[]});expect(stored('approval')[0].state).toBe('resolved');
  for(const payload of [{ids:[-1]},{ids:['1']},{through_id:0},{ids:[1],unexpected:true}])expect((await app.inject({method:'POST',url:'/api/notifications/read',headers:{cookie},payload})).statusCode).toBe(400);
  expect((await app.inject({method:'GET',url:'/api/notifications?filter=invalid',headers:{cookie}})).statusCode).toBe(400);
  expect((await app.inject({method:'PUT',url:'/api/notifications/preferences',headers:{cookie},payload:{muted_project_ids:['missing']}})).statusCode).toBe(404);
});

it('isolates accounts including admins, rechecks revoked access, and sends invalidations only to the owner',async()=>{
  streams.get('s')!(snapshot({messages:[message('failure',{phase:'error'})]}));
  const id=listNotifications(owner).notifications[0].id;
  expect((await app.inject({url:'/api/notifications',headers:{cookie:otherCookie}})).json().notifications).toEqual([]);
  await app.inject({method:'POST',url:'/api/notifications/read',headers:{cookie:otherCookie},payload:{ids:[id]}});
  expect(listNotifications(owner).unread).toBe(1);
  const socket=await app.injectWS('/api/stream',{headers:{cookie:otherCookie}}),received:string[]=[];
  socket.on('message',bytes=>received.push(bytes.toString()));
  broadcastEphemeral({type:'notification.changed',data:{user_id:owner,id}});
  broadcastEphemeral({type:'scheduled-task.changed',data:{user_id:owner}});
  broadcastEphemeral({type:'program-log.changed',data:{user_id:owner,run_id:'run',stage:0}});
  broadcastEphemeral({type:'session.retry',session_id:'s',data:{retry:{private:'value'}}});
  await new Promise(resolve=>setTimeout(resolve,20));expect(received).toEqual([]);socket.close();
  getDb().prepare('UPDATE users SET disabled=1 WHERE id=?').run(owner);
  expect(listNotifications(owner).notifications).toEqual([]);
});

it('muting suppresses counts while preserving entries, and read-all cannot consume newer arrivals',async()=>{
  const session=notificationSession('s')!;
  putNotification(session,{kind:'result',state:'info',source_id:'one',title:'完成',body:'一'});
  const through=listNotifications(owner).through_id;
  putNotification(session,{kind:'question',state:'pending',source_id:'two',title:'提问',body:'二'});
  await app.inject({method:'POST',url:'/api/notifications/read',headers:{cookie},payload:{through_id:through}});
  expect(listNotifications(owner).unread).toBe(1);
  await app.inject({method:'PUT',url:'/api/notifications/preferences',headers:{cookie},payload:{muted_project_ids:['p']}});
  expect(listNotifications(owner)).toMatchObject({unread:0,pending:0,notifications:[{muted:true}]});
});

it('survives migration/restart without losing read state and removes only settled retained history',async()=>{
  await app.close();
  const session=notificationSession('s')!;
  putNotification(session,{kind:'question',state:'pending',source_id:'keep',title:'待回答',body:'保留'});
  putNotification(session,{kind:'result',state:'info',source_id:'prune',title:'过期',body:'旧记录'});
  getDb().exec("UPDATE notifications SET created_at='2000-01-01T00:00:00Z',read_at='2026-01-01T00:00:00Z'; PRAGMA user_version=27");
  closeDb();await initDb();pruneNotifications();
  expect(listNotifications(owner).notifications).toMatchObject([{kind:'question',read_at:'2026-01-01T00:00:00Z'}]);
  getDb().prepare('DELETE FROM sessions WHERE id=?').run('s');expect(getDb().prepare('SELECT * FROM notifications').all()).toEqual([]);
});

it('keeps restored active native questions actionable and resolves old-binding actions without using them in a new conversation',async()=>{
  history(runtime({pending_questions:[{id:'g',questions:[{id:'q',title:'范围？',options:null}],timestamp:null}]}));
  expect(listNotifications(owner).pending).toBe(1);
  getDb().prepare("UPDATE sessions SET native_session_id='opaque/new-thread' WHERE id='s'").run();
  broadcastEphemeral({type:'session.bound',session_id:'s'});
  await vi.waitFor(()=>expect(stored('question')[0].state).toBe('resolved'));expect(listNotifications(owner).notifications).toEqual([]);
  expect(submit).not.toHaveBeenCalled();
});

it('notifies a live structured question before its history is written and does not reopen it on replay',()=>{
  const emit=streams.get('s')!,question={id:'live-q',title:'现在选择？',options:['A','B']};
  emit(snapshot({messages:[message('live-question',{async_questions:[question]})]}));
  expect(listNotifications(owner)).toMatchObject({pending:1,notifications:[{source_id:'question:live-q'}]});
  emit(snapshot({messages:[message('reply',{role:'user',question_replies:[{question_id:'live-q',question:question.title,answer:'A'}]})]}));
  expect(listNotifications(owner).pending).toBe(0);
  emit(snapshot({baseline:true,messages:[message('live-question',{async_questions:[question]})]}));
  expect(listNotifications(owner).pending).toBe(0);
});

it('shows automatic recovery without repeated failure notices and confirms recovery only after a result',()=>{
  getDb().exec('CREATE TABLE conversation_retries(session_id TEXT,native_id TEXT,root_turn_id TEXT,data TEXT,updated_at TEXT)');
  const job={session_id:'s',native_id:'opaque/thread',root_turn_id:'turn',failed_turn_ids:['turn'],status:'waiting',attempt:0};
  getDb().prepare('INSERT INTO conversation_retries VALUES(?,?,?,?,?)').run('s','opaque/thread','turn',JSON.stringify(job),now());
  const emit=streams.get('s')!,failure=message('fail',{phase:'error',text:'Selected model is at capacity'});
  emit(snapshot({messages:[failure]}));
  expect(listNotifications(owner)).toMatchObject({pending:0,unread:0,notifications:[{state:'recovering'}]});
  expect(listNotifications(owner,{filter:'unread'}).notifications).toHaveLength(0);
  broadcastEphemeral({type:'session.retry',session_id:'s',data:{retry:{...job,status:'exhausted'}}});
  expect(listNotifications(owner)).toMatchObject({pending:1,unread:1});
  getDb().prepare('UPDATE conversation_retries SET data=?').run(JSON.stringify({...job,status:'exhausted'}));
  emit(snapshot({busy:true,stage:'tools',messages:[]}));expect(stored('error')[0].state).toBe('submitted');expect(listNotifications(owner).notifications).toEqual([]);
  emit(snapshot({messages:[message('recovered',{turn_id:'new-turn'})],completed_at:now()}));
  expect(stored('error')[0].state).toBe('resolved');expect(listNotifications(owner).notifications.some(row=>row.kind==='error')).toBe(false);
  emit(snapshot({messages:[failure]}));
  // Historical replay must not reset a confirmed recovery to pending.
  expect(stored('error')).toHaveLength(1);
  expect(stored('error')[0].state).toBe('resolved');expect(listNotifications(owner).notifications.some(row=>row.kind==='error')).toBe(false);
});

it('does not replay a question acknowledgment as a completion when the next turn finishes',()=>{
  history(runtime({pending_questions:[{id:'g',questions:[{id:'q',title:'选择范围',options:null}],timestamp:now(),turn_id:'question-turn'}]}));
  history(runtime({pending_questions:[{id:'g',questions:[{id:'q',title:'选择范围',options:null}],timestamp:now()}]}),[message('question-ack',{text:'问题已发出，可以点选。',turn_id:'question-turn'})]);
  history(runtime({state:'running',submitted_question_ids:['q']}));
  streams.get('s')!(snapshot({messages:[message('actual-result',{text:'任务已完成',turn_id:'next-turn'})],completed_at:now()}));
  expect(listNotifications(owner).notifications.filter(row=>row.kind==='result').map(row=>row.body)).toEqual(['任务已完成']);
});

it('settles accepted replies only through their captured boundary and preserves new results, other users and unanswered questions',()=>{
  const session=notificationSession('s')!;
  putNotification(session,{kind:'result',state:'info',source_id:'old',message_id:'old',title:'完成',body:'旧结果'});
  putNotification(session,{kind:'question',state:'pending',source_id:'q',title:'提问',body:'仍需回答'});
  putNotification(session,{kind:'error',state:'pending',source_id:'retry-chain',message_id:'old-error',title:'失败',body:'原来的失败'});
  const boundary=notificationInputBoundary(session,owner);
  putNotification(session,{kind:'result',state:'info',source_id:'new',message_id:'new',title:'完成',body:'新结果'});
  putNotification(session,{kind:'error',state:'pending',source_id:'retry-chain',message_id:'new-error',title:'失败',body:'新的失败'});
  settleNotificationsForInput(session,other,boundary);expect(listNotifications(owner).notifications).toHaveLength(4);
  settleNotificationsForInput(session,owner,boundary);
  for(const filter of ['all','unread','pending'])expect(listNotifications(owner,{filter}).notifications.some(row=>row.source_id==='old')).toBe(false);
  expect(listNotifications(owner).notifications.map(row=>row.source_id)).toEqual(['new','retry-chain','q']);
  putNotification(session,{kind:'result',state:'info',source_id:'old',message_id:'old',title:'完成',body:'旧结果'});
  expect(stored('result').find(row=>row.source_id==='old')?.state).toBe('resolved');
});

it('repairs result notifications after a later confirmed native reply and keeps queued, automatic and earlier inputs from consuming results',()=>{
  const result=message('result',{timestamp:now()});
  streams.get('s')!(snapshot({busy:true,stage:'tools'}));streams.get('s')!(snapshot({messages:[result],completed_at:now()}));
  const user=message('human',{role:'user',phase:undefined,timestamp:new Date(Date.parse(result.timestamp!)+1000).toISOString(),text:'继续'});
  history(runtime(),[{...user,queued:true}]);expect(listNotifications(owner).notifications.some(row=>row.kind==='result')).toBe(true);
  history(runtime(),[{...user,text:'<task_notification>internal</task_notification>'}]);expect(listNotifications(owner).notifications.some(row=>row.kind==='result')).toBe(true);
  history(runtime(),[{...user,timestamp:new Date(Date.parse(result.timestamp!)-1000).toISOString()}]);expect(listNotifications(owner).notifications.some(row=>row.kind==='result')).toBe(true);
  history(runtime(),[user]);expect(listNotifications(owner).notifications).toEqual([]);
  streams.get('s')!(snapshot({messages:[result],completed_at:now()}));expect(listNotifications(owner).notifications).toEqual([]);
});

it('settles older stored results from a confirmed human reply while excluding platform input provenance',()=>{
  const session=notificationSession('s')!;
  putNotification(session,{kind:'result',state:'info',source_id:'old-page',title:'完成',body:'更早的结果'});
  getDb().prepare("UPDATE notifications SET created_at='2026-01-01T00:00:00Z'").run();
  const reply=message('receipt',{role:'user',timestamp:new Date().toISOString(),text:'继续',client_id:'scheduled-input'});
  rememberInputSource('s','scheduled-input',{kind:'scheduled',label:'定时巡检'});
  history(runtime(),[reply]);expect(listNotifications(owner).notifications).toHaveLength(1);
  history(runtime(),[{...reply,id:'human-receipt',client_id:'human-input'}]);expect(listNotifications(owner).notifications).toEqual([]);
});

it('uses the nearest preceding input for each final in a mixed scheduled and manual conversation',async()=>{
  getDb().prepare("INSERT INTO scheduled_tasks(id,user_id,project_id,name,prompt,schedule_kind,schedule_value,target_type,target_session_id) VALUES('sched',?,'p','定时巡检','test','daily','09:00','existing','s')").run(owner);
  getDb().prepare("INSERT INTO scheduled_task_runs(id,task_id,trigger,scheduled_for,status,session_id) VALUES('scheduled-run','sched','scheduled','now','queued','s')").run();
  rememberInputSource('s','scheduler',{kind:'scheduled',label:'定时巡检'},'scheduled-run');
  const scheduled=message('scheduled-input',{role:'user',phase:undefined,client_id:'scheduler',text:'开始定时巡检'});
  const manual=message('manual-input',{role:'user',phase:undefined,text:'请补充核对这项'});
  const queued=message('queued-input',{role:'user',phase:undefined,queued:true,text:'下一轮'});
  const metadata=message('metadata',{role:'user',phase:undefined,text:'<task_notification>background</task_notification>'});
  history(runtime({last_turn_ended_at:now()}),[scheduled,queued,metadata,message('scheduled-final'),manual,message('manual-final')]);
  expect(stored('result').map(row=>row.source_id)).toEqual(['manual-final']);
  expect(getDb().prepare("SELECT json_extract(execution,'$.message_id') AS answer FROM scheduled_task_runs WHERE id='scheduled-run'").get()).toEqual({answer:'scheduled-final'});
  history(runtime({last_turn_ended_at:now()}),[scheduled,message('scheduled-final')]);
  expect(stored('result').map(row=>row.source_id)).toEqual(['manual-final']);
  const {supersededAnswerId}=await import('../src/services/conversation-reader.js');
  history(runtime(),[scheduled,Object.assign(message('revised-answer'),{[supersededAnswerId]:'scheduled-final'})]);
  expect(getDb().prepare("SELECT json_extract(execution,'$.message_id') AS answer FROM scheduled_task_runs WHERE id='scheduled-run'").get()).toEqual({answer:'revised-answer'});
  history(runtime(),[scheduled,message('schedule-error',{phase:'error',turn_id:'scheduled-turn'}),
    manual,message('manual-error',{phase:'error',turn_id:'manual-turn'})]);
  expect(stored('error').map(row=>row.source_id)).toEqual(['manual-turn']);
});

it('suppresses live scheduled failures while a queued schedule does not silence the manual turn',()=>{
  rememberInputSource('s','scheduler',{kind:'scheduled',label:'定时巡检'});
  const emit=streams.get('s')!;
  const manual=message('manual-user',{role:'user',phase:undefined,client_id:'manual-client',turn_id:'manual'});
  const scheduled=message('schedule-user',{role:'user',phase:undefined,client_id:'scheduler',turn_id:'scheduled'});
  emit(snapshot({busy:true,turn_id:'manual',messages:[manual,{...scheduled,queued:true}]}));
  emit({type:'patch',upserts:[message('manual-failure',{phase:'error',turn_id:'manual'})],deltas:[]});
  emit(snapshot({busy:true,turn_id:'scheduled',messages:[scheduled]}));
  emit({type:'patch',upserts:[message('scheduled-failure',{phase:'error',turn_id:'scheduled'})],deltas:[]});
  expect(stored('error').map(row=>row.source_id)).toEqual(['manual']);
});

it('waits for durable input attribution when the live echo omits its submission identity',()=>{
  rememberInputSource('s','scheduler',{kind:'scheduled',label:'定时巡检'});
  const emit=streams.get('s')!;
  const input=message('schedule-user',{role:'user',phase:undefined});
  const failure=message('schedule-failure',{phase:'error'});
  emit(snapshot({busy:true,messages:[input]}));
  emit({type:'patch',upserts:[failure],deltas:[]});
  expect(stored('error')).toEqual([]);
  history(runtime(),[{...input,client_id:'scheduler'},failure]);
  expect(stored('error')).toEqual([]);
});

it('excludes both new and existing child notices from the API and unread totals',async()=>{
  const session=notificationSession('s')!;
  putNotification(session,{kind:'result',state:'info',source_id:'existing-child-result',title:'完成',body:'旧的子任务结果'});
  putNotification(session,{kind:'question',state:'pending',source_id:'question:legacy',title:'旧问题',body:'旧的子任务问题'});
  getDb().prepare("UPDATE sessions SET parent_session_id='parent' WHERE id='s'").run();
  const emit=streams.get('s')!;
  emit(snapshot({messages:[message('new-child-result')],completed_at:now(),
    interactions:[{id:'approval',turn_id:'turn',kind:'command',title:'确认执行',blocking:true,submitted:false}]}));
  emit(snapshot({messages:[message('new-child-result')],completed_at:now()}));
  expect(stored('result').map(row=>row.source_id)).toEqual(['existing-child-result']);
  const get=(filter:string)=>app.inject({url:'/api/notifications?filter='+filter,headers:{cookie}});
  for(const filter of ['all','unread','pending']){
    expect((await get(filter)).json()).toMatchObject({notifications:[],unread:0,pending:0,unread_by_project:{},unread_by_session:{}});
  }
  history(runtime({pending_questions:[{id:'g',questions:[{id:'question',title:'需要确认',options:null}],timestamp:now()}]}));
  expect((await get('all')).json()).toMatchObject({unread:0,pending:0,notifications:[]});
  expect(stored('question').map(row=>row.source_id)).toEqual(['question:legacy']);
  expect(stored('approval')).toEqual([]);
});

it('dismisses notices explicitly without submitting input, preserves dismissal on replay and isolates users and boundaries',async()=>{
  const q={id:'q-dismiss',title:'无需回答',options:['是','否']};
  const raw=runtime({pending_questions:[{id:'g',questions:[q],timestamp:now()}]});history(raw);
  const notice=listNotifications(owner).notifications[0];
  const post=(headers:{cookie:string},payload:unknown)=>app.inject({method:'POST',url:'/api/notifications/dismiss',headers,payload});
  expect((await post({cookie:otherCookie},{ids:[notice.id]})).statusCode).toBe(200);
  expect(listNotifications(owner).pending).toBe(1);
  await post({cookie},{ids:[notice.id]});await post({cookie},{ids:[notice.id]});
  history(raw);expect(listNotifications(owner)).toMatchObject({pending:0,unread:0,notifications:[]});
  expect(submit).not.toHaveBeenCalled();
  putNotification(notificationSession('s')!,{kind:'result',state:'info',source_id:'later',title:'新完成',body:'仍提醒'});
  await post({cookie},{through_id:notice.id});expect(listNotifications(owner).notifications).toHaveLength(1);
  for(const payload of [{ids:[]},{ids:[-1]},{ids:[notice.id],unexpected:true}])expect((await post({cookie},payload)).statusCode).toBe(400);
});

it('keeps manually read errors quiet on replay but not a distinct later failure in the same retry chain',async()=>{
  const session=notificationSession('s')!;
  const failure={kind:'error' as const,state:'pending' as const,source_id:'retry-root',message_id:'failure-1',title:'失败',body:'同一报错'};
  putNotification(session,failure);const id=listNotifications(owner).notifications[0].id;
  await app.inject({method:'POST',url:'/api/notifications/dismiss',headers:{cookie},payload:{ids:[id]}});
  putNotification(session,failure);expect(listNotifications(owner).notifications).toEqual([]);
  putNotification(session,{...failure,message_id:'failure-2',body:'新的失败'});
  expect(listNotifications(owner)).toMatchObject({pending:1,unread:1,notifications:[{message_id:'failure-2'}]});
});

it('wakes external observers once for a new final from the shared stream',()=>{
 const events:string[]=[];const stop=subscribe(event=>{if(event.type==='session.final')events.push(event.session_id!);});
 try {
  const final=message('new-final');
  history(runtime(),[message('old-final',{timestamp:'2000-01-01T00:00:00Z'}),message('streaming',{streaming:true}),final]);
  history(runtime(),[final]);
  expect(events).toEqual(['s']);
 } finally {stop();}
});

describe('automatic conversation tab titles',()=>{
  const input=()=>message('title-question',{role:'user',phase:undefined,text:'为什么构建缓存没有命中？'});
  const conclusion=()=>message('title-answer',{text:'锁文件变化导致缓存键变化，需要重新构建。'});
  const completed=()=>snapshot({completed_at:now()});
  const title=()=>savedSessionTabName('s',owner,'p');

  it('requests a title only with the creator’s authorized account and leaves it empty without access',async()=>{
    getDb().prepare("UPDATE sessions SET task='' WHERE id='s'").run();
    const invoke=vi.spyOn(getAgent('codex'),'backgroundModel').mockResolvedValue(undefined);
    try {
      streams.get('s')!(snapshot({...completed(),messages:[input(),conclusion()]}));
      await vi.waitFor(()=>expect(invoke).toHaveBeenCalledOnce());
      expect(invoke.mock.calls[0][0]).toBe(owner);
      expect(title()).toBeFalsy();
    } finally {invoke.mockRestore();}
  });

  it('waits for a successful completed round and names an unnamed project tab once',async()=>{
    getDb().prepare("UPDATE sessions SET task='' WHERE id='s'").run();
    const model=vi.spyOn(getAgent('codex'),'backgroundModel').mockResolvedValue({content:'**构建缓存排查**'});
    try {
      const emit=streams.get('s')!;
      emit(snapshot({busy:true,stage:'answering',messages:[input(),conclusion()]}));
      expect(model).not.toHaveBeenCalled();
      emit(completed());
      await vi.waitFor(()=>expect(title()).toBe('构建缓存排查'));
      expect(model).toHaveBeenCalledTimes(1);
      const [userId,messages,signal,modelId]=model.mock.calls[0];
      expect(userId).toBe(owner);
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(modelId).toBeUndefined();
      expect(JSON.parse(messages[1].content!)).toEqual({question:input().text,answer:conclusion().text});
      emit(snapshot({...completed(),messages:[input(),conclusion()]}));
      expect(model).toHaveBeenCalledTimes(1);
      expect(getDb().prepare("SELECT task FROM sessions WHERE id='s'").get()).toEqual({task:''});
    } finally {model.mockRestore();}
  });

  it.each(['task','native','manual'] as const)('preserves an existing %s title',async source=>{
    if(source!=='task') getDb().prepare("UPDATE sessions SET task='' WHERE id='s'").run();
    if(source==='manual') rememberNewTabName('s',owner,'p','手动名称');
    if(source==='native') saveNativeSessionTitle('s','原生名称');
    const model=vi.spyOn(getAgent('codex'),'backgroundModel').mockResolvedValue({content:'模型标题'});
    try {
      streams.get('s')!(snapshot({...completed(),messages:[input(),conclusion()]}));
      await vi.waitFor(()=>expect(stored('result')).toHaveLength(1));
      expect(model).not.toHaveBeenCalled();
    } finally {model.mockRestore();}
  });

  it('preserves a manual name set while the model is generating',async()=>{
    getDb().prepare("UPDATE sessions SET task='' WHERE id='s'").run();
    let resolve!: (response:{content:string})=>void;
    const model=vi.spyOn(getAgent('codex'),'backgroundModel').mockImplementation(()=>new Promise(done=>{resolve=done;}));
    try {
      streams.get('s')!(snapshot({...completed(),messages:[input(),conclusion()]}));
      await vi.waitFor(()=>expect(model).toHaveBeenCalledOnce());
      rememberNewTabName('s',owner,'p','用户保存的名称');
      resolve({content:'模型标题'});
      await Promise.resolve();
      expect(title()).toBe('用户保存的名称');
    } finally {model.mockRestore();}
  });

  it('leaves an external channel title empty at ingestion and publishes the generated name after the answer',async()=>{
    const db=getDb();
    db.prepare("UPDATE sessions SET project_id=NULL,task='' WHERE id='s'").run();
    db.prepare("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES('bot','企微','wecom_bot',1)").run();
    db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('binding','bot','external',?)").run(owner);
    const incoming=receiveMessage({userId:owner,channelId:'bot',externalUserId:'external',chatId:'group',messageId:'inbound',content:input().text});
    db.prepare("UPDATE platform_ai_conversations SET session_id='s' WHERE id=?").run(incoming.conversation_id);
    const channelTitle=()=>db.prepare('SELECT title FROM platform_ai_conversations WHERE id=?').get(incoming.conversation_id);
    expect(channelTitle()).toEqual({title:''});
    const model=vi.spyOn(getAgent('codex'),'backgroundModel').mockResolvedValue({content:'构建缓存排查'});
    try {
      streams.get('s')!(snapshot({...completed(),messages:[input(),conclusion()]}));
      await vi.waitFor(()=>expect(channelTitle()).toEqual({title:'构建缓存排查'}));
      expect(model).toHaveBeenCalledOnce();
      expect(model.mock.calls[0][0]).toBe(owner);
    } finally {model.mockRestore();}
  });
});

it('reads only visible scheduled program runs across native resets, including unbound agents',async()=>{
  const session=notificationSession('s')!;
  for(const run of ['failed','success','offscreen']){
    putNotification(session,{kind:run==='failed'?'error':'result',state:'info',source_id:'program:'+run,title:'巡检',body:run});
  }
  putNotification(session,{kind:'question',state:'pending',source_id:'question:failed',title:'确认',body:'继续吗'});
  const post=(token:string,payload:object)=>app.inject({method:'POST',url:'/api/notifications/read-visible',headers:{cookie:token},payload});
  const payload={session_id:'s',native_id:'opaque/thread',message_ids:[],question_ids:[],program_run_ids:['failed','failed']};
  expect((await post(otherCookie,payload)).statusCode).toBe(404);
  expect((await post(cookie,{...payload,native_id:'stale'})).statusCode).toBe(404);
  expect((await post(cookie,{...payload,program_run_ids:['']})).statusCode).toBe(400);
  expect((await post(cookie,{...payload,program_run_ids:Array(201).fill('failed')})).statusCode).toBe(400);
  expect(listNotifications(owner).unread).toBe(4);
  expect((await post(cookie,payload)).statusCode).toBe(200);
  expect(listNotifications(owner).notifications.map(n=>n.source_id)).toEqual(['question:failed','program:offscreen','program:success']);
  getDb().prepare("UPDATE sessions SET native_session_id=NULL WHERE id='s'").run();
  const unbound={...payload,native_id:null,program_run_ids:['success']};
  expect((await post(cookie,{...unbound,question_ids:['failed']})).statusCode).toBe(400);
  expect((await post(cookie,unbound)).statusCode).toBe(200);
  expect(listNotifications(owner)).toMatchObject({unread_by_project:{p:1},unread_by_session:{s:1},notifications:[{source_id:'program:offscreen'}]});
  getDb().prepare("UPDATE sessions SET native_session_id='new' WHERE id='s'").run();
  expect((await post(cookie,{...payload,native_id:'new',program_run_ids:['offscreen']})).statusCode).toBe(200);
  expect(listNotifications(owner)).toMatchObject({unread_by_session:{},unread_by_project:{}});
});

it('isolates visible program acknowledgements between two agents in the same project', async () => {
  getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id)
    VALUES('peer','p','另一个巡检','running','session','notice_fixture','other/thread',?)`).run(owner);
  for (const id of ['s', 'peer']) {
    putNotification(notificationSession(id)!, {
      kind:'error', state:'info', source_id:'program:'+id, title:'巡检失败', body:'退出码 1',
    });
  }
  const read = (session_id:string,native_id:string,program_run_ids:string[]) => app.inject({
    method:'POST',url:'/api/notifications/read-visible',headers:{cookie},
    payload:{session_id,native_id,program_run_ids,message_ids:[],question_ids:[]},
  });
  expect(listNotifications(owner)).toMatchObject({unread_by_project:{p:2},unread_by_session:{s:1,peer:1}});
  expect((await read('s','opaque/thread',['s','peer'])).statusCode).toBe(200);
  expect(listNotifications(owner)).toMatchObject({
    unread:1,unread_by_project:{p:1},unread_by_session:{peer:1},notifications:[{source_id:'program:peer'}],
  });
  expect((await read('peer','other/thread',['peer'])).statusCode).toBe(200);
  expect(listNotifications(owner)).toMatchObject({unread:0,unread_by_project:{},unread_by_session:{}});
});

it('prioritizes the oldest pending run at restart and refills a released slot among 513 sessions',async()=>{
  const {NotificationObserver}=await import('../src/services/notification-observer.js');
  const db=getDb();
  db.prepare("INSERT INTO scheduled_tasks(id,user_id,project_id,name,prompt,schedule_kind,schedule_value,target_type,target_session_id) VALUES('sched',?,'p','check','test','daily','09:00','existing','s')").run(owner);
  db.exec("INSERT INTO scheduled_task_runs(id,task_id,trigger,scheduled_for,status,session_id) VALUES('run','sched','scheduled','now','queued','s')");
  rememberInputSource('s','original',{kind:'scheduled',label:'check'},'run');
  db.exec("UPDATE sessions SET updated_at='2020-01-01' WHERE id='s'");
  const insert=db.prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id) VALUES(?,'p','test','running','session','notice_fixture',?,?)");
  db.transaction(()=>{
    for(let i=1;i<=512;i++)insert.run('watch'+i,'native'+i,owner);
  })();
  files.clear();
  const source=message('source',{role:'user',phase:undefined,client_id:'original'});
  const read=vi.spyOn(getAgent('notice_fixture').history,'read')
    .mockResolvedValueOnce({messages:[message('after-restart')],statistics:[],has_more:true,reset:false,available:true,generation:'g'})
    .mockResolvedValueOnce({messages:[source],statistics:[],has_more:false,reset:false,available:true,generation:'g'});
  const errors:unknown[]=[];
  const watcher=new NotificationObserver(error=>errors.push(error),async()=>{});
  watcher.start();
  try {
    expect(files.has('s')).toBe(true);
    await vi.waitFor(()=>expect(watcher.limited(owner)).toBe(1),{timeout:15000});
    expect(files.size).toBe(512);
    const released=[...files.keys()].find(id=>id!=='s')!;
    db.prepare("UPDATE sessions SET status='completed' WHERE id=?").run(released);
    broadcastEphemeral({type:'session.runtime',session_id:released,data:{runtime:runtime()}});
    await vi.waitFor(()=>expect(files.size).toBe(513),{timeout:5000});
    expect(watcher.limited(owner)).toBe(0);
    expect(submit).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(db.prepare("SELECT json_extract(execution,'$.message_id') AS answer FROM scheduled_task_runs WHERE id='run'").get()).toEqual({answer:'after-restart'});
  } finally {await watcher.stop();read.mockRestore();}
},25000);

it('keeps the read boundary when the newest notifications are closed and reads only active rows for the page',()=>{
  const db=getDb();
  for(let i=0;i<55;i++){
    putNotification(notificationSession('s')!,{kind:'question',state:i?'resolved':'pending',
      source_id:'boundary-'+i,title:'Notice',body:String(i)});
  }
  const newest=db.prepare("SELECT max(id) FROM notifications WHERE user_id=?").pluck().get(owner);
  const stats=vi.spyOn(db,'prepare');
  try {
    expect(listNotifications(owner)).toMatchObject({through_id:newest,pending:1,unread:1,notifications:[{body:'0'}]});
    expect(stats.mock.calls.some(([sql])=>String(sql).includes("dismissed_at IS NULL") && String(sql).includes("state NOT IN"))).toBe(true);
  } finally {stats.mockRestore();}
});

it('retires closed agent notifications without losing other results or cleanup failures',async()=>{
 const {removeSessionTabs}=await import('../src/services/session-tabs.js');
 const {tabDeletionNoticeSource}=await import('../src/services/notifications.js');
 const session=notificationSession('s')!,db=getDb();
 const result={kind:'result',state:'info',source_id:'done',title:'完成',body:'清理完成'} as const;
 putNotification(session,result);
 putNotification(session,{kind:'question',state:'pending',source_id:'ask',title:'问题',body:'继续？'});
 db.prepare("UPDATE sessions SET status='cancelled' WHERE id='s'").run();
 expect(listNotifications(owner)).toMatchObject({unread:2,pending:1});
 removeSessionTabs('s',{userId:owner,projectId:'p'});
 putNotification(session,{...result,source_id:'late'});
 const list=async(token:string)=>(await app.inject({url:'/api/notifications?filter=unread',headers:{cookie:token}})).json();
 expect(await list(cookie)).toMatchObject({notifications:[],unread:0,pending:0,unread_by_session:{},unread_by_project:{}});
 expect(stored('result')).toHaveLength(1);
 db.prepare("DELETE FROM user_ui_state WHERE user_id=? AND key='project:p'").run(owner);
 putNotification(session,result);
 expect(listNotifications(owner).notifications).toEqual([]);
 putNotification(session,{...result,source_id:'reopened'});
 expect(listNotifications(owner)).toMatchObject({unread:1});
 removeSessionTabs('s',{userId:owner,projectId:'p'});
 putNotification(session,{kind:'error',state:'pending',source_id:tabDeletionNoticeSource,title:'清理失败',body:'重试'});
 expect(await list(cookie)).toMatchObject({unread:1,pending:1,notifications:[{source_id:tabDeletionNoticeSource}],unread_by_project:{}});
 expect(await list(otherCookie)).toMatchObject({unread:0,notifications:[]});
});

it('retires pre-existing notices of explicitly closed agents on restart',async()=>{
 const session=notificationSession('s')!;
 putNotification(session,{kind:'result',state:'info',source_id:'old',title:'完成',body:'旧结果'});
 getDb().prepare("INSERT INTO user_ui_state(user_id,key,value) VALUES(?,'project:p',?)").run(owner,JSON.stringify({hiddenSessionIds:['s']}));
 await app.close();
 app=Fastify();await app.register(notificationRoutes,{prefix:'/api'});await app.ready();
 expect(listNotifications(owner)).toMatchObject({unread:0,notifications:[]});
});

it('keeps unread results when removing the old tab during a project move',async()=>{
 const {removeSessionTabs}=await import('../src/services/session-tabs.js');
 putNotification(notificationSession('s')!,{kind:'result',state:'info',source_id:'done',title:'完成',body:'结果'});
 const db=getDb();
 db.prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('new','新项目','/fixture/moved',?)").run(owner);
 db.prepare("UPDATE sessions SET project_id='new' WHERE id='s'").run();
 removeSessionTabs('s',{userId:owner,projectId:'p'});
 expect(listNotifications(owner)).toMatchObject({unread:1,unread_by_project:{new:1},notifications:[{session_id:'s'}]});
});
