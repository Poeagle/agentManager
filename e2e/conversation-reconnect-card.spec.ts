import {expect,test} from '@playwright/test';
import {appendFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';

test('successive native reconnect notices update one compact card and survive reload',async({page})=>{
 const auth=await(await page.request.get('/api/auth/status')).json();
 expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 const root=join(process.cwd(),'.test-data/e2e'),path=join(root,'reconnect-card');mkdirSync(path,{recursive:true});
 const {project}=await(await page.request.post('/api/projects',{data:{name:'重连提示',path}})).json();
 const {session}=await(await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:path,mode:'terminal'}})).json();
 const native='019ff001-dead-7bee-8bee-deadbeef1239',dir=join(root,'home/.codex/sessions');mkdirSync(dir,{recursive:true});
 const file=join(dir,`rollout-${native}.jsonl`),row=(payload:unknown,timestamp=new Date().toISOString())=>JSON.stringify({type:'event_msg',timestamp,payload})+'\n';
 writeFileSync(file,row({type:'task_started',turn_id:'retry-turn'})+row({type:'user_message',message:'检查连接'}));
 const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3'),db=new Database(join(root,'agentmanager.db'));
 try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
 await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});
 await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'重连提示'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
 let push!:(value:unknown)=>void;
 let baseline: unknown = {type:'snapshot',messages:[],busy:true,stage:'waiting',turn_id:'retry-turn'};
 await page.routeWebSocket('**/conversation/stream*',socket=>{
  push=value=>socket.send(JSON.stringify(value));
  push(baseline);
 });
 try{
  await page.goto('/');await expect(page.getByText('检查连接',{exact:true})).toBeVisible();
  const message = (n:number) => ({
   id: `retry-${n}`, role:'assistant', phase:'error', text: `Reconnecting... ${n}/5`, turn_id:'retry-turn',
   timestamp:new Date().toISOString(), error:{code:'response_stream_disconnected',will_retry:true},
  });
  const card = page.locator('.session-chat-error-notice');
  const details = card.locator('details.conversation-card');
  const summary = details.locator('summary');
  const original = details.locator('.session-chat-error-original');
  const retries:ReturnType<typeof message>[] = [];
  for (let n=2; n<=5; n++) {
   const retry = message(n);
   retries.push(retry);
   appendFileSync(file,row({type:'error',turn_id:'retry-turn',message:retry.text,codex_error_info:'response_stream_disconnected',will_retry:true},retry.timestamp));
   push({type:'snapshot',messages:retries,busy:true,stage:'waiting',turn_id:'retry-turn'});
   await expect(card).toHaveCount(1);
   await expect(summary).toContainText(`正在重连 ${n}/5`);
   await expect(summary.locator('time')).toHaveAttribute('datetime', retry.timestamp);
   await expect(original).toBeHidden();
  }
  expect((await card.boundingBox())!.height).toBeLessThanOrEqual(32);
  const copy = card.getByRole('button',{name:'复制错误信息'});
  await page.context().grantPermissions(['clipboard-read','clipboard-write']);
  await copy.click();
  await expect(card.getByRole('button',{name:'已复制'})).toBeVisible();
  await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe('Reconnecting... 5/5');
  await expect(original).toBeHidden();
  await summary.press('Enter');
  await expect(original).toHaveText('Reconnecting... 5/5');
  await expect(original).toBeVisible();
  await summary.press('Space');
  await expect(original).toBeHidden();

  await page.reload();
  await expect(card).toHaveCount(1);
  await expect(summary).toContainText('重连 5/5');
  await expect(original).toBeHidden();
  await page.setViewportSize({width:390,height:844});
  await expect(summary.locator('time')).toBeVisible();
  await expect(copy).toBeVisible();
  expect((await card.boundingBox())!.height).toBeLessThanOrEqual(32);
  expect(await card.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
  await summary.click();
  await expect(original).toBeVisible();

  const overload = {
   ...message(1), id:'overload-wait', error:{code:'server_overloaded',will_retry:true},
   timestamp:'2026-12-12T14:03:08.000Z',
  };
  const startedAt = '2026-12-12T14:04:49.000Z';
  const waiting = {
   busy:true, stage:'waiting', turn_id:'retry-turn',
   native_retry:{message_id:overload.id,started_at:startedAt},
  };
  baseline = {type:'snapshot',messages:[overload],...waiting};
  push(baseline);
  const activeWait = page.locator('[data-chat-message-id="overload-wait"]');
  await expect(activeWait).toContainText('模型服务繁忙 · 等待自动重试 1/5');
  await expect(activeWait.locator('time')).toHaveAttribute('datetime',startedAt);
  await page.reload();
  await expect(activeWait).toContainText('模型服务繁忙 · 等待自动重试 1/5');
  await activeWait.locator('summary').click();
  await expect(activeWait).toContainText('无需再发消息');
  push({type:'patch',upserts:[],deltas:[],state:{...waiting,stage:'tools',native_retry:null}});
  await expect(activeWait).toContainText('模型服务重试 1/5 已结束');
 }finally{await page.request.delete(`/api/sessions/${session.id}`);await page.request.delete(`/api/projects/${project.id}`);}
});
