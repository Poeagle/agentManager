import {test,expect} from '@playwright/test';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';

test('permission center edits role and personal limits and loads project access inline', async ({page, browser}, testInfo) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const password = 'test-password';
  const username = 'policy-member';
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {data:{username:'e2e-admin',password}});
  expect(login.ok()).toBe(true);
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  const {user} = await (await page.request.post('/api/users',{data:{username,password}})).json();
  const open = async () => {
    await page.goto('/');
    await page.getByTitle('My account').click();
    await page.getByRole('button',{name:'权限管理',exact:true}).click();
  };
  await open();
  await page.getByRole('button',{name:'角色定义'}).click();
  await page.getByRole('button',{name:'新建角色'}).click();
  await page.getByLabel('角色名称',{exact:true}).fill('协作成员');
  await page.getByLabel('Git 版本管理上限').selectOption('read');
  await page.getByRole('button',{name:'保存角色',exact:true}).click();
  await expect(page.getByText('角色已保存')).toBeVisible();
  await page.getByRole('button',{name:'用户权限'}).click();
  await page.getByRole('button',{name:username,exact:true}).click();
  await page.getByRole('button',{name:'角色与额度'}).click();
  await page.getByRole('checkbox',{name:'协作成员'}).check();
  await page.getByRole('button',{name:'保存角色分配'}).click();
  await expect(page.getByText('用户信息已保存')).toBeVisible();
  await page.getByRole('button',{name:'功能权限'}).click();
  await expect(page.getByLabel('Git 版本管理上限')).toHaveValue('');
  await page.getByLabel('文件浏览与编辑上限').selectOption('none');
  await page.getByRole('button',{name:'保存功能权限'}).click();
  await expect(page.getByText('功能权限已保存')).toBeVisible();
  const policy = await (await page.request.get(`/api/rbac/users/${user.id}/features`)).json();
  expect(policy.effective_limits).toEqual({git:'read',files:'none'});
  await open();
  await page.getByRole('button',{name:username,exact:true}).click();
  await expect(page.getByLabel('文件浏览与编辑上限')).toHaveValue('none');
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:880});
    await expect(page.getByLabel('文件浏览与编辑上限')).toBeInViewport();
    expect(await page.locator('.permission-center').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    await page.screenshot({path:testInfo.outputPath(`permissions-${width}.png`)});
  }
  await page.getByRole('dialog',{name:'平台管理'}).getByRole('button',{name:'项目授权',exact:true}).click();
  await expect(page.getByLabel('搜索项目',{exact:true})).toBeVisible();
  const member = await browser.newContext();
  try {
    expect((await member.request.post('/api/auth/login',{data:{username,password}})).ok()).toBe(true);
    expect((await member.request.get('/api/files')).status()).toBe(403);
    expect((await member.request.put(`/api/rbac/users/${user.id}/features`,{data:{feature_limits:{}}})).status()).toBe(403);
  } finally { await member.close(); }
});

test('management navigation fits desktop and phone in both themes', async ({page},testInfo)=>{
  const status = await (await page.request.get('/api/auth/status')).json();
  await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}});
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.goto('/');
  await page.getByTitle('My account').click();
  const nav = page.getByRole('navigation',{name:'平台管理分类'});
  const content = page.locator('.manager-content');
  for (const [index,name] of ['我的账户','权限管理','用户监控','平台 AI','Agent 配置','平台设置','Agent API','agent-docs'].entries()) {
    await nav.getByRole('button',{name,exact:true}).click();
    await expect(content.getByText('正在加载…',{exact:true})).toHaveCount(0);
    await expect(content).not.toBeEmpty();
    for (const width of [1360,390]) {
      await page.setViewportSize({width,height:840});
      for (const theme of ['light','midnight']) {
        await page.evaluate(value=>document.documentElement.dataset.theme=value,theme);
        await expect.soft.poll(()=>content.evaluate(node=>node.scrollWidth-node.clientWidth),{message:`${name} ${width}`,timeout:1000}).toBeLessThanOrEqual(1);
        await page.screenshot({path:testInfo.outputPath(`management-${index}-${width}-${theme}.png`)});
      }
    }
  }
});

test('a project reader sees only a shared agent and cannot create or delete it',async({page})=>{
  const status=await(await page.request.get('/api/auth/status')).json();
  const login=await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  });
  expect(login.ok()).toBe(true);
  const path=join(process.cwd(),'.test-data','e2e','permission-hierarchy-project');
  mkdirSync(path,{recursive:true});
  const projectResponse=await page.request.post('/api/projects',{data:{name:'权限层级验收项目',path}});
  expect(projectResponse.ok()).toBe(true);
  const project=(await projectResponse.json()).project;
  const userResponse=await page.request.post('/api/users',{data:{username:'permission-reader',password:'test-password'}});
  expect(userResponse.ok()).toBe(true);
  const member=(await userResponse.json()).user;
  const create=async()=>{
    const response=await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:path,mode:'terminal'}});
    expect(response.ok()).toBe(true);
    return (await response.json()).session.id as string;
  };
  const shared=await create(),privateTab=await create();
  expect((await page.request.put(`/api/projects/${project.id}/access/${member.id}`,{
    data:{access_level:'read',can_session:false,can_terminal:false,session_clients:[]},
  })).ok()).toBe(true);
  expect((await page.request.put(`/api/sessions/${shared}/access/${member.id}`,{data:{level:'read'}})).ok()).toBe(true);

  await page.request.post('/api/auth/logout');
  expect((await page.request.post('/api/auth/login',{data:{username:'permission-reader',password:'test-password'}})).ok()).toBe(true);
  await page.goto('/');
  await page.getByRole('button',{name:'项目列表',exact:true}).click();
  const directory=page.getByRole('table',{name:'项目列表',exact:true});
  await expect(directory.getByRole('row').filter({hasText:'权限层级验收项目'})).toBeVisible();
  const list=await page.request.get(`/api/sessions?project_id=${project.id}`);
  expect(list.ok()).toBe(true);
  expect((await list.json()).sessions.map((session:{id:string})=>session.id)).toContain(shared);
  expect((await list.json()).sessions.map((session:{id:string})=>session.id)).not.toContain(privateTab);
  const detail=await page.request.get(`/api/sessions/${shared}`);
  expect((await detail.json()).session.my_access_level).toBe('read');
  expect((await page.request.get(`/api/sessions/${privateTab}`)).status()).toBe(404);
  expect((await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:path,mode:'terminal'}})).status()).toBe(403);
  expect((await page.request.delete(`/api/sessions/${shared}/record`)).status()).toBe(403);

  await page.request.post('/api/auth/logout');
  expect((await page.request.post('/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBe(true);
  expect((await page.request.delete(`/api/sessions/${shared}/access/${member.id}`)).ok()).toBe(true);
  await page.request.post('/api/auth/logout');
  expect((await page.request.post('/api/auth/login',{data:{username:'permission-reader',password:'test-password'}})).ok()).toBe(true);
  expect((await page.request.get(`/api/sessions/${shared}`)).status()).toBe(404);
});
