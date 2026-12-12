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
  const sidebar = page.getByRole('complementary',{name:'用户列表'});
  const tabs = page.getByRole('navigation',{name:'权限分类'});
  const resources = tabs.getByRole('group',{name:'资源权限'});
  await expect(page.getByLabel('权限管理分类')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'我的 API Key'})).toHaveCount(0);
  await expect(sidebar.getByRole('button',{name:'角色定义'})).toHaveCount(0);
  await expect(tabs.getByRole('group',{name:'功能权限'}).getByRole('button')).toHaveText(['功能权限','角色与额度']);
  await expect(resources.getByRole('button')).toHaveText(['项目与工具','Engine','项目授权','agent 授权','知识与 Skill']);
  await expect(page.getByRole('table',{name:'功能权限'}).getByRole('combobox')).toHaveCount(0);
  await sidebar.getByRole('button',{name:'角色',exact:true}).click();
  await page.getByRole('button',{name:'新建角色'}).click();
  await page.getByLabel('角色名称',{exact:true}).fill('协作成员');
  await page.getByRole('button',{name:'功能上限',exact:true}).click();
  await page.getByRole('region',{name:'角色定义'}).getByLabel('Git 版本管理上限').selectOption('read');
  await page.getByRole('button',{name:'保存角色',exact:true}).click();
  await expect(page.getByText('角色已保存')).toBeVisible();
  await expect(page.getByRole('table',{name:'角色授权'})).toBeVisible();
  await expect(page.getByRole('table',{name:'角色授权'}).getByRole('row').filter({hasText:'Git 版本管理'})).toContainText('只读');
  await expect(page.getByRole('button',{name:'保存角色',exact:true})).toHaveCount(0);
  await page.screenshot({path:testInfo.outputPath('permission-roles.png')});
  await page.getByRole('button',{name:'用户',exact:true}).click();
  await page.getByRole('button',{name:username,exact:true}).click();
  await page.getByRole('button',{name:'角色与额度'}).click();
  await expect(page.getByRole('button',{name:'保存角色分配'})).toHaveCount(0);
  await page.getByRole('button',{name:'编辑',exact:true}).click();
  await page.getByRole('checkbox',{name:'协作成员'}).check();
  await page.getByRole('button',{name:'保存角色分配'}).click();
  await expect(page.getByText('用户信息已保存')).toBeVisible();
  await page.getByRole('button',{name:'功能权限'}).click();
  await expect(page.getByLabel('Git 版本管理上限')).toHaveValue('');
  await page.getByLabel('文件浏览与编辑上限').selectOption('none');
  await resources.getByRole('button',{name:'agent 授权'}).click();
  await expect(page.getByRole('table',{name:'agent列表'})).toBeVisible();
  await resources.getByRole('button',{name:'知识与 Skill'}).click();
  await expect(page.getByRole('table',{name:'知识与 Skill列表'})).toBeVisible();
  await tabs.getByRole('button',{name:'功能权限',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'文件浏览与编辑上限'})).toHaveValue('none');
  await page.getByRole('button',{name:'保存功能权限'}).click();
  await expect(page.getByText('功能权限已保存')).toBeVisible();
  const policy = await (await page.request.get(`/api/rbac/users/${user.id}/features`)).json();
  expect(policy.effective_limits).toEqual({git:'read',files:'none'});
  await open();
  await page.getByRole('button',{name:username,exact:true}).click();
  const results = page.getByRole('table',{name:'功能权限'});
  const files = results.getByRole('row').filter({hasText:'文件浏览与编辑'});
  await expect(files).toContainText('禁止');
  await expect(results.getByRole('row').filter({hasText:'Git 版本管理'})).toContainText('只读');
  await expect(results.getByRole('combobox')).toHaveCount(0);
  await sidebar.getByRole('button',{name:'角色',exact:true}).click();
  await page.getByRole('button',{name:'协作成员',exact:true}).click();
  await expect(resources.getByRole('button')).toHaveText(['项目与工具','Engine','项目授权','agent 授权','知识与 Skill']);
  await resources.getByRole('button',{name:'agent 授权'}).click();
  await page.getByRole('table',{name:'角色成员'}).getByRole('button',{name:'查看agent 授权'}).click();
  await expect(page.getByRole('region',{name:`${username} 权限`}).getByRole('table',{name:'agent列表'})).toBeVisible();
  await expect(page.getByRole('button',{name:'编辑',exact:true})).toBeVisible();
  await tabs.getByRole('button',{name:'功能权限',exact:true}).click();
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:880});
    await expect(files).toBeInViewport();
    expect(await page.locator('.permission-center').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    await page.screenshot({path:testInfo.outputPath(`permissions-${width}.png`)});
  }
  await resources.getByRole('button',{name:'项目授权'}).click();
  await expect(page.getByRole('searchbox',{name:'搜索项目',exact:true})).toBeVisible();
  const member = await browser.newContext();
  try {
    expect((await member.request.post('/api/auth/login',{data:{username,password}})).ok()).toBe(true);
    expect((await member.request.get('/api/files')).status()).toBe(403);
    expect((await member.request.put(`/api/rbac/users/${user.id}/features`,{data:{feature_limits:{}}})).status()).toBe(403);
  } finally { await member.close(); }
});

test('projects and engines can be compared and edited in rows on desktop and phone', async ({page},testInfo)=>{
  const status = await (await page.request.get('/api/auth/status')).json();
  await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}});
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  const {user} = await (await page.request.post('/api/users',{data:{username:'project-member',display_name:'项目协作者',password:'test-password'}})).json();
  const projects = [];
  for (const name of ['Console','Dashboard','Design System','Workspace']) {
    const path = join(process.cwd(),'.test-data','e2e','matrix',name);
    mkdirSync(path,{recursive:true});
    const {project} = await (await page.request.post('/api/projects',{data:{name,path}})).json();
    projects.push(project);
  }
  await page.route(`**/api/users/${user.id}/codex-environments`, route=>route.fulfill({json:{administrator:false,
    environments:['Studio','Development','Production','DeepSeek','Anthropic'].map((name,i)=>({id:String(i),name,
      agent_id:i<3?'codex':'claude',kind:i===0?'native':'provider',enabled:true,access:['inherit','allow','deny','use','inherit'][i],
      effective:i!==2,can_control:i===1}))}}));
  await page.goto('/');
  await page.getByTitle('My account').click();
  const panel = page.getByRole('dialog',{name:'平台管理'});
  await panel.getByRole('button',{name:'权限管理',exact:true}).click();
  const users = panel.getByRole('complementary',{name:'用户列表'});
  const memberButton = users.getByRole('button',{name:'project-member',exact:true});
  await memberButton.click();
  await panel.getByRole('button',{name:'项目与工具',exact:true}).click();
  const table = panel.getByRole('table',{name:'项目与工具权限'});
  const first = table.getByRole('row').filter({hasText:'Console'});
  const second = table.getByRole('row').filter({hasText:'Dashboard'});
  await expect(first).toContainText('无权限');
  await expect(first.getByRole('combobox')).toHaveCount(0);
  await panel.getByRole('button',{name:'编辑',exact:true}).click();
  await first.getByRole('combobox').selectOption('write');
  await first.getByLabel('Codex').check();
  await first.getByLabel('Terminal').check();
  await second.getByRole('combobox').selectOption('read');
  await users.getByRole('button',{name:'e2e-admin',exact:true}).click();
  await expect(panel.getByRole('region',{name:'project-member 权限'})).toHaveCount(0);
  await memberButton.click();
  await expect(second).toContainText('无权限');
  await panel.getByRole('button',{name:'编辑',exact:true}).click();
  await expect(second.getByRole('combobox')).toHaveValue('read');
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:900});
    await panel.getByRole('button',{name:'项目与工具',exact:true}).click();
    await expect(first.getByLabel('Codex')).toBeChecked();
    await expect(first.getByLabel('Terminal')).toBeInViewport();
    if (width === 1440) {
      expect((await first.boundingBox())!.height).toBeLessThanOrEqual(36);
      const search = await panel.getByLabel('搜索项目',{exact:true}).boundingBox();
      const save = await panel.getByRole('button',{name:'保存项目权限'}).boundingBox();
      expect(Math.abs(search!.y-save!.y)).toBeLessThan(6);
    }
    const list = (await users.boundingBox())!;
    const detail = (await panel.getByRole('region',{name:'project-member 权限'}).boundingBox())!;
    if (width === 1440) {
      expect(list.x + list.width).toBeLessThanOrEqual(detail.x);
      expect(detail.width).toBeGreaterThan(list.width * 2);
    } else {
      expect(list.y + list.height).toBeLessThanOrEqual(detail.y);
      expect(detail.width).toBeGreaterThan(340);
    }
    await page.screenshot({path:testInfo.outputPath(`permission-projects-${width}.png`)});
    await panel.getByRole('button',{name:'Engine',exact:true}).click();
    const engines = panel.getByRole('table',{name:'Engine 权限'});
    await expect(engines.getByRole('combobox')).toHaveCount(5);
    await expect(engines.getByRole('combobox').first()).toBeInViewport();
    await page.screenshot({path:testInfo.outputPath(`permission-engines-${width}.png`)});
  }
  await panel.getByRole('button',{name:'项目与工具',exact:true}).click();
  await panel.getByRole('button',{name:'保存项目权限'}).click();
  await expect(panel.getByRole('region',{name:'project-member 权限'}).getByText('项目权限已保存')).toBeVisible();
  for (const [index,level] of ['write','read'].entries()) {
    const data = await (await page.request.get(`/api/projects/${projects[index].id}/access`)).json();
    expect(data.access.find((entry:{user_id:string})=>entry.user_id===user.id)).toMatchObject({access_level:level,can_terminal:index===0});
  }
  await panel.getByRole('button',{name:'项目授权',exact:true}).click();
  await panel.getByRole('button',{name:'展开项目 Console'}).click();
  const member = panel.getByRole('table',{name:'项目成员授权'}).getByRole('row').filter({hasText:'项目协作者'});
  await expect(member.getByLabel('Codex')).toBeChecked();
  await member.getByRole('button',{name:'撤销授权'}).click();
  await panel.getByRole('button',{name:'保存项目权限'}).click();
  await expect(panel.getByRole('region',{name:'项目授权',exact:true}).getByText('项目权限已保存')).toBeVisible();
  await expect(member.getByRole('combobox')).toHaveValue('');
  await expect(member.getByRole('button',{name:'撤销授权'})).toHaveCount(0);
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
        const heading = page.locator('.manager-platform-header');
        const styles = await heading.locator(':scope > h2, :scope > span').evaluateAll(nodes=>nodes.map(node=>{
          const style = getComputedStyle(node);
          return [style.fontSize,style.fontWeight,style.color];
        }));
        expect(styles).toHaveLength(2);
        expect(styles[1]).toEqual(styles[0]);
        await expect.soft.poll(()=>content.evaluate(node=>node.scrollWidth-node.clientWidth),{message:`${name} ${width}`,timeout:1000}).toBeLessThanOrEqual(1);
        await page.screenshot({path:testInfo.outputPath(`management-${index}-${width}-${theme}.png`)});
      }
    }
  }
});

test('a project reader sees only a shared agent and cannot create or delete it',async({page,browser},testInfo)=>{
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
  const tabs = [{id:shared,customLabel:'需求评审'}, {id:privateTab,customLabel:'内部记录'}];
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:tabs}}});
  await page.goto('/');
  await page.getByTitle('My account').click();
  await page.getByRole('button',{name:'权限管理',exact:true}).click();
  await page.getByRole('button',{name:member.username,exact:true}).click();
  await page.getByRole('button',{name:'agent 授权',exact:true}).click();
  const table=page.getByRole('table',{name:'agent列表'});
  await expect(table.getByRole('columnheader')).toHaveText(['项目','agent','类型','来源','生效']);
  await expect(table.getByRole('combobox')).toHaveCount(0);
  await page.getByRole('button',{name:'编辑',exact:true}).click();
  await expect(table.getByRole('columnheader')).toHaveText(['项目','agent','类型','授权','生效']);
  await page.getByRole('combobox',{name:'筛选项目'}).selectOption(project.id);
  await page.getByRole('searchbox',{name:'搜索 agent'}).fill(project.name);
  const row=table.getByRole('row').filter({hasText:'需求评审'});
  await expect(row.getByText(project.name)).toBeVisible();
  async function grant(level:string,effective:string) {
    await row.getByRole('combobox').selectOption(level);
    await page.getByRole('button',{name:'保存 agent 授权'}).click();
    await expect(page.getByRole('status').filter({hasText:'agent 授权已保存'})).toBeVisible();
    await expect(row.getByRole('cell').last()).toHaveText(effective);
  }
  await grant('read','只读');
  const reader=await browser.newContext();
  try {
    expect((await reader.request.post('/api/auth/login',{data:{username:'permission-reader',password:'test-password'}})).ok()).toBe(true);
    const recipient=await reader.newPage();
    await recipient.goto('/');
    await recipient.getByRole('button',{name:'项目列表',exact:true}).click();
    const directory=recipient.getByRole('table',{name:'项目列表',exact:true});
    await expect(directory.getByRole('row').filter({hasText:'权限层级验收项目'})).toBeVisible();
    const list=await reader.request.get(`/api/sessions?project_id=${project.id}`);
    expect(list.ok()).toBe(true);
    expect((await list.json()).sessions.map((session:{id:string})=>session.id)).toContain(shared);
    expect((await list.json()).sessions.map((session:{id:string})=>session.id)).not.toContain(privateTab);
    const detail=await reader.request.get(`/api/sessions/${shared}`);
    expect((await detail.json()).session.my_access_level).toBe('read');
    expect((await reader.request.get(`/api/sessions/${privateTab}`)).status()).toBe(404);
    expect((await reader.request.post('/api/sessions',{data:{project_id:project.id,project_path:path,mode:'terminal'}})).status()).toBe(403);
    expect((await reader.request.delete(`/api/sessions/${shared}/record`)).status()).toBe(403);
    await grant('write','只读');
    await page.getByRole('button',{name:'退出编辑'}).click();
    await expect(page.getByRole('combobox',{name:'筛选项目'})).toHaveValue(project.id);
    await expect(row.getByRole('cell').last()).toHaveText('只读');
    await expect(row.getByRole('combobox')).toHaveCount(0);
    await page.getByRole('button',{name:'编辑',exact:true}).click();
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:880});
      await expect(row.getByRole('combobox')).toBeInViewport();
      await page.screenshot({path:testInfo.outputPath(`agent-grant-${width}.png`)});
    }
    expect((await page.request.put(`/api/projects/${project.id}/access/${member.id}`,{
      data:{access_level:'write',can_session:true,can_terminal:true,session_clients:['codex']},
    })).ok()).toBe(true);
    expect((await (await reader.request.get(`/api/sessions/${shared}`)).json()).session.my_access_level).toBe('write');
    await grant('','未授权');
    expect((await reader.request.get(`/api/sessions/${shared}`)).status()).toBe(404);
  } finally { await reader.close(); }
});
