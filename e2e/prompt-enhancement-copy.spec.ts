import {seedConversation} from './session-fixture';
import { expect, test } from '@playwright/test';
import { join } from 'path';

test('copying an enhanced prompt keeps the preview open and never writes to the conversation', async ({ page }) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', display_name: 'E2E Admin', password: 'test-password' },
  })).ok()).toBe(true);
  expect((await page.request.put('/api/settings', {
    data: { settings: { statusline_prompted: 'true' } },
  })).ok()).toBe(true);

  const projectPath = join(process.cwd(), '.test-data', 'e2e', 'prompt-copy-project');
  const projectResponse = await page.request.post('/api/projects', {
    data: { name: 'Prompt Copy Project', path: projectPath },
  });
  expect(projectResponse.ok()).toBeTruthy();
  const { project } = await projectResponse.json();

  const sessionResponse = await seedConversation(page, project.id);
  expect(sessionResponse.ok()).toBeTruthy();
  const { session } = await sessionResponse.json();

  expect((await page.request.put('/api/user-state/app', {
    data: {
      value: {
        projectTabs: [{ projectId: project.id, projectName: project.name }],
        activeTab: `project-${project.id}`,
      },
    },
  })).ok()).toBeTruthy();
  expect((await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, {
    data: {
      value: {
        terminalLabels: { [session.id]: 'prompt-copy-agent' },
        terminalInstances: [{ id: session.id, label: 'Agent 1', customLabel: 'prompt-copy-agent' }],
        activeTerminalId: session.id,
        hiddenSessionIds: [],
        explorerInstances: [],
      },
    },
  })).ok()).toBeTruthy();

  const writes:string[]=[];
  page.on('request',request=>{if(request.url().endsWith('/input'))writes.push(request.url());});

  await page.route('**/api/prompt-enhancer/enhance', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        prompt: 'Enhanced copy-only prompt',
        context: { requested_rounds: 3, included_rounds: 2 },
      }),
    });
  });

  await page.context().grantPermissions(['clipboard-read','clipboard-write']);
  await page.goto('/');
  const draft=page.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
  await draft.fill('Original draft');

  await page.getByRole('button', { name: '优化当前输入' }).click();
  const preview = page.getByRole('dialog', { name: '优化当前输入' });
  await expect(preview).toBeVisible();
  const enhancedEditor = preview.getByRole('textbox',{name:'优化结果'});
  await expect(enhancedEditor).toHaveValue('Enhanced copy-only prompt');
  await expect(preview.getByText('已参考最近 2 轮对话')).toBeVisible();

  writes.length = 0;
  await enhancedEditor.focus();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.press('ControlOrMeta+C');
  await expect(preview).toBeVisible();
  await page.waitForTimeout(100);
  expect(writes).toEqual([]);
  await expect(draft).toHaveText('Original draft');

  writes.length = 0;
  await preview.getByRole('button', { name: '复制优化结果' }).click();
  await expect(preview).toBeVisible();
  await expect(preview.getByText('已复制')).toBeVisible();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe('Enhanced copy-only prompt');
  expect(writes).toEqual([]);

  await preview.getByRole('button', { name: '取消' }).click();
  await expect(preview).toBeHidden();
  await expect(draft).toHaveText('Original draft');
});
