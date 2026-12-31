import { expect, test } from './settings-fixture';

test('manage connected agents separately and paste an invitation on narrow screens', async ({ page }, info) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBe(true);
  await page.request.put('/api/settings', {
    data: { settings: { statusline_prompted: 'true', app_theme: 'light' } },
  });
  const online = {
    link_id: 'first',
    label: 't1',
    tab_id: 'local',
    status: 'online',
    direction: 'inbound',
    remote_tab_id: 'remote',
    remote_name: '审美',
    remote_engine: 'freehand',
  };
  const code = '00000000-0000-4000-8000-000000000001.' + 'x'.repeat(43);
  const address = 'https://octoally.example.com';
  let joined = false;
  let invited = false;
  let connected = false;
  await page.route('**/api/remote-instances', (route) => {
    if (route.request().method() === 'POST') {
      if (!route.request().postDataJSON().join) {
        invited = true;
        return route.fulfill({ json: { link_id: 'third', code } });
      }
      expect(route.request().postDataJSON()).toEqual({
        label: 'Mac',
        tab_id: 'local',
        trust: true,
        join: { address, code },
      });
      joined = true;
      return route.fulfill({ json: { link_id: 'second' } });
    }
    const links = [online];
    if (joined) links.push({ ...online, link_id: 'second', label: 'Mac', remote_name: '设计' });
    if (invited)
      links.push({
        ...online,
        link_id: 'third',
        label: 'Studio',
        status: connected ? 'online' : 'pairing',
        remote_engine: connected ? 'freehand' : '',
        remote_tab_id: connected ? 'third-remote' : '',
        remote_name: connected ? '测试' : '',
      });
    return route.fulfill({ json: { agents: [{ id: 'local', project: 'OctoAlly', name: 'UI' }], links } });
  });
  await page.goto('/');
  await page.getByTitle('My account', { exact: true }).click();
  const platform = page.getByRole('dialog', { name: '平台管理', exact: true });
  const button = (name: string) => platform.getByRole('button', { name, exact: true });
  await button('平台设置').click();
  await button('远程实例').click();
  await expect(platform.getByText('在线', { exact: true })).toBeVisible();
  const panel = platform.locator('.remote-panel');
  const table = panel.getByRole('table', { name: '远程连接' });
  const form = page.getByRole('dialog', { name: '添加连接', exact: true });
  const detail = page.getByRole('dialog', { name: '连接详情', exact: true });
  async function checkList(count: number) {
    await expect(table.locator('tbody tr')).toHaveCount(count);
    const widths = await table.evaluate((el) => {
      const content = el.closest('.settings-panel-content')!;
      const style = getComputedStyle(content);
      return {
        table: el.clientWidth,
        available: content.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      };
    });
    expect(Math.abs(widths.available - widths.table)).toBeLessThanOrEqual(3);
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
  async function checkCenter() {
    const offset = await form.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return Math.max(
        Math.abs(r.left + r.right - innerWidth),
        Math.abs(r.top + r.bottom - innerHeight),
        el.scrollWidth - el.clientWidth,
      );
    });
    expect(offset).toBeLessThanOrEqual(2);
  }
  await checkList(1);
  await panel.screenshot({ path: info.outputPath('list.png') });
  await button('添加连接').press('Enter');
  await checkCenter();
  await page.keyboard.press('Escape');
  await expect(form).toHaveCount(0);
  await expect(button('添加连接')).toBeFocused();
  await button('添加连接').click();
  await page.screenshot({ path: info.outputPath('create.png') });
  await form.getByRole('button', { name: '已有配对码' }).click();
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await checkCenter();
    await checkList(1);
    await form.screenshot({ path: info.outputPath('join-' + width + '.png') });
  }
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate((text) => navigator.clipboard.writeText(text), address + '\n' + code);
  await form.getByLabel('配对码', { exact: true }).press('ControlOrMeta+v');
  await expect(form.getByLabel('对方服务地址')).toHaveValue(address);
  await form.getByLabel('对方设备备注').fill('Mac');
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: '连接设备' }).click();
  await expect(form).toHaveCount(0);
  await expect(table.getByText('设计', { exact: true })).toBeVisible();
  await checkList(2);
  await expect(table.locator('tbody tr').first()).toContainText('设计');
  await panel.screenshot({ path: info.outputPath('paired.png') });
  await button('添加连接').click();
  await form.getByLabel('对方设备备注').fill('Studio');
  await form.getByRole('checkbox').check();
  await form.getByRole('button', { name: '生成配对码' }).click();
  await detail.getByRole('button', { name: '复制地址和配对码' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(new URL(page.url()).origin + '\n' + code);
  await detail.screenshot({ path: info.outputPath('invite-320.png') });
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'midnight'));
  await detail.screenshot({ path: info.outputPath('invite-dark.png') });
  await detail.getByRole('button', { name: '关闭连接详情' }).click();
  connected = true;
  await button('刷新状态').click();
  await expect(table.getByText('测试', { exact: true })).toBeVisible();
  await checkList(3);
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await panel.screenshot({ path: info.outputPath('connections.png') });
  await table.getByRole('row').filter({ hasText: '测试' }).getByRole('button', { name: '详情' }).click();
  await expect(detail.getByLabel('一次性配对码')).toHaveCount(0);
  await expect(detail).toContainText('third-remote');
});
