import { expect, test } from '@playwright/test';

test('customer model key works outside an agent and is revoked from the narrow view', async ({
  page,
  playwright,
}) => {
  const { createServer } = await import('node:http');
  let calls = 0;
  const upstream = createServer((req, res) => {
    if (req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer fixture-model-service') {
      res.writeHead(400).end();
      return;
    }
    req.resume();
    calls++;
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        id: 'response-test',
        output: [],
        usage: { input_tokens: 700, output_tokens: 8, input_tokens_details: { cached_tokens: 300 } },
      }),
    );
  });
  const client = await playwright.request.newContext();
  try {
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
    const address = upstream.address();
    if (!address || typeof address === 'string') throw Error('Missing test port');
    const auth = await (await page.request.get('/api/auth/status')).json();
    expect(
      (
        await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
          data: { username: 'e2e-admin', password: 'test-password' },
        })
      ).ok(),
    ).toBeTruthy();
    const setup = '/api/agent-management/upstreams';
    const source = await page.request.put(setup, {
      data: {
        action: 'save_upstream',
        name: 'Customer fixture',
        baseUrl: 'http://127.0.0.1:' + address.port + '/v1',
      },
    });
    expect(source.ok()).toBeTruthy();
    const upstreamId = (await source.json()).upstreams.find(
      (a: { name: string }) => a.name === 'Customer fixture',
    ).id;
    const apiKey = await page.request.put(setup, {
      data: {
        action: 'save_key',
        name: 'Routing fixture',
        upstreamId,
        apiKey: 'fixture-model-service',
        fields: { protocol: 'responses', models: ['fixture-model'] },
      },
    });
    expect(apiKey.ok()).toBeTruthy();
    await page.goto('/');
    await page.getByTitle('My account').click();
    await page.getByRole('button', { name: 'Agent 配置' }).click();
    await page.getByRole('tab', { name: '客户 Key' }).click();
    const panel = page.getByRole('region', { name: '客户模型服务' });
    const label = await panel.getByRole('option', { name: /Routing fixture/ }).textContent();
    await panel.getByRole('combobox').selectOption({ label: label! });
    await panel.getByRole('button', { name: '创建客户 Key' }).click();
    const form = page.getByRole('dialog', { name: '创建客户 Key' });
    await form.getByLabel('客户 / Key 名称').fill('integration customer');
    await form.getByRole('checkbox', { name: /我已确认/ }).check();
    await form.getByRole('button', { name: '创建', exact: true }).click();
    const created = page.getByRole('dialog', { name: '客户 Key 已创建' });
    const base = await created.getByLabel('地址', { exact: true }).inputValue();
    expect(new URL(base).origin).toBe('http://127.0.0.1:' + (process.env.E2E_API_PORT || 43110));
    const headers = {
      authorization: 'Bearer ' + (await created.getByLabel('密钥', { exact: true }).inputValue()),
    };
    await created.getByRole('button', { name: '完成' }).click();
    expect((await client.get(base + '/models', { headers })).ok()).toBeTruthy();
    const send = () =>
      client.post(base + '/responses', { headers, data: { model: 'fixture-model', input: 'hello' } });
    expect((await send()).status()).toBe(200);
    await panel.getByRole('button', { name: '刷新' }).click();
    const row = panel.getByRole('row').filter({ hasText: 'integration customer' });
    await expect(row).toContainText('700');
    await expect(row).toContainText('300');
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(panel.getByRole('button', { name: '创建客户 Key' })).toBeVisible();
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
    await row.getByRole('button', { name: '撤销' }).click();
    await page.getByRole('button', { name: '确认撤销' }).click();
    await expect(row).toContainText('已撤销');
    expect((await send()).status()).toBe(401);
    expect(calls).toBe(1);
    await page.request.put(setup, { data: { action: 'delete_key', id: (await apiKey.json()).keyId } });
    await page.request.put(setup, { data: { action: 'delete_upstream', id: upstreamId } });
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await client.dispose();
  }
});
