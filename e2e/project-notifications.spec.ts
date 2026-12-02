import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

test('configures a channel display name and multiple projects in the central workspace', async ({page}, testInfo) => {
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
  await page.getByRole('button',{name:'Channels',exact:true}).click();
  await page.getByRole('button',{name:'新建渠道标签页'}).click();
  const main = page.getByRole('main');
  const create = main.getByRole('region',{name:'新建渠道标签页'});
  await create.getByLabel('绑定渠道').selectOption(channel.id);
  await create.getByLabel('显示名称').fill('项目汇报');
  await expect(create.getByRole('checkbox',{name:'研发项目'})).toBeChecked();
  await create.getByRole('checkbox',{name:'交付项目'}).check();
  await create.getByRole('button',{name:'保存设置'}).click();
  const entry = page.getByRole('navigation',{name:'渠道标签'}).getByRole('button',{name:'项目汇报',exact:true});
  await expect(entry).toHaveCount(1);
  await expect(main.getByRole('region',{name:'项目汇报 渠道工作区'})).toBeVisible();
  const saved = (await settings()).rules.filter((rule: {project_id:string}) => projects.some(project => project.id === rule.project_id));
  expect(saved).toEqual(expect.arrayContaining([
    expect.objectContaining({project_id:projects[0].id,on_complete:0,on_input:1}),
    expect.objectContaining({project_id:projects[1].id,on_complete:1,on_input:1}),
  ]));
  await page.reload();
  await page.setViewportSize({width:390,height:844});
  await main.getByRole('button',{name:'渠道设置'}).click();
  const edit = main.getByRole('region',{name:'渠道设置'});
  await expect(edit.getByLabel('显示名称')).toHaveValue('项目汇报');
  await expect(edit.getByRole('checkbox',{name:'研发项目'})).toBeChecked();
  await expect(edit.getByRole('checkbox',{name:'交付项目'})).toBeChecked();
  expect(await edit.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('channel-settings-mobile.png')});
  await edit.getByRole('checkbox',{name:'研发项目'}).uncheck();
  await edit.getByRole('button',{name:'保存设置'}).click();
  await expect(edit).toHaveCount(0);
  expect((await settings()).rules.filter((rule: {id:string}) => saved.some((prior: {id:string}) => prior.id === rule.id)))
    .toEqual([expect.objectContaining({project_id:projects[1].id})]);
});
