import * as channelSession from '../src/services/platform-ai/channel-session.js';
import Fastify from 'fastify';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {authHook,createUser,setProjectToolAccess} from '../src/auth.js';
import {getDb} from '../src/db/index.js';
import {saveChannel} from '../src/services/platform-ai/channels.js';
import {acceptChannelMessage} from '../src/services/platform-ai/ingress.js';
import {storeUploadedImages} from '../src/services/platform-ai/attachments.js';
import {readAiConfig,updateAiConfig} from '../src/services/platform-ai/config.js';
import {setBotTransport} from '../src/services/platform-ai/channel-runtime.js';
import {enqueueNotice,getConversation,receiveMessage,trackTask,claimMessage} from '../src/services/platform-ai/store.js';
import {notificationReplyTarget,quotedReplyRoute as resolveQuotedReplyRoute,replyTurnKey,prepareReplyNotification} from '../src/services/platform-ai/quoted-replies.js';
import {textCollector} from '../src/services/agents/history-text.js';
import {parseBriefContext} from '../src/shared/conversation-brief.js';
import {PlatformAiWorker} from '../src/services/platform-ai/worker.js';
import {saveProjectNotification} from '../src/services/platform-ai/project-notifications.js';
import * as sendGuard from '../src/services/conversation-send-guard.js';
import * as agentSession from '../src/services/agents/session.js';
import {conversationQuestionReply} from '../src/services/conversation-question-reply.js';

let cleanup:()=>void,app:ReturnType<typeof Fastify>,worker:PlatformAiWorker,user:string,other:string,channel:ReturnType<typeof saveChannel>,conversation:string;
let inputs:Array<{id:string;body:any}>,delivered:string[],currentRef:Record<string,string>,promptType:string|null,inputStatus:number,inputReceipt:'submitted'|'queued';
let inputSubmission:string|undefined;
let finalText:string|null,beforeDisplay:(()=>void)|null;
let requiredAction:string|null;
let freshEnvironment:string|undefined;
let guardRejection:boolean,canNew:boolean,historyAvailable:boolean,newCalls:number,historyCalls:number,newStatus:number,freshInputStatus:number;
let beforeHistory:(()=>void)|null,beforeFreshCheck:(()=>void)|null,historyNative:string,checkNative:string,freshWarning:string|undefined,freshNeedsConfirmation:boolean;
beforeEach(async()=>{
  // Hold model behavior constant when exercising WeCom delivery and quoting.
  vi.spyOn(channelSession, 'readOrQueueChannelReport').mockImplementation(item => ({action:'send',content:item.content}));

 ({cleanup}=createTestDatabase());user=createUser({username:'owner',password:'password1',role:'admin'}).id;other=createUser({username:'other',password:'password1',role:'admin'}).id;
 getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('p','Project','/fixture',?)").run(user);
 setProjectToolAccess({projectId:'p',userId:user,canSession:true,canTerminal:true,sessionClients:['codex'],grantedBy:user});
 for(const id of ['a','b'])getDb().prepare("INSERT INTO sessions(id,project_id,task,mode,status,cli_type,codex_session_id,created_by_user_id) VALUES(?,'p',?,'session','running','codex',?,?)").run(id,id,'native-'+id,user);
 updateAiConfig({enabled:true,endpoint:'https://model.example/v1',model:'fixture',api_key:'dummy'});
 channel=saveChannel({name:'BOT',kind:'wecom_bot',enabled:true,config:{bot_id:'fixture'},secrets:{bot_secret:'dummy'}});
 for(const [external,uid] of [['wx-owner',user],['wx-other',other]])getDb().prepare('INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES(?,?,?,?)').run(external,channel.id,external,uid);
 conversation=receiveMessage({userId:user,channelId:channel.id,externalUserId:'wx-owner',chatId:'wx-owner',messageId:'initial',content:'hello'}).conversation_id;
 getDb().prepare("UPDATE platform_ai_messages SET status='done'").run();
 inputSubmission=undefined;inputs=[];delivered=[];currentRef={a:'turn-a',b:'turn-b'};promptType=null;inputStatus=202;inputReceipt='submitted';finalText=null;beforeDisplay=null;
 freshEnvironment=undefined;requiredAction=null;guardRejection=false;canNew=true;historyAvailable=true;newCalls=0;historyCalls=0;newStatus=200;freshInputStatus=202;
 beforeHistory=null;beforeFreshCheck=null;historyNative='native-a';checkNative='fresh-a';freshWarning=undefined;freshNeedsConfirmation=false;
 app=Fastify();app.addHook('onRequest',authHook);
 app.get<{Params:{id:string}}>('/api/sessions/:id',req=>({session:getDb().prepare('SELECT * FROM sessions WHERE id=?').get(req.params.id)}));
 app.get<{Params:{id:string}}>('/api/sessions/:id/agent-messages',req=>({messages:[{role:'user',phase:'user',timestamp:'2026-11-17T00:00:00Z',text:'request',task_reference:currentRef[req.params.id]},...finalText?[{role:'assistant',phase:'final',text:finalText,timestamp:'2026-11-17T00:00:01Z',task_reference:currentRef[req.params.id]}]:[]]}));
 app.get('/api/sessions/:id/state',()=>{beforeDisplay?.();return {cursor:0,processState:'idle',promptType};});
 app.get('/api/sessions/:id/completed-turn',()=>({turns:[]}));
 app.post<{Params:{id:string};Body:any}>('/api/sessions/:id/input',(req,reply)=>{
  inputs.push({id:req.params.id,body:req.body});
  if(guardRejection&&req.body.expected_native_id==='native-a'&&!req.body.guard_token)return reply.code(409).send({error:'发送保护',submission:'rejected',send_guard:{needs_confirmation:true,can_new:canNew,can_compact:canNew,native_id:'native-a',required_action:requiredAction}});
  const status=req.body.expected_native_id==='fresh-a'?freshInputStatus:inputStatus;
  return reply.code(status).send(status===202?{status:inputReceipt}:{error:'fixture failure',submission:inputSubmission});
 });
 app.get<{Params:{id:string}}>('/api/sessions/:id/conversation',req=>{
  historyCalls++;beforeHistory?.();
  return {session_id:req.params.id,native_id:historyNative,available:historyAvailable,generation:'one',reset:false,has_more:false,messages:[
   {id:'u1',role:'user',text:'旧需求\n\n[Platform task reference: scheduled-old]',timestamp:null},
   {id:'a1',role:'assistant',phase:'final',text:'旧结论',timestamp:null},
  ]};
 });
 app.post<{Params:{id:string};Body:any}>('/api/sessions/:id/new-conversation',(req,reply)=>{
  newCalls++;
  if(req.body.expected_native_id!=='native-'+req.params.id)return reply.code(409).send({error:'stale',submission:'rejected'});
  if(newStatus!==200)return reply.code(newStatus).send({error:'new failed',submission:newStatus===503?'unknown':'rejected'});
  const nativeId='fresh-'+req.params.id;
  getDb().prepare('UPDATE sessions SET codex_session_id=?,agent_environment_id=? WHERE id=?').run(nativeId,freshEnvironment??null,req.params.id);
  return {ok:true,session:getDb().prepare('SELECT * FROM sessions WHERE id=?').get(req.params.id),...(freshWarning?{warning:freshWarning}:{}),
    ...(freshEnvironment?{account_handoff:{native_id:nativeId,environment_id:freshEnvironment}}:{})};
 });
 app.post('/api/sessions/:id/compact',()=>{checkNative='native-a';return {ok:true};});
 app.post('/api/sessions/:id/input-check',()=>{beforeFreshCheck?.();return {native_id:checkNative,needs_confirmation:freshNeedsConfirmation,token:'fresh-token'};});
 app.post('/api/sessions/:id/paste-image',()=>({path:'/fixture/paste.png'}));
 await app.ready();worker=new PlatformAiWorker(app);
 setBotTransport(channel.id,{status:{state:'connected',message:'fixture',updated_at:''},deliver:async(_chat,content)=>{delivered.push(content);return content;}});
 vi.stubGlobal('fetch',vi.fn(()=>{throw Error('Model must not run for a quoted reply');}));
});
afterEach(async()=>{await worker.stop();await app.close();setBotTransport(channel.id);vi.unstubAllGlobals();vi.restoreAllMocks();cleanup();});
function quotedReplyRoute(text:string){return resolveQuotedReplyRoute(text,{channelId:channel.id,externalUserId:'wx-owner',chatId:'wx-owner'});}
async function notice(id='a',body='Agent 的问题'){
 const task=trackTask(getConversation(conversation)!,id,'request',0,currentRef[id]);
 getDb().prepare("UPDATE platform_ai_tasks SET status='reported_complete' WHERE id=?").run(task.id);
 enqueueNotice(conversation,`task:${task.id}:done`,body,{notification_target:notificationReplyTarget(id,'ref:'+currentRef[id])});
 worker.tick();await worker.drain();
 return delivered.at(-1)!;
}
function reply(quote:string,text='使用独立环境',messageId='reply',external='wx-owner',chat='wx-owner'){
 return acceptChannelMessage(channel,{externalUserId:external,chatId:chat,messageId,content:text,replyContext:{bot_message_id:messageId,direct_route:quotedReplyRoute(quote)}});
}
async function process(){worker.tick();await worker.drain();}
async function deliverAfterGrace(){
 const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+11_000);
 try{await process();}finally{clock.mockRestore();}
}
function response(){return (getDb().prepare("SELECT content FROM platform_ai_messages WHERE role='assistant' ORDER BY rowid DESC LIMIT 1").get() as {content:string}|undefined)?.content||'';}

const questionId='["request_user_input_async","call-release",0]';
const questionTitle='是否调整发布范围？';
async function structuredNotice() {
 saveProjectNotification(user,{project_id:'p',recipient_id:'binding:wx-owner',enabled:true,on_complete:false,on_input:true});
 const time=new Date(Date.now()+100).toISOString();
 const {lastInsertRowid}=getDb().prepare(`INSERT INTO notifications(user_id,session_id,native_id,source_id,message_id,turn_id,kind,state,title,body,created_at,updated_at)
  VALUES (?,'a','native-a',?,'question-message','native-question-turn','question','pending',?,?,?,?)`)
  .run(user,'question:'+questionId,questionTitle,questionTitle,time,time);
 await process();await process();
 const body=delivered.at(-1)!;
 const route=quotedReplyRoute(body);
 const runtime=vi.spyOn(agentSession,'readAgentRuntime').mockResolvedValue({source:'fixture',session_id:'native-a',state:'running',
  last_activity_at:time,observed_at:time,reason:'fixture',pending_questions:[{id:'call-release',turn_id:'native-question-turn',
   timestamp:time,questions:[{id:questionId,title:questionTitle,options:null}]}]});
 return {body,route,runtime,id:lastInsertRowid};
}

describe('quoted notification quick replies',()=>{
 it.each(['new','already delivered'] as const)('answers the exact native question for the %s notice without matching the history summary text',async kind=>{
  const {body,route}=await structuredNotice();
  if(kind==='new')expect(getDb().prepare('SELECT turn_key FROM platform_ai_reply_routes WHERE id=?').get(route)).toEqual({turn_key:'turn:native-question-turn'});
  else getDb().prepare('UPDATE platform_ai_reply_routes SET turn_key=NULL WHERE id=?').run(route);
  const received=reply(body,'请将版本调到 1.0.2');
  await process();await process();
  expect(inputs).toHaveLength(1);
  expect(inputs[0]).toMatchObject({id:'a',body:{expected_native_id:'native-a',client_id:'quoted_'+received.message_id}});
  expect(conversationQuestionReply(inputs[0].body.input)?.answers).toEqual([{question_id:questionId,question:questionTitle,answer:'请将版本调到 1.0.2'}]);
  expect(response()).toContain('已提交');
  const collector=textCollector(8000);
  collector.append('user','user',inputs[0].body.input,new Date().toISOString());
  expect(getDb().prepare("SELECT source_ref FROM platform_ai_tasks WHERE session_id='a'").get()).toEqual({source_ref:collector.messages[0].task_reference});
 });
 it('sends quoted question images as attachments without changing the answer',async()=>{
  const {body}=await structuredNotice();
  const received=reply(body,'参考附图');
  storeUploadedImages(received.message_id,['iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jEUsAAAAASUVORK5CYII=']);
  await process();await process();
  expect(inputs).toHaveLength(1);
  expect(inputs[0].body.attachments).toEqual([{kind:'image',name:'paste.png',path:'/fixture/paste.png'}]);
  expect(conversationQuestionReply(inputs[0].body.input)?.answers[0].answer).toBe('参考附图');
 });
 it.each(['wrong turn','already answered','old message'] as const)('rejects a structured quote for %s without submitting',async kind=>{
  const {body,runtime,id}=await structuredNotice();
  if(kind==='old message')getDb().prepare("UPDATE notifications SET message_id='new-message' WHERE id=?").run(id);
  else runtime.mockResolvedValue({source:'fixture',session_id:'native-a',state:'running',last_activity_at:null,observed_at:'',reason:'fixture',
   pending_questions:kind==='already answered'?[]:[{id:'call-release',turn_id:'another-turn',timestamp:null,questions:[{id:questionId,title:questionTitle,options:null}]}]});
  reply(body);await process();await process();
  expect(inputs).toHaveLength(0);
  expect(response()).toContain('未投递');
 });
 it.each([[400,'未投递'],[503,'投递结果待核对']] as const)('still delivers a failed or uncertain receipt for HTTP %s',async(status,text)=>{
  const quoted=await notice();inputStatus=status;const received=reply(quoted);await process();await process();
  expect(getDb().prepare('SELECT status,content FROM platform_ai_outbox WHERE dedupe_key=?').get('reply:'+received.message_id)).toMatchObject({status:'sent',content:expect.stringContaining(text)});
  expect(delivered.at(-1)).toContain(text);
 });
 it('still warns when input was accepted but follow-up tracking failed',async()=>{
  const quoted=await notice();
  getDb().exec("CREATE TRIGGER reject_test_tracking BEFORE INSERT ON platform_ai_tasks BEGIN SELECT RAISE(ABORT,'test tracking failure'); END");
  const received=reply(quoted);await process();await process();
  expect(inputs).toHaveLength(1);
  expect(getDb().prepare('SELECT status,content FROM platform_ai_outbox WHERE dedupe_key=?').get('reply:'+received.message_id)).toMatchObject({status:'sent',content:expect.stringContaining('跟踪未能更新')});
 });
 it.each(['submitted','queued'] as const)('keeps a %s receipt on the web without sending it to WeCom',async receipt=>{
  inputReceipt=receipt;const quoted=await notice(),received=reply(quoted);await process();
  expect(response()).toContain(receipt==='queued'?'已排队提交':'已提交');
  expect(getDb().prepare("SELECT count(*) n FROM platform_ai_outbox WHERE dedupe_key=?").get('reply:'+received.message_id)).toEqual({n:0});
  expect(delivered).toEqual([quoted]);
  getDb().prepare("UPDATE platform_ai_messages SET status='queued' WHERE id=?").run(received.message_id);
  await process();expect(inputs).toHaveLength(1);expect(delivered).toEqual([quoted]);
 });

 it.each([{status:202,cleared:true},{status:500,cleared:false}])('clears only the matched web notification after confirmed quoted input ($status)',async ({status,cleared})=>{
  const quoted=await notice();const now=new Date().toISOString();
  const inserted=getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,message_id,kind,state,title,body,created_at,updated_at) VALUES (?,'a','native-a','question:q','message-q','question','pending','问题','Agent 的问题',?,?)").run(user,now,now);
  getDb().prepare("UPDATE platform_ai_outbox SET reply_context=json_set(reply_context,'$.personal_notification_id',?) WHERE dedupe_key LIKE 'task:%'").run(Number(inserted.lastInsertRowid));
  inputStatus=status;reply(quoted);await process();
  const row=getDb().prepare('SELECT read_at,dismissed_at,state FROM notifications WHERE id=?').get(inserted.lastInsertRowid) as {read_at:string|null;dismissed_at:string|null;state:string};
  expect(!!row.read_at).toBe(cleared);expect(!!row.dismissed_at).toBe(cleared);expect(row.state).toBe('pending');
 });

 it('shows the source once and resolves a rendered Markdown quote within its original chat',async()=>{
  const quoted=await notice();
  expect(quoted).toBe('**Project | a**\n\nAgent 的问题');
  expect(quoted).not.toContain('AM-');
  expect(quotedReplyRoute('Project | a\nAgent 的问题')).toBe(quotedReplyRoute(quoted));
  expect(()=>resolveQuotedReplyRoute(quoted,{channelId:channel.id,externalUserId:'wx-other',chatId:'wx-other'})).toThrow('没有可识别');
  expect(()=>resolveQuotedReplyRoute(quoted,{channelId:channel.id,externalUserId:'wx-owner',chatId:'another-chat'})).toThrow('没有可识别');
  const route=quotedReplyRoute(quoted);
  expect(quotedReplyRoute(`【Project / a · AM-${route}】\nAgent 的问题`)).toBe(route);
 });
 it('converts an older queued heading once before its first delivery',async()=>{
  const quoted=await notice('a','**Project / a**\n\nAgent 的问题');
  expect(quoted).toBe('**Project | a**\n\nAgent 的问题');
  expect(quotedReplyRoute(quoted)).toBeTruthy();
 });
 it('matches escaped source names and rendered links without exposing routing identifiers',async()=>{
  getDb().prepare("UPDATE projects SET name='dolphindb_manager' WHERE id='p'").run();
  const quoted=await notice('a','**文档**：[查看说明](https://example.com/docs)');
  expect(quotedReplyRoute('dolphindb_manager | a\n文档：查看说明')).toBe(quotedReplyRoute(quoted));
 });
 it.each(['·','•','●'])('matches the actual WeCom rendered %s list callback against the sent Markdown',async bullet=>{
  getDb().prepare("UPDATE projects SET name='dolphindb_manager' WHERE id='p'").run();
  const quoted=await notice('a','这是一条企微往返测试通知。\n\n- **Markdown**：加粗与列表显示检查。\n- **引用回复**：请引用本条通知回复“不用”。\n\n是否需要继续？');
  const rendered=`dolphindb\\_manager | a\n\n这是一条企微往返测试通知。\n\n${bullet} Markdown：加粗与列表显示检查。\n${bullet} 引用回复：请引用本条通知回复“不用”。\n\n是否需要继续？`;
  expect(quotedReplyRoute(rendered)).toBe(quotedReplyRoute(quoted));
  reply(rendered,'不用');await process();expect(inputs).toHaveLength(1);expect(inputs[0].id).toBe('a');
  expect(inputs[0].body.input).toMatch(/^不用\n\n\[Platform task reference: quoted_/);
  expect(fetch).not.toHaveBeenCalled();
 });
 it('rejects identical quoted notices from different turns rather than guessing the newest one',async()=>{
  const first=await notice();currentRef.a='turn-a-2';const second=await notice();
  expect(first).toBe(second);
  expect(()=>quotedReplyRoute(first)).toThrow('多条相同通知');
  expect(inputs).toHaveLength(0);
 });
 it('freezes delivered text and its quote identity through a agent rename and delivery retry',async()=>{
  const first=await notice(),route=quotedReplyRoute(first);
  getDb().prepare("UPDATE sessions SET task='renamed' WHERE id='a'").run();
  getDb().prepare("UPDATE platform_ai_outbox SET status='pending' WHERE dedupe_key LIKE 'task:%'").run();
  await process();expect(delivered.at(-1)).toBe(first);expect(quotedReplyRoute(first)).toBe(route);
 });
 it('matches the delivered notice before interpreting a legacy marker inside the Agent body',async()=>{
  const otherNotice=await notice('b'),otherRoute=quotedReplyRoute(otherNotice);
  await notice('a');
  const task=getDb().prepare("SELECT id FROM platform_ai_tasks WHERE session_id='a'").get() as {id:string};
  enqueueNotice(conversation,`task:${task.id}:marker-example`,`原文示例\n【Project / b · AM-${otherRoute}】`,{notification_target:notificationReplyTarget('a','ref:turn-a')});
  await process();
  const route=quotedReplyRoute(delivered.at(-1)!);
  expect(getDb().prepare('SELECT session_id FROM platform_ai_reply_routes WHERE id=?').get(route)).toEqual({session_id:'a'});
 });
 it('returns a short acknowledgement to a quoted reply without invoking the model',async()=>{
  const original=await notice(),received=reply(original,'不用');await process();
  const task=getDb().prepare("SELECT * FROM platform_ai_tasks WHERE session_id='a' AND status='running'").get() as any;
  currentRef.a='quoted_'+received.message_id;finalText='好的。';
  await worker.reconcileQuotedResult(task);await deliverAfterGrace();
  expect(delivered.at(-1)).toBe('**Project | a**\n\n好的。');
  expect(fetch).not.toHaveBeenCalled();
 });
 it('routes two agents by their quoted content, preserves reply text and tracks the follow-up without a model',async()=>{
  const a=await notice('a'),b=await notice('b');expect(quotedReplyRoute(a)).not.toBe(quotedReplyRoute(b));
  const received=reply(a);reply(a);await process();
  expect(inputs).toHaveLength(1);expect(inputs[0]).toMatchObject({id:'a',body:{source:'conversation',client_id:'quoted_'+received.message_id,expected_native_id:'native-a'}});
  expect(inputs[0].body.input).toBe('使用独立环境\n\n[Platform task reference: quoted_'+received.message_id+']');expect(inputs[0].body.input).not.toContain('Agent 的问题');
  const history=textCollector(8000);history.append('user','user',inputs[0].body.input,new Date().toISOString());history.append('assistant','final','follow-up done',new Date().toISOString());expect(history.messages[1].task_reference).toBe('quoted_'+received.message_id);
  expect(response()).toContain('已提交');expect(fetch).not.toHaveBeenCalled();
  expect(getDb().prepare("SELECT source_ref FROM platform_ai_tasks WHERE session_id='a' AND status='running'").get()).toEqual({source_ref:'quoted_'+received.message_id});
  expect((getDb().prepare('SELECT context FROM platform_ai_conversations WHERE id=?').get(conversation) as {context:string}).context).toBe('[]');
 });
 it('uses the account handoff receipt when forwarding a quoted reply after brief compaction',async()=>{
  const quoted=await notice();guardRejection=true;freshEnvironment='account:backup';
  getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config) VALUES(?,'codex','Backup','account',1,?)")
    .run(freshEnvironment,JSON.stringify({username:'backup',port:22,codexCommand:'codex',codexHome:''}));
  const received=reply(quoted,'继续处理');
  await process();
  expect(inputs.map(({body})=>[body.client_id,body.expected_native_id,body.expected_environment_id])).toEqual([
    ['quoted_'+received.message_id,'native-a','native'],['quoted_'+received.message_id,'fresh-a','account:backup'],
  ]);
 });
 it('briefly compacts after an explicitly rejected guard and tracks the reply in the fresh native conversation',async()=>{
  const quoted=await notice();guardRejection=true;
  const received=reply(quoted,'继续处理');await process();
  expect(inputs).toHaveLength(2);expect(newCalls).toBe(1);expect(historyCalls).toBe(1);
  expect(inputs[0].body.expected_native_id).toBe('native-a');
  expect(inputs[1].body).toMatchObject({expected_native_id:'fresh-a',guard_token:'fresh-token',client_id:'quoted_'+received.message_id});
  const brief=parseBriefContext(inputs[1].body.input)!;
  expect(brief.context.turns).toEqual([{input:'旧需求\n\n[Platform task reference: scheduled-old]',conclusion:'旧结论'}]);
  expect(brief.input).toBe('继续处理\n\n[Platform task reference: quoted_'+received.message_id+']');
  const history=textCollector(8000);history.append('user','user',inputs[1].body.input,new Date().toISOString());history.append('assistant','final','done',new Date().toISOString());
  expect(history.messages[1].task_reference).toBe('quoted_'+received.message_id);
  expect(getDb().prepare("SELECT source_ref,cursor FROM platform_ai_tasks WHERE session_id='a' AND status='running'").get()).toEqual({source_ref:'quoted_'+received.message_id,cursor:0});
  expect(response()).toContain('简要压缩');expect(fetch).not.toHaveBeenCalled();
  getDb().prepare("UPDATE platform_ai_messages SET status='queued' WHERE id=?").run(received.message_id);
  await process();expect(inputs).toHaveLength(2);expect(newCalls).toBe(1);
  const task=getDb().prepare("SELECT * FROM platform_ai_tasks WHERE session_id='a' AND status='running'").get() as any;
  currentRef.a='quoted_'+received.message_id;finalText='新的答复。';
  await worker.reconcileQuotedResult(task);await deliverAfterGrace();
  const next=delivered.at(-1)!;expect(next).toContain('新的答复。');
  finalText=null;reply(next,'再继续','next-reply');await process();
  expect(inputs).toHaveLength(3);expect(inputs[2].body.expected_native_id).toBe('fresh-a');
 });
 it.each(['compact','new','brief'])('applies the configured %s rule to a quoted reply',async action=>{
  const compact=vi.spyOn(sendGuard,'observeSendGuardCompaction').mockImplementation(async (_session,_user,_time,_signal,dispatch)=>{
    await dispatch?.();
    return {id:'compact',status:'completed',started_at:null,completed_at:null,duration_ms:1};
  });
  const quoted=await notice();guardRejection=true;requiredAction=action;
  const received=reply(quoted);await process();
  expect(inputs).toHaveLength(2);
  expect(newCalls).toBe(action==='compact'?0:1);
  expect(historyCalls).toBe(action==='brief'?1:0);
  expect(compact).toHaveBeenCalledTimes(action==='compact'?1:0);
  expect(inputs[1].body).toMatchObject({client_id:'quoted_'+received.message_id,expected_native_id:action==='compact'?'native-a':'fresh-a'});
  expect(response()).toContain('已提交');
 });
 it('queues an explicit transient rejection and reuses the same quoted input identity',async()=>{
  const quoted=await notice();inputStatus=409;inputSubmission='rejected';
  const received=reply(quoted);await process();
  expect(getDb().prepare('SELECT status FROM platform_ai_messages WHERE id=?').get(received.message_id)).toEqual({status:'queued'});
  expect(response()).toBe('');
  getDb().prepare('UPDATE platform_ai_messages SET available_at=0 WHERE id=?').run(received.message_id);
  inputStatus=202;
  await process();
  expect(inputs.map(input=>input.body.client_id)).toEqual(Array(2).fill('quoted_'+received.message_id));
  expect(response()).toContain('已提交');
 });
 it('does not treat an unrelated 409 as a send guard',async()=>{
  const quoted=await notice();inputStatus=409;reply(quoted);await process();
  expect(inputs).toHaveLength(1);expect(newCalls).toBe(0);expect(historyCalls).toBe(0);expect(response()).toContain('未投递');
 });
 it('notifies the user if the old conversation release could not be confirmed',async()=>{
  const quoted=await notice();guardRejection=true;freshWarning='旧会话资源回收未确认';const received=reply(quoted);await process();await process();
  expect(inputs).toHaveLength(2);
  expect(getDb().prepare('SELECT content FROM platform_ai_outbox WHERE dedupe_key=?').get('reply:'+received.message_id)).toMatchObject({content:expect.stringContaining(freshWarning)});
 });
 it('keeps a quoted image in the new request after automatic brief compaction',async()=>{
  const quoted=await notice();guardRejection=true;const received=reply(quoted,'参考图片');
  getDb().prepare("INSERT INTO platform_ai_attachments(id,message_id,status,mime,bytes,data) VALUES('image',?,'ready','image/png',8,?)").run(received.message_id,Buffer.from([137,80,78,71,13,10,26,10]));
  await process();expect(inputs).toHaveLength(2);
  const current=parseBriefContext(inputs[1].body.input)!.input;
  expect(current).toContain('参考图片');expect(current).toContain('/fixture/paste.png');
  expect(current.endsWith(`[Platform task reference: quoted_${received.message_id}]`)).toBe(true);
 });
 it('does not replace a conversation when the guard says a fresh one is unavailable',async()=>{
  const quoted=await notice();guardRejection=true;canNew=false;reply(quoted);await process();
  expect(inputs).toHaveLength(1);expect(historyCalls).toBe(0);expect(newCalls).toBe(0);expect(response()).toContain('尚不能新开');
 });
 it.each(['missing-history','different-native','changed-turn','revoked-binding','new-interaction'])('does not replace a conversation after %s',async kind=>{
  const quoted=await notice();guardRejection=true;
  if(kind==='missing-history')historyAvailable=false;
  if(kind==='different-native')historyNative='another-native';
  if(kind==='changed-turn')beforeHistory=()=>{currentRef.a='another-turn';};
  if(kind==='revoked-binding')beforeHistory=()=>{getDb().prepare("DELETE FROM platform_ai_bindings WHERE external_user_id='wx-owner'").run();};
  if(kind==='new-interaction')beforeHistory=()=>{promptType='confirmation';};
  reply(quoted);await process();
  expect(inputs).toHaveLength(1);expect(newCalls).toBe(0);expect(response()).toContain('未投递');
 });
 it.each([409,503])('does not send the reply when fresh conversation creation returns %s',async status=>{
  const quoted=await notice();guardRejection=true;newStatus=status;const received=reply(quoted);await process();
  expect(inputs).toHaveLength(1);expect(newCalls).toBe(1);expect(response()).toContain('未投递');
  getDb().prepare("UPDATE platform_ai_messages SET status='queued' WHERE id=?").run(received.message_id);await process();
  expect(inputs).toHaveLength(1);expect(newCalls).toBe(1);
 });
 it('does not send when the fresh conversation changes before its check',async()=>{
  const quoted=await notice();guardRejection=true;checkNative='another-native';reply(quoted);await process();
  expect(inputs).toHaveLength(1);expect(newCalls).toBe(1);expect(response()).toContain('未投递');
 });
 it('does not repeatedly replace a fresh conversation that also triggers protection',async()=>{
  const quoted=await notice();guardRejection=true;freshNeedsConfirmation=true;reply(quoted);await process();
  expect(inputs).toHaveLength(1);expect(newCalls).toBe(1);expect(response()).toContain('未投递');
 });
 it.each(['native','binding'])('does not send if %s changes during the fresh send check',async kind=>{
  const quoted=await notice();guardRejection=true;
  beforeFreshCheck=()=>{if(kind==='native')getDb().prepare("UPDATE sessions SET codex_session_id='other' WHERE id='a'").run();else getDb().prepare("DELETE FROM platform_ai_bindings WHERE external_user_id='wx-owner'").run();};
  reply(quoted);await process();expect(inputs).toHaveLength(1);expect(newCalls).toBe(1);expect(response()).toContain('未投递');
 });
 it('does not replay an uncertain submission after automatic brief compaction',async()=>{
  const quoted=await notice();guardRejection=true;freshInputStatus=503;const received=reply(quoted);await process();
  expect(inputs).toHaveLength(2);expect(response()).toContain('投递结果待核对');
  expect(getDb().prepare("SELECT status,source_ref FROM platform_ai_tasks WHERE session_id='a' AND status='uncertain'").get()).toEqual({status:'uncertain',source_ref:'quoted_'+received.message_id});
  getDb().prepare("UPDATE platform_ai_messages SET status='queued' WHERE id=?").run(received.message_id);await process();
  expect(inputs).toHaveLength(2);expect(newCalls).toBe(1);
 });
 it.each(['accepted','newer-turn','revoked-binding'])('recovers a confirmed fresh-thread rejection when the next attempt is %s',async outcome=>{
  const quoted=await notice();guardRejection=true;freshInputStatus=503;inputSubmission='rejected';
  const received=reply(quoted,'保留原回复','fresh-retry');await process();
  const db=getDb();
  expect(inputs).toHaveLength(2);
  expect(db.prepare('SELECT status FROM platform_ai_messages WHERE id=?').get(received.message_id)).toEqual({status:'queued'});
  expect(response()).toBe('');
  db.prepare('UPDATE platform_ai_messages SET available_at=0 WHERE id=?').run(received.message_id);
  if(outcome==='newer-turn')currentRef.a='unrelated-turn';
  if(outcome==='revoked-binding')db.prepare("DELETE FROM platform_ai_bindings WHERE external_user_id='wx-owner'").run();
  await worker.stop();worker=new PlatformAiWorker(app);
  freshInputStatus=202;await process();
  expect(newCalls).toBe(1);
  const reference='quoted_'+received.message_id;
  if(outcome!=='accepted'){
    expect(inputs).toHaveLength(2);expect(response()).toContain('未投递');return;
  }
  expect(inputs).toHaveLength(3);
  expect(inputs[2]).toEqual(inputs[1]);
  expect(response()).toContain('已提交');
  const task=db.prepare("SELECT * FROM platform_ai_tasks WHERE source_ref=?").get(reference) as any;
  expect(task).toMatchObject({session_id:'a',conversation_id:conversation});
  db.prepare("UPDATE platform_ai_messages SET status='queued' WHERE id=?").run(received.message_id);
  await process();expect(inputs).toHaveLength(3);
  currentRef.a=reference;finalText='原引用恢复后的最终结果。';
  await worker.reconcileQuotedResult(task);await deliverAfterGrace();
  expect(delivered.filter(item=>item.includes(finalText!))).toHaveLength(1);
  expect(delivered).toHaveLength(2);
 });
 it('notifies the Agent follow-up and lets the next quoted notification reach the same agent',async()=>{
  const original=await notice(),received=reply(original);await process();
  const task=getDb().prepare("SELECT * FROM platform_ai_tasks WHERE session_id='a' AND status='running'").get() as any;
  currentRef.a='quoted_'+received.message_id;finalText='处理完成，已使用独立环境。';
  vi.mocked(fetch).mockImplementation(async()=>new Response(JSON.stringify({choices:[{message:{content:JSON.stringify({status:'reported_complete',summary:'处理完成',evidence:'处理完成'})}}]}),{status:200}));
  await worker.reconcileQuotedResult(task);expect(getDb().prepare('SELECT status FROM platform_ai_tasks WHERE id=?').get(task.id)).toEqual({status:'reported_complete'});
  await deliverAfterGrace();const next=delivered.at(-1)!;expect(next).toContain(finalText);expect(quotedReplyRoute(next)).not.toBe(quotedReplyRoute(original));
  finalText=null;reply(next,'再补充测试','second-reply');await process();expect(inputs).toHaveLength(2);expect(inputs[1].id).toBe('a');expect(inputs[1].body.input).toMatch(/^再补充测试/);
 });
 it.each(['native','environment','turn','expired','cancelled','permission','choice','other-user','other-chat','revoked-binding','unknown-token'])('fails closed for %s without dispatch or model fallback',async kind=>{
  let quoted=await notice();
  if(kind==='native')getDb().prepare("UPDATE sessions SET codex_session_id='new' WHERE id='a'").run();
  if(kind==='environment')getDb().prepare("UPDATE sessions SET agent_environment_id='new-account' WHERE id='a'").run();
  if(kind==='turn')currentRef.a='another-turn';
  if(kind==='expired'){getDb().prepare('UPDATE platform_ai_reply_routes SET expires_at=0').run();expect(()=>reply(quoted)).toThrow('没有可识别');expect(inputs).toHaveLength(0);return;}
  if(kind==='cancelled')getDb().prepare("UPDATE platform_ai_tasks SET status='cancelled'").run();
  if(kind==='permission')getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='a'").run(other);
  if(kind==='choice')promptType='confirmation';
  if(kind==='unknown-token')quoted='【来源 · AM-222222222222】';
  reply(quoted,'yes','reply',kind==='other-user'?'wx-other':'wx-owner',kind==='other-chat'?'other-group':kind==='other-user'?'wx-other':'wx-owner');
  if(kind==='revoked-binding')getDb().prepare("DELETE FROM platform_ai_bindings WHERE external_user_id='wx-owner'").run();
  await process();expect(inputs).toHaveLength(0);expect(response()).toContain('未投递');expect(fetch).not.toHaveBeenCalled();
 });
 it.each(['binding','task'])('rechecks %s authorization after asynchronous reads before writing',async kind=>{
  const quoted=await notice();reply(quoted);
  beforeDisplay=()=>{if(kind==='binding')getDb().prepare("DELETE FROM platform_ai_bindings WHERE external_user_id='wx-owner'").run();else getDb().prepare("UPDATE platform_ai_tasks SET status='cancelled'").run();};
  await process();expect(inputs).toHaveLength(0);expect(response()).toContain('未投递');expect(fetch).not.toHaveBeenCalled();
 });
 it('keeps direct replies independent of queued and processing model messages',async()=>{
  const quoted=await notice();
  const ordinary=receiveMessage({userId:user,channelId:channel.id,externalUserId:'wx-owner',chatId:'wx-owner',messageId:'slow',content:'slow model'});
  expect(claimMessage(Date.now(),60000)?.id).toBe(ordinary.message_id);
  const direct=reply(quoted);
  expect(claimMessage(Date.now(),60000)).toBeUndefined();
  await process();expect(inputs).toHaveLength(1);expect(getDb().prepare('SELECT status FROM platform_ai_messages WHERE id=?').get(direct.message_id)).toEqual({status:'done'});expect(fetch).not.toHaveBeenCalled();
 });
 it('does not resend an ambiguous write after recovery',async()=>{
  const quoted=await notice();inputStatus=503;const direct=reply(quoted);await process();
  expect(response()).toContain('投递结果待核对');expect(inputs).toHaveLength(1);
  getDb().prepare("UPDATE platform_ai_messages SET status='queued' WHERE id=?").run(direct.message_id);
  await process();expect(inputs).toHaveLength(1);expect(fetch).not.toHaveBeenCalled();
 });
 it('recovers the confirmed receipt even if the task was already advanced before the reply was persisted',async()=>{
  const quoted=await notice(),direct=reply(quoted);await process();const ack=response();
  getDb().prepare("DELETE FROM platform_ai_messages WHERE role='assistant'").run();
  getDb().prepare("UPDATE platform_ai_messages SET status='queued' WHERE id=?").run(direct.message_id);
  currentRef.a='quoted_'+direct.message_id;
  await process();expect(inputs).toHaveLength(1);expect(response()).toBe(ack);
 });
 it('does not claim a write was rejected when persisting the confirmed receipt fails',async()=>{
  const quoted=await notice();reply(quoted);
  const db=getDb(),prepare=db.prepare.bind(db);let fail=true;
  const spy=vi.spyOn(db,'prepare').mockImplementation(((sql:string)=>{
   if(fail&&sql.startsWith("UPDATE platform_ai_operations SET status='done',result=?")){fail=false;throw Error('temporary journal failure');}
   return prepare(sql);
  }) as typeof db.prepare);
  try{await process();expect(inputs).toHaveLength(1);expect(response()).toContain('投递结果待核对');expect(response()).not.toContain('未投递');}finally{spy.mockRestore();}
 });
 it('does not replay an operation interrupted after its write fence was persisted',async()=>{
  const quoted=await notice(),direct=reply(quoted);
  getDb().prepare("INSERT INTO platform_ai_operations(id,message_id,tool_name,arguments,status) VALUES(?,?,'quoted_reply','{}','started')").run('quoted_'+direct.message_id,direct.message_id);
  await process();expect(inputs).toHaveLength(0);expect(response()).toContain('上次投递结果待核对');
 });
 it('preserves quote identity across delivery retry and worker restart',async()=>{
  const quoted=await notice(),route=quotedReplyRoute(quoted);
  getDb().prepare("UPDATE platform_ai_outbox SET status='pending' WHERE dedupe_key LIKE 'task:%'").run();
  await worker.stop();worker=new PlatformAiWorker(app);await process();expect(quotedReplyRoute(delivered.at(-1)!)).toBe(route);
  reply(quoted);await process();expect(inputs).toHaveLength(1);
 });
 it('rejects a revoked project notification rule and otherwise forwards only raw reply text',async()=>{
  const rule=saveProjectNotification(user,{project_id:'p',recipient_id:'binding:wx-owner',enabled:true,on_complete:true,on_input:true});
  const key=`project-notice:${rule.id}:a:input:${rule.since_ms}:fixture`;
  const outbox='project-notice';getDb().prepare('INSERT INTO platform_ai_outbox(id,conversation_id,dedupe_key,content) VALUES(?,?,?,?)').run(outbox,rule.conversation_id,key,'question');
  const quoted=prepareReplyNotification({noticeId:outbox,noticeKey:key,target:notificationReplyTarget('a','ref:turn-a')!,userId:user,channelId:channel.id,externalUserId:'wx-owner',chatId:'wx-owner',content:'question'});
  getDb().prepare("UPDATE platform_ai_outbox SET status='sent'").run();reply(quoted);await process();expect(inputs[0].body.input).toMatch(/^使用独立环境\n\n\[Platform task reference: quoted_/);
  getDb().prepare('UPDATE platform_ai_project_notifications SET enabled=0 WHERE id=?').run(rule.id);reply(quoted,'again','reply-2');await process();expect(inputs).toHaveLength(1);expect(response()).toContain('未投递');
 });
 it('does not guess missing, ambiguous or malformed notification prefixes',()=>{
  expect(()=>quotedReplyRoute('x'.repeat(24001))).toThrow('过长');
  expect(()=>quotedReplyRoute('ordinary quote')).toThrow('没有可识别');expect(()=>quotedReplyRoute('【来源 · AM-222222222222】\n【来源 · AM-333333333333】')).toThrow('多个');expect(()=>quotedReplyRoute('AM-222222222222suffix')).toThrow();
 });
 it('uses stable task references or timestamped public user records without fabricating unknown turn identities',()=>{
  const m={role:'user' as const,phase:'user' as const,text:'hello',timestamp:'2026-11-17T00:00:00Z'};
  expect(replyTurnKey(m)).toBe(replyTurnKey({...m}));expect(replyTurnKey({...m,text:'other'})).not.toBe(replyTurnKey(m));expect(replyTurnKey({...m,timestamp:null})).toBeNull();
 });
});

describe('agent chat permissions',()=>{
 async function configure(receive=true,reply=true,id='a'){
  const {setNoticeSelection}=await import('../src/services/platform-ai/project-notifications.js');
  setNoticeSelection(user,{scope:'agents',project_id:'p',session_ids:[id],mode:'off',
    chats:receive?[{conversation_id:conversation,receive,reply,send:false}]:[]});
 }
 function inbound(messageId='one'){
   return acceptChannelMessage(channel,{externalUserId:'wx-owner',chatId:'wx-owner',messageId,content:'检查发布状态',replyContext:{bot_message_id:messageId}});
 }
 it('routes one inbound and one matching final without coordinator or fan-out',async()=>{
   await configure();
   const received=inbound();
   expect(inbound().duplicate).toBe(true);
   await process();
   expect(inputs).toHaveLength(1);
   expect(inputs[0]).toMatchObject({id:'a',body:{client_id:'quoted_'+received.message_id}});
   const task=getDb().prepare("SELECT * FROM platform_ai_tasks WHERE session_id='a'").get() as any;
   finalText='无关轮次';
   await worker.reconcileQuotedResult(task);await process();
   expect(delivered).toEqual([]);
   currentRef.a=task.source_ref;finalText='已发布';
   await worker.reconcileQuotedResult(task);await worker.reconcileQuotedResult(task);await deliverAfterGrace();
   expect(delivered).toEqual(['已发布']);
   expect(channelSession.readOrQueueChannelReport).not.toHaveBeenCalled();
 });
 it('keeps successive chat requests in order while an earlier final is pending',async()=>{
   await configure();inbound();await process();inbound('two');await process();
   expect(inputs).toHaveLength(1);
   const task=getDb().prepare("SELECT * FROM platform_ai_tasks WHERE session_id='a'").get() as any;
   currentRef.a=task.source_ref;finalText='第一条';await worker.reconcileQuotedResult(task);
   await deliverAfterGrace();expect(delivered).toEqual(['第一条']);
   expect(inputs).toHaveLength(2);
   expect(inputs[0].body.client_id).not.toBe(inputs[1].body.client_id);
 });
 it('serializes parallel inbound chats sharing one receiver',async()=>{
   const {setNoticeSelection}=await import('../src/services/platform-ai/project-notifications.js');
   const {findOrCreateConversation}=await import('../src/services/platform-ai/store.js');
   const group=findOrCreateConversation({userId:user,channelId:channel.id,externalUserId:'wx-owner',chatId:'group'},'Team');
   setNoticeSelection(user,{scope:'agents',project_id:'p',session_ids:['a'],mode:'inherit',
     chats:[conversation,group.id].map(conversation_id=>({conversation_id,receive:true,reply:true,send:false}))});
   inbound();
   acceptChannelMessage(channel,{externalUserId:'wx-owner',chatId:'group',messageId:'group',content:'查看进度'});
   await process();expect(inputs).toHaveLength(1);
   const task=getDb().prepare("SELECT * FROM platform_ai_tasks WHERE session_id='a'").get() as any;
   currentRef.a=task.source_ref;finalText='私聊结果';
   await worker.reconcileQuotedResult(task);await deliverAfterGrace();
   expect(inputs).toHaveLength(2);
   expect(getDb().prepare("SELECT conversation_id FROM platform_ai_outbox WHERE content='私聊结果'").all())
     .toEqual([{conversation_id:conversation}]);
 });
 it('does not reply with receive-only access and prevents stealing another receiver',async()=>{
   await configure(true,false);
   await expect(configure(true,true,'b')).rejects.toMatchObject({statusCode:409});
   inbound();await process();await process();
   expect(inputs.map(i=>i.id)).toEqual(['a']);
   expect(delivered).toEqual([]);
   expect(getDb().prepare('SELECT id FROM platform_ai_tasks').all()).toEqual([]);
 });
 it('does not redirect a queued request after revoke and reassignment',async()=>{
   await configure();inbound();await configure(false);await configure(true,true,'b');await process();
   expect(inputs).toEqual([]);expect(delivered).toEqual([]);
 });
 it('rechecks authorization between reading state and submitting',async()=>{
   await configure();inbound();
   beforeDisplay=()=>{getDb().prepare('DELETE FROM platform_ai_agent_chats').run();};
   await process();expect(inputs).toEqual([]);expect(delivered).toEqual([]);
 });
 it('does not deliver a queued final after the grant is replaced',async()=>{
   await configure();inbound();await process();
   const task=getDb().prepare("SELECT * FROM platform_ai_tasks WHERE session_id='a'").get() as any;
   currentRef.a=task.source_ref;finalText='已发布';await worker.reconcileQuotedResult(task);
   await configure(false);await configure();await deliverAfterGrace();
   expect(delivered).toEqual([]);
 });
});
