import {seedConversation} from './session-fixture';
import {expect,test} from '@playwright/test';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createRequire} from 'node:module';

for(const [timezoneId,skew] of [['America/Los_Angeles',-112000],['Asia/Tokyo',90000]] as const){
test.describe(timezoneId,()=>{
test.use({timezoneId});

test('progress uses Beijing time across reload, shows completion metadata and aligns with its number',async({page},info)=>{
 const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 const root=join(process.cwd(),'.test-data/e2e'),path=join(root,'timezone-project-'+skew),logs=join(root,'home/.codex/sessions'),native=skew<0?'019ff001-7777-7777-8777-777777777795':'019ff001-7777-7777-8777-777777777796';mkdirSync(path,{recursive:true});mkdirSync(logs,{recursive:true});
 const start='2026-11-03T07:00:00Z',end='2026-11-03T07:01:45Z',record=(payload:unknown,timestamp:string)=>JSON.stringify({type:'event_msg',payload,timestamp})+'\n';
 writeFileSync(join(logs,`rollout-${native}.jsonl`),record({type:'user_message',message:'检查显示时区'},start)+record({type:'agent_message',message:'进展已经输出完成。'},end));
 const {project}=await(await page.request.post('/api/projects',{data:{name:'时区验证'+skew,path}})).json(),{session}=await(await seedConversation(page, project.id)).json();
 const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3'),db=new Database(join(root,'agentmanager.db'));try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
 let push:(value:unknown)=>void=()=>{};await page.routeWebSocket('**/conversation/stream*',socket=>{push=value=>socket.send(JSON.stringify(value));socket.send(JSON.stringify({type:'snapshot',messages:[],busy:true,stage:'tools',turn_id:'turn'}));});
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'时区验证'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
 try{
  await page.clock.setFixedTime(new Date(Date.parse(end)+skew));
  await page.route('**/api/settings',async route=>{const response=await route.fetch();const json=await response.json();if(route.request().method()==='GET')json.server_time=Date.parse(end);await route.fulfill({response,json});});
  await page.goto('/');const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true}),time=chat.getByLabel('进展完成时间').first();await expect(time).toHaveText('2026-11-03 · 15:01:45');await expect(time).toHaveAttribute('datetime',end);
  await page.reload();await expect(time).toHaveText('2026-11-03 · 15:01:45');await expect(time).toHaveAttribute('title',/Asia\/Shanghai/);
  const summaryTime=chat.getByLabel('进展时间').locator('time');
  await expect(summaryTime).toHaveText('2026-11-03 · 15:01:45');
  await expect(summaryTime).toHaveAttribute('datetime',end);
  const step=chat.locator('.session-chat-progress-entry').first();
  await expect(step).not.toContainText('Elapsed:');
  for(const field of ['.session-chat-message-duration','.conversation-usage-slot']){
    expect(await step.locator(field).evaluate(node=>getComputedStyle(node,'::before').content)).toBe('"·"');
  }
  await expect(summaryTime).toHaveAttribute('title',/Asia\/Shanghai/);
  const user=chat.locator('.session-chat-message.user').first();
  await expect(user.locator('time')).toHaveCount(0);
  await user.getByRole('button',{name:'查看消息全文'}).click();
  const details=page.getByRole('dialog',{name:'消息详情'});
  await expect(details.locator('time')).toHaveText('2026-11-03 15:00:00');
  await page.keyboard.press('Escape');
  await expect(details).toBeHidden();
  await chat.screenshot({path:info.outputPath('beijing-'+timezoneId.split('/')[1]+'.png')});
  // The busy segment advances on the monotonic clock even with Date fixed.
  // Bound it by time since navigation. The completed entry below stays exact.
  const elapsed = chat.locator('summary .session-chat-progress-time');
  const duration = (Date.parse(end) - Date.parse(start)) / 1000;
  await expect.poll(() => elapsed.evaluate((node, duration) => {
    const match = /^(\d+)m (\d+)s$/.exec(node.textContent ?? '');
    if (!match) return false;
    const seconds = Number(match[1]) * 60 + Number(match[2]);
    return seconds >= duration && seconds <= duration + Math.floor(performance.now() / 1000);
  }, duration)).toBe(true);
  await expect(chat.locator('.session-chat-progress-entry .session-chat-message-duration')).toHaveText('1m 45s');
  const message={id:'live-time',role:'assistant',phase:'commentary',turn_id:'turn',text:'正在输出的进展内容',streaming:true,timestamp:start,statistics:{complete:false,requests:1,tool_calls:2,tool_rounds:1,tokens:{total_tokens:500}}};
  push({type:'snapshot',messages:[message],busy:true,stage:'answering',turn_id:'turn'});const live=chat.locator('[data-chat-message-id="live-time"]');await expect(live).toContainText('正在输出');await expect(live.locator('time')).toHaveCount(0);await expect(live.locator('.session-chat-message-statistics')).toContainText('≥500');await chat.getByLabel('收起进展（2 条）').click();await expect(live).toBeHidden();
  push({type:'snapshot',messages:[{...message,streaming:false,timestamp:'2026-11-03T07:01:50Z',text:'进展已经完整输出。'}],busy:true,stage:'tools',turn_id:'turn'});await expect(live).toBeHidden();await chat.getByLabel('展开进展（2 条）').click();await expect(live.getByLabel('进展完成时间')).toHaveText('2026-11-03 · 15:01:50');await expect(live.locator('.session-chat-message-statistics')).toContainText('≥1 round | ≥2 calls');await expect(live.locator('.session-chat-message-duration')).toHaveText('5s');
  const alignment=await live.evaluate(node=>{
    const icon=node.parentElement!.querySelector('.session-chat-progress-marker svg')!.getBoundingClientRect();
    const time=node.querySelector('.session-chat-metadata-row time')!.getBoundingClientRect();
    return Math.abs(icon.y+icon.height/2-time.y-time.height/2);
  });
  expect(alignment).toBeLessThan(3);
  await page.screenshot({path:info.outputPath('timezone-completion-alignment.png')});
 }finally{await page.request.delete(`/api/sessions/${session.id}`).catch(()=>{});}
});
});
}
