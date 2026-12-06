import {test,expect} from '@playwright/test';
import {createRequire} from 'node:module';
import {mkdirSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3');
test('progress badges and folding keep metadata separate from the message content',async({page},info)=>{
 const root=join(process.cwd(),'.test-data/e2e'),directory=join(root,'progress-interval-project'),docs=join(directory,'docs'),native='019ff001-4141-7414-8414-414141414143';
 mkdirSync(join(docs,'nested'),{recursive:true});mkdirSync(join(docs,'empty'));mkdirSync(join(docs,'reports.md'));writeFileSync(join(docs,'nested','README.md'),'# 从目录打开的文档\n\n目录树中的文件可以直接预览。');writeFileSync(join(docs,'index.html'),'<!doctype html><html><body><h1>目录内网页</h1></body></html>');
 const logs=join(root,'home/.codex/sessions');mkdirSync(logs,{recursive:true});
 const rec=(type:string,payload:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';
 const msg=(id:string,text:string,phase='commentary',turn_id='turn')=>rec('response_item',{type:'message',id,role:'assistant',phase,content:[{type:'output_text',text}],internal_chat_message_metadata_passthrough:{turn_id}});
 const usage=(total:number,last:number)=>rec('event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:total},last_token_usage:{total_tokens:last}}});
 const call=(id:string)=>rec('response_item',{type:'function_call',call_id:id,name:'exec',arguments:'{}'});
 writeFileSync(join(logs,`rollout-${native}.jsonl`),rec('event_msg',{type:'task_started',turn_id:'turn'})+rec('event_msg',{type:'user_message',message:'Check interval usage',turn_id:'turn'})+msg('one','First progress')+call('a')+usage(100,100)+msg('two','Second progress')+call('b')+call('c')+usage(300,200)+msg('final','Finished','final_answer')+usage(600,300)+rec('event_msg',{type:'task_complete',turn_id:'turn',last_agent_message:'Finished'}));
 const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 const {project}=await(await page.request.post('/api/projects',{data:{name:'目录预览验证',path:directory}})).json();const {session}=await(await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:directory,mode:'terminal'}})).json();
 const db=new Database(join(root,'agentmanager.db'));try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'目录预览'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
 try{
  await page.goto('/');const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  const toggle=chat.getByLabel('展开进展（2 条）');await expect(toggle).toBeVisible();await expect(chat.getByText('First progress',{exact:true})).toBeHidden();await expect(chat.getByText('Finished',{exact:true})).toBeVisible();await toggle.click();
  await expect(chat.getByText('记录不完整 · Total｜Input｜Cache｜Reasoning｜Output｜Est. USD : 100 (—)｜— (—)｜— (—)｜— (—)｜— (—) · 1 round | 1 call',{exact:true})).toBeVisible();
  await expect(chat.getByText('记录不完整 · Total｜Input｜Cache｜Reasoning｜Output｜Est. USD : 200 (—)｜— (—)｜— (—)｜— (—)｜— (—) · 1 round | 2 calls',{exact:true})).toBeVisible();
  await expect(chat.locator('[data-phase=final]').getByText('记录不完整 · Total｜Input｜Cache｜Reasoning｜Output｜Est. USD : 600 (—)｜— (—)｜— (—)｜— (—)｜— (—) · 3 rounds | 3 calls',{exact:true})).toBeVisible();
  expect(await chat.locator('.session-chat-message-statistics').first().getAttribute('title')).toContain('Usage for the Items in this Progress.');
  await expect(chat.locator('.session-chat-message-statistics').first()).toHaveAttribute('title',/Total 300[;]/);
  await expect(chat.getByRole('region',{name:/^codex 进展$/i}).locator('.session-chat-kind')).toHaveText('progress');
  await expect(chat.locator('.session-chat-message[data-phase="final"] .session-chat-kind')).toHaveText('Final answer');
  await expect(chat.getByRole('region',{name:/^codex 进展$/i})).toHaveCSS('border-left-width','0px');
  await expect(chat.locator('.session-chat-message[data-phase="final"]')).toHaveCSS('border-left-width','1px');
  const checkRows=async()=>{for(const article of await chat.locator('.session-chat-message.assistant').all()){
    const geometry=await article.evaluate(node=>{const meta=node.querySelector('.session-chat-metadata-row')!,content=node.querySelector('.conversation-markdown')!;return {bottom:meta.getBoundingClientRect().bottom,top:content.getBoundingClientRect().top,first:meta.querySelector('.session-chat-message-meta')!.firstElementChild?.tagName,final:node.classList.contains('session-chat-message-final')};});
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.top);expect(geometry.first).toBe(geometry.final?'SPAN':'TIME');
  }};
  await checkRows();await chat.getByLabel('收起进展（2 条）').click();await expect(chat.getByText('First progress',{exact:true})).toBeHidden();await expect(chat.getByText('Finished',{exact:true})).toBeVisible();await chat.getByLabel('展开进展（2 条）').click();await expect(chat.locator('.conversation-inline-meta')).toHaveCount(0);
  const finalHeading=chat.locator('.session-chat-final-heading');
  const finalRow=await finalHeading.evaluate(node=>{const label=node.querySelector('.session-chat-kind')!.getBoundingClientRect(),time=node.querySelector('time')!.getBoundingClientRect();return {labelTop:label.top,labelBottom:label.bottom,timeTop:time.top,timeBottom:time.bottom};});
  expect(finalRow.timeTop).toBeLessThan(finalRow.labelBottom);expect(finalRow.timeBottom).toBeGreaterThan(finalRow.labelTop);
  await expect(chat.locator('.session-chat-message[data-phase="final"] .session-chat-body .session-chat-message-meta')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'对话',exact:true}).first()).toBeVisible();
  await page.screenshot({path:info.outputPath('progress-interval-english.png')});
  await page.setViewportSize({width:390,height:844});await checkRows();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:info.outputPath('progress-cards-mobile.png')});
  // The new native turn has only 50 tokens. Include the interrupted work from
  // the preceding turn, but exclude the already completed first conclusion.
  const log=join(logs,`rollout-${native}.jsonl`);
  const {readFileSync}=await import('node:fs');const firstFinal=readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line)).find(row=>row.payload?.id==='final');
  const secondTime=new Date(Date.parse(firstFinal.timestamp)+60000).toISOString();
  const secondFinal=JSON.parse(msg('second-final','Second conclusion','final_answer','retry'));secondFinal.timestamp=secondTime;
  appendFileSync(log,rec('event_msg',{type:'task_started',turn_id:'interrupted'})+call('retry-a')+usage(700,100)+rec('event_msg',{type:'task_complete',turn_id:'interrupted'})+rec('event_msg',{type:'task_started',turn_id:'retry'})+call('retry-b')+JSON.stringify(secondFinal)+'\n'+usage(750,50)+rec('event_msg',{type:'task_complete',turn_id:'retry',last_agent_message:'Second conclusion'}));
  const second=chat.locator('.session-chat-message[data-phase="final"]').filter({hasText:'Second conclusion'});
  await expect(second.getByText('记录不完整 · Total｜Input｜Cache｜Reasoning｜Output｜Est. USD : 150 (—)｜— (—)｜— (—)｜— (—)｜— (—) · 2 rounds | 2 calls',{exact:true})).toBeVisible();
  await expect(second.getByText('Total time: 1m 0s',{exact:true})).toBeVisible();
  await page.reload();await expect(second.getByText('记录不完整 · Total｜Input｜Cache｜Reasoning｜Output｜Est. USD : 150 (—)｜— (—)｜— (—)｜— (—)｜— (—) · 2 rounds | 2 calls',{exact:true})).toBeVisible();await expect(second.getByText('Total time: 1m 0s',{exact:true})).toBeVisible();
 }finally{await page.request.delete(`/api/sessions/${session.id}`).catch(()=>{});}
});

test('refresh keeps the active Codex continuation in progress before the live stream attaches', async ({page}) => {
  const root = join(process.cwd(), '.test-data/e2e');
  const projectPath = join(root, 'progress-refresh-project');
  const nativeId = '019ff001-4141-7414-8414-414141414144';
  const logs = join(root, 'home/.codex/sessions');
  const log = join(logs, `rollout-${nativeId}.jsonl`);
  mkdirSync(projectPath, {recursive: true});
  mkdirSync(logs, {recursive: true});
  const record = (type: string, payload: unknown) => JSON.stringify({type, payload, timestamp: new Date().toISOString()}) + '\n';
  const start = (turnId: string) => record('event_msg', {type: 'task_started', turn_id: turnId});
  const complete = (turnId: string, text: string) =>
    record('event_msg', {type: 'task_complete', turn_id: turnId, last_agent_message: text});
  const output = (id: string, text: string) =>
    record('response_item', {type: 'message', role: 'assistant', id, content: [{type: 'output_text', text}]});
  const progress = '正在执行下一步';
  writeFileSync(log, start('first') + record('event_msg', {type: 'user_message', message: '自动续接任务'}) +
    output('previous-answer', '上一轮已完成') + complete('first', '上一轮已完成') +
    start('continuation') + output('current-progress', progress));

  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: {username: 'e2e-admin', password: 'test-password'},
  })).ok()).toBeTruthy();
  const {project} = await (await page.request.post('/api/projects', {data: {name: '刷新进展', path: projectPath}})).json();
  const {session} = await (await page.request.post('/api/sessions', {
    data: {project_id: project.id, project_path: projectPath, mode: 'terminal'},
  })).json();
  const db = new Database(join(root, 'agentmanager.db'));
  try {
    db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex', nativeId, session.id);
  } finally { db.close(); }
  await page.request.put('/api/settings', {data: {settings: {statusline_prompted: 'true'}}});
  await page.request.put('/api/user-state/app', {data: {value: {
    projectTabs: [{projectId: project.id, projectName: project.name}], activeTab: `project-${project.id}`,
  }}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, {data: {value: {
    terminalInstances: [{id: session.id, label: '刷新进展'}], activeTerminalId: session.id,
  }}});

  const history = await (await page.request.get(`/api/sessions/${session.id}/conversation`)).json();
  const currentItem = history.messages.find((message: {text: string}) => message.text === progress);
  expect(currentItem).toBeDefined();
  let resumeStream: (() => void) | undefined;
  await page.routeWebSocket(`**/api/sessions/${session.id}/conversation/stream?*`, socket => {
    resumeStream = () => socket.send(JSON.stringify({
      type: 'snapshot', busy: true, stage: 'tools', turn_id: 'continuation',
      messages: [{id: currentItem.id, role: 'assistant', text: progress, phase: 'commentary', turn_id: 'continuation'}],
    }));
  });
  await page.addInitScript(text => {
    new MutationObserver(() => {
      if (Array.from(document.querySelectorAll('[data-phase="final"]')).some(node => node.textContent?.includes(text)))
        document.documentElement.dataset.progressWasFinal = 'true';
    }).observe(document, {subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-phase']});
  }, progress);

  const chat = page.getByRole('region', {name: '会话对话'}).filter({visible:true});
  const progressCard = chat.getByRole('region', {name: /^codex 进展$/i}).filter({hasText: progress});
  try {
    await page.goto('/');
    await expect.poll(() => !!resumeStream).toBe(true);
    resumeStream!();
    await expect(progressCard.getByText(progress, {exact: true})).toBeVisible();

    resumeStream = undefined;
    await page.reload();
    await expect(progressCard).toBeVisible();
    // The fixture has no live runtime yet, so the progress body can be folded.
    await expect(progressCard.getByText(progress, {exact: true})).toHaveCount(1);
    await expect(chat.locator('[data-phase="final"]').getByText('上一轮已完成', {exact: true})).toBeVisible();
    await expect.poll(() => !!resumeStream).toBe(true);
    resumeStream!();
    await expect(progressCard.getByText(progress, {exact: true})).toBeVisible();
    expect(await page.locator('html').getAttribute('data-progress-was-final')).toBeNull();

    appendFileSync(log, output('current-answer', '下一步已完成') + complete('continuation', '下一步已完成'));
    await page.reload();
    await expect(chat.locator('[data-phase="final"]').getByText('下一步已完成', {exact: true})).toBeVisible();
    expect(await page.locator('html').getAttribute('data-progress-was-final')).toBeNull();
  } finally {
    await page.request.delete(`/api/sessions/${session.id}`).catch(() => {});
  }
});
