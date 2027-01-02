import {seedConversation} from './session-fixture';
import { expect, test } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

test('keeps chat scroll and the editor separate with pinned context and inline knowledge updates', async ({ page },testInfo) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();

  const root = join(process.cwd(), '.test-data/e2e');
  const projectPath = join(root, 'automatic-context-project');
  const logDirectory = join(root, 'home/.codex/sessions');
  mkdirSync(projectPath, { recursive: true });
  mkdirSync(logDirectory, { recursive: true });
  const { project } = await (await page.request.post('/api/projects', {
    data: { name: 'Automatic context layout', path: projectPath },
  })).json();
  const { session } = await (await seedConversation(page, project.id)).json();
  const native = '019ff001-abcd-7abc-8abc-abcdefabcd02';
  const environmentContext = '<environment_context><cwd>/project</cwd><shell>zsh</shell><current_date>2026-11-25</current_date><timezone>Asia/Taipei</timezone>' +
    '<filesystem><workspace_roots><root>/project</root><root>/another/workspace</root></workspace_roots>' +
    '<permission_profile type="disabled"><file_system type="unrestricted"/></permission_profile></filesystem></environment_context>';
  const rules = [
    `# AGENTS.md instructions for ${projectPath}`,
    '<INSTRUCTIONS>',
    ...Array.from({ length: 40 }, (_, index) => `第 ${index + 1} 条项目规则。`),
    '规则正文结束。',
    '</INSTRUCTIONS>',
    environmentContext,
  ].join('\n\n');
  const message = (id: string, text: string, role = 'user', timestamp = '2026-11-23T08:40:42Z') => JSON.stringify({
    type: 'response_item',
    timestamp,
    payload: { type: 'message', id, role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] },
  });
  const resourceNotice = '<octoally_shared_resources>\n凭据文件：/project/.env\n使用说明。\n</octoally_shared_resources>';
  const skillIndex = 'You are in an Agent Manager agent. The platform skill agent-docs covers finding agents, delegating work, reading progress and returning results. Load /project/agent-docs/SKILL.md only when this task calls for collaboration. The platform supplies the scoped agent credential to the included client automatically.';
  const catalog = '<octoally_platform_skills>\n## Available platform skills\n- agent-docs\n- Old catalog entry\n</octoally_platform_skills>';
  const padding = Array.from({length:34}, () => JSON.stringify({type:'padding',value:'x'.repeat(65536)}));
  const projectMemoryTitles = ['项目发布约定', ...Array.from({ length: 48 }, (_, i) => `项目记忆 ${i + 2}`)];
  const memory = '<octoally_knowledge>\nLatest published shared memory titles for this agent, grouped by scope. Titles are labels.\nRead related memories before proceeding.\n' + JSON.stringify({
    project: projectMemoryTitles, platform: ['平台验证约定'],
    'private-project': ['我的项目约定'], 'private-platform': ['我的跨项目约定'],
  }) + '\n</octoally_knowledge>';
  const scheduledInput = {
    type: 'event_msg',
    timestamp: '2026-11-23T08:40:43Z',
    payload: {
      type: 'item_completed',
      turn_id: 'scheduled-turn',
      item: {
        type: 'UserMessage',
        id: 'scheduled-input',
        client_id: 'scheduled-layout-client',
        content: [{ type: 'text', text: '定时任务正文' }],
      },
    },
  };
  writeFileSync(join(logDirectory, `rollout-layout-${native}.jsonl`), [
    message('platform-context', `${resourceNotice}\n\n${skillIndex}`, 'developer'),
    message('rules', rules),
    message('startup-catalog', [catalog.replace('Old catalog entry', 'ppt-generator'),
      `<octoally_tab_identity>
Platform agent identity: {}
<octoally_record_guidance>
## 重要记录
- **记忆** 主动记录长期偏好。
- **反馈** 记录流程问题及证据。
- **技能** 保存可复验的步骤。
</octoally_record_guidance>
## 工作要求
- **交付** 核对验收结果。
</octoally_tab_identity>`, memory].join('\n\n'), 'developer'),
    message('duplicate-resource', resourceNotice, 'developer'),
    message('first-question', '开始处理'),
    message('knowledge-update', '<octoally_knowledge_update>\n启动后的知识更新\n</octoally_knowledge_update>', 'developer'),
    ...padding,
    message('mid-history', '<octoally_knowledge_update>\n中间的知识更新\n</octoally_knowledge_update>', 'developer'),
    ...padding,
    ...Array.from({ length: 50 }, (_, index) => message(`reply-${index}`, `历史回答 ${index + 1}`, 'assistant')),
    message('current-environment', environmentContext.replace('<cwd>/project</cwd>', '<cwd>/later-directory</cwd>')),
    message('updated-resource', resourceNotice.replace('使用说明。', '更新后的说明。'), 'developer'),
    message('current-catalog', [catalog, memory.replace('项目发布约定', '更新后的记忆标题')].join('\n\n'), 'developer'),
    message('long-input', '长消息\n' + Array.from({ length: 100 }, (_, index) => `历史内容 ${index + 1}`).join('\n'), 'user'),
    message('knowledge-input', '请保存这次经验', 'user'),
    JSON.stringify({type:'response_item',timestamp:'2026-11-23T08:40:42.300Z',payload:{type:'message',id:'knowledge-answer',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'已完成验证。\n\n'+ '测试记录。\n\n'.repeat(24)+'已保存这次经验。'}]}}),
    JSON.stringify(scheduledInput),
  ].join('\n') + '\n');
  const change = { scope: 'project', kind: 'memory', id: 'layout', revision: 2, title: '对话布局经验',
    operation: 'write', published_at: '2026-11-23T08:40:42.500Z' };
  await page.route(`**/api/knowledge/tabs/${session.id}/changes`, route => route.fulfill({ json: { changes: [change] } }));
  await page.route(`**/api/knowledge/tabs/${session.id}/changes/project/memory/layout/2`, route => route.fulfill({
    json: { change, reason: '记录验证结果', is_current: true, after: '新版本', body_path: '/project/knowledge/MEMORY.md' },
  }));

  const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db = new Database(join(root, 'agentmanager.db'));
  try {
    db.prepare('UPDATE sessions SET mode=?,cli_type=?,codex_session_id=? WHERE id=?').run('session', 'codex', native, session.id);
    db.prepare('INSERT INTO conversation_input_sources(session_id,client_id,kind,label) VALUES(?,?,?,?)')
      .run(session.id, scheduledInput.payload.item.client_id, 'scheduled', '每日会话布局与详情弹窗巡检');
  } finally {
    db.close();
  }

  try {
    await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
    await page.request.put('/api/user-state/app', {
      data: { value: { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` } },
    });
    await page.request.put(`/api/user-state/project%3A${project.id}`, {
      data: { value: { terminalInstances: [{ id: session.id, label: '自动信息测试' }], activeTerminalId: session.id, explorerInstances: [] } },
    });
    await page.goto('/');

    const chat = page.getByRole('region', { name: '会话对话' }).filter({ visible: true });
    const header = chat.getByText('会话上下文', { exact: true });
    const panel = chat.getByRole('list', { name: '已注入的上下文' });
    const scheduled = chat.getByRole('button', { name: /定时任务 每日会话布局与详情弹窗巡检/ });
    const scroll = chat.locator('.session-chat-scroll');
    await expect(header).toBeVisible();
    const projectRow=page.locator('.workspace-project-row:has(.workspace-project-history)').first();
    await projectRow.hover();
    const actions=projectRow.locator('.workspace-project-history svg,.workspace-project-create svg,.workspace-tab-close svg');
    const [close,clock,plus]=await actions.evaluateAll(nodes=>nodes.map(node=>{
      const rect=node.getBoundingClientRect();
      return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
    }));
    expect(clock.y).toEqual(plus.y);
    expect(close.y).toEqual(plus.y);
    expect(plus.x-clock.x).toEqual(clock.x-close.x);
    await page.screenshot({path:testInfo.outputPath('workspace-header.png')});
    await expect(panel).toBeHidden();
    await expect(scroll.getByRole('button', { name: /自动信息.*项目规则/ })).toHaveCount(0);
    await expect(scheduled).toBeVisible();
    const editor = chat.getByRole('textbox', { name: '发送给当前 Agent 的消息' });
    const update = scroll.getByRole('button', { name: '已更新记忆 对话布局经验', exact: true });
    const checkUpdateOrder = async () => {
      const elements = [scroll.getByText('请保存这次经验', { exact: true }), update, scheduled];
      for (const element of elements) await expect(element).toHaveCount(1);
      const tops = await Promise.all(elements.map(element => element.evaluate(node => node.getBoundingClientRect().top)));
      expect(tops[0]).toBeLessThan(tops[1]);
      expect(tops[1]).toBeLessThan(tops[2]);
    };
    const checkComposer = async () => {
      await scroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
      await expect(scheduled).toBeInViewport({ ratio: 1 });
      await editor.fill('多行草稿\n'.repeat(6));
      await expect(scheduled).toBeInViewport({ ratio: 1 });
      await editor.fill('');
      const box = (await scroll.boundingBox())!;
      const composer = (await chat.locator('.session-chat-composer').boundingBox())!;
      expect(box.y + box.height).toBeLessThanOrEqual(composer.y + 1);
      const bottom = await scroll.evaluate(element => element.scrollTop);
      expect(bottom).toBeGreaterThan(0);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      const viewport = page.viewportSize()!;
      if (viewport.width >= 768) {
        await page.mouse.wheel(0, -40);
        await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBe(bottom - 40);
        const anchor = scroll.getByText('已保存这次经验。', { exact: true });
        await expect(anchor).toBeInViewport();
        const anchorTop = (await anchor.boundingBox())!.y;
        await page.setViewportSize({ ...viewport, height: viewport.height - 50 });
        await scroll.evaluate(() => new Promise<void>(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const afterResize = await scroll.evaluate(element => element.scrollTop);
        const anchorAfterResize = (await anchor.boundingBox())!.y;
        expect(afterResize).toBe(bottom - 40);
        expect(anchorAfterResize).toBeCloseTo(anchorTop, 0);
        await scroll.screenshot({path:testInfo.outputPath('desktop-reading-anchor.png')});
        writeFileSync(testInfo.outputPath('desktop-reading-anchor.json'),JSON.stringify({
          bottom,afterWheel:bottom-40,afterResize,anchorBefore:anchorTop,anchorAfter:anchorAfterResize,
        },null,2)+'\n');
        await page.mouse.wheel(0, 200);
        await expect.poll(() => scroll.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2);
        await page.setViewportSize(viewport);
        await expect(scheduled).toBeInViewport({ ratio: 1 });
      }
      await page.mouse.wheel(0, -200);
      await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBeLessThan(bottom);
      await expect(editor).toBeInViewport();
      await editor.click();
      await expect(editor).toBeFocused();
      await editor.fill('可编辑的草稿');
      await expect(editor).toHaveText('可编辑的草稿');
      await editor.fill('');
    };
    await checkComposer();
    await checkUpdateOrder();
    await page.mouse.move(0, 0);
    const visual = (node: HTMLElement) => {
      const {backgroundColor,borderColor,paddingInlineStart,minHeight,fontSize} = getComputedStyle(node);
      return {backgroundColor,borderColor,paddingInlineStart,minHeight,fontSize};
    };
    expect(await scheduled.evaluate(visual)).toEqual(await update.evaluate(visual));
    const viewport=page.viewportSize()!;
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:800});
      await update.scrollIntoViewIfNeeded();
      const body=scroll.getByText('已保存这次经验。',{exact:true});
      await expect(update.locator('.conversation-card-title')).toHaveCSS('font-weight', '400');
      await expect(update.locator('.conversation-card-title')).toHaveCSS('font-size', '14px', {timeout:1500});
      await expect(update.locator('.conversation-card-label')).toHaveCSS('font-size', '14px');
      const icon=update.locator('.conversation-card-icon');
      const label=update.locator('.conversation-card-label');
      const left=(await body.boundingBox())!.x;
      expect((await icon.boundingBox())!.x).toBeCloseTo(left,0);
      expect((await label.boundingBox())!.x).toBeCloseTo(left+19,0);
      await update.screenshot({path:testInfo.outputPath(`notice-${width}.png`)});
      await scroll.screenshot({path:testInfo.outputPath(`knowledge-${width}.png`)});
    }
    await page.setViewportSize(viewport);
    await update.click();
    const changeDetails = page.getByRole('dialog', { name: '对话布局经验' });
    await expect(changeDetails.getByText('新版本', { exact: true })).toBeVisible();
    await expect.soft(changeDetails.getByText('新版本', { exact: true })).toHaveCSS('font-weight', '400', { timeout: 1000 });
    await expect.soft(editor).toHaveCSS('font-weight', '400', { timeout: 1000 });
    await expect(changeDetails.getByText('记录验证结果', { exact: true })).toBeHidden();
    await expect(changeDetails.getByLabel('文件路径')).toHaveCount(0);
    await expect(changeDetails.getByRole('region', { name: '正文' })).toContainText('新版本');
    await page.keyboard.press('Escape');
    const rawButton = page.getByRole('button', { name: '原始终端', exact: true });
    await expect(rawButton).toHaveCount(0);
    await expect(editor).toBeInViewport();

    const pinned = (await header.boundingBox())!;
    const reading = (await scroll.boundingBox())!;
    expect(reading.x + reading.width - pinned.x - pinned.width).toBeLessThan(50);
    await scroll.evaluate(element => { element.scrollTop = 0; });
    expect((await header.boundingBox())!.y).toBeCloseTo(pinned.y, 0);
    await header.press('Enter');
    await expect(panel).toBeVisible();
    await expect(panel.getByRole('button')).toHaveText([
      /^平台约 [\d,]+ tokens[\d.]+%$/, /^agent 自带约 [\d,]+ tokens[\d.]+%$/, /^AGENTS\.md约 [\d,]+ tokens[\d.]+%$/,
    ]);
    const platformInfo = panel.getByRole('button',{name:/^平台/});
    await platformInfo.click();
    const platformDetails = page.getByRole('dialog',{name:'系统提示词 · 平台'});
    await expect(platformDetails.locator('h4')).toHaveText(['共享资源','平台工具说明','平台 Skills','平台信息','共享记忆标题']);
    const resources = platformDetails.locator('section').filter({has:page.getByRole('heading',{name:'共享资源',exact:true})});
    await expect(resources).toContainText('凭据文件：/project/.env');
    await expect(resources).toContainText('使用说明。');
    await expect(resources).not.toContainText(/更新后的说明|知识更新/);
    await expect(platformDetails).toContainText('/project/agent-docs/SKILL.md');
    await expect(platformDetails).toContainText('ppt-generator');
    await expect(platformDetails).toContainText('agent-docs');
    await expect(platformDetails).not.toContainText('Old catalog entry');
    const memories = platformDetails.locator('section').filter({has:page.getByRole('heading',{name:'共享记忆标题',exact:true})});
    await expect(memories.getByRole('heading',{name:'当前项目',exact:true})).toBeVisible();
    await expect(memories).toContainText('项目发布约定');
    await expect(memories.getByRole('listitem').filter({hasText:/^项目记忆 \d+$/})).toHaveCount(48);
    await expect(memories.getByText('项目记忆 49',{exact:true})).toBeVisible();
    await expect(memories).toContainText('平台验证约定');
    await expect(memories.getByRole('heading',{name:'项目个人',exact:true})).toBeVisible();
    await expect(memories).toContainText('我的项目约定');
    await expect(memories.getByRole('heading',{name:'平台个人',exact:true})).toBeVisible();
    await expect(memories).toContainText('我的跨项目约定');
    await expect(memories).toContainText('Read related memories before proceeding.');
    await expect(memories).not.toContainText('更新后的记忆标题');
    await expect(platformDetails).toContainText(session.id);
    await expect(platformDetails).toContainText(project.id);
    await expect(platformDetails.getByRole('heading', { name: '重要记录' })).toBeVisible();
    await expect(platformDetails.locator('li strong').filter({hasText:/^(记忆|反馈|技能)$/})).toHaveText(['记忆','反馈','技能']);
    await expect(platformDetails).not.toContainText('octoally_record_guidance');
    await expect(platformDetails).toContainText('核对验收结果。');
    await platformDetails.getByRole('button', {name:'本组原文'}).click();
    const raw = platformDetails.locator('pre');
    await expect(raw).toContainText('<octoally_record_guidance>');
    await expect(raw).toContainText('项目发布约定');
    await expect(raw).not.toContainText(/later-directory|更新后的记忆标题|知识更新|octoally_knowledge_update/);
    await expect(raw).not.toContainText(/规则正文结束|environment_context/);
    expect((await raw.innerText()).match(/<octoally_tab_identity>/g)).toHaveLength(1);
    await page.context().grantPermissions(['clipboard-read','clipboard-write']);
    await platformDetails.getByRole('button',{name:'复制原文'}).click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(await raw.textContent());
    await page.setViewportSize({ width:390, height:680 });
    await expect(platformDetails.getByRole('button',{name:'分段查看'})).toBeInViewport();
    expect(await raw.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await platformDetails.getByRole('button',{name:'分段查看'}).click();
    await expect(platformDetails).toContainText('主动记录长期偏好。');
    expect(await platformDetails.locator('.conversation-auto-context-body').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.keyboard.press('Escape');

    await chat.getByRole('button',{name:'启动原文'}).click();
    const startup = page.getByRole('dialog',{name:'启动原文'});
    await expect(startup.locator('pre')).toContainText(/规则正文结束[\s\S]*主动记录长期偏好/);
    await expect(startup).not.toContainText(/later-directory|更新后的记忆标题|知识更新|开始处理/);
    await page.keyboard.press('Escape');
    await panel.getByRole('button', { name: /^agent 自带/ }).click();
    const environment = page.getByRole('dialog', { name: '系统提示词 · agent 自带' });
    await page.setViewportSize({ width: 390, height: 680 });
    await expect(environment.getByText('当前工作目录', { exact: true })).toBeVisible();
    await expect(environment.getByText('/project', { exact: true }).first()).toBeVisible();
    await expect(environment.getByText('/later-directory', { exact: true })).toHaveCount(0);
    await expect(environment.getByText('Asia/Taipei', { exact: true })).toBeVisible();
    await expect(environment.getByText('/another/workspace', { exact: true })).toBeVisible();
    await expect(environment.getByText('不受文件沙箱限制', { exact: true })).toBeVisible();
    await expect(environment.locator('pre')).toBeHidden();
    await environment.getByText('查看原始 XML').click();
    await expect(environment.locator('pre')).toContainText('<permission_profile type="disabled">');
    await page.keyboard.press('Escape');

    const rulesCard = panel.getByRole('button', { name: /^AGENTS\.md/ });
    const dialog = page.getByRole('dialog', { name: '系统提示词 · AGENTS.md' });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 680 });
      const contextHeight = (await header.boundingBox())!.height;
      if (width < 768) expect(contextHeight).toBe(40);
      else expect(contextHeight).toBeLessThanOrEqual(30);
      const panelBox = (await panel.boundingBox())!;
      expect(panelBox.x).toBeGreaterThanOrEqual(0);
      expect(panelBox.x + panelBox.width).toBeLessThanOrEqual(width);
      expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await chat.locator('.session-chat-context-list').screenshot({path:testInfo.outputPath(`prompt-groups-${width}.png`)});
      await rulesCard.click();
      const dialogHeader=dialog.locator('header');
      const title=dialogHeader.getByRole('heading',{name:'系统提示词 · AGENTS.md',exact:true});
      const source=dialog.getByText('AGENTS.md · '+projectPath,{exact:true});
      const time=dialog.locator('time');
      const copy=dialogHeader.getByRole('button',{name:'复制原文'});
      await expect(title).toHaveCSS('font-size','13px');
      await expect(source).toBeVisible();
      await expect(time).toBeVisible();
      await expect(copy).toBeInViewport();
      const parts=[title,copy];
      const centers=await Promise.all(parts.map(async part=>{
        const box=(await part.boundingBox())!;
        return box.y+box.height/2;
      }));
      expect(Math.max(...centers)-Math.min(...centers)).toBeLessThan(2);
      await expect(dialog.getByRole('heading', { name: '项目规则', exact: true })).toBeVisible();
      await dialog.getByText('规则正文结束。', { exact: false }).scrollIntoViewIfNeeded();
      await expect(dialog.getByText('规则正文结束。', { exact: false })).toBeInViewport();
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(rulesCard).toBeFocused();
      await editor.click();
      await expect(panel).toBeHidden();
      await expect(editor).toBeFocused();
      await header.click();
      await expect(panel).toBeVisible();
    }

    await header.click();
    // Scrolling to the top above can already have loaded the oldest reply.
    const oldest=chat.getByText('历史回答 1', { exact: true });
    const earlier=chat.getByRole('button', { name: '加载更早的对话' });
    await expect(oldest.or(earlier).first()).toBeAttached();
    if (!await oldest.count()) await earlier.click();
    await expect(oldest).toBeAttached();
    await expect(header).toBeVisible();
    await page.reload();
    await expect(header).toBeVisible();
    await expect(panel).toBeHidden();
    await checkComposer();
    await checkUpdateOrder();
    await header.click();
    await expect(platformInfo).toHaveCount(1);
    await expect(panel.getByRole('button', { name: /^agent 自带/ })).toHaveCount(1);
    await platformInfo.click();
    await expect(platformDetails).toContainText(session.id);
    await expect(memories).toContainText('我的跨项目约定');
  } finally {
    await page.request.delete(`/api/sessions/${session.id}`);
  }
});

test('retires legacy prompt settings from the browser and project API', async ({ page }) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.goto('/');
  await page.getByTitle('My account').click();
  const dialog = page.getByRole('dialog', { name: '平台管理' });
  const nav = dialog.getByRole('navigation', { name: '平台管理分类' });
  await expect(nav.getByRole('button', { name: '我的账户', exact: true })).toBeVisible();
  await expect(nav.getByRole('button', { name: '共享资源', exact: true })).toHaveCount(0);
  expect((await page.request.get('/api/me/shared-resources')).status()).toBe(404);
  const oldRequest = await page.request.post('/api/projects', {
    data: { name: 'Retired settings fixture', path: process.cwd(), session_prompt: 'Old setting' },
  });
  expect(oldRequest.status()).toBe(400);
  expect((await oldRequest.json()).error).toContain('请改用项目记忆');
});
