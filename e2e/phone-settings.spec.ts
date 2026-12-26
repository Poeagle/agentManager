import { touchScreen } from './phone-touch';
import { expect, test } from '@playwright/test';

for (const shell of [false, true]) {
  test.describe(shell ? 'Agents iOS' : 'Safari', () => {
    test.use({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
      userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148' + (shell ? ' AgentsMobile/2' : ''),
    });
    test('phone settings keeps authorized categories reachable without leaving the workspace', async ({
      page,
    }, info) => {
      const status = await (await page.request.get('/api/auth/status')).json();
      const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
        data: { username: 'e2e-admin', password: 'test-password' },
      });
      expect(auth.ok()).toBeTruthy();
      await page.request.put('/api/settings', {
        data: { settings: { statusline_prompted: 'true', app_theme: 'light' } },
      });
      await page.context().clearCookies();
      await page.goto('/');
      await expect(page.getByLabel('用户名')).toBeVisible();
      const change = page.getByRole('link', { name: '更改服务器' });
      await expect(change).toHaveCount(shell ? 1 : 0, { timeout: 2500 });
      await page.getByLabel('用户名').fill('e2e-admin');
      await page.getByLabel('密码', { exact: true }).fill('test-password');
      await page.getByRole('button', { name: '登录', exact: true }).tap();
      const tabs = page.getByRole('navigation', { name: '手机主导航' });
      await expect(tabs).toBeVisible({ timeout: 4000 });
      await tabs.getByRole('button', { name: '我的', exact: true }).tap();
      const dialog = page.getByRole('dialog', { name: '平台管理' });
      const nav = dialog.getByRole('navigation', { name: '平台管理分类' });
      await expect(nav).toBeVisible();
      const appearance = nav.getByRole('group', { name: '手机外观' });
      await expect(appearance).toBeVisible({ timeout: 1300 });
      await expect.soft(dialog.getByRole('heading', { name: '我的' })).toHaveCount(0, { timeout: 400 });
      await expect.soft(dialog.getByRole('button', { name: '关闭平台管理' })).toHaveCount(0, { timeout: 400 });
      expect.soft((await appearance.boundingBox())!.y).toBeLessThan(24);
      await page.screenshot({ path: info.outputPath('mine.png') });
      const html = page.locator('html');
      await appearance.getByRole('button', { name: '深色' }).tap();
      await expect(html).toHaveAttribute('data-theme', 'midnight');
      const refresh = nav.getByRole('button', { name: '刷新应用', exact: true });
      await expect(refresh).toBeInViewport({ ratio: 1, timeout: 1500 });
      expect((await refresh.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const address = page.url();
      await Promise.all([
        page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame(), timeout: 5000 }),
        refresh.tap(),
      ]);
      await expect(tabs.getByRole('button', { name: 'Agent', exact: true })).toHaveAttribute('aria-current', 'page');
      expect(page.url()).toBe(address);
      expect(await page.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type)).toBe('reload');
      await expect(html).toHaveAttribute('data-theme', 'midnight');
      await tabs.getByRole('button', { name: '我的', exact: true }).tap();
      await expect(appearance.getByRole('button', { name: '深色' })).toHaveAttribute('aria-pressed', 'true');
      await page.screenshot({ path: info.outputPath('night.png'), animations: 'disabled' });
      await appearance.getByRole('button', { name: '浅色' }).tap();
      await expect(html).toHaveAttribute('data-theme', 'light');
      await appearance.getByRole('button', { name: '跟随系统' }).tap();
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(html).toHaveAttribute('data-theme', 'midnight');
      await page.emulateMedia({ colorScheme: 'light' });
      await expect(html).toHaveAttribute('data-theme', 'light');
      const settings = nav.getByRole('button', { name: '平台设置', exact: true });
      await expect(settings).toBeInViewport({ ratio: 1, timeout: 2500 });
      expect((await settings.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await expect(change).toHaveCount(shell ? 1 : 0);
      if (shell) await expect(change).toHaveAttribute('href', 'agents-app://server');
      await page.screenshot({ path: info.outputPath('directory.png') });
      for (const name of [
        '平台设置',
        '我的账户',
        '权限管理',
        '用户监控',
        'Agent 配置',
        'Agent API',
        'agent-docs',
      ]) {
        await nav.getByRole('button', { name, exact: true }).tap();
        await expect(dialog.locator('.manager-navigation')).toBeHidden();
        const content = dialog.locator('.manager-content');
        await expect(content).toBeVisible();
        await expect(content.getByText('正在加载…', { exact: true })).toHaveCount(0);
        await expect(content).not.toBeEmpty();
        for (const width of [320, 390, 844]) {
          await page.setViewportSize({ width, height: width === 844 ? 390 : 780 });
          await expect
            .poll(() => content.evaluate((el) => el.scrollWidth - el.clientWidth), {
              message: name + ' ' + width,
              timeout: 2500,
            })
            .toBeLessThanOrEqual(1);
          await expect(dialog.getByRole('button', { name: '返回管理分类' })).toBeInViewport({ ratio: 1 });
          await expect(dialog.getByRole('button', { name: '关闭平台管理' })).toBeInViewport({ ratio: 1 });
          if (width === 390 && name === '平台设置')
            await page.screenshot({ path: info.outputPath('settings.png') });
        }
        await page.setViewportSize({ width: 390, height: 844 });
        const finger = touchScreen(page);
        try {
          if (name === '平台设置') {
            const input = await content.locator('input:visible').first().boundingBox();
            const y = input!.y + input!.height / 2;
            await finger.start([96, y]);
            await finger.move([215, y]);
            await finger.end();
            await expect(dialog).not.toHaveAttribute('data-swipe', '');
            await expect(content).toBeVisible();
            await finger.start([96, 25]);
            await finger.move([215, 25]);
            await expect(dialog).toHaveAttribute('data-swipe', '', { timeout: 700 });
            await expect(dialog.locator('.manager-navigation')).toBeVisible({ timeout: 1200 });
            await page.screenshot({ path: info.outputPath('settings-swipe.png') });
            await finger.move([100, 25]);
            await finger.end();
            await expect(dialog.locator('.manager-navigation')).toBeHidden();
            await expect(content).toBeVisible();
          }
          const x = shell ? 295 : 96;
          await finger.start([x, 25]);
          await finger.move([shell ? 366 : 220, 25]);
          await finger.end();
          await expect(nav).toBeVisible({ timeout: 2000 });
          await expect(content).toBeHidden();
          await expect(tabs.getByRole('button', { name: '我的' })).toHaveAttribute('aria-current', 'page');
        } finally {
          await finger.detach();
        }
      }
      await page.setViewportSize({ width: 390, height: 435 });
      await settings.scrollIntoViewIfNeeded();
      const offset = await nav.evaluate(el => el.scrollTop);
      expect(offset).toBeGreaterThan(0);
      await settings.tap();
      await expect(dialog.locator('.manager-content input').first()).toBeVisible();
      const finger = touchScreen(page);
      try {
        await finger.start([90, 155]);
        await finger.move([235, 155]);
        await finger.end();
        await expect(nav).toBeVisible({ timeout: 2000 });
        expect(await nav.evaluate(el => el.scrollTop)).toBe(offset);
      } finally {
        await finger.detach();
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(appearance).toBeVisible();
      await tabs.getByRole('button', { name: 'Agent', exact: true }).tap();
      await expect(dialog).toBeHidden();
      await expect(tabs).toBeVisible();
    });
  });
}

test.describe('phone development server stability', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test('skips the dev reload socket while keeping the workspace stream', async ({ page }) => {
    const status = await (await page.request.get('/api/auth/status')).json();
    const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
      data: { username: 'e2e-admin', password: 'test-password' },
    });
    expect(login.ok()).toBeTruthy();
    const sockets: string[] = [];
    page.on('websocket', (socket) => sockets.push(new URL(socket.url()).pathname));
    await page.goto('/');
    await expect(page.getByRole('navigation', { name: '手机主导航' })).toBeVisible();
    await expect.poll(() => sockets.includes('/api/stream')).toBe(true);
    expect(sockets).not.toContain('/');
  });
});

test('desktop development server keeps the live update socket', async ({ page }) => {
  const paths: string[] = [];
  page.on('websocket', (socket) => paths.push(new URL(socket.url()).pathname));
  await page.goto('/');
  await expect.poll(() => paths.includes('/')).toBe(true);
});
