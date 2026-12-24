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

  // Seed an offline subscription without launching an external Provider Engine.
  const Database=createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db=new Database(join(process.cwd(),'.test-data/e2e/agentmanager.db'));
  try {
    const key='agent_management_codex';
    const saved=db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    const settings=saved ? JSON.parse(saved.value) : {defaults:{},providers:[]};
    if (!settings.providers.some((item:{id:string})=>item.id==='transfer-grok')) {
      settings.providers.push({id:'transfer-grok',name:'Grok 2',enabled:true,kind:'responses',fields:{
        baseUrl:'http://127.0.0.1:1/v1',protocol:'responses',authMode:'grok_subscription',models:['fixture-model','grok-4.7'],
      }});
      db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(key,JSON.stringify(settings));
    }
  } finally {db.close();}
}

export async function selectSharedProvider(dialog:Locator) {
  await dialog.getByLabel('目标账号').selectOption({label:'Grok 2'});
  await dialog.getByLabel('目标模型').selectOption('grok-4.7');
}

export async function expectSharedProvider(workspace:Page|Locator) {
  const provider=workspace.getByRole('combobox',{name:'选择 Claude Provider'});
  await expect(provider).toHaveValue('claude-provider:_codex_transfer-grok');
  await expect(provider.locator('option:checked')).toHaveText('Grok 2');
  await expect(workspace.getByRole('combobox',{name:'选择模型'}).locator('option:checked')).toContainText('grok-4.7');
}
