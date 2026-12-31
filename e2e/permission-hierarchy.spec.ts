import {seedConversation} from './session-fixture';
import {test,expect} from './settings-fixture';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {createRequire} from 'node:module';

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
  await expect(resources.getByRole('button')).toHaveText(['项目与工具','Engine','知识与 Skill']);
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
  await resources.getByRole('button',{name:'项目与工具'}).click();
  await expect(page.getByRole('table',{name:'项目与工具权限'})).toBeVisible();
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
  await expect(resources.getByRole('button')).toHaveText(['项目与工具','Engine','知识与 Skill']);
  await resources.getByRole('button',{name:'项目与工具'}).click();
  await page.getByRole('table',{name:'角色成员'}).getByRole('button',{name:'查看项目与工具'}).click();
  await expect(page.getByRole('region',{name:`${username} 权限`}).getByRole('table',{name:'项目与工具权限'})).toBeVisible();
  await expect(page.getByRole('button',{name:'编辑',exact:true})).toBeVisible();
  await tabs.getByRole('button',{name:'功能权限',exact:true}).click();
  for (const width of [1440,390]) {
    await page.setViewportSize({width,height:880});
    await expect(files).toBeInViewport();
    expect(await page.locator('.permission-center').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    await page.screenshot({path:testInfo.outputPath(`permissions-${width}.png`)});
  }
  await resources.getByRole('button',{name:'项目与工具'}).click();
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
  for (const name of ['Console','Dashboard','Design System','Workspace',...Array.from({length:11},(_,index)=>'分页项目 '+(index+1))]) {
    const path = join(process.cwd(),'.test-data','e2e','matrix',name);
    mkdirSync(path,{recursive:true});
    const {project} = await (await page.request.post('/api/projects',{data:{name,path}})).json();
    projects.push(project);
  }
  await page.route(`**/api/users/${user.id}/codex-environments`, route=>route.fulfill({json:{administrator:false,
    environments:[...['Studio','Development','Production','DeepSeek','Anthropic'].map((name,i)=>({id:String(i),name,
      agent_id:i<3?'codex':'claude',kind:i===0?'native':'provider',enabled:true,access:['inherit','allow','deny','use','inherit'][i],
      effective:i!==2,can_control:i===1})),
      ...['codex','opencode','deepseek','pi'].map(source=>({id:'provider:'+source,agent_id:'codex',source_agent_id:source,
        key_group_id:'provider:codex',name:'one.invalid · gpt',kind:'provider',enabled:true,access:'inherit',effective:true,can_control:true})),
    ]}}));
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
  for (const name of ['项目权限','新建 Claude','新建 Codex','执行程序']) {
    await expect(table.getByRole('columnheader',{name,exact:true})).toBeVisible();
  }
  await expect(first.getByRole('combobox')).toHaveCount(0);
  const pagination = panel.getByRole('group',{name:'项目与工具权限分页'});
  const size = pagination.getByRole('combobox',{name:'每页条数'});
  const search = panel.getByRole('searchbox',{name:'搜索项目'});
  await expect(size).toHaveValue('all');
  await expect(table.getByText('分页项目 11',{exact:true})).toBeVisible();
  await search.fill('分页项目');
  await expect(table.locator('tbody > tr')).toHaveCount(11);
  await size.selectOption('10');
  await expect(table.locator('tbody > tr')).toHaveCount(10);
  await pagination.getByRole('button',{name:'下一页'}).click();
  await expect(table.locator('tbody > tr')).toHaveCount(1);
  await expect(pagination.getByRole('button',{name:'下一页'})).toBeDisabled();
  expect(await pagination.evaluate(node=>node.previousElementSibling?.querySelector('table')?.getAttribute('aria-label'))).toBe('项目与工具权限');
  await size.selectOption('all');
  await search.clear();
  await panel.getByRole('button',{name:'编辑',exact:true}).click();
  await first.getByRole('combobox').selectOption('write');
  await expect(first.getByText('待保存')).toBeVisible();
  await first.getByLabel('Codex').check();
  await first.getByLabel('执行程序').check();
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
    // The tools can span more than one phone viewport. Scroll to the actual target.
    await first.getByLabel('执行程序').scrollIntoViewIfNeeded();
    await expect(first.getByLabel('执行程序')).toBeInViewport();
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
    await size.scrollIntoViewIfNeeded();
    await expect(size).toBeInViewport();
    expect(await pagination.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    await search.scrollIntoViewIfNeeded();
    await panel.getByRole('button',{name:'Engine',exact:true}).click();
    const engines = panel.getByRole('table',{name:'Engine 权限'});
    await expect(engines.getByRole('combobox')).toHaveCount(5);
    await expect(engines.getByRole('combobox').first()).toBeInViewport();
    await expect(engines.locator('tbody > tr')).toHaveCount(6);
    await expect(engines.getByText('one.invalid · gpt',{exact:true})).toHaveCount(1);
    await page.screenshot({path:testInfo.outputPath(`permission-engines-${width}.png`)});
    await engines.getByRole('button',{name:/展开one.invalid · gpt/}).click();
    const pi = engines.getByRole('combobox',{name:'one.invalid · gpt · pi Engine 权限'});
    await pi.scrollIntoViewIfNeeded();
    await expect(pi).toBeInViewport();
    expect(await engines.evaluate(node=>node.parentElement!.scrollWidth<=node.parentElement!.clientWidth)).toBe(true);
    await engines.getByRole('button',{name:/收起one.invalid · gpt/}).click();
  }
  await panel.getByRole('button',{name:'项目与工具',exact:true}).click();
  await panel.getByRole('button',{name:'保存项目权限'}).click();
  await expect(panel.getByRole('region',{name:'project-member 权限'}).getByText('项目权限已保存')).toBeVisible();
  for (const [index,level] of ['write','read'].entries()) {
    const data = await (await page.request.get(`/api/projects/${projects[index].id}/access`)).json();
    expect(data.access.find((entry:{user_id:string})=>entry.user_id===user.id)).toMatchObject({access_level:level,can_terminal:index===0});
  }
  await expect(first.getByLabel('Codex')).toBeChecked();
  await first.getByRole('button',{name:'撤销授权'}).click();
  await panel.getByRole('button',{name:'保存项目权限'}).click();
  await expect(panel.getByRole('region',{name:'项目与工具权限',exact:true}).getByText('项目权限已保存')).toBeVisible();
  await expect(first.getByRole('combobox')).toHaveValue('');
  await expect(first.getByRole('button',{name:'撤销授权'})).toHaveCount(0);
});

test('knowledge permissions show effective access and edit the selected user inline',async({page},testInfo)=>{
  const status = await (await page.request.get('/api/auth/status')).json();
  await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}});
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  const {user} = await (await page.request.post('/api/users',{data:{username:'knowledge-reader',password:'test-password'}})).json();
  const create = await page.request.post('/api/knowledge/revisions?scope=private-platform',{data:{operation:'write',
    item_id:'permission-fixture',kind:'memory',title:'项目使用约定',description:'Fixture',content:'Test ownership',
    reason:'Test fixture',base_revision:0,request_id:'permission-create'}});
  expect(create.ok()).toBe(true);
  await page.goto('/');
  await page.getByTitle('My account').click();
  await page.getByRole('button',{name:'权限管理',exact:true}).click();
  await page.getByRole('button',{name:user.username,exact:true}).click();
  await page.getByRole('button',{name:'知识与 Skill',exact:true}).click();
  const table = page.getByRole('table',{name:'知识与 Skill列表'});
  await expect(table.getByRole('columnheader')).toHaveText(['知识与 Skill','类型','读取授权']);
  const row = table.getByRole('row').filter({hasText:'项目使用约定'});
  await expect(row.getByRole('cell').last()).toHaveText('未授权');
  await expect(row.getByRole('button')).toHaveCount(0);
  await expect(row.getByRole('checkbox')).toHaveCount(0);
  await page.getByRole('button',{name:'编辑',exact:true}).click();
  await expect(table.getByRole('columnheader')).toHaveText(['知识与 Skill','类型','读取授权']);
  for (const allowed of [true,false]) {
    await row.getByRole('checkbox',{name:'项目使用约定 读取授权'}).setChecked(allowed);
    await page.getByRole('button',{name:'保存知识与 Skill 权限'}).click();
    await expect(page.getByRole('status').filter({hasText:'读取权限已保存'})).toBeVisible();
    await expect(row.getByRole('checkbox')).toBeChecked({checked:allowed});
    const access = await page.request.get('/api/knowledge/access?scope=private-platform&kind=memory&item_id=permission-fixture');
    expect((await access.json()).grants.map((grant:{id:string})=>grant.id)).toEqual(allowed?[user.id]:[]);
    if (allowed) for (const width of [1440,390]) {
      await page.setViewportSize({width,height:880});
      await expect(row.getByRole('cell').last()).toBeInViewport();
      await page.screenshot({path:testInfo.outputPath(`knowledge-grant-${width}.png`)});
    }
  }
});

test('management navigation fits desktop and phone in both themes', async ({page},testInfo)=>{
  const status = await (await page.request.get('/api/auth/status')).json();
  await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}});
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.goto('/');
  await page.getByTitle('My account').click();
  const nav = page.getByRole('navigation',{name:'平台管理分类'});
  const content = page.locator('.manager-content');
  for (const [index,name] of ['我的账户','权限管理','用户监控','Agent 配置','平台设置','Agent API','agent-docs'].entries()) {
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
    const response=await seedConversation(page, project.id);
    expect(response.ok()).toBe(true);
    return (await response.json()).session.id as string;
  };
  const shared=await create(),privateTab=await create();
  expect((await page.request.put(`/api/projects/${project.id}/access/${member.id}`,{
    data:{access_level:'read',can_session:false,can_terminal:false,session_clients:[]},
  })).ok()).toBe(true);
  const tabs = [{id:shared,customLabel:'需求评审'}, {id:privateTab,customLabel:'内部记录'}];
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:tabs}}});
  const Database=createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db=new Database(join(process.cwd(),'.test-data/e2e/agentmanager.db'));
  try {db.prepare("UPDATE sessions SET mode='session',cli_type='codex',private_knowledge_state='used' WHERE id=?").run(privateTab);}
  finally {db.close();}
  await page.goto('/');
  await page.getByTitle('My account').click();
  await page.getByRole('button',{name:'权限管理',exact:true}).click();
  await page.getByRole('button',{name:member.username,exact:true}).click();
  await page.getByRole('button',{name:'项目与工具',exact:true}).click();
  await page.getByRole('searchbox',{name:'搜索项目'}).fill(project.name);
  const expand=page.getByRole('button',{name:`展开项目 ${project.name}`});
  await expand.click();
  const table=page.getByRole('table',{name:'agent列表'});
  await expect(table.getByRole('columnheader')).toHaveText(['已有 agent','类型','权限来源','当前权限']);
  await expect(table.getByRole('combobox')).toHaveCount(0);
  await page.getByRole('button',{name:'编辑',exact:true}).click();
  await expect(table.getByRole('columnheader')).toHaveText(['已有 agent','类型','单独授权','当前权限']);
  await expect(page.getByRole('searchbox',{name:'搜索 agent'})).toHaveCount(0);
  await expect(table.getByText('内部记录')).toBeVisible();
  const locked=table.getByRole('row').filter({hasText:'内部记录'});
  await expect(locked.getByRole('combobox')).toBeEnabled();
  const row=table.getByRole('row').filter({hasText:'需求评审'});
  await expect(row).toBeVisible();
  async function grant(level:string,effective:string) {
    await row.getByRole('combobox').selectOption(level);
    await page.getByRole('button',{name:`收起项目 ${project.name}`}).click();
    await page.getByRole('button',{name:'保存项目权限'}).click();
    await expect(page.getByRole('status').filter({hasText:'项目权限已保存'})).toBeVisible();
    await expand.click();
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
    await expect(directory).toBeVisible();
    await expect(directory.getByRole('row').filter({hasText:'权限层级验收项目'})).toHaveCount(0);
    const list=await reader.request.get(`/api/sessions?project_id=${project.id}`);
    expect(list.ok()).toBe(true);
    expect((await list.json()).sessions.map((session:{id:string})=>session.id)).toContain(shared);
    expect((await list.json()).sessions.map((session:{id:string})=>session.id)).not.toContain(privateTab);
    const detail=await reader.request.get(`/api/sessions/${shared}`);
    expect((await detail.json()).session.my_access_level).toBe('read');
    expect((await reader.request.get(`/api/sessions/${privateTab}`)).status()).toBe(404);
    expect((await reader.request.post('/api/sessions',{data:{project_id:project.id,project_path:path,mode:'session'}})).status()).toBe(403);
    expect((await reader.request.delete(`/api/sessions/${shared}/record`)).status()).toBe(403);
    await grant('write','只读');
    await page.getByRole('button',{name:'退出编辑'}).click();
    await expect(page.getByRole('searchbox',{name:'搜索项目'})).toHaveValue(project.name);
    await expect(row.getByRole('cell').last()).toHaveText('只读');
    await expect(row.getByRole('combobox')).toHaveCount(0);
    await page.getByRole('button',{name:'编辑',exact:true}).click();
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:880});
      await expect(row.getByRole('combobox')).toBeInViewport();
      await page.screenshot({path:testInfo.outputPath(`agent-grant-${width}.png`)});
    }
    await page.getByRole('combobox',{name:'项目权限级别'}).selectOption('write');
    await expect(row.getByRole('cell').last()).toHaveText('只读');
    await expect(locked.getByRole('cell').last()).toHaveText('未授权');
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:880});
      await expect(locked.getByRole('combobox')).toBeInViewport();
      await page.screenshot({path:testInfo.outputPath(`agent-pending-${width}.png`)});
    }
    await page.getByRole('button',{name:'保存项目权限'}).click();
    await expect(row.getByRole('cell').last()).toHaveText('可操作');
    await expect(locked.getByRole('cell').last()).toHaveText('未授权');
    expect((await (await reader.request.get(`/api/sessions/${shared}`)).json()).session.my_access_level).toBe('write');
    // The narrow layout has scrolled to the agent's grant column.
    await page.setViewportSize({width:1440,height:880});
    await grant('','未授权');
    expect((await reader.request.get(`/api/sessions/${shared}`)).status()).toBe(404);
    await locked.getByRole('combobox').selectOption('read');
    const review=page.getByRole('dialog',{name:'确认分享内容'});
    await review.getByLabel('分享正文').fill('项目评审结果：通过。');
    for(const width of [390,1440]) {
      await page.setViewportSize({width,height:880});
      await review.screenshot({path:testInfo.outputPath(`share-review-${width}.png`)});
    }
    await review.getByRole('button',{name:'确认正文'}).click();
    await page.getByRole('button',{name:'保存项目权限'}).click();
    await expect(locked.getByRole('cell').last()).toHaveText('只读');
    const access=await (await page.request.get(`/api/sessions/${privateTab}/access`)).json();
    const id=access.grants[0].shared_session_id;
    expect(id).toBeTruthy();
    expect((await reader.request.get(`/api/sessions/${privateTab}`)).status()).toBe(404);
    await recipient.reload();
    await expect(directory.getByText(project.name,{exact:true})).toHaveCount(0);
    await recipient.getByRole('combobox',{name:'分享给我的 agent'}).selectOption(id);
    const pane=recipient.getByRole('region',{name:'共享对话'});
    await expect(pane).toContainText('项目评审结果：通过。');
    await expect(pane.getByRole('textbox')).toHaveCount(0);
    await locked.getByRole('combobox').selectOption('write');
    await page.getByRole('button',{name:'保存项目权限'}).click();
    await expect(locked.getByRole('cell').last()).toHaveText('可操作');
    await expect(pane.getByRole('textbox',{name:'首条消息'})).toBeVisible();
    await locked.getByRole('combobox').selectOption('read');
    await page.getByRole('button',{name:'保存项目权限'}).click();
    await expect(locked.getByRole('cell').last()).toHaveText('只读');
    await expect(pane).toContainText('分享正文 · 只读');
    await expect(pane.getByRole('textbox')).toHaveCount(0);
    await locked.getByRole('combobox').selectOption('');
    await page.getByRole('button',{name:'保存项目权限'}).click();
    await expect(locked.getByRole('cell').last()).toHaveText('未授权');
    expect((await reader.request.get(`/api/sessions/${id}`)).status()).toBe(404);
    await expect(pane).toHaveCount(0);
  } finally { await reader.close(); }
});
