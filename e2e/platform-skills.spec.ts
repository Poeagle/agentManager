import { touchScreen } from './phone-touch';
import { BRIEF_START, BRIEF_END } from '../server/src/shared/conversation-brief';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');

test('keeps the agent-docs directory stable while switching and scrolling references',async({page}, testInfo)=>{
  await page.setViewportSize({width:1295,height:900});
  const status=await(await page.request.get('/api/auth/status')).json();
  const auth=await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  });
  expect(auth.ok()).toBeTruthy();
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.goto('/');
  await page.getByTitle('My account').click();
  const platform=page.getByRole('dialog',{name:'平台管理'});
  await platform.getByRole('navigation',{name:'平台管理分类'}).getByRole('button',{name:'agent-docs',exact:true}).click();
  const directory=platform.getByRole('navigation',{name:'agent-docs 文件目录'});
  const content=platform.getByRole('region',{name:'文件内容'});
  const outer=platform.locator('[data-section="collaboration-skill"]');
  await expect(content.getByRole('heading',{name:'任务入口'})).toBeVisible();
  await content.getByRole('link', { name: '下载 Skill 文件', exact: true }).click();
  await expect(content.getByRole('heading', { name: '下载 Skill 资源' })).toBeInViewport();
  await directory.getByRole('button', {name:'cli.md', exact:true}).click();
  await expect(content.getByRole('heading', {name:'协作命令与接口对照'})).toBeVisible();
  const checkToolbar = async (label: string) => {
    const filePath = content.getByLabel('文件路径');
    const path = await filePath.boundingBox();
    expect(path!.height).toBeCloseTo(await filePath.evaluate(node => parseFloat(getComputedStyle(node).lineHeight)), 0);
    const toggle = await content.getByRole('button', {name:label, exact:true}).boundingBox();
    const pane = await content.boundingBox();
    expect(Math.abs(path!.y + path!.height / 2 - toggle!.y - toggle!.height / 2)).toBeLessThan(2);
    expect(path!.x + path!.width).toBeLessThan(toggle!.x);
    expect(pane!.x + pane!.width - toggle!.x - toggle!.width).toBeLessThan(18);
    expect(await content.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
  };
  await checkToolbar('查看源码');
  const cliTable = content.getByRole('region', {name:'横向滚动表格'});
  const bottom = async (locator: typeof content) => locator.evaluate(node => node.getBoundingClientRect().bottom);
  expect(Math.abs(await bottom(content) - await bottom(cliTable))).toBeLessThan(2);
  expect(Math.abs(await bottom(directory) - await bottom(content))).toBeLessThan(2);
  for (const viewport of [{width:390,height:844},{width:1600,height:1000}]) {
    await page.setViewportSize(viewport);
    await checkToolbar('查看源码');
    expect(Math.abs(await bottom(content) - await bottom(cliTable))).toBeLessThan(2);
  }
  await outer.screenshot({path: testInfo.outputPath('agent-docs-cli.png')});
  await cliTable.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(cliTable.getByRole('cell', {name:'operation', exact:true})).toBeInViewport();
  await expect(cliTable.getByRole('columnheader').first()).toBeInViewport();
  await content.getByRole('button', {name:'查看源码', exact:true}).click();
  await checkToolbar('返回预览');
  expect(Math.abs(await bottom(content) - await bottom(content.getByLabel('代码内容')))).toBeLessThan(3);
  await content.getByRole('button', {name:'返回预览'}).click();
  await page.setViewportSize({width:1295,height:900});
  await directory.getByRole('button', {name:'SKILL.md', exact:true}).click();
  await expect(content.getByRole('heading',{name:'任务入口'})).toBeVisible();
  const directoryLayout = () => directory.evaluate(nav => ({
    scrollTop: nav.scrollTop,
    rows: Array.from(nav.querySelectorAll('button'), button => {
      const { x, y, width, height } = button.getBoundingClientRect();
      return { x, y, width, height };
    }),
  }));
  const initialLayout = await directoryLayout();
  await directory.getByRole('button', { name: 'knowledge-write.md', exact: true }).click();
  await expect(content.getByRole('heading', { name: '保存和更新知识' })).toBeVisible();
  expect(await directoryLayout()).toEqual(initialLayout);
  const typography = await content.evaluate(pane => {
    const heading = getComputedStyle(pane.querySelector('h1')!);
    const paragraph = getComputedStyle(pane.querySelector('p')!);
    return [heading.fontSize, heading.borderBottomWidth, paragraph.fontSize, paragraph.marginBottom];
  });
  expect(typography).toEqual(['18px', '0px', '14px', '8px']);
  await expect(content.getByRole('button', { name: '代码自动换行' }).first()).toBeVisible();
  await outer.screenshot({path: testInfo.outputPath('agent-docs-markdown.png')});
  await directory.evaluate(nav => { nav.scrollTop = 100; });
  const scrolledLayout = await directoryLayout();
  expect(scrolledLayout.scrollTop).toBeGreaterThan(0);
  await content.getByRole('link', { name: '查找并读回原条目', exact: true }).click();
  await expect(directory.getByRole('button', { name: 'knowledge-use.md', exact: true })).toHaveAttribute('aria-current', 'page');
  expect(await directoryLayout()).toEqual(scrolledLayout);
  await directory.getByRole('button', { name: 'knowledge-write.md', exact: true }).click();
  await expect(content.getByRole('heading', { name: '保存和更新知识' })).toBeVisible();
  expect(await directoryLayout()).toEqual(scrolledLayout);
  await directory.getByRole('button', { name: 'SKILL.md', exact: true }).click();
  await expect(content.getByRole('heading', { name: '任务入口' })).toBeVisible();
  await expect(content.locator('.conversation-table-scroll')).toBeVisible();
  const expectPanelFits=async()=>{
    expect(await outer.evaluate(node=>node.scrollHeight-node.clientHeight)).toBe(0);
    expect(await content.evaluate(node=>node.scrollWidth-node.clientWidth)).toBe(0);
    await expect(content.getByRole('region', {name:'横向滚动表格'}).first()).toHaveCSS('overflow-y','auto');
  };
  await expectPanelFits();
  await directory.getByRole('button',{name:'access.md',exact:true}).click();
  await expect(content.getByRole('heading',{name:'平台身份、授权和 API'})).toBeVisible();
  expect(await content.evaluate(node=>node.scrollHeight-node.clientHeight)).toBeGreaterThan(300);
  const original=await directory.boundingBox();
  await content.hover({position:{x:20,y:100}});
  await page.mouse.wheel(0,440);
  await expect.poll(()=>content.evaluate(node=>node.scrollTop)).toBeGreaterThan(300);
  expect((await directory.boundingBox())!.y).toBeCloseTo(original!.y,0);
  await directory.getByRole('button',{name:'SKILL.md',exact:true}).click();
  await expect(directory.getByRole('button',{name:'SKILL.md',exact:true})).toHaveAttribute('aria-current','page');
  await expect.poll(()=>content.evaluate(node=>node.scrollTop)).toBe(0);
  await expect(content.getByRole('heading',{name:'任务入口'})).toBeVisible();
  for (const viewport of [{width:1600,height:1200},{width:390,height:844}]) {
    await page.setViewportSize(viewport);
    await expectPanelFits();
    await checkToolbar('查看源码');
    await content.evaluate(node=>{node.scrollTop=node.scrollHeight;});
    await expect(content.getByRole('heading',{name:'备用入口'})).toBeInViewport();
    expect(await outer.evaluate(node=>node.scrollTop)).toBe(0);
  }
  const table=content.getByRole('region',{name:'横向滚动表格'}).first();
  expect(await table.evaluate(node=>{node.scrollLeft=100;return node.scrollLeft;})).toBeGreaterThan(0);
});

async function checkSkillScrolling(dialog: Locator, lastLine: string) {
  const content = dialog.getByRole('region', { name: '文件内容', exact: true });
  const outerOverflow = await content.evaluate(pane => {
    const heights = [];
    for (let node = pane.parentElement; node; node = node.parentElement) {
      heights.push(node.scrollHeight - node.clientHeight);
      if (node.getAttribute('role') === 'dialog') break;
    }
    return Math.max(...heights);
  });
  expect(outerOverflow).toBe(0);
  const scrollTop = await content.evaluate(pane => {
    pane.scrollTop = pane.scrollHeight;
    return pane.scrollTop;
  });
  expect(scrollTop).toBeGreaterThan(0);
  await expect(content.getByText(lastLine, { exact: true })).toBeInViewport({ ratio: 1 });
  await expect(dialog.locator('header')).toBeInViewport({ ratio: 1 });
}

test('the existing Skills toolbar shows built-ins and account downloads across projects', async ({ page }) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  const { user } = await auth.json();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.route('**/api/skills/marketplace/search?**', route => route.fulfill({
    json: { query: '', skills: [], providers: [] },
  }));
  const testRoot = join(process.cwd(), '.test-data', 'e2e');
  const fixture = join(testRoot, 'platform-skills', 'personal', user.id, '.claude', 'skills', 'fixture-skill');
  mkdirSync(join(fixture, 'references'), { recursive: true });
  writeFileSync(join(fixture, 'SKILL.md'), '---\nname: Fixture Skill\ndescription: Used by the browser test\n---\n# Fixture entry\n\n[Read the guide](references/guide.md)\n');
  writeFileSync(join(fixture, 'references', 'guide.md'), '# Fixture guide\n\n'+Array.from({length:70},(_,index)=>'Guide paragraph '+(index+1)).join('\n\n'));
  for (let index=0;index<36;index++) {
    writeFileSync(join(fixture,'references',`reference-${index}.md`), 'Reference '+index);
  }
  const projectTabs = [];
  for (const name of ['Skills Project One', 'Skills Project Two']) {
    const path = join(testRoot, name);
    mkdirSync(path);
    if (name === 'Skills Project Two') {
      const localSkill = join(path, '.agents', 'skills', 'local-fixture');
      mkdirSync(join(localSkill, 'references'), { recursive: true });
      writeFileSync(join(localSkill, 'SKILL.md'), '---\nname: Local fixture\ndescription: Local test workflow\n---\n\n# Local fixture workflow\n');
      writeFileSync(join(localSkill, 'references', 'notes.txt'), 'Native notes fixture.');
    }
    const created = await page.request.post('/api/projects', { data: { name, path } });
    expect(created.ok()).toBeTruthy();
    const { project } = await created.json();
    projectTabs.push({ projectId: project.id, projectName: name });
  }
  await page.request.put('/api/user-state/app', {
    data: { value: { projectTabs, activeTab: `project-${projectTabs[0].projectId}` } },
  });
  await page.goto('/');
  await page.getByTitle('Skills', { exact: true }).click();
  const table = page.getByRole('table', { name: 'Skills', exact: true });
  await expect(page.getByRole('complementary', { name: 'Skills 目录' })).toHaveCount(0);
  for (const column of ['类型', '名称', '更新时间']) {
    await expect(table.getByRole('button', { name: `${column}排序` })).toBeVisible();
    await expect(table.getByRole('button', { name: `筛选${column}` })).toBeVisible();
  }
  await table.getByRole('button', { name: '名称排序' }).click();
  await expect(table.getByRole('columnheader', { name: '名称' })).toHaveAttribute('aria-sort', 'ascending');
  await table.getByRole('button', { name: '筛选类型' }).click();
  const typeFilter = page.getByRole('dialog', { name: '类型筛选' });
  await typeFilter.getByRole('checkbox', { name: '我的 Skills' }).check();
  await typeFilter.getByRole('button', { name: '筛选', exact: true }).click();
  await expect(table.getByRole('row')).toHaveCount(2);
  await expect(table.getByRole('button', { name: '查看 Fixture Skill' })).toBeVisible();
  await table.getByRole('button', { name: '筛选类型' }).click();
  await typeFilter.getByRole('button', { name: '重置' }).click();
  await table.getByRole('button', { name: '查看 project-design' }).click();
  const builtin = page.getByRole('dialog', { name: 'project-design' });
  await expect(builtin.getByRole('heading', { name: '项目工作流设计与改进' })).toBeVisible();
  for (const task of ['初始化新项目', '只读审计', '局部改进', '整体迁移']) {
    await expect(builtin.getByRole('row').filter({ hasText: task })).toBeVisible();
  }
  await expect(builtin.getByText('Agent 读取 0 次', { exact: true })).toBeVisible();
  await expect(builtin.getByLabel('文件路径')).toHaveText(/\/project-design\/SKILL\.md$/);
  await builtin.getByRole('link', { name: '执行审计', exact: true }).first().click();
  await expect(builtin.getByRole('heading', { name: '执行审计' })).toBeVisible();
  await expect(builtin.getByText('版本一致', { exact: true })).toBeVisible();
  await builtin.getByRole('link', { name: '按需求验收', exact: true }).click();
  await expect(builtin.getByRole('heading', { name: '可选离线门禁' })).toBeVisible();
  await builtin.getByRole('link', { name: '行为验证流程', exact: true }).click();
  await expect(builtin.getByRole('heading', { name: '独立执行演练' })).toBeVisible();
  await expect(builtin.getByRole('row').filter({ hasText: '独立创作' })).toBeVisible();
  await builtin.getByRole('button', { name: '关闭project-design' }).click();

  await page.getByRole('button', { name: 'Skills Project Two', exact: true }).first().click();
  await page.getByTitle('Skills', { exact: true }).click();
  await table.getByRole('button', { name: '查看 Fixture Skill', exact: true }).click();
  const personal = page.getByRole('dialog', { name: 'Fixture Skill' });
  await personal.getByRole('link', { name: 'Read the guide' }).click();
  await expect(personal.getByRole('heading', { name: 'Fixture guide' })).toBeVisible();
  await checkSkillScrolling(personal, 'Guide paragraph 70');
  const personalBounds = (await personal.boundingBox())!;
  expect(Math.abs(personalBounds.x + personalBounds.width / 2 - page.viewportSize()!.width / 2)).toBeLessThan(2);
  const directory = personal.getByRole('navigation', { name: /文件目录/ });
  const content = personal.getByRole('region', { name: '文件内容' });
  const filesBounds = (await directory.boundingBox())!;
  await directory.getByRole('button', {name:'SKILL.md', exact:true}).click();
  await expect(personal.getByRole('heading', {name:'Fixture entry'})).toBeVisible();
  expect(await directory.boundingBox()).toEqual(filesBounds);
  await directory.getByRole('button', {name:'guide.md', exact:true}).click();
  await expect(personal.getByRole('heading', {name:'Fixture guide'})).toBeVisible();
  const contentBounds = (await content.boundingBox())!;
  expect(filesBounds.x + filesBounds.width).toBeLessThan(contentBounds.x);
  await content.hover({position:{x:20,y:100}});
  await page.mouse.wheel(0,360);
  await expect.poll(()=>content.evaluate(node=>node.scrollTop)).toBeGreaterThan(200);
  expect((await directory.boundingBox())!.y).toBeCloseTo(filesBounds.y,0);
  expect(await directory.evaluate(node=>node.scrollTop)).toBe(0);
  const documentScroll = await content.evaluate(node=>node.scrollTop);
  await directory.hover({position:{x:20,y:100}});
  await page.mouse.wheel(0,250);
  await expect.poll(()=>directory.evaluate(node=>node.scrollTop)).toBeGreaterThan(100);
  expect(await content.evaluate(node=>node.scrollTop)).toBe(documentScroll);
  await expect(personal.getByLabel('文件路径')).toHaveText(/\/fixture-skill\/references\/guide\.md$/);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(personal.getByRole('heading', { name: 'Fixture guide' })).toBeVisible();
  await checkSkillScrolling(personal, 'Guide paragraph 70');
  expect(await page.locator('html').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await personal.getByRole('button', { name: '关闭Fixture Skill' }).click();
  await page.setViewportSize({ width: 1280, height: 720 });

  await table.getByRole('button', { name: '删除 Fixture Skill' }).click();
  await page.getByRole('dialog', { name: '删除技能' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(table.getByRole('button', { name: '查看 Fixture Skill' })).toHaveCount(0);
  await expect(table.getByRole('button', { name: '删除 project-design' })).toHaveCount(0);

  await table.getByRole('button', { name: '查看 Local fixture', exact: true }).click();
  const local = page.getByRole('dialog', { name: 'Local fixture', exact: true });
  await expect(local.getByText('Local fixture workflow', { exact: false }).first()).toBeVisible();
  const nativeTree = local.getByLabel('文件目录', { exact: true });
  await nativeTree.getByText('references', { exact: true }).click();
  await nativeTree.getByText('notes.txt', { exact: true }).click();
  await expect(local.getByText('Native notes fixture.', { exact: true })).toBeVisible();
  await local.getByRole('button', { name: '关闭Local fixture' }).click();
  await table.getByRole('button', { name: '删除 Local fixture' }).click();
  await page.getByRole('dialog', { name: '删除技能' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(table.getByRole('button', { name: '查看 Local fixture' })).toHaveCount(0);

  await page.getByRole('button', { name: '共享知识', exact: true }).click();
  const knowledge = page.getByRole('region', { name: '共享知识' });
  await knowledge.getByRole('button', { name: '新建记忆' }).click();
  const create = page.getByRole('dialog', { name: '新建记忆', exact: true });
  await create.getByLabel('所属项目').selectOption(projectTabs[1].projectId);
  await expect(create.getByRole('checkbox')).toHaveCount(0);
  await create.getByLabel('条目 ID').fill('keyboard-review');
  await create.getByLabel('标题', { exact: true }).fill('键盘回归约定');
  await create.getByLabel('用途', { exact: true }).fill('发布前验证 agent 切换。');
  await create.getByLabel('关键词（逗号分隔）').fill('键盘, 回归');
  await create.getByLabel('Markdown 正文').fill('## 键盘验证步骤\n\n确认键盘可以切换并恢复焦点。');
  await create.getByLabel('变更原因与验证依据').fill('已完成项目内的键盘组合验证。');
  await create.getByRole('button', { name: '保存', exact: true }).click();
  await expect(knowledge.getByText('已保存并生效。', { exact: true })).toBeVisible();
  const knowledgeDetail = page.getByRole('dialog', { name: '键盘回归约定', exact: true });
  await expect(knowledgeDetail.getByRole('heading', { name: '键盘验证步骤' })).toBeVisible();
  await knowledgeDetail.getByRole('button', { name: '查看源码' }).click();
  await expect(knowledgeDetail.locator('pre')).toContainText('## 键盘验证步骤');
  await knowledgeDetail.getByRole('button', { name: '返回预览' }).click();
  await expect(knowledgeDetail.getByText('确认键盘可以切换并恢复焦点。')).toBeVisible();
  await expect(knowledgeDetail.getByText('Agent 读取 0 次', { exact: true })).toBeVisible();
  const fixedPath = await knowledgeDetail.getByLabel('文件路径').textContent();
  expect(fixedPath).toMatch(/\/memory\/keyboard-review\.md$/);
  await knowledgeDetail.getByRole('button', { name: '关闭键盘回归约定' }).click();
  const memoryTable = knowledge.getByRole('table', { name: '共享记忆' });
  for (const column of ['所属项目', '标题', '内容', '更新时间']) {
    await expect(memoryTable.getByRole('button', { name: `${column}排序` })).toBeVisible();
    await expect(memoryTable.getByRole('button', { name: `筛选${column}` })).toBeVisible();
  }
  const row = memoryTable.getByRole('row', { name: /Skills Project Two.*键盘回归约定/ });
  await expect(row.getByRole('cell', { name: /确认键盘可以切换并恢复焦点/ })).toBeVisible();
  const wideViewport = { width: 1600, height: 900 };
  await page.setViewportSize(wideViewport);
  const layout = await memoryTable.evaluate(table => {
    const headers = Array.from(table.querySelectorAll('thead th'));
    return {
      tableRight: table.getBoundingClientRect().right,
      scrollWidth: table.parentElement!.scrollWidth,
      availableWidth: table.parentElement!.clientWidth,
      headers: headers.map(header => {
        const label = header.querySelector('.smart-table-sort > span');
        const { width, right } = header.getBoundingClientRect();
        return { name: label?.textContent ?? header.textContent, width, right,
          clipped: !!label && label.scrollWidth > label.clientWidth };
      }),
    };
  });
  expect(layout.headers.map(header => header.name)).toEqual(['所属项目', '标题', '内容', 'Agent 读取', '更新时间', '版本', '操作']);
  expect(layout.headers.filter(header => header.clipped)).toEqual([]);
  expect(layout.scrollWidth).toBe(layout.availableWidth);
  expect(layout.tableRight - layout.headers.at(-1)!.right).toBeLessThan(2);
  expect(layout.headers[2].width).toBeGreaterThan(layout.headers[1].width);
  expect(layout.headers[5].width).toBeLessThan(layout.headers[4].width);

  await page.setViewportSize({ width: 390, height: 844 });
  const scrollRegion = knowledge.getByRole('region', { name: /共享记忆，可横向滚动/ });
  expect(await scrollRegion.evaluate(element => element.scrollWidth > element.clientWidth)).toBe(true);
  expect(await page.locator('html').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await row.getByRole('button', { name: '详情' }).click();
  await expect(knowledgeDetail.getByText('确认键盘可以切换并恢复焦点。')).toBeVisible();
  await knowledgeDetail.getByRole('button', { name: '关闭键盘回归约定' }).click();
  await page.setViewportSize(wideViewport);

  await row.getByRole('button', { name: '编辑', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '编辑共享知识' });
  await expect(edit.getByRole('checkbox')).toHaveCount(0);
  await edit.getByLabel('Markdown 正文').fill('确认键盘切换并验证焦点顺序。');
  await edit.getByLabel('变更原因与验证依据').fill('补充焦点顺序回归。');
  await edit.getByRole('button', { name: '保存', exact: true }).click();
  await expect(knowledgeDetail.getByText('确认键盘切换并验证焦点顺序。')).toBeVisible();
  await expect(knowledgeDetail.getByText('Agent 读取 0 次', { exact: true })).toBeVisible();
  await expect(knowledgeDetail.getByLabel('文件路径')).toHaveText(fixedPath!);
  await expect(knowledgeDetail.getByLabel('历史版本')).toHaveCount(0);
  await knowledgeDetail.getByRole('button', { name: '关闭键盘回归约定' }).click();
  await memoryTable.getByRole('button', { name: '筛选内容' }).click();
  const contentFilter = page.getByRole('dialog', { name: '内容筛选' });
  await contentFilter.getByRole('textbox', { name: '内容关键词' }).fill('焦点顺序');
  await contentFilter.getByRole('button', { name: '筛选', exact: true }).click();
  await expect(row).toBeVisible();
  await memoryTable.getByRole('button', { name: '筛选内容' }).click();
  await contentFilter.getByRole('button', { name: '重置' }).click();

  await row.getByRole('button', { name: '详情' }).click();
  await knowledgeDetail.getByRole('button',{name:'查看并恢复 v1'}).click();
  const rollback=page.getByRole('dialog',{name:'恢复条目'});
  await expect(rollback.getByText('确认键盘可以切换并恢复焦点。')).toBeVisible();
  await rollback.getByLabel('变更原因与验证依据').fill('回退到初始版本');
  await rollback.getByRole('button',{name:'确认恢复'}).click();
  await expect(knowledgeDetail.getByText('确认键盘可以切换并恢复焦点。')).toBeVisible();
  await knowledgeDetail.getByRole('button',{name:'查看并恢复 v2'}).click();
  await rollback.getByLabel('变更原因与验证依据').fill('核实后恢复第二版');
  await rollback.getByRole('button',{name:'确认恢复'}).click();
  await expect(knowledgeDetail.getByText('确认键盘切换并验证焦点顺序。')).toBeVisible();
  await knowledgeDetail.getByRole('button', { name: '关闭键盘回归约定' }).click();

  await row.getByRole('button', { name: '归档' }).click();
  await page.getByRole('dialog', { name: '归档记忆' }).getByRole('button', { name: '归档', exact: true }).click();
  await expect(row.getByText('已归档')).toBeVisible();
  await expect(row.getByRole('button', { name: '归档' })).toHaveCount(0);
  await row.getByRole('button', { name: '详情' }).click();
  await knowledgeDetail.getByRole('button', { name: '恢复条目' }).click();
  const restore = page.getByRole('dialog', { name: '恢复条目' });
  await restore.getByLabel('变更原因与验证依据').fill('恢复当前正文。');
  await restore.getByRole('button', { name: '确认恢复' }).click();
  await expect(knowledgeDetail.getByText('确认键盘切换并验证焦点顺序。')).toBeVisible();
  await expect(knowledgeDetail.getByLabel('文件路径')).toHaveText(fixedPath!);
  await knowledgeDetail.getByRole('button', { name: '关闭键盘回归约定' }).click();
  await knowledge.getByLabel('知识作用域').selectOption('platform');
  await expect(knowledge.getByText('暂无匹配条目')).toBeVisible();
  await knowledge.getByLabel('知识可见性').selectOption('private');
  await knowledge.getByRole('button', { name: '新建记忆' }).click();
  await create.getByLabel('长期偏好').selectOption('explicit');
  await create.getByLabel('条目 ID').fill('personal-directory');
  await create.getByLabel('标题', { exact: true }).fill('个人交付目录');
  await create.getByLabel('用途', { exact: true }).fill('查询个人交付位置。');
  await create.getByLabel('Markdown 正文').fill('交付物保存在隔离测试目录。');
  await create.getByLabel('变更原因与验证依据').fill('验证全平台个人可见性。');
  await create.getByRole('button', { name: '保存', exact: true }).click();
  const privateDetail = page.getByRole('dialog', { name: '个人交付目录', exact: true });
  await expect(privateDetail.getByText(/偏好状态 本人指定 · 支持 1 次/)).toBeVisible();
  const privatePath = await privateDetail.getByLabel('文件路径').textContent();
  expect(privatePath?.endsWith(`/knowledge/platform/${user.id}/memory/personal-directory.md`)).toBe(true);
  await privateDetail.getByRole('button', { name: '关闭个人交付目录' }).click();
  await knowledge.getByLabel('知识可见性').selectOption('shared');
  await expect(knowledge.getByText('个人交付目录')).toHaveCount(0);
  await knowledge.getByLabel('知识可见性').selectOption('private');
  await expect(knowledge.getByText('个人交付目录')).toBeVisible();
  const privateRow = knowledge.getByRole('row', { name: /个人交付目录/ });
  await privateRow.getByRole('button', { name: '详情' }).click();
  await privateDetail.getByRole('button', { name: '永久删除', exact: true }).click();
  const purge = page.getByRole('dialog', { name: '永久删除记忆', exact: true });
  await expect(purge.getByText(/无法恢复/)).toBeVisible();
  await purge.getByRole('button', { name: '取消' }).click();
  await expect(privateRow).toBeVisible();
  await privateRow.getByRole('button', { name: '详情' }).click();
  await privateDetail.getByRole('button', { name: '永久删除', exact: true }).click();
  await purge.getByRole('button', { name: '永久删除', exact: true }).click();
  await expect(privateRow).toHaveCount(0);
  await expect(knowledge.getByRole('status').filter({ hasText: '记忆已永久删除。' })).toBeVisible();
  expect((await page.request.get('/api/knowledge/items/memory/personal-directory?scope=private-platform')).status()).toBe(404);

});

test('an owner can grant and revoke read access to personal knowledge and downloaded Skills', async ({ page, browser }) => {
  const { needsSetup } = await (await page.request.get('/api/auth/status')).json();
  const login = { username: 'e2e-admin', password: 'test-password' };
  const auth = await page.request.post(needsSetup ? '/api/auth/setup' : '/api/auth/login', { data: login });
  expect(auth.ok()).toBeTruthy();
  const { user: owner } = await auth.json();
  const recipientLogin = { username: 'skill-access-recipient', password: 'test-password' };
  const createdUser = await page.request.post('/api/users', { data: recipientLogin });
  expect(createdUser.ok()).toBeTruthy();
  const { user: recipient } = await createdUser.json();
  const testRoot = join(process.cwd(), '.test-data', 'e2e');
  const path = join(testRoot, 'personal-knowledge-access-project');
  mkdirSync(path, { recursive: true });
  const createdProject = await page.request.post('/api/projects', { data: { name: 'Personal access project', path } });
  expect(createdProject.ok()).toBeTruthy();
  const { project } = await createdProject.json();
  expect((await page.request.put(`/api/projects/${project.id}/access/${recipient.id}`, { data: {
    access_level: 'read', can_session: false, can_terminal: false, session_clients: [],
  } })).ok()).toBeTruthy();
  const personal = join(testRoot, 'platform-skills', 'personal', owner.id, '.claude', 'skills', 'market-handbook');
  mkdirSync(personal, { recursive: true });
  writeFileSync(join(personal, 'SKILL.md'), '---\nname: Market handbook\ndescription: Fixture package\n---\n# Downloaded handbook contents');
  for (const [kind, item_id, title] of [['memory', 'private-book', '个人交接记忆'], ['skill', 'private-guide', '个人交接 Skill']]) {
    const result = await page.request.post(`/api/knowledge/revisions?scope=private-project&project_id=${project.id}`, { data: {
      kind, item_id, title, operation: 'write', request_id: item_id, base_revision: 0, reason: 'Browser fixture',
      description: '交接资料', content: `${title}的正文`,
    } });
    expect(result.ok()).toBeTruthy();
  }
  const openSkills = async (target: Page) => {
    const value = { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` };
    await target.request.put('/api/user-state/app', { data: { value } });
    await target.goto('/');
    await target.getByTitle('Skills', { exact: true }).click();
  };
  const manage = (target: Page, name: string) => target.getByRole('dialog', { name: `按人授权 · ${name}`, exact: true });
  const grant = async (name: string) => {
    await page.getByRole('dialog', { name, exact: true }).getByRole('button', { name: '按人授权' }).click();
    await manage(page, name).getByLabel('选择用户').selectOption(recipient.id);
    await manage(page, name).getByRole('button', { name: '授予读取权' }).click();
    await expect(manage(page, name).getByRole('table', { name: '已授权用户' })).toContainText(recipientLogin.username);
    await manage(page, name).getByRole('button', { name: `关闭按人授权 · ${name}` }).click();
    await page.getByRole('dialog', { name, exact: true }).getByRole('button', { name: `关闭${name}` }).click();
  };
  const openKnowledge = async (target: Page) => {
    await target.getByRole('button', { name: '共享知识', exact: true }).click();
    await target.getByLabel('知识可见性').selectOption('private');
  };

  await openSkills(page);
  await page.getByRole('button', { name: '查看 Market handbook', exact: true }).click();
  await grant('Market handbook');
  await page.getByRole('button', { name: '查看 个人交接 Skill', exact: true }).click();
  await grant('个人交接 Skill');
  await openKnowledge(page);
  const row = page.getByRole('row', { name: /个人交接记忆/ });
  await row.getByRole('button', { name: '详情' }).click();
  await grant('个人交接记忆');

  const receivingContext = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const receiving = await receivingContext.newPage();
    expect((await receiving.request.post(new URL('/api/auth/login', page.url()).href, { data: recipientLogin })).ok()).toBeTruthy();
    await openSkills(receiving);
    for (const [title, body] of [['Market handbook', 'Downloaded handbook contents'], ['个人交接 Skill', '个人交接 Skill的正文']]) {
      await receiving.getByRole('button', { name: `查看 ${title}`, exact: true }).click();
      const detail = receiving.getByRole('dialog', { name: title, exact: true });
      await expect(detail.getByRole('region', { name: '文件内容' })).toContainText(body);
      await expect(detail.getByRole('button', { name: '按人授权' })).toHaveCount(0);
      await detail.getByRole('button', { name: `关闭${title}` }).click();
    }
    await openKnowledge(receiving);
    const granted = receiving.getByRole('row', { name: /个人交接记忆/ });
    await expect(granted).toContainText('由 e2e-admin 授权');
    await expect(granted.getByRole('button', { name: '编辑' })).toHaveCount(0);
    await granted.getByRole('button', { name: '详情' }).click();
    await expect(receiving.getByRole('dialog').getByText('个人交接记忆的正文')).toBeVisible();

    await row.getByRole('button', { name: '详情' }).click();
    await page.getByRole('dialog', { name: '个人交接记忆', exact: true }).getByRole('button', { name: '按人授权' }).click();
    await manage(page, '个人交接记忆').getByRole('button', { name: `撤销 ${recipientLogin.username} 的授权` }).click();
    await expect(manage(page, '个人交接记忆').getByRole('table', { name: '已授权用户' }).getByRole('status')).toHaveText('尚未授权');
    await expect(receiving.getByRole('dialog').getByRole('alert')).toContainText('找不到共享知识条目');
    await expect(receiving.getByRole('dialog').getByText('个人交接记忆的正文')).toHaveCount(0);
    await expect(granted).toHaveCount(0);
  } finally {
    await receivingContext.close();
  }
});

for (const client of ['claude', 'codex'] as const) {
  test(`${client} agent keeps MCP knowledge notices inline through refresh and opens full files`, ({ page }) => verifyKnowledgeCard(page, client));
}

test.describe('phone conversation cards', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 700 }, colorScheme: 'light' });
  for (const client of ['claude', 'codex'] as const) {
    test(`${client} phone shows knowledge and feedback through refresh without compression cards`, ({ page }) =>
      verifyKnowledgeCard(page, client, true));
  }
});

async function verifyKnowledgeCard(page: Page, client: 'claude' | 'codex', phone = false) {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  const { user } = await auth.json();
  const root = join(process.cwd(), '.test-data', 'e2e');
  const nativeId = randomUUID();
  const tabId = 'knowledge-' + nativeId;
  const publisherId = 'publisher-' + nativeId;
  const path = join(root, tabId);
  const dbPath = join(root, 'agentmanager.db');
  mkdirSync(path);
  const created = await page.request.post('/api/projects', { data: { name: `知识卡片验收 ${client} ${nativeId.slice(0, 8)}`, path } });
  expect(created.ok()).toBeTruthy();
  const { project } = await created.json();
  const db = new Database(dbPath);
  try {
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,claude_session_id,created_by_user_id)
      VALUES(?,?,?,'running','session',?,?,?,?)`).run(tabId, project.id, '知识卡片验收', client, nativeId,
        client === 'claude' ? nativeId : null, user.id);
    const publisherNativeId = randomUUID();
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,claude_session_id,created_by_user_id)
      VALUES(?,?,?,'running','session','claude',?,?,?)`).run(publisherId, project.id, '原始发布任务',
        publisherNativeId, publisherNativeId, user.id);
  } finally { db.close(); }
  const credentialFor = (id: string) => execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import { initDb, closeDb } from './src/db/index.ts';
    import { agentDocsLaunch } from './src/services/agent-docs.ts';
    import { getSession } from './src/services/session-manager.ts';
    await initDb();
    const launch = agentDocsLaunch(getSession(process.argv[1]));
    if (!launch) throw Error('Isolated fixture cannot issue a agent credential');
    process.stdout.write(launch.environment.AGENT_MANAGER_COLLABORATION_SESSION + '\\n');
    closeDb();
  `, id], { cwd: join(process.cwd(), 'server'), env: { NODE_ENV: 'test', AGENTMANAGER_DB_PATH: dbPath,
    HOME: join(root, 'home'), PATH: process.env.PATH }, encoding: 'utf8' }).trim().split('\n').at(-1);
  const fixtureCredential = credentialFor(tabId);

  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true', app_theme: 'light' } } });
  await page.request.put('/api/user-state/app', { data: { value: {
    projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}`,
  } } });
  await page.request.put('/api/user-state/' + encodeURIComponent(`project:${project.id}`), { data: { value: {
    terminalInstances: [{ id: tabId, label: '知识卡片' }], terminalLabels: { [publisherId]: '发布 agent' },
    activeTerminalId: tabId, explorerInstances: [], hiddenSessionIds: [],
  } } });
  const conversationPath = `/api/sessions/${tabId}/conversation`;
  const inputTime = new Date(Date.now() - 60_000).toISOString();
  const input = { id: 'knowledge-input', role: 'user', text: '请将验证结果保存到共享知识。', timestamp: inputTime };
  const reply = { id: 'knowledge-reply', role: 'assistant', text: ['已完成验证。', ...Array.from({ length: 20 }, (_, i) => `验证步骤 ${i + 1} 已完成。`)].join('\n\n'),
    phase: 'final', timestamp: inputTime };
  let currentNativeId = nativeId;
  let conversationMessages = [input, reply];
  let historyGate: Promise<void> | undefined;
  let includeHistory = true;
  await page.route(url => url.pathname === conversationPath, async route => {
    await historyGate;
    const query = new URL(route.request().url()).searchParams;
    await route.fulfill({ json: {
      messages: includeHistory && !query.has('after') ? conversationMessages : [],
      statistics: [], has_more: false, reset: false, available: true, generation: currentNativeId,
      native_id: currentNativeId, session_active: true, session_status: 'running', runtime: { state: 'idle' }, interaction: null,
    } });
  });
  const changePath = `/api/knowledge/tabs/${tabId}/changes`;
  let detailRequests = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith(changePath + '/')) detailRequests++;
  });
  const write = async (kind: 'skill' | 'memory', item_id: string, title: string, content: string, base_revision = 0,
    keywords: string[] = [], credential = fixtureCredential, scope: 'project' | 'platform' | 'private-platform' = 'project') => {
    const response = await page.request.post('/api/agent-docs/mcp', {
      headers: { authorization: `Bearer ${credential}`, accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: kind, arguments: {
        action: base_revision > 0 ? 'update' : kind === 'skill' ? 'create' : 'add',
        scope, request_id: randomUUID(), item_id, title, content, base_revision,
        description: 'Browser fixture', reason: '已验证设置。', keywords,
      } },
      },
    });
    expect(response.ok()).toBeTruthy();
    expect((await response.json()).result).toMatchObject({ structuredContent: { item: { id: item_id, revision: base_revision + 1 } } });
  };
  if (phone) {
    const context = {version:1, turns:[{input:'上轮简要压缩内容'}], truncated:false, older_omitted:false, omitted_turns:0};
    const summary = { ...reply, id: 'compact', text: '上下文压缩内容', presentation: 'compaction_summary' };
    conversationMessages = [summary, { ...input, text: BRIEF_START + JSON.stringify(context) + BRIEF_END + input.text },
      { ...reply, text: '已保存手机项目列表约定和验收步骤。' }];
    await page.route(url => url.pathname === `/api/sessions/${tabId}/feedback`, route =>
      route.fulfill({ json: new URL(route.request().url()).searchParams.has('record_id')
        ? { content: '## 实际影响\n\n保留空项目，方便继续新建 agent。' }
        : { records: [{ id: 'sample', title: '删除最后一个 agent 后保留项目', created_at: inputTime, revision: 'one' }] } }));
    const open = async () => {
      await page.getByRole('button', { name: project.name, exact: true }).tap();
      await page.getByRole('list', { name: project.name + '的 agent' }).getByRole('button', { name: project.name + ' · 知识卡片', exact: true }).tap();
      await expect(page.getByText(input.text, { exact: true })).toBeVisible();
    };
    const sharedSize = (await (await page.request.get('/api/settings')).json()).settings.app_font_size;
    await page.goto('/');
    const tabs = page.getByRole('navigation', { name: '手机主导航' });
    await tabs.getByRole('button', { name: '我的' }).tap();
    await page.getByRole('button', { name: '字体与字号', exact: true }).tap();
    await page.getByRole('combobox', { name: '字体', exact: true }).selectOption('Noto Sans SC');
    await page.getByRole('group', { name: '正文字号' }).getByRole('button', { name: '22' }).tap();
    await page.getByRole('button', { name: '返回管理分类' }).tap();
    await tabs.getByRole('button', { name: 'Agent', exact: true }).tap();
    await open();
    const longMemory = [
      '空项目显示数量 0。',
      ...Array.from({ length: 24 }, (_, i) =>
        `检查第 ${i + 1} 个项目。确认项目名、数量和加号在同一行，展开后可以查看项目里的全部会话。`),
      '列表检查完成。',
    ].join('\n\n');
    await write('memory', 'phone-directory', '手机项目列表显示约定', longMemory);
    await write('skill', 'phone-check', '手机项目列表验收', '检查项目行对齐和左滑删除。');
    const feed = page.locator('.session-chat-scroll:visible');
    const entries = [
      ['已创建记忆 手机项目列表显示约定', '空项目显示数量 0。'],
      ['已创建 Skill 手机项目列表验收', '检查项目行对齐和左滑删除。'],
      ['反馈 删除最后一个 agent 后保留项目', '保留空项目，方便继续新建 agent。'],
    ];
    for (const width of [320, 390]) {
      if (width === 390) {
        await page.setViewportSize({ width, height: 844 });
        await page.reload();
        await open();
      }
      const answer = feed.getByText('已保存手机项目列表约定和验收步骤。', { exact: true });
      await expect(answer).toBeVisible();
      await expect(answer).toHaveCSS('font-size', '22px');
      await expect(answer).toHaveCSS('font-family', /^"Inter Variable", "Noto Sans SC Variable", sans-serif$/);
      await expect(page.getByRole('textbox', { name: '发送给当前 Agent 的消息' })).toHaveCSS('font-weight', '400');
      await expect(feed.getByText(input.text, { exact: true })).toHaveCSS('font-size', '22px');
      await expect(page.getByRole('textbox', { name: '发送给当前 Agent 的消息' })).toHaveCSS('font-size', '22px');
      let previousBottom = await answer.evaluate(el => el.getBoundingClientRect().bottom);
      for (const [name] of entries) {
        const button = feed.getByRole('button', { name, exact: true });
        await expect(button).toBeInViewport({ ratio: 1, timeout: 6000 });
        const box = (await button.boundingBox())!;
        expect.soft(box.height).toBe(36);
        expect.soft(box.y - previousBottom).toBeGreaterThanOrEqual(0);
        expect.soft(box.y - previousBottom).toBeLessThanOrEqual(2);
        expect.soft(await button.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
        previousBottom = box.y + box.height;
      }
      await expect(feed.getByText(/上轮简要压缩内容|上下文压缩内容/)).toHaveCount(0);
      await expect(feed.locator('.session-chat-boundary:visible, .conversation-brief-context:visible')).toHaveCount(0);
      expect(await feed.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({ path: test.info().outputPath('phone-cards-' + width + '.png') });
    }
    expect(detailRequests).toBe(0);
    const device = await page.context().newCDPSession(page);
    const insets = { top: 59, bottom: 34 };
    await device.send('Emulation.setSafeAreaInsetsOverride', { insets });
    for (const [name, body] of entries) {
      const card = feed.getByRole('button', { name, exact: true });
      const y = (await card.boundingBox())!.y;
      await card.tap();
      const dialog = page.getByRole('dialog');
      const text = dialog.getByText(body, { exact: true });
      await expect(text).toBeVisible();
      const bounds = (await dialog.boundingBox())!;
      if (name.includes('记忆')) {
        expect(await text.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThan(16);
        await page.screenshot({ path: test.info().outputPath('phone-memory.png') });
        const title = dialog.getByRole('heading', { name: '手机项目列表显示约定' });
        const top = (await title.boundingBox())!.y;
        const last = dialog.getByText('列表检查完成。', { exact: true });
        await expect(last).not.toBeInViewport();
        await last.scrollIntoViewIfNeeded();
        await expect(last).toBeInViewport({ ratio: 1 });
        expect((await title.boundingBox())!.y).toBeCloseTo(top, 0);
        await expect(dialog.getByRole('button', { name: '关闭手机项目列表显示约定' })).toBeInViewport();
      }
      expect(bounds.y).toBeGreaterThanOrEqual(insets.top + 12);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(page.viewportSize()!.height - insets.bottom - 12);
      if (name.includes('Skill')) {
        await dialog.getByRole('button', { name: '查看源码' }).tap();
        await dialog.getByRole('button', { name: '返回预览' }).tap();
        await expect(text).toBeVisible();
      }
      await (name.includes('记忆') ? dialog.getByText('列表检查完成。') : text).tap();
      await expect(dialog).toBeHidden({ timeout: 2000 });
      expect((await card.boundingBox())!.y).toBeCloseTo(y, 0);
    }
    await page.screenshot({ path: test.info().outputPath('phone-cards-before.png') });
    const finger = touchScreen(page);
    const buttons = entries.map(([name]) => feed.getByRole('button', { name, exact: true }));
    const swipe = async (card: Locator, distance: number, cancel = false) => {
      const { x, y, width, height } = (await card.boundingBox())!;
      const start = x + width * .8;
      await finger.start([start, y + height / 2]);
      await finger.move([start - distance / 2, y + height / 2]);
      await finger.move([start - distance, y + height / 2]);
      if (cancel) await finger.cancel();
      else await finger.end();
    };
    try {
      const box = (await buttons[0].boundingBox())!;
      const y = box.y + box.height / 2;
      await finger.start([255, y]);
      await finger.move([150, y]);
      await finger.move([250, y]);
      await finger.end();
      await expect(buttons[0]).toBeVisible();
      await finger.start([255, y]);
      await finger.move([240, y - 70]);
      await finger.move([170, y - 110]);
      await finger.end();
      await expect(buttons[0]).toBeVisible();
      await swipe(buttons[0], 30);
      await swipe(buttons[1], 130, true);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(buttons[0]).toBeVisible();
      await expect(buttons[1]).toBeVisible();
      const feedbackY = (await buttons[2].boundingBox())!.y;
      await swipe(buttons[1], 130);
      await expect(buttons[1]).toHaveCount(0);
      expect((await buttons[2].boundingBox())!.y).toBeCloseTo(feedbackY - 36, 0);
      await expect(buttons[0]).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath('phone-skill-hidden.png') });
      await swipe(buttons[0], 100);
      // Wait for the feedback row to move before sampling its next touch coordinates.
      await expect(buttons[0]).toHaveCount(0);
      expect((await buttons[2].boundingBox())!.y).toBeCloseTo(feedbackY - 72, 0);
      await swipe(buttons[2], 100);
      await expect(buttons[2]).toHaveCount(0);
      await expect(feed.getByRole('region', { name: /知识更新|改进反馈/ })).toHaveCount(0);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath('phone-cards-hidden.png') });
    } finally {
      await finger.detach();
    }
    await page.reload();
    await open();
    await write('memory', 'phone-directory', '手机项目列表显示约定', '保留新版本提醒。', 1);
    await expect(feed.getByRole('button', { name: '已更新记忆 手机项目列表显示约定' })).toBeVisible();
    for (const button of buttons) await expect(button).toHaveCount(0);
    await device.detach();
    // The same account and browser should immediately revert to the desktop preference.
    expect((await (await page.request.get('/api/settings')).json()).settings.app_font_size).toBe(sharedSize);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(tabs).toBeHidden();
    for (const button of buttons) await expect(button).toBeVisible();
    await expect(page.locator('html')).toHaveCSS('font-size', '16px');
    await expect(feed.getByText('已保存手机项目列表约定和验收步骤。', { exact: true })).toHaveCSS('font-size', '17px');
    return;
  }
  const queried = page.waitForResponse(response => new URL(response.url()).pathname === changePath);
  await page.goto('/');
  expect(await (await queried).json()).toEqual({ changes: [] });
  const cards = page.getByRole('region', { name: '知识更新' });
  await expect(cards).toHaveCount(0);
  const chat = page.getByRole('region', { name: '会话对话', exact: true });
  const scroll = chat.locator('.session-chat-scroll');
  await expect.poll(() => scroll.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(100);
  const lastLine = chat.getByText('验证步骤 20 已完成。', { exact: true });
  await expect(lastLine).toBeInViewport({ ratio: 1 });
  const editor = chat.getByRole('textbox', { name: '发送给当前 Agent 的消息' });
  const expandDraft = async () => {
    const height = await scroll.evaluate(element => element.clientHeight);
    await editor.fill('多行草稿\n'.repeat(6));
    await expect.poll(() => scroll.evaluate(element => element.clientHeight)).toBeLessThan(height - 80);
  };
  await expandDraft();
  await expect(lastLine).toBeInViewport({ ratio: 1 });
  await editor.fill('');
  await expect(lastLine).toBeInViewport({ ratio: 1 });
  await scroll.evaluate(element => { element.scrollTop = element.scrollHeight - element.clientHeight - 60; });
  await expect.poll(() => scroll.evaluate(element => {
    const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
    return remaining > 0 && remaining < 80;
  })).toBe(true);
  const inputMessage = chat.getByText(input.text, { exact: true });
  await expect(inputMessage).toBeVisible();
  if (client === 'codex') {
    // The live event can arrive while the list endpoint is briefly unavailable.
    let interrupted = false;
    await page.route(`**${changePath}`, async route => {
      if (interrupted) return route.continue();
      const actual = await route.fetch();
      if (!interrupted && (await actual.json()).changes.some((change: { id: string }) => change.id === 'focus-workflow')) {
        interrupted = true;
        await route.fulfill({ status: 503, json: { error: 'Temporary unavailability' } });
      } else await route.fulfill({ response: actual });
    });
  }

  await write('skill', 'focus-workflow', '焦点回归流程', '使用键盘逐个验证操作控件。');
  const revision = await (await page.request.get(`${changePath}/project/skill/focus-workflow/1`)).json();
  const references = join(dirname(revision.body_path), 'references');
  mkdirSync(references);
  writeFileSync(join(references, 'workflow.md'), [
    '# 焦点流程', ...Array.from({ length: 15 }, (_, i) => '检查步骤 ' + (i + 1) + '\n\n```sh\necho focus\n```'),
    '完成焦点检查。',
  ].join('\n\n'));
  const filesPath = `${changePath}/project/skill/focus-workflow/1/files`;
  expect((await page.request.get(filesPath, { params: { file: '../index.json' } })).status()).toBe(404);
  const createdSkill = cards.getByRole('button', { name: '已创建 Skill 焦点回归流程', exact: true });
  await expect(createdSkill).toBeInViewport({ ratio: 1 });
  await scroll.evaluate(element => { element.scrollTop = 0; });
  await expect(inputMessage).toBeInViewport();
  await expandDraft();
  await expect(inputMessage).toBeInViewport();
  await editor.fill('');
  const initialBody = ['记录原约定 390 px。', '保留操作列。', '旧视口。', '保留焦点检查。'].join('\n');
  mkdirSync(join(path, 'docs'));
  writeFileSync(join(path, 'docs', 'development-workflow.md'),
    '# 开发流程\n\n' + Array.from({ length: 60 }, (_, i) => `校验步骤 ${i + 1}。\n\n`).join('') + '## 内置提示词与 Skill\n\n确认项目文件链接。\n');
  const currentBodyLines = ['更新窄屏集合 360 px 和 390 px。', '保留操作列。', '保留焦点检查。', '增加横向滚动检查。'];
  const currentBody = [...currentBodyLines, '参见 [开发流程](docs/development-workflow.md#内置提示词与-skill)。'].join('\n');
  const renderedBody = [...currentBodyLines, '参见 开发流程。'].join('\n');
  await write('memory', 'viewport', '项目视口约定', initialBody);
  await expect(cards.getByRole('button', { name: '已创建记忆 项目视口约定', exact: true })).toBeVisible();
  await expect(inputMessage).toBeInViewport();
  await write('memory', 'viewport', '项目视口约定', currentBody, 1, ['旧关键词', '视口']);
  const updated = cards.getByRole('button', { name: '已更新记忆 项目视口约定', exact: true }).last();
  await expect(updated).toBeVisible();
  expect(detailRequests).toBe(0);
  await updated.click();
  const detail = page.getByRole('dialog', { name: '项目视口约定' });
  const body = detail.getByRole('region', { name: '正文', exact: true });
  const preview = body.locator('.markdown-preview');
  const closeMemory = detail.getByRole('button', { name: '关闭项目视口约定' });
  await expect(detail.getByRole('heading', { name: '项目视口约定', exact: true })).toBeVisible();
  await expect(preview).toHaveText(renderedBody);
  await expect(detail.getByLabel('文件路径')).toHaveCount(0);
  await expect(detail.getByLabel('变更颜色')).toHaveCount(0);
  await expect(detail.getByText('关键词', { exact: false })).toHaveCount(0);
  await expect(detail.getByRole('button')).toHaveCount(1);
  expect(detailRequests).toBe(1);
  const originalUrl = page.url();
  const workflowLink = detail.getByRole('link', { name: '开发流程' });
  await workflowLink.click();
  await expect(page).toHaveURL(originalUrl);
  const workflow = page.getByRole('dialog', { name: /文件预览.*development-workflow\.md/ });
  await expect(workflow.getByRole('heading', { name: '内置提示词与 Skill' })).toBeInViewport();
  await expect(workflow.getByText('确认项目文件链接。')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(workflow).toBeHidden();
  await expect(workflowLink).toBeFocused();
  await closeMemory.click();

  await write('memory', 'viewport', '项目视口约定', currentBody, 2, ['视口', '怎么推送']);
  const updates = cards.getByRole('button', { name: '已更新记忆 项目视口约定', exact: true });
  await expect(updates).toHaveCount(2);
  await updates.first().click();
  await expect(detail.getByText('这次保存的正文已被后续更新覆盖。')).toBeVisible();
  await expect(body).toHaveCount(0);
  await closeMemory.click();
  const metadataOnly = updated;
  await metadataOnly.click();
  await expect(preview).toHaveText(renderedBody);
  await expect(detail.getByText('怎么推送', { exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await detail.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(detail).toBeHidden();
  await expect(metadataOnly).toBeFocused();
  await createdSkill.click();
  const skillDetail = page.getByRole('dialog', { name: '焦点回归流程' });
  await expect(skillDetail.locator('header').getByLabel('文件路径')).toHaveText(/\/skills\/focus-workflow\/SKILL\.md$/);
  const fileContent = skillDetail.getByRole('region', { name: '文件内容', exact: true }).locator('pre');
  await expect(skillDetail.getByText('使用键盘逐个验证操作控件。', { exact: true })).toBeVisible();
  const header = skillDetail.locator('header');
  const toggle = header.getByRole('button', { name: '查看源码' });
  const checkSkillHeader = async () => {
    const title = await header.getByRole('heading', { name: '焦点回归流程' }).boundingBox();
    const button = await toggle.boundingBox();
    const close = await header.getByRole('button', { name: '关闭焦点回归流程' }).boundingBox();
    expect(Math.abs(title!.y + title!.height / 2 - button!.y - button!.height / 2)).toBeLessThan(2);
    expect(button!.x).toBeGreaterThanOrEqual(title!.x + title!.width);
    const gap = close!.x - button!.x - button!.width;
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(20);
    expect(await header.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
  };
  await expect(skillDetail.getByLabel('变更颜色')).toHaveCount(0);
  await expect(skillDetail.getByText(/^(新增|删除|修改)$/)).toHaveCount(0);
  await checkSkillHeader();
  await toggle.click();
  await expect(header.getByRole('button', { name: '返回预览' })).toBeVisible();
  await expect(fileContent)
    .toHaveJSProperty('textContent', '---\nname: focus-workflow\ndescription: "Browser fixture"\n---\n\n使用键盘逐个验证操作控件。\n');
  const files = skillDetail.getByRole('navigation', { name: '焦点回归流程 文件目录' });
  await expect(files.getByRole('button', { name: 'SKILL.md', exact: true })).toHaveAttribute('aria-current', 'page');
  await files.getByRole('button', { name: 'workflow.md', exact: true }).click();
  await expect(skillDetail.locator('header').getByLabel('文件路径')).toHaveText(/\/references\/workflow\.md$/);
  await expect(skillDetail.getByRole('heading', { name: '焦点流程', exact: true })).toBeVisible();
  await checkSkillScrolling(skillDetail, '完成焦点检查。');
  await skillDetail.getByRole('button', { name: '关闭焦点回归流程' }).click();
  await write('skill', 'focus-workflow', '焦点回归流程', '使用键盘逐个验证操作控件。\n\n检查恢复。', 1);
  await cards.getByRole('button', { name: '已更新 Skill 焦点回归流程', exact: true }).click();
  await expect(skillDetail.getByLabel('文件路径')).toHaveText(/\/skills\/focus-workflow\/SKILL\.md$/);
  await expect(toggle).toBeVisible();
  await expect(skillDetail.getByLabel('变更颜色')).toHaveCount(0);
  await page.setViewportSize({ width: 1440, height: 900 });
  await checkSkillHeader();
  expect((await skillDetail.boundingBox())!.width).toBeGreaterThan(1200);
  await toggle.click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(fileContent.locator('[data-change=added]')).toContainText(['检查恢复。']);
  await expect(files.getByRole('button', { name: 'workflow.md' })).toBeVisible();
  let releaseHistory!: () => void;
  historyGate = new Promise(resolve => { releaseHistory = resolve; });
  const changesOnReload = page.waitForResponse(response => new URL(response.url()).pathname === changePath && response.ok());
  try {
    await page.reload();
    await (await changesOnReload).finished();
    await expect(chat.locator('.session-chat-loading')).toBeVisible();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(null)))));
    await expect(cards).toHaveCount(0);
  } finally {
    releaseHistory();
    historyGate = undefined;
  }
  await expect(inputMessage).toBeVisible();
  await expect(metadataOnly).toBeVisible();
  await expect(createdSkill).toHaveCount(1);
  const layout = await cards.evaluate(node => {
    const feed = node.closest('.session-chat-feed')!;
    const lastReply = feed.querySelector('[data-chat-message-id="knowledge-reply"]')!;
    return { cardLeft: node.getBoundingClientRect().left, feedLeft: feed.getBoundingClientRect().left,
      cardTop: node.getBoundingClientRect().top, replyBottom: lastReply.getBoundingClientRect().bottom };
  });
  expect(layout.cardLeft).toBeCloseTo(layout.feedLeft, 0);
  expect(layout.cardTop).toBeGreaterThanOrEqual(layout.replyBottom);

  includeHistory = false;
  const orphanedChanges = page.waitForResponse(response => new URL(response.url()).pathname === changePath && response.ok());
  await page.reload();
  await (await orphanedChanges).finished();
  await expect(chat.locator('.session-chat-empty')).toContainText('还没有对话记录。');
  await expect(cards).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 720 });

  includeHistory = true;
  await page.route(url => url.pathname === `/api/sessions/${tabId}/controls`, async route => {
    const response = await route.fetch();
    const controls = await response.json();
    await route.fulfill({ response, json: { ...controls, supports_fresh_model: false,
      can_edit_features: { ...controls.can_edit_features, newConversation: true },
    } });
  });
  await page.reload();
  await expect(createdSkill).toBeVisible();
  const freshInput = { id: 'fresh-input', role: 'user', text: '验证新会话只显示自己的知识更新。', timestamp: '' };
  await page.route(`**/api/sessions/${tabId}/new-conversation`, async route => {
    currentNativeId = randomUUID();
    conversationMessages = [{ ...freshInput, timestamp: new Date().toISOString() }];
    const database = new Database(dbPath);
    try {
      database.prepare(`UPDATE sessions SET native_session_id=?,claude_session_id=?,created_at=strftime('%Y-%m-%d %H:%M:%f','now')
        WHERE id=?`).run(currentNativeId, client === 'claude' ? currentNativeId : null, tabId);
      const session = database.prepare('SELECT * FROM sessions WHERE id=?').get(tabId);
      await route.fulfill({ json: { ok: true, session } });
    } finally { database.close(); }
  });
  await page.getByRole('button', { name: '新开', exact: true }).click();
  await expect(chat.getByText(freshInput.text, { exact: true })).toBeVisible();
  await expect(cards).toHaveCount(0);
  expect((await (await page.request.get(changePath)).json()).changes).toEqual([]);
  await write('memory', 'fresh-viewport', '新会话视口约定', currentBody);
  const freshCard = cards.getByRole('button', { name: '已创建记忆 新会话视口约定', exact: true });
  await expect(freshCard).toBeVisible();
  await page.reload();
  await expect(freshCard).toBeVisible();
  await expect(cards.getByRole('button')).toHaveCount(1);

  const publisherCredential = credentialFor(publisherId);
  const incoming = [
    { kind: client === 'claude' ? 'memory' : 'skill', scope: 'project', id: 'incoming-check', title: '跨 agent 检查' },
    { kind: 'memory', scope: client === 'claude' ? 'platform' : 'private-platform', id: `broadcast-${nativeId}`, title: '平台记忆更新' },
  ] as const;
  for (const { kind, scope, id, title } of incoming) {
    await write(kind, id, title, '初版正文。', 0, [], publisherCredential, scope);
    await write(kind, id, title, '更新后的正文可供接收方读取。', 1, [], publisherCredential, scope);
    const item = await page.request.get(`/api/agent-docs/knowledge/${scope}/${kind}/${id}`, {
      headers: { authorization: `Bearer ${fixtureCredential}` },
    });
    expect(item.ok()).toBeTruthy();
    expect(await item.json()).toMatchObject({
      item: { id, revision: 2 }, content: expect.stringContaining('更新后的正文可供接收方读取。'),
    });
  }
  await expect(cards.getByRole('button')).toHaveCount(1);
  await page.reload();
  await expect(freshCard).toBeVisible();
  await expect(cards.getByRole('button')).toHaveCount(1);

  await page.getByTitle('Skills', { exact: true }).click();
  const skillRow = page.getByRole('table', { name: 'Skills', exact: true }).getByRole('row', { name: /项目共享 Skills.*焦点回归流程/ })
    .filter({ hasText: project.name });
  await expect(skillRow.locator('time')).toBeVisible();
  await skillRow.getByRole('button', { name: '查看 焦点回归流程' }).click();
  const packageDetail = page.getByRole('dialog', { name: '焦点回归流程' });
  await expect(packageDetail.locator('header').getByRole('button', { name: '查看源码' })).toBeVisible();
  await packageDetail.getByRole('button', { name: 'workflow.md' }).click();
  await expect(packageDetail.getByLabel('文件路径')).toHaveText(/\/references\/workflow\.md$/);
  await expect(packageDetail.getByRole('heading', { name: '焦点流程', exact: true })).toBeVisible();
  await checkSkillScrolling(packageDetail, '完成焦点检查。');
  await packageDetail.screenshot({ path: test.info().outputPath('skill-long-document.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await packageDetail.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await packageDetail.getByRole('button', { name: '关闭焦点回归流程' }).click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByRole('button', { name: '共享知识', exact: true }).click();
  const knowledge = page.getByRole('region', { name: '共享知识' });
  await knowledge.getByRole('button', { name: 'Skills', exact: true }).click();
  const knowledgeSkill = knowledge.getByRole('row', { name: /焦点回归流程/ }).filter({ hasText: project.name });
  await knowledgeSkill.getByRole('button', { name: '详情', exact: true }).click();
  await expect(packageDetail.locator('header').getByRole('button', { name: '查看源码' })).toBeVisible();
  await packageDetail.getByRole('button', { name: 'workflow.md' }).click();
  await expect(packageDetail.getByRole('heading', { name: '焦点流程', exact: true })).toBeVisible();
  await checkSkillScrolling(packageDetail, '完成焦点检查。');
  await packageDetail.getByRole('button', { name: '关闭焦点回归流程' }).click();
  await knowledge.getByRole('button', { name: '返回 Skills' }).click();
  await skillRow.getByRole('button', { name: '删除 焦点回归流程' }).click();
  await page.getByRole('dialog', { name: '删除共享知识' }).getByRole('button', { name: '删除', exact: true }).click();
  await expect(skillRow).toHaveCount(0);
}

test('梦境 saves daily time, isolates scopes and undoes consolidation on narrow screens', async ({page},testInfo)=>{
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  });
  expect(auth.ok()).toBeTruthy();
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.route('**/api/skills/marketplace/search?**', route=>route.fulfill({json:{query:'',skills:[],providers:[]}}));
  const path=join(process.cwd(),'.test-data','e2e','Dream project');
  mkdirSync(path,{recursive:true});
  const {project}=await (await page.request.post('/api/projects',{data:{name:'Dream project',path}})).json();
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'project-'+project.id}}});
  const empty=join(process.cwd(),'.test-data','e2e','Dream empty');
  mkdirSync(empty,{recursive:true});
  await page.request.post('/api/projects',{data:{name:'Dream empty',path:empty}});
  for (const id of ['a','b','manual']) {
    const saved=await page.request.post('/api/knowledge/revisions?scope=project&project_id='+project.id,{data:{
      request_id:'dream-'+id,item_id:id,kind:'memory',base_revision:0,operation:'write',reason:'测试',
      title:id==='manual'?'手册导出验收要打开实际下载文件':'代码检查',
      description:'修改界面时',content:id==='manual'?'先执行导出，再打开文件，最后核对结果。':'回执不明时先核实，避免重复提交。\n\n```mermaid\nflowchart TD\n A{"收到回执？"} -->|是| B["按结果处理"]\n A -->|否| C["核实是否受理"]\n```',keywords:[],
    }});
    expect(saved.ok()).toBeTruthy();
  }
  const panel=page.getByRole('region',{name:'共享知识'});
  const open=async()=>{
    await page.goto('/');
    await page.getByTitle('Skills',{exact:true}).click();
    await page.getByRole('button',{name:'共享知识',exact:true}).click();
    await panel.getByRole('button',{name:'梦境',exact:true}).click();
    await expect(panel.getByLabel('梦境项目')).toHaveCount(0);
    const table=panel.getByRole('table',{name:'项目梦境'});
    await expect(table.getByRole('row').filter({hasText:'Dream empty'})).toContainText('暂无可整理记忆');
    const row=table.getByRole('row').filter({hasText:'Dream project'});
    await expect(row).toContainText('待首次检查');
    await panel.screenshot({path:testInfo.outputPath('dream-table.png')});
    await row.getByRole('button',{name:'Dream project'}).click();
  };
  // Reproduce the upgrade state: unchanged last check, all 98 due for the first AI pass.
  const fixture = {
    version:3,settings:{enabled:true,time:'03:00',mode:'smart',ai:true,onChanges:false},
    availableModels:[{agentId:'test',modelId:'fixture-background-model'}],
    timezone:'Asia/Taipei',next:'2026-12-27T19:00:00Z',checked:'2026-12-26T19:00:00Z',
    inventory:{memories:98,skills:1,pending:98,changedSkills:0},
    related:[['首次启用元数据','大快照传输'],['节点地址登记','节点变更验收']].map(pair=>pair.map(title=>({title,id:title,description:''}))),
    runs:[25,24,23].map(n=>({id:String(n),at:'2026-12-'+n+'T19:00:00Z',trigger:'daily',mode:'smart',count:98,skipped:98,proposals:[]})),
  };
  const detailUrl=(url:URL)=>url.pathname==='/api/knowledge/dreams' && !url.searchParams.has('view');
  await page.route(detailUrl,route=>route.fulfill({json:fixture}));
  await page.setViewportSize({width:1600,height:850});
  await open();
  await expect(panel.getByRole('button',{name:'立即整理'})).toBeVisible();
  await expect(panel.getByRole('heading',{name:'98 条记忆待整理'})).toBeVisible({timeout:3000});
  await expect(panel.getByText(/AI 会通读待查记忆/)).toBeVisible();
  await expect(panel.getByText('12 月 28 日 03:00 自动整理')).toBeVisible();
  await expect(panel.getByText(/无需手动操作/)).toBeVisible();
  await expect(panel.getByText(/新增或更新 98|旧记录仅保存|上次检查没有新增/)).toHaveCount(0);
  await expect(panel.getByLabel('每日整理时间')).toHaveCount(0);
  const settings=panel.getByRole('button',{name:'整理设置'});
  const dialog=page.getByRole('dialog',{name:'整理设置'});
  const clock=dialog.getByLabel('每日整理时间');
  for (const width of [1600,390]) {
    await page.setViewportSize({width,height:850});
    await expect(settings).toBeInViewport();
    await expect(panel.getByRole('button',{name:'立即整理'})).toBeInViewport();
    expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await panel.screenshot({path:testInfo.outputPath('dream-overview-'+width+'.png')});
  }
  await panel.getByText('上次检查时没有新内容').click();
  await expect(panel.getByText('12-26 03:00',{exact:true})).toBeVisible();
  await panel.getByRole('button',{name:/相近记忆/}).click();
  await expect(panel.getByText(/首次启用元数据/)).toBeVisible();
  await panel.getByRole('button',{name:'整理记录'}).click();
  await settings.click();
  await clock.fill('07:23');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await settings.click();
  await expect(clock).toHaveValue('03:00');
  const chooser=dialog.getByLabel('整理模型');
  await chooser.selectOption({label:'test · fixture-background-model'});
  expect(await dialog.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await dialog.screenshot({path:testInfo.outputPath('dream-settings.png')});
  await dialog.getByLabel('仅预览，不修改记忆和 Skill').check();
  await expect(dialog.getByLabel('每天自动预览')).toBeChecked();
  await dialog.getByLabel('每天自动预览').uncheck();
  await expect(clock).toBeDisabled();
  await dialog.getByRole('button',{name:'取消'}).click();
  await page.setViewportSize({width:1600,height:850});
  const sample=[
    ['消息投递失败时保留草稿','精简排查过程，保留可重试条件。'],
    ['跨设备配对的权限边界','合并两条描述相同授权范围的记忆。'],
    ['项目用量按任务发起人归属','统计范围暂有分歧，保留两份原文。'],
    ['连接恢复时核对任务回执','保留断线重连时的核验顺序。'],
    ['图表时间统一使用北京时间','移除已完成的验证步骤。'],
    ['临时预览验收记录','只含一次性验收结果，已归档。'],
  ].map(([title,reason],i)=>{
    const doc={id:'sample'+i,kind:'memory',title,description:'测试',content:'测试正文',revision:1,keywords:[]};
    return {action:['simplify','merge','review','simplify','simplify','archive'][i],reason,
      before:i===1?[doc,{...doc,id:'second'}]:[doc],after:i===2||i===5?[]:[doc],status:i===2?'retained':'applied'};
  });
  await page.unroute(detailUrl);
  await page.route(detailUrl,route=>route.fulfill({json:{...fixture,inventory:{...fixture.inventory,memories:96,pending:0},
    runs:[{...fixture.runs[0],id:'sample',at:fixture.checked,reviewed:98,proposals:sample,model:'测试模型',calls:1},...fixture.runs]}}));
  await open();
  const sampleTable=panel.getByRole('table',{name:'梦境调整记录'});
  await expect(sampleTable.getByRole('row')).toHaveCount(7);
  for (const width of [1600,390]) {
    await page.setViewportSize({width,height:850});
    expect(await sampleTable.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await panel.getByRole("heading",{name:"记忆已检查"}).click();
    await panel.screenshot({path:testInfo.outputPath('dream-records-'+width+'.png')});
    await sampleTable.getByRole('button',{name:/消息投递失败/}).click();
    await expect(page.getByRole('dialog',{name:'消息投递失败时保留草稿'})).toBeVisible();
    await page.keyboard.press('Escape');
  }
  await page.unroute(detailUrl);
  await page.setViewportSize({width:1600,height:850});
  await open();
  await expect(panel.getByText(/暂无整理记录/)).toBeVisible();
  await settings.click();
  await expect(clock).toHaveValue('03:00');
  await expect(dialog.getByLabel('整理方式')).toHaveValue('ai');
  await dialog.getByLabel('整理方式').selectOption('smart');
  await clock.fill('04:37');
  await dialog.getByRole('button',{name:'保存设置'}).click();
  await expect(dialog).toBeHidden();
  await open();
  await settings.click();
  await expect(clock).toHaveValue('04:37');
  await page.keyboard.press('Escape');
  await panel.getByLabel('知识可见性').selectOption('private');
  await panel.getByRole('button',{name:'Dream project'}).click();
  await expect(panel.getByText(/新增记忆后/)).toBeVisible();
  await expect(panel.getByRole('button',{name:'立即整理'})).toBeDisabled();
  await settings.click();
  await expect(clock).toHaveValue('03:00');
  await page.keyboard.press('Escape');
  await panel.getByLabel('知识可见性').selectOption('shared');
  await panel.getByRole('button',{name:'Dream project'}).click();
  await settings.click();
  await expect(clock).toHaveValue('04:37');
  await expect(dialog.getByLabel('整理方式')).toHaveValue('smart');
  await page.keyboard.press('Escape');
  await panel.getByRole('button',{name:'立即整理'}).click();
  await expect(panel.getByText('已应用',{exact:true})).toBeVisible();
  await expect(panel.getByText(/记忆 3 → 2/)).toBeVisible();
  await expect(panel.getByRole('button',{name:'重新整理'})).toBeVisible();
  const records=panel.getByRole('table',{name:'梦境调整记录'});
  await expect(records.getByRole('row')).toHaveCount(2);
  await records.getByRole('button',{name:'详情'}).click();
  const detail=page.getByRole('dialog',{name:'代码检查'});
  await expect(detail.getByText('整理前',{exact:true})).toBeVisible();
  const images=detail.locator('.mermaid-diagram-image');
  await expect(images).toHaveCount(3);
  await expect(images.last()).toBeVisible();
  await expect(detail.locator('.markdown-preview').last()).toContainText('避免重复提交');
  await page.keyboard.press('Escape');
  await expect(detail).toBeHidden();
  for (const width of [1440,390]){
    await page.setViewportSize({width,height:850});
    await expect(panel.getByRole('button',{name:'撤销本次整理'})).toBeInViewport();
    expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await panel.screenshot({path:testInfo.outputPath('dream-'+width+'.png')});
  }
  await panel.getByRole('button',{name:'撤销本次整理'}).click();
  await page.getByRole('button',{name:'确认撤销'}).click();
  await expect(panel.getByText('已撤销',{exact:true}).first()).toBeVisible();
  await panel.getByRole('button',{name:'返回总表'}).click();
  const table=panel.getByRole('table',{name:'项目梦境'});
  await expect(table.getByRole('row').filter({hasText:'Dream project'})).toContainText('已撤销');
  expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await panel.getByRole('button',{name:'记忆',exact:true}).click();
  await expect(panel.getByText('代码检查',{exact:true})).toHaveCount(2);
  await panel.getByRole('row').filter({hasText:'代码检查'}).first().getByRole('button',{name:'详情'}).click();
  await expect(page.getByRole('dialog',{name:'代码检查'}).locator('.mermaid-diagram-image')).toBeVisible();
});

test('ui-design offline table preserves readings, aligns amounts and confines overflow when changing density',async({page},testInfo)=>{
  const example=join(process.cwd(),'server/src/data/agent-skills/ui-design/assets/density.html');
  await page.emulateMedia({colorScheme:'light'});
  await page.context().setOffline(true);
  await page.setViewportSize({width:1040,height:540});
  await page.goto(pathToFileURL(example).href);
  const table=page.getByRole('table',{name:'今日用量'});
  await expect(table).toContainText('94.7%');
  await expect(table).toContainText('14.5%');
  await expect(table.getByRole('row',{name:/导出报告/})).toContainText('—');
  await expect(table.getByRole('row',{name:/新会话/})).toContainText('0.0%');
  const initial=await table.innerText();
  const box=async()=>table.evaluate(node=>node.getBoundingClientRect().height);
  const compact=await box();
  await page.screenshot({path:testInfo.outputPath('compact.png'),fullPage:true});
  await page.getByRole('button',{name:'常规'}).press('Enter');
  expect(await box()).toBeGreaterThan(compact);
  await page.screenshot({path:testInfo.outputPath('regular.png'),fullPage:true});
  await page.getByRole('button',{name:'紧凑'}).press('Space');
  await page.getByRole('button',{name:'深色模式'}).click();
  expect(await box()).toBe(compact);
  expect(await table.innerText()).toBe(initial);
  const edges=await table.locator('tbody .amount').evaluateAll(values=>values.map(value=>{
    const range=document.createRange();
    range.selectNodeContents(value);
    return range.getBoundingClientRect().right;
  }));
  expect(edges).toHaveLength(6);
  expect(Math.max(...edges)-Math.min(...edges)).toBeLessThanOrEqual(1);
  await page.screenshot({path:testInfo.outputPath('dark.png'),fullPage:true});
  await page.setViewportSize({width:320,height:640});
  const region=page.getByRole('region',{name:/会话用量明细/});
  expect(await region.evaluate(el=>el.scrollWidth>el.clientWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('narrow.png'),fullPage:true});
  const label=table.getByRole('rowheader',{name:'项目用量核对'});
  const start=await label.evaluate(el=>el.getBoundingClientRect().left);
  await region.evaluate(el=>el.scrollLeft=el.scrollWidth);
  await expect(table.getByRole('cell',{name:'18.40'})).toBeInViewport({ratio:1});
  expect(await label.evaluate(el=>el.getBoundingClientRect().left)).toBeCloseTo(start,0);
  const context=table.getByRole('cell',{name:/244,743/});
  const left=await context.evaluate(el=>el.getBoundingClientRect().left);
  expect(left).toBeGreaterThanOrEqual(await label.evaluate(el=>el.getBoundingClientRect().right-1));
  await page.screenshot({path:testInfo.outputPath('narrow-fee.png'),fullPage:true});
  await region.evaluate(el=>el.scrollLeft=0);
  await page.locator('html').evaluate(el=>el.style.fontSize='200%');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  await region.press('ArrowRight');
  await expect.poll(()=>region.evaluate(el=>el.scrollLeft)).toBeGreaterThan(0);
});

for (const asset of ['activity', 'density']) {
  test('ui-design offline ' + asset + ' keeps enlarged numbers legible at phone widths', async ({page}) => {
    await page.context().setOffline(true);
    await page.goto(pathToFileURL(join(process.cwd(), 'server/src/data/agent-skills/ui-design/assets', asset + '.html')).href);
    await page.locator('html').evaluate(el => { el.style.fontSize = '200%'; });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme});
      if (asset === 'density' && colorScheme === 'dark') await page.locator('#theme').click();
      for (const width of [320, 360, 390, 576, 577]) {
        await page.setViewportSize({width, height: 750});
        for (const index of [0, 1]) {
          const context = [asset, colorScheme, width, index].join(' ');
          if (asset === 'activity') {
            await page.locator('input[name="week"]').nth(index).check();
            const values = page.locator('.plot .value');
            await expect(values).toHaveCount(7);
            const numbers = (await values.allTextContents()).map(Number);
            await expect(page.locator('#total')).toHaveText(String(numbers.reduce((a, b) => a + b)));
            const metrics = await values.evaluateAll(labels => labels.map(label => {
              const range = document.createRange();
              range.selectNodeContents(label);
              const plot = label.parentElement!;
              const horizontal = getComputedStyle(plot).display === 'grid';
              const bar = plot.querySelector('.bar')!.getBoundingClientRect();
              return {lines: range.getClientRects().length,
                length: horizontal ? bar.width : bar.height};
            }));
            const unit = Math.max(...metrics.map(m => m.length)) / Math.max(...numbers);
            expect(unit, context).toBeGreaterThan(0);
            metrics.forEach((m, i) => {
              expect(m.lines, context).toBe(1);
              expect(Math.abs(m.length - numbers[i] * unit), context).toBeLessThanOrEqual(1);
            });
          } else {
            await page.getByRole('button', {name: index ? '紧凑' : '常规'}).click();
            const failures = await page.locator('tbody td').evaluateAll(cells => cells.filter(cell => {
              const range = document.createRange();
              range.selectNodeContents(cell);
              const box = cell.getBoundingClientRect();
              return [...range.getClientRects()].some(r => r.left < box.left - 1 || r.right > box.right + 1);
            }).map(cell => cell.textContent));
            expect(failures, context).toEqual([]);
          }
          expect(await page.evaluate(() => document.documentElement.scrollWidth), context).toBeLessThanOrEqual(width);
        }
      }
    }
  });
}
