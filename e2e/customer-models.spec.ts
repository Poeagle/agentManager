import { expect, test, type Locator } from '@playwright/test';

async function expectCentered(dialog: Locator) {
  await expect(dialog).toBeVisible();
  expect(
    await dialog.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return (
        Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2) < 2 &&
        Math.abs(rect.top + rect.height / 2 - window.innerHeight / 2) < 2
      );
    }),
  ).toBe(true);
}

test('customer model key works outside an agent and is revoked from the narrow view', async ({
  page,
  playwright,
}, info) => {
  const { createServer } = await import('node:http');
  let calls = 0;
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY9sAAAAASUVORK5CYII=';
  let receivedImage = false;
  let receivedHeaders: string[] = [];
  const upstream = createServer(async (req, res) => {
    if (req.url !== '/v1/responses' || req.headers.authorization !== 'Bearer fixture-model-service') {
      res.writeHead(400).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    calls++;
    receivedHeaders = req.rawHeaders;
    const { input, stream } = JSON.parse(body);
    if (input === 'disconnect after receipt') {
      res.destroy();
      return;
    }
    if (Array.isArray(input)) receivedImage = input.at(-1)?.output?.[0]?.image_url === image;
    const response = {
      id: 'response-test',
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'output_text', text: '**成功** 接收 ![external](https://example.invalid/image)' },
          ],
        },
      ],
      usage: { input_tokens: 700, output_tokens: 8, input_tokens_details: { cached_tokens: 300 } },
    };
    if (!stream) {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"type":"response.created"}\n\n');
    res.write('data: {"type":"response.output_text.delta","delta":"成功"}\n\n');
    res.end('data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n');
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
    await page.getByRole('tab', { name: '模型 API' }).click();
    const panel = page.getByRole('region', { name: '模型 API 服务' });
    await panel.getByRole('button', { name: '创建 API Key' }).click();
    const form = page.getByRole('dialog', { name: '创建 API Key' });
    const label = await form.getByRole('option', { name: /Customer fixture/ }).textContent();
    await form.getByLabel('上游账号').selectOption({ label: label! });
    await expect(form.getByLabel('转发方式')).toHaveCount(0);
    await form.getByText('使用限制').click();
    await form.getByLabel('并发上限').fill('2');
    await form.getByLabel('Key 名称').fill('integration customer');
    await expect(form.getByRole('checkbox', { name: /我已确认/ })).toHaveCount(0);
    await form.getByRole('button', { name: '创建', exact: true }).click();
    const created = page.getByRole('dialog', { name: 'API Key 已创建' });
    const base = await created.getByLabel('地址', { exact: true }).inputValue();
    expect(new URL(base).origin).toBe('http://127.0.0.1:' + (process.env.E2E_API_PORT || 43110));
    expect(new URL(base).pathname).toBe('/api/v1');
    expect(await created.getByLabel('密钥', { exact: true }).inputValue()).toMatch(/^sk-octo-•{8}[\w-]{4}$/);
    await created.getByRole('button', { name: '显示 API Key' }).click();
    const headers = {
      authorization: 'Bearer ' + (await created.getByLabel('密钥', { exact: true }).inputValue()),
    };
    await created.getByRole('button', { name: '完成' }).click();
    const detection = await page.request.post(setup + '/detect', {
      data: { baseUrl: base, apiKey: headers.authorization.slice(7) },
    });
    expect(detection.status()).toBe(200);
    expect((await detection.json()).protocol).toBe('responses');
    expect(calls).toBe(0);
    const send = () =>
      client.post(base + '/responses', {
        headers: { ...headers, 'user-agent': 'codex_cli_rs/1.0' },
        data: {
          model: 'fixture-model',
          stream: true,
          service_tier: 'auto',
          instructions: '回答时请保留 Markdown 标记。' + '这是用于核对长文本折叠的示例指令。'.repeat(22) + '文本末尾',
          input: [
            { role: 'user', content: 'hello **world**' },
            { role: 'assistant', content: '你好，有什么可以帮你的？' },
            { role: 'user', content: [{ type: 'input_text', text: '请把上面的问候翻译成中文，并保留原文。' }] },
          ],
        },
      });
    expect((await send()).status()).toBe(200);
    await page.route('**/api/agent-management/customer-keys', route => route.fulfill({status:500,body:''}), {times:1});
    await panel.getByRole('button', { name: '刷新' }).click();
    const row = panel.getByRole('row').filter({ hasText: 'integration customer' });
    await expect(row).toContainText('700');
    await expect(row).toContainText('300');
    await expect(row).toContainText('缓存率 42.86%');
    await row.getByRole('button', { name: '详情' }).click();
    const details = page.getByRole('dialog', { name: 'Key 详情' });
    await expect(details.getByText('2', { exact: true })).toBeVisible();
    await expect(details).toContainText('42.86%');
    await expect(details.getByRole('table')).toHaveCount(0);
    await expect(details.getByText(base, { exact: true })).toBeVisible();
    expect(
      (await details.locator('.ck-access code').last().textContent()) ===
        'sk-octo-••••••••' + headers.authorization.slice(-4),
    ).toBe(true);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      expect(
        await details.evaluate((el) =>
          [el, ...el.querySelectorAll('.ck-detail,.ck-access code')].every(
            (n) => n.scrollWidth <= n.clientWidth + 1,
          ),
        ),
      ).toBe(true);

      await expectCentered(details);
      await details.screenshot({ path: info.outputPath('key-details-' + width + '.png') });
    }
    await details.getByRole('button', { name: '显示 API Key' }).click();
    await expect
      .poll(
        async () =>
          'Bearer ' + (await details.locator('.ck-access code').last().textContent()) ===
          headers.authorization,
      )
      .toBe(true);
    await details.getByRole('button', { name: '隐藏 API Key' }).click();
    expect((await details.textContent())?.includes(headers.authorization.slice(7))).toBe(false);
    await details.getByRole('button', { name: '调用记录' }).click();
    const logs = page.getByRole('dialog', { name: /调用记录/ });
    await expectCentered(logs);
    await expect(panel).toBeVisible();
    await expect(details).toHaveCount(0);
    const records = logs.getByRole('table', { name: '逐次调用记录' });
    await expect(records).toContainText('fixture-model');
    await expect(records.getByText('Codex', { exact: true })).toBeVisible();
    await expect(records).toContainText('700');
    await expect(records).toContainText('42.86%');
    await expect(records).not.toContainText('hello');
    await expect(records.getByRole('button', { name: /^筛选会话 P-/ })).toBeVisible();
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expectCentered(logs);
      expect(await records.evaluate((el) => el.scrollWidth <= el.parentElement!.clientWidth + 1)).toBe(true);
      await logs.screenshot({ path: info.outputPath('logs-' + width + '.png') });
      await records.getByRole('button', { name: '详情' }).click();
      const dialog = page.getByRole('dialog', { name: '调用详情' });
      await expect(dialog.getByRole('tab', { name: '原始请求' })).toHaveAttribute('aria-selected', 'true');
      await expect(dialog.locator('pre')).toContainText('hello **world**');
      await expect(dialog).toContainText('codex_cli_rs/1.0');
      await expect(dialog).toContainText('service_tier');
      await expect(dialog).toContainText('/api/v1/responses');
      await expect(dialog).toContainText('[REDACTED]');
      await expect(dialog).not.toContainText(/调用概览|查看原文|模型输出|sk-octo-/);
      await expectCentered(dialog);
      const pane = dialog.getByRole('tabpanel');
      expect(await pane.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await dialog.screenshot({ path: info.outputPath('dialog-' + width + '.png') });
      const toggle = (name: string) => dialog.getByRole('button', { name, exact: true }).click();
      await expect(dialog).not.toContainText('文本末尾');
      await toggle('展开 instructions');
      await expect(dialog).toContainText('文本末尾');
      await toggle('收起 instructions');
      await toggle('收起请求头');
      await dialog.getByRole('button', { name: '收起 input 第 1 项' }).locator('svg').click();
      await expect(dialog).not.toContainText('hello **world**');
      await expect(dialog).toContainText('你好，有什么');
      await toggle('收起 input');
      await expect(dialog).not.toContainText('你好，有什么');
      await toggle('展开 input');
      await expect(dialog).not.toContainText('hello **world**');
      await page.mouse.move(1, 1);
      await dialog.screenshot({ path: info.outputPath('folded-' + width + '.png') });
      await toggle('展开请求头');
      await pane.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await dialog.getByRole('tab', { name: '转发内容' }).click();
      await expect(dialog.locator('pre')).toContainText('"store": false');
      await expect(dialog).not.toContainText(/codex_cli_rs|fixture-model-service|service_tier/);
      await expect(dialog).toContainText('/v1/responses');
      const headers = await dialog.locator('.ck-headers > div').allTextContents();
      expect(headers).toEqual(receivedHeaders.flatMap((name, i) => i % 2 ? [] : [
        name + ': ' + (name.toLowerCase() === 'authorization' ? '[REDACTED]' : receivedHeaders[i + 1]),
      ]));
      expect(await pane.evaluate(el => el.scrollTop === 0 && el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await dialog.screenshot({ path: info.outputPath('forward-' + width + '.png') });
      await toggle('全部收起');
      await expect(dialog).not.toContainText('hello **world**');
      await toggle('全部展开');
      await expect(dialog).toContainText('hello **world**');
      await expect(dialog).toContainText('文本末尾');
      await dialog.getByRole('tab', { name: '转发内容' }).focus();
      await page.keyboard.press('ArrowLeft');
      await expect(dialog).not.toContainText('hello **world**');
      await expect(dialog).not.toContainText('文本末尾');
      await expect(dialog).toContainText('codex_cli_rs/1.0');
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    }
    await logs.getByRole('button', { name: '按 IP 汇总' }).click();
    const table = logs.getByRole('table', { name: '按 IP 统计调用' });
    await expect(table.getByRole('row').last()).toContainText('127.0.0.1');
    expect((await table.getByRole('row').last().getByRole('cell').allTextContents()).slice(1, 5)).toEqual([
      '1',
      '1',
      '1',
      'fixture-model',
    ]);
    expect(await table.evaluate((node) => node.scrollWidth <= node.parentElement!.clientWidth + 1)).toBe(
      true,
    );
    await page.keyboard.press('Escape');
    await expect(logs).toHaveCount(0);
    await expectCentered(details);
    await page.keyboard.press('Escape');
    await expect(details).toHaveCount(0);
    await expect(row.getByRole('button', { name: '删除' })).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(panel.getByRole('button', { name: '创建 API Key' })).toBeVisible();
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
    await row.getByRole('button',{name:'编辑'}).click();
    const editor=page.getByRole('dialog',{name:'编辑 API Key'});
    await expectCentered(editor);
    await expect(editor.getByLabel('上游账号')).toBeDisabled();
    await expect(editor.getByLabel('Key 名称')).toHaveValue('integration customer');
    await expect(editor.getByLabel('并发上限')).toHaveValue('2');
    await editor.getByLabel('每日请求上限').fill('5');
    await editor.getByLabel('每日 Token 上限').fill('708');
    await editor.getByLabel('每日金额上限').fill('1.2');
    expect(await editor.evaluate((el)=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
    await editor.getByRole('button',{name:'保存'}).click();
    await expect(editor.getByRole('alert')).toContainText('缺少美元价格');
    await editor.getByLabel('每日金额上限').clear();
    await editor.getByRole('button',{name:'保存'}).click();
    await expect(row).toContainText('Token 达限');
    expect((await send()).status()).toBe(429);
    await row.getByRole('button',{name:'编辑'}).click();
    await expect(editor.getByLabel('每日 Token 上限')).toHaveValue('708');
    await editor.getByLabel('每日 Token 上限').clear();
    await editor.getByRole('button',{name:'保存'}).click();
    await expect(row).toContainText('有效');
    const post = (input: unknown) => client.post(base + '/responses', {
      headers, data: { model: 'fixture-model', input },
    });
    const withImage = (image_url: string) => [
      { role: 'user', content: 'inspect' },
      { type: 'function_call', name: 'view_image', call_id: 'call1', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call1', output: [{ type: 'input_image', image_url }] },
    ];
    expect((await post(withImage('https://example.invalid/image'))).status()).toBe(400);
    expect(calls).toBe(1);
    // Consecutive tool calls replay the prior image and the whole transcript.
    const history = [
      ...withImage(image),
      { type: 'function_call', name: 'read', call_id: 'call2', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call2', output: 'a'.repeat(4 * 1024 * 1024) },
      { type: 'function_call', name: 'view_image', call_id: 'call3', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call3', output: [{ type: 'input_image', image_url: image }] },
    ];
    expect((await post(history)).status()).toBe(200);
    expect(receivedImage).toBe(true);
    expect((await post('disconnect after receipt')).status()).toBe(502);
    await row.getByRole('button', { name: '调用记录' }).click();
    await expect(logs.locator('tbody').getByText('未收到响应头')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(logs).toHaveCount(0);
    await row.getByRole('button', { name: '作废' }).click();
    await page.getByRole('button', { name: '确认作废' }).click();
    await expect(row).toContainText('已作废');
    expect((await send()).status()).toBe(401);
    expect(calls).toBe(3);
    const remove = row.getByRole('button', { name: '删除' });
    await remove.click();
    const confirm = page.getByRole('dialog', { name: '删除 API Key' });
    await expectCentered(confirm);
    await expect(confirm).toContainText('integration customer');
    await expect(confirm).toContainText('调用记录');
    await confirm.getByRole('button', { name: '取消' }).click();
    await remove.click();
    await confirm.getByRole('button', { name: '确认删除' }).click();
    await expect(row).toHaveCount(0);
    await page.request.put(setup, { data: { action: 'delete_key', id: (await apiKey.json()).keyId } });
    await page.request.put(setup, { data: { action: 'delete_upstream', id: upstreamId } });
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    await client.dispose();
  }
});

test('manual keys stay separate from active connections and forwarding history on desktop and phone', async ({
  page,
}, info) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect(
    (
      await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
        data: { username: 'e2e-admin', password: 'test-password' },
      })
    ).ok(),
  ).toBeTruthy();
  let populated = false;
  const accounts = ['Codex · 测试账号', 'Grok · 示例账号', '研发平台 / 项目组', '开放平台 / 推理服务'].map(
    (name, i) => ({
      id: 'source-' + i,
      name,
      enabled: true,
      kind: ['Codex', 'Grok', 'API', 'API'][i],
      models: (i ? ['demo-model'] : ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-6-mini']).map(
        (model) => ({ model, protocol: 'responses' }),
      ),
      base_url: 'http://127.0.0.1:42020/api/v1',
    }),
  );
  const keys = ['北区研发团队', '移动端联调', '数据分析服务'].map((name, i) => ({
    id: 'key-' + i,
    can_restore: true,
    account: 'source-' + (2 + (i % 2)),
    name,
    models: ['demo-model'],
    today: [42, 100, 0][i],
    concurrency_limit: 2,
    daily_limit: 100,
    requests: 1501,
    receipts: 1501,
    input_tokens: 32412,
    cached_tokens: 25250,
    output_tokens: 945,
    expires_at: Date.now() + 864000000,
    revoked_at: i === 2 ? Date.now() : null,
    last_used_at: null,
  }));
  let connected = true;
  const internal_keys = accounts.map((a, i) => ({
    ...keys[0],
    id: 'internal-' + a.id,
    account: a.id,
    base_url: a.base_url,
    requests: i === 3 ? 0 : 1501,
    agents: i ? [] : ['Pi', 'OpenCode'].map((agent_id) => ({ agent_id, model: 'demo-model' })),
  }));
  await page.route('**/api/agent-management/customer-keys', (r) =>
    r.fulfill({ json: { accounts, internal_keys: connected ? [internal_keys[0]] : [],
      internal_usage:internal_keys.filter(k=>k.requests>0), keys: populated ? keys : [], local_only: true } }),
  );
  await page.setViewportSize({ width: 1360, height: 790 });
  await page.goto('/');
  await page.getByTitle('My account').click();
  await page.getByRole('button', { name: 'Agent 配置' }).click();
  await page.getByRole('tab', { name: '模型 API' }).click();
  const panel = page.getByRole('region', { name: '模型 API 服务' });
  await expect(panel.getByText('暂无 API Key')).toBeVisible();
  const capture = async (name: string) => {
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: info.outputPath(name + '.png') });
    expect(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
  };
  await capture('empty');
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await capture('empty-light');
  await expect(panel.getByRole('table')).toHaveCount(0);
  const connections = panel.getByRole('button', {name:'内部连接 2'});
  await connections.click();
  const linked = page.getByRole('dialog',{name:'内部连接'});
  await expect(linked.getByText('OpenCode')).toBeVisible();
  await expect(linked.getByText('Pi')).toBeVisible();
  await expect(linked).not.toContainText('Grok');
  await expect(linked.getByRole('button', { name: '作废' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await panel.getByRole('button', { name: '创建 API Key' }).click();
  const form = page.getByRole('dialog', { name: '创建 API Key' });
  const account = form.getByLabel('上游账号');
  await expect(account).toHaveValue('source-0');
  await expect(form.getByRole('checkbox', { name: 'gpt-6.3-astra' })).toBeChecked();
  await expect(form.getByLabel('每日请求上限')).toBeHidden();
  await form.getByLabel('Key 名称').fill('项目联调');
  await form.getByLabel('gpt-6.2-sol').check();
  await form.screenshot({ path: info.outputPath('create-light.png') });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await form.screenshot({ path: info.outputPath('create-dark.png') });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  await form.getByRole('button', { name: '全选' }).click();
  await expect(form.getByRole('checkbox', { checked: true })).toHaveCount(4);
  await account.selectOption('source-1');
  await expect(form.getByLabel('demo-model')).toBeChecked();
  await expect(form.getByLabel('Key 名称')).toHaveValue('项目联调');
  await account.selectOption('source-0');
  await expect(form.getByRole('checkbox', { checked: true })).toHaveCount(1);
  await form.getByText('使用限制').click();
  await expect(form.getByLabel('每日请求上限')).toHaveValue('100');
  await expect(form.getByLabel('并发上限')).toHaveValue('4');
  await expect(form.getByLabel('有效天数')).toHaveValue('30');
  await form.getByLabel('并发上限').fill('2');
  await form.getByText('使用限制').click();
  await expect(form).toContainText('并发 2');
  await page.setViewportSize({ width: 390, height: 844 });
  await form.getByText('使用限制').click();
  await form.screenshot({ path: info.outputPath('create-phone.png') });
  expect(await form.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy();
  await form.getByRole('button', { name: '取消' }).click();
  await page.setViewportSize({ width: 1360, height: 790 });
  populated = true;
  await panel.getByRole('button', { name: '刷新' }).click();
  await expect(panel.getByText('北区研发团队')).toBeVisible();
  await capture('list');
  await page.route('**/customer-keys/key-0/clients', (route) =>
    route.fulfill({
      json: {
        clients: Array.from({ length: 7 }, (_, i) => ({
          ip: '192.168.0.' + (i + 10),
          today: 7 - i,
          requests: 90 - i,
          probes: i,
          last_model: 'demo-model',
          last_seen: Date.now() - i * 60000,
        })),
        unattributed: 892,
      },
    }),
  );
  await page.route('**/customer-keys/key-0/calls*', (route) => {
    expect(new URL(route.request().url()).searchParams.get('view')).toBe('table');
    return route.fulfill({
      json: {
        can_view_content: true,
        next_cursor: null,
        calls: Array.from({ length: 16 }, (_, i) => ({
          id: 54 - i,
          client_agent: i === 0 || i === 15 ? 'OpenCode' : i === 1 ? null : 'Pi',
          cache_session: i === 0 || i === 15 ? 'S-123456abcdef' : 'P-567890abcdef',
          started_at: Date.now() - i * 95000,
          ip: i === 15 ? '192.168.0.90' : '192.168.0.' + (12 + i),
          model: i % 2 ? 'gpt-6.3-astra' : 'deepseek-flash',
          protocol: i % 2 ? 'responses' : 'chat/completions',
          stream: true,
          status: i === 2 || i === 3 ? 'failed' : 'success',
          failure_stage: i === 3 ? 'connect_reset' : null,
          http_status: i === 2 ? 429 : i === 3 ? null : 200,
          duration_ms: i === 2 ? 83 : 4200 + i * 718,
          first_token_ms: i === 2 || i === 3 ? null : 327 + i * 68,
          tokens_per_second: i === 2 || i === 3 ? null : 62.4 + i * 4,
          input_tokens: i === 2 || i === 3 ? null : 2406 + i * 173,
          cached_tokens: i === 2 || i === 3 ? null : 1024,
          output_tokens: i === 2 || i === 3 ? null : 241 + i * 64,
          reasoning_tokens: null,
          has_content: true,
        })),
      },
    });
  });
  await panel.getByText('北区研发团队').click();
  const details = page.getByRole('dialog', { name: 'Key 详情' });
  await expect(details.getByRole('button', { name: '补录原 Key' })).toBeVisible();
  await expect(details.getByText(/旧版未保存原文/)).toBeVisible();
  await details.getByRole('button', { name: '补录原 Key' }).click();
  await expect(details.getByLabel('原 API Key')).toHaveAttribute('type', 'password');
  await details.getByRole('button', { name: '取消' }).click();
  await expect(details.getByRole('button', { name: '显示 API Key' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await panel
    .getByRole('row')
    .filter({ hasText: '北区研发团队' })
    .getByRole('button', { name: '调用记录' })
    .click();
  const logs = page.getByRole('dialog', { name: /调用记录/ });
  await expectCentered(logs);
  await expect(panel).toBeVisible();
  await expect(logs.getByText('62.4')).toBeVisible();
  await expect(logs.getByText('上游 HTTP 429')).toBeVisible();
  await expect(logs.locator('tbody').getByText('建连时断开', { exact: true })).toBeVisible();
  await logs.screenshot({ path: info.outputPath('records.png') });
  await logs.getByRole('button', { name: '下一页记录' }).click();
  await expect(logs.getByText('192.168.0.90')).toBeVisible();
  await logs.getByRole('button', { name: '上一页记录' }).click();
  await expect(logs.getByText('192.168.0.12')).toBeVisible();
  await logs.getByRole('button', { name: '筛选会话 S-123456abcdef' }).click();
  await expect(logs.locator('tbody tr')).toHaveCount(2);
  await expect(logs.getByText('192.168.0.90')).toBeVisible();
  await logs.getByRole('button', { name: '清空筛选' }).click();
  await expect(logs.locator('thead .smart-table-filter svg')).toHaveCount(18);
  await expect(logs.locator('thead .smart-table-sort svg')).toHaveCount(18);
  await logs.getByRole('button', { name: '筛选Agent' }).click();
  const agentFilter = page.getByRole('dialog', { name: 'Agent筛选' });
  await agentFilter.getByRole('checkbox', { name: 'OpenCode' }).check();
  await agentFilter.getByRole('button', { name: '筛选' }).click();
  await expect(logs.locator('tbody tr')).toHaveCount(2);
  await expect(logs.getByText('192.168.0.90')).toBeVisible();
  await logs.getByRole('button', { name: '清空筛选' }).click();
  await logs.getByRole('button', { name: '输入排序', exact:true }).click();
  await logs.getByRole('button', { name: '输入排序', exact:true }).click();
  await expect(logs.locator('tbody tr').first()).toContainText('192.168.0.90');
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(logs.locator('tbody tr').first().getByText('OpenCode')).toBeVisible();
  expect(await logs.locator('tbody tr').first().evaluate(row => row.scrollWidth <= row.clientWidth + 1)).toBe(true);
  await logs.getByRole('button', { name: '筛选状态' }).click();
  const statusFilter=page.getByRole('dialog',{name:'状态筛选'});
  await statusFilter.getByRole('checkbox',{name:'失败'}).check();
  await statusFilter.getByRole('button',{name:'筛选'}).click();
  await expect(logs.locator('tbody tr')).toHaveCount(2);
  await expect(logs.getByText('上游 HTTP 429')).toBeVisible();
  await logs.getByRole('button', { name: '筛选上游结果' }).click();
  const upstreamFilter = page.getByRole('dialog', { name: '上游结果筛选' });
  await upstreamFilter.getByRole('checkbox', { name: '建连时断开' }).check();
  await upstreamFilter.getByRole('button', { name: '筛选' }).click();
  await expect(logs.locator('tbody tr')).toHaveCount(1);
  await expect(logs.locator('tbody').getByText('建连时断开', { exact: true })).toBeVisible();
  await logs.getByRole('button', { name: '缓存率排序' }).click();
  await expect(logs.getByRole('columnheader',{name:/缓存率/})).toHaveAttribute('aria-sort','ascending');
  await logs.getByRole('button',{name:'筛选缓存率'}).click();
  await expect(page.getByRole('dialog',{name:'缓存率筛选'})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(logs).toBeVisible();
  await page.setViewportSize({ width: 1360, height: 790 });
  await logs.getByRole('button', { name: '按 IP 汇总' }).click();
  await expect(logs.getByText('192.168.0.10')).toBeVisible();
  await logs.screenshot({ path: info.outputPath('sources-light.png') });
  await logs.getByRole('button', { name: '下一页来源' }).click();
  await expect(logs.getByText('192.168.0.16')).toBeVisible();
  await logs.getByRole('button', { name: /关闭调用记录/ }).click();
  const search = panel.getByRole('searchbox');
  await expect(panel.locator('tbody tr')).toHaveCount(3);
  await expect(panel.getByLabel('筛选类型')).toHaveCount(0);
  await search.fill('北区');
  await expect(panel.getByText('移动端联调')).toHaveCount(0);
  await search.clear();
  await panel.getByLabel('筛选状态').selectOption({ label: '已作废' });
  await expect(panel.getByText('北区研发团队')).toHaveCount(0);
  await panel.getByLabel('筛选状态').selectOption('');
  await page.setViewportSize({ width: 390, height: 844 });
  await capture('phone');
  await expect(panel.getByRole('table')).toHaveCount(1);
  await expect(panel.getByRole('button', { name: '复制地址' }).first()).toBeVisible();
  await connections.click();
  await expect(linked.getByText('OpenCode')).toBeVisible();
  expect(await linked.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
  await page.keyboard.press('Escape');
  connected = false;
  await panel.getByRole('button',{name:'刷新'}).click();
  await expect(connections).toHaveCount(0);
  await expect(panel.locator('tbody tr')).toHaveCount(3);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1360,height:790});
  await page.getByRole('button',{name:'Usage',exact:true}).click();
  await page.getByRole('dialog',{name:'全局分析'}).getByRole('button',{name:'账号管理'}).click();
  await page.getByRole('tab',{name:'内部转发'}).click();
  const history=page.getByRole('table',{name:'内部转发用量'});
  await expect(history.locator('tbody tr')).toHaveCount(3);
  await expect(history.getByRole('columnheader',{name:'方向'})).toBeVisible();
  await expect(history.getByRole('cell',{name:'Agent → 上游'})).toHaveCount(3);
  await expect(history).toContainText('Grok · 示例账号');
  await expect(history).not.toContainText('开放平台');
  await expect(history).toContainText('77.90%');
  await expect(history).toContainText('32.41K');
  await page.screenshot({path:info.outputPath('usage.png')});
  await page.setViewportSize({width:320,height:844});
  const usage = page.getByRole('dialog',{name:'Usage'});
  expect(await usage.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
});

test.describe('phone call preview', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 393, height: 852 } });

  test('shows the retained legacy prefix verbatim and indicates missing forwarding data on mobile', async ({ page }, info) => {
    const auth = await (await page.request.get('/api/auth/status')).json();
    expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
      data: { username: 'e2e-admin', password: 'test-password' },
    })).ok()).toBeTruthy();
    await page.request.put('/api/settings', { data: { settings: { app_theme: 'light', statusline_prompted: 'true' } } });
    const model = 'demo-model';
    const calls = {
      id: 1, model, ip: '192.0.2.10', started_at: Date.UTC(2026, 11, 30, 0, 19, 33),
      client_agent: 'Codex', cache_session: 'S-123456abcdef', status: 'success', http_status: 200,
      protocol: 'responses', stream: true, admission_ms: 1, gateway_ms: 8, upstream_headers_ms: 1220,
      first_event_ms: 1267, first_token_ms: 1331, duration_ms: 21580,
      input_tokens: 24300, cached_tokens: 24015, output_tokens: 1106, reasoning_tokens: 0, has_content: true,
    };
    const path = '**/api/agent-management/customer-keys';
    await page.route(path, r => r.fulfill({ json: {
      accounts: [{ id: 'account', name: '测试上游', kind: 'API', enabled: true, models: [{ model, protocol: 'responses' }] }],
      internal_keys: [], local_only: true,
      keys: [{ id: 'demo', name: '测试应用', models: [model], account: 'account', daily_limit: 100,
        today: 1, requests: 1, receipts: 1, expires_at: Date.now() + 86400000 }],
    }}));
    await page.route(path + '/demo/calls?*', r => r.fulfill({ json: { calls: [calls], can_view_content: true } }));
    const request = JSON.stringify({ model, stream: true, input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '请使用中文回答，重点说明**缓存率**与首字耗时。' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '## 调用分析\n\n请核对这次请求的两项指标。\n\n- 输入 24,300 个 Token\n- 缓存命中 24,015 个 Token\n\n请用表格列出计算结果。' }] },
      { type: 'function_call_output', output: '长工具结果'.repeat(15000) },
    ] }).slice(0, 65536);
    await page.route(path + '/demo/calls/1', r => r.fulfill({ json: { request, truncated: true,
      response: JSON.stringify({ role: 'assistant', content: '**缓存命中率为 98.83%**，首字耗时 1.33 秒。' }),
    }}));
    await page.goto('/');
    await page.getByRole('navigation', { name: '手机主导航' }).getByRole('button', { name: '我的', exact: true }).tap();
    await page.getByRole('navigation', { name: '平台管理分类' }).getByRole('button', { name: 'Provider' }).tap();
    await page.getByRole('tab', { name: '模型 API' }).tap();
    await page.getByRole('region', { name: '模型 API 服务' }).getByRole('button', { name: '调用记录' }).tap();
    await page.getByRole('dialog', { name: /调用记录/ }).getByRole('button', { name: '详情' }).tap();
    const detail = page.getByRole('dialog', { name: '调用详情' });
    await expect(detail.getByRole('status')).toContainText('截断');
    await page.screenshot({ path: info.outputPath('phone-call.png') });
    await detail.getByRole('button', { name: '收起 Payload' }).tap();
    await expect(detail.locator('pre')).toHaveCount(0);
    await detail.getByRole('button', { name: '展开 Payload' }).tap();
    expect(await detail.locator('pre').textContent()).toBe(request);
    await expect(detail.locator('h3,strong,img')).toHaveCount(0);
    await detail.getByRole('tab', { name: '转发内容' }).tap();
    await expect(detail.getByRole('status')).toContainText('旧记录未保存转发内容');
    await detail.getByRole('tab', { name: '原始请求' }).tap();
    for (const width of [393, 320]) {
      await page.setViewportSize({ width, height: 852 });
      expect(await detail.getByRole('tabpanel').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    }
  });
});

test('admin can select SDK forwarding and limit a subscription from desktop and mobile',async({page})=>{
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data:{username:'e2e-admin',password:'test-password'},
  })).ok()).toBeTruthy();
  const id='0123456789abcdef01234567';
  const model='fixture-model';
  let sdk={ forwarding:'direct',concurrency:4,instances:1,idle_seconds:120 };
  let manual='direct';
  let ready = false;
  const writes: Record<string,unknown>[]=[];
  await page.route('**/api/agent-management/customer-keys**',async route=>{
    const request=route.request();
    if(request.method()!=='GET'){
      const input=request.postDataJSON();
      writes.push(input);
      if(request.url().endsWith('internal-'+id))sdk=input;
      else manual=input.forwarding;
      return route.fulfill({json:{ok:true,secret:'fixture-only'}});
    }
    const usage={account:id,models:[model],today:0,requests:0,receipts:0,input_tokens:null,output_tokens:null,cached_tokens:null};
    return route.fulfill({json:{
      accounts:[{id,name:'Codex · fixture',kind:'Codex',enabled:true,base_url:'http://localhost/api/v1',models:[{model,protocol:'responses'}],sdk:{...sdk,settings_id:'internal-'+id,agent_id:'codex',environment_id:'native',state:manual==='sdk'?(ready?'ready':'warming'):'idle'}}],
      internal_keys:[],internal_usage:[],
      keys:[{...usage,id:'manual',name:'Test SDK',forwarding:manual,can_edit:true,concurrency_limit:4,
        daily_limit:100,expires_at:Date.now()+86400000,revoked_at:null}],local_only:true,network:'local',
    }});
  });
  await page.goto('/');
  await page.getByTitle('My account').click();
  await page.getByRole('button',{name:'Agent 配置'}).click();
  await page.getByRole('tab',{name:'模型 API'}).click();
  const panel=page.getByRole('region',{name:'模型 API 服务'});
  await panel.getByRole('button',{name:'创建 API Key'}).click();
  const form=page.getByRole('dialog',{name:'创建 API Key'});
  await expect(form.getByLabel('转发方式')).toHaveValue('direct');
  await form.getByLabel('转发方式').selectOption('sdk');
  await expect(form.getByText(/原生 JSONL/)).toBeVisible();
  await form.getByLabel('Key 名称').fill('Test SDK');
  await form.getByRole('button',{name:'创建',exact:true}).click();
  await page.getByRole('dialog',{name:'API Key 已创建'}).getByRole('button',{name:'完成'}).click();
  expect(writes[0]).toMatchObject({account:id,forwarding:'sdk'});
  const manualRow=panel.locator('tr').filter({hasText:'Test SDK'});
  await expect(manualRow.getByText('Codex SDK · 预热中')).toBeVisible();
  ready = true;
  await expect(manualRow.getByText('Codex SDK · 就绪')).toBeVisible();
  await manualRow.getByRole('button',{name:'编辑'}).click();
  const edit=page.getByRole('dialog',{name:'编辑 API Key'});
  await edit.getByLabel('转发方式').selectOption('direct');
  await edit.getByRole('button',{name:'保存'}).click();
  await expect(manualRow.getByText('直连')).toBeVisible();
  await page.setViewportSize({width:390,height:844});
  await expect(panel.locator('tbody tr')).toHaveCount(1);
  await page.getByRole('tab',{name:'官方账号'}).click();
  const settings = page.getByRole('button',{name:/SDK 设置/});
  await settings.click();
  const dialog=page.getByRole('dialog',{name:/SDK 设置/});
  await expectCentered(dialog);
  await dialog.getByLabel('转发方式').selectOption('sdk');
  await dialog.getByLabel('账号 SDK 实例上限').fill('5');
  await dialog.getByRole('button',{name:'保存'}).click();
  await expect(dialog.getByRole('alert')).toContainText('不能超过');
  await dialog.getByLabel('账号 SDK 总并发').fill('6');
  await dialog.getByLabel('空闲回收').fill('60');
  const prewarm = dialog.getByLabel('常驻预热 1 个实例');
  await expect(prewarm).not.toBeChecked();
  await prewarm.check();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await dialog.getByRole('button',{name:'保存'}).click();
  await expect(dialog).toHaveCount(0);
  await expect(settings).toHaveText('SDK');
  await settings.click();
  await expect(dialog.getByLabel('转发方式')).toHaveValue('sdk');
  await expect(dialog.getByLabel('常驻预热 1 个实例')).toBeChecked();
  expect(writes[2]).toEqual({forwarding:'sdk',instances:5,concurrency:6,idle_seconds:60,prewarm:true});
});
