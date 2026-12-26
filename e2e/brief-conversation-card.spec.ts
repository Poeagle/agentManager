import {expect,test} from '@playwright/test';
import {mkdirSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {CONVERSATION_HISTORY_HINT} from '../server/src/shared/conversation-brief';

test('restores the brief-history card and current request after a reload',async({page},testInfo)=>{
 const status=await(await page.request.get('/api/auth/status')).json();
 expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 const root=join(process.cwd(),'.test-data/e2e'),path=join(root,'brief-context-project'),directory=join(root,'home/.codex/sessions');
 mkdirSync(path,{recursive:true});mkdirSync(directory,{recursive:true});
 const {project}=await(await page.request.post('/api/projects',{data:{name:'Brief context',path}})).json();
 const {session}=await(await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:path,mode:'terminal'}})).json();
 const upload=await page.request.post(`/api/sessions/${session.id}/paste-image`,{data:{
  dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9hZsEAAAAASUVORK5CYII=',
 }});
 expect(upload.ok()).toBeTruthy();
 const {path:attachmentPath}=await upload.json();
 const native='019ff001-abcd-7abc-8abc-abcdefabcd01',file=join(directory,`rollout-${native}.jsonl`);
 const documentLines = ['# 接入文档', '', ...Array.from({length:40}, (_,index)=>['说明 '+(index+1), '']).flat(), '**目标段落**'];
 writeFileSync(join(path,'integration.md'),documentLines.join('\n'));
 const context={version:1,turns:[
  {input:'上一轮需求',scheduled_task:'每日巡检',progress:'确认了问题',
   conclusion:'上一轮结论\n\n`integration.md` 和 [查看接入文档](integration.md#L'+documentLines.length+')',
   attachments:[{kind:'image',name:'截图.png',path:attachmentPath}]},
  {input:'同第 1 轮定时任务提示词',input_ref:1,scheduled_task:'每日巡检',conclusion:'本次结论'},
 ],truncated:false,older_omitted:false,omitted_turns:0};
 const text='以下是上一会话的记录节选，可能不完整，仅供当前需求参考：\n<agentmanager_brief_context>\n'+JSON.stringify(context)+'\n</agentmanager_brief_context>\n\n如需查看更早的对话，请调用平台 MCP 的 `history` 工具。\n\n当前需求：\n继续新的工作';
 const userItem=(id:string,text:string)=>JSON.stringify({type:'response_item',timestamp:'2026-11-21T04:00:00Z',payload:{type:'message',id,role:'user',content:[{type:'input_text',text}]}})+'\n';
 const startup=userItem('startup','# AGENTS.md instructions\n\n<INSTRUCTIONS>\n启动时注入的项目说明。\n</INSTRUCTIONS>\n<environment_context><cwd>/project</cwd></environment_context>');
 const laterContext=userItem('later-context','<environment_context><cwd>/later-project</cwd></environment_context>');
 writeFileSync(file,startup+userItem('brief-user',text)+laterContext);
 const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3'),db=new Database(join(root,'agentmanager.db'));
 try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
 try{
  const previous = await page.request.get(`/api/sessions/${session.id}/conversation/brief`, {
    params: { expected_native_id: native, draft_bytes: Buffer.byteLength('继续任务') },
  });
  expect(previous.ok()).toBeTruthy();
  const {prefix} = await previous.json();
  expect(prefix).toContain('上一轮需求');
  expect(prefix).toContain('继续新的工作');
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'简要压缩测试'}],activeTerminalId:session.id,explorerInstances:[]}}});
  await page.goto('/');
  const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  const card=chat.locator('[data-context-kind="brief_compaction"] button');
  const summary = chat.locator('.conversation-user-card .session-chat-user-text');
  await expect(summary).toHaveCSS('font-weight','400');
  await expect(card).toBeVisible();await expect(card).toHaveText('简要压缩');
  await expect(card.locator('.conversation-card-icon svg')).toBeVisible();
  await expect(card.locator('.conversation-card-chevron')).toBeVisible();
  await expect(chat.getByText('继续新的工作',{exact:true})).toBeVisible();
  await expect(chat.getByText('上一轮需求',{exact:true})).toHaveCount(0);
  const automaticTitle='系统提示词 · AGENTS.md';
  const context=chat.getByText('会话上下文',{exact:true});
  const panel=chat.getByRole('list',{name:'已注入的上下文'});
  const automatic=panel.getByRole('button',{name:/^AGENTS\.md/});
  await expect(context).toBeVisible();
  await context.click();
  await expect(automatic).toBeVisible();
  await expect(chat.getByText('启动时注入的项目说明。',{exact:false})).toHaveCount(0);
  await automatic.click();
  const automaticDialog=page.getByRole('dialog',{name:automaticTitle});
  const autoTitle = automaticDialog.getByRole('heading',{name:automaticTitle});
  await expect(autoTitle).toHaveCSS('font-size','13px');
  expect(await autoTitle.evaluate(node => node.getBoundingClientRect().top - node.closest('[role="dialog"]')!.getBoundingClientRect().top)).toBeLessThanOrEqual(10);
  await expect(automaticDialog.getByText('启动时注入的项目说明。',{exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await panel.getByRole('button',{name:/^agent 自带/}).click();
  const environmentDialog=page.getByRole('dialog',{name:'系统提示词 · agent 自带'});
  await expect(environmentDialog.getByText('/project',{exact:true})).toBeVisible();
  await expect(environmentDialog.getByText('/later-project',{exact:true})).toHaveCount(0);
  await page.keyboard.press('Escape');
  await context.click();
  await card.click();
  let dialog=page.getByRole('dialog',{name:'简要压缩详情'});
  await expect(dialog.getByText('上一轮需求',{exact:true})).toBeVisible();
  await expect(dialog.getByText('确认了问题',{exact:true})).toBeVisible();
  await expect(dialog.getByText('上一轮结论',{exact:true})).toBeVisible();
  await expect(dialog.getByText('同第 1 轮定时任务提示词',{exact:true})).toBeVisible();
  await expect(dialog.getByText('本次结论',{exact:true})).toBeVisible();
  await expect(dialog.getByText(CONVERSATION_HISTORY_HINT,{exact:true})).toBeVisible();
  const checkDetails = async () => {
    const link = dialog.getByRole('link',{name:'integration.md',exact:true});
    await expect(link).toBeVisible();
    await expect(link.locator('svg')).toHaveCount(0);
    const filename = link.locator('.conversation-file-reference');
    await expect(filename).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
    await expect(filename).toHaveCSS('border-width','0px');
    await expect(dialog.getByRole('heading',{name:'简要压缩详情',exact:true})).toHaveCSS('font-size','13px');
    for (const heading of await dialog.getByRole('heading').filter({hasNotText:'简要压缩详情'}).all()) {
      await expect(heading).toHaveCSS('font-size','14px');
      await expect(heading).toHaveCSS('font-weight','700');
    }
    for (const text of ['用户输入','上一轮需求','确认了问题','上一轮结论']) {
      for (const field of await dialog.getByText(text,{exact:true}).all()) {
        await expect(field).toHaveCSS('font-size','14px');
      }
    }
  };
  await checkDetails();
  await page.screenshot({path:testInfo.outputPath('brief-details-desktop.png')});
  await dialog.getByRole('link',{name:'查看接入文档'}).press('Enter');
  const document=page.getByRole('dialog',{name:'文件预览 · integration.md'});
  const heading=document.getByRole('heading',{name:'接入文档'});
  await expect(heading).toBeVisible();
  const renderedTarget=document.locator('.document-line-target');
  await expect(renderedTarget).toHaveText('目标段落');
  await expect(renderedTarget).toHaveCSS('outline-style','solid');
  await expect(renderedTarget).toBeInViewport();
  for(let attempt=0;attempt<2;attempt++){
   await document.getByRole('button',{name:'源码',exact:true}).click();
   await expect(document.getByText('第 '+documentLines.length+' 行',{exact:true})).toBeVisible();
   const target=document.locator('.cm-linkedLine');
   await expect(target).toHaveText('**目标段落**');
   await expect(target).toBeInViewport();
   await document.getByRole('button',{name:'渲染预览',exact:true}).click();
   await expect(renderedTarget).toBeInViewport();
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await page.reload();await expect(card).toBeVisible();await expect(context).toBeVisible();await expect(panel).toBeHidden();
  await expect(chat.getByText('继续新的工作',{exact:true})).toBeVisible();
  await expect(chat.getByText('启动时注入的项目说明。',{exact:false})).toHaveCount(0);
  await page.setViewportSize({width:390,height:844});
  await expect(card).toHaveText('简要压缩');
  await expect(card.locator('.conversation-card-icon svg')).toBeVisible();
  await expect(card.locator('.conversation-card-chevron')).toBeVisible();
  await card.click();
  dialog=page.getByRole('dialog',{name:'简要压缩详情'});
  await expect(dialog.getByText('上一轮结论',{exact:true})).toBeVisible();
  await checkDetails();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('brief-details-mobile.png')});
  await dialog.getByRole('button',{name:'打开附件 截图.png'}).click();
  const preview=page.getByRole('dialog',{name:'图片预览 · 截图.png'});
  const attachment=preview.getByRole('img',{name:'截图.png'});
  await expect(attachment).toBeVisible();
  await expect(attachment).toHaveJSProperty('naturalWidth',1);
  await expect(attachment).toHaveJSProperty('naturalHeight',1);
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  await expect(dialog).toBeVisible();
 }finally{await page.request.delete(`/api/sessions/${session.id}`);}
});
