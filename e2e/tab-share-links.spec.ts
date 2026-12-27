import { expect, test } from '@playwright/test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const root = join(process.cwd(), '.test-data/e2e');

test('creates, opens and revokes a agent share link without guest login', async ({ page, browser }) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  const { user } = await login.json();
  const id = randomUUID();
  const projectPath = join(root, id);
  mkdirSync(projectPath, { recursive: true });
  const { project } = await (await page.request.post('/api/projects', {
    data: { name: '共享验收项目', path: projectPath },
  })).json();
  const question = '普通用户问题';
  const attachmentName = 'notes.md';
  const attachmentContent = '## 共享附件正文\n\n**验收内容**\n';
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jxioAAAAASUVORK5CYII=';
  let imagePath: string;
  let nativeQuestion: string;
  const db = new Database(join(root, 'agentmanager.db'));
  try {
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id)
      VALUES(?,?,?,'completed','session','codex',?,?)`).run(id, project.id, '验收对话', id, user.id);
    const upload = async (suffix: string, data: object) => {
      const result = await page.request.post(`/api/sessions/${id}/paste-${suffix}`, { data });
      expect(result.ok()).toBeTruthy();
      return (await result.json()).path as string;
    };
    imagePath = await upload('image', { dataUrl: 'data:image/png;base64,' + png });
    const filePath = await upload('file', { filename: attachmentName, dataUrl: 'data:text/markdown;base64,' + Buffer.from(attachmentContent).toString('base64') });
    nativeQuestion = question + '[Image #1]\n\n附件：\n- ' + attachmentName + ': ' + filePath;
    const inputKey = createHash('sha256').update(JSON.stringify([nativeQuestion, [imagePath]])).digest('hex');
    db.prepare('INSERT INTO conversation_attachments(session_id,client_id,input_key,input_text,attachments) VALUES(?,?,?,?,?)')
      .run(id, 'attachment-input', inputKey, question, JSON.stringify([
        { kind: 'image', name: 'screen.png', path: imagePath, offset: question.length },
        { kind: 'file', name: attachmentName, path: filePath },
      ]));
  } finally {
    db.close();
  }
  const directory = join(root, 'home/.codex/sessions');
  mkdirSync(directory, { recursive: true });
  const context = '<octoally_tab_identity>\nInternal agent identity fixture\n</octoally_tab_identity>';
  const earlierQuestion = '用目录定位的早期问题';
  const answer = '共享对话正文 43';
  const reply = [answer, '## 验收标题', '**加粗正文**', '| 名称 | 状态 |\n| --- | --- |\n| 样例 | 成功 |', '```text\nshared code\n```', '`/project/private.txt`'].join('\n\n');
  const records = Array.from({ length: 44 }, (_, index) => JSON.stringify({
    timestamp: new Date(Date.UTC(2025, 2, 1, 0, 0, index)).toISOString(),
    type: 'response_item',
    payload: { type: 'message', id: `shared-item-${index}`, role: [34, 40, 41].includes(index) ? 'user' : 'assistant', phase: index === 42 ? 'commentary' : 'final',
      content: index === 41 ? [
        { type: 'input_text', text: nativeQuestion },
        { type: 'input_text', text: `<image name=[Image #1] path="${imagePath}">` },
        { type: 'input_image', image_url: 'data:image/png;base64,' + png },
        { type: 'input_text', text: '</image>' },
      ] : [{ type: [34, 40].includes(index) ? 'input_text' : 'output_text',
        text: index === 43 ? reply : index === 40 ? context : index === 34 ? earlierQuestion : `共享对话正文 ${index}` }] },
  }));
  writeFileSync(join(directory, `rollout-${id}.jsonl`), records.join('\n') + '\n');
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true', app_theme: 'light' } } });
  await page.request.put('/api/user-state/app', {
    data: { value: { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: 'project-' + project.id } },
  });
  await page.request.put('/api/user-state/' + encodeURIComponent('project:' + project.id), { data: { value: {
    terminalInstances: [{ id, label: '共享验收标签' }], activeTerminalId: id,
  } } });

  await page.goto('/');
  const readingTools = page.getByRole('region', { name: '会话对话' }).getByRole('group', { name: '对话阅读工具' });
  const shareButton = readingTools.getByRole('button', { name: '共享链接', exact: true });
  const readingButtons = readingTools.getByRole('button');
  await expect(readingButtons.nth(-4)).toHaveAccessibleName('任务跟踪');
  await expect(readingButtons.nth(-3)).toHaveAccessibleName('共享链接');
  await expect(readingButtons.nth(-2)).toHaveAccessibleName('定时任务');
  await expect(readingButtons.last()).toHaveAccessibleName(/^渠道通知/);
  await expect(shareButton).toBeVisible();
  await page.setViewportSize({ width:390, height:740 });
  const ownerAnswer = page.locator('.session-chat-message.assistant').filter({ hasText: answer });
  const ownerQuestion = page.locator('.session-chat-message.user').filter({ hasText: question });
  await expect(ownerAnswer.getByRole('heading', { name: '验收标题' })).toBeVisible();
  await expect(ownerQuestion).toBeVisible();
  await expect(ownerQuestion.getByRole('button', { name: '打开附件 screen.png' })).toBeVisible();
  const bubbleStyle = (node: Element) => {
    const body = node.querySelector('.session-chat-body')!;
    const { backgroundColor, borderRadius, display, padding } = getComputedStyle(body);
    return { backgroundColor, borderRadius, display, padding };
  };
  const ownerQuestionStyle = await ownerQuestion.evaluate(bubbleStyle);
  await page.getByRole('button', {name:'对话工具',exact:true}).click();
  await shareButton.click();
  const dialog = page.getByRole('dialog', { name: /共享链接/ });
  await expect(dialog).toHaveAccessibleName('共享链接 · 共享验收标签');
  const links = dialog.getByRole('table', { name:'有效链接' });
  await expect(links.getByText('暂无有效链接')).toBeVisible();
  await dialog.getByRole('button', { name:'新增链接' }).click();
  await expect(dialog.getByLabel('链接权限')).toHaveValue('read');
  await expect(dialog.getByRole('option', { name: '可提问' })).toHaveCount(1);
  const expiry = new Date(Date.now() + 90 * 60_000);
  const beijing = new Date(expiry.getTime() + 8 * 3600_000).toISOString().slice(0, 16);
  await dialog.getByRole('form', { name:'新增链接' }).getByLabel('到期时间').fill(beijing);
  await dialog.getByRole('button', { name: '生成链接' }).click();
  const readRow = links.getByRole('row').filter({ has: page.getByRole('cell', { name:'只读', exact:true }) });
  const link = readRow.getByRole('textbox', { name:/生成的共享链接/ });
  await expect(link).toHaveValue(/\/share#asl_/);
  await dialog.getByRole('button', { name:'新增链接' }).click();
  await dialog.getByLabel('链接权限').selectOption('ask');
  await dialog.getByRole('button', { name:'生成链接' }).click();
  const askRow = links.getByRole('row').filter({ has: page.getByRole('cell', { name:'可提问', exact:true }) });
  const askLink = askRow.getByRole('textbox', { name:/生成的共享链接/ });
  await expect(askLink).toHaveValue(/\/share#asl_/);
  await expect(links.getByRole('row')).toHaveCount(3);
  const bounds = await dialog.boundingBox();
  expect(bounds).not.toBeNull();
  expect(Math.abs(bounds!.x + bounds!.width / 2 - 195)).toBeLessThan(2);
  expect(Math.abs(bounds!.y + bounds!.height / 2 - 370)).toBeLessThan(2);
  const guest = await browser.newContext({ timezoneId:'America/Los_Angeles', viewport: { width: 390, height: 740 } });
  try {
    const guestPage = await guest.newPage();
    await guestPage.clock.setFixedTime(new Date(expiry.getTime()+3600_000));
    await guestPage.goto(await link.inputValue());
    await expect(guestPage.getByText('到期 '+beijing.replace('T',' ')+':00')).toBeVisible();
    await expect(guestPage.getByRole('heading', { name:'共享验收标签' })).toBeVisible();
    const guestAnswer = guestPage.locator('.session-chat-message.assistant').filter({ hasText: answer });
    const guestQuestion = guestPage.locator('.session-chat-message.user').filter({ hasText: question });
    await expect(guestAnswer.getByRole('heading', { name: '验收标题' })).toBeVisible();
    await expect(guestAnswer.locator('strong').getByText('加粗正文')).toBeVisible();
    await expect(guestAnswer.getByRole('cell', { name: '成功' })).toBeVisible();
    await expect(guestAnswer.locator('pre').getByText('shared code')).toBeVisible();
    await expect(guestAnswer.locator('code').getByText('/project/private.txt')).toBeVisible();
    await expect(guestAnswer.getByRole('link', { name: 'private.txt' })).toHaveCount(0);
    expect(await guestQuestion.evaluate(bubbleStyle)).toEqual(ownerQuestionStyle);
    await expect(guestQuestion).not.toContainText('[Image #1]');
    await guestQuestion.getByRole('button', { name: '打开附件 screen.png' }).click();
    const picture = guestPage.getByRole('dialog', { name: '图片预览 · screen.png' });
    await expect.poll(() => picture.getByRole('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1);
    await picture.press('f');
    await expect(picture).toHaveClass(/maximized/);
    await picture.press('f');
    await expect(picture).not.toHaveClass(/maximized/);
    await picture.getByRole('button', { name: '关闭图片预览 · screen.png' }).click();
    await expect(picture).toBeHidden();
    const fileButton = guestQuestion.getByRole('button', { name: '打开附件 ' + attachmentName });
    await expect(fileButton).toBeInViewport({ratio: 0.95});
    await fileButton.click({timeout: 4000});
    const file = guestPage.getByRole('dialog', { name: '文件预览 · ' + attachmentName });
    await expect(file.getByRole('heading', { name: '共享附件正文' })).toBeVisible();
    await file.getByRole('button', { name: '最大化预览窗口' }).click();
    await expect(file.getByRole('button', { name: '还原预览窗口' })).toBeVisible();
    await file.getByRole('button', { name: '查看源码' }).click();
    await expect(file.locator('pre')).toHaveJSProperty('textContent', attachmentContent);
    await file.getByRole('button', { name: '返回预览' }).click();
    await expect(file.getByRole('heading', { name: '共享附件正文' })).toBeVisible();
    await guestPage.evaluate(() => { Reflect.deleteProperty(window, 'showSaveFilePicker'); });
    const downloadEvent = guestPage.waitForEvent('download');
    await file.getByRole('button', { name: '下载文件' }).click();
    const download = await downloadEvent;
    expect(download.suggestedFilename()).toBe(attachmentName);
    expect(await download.failure()).toBeNull();
    await file.getByRole('button', { name: '关闭文件预览 · ' + attachmentName }).click();
    await expect(file).toBeHidden();
    await guestPage.setViewportSize({ width: 1560, height: 740 });
    await expect(guestPage.getByRole('button', { name:'章节目录' })).toBeVisible();
    await expect(guestPage.getByRole('separator', { name: /阅读宽度/ })).toHaveCount(0);
    const feed = guestPage.locator('.session-chat-feed');
    const fullWidth = async () => (await feed.boundingBox())!.width;
    await expect.poll(fullWidth).toBeGreaterThan(1470);
    const initialWidth = await fullWidth();
    await guestPage.evaluate(() => localStorage.setItem('agentmanager-chat-width:shared', '480'));
    await guestPage.reload();
    await expect(feed).toBeVisible();
    await expect.poll(fullWidth).toBeCloseTo(initialWidth, 0);

    const directoryRail = guestPage.getByRole('navigation', { name: '对话目录' });
    const earlierTurn = directoryRail.getByRole('button', { name: new RegExp(earlierQuestion) });
    await earlierTurn.hover();
    const turnPreview = directoryRail.getByRole('dialog', { name: '对话预览' });
    await expect(turnPreview).toContainText('共享对话正文 39');
    await turnPreview.getByRole('button', { name: earlierQuestion, exact: true }).click();
    await expect(guestPage.locator('.session-chat-message.user').filter({ hasText: earlierQuestion })).toBeInViewport();

    await guestPage.setViewportSize({ width: 390, height: 740 });
    await expect.poll(fullWidth).toBeGreaterThan(330);
    await expect(directoryRail).toBeHidden();
    const guestReply=guestPage.getByRole('region', { name:'codex 进展' });
    await expect(guestReply.locator('.session-chat-agent-icon')).toHaveCount(1);
    await expect(guestReply.locator('[data-phase=final]')).toContainText(answer);
    await expect(guestReply.locator('summary.session-chat-progress-toggle')).toContainText('2 steps');
    await expect(guestReply.locator('.session-chat-progress-entry')).toBeHidden();
    await guestReply.locator('.session-chat-progress-chevron').click();
    await expect(guestReply.locator('.session-chat-progress-entry')).toBeVisible();
    await expect(guestAnswer).toBeVisible();
    await expect(guestPage.getByText('Internal agent identity fixture')).toHaveCount(0);
    await expect(guestPage.getByRole('textbox', { name:'向 Agent 提问' })).toHaveCount(0);
    await guestPage.getByRole('button', { name:'加载更早的对话' }).click();
    await expect(guestPage.getByText('共享对话正文 0', { exact:true })).toBeAttached();
    await expect(guestAnswer).toBeAttached();
    await dialog.getByRole('button', { name:/撤销 只读链接/ }).click();
    await dialog.getByRole('button', { name:'确认撤销' }).click();
    await expect(readRow).toHaveCount(0);
    await expect(askRow).toBeVisible();
    await expect(guestPage.getByRole('alert')).toHaveText('共享链接无效、已过期或已撤销');
    await guestPage.goto(await askLink.inputValue());
    await expect(guestPage.getByText('共享对话正文 43', { exact:true })).toBeVisible();
    await expect(guestPage.getByText('此对话当前无法接收提问。')).toBeVisible();

    // Keep the real link and history fixture, and simulate a reachable Agent for the browser input.
    await guestPage.route('**/api/tab-share', async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), can_ask: true } });
    });
    await guestPage.route('**/api/tab-share/input', async route => {
      expect(route.request().postDataJSON()).toMatchObject({ input: '访客问题\n第二行' });
      await route.fulfill({ status: 202, json: { status: 'submitted' } });
    });
    await guestPage.reload();
    const editor = guestPage.getByRole('textbox', { name:'向 Agent 提问' });
    await expect(editor).toBeInViewport();
    await guestPage.setViewportSize({ width: 1560, height: 740 });
    await expect.poll(fullWidth).toBeCloseTo(initialWidth, 0);
    const composer = guestPage.locator('.session-chat-composer form');
    expect((await composer.boundingBox())!.width).toBeGreaterThan(1500);
    await guestPage.setViewportSize({ width: 390, height: 740 });
    const scroll = guestPage.locator('.session-chat-scroll');
    await scroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
    const initialScroll = await scroll.evaluate(node => node.scrollTop);
    expect(initialScroll).toBeGreaterThan(0);
    await scroll.hover();
    await guestPage.mouse.wheel(0, -280);
    await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeLessThan(initialScroll);
    await expect(editor).toBeInViewport();
    await editor.fill('访客问题');
    await editor.press('End');
    await editor.press('Shift+Enter');
    await guestPage.keyboard.insertText('第二行');
    await editor.press('Enter');
    await expect(guestPage.getByText('问题已送达')).toBeVisible();
    await expect(editor).toBeEmpty();
  } finally {
    await guest.close();
  }
});
