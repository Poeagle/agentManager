import { expect, test } from '@playwright/test';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

test('edits a channel in a centered dialog and selects only owned projects', async ({page}, testInfo) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {data:{username:'e2e-admin',password:'test-password'}});
  expect(auth.ok()).toBeTruthy();
  const {user} = await auth.json();
  await page.request.put('/api/settings', {data:{settings:{statusline_prompted:'true'}}});
  const projects = [];
  for (const [index, name] of ['研发项目', '交付项目'].entries()) {
    const path = join(process.cwd(), '.test-data', 'e2e', 'notification-project-' + index);
    mkdirSync(path, {recursive:true});
    const response = await page.request.post('/api/projects', {data:{name,path}});
    expect(response.ok()).toBeTruthy();
    projects.push((await response.json()).project);
  }
  const otherResponse = await page.request.post('/api/users', {data:{username:'other-channel-owner',password:'test-password',role:'member'}});
  expect(otherResponse.ok()).toBeTruthy();
  const {user:other} = await otherResponse.json();
  const require = createRequire(import.meta.url);
  const Database = require('../server/node_modules/better-sqlite3');
  const db = new Database(join(process.cwd(), '.test-data', 'e2e', 'agentmanager.db'));
  try {
    db.prepare('INSERT INTO projects(id,name,path,owner_id) VALUES (?,?,?,?)')
      .run('foreign-channel-project','其他人的项目','/test/other-channel-project',other.id);
  } finally {db.close();}
  const channelResponse = await page.request.post('/api/platform-ai/channels', {data:{
    name:'企微测试渠道',kind:'webhook',enabled:true,config:{outbound_url:'http://127.0.0.1:1/delivery'},
    secrets:{signing_secret:'e2e-notification-signing-secret-123456'},
  }});
  expect(channelResponse.ok()).toBeTruthy();
  const {channel} = await channelResponse.json();
  expect((await page.request.post('/api/platform-ai/bindings', {data:{
    channel_id:channel.id,external_user_id:'notification-user',user_id:user.id,
  }})).ok()).toBeTruthy();
  const settings = async () => (await page.request.get('/api/platform-ai/project-notifications')).json();
  const recipient = (await settings()).recipients.find((item: {channel_id:string}) => item.channel_id === channel.id);
  expect((await page.request.post('/api/platform-ai/project-notifications', {data:{
    project_id:projects[0].id,recipient_id:recipient.id,enabled:true,on_complete:false,on_input:true,
  }})).ok()).toBeTruthy();

  await page.goto('/');
  await page.getByRole('button',{name:'SuperAgent',exact:true}).click();
  const main = page.getByRole('main');
  await page.getByRole('group',{name:'Webhook渠道目录'}).getByRole('button',{name:'企微测试渠道',exact:true}).click();
  await main.getByRole('button',{name:'会话设置'}).click();
  const edit = page.getByRole('dialog',{name:'会话设置'});
  await expect(edit).toHaveAttribute('aria-modal','true');
  const bounds = (await edit.boundingBox())!;
  const viewport = page.viewportSize()!;
  expect(Math.abs(bounds.x + bounds.width / 2 - viewport.width / 2)).toBeLessThan(2);
  expect(Math.abs(bounds.y + bounds.height / 2 - viewport.height / 2)).toBeLessThan(2);
  await expect(edit.getByLabel('显示名称')).toHaveCount(0);
  const picker = edit.getByRole('button',{name:'绑定项目'});
  await expect(picker).toHaveAccessibleDescription('研发项目');
  await expect(edit.getByRole('checkbox',{name:'研发项目'})).toHaveCount(0);
  await picker.press('Enter');
  await expect(picker).toHaveAttribute('aria-expanded','true');
  await expect(edit.getByRole('checkbox',{name:'研发项目'})).toBeChecked();
  await expect(edit.getByRole('checkbox',{name:'其他人的项目'})).toHaveCount(0);
  await edit.getByRole('checkbox',{name:'交付项目'}).check();
  await edit.getByRole('checkbox',{name:'交付项目'}).press('Escape');
  await expect(picker).toHaveAttribute('aria-expanded','false');
  await expect(edit).toBeVisible();
  await expect(picker).toHaveAccessibleDescription(/研发项目.*交付项目|交付项目.*研发项目/);
  await edit.getByRole('button',{name:'保存设置'}).click();
  const entry = page.getByRole('group',{name:'企微测试渠道的会话'}).getByRole('button',{name:'项目自动通知',exact:true});
  await expect(entry).toHaveCount(1);
  await expect(main.getByRole('region',{name:'企微测试渠道 渠道工作区'})).toBeVisible();
  const saved = (await settings()).rules.filter((rule: {project_id:string}) => projects.some(project => project.id === rule.project_id));
  expect(saved).toEqual(expect.arrayContaining([
    expect.objectContaining({project_id:projects[0].id,on_complete:0,on_input:1}),
    expect.objectContaining({project_id:projects[1].id,on_complete:1,on_input:1}),
  ]));
  await page.reload();
  await page.setViewportSize({width:390,height:844});
  await main.getByRole('button',{name:'对话工具',exact:true}).click();
  await main.getByRole('button',{name:'会话设置'}).click();
  await expect(edit.getByRole('textbox',{name:'外部用户 ID',exact:true})).toHaveValue('notification-user');
  await picker.click();
  await expect(edit.getByRole('checkbox',{name:'研发项目'})).toBeChecked();
  await expect(edit.getByRole('checkbox',{name:'交付项目'})).toBeChecked();
  expect(await edit.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await edit.screenshot({path:testInfo.outputPath('channel-settings-mobile.png')});
  await edit.getByRole('checkbox',{name:'研发项目'}).uncheck();
  await edit.getByRole('button',{name:'保存设置'}).click();
  await expect(edit).toHaveCount(0);
  expect((await settings()).rules.filter((rule: {id:string}) => saved.some((prior: {id:string}) => prior.id === rule.id)))
    .toEqual([expect.objectContaining({project_id:projects[1].id})]);
});

test('sets project and agent delivery, then selects a schedule condition at both widths',async({page},info)=>{
  const status=await(await page.request.get('/api/auth/status')).json();
  const {user}=await(await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).json();
  const root=join(process.cwd(),'.test-data/e2e'),path=join(root,'notice-settings');
  mkdirSync(path,{recursive:true});
  const {project}=await(await page.request.post('/api/projects',{data:{name:'值班项目',path}})).json();
  const db=new (createRequire(import.meta.url)('../server/node_modules/better-sqlite3'))(join(root,'agentmanager.db'));
  try{
    db.prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES ('notice-agent',?,'发布日报','running','session','codex',?)").run(project.id,user.id);
    db.prepare("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES ('demo-notices','运维机器人','wecom_bot',1)").run();
    db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('demo-notice-binding','demo-notices','example',?)").run(user.id);
    db.prepare("INSERT INTO platform_ai_conversations(id,user_id,channel_id,external_chat_id,external_user_id,title) VALUES ('demo-notice-chat',?,'demo-notices','dev','example','发布群')").run(user.id);
  }finally{db.close()}
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'project-'+project.id}}});
  await page.request.put('/api/user-state/'+encodeURIComponent('project:'+project.id),{data:{value:{terminalInstances:[{id:'notice-agent',label:'发布日报'}],activeTerminalId:'notice-agent',explorerInstances:[]}}});
  await page.routeWebSocket('**/conversation/stream*',socket=>socket.send(JSON.stringify({type:'snapshot',messages:[],busy:false,stage:'idle'})));
  await page.goto('/');
  await page.locator('.workspace-project-row .workspace-tab-button').filter({hasText:'值班项目'}).first().click({button:'right'});
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('checkbox',{name:/发布群/}).check();
  await dialog.getByText('保存设置').click();
  const bell=page.getByRole('button',{name:/^渠道通知 · /});
  await expect(bell).toHaveAccessibleName(/继承项目.*发布群/);
  await bell.click();
  await dialog.getByText('自定义',{exact:true}).click();
  await dialog.getByLabel('普通对话').selectOption('always');
  const chat=dialog.getByRole('region',{name:'聊天收发'});
  await expect(chat.getByLabel(/回复$/)).toBeDisabled();
  await chat.getByLabel(/接收$/).check();
  await chat.getByLabel(/回复$/).check();
  await chat.getByLabel(/主动发送$/).check();
  await dialog.screenshot({path:info.outputPath('notice.png')});
  await dialog.getByText('保存设置').click();
  await expect(bell).toHaveAccessibleName(/自定义.*发布群/);
  await page.reload();
  await expect(bell).toHaveAccessibleName(/自定义.*发布群/);
  await bell.click();
  for(const width of [390,1440]){
    await page.setViewportSize({width,height:850});
    for(const action of ['接收','回复','主动发送'])await expect(chat.getByLabel(new RegExp(action+'$'))).toBeChecked();
    expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  }
  await dialog.getByText('取消',{exact:true}).click();
  await page.setViewportSize({width:390,height:850});
  await page.getByRole('button',{name:'对话工具',exact:true}).click();
  await bell.click();
  await chat.getByLabel(/接收$/).uncheck();
  await expect(chat.getByLabel(/回复$/)).not.toBeChecked();
  await chat.getByLabel(/主动发送$/).uncheck();
  await dialog.getByText('保存设置').click();
  await expect(dialog).toHaveCount(0);
  await page.setViewportSize({width:1440,height:850});
  await bell.click();
  await expect(chat.getByLabel(/主动发送$/)).not.toBeChecked();
  await dialog.getByText('取消',{exact:true}).click();
  await page.getByRole('button',{name:'定时任务',exact:true}).filter({visible:true}).last().click();
  await dialog.getByText('新建定时任务',{exact:true}).click();
  const controls=page.getByRole('group',{name:'通知设置'});
  await controls.getByLabel('渠道通知').selectOption('custom');
  await controls.getByLabel('通知条件').fill('仅故障时');
  await controls.getByLabel('接收范围').selectOption('some');
  await controls.getByRole('checkbox',{name:/发布群/}).check();
  for(const width of [1440,390]){
    await page.setViewportSize({width,height:850});
    await controls.scrollIntoViewIfNeeded();
    expect(await controls.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await page.screenshot({path:info.outputPath('policy-'+width+'.png')});
  }
});
