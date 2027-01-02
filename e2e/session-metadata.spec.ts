import {registerStatisticsCodec} from '../server/src/db/statistics-storage';
import {attachStatistics,statisticsSchema} from '../server/src/db/statistics-database';
import { expect, test, type Page } from '@playwright/test';
import type { Locator } from '@playwright/test';
import { appendFileSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

test.use({timezoneId:'Asia/Taipei'});
test.afterEach(({page})=>page.unrouteAll({behavior:'wait'}));

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const root = join(process.cwd(), '.test-data/e2e');
const start = Date.parse('2026-11-20T09:00:00Z');
const executionUsageLabel = '执行用量（已计入本段）';
const at = (seconds: number) => new Date(start + seconds * 1000).toISOString();
const record = (seconds: number, type: string, payload: object) =>
  JSON.stringify({type, timestamp:at(seconds), payload})+'\n';
const event = (seconds: number, type: string, payload: object) => record(seconds,'event_msg',{type,...payload});
const message = (seconds: number, id: string, role: 'user' | 'assistant', text: string, phase?: string) =>
  record(seconds,'response_item',{type:'message',id,role,phase,content:[{type:role==='user'?'input_text':'output_text',text}]});
const request = (seconds: number, turn: string, response_id: string, input: number, cached: number) =>
  record(seconds,'token_usage_record',{turn_id:turn,response_id,usage:{
    total_tokens:input+20,input_tokens:input,cached_input_tokens:cached,output_tokens:20,reasoning_output_tokens:5,
  }});
const read = async (page: Page, path: string) => {
  const response = await page.request.get(path);
  expect(response.ok()).toBeTruthy();
  return response.json();
};

async function setup(page: Page, agent: 'codex' | 'claude', status: 'detached' | 'completed') {
  const auth=await read(page,'/api/auth/status');
  const login=await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  });
  expect(login.ok()).toBeTruthy();
  const {user}=await login.json();
  const nativeId=randomUUID(),id='stats-'+nativeId;
  const path=join(root,id);mkdirSync(path,{recursive:true});
  const {project}=await(await page.request.post('/api/projects',{data:{name:'元信息验收 '+agent,path}})).json();
  const db=new Database(join(root,'agentmanager.db'));
  try {
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,codex_session_id,claude_session_id,created_by_user_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(id,project.id,'元信息测试',status,'session',agent,agent,nativeId,agent==='codex'?nativeId:null,agent==='claude'?nativeId:null,user.id);
  } finally {db.close();}
  const directory=agent==='codex'?join(root,'home/.codex/sessions'):join(root,'home/.claude/projects',path.replace(/[^a-zA-Z0-9]/g,'-'));
  mkdirSync(directory,{recursive:true});
  const log=join(directory, agent==='codex'?'rollout-'+nativeId+'.jsonl':nativeId+'.jsonl');
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{
    projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'project-'+project.id,
  }}});
  await page.request.put('/api/user-state/'+encodeURIComponent('project:'+project.id),{data:{value:{
    terminalInstances:[{id,label:'统计验收'}],activeTerminalId:id,explorerInstances:[],hiddenSessionIds:[],
  }}});
  if(status==='detached') {
    // These fixtures expose a native log and stream without a terminal worker.
    await page.route('**/api/sessions**',async route=>{
      const pathname=new URL(route.request().url()).pathname;
      if(route.request().method()!=='GET'||(pathname!=='/api/sessions'&&pathname!=='/api/sessions/'+id))return route.continue();
      const response=await route.fetch();
      if(!response.ok())return route.fulfill({response});
      const data=await response.json();
      const keepDetached=(row:{id:string;status:string})=>row.id===id?{...row,status:'detached'}:row;
      if(data.session)data.session=keepDetached(data.session);
      if(Array.isArray(data.sessions))data.sessions=data.sessions.map(keepDetached);
      return route.fulfill({response,json:data});
    });
  }
  return {nativeId,id,log,api:'/api/sessions/'+id,chat:page.getByRole('region',{name:'会话对话'}).filter({visible:true})};
}

function tokenCell(row: Locator, amount: string) {
  return row.getByRole('cell', { name: new RegExp(`^${amount}(?: \\([^)]*\\))?$`) });
}

test('restores split Claude thinking after reload and uses secondary text colors in both themes',async({page})=>{
  const session=await setup(page,'claude','completed');
  const line=(seconds:number,uuid:string,type:string,fields:object)=>JSON.stringify({uuid,type,timestamp:at(seconds),message:{role:type,...fields}})+'\n';
  writeFileSync(session.log,
    line(1,'user','user',{content:'核对项目'})+
    line(2,'reasoning','assistant',{id:'answer',stop_reason:'end_turn',content:[{type:'thinking',thinking:'先核对文件。\n\n再看输出。'}]})+
    line(3,'answer','assistant',{id:'answer',stop_reason:'end_turn',content:[{type:'text',text:'检查完成。'}]}));
  await page.goto('/');
  const final=session.chat.locator('.session-chat-message[data-phase="final"]');
  const summary=final.getByLabel('Claude 的思考过程');
  const answer=final.getByText('检查完成。',{exact:true});
  await expect(summary).toBeVisible();
  await expect(answer).toBeVisible();
  expect((await summary.boundingBox())!.y).toBeLessThan((await answer.boundingBox())!.y);
  await expect(summary).toHaveCSS('color','rgb(101, 95, 86)');
  await summary.click();
  const dialog=page.getByRole('dialog',{name:'Claude 的思考过程'});
  const body=dialog.locator('.session-chat-thinking-body');
  await expect(body).toBeVisible();
  expect(await body.textContent()).toBe('先核对文件。\n再看输出。');
  await expect(body).toHaveCSS('color',await dialog.evaluate(el=>getComputedStyle(el).color));
  await page.reload();
  await expect(summary).toBeVisible();
  await expect(body).toBeHidden();
  await page.mouse.move(0,0);
  await page.evaluate(()=>{document.documentElement.dataset.theme='midnight';});
  await expect(session.chat).toHaveCSS('background-color', 'rgb(30, 29, 27)');
  await expect(summary).toHaveCSS('color','rgb(195, 187, 176)');
  await expect(answer).not.toHaveCSS('color','rgb(195, 187, 176)');
  await summary.click();
  await expect(body).toHaveText('先核对文件。 再看输出。');
  await page.mouse.click(5,5);
  await expect(dialog).toBeHidden();
});

test('streams per-part USD-equivalent estimates as Codex token usage grows',async({page})=>{
  const session=await setup(page,'codex','detached');
  const usage=(seconds:number,total:number)=>event(seconds,'token_count',{turn_id:'priced-live',info:{
    total_token_usage:{total_tokens:total,input_tokens:total*10/11,cached_input_tokens:total*9/11,output_tokens:total/11,reasoning_output_tokens:total/110},
    last_token_usage:{total_tokens:1100000,input_tokens:1000000,cached_input_tokens:900000,output_tokens:100000,reasoning_output_tokens:10000},
  }});
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+event(1,'task_started',{turn_id:'priced-live'})+
    record(2,'turn_context',{turn_id:'priced-live',model:'gpt-6.2-sol',service_tier:'default'})+
    message(3,'priced-progress','assistant','正在执行模型请求','commentary'));
  await page.routeWebSocket('**/conversation/stream*',route=>route.connectToServer());
  await page.goto('/');
  await expect(session.chat.getByText('正在执行模型请求',{exact:true})).toBeVisible();
  appendFileSync(session.log,usage(4,1100000));
  const live=session.chat.locator('.session-chat-progress summary .session-chat-message-statistics');
  await expect(live).toContainText('1.1M (2.08 | 90.00%)｜100K (0.40)｜900K (0.18 | 90%)｜10K (0.15)｜100K (1.50)');
  appendFileSync(session.log,usage(5,2200000));
  await expect(live).toContainText('2.2M (4.16 | 90.00%)｜200K (0.80)｜1.8M (0.36 | 90%)｜20K (0.30)｜200K (3.00)');
  appendFileSync(session.log,message(6,'priced-final','assistant','计费统计完成','final_answer')+event(7,'task_complete',{turn_id:'priced-live'}));
  await expect(session.chat.getByText('计费统计完成',{exact:true})).toBeVisible();
});

test('shows the same persisted Codex estimates, request intervals and dated cache incident after live append and reconnect',async({page},testInfo)=>{
  const session=await setup(page,'codex','detached');
  // The browser is ahead. The same Beijing timestamps and native IDs must survive the skew.
  await page.clock.setFixedTime(start+90_500);
  await page.route('**/api/settings',async route=>{
    const response=await route.fetch(),json=await response.json();
    if(route.request().method()==='GET')json.server_time=start;
    await route.fulfill({response,json});
  });
  const prefix=record(0,'session_meta',{id:session.nativeId,cwd:join(root,session.id)})+
    event(1,'task_started',{turn_id:'turn-1'})+record(2,'turn_context',{turn_id:'turn-1',model:'gpt-6.1-sol',service_tier:'default'})+
    message(3,'input-1','user','查询第一问')+message(4,'progress-1','assistant','正在核对','commentary')+
    record(5,'response_item',{type:'function_call',call_id:'tool-a'})+
    record(6,'response_item',{type:'function_call',call_id:'tool-b'})+
    request(7,'turn-1','request-1',10000,9800)+
    message(8,'final-1','assistant','第一问答复','final_answer')+request(9,'turn-1','request-2',11000,10000)+
    event(10,'task_complete',{turn_id:'turn-1'});
  const second=(cached: number)=>record(980,'compacted',{message:'已压缩旧上下文'})+
    event(991,'task_started',{turn_id:'turn-2'})+record(992,'turn_context',{turn_id:'turn-2',model:'gpt-6.1-terra',service_tier:'priority'})+
    message(993,'input-2','user','查询第二问')+message(994,'final-2','assistant','第二问答复','final_answer')+
    request(995,'turn-2','request-3',10000,cached)+request(995,'turn-2','request-3',10000,cached)+
    event(996,'task_complete',{turn_id:'turn-2'});
  writeFileSync(session.log,prefix);
  let connections=0;
  await page.routeWebSocket('**/conversation/stream*',route=>{connections++;route.connectToServer();});
  await page.setViewportSize({width:1200,height:900});
  await page.goto('/');
  await expect(session.chat.getByText('第一问答复',{exact:true})).toBeVisible();
  await expect.poll(()=>connections).toBeGreaterThan(0);
  expect(await session.chat.locator('[data-cache-drop-id]').count()).toBe(0);
  appendFileSync(session.log,second(0));
  const incident=session.chat.locator('[data-cache-drop-id]');
  await expect(incident).toHaveCount(1);
  await expect(incident).toContainText('11K ｜ 10K (90.91%)');
  await expect(incident).toContainText('10K ｜ 0 (0.0%)');
  await expect(incident).toContainText('2026-11-20');
  const estimatedAmount=session.chat.getByLabel('agent 累计用量');
  await expect(estimatedAmount).toHaveAttribute('title',/31,060 tokens/);
  await expect(estimatedAmount).toHaveText(/^agent 累计 [<≈]?[\d,]+\.\d+(?:\*)?$/);
  const final=session.chat.locator('[data-phase=final]').filter({hasText:'第二问答复'});
  await expect(final.locator('.session-chat-message-statistics')).toContainText('1 round | 0 calls');
  await expect(incident.locator('button')).toHaveCount(0);
  await page.getByRole('button',{name:'会话详情',exact:true}).click();
  const details=page.getByRole('dialog',{name:'会话详情',exact:true});
  await expect(details.getByRole('tab',{name:'概览'})).toBeFocused();
  expect((await details.boundingBox())!.width).toBeGreaterThan(1000);
  await expect(details.getByRole('rowheader',{name:'用户输入 / 已完成问答'}).locator('..')).toContainText('2 / 2');
  await expect(details.getByRole('table',{name:'Token 用量'})).toContainText('31,060');
  await details.getByRole('tab',{name:'概览'}).press('ArrowRight');
  const cache=details.getByRole('table',{name:'缓存命中输入减少明细'});
  await expect(details.getByRole('heading',{name:'缓存命中输入减少（1 次）'})).toBeVisible();
  await expect(cache.locator('time')).toHaveText('2026-11-20 17:16:35');
  await expect(cache).toContainText('11K / 10K (90.91%)');
  await expect(cache).not.toContainText('请求 ID');
  await details.getByRole('tab',{name:'会话详情'}).click();
  const usage=details.getByRole('table',{name:'agent 用量'});
  await expect(usage.getByRole('columnheader')).toHaveText(['时间','总输入','缓存输入','未缓存输入','缓存率','推理','输出','总量','Round','Call','预估金额']);
  const firstRound=usage.locator('[data-interval-kind="final"]').filter({hasText:'21,040'});
  await expect(firstRound.getByRole('cell',{name:'2',exact:true})).toHaveCount(2);
  await firstRound.getByRole('button',{name:'展开轮次用量'}).click();
  const finalRow=usage.getByRole('row').filter({has:page.getByText('Final',{exact:true})});
  await expect(finalRow).toHaveAttribute('data-interval-depth','1');
  await expect(tokenCell(finalRow, '11,020')).toBeVisible();
  await expect(finalRow.getByRole('cell',{name:'0',exact:true})).toBeVisible();
  await expect(finalRow.getByRole('cell',{name:'1',exact:true})).toBeVisible();
  const progress=usage.locator('[data-interval-kind="progress"]');
  await expect(progress).toHaveCount(1);
  await expect(progress.getByText('Progress',{exact:true})).toBeVisible();
  await expect(usage.locator('[data-interval-depth="1"]').first()).toContainText('Final');
  await expect(finalRow.locator('time')).toHaveAttribute('datetime',at(8));
  await expect(finalRow.locator('time')).toHaveText('2026-11-20 17:00:08');
  await expect(progress.locator('time')).toHaveText('2026-11-20 17:00:07');
  await expect(progress.locator('time')).toHaveAttribute('datetime',at(7));
  await progress.getByRole('button',{name:'展开进展用量'}).click();
  const item=usage.locator('[data-interval-depth="2"]');
  await expect(item).toContainText('10,020');
  await expect(tokenCell(item, '200')).toHaveCount(1);
  await expect(item.getByRole('cell',{name:'98.00%',exact:true})).toBeVisible();
  const totalCell=tokenCell(item, '10,020');
  await expect(totalCell).toHaveCSS('white-space','nowrap');
  await expect(totalCell).toHaveCSS('text-align','right');
  const dates=await Promise.all([firstRound,progress,item].map(row=>row.locator('time').boundingBox()));
  expect(dates[1]!.x).toBeGreaterThan(dates[0]!.x);
  expect(dates[2]!.x).toBeGreaterThan(dates[1]!.x);
  await page.screenshot({path:testInfo.outputPath('metadata-tree.png')});
  await page.setViewportSize({width:390,height:844});
  await details.getByRole('tab',{name:'缓存异常'}).click();
  await expect(cache).toBeVisible();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
  await page.screenshot({path:testInfo.outputPath('metadata-narrow.png')});
  await details.getByRole('tab',{name:'会话详情'}).click();
  await expect(usage.locator('[data-interval-depth="2"]')).toContainText('10,020');
  const usageFrame=details.getByRole('region',{name:'agent 用量，可横向滚动查看全部列'});
  expect(await usageFrame.evaluate(node=>node.scrollWidth>node.clientWidth)).toBeTruthy();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
  await page.setViewportSize({width:1200,height:900});
  await details.getByRole('combobox',{name:'agent 用量统计维度'}).selectOption('model');
  await usage.getByRole('button',{name:'展开gpt-6.1-terra',exact:true}).click();
  await expect(usage.getByText('priority',{exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  const oldConnections=connections;
  await page.evaluate(()=>window.dispatchEvent(new Event('online')));
  await expect.poll(()=>connections).toBeGreaterThan(oldConnections);
  await expect(incident).toHaveCount(1);
  await page.reload();
  await expect(incident).toHaveCount(1);
  const history=await read(page,session.api+'/conversation');
  expect(history.metadata.totals).toMatchObject({requests:3,tool_calls:2,tool_rounds:1,tokens:{total_tokens:31060}});
  expect(history.cache_drops).toHaveLength(1);
  writeFileSync(session.log+'.corrected',prefix+second(10000));
  renameSync(session.log+'.corrected',session.log);
  await expect(incident).toHaveCount(0);
  await page.reload();
  await expect(session.chat.getByText('第二问答复',{exact:true})).toBeVisible();
  await expect(incident).toHaveCount(0);
});

test('Claude uses the same session details and persists request facts before removing history',async({page})=>{
  const session=await setup(page,'claude','completed');
  const entry=(timestamp:string, type:string, uuid:string, message:object)=>JSON.stringify({type,uuid,timestamp,message})+'\n';
  const usage={input_tokens:2000,cache_read_input_tokens:8000,cache_creation_input_tokens:1000,output_tokens:40};
  writeFileSync(session.log,entry(at(1),'user','u1',{role:'user',content:'Claude 请求'})+
    entry(at(3),'assistant','part',{role:'assistant',id:'cl-request',model:'claude-fixture',stop_reason:'end_turn',
      content:[{type:'text',text:'Claude 答复'}],usage}));
  const result=await read(page,session.api+'/conversation/metadata');
  expect(result.metadata.summary).toMatchObject({totals:{requests:1,cost:null,tokens:{input_tokens:11000,cached_input_tokens:8000,total_tokens:11040}}});
  await page.goto('/');
  await expect(session.chat.getByText('Claude 答复',{exact:true})).toBeVisible();
  await page.getByRole('button',{name:'会话详情',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'会话详情',exact:true});
  await expect(dialog.getByRole('rowheader',{name:'模型请求（Round）'}).locator('..')).toContainText('1');
  await dialog.getByRole('tab',{name:'会话详情'}).click();
  const usageTable=dialog.getByRole('table',{name:'agent 用量'});
  await expect(usageTable).toContainText('11,040');
  await dialog.getByRole('combobox',{name:'agent 用量统计维度'}).selectOption('model');
  await expect(usageTable.getByText('claude-fixture',{exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  expect((await page.request.delete(session.api+'/record')).ok()).toBeTruthy();
  expect((await page.request.get(session.api+'/conversation/metadata')).status()).toBe(404);
  const db=new Database(join(root,'agentmanager.db'),{readonly:true});
  try {
    // The standalone read-only connection only counts stored receipts and has no server decode functions.
    registerStatisticsCodec(db);
    attachStatistics(db);
    expect(db.prepare(`SELECT count(*) n FROM statistics_receipts r JOIN session_statistics_sources s
      ON s.source=r.source WHERE s.agent='claude' AND s.native_id=?`).get(session.nativeId)).toEqual({n:1});
  } finally {db.close();}
});

test('settles a split Claude Final as soon as its visible text arrives and restores usage on reload',async({page})=>{
  const session=await setup(page,'claude','completed');
  const entry=(seconds:number,type:string,uuid:string,message:object)=>
    JSON.stringify({timestamp:at(seconds),type,uuid,message})+'\n';
  const usage={input_tokens:4,cache_creation_input_tokens:563,cache_read_input_tokens:22321,output_tokens:694};
  const response={role:'assistant',id:'claude-final',model:'claude-fixture',stop_reason:'end_turn',usage};
  writeFileSync(session.log,entry(1,'user','input',{role:'user',content:'Read the receipt'})+
    entry(2,'assistant','thought',{...response,content:[{type:'thinking',thinking:'Check the receipt'}]}));
  await page.goto('/');
  await expect(session.chat.getByText('Read the receipt',{exact:true})).toBeVisible();
  await expect(session.chat.getByLabel('Claude 进展').getByLabel('Claude 的思考过程')).toBeAttached();
  const body={...response,content:[{type:'text',text:'The receipt is complete.'}]};
  appendFileSync(session.log,entry(3,'assistant','answer',body)+entry(4,'assistant','answer-echo',body));
  const final=session.chat.locator('[data-phase="final"]').filter({hasText:'The receipt is complete.'});
  const statistics=final.locator('.session-chat-message-statistics');
  await expect(final).toHaveCount(1);
  await expect(final.getByLabel('Claude 的思考过程')).toBeVisible();
  await expect(statistics).toHaveAttribute('title',/Total 23,582;/);
  await expect(statistics).toContainText('1 round | 0 calls');
  await expect(statistics).not.toContainText('记录不完整');
  await expect(statistics).toContainText('97.52%');
  await page.reload();
  await expect(final).toHaveCount(1);
  await expect(statistics).toHaveAttribute('title',/Total 23,582;/);
});

test('loads exact earlier intervals and pages through the corresponding lifecycle records',async({page,request:anonymous})=>{
  const session=await setup(page,'codex','completed');
  const turns=Array.from({length:28},(_,i)=>{
    const time=i*30,turn='turn-'+i;
    return event(time,'task_started',{turn_id:turn})+
      record(time+1,'turn_context',{turn_id:turn,model:'gpt-6.1-sol',service_tier:'default'})+
      message(time+2,'input-'+i,'user','问题 '+i)+
      message(time+3,'progress-'+i,'assistant','核对 '+i,'commentary')+
      record(time+4,'response_item',{type:'function_call',call_id:'tool-'+i})+
      request(time+5,turn,'progress-request-'+i,5000,4500)+
      message(time+6,'final-'+i,'assistant','答复 '+i,'final_answer')+
      request(time+7,turn,'final-request-'+i,10000,9000)+
      event(time+8,'task_complete',{turn_id:turn});
  });
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+turns.join(''));
  const metadataUrl=session.api+'/conversation/metadata';
  expect((await anonymous.get(metadataUrl)).status()).toBe(401);
  const usageUrl=session.api+'/conversation/usage-intervals';
  expect((await anonymous.get(usageUrl)).status()).toBe(401);
  expect((await page.request.get(usageUrl+'?parent=invalid')).status()).toBe(400);
  expect((await page.request.get(usageUrl+'?before=invalid')).status()).toBe(400);
  const {metadata}=await read(page,metadataUrl);
  expect(metadata.events).toHaveLength(50);
  expect(metadata.next_event).toBeTruthy();
  const {metadata:earlier}=await read(page,metadataUrl+'?event_before='+encodeURIComponent(metadata.next_event));
  expect(earlier.events).toHaveLength(7);
  expect(earlier.next_event).toBeNull();
  expect(new Set([...metadata.events,...earlier.events].map(event=>event.id)).size).toBe(57);
  await page.goto('/');
  await expect(session.chat.getByText('答复 27',{exact:true})).toBeVisible();
  const first=session.chat.locator('.session-chat-progress').filter({has:page.getByText('答复 0',{exact:true})});
  await expect(first).toHaveCount(0);
  const older=session.chat.getByRole('button',{name:'加载更早的对话'});
  await older.click();
  await expect(session.chat.getByText('答复 10',{exact:true})).toBeVisible();
  // Scrolling the first button into view can already load the last page.
  // Only request more while the oldest reply is absent.
  await expect(async () => {
    if (!await first.count()) await older.click({timeout:2000});
    await expect(first).toHaveCount(1,{timeout:2000});
  }).toPass({timeout:15000});
  const stats=first.locator('footer .session-chat-message-statistics');
  await expect(stats).toHaveAttribute('title',/Total 15,040/);
  await expect(stats).toContainText('2 rounds | 1 call');
});

test('shows retained interval pages and their details after a same-tab replacement and browser reload',async({page})=>{
  const session=await setup(page,'codex','completed');
  const turn=(i:number,final=true)=>{
    const time=i*10, id='turn-'+i;
    return event(time,'task_started',{turn_id:id})+
      record(time+1,'turn_context',{turn_id:id,model:'gpt-6.1-sol'})+
      message(time+2,'input-'+i,'user','问题 '+i)+
      message(time+3,'progress-'+i,'assistant','核对 '+i,'commentary')+
      request(time+4,id,'p-'+i,100+i,20)+
      (final ? message(time+5,'final-'+i,'assistant','答复 '+i,'final_answer')+
        request(time+6,id,'f-'+i,200+i,20)+event(time+7,'task_complete',{turn_id:id}) : '');
  };
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+
    Array.from({length:51},(_,i)=>turn(i+1)).join('')+turn(52,false));
  await read(page,session.api+'/conversation/metadata');
  const next=randomUUID();
  const oldSource=createHash('sha256').update(JSON.stringify(['codex','native',session.nativeId])).digest('hex').slice(0,32);
  const db=new Database(join(root,'agentmanager.db'));
  try {
    registerStatisticsCodec(db);
    attachStatistics(db);
    db.transaction(()=>{
      db.prepare(`INSERT INTO ${statisticsSchema(db,oldSource)}.session_tab_usage_sources SELECT id,?,parent_session_id,project_id,created_by_user_id FROM sessions WHERE id=?`)
        .run(oldSource,session.id);
      db.prepare('UPDATE sessions SET native_session_id=?,codex_session_id=? WHERE id=?').run(next,next,session.id);
    })();
  } finally {db.close();}
  unlinkSync(session.log);
  writeFileSync(join(root,'home/.codex/sessions','rollout-'+next+'.jsonl'),record(540,'session_meta',{id:next})+turn(55));
  await page.goto('/');
  const table=page.getByRole('table',{name:'agent 用量'});
  async function openDetails(){
    await page.getByRole('button',{name:'会话详情',exact:true}).click();
    await page.getByRole('tab',{name:'会话详情'}).click();
    await expect(tokenCell(table, '450')).toBeVisible();
    await expect(table.getByRole('button',{name:'展开历史未完成答复',exact:true})).toBeVisible();
  }
  await openDetails();
  const pageSize = page.getByRole('group',{name:'agent 用量分页'}).getByRole('combobox',{name:'每页条数'});
  await expect(pageSize).toHaveValue('50');
  await expect(table.locator('tr[data-interval-kind="final"]')).toHaveCount(49);
  await table.getByRole('button',{name:'展开历史未完成答复',exact:true}).click();
  await expect(tokenCell(table, '172')).toBeVisible();
  await pageSize.selectOption('all');
  await expect(table.locator('tr[data-interval-kind="final"]')).toHaveCount(52);
  const earliest=table.locator('tr[data-interval-kind="final"]').last();
  await earliest.getByRole('button',{name:'轮次用量'}).click();
  await expect(tokenCell(table, '221')).toBeVisible();
  await table.getByRole('button',{name:'总量排序',exact:true}).click();
  await expect(table.locator('tr[data-interval-depth="0"]').first()).toContainText('342');
  await table.getByRole('button',{name:'筛选总输入',exact:true}).click();
  const inputFilter=page.getByRole('dialog',{name:'总输入筛选'});
  await inputFilter.getByRole('spinbutton',{name:'总输入最大值'}).fill('305');
  await inputFilter.getByRole('button',{name:'筛选',exact:true}).click();
  await expect(table.locator('tr[data-interval-depth="0"]')).toHaveCount(2);
  await expect(table.locator('tr[data-interval-depth="0"]').last()).toContainText('344');
  await table.getByRole('button',{name:'展开轮次用量'}).first().click();
  await expect(table.locator('tr[data-interval-depth="1"]')).toHaveCount(2);
  const dimension=page.getByRole('combobox',{name:'agent 用量统计维度'});
  await dimension.selectOption('model');
  await expect(page.getByRole('tabpanel').getByRole('table')).toHaveCount(1);
  const model=table.getByRole('row').filter({has:page.getByText('gpt-6.1-sol',{exact:true})});
  await expect(tokenCell(model, '20,614')).toBeVisible();
  await model.getByRole('button',{name:'展开gpt-6.1-sol',exact:true}).click();
  const speed=table.getByRole('row').filter({has:page.getByText('default',{exact:true})});
  await expect(tokenCell(speed, '20,614')).toBeVisible();
  const modelFilterButton=table.getByRole('button',{name:'筛选模型 / 速度 / 日期',exact:true});
  await modelFilterButton.click();
  const modelFilter=page.getByRole('dialog',{name:'模型 / 速度 / 日期筛选'});
  await modelFilter.getByRole('textbox',{name:'模型 / 速度 / 日期关键词'}).fill('nonmatching-model');
  await modelFilter.getByRole('button',{name:'筛选',exact:true}).click();
  await expect(table.getByText('暂无匹配的用量记录')).toBeVisible();
  await modelFilterButton.click();
  await modelFilter.getByRole('button',{name:'重置',exact:true}).click();
  await expect(tokenCell(model, '20,614')).toBeVisible();
  await dimension.selectOption('day');
  await expect(tokenCell(table, '20,614')).toBeVisible();
  await table.getByRole('button',{name:'展开2026-11-20',exact:true}).click();
  await table.getByRole('button',{name:'展开gpt-6.1-sol',exact:true}).click();
  await expect(table.locator('tr[data-interval-depth="2"]')).toContainText('default');
  await page.getByRole('button',{name:/^时间范围 /}).click();
  const period=page.getByRole('dialog',{name:'选择时间范围'});
  await period.getByLabel('开始日期').fill('2026-11-21');
  await period.getByRole('button',{name:'应用'}).click();
  await expect(table.getByText('暂无匹配的用量记录')).toBeVisible();
  await page.reload();
  await openDetails();
});

test('keeps the shown Item counts and usage within their Progress across consecutive inserted inputs and refresh',async({page})=>{
  const session=await setup(page,'codex','completed');
  const turn='steered-turn';
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+
    event(1,'task_started',{turn_id:turn})+record(2,'turn_context',{turn_id:turn,model:'gpt-6.1-sol',service_tier:'default'})+
    message(3,'input','user','开始核对')+message(4,'first','assistant','第一段核对','commentary')+
    request(5,turn,'r1',1000,900)+record(6,'response_item',{type:'function_call',call_id:'call'})+
    request(7,turn,'r2',2000,1800)+message(8,'steer1','user','第一次插入')+
    request(9,turn,'r3',3000,2800)+message(10,'steer2','user','第二次插入')+
    message(11,'crossing','assistant','跨段的进展','commentary')+request(12,turn,'r4',4000,3800)+
    message(13,'after','assistant','本段的进展','commentary')+request(14,turn,'r5',5000,4800)+
    record(14.1,'response_item',{type:'function_call',call_id:'tail'})+
    request(14.2,turn,'late-tail',7000,6800)+request(14.25,turn,'reasoning-tail',8000,7900)+
    message(14.3,'steer3','user','暂缓前面的请求')+
    message(15,'answer','assistant','核对完成','final_answer')+request(16,turn,'r6',6000,5800)+
    event(17,'task_complete',{turn_id:turn}));
  await page.goto('/');
  const group=session.chat.getByRole('region',{name:'Codex 进展'}).filter({hasText:'跨段的进展'});
  const disclosure=group.getByRole('button',{name:/展开进展/});
  await expect(group).toBeVisible();
  if(await disclosure.isVisible())await disclosure.click();
  await expect(group.locator('.session-chat-message-statistics').first()).toHaveAttribute('title',/Total 24,080;/);
  await group.locator('summary [data-usage="total"]').first().hover();
  const summary=page.getByRole('tooltip').filter({hasText:'24.08K Token'});
  await expect(summary.getByText('gpt-6.1-sol',{exact:true})).toHaveCount(1);
  await expect(summary.getByText('4 轮',{exact:true})).toBeVisible();
  await expect(summary.getByRole('row')).toHaveCount(4);
  await page.keyboard.press('Escape');
  const crossing=group.locator('.session-chat-progress-entry').filter({hasText:'跨段的进展'});
  await expect(crossing.locator('.session-chat-message-statistics')).toHaveAttribute('title',/Total 4,020;/);
  await expect(crossing.locator('time').first()).toHaveAttribute('datetime',at(11));
  await expect(group.locator('.session-chat-progress-entry').filter({hasText:'本段的进展'}).locator('.session-chat-message-statistics')).toHaveAttribute('title',/Total 5,020;/);
  await expect(group.getByText(executionUsageLabel)).toHaveCount(0);
  await expect(group.locator('.session-chat-progress-entry')).toHaveCount(2);
  await expect(group.locator('summary')).toContainText('2 steps');
  await page.getByRole('button',{name:'会话详情',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'会话详情',exact:true});
  await dialog.getByRole('tab',{name:'会话详情'}).click();
  const table=dialog.getByRole('table',{name:'agent 用量'});
  await table.getByRole('button',{name:'展开轮次用量'}).click();
  await expect(table.getByText('Final',{exact:true})).toHaveCount(1);
  expect(await table.getByText('Progress',{exact:true}).count()).toBeGreaterThan(1);
  await table.locator('[data-interval-kind="progress"]').filter({hasText:'24,080'}).getByRole('button',{name:'展开进展用量'}).click();
  const items=table.locator('[data-interval-depth="2"][data-interval-kind="item"]');
  await expect(items).toHaveCount(2);
  await expect(items.nth(0)).toContainText('5,020');
  await expect(items.nth(1)).toContainText('4,020');
  const execution=table.locator('[data-interval-kind="unassigned"]');
  const executionLabel=execution.getByText(executionUsageLabel,{exact:true});
  await expect(execution.getByRole('rowheader')).toHaveText(executionUsageLabel);
  await expect(executionLabel).toHaveAttribute('title',/调用工具或推理/);
  await expect(tokenCell(execution, '15,040')).toBeVisible();
  await expect(execution.getByRole('cell',{name:'1',exact:true})).toBeVisible();
  await expect(execution.getByRole('cell',{name:'2',exact:true})).toBeVisible();
  await dialog.getByRole('button',{name:'刷新',exact:true}).click();
  await expect(dialog.getByRole('tab',{name:'会话详情'})).toHaveAttribute('aria-selected','true');
  await expect(items).toHaveCount(2);
});

test('reconciles live Codex API Progress costs when a shared response crosses an accepted input',async({page})=>{
  const session=await setup(page,'codex','detached');
  const turn='crossing-api-turn';
  // The simulated stream owns this live turn. A detached history poll would trigger a competing reconnect.
  await page.route('**'+session.api+'/conversation?*',route=>route.fulfill({json:{
    session_id:session.id,native_id:session.nativeId,session_status:'running',session_active:true,messages:[],has_more:false,
  }}));
  let emit:((frame:unknown)=>void)|undefined;
  await page.routeWebSocket('**/conversation/stream*',socket=>{emit=frame=>socket.send(JSON.stringify(frame));});
  await page.goto('/');
  await expect.poll(()=>!!emit).toBe(true);
  const usage=(total:number,amount:number,requests=1,calls=0)=>({tokens:{total_tokens:total},requests,tool_calls:calls,
    tool_rounds:calls?1:0,complete:true,coverage:'complete',shared_messages:1,cost:{unit:'USD',basis:'api',amount,complete:true,
      tariffs:[{model:'example',requests,multiplier:1,rates:{input:10,cached:0,output:20},
        tokens:{input:amount*100000,cache:total-amount*100000,output:0,reasoning:0,write5:0,write60:0}}]}});
  const before=usage(21500,0.2),shared=usage(84800,0.6,3,7),firstLive=usage(42000,0.3,1,1);
  const old={id:'old',start_at:at(1),end_at:at(4),end_reason:'input',elapsed_ms:3000};
  const current={id:'current',start_at:at(4),end_at:null,end_reason:null,elapsed_ms:null};
  const interval=(value:ReturnType<typeof usage>,sequence:number,scope:string,segment?:object)=>({
    ...value,interval:value,progress_id:scope,segment,sequence,revision:sequence,turn_id:turn,
  });
  const messages=[
    {id:'start',role:'user',turn_id:turn,text:'Start',timestamp:at(1),sequence:1},
    {id:'before',role:'assistant',phase:'commentary',turn_id:turn,text:'Check the first scope',timestamp:at(2),sequence:2,
      statistics:interval(before,2,old.id,{...old,...usage(69900,0.5,3,5),unassigned:usage(48400,0.3,2,5)})},
    {id:'steer',role:'user',turn_id:turn,text:'Add a second scope',timestamp:at(4),sequence:4},
    {id:'after',role:'assistant',phase:'commentary',turn_id:turn,text:'Continue from the shared response',timestamp:at(5),sequence:5,
      statistics:interval(shared,5,old.id,{...old,...usage(106300,0.8,4,7)})},
  ];
  emit!({type:'snapshot',messages,turn_id:turn,busy:true,stage:'tools',started_at:at(1),activities:[{
    id:'tool',turn_id:turn,after_message_id:'after',label:'Search',status:'running',started_at:at(6),
  }]});
  emit!({type:'progress_statistics',native_id:session.nativeId,progress:{...firstLive,turn_id:turn,revision:6,
    segment:{...current,...firstLive,unassigned:firstLive},step:{...firstLive,segment_id:current.id,after_message_id:null,after_sequence:null,start_at:at(4)},
  }});
  const oldGroup=session.chat.getByRole('region',{name:'Codex 进展'}).filter({hasText:'Check the first scope'});
  const active=session.chat.getByRole('region',{name:'Codex 进展'}).filter({hasText:'Continue from the shared response'});
  const header=(group:typeof active)=>group.locator('summary .session-chat-message-statistics').first();
  await expect(header(oldGroup)).toHaveAttribute('title',/Total 21,500;/);
  await expect(header(oldGroup)).toContainText('21.5K (0.20)');
  await expect(oldGroup.getByText(executionUsageLabel)).toHaveCount(0);
  await expect(header(active)).toHaveAttribute('title',/Total 126,800;/);
  await expect(header(active)).toContainText('126.8K (0.90)');
  await header(active).locator('[data-usage="total"]').hover();
  const summary=page.getByRole('tooltip').filter({hasText:'126.8K Token'});
  await expect(summary.getByText('example',{exact:true})).toHaveCount(1);
  await expect(summary.getByRole('row',{name:'输入 90K 10 0.9'})).toBeVisible();
  await page.keyboard.press('Escape');
  const step=active.getByRole('status',{name:'正在执行的进展 2'});
  await expect(step).toContainText('42K (0.30)');
  await expect(step).toContainText('1 round | 1 call');
});

test('keeps progress usage and scroll position stable with cache drops under a stationary pointer', async ({page}) => {
  const session = await setup(page, 'codex', 'detached');
  const turn = 'progress-hover-cache';
  writeFileSync(session.log, record(0, 'session_meta', {id:session.nativeId}) +
    event(0.1, 'task_started', {turn_id:'earlier'}) + message(0.2, 'first', 'user', '上一轮') +
    message(0.3, 'earlier', 'assistant', '历史答复。\n\n'.repeat(50), 'final_answer') +
    event(0.4, 'task_complete', {turn_id:'earlier'}) +
    event(1, 'task_started', {turn_id:turn}) + message(2, 'input', 'user', '核对缓存') +
    message(3, 'baseline', 'assistant', '建立缓存基线', 'commentary') + request(4, turn, 'before', 10000, 9800) +
    message(5, 'drop', 'assistant', '检查中', 'commentary') + request(6, turn, 'after', 11000, 1000));
  await page.goto('/');
  const progress = session.chat.locator('.session-chat-progress');
  const summary = progress.locator('summary .session-chat-message-statistics');
  const step = progress.locator('.session-chat-progress-entry .session-chat-message-statistics').first();
  const notice = progress.locator('[data-cache-drop-id]');
  const scroll = session.chat.locator('.session-chat-scroll');
  await expect(notice).toHaveCount(1);
  await expect(summary).toBeInViewport();
  const toggle = progress.locator('summary');
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  await expect(step).toBeInViewport();
  await expect(notice).toBeHidden();
  const layout = (usage: Locator) => usage.evaluate(node => {
    const area = node.closest('.session-chat-scroll')!;
    return [area.scrollHeight, area.scrollTop, node.getBoundingClientRect().top];
  });
  for (const width of ['100%', '320px']) {
    await progress.evaluate((node, width) => { node.style.maxWidth = width; }, width);
    await scroll.evaluate(area => { area.scrollTop = area.scrollHeight; });
    for (const usage of [summary, step]) {
      const before = await layout(usage);
      expect(before[1]).toBeGreaterThan(0);
      const box = (await usage.boundingBox())!;
      await page.mouse.move(box.x + 6, box.y + box.height/2);
      for (let frame = 0; frame < 8; frame++) {
        await page.evaluate(() => new Promise(requestAnimationFrame));
        expect(await layout(usage)).toEqual(before);
        expect(await usage.locator('[data-usage="cache"]').isVisible()).toBe(true);
        expect(await notice.isVisible()).toBe(usage === summary);
      }
      await page.mouse.move(0, 0);
      await expect(notice).toBeHidden();
    }
    await summary.focus();
    await expect(notice).toBeInViewport();
    await summary.press('Escape');
    await expect(notice).toBeHidden();
  }
});

test('keeps final usage and scroll position stable while hovering at the bottom', async ({page}) => {
  const session = await setup(page, 'codex', 'detached');
  const turn = 'hover-cache';
  writeFileSync(session.log, record(0, 'session_meta', {id:session.nativeId}) +
    event(1, 'task_started', {turn_id:turn}) + message(2, 'input', 'user', '核对缓存') +
    message(3, 'progress', 'assistant', '检查中', 'commentary') + request(4, turn, 'before', 10000, 9800) +
    message(5, 'answer', 'assistant', '核对完成。\\n\\n'.repeat(50), 'final_answer') +
    request(6, turn, 'after', 11000, 1000) + event(7, 'task_complete', {turn_id:turn}));
  await page.goto('/');
  const scroll = session.chat.locator('.session-chat-scroll');
  const usage = session.chat.locator('footer.session-chat-final-meta .session-chat-message-statistics');
  const notice = session.chat.locator('[data-cache-drop-id]');
  await expect(usage).toBeInViewport();
  await expect(notice).toHaveCount(1);
  await expect(notice).toBeHidden();
  const layout = () => scroll.evaluate(area => [area.scrollHeight, area.scrollTop]);
  const before = await layout();
  await usage.hover();
  await expect(notice).toBeVisible();
  for (let frame = 0; frame < 8; frame++) {
    await page.evaluate(() => new Promise(requestAnimationFrame));
    expect(await layout()).toEqual(before);
    expect(await notice.isVisible()).toBe(true);
  }
  await page.mouse.move(0, 0);
  await expect(notice).toBeHidden();
  await usage.focus();
  await expect(notice).toBeInViewport();
});

test('uses adjacent cached-input counts and ignores a ratio drop caused by new input tokens',async({page})=>{
  const session=await setup(page,'codex','detached');
  const turn='actual-hit-counts';
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+
    event(1,'task_started',{turn_id:turn})+message(2,'input','user','核对同一轮缓存')+
    message(3,'first','assistant','先检查')+record(3.5,'response_item',{type:'function_call',call_id:'first'})+
    request(4,turn,'before',36873,36480));
  await page.goto('/');
  await expect(session.chat.getByText('核对同一轮缓存',{exact:true})).toBeVisible();
  const incident=session.chat.locator('[data-cache-drop-id]');
  appendFileSync(session.log,record(7,'response_item',{type:'function_call',call_id:'growth'})+
    request(7.516,turn,'growth',44658,36736));
  const metadataUrl=session.api+'/conversation/metadata';
  const {metadata}=await read(page,metadataUrl);
  expect(metadata.summary.totals.requests).toBe(2);
  expect(metadata.cache_drops).toEqual([]);
  await expect(incident).toHaveCount(0);

  const next=request(10,turn,'fewer-hits',40000,36040);
  appendFileSync(session.log,record(9,'response_item',{type:'function_call',call_id:'next'})+next+next);
  await expect(incident).toHaveCount(1);
  await expect(incident).toContainText('82.26%');
  await expect(incident).toContainText('90.1%');
  await expect(incident).toContainText('Elapsed: 2.484s');
  await expect(incident).toContainText('额外费用未知');
  await page.reload();
  await expect(incident).toHaveCount(1);
  await page.getByRole('button',{name:'会话详情',exact:true}).click();
  const details=page.getByRole('dialog',{name:'会话详情',exact:true});
  await details.getByRole('tab',{name:'缓存异常'}).click();
  await expect(details.getByRole('table',{name:'缓存命中输入减少明细'})).toContainText('请求间隔 2.484秒');
});

test('aligns scheduled inputs and compaction summaries with replies and keeps manual inputs on the right', async ({ page },testInfo) => {
  const session = await setup(page, 'codex', 'detached');
  writeFileSync(session.log, record(0, 'session_meta', { id: session.nativeId }));
  let emit: ((frame: unknown) => void) | undefined;
  await page.routeWebSocket('**/conversation/stream*', socket => {
    emit = frame => socket.send(JSON.stringify(frame));
  });
  await page.goto('/');
  await expect.poll(() => !!emit).toBe(true);
  emit!({ type: 'snapshot', busy: true, stage: 'tools', messages: [
    { id: 'ordinary-input', role: 'user', text: '继续检查', timestamp: at(1), sequence: 1 },
    { id: 'before-summary', role: 'assistant', phase: 'commentary', text: '压缩前进展', timestamp: at(2), sequence: 2 },
    { id: 'summary', role: 'assistant', presentation: 'compaction_summary', text: '压缩后的上下文', timestamp: at(3), sequence: 3,
      compaction: { before_tokens: 450080, after_tokens: 51554, duration_ms: 2000 } },
    { id: 'after-summary', role: 'assistant', phase: 'commentary', text: '压缩后进展', timestamp: at(4), sequence: 4 },
    { id: 'scheduled-input', role: 'user', text: '执行界面审查', timestamp: at(5), sequence: 5,
      input_source: { kind: 'scheduled', label: 'UI 审查' } },
    { id: 'ordinary-output', role: 'assistant', phase: 'final', text: '界面检查完成', timestamp: at(6), sequence: 6 },
    { id: 'queued-input', role: 'user', text: '执行下一次审查', timestamp: at(7), sequence: 7, queued: true,
      input_source: { kind: 'scheduled', label: '下一个定时审查任务' } },
  ] });
  const summary = session.chat.getByRole('button', { name: '查看压缩摘要' });
  const scheduled = session.chat.getByRole('button', { name: /定时任务.*UI 审查/ });
  const queued = session.chat.getByRole('button', { name: /定时任务.*下一个定时审查任务/ });
  const input = session.chat.locator('[data-chat-message-id="ordinary-input"]');
  const output = session.chat.locator('[data-chat-message-id="ordinary-output"]');
  const progress = session.chat.locator('.session-chat-progress');
  await expect(queued).toContainText('已排队');
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 860 });
    const [left, scheduledBox, queuedBox, user, assistant] = await Promise.all(
      [summary, scheduled, queued, input, output].map(locator => locator.boundingBox()),
    );
    expect(left!.x).toBeCloseTo(assistant!.x, 0);
    const icon = await summary.locator('.conversation-card-icon').boundingBox();
    await session.chat.screenshot({path:testInfo.outputPath(`alignment-${width}.png`)});
    const footer = output.locator('footer');
    await expect(footer.locator('time')).toHaveText(/^\d{4}-\d{2}-\d{2} · \d{2}:\d{2}:\d{2}$/);
    expect((await footer.boundingBox())!.y).toBeGreaterThan((await output.locator('.conversation-markdown').boundingBox())!.y);
    expect(Math.abs(icon!.x-(await output.locator('.session-chat-agent-icon').boundingBox())!.x)).toBeLessThan(2);
    {
      const heading = progress.first().locator('summary').first();
      const agentIcon = await heading.locator('.session-chat-agent-icon').boundingBox();
      const phase = await heading.locator('.session-chat-kind').boundingBox();
      expect(Math.abs(icon!.x-agentIcon!.x)).toBeLessThan(2);
      const timestamp=heading.locator('.session-chat-timestamp');
      await expect(timestamp).toHaveCSS('font-size','12px');
      const date=(await timestamp.boundingBox())!;
      expect(date.x-agentIcon!.x).toBeCloseTo(28,0);
      expect(Math.abs(agentIcon!.y+agentIcon!.height/2-date.y-date.height/2)).toBeLessThanOrEqual(1);
      if(width===1440)expect(phase!.x).toBeGreaterThan(date.x+date.width);
      expect(await heading.evaluate(row=>row.scrollWidth<=row.clientWidth)).toBe(true);
      await expect(heading).not.toContainText(/codex|progress|Final answer/i);
      await expect(heading.locator('.session-chat-kind')).toHaveCSS('border-width','0px');
      await expect(heading.locator('.session-chat-kind')).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
    }
    expect(left!.width).toBeLessThan(assistant!.width * 0.95);
    expect(left!.height).toBeLessThanOrEqual(30);
    expect(await summary.evaluate(card => card.scrollWidth <= card.clientWidth)).toBe(true);
    const [before, after] = await Promise.all([progress.nth(0).boundingBox(), progress.nth(1).boundingBox()]);
    const divider=session.chat.getByRole('separator',{name:'压缩',exact:true});
    await expect(divider).toContainText('450,080 → 51,554 Token');
    const line=(await divider.boundingBox())!;
    expect(line.y).toBeGreaterThanOrEqual(before!.y+before!.height);
    expect(left!.y).toBeGreaterThanOrEqual(line.y+line.height);
    expect(after!.y).toBeGreaterThanOrEqual(left!.y+left!.height);
    expect(await divider.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    expect(user!.x + user!.width).toBeCloseTo(assistant!.x + assistant!.width, 0);
    for (const box of [scheduledBox!, queuedBox!]) {
      expect(box.width).toBeLessThan(assistant!.width * 0.95);
      expect(box.x).toBeCloseTo(assistant!.x, 0);
    }
  }
  await scheduled.click();
  await expect(page.getByRole('dialog', { name: '定时任务 · UI 审查' })).toContainText('执行界面审查');
  await page.keyboard.press('Escape');
  await summary.click();
  await expect(page.getByRole('dialog', { name: '压缩' })).toContainText('压缩后的上下文');
});

test('colors compaction readings by window and cumulative segment size across reload and narrow screens',async({page},testInfo)=>{
  const session=await setup(page,'codex','detached');
  const turn='window-size';
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+
    event(1,'task_started',{turn_id:turn})+message(2,'input','user','继续办理')+
    record(2.1,'turn_context',{turn_id:turn,model:'gpt-6.1-sol',service_tier:'default'})+
    request(3,turn,'before',31547745,30000000)+
    event(4,'token_count',{info:{model_context_window:258400,last_token_usage:{total_tokens:244743}}})+
    record(5,'compacted',{message:'上下文摘要',latest_token_usage_record:{usage:{input_tokens:244743}},post_compaction_token_count:37422}));
  await page.goto('/');
  const boundary=session.chat.getByRole('separator',{name:'压缩',exact:true});
  for(const [theme,width] of [['light',1440],['midnight',1440],['light',390]] as const){
    await page.setViewportSize({width,height:900});
    if(width===390)await page.reload();
    await expect(boundary).toContainText('244,743 (94.7%) → 37,422 (14.5%) Token');
    await expect(boundary).toContainText('本段 31,547,765 Token');
    await page.evaluate(theme=>document.documentElement.dataset.theme=theme,theme);
    const colors=await boundary.locator('.session-boundary-tokens').evaluateAll(items=>{
      const ctx=document.createElement('canvas').getContext('2d')!;
      return items.map(node=>{
        ctx.fillStyle=getComputedStyle(node.querySelector('[data-metric-value]')!).color;
        ctx.fillRect(0,0,1,1);
        const [red,green]=ctx.getImageData(0,0,1,1).data;
        return red-green;
      });
    });
    expect(colors[0]).toBeGreaterThan(0);
    expect(colors[1]).toBeLessThan(0);
    expect(colors[2]).toBeGreaterThan(0);
    expect(await boundary.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
    await boundary.screenshot({path:testInfo.outputPath('boundary-'+theme+'-'+width+'.png'),animations:'disabled'});
  }
});

test('shows one cache drop next to an in-turn compaction and keeps it after reload',async({page})=>{
  const session=await setup(page,'codex','detached');
  const turn='compact-live';
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+
    event(1,'task_started',{turn_id:turn})+message(2,'user','user','继续办理')+
    message(3,'progress','assistant','压缩前的进展','commentary')+
    request(55.355,turn,'before',450070,448512)+
    record(55.363,'compacted',{compaction_response_id:'compaction-id',message:'已压缩本次上下文'}));
  await page.goto('/');
  const summary=session.chat.getByRole('button',{name:'查看压缩摘要'});
  await expect(summary).toBeVisible();
  const incident=session.chat.locator('[data-cache-drop-id]');
  await expect(incident).toHaveCount(0);
  const after=request(60.309,turn,'after',32061,13696);
  appendFileSync(session.log,after+after);
  await expect(incident).toHaveCount(1);
  await expect(incident).toContainText('99.65%');
  await expect(incident).toContainText('42.72%');
  await expect(incident).toContainText('Elapsed: 4.954s');
  await expect(incident.locator('time')).toHaveText(['2026-11-20 17:01:00', '2026-11-20 17:00:55']);
  expect(await summary.evaluate(node=>node.closest('[data-context-kind="compaction_summary"]')?.nextElementSibling?.matches('[data-cache-drop-id]'))).toBe(true);
  await page.getByRole('button',{name:'会话详情',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'会话详情',exact:true});
  await dialog.getByRole('tab',{name:'缓存异常'}).click();
  const cache=dialog.getByRole('table',{name:'缓存命中输入减少明细'});
  await expect(cache.getByRole('cell',{name:'上下文压缩',exact:true})).toBeVisible();
  await expect(cache).toContainText('4.954秒');
  await expect(cache.locator('time')).toHaveAttribute('datetime',at(60.309));
  await page.reload();
  await expect(incident).toHaveCount(1);
  const usage=session.chat.getByRole('button',{name:'查看本段用量明细'});
  await usage.hover();
  const tip=page.getByRole('tooltip').filter({hasText:'本段用量'});
  await expect(tip).toContainText('448,512');
  await expect(tip).toContainText('99.65%');
  await expect(tip).toContainText('1 轮请求');
  await page.mouse.move(0,0);
  await expect(tip).toHaveCount(0);
  const history=await read(page,session.api+'/conversation');
  expect(history.cache_drops).toHaveLength(1);
  expect(history.cache_drops[0]).toMatchObject({elapsed_ms:4954,compaction_at:at(55.363),interval_kind:'request'});
});

test('reconciles a live provider compaction echo into its card and reports one post-compaction cache drop',async({page})=>{
  const session=await setup(page,'codex','detached');
  const turn='provider-compact',body='仅在压缩卡片里可见的摘要';
  const wrapper='Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:';
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+
    event(1,'task_started',{turn_id:turn})+message(2,'input','user','继续任务')+
    message(3,'before','assistant','压缩前进展','commentary')+request(4,turn,'before',346988,346752));
  await page.goto('/');
  await expect(session.chat.getByText('继续任务',{exact:true})).toBeVisible();
  const rewrite=record(59,'response_item',{type:'message',id:'rewrite-item',role:'assistant',phase:'final_answer',
    content:[{type:'output_text',text:body}],internal_chat_message_metadata_passthrough:{content_item_kinds:['unknown']}});
  appendFileSync(session.log,rewrite+request(60,turn,'rewrite-response',345318,3968));
  const echo=session.chat.locator('[data-phase=final]').filter({hasText:body});
  await expect(echo).toHaveCount(1);
  const summary=wrapper+'\n'+body;
  appendFileSync(session.log,record(60.001,'compacted',{message:summary,compaction_response_id:'rewrite-response',
    replacement_history:[{type:'message',role:'user',id:'summary-card',content:[{type:'input_text',text:summary}]}]})+
    message(67,'after','assistant','压缩后继续','commentary')+request(68,turn,'after',29384,15744));
  const card=session.chat.getByRole('button',{name:'查看压缩摘要'});
  const drop=session.chat.locator('[data-cache-drop-id]');
  for (const reload of [false,true]) {
    if (reload) await page.reload();
    await expect(card).toHaveCount(1);
    await expect(echo).toHaveCount(0);
    await expect(drop).toHaveCount(1);
    await expect(drop).toContainText('99.93%');
    await expect(drop).toContainText('53.58%');
  }
  await card.click();
  await expect(page.getByRole('dialog',{name:'压缩'})).toContainText(body);
});

test('shows the manual compaction cache drop once its first ordinary request arrives',async({page})=>{
  const session=await setup(page,'codex','detached');
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+
    event(1,'task_started',{turn_id:'previous'})+message(2,'first','user','压缩前提问')+
    message(3,'before','assistant','压缩前答复','final_answer')+request(4,'previous','before',336415,335616)+
    event(5,'task_complete',{turn_id:'previous'})+event(20,'task_started',{turn_id:'manual'})+
    request(61.481,'manual','rewrite',336983,0)+record(61.489,'compacted',{
      message:'已手动压缩',replacement_history:[{type:'reasoning',encrypted_content:'x'.repeat(2_100_000)}],
      compaction_response_id:'rewrite',
    })+event(61.517,'task_complete',{turn_id:'manual'}));
  await page.goto('/');
  const summary=session.chat.getByRole('button',{name:'查看压缩摘要'});
  const incident=session.chat.locator('[data-cache-drop-id]');
  await expect(summary).toBeVisible();
  await expect(incident).toHaveCount(0);
  const after=request(77.877,'next','after',32483,13696);
  appendFileSync(session.log,event(61.915,'task_started',{turn_id:'next'})+
    message(61.930,'next','user','压缩后提问')+message(74,'after','assistant','压缩后答复','final_answer')+
    after+after+event(78,'task_complete',{turn_id:'next'}));
  await expect(incident).toHaveCount(1);
  await expect(incident).toContainText('99.76%');
  await expect(incident).toContainText('42.16%');
  await expect(session.chat.locator('[data-phase=final]').filter({hasText:'压缩后答复'}).locator('[data-cache-drop-id]')).toHaveCount(1);
  await page.reload();
  await expect(incident).toHaveCount(1);
  await page.getByRole('button',{name:'会话详情',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'会话详情'});
  await dialog.getByRole('tab',{name:'缓存异常'}).click();
  const table=dialog.getByRole('table',{name:'缓存命中输入减少明细'});
  await expect(table.getByRole('cell',{name:'上下文压缩',exact:true})).toBeVisible();
  await expect(table).toContainText('336.4K / 335.6K (99.76%)');
  await expect(table).toContainText('32.5K / 13.7K (42.16%)');
});

test('keeps large token counts, cache rate and prices on one line per tooltip row',async({page})=>{
  const session=await setup(page,'codex','completed');
  const tokens={input_tokens:3533527,cached_input_tokens:3444548,output_tokens:7397,total_tokens:3540924};
  const tariffs=[{model:'example',requests:45,multiplier:0.04,rates:{input:8,cached:0.4,output:40},
    tokens:{input:88979,cache:3444548,output:7397,reasoning:null,write5:0,write60:0}}];
  const statistics={sequence:1,turn_id:'turn',tokens,requests:45,tool_calls:0,tool_rounds:0,complete:true,
    cost:{unit:'USD',amount:0.095421248,complete:true,tariffs}};
  await page.route('**'+session.api+'/conversation?*',route=>route.fulfill({json:{
    session_id:session.id,native_id:session.nativeId,session_status:'completed',has_more:false,
    messages:[{id:'answer',role:'assistant',phase:'final',text:'用量核对',timestamp:at(2),statistics}],
  }}));
  await page.goto('/');
  for(const width of [1280,390,320]){
    await page.setViewportSize({width,height:760});
    await session.chat.locator('[data-usage="total"]').first().click();
    const tip=page.getByRole('tooltip');
    await expect(tip.getByRole('row')).toHaveCount(4);
    await page.evaluate(()=>document.fonts.ready);
    const wrapped=await tip.locator('th,td').evaluateAll(cells=>cells.filter(cell=>{
      const range=document.createRange();
      range.selectNodeContents(cell);
      return range.getBoundingClientRect().height>parseFloat(getComputedStyle(cell).lineHeight)+1 || cell.scrollWidth>cell.clientWidth;
    }).map(cell=>cell.textContent));
    expect(wrapped).toEqual([]);
    expect(await tip.locator('.table-wrap').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    await expect(tip).toContainText('3.54M Token');
    await expect(tip.getByRole('row',{name:/缓存/})).toContainText('缓存 (97.48%)');
    await expect(tip.getByRole('cell',{name:'3.44M'})).toBeVisible();
    await page.keyboard.press('Escape');
  }
});

test('shows complete estimates with default speed and uses native Fast settings for the next request',async({page},info)=>{
  await page.setViewportSize({width:1280,height:820});
  const session=await setup(page,'codex','detached');
  const round=(time:number,turn:string,text:string)=>event(time,'task_started',{turn_id:turn})+
    record(time+1,'turn_context',{turn_id:turn,model:'gpt-6-luna'})+
    message(time+2,turn+'-input','user','核对 '+turn)+message(time+3,turn+'-answer','assistant',text,'final_answer')+
    record(time+4,'token_usage_record',{turn_id:turn,response_id:turn+'-usage',usage:{
      input_tokens:16571,cached_input_tokens:11392,output_tokens:50,reasoning_output_tokens:0,total_tokens:16621,
    }})+event(time+5,'task_complete',{turn_id:turn});

  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+round(1,'standard','默认速度答复'));
  await page.goto('/');
  const finalAmount=(text:string)=>session.chat.locator('[data-phase="final"]').filter({hasText:text})
    .getByLabel('Estimated total',{exact:true});
  await expect(finalAmount('默认速度答复')).toHaveText('<0.01');
  await expect(finalAmount('默认速度答复')).toHaveCSS('font-weight','400');
  appendFileSync(session.log,event(7,'thread_settings_applied',{thread_settings:{model:'gpt-6-luna',service_tier:'priority'}})+
    round(8,'fast','Fast 速度答复'));
  await expect(finalAmount('Fast 速度答复')).toHaveText('<0.01');
  await page.reload();
  await expect(finalAmount('默认速度答复')).toHaveText('<0.01');
  await expect(finalAmount('Fast 速度答复')).toHaveText('<0.01');
  const row=session.chat.locator('[data-phase="final"]').filter({hasText:'默认速度答复'});
  await row.locator('[data-usage="cache"]').hover();
  const tip=page.getByRole('tooltip').filter({hasText:'缓存命中'});
  for(const text of ['11.39K Token','gpt-6-luna','倍率 ×1','0.01','0.00011392'])await expect(tip).toContainText(text);
  await page.screenshot({path:info.outputPath('usage-hover-1280.png')});
  await page.keyboard.press('Escape');
  await expect(tip).toHaveCount(0);
  await page.setViewportSize({width:320,height:700});
  await row.locator('[data-usage="total"]').click();
  const details=page.getByRole('tooltip').filter({hasText:'16.62K Token'});
  await expect(details.getByRole('row')).toHaveCount(4);
  expect(await details.evaluate(node=>node.scrollWidth===node.clientWidth && node.scrollHeight===node.clientHeight)).toBe(true);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:390,height:844});
  await row.locator('[data-usage="output"]').click();
  const output=page.getByRole('tooltip').filter({hasText:'输出'});
  await expect(output).toContainText('0.000025');
  expect(await output.evaluate(node=>node.getBoundingClientRect().left>=0 && node.getBoundingClientRect().right<=innerWidth)).toBe(true);
  await page.screenshot({path:info.outputPath('usage-hover-390.png')});
  const {metadata}=await read(page,session.api+'/conversation/metadata');
  expect(metadata.models).toEqual(expect.arrayContaining([
    expect.objectContaining({speed:'default',requests:1,cost:expect.objectContaining({complete:true})}),
    expect.objectContaining({speed:'priority',requests:1,cost:expect.objectContaining({complete:true})}),
  ]));
});

test('keeps a delivered async notice within Progress when consecutive inputs share a Final',async({page})=>{
  const session=await setup(page,'codex','detached');
  const turn='async-delivery';
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+
    event(1,'task_started',{turn_id:turn})+
    message(2,'first','user','开始检查')+message(2.5,'second','user','补充检查范围')+
    record(3,'response_item',{type:'function_call',id:'notice-call',call_id:'notice-call',name:'send_message_to_user_async'})+
    event(4,'item_completed',{turn_id:turn,item:{type:'AgentMessage',id:'notice',phase:'final_answer',delivery:'async',
      content:[{type:'Text',text:'执行中的说明'}]}})+
    request(5,turn,'notice-receipt',5000,4500));
  await page.goto('/');
  const notice=session.chat.getByText('执行中的说明',{exact:true});
  const progress=session.chat.locator('.session-chat-progress').filter({hasText:'执行中的说明'});
  const toggle=progress.locator('summary.session-chat-progress-toggle');
  await expect(toggle).toBeVisible();
  if (await toggle.getAttribute('aria-expanded')==='false') await toggle.click();
  await expect(notice).toBeVisible();
  await expect(session.chat.locator('[data-phase="final"]')).toHaveCount(0);
  await expect(toggle.getByLabel('进展时间').locator('time')).toHaveAttribute('datetime',at(5));
  await expect(toggle).toContainText('1 round | 1 call');
  appendFileSync(session.log,message(8,'final','assistant','正式答复','final_answer')+
    request(9,turn,'final-receipt',10000,9500)+event(10,'task_complete',{turn_id:turn,last_agent_message:'正式答复'}));
  const final=session.chat.locator('[data-phase="final"]');
  await expect(final).toHaveText(/正式答复/);
  await expect(final.locator('footer .session-chat-message-statistics')).toContainText('2 rounds | 1 call');
  await page.reload();
  await expect(final).toHaveCount(1);
  await expect(final.locator('footer .session-chat-message-statistics')).toContainText('2 rounds | 1 call');
  const {metadata}=await read(page,session.api+'/conversation/metadata');
  expect(metadata.summary).toMatchObject({user_inputs:2,completed_turns:1,totals:{requests:2,tool_calls:1}});
});

test('waits for actual usage after commentary and counts a reasoning-only request separately',async({page})=>{
  const session=await setup(page,'codex','detached');
  const turn='waiting-receipt';
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+
    event(1,'task_started',{turn_id:turn})+message(2,'input','user','核对回执')+
    message(3,'update','assistant','文字已经输出','commentary'));
  await page.goto('/');
  const group=session.chat.getByRole('region',{name:'Codex 进展'}).filter({hasText:'文字已经输出'});
  await expect(group).toBeVisible();
  const disclosure=group.getByRole('button',{name:/展开进展/});
  if(await disclosure.isVisible())await disclosure.click();
  const header=group.locator('summary .session-chat-message-statistics');
  const item=group.locator('.session-chat-progress-entry .session-chat-message-statistics').first();
  await expect(header).toHaveText('等待用量回执');
  await expect(item).toHaveText('等待用量回执');
  const footer=session.chat.getByLabel('Model and session status').filter({visible:true});
  // The detached native turn is still open and can receive the next receipt.
  await expect(footer.getByRole('button',{name:'会话详情'})).toBeVisible();
  await expect(footer.getByText('记录不完整',{exact:true})).toHaveCount(0);
  appendFileSync(session.log,record(24.121,'token_usage_record',{turn_id:turn,response_id:'visible-receipt',
    usage:{total_tokens:281353,input_tokens:279734,cached_input_tokens:278784,output_tokens:1619,reasoning_output_tokens:1500}}));
  await expect(item).toHaveAttribute('title',/Total 281,353;/);
  await expect(header).toContainText('1 round | 0 calls');
  await expect(footer.getByText(/记录不完整|等待用量|正在回填/)).toHaveCount(0);
  const progressTime=group.locator('summary').getByLabel('进展时间').locator('time');
  await expect(progressTime).toHaveAttribute('datetime',at(24.121));
  appendFileSync(session.log,record(30,'token_usage_record',{turn_id:turn,response_id:'reasoning-receipt',
    usage:{total_tokens:284146,input_tokens:283775,cached_input_tokens:279552,output_tokens:371,reasoning_output_tokens:371}}));
  await expect(header).toHaveAttribute('title',/Total 565,499;/);
  await expect(group.getByText(executionUsageLabel)).toHaveCount(0);
  await expect(group.locator('summary')).toContainText('1 step');
  await expect(header).toContainText('2 rounds | 0 calls');
  await expect(progressTime).toHaveAttribute('datetime',at(30));
});

test('shows dated cache drops with active progress and completed answer usage',async({page})=>{
  const session=await setup(page,'codex','detached');
  const turn='cache-items';
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+
    event(1,'task_started',{turn_id:turn})+record(1.5,'turn_context',{turn_id:turn,model:'gpt-6.1-sol'})+
    message(2,'input','user','核对缓存下降条目')+
    message(3,'baseline','assistant','建立缓存基线','commentary')+request(4,turn,'r1',10000,9800));
  await page.goto('/');
  await expect(session.chat.getByText('建立缓存基线')).toBeAttached();
  appendFileSync(session.log,message(6,'first-drop','assistant','第一处下降','commentary')+request(7,turn,'r2',10000,1000));
  const progress=session.chat.getByRole('region',{name:'codex 进展'});
  const notice=progress.locator('.session-chat-progress-cache-notices [data-cache-drop-id]');
  await expect(notice).toHaveCount(1);
  await expect(notice.first()).toBeHidden();
  const totals=progress.locator(':is(.session-chat-progress-toggle,footer) .session-chat-message-statistics');
  await totals.hover();
  await expect(notice.first()).toBeVisible();
  appendFileSync(session.log,
    message(8,'restored','assistant','缓存恢复','commentary')+request(9,turn,'r3',11000,10600)+
    message(10,'second-drop','assistant','第二处下降','commentary')+request(11,turn,'r4',11000,500)+
    message(12,'final','assistant','核对完成','final_answer')+request(13,turn,'r5',11000,100)+
    event(14,'task_complete',{turn_id:turn}));
  const verify=async()=>{
    const before = (left:Element,right:Element) => !!(left.compareDocumentPosition(right)&Node.DOCUMENT_POSITION_FOLLOWING);
    const toggle=progress.locator('.session-chat-progress-toggle');
    const firstItem=progress.locator('.session-chat-progress-entry').first();
    await expect(session.chat.locator('[data-cache-drop-id]')).toHaveCount(2);
    await expect(notice).toHaveCount(1);
    await expect(notice.nth(0).locator('time').first()).toHaveAttribute('datetime',at(7));
    const arrow=toggle.locator('.session-chat-progress-chevron');
    if(await toggle.getAttribute('aria-expanded')==='true') await arrow.click();
    await expect(toggle).toHaveAttribute('aria-expanded','false');
    await expect(firstItem).toBeHidden();
    await totals.focus();
    await expect(notice.last()).toBeVisible();
    expect(await toggle.evaluate(before,await notice.first().elementHandle())).toBe(true);
    await arrow.click();
    await expect(toggle).toHaveAttribute('aria-expanded','true');
    await expect(firstItem).toBeVisible();
    await totals.focus();
    await expect(notice).toHaveCount(1);
    expect(await toggle.evaluate(before,await notice.first().elementHandle())).toBe(true);
    expect(await totals.evaluate(before,await notice.last().elementHandle())).toBe(true);

    const cacheGroup=progress.locator('.conversation-cache-drop-group').first();
    const cacheToggle=cacheGroup.locator('button.conversation-cache-toggle');
    await expect(cacheToggle).toHaveAttribute('aria-expanded','false');
    await expect(notice.first()).toContainText(/共 2 条 · 累计净多耗/);
    await cacheToggle.click();
    await expect(cacheToggle).toHaveAttribute('aria-expanded','true');
    await expect(session.chat.locator('[data-cache-drop-id]')).toHaveCount(3);
    await expect(notice).toHaveCount(2);
    await expect(notice.nth(1).locator('time').first()).toHaveAttribute('datetime',at(11));

    const final=session.chat.locator('[data-phase="final"]').filter({hasText:'核对完成'});
    const finalNotice=final.locator('[data-cache-drop-id]').last();
    await totals.hover();
    await expect(finalNotice).toBeVisible();
    await expect(finalNotice.locator('time').first()).toHaveAttribute('datetime',at(13));
    expect(await totals.evaluate(before,await finalNotice.elementHandle())).toBe(true);

    const firstNotice=notice.first();
    await expect(firstNotice.locator('time').first()).toHaveText('2026-11-20 17:00:07');
    await expect(firstNotice.locator('time').first()).toHaveCSS('color', 'rgb(220, 38, 38)');
    await expect(firstNotice).toHaveText(/2026-11-20 17:00:07\s*10K ｜ 1K \(10\.0%\)\s*←\s*2026-11-20 17:00:04\s*10K ｜ 9\.8K \(98\.0%\)\s*Elapsed: 3s/);
    await expect(firstNotice.locator('time').last()).toHaveAttribute('datetime',at(4));
    await expect(firstNotice.locator('time').last()).toHaveCSS('color', 'rgb(220, 38, 38)');
    await expect(firstNotice).toContainText(/预估多耗 \d+(?:\.\d+)?/);
    const cacheRates=firstNotice.locator('.session-chat-cache-hit [data-metric-value]');
    await expect(cacheRates.first()).toHaveAttribute('style',/--usage-high/);
    await expect(cacheRates.last()).toHaveAttribute('style',/--usage-low/);
    const colors=await cacheRates.evaluateAll(nodes=>nodes.map(node=>getComputedStyle(node).color));
    expect(colors[0]).not.toBe(colors.at(-1));
    await expect(firstNotice).toHaveCSS('font-size', '11px');
    await expect(firstNotice).toHaveCSS('white-space', 'nowrap');
  };
  await verify();
  await page.reload();
  await verify();
  await progress.evaluate(node=>{node.style.maxWidth='320px';});
  await totals.focus();
  const narrowNotice=notice.first();
  const layout=await narrowNotice.evaluate(row=>({
    width:row.clientWidth,
    scrollWidth:row.scrollWidth,
    dateTop:row.querySelector('time')?.getBoundingClientRect().top,
    elapsedTop:row.lastElementChild?.getBoundingClientRect().top,
  }));
  expect(layout.width).toBeLessThanOrEqual(320);
  expect(layout.scrollWidth).toBeGreaterThan(layout.width);
  expect(layout.dateTop).toBe(layout.elapsedTop);
});

test('recovers a missed middle receipt on reconnect after a later step has settled',async({page})=>{
  const session=await setup(page,'codex','detached');
  const turn='replay-progress';
  writeFileSync(session.log,record(0,'session_meta',{id:session.nativeId})+
    event(1,'task_started',{turn_id:turn})+message(2,'input','user','核对用量')+
    message(3,'one','assistant','第一步','commentary')+request(4,turn,'r1',1000,0)+
    message(5,'two','assistant','中间步骤','commentary'));
  const totals:number[]=[];
  let disconnected=false;
  await page.routeWebSocket('**/conversation/stream*',route=>{
    const server=route.connectToServer();
    server.onMessage(data=>{
      if(!disconnected)return route.send(data);
      const frame=JSON.parse(data.toString());
      if(frame.type==='statistics')for(const stat of frame.statistics)totals.push(stat.interval?.tokens?.total_tokens);
    });
  });
  await page.goto('/');
  const group=session.chat.getByRole('region',{name:'Codex 进展'}).filter({hasText:'中间步骤'});
  await expect(group).toBeVisible();
  const expand=group.getByRole('button',{name:/展开进展/});
  if(await expand.isVisible())await expand.click();
  const item=(text:string)=>group.locator('.session-chat-progress-entry').filter({hasText:text}).locator('.session-chat-message-statistics');
  await expect(item('中间步骤')).toHaveText('等待用量回执');

  // A second viewer keeps the shared observer alive through the reconnect.
  const viewer=await page.evaluateHandle(async api=>{
    const socket=new WebSocket('ws://'+location.host+api+'/conversation/stream?protocol=2');
    await new Promise<void>(resolve=>socket.onmessage=event=>{
      if(JSON.parse(event.data).type==='statistics')resolve();
    });
    return socket;
  },session.api);
  try{
    disconnected=true;
    appendFileSync(session.log,request(6,turn,'r2',2000,0));
    await expect.poll(()=>totals).toContain(2020);
    appendFileSync(session.log,message(7,'three','assistant','下一步','commentary')+request(8,turn,'r3',3000,0));
    await expect.poll(()=>totals).toContain(3020);
    await expect(item('中间步骤')).toHaveText('等待用量回执');
    disconnected=false;
    await page.evaluate(()=>window.dispatchEvent(new Event('online')));
    await expect(item('下一步')).toHaveAttribute('title',/Total 3,020;/);
    await expect(item('中间步骤')).toHaveAttribute('title',/Total 2,020;/);
    await expect(item('第一步')).toHaveAttribute('title',/Total 1,020;/);
    await expect(group.locator('summary .session-chat-message-statistics')).toHaveAttribute('title',/Total 6,060;/);
  }finally{await viewer.evaluate(socket=>socket.close());}
});
