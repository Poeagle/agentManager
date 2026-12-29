import { expect, test, type Page } from '@playwright/test';
import { once } from 'node:events';
import { mkdir, readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

const projects = ['Harness Alpha', 'Harness Beta'];
const realHarness = process.env.E2E_DEEPSEEK_HARNESS_LOG;

async function prepareProjects(page: Page) {
  const { needsSetup } = await (await page.request.get('/api/auth/status')).json();
  const response = await page.request.post(needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(response.ok()).toBeTruthy();
  const { user } = await response.json();
  const settings = await page.request.put('/api/settings', {
    data: { settings: { statusline_prompted: 'true', deepseek_harness_url: '' } },
  });
  expect(settings.ok()).toBeTruthy();
  const paths = [];
  for (const name of projects) {
    const path = join(process.cwd(), '.test-data', 'e2e', name);
    await mkdir(path, { recursive: true });
    paths.push(await realpath(path));
    const created = await page.request.post('/api/projects', { data: { name, path } });
    expect(created.ok() || created.status() === 409).toBeTruthy();
  }
  const { projects: existing } = await (await page.request.get('/api/projects')).json();
  const projectIds = paths.map(path => existing.find((project: { path: string }) => project.path === path).id);
  expect((await page.request.put('/api/user-state/app', {
    data: { value: { activeTab: 'home', projectTabs: [{ projectId: projectIds[0], projectName: projects[0] }] } },
  })).ok()).toBeTruthy();
  return { paths, projectIds, userId: user.id };
}

async function configure(page: Page, url: string) {
  await page.goto('/');
  await page.getByTitle('My account').click();
  await page.getByRole('button', { name: 'Agent 配置', exact: true }).click();
  await page.getByRole('tab',{name:'其他接入'}).click();
  await page.getByRole('button',{name:'添加接入'}).click();
  const dialog = page.getByRole('dialog', { name: 'DeepSeek Harness 接入' });
  await expect(dialog.getByText(/启用 Agents 工作区插件/)).toBeVisible();
  await dialog.getByLabel('Harness 网页地址').fill(url);
  await dialog.getByRole('button', { name: '保存', exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const table = page.getByRole('table', { name: 'Agent Provider' });
  const providers = table.locator('tbody > tr');
  const row = table.getByRole('row').filter({ has: page.getByRole('cell', { name: 'DeepSeek Harness', exact: true }) });
  await expect(row).toHaveCount(1);
  await expect(row.getByRole('cell', { name: url })).toBeVisible();
  await expect(page.getByText(`${await providers.count()} 个 Provider`, { exact: true })).toBeVisible();
  await row.getByRole('button', { name: '编辑 DeepSeek Harness', exact: true }).click();
  const edit = page.getByRole('dialog', { name: '编辑 Provider · DeepSeek Harness' });
  await expect(edit.getByLabel('Harness 网页地址')).toHaveValue(url);
  await expect(edit.getByRole('combobox', { name: 'Agent', exact: true })).toHaveCount(0);
  await edit.getByRole('button', { name: '关闭编辑 Provider · DeepSeek Harness' }).click();

  await page.getByRole('button', { name: '关闭平台管理' }).click();
}

async function showProviderSettings(page: Page) {
  await page.getByTitle('My account').click();
  await page.getByRole('button', { name: 'Agent 配置', exact: true }).click();
}

async function addHarnessProvider(page: Page, id: string, address: string, models: string) {
  await page.getByRole('tab',{name:'其他接入'}).click();
  await page.getByRole('button',{name:'添加接入'}).click();
  const editor = page.getByRole('dialog', { name: '其他接入' });
  await editor.getByLabel('Provider ID').fill(id);
  await editor.getByLabel('API 基础地址').fill(address);
  await editor.getByLabel('API Key').fill('test-only-key');
  await editor.getByLabel('模型 ID（每行一个）').fill(models);
  await editor.getByRole('button', { name: '保存', exact: true }).click();
  await expect(editor).toHaveCount(0);
  await expect(page.getByRole('table', { name: 'Agent Provider', exact: true }).getByRole('cell', { name: id, exact: true })).toBeVisible();
}

async function chooseHarnessModel(page: Page, provider: string, model: string) {
  await page.getByRole('tab',{name:'其他接入'}).click();
  const table = page.getByRole('table', { name: 'Agent Provider', exact: true });
  await table.getByRole('button', { name: `Provider ${provider} 的模型` }).click();
  await page.getByRole('table', { name: `Provider ${provider} 的模型`, exact: true })
    .getByRole('row').filter({ hasText: model }).getByRole('button', { name: '设为新 agent 默认' }).click();
  await expect(page.getByText(`Harness 新 agent 默认模型 · ${provider} / ${model}`, { exact: true })).toBeVisible();
}

async function openHarness(page: Page, name: string, throughPlus = false) {
  if (throughPlus) {
    await page.getByRole('button', { name: `在 ${name} 新建 agent`, exact: true }).click();
  } else {
    await page.getByRole('button', { name: '项目列表', exact: true }).click();
    await page.getByRole('button', { name: '打开项目 ' + name }).click();
  }
  await page.getByRole('combobox', { name: '选择打开方式' }).selectOption('deepseek-harness');
  await page.getByRole('button', { name: '打开 agent' }).click();
}

function visibleHarness(page: Page) {
  return page.locator('iframe[title="DeepSeek Harness"]:visible').contentFrame();
}

test('configures Harness and restores its workspace, custom agent name and order', async ({ page }) => {
  const { paths, projectIds, userId } = await prepareProjects(page);
  const otherTabs = [
    { id: 'harness-neighbor-codex', label: 'Codex 工作记录', agent: 'codex' },
    { id: 'harness-neighbor-claude', label: 'Claude 工作记录', agent: 'claude' },
  ];
  const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db = new Database(join(process.cwd(), '.test-data', 'e2e', 'agentmanager.db'));
  const now = new Date().toISOString();
  try {
    const insert = db.prepare(`INSERT INTO sessions
      (id, project_id, task, status, mode, cli_type, created_by_user_id, created_at, updated_at, completed_at)
      VALUES (?, ?, ?, 'completed', 'session', ?, ?, ?, ?, ?)`);
    for (const tab of otherTabs) insert.run(tab.id, projectIds[0], tab.label, tab.agent, userId, now, now, now);
  } finally {
    db.close();
  }
  expect((await page.request.put(`/api/user-state/${encodeURIComponent(`project:${projectIds[0]}`)}`, {
    data: { value: { terminalInstances: otherTabs.map(({ id, label }) => ({ id, label })), hiddenSessionIds: [] } },
  })).ok()).toBeTruthy();
  const received: string[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'POST') {
      let path = '';
      for await (const chunk of req) path += chunk;
      received.push(path);
      res.writeHead(204).end();
      return;
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><output aria-label="Project path"></output>
      <script>
      addEventListener('message', event => {
        const {data} = event;
        if (event.source !== parent || data?.channel !== 'octoally:dsh/1') return;
        if (data.type === 'open') {
          document.querySelector('output').textContent = data.path;
          fetch('/', {method:'POST', body:data.path});
        }
        parent.postMessage({channel:data.channel, id:data.id, type:data.type==='hello' ? 'ready' : 'opened'}, event.origin);
      });
      </script>`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    await configure(page, url);
    await openHarness(page, projects[0], true);
    await expect(visibleHarness(page).getByLabel('Project path')).toHaveText(paths[0]);
    await page.getByRole('button', { name: 'File Explorer', exact: true }).click();
    await expect(page.getByRole('complementary', { name: '项目文件树' })).toBeVisible();
    await expect(page.locator('iframe[title="DeepSeek Harness"]:visible')).toHaveCount(0);
    await page.getByRole('toolbar', { name: '项目工具栏' }).getByRole('button', { name: '对话', exact: true }).click();
    await expect(visibleHarness(page).getByLabel('Project path')).toHaveText(paths[0]);
    expect(received.filter(path => path === paths[0])).toHaveLength(1);

    const projectBranch = (name: string) => page.locator('.workspace-project-item')
      .filter({ has: page.getByRole('button', { name, exact: true }) });
    const strip = projectBranch(projects[0]).getByLabel('agent 列表', { exact: true });
    const tabButtons = strip.locator('.workspace-tab-button');
    const expectTabOrder = async (labels: string[]) => {
      await expect(tabButtons).toHaveCount(labels.length);
      for (const [index, label] of labels.entries()) {
        await expect(tabButtons.nth(index)).toHaveAccessibleName(label);
      }
    };
    const [codexLabel, claudeLabel] = otherTabs.map(tab => tab.label);
    const harnessLabel = '项目调研';
    const harnessTab = strip.getByRole('button', { name: 'DeepSeek Harness', exact: true });
    await expectTabOrder([codexLabel, claudeLabel, 'DeepSeek Harness']);
    await harnessTab.dblclick();
    const rename = strip.getByRole('textbox', { name: 'agent 名称' });
    await expect(rename).toBeVisible({ timeout: 4_000 });
    await rename.fill(`  ${harnessLabel}  `);
    await rename.press('Enter');
    const renamed = strip.getByRole('button', { name: harnessLabel, exact: true });
    await renamed.press('F2');
    await rename.fill('取消重命名');
    await rename.press('Escape');
    await expect(renamed).toBeVisible();

    const codexTab = strip.getByRole('button', { name: codexLabel, exact: true });
    await renamed.dragTo(codexTab);
    await expectTabOrder([harnessLabel, codexLabel, claudeLabel]);
    await codexTab.dragTo(renamed);
    await expectTabOrder([codexLabel, harnessLabel, claudeLabel]);
    await expect(visibleHarness(page).getByLabel('Project path')).toHaveText(paths[0]);
    expect(received.filter(path => path === paths[0])).toHaveLength(1);

    await page.reload();
    await expectTabOrder([codexLabel, harnessLabel, claudeLabel]);
    await expect(visibleHarness(page).getByLabel('Project path')).toHaveText(paths[0]);

    await openHarness(page, projects[1]);
    await expect(visibleHarness(page).getByLabel('Project path')).toHaveText(paths[1]);
    const projectTabs = page.getByRole('navigation', { name: '项目导航' });
    await projectTabs.getByText(projects[0], { exact: true }).click();
    await expect(visibleHarness(page).getByLabel('Project path')).toHaveText(paths[0]);
    await expectTabOrder([codexLabel, harnessLabel, claudeLabel]);
    await projectTabs.getByText(projects[1], { exact: true }).click();
    await expect(visibleHarness(page).getByLabel('Project path')).toHaveText(paths[1]);

    await page.reload();
    await expect(visibleHarness(page).getByLabel('Project path')).toHaveText(paths[1]);
    const closeHarness = projectBranch(projects[1]).getByRole('button', { name: '关闭 DeepSeek Harness' });
    await projectBranch(projects[1]).getByRole('button', { name: 'DeepSeek Harness', exact: true }).hover();
    await closeHarness.click();
    await page.reload();
    await expect(page.locator('iframe[title="DeepSeek Harness"]:visible')).toHaveCount(0);
    await expect(closeHarness).toHaveCount(0);
    expect((await (await page.request.get('/api/settings')).json()).settings.deepseek_harness_url).toBe(url);
    const { sessions } = await (await page.request.get('/api/sessions')).json();
    expect(sessions.filter((session: { project_id: string }) => projectIds.includes(session.project_id))
      .map((session: { id: string }) => session.id).sort()).toEqual(otherTabs.map(tab => tab.id).sort());
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await page.request.put('/api/settings', { data: { settings: { deepseek_harness_url: '' } } });
  }
});

test('manages multiple upstreams and applies the selected model to newly opened project agents', async ({ page }) => {
  await prepareProjects(page);
  const plugin = await readFile(new URL('../integrations/deepseek-harness/client.js', import.meta.url), 'utf8');
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><output aria-label="Harness current model"></output>
      <button type="button">完成会话</button>
      <script>
      window.__OCTOALLY_HARNESS_PARENT_ORIGINS__ = [${JSON.stringify(new URL(req.headers.referer || 'http://127.0.0.1:' + (process.env.E2E_UI_PORT || '43111')).origin)}];
      const ok = value => ({ok:true, value});
      const load = () => JSON.parse(localStorage.getItem('configuration') || '{"providers":{},"revision":0}');
      const sessions = {};
      let active;
      document.querySelector('button').onclick = () => {
        sessions[active].blank = false;
        sessionStorage.setItem(active, JSON.stringify(sessions[active]));
      };
      const remote = {
        settings: {
          describe: async () => {
            const {providers, revision} = load();
            return ok({ writable: true, namespaces:[{ns:'llm-pi-ai', revision, user:{providers}, value:{providers}}] });
          },
          mutate: async (_ns, ops, revision) => {
            const current = load();
            if (revision !== current.revision) return {ok:false, error:{code:'settings/conflict'}};
            for (const {path:[_providers,id,key], value} of ops) (current.providers[id] ??= {})[key] = value;
            current.revision++;
            localStorage.setItem('configuration', JSON.stringify(current));
            return ok();
          },
        },
        credentials: { set: async (ref, value) => {
          if (value !== 'test-only-key' || !ref.startsWith('OCTOALLY_')) return {ok:false};
          return ok();
        }, unset: async () => ok() },
        llm: {listConfigurableProviders: async () => ok([])},
        session: {
          modelCatalog: async () => ok({groups:Object.entries(load().providers).map(([id, row]) => ({
            id, name:row.displayName, models:row.models,
          }))}),
          selectModel: async ({sessionId,provider,model}) => {
            if (!load().providers[provider]?.models.some(entry => entry.id === model)) return {ok:false};
            sessions[sessionId].label = provider + ' / ' + model;
            sessionStorage.setItem(sessionId, JSON.stringify(sessions[sessionId]));
            return ok();
          },
        },
      };
      const workspace = {workspaceId:'workspace',sessionIds:[]};
      const navigation = {
        connectWorkspace: async () => {
          const id = workspace.sessionIds[0];
          sessions[id] ??= {blank:true, retainedBy:{mainView:1}};
          return id;
        },
        openWorkspace: async id => navigation.openSession(await navigation.connectWorkspace(id)),
        openSession: id => {
          active = id;
          document.querySelector('output').textContent = sessions[id].label || 'Harness 默认';
        },
      };
      const services = {
        workspaces:{create: async ({path}) => {
          workspace.workspaceId = path;
          workspace.sessionIds = ['session:' + path];
          const [id] = workspace.sessionIds;
          const saved = sessionStorage.getItem(id);
          if (saved) sessions[id] = JSON.parse(saved);
          return workspace;
        },list:{getSnapshot:() => ({phase:'ready',items:[workspace],archivedSessionIds:[]}),subscribe:() => () => {}}},
        sessions:{list:{getSnapshot:() => ({phase:'ready',byId:sessions}),subscribe:() => () => {}}},
        uiWorkspace:navigation, remote,
      };
      window.__ModuleLoader__ = {load: ({factory}) => factory().apply({
        get: key => services[key], effect: action => action(),
      })};
      </script><script>${plugin}</script>`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    await configure(page, url);
    await showProviderSettings(page);
    for (const upstream of ['upstream-a', 'upstream-b']) {
      await addHarnessProvider(page, upstream, `https://${upstream}.example.test/v1`, 'shared-model\nsecond-model');
    }
    await chooseHarnessModel(page, 'upstream-b', 'shared-model');
    await page.getByRole('button', { name: '编辑 upstream-b', exact: true }).click();
    const editor = page.getByRole('dialog', { name: '编辑 Provider · upstream-b' });
    await expect(editor.getByLabel('API Key')).toHaveValue('');
    await editor.getByLabel('模型 ID（每行一个）').fill('second-model');
    await expect(editor.getByRole('button', { name: '保存', exact: true })).toBeDisabled();
    await editor.getByLabel('模型 ID（每行一个）').fill('shared-model\nthird-model');
    await editor.getByRole('button', { name: '保存', exact: true }).click();
    await expect(editor).toHaveCount(0);
    await expect(page.getByRole('cell', { name: 'third-model' })).toBeVisible();
    expect(JSON.stringify(await (await page.request.get('/api/settings')).json())).not.toContain('test-only-key');
    await page.getByRole('button', { name: '关闭平台管理' }).click();
    await openHarness(page, projects[0]);
    await expect(visibleHarness(page).getByLabel('Harness current model')).toHaveText('upstream-b / shared-model');
    await visibleHarness(page).getByRole('button', { name: '完成会话' }).click();

    await showProviderSettings(page);
    await chooseHarnessModel(page, 'upstream-a', 'shared-model');
    await page.getByRole('button', { name: '关闭平台管理' }).click();
    await expect(visibleHarness(page).getByLabel('Harness current model')).toHaveText('upstream-b / shared-model');
    await page.reload();
    await expect(visibleHarness(page).getByLabel('Harness current model')).toHaveText('upstream-b / shared-model');
    await openHarness(page, projects[1]);
    await expect(visibleHarness(page).getByLabel('Harness current model')).toHaveText('upstream-a / shared-model');
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await page.request.put('/api/settings', { data: { settings: { deepseek_harness_url: '' } } });
  }
});

test('opens both projects through the real Harness Web bridge', async ({ page }) => {
  test.setTimeout(80_000);
  test.skip(!realHarness, 'Requires a separately started, isolated DSH 0.2.2-rc.5 instance with the OctoAlly bridge.');
  const log = await readFile(realHarness!, 'utf8');
  const launch = log.match(/https?:\/\/[^\s]+[?&]token=[A-Za-z0-9_-]+/)?.[0];
  if (!launch) throw new Error('The isolated Harness did not publish a startup URL.');
  const url = new URL(launch);
  if (url.hostname !== '127.0.0.1') throw new Error('Run this test with an isolated loopback Harness.');
  const auth = await page.request.get(launch);
  expect(auth.status()).toBe(200);
  const root = url.origin + '/';
  await prepareProjects(page);
  await configure(page, root);
  const modelId = process.env.E2E_DEEPSEEK_HARNESS_MODEL;
  const fixtureModel = 'octoally-smoke-model';
  if (!modelId) {
    const provider = `gateway-${Date.now()}`;
    await showProviderSettings(page);
    await addHarnessProvider(page, provider, 'http://127.0.0.1:1/v1', fixtureModel);
    await chooseHarnessModel(page, provider, fixtureModel);
    await page.getByRole('button', { name: '关闭平台管理' }).click();
  }
  await openHarness(page, projects[0], true);
  const frame = visibleHarness(page);
  await expect(frame.getByRole('button', { name: /Choose workspace|选择工作区/ }).filter({ hasText: projects[0] })).toBeVisible();
  if (!modelId) await expect(frame.getByRole('button', { name: /^(Select model|选择模型)/ })).toContainText(fixtureModel);

  const tabs = page.getByRole('navigation', { name: '项目导航' });
  await openHarness(page, projects[1]);
  await expect(visibleHarness(page).getByRole('button', { name: /Choose workspace|选择工作区/ }).filter({ hasText: projects[1] })).toBeVisible();
  await tabs.getByText(projects[0], { exact: true }).click();
  await expect(visibleHarness(page).getByRole('button', { name: /Choose workspace|选择工作区/ }).filter({ hasText: projects[0] })).toBeVisible();
  await page.reload();
  await expect(visibleHarness(page).getByRole('button', { name: /Choose workspace|选择工作区/ }).filter({ hasText: projects[0] })).toBeVisible();

  if (modelId) {
    const restoredFrame = visibleHarness(page);
    const notice = restoredFrame.getByRole('dialog', { name: /Preview Notice|预览/ });
    if (await notice.isVisible()) await notice.getByRole('button', { name: /Continue|继续/ }).click();
    const onboarding = restoredFrame.getByRole('dialog', { name: /Get started|快速开始/ });
    if (await onboarding.isVisible()) await onboarding.getByRole('button', { name: /Close|关闭/ }).click();
    const modelPicker = restoredFrame.getByRole('button', { name: /^(Select model|选择模型)/ });
    if (!(await modelPicker.textContent())?.toLowerCase().includes(modelId.toLowerCase())) {
      await modelPicker.click();
      await restoredFrame.getByRole('menuitemradio', { name: modelId, exact: false }).first().click();
    }
    const composer = restoredFrame.locator('[data-composer-input][contenteditable="true"]');
    const send = restoredFrame.getByRole('button', { name: /^(Send message|发送消息)$/ });
    await expect(async () => {
      await composer.click({ timeout: 1500 });
      await composer.press('ControlOrMeta+a');
      await composer.pressSequentially('Reply with exactly this one sentence and no tools: Harness Responses smoke test ready.');
      await expect(send).toBeEnabled({ timeout: 1500 });
    }).toPass({ timeout: 12_000 });
    await send.click();
    const reply = () => visibleHarness(page).locator('p').filter({ hasText: /^Harness Responses smoke test ready[.]$/ });
    await expect(reply()).toBeVisible({ timeout: 30_000 });
    await page.reload();
    await expect(reply()).toBeVisible();
  }
});

for (const phone of [false, true]) {
  test.describe(phone ? 'managed phone' : 'managed desktop', () => {
    if (phone) test.use({hasTouch:true,isMobile:true,viewport:{width:375,height:812},
      userAgent:'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148'});
    test('shows authorized managed engines and preserves the form on refusal', async ({page}) => {
      await prepareProjects(page);
      await page.route('**/api/projects', async route => {
        const response=await route.fetch();
        const body=await response.json();
        for(const agent of body.agents)if(agent.launch_providers)agent.launch_providers=[
          {id:'provider:mock',name:'Codex · Fixture Pro',defaultModel:'default',models:['default','alternative'],reasoning_efforts:{alternative:['high']}}];
        await route.fulfill({response,json:body});
      });
      await page.route('**/api/sessions/prepare',route=>route.fulfill({json:{ready:true,count:1}}));
      await page.route('**/api/sessions',async route=>{
        if(route.request().method()!=='POST')return route.fallback();
        await route.fulfill({status:403,json:{error:'测试环境已停用'}});
      });
      await page.goto('/');
      if(phone)await page.getByRole('button',{name:'在 '+projects[0]+' 新建 agent'}).tap();
      else{
        await page.getByRole('button',{name:'项目列表',exact:true}).click();
        await page.getByRole('button',{name:'打开项目 '+projects[0]}).click();
      }
      const dialog=page.getByRole('dialog').last();
      for(const cli_type of ['opencode','deepseek','pi']){
        await dialog.getByLabel(phone?'类型':'选择打开方式').selectOption(cli_type);
        await expect(dialog.getByLabel(phone?'账号':'账号 / API Key',{exact:true})).toHaveValue('provider:mock');
        await dialog.getByLabel('模型',{exact:true}).selectOption('alternative');
        await dialog.getByLabel('推理强度',{exact:true}).selectOption('high');
        expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
        const pending=page.waitForRequest(req=>req.method()==='POST'&&req.url().endsWith('/api/sessions'));
        await dialog.getByRole('button',{name:'新建 agent',exact:true}).click();
        expect((await pending).postDataJSON()).toMatchObject({cli_type,require_prepared:true,environment_id:'provider:mock',launch_preference:{model_id:'alternative',reasoning_effort:'high'}});
        await expect(dialog.getByRole('alert')).toContainText('测试环境已停用');
      }
    });
  });
}

test('creates one upstream and selects its API key across managed project dialogs',async({page})=>{
  await prepareProjects(page);
  await page.goto('/');
  await showProviderSettings(page);
  const path='/api/agent-management/upstreams';
  await page.route('**'+path+'/detect',route=>route.fulfill({json:{protocol:'responses',models:[
    {model:'fixture-gpt',name:'Test GPT'},{model:'fixture-mini',name:'Mini'}]}}));
  await page.getByRole('button',{name:'新增上游'}).click();
  const form=page.getByRole('dialog',{name:'新增上游'});
  await form.getByLabel('上游名称').fill('Test gateway');
  await form.getByLabel('API 地址').fill('https://gateway.invalid/v1');
  await form.getByLabel('Pi',{exact:true}).check();
  await form.getByLabel('openCode',{exact:true}).check();
  await form.getByRole('button',{name:'保存并添加 Key'}).click();
  const dialog=page.getByRole('dialog',{name:'添加 Key · Test gateway'});
  await dialog.getByLabel('Key 名称').fill('daily');
  await dialog.getByLabel('API Key',{exact:true}).fill('fixture-only');
  await dialog.getByLabel('分组').fill('A');
  await dialog.getByRole('button',{name:'探测模型'}).click();
  await dialog.getByLabel('Pi 默认模型').selectOption('fixture-mini');
  const pending=page.waitForResponse(r=>r.url().endsWith(path)&&r.request().method()==='PUT');
  await dialog.getByRole('button',{name:'保存 Key'}).click();
  const result=await (await pending).json();
  expect(JSON.stringify(result)).not.toContain('fixture-only');
  const id=result.keyId;
  await page.getByRole('button',{name:'编辑 Key daily'}).click();
  const edit=page.getByRole('dialog',{name:/编辑 Key/});
  await expect(edit.getByLabel('API Key',{exact:true})).toHaveValue('');
  await edit.getByLabel('Key 名称').fill('review');
  await edit.getByRole('button',{name:'保存 Key'}).click();
  const review=page.getByRole('button',{name:'编辑 Key review'});
  await expect(review).toBeVisible();
  await page.getByRole('region',{name:'Test gateway',exact:true}).getByRole('button',{name:'添加 Key'}).click();
  await dialog.getByLabel('Key 名称').fill('nightly');
  await dialog.getByLabel('API Key',{exact:true}).fill('second-fixture-only');
  await dialog.getByLabel('分组',{exact:true}).fill('B');
  await dialog.getByRole('button',{name:'探测模型'}).click();
  await dialog.getByRole('button',{name:'保存 Key'}).click();
  const group=page.getByLabel('Key 分组');
  await group.selectOption('B');
  await expect(review).toHaveCount(0);
  await page.getByRole('button',{name:'编辑 Key nightly'}).click();
  const nightly=page.getByRole('dialog',{name:/编辑 Key/});
  await nightly.getByRole('button',{name:'删除',exact:true}).click();
  await nightly.getByRole('button',{name:'确认删除'}).click();
  await expect(review).toBeVisible();
  await expect(page.getByRole('button',{name:'编辑 Key nightly'})).toHaveCount(0);
  await page.getByRole('button',{name:'关闭平台管理'}).click();
  await page.getByRole('button',{name:'项目列表',exact:true}).click();
  await page.getByRole('button',{name:'打开项目 '+projects[0]}).click();
  const project=page.getByRole('dialog').last();
  for(const cli of ['opencode','deepseek','pi','claude','codex']){
    await project.getByLabel('选择打开方式').selectOption(cli);
    const provider=project.getByLabel(/^(账号 \/ API Key|新会话 Claude Provider|新 agent Codex 环境)$/);
    if(cli==='opencode')await provider.selectOption({label:'Test gateway / review · A'});
    await expect(provider).toHaveValue((cli==='claude'?'claude-provider:_codex_':'provider:')+id);
    if(cli==='pi')await expect(project.getByLabel('模型',{exact:true})).toHaveValue('fixture-mini');
  }
});

for(const cli of ['opencode','deepseek','pi'])test(cli+' reconciles live sends, tool receipts, history and reload',async({page},info)=>{
  test.setTimeout(90_000);
  await prepareProjects(page);
  let advance: (() => void) | undefined;
  const requested:string[]=[];
  const efforts:(string|undefined)[]=[];
  let meterRequests=0;
  const server=createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req)body+=chunk;
    const input=JSON.parse(body);
    requested.push(input.model);
    efforts.push(input.reasoning?.effort);
    if(input.test==='reject'){ res.writeHead(429).end('private upstream'); return; }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    if((input.test==='meter'||input.test==='shell-meter')&&++meterRequests<=4){
      if(meterRequests===2||meterRequests===3){
        res.write('data: {"type":"response.output_item.added","item":{"type":"function_call","name":"write"}}\n\n');
        const args=(delta:string)=>res.write('data: '+JSON.stringify({type:'response.function_call_arguments.delta',delta})+'\n\n');
        args('{"path":"demo.html","content":"<main>正在绘制\\n');
        await new Promise<void>(resolve=>{advance=resolve;res.once('close',resolve);});
        args('x'.repeat(5006)+'骑车</main> token=demo-private"}');
      }
      await new Promise<void>(resolve=>{advance=resolve;res.once('close',resolve);});
    }
    if(input.test==='stream'){
      const delta=(text:string)=>res.write('data: '+JSON.stringify({type:'response.output_text.delta',delta:text})+'\n\n');
      const pause=()=>new Promise<void>(resolve=>{advance=resolve;res.once('close',resolve);});
      res.flushHeaders();
      await pause();
      res.write('event: ping\n\n: PING\n\ndata: {"type":"response.created"}\n\n');
      await pause();
      res.write('data: {"type":"response.reasoning_summary_text.delta","delta":"可见思考摘要"}\n\n');
      await pause();
      delta('首段');
      await pause();
      delta('追加');
      await pause();
      res.write('data: {"type":"response.output_text.done"}\n\n');
      await pause();
      res.write(': PING\n\n');
      await pause();
      const args=(delta:string)=>res.write('data: '+JSON.stringify({type:'response.function_call_arguments.delta',delta})+'\n\n');
      res.write('data: {"type":"response.output_item.added","item":{"type":"function_call","name":"read"}}\n\n');
      args('私密😀');
      await pause();
      args('HTML');
      res.write('data: {"type":"response.function_call_arguments.done"}\n\n');
      await pause();
      delta('完毕');
      await pause();
    }
    const data=JSON.stringify({type:'response.completed',response:{usage:{input_tokens:100,output_tokens:20,total_tokens:120,input_tokens_details:{cached_tokens:60},output_tokens_details:{reasoning_tokens:4}}}});
    res.write('data: '+data.slice(0,25));
    res.end(data.slice(25)+'\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const id='test'+cli+info.retry;
  const path='/api/agent-management/'+cli+'/providers';
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(r.status()>=400&&r.url().includes('/conversation?'))errors.push(String(r.status()));});
  try{
    const result=await page.request.post(path,{data:{id,name:id,kind:'api',apiKey:'test-only',fields:{
      baseUrl:'http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1',models:['model1','gpt-6.2-sol'],protocol:'responses'}}});
    expect(result.ok()).toBeTruthy();
    const catalog=await (await page.request.get('/api/projects')).json();
    const source=catalog.agents.find((agent:{id:string})=>agent.id===cli)
      .launch_providers.find((choice:{name:string})=>choice.name===id);
    expect(source.api_key_id).toBeTruthy();
    await page.route('**/api/codex/environments',route=>route.fulfill({json:{environments:[
      {id:'account:fixture',api_key_id:source.api_key_id,kind:'account',name:'Shared',auth_mode:'account',enabled:true,subscription_plan:'pro'}
    ]}}));
    await page.route('**/api/codex/environments/*/quota',route=>route.fulfill({json:{
      quota:{remainingPercent:92,usedPercent:8,checkedAt:'2026-12-29T01:37:01Z'}
    }}));
    await page.route('**/api/codex/environments/*/reset-credits',route=>route.fulfill({json:{usageCredits:{balance:'19724.88'}}}));
    await page.goto('/');
    await page.getByRole('button',{name:'项目列表',exact:true}).click();
    await page.getByRole('button',{name:'打开项目 '+projects[0]}).click();
    const dialog=page.getByRole('dialog').last();
    await dialog.getByLabel('选择打开方式').selectOption(cli);
    await dialog.getByLabel('账号 / API Key',{exact:true}).selectOption({label:id});
    await dialog.getByLabel('模型',{exact:true}).selectOption('gpt-6.2-sol');
    await dialog.getByRole('button',{name:'新建 agent',exact:true}).click();
    const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
    const send=async(value:string)=>{
      const editor=chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
      await expect(chat.getByText('Event stream connected')).toBeVisible();
      await editor.fill(value);
      await expect(chat.getByRole('button',{name:/^(发送消息|加入批量)$/})).toBeEnabled();
      await editor.press('Enter');
    };
    const rows=()=>chat.locator('.session-chat-user-text,.session-chat-message.assistant .conversation-markdown').allTextContents();
    const assertSettled=async()=>{
      await expect(chat.getByText(/等待 Agent 接收|分页标识无效|恢复或重载时应用/)).toHaveCount(0);
      expect(errors).toEqual([]);
    };
    await expect(chat.getByRole('button',{name:'新开',exact:true})).toBeEnabled();
    await send('1');
    await expect(chat.getByText('first reply',{exact:true})).toBeVisible();
    const account=chat.locator('.conversation-active-account');
    await expect(account).toContainText('19724.88 Credits');
    await expect(account).toContainText('(92%)');
    await expect(account.locator('time')).toHaveAttribute('datetime','2026-12-29T01:37:01Z');
    await send('在不在啊');
    await expect(chat.getByText('second reply',{exact:true})).toBeVisible();
    const assertStartup=async()=>{
      const toggle=page.getByText('会话上下文',{exact:true});
      await toggle.click();
      const panel=page.locator('.session-chat-context-panel[open]');
      await expect(panel.getByRole('button',{name:/^平台/})).toContainText('tokens');
      await expect(panel.getByRole('button',{name:/^agent 自带/})).toContainText('tokens');
      await panel.getByRole('button',{name:'启动原文'}).click();
      const raw=page.getByRole('dialog',{name:'启动原文'});
      await expect(raw).toContainText('native instructions 1 token=[隐藏]');
      await expect(raw).not.toContainText('hide-me');
      await expect(raw).not.toContainText('not a system instruction');
      await page.keyboard.press('Escape');
      await toggle.click();
    };
    await assertStartup();
    const first=['1','first reply','在不在啊','second reply'];
    await expect.poll(rows).toEqual(first);
    await expect(chat.locator('article[data-phase="final"] .session-chat-message-statistics').filter({hasText:/1 round.*0 calls/})).toHaveCount(2);
    const footer=chat.getByLabel('Cumulative token usage');
    await expect(footer).toContainText('240');
    await expect(chat.getByLabel('Cache hit rate 60%')).toBeVisible();
    await expect(chat.getByLabel('View context token details')).toHaveAttribute('title',/latest request: 120 tokens/);
    await page.screenshot({path:info.outputPath(cli+'-ordinary.png')});
    await assertSettled();
    const models=chat.getByLabel('选择模型',{exact:true});
    await expect(models).toBeEnabled();
    await models.hover();
    const tooltip=page.getByRole('tooltip');
    await expect(tooltip).toContainText('2026-11-17');
    await expect(tooltip).toContainText('官方 API 参考价');
    await expect(tooltip).toContainText('text、image');
    await expect(tooltip).toContainText('官方上下文');
    await expect(tooltip).toContainText('1,050,000 tokens');
    if(cli!=='opencode'){
      await expect(tooltip).toContainText('128,000 tokens');
      await expect(chat.getByLabel('View context token details')).toHaveAttribute('title',/window: 128,000 tokens/);
    }
    await expect(tooltip).not.toContainText('从下一轮消息开始使用');
    await expect(tooltip).not.toContainText('服务档位');
    await chat.getByText('second reply',{exact:true}).hover();
    const effort=chat.getByLabel('选择推理强度',{exact:true});
    await expect(effort).toHaveValue('default');
    expect(efforts.at(-1)).toBeUndefined();
    await models.selectOption('model1');
    await expect(effort).toHaveCount(0);
    await expect(models).toHaveValue('model1');
    await send('stream');
    await expect(chat.getByText('已连接模型服务，等待正文',{exact:true})).toBeVisible();
    await expect(chat.getByText('首段',{exact:true})).toHaveCount(0);
    advance!();
    await expect(chat.getByText('模型已响应，等待正文',{exact:true})).toBeVisible();
    expect(requested.at(-1)).toBe('model1');
    advance!();
    const summary = chat.locator('.session-chat-thinking-preview').filter({hasText:'可见思考摘要'});
    await expect(summary).toBeVisible();
    advance!();
    await expect(chat.getByText('首段',{exact:true})).toBeVisible();
    advance!();
    await expect(chat.getByText('首段追加',{exact:true})).toBeVisible();
    advance!();
    await expect(chat.getByText('等待模型继续输出',{exact:true})).toBeVisible();
    advance!();
    await expect(chat.getByText('等待模型继续输出 · 上游心跳 1 次',{exact:true})).toBeVisible();
    advance!();
    await expect(chat.getByText('正在生成 read 的调用参数 · 已接收 3 个字符',{exact:true})).toBeVisible();
    advance!();
    const toolProgress=chat.getByText('正在生成 read 的调用参数 · 已接收 7 个字符',{exact:true});
    await expect(toolProgress).toBeVisible();
    await expect(chat.locator('.session-chat-caret')).toHaveCount(0);
    await expect(chat).not.toContainText('私密');
    await page.reload();
    await expect(toolProgress).toBeVisible();
    await expect(summary).toBeVisible();
    await expect(chat.getByText('首段追加',{exact:true})).toBeVisible();
    await expect(models).toHaveValue('model1');
    await models.selectOption('gpt-6.2-sol');
    await expect(models).toHaveValue('gpt-6.2-sol');
    await effort.selectOption('low');
    await expect(effort).toHaveValue('low');
    advance!();
    await expect(chat.getByText('首段追加完毕',{exact:true})).toBeVisible();
    await expect(toolProgress).toHaveCount(0);
    await expect(chat.locator('.session-chat-caret')).toBeVisible();
    advance!();
    await expect(chat.locator('.session-chat-caret')).toHaveCount(0);
    await send('reject');
    await expect(chat.getByText(/HTTP 429/).first()).toBeVisible();
    await expect(chat.getByText('private upstream')).toHaveCount(0);
    expect(requested.at(-1)).toBe('gpt-6.2-sol');
    expect(efforts.at(-1)).toBe('low');
    await send('approve');
    await expect(chat.getByText('approved',{exact:true})).toBeVisible();
    await send('meter');
    await expect.poll(()=>meterRequests).toBe(1);
    await effort.selectOption('medium');
    await expect(effort).toHaveValue('medium');
    advance!();
    await expect.poll(()=>meterRequests).toBe(2);
    const draft=chat.getByLabel('正在生成的文件内容');
    const inspectDraft=async()=>{
      await expect(draft).toContainText('<main>正在绘制');
      await expect(draft.locator('main')).toHaveCount(0);
      advance!();
      await expect(draft).toContainText('骑车</main> token=[隐藏]');
      await expect(draft).not.toContainText('demo-private');
      expect(await draft.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.scrollHeight-el.scrollTop<=el.clientHeight+2)).toBe(true);
    };
    await inspectDraft();
    const tool=chat.getByRole('button',{name:/agent_manager_agents.*失败/});
    for(const reload of [false,true]){
      if(reload)await page.reload();
      await expect(draft).toContainText('骑车</main> token=[隐藏]');
      await expect(chat.locator('.session-chat-progress-pending .session-chat-message-statistics').first()).toHaveAttribute('title', /Total 120.*Cache 60/);
      await expect(chat.locator('.session-chat-thinking')).toHaveCount(0);
      await expect(chat.locator('.session-chat-agent-icon [data-agent-icon="'+cli+'"]').first()).toBeVisible();
      await tool.click();
      const details=page.getByRole('dialog',{name:'工具调用详情'});
      await expect(details.locator('header')).toContainText('agent_manager_agents');
      await expect(details.locator('header')).toContainText('失败');
      await expect(details.getByRole('region',{name:'传入参数'})).toContainText('list');
      await expect(details.getByRole('region',{name:'输出结果'})).toContainText('Permission denied');
      await expect(details).not.toContainText('hidden-input');
      await page.keyboard.press('Escape');
    }
    advance!();
    const stats=chat.locator('article[data-phase="final"] .session-chat-message-statistics').filter({hasText:/2 rounds.*1 call/});
    await expect(stats.first()).toHaveAttribute('title',/Total 240.*Cache 120.*Output 40[\s\S]*Estimated USD: (?!unknown)/);
    await expect(draft).toHaveCount(0);
    expect(efforts.slice(-2)).toEqual(['low','low']);
    await page.reload();
    await expect.poll(rows).toEqual([...first,'stream','首段追加完毕','reject','approve','approved','meter','measured']);
    await expect(summary).toBeVisible();
    await expect(stats.first()).toHaveAttribute('title',/Total 240[\s\S]*Estimated USD: (?!unknown)/);
    await assertSettled();
    const signal=(state:string)=>page.getByRole('img',{name:({opencode:'openCode',deepseek:'dsh',pi:'Pi'}[cli]+' '+state),exact:true}).first();
    await expect(signal('本轮已结束 · 等待输入')).toBeVisible();
    await expect(footer).toContainText('600');
    await assertStartup();
    await expect(chat.getByLabel('View context token details')).toHaveAttribute('title',/latest request: 120 tokens/);
    await page.screenshot({path:info.outputPath(cli+'-receipts.png')});
    await send('ask');
    await page.getByRole('textbox',{name:'Which?',exact:true}).fill('chosen');
    await page.getByRole('button',{name:'提交回答',exact:true}).click();
    await expect(chat.getByText('chosen',{exact:true}).last()).toBeVisible();
    await send('wait');
    await expect(signal('运行中 · 原生执行记录')).toBeVisible();
    await chat.getByRole('button',{name:'停止当前执行'}).click();
    await expect(chat.getByText('任务已停止',{exact:true}).first()).toBeVisible();
    await expect(signal('本轮已中断')).toBeVisible();
    await send('1');
    await expect(chat.getByText('first reply',{exact:true})).toHaveCount(2);
    expect(efforts.at(-1)).toBe('medium');
    await expect(effort).toHaveValue('medium');
    await effort.selectOption('default');
    await expect(effort).toHaveValue('default');
    await expect(chat.getByRole('button',{name:'开启 Fast 模式'})).toHaveCount(0);
    await expect(chat.getByRole('button',{name:'压缩',exact:true})).toHaveCount(0);
    await expect(chat.getByRole('button',{name:'添加附件'})).toHaveCount(0);
    const latest=chat.locator('.session-chat-message.assistant').last();
    await page.context().grantPermissions(['clipboard-read','clipboard-write']);
    await latest.getByRole('button',{name:'复制Agent 回复'}).click();
    await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toContain('first reply');
    await latest.getByRole('button',{name:'引用这条消息'}).click();
    await expect(chat.getByRole('group',{name:'待发送引用'})).toBeVisible();
    await send('quoted');
    await expect(chat.getByRole('button',{name:/跳到引用原消息/})).toBeVisible();
    await expect(chat.getByText('done',{exact:true}).last()).toBeVisible();
    await chat.getByRole('combobox',{name:'发送模式'}).selectOption('batch');
    await send('batched-one');
    await send('batched-two');
    await page.getByRole('button',{name:'发送批量内容',exact:true}).click();
    await expect(chat.getByText('done',{exact:true})).toHaveCount(2);
    await chat.getByRole('combobox',{name:'发送模式'}).selectOption('immediate');
    await chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'}).fill('brief check');
    await chat.getByRole('button',{name:'简要压缩',exact:true}).click();
    await expect(chat.getByRole('separator',{name:'简要压缩'})).toBeVisible();
    await expect(chat.getByText('brief check',{exact:true}).last()).toBeVisible();
    await expect(chat.getByText('done',{exact:true}).last()).toBeVisible();
    const checkArchivedUsage=async()=>{
      await expect(chat.getByText('measured',{exact:true})).toHaveCount(1);
      await expect(stats).toHaveCount(1);
      await expect(stats).toHaveAttribute('title',/Total 240.*Cache 120.*Output 40[\s\S]*Estimated USD: (?!unknown)/);
    };
    await checkArchivedUsage();
    await chat.getByRole('button',{name:'新开',exact:true}).click();
    await expect(chat.getByRole('separator',{name:'新开会话'})).toBeVisible();
    await checkArchivedUsage();
    await send('post-reset');
    // The optimistic bubble can precede the POST. Reload only after the agent's receipt.
    const resetInput=chat.getByRole('article').filter({has:page.getByText('post-reset',{exact:true})});
    await expect(resetInput.getByRole('status',{name:'已发送'})).toBeVisible();
    await page.reload();
    await expect(chat.getByText('post-reset',{exact:true})).toHaveCount(1);
    await checkArchivedUsage();
    await expect(chat.getByText('fresh answer',{exact:true})).toHaveCount(1);
    await expect(chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toHaveText('');
    await page.setViewportSize({width:390,height:844});
    await expect(chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toBeInViewport();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await expect(chat.getByText('fresh answer',{exact:true})).toBeInViewport();
    await send('shell-meter');
    await expect.poll(()=>meterRequests).toBe(3);
    await inspectDraft();
    await expect(draft).toBeInViewport();
    advance!();
    await expect.poll(()=>meterRequests).toBe(4);
    const progress=chat.locator('.session-chat-progress').filter({hasText:'正在检查文件'});
    const header=progress.locator('summary .session-chat-message-statistics');
    const step=progress.locator('.session-chat-progress-entry').filter({hasText:'正在检查文件'}).locator('.session-chat-message-statistics');
    for(const reload of [false,true]){
      if(reload)await page.reload();
      await expect(header).toHaveAttribute('title',/Total 120.*Cache 60.*Estimated USD: (?!unknown)/);
      await expect(header).toContainText('1 round | 1 call');
      await expect(step).toHaveAttribute('title',/Total 120.*Cache 60/);
      await expect(progress.locator('.session-chat-progress-pending .session-chat-message-statistics')).toHaveText('等待用量回执');
    }
    const shell = chat.locator('.session-chat-live-tool').filter({hasText:'printf start'});
    await expect(shell).toBeVisible();
    await expect(chat.getByText('等待模型响应',{exact:true})).toHaveCount(0);
    await expect(shell).not.toContainText('hidden-input');
    const status = shell.locator('.conversation-card-meta');
    await expect(status).toHaveText('失败');
    expect(await status.evaluate(el=>el.scrollWidth <= el.clientWidth)).toBe(true);
    await chat.locator('.session-chat-progress-pending').last().screenshot({path:info.outputPath(cli+'-tool.png')});
    await shell.click();
    const detail = page.getByRole('dialog',{name:'工具调用详情'});
    await detail.getByRole('button',{name:'加载完整命令'}).click();
    await expect(detail).toContainText('verify-full-command');
    await expect(detail).not.toContainText('hidden-input');
    await detail.getByRole('button',{name:'关闭工具调用详情'}).click();
    await expect(detail).toHaveCount(0);
    advance!();
    await expect(chat.getByText('measured',{exact:true})).toHaveCount(2);
    await expect(progress.locator('.session-chat-final-meta .session-chat-message-statistics')).toHaveAttribute('title',/Total 240.*Cache 120/);
    await expect(progress.locator('.session-chat-final-step .session-chat-message-statistics')).toHaveAttribute('title',/Total 120.*Cache 60/);
    await expect(step).toHaveAttribute('title',/Total 120.*Cache 60/);
    await expect(footer).toContainText('360');
    await assertSettled();
    await page.screenshot({path:info.outputPath(cli+'-narrow.png')});
    await page.setViewportSize({width:1280,height:720});
    await assertSettled();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

test.describe('managed mobile conversation',()=>{
  test.use({hasTouch:true,isMobile:true,viewport:{width:375,height:812},
    userAgent:'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148'});
  for(const cli of ['opencode','deepseek','pi'])test(cli+' sends twice on a phone without duplicate or pending rows',async({page}, info)=>{
    await prepareProjects(page);
    // Different mobile scenarios must not collapse into one credential in the shared catalog.
    const id='mobile'+cli+info.retry;
    const created=await page.request.post('/api/agent-management/'+cli+'/providers',{data:{
      id,name:id,kind:'api',apiKey:'fixture-only-'+id,fields:{baseUrl:'http://127.0.0.1:1/v1',models:['fixture','other'],defaultModel:'other',protocol:'responses'}
    }});
    expect(created.ok()).toBeTruthy();
    await page.goto('/');
    await page.getByRole('button',{name:'在 '+projects[0]+' 新建 agent'}).tap();
    const dialog=page.getByRole('dialog').last();
    await dialog.getByLabel('类型').selectOption(cli);
    await dialog.getByLabel('账号',{exact:true}).selectOption({label:id});
    await dialog.getByRole('button',{name:'新建 agent',exact:true}).tap();
    const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
    const models=chat.getByLabel('选择模型',{exact:true});
    await expect(models).toBeEnabled();
    await models.selectOption('fixture');
    await expect(models).toHaveValue('fixture');
    for(const [text,reply] of [['1','first reply'],['在不在啊','second reply']]){
      await chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'}).fill(text);
      await chat.getByRole('button',{name:'发送消息',exact:true}).tap();
      await expect(chat.getByText(reply,{exact:true})).toBeVisible();
    }
    await expect(chat.locator('.session-chat-user-text')).toHaveText(['1','在不在啊']);
    await expect(chat.getByText(/等待 Agent 接收|分页标识无效|恢复或重载时应用/)).toHaveCount(0);
    await expect(chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toBeInViewport();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await page.screenshot({path:info.outputPath(cli+'-phone.png')});
  });
});

test('switches managed engines in place and sends after reload', async ({page}, info) => {
  await prepareProjects(page);
  const id = 'transfer' + info.retry;
  for (const cli of ['pi','deepseek','opencode']) {
    const created = await page.request.post('/api/agent-management/'+cli+'/providers', {data:{
      id,name:id,kind:'api',apiKey:'fixture-only-'+id,fields:{baseUrl:'http://127.0.0.1:1/v1',models:['fixture','other'],protocol:'responses'}
    }});
    expect(created.ok()).toBeTruthy();
  }
  await page.goto('/');
  await page.getByRole('button',{name:'项目列表',exact:true}).click();
  await page.getByRole('button',{name:'打开项目 '+projects[0]}).click();
  const dialog=page.getByRole('dialog').last();
  await dialog.getByLabel('选择打开方式').selectOption('opencode');
  await dialog.getByLabel('账号 / API Key',{exact:true}).selectOption({label:id});
  await dialog.getByRole('button',{name:'新建 agent',exact:true}).click();
  const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  const select=chat.getByLabel('选择 Engine',{exact:true});
  const editor=chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
  await expect(select).toBeEnabled();
  await editor.fill('source-question');
  await editor.press('Enter');
  await expect(chat.getByText('done',{exact:true})).toBeVisible();
  for (const target of ['pi','deepseek']) {
    await select.selectOption(target);
    const transfer=page.getByRole('dialog').last();
    await transfer.getByLabel('目标账号').selectOption({label:id});
    await transfer.getByLabel('目标模型').selectOption('other');
    await transfer.getByRole('radio',{name:'完整迁移'}).check();
    await transfer.getByRole('button',{name:'切换 Engine',exact:true}).click();
    await expect(select).toHaveValue(target);
    await page.reload();
    await expect(select).toHaveValue(target);
    await expect(chat.getByLabel('选择模型',{exact:true})).toHaveValue('other');
    await editor.fill('check-import');
    await editor.press('Enter');
    await expect(chat.getByText('imported',{exact:true}).last()).toBeVisible();
  }
});
