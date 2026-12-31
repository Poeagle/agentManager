import { expect, test } from '@playwright/test';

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
  const capture = async (name: string) => {
    await page.evaluate(() => document.fonts.ready);
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await panel.screenshot({ path: info.outputPath(name + '.png') });
  };
  await capture('list');
  await expect(panel.getByRole('combobox')).toHaveCount(0);
  await button('添加配对').press('Enter');
  await capture('create');
  await button('已有配对码').click();
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await capture('join-' + width);
  }
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate((text) => navigator.clipboard.writeText(text), address + '\n' + code);
  await platform.getByLabel('配对码', { exact: true }).press('ControlOrMeta+v');
  await expect(platform.getByLabel('对方服务地址')).toHaveValue(address);
  await platform.getByLabel('对方设备备注').fill('Mac');
  await panel.getByRole('checkbox').check();
  await button('连接设备').click();
  await expect(panel.getByText('设计', { exact: true })).toBeVisible();
  await capture('paired');
  await button('添加配对').click();
  await platform.getByLabel('对方设备备注').fill('Studio');
  await panel.getByRole('checkbox').check();
  await button('生成配对码').click();
  await button('复制地址和配对码').click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(new URL(page.url()).origin + '\n' + code);
  await capture('invite-320');
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'midnight'));
  await capture('invite-dark');
  connected = true;
  await button('刷新状态').click();
  await expect(panel.getByText('测试', { exact: true })).toBeVisible();
  await expect(platform.getByLabel('一次性配对码')).toHaveCount(0);
});
