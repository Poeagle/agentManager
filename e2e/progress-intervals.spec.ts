import {seedConversation} from './session-fixture';
import {test,expect,type Locator} from '@playwright/test';
import {createRequire} from 'node:module';
import {mkdirSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3');
test('progress badges and folding keep metadata separate from the message content',async({page,context},info)=>{
 const root=join(process.cwd(),'.test-data/e2e'),directory=join(root,'progress-interval-project'),docs=join(directory,'docs'),native='019ff001-4141-7414-8414-414141414143';
 mkdirSync(join(docs,'nested'),{recursive:true});mkdirSync(join(docs,'empty'));mkdirSync(join(docs,'reports.md'));writeFileSync(join(docs,'nested','README.md'),'# 从目录打开的文档\n\n目录树中的文件可以直接预览。');writeFileSync(join(docs,'index.html'),'<!doctype html><html><body><h1>目录内网页</h1></body></html>');
 const logs=join(root,'home/.codex/sessions');mkdirSync(logs,{recursive:true});
 const rec=(type:string,payload:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';
 const msg=(id:string,text:string,phase='commentary',turn_id='turn')=>rec('response_item',{type:'message',id,role:'assistant',phase,content:[{type:'output_text',text}],internal_chat_message_metadata_passthrough:{turn_id}});
 const usage=(total:number,last:number)=>rec('event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:total},last_token_usage:{total_tokens:last}}});
 const call=(id:string)=>rec('response_item',{type:'function_call',call_id:id,name:'exec',arguments:'{}'});
 const paragraph = '明白。你调大或调小平台字体时，正文跟着变了，旁边的时间、标签、提示这些小字却保持原样，比例就不协调了。我会先确认哪些文字没跟随设置，再修复并对比桌面和手机上的效果。';
 const progressText = paragraph + '\n\n# 项目检查\n\n## 工作目录\n\n### 文件\n\n#### 配置\n\n##### 依赖\n\n###### 测试';
 writeFileSync(join(logs,`rollout-${native}.jsonl`),rec('event_msg',{type:'task_started',turn_id:'turn'})+rec('event_msg',{type:'user_message',message:'Freehand 如何使用平台能力？能用一次日志分析举个例子吗？',turn_id:'turn'})+msg('one','First progress')+call('a')+usage(100,100)+msg('two',progressText)+call('b')+call('c')+usage(300,200)+msg('final','Finished','final_answer')+usage(600,300)+rec('event_msg',{type:'task_complete',turn_id:'turn',last_agent_message:'Finished'}));
 const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 const {project}=await(await page.request.post('/api/projects',{data:{name:'目录预览验证',path:directory}})).json();const {session}=await(await seedConversation(page, project.id)).json();
 const db=new Database(join(root,'agentmanager.db'));try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light',app_font_size:'16',app_font_family:''}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'目录预览'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
 try{
  await page.setViewportSize({width:1917,height:971});
  await page.goto('/');const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  const header = page.locator('.workspace-header');
  const tools = header.locator('.workspace-global-tool');
  await expect(tools.first()).toBeVisible();
  const activeChat=header.getByRole('button',{name:'对话',exact:true,pressed:true});
  await expect(activeChat).toBeVisible();
  await expect(chat.locator('.session-chat-editor')).toBeVisible();
  await page.screenshot({path:info.outputPath('desktop-workspace.png')});
  await expect(chat.locator('.conversation-user-card')).toBeVisible();
  const geometry = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const tools = Array.from(document.querySelectorAll('.workspace-global-tool'));
    return {
      header: box('.workspace-header').height,
      sidebar: box('.workspace-navigation').width,
      project: box('.workspace-project-row').height,
      session: box('.workspace-session-list .workspace-tab').height,
      label: tools.map(tool => tool.textContent?.trim()).join(''),
      toolWidths: [...new Set(tools.map(tool => tool.getBoundingClientRect().width))],
      toolGap: tools[1].getBoundingClientRect().left - tools[0].getBoundingClientRect().right,
      mode: box('.workspace-project-tool[aria-pressed=true]').height,
      messageGap: getComputedStyle(document.querySelector('.session-chat-message')!).marginBottom,
      userPadding: getComputedStyle(document.querySelector('.conversation-user-card')!).padding,
    };
  });
  expect(geometry).toEqual({header:32, sidebar:232, project:26, session:24, label:'',
    toolWidths:[28], toolGap:2, mode:26, messageGap:'16px', userPadding:'10px 12px 10px 16px'});
  await expect(header).toHaveCSS('background-color','rgb(251, 250, 247)');
  const brand = header.getByRole('heading', {name: 'Agents', exact: true});
  await expect(brand).toHaveText('Agents');
  expect(await brand.locator('span').evaluateAll(parts => parts.map(part =>
    [part.textContent, getComputedStyle(part).color]
  ))).toEqual([['Agent', 'rgb(239, 68, 68)'], ['s', 'rgb(0, 0, 0)']]);
  const conversationBackground = await chat.evaluate(node => getComputedStyle(node).backgroundColor);
  expect(conversationBackground).toBe('rgb(251, 250, 247)');
  await expect(page.locator('.workspace-navigation')).toHaveCSS('background-color', 'rgb(251, 250, 247)');
  await expect(page.locator('.workspace-session-sidebar:visible').first()).toHaveCSS('background-color', 'rgb(251, 250, 247)');
  await expect(page.locator('.workspace-session-list .workspace-tab[data-active=true]').first()).toHaveCSS('background-color','rgb(234, 231, 223)');
  await expect(activeChat).toHaveCSS('color','rgb(166, 56, 29)');
  const fontSizes = await header.evaluate(el => {
    const sizes = (selector: string) => Array.from(el.querySelectorAll(selector), node => getComputedStyle(node).fontSize);
    return {brand: sizes('.workspace-brand'),
      icons: [...new Set(Array.from(el.querySelectorAll('.workspace-project-tool svg'),icon=>icon.getBoundingClientRect().width))]};
  });
  expect(fontSizes).toEqual({brand:['13px'], icons:[16]});
  await expect(chat.locator('.session-chat-editor')).toHaveCSS('font-size', '16px');
  await expect(chat.locator('.conversation-user-card .session-chat-user-text').first()).toHaveCSS('font-size','16px');
  await expect(chat.locator('.session-chat-message.user time')).toHaveCount(0);
  const sentCard=chat.locator('.session-chat-message.user').first();
  await expect(sentCard.getByRole('button',{name:'引用这条消息'})).toHaveCount(0);
  await expect(sentCard.locator('.session-chat-message-meta svg')).toHaveCount(0);
  await expect(sentCard.locator('.session-chat-message-meta')).toHaveCSS('position','absolute');
  await sentCard.getByRole('button',{name:'查看消息全文'}).click();
  const sentDetails=page.getByRole('dialog',{name:'消息详情'});
  await expect(sentDetails.locator('time')).toBeVisible();
  await expect(sentDetails.getByRole('button',{name:'引用这条消息'})).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.screenshot({path:info.outputPath('workspace-light.png')});
  await expect(chat.locator('.session-chat-feed')).toHaveCSS('margin-left','46px');
  await header.screenshot({path:info.outputPath('compact-header.png')});
  await page.screenshot({path:info.outputPath('brand.png'), clip:{x:0, y:0, width:87, height:32}});
  const composer = chat.locator('.session-chat-input-tools');
  const sendActions = composer.locator('.session-chat-send-actions');
  const sendMode = composer.getByRole('combobox', { name: '发送模式' });
  await expect(sendMode).toBeVisible();
  await expect(sendMode).toHaveCSS('font-size', '12px');
  await expect(chat.locator('.session-chat-editor')).toHaveCSS('line-height','26px');
  await expect(chat.locator('.session-chat-editor')).toHaveCSS('letter-spacing','normal');
  await expect(sendActions).toBeVisible();
  // With short controls the send button shares their row and stays at the trailing edge.
  const toolsBox = (await composer.boundingBox())!;
  const actionsBox = (await sendActions.boundingBox())!;
  const modeBox = (await sendMode.boundingBox())!;
  expect(Math.abs(actionsBox.y + actionsBox.height / 2 - modeBox.y - modeBox.height / 2)).toBeLessThan(3);
  expect(toolsBox.x + toolsBox.width - actionsBox.x - actionsBox.width).toBeLessThan(2);
  const toggle=chat.getByLabel('展开进展（3 条）');
  await expect(toggle).toBeVisible();
  await expect(toggle.locator('.session-chat-progress-count')).toHaveCSS('font-size','14px');
  const arrow=toggle.locator('.session-chat-progress-chevron');
  const countBox=(await toggle.locator('.session-chat-progress-count').boundingBox())!;
  expect((await arrow.boundingBox())!.x-countBox.x-countBox.width).toBeLessThan(12);
  await expect(chat.getByText('First progress',{exact:true})).toBeHidden();await expect(chat.getByText('Finished',{exact:true})).toBeVisible();await toggle.click();
  await expect(chat.getByText('记录不完整 · 100 (—)｜— (—)｜— (—)｜— (—)｜— (—) · 1 round | 1 call',{exact:true})).toBeVisible();
  await expect(chat.getByText('记录不完整 · 200 (—)｜— (—)｜— (—)｜— (—)｜— (—) · 1 round | 2 calls',{exact:true})).toBeVisible();
  const reply=chat.getByRole('region',{name:/^codex 进展$/i});
  const finalUsage = reply.locator('footer .session-chat-message-statistics');
  await expect(finalUsage).toHaveAttribute('title',/Usage between completed Final boundaries/);
  await expect(finalUsage).toHaveAttribute('title',/Total 600[;]/);
  await expect(finalUsage).toContainText('3 rounds | 3 calls');
  await expect(reply.locator('.session-chat-agent-icon')).toHaveCount(1);
  await expect(reply.locator('.session-chat-kind')).toHaveAttribute('aria-label','Final answer');
  await expect(reply.locator('article[data-phase=final]')).toContainText('Finished');
  await expect(chat.getByRole('region',{name:/^codex 进展$/i})).toHaveCSS('border-left-width','0px');
  await expect(chat.locator('.session-chat-message[data-phase="final"]')).toHaveCSS('border-left-width','0px');
  await page.mouse.move(0,0);
  await expect(finalUsage).toHaveText(/600 .*3 rounds \| 3 calls/,{useInnerText:true});
  const stepUsage=reply.locator('.session-chat-progress-entry .session-chat-message-statistics').first();
  await expect(stepUsage).toHaveText('100 (—)',{useInnerText:true});
  await stepUsage.focus();
  await expect(stepUsage).toHaveText(/1 round \| 1 call/,{useInnerText:true});
  await stepUsage.press('Escape');
  await expect(stepUsage).toHaveText('100 (—)',{useInnerText:true});
  const headings = chat.locator('.conversation-markdown').getByRole('heading');
  await expect(headings).toHaveCount(6);
  const sizes = ['26px','22px','19px','14px','14px','14px'];
  for (const [index,heading] of (await headings.all()).entries()) {
    await expect(heading).toHaveCSS('font-size',sizes[index]);
    await expect(heading).toHaveCSS('font-weight', '600');
  }
  await expect(headings.first()).toHaveCSS('letter-spacing','-0.26px');
  await expect(headings.first()).toHaveCSS('line-height','36.4px');
  const checkRows=async()=>{for(const article of await chat.locator('.session-chat-message.assistant').all()){
    await expect(article.locator('.conversation-markdown')).toHaveCSS('font-size','17px');
    await expect(article.locator('.conversation-markdown')).toHaveCSS('line-height','29.75px');
    expect(await article.evaluate(node=>{
      const content=node.querySelector('.conversation-markdown')!.getBoundingClientRect();
      const footer=node.querySelector('footer');
      if (footer) return footer.getBoundingClientRect().top >= content.bottom;
      return node.querySelector('.session-chat-metadata-row')!.getBoundingClientRect().bottom <= content.top;
    })).toBe(true);
  }};
  await checkRows();await chat.getByLabel('收起进展（3 条）').click();await expect(chat.getByText('First progress',{exact:true})).toBeHidden();await expect(chat.getByText('Finished',{exact:true})).toBeVisible();await chat.getByLabel('展开进展（3 条）').click();await expect(chat.locator('.conversation-inline-meta')).toHaveCount(0);
  const final=chat.locator('.session-chat-message[data-phase="final"]').filter({hasText:'Finished'});
  const finalHeading=reply.locator('.session-chat-final-heading');
  const footer=final.locator('footer');
  const badge=finalHeading.getByRole('img',{name:'Final answer'});
  const statistics=finalUsage;
  const quote=footer.getByRole('button',{name:'引用这条消息'});
  const copy=footer.getByRole('button',{name:'复制Agent 回复'});
  await expect(chat.getByRole('separator',{name:/阅读宽度/})).toHaveCount(0);
  await page.mouse.move(0,0);
  await page.screenshot({path:info.outputPath('reading-workspace.png')});
  const centerY=async(locator:Locator)=>{const box=(await locator.boundingBox())!;return box.y+box.height/2;};
  expect(Math.abs(await centerY(badge)-await centerY(finalHeading.locator('.session-chat-agent-icon')))).toBeLessThan(3);
  const savedSize = await page.evaluate(() => document.documentElement.style.getPropertyValue('--app-font-size'));
  await page.evaluate(() => document.documentElement.style.setProperty('--app-font-size', '20px'));
  await expect(finalHeading.locator('.session-chat-progress-count')).toHaveCSS('font-size','17.5px');
  await expect(reply.locator('.session-chat-progress-entry time').first()).toHaveCSS('font-size','15px');
  await expect(stepUsage).toHaveCSS('font-size','15px');
  await expect(statistics).toHaveCSS('font-size','15px');
  await page.screenshot({path:info.outputPath('reading-large.png')});
  await page.evaluate(size => document.documentElement.style.setProperty('--app-font-size', size), savedSize);
  const baseline=await centerY(footer.locator('time'));
  for(const element of [footer.locator('.session-chat-message-duration'),statistics,quote,copy]){
    await expect(element).toBeVisible();
    expect(Math.abs(await centerY(element)-baseline)).toBeLessThan(3);
  }
  await expect(finalHeading).toContainText('3 steps');
  const summaryColumns=await footer.evaluate(row=>['.session-chat-timestamp','.session-chat-message-duration','.session-chat-message-statistics'].map(selector=>row.querySelector(selector)!.getBoundingClientRect().x));
  expect(summaryColumns).toEqual([...summaryColumns].sort((a,b)=>a-b));
  const firstStep=reply.locator('.session-chat-progress-entry').first();
  expect(await centerY(firstStep.locator('time'))-await centerY(finalHeading)).toBeLessThan(29);
  expect(summaryColumns[2]-summaryColumns[1]).toBeLessThan(100);
  const stepColumns=await reply.locator('.session-chat-progress-entry, .session-chat-final-step').evaluateAll(rows=>rows.map(row=>
    ['time','.session-chat-message-duration','.session-chat-message-statistics'].map(selector=>row.querySelector(selector)!.getBoundingClientRect().x)));
  expect(stepColumns).toHaveLength(3);
  for(const columns of stepColumns){
    columns.slice(0,2).forEach((x,index)=>expect(x).toBeCloseTo(stepColumns[0][index],0));
    expect(columns[2]).toBeGreaterThan(columns[1]);
  }
  const markers=reply.locator('.session-chat-progress-marker svg');
  await expect(markers).toHaveCount(3);
  const dots=await markers.evaluateAll(nodes=>nodes.map(node=>{
    const {x,width,height}=node.getBoundingClientRect();
    return {x,width,height,color:getComputedStyle(node).color};
  }));
  expect(dots[1]).toEqual(dots[0]);
  expect(dots[2]).toEqual(dots[0]);
  expect(dots[0].color).toBe('rgb(22, 163, 74)');
  await expect(footer).not.toContainText('Est. USD');
  const statsEnd=async()=>{const box=(await statistics.boundingBox())!;return box.x+box.width;};
  expect(await statsEnd()).toBeLessThan((await quote.boundingBox())!.x);
  await reply.screenshot({path:info.outputPath('final-metadata-desktop.png')});
  const finalStep=final.locator('.session-chat-final-step');
  await expect(finalStep.getByLabel('最终答复完成时间')).toBeVisible();
  await expect(finalStep.locator('.session-chat-message-statistics')).toHaveAttribute('title',/Total 300[;]/);
  await expect(page.getByRole('button',{name:'对话',exact:true}).first()).toBeVisible();
  await page.screenshot({path:info.outputPath('progress-interval-english.png')});
  await page.setViewportSize({width:1320,height:940});
  await page.evaluate(() => document.fonts.ready);
  // A full-width paragraph can still have two half-empty lines when balanced.
  const progress = reply.getByText(paragraph, {exact:true});
  const lines = await progress.evaluate(node => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const width = node.getBoundingClientRect().width;
    return Array.from(range.getClientRects(), rect => rect.width / width);
  });
  expect(lines).toHaveLength(2);
  expect(lines[0]).toBeGreaterThan(.95);
  await expect(final.locator('.conversation-markdown > p').first()).toHaveCSS('text-wrap-style','auto');
  await expect(headings.first()).toHaveCSS('text-wrap-style','balance');
  const question = chat.locator('.conversation-user-card .session-chat-user-text').first();
  expect(await question.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({width:390,height:844});await checkRows();
  await expect.poll(()=>reply.evaluate(node=>node.scrollWidth-node.clientWidth)).toBe(0);
  await expect.poll(()=>chat.locator('.session-chat-scroll').evaluate(node=>node.scrollWidth-node.clientWidth)).toBe(0);
  const mobileTools = header.getByRole('button', { name: '工作区工具' });
  await mobileTools.click();
  await mobileTools.click();
  await expect(mobileTools).toHaveAttribute('aria-expanded','false');
  await expect(page.getByRole('button', { name: 'Refresh session status' })).toBeInViewport({ratio: 1});
  await expect(page.getByRole('button', { name: 'Details', exact: true })).toBeInViewport({ratio: 1});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:info.outputPath('progress-cards-mobile.png')});
  expect(await finalHeading.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await expect(statistics).toBeVisible();
  expect(Math.abs(await centerY(copy)-await centerY(quote))).toBeLessThan(3);
  expect(await statsEnd()).toBeLessThan((await quote.boundingBox())!.x);
  await reply.screenshot({path:info.outputPath('final-metadata-mobile.png')});
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await finalHeading.locator('.session-chat-progress-chevron').click();
  await expect(finalHeading).toHaveAttribute('aria-expanded','false');
  await expect(final).toBeVisible();
  await expect(finalStep).toBeHidden();
  await reply.screenshot({path:info.outputPath('final-collapsed-mobile.png')});
  await expect(statistics).toHaveText(/3 rounds/, {useInnerText:true});
  await expect.poll(()=>footer.evaluate(row=>row.scrollWidth-row.clientWidth)).toBe(0);
  await page.mouse.move(0,0);
  await copy.click();
  await expect(finalHeading).toHaveAttribute('aria-expanded','false');
  await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toBe('Finished');
  await quote.click();
  await expect(finalHeading).toHaveAttribute('aria-expanded','false');
  await expect(chat.locator('.session-chat-composer').getByText('Finished',{exact:true})).toBeVisible();
  await chat.getByRole('button',{name:'移除引用'}).click();
  // The new native turn has only 50 tokens. Include the interrupted work from
  // the preceding turn, but exclude the already completed first conclusion.
  const log=join(logs,`rollout-${native}.jsonl`);
  const {readFileSync}=await import('node:fs');const firstFinal=readFileSync(log,'utf8').trim().split('\n').map(line=>JSON.parse(line)).find(row=>row.payload?.id==='final');
  // A 1h34m55s billing interval includes the idle gap before this retry.
  const at=(seconds:number)=>new Date(Date.parse(firstFinal.timestamp)+seconds*1000).toISOString();
  const timed=(seconds:number,line:string)=>JSON.stringify({...JSON.parse(line),timestamp:at(seconds)})+'\n';
  appendFileSync(log,
    timed(5636,rec('event_msg',{type:'task_started',turn_id:'interrupted'}))+
    timed(5637,call('retry-a'))+timed(5638,usage(700,100))+
    timed(5638,rec('event_msg',{type:'task_complete',turn_id:'interrupted'}))+
    timed(5639,rec('event_msg',{type:'task_started',turn_id:'retry'}))+
    timed(5640,call('retry-b'))+timed(5695,msg('second-final','Second conclusion','final_answer','retry'))+
    timed(5696,usage(750,50))+timed(5697,rec('event_msg',{type:'task_complete',turn_id:'retry',last_agent_message:'Second conclusion'})));
  const second=chat.locator('.session-chat-message[data-phase="final"]').filter({hasText:'Second conclusion'});
  await expect(second.getByText('记录不完整 · 150 (—)｜— (—)｜— (—)｜— (—)｜— (—) · 2 rounds | 2 calls',{exact:true})).toBeVisible();
  await expect(second.getByText('56s',{exact:true})).toBeVisible();
  await page.reload();await expect(second.getByText('记录不完整 · 150 (—)｜— (—)｜— (—)｜— (—)｜— (—) · 2 rounds | 2 calls',{exact:true})).toBeVisible();await expect(second.getByText('56s',{exact:true})).toBeVisible();
  await chat.getByLabel('展开进展（3 条）').click();
  await expect(finalStep.locator('.session-chat-message-statistics')).toHaveAttribute('title',/Total 300[;]/);
  await expect(statistics).toHaveAttribute('title',/Total 600[;]/);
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
  const {session} = await (await seedConversation(page, project.id)).json();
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
