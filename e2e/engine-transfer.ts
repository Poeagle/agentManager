import {createRequire} from 'node:module';
import {join} from 'node:path';
import {expect, type Locator, type Page} from '@playwright/test';

export async function configureTransferTarget(page:Page, id:string) {
  const provider = await page.request.post('/api/agent-management/claude/providers',{data:{
    id,name:'Fixture Claude',apiKey:'fixture-only',
    fields:{baseUrl:'http://127.0.0.1:1',models:['fixture-model'],defaultModel:'fixture-model'},
  }});
  // The offline fixture can be saved even when model verification is unavailable.
  expect([200,201,502],await provider.text()).toContain(provider.status());

  // Store an offline API credential through the normal settings path. A
  // subscription with no login is unavailable and cannot be a transfer target.
  const shared = await page.request.post('/api/agent-management/codex/providers',{data:{
    id:'transfer-grok', name:'Grok 2', enabled:false, apiKey:'fixture-only',
    fields:{baseUrl:'http://127.0.0.1:1/v1',protocol:'responses',models:['fixture-model','grok-4.7']},
  }});
  // Two scenarios share this fixture when run together.
  expect([200,201,409],await shared.text()).toContain(shared.status());
  // Enable it only in the isolated test DB to avoid launching a Provider Engine.
  const Database=createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db=new Database(join(process.cwd(),'.test-data/e2e/agentmanager.db'));
  try {
    const key='agent_management_codex';
    const saved=db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    const settings=JSON.parse(saved.value);
    const target=settings.providers.find((item:{id:string})=>item.id==='transfer-grok');
    target.enabled=true;
    db.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify(settings),key);
  } finally {db.close();}
}

export async function selectSharedProvider(dialog:Locator) {
  await dialog.getByLabel('目标账号').selectOption('claude-provider:_codex_transfer-grok');
  await dialog.getByLabel('目标模型').selectOption('grok-4.7');
}

export async function expectSharedProvider(workspace:Page|Locator) {
  const provider=workspace.getByRole('combobox',{name:'选择 Claude Provider'});
  await expect(provider).toHaveValue('claude-provider:_codex_transfer-grok');
  await expect(provider.locator('option:checked')).toHaveText(/Grok 2$/);
  await expect(workspace.getByRole('combobox',{name:'选择模型'}).locator('option:checked')).toContainText('grok-4.7');
}
