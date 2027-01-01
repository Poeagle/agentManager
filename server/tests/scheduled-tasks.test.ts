import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import * as programExecution from '../src/services/program-execution.js';
import { startProgramCard } from '../src/services/program-results.js';
import type { ScheduledTaskRow } from '../src/services/scheduled-task-runner.js';
import {AgentSubmissionError} from '../src/services/agents/submission.js';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const manager = vi.hoisted(() => ({
  createSession: vi.fn(),
  spawnSession: vi.fn(),
  getSession: vi.fn(),
  isSessionRecordDeleting: vi.fn(() => false),
  isSessionActive: vi.fn(() => true),
  recoverSessionOnAttach: vi.fn(),
  resumeSessionById: vi.fn(),
  newSessionConversation: vi.fn(),
}));
const quota = vi.hoisted(() => ({
  readCodexWeeklyQuota: vi.fn(),
}));

const catalog = vi.hoisted(() => vi.fn());
const readHistory = vi.hoisted(() => vi.fn());
vi.mock('../src/services/conversation-reader.js', async original => ({...(await original<typeof import('../src/services/conversation-reader.js')>()),readConversation:readHistory}));
vi.mock('../src/services/agents/codex/controls.js', async (original) => ({ ...(await original<typeof import('../src/services/agents/codex/controls.js')>()), readEngineModelsForEnvironment: catalog }));
vi.mock('../src/services/session-manager.js', () => manager);
vi.mock('../src/services/agents/codex/quota.js', () => quota);
vi.mock('../src/services/conversation-input-links.js', async original => ({...(await original<typeof import('../src/services/conversation-input-links.js')>()),rememberConversationInput:vi.fn(async()=>true)}));

import { authHook, createSession as createAuthSession, createUser, setProjectToolAccess } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { scheduledTaskRoutes } from '../src/routes/scheduled-tasks.js';
import { channelRequestId } from '../src/services/agent-docs.js';
import { reconcileChannelSession } from '../src/services/platform-ai/channel-session.js';
import { scheduleBusy, startScheduledTaskScheduler, stopScheduledTaskScheduler, tickScheduledTasks } from '../src/services/scheduled-task-runner.js';
import {getAgent} from '../src/services/agents/index.js';
import {sessionPlatformTools} from '../src/services/agents/session.js';
import {AgentAccountHandoffError,AgentQueueOccupiedError,AgentQuotaExhaustedError} from '../src/services/agents/submission.js';
import { createTestDatabase } from './helpers/database.js';
import {saveEngineHistory} from '../src/services/engine-transfer.js';
import {parseBriefContext} from '../src/shared/conversation-brief.js';
import {rememberInputSource} from '../src/services/conversation-input-links.js';

describe('scheduled task API', () => {
  let app: FastifyInstance;
  let cleanup: () => void;
  let ownerId: string;
  let otherId: string;
  let cookie: string;


  const dispatch = vi.fn(async (_id:string,_input:string)=>true);
  function managedTarget(id:string,agent='codex') {
    const adapter=getAgent(agent);
    getDb().prepare("UPDATE sessions SET mode='session',cli_type=? WHERE id=?").run(agent,id);
    getDb().prepare('UPDATE sessions SET native_session_id=? WHERE id=?').run('native-'+id,id);
    manager.getSession.mockImplementation(key=>getDb().prepare('SELECT * FROM sessions WHERE id=?').get(key));
    vi.spyOn(adapter.input,'submit').mockImplementation(async(context,input)=>dispatch(context.session.id!,input));
    if(adapter.input.hasQueuedFollowUp)vi.spyOn(adapter.input,'hasQueuedFollowUp').mockResolvedValue(false);
    return vi.spyOn(adapter.runtime,'read').mockResolvedValue({state:'idle'} as any);
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    manager.spawnSession.mockReset();
    manager.newSessionConversation.mockReset();
    readHistory.mockReset().mockResolvedValue({available:true,messages:[],has_more:false,reset:false,generation:'fixture'});
    manager.isSessionActive.mockReturnValue(true);
    dispatch.mockReset().mockResolvedValue(true);
    quota.readCodexWeeklyQuota.mockResolvedValue({
      usedPercent: 35, remainingPercent: 65, windowDurationMins: 10_080,
      resetsAt: 1_787_196_804, planType: 'pro', checkedAt: '2026-08-13T08:00:00.000Z',
    });
    const database = createTestDatabase();
    cleanup = database.cleanup;
    (await import('node:fs')).mkdirSync(database.dir + '/project');
    const owner = createUser({ username: 'schedule-owner', password: 'password1' });
    const other = createUser({ username: 'schedule-other', password: 'password2' });
    const admin = createUser({ username: 'schedule-admin', password: 'password3', role: 'admin' });
    ownerId = owner.id;
    otherId = other.id;
    cookie = `agentmanager_session=${createAuthSession(owner.id)}`;
    getDb().prepare('INSERT INTO projects (id, name, path, owner_id) VALUES (?, ?, ?, ?)')
      .run('project-1', 'Project', database.dir + '/project', admin.id);
    setProjectToolAccess({
      projectId: 'project-1', userId: owner.id, canSession: true,
      canTerminal: true, sessionClients: ['claude', 'codex'], grantedBy: admin.id,
    });
    setProjectToolAccess({
      projectId: 'project-1', userId: other.id, canSession: true,
      canTerminal: true, sessionClients: ['claude', 'codex'], grantedBy: admin.id,
    });
    app = Fastify({ logger: false });
    app.addHook('onRequest', authHook);
    await app.register(scheduledTaskRoutes, { prefix: '/api' });
  });

  afterEach(async () => {
    await app.close();
    cleanup();
    vi.restoreAllMocks();
  });

  it('checks a full program draft without running, persisting or exposing other targets', async () => {
    const base = await program({source:"print('ok')"});
    const draft = {name:'Draft',project_id:'project-1',target_type:'existing',target_session_id:'monitor',
      schedule_kind:'once',schedule_value:'2099-02-03T08:15',timezone:'Asia/Taipei',
      program:{runtime:'python',source:"raise Exception('must not run')",platform_api:'read'}};
    const check = (body:object,identity=cookie) => app.inject({method:'POST',url:'/api/scheduled-tasks/check',headers:{cookie:identity},payload:body});
    const valid = await check(draft);
    expect(valid.json()).toMatchObject({ok:true,times:['2099-02-03T00:15:00.000Z']});
    expect((await check(draft,'agentmanager_session='+createAuthSession(otherId))).statusCode).toBe(400);
    expect((await check({...draft,program:{runtime:'python',script:'absent.py'}})).statusCode).toBe(400);
    expect((await check({...draft,program:{runtime:'workflow',steps:[{name:'bad',runtime:'ai',depends_on:[1],prompt:'bad'}]}})).statusCode).toBe(400);
    expect((await check({...draft,program:{...draft.program,interpreter:'absent'}})).statusCode).toBe(400);
    expect((await check({...draft,missed_policy:'bad'})).statusCode).toBe(400);
    expect(getDb().prepare('SELECT id,successful_runs FROM scheduled_tasks').all()).toEqual([{id:base.id,successful_runs:0}]);
    expect(getDb().prepare('SELECT id FROM scheduled_task_runs').all()).toEqual([]);
  });

  it.each(['skip','latest'])('consumes a one-shot schedule once under missed policy %s', async policy => {
    const task = await program({source:"print('ok')"});
    const changed = await app.inject({method:'PATCH',url:task.base,headers:{cookie},payload:{
      schedule_kind:'once',schedule_value:'2099-02-03T08:15',timezone:'Asia/Taipei',enabled:true,missed_policy:policy}});
    expect(changed.json().task).toMatchObject({next_run_at:'2099-02-03T00:15:00.000Z',missed_policy:policy});
    const late = Date.parse('2099-02-03T00:17Z');
    await tickScheduledTasks(late);
    await vi.waitFor(()=>expect(scheduleBusy(task.id)).toBe(false));
    await tickScheduledTasks(late+60000);
    expect((await task.request('/runs?view=full')).json().runs).toMatchObject([{status:policy==='skip'?'skipped':'success'}]);
    expect(getDb().prepare('SELECT enabled,next_run_at FROM scheduled_tasks WHERE id=?').get(task.id)).toEqual({enabled:0,next_run_at:null});
  });

  it.each(['active','archived','retargeted'])('explains a failed scheduled handoff only for the exact owner, binding and turn (%s)',async state=>{
    const task=await program({source:"print('ok')"},'codex');
    const db=getDb();
    const {ConversationRetryManager}=await import('../src/services/conversation-retry.js');
    new ConversationRetryManager(db,{allowed:()=>false}).close();
    db.prepare("UPDATE scheduled_tasks SET program=NULL,prompt='review' WHERE id=?").run(task.id);
    db.prepare("INSERT INTO scheduled_task_runs(id,task_id,trigger,scheduled_for,status,session_id,execution) VALUES('run',?,'manual','now','queued','monitor',?)")
      .run(task.id,JSON.stringify({state:'failed',native_id:'thread',turn_id:'failed'}));
    if(state==='retargeted'){
      rememberInputSource('monitor','client',{kind:'scheduled',label:'review'},'run');
      const {ScheduledOutcomes}=await import('../src/services/scheduled-outcomes.js');
      new ScheduledOutcomes().observe('monitor','thread',[
        {role:'user',client_id:'client',id:'i',turn_id:'failed',text:'review',timestamp:null,input_source:{kind:'scheduled',label:'review'}},
        {role:'assistant',phase:'error',id:'f',turn_id:'failed',text:'limit',timestamp:null},
      ],true);
      db.prepare("UPDATE scheduled_tasks SET target_session_id=NULL WHERE id=?").run(task.id);
    }
    if(state!=='active')db.prepare("UPDATE scheduled_task_runs SET session_id=NULL WHERE id='run'").run();
    const store=db.prepare("INSERT OR REPLACE INTO conversation_retries(session_id,native_id,root_turn_id,data) VALUES('monitor',?,?,?)");
    const data=JSON.stringify({action:'quota_handoff',status:'cancelled',stop_reason:'quota_model_unavailable',user_id:ownerId,private:'DO_NOT_EXPOSE'});
    store.run('other','failed',data);
    store.run('thread','other',data);
    store.run('thread','failed',JSON.stringify({...JSON.parse(data),user_id:otherId}));
    expect((await task.request('/runs')).json().runs[0].error).toBeUndefined();
    store.run('thread','failed',data);
    for(const path of ['/runs','/runs?run_id=run']){
      const result=await task.request(path);
      expect(result.json().runs[0]).toMatchObject({status:'queued',execution:{state:'failed'},error:expect.stringMatching(/额度.*备用.*原模型/)});
      expect(result.body).not.toContain('DO_NOT_EXPOSE');
      expect(result.body).not.toContain('failure_session_id');
      expect((await task.request(path,'GET',undefined,'agentmanager_session='+createAuthSession(otherId))).statusCode).toBe(404);
    }
    db.prepare("UPDATE scheduled_task_runs SET execution=json_set(execution,'$.state','completed') WHERE id='run'").run();
    expect((await task.request('/runs')).json().runs[0].error).toBeUndefined();
  });

  it.each(['claude','codex'])('keeps the final turn separate from queue acceptance on %s',async agent=>{
    const task = await program({source:"print('ok')"},agent);
    getDb().prepare("UPDATE scheduled_tasks SET program=NULL,prompt='review' WHERE id=?").run(task.id);
    getDb().prepare("INSERT INTO scheduled_task_runs(id,task_id,trigger,scheduled_for,status,session_id) VALUES('run',?,'manual','now','queued','monitor')").run(task.id);
    rememberInputSource('monitor','expected',{kind:'scheduled',label:'review'},'run');
    const {ScheduledOutcomes} = await import('../src/services/scheduled-outcomes.js');
    const observer = new ScheduledOutcomes();
    const input = {role:'user' as const,client_id:'expected',id:'i',turn_id:'t',text:'review',timestamp:null,input_source:{kind:'scheduled' as const,label:'review'}};
    const final = {role:'assistant' as const,id:'f',turn_id:'t',text:'done',timestamp:null,phase:'final' as const};
    const read = async ()=>(await task.request('/runs?view=full')).json().runs[0];
    observer.observe('monitor','thread',[input,{...final,turn_id:'unrelated'}],true);
    expect(await read()).toMatchObject({status:'queued',execution:{state:'running'}});
    observer.observe('monitor','thread',[{...final,phase:'error'}],true);
    expect(await read()).toMatchObject({status:'queued',execution:{state:'failed'}});
    const {prepareScheduledInputContinuation} = await import('../src/services/conversation-input-links.js');
    const rollback = prepareScheduledInputContinuation('monitor',['expected'],'retry')!();
    observer.observe('monitor','thread',[final],true);
    expect(await read()).toMatchObject({execution:{state:'retrying',client_id:'retry'}});
    rollback!();
    expect(await read()).toMatchObject({execution:{state:'failed',client_id:'expected'}});
    observer.observe('monitor','thread',[final],true);
    observer.observe('monitor','thread',[input,{...final,id:'stale',phase:'error'}],true);
    expect(await read()).toMatchObject({status:'queued',execution:{state:'completed',message_id:'f',turn_id:'t',input_id:'i'}});
    const list = await app.inject({url:'/api/scheduled-tasks',headers:{cookie}});
    expect(list.json().tasks[0].latest_run).toMatchObject({id:'run',status:'queued',state:'completed'});
  });

  it.each(['claude','codex'])('keeps a routine %s run local when both analysis and channel delivery are disabled', async agent => {
    const db=getDb();
    const task=await program({analyze:'never',source:`print('{"trigger_agent":true,"notify":true,"summary":"routine report"}')`},agent);
    manager.getSession.mockImplementation(id=>db.prepare('SELECT * FROM sessions WHERE id=?').get(id));
    db.prepare("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES ('demo','通知','webhook',1)").run();
    db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('binding','demo','external',?)").run(ownerId);
    db.prepare("INSERT INTO platform_ai_conversations(id,user_id,channel_id,external_chat_id,external_user_id,title) VALUES('chat',?,'demo','one','external','日报')").run(ownerId);
    const {saveProjectNotification}=await import('../src/services/platform-ai/project-notifications.js');
    saveProjectNotification(ownerId,{project_id:'project-1',recipient_id:'chat:chat',enabled:true,on_complete:true,on_input:true});
    const notification={site:'never',channel:'never',content:'result'};
    const updated = await task.request('', 'PATCH', {notification});
    expect(updated.json().task).toMatchObject({notification,program:{analyze:'never'}});
    const submit=vi.spyOn(getAgent(agent).input,'submit').mockResolvedValue(true);
    const receipt=await task.run();
    expect(receipt.status).toBe('success');
    expect((await task.request('/runs?view=full')).json().runs[0]).toMatchObject({notice_reason:'渠道通知已关闭',deliveries:[]});
    expect(await task.feed()).toMatchObject([{id:receipt.id,result:{summary:'routine report'}}]);
    expect(db.prepare('SELECT id FROM platform_ai_outbox').all()).toEqual([]);
    expect(db.prepare("SELECT id FROM platform_ai_messages WHERE role='user'").all()).toEqual([]);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each(['signal','always','alerts','smart','custom'] as const)('applies independent %s notices to real program output and retries only delivery',async channel=>{
    const db=getDb();
    const {base,run,request}=await program({source:"print('{\"notify\":true,\"summary\":\"private report\"}')"});
    manager.getSession.mockImplementation(id=>db.prepare('SELECT * FROM sessions WHERE id=?').get(id));
    db.prepare("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES ('demo','通知','webhook',1)").run();
    db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('binding','demo','external',?)").run(ownerId);
    db.prepare("INSERT INTO platform_ai_conversations(id,user_id,channel_id,external_chat_id,external_user_id,title) VALUES('chat',?,'demo','one','external','日报')").run(ownerId);
    const {saveProjectNotification}=await import('../src/services/platform-ai/project-notifications.js');
    const rule=saveProjectNotification(ownerId,{project_id:'project-1',recipient_id:'chat:chat',enabled:true,on_complete:true,on_input:true});
    const notification={site:'never',channel,content:'status',...(channel==='custom'?{condition:'执行失败'}:{})};
    const patch=(value:object)=>app.inject({method:'PATCH',url:base,headers:{cookie},payload:{notification:value}});
    expect((await patch({...notification,recipient_ids:['chat:foreign']})).statusCode).toBe(400);
    const saved=await patch(notification);
    expect(saved.json(),saved.body).toMatchObject({task:{notification}});
    const receipt=await run();
    const details=async()=>(await request('/runs?view=full')).json().runs[0];
    const result=await details();
    expect(receipt.status,JSON.stringify(result)).toBe('success');
    expect(db.prepare("SELECT 1 FROM notifications WHERE session_id='monitor'").all()).toHaveLength(0);
    if(channel==='alerts'){
      expect(result).toMatchObject({notice_reason:'未满足通知条件',deliveries:[]});
      return;
    }
    expect(result).toMatchObject({deliveries:['pending'],delivery_details:[{name:expect.stringContaining('日报')}]});
    const delivery=result.delivery_details[0].id;
    const item=db.prepare('SELECT content,reply_context FROM platform_ai_outbox WHERE id=?').get(delivery) as any;
    expect(item.content).not.toContain('private report');
    if(channel==='custom'||channel==='smart')expect(JSON.parse(item.reply_context).scheduled_notice.evaluation).toContain('private report');
    expect(JSON.parse(item.reply_context).direct).toBe(!['smart','custom'].includes(channel));
    db.prepare("UPDATE platform_ai_outbox SET status='failed' WHERE id=?").run(delivery);
    const retry=()=>request('/deliveries/'+delivery+'/retry','POST');
    expect((await retry()).statusCode).toBe(200);
    expect((await retry()).statusCode).toBe(409);
    expect(db.prepare('SELECT id FROM scheduled_task_runs').all()).toHaveLength(1);
    db.prepare('DELETE FROM platform_ai_project_notifications WHERE id=?').run(rule.id);
    expect((await patch(notification)).statusCode).toBe(400);
  });

  async function program(program: Record<string, unknown>, agent = 'claude') {
    getDb()
      .prepare(
        "INSERT OR IGNORE INTO sessions (id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('monitor','project-1','Work','running','session',?,?)",
      )
      .run(agent, ownerId);
    const created = await app.inject({
      method: 'POST',
      url: '/api/scheduled-tasks',
      headers: { cookie },
      payload: {
        project_id: 'project-1',
        name: 'Monitor',
        schedule_kind: 'interval',
        schedule_value: '5',
        timezone: 'UTC',
        target_type: 'existing',
        target_session_id: 'monitor',
        enabled: false,
        program: { runtime: 'python', ...program },
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().task.id,
      base = '/api/scheduled-tasks/' + id;
    const request = (path: string, method: 'GET' | 'POST' = 'GET', payload?: object, credentials = cookie) =>
      app.inject({ url: base + path, method, headers: { cookie: credentials }, payload });
    const run = async () => (await request('/run', 'POST')).json().run;
    const feed = async () =>
      (await app.inject({ url: '/api/scheduled-tasks/program-results?session_id=monitor', headers: { cookie } })).json()
        .messages;
    return { id, base, request, run, feed };
  }

  it('never interprets truncated stdout as a downstream value or report',async()=>{
    const source=`print('x'*75000+'end')`;
    const task=await program({source});
    const {id,status}=await task.run();
    expect(status).toBe('success');
    const row=(await task.request('/runs?run_id='+id)).json().runs[0];
    expect(row.result.stdout_truncated).toBe(true);
    expect(row.stdout).toMatch(/end\n$/);
    const workflow=await program({runtime:'workflow',steps:[
      {runtime:'python',name:'输入',source},{runtime:'shell',name:'输出',source:'echo should-not-run'},
    ]});
    expect((await workflow.run()).status).toBe('failed');
    const result=(await workflow.feed())[0].result;
    expect(result.steps.map((s:{status:string})=>s.status)).toEqual(['failed','skipped']);
  });

  it('redacts split temporary credentials before publishing, preserves UTF-8 and cleans up archives',async()=>{
    const { captureProgramLog, programLogPage, removeProgramLogs } = await import('../src/services/program-logs.js');
    const { subscribe } = await import('../src/services/event-store.js');
    const token='sp1.' + (await import('node:crypto')).randomUUID();
    const events:string[]=[];
    const stop=subscribe(event=>{if(event.type==='program-log.changed') events.push(event.data!);});
    const log=captureProgramLog('fixture',0,ownerId,token);
    const value=Buffer.from('中文');
    try {
      log.stdout(Buffer.from('first '+token.slice(0,15)));
      log.stderr(value.subarray(0,2));
      await vi.waitFor(()=>expect(events.length).toBe(1));
      expect(events[0]).not.toContain('first');
      expect((await programLogPage('fixture',0,0,true))?.entries.map(e=>e.text)).toEqual(['first ']);
      log.stdout(Buffer.from(token.slice(15)));
      log.stderr(value.subarray(2));
    } finally {
      await log.finish();
      stop();
    }
    const page=await programLogPage('fixture',0,0,false);
    expect(page?.entries.map(e=>e.text).join('')).toBe('first [redacted]中文');
    expect((await programLogPage('fixture',0,100,false))?.reset).toBe(true);
    await removeProgramLogs('fixture');
    expect(await programLogPage('fixture',0,0,false)).toBeUndefined();
  });

  it('keeps a final report after verbose diagnostics instead of killing the program', async () => {
    const task = await program({source: `import sys
print('x'*1200000, file=sys.stderr)
print('done', file=sys.stderr)
print('{"summary":"still valid","level":"success"}')`});
    const receipt = await task.run();
    expect(receipt.status, receipt.error).toBe('success');
    const row = (await task.request('/runs?run_id='+receipt.id)).json().runs[0];
    expect(row.result.summary).toBe('still valid');
    expect(row.stderr).toContain('done');
    const log = (await task.request('/logs/'+receipt.id)).json();
    expect(log).toMatchObject({truncated:true,more:true});
  });

  it.each(['claude','codex'])('reads live logs before exit and resumes by cursor for %s',async agent=>{
    const task=await program({source:`import time,sys
print("进度一")
print("检查中",file=sys.stderr)
time.sleep(10)`},agent);
    const id=(await task.request('/run?background=true','POST')).json().run.id;
    const path='/logs/'+id;
    try {
      await vi.waitFor(async()=>{
        const page=await task.request(path);
        expect(page.statusCode).toBe(200);
        expect(page.body).toContain('进度一');
        expect(page.body).toContain('检查中');
      });
      const page=(await task.request(path)).json();
      expect((await task.request(path+'?after='+page.next)).json().entries).toEqual([]);
      expect((await task.request(path+'?after=-1')).statusCode).toBe(400);
      expect((await task.request(path,'GET',undefined,'agentmanager_session='+createAuthSession(otherId))).statusCode).toBe(404);
      expect((await task.feed())[0].status).toBe('running');
    } finally {
      await task.request('/stop','POST',{run_id:id});
      await vi.waitFor(async()=>expect((await task.feed())[0].status).toBe('stopped'));
    }
    expect((await task.request(path)).body).toContain('进度一');
    expect(getDb().prepare('SELECT stdout,stderr FROM program_results WHERE run_id=?').get(id)).toEqual({stdout:'',stderr:''});
    setProjectToolAccess({projectId:'project-1',userId:ownerId,canTerminal:false,canSession:true,sessionClients:[agent],grantedBy:otherId});
    expect((await task.request(path)).statusCode).toBe(403);
  });

  it.each(['claude', 'codex'])('runs a project program for %s without dispatching any model input', async (agent) => {
    const { id, request, run, feed } = await program(
      {
        source: `import sys,json,os
assert "SSH_AUTH_SOCK" not in os.environ
open("file.txt","w").write(sys.argv[1])
print(json.dumps(dict(version=1,summary="report",level="warning",content=[dict(type="file",path="file.txt"),dict(type="file",path="/etc/hosts")])))`,
        args: ['a b; echo x'],
      },
      agent,
    );
    const receipt = await run();
    const detail = (await request('/runs?run_id=' + receipt.id)).json().runs[0];
    expect(receipt.status, JSON.stringify(detail)).toBe('success');
    expect(detail.result).toMatchObject({
      exit_code: 0,
      level: 'warning',
      content: [{ type: 'file' }, { type: 'text' }],
    });
    expect(await feed()).toMatchObject([{ id: receipt.id, name: 'Monitor', result: { summary: 'report' } }]);
    const {programTurnNotice}=await import('../src/services/program-results.js');
    const context={session:{id:'monitor',created_by_user_id:ownerId,cli_type:agent},nativeId:null,projectPath:null};
    const load=programTurnNotice(context)!;
    const notice=load()!;
    expect(notice.text).toContain('task_id='+id+' run_id='+receipt.id);
    expect(notice.text).not.toContain('report');
    expect(notice.text).toContain('仅在用户提及');
    expect(programTurnNotice({...context,actorUserId:otherId})).toBeUndefined();
    notice.acknowledge();
    expect(load()).toBeUndefined();
    const path = '/files/' + receipt.id + '/0';
    expect((await request(path)).body).toBe('a b; echo x');
    const other = 'agentmanager_session=' + createAuthSession(otherId);
    for (const url of ['/runs?view=full', path]) expect((await request(url, 'GET', undefined, other)).statusCode).toBe(404);
    expect(manager.spawnSession).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(manager.getSession).not.toHaveBeenCalled();
    setProjectToolAccess({
      projectId: 'project-1',
      userId: ownerId,
      canTerminal: false,
      canSession: true,
      sessionClients: [agent],
      grantedBy: otherId,
    });
    expect((await request('/runs?view=full')).statusCode).toBe(403);
    expect((await run()).status).toBe('failed');
  });

  it.runIf(process.platform === 'darwin')('isolates host files and removes the macOS program temp directory', async () => {
    const { existsSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const outside = mkdtempSync(tmpdir() + '/program-sibling-');
    try {
      writeFileSync(outside + '/fixture', 'private');
      const task = await program({
        args: [outside],
        source: `import os, sys, tempfile
from pathlib import Path
other = Path(sys.argv[1])
for attempt in [lambda: (other / 'fixture').read_text(), lambda: (other / 'new').touch()]:
    try:
        attempt()
    except PermissionError:
        continue
    raise AssertionError('unexpected host file access')
with tempfile.NamedTemporaryFile() as f:
    print(os.path.dirname(f.name))`,
      });
      expect((await task.run()).status).toBe('success');
      const directory = (await task.feed())[0].result.summary;
      expect(directory).toContain('scheduled-program-');
      expect(existsSync(directory)).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === 'darwin')('closes inherited pipes after the script exits', async () => {
    const task = await program({ runtime: 'shell', source: 'sleep 10 & echo done', timeout: 2 });
    expect((await task.run()).status).toBe('success');
    expect(await task.feed()).toMatchObject([{ result: { summary: 'done' } }]);
  });

  it.each(['claude','codex'])('passes stdout to %s and only its completed answer to stdin',async agent=>{
    const task=await program({runtime:'workflow',steps:[
      {name:'交付',runtime:'shell',source:`echo '{"released":true,"区间":{"from":"release-facts"},"count":0}'`},
      {name:'归纳',runtime:'ai',prompt:'写说明 {{previous.status}} {{previous.result}} 上个版本={{previous.result.区间.from}} 数量={{previous.result.count}}',timeout:5},
      {name:'核验',runtime:'python',source:'import sys; print("checked "+sys.stdin.read())'},
    ]},agent);
    const db=getDb();
    db.prepare("UPDATE sessions SET native_session_id='019ff001-1111-7111-8111-111111111111' WHERE id='monitor'").run();
    manager.getSession.mockImplementation(id=>db.prepare('SELECT * FROM sessions WHERE id=?').get(id));
    let emit!:(frame:any)=>void;
    const close=vi.fn();
    const adapter=getAgent(agent);
    vi.spyOn(adapter.stream,'observe').mockImplementation((_,send)=>{emit=send;return Object.assign(close,{respond:vi.fn()});});
    const submit=vi.spyOn(adapter.input,'submit').mockResolvedValue('queued');
    const {id:runId}=(await task.request('/run?background=true','POST')).json().run;
    await vi.waitFor(()=>expect(submit).toHaveBeenCalledTimes(1));
    const [,prompt,client_id]=submit.mock.calls[0];
    expect(prompt).toContain('写说明 success {');
    expect(prompt).toContain('上个版本=release-facts 数量=0');
    expect(prompt).toContain(runId);
    const send=(id:string,busy:boolean,text:string)=>emit({type:'snapshot',busy,stage:busy?'answering':'idle',turn_id:id,
      messages:[{role:'user',client_id:id,turn_id:id},{role:'assistant',phase:'final',turn_id:id,text}]});
    send('foreign',false,'ignore');
    expect((await task.feed())[0].result.steps[1].status).toBe('queued');
    send(client_id!,true,'partial');
    expect((await task.feed())[0].result.steps[2].status).toBe('pending');
    send(client_id!,false,'{"note":"release notes"}');
    await vi.waitFor(async()=>expect(await task.feed()).toMatchObject([{id:runId,status:'success',result:{
      summary:'checked {"note":"release notes"}',steps:[{status:'success'},{status:'success'},{status:'success'}]
    }}]));
    expect(close).toHaveBeenCalledOnce();
  });

  it('runs parallel branches, joins JSON by stage number and isolates failed dependencies', async () => {
    const branch = (me:string, other:string) => ({
      name:me, runtime:'shell', depends_on:[], timeout:6,
      source:`touch ${me}; until test -e ${other}; do sleep .05; done; echo '{"id":"${me}"}'`,
    });
    const task=await program({runtime:'workflow',steps:[
      branch('left','right'),branch('right','left'),
      {name:'bad',runtime:'shell',depends_on:[],source:'exit 3'},
      {name:'skip',runtime:'shell',source:'echo invalid'},
      {name:'join',runtime:'python',depends_on:[1,2],source:`import sys,json; data=json.load(sys.stdin); print(data['1']['id']+data['2']['id'])`},
    ]});
    const db=getDb();
    manager.getSession.mockImplementation(id=>db.prepare('SELECT * FROM sessions WHERE id=?').get(id));
    expect((await task.request('', 'PATCH', {notification:{site:'alerts',channel:'never',content:'result'}})).statusCode).toBe(200);
    const {id:runId,status}=await task.run();
    expect(status).toBe('failed');
    const notices=db.prepare("SELECT body FROM notifications WHERE session_id='monitor'").all();
    expect(notices).toEqual([{body:expect.stringContaining('bad · ')}]);
    expect(notices).toEqual([{body:expect.stringContaining('已完成 3/5 个阶段')}]);
    expect(notices).not.toEqual([{body:expect.stringContaining('leftright')}]);
    const detail=(await task.request('/runs?run_id='+runId)).json().runs[0];
    expect(detail.result.steps.map((s:any)=>s.status)).toEqual(['success','success','failed','skipped','success']);
    expect(detail.result.steps[4].output.stdout.trim()).toBe('leftright');
    const left=await task.request('/logs/'+runId+'?stage=1');
    expect(left.body).toContain('left');
    expect(left.body).not.toContain('right');
    expect((await task.request('/logs/'+runId+'?stage=2')).body).toContain('right');
    expect((await task.request('/logs/'+runId+'?stage=4')).statusCode).toBe(404);
    expect(JSON.parse(detail.result.steps[4].input)).toEqual({1:{id:'left'},2:{id:'right'}});
    expect((await task.feed())[0].result.steps[4]).not.toHaveProperty('input');
  });

  it('rejects a cyclic or repeated dependency and accepts long chains', async()=>{
    const step={runtime:'shell',name:'step',source:'echo {}'};
    const task=await program({runtime:'workflow',steps:Array(15).fill(step)});
    for(const depends_on of [[2],[3],[1,1],[0]]){
      const response=await task.request('','PATCH',{program:{runtime:'workflow',steps:[step,{...step,depends_on}]}});
      expect(response.statusCode).toBe(400);
    }
  });

  it('stops parallel child programs before starting the join',async()=>{
    const step={runtime:'shell',name:'slow',source:'sleep 30',depends_on:[]};
    const task=await program({runtime:'workflow',steps:[step,step,{...step,depends_on:[1,2],when:'always'}]});
    const {id:runId}=(await task.request('/run?background=true','POST')).json().run;
    await vi.waitFor(async()=>expect((await task.feed())[0].result.steps[1].status).toBe('running'));
    expect((await task.request('/stop','POST',{run_id:runId})).statusCode).toBe(200);
    await vi.waitFor(async()=>expect((await task.feed())[0].result.steps.map((s:any)=>s.status)).toEqual(['stopped','stopped','skipped']));
  });

  it('blocks non-JSON input to dependent steps',async()=>{
    const task=await program({runtime:'workflow',steps:[
      {name:'bad',runtime:'shell',source:'echo oops'},
      {name:'dependent',runtime:'shell',source:'echo leaked'},
    ]});
    expect((await task.run()).status).toBe('failed');
    expect((await task.feed())[0].result.steps[1].status).toBe('skipped');
  });

  it('alternates AI and programs and retains the input actually sent to the model',async()=>{
    const task=await program({runtime:'workflow',steps:[
      {name:'AI 1',runtime:'ai',prompt:'开始'},
      {name:'double',runtime:'python',source:`import json,sys; print(json.dumps({'x':json.load(sys.stdin)['x']*2}))`},
      {name:'AI 2',runtime:'ai',prompt:'收到 {{previous.result.x}}'},
      {name:'end',runtime:'python',source:`import json,sys; print(json.load(sys.stdin)['x']+1)`},
    ]});
    const db=getDb();
    db.prepare("UPDATE sessions SET native_session_id='019ff001-1111-7111-8111-111111111111' WHERE id='monitor'").run();
    manager.getSession.mockImplementation(id=>db.prepare('SELECT * FROM sessions WHERE id=?').get(id));
    let emit!:(frame:any)=>void;
    const adapter=getAgent('claude');
    vi.spyOn(adapter.stream,'observe').mockImplementation((_,send)=>{emit=send;return Object.assign(vi.fn(),{respond:vi.fn()});});
    vi.spyOn(adapter.input,'submit').mockImplementation(async(_,prompt,client_id)=>{
      emit({type:'snapshot',busy:false,stage:'idle',turn_id:client_id,messages:[
        {turn_id:client_id,client_id,role:'user'},{turn_id:client_id,role:'assistant',phase:'final',text:prompt.includes('收到 6')?'{"x":7}':'{"x":3}'}
      ]});
      return true;
    });
    const {id:runId,status}=await task.run();
    expect(status).toBe('success');
    const detail=(await task.request('/runs?run_id='+runId)).json().runs[0];
    expect(detail.result.steps[2].input).toContain('收到 6');
    expect(detail.result.steps[3].output.stdout.trim()).toBe('8');
    expect(JSON.stringify(await task.feed())).not.toContain('收到 6');
  });

  it('renders task-defined fields even if a business version is 1', async () => {
    const task = await program({runtime:'workflow',steps:[
      {name:'检查',runtime:'shell',source:`echo '{"version":1,"build":42}'`},
    ]});
    await task.run();
    expect((await task.feed())[0].result.content).toMatchObject([{ type:'table', rows:[['version','1'],['build','42']] }]);
  });

  it('cancels only the queued workflow input when stopped', async () => {
    const task = await program({runtime:'workflow',steps:[
      {name:'检查',runtime:'ai',prompt:'检查',timeout:10},
      {name:'结束',runtime:'shell',source:'echo done',when:'always'},
    ]});
    const db = getDb();
    db.prepare("UPDATE sessions SET native_session_id='019ff001-1111-7111-8111-111111111111' WHERE id='monitor'").run();
    manager.getSession.mockImplementation(id=>db.prepare('SELECT * FROM sessions WHERE id=?').get(id));
    const adapter = getAgent('claude');
    const close = vi.fn();
    vi.spyOn(adapter.stream,'observe').mockReturnValue(Object.assign(close,{respond:vi.fn()}));
    const submit = vi.spyOn(adapter.input,'submit').mockResolvedValue('queued');
    const cancel = vi.spyOn(adapter.input,'cancelQueued').mockResolvedValue(undefined);
    const {id:runId} = (await task.request('/run?background=true','POST')).json().run;
    await vi.waitFor(()=>expect(submit).toHaveBeenCalledOnce());
    expect((await task.request('/stop','POST',{run_id:runId})).statusCode).toBe(200);
    await vi.waitFor(async()=>expect(await task.feed()).toMatchObject([{status:'stopped',result:{
      steps:[{status:'stopped'},{status:'skipped'}],
    }}]));
    expect(cancel).toHaveBeenCalledWith(expect.anything(),submit.mock.calls[0][2]);
    expect(close).toHaveBeenCalledOnce();
  });

  it('lets the AI report program failure without losing the failed status or original logs',async()=>{
    const task=await program({runtime:'workflow',steps:[
      {name:'交付',runtime:'shell',source:`echo '{"version":1,"summary":"blocked","level":"error","trigger_agent":true}';echo private >&2;exit 7`},
      {name:'汇报',runtime:'ai',when:'always',prompt:'{{previous.status}} {{previous.result}} {{previous.summary}}',timeout:2},
    ]});
    const db=getDb();
    db.prepare("UPDATE sessions SET native_session_id='019ff001-1111-7111-8111-111111111111' WHERE id='monitor'").run();
    manager.getSession.mockImplementation(id=>db.prepare('SELECT * FROM sessions WHERE id=?').get(id));
    let emit!:(frame:any)=>void;
    const adapter=getAgent('claude');
    vi.spyOn(adapter.stream,'observe').mockImplementation((_,send)=>{emit=send;return Object.assign(vi.fn(),{respond:vi.fn()});});
    const submit=vi.spyOn(adapter.input,'submit').mockImplementation(async(_,prompt,client_id)=>{
      emit({type:'snapshot',busy:false,stage:'idle',turn_id:'x',messages:[
        {turn_id:'x',client_id,role:'user'},{turn_id:'x',role:'assistant',phase:'final',text:'**未交付**'}
      ]});
      return true;
    });
    const {id:runId,status}=await task.run();
    expect(status).toBe('failed');
    expect(submit.mock.calls[0][1]).toContain('failed {"version":1,"summary":"blocked"');
    expect(submit.mock.calls[0][1]).not.toContain('private');
    const detail=(await task.request('/runs?run_id='+runId)).json().runs[0];
    expect(detail.result.steps[0].output.stderr).toContain('private');
    expect(detail.result.steps[1].output.content).toEqual([{type:'markdown',text:'**未交付**'}]);
    expect(JSON.stringify(await task.feed())).not.toContain('private');
  });

  it('does not submit when a field is absent or a prerequisite fails',async()=>{
    for(const source of ['echo "{}"','exit 7']){
      const task=await program({runtime:'workflow',steps:[{name:'检查',runtime:'shell',source},{name:'AI',runtime:'ai',prompt:'{{previous.result.missing}}'}]});
      expect((await task.run()).status).toBe('failed');
      expect((await task.feed())[0].result.steps[1].status).toBe(source==='exit 7'?'skipped':'failed');
      expect(dispatch).not.toHaveBeenCalled();
    }
  });

  it('retains the business reason and rendered steps when release exits nonzero', async () => {
    const report = {version:1,level:'error',summary:'发布中止，前置检查未通过',content:[
      {type:'table',columns:['检查项目','状态','结果与依据'],rows:[['前置检查','失败','main 流水线未通过'],['Windows 交付','未执行','前置检查未通过']]}
    ]};
    const task = await program({runtime:'shell',source:`echo '${JSON.stringify(report)}'; echo diagnostic >&2; exit 7`});
    const {id:runId} = await task.run();
    expect(await task.feed()).toMatchObject([{id:runId,status:'failed',result:{summary:report.summary,exit_code:7,content:report.content}}]);
    expect((await task.request('/runs?run_id='+runId)).json().runs[0].stderr).toContain('diagnostic');
  });

  it.each(['python', 'workflow'])('marks a shutdown during %s as unknown without replay or analysis', async (runtime) => {
    const source = 'import time\ntime.sleep(30)';
    const task = await program(runtime === 'workflow'
      ? {runtime, steps: [{name:'prepare', runtime:'python', source}, {name:'publish', runtime:'shell', source:'echo done'}]}
      : {runtime, source, analyze:'always', notify:'always'});
    const {id:runId} = (await task.request('/run?background=true', 'POST')).json().run;
    const db = getDb();
    try {
      await vi.waitFor(async () => expect(await task.feed()).toMatchObject([{status:'running'}]));
      stopScheduledTaskScheduler();
      await vi.waitFor(() => expect(scheduleBusy(task.id)).toBe(false));
      startScheduledTaskScheduler();
      const reason = '服务重启，程序结果待确认';
      expect(await task.feed()).toMatchObject([{id:runId, status:'unknown', analysis:null, result:{summary:reason}}]);
      const rows = (await task.request('/runs?run_id=' + runId)).json().runs;
      expect(rows).toMatchObject([{status:'unknown', error:reason, result:{interrupted:true}}]);
      expect((await task.request('/runs?run_id=' + runId,'GET',undefined,
        'agentmanager_session=' + createAuthSession(otherId))).statusCode).toBe(404);
      expect(JSON.stringify(rows)).not.toContain('手动停止');
      if (runtime === 'workflow') {
        expect(rows[0].result.steps).toMatchObject([{status:'stopped',output:{summary:reason}}, {status:'skipped'}]);
      }
      expect(db.prepare('SELECT last_status,last_error,successful_runs,consecutive_failures FROM scheduled_tasks WHERE id=?')
        .get(task.id)).toEqual({last_status:'unknown',last_error:reason,successful_runs:0,consecutive_failures:0});
      expect(db.prepare('SELECT count(*) n FROM notifications WHERE user_id=?').get(ownerId)).toEqual({n:0});
      expect(scheduleBusy(task.id)).toBe(false);
    } finally {
      stopScheduledTaskScheduler();
    }
  });

  it('retries only the result transaction when another SQLite writer holds the lock', async () => {
    const task = await program({source: 'print("published")', notify: 'always'});
    const db = getDb();
    const writer = new Database(db.name);
    const execute = programExecution.executeProgram;
    let release: ReturnType<typeof setTimeout> | undefined;
    db.pragma('busy_timeout = 1');
    const launch = vi.spyOn(programExecution, 'executeProgram').mockImplementationOnce(async (...args) => {
      const result = await execute(...args);
      writer.exec('BEGIN IMMEDIATE');
      release = setTimeout(() => writer.exec('COMMIT'), 75);
      return result;
    });
    try {
      const response = await task.request('/run', 'POST');
      expect(response.json().run).toMatchObject({status: 'success'});
      expect(launch).toHaveBeenCalledOnce();
      expect(await task.feed()).toMatchObject([{status:'success', result:{summary:'published'}}]);
      expect(db.prepare('SELECT successful_runs, consecutive_failures FROM scheduled_tasks WHERE id=?').get(task.id))
        .toEqual({successful_runs: 1, consecutive_failures: 0});
      expect(db.prepare('SELECT count(*) n FROM notifications WHERE user_id=?').get(ownerId)).toEqual({n:1});
      expect(db.pragma('busy_timeout', {simple:true})).toBe(1);
      expect(scheduleBusy(task.id)).toBe(false);
    } finally {
      clearTimeout(release);
      writer.close();
    }
  });

  it('closes an unconfirmed write on the next tick without replay or failure accounting', async () => {
    const task = await program({source: '# agentmanager: resume\nprint("published")'});
    const db = getDb();
    const launch = vi.spyOn(programExecution, 'executeProgram');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db.exec(`CREATE TRIGGER reject_result BEFORE UPDATE OF finished ON program_results
      BEGIN SELECT RAISE(ABORT, 'write unavailable'); END`);
    const response = await task.request('/run', 'POST');
    expect(response.statusCode).toBe(503);
    expect(response.json().run.status).toBe('unknown');
    db.exec('DROP TRIGGER reject_result');
    await tickScheduledTasks();
    expect(await task.feed()).toMatchObject([{status:'unknown', result:{interrupted:true}}]);
    expect(db.prepare('SELECT successful_runs,consecutive_failures,last_status FROM scheduled_tasks WHERE id=?')
      .get(task.id)).toEqual({successful_runs:0, consecutive_failures:0, last_status:'unknown'});
    try {
      startScheduledTaskScheduler();
      expect(scheduleBusy(task.id)).toBe(false);
      expect(launch).toHaveBeenCalledOnce();
    } finally {
      stopScheduledTaskScheduler();
    }
  });

  it('keeps a committed success when writing the analysis receipt fails', async () => {
    const task = await program({source:'print("published")', analyze:'always'});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getDb().exec(`CREATE TRIGGER reject_analysis BEFORE UPDATE OF analysis ON program_results
      BEGIN SELECT RAISE(ABORT, 'receipt unavailable'); END`);
    expect((await task.run()).status).toBe('success');
    expect(await task.feed()).toMatchObject([{status:'success',result:{summary:'published'}}]);
    expect(getDb().prepare('SELECT successful_runs,consecutive_failures FROM scheduled_tasks WHERE id=?')
      .get(task.id)).toEqual({successful_runs:1,consecutive_failures:0});
  });

  function unfinishedRun(taskId: string, id: string, started: string) {
    const db = getDb();
    const row = db.prepare('SELECT * FROM scheduled_tasks WHERE id=?').get(taskId) as ScheduledTaskRow;
    db.prepare(`INSERT INTO scheduled_task_runs
      (task_id,id,trigger,status,started_at,scheduled_for,discovered_at,dispatch_started_at)
      VALUES (?,?,'manual','running',?,?,?,?)`).run(taskId,id,started,started,started,started);
    startProgramCard(row, id, createHash('sha256').update(row.program!).digest('hex'));
  }

  it.each(['older', 'same millisecond'])('resumes only the latest dispatch and closes the stale card (%s)', async (age) => {
    const task = await program({source: `# agentmanager: resume
import json, sys
ctx = json.load(sys.stdin)
if ctx['resumed']:
    assert ctx['run_id'] == 'latest'
else:
    assert ctx['run_id'] not in ('latest', 'old')
print('verified')`});
    const db = getDb();
    const now = Date.now();
    unfinishedRun(task.id, 'old', new Date(now - (age === 'older' ? 2000 : 1000)).toISOString());
    unfinishedRun(task.id, 'latest', new Date(now - 1000).toISOString());
    db.prepare(`INSERT INTO scheduled_task_runs(task_id,id,trigger,status,started_at,scheduled_for)
      VALUES (?,'skip','scheduled','skipped',?,?)`).run(task.id, new Date(now).toISOString(), new Date(now).toISOString());
    try {
      startScheduledTaskScheduler();
      await vi.waitFor(() => expect(scheduleBusy(task.id)).toBe(false));
      expect(await task.feed()).toMatchObject([
        {id:'latest', status:'success', result:{summary:'verified'}},
        {id:'old', status:'unknown', result:{interrupted:true}},
      ]);
      expect(db.prepare("SELECT id FROM scheduled_task_runs WHERE status='running'").all()).toEqual([]);
      expect(db.prepare('SELECT successful_runs,consecutive_failures,last_status FROM scheduled_tasks WHERE id=?')
        .get(task.id)).toEqual({successful_runs:1, consecutive_failures:0, last_status:'success'});
      stopScheduledTaskScheduler();
      startScheduledTaskScheduler();
      expect(scheduleBusy(task.id)).toBe(false);
      db.prepare('UPDATE scheduled_tasks SET enabled=1,next_run_at=? WHERE id=?')
        .run(new Date(now).toISOString(), task.id);
      await tickScheduledTasks();
      await vi.waitFor(() => expect(scheduleBusy(task.id)).toBe(false));
      expect(db.prepare("SELECT status FROM scheduled_task_runs WHERE trigger='scheduled' ORDER BY rowid DESC LIMIT 1")
        .get()).toEqual({status:'success'});
    } finally {
      stopScheduledTaskScheduler();
    }
  });

  it('never revives stale work after a newer execution has completed', async () => {
    const task = await program({source: `# agentmanager: resume
import json, sys
assert not json.load(sys.stdin)['resumed']
print('published')`});
    unfinishedRun(task.id, 'old', new Date(Date.now() - 1000).toISOString());
    const latest = await task.run();
    expect(latest.status).toBe('success');
    try {
      startScheduledTaskScheduler();
      await vi.waitFor(() => expect(scheduleBusy(task.id)).toBe(false));
      expect(await task.feed()).toMatchObject([
        {id:latest.id, status:'success'}, {id:'old', status:'unknown', result:{interrupted:true}},
      ]);
      expect(getDb().prepare('SELECT last_status FROM scheduled_tasks WHERE id=?').get(task.id))
        .toEqual({last_status:'success'});
    } finally {
      stopScheduledTaskScheduler();
    }
  });

  it.each(['expired','revoked'])('checks the original deadline and permissions before resume (%s)', async (condition) => {
    const task = await program({
      timeout: 60,
      source: '# agentmanager: resume\nimport json,sys,time\nif not json.load(sys.stdin)["resumed"]: time.sleep(30)\nprint("unexpected")',
    });
    const db = getDb();
    const {id:runId} = (await task.request('/run?background=true','POST')).json().run;
    try {
      stopScheduledTaskScheduler();
      await vi.waitFor(() => expect(scheduleBusy(task.id)).toBe(false));
      if (condition === 'expired') {
        db.prepare('UPDATE scheduled_task_runs SET started_at=? WHERE id=?')
          .run(new Date(Date.now() - 61_000).toISOString(), runId);
      } else {
        db.prepare('UPDATE users SET disabled=1 WHERE id=?').run(ownerId);
      }
      startScheduledTaskScheduler();
      await vi.waitFor(() => expect(scheduleBusy(task.id)).toBe(false));
      expect(db.prepare('SELECT status,error FROM scheduled_task_runs WHERE id=?').get(runId))
        .toEqual({status:'failed',error:condition === 'expired' ? '执行超时' : '程序任务目标不可用'});
    } finally {
      stopScheduledTaskScheduler();
    }
  });

  it('does not resume a different program after a configuration change', async () => {
    const task = await program({source: '# agentmanager: resume\nimport time\ntime.sleep(30)'});
    const {id:runId} = (await task.request('/run?background=true', 'POST')).json().run;
    try {
      stopScheduledTaskScheduler();
      await vi.waitFor(() => expect(scheduleBusy(task.id)).toBe(false));
      getDb().prepare('UPDATE scheduled_tasks SET program=? WHERE id=?')
        .run(JSON.stringify({runtime:'python',source:'print("changed")'}), task.id);
      startScheduledTaskScheduler();
      expect(await task.feed()).toMatchObject([{id:runId,status:'unknown',result:{summary:'服务重启，程序结果待确认'}}]);
      expect(getDb().prepare('SELECT last_status FROM scheduled_tasks WHERE id=?').get(task.id))
        .toEqual({last_status:'unknown'});
      expect(scheduleBusy(task.id)).toBe(false);
    } finally {
      stopScheduledTaskScheduler();
    }
  });

  it.each(['claude', 'codex'])('continues the same waiting run after restart for %s', async (agent) => {
    const task = await program({analyze:'signal', source: `# agentmanager: resume
import json, sys, time
from pathlib import Path
context = json.load(sys.stdin)
if not context['resumed']:
    print('before restart', file=sys.stderr, flush=True)
    with open('request', 'x') as f:
        f.write(context['run_id'])
    time.sleep(30)
assert Path('request').read_text() == context['run_id']
if not Path('receipt').exists():
    Path('waiting').touch()
    time.sleep(30)
assert Path('receipt').read_text() == context['run_id']
print(json.dumps(dict(summary='verified', trigger_agent=True)))`}, agent);
    const db = getDb();
    db.prepare("UPDATE sessions SET native_session_id='019ff001-1111-7111-8111-111111111111' WHERE id='monitor'").run();
    manager.getSession.mockImplementation(id=>db.prepare('SELECT * FROM sessions WHERE id=?').get(id));
    const submit = vi.spyOn(getAgent(agent).input,'submit').mockResolvedValue('queued');
    const run = (await task.request('/run?background=true', 'POST')).json().run;
    const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
    const root = db.prepare('SELECT path FROM projects WHERE id=?').get('project-1') as {path:string};
    try {
      await vi.waitFor(() => expect(readFileSync(root.path + '/request', 'utf8')).toBe(run.id));
      stopScheduledTaskScheduler();
      await vi.waitFor(() => expect(scheduleBusy(task.id)).toBe(false));
      startScheduledTaskScheduler();
      await vi.waitFor(() => expect(existsSync(root.path + '/waiting')).toBe(true));
      expect(submit).not.toHaveBeenCalled();
      writeFileSync(root.path + '/receipt', run.id);
      stopScheduledTaskScheduler();
      await vi.waitFor(() => expect(scheduleBusy(task.id)).toBe(false));
      expect(await task.feed()).toMatchObject([{id:run.id,status:'running'}]);
      startScheduledTaskScheduler();
      await vi.waitFor(async () => expect(await task.feed()).toMatchObject([
        {id:run.id,status:'success',analysis:'分析已排队',result:{summary:'verified'}},
      ]));
      stopScheduledTaskScheduler();
      startScheduledTaskScheduler();
      expect(submit).toHaveBeenCalledOnce();
      const logs = await task.request('/logs/' + run.id);
      expect(logs.body).toContain('before restart');
      expect(logs.body).toContain('verified');
      expect(submit.mock.calls[0][1]).toContain(run.id);
      expect((await task.request('/runs?view=full')).json().runs).toHaveLength(1);
    } finally {
      stopScheduledTaskScheduler();
    }
  });

  it('preserves a manual stop for a resumable script', async () => {
    const task = await program({source: '# agentmanager: resume\nimport time\ntime.sleep(30)'});
    const {id:runId} = (await task.request('/run?background=true', 'POST')).json().run;
    expect((await task.request('/stop', 'POST', {run_id: runId})).statusCode).toBe(200);
    stopScheduledTaskScheduler();
    await vi.waitFor(async () => expect(await task.feed()).toMatchObject([
      {id:runId,status:'stopped',result:{summary:'手动停止',cancelled:true}},
    ]));
  });

  it('distinguishes normal exit, failure, timeout and intentional stop', async () => {
    const task = await program({ runtime: 'shell', source: 'echo failure >&2; exit 7' });
    expect(await task.run()).toMatchObject({ status: 'failed' });
    expect(await task.feed()).toMatchObject([{ result: { exit_code: 7 } }]);
    const slow = await program({ runtime: 'shell', source: 'sleep 30 & wait', timeout: 1 });
    expect(await slow.run()).toMatchObject({ status: 'failed', error: '执行超时' });
    const accepted = await slow.request('/run?background=true', 'POST');
    const run_id = accepted.json().run.id;
    expect(await slow.feed()).toContainEqual(expect.objectContaining({id:run_id,status:'running'}));
    expect((await slow.request('/run', 'POST')).statusCode).toBe(409);
    expect(
      (await slow.request('/stop', 'POST', { run_id }, 'agentmanager_session=' + createAuthSession(otherId))).statusCode,
    ).toBe(404);
    expect((await slow.request('/stop', 'POST', { run_id })).statusCode).toBe(200);
    await vi.waitFor(async () => expect((await slow.request('/runs?view=full')).json().runs[0].status).toBe('stopped'));
  });
  it('counts manual program exits independently of missing verdicts and business alerts', async () => {
    const task = await program({ display: 'merge', source: "print('两项不可读')" });
    const counts = () => getDb().prepare(
      'SELECT enabled,successful_runs,consecutive_failures FROM scheduled_tasks WHERE id=?',
    ).get(task.id);
    expect((await task.run()).status).toBe('success');
    expect(await task.feed()).toMatchObject([{
      trigger: 'manual', status: 'success', result: { exit_code: 0, level: 'info', summary: '两项不可读' },
    }]);
    expect(counts()).toEqual({ enabled: 0, successful_runs: 1, consecutive_failures: 0 });
    const replace = async (source: string) => {
      const changed = await app.inject({ method: 'PATCH', url: task.base, headers: { cookie },
        payload: { program: { runtime: 'python', display: 'merge', source } },
      });
      expect(changed.statusCode, changed.body).toBe(200);
    };
    await replace(`print('{"version":1,"level":"error","summary":"检查未通过"}')`);
    expect((await task.run()).status).toBe('success');
    expect(counts()).toEqual({ enabled: 0, successful_runs: 2, consecutive_failures: 0 });
    await replace('raise SystemExit(7)');
    expect((await task.run()).status).toBe('failed');
    expect(counts()).toEqual({ enabled: 0, successful_runs: 2, consecutive_failures: 1 });
    expect(await task.feed()).toMatchObject([
      { status: 'failed', result: { exit_code: 7, level: 'error' } },
      { status: 'success', result: { exit_code: 0, level: 'error' } },
      { status: 'success', result: { exit_code: 0, level: 'info' } },
    ]);
  });

  it('shows separate cards for consecutive healthy checks, retains anomalies, recovery and full receipts', async () => {
    const task = await program({ runtime: 'node', source: "console.log('healthy')", display: 'merge' });
    await task.run();
    await task.run();
    expect(await task.feed()).toMatchObject([1,2].map(()=>({trigger:'manual',scheduled_for:expect.any(String),result:{summary:'healthy'}})));
    for (const level of ['warning', 'info']) {
      const changed = await app.inject({
        method: 'PATCH',
        url: task.base,
        headers: { cookie },
        payload: {
          program: {
            runtime: 'node',
            source: 'console.log(JSON.stringify({version:1,level:"' + level + '"}))',
            display: 'merge',
          },
        },
      });
      expect(changed.statusCode).toBe(200);
      await task.run();
    }
    expect(await task.feed()).toMatchObject([
      { result: { recovery: true } },
      { result: { level: 'warning' } },
      { result: { summary: 'healthy' } },
      { result: { summary: 'healthy' } },
    ]);
    expect((await task.request('/runs?view=full')).json().runs.length).toBe(4);
  });

  it.each(['claude', 'codex'])(
    'only forwards an opted-in program signal once to %s, retaining the independent exit status',
    async (agent) => {
      const task = await program(
        {
          runtime: 'shell',
          source: `echo '{"trigger_agent":true,"summary":"review-123"}'`,
          analyze: 'signal',
          notify: 'always',
        },
        agent,
      );
      const db = getDb(),
        native = '019ff001-1111-7111-8111-111111111111';
      db.prepare("UPDATE sessions SET native_session_id=? WHERE id='monitor'").run(native);
      manager.getSession.mockImplementation((id) => db.prepare('SELECT * FROM sessions WHERE id=?').get(id));
      const submit = vi
        .spyOn(getAgent(agent).input, 'submit')
        .mockResolvedValueOnce('queued')
        .mockRejectedValueOnce(new AgentQueueOccupiedError());
      const first = await task.run();
      expect(first.status).toBe('success');
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0][1]).toContain(first.id);
      expect(submit.mock.calls[0][1]).not.toContain('review-123');
      expect((await task.feed())[0].analysis).toBe('分析已排队');
      expect(db.prepare('SELECT body FROM notifications WHERE user_id=?').get(ownerId)).toMatchObject({
        body: 'review-123',
      });
      expect((await task.run()).status).toBe('success');
      expect((await task.feed())[0].analysis).toContain('未发送');
      expect(manager.newSessionConversation).not.toHaveBeenCalled();
      expect(submit).toHaveBeenCalledTimes(2);
    },
  );

  it('publishes every run even for legacy display policies and rejects path traversal', async () => {
    const silent = await program({ source: 'print("hidden")', display: 'silent' });
    const alert = await program({ source: 'print("ok")', display: 'alerts' });
    const digest = await program({ source: 'print("hourly")', display: 'digest' });
    for (const task of [silent, alert, digest, digest]) expect((await task.run()).status).toBe('success');
    expect((await digest.feed()).map((r: any) => r.result.summary)).toEqual(['hourly','hourly','ok','hidden']);
    for (const script of ['../escape.py', '/etc/hosts']) {
      expect(
        (
          await app.inject({
            method: 'PATCH',
            url: silent.base,
            headers: { cookie },
            payload: { program: { runtime: 'python', script } },
          })
        ).statusCode,
      ).toBe(400);
    }
    expect((await silent.request('/runs?view=full')).json().runs[0].summary).toBe('hidden');
  });

  it('executes a saved script with its working directory and advances overlapping scheduled occurrences', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    const root = (getDb().prepare("SELECT path FROM projects WHERE id='project-1'").get() as { path: string }).path;
    mkdirSync(root + '/reports');
    writeFileSync(root + '/check.py', 'import os,time; time.sleep(0.25); print(os.path.basename(os.getcwd()))');
    const task = await program({ script: 'check.py', cwd: 'reports' });
    const now = Date.now();
    getDb()
      .prepare('UPDATE scheduled_tasks SET next_run_at=?,enabled=1 WHERE id=?')
      .run(new Date(now - 1000).toISOString(), task.id);
    await tickScheduledTasks(now);
    await tickScheduledTasks(now + 300000);
    await vi.waitFor(async () => expect(await task.feed()).toMatchObject([{ result: { summary: 'reports' } }]), {
      timeout: 3000,
    });
    expect(
      (await task.request('/runs?view=full'))
        .json()
        .runs.map((r: { status: string }) => r.status)
        .sort(),
    ).toEqual(['skipped', 'success']);
  });

  it('returns a durable manual receipt while the Agent is still starting', async () => {
    const created=await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{
      project_id:'project-1',name:'Manual background',prompt:'inspect',schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC',
      target_type:'new',new_mode:'session',new_cli_type:'claude',enabled:false}});
    expect(created.statusCode).toBe(200);
    const id=created.json().task.id;
    const base=`/api/scheduled-tasks/${id}`;
    getDb().prepare("INSERT INTO sessions (id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('scheduled-held','project-1','Work','pending','session','claude',?)").run(ownerId);
    manager.createSession.mockReturnValue({id:'scheduled-held'});
    let release!:()=>void;
    manager.spawnSession.mockImplementation(() => new Promise<void>(resolve => {release=resolve;}));
    const otherCookie=`agentmanager_session=${createAuthSession(otherId)}`;
    expect((await app.inject({method:'POST',url:base+'/run?background=true',headers:{cookie:otherCookie}})).statusCode).toBe(404);
    const accepted=await app.inject({method:'POST',url:base+'/run?background=true',headers:{cookie}});
    try {
      expect(accepted.statusCode).toBe(202);
      expect((await app.inject({url:base+'/runs?view=full',headers:{cookie}})).json().runs)
        .toMatchObject([{id:accepted.json().run.id,status:'running'}]);
      expect((await app.inject({method:'POST',url:base+'/run?background=true',headers:{cookie}})).statusCode).toBe(409);
    } finally {
      await vi.waitFor(() => expect(release).toBeDefined());
      release();
    }
    await vi.waitFor(async () => expect((await app.inject({url:base+'/runs?view=full',headers:{cookie}})).json().runs)
      .toMatchObject([{id:accepted.json().run.id,status:'success',session_id:'scheduled-held'}]));
  });

  it('checks implicit account grants and preserves an explicit Claude provider at dispatch', async () => {
    const {createClaudeProvider}=await import('../src/services/agents/claude/providers.js');
    createClaudeProvider({id:'gateway',name:'Gateway',kind:'anthropic-compatible',apiKey:'fixture',
      fields:{baseUrl:'https://gateway.example',models:['model-b'],defaultModel:'model-b'}});
    const save=(settings:Record<string,unknown>)=>app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{
      project_id:'project-1',name:'Check',prompt:'inspect',schedule_kind:'daily',schedule_value:'09:00',
      timezone:'UTC',target_type:'new',new_cli_type:'claude',enabled:false,...settings}});
    getDb().prepare("INSERT INTO agent_environment_user_access(environment_id,user_id,allowed,can_control) VALUES('claude-provider:anthropic',?,0,0)").run(ownerId);
    expect((await save({})).statusCode).toBe(400);
    const settings={new_environment_id:'claude-provider:gateway',new_model_preference:{model:'model-b',effort:''}};
    expect((await save({...settings,new_model_preference:{model:'model-b',effort:'high'}})).statusCode).toBe(400);
    const created=await save(settings);
    expect(created.statusCode,created.body).toBe(200);
    getDb().prepare("INSERT INTO sessions (id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('scheduled-claude','project-1','Work','pending','session','claude',?)").run(ownerId);
    manager.createSession.mockReturnValue({id:'scheduled-claude'});
    manager.spawnSession.mockImplementation(async()=>{
      expect(getDb().prepare("SELECT agent_environment_id FROM sessions WHERE id='scheduled-claude'").get()).toEqual({agent_environment_id:settings.new_environment_id});
      const state=getDb().prepare("SELECT value FROM user_ui_state WHERE user_id=? AND key='session-control:scheduled-claude'").get(ownerId) as {value:string};
      expect(JSON.parse(state.value)).toEqual(settings.new_model_preference);
    });
    const run=await app.inject({method:'POST',url:'/api/scheduled-tasks/'+created.json().task.id+'/run',headers:{cookie}});
    expect(run.json().run.status,run.body).toBe('success');
    expect(manager.spawnSession).toHaveBeenCalled();
  });

  it('saves the selected Codex environment and applies its model before starting a scheduled session', async () => {
    catalog.mockResolvedValue([{model:'test-model',provider:'test-provider',efforts:[{value:'high'}],service_tiers:[{id:'fast'}]}]);
    const preference={model:'test-model',provider:'test-provider',effort:'high',service_tier:'fast'};
    const deniedOverride = await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{
      project_id:'project-1',name:'Codex',prompt:'inspect',schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC',
      target_type:'new',new_cli_type:'codex',new_environment_id:'native',new_model_preference:preference,enabled:false}});
    expect(deniedOverride.statusCode).toBe(400);
    expect(deniedOverride.json().error).toContain('无法配置');
    getDb().prepare("INSERT INTO agent_environment_user_access(environment_id,user_id,allowed,can_control) VALUES('native',?,1,1)").run(ownerId);
    const created=await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{project_id:'project-1',name:'Codex',prompt:'inspect',schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC',target_type:'new',new_mode:'session',new_cli_type:'codex',new_environment_id:'native',new_model_preference:preference,enabled:false}});
    expect(created.statusCode).toBe(200);
    expect(created.json().task).toMatchObject({new_environment_id:'native',new_model_preference:preference});
    getDb().prepare(`INSERT INTO sessions (id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('scheduled-codex','project-1','Work','pending','session','codex',?)`).run(ownerId);
    manager.createSession.mockReturnValue({id:'scheduled-codex'});
    manager.spawnSession.mockImplementation(async(...args)=>{
      expect(getDb().prepare('SELECT agent_environment_id FROM sessions WHERE id=?').get('scheduled-codex')).toEqual({agent_environment_id:'native'});
      const source=getDb().prepare('SELECT client_id,kind,label FROM conversation_input_sources WHERE session_id=?').get('scheduled-codex');
      expect(source).toEqual({client_id:args[4],kind:'scheduled',label:'Codex'});expect(args[2]).toBe('inspect');
      const state=getDb().prepare('SELECT value FROM user_ui_state WHERE user_id=? AND key=?').get(ownerId,'session-control:scheduled-codex') as {value:string};
      expect(JSON.parse(state.value)).toEqual(preference);
    });
    const run=await app.inject({method:'POST',url:`/api/scheduled-tasks/${created.json().task.id}/run`,headers:{cookie}});
    expect(run.json().run.status).toBe('success');
    expect(manager.spawnSession).toHaveBeenCalled();
    const invalid=await app.inject({method:'PATCH',url:`/api/scheduled-tasks/${created.json().task.id}`,headers:{cookie},payload:{new_environment_id:'missing'}});
    expect(invalid.statusCode).toBe(400);
    getDb().prepare('UPDATE scheduled_tasks SET new_environment_id=? WHERE id=?').run('missing',created.json().task.id);
    manager.createSession.mockClear();
    const denied=await app.inject({method:'POST',url:`/api/scheduled-tasks/${created.json().task.id}/run`,headers:{cookie}});
    expect(denied.json().run.status).toBe('failed');
    expect(manager.createSession).not.toHaveBeenCalled();
  });

  it('round trips mixed groups and rejects invalid nested conditions', async () => {
    const payload = {
      project_id: 'project-1', name: 'Grouped', prompt: 'inspect', schedule_kind: 'interval', schedule_value: '30',
      timezone: 'Asia/Shanghai', target_type: 'new', new_mode: 'session', new_cli_type: 'claude', enabled: false,
      start_conditions: { operator: 'and', conditions: [{ type: 'time_after', value: '09:00' },
        { operator: 'or', conditions: [{ type: 'weekday', value: 'workday' }, { type: 'time_range', value: { start: '10:00', end: '12:00' } }] },
      ] },
      daily_stop_conditions: { operator: 'or', conditions: [{ type: 'time_after', value: '18:00' }] },
    };
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie }, payload });
    expect(created.statusCode).toBe(200);
    expect(created.json().task).toMatchObject({ start_conditions: payload.start_conditions, condition_unmet_policy: 'skip' });
    const listed = await app.inject({ method: 'GET', url: '/api/scheduled-tasks?view=full&project_id=project-1', headers: { cookie } });
    expect(listed.json().tasks[0].daily_stop_conditions).toEqual(payload.daily_stop_conditions);
    for (const daily_stop_conditions of [
      { operator: 'and', conditions: [{ operator: 'or', conditions: [] }] },
      { operator: 'and', conditions: [{ operator: 'or', conditions: [{ type: 'quota_below', value: 20 }] }] },
    ]) expect((await app.inject({ method: 'PATCH', url: `/api/scheduled-tasks/${created.json().task.id}`, headers: { cookie }, payload: { daily_stop_conditions } })).statusCode).toBe(400);
  });

  it('skips a busy target once, keeps the fixed interval, and never backfills on idle', async () => {
    const now = Date.parse('2026-10-13T10:00:05Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    getDb().prepare(`INSERT INTO sessions (id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('busy-tab','project-1','Work','running','session','codex',?)`).run(ownerId);
    manager.getSession.mockReturnValue({ id: 'busy-tab', project_id: 'project-1', created_by_user_id: ownerId, status: 'running', mode: 'session', cli_type: 'codex' });
    const runtime=managedTarget('busy-tab').mockResolvedValue({state:'running'} as any);
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie }, payload: {
      project_id: 'project-1', name: 'Busy target', prompt: 'inspect', schedule_kind: 'interval', schedule_value: '30', timezone: 'UTC',
      target_type: 'existing', target_session_id: 'busy-tab', start_conditions: { operator: 'and', conditions: [{ type: 'target_idle', value: true }] },
    } });
    expect(created.statusCode).toBe(200);
    const id = created.json().task.id;
    getDb().prepare('UPDATE scheduled_tasks SET next_run_at = ? WHERE id = ?').run('2026-10-13T10:00:00.000Z', id);
    await tickScheduledTasks(now);
    expect(dispatch).not.toHaveBeenCalled();
    expect(getDb().prepare('SELECT next_run_at, enabled, consecutive_failures, last_status FROM scheduled_tasks WHERE id = ?').get(id))
      .toEqual({ next_run_at: '2026-10-13T10:30:00.000Z', enabled: 1, consecutive_failures: 0, last_status: 'skipped' });
    expect(getDb().prepare('SELECT status,scheduled_for FROM scheduled_task_runs WHERE task_id = ?').all(id)).toEqual([{ status: 'skipped', scheduled_for: '2026-10-13T10:00:00.000Z' }]);
    runtime.mockResolvedValue({state:'idle'} as any);
    await tickScheduledTasks(now + 15_000);
    expect(dispatch).not.toHaveBeenCalled();
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-10-13T10:30:00Z'));
    await tickScheduledTasks(Date.now());
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith('busy-tab', 'inspect'));
    await vi.waitFor(() => expect(getDb().prepare('SELECT last_status FROM scheduled_tasks WHERE id = ?').get(id)).toEqual({ last_status: 'success' }));
    expect(getDb().prepare('SELECT kind,label FROM conversation_input_sources WHERE session_id=?').get('busy-tab')).toEqual({kind:'scheduled',label:'Busy target'});
  });

  it.each(['codex', 'claude'])('uses the %s managed runtime for the target idle condition without a terminal tracker', async (agentId) => {
    const nativeId = '019ff001-1111-7111-8111-111111111111';
    const session = { id: 'managed-tab', project_id: 'project-1', created_by_user_id: ownerId,
      status: 'running', mode: 'session', cli_type: agentId, agent_session_host: 'managed', native_session_id: nativeId };
    getDb().prepare(`INSERT INTO sessions (id,project_id,task,status,mode,cli_type,agent_session_host,native_session_id,created_by_user_id)
      VALUES (?,?,'Work','running','session',?,'managed',?,?)`).run(session.id, session.project_id, agentId, nativeId, ownerId);
    manager.getSession.mockReturnValue(session);
    const adapter = getAgent(agentId);
    const runtime = vi.spyOn(adapter.runtime, 'read');
    const queue = vi.spyOn(adapter.input, 'hasQueuedFollowUp').mockResolvedValue(false);
    const submit = vi.spyOn(adapter.input, 'submit').mockResolvedValue('submitted');
    const setRuntime = (state: Awaited<ReturnType<typeof adapter.runtime.read>>['state']) => runtime.mockResolvedValue({
      source: 'fixture', session_id: nativeId, state, observed_at: new Date().toISOString(), last_activity_at: null, reason: state,
    });
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie }, payload: {
      project_id: session.project_id, name: 'Managed idle', prompt: 'inspect', schedule_kind: 'interval', schedule_value: '30', timezone: 'UTC',
      target_type: 'existing', target_session_id: session.id, start_conditions: { operator: 'and', conditions: [{ type: 'target_idle', value: true }] },
    } });
    expect(created.statusCode).toBe(200);
    const id = created.json().task.id;
    const run = () => app.inject({ method: 'POST', url: `/api/scheduled-tasks/${id}/run`, headers: { cookie } });

    setRuntime('idle');
    queue.mockResolvedValue(true);
    expect((await run()).json().run.status).toBe('skipped');
    queue.mockResolvedValue(false);
    for (const state of ['unknown', 'running', 'waiting_for_input'] as const) {
      setRuntime(state);
      expect((await run()).json().run.status).toBe('skipped');
    }
    expect(submit).not.toHaveBeenCalled();

    setRuntime('idle');
    const now = Date.now();
    getDb().prepare('UPDATE scheduled_tasks SET next_run_at=? WHERE id=?').run(new Date(now).toISOString(), id);
    await tickScheduledTasks(now);
    await vi.waitFor(() => expect(getDb().prepare('SELECT last_status,waiting_reason,successful_runs FROM scheduled_tasks WHERE id=?').get(id))
      .toEqual({last_status:'success',waiting_reason:null,successful_runs:1}));
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0].slice(0,2)).toEqual([expect.objectContaining({nativeId}), 'inspect']);
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('binds Freehand scheduled execution to the owner and project without browser authority',async()=>{
    const db=getDb();
    const admin=db.prepare("SELECT owner_id FROM projects WHERE id='project-1'").pluck().get() as string;
    const headers={cookie:'agentmanager_session='+createAuthSession(admin)};
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id)
      VALUES ('scheduled-fh','project-1','Work','running','session','freehand','native-fh',?)`).run(admin);
    manager.getSession.mockReturnValue(db.prepare("SELECT * FROM sessions WHERE id='scheduled-fh'").get() as any);
    const adapter=getAgent('freehand');
    vi.spyOn(adapter.runtime,'read').mockResolvedValue({state:'idle'} as any);
    const submit=vi.spyOn(adapter.input,'submit').mockResolvedValue(true);
    const created=await app.inject({method:'POST',url:'/api/scheduled-tasks',headers,payload:{
      project_id:'project-1',name:'Freehand schedule',prompt:'inspect',schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC',
      target_type:'existing',target_session_id:'scheduled-fh',
    }});
    expect(created.statusCode,created.body).toBe(200);
    const result=await app.inject({method:'POST',url:'/api/scheduled-tasks/'+created.json().task.id+'/run',headers});
    expect(result.json().run.status,result.body).toBe('success');
    expect(submit.mock.calls[0][4]).toEqual({projectAutomation:{userId:admin,projectId:'project-1'}});
  });

  it('does not send or leave source metadata when a managed target cannot accept an identified input',async()=>{
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('unbound','project-1','Work','running','session','claude',?)").run(ownerId);
    manager.getSession.mockReturnValue({id:'unbound',project_id:'project-1',created_by_user_id:ownerId,status:'running',mode:'session',cli_type:'claude'});
    const created=await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{project_id:'project-1',name:'无绑定',prompt:'inspect',schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC',target_type:'existing',target_session_id:'unbound'}});
    const result=await app.inject({method:'POST',url:`/api/scheduled-tasks/${created.json().task.id}/run`,headers:{cookie}});
    expect(result.statusCode).toBe(409);expect(dispatch).not.toHaveBeenCalled();
    expect(getDb().prepare("SELECT count(*) n FROM conversation_input_sources WHERE session_id='unbound'").get()).toEqual({n:0});
  });

  it('keeps channel results separate by execution project when access changes', async () => {
    const db = getDb();
    db.prepare(`INSERT INTO sessions(id,task,status,mode,cli_type,created_by_user_id)
      VALUES ('sender','Channel','running','session','codex',?)`).run(ownerId);
    db.prepare(`INSERT INTO platform_ai_conversations(id,user_id,session_id,external_chat_id,external_user_id)
      VALUES ('chat',?,'sender','manager:sender',?)`).run(ownerId,ownerId);
    db.exec("INSERT INTO projects(id,name,path,owner_id) SELECT 'second','Second',path||'/sub',owner_id FROM projects WHERE id='project-1'");
    const {path,owner_id} = db.prepare("SELECT path,owner_id FROM projects WHERE id='second'").get() as {path:string;owner_id:string};
    (await import('node:fs')).mkdirSync(path);
    const grant = (canTerminal:boolean) => setProjectToolAccess({
      projectId:'second',userId:ownerId,canSession:true,canTerminal,sessionClients:['codex'],grantedBy:owner_id,
    });
    const base = '/api/scheduled-tasks';
    const create = (execution_project_id:string) => app.inject({method:'POST',url:base,headers:{cookie},
      payload:{project_id:null,name:execution_project_id,target_type:'existing',target_session_id:'sender',enabled:false,
        schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC',
        program:{runtime:'python',source:'print(42)',execution_project_id}}});
    const feed = () => app.inject({url:base+'/program-results?session_id=sender',headers:{cookie}});
    expect((await create('second')).statusCode).toBe(400);
    grant(true);
    const paths = [];
    for(const project of ['project-1','second']){
      const created = await create(project);
      expect(created.statusCode,created.body).toBe(200);
      const url = base+'/'+created.json().task.id;
      paths.push(url);
      const receipt = await app.inject({method:'POST',url:url+'/run',headers:{cookie}});
      expect(receipt.json().run.status,receipt.body).toBe('success');
    }
    expect((await feed()).json().messages).toHaveLength(2);
    expect((await app.inject({method:'PATCH',url:paths[1],headers:{cookie},payload:{
      program:{runtime:'python',source:'print(42)',execution_project_id:'project-1'},
    }})).statusCode).toBe(400);
    grant(false);
    expect((await feed()).json().messages).toMatchObject([{name:'project-1'}]);
    expect((await app.inject({url:paths[1]+'/runs?view=full',headers:{cookie}})).statusCode).toBe(403);
    db.exec("UPDATE platform_ai_conversations SET session_id=NULL WHERE id='chat'");
    expect((await feed()).statusCode).toBe(403);
  });

  it.each([false,true])('authorizes simultaneous channel schedules and respects explicit notification routing (%s)', async explicit => {
    const native = '019ff001-1111-7111-8111-111111111111';
    const session = { id: 'channel-tab', project_id: null, created_by_user_id: ownerId, status: 'running',
      mode: 'session', cli_type: 'codex', agent_session_host: 'managed', native_session_id: native };
    const db = getDb();
    db.prepare(`INSERT INTO sessions (id,task,status,mode,cli_type,agent_session_host,native_session_id,created_by_user_id)
      VALUES ('channel-tab','Channel','running','session','codex','managed',?,?)`).run(native, ownerId);
    db.exec("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES ('channel','Fixture','webhook',1)");
    db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES ('binding','channel','external-user',?)").run(ownerId);
    db.prepare(`INSERT INTO platform_ai_conversations(id,user_id,channel_id,session_id,external_chat_id,external_user_id)
      VALUES ('chat',?,'channel','channel-tab','external-chat','external-user')`).run(ownerId);
    manager.getSession.mockReturnValue(session);
    const submit = vi.spyOn(getAgent('codex').input, 'submit').mockResolvedValueOnce('submitted').mockResolvedValueOnce('queued');
    const createTask = (name: string, overrides = {}, actorCookie = cookie) => app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie: actorCookie },
      payload: { project_id: null, name, prompt: name, target_type: 'existing', target_session_id: session.id,
        schedule_kind: 'interval', schedule_value: '30', timezone: 'UTC',
        ...(explicit && {notification:{site:'never',channel:'never',content:'status'}}), ...overrides },
    });
    expect((await createTask('wrong project', { project_id: 'project-1' })).statusCode).toBe(400);
    expect((await createTask('other owner', {}, `agentmanager_session=${createAuthSession(otherId)}`)).statusCode).toBe(400);
    expect((await createTask('new without project', { target_type: 'new' })).statusCode).toBe(400);
    const now = Date.now();
    const dueAt = new Date(now).toISOString();
    const first = await createTask('First channel run');
    const second = await createTask('Second channel run');
    expect(first.statusCode, first.body).toBe(200);
    expect(second.statusCode, second.body).toBe(200);
    db.prepare('UPDATE scheduled_tasks SET next_run_at=?').run(dueAt);
    await tickScheduledTasks(now);
    const runs = () => db.prepare('SELECT status,session_id,scheduled_for FROM scheduled_task_runs ORDER BY rowid').all();
    await vi.waitFor(() => expect(runs()).toEqual([
      { status: 'success', session_id: session.id, scheduled_for: dueAt },
      { status: 'queued', session_id: session.id, scheduled_for: dueAt },
    ]));
    expect(submit.mock.calls.map(([context, prompt]) => [context.nativeId, prompt])).toEqual([
      [native, 'First channel run'], [native, 'Second channel run'],
    ]);
    expect(new Set(submit.mock.calls.map(call => call[2])).size).toBe(2);
    expect(channelRequestId(session)).toBeTruthy();
    expect(readHistory).not.toHaveBeenCalled();
    const timestamp = new Date().toISOString();
    readHistory.mockResolvedValue({ available: true, has_more: false, messages:
      submit.mock.calls.flatMap(([, prompt, clientId], index) => [
        { id: 'input-' + index, role: 'user', client_id: clientId, turn_id: 'turn-' + index, text: prompt, timestamp },
        { id: 'final-' + index, role: 'assistant', phase: 'final', turn_id: 'turn-' + index, text: 'Reply: ' + prompt, timestamp },
      ]) });
    await reconcileChannelSession(session.id, Date.now());
    await reconcileChannelSession(session.id, Date.now());
    expect(channelRequestId(session)).toBeUndefined();
    expect(db.prepare('SELECT conversation_id,content FROM platform_ai_outbox ORDER BY rowid').all()).toEqual(explicit?[]:[
      { conversation_id: 'chat', content: 'Reply: First channel run' },
      { conversation_id: 'chat', content: 'Reply: Second channel run' },
    ]);

    const id = first.json().task.id;
    submit.mockRejectedValueOnce(new AgentQueueOccupiedError());
    const skipped = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${id}/run`, headers: { cookie } });
    expect(skipped.json().run).toMatchObject({ status: 'skipped' });
    expect(db.prepare("SELECT id FROM platform_ai_messages WHERE status='native_pending'").all()).toEqual([]);

    db.exec("DELETE FROM platform_ai_bindings WHERE id='binding'");
    const rejected = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${id}/run`, headers: { cookie } });
    expect(rejected.json().run).toMatchObject({ status: 'failed', error: '用户已无权操作该目标 agent' });
    expect(submit).toHaveBeenCalledTimes(3);
    const paused = await app.inject({ method: 'PATCH', url: `/api/scheduled-tasks/${id}`, headers: { cookie }, payload: { enabled: false } });
    expect(paused.json().task.enabled).toBe(0);
  });

  it('activates a reserved Channels session in place on its first scheduled run', async () => {
    const id = 'reserved-channel';
    const native = '019ff001-1111-7111-8111-111111111112';
    const db = getDb();
    db.exec("UPDATE projects SET path=path || '/project-workspace'");
    db.prepare(`INSERT INTO sessions (id,task,status,mode,cli_type,agent_session_host,created_by_user_id)
      VALUES (?,'Manager','pending','session','codex','managed',?)`).run(id, ownerId);
    db.prepare(`INSERT INTO platform_ai_conversations(id,user_id,session_id,external_chat_id,external_user_id)
      VALUES ('manager',?,?,'manager:fixture',?)`).run(ownerId, id, ownerId);
    manager.getSession.mockImplementation(sessionId => db.prepare('SELECT * FROM sessions WHERE id=?').get(sessionId));
    manager.isSessionActive.mockImplementation(sessionId => Boolean(db.prepare("SELECT 1 FROM sessions WHERE id=? AND status='running'").get(sessionId)));
    manager.spawnSession.mockImplementation(async sessionId => {
      db.prepare("UPDATE sessions SET status='running',native_session_id=? WHERE id=?").run(native, sessionId);
    });
    const submit = vi.spyOn(getAgent('codex').input, 'submit').mockResolvedValue('submitted');
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: { name: 'First run', prompt: 'Start in place', target_type: 'existing', target_session_id: id } });
    expect(created.statusCode, created.body).toBe(200);
    const run = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${created.json().task.id}/run`, headers: { cookie } });
    expect(run.json().run, run.body).toMatchObject({ status: 'success', session_id: id });
    expect(manager.spawnSession).toHaveBeenCalledExactlyOnceWith(id, expect.any(String), '', 'codex');
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ nativeId: native }),
      'Start in place', expect.any(String), undefined, { afterCurrentTurn: true });
    expect(db.prepare('SELECT session_id FROM platform_ai_conversations WHERE id=?').get('manager')).toEqual({ session_id: id });
  });

  it.each(['codex','claude'])('queues scheduled follow-up in the existing busy %s conversation', async agent => {
    const native = '019ff001-1111-7111-8111-111111111111';
    const session = {id:'busy-schedule', project_id:'project-1', created_by_user_id:ownerId, status:'running', mode:'session', cli_type:agent, native_session_id:native};
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id) VALUES ('busy-schedule','project-1','Work','running','session',?,?,?)")
      .run(agent,native,ownerId);
    manager.getSession.mockReturnValue(session);
    vi.spyOn(getAgent(agent).runtime,'read').mockResolvedValue({state:'running'} as any);
    const submit=vi.spyOn(getAgent(agent).input,'submit').mockResolvedValue('queued');
    const created=await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{
      project_id:'project-1',name:'忙时巡检',prompt:'下一轮巡检',schedule_kind:'interval',schedule_value:'30',timezone:'UTC',
      target_type:'existing',target_session_id:session.id,
    }});
    const id=created.json().task.id;
    const response=await app.inject({method:'POST',url:`/api/scheduled-tasks/${id}/run`,headers:{cookie}});
    expect(response.statusCode).toBe(200);
    expect(response.json().run).toMatchObject({status:'queued', session_id:session.id});
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({nativeId:native}), '下一轮巡检', expect.any(String), undefined, {afterCurrentTurn:true});
    expect(readHistory).not.toHaveBeenCalled();
    expect(manager.newSessionConversation).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(getDb().prepare('SELECT kind,label,client_id FROM conversation_input_sources WHERE session_id=?').get(session.id))
      .toEqual({kind:'scheduled',label:'忙时巡检',client_id:submit.mock.calls[0][2]});
    const runs=await app.inject({method:'GET',url:`/api/scheduled-tasks/${id}/runs?view=full`,headers:{cookie}});
    expect(runs.json().runs).toMatchObject([{status:'queued',session_id:session.id}]);

    submit.mockRejectedValue(new AgentQueueOccupiedError());
    const skipped = await app.inject({method:'POST',url:`/api/scheduled-tasks/${id}/run`,headers:{cookie}});
    expect(skipped.statusCode).toBe(409);
    expect(skipped.json().run).toMatchObject({status:'skipped',error:'目标 agent 已有排队消息，跳过本次发送'});
    const now = Date.now();
    getDb().prepare('UPDATE scheduled_tasks SET next_run_at = ? WHERE id = ?').run(new Date(now).toISOString(), id);
    await tickScheduledTasks(now);
    const storedRuns = () => getDb().prepare('SELECT trigger,status FROM scheduled_task_runs WHERE task_id=? ORDER BY rowid').all(id);
    await vi.waitFor(() => expect(storedRuns()).toEqual([
      {trigger:'manual',status:'queued'},
      {trigger:'manual',status:'skipped'},
      {trigger:'scheduled',status:'skipped'},
    ]));
    expect(getDb().prepare('SELECT client_id FROM conversation_input_sources WHERE session_id=?').all(session.id))
      .toEqual([{client_id:submit.mock.calls[0][2]}]);
    expect(getDb().prepare('SELECT successful_runs, consecutive_failures FROM scheduled_tasks WHERE id=?').get(id))
      .toEqual({successful_runs:1,consecutive_failures:0});
    expect(readHistory).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();

    expect((await app.inject({ method: 'PATCH', url: `/api/scheduled-tasks/${id}`, headers: { cookie },
      payload: { max_successful_runs: 2 } })).statusCode).toBe(200);
    submit.mockResolvedValue('queued');
    const capped = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${id}/run`, headers: { cookie } });
    expect(capped.json().run).toMatchObject({ status: 'queued', session_id: session.id });
    expect(getDb().prepare('SELECT successful_runs, enabled, stop_reason FROM scheduled_tasks WHERE id = ?').get(id))
      .toEqual({ successful_runs: 2, enabled: 0, stop_reason: '已成功派发 2 次' });
  });
  it('tracks scheduled input in a terminal agent already bound to an Agent',async()=>{
    const native='019ff001-1111-7111-8111-111111111111';
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES ('bound-terminal','project-1','Work','running','terminal','codex',?,?)").run(native,ownerId);
    manager.getSession.mockReturnValue({id:'bound-terminal',project_id:'project-1',created_by_user_id:ownerId,status:'running',mode:'terminal',cli_type:'codex',codex_session_id:native});
    const submit=vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
    const created=await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{project_id:'project-1',name:'终端巡检',prompt:'inspect',schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC',target_type:'existing',target_session_id:'bound-terminal'}});
    const result=await app.inject({method:'POST',url:`/api/scheduled-tasks/${created.json().task.id}/run`,headers:{cookie}});
    expect(result.statusCode).toBe(200);expect(submit).toHaveBeenCalledOnce();expect(dispatch).not.toHaveBeenCalled();
    const source=getDb().prepare("SELECT client_id,kind,label FROM conversation_input_sources WHERE session_id='bound-terminal'").get() as {client_id:string;kind:string;label:string};
    expect(source).toMatchObject({kind:'scheduled',label:'终端巡检'});expect(submit.mock.calls[0][2]).toBe(source.client_id);
  });

  it.each(['quota_exhausted','model_unsupported'] as const)('tries the next scheduled Codex account after %s',async reason=>{
    const db=getDb(),agent=getAgent('codex'),first='account:backup',second='account:second';
    db.prepare("UPDATE users SET role='admin' WHERE id=?").run(ownerId);
    const add=db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES (?,'codex',?,'account',1,?,?)");
    for(const id of [first,second])add.run(id,id,JSON.stringify({username:id}),JSON.stringify([ownerId]));
    const source={id:'quota-schedule',project_id:'project-1',created_by_user_id:ownerId,status:'running',mode:'session',cli_type:'codex',native_session_id:'old-quota'};
    db.prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id) VALUES (?,?,'Scheduled','running','session','codex',?,?)")
      .run(source.id,source.project_id,source.native_session_id,ownerId);
    manager.getSession.mockReturnValue(source);
    vi.spyOn(agent.quota,'handoffReason').mockImplementation((_context,error)=>error instanceof AgentAccountHandoffError?error.reason:undefined);
    vi.spyOn(agent.quota,'verifyHandoffAccount').mockResolvedValue(undefined);
    const alternate=vi.spyOn(agent.quota,'handoffAccounts').mockReturnValue([{id:'native',label:'Source'},{id:first,label:'First'},{id:second,label:'Second'}]);
    const page={available:true,has_more:false,reset:false,generation:'fixture',
      messages:[{id:'earlier',role:'user',text:'检查旧版本',timestamp:null}]};
    readHistory.mockResolvedValue(page).mockResolvedValueOnce({...page,messages:[]});
    manager.newSessionConversation.mockImplementation(async(id,_preference,_migration,native,env)=>{
      expect(readHistory).toHaveBeenCalled();
      const [expected,next]=env===first?[source.native_session_id,'first-quota']:['first-quota','second-quota'];
      expect([id,native]).toEqual([source.id,expected]);
      manager.getSession.mockReturnValue({...source,native_session_id:next,agent_environment_id:env});
      return {ok:true};
    });
    const submit=vi.spyOn(agent.input,'submit').mockResolvedValue(true).mockImplementationOnce(async()=>{
      expect(alternate).not.toHaveBeenCalled();
      throw new AgentAccountHandoffError(reason);
    }).mockRejectedValueOnce(new AgentQuotaExhaustedError());
    const created=await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{
      project_id:'project-1',name:'配额巡检',prompt:'检查新版本',schedule_kind:'daily',schedule_value:'09:00',
      target_type:'existing',target_session_id:source.id}});
    const response=await app.inject({method:'POST',url:`/api/scheduled-tasks/${created.json().task.id}/run`,headers:{cookie}});
    expect(response.json().run).toMatchObject({status:'success',session_id:source.id});
    expect(submit.mock.calls.map(([context])=>context.nativeId)).toEqual(['old-quota','first-quota','second-quota']);
    expect(submit.mock.calls.map(([, ,clientId])=>clientId)).toEqual(Array(3).fill(submit.mock.calls[0][2]));
    expect(manager.newSessionConversation.mock.calls.map(call=>call[4])).toEqual([first,second]);
    expect(parseBriefContext(submit.mock.calls[1][1])).toMatchObject({input:'检查新版本',context:{turns:[{input:'检查旧版本'}]}});
  });

  it.each(['codex', 'claude'])('binds a 20-minute task to the %s platform identity', async agent => {
    const native = '019ff001-1111-7111-8111-111111111111';
    const session = {id:'schedule-tab',project_id:'project-1',created_by_user_id:ownerId,status:'running',mode:'session',cli_type:agent,native_session_id:native};
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id) VALUES ('schedule-tab','project-1','Work','running','session',?,?,?)").run(agent,native,ownerId);
    const context = await sessionPlatformTools(session);
    const instructions = (context.platformSkillInstructions ?? context.platformToolInstructions)!;
    const identity = JSON.parse(instructions.match(/^Platform agent identity: (.+)$/m)![1]);
    const task = await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{
      project_id:identity.project_id,target_session_id:identity.source_tab_id,target_type:'existing',
      name:'巡检',prompt:'执行本次巡检并返回结论',schedule_kind:'interval',schedule_value:'20',enabled:false,
    }});
    expect(task.statusCode).toBe(200);
    expect(task.json().task).toMatchObject({project_id:'project-1',target_session_id:'schedule-tab',schedule_kind:'interval'});
  });

  it.each(['claude', 'codex'])('delivers the first scheduled input after transfer to %s before native history exists', async agent => {
    const native = '019ff001-1111-7111-8111-111111111111';
    const session = {id:'transfer-tab', project_id:'project-1', created_by_user_id:ownerId, status:'running',
      mode:'session', cli_type:agent, native_session_id:native};
    const db = getDb();
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id)
      VALUES ('transfer-tab','project-1','Work','running','session',?,?,?)`).run(agent, native, ownerId);
    manager.getSession.mockReturnValue(session);
    readHistory.mockResolvedValue({available:false, messages:[], has_more:false, reset:false, generation:null});
    const submit = vi.spyOn(getAgent(agent).input, 'submit').mockResolvedValue(true);
    const created = await app.inject({method:'POST', url:'/api/scheduled-tasks', headers:{cookie}, payload:{
      project_id:'project-1', name:'巡检', prompt:'检查部署', schedule_kind:'daily', schedule_value:'09:00',
      target_type:'existing', target_session_id:session.id,
    }});
    const run = async () => (await app.inject({method:'POST', url:`/api/scheduled-tasks/${created.json().task.id}/run`, headers:{cookie}})).json().run;
    saveEngineHistory(session.id, native, JSON.stringify({role:'user', text:'上次巡检'}), 'Previous', 'full');
    readHistory.mockResolvedValueOnce({available:true, has_more:true, reset:false, generation:'source',
      messages:[{id:'later', role:'user', text:'后续输入', timestamp:null}]});
    expect(await run()).toMatchObject({status:'failed', error:expect.stringContaining('无法读取原会话历史')});
    expect(submit).not.toHaveBeenCalled();
    expect(await run()).toMatchObject({status:'success', session_id:session.id});
    expect(submit.mock.calls[0][0].nativeId).toBe(native);
    expect(submit.mock.calls[0][1]).toBe('检查部署');
    db.prepare(`INSERT INTO conversation_input_links(session_id,native_id,client_id,input_hash,after_offset)
      VALUES(?,?,?,?,0)`).run(session.id, native, 'accepted', 'hash');
    expect(await run()).toMatchObject({status:'failed', error:expect.stringContaining('无法读取原会话历史')});
    expect(submit).toHaveBeenCalledOnce();
    expect(manager.newSessionConversation).not.toHaveBeenCalled();
  });

  it.each(['codex','claude'])('starts a fresh %s conversation with brief history before submitting a scheduled input',async(agent)=>{
    const native='019ff001-1111-7111-8111-111111111111',fresh='019ff001-2222-7222-8222-222222222222';
    const session={id:'brief-tab',project_id:'project-1',created_by_user_id:ownerId,status:'running',mode:'session',cli_type:agent,native_session_id:native};
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id) VALUES ('brief-tab','project-1','Work','running','session',?,?,?)").run(agent,native,ownerId);
    manager.getSession.mockReturnValue(session);
    rememberInputSource(session.id,'prior-schedule',{kind:'scheduled',label:'巡检'});
    readHistory.mockResolvedValue({available:true,has_more:false,reset:false,generation:'fixture',messages:[
      {id:'user',role:'user',text:'开始本次巡检',client_id:'prior-schedule',timestamp:null},{id:'final',role:'assistant',phase:'final',text:'上次结论',timestamp:null},
    ]});
    let nextNative=fresh;
    manager.newSessionConversation.mockImplementation(async()=>{
      manager.getSession.mockReturnValue({...session,native_session_id:nextNative});
      return {ok:true};
    });
    const submit=vi.spyOn(getAgent(agent).input,'submit').mockResolvedValue(true);
    const created=await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{project_id:'project-1',name:'巡检',prompt:'开始本次巡检',schedule_kind:'daily',schedule_value:'09:00',target_type:'existing',target_session_id:'brief-tab'}});
    const run=()=>app.inject({method:'POST',url:`/api/scheduled-tasks/${created.json().task.id}/run`,headers:{cookie}});
    const result=await run();
    expect(result.json().run).toMatchObject({status:'success',session_id:'brief-tab'});
    expect(manager.newSessionConversation).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0][0].nativeId).toBe(fresh);
    expect(parseBriefContext(submit.mock.calls[0][1])).toMatchObject({input:'开始本次巡检',context:{turns:[{input:'开始本次巡检',conclusion:'上次结论'}]}});
    readHistory.mockResolvedValue({available:true,has_more:false,reset:false,generation:'second',messages:[
      {id:'current',role:'user',text:submit.mock.calls[0][1],client_id:submit.mock.calls[0][2],timestamp:null},
      {id:'result',role:'assistant',phase:'final',text:'本次结论',timestamp:null},
    ]});
    nextNative='019ff001-3333-7333-8333-333333333333';
    expect((await run()).json().run.status).toBe('success');
    expect(submit.mock.calls[1][0].nativeId).toBe(nextNative);
    expect(parseBriefContext(submit.mock.calls[1][1])).toMatchObject({input:'开始本次巡检',context:{turns:[
      {input:'开始本次巡检',conclusion:'上次结论'},
      {input:'',input_ref:1,conclusion:'本次结论'},
    ]}});
    readHistory.mockResolvedValueOnce({available:false,messages:[],has_more:false,reset:false,generation:null});
    expect((await run()).json().run.status).toBe('failed');
    expect(submit).toHaveBeenCalledTimes(2);
    expect(manager.newSessionConversation).toHaveBeenCalledTimes(2);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('resumes at the next configured time after a daily pause, never an extra midnight run', async () => {
    const now = Date.parse('2026-10-13T18:00Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const create = (extra = {}) => app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie }, payload: {
      project_id: 'project-1', name: 'Clock', prompt: 'inspect', schedule_kind: 'daily', schedule_value: '09:00', timezone: 'UTC',
      target_type: 'new', new_mode: 'session', new_cli_type: 'claude',
      daily_stop_conditions: { operator: 'or', conditions: [{ type: 'time_after', value: '18:00' }] }, ...extra,
    } });
    expect((await create({ daily_stop_time: '18:00,19:00' })).statusCode).toBe(400);
    expect((await create({ start_conditions: { operator: 'and', conditions: [{ type: 'time_after', value: '08:00,09:00' }] } })).statusCode).toBe(400);
    const id = (await create()).json().task.id;
    await tickScheduledTasks(now);
    const next = () => getDb().prepare('SELECT next_run_at FROM scheduled_tasks WHERE id = ?').pluck().get(id);
    expect(next()).toBe('2026-10-14T09:00:00.000Z');
    const edit = await app.inject({ method: 'PATCH', url: '/api/scheduled-tasks/' + id, headers: { cookie },
      payload: { schedule_value: '19:00,09:00,13:30' } });
    expect(edit.json().task.schedule_value).toBe('09:00,13:30,19:00');
    await tickScheduledTasks(now);
    expect(next()).toBe('2026-10-14T09:00:00.000Z');
    await tickScheduledTasks(Date.parse('2026-10-14T00:00Z'));
    expect(manager.createSession).not.toHaveBeenCalled();
  });

  it('pauses only the current day and resumes the next day without re-enabling', async () => {
    const now = Date.parse('2026-10-13T10:00:00Z'); // 18:00 Shanghai
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie }, payload: {
      project_id: 'project-1', name: 'Daily pause', prompt: 'inspect', schedule_kind: 'interval', schedule_value: '30', timezone: 'Asia/Shanghai',
      target_type: 'new', new_mode: 'session', new_cli_type: 'claude',
      start_conditions: { operator: 'and', conditions: [{ type: 'time_after', value: '09:00' }] },
      daily_stop_conditions: { operator: 'or', conditions: [{ type: 'time_after', value: '18:00' }] },
    } });
    const id = created.json().task.id;
    await tickScheduledTasks(now);
    expect(getDb().prepare('SELECT enabled, daily_paused_until FROM scheduled_tasks WHERE id = ?').get(id))
      .toEqual({ enabled: 1, daily_paused_until: '2026-10-13T16:00:00.000Z' });
    expect(manager.createSession).not.toHaveBeenCalled();
    const morning = Date.parse('2026-10-14T01:00:00Z');
    vi.mocked(Date.now).mockReturnValue(morning);
    getDb().prepare(`INSERT INTO sessions (id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('daily-new','project-1','Work','running','session','codex',?)`).run(ownerId);
    manager.createSession.mockReturnValue({ id: 'daily-new' });
    await tickScheduledTasks(morning);
    await vi.waitFor(() => expect(manager.spawnSession).toHaveBeenCalled());
    await vi.waitFor(() => expect(getDb().prepare('SELECT last_status,enabled,daily_paused_until FROM scheduled_tasks WHERE id = ?').get(id))
      .toEqual({ last_status: 'success', enabled: 1, daily_paused_until: null }));
  });

  it('does not send on manual run when target state is unknown or quota is stale', async () => {
    getDb().prepare(`INSERT INTO sessions (id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('unknown-tab','project-1','Work','running','session','codex',?)`).run(ownerId);
    manager.getSession.mockReturnValue({ id: 'unknown-tab', project_id: 'project-1', created_by_user_id: ownerId, status: 'running', mode: 'session', cli_type: 'codex' });
    const runtime=managedTarget('unknown-tab').mockResolvedValue({state:'unknown'} as any);
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie }, payload: {
      project_id: 'project-1', name: 'Unknown target', prompt: 'inspect', schedule_kind: 'interval', schedule_value: '30', timezone: 'UTC',
      target_type: 'existing', target_session_id: 'unknown-tab', start_conditions: { operator: 'and', conditions: [{ type: 'target_idle', value: true }] },
      daily_stop_conditions: { operator: 'and', conditions: [{ operator: 'or', conditions: [{ type: 'quota_below', value: 20 }] }] },
    } });
    const id = created.json().task.id;
    let result = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${id}/run`, headers: { cookie } });
    expect(result.json().run.status).toBe('skipped');
    runtime.mockResolvedValue({state:'idle'} as any);
    quota.readCodexWeeklyQuota.mockResolvedValue({ remainingPercent: 65, stale: true });
    result = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${id}/run`, headers: { cookie } });
    expect(result.json().run.status).toBe('skipped');
    expect(dispatch).not.toHaveBeenCalled();
    expect(getDb().prepare('SELECT enabled, consecutive_failures FROM scheduled_tasks WHERE id = ?').get(id)).toEqual({ enabled: 1, consecutive_failures: 0 });
  });

  it('counts daily successes by the task timezone and resets the guard the next day', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-13T15:30:00Z'));
    getDb().prepare(`INSERT INTO sessions (id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('count-tab','project-1','Work','running','session','codex',?)`).run(ownerId);
    manager.getSession.mockReturnValue({ id: 'count-tab', project_id: 'project-1', created_by_user_id: ownerId, status: 'running', mode: 'session', cli_type: 'codex' });
    managedTarget('count-tab');
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie }, payload: {
      project_id: 'project-1', name: 'Daily sends', prompt: 'inspect', schedule_kind: 'interval', schedule_value: '30', timezone: 'Asia/Shanghai',
      target_type: 'existing', target_session_id: 'count-tab',
      daily_stop_conditions: { operator: 'or', conditions: [{ type: 'successes_today', value: 2 }] },
    } });
    const id = created.json().task.id;
    const insert = getDb().prepare(`INSERT INTO scheduled_task_runs (id,task_id,trigger,scheduled_for,status,started_at) VALUES (?,?,'scheduled',?,'success',?)`);
    for (const [runId, at] of [['yesterday', '2026-10-12T15:59:00Z'], ['today-1', '2026-10-12T16:00:00Z'], ['today-2', '2026-10-13T10:00:00Z']]) insert.run(runId, id, at, at);
    await tickScheduledTasks(Date.now());
    expect(getDb().prepare('SELECT daily_paused_until,enabled FROM scheduled_tasks WHERE id = ?').get(id)).toEqual({ daily_paused_until: '2026-10-13T16:00:00.000Z', enabled: 1 });
    expect(dispatch).not.toHaveBeenCalled();
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-10-14T01:00:00Z'));
    const result = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${id}/run`, headers: { cookie } });
    expect(result.statusCode).toBe(200);
    expect(result.json().run.status).toBe('success');
    expect(getDb().prepare('SELECT daily_paused_until FROM scheduled_tasks WHERE id = ?').get(id)).toEqual({ daily_paused_until: null });
  });

  it('rechecks a daily cutoff crossed while reading fresh quota before dispatch', async () => {
    let now = Date.parse('2026-10-13T09:59:59Z');
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie }, payload: {
      project_id: 'project-1', name: 'Cutoff race', prompt: 'inspect', schedule_kind: 'interval', schedule_value: '30', timezone: 'Asia/Shanghai',
      target_type: 'new', new_mode: 'session', new_cli_type: 'codex',
      daily_stop_conditions: { operator: 'or', conditions: [{ type: 'quota_below', value: 20 }, { type: 'time_after', value: '18:00' }] },
    } });
    expect(created.statusCode).toBe(200);
    quota.readCodexWeeklyQuota.mockImplementation(async () => { now += 2_000; return { remainingPercent: 65 }; });
    const result = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${created.json().task.id}/run`, headers: { cookie } });
    expect(result.json().run.status).toBe('skipped');
    expect(manager.createSession).not.toHaveBeenCalled();
    expect(getDb().prepare('SELECT enabled,consecutive_failures,daily_paused_until FROM scheduled_tasks WHERE id = ?').get(created.json().task.id))
      .toEqual({ enabled: 1, consecutive_failures: 0, daily_paused_until: '2026-10-13T16:00:00.000Z' });
  });

  it('persists daily windows, validates them and recalculates the next run when edited', async () => {
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie }, payload: {
      project_id: 'project-1', name: 'Windowed', prompt: 'inspect', schedule_kind: 'interval', schedule_value: '30',
      timezone: 'UTC', target_type: 'new', new_mode: 'session', new_cli_type: 'claude',
      daily_start_time: '09:00', daily_end_time: '18:00',
    } });
    expect(created.statusCode).toBe(200);
    const task = created.json().task;
    expect(task).toMatchObject({ daily_start_time: '09:00', daily_end_time: '18:00', daily_stop_at: null });
    const next = new Date(task.next_run_at);
    expect(next.getUTCHours()).toBeGreaterThanOrEqual(9);
    expect(next.getUTCHours()).toBeLessThan(18);
    expect(next.getUTCMinutes() % 30).toBe(0);

    const changed = await app.inject({ method: 'PATCH', url: `/api/scheduled-tasks/${task.id}`, headers: { cookie }, payload: {
      daily_start_time: '20:00', daily_end_time: '22:00',
    } });
    expect(changed.statusCode).toBe(200);
    expect(new Date(changed.json().task.next_run_at).getUTCHours()).toBeGreaterThanOrEqual(20);
    expect(new Date(changed.json().task.next_run_at).getUTCHours()).toBeLessThan(22);

    for (const payload of [{ daily_end_time: null }, { daily_end_time: '20:00' }, { schedule_kind: 'daily', schedule_value: '09:00' }]) {
      expect((await app.inject({ method: 'PATCH', url: `/api/scheduled-tasks/${task.id}`, headers: { cookie }, payload })).statusCode).toBe(400);
    }
  });

  it('skips a missed run outside the window and resumes next day without disabling or counting failures', async () => {
    getDb().prepare(`INSERT INTO sessions (id,project_id,task,status,mode,created_by_user_id) VALUES ('window-tab','project-1','Work','running','session',?)`).run(ownerId);
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie }, payload: {
      project_id: 'project-1', name: 'Windowed', prompt: 'inspect', schedule_kind: 'interval', schedule_value: '30',
      timezone: 'UTC', target_type: 'existing', target_session_id: 'window-tab',
      daily_start_time: '09:00', daily_end_time: '18:00', max_consecutive_failures: 1,
    } });
    const id = created.json().task.id;
    const day = new Date().toISOString().slice(0, 10);
    const afterEnd = Date.parse(`${day}T18:01:00Z`);
    const tomorrow = new Date(afterEnd + 24 * 60 * 60_000).toISOString().slice(0, 10);
    const nextMorning = `${tomorrow}T09:00:00.000Z`;
    getDb().prepare('UPDATE scheduled_tasks SET next_run_at = ? WHERE id = ?').run(`${day}T17:30:00.000Z`, id);
    vi.spyOn(Date, 'now').mockReturnValue(afterEnd);
    await tickScheduledTasks(afterEnd);
    expect(dispatch).not.toHaveBeenCalled();
    expect(getDb().prepare('SELECT enabled,next_run_at,consecutive_failures FROM scheduled_tasks WHERE id = ?').get(id)).toEqual({ enabled: 1, next_run_at: nextMorning, consecutive_failures: 0 });

    managedTarget('window-tab');
    vi.mocked(Date.now).mockReturnValue(Date.parse(nextMorning) + 15000);
    await tickScheduledTasks(Date.now());
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith('window-tab', 'inspect'));
    await vi.waitFor(() => expect(getDb().prepare('SELECT last_status FROM scheduled_tasks WHERE id = ?').get(id)).toEqual({ last_status: 'success' }));
    expect(getDb().prepare('SELECT enabled,next_run_at FROM scheduled_tasks WHERE id = ?').get(id)).toEqual({ enabled: 1, next_run_at: `${tomorrow}T09:30:00.000Z` });
  });

  it('does not dispatch or count a failure when quota preflight crosses the daily end', async () => {
    const day = new Date().toISOString().slice(0, 10);
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(`${day}T17:59:55Z`));
    const created = await app.inject({ method: 'POST', url: '/api/scheduled-tasks', headers: { cookie }, payload: {
      project_id: 'project-1', name: 'Window guard', prompt: 'work', schedule_kind: 'interval', schedule_value: '30',
      timezone: 'UTC', target_type: 'new', new_mode: 'session', new_cli_type: 'codex',
      daily_start_time: '09:00', daily_end_time: '18:00', quota_remaining_below: 20, max_consecutive_failures: 1,
    } });
    expect(created.statusCode).toBe(200);
    quota.readCodexWeeklyQuota.mockImplementationOnce(async () => {
      vi.mocked(Date.now).mockReturnValue(Date.parse(`${day}T18:00:00Z`));
      return { remainingPercent: 65 };
    });
    const id = created.json().task.id;
    const result = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${id}/run`, headers: { cookie } });
    expect(result.statusCode).toBe(409);
    expect(result.json().run.status).toBe('skipped');
    expect(manager.createSession).not.toHaveBeenCalled();
    expect(getDb().prepare('SELECT enabled,consecutive_failures FROM scheduled_tasks WHERE id = ?').get(id)).toEqual({ enabled: 1, consecutive_failures: 0 });
  });

  it('creates, pauses, lists, and deletes a project schedule', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: {
        project_id: 'project-1', name: 'Morning review', prompt: 'Review open changes',
        schedule_kind: 'daily', schedule_value: '09:30', timezone: 'Asia/Taipei',
        target_type: 'new', new_mode: 'session', new_cli_type: 'codex', enabled: true,
        max_successful_runs: 10, quota_remaining_below: 20,
        max_consecutive_failures: 3, stop_at: '2099-08-20T03:00:00.000Z', daily_stop_time: '18:30',
      },
    });
    expect(created.statusCode).toBe(200);
    const taskId = created.json().task.id as string;
    expect(created.json().task).toMatchObject({
      user_id: ownerId,
      name: 'Morning review',
      enabled: 1,
      new_cli_type: 'codex',
      max_successful_runs: 10,
      quota_remaining_below: 20,
      max_consecutive_failures: 3,
      daily_stop_time: '18:30',
    });
    expect(created.json().task.next_run_at).toEqual(expect.any(String));
    expect(created.json().task.daily_stop_at).toEqual(expect.any(String));

    const paused = await app.inject({
      method: 'PATCH', url: `/api/scheduled-tasks/${taskId}`, headers: { cookie }, payload: { enabled: false },
    });
    expect(paused.statusCode).toBe(200);
    expect(paused.json().task).toMatchObject({ enabled: 0, next_run_at: null });

    const listed = await app.inject({
      method: 'GET', url: '/api/scheduled-tasks?view=full&project_id=project-1', headers: { cookie },
    });
    expect(listed.json().tasks.map((task: { id: string }) => task.id)).toEqual([taskId]);

    expect((await app.inject({
      method: 'DELETE', url: `/api/scheduled-tasks/${taskId}`, headers: { cookie },
    })).statusCode).toBe(200);
  });

  it('returns the live Codex weekly quota and rejects quota guards for Claude targets', async () => {
    const globalResponse = await app.inject({
      method: 'GET', url: '/api/agent-quota/codex', headers: { cookie },
    });
    expect(globalResponse.statusCode).toBe(200);
    expect(globalResponse.json().quota).toMatchObject({ remainingPercent: 65, windowDurationMins: 10_080 });

    const response = await app.inject({
      method: 'GET', url: '/api/scheduled-tasks/agent-quota?project_id=project-1&agent_id=codex', headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().quota).toMatchObject({ remainingPercent: 65, windowDurationMins: 10_080 });

    const rejected = await app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: {
        project_id: 'project-1', name: 'Claude guarded', prompt: 'work', schedule_kind: 'daily',
        schedule_value: '09:00', timezone: 'UTC', target_type: 'new', new_mode: 'session',
        new_cli_type: 'claude', quota_remaining_below: 20,
      },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error).toMatch(/不支持额度条件/);
  });

  it('rejects another user\'s tab and sends a manual run only to the owner tab', async () => {
    const insert = getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES (?, 'project-1', 'Agent', 'running', 'session', 'claude', ?)
    `);
    insert.run('owner-tab', ownerId);
    insert.run('other-tab', otherId);

    const denied = await app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: {
        project_id: 'project-1', name: 'Bad target', prompt: 'hello', schedule_kind: 'interval',
        schedule_value: '60', timezone: 'UTC', target_type: 'existing', target_session_id: 'other-tab',
      },
    });
    expect(denied.statusCode).toBe(400);
    expect(denied.json().error).toMatch(/不属于当前用户/);

    const created = await app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: {
        project_id: 'project-1', name: 'Ping agent', prompt: 'run the checks', schedule_kind: 'interval',
        schedule_value: '60', timezone: 'UTC', target_type: 'existing', target_session_id: 'owner-tab',
        inactive_policy: 'resume',
      },
    });
    const taskId = created.json().task.id as string;
    managedTarget('owner-tab','claude');

    const run = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${taskId}/run`, headers: { cookie } });
    expect(run.statusCode).toBe(200);
    expect(run.json().run).toMatchObject({ status: 'success', session_id: 'owner-tab' });
    expect(dispatch.mock.calls).toEqual([['owner-tab','run the checks']]);

    const history = await app.inject({
      method: 'GET', url: `/api/scheduled-tasks/${taskId}/runs?view=full`, headers: { cookie },
    });
    expect(history.json().runs[0]).toMatchObject({ status: 'success', session_id: 'owner-tab', trigger: 'manual' });
  });


  function dueTasks(count=1) {
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('target','project-1','Work','running','session','claude',?)").run(ownerId);
    managedTarget('target','claude');
    const now=Date.now();
    const insert=getDb().prepare("INSERT INTO scheduled_tasks(id,user_id,project_id,name,prompt,schedule_kind,schedule_value,target_type,target_session_id,next_run_at,missed_policy,max_consecutive_failures) VALUES (?,?,'project-1','test','test','interval','10','existing','target',?,'skip',1)");
    for(let i=0;i<count;i++) insert.run('due'+i,ownerId,new Date(now).toISOString());
    return now;
  }

  it('keeps uncertain native delivery out of failure guards',async()=>{
    dueTasks();
    dispatch.mockRejectedValueOnce(new AgentSubmissionError('unknown receipt','unknown'));
    await app.inject({method:'POST',url:'/api/scheduled-tasks/due0/run',headers:{cookie}});
    expect(getDb().prepare('SELECT enabled,last_status,consecutive_failures FROM scheduled_tasks').get()).toEqual({enabled:1,last_status:'unknown',consecutive_failures:0});
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('rejects shell schedules even when the creator can execute programs',async()=>{
    const data={project_id:'project-1', name:'Fixture',prompt:'run',schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC'};
    getDb().prepare("INSERT INTO sessions(id,project_id,task,mode,status,created_by_user_id) VALUES('legacy','project-1','Shell','terminal','running',?)").run(ownerId);
    for(const target of [{target_type:'existing',target_session_id:'legacy'},{target_type:'new',new_mode:'terminal'}]){
      const result=await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{...data,...target}});
      expect(result.statusCode).toBe(400);
    }
    expect(getDb().prepare('SELECT count(*) FROM scheduled_tasks').pluck().get()).toBe(0);
  });

  it('rejects a legacy independent shell schedule before creating a session',async()=>{
    dueTasks();
    getDb().exec("UPDATE scheduled_tasks SET target_type='new',target_session_id=NULL,new_mode='terminal'");
    await app.inject({method:'POST',url:'/api/scheduled-tasks/due0/run',headers:{cookie}});
    expect(getDb().prepare('SELECT status FROM scheduled_task_runs').get()).toEqual({status:'failed'});
    expect(manager.createSession).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('separates interruption before dispatch from possible side effects',()=>{
    dueTasks(2);
    getDb().exec(`UPDATE scheduled_tasks SET enabled=0;
      INSERT INTO scheduled_task_runs(id,task_id,trigger,scheduled_for,status,discovered_at,dispatch_started_at)
      VALUES('a','due0','scheduled','now','running','now',NULL),('b','due1','scheduled','now','running','now','now')`);
    const stop=startScheduledTaskScheduler();
    try {
      expect(getDb().prepare('SELECT status FROM scheduled_task_runs ORDER BY id').all()).toEqual([{status:'skipped'},{status:'unknown'}]);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {stop();}
  });

  it('rolls back the scheduled claim if its run cannot be recorded',async()=>{
    const now=dueTasks();
    getDb().exec("CREATE TRIGGER refuse BEFORE INSERT ON scheduled_task_runs BEGIN SELECT RAISE(ABORT,'test abort'); END");
    await tickScheduledTasks(now).catch(()=>{});
    expect(getDb().prepare('SELECT next_run_at FROM scheduled_tasks').get()).toEqual({next_run_at:new Date(now).toISOString()});
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([80,81,200])('drains %d simultaneous due decisions in bounded groups',async count=>{
    vi.spyOn(Date,'now').mockReturnValue(Date.parse('2099-10-01T10:00Z'));
    dueTasks(count);
    getDb().prepare("UPDATE scheduled_tasks SET timezone='UTC',start_conditions=?,condition_unmet_policy='skip'").run(JSON.stringify({operator:'and',conditions:[{type:'time_range',value:{start:'02:00',end:'03:00'}}]}));
    await tickScheduledTasks(Date.now());
    expect(getDb().prepare("SELECT count(*) n FROM scheduled_task_runs WHERE status='skipped'").get()).toEqual({n:count});
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('resumes a burst as slots free up without waiting for another 15-second poll', async () => {
    dueTasks(81);
    vi.useFakeTimers();
    const stop = startScheduledTaskScheduler();
    try {
      await vi.advanceTimersByTimeAsync(6000);
      expect(getDb().prepare("SELECT status, count(*) n FROM scheduled_task_runs GROUP BY status").all())
        .toEqual([{status:'success',n:81}]);
      expect(dispatch).toHaveBeenCalledTimes(81);
    } finally {
      stop();
      vi.useRealTimers();
    }
  });

  it('guards the original input and receipt while dispatching',async()=>{
    dueTasks();
    let release!:()=>void;
    dispatch.mockImplementationOnce(()=>new Promise<boolean>(resolve=>{release=()=>resolve(true);}));
    const url='/api/scheduled-tasks/due0';
    await app.inject({method:'POST',url:url+'/run?background=true',headers:{cookie}});
    const responses=await Promise.all([app.inject({method:'PATCH',url,headers:{cookie},payload:{prompt:'changed'}}),app.inject({method:'DELETE',url,headers:{cookie}})]);
    await vi.waitFor(()=>expect(dispatch).toHaveBeenCalledOnce());
    release();
    await vi.waitFor(()=>expect(scheduleBusy('due0')).toBe(false));
    expect(responses.map(r=>r.statusCode)).toEqual([409,409]);
  });

  it('counts final failures separately from accepted queue entries',async()=>{
    dueTasks();
    const change=await app.inject({method:'PATCH',url:'/api/scheduled-tasks/due0',headers:{cookie},payload:{daily_stop_conditions:{operator:'or',conditions:[{type:'execution_failures_today',value:1}]}}});
    expect(change.statusCode).toBe(200);
    getDb().prepare("INSERT INTO scheduled_task_runs(id,task_id,trigger,scheduled_for,status,execution) VALUES ('past','due0','scheduled','now','queued',?)").run(JSON.stringify({state:'failed'}));
    await tickScheduledTasks();
    expect((getDb().prepare('SELECT daily_paused_until FROM scheduled_tasks').get() as any).daily_paused_until).toBeTruthy();
  });

  it('claims a due occurrence once and advances its next run before executing', async () => {
    getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('scheduled-tab', 'project-1', 'Work', 'running', 'session', 'codex', ?)
    `).run(ownerId);
    const created = await app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: {
        project_id: 'project-1', name: 'Due task', prompt: 'continue', schedule_kind: 'interval',
        schedule_value: '10', timezone: 'UTC', target_type: 'existing', target_session_id: 'scheduled-tab',
      },
    });
    const taskId = created.json().task.id as string;
    getDb().prepare('UPDATE scheduled_tasks SET next_run_at = ? WHERE id = ?')
      .run('2026-08-13T00:00:00.000Z', taskId);
    managedTarget('scheduled-tab');

    await tickScheduledTasks(Date.parse('2026-08-13T00:01:00Z'));
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledWith('scheduled-tab', 'continue'));
    await vi.waitFor(() => expect(
      (getDb().prepare('SELECT last_status FROM scheduled_tasks WHERE id = ?').get(taskId) as any).last_status,
    ).toBe('success'));

    const row = getDb().prepare('SELECT next_run_at, last_status FROM scheduled_tasks WHERE id = ?').get(taskId) as any;
    expect(row.next_run_at).toBe('2026-08-13T00:10:00.000Z');
    expect(row.last_status).toBe('success');
    expect((getDb().prepare('SELECT COUNT(*) AS count FROM scheduled_task_runs WHERE task_id = ?').get(taskId) as any).count).toBe(1);
  });

  it('stops before sending when weekly Codex quota is below the configured floor', async () => {
    getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('codex-tab', 'project-1', 'Work', 'running', 'session', 'codex', ?)
    `).run(ownerId);
    const created = await app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: {
        project_id: 'project-1', name: 'Quota guarded', prompt: 'continue', schedule_kind: 'interval',
        schedule_value: '10', timezone: 'UTC', target_type: 'existing', target_session_id: 'codex-tab',
        quota_remaining_below: 70,
      },
    });
    const taskId = created.json().task.id as string;

    const run = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${taskId}/run`, headers: { cookie } });
    expect(run.statusCode).toBe(409);
    expect(run.json().run).toMatchObject({ status: 'stopped' });
    expect(dispatch).not.toHaveBeenCalled();
    const row = getDb().prepare(`
      SELECT enabled, next_run_at, last_quota_remaining, stop_reason FROM scheduled_tasks WHERE id = ?
    `).get(taskId) as any;
    expect(row).toMatchObject({ enabled: 0, next_run_at: null, last_quota_remaining: 65 });
    expect(row.stop_reason).toMatch(/低于 70%/);
  });

  it('stops after the configured successful-run and failure thresholds', async () => {
    getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('limit-tab', 'project-1', 'Work', 'running', 'session', 'codex', ?)
    `).run(ownerId);
    managedTarget('limit-tab');
    const successTask = await app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: {
        project_id: 'project-1', name: 'One shot', prompt: 'continue', schedule_kind: 'daily',
        schedule_value: '09:00', timezone: 'UTC', target_type: 'existing', target_session_id: 'limit-tab',
        max_successful_runs: 1,
      },
    });
    const successId = successTask.json().task.id as string;
    expect((await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${successId}/run`, headers: { cookie } })).statusCode).toBe(200);
    expect(getDb().prepare('SELECT enabled, successful_runs, stop_reason FROM scheduled_tasks WHERE id = ?').get(successId))
      .toMatchObject({ enabled: 0, successful_runs: 1, stop_reason: '已成功派发 1 次' });

    getDb().prepare("UPDATE scheduled_tasks SET stop_reason = '已完成 1 次成功执行' WHERE id = ?").run(successId);
    const schedules = await app.inject({ url: '/api/scheduled-tasks?view=full&project_id=project-1', headers: { cookie } });
    expect(schedules.json().tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: successId, stop_reason: '已成功派发 1 次' }),
    ]));

    dispatch.mockRejectedValue(new AgentSubmissionError('failure','rejected'));
    const failureTask = await app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: {
        project_id: 'project-1', name: 'Fail once', prompt: 'continue', schedule_kind: 'daily',
        schedule_value: '09:00', timezone: 'UTC', target_type: 'existing', target_session_id: 'limit-tab',
        max_consecutive_failures: 1,
      },
    });
    const failureId = failureTask.json().task.id as string;
    expect((await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${failureId}/run`, headers: { cookie } })).statusCode).toBe(409);
    const failed = getDb().prepare('SELECT enabled, consecutive_failures, stop_reason FROM scheduled_tasks WHERE id = ?').get(failureId) as any;
    expect(failed).toMatchObject({ enabled: 0, consecutive_failures: 1 });
    expect(failed.stop_reason).toMatch(/连续失败 1 次/);
  });

  it('expires an enabled task at its absolute stop time without sending', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: {
        project_id: 'project-1', name: 'Deadline', prompt: 'continue', schedule_kind: 'daily',
        schedule_value: '09:00', timezone: 'UTC', target_type: 'new', new_mode: 'session',
        new_cli_type: 'claude', stop_at: '2099-01-01T00:00:00.000Z',
      },
    });
    const taskId = created.json().task.id as string;
    getDb().prepare('UPDATE scheduled_tasks SET stop_at = ? WHERE id = ?')
      .run('2026-08-13T00:00:00.000Z', taskId);

    await tickScheduledTasks(Date.parse('2026-08-13T00:01:00.000Z'));
    const row = getDb().prepare('SELECT enabled, next_run_at, stopped_at, stop_reason FROM scheduled_tasks WHERE id = ?').get(taskId) as any;
    expect(row).toMatchObject({ enabled: 0, next_run_at: null, stopped_at: '2026-08-13T00:01:00.000Z' });
    expect(row.stop_reason).toMatch(/截止时间/);
    expect(manager.createSession).not.toHaveBeenCalled();
  });

  it('stops an enabled task at its next daily stop time without sending', async () => {
    const created = await app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: {
        project_id: 'project-1', name: 'Daily cutoff', prompt: 'continue', schedule_kind: 'interval',
        schedule_value: '10', timezone: 'Asia/Taipei', target_type: 'new', new_mode: 'session',
        new_cli_type: 'claude', daily_stop_time: '18:30',
      },
    });
    expect(created.statusCode).toBe(200);
    const taskId = created.json().task.id as string;
    expect(created.json().task.daily_stop_at).toEqual(expect.any(String));
    getDb().prepare('UPDATE scheduled_tasks SET daily_stop_at = ? WHERE id = ?')
      .run('2026-08-13T00:00:00.000Z', taskId);

    await tickScheduledTasks(Date.parse('2026-08-13T00:01:00.000Z'));
    const row = getDb().prepare('SELECT enabled, next_run_at, stopped_at, stop_reason FROM scheduled_tasks WHERE id = ?').get(taskId) as any;
    expect(row).toMatchObject({ enabled: 0, next_run_at: null, stopped_at: '2026-08-13T00:01:00.000Z' });
    expect(row.stop_reason).toMatch(/每日停止时间（18:30，Asia\/Taipei）/);
    expect(manager.createSession).not.toHaveBeenCalled();
  });

  it('stops permanently when an existing target is unavailable and the guard is enabled', async () => {
    getDb().prepare(`
      INSERT INTO sessions (id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES ('missing-tab', 'project-1', 'Work', 'running', 'session', 'codex', ?)
    `).run(ownerId);
    const created = await app.inject({
      method: 'POST', url: '/api/scheduled-tasks', headers: { cookie },
      payload: {
        project_id: 'project-1', name: 'Target guarded', prompt: 'continue', schedule_kind: 'daily',
        schedule_value: '09:00', timezone: 'UTC', target_type: 'existing', target_session_id: 'missing-tab',
        stop_on_target_unavailable: true,
      },
    });
    const taskId = created.json().task.id as string;
    manager.getSession.mockReturnValue(null);

    const run = await app.inject({ method: 'POST', url: `/api/scheduled-tasks/${taskId}/run`, headers: { cookie } });
    expect(run.statusCode).toBe(409);
    const stopped = getDb().prepare('SELECT enabled, stop_reason FROM scheduled_tasks WHERE id = ?').get(taskId) as any;
    expect(stopped.enabled).toBe(0);
    expect(stopped.stop_reason).toMatch(/目标 agent 不可用/);
  });
});
