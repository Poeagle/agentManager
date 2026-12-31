import {expect,test} from '@playwright/test';
import {mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';

test('project descriptions have a separate column and long values stay inside desktop columns',async({page},testInfo)=>{
 const status=await(await page.request.get('/api/auth/status')).json();
 expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 const path=join(process.cwd(),'.test-data/e2e','long-project-columns','deep-directory'.repeat(8));mkdirSync(path,{recursive:true});
 const name='finonelib-ficc-trading-backtester-with-a-long-project-name',description='pyswordfish 调度，包含策略运行与行情处理；这是独立的项目描述，不应与名称挤在同一列。'.repeat(4);
 const response=await page.request.post('/api/projects',{data:{name,path,description}});expect(response.ok()).toBeTruthy();const {project}=await response.json();
 const branch='release300-Python-API-1926-with-an-extra-long-branch-name';
 await page.route('**/api/git/status?*',route=>route.fulfill({json:{branch,ahead:0,behind:0,files:[],remoteUrl:null}}));
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});await page.goto('/');await page.getByRole('button',{name:'项目列表',exact:true}).click();
 const table=page.getByRole('table',{name:'项目列表',exact:true}),row=table.locator(`tr[data-project-id="${project.id}"]`);
 await expect(table.getByRole('button',{name:'描述排序',exact:true})).toBeVisible();
 await expect(row.getByRole('button',{name:branch,exact:false})).toBeVisible();
 await expect(row.locator('td').nth(1)).not.toContainText('pyswordfish');await expect(row.locator('td').nth(2)).toHaveText(description);
 for(const width of [1440,1920]){
  await page.setViewportSize({width,height:1000});
  const layout=await row.evaluate(node=>{
   const cells=[...node.querySelectorAll(':scope > td')];
   return {widths:cells.map(cell=>cell.getBoundingClientRect().width),contained:cells.every(cell=>[...cell.children].every(child=>{
    const outer=cell.getBoundingClientRect(),inner=child.getBoundingClientRect();return inner.left>=outer.left&&inner.right<=outer.right+1;
   })),descriptionHeight:cells[2].firstElementChild!.getBoundingClientRect().height};
  });
  expect(layout.contained).toBe(true);expect(layout.widths[1]).toBeCloseTo(166,0);expect(layout.widths[2]).toBeCloseTo(120,0);expect(layout.widths[3]).toBeCloseTo(120,0);expect(layout.widths[4]).toBeGreaterThanOrEqual(224);expect(layout.widths[5]).toBeCloseTo(164,0);expect(layout.widths[6]).toBeCloseTo(128,0);expect(layout.widths[7]).toBeGreaterThanOrEqual(135);expect(layout.descriptionHeight).toBeLessThanOrEqual(36);
  const nameButton=row.getByRole('button',{name,exact:true});await expect(nameButton).toBeVisible();
  expect(await nameButton.locator('span').evaluate(node=>node.scrollWidth<=node.clientWidth&&getComputedStyle(node).textOverflow!=='ellipsis')).toBe(true);
  await row.getByRole('button',{name:`打开项目 ${name}`,exact:true}).scrollIntoViewIfNeeded();await expect(row.getByRole('button',{name:`打开项目 ${name}`,exact:true})).toBeVisible();
  await page.screenshot({path:testInfo.outputPath(`project-columns-${width}.png`)});
 }
 await row.getByRole('button',{name:`展开项目 ${name} 的会话`,exact:true}).click();await expect(page.getByRole('table',{name:'项目列表',exact:true}).getByRole('table')).toHaveCount(0);
});

test('project editor keeps a failed draft and retries only that file', async ({page}) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login',
    {data:{username:'e2e-admin', password:'test-password'}});
  expect(login.ok()).toBeTruthy();
  const path = join(process.cwd(), '.test-data/e2e', 'project-instructions');
  mkdirSync(path, {recursive:true});
  writeFileSync(join(path,'AGENTS.md'), 'initial');
  const name = 'instructions-retry';
  expect((await page.request.post('/api/projects',{data:{name,path}})).ok()).toBeTruthy();
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
  await page.goto('/');
  await page.getByRole('button',{name:'项目列表',exact:true}).click();
  await page.getByRole('button',{name:name+' 的更多操作'}).click();
  await page.getByRole('menuitem',{name:'编辑项目'}).click();
  const dialog = page.getByRole('dialog',{name:/编辑项目/});
  const agents = dialog.getByPlaceholder(/Codex project instructions/);
  await expect(agents).toHaveValue('initial');
  await agents.fill('edited');
  await dialog.getByPlaceholder(/Claude Code project instructions/).fill('created');
  await dialog.getByPlaceholder('File will be created on save', {exact:true}).fill('{}');
  let failed = false;
  await page.route('**/api/files/write*', route => {
    if (failed || !route.request().postDataJSON().path.endsWith('/AGENTS.md')) return route.continue();
    failed = true;
    return route.fulfill({status:500,json:{error:'写入失败'}});
  });
  const save = dialog.getByRole('button',{name:'保存更改'});
  await save.click();
  await expect(dialog.getByRole('alert')).toContainText('AGENTS.md');
  await expect(agents).toHaveValue('edited');
  expect(readFileSync(join(path,'AGENTS.md'),'utf8')).toBe('initial');
  expect(readFileSync(join(path,'CLAUDE.md'),'utf8')).toBe('created');
  expect(readFileSync(join(path,'.claude/settings.json'),'utf8')).toBe('{}');
  writeFileSync(join(path,'CLAUDE.md'), 'external edit');
  await save.click();
  await expect(dialog).toBeHidden();
  expect(readFileSync(join(path,'AGENTS.md'),'utf8')).toBe('edited');
  expect(readFileSync(join(path,'CLAUDE.md'),'utf8')).toBe('external edit');
});

test('desktop restores only owned projects for an administrator',async({page})=>{
  const {needsSetup}=await (await page.request.get('/api/auth/status')).json();
  const {user}=await (await page.request.post(needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).json();
  const projects=[['mine','本人项目',user.id],['other','其他账号项目','member'],['unknown','未归属项目',null]].map(([id,name,owner_id])=>
    ({id,name,owner_id,path:'/test/'+id,color:'',description:null,created_at:'2026-01-01'}));
  await page.route(/\/api\/projects(?:\?.*)?$/,route=>route.fulfill({json:{projects}}));
  await page.route('**/api/git/status?*',route=>route.fulfill({json:{branch:'main',files:[]}}));
  await page.request.put('/api/user-state/app',{data:{value:{activeTab:'project-other',projectTabs:projects.map(p=>({projectId:p.id,projectName:p.name}))}}});
  await page.goto('/');
  const nav=page.getByRole('navigation',{name:'项目导航'});
  await expect(nav.getByText('本人项目',{exact:true})).toBeVisible();
  await expect(nav.getByText(/其他账号项目|未归属项目/)).toHaveCount(0);
  await page.getByRole('button',{name:'项目列表',exact:true}).click();
  const directory=page.getByRole('table',{name:'项目列表',exact:true});
  await expect(directory.getByText('本人项目',{exact:true})).toBeVisible();
  await expect(directory.getByText(/其他账号项目|未归属项目/)).toHaveCount(0);
});
