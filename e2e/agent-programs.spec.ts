import { expect, test } from '@playwright/test';

test('Agent configuration lists registered programs, checks usage and refreshes after installing, updating and confirming removal', async ({ page }, info) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBe(true);
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true', app_theme: 'light' } } });
  const { agents } = await (await page.request.get('/api/agent/capabilities?view=agents')).json();
  let version: string | null = null;
  await page.route('**/api/settings/agent-programs', route => route.fulfill({ json: {
    programs: agents.map((agent: {id: string}) => {
      const current = agent.id === 'pi' ? version : '0.4.0-rc.1';
      const executable = ['opencode','deepseek','pi','freehand'].includes(agent.id) ? { defaultCommand: agent.id, hint: '程序名或绝对路径。' } : undefined;
      return { agent, executable, status: current ? 'installed' : 'missing', version: current,
        scope: current ? 'managed' : null, inUse: agent.id === 'codex', canUpdate: current === '0.4.0-rc.1',
        latestVersion: '0.4.0-rc.2', publishedAt: '2026-12-29T11:51:58.925Z' };
    }),
  } }));
  const requests: string[] = [];
  let running = false;
  let completed = false;
  const job = { agentId: 'pi', id: 'update-pi', action: 'update', state: 'running', stage: 'applying', elapsedMs: 12000 };
  await page.route('**/api/settings/agent-programs/progress', route => {
    const jobs = running ? [job] : completed ? [{ ...job, state: 'succeeded', stage: 'verifying', version }] : [];
    return route.fulfill({ json: { jobs } });
  });
  await page.route('**/api/settings/agent-programs/pi/*', route => {
    const action = route.request().url().split('/').pop()!;
    requests.push(action);
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual(action === 'install' ? {} : { scope: 'managed' });
    expect(route.request().headers().prefer).toBe('respond-async');
    if (action === 'update') {
      running = true;
      return route.fulfill({ status: 202, json: { job } });
    }
    completed = false;
    version = action === 'install' ? '0.4.0-rc.1' : null;
    return route.fulfill({ json: { status: version ? 'installed' : 'missing', version } });
  });
  await page.goto('/');
  await page.getByTitle('My account', { exact: true }).click();
  const platform = page.getByRole('dialog', { name: '平台管理', exact: true });
  await platform.getByRole('button', { name: 'Agent 配置', exact: true }).click();
  const programs = platform.getByRole('tab', { name: 'Agent 程序', exact: true });
  await programs.click();
  await expect(programs).toHaveAttribute('aria-selected', 'true');
  await expect(platform.getByRole('heading', {name: /Agent 程序/})).toHaveCount(0);
  const table = platform.getByRole('table', { name: 'Agent 程序版本' });
  await expect(table.getByRole('row')).toHaveCount(agents.length + 1);
  const installed = platform.getByText(/^已安装 \d+ \/ \d+$/);
  const refresh = platform.getByRole('button',{name:'刷新',exact:true});
  async function checkToolbar(width:number) {
    await page.setViewportSize({ width, height: 844 });
    await expect(programs).toBeInViewport({ratio:1});
    await expect(installed).toBeInViewport();
    const controls = width >= 1000 ? [programs, installed, refresh] : [installed, refresh];
    const positions = await Promise.all(controls.map(async item => {
      const {y,height} = (await item.boundingBox())!;
      return y+height/2;
    }));
    expect(Math.max(...positions)-Math.min(...positions)).toBeLessThan(2);
  }
  await expect(table.getByRole('button', { name: /^编辑 / })).toHaveCount(agents.length);
  const edit = table.getByRole('button', { name: '编辑 Codex' });
  const editor = page.getByRole('dialog', { name: '编辑 Codex', exact: true });
  const input = editor.getByLabel('普通会话启动命令');
  const original = (await (await page.request.get('/api/settings')).json()).settings.session_codex_command;
  const pi = table.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'Pi', exact: true }) });
  await expect(pi).toContainText('未安装');
  await expect(pi).toContainText('2026-12-29 19:51');
  for (const width of [1280, 320, 390]) {
    await checkToolbar(width);
    await expect(pi.getByRole('button', { name: '安装 Pi' })).toBeInViewport();
    const name = table.getByRole('rowheader', { name: 'openCode', exact: true });
    expect(await name.locator('span').first().evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el.lastChild!);
      return range.getClientRects().length;
    })).toBe(1);
    expect(await table.evaluate(el => el.scrollWidth <= el.parentElement!.clientWidth + 1)).toBe(true);
    await edit.click();
    await expect(input).toHaveValue(original);
    await input.fill('discarded');
    expect(await editor.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await editor.screenshot({ path: info.outputPath(`edit-${width}.png`) });
    await input.press('Escape');
    await expect(editor).toBeHidden();
    await expect(edit).toBeFocused();
    await platform.screenshot({ path: info.outputPath(`programs-${width}.png`) });
  }
  const editPi = pi.getByRole('button', { name: '编辑 Pi' });
  const piEditor = page.getByRole('dialog', { name: '编辑 Pi', exact: true });
  const piCommand = piEditor.getByLabel('普通会话启动命令');
  await editPi.click();
  await piCommand.fill('missing-fixture-pi');
  await piCommand.press('Enter');
  await expect(piEditor.getByRole('alert')).toContainText('程序路径无效');
  await piCommand.fill('managed-engine.cjs');
  await piCommand.press('Enter');
  await expect(piEditor).toBeHidden();
  await editPi.click();
  await expect(piCommand).toHaveValue('managed-engine.cjs');
  await piCommand.clear();
  await piCommand.press('Enter');
  await expect(piEditor).toBeHidden();
  await edit.click();
  await input.fill('codex --profile test --yolo');
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toBeHidden();
  await pi.getByRole('button', { name: '安装 Pi' }).press('Enter');
  await expect(pi).toContainText('已安装');
  await platform.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(table).toHaveAttribute('aria-busy', 'false');
  await expect(pi).toContainText('0.4.0-rc.1');
  await expect(table.getByRole('columnheader', { name: '操作' })).toHaveCount(1);
  await expect(table.getByRole('button', { name: '卸载 Codex' })).toBeDisabled();
  const update = pi.getByRole('button', { name: '更新 Pi' });
  const remove = pi.getByRole('button', { name: '卸载 Pi' });
  await expect(update).toBeInViewport();
  await expect(remove).toBeInViewport();
  await update.click();
  const progress = pi.getByRole('progressbar', { name: 'Pi 更新进度' });
  await expect(progress).toContainText('2/3 安装程序');
  await expect(table.getByRole('button', { name: '更新 Codex' })).toBeEnabled();
  await expect(remove).toHaveCount(0);
  for (const width of [1280, 320, 390]) {
    await checkToolbar(width);
    await expect(progress).toBeInViewport();
    expect(await table.evaluate(el => el.scrollWidth <= el.parentElement!.clientWidth + 1)).toBe(true);
    expect(await progress.evaluate(el => el.scrollWidth <= el.clientWidth + 1 &&
      el.children[0].getBoundingClientRect().right <= el.children[1].getBoundingClientRect().left + 1)).toBe(true);
    const status = await pi.getByRole('status').boundingBox();
    expect((await progress.boundingBox())!.x).toBeGreaterThan(status!.x + status!.width + 5);
    await platform.screenshot({ path: info.outputPath(`progress-${width}.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.reload();
  await page.getByTitle('My account', { exact: true }).click();
  await platform.getByRole('button', { name: 'Agent 配置', exact: true }).click();
  await programs.click();
  await expect(progress).toContainText('12s');
  await edit.click();
  await expect(input).toHaveValue('codex --profile test --yolo');
  await input.fill(original);
  await input.press('Enter');
  await expect(editor).toBeHidden();
  job.stage = 'verifying';
  await expect(progress).toContainText('3/3 验证结果');
  version = '0.4.0-rc.2';
  completed = true;
  running = false;
  await expect(progress).toHaveCount(0);
  await expect(update).toHaveCount(0);
  await expect(pi).not.toContainText('0.4.0-rc.1');
  page.once('dialog', dialog => dialog.dismiss());
  await remove.click();
  expect(requests).toEqual(['install', 'update']);
  page.once('dialog', dialog => dialog.accept());
  await remove.click();
  await expect(pi.getByRole('button', { name: '安装 Pi' })).toBeEnabled();
  expect(requests).toEqual(['install', 'update', 'uninstall']);
});
