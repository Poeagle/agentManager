import {expect, type Locator, type Page} from '@playwright/test';

export async function configureTransferTarget(page:Page, id:string) {
  const path='/api/agent-management/upstreams';
  const baseUrl='http://127.0.0.1:1/v1';
  const existing=await (await page.request.get('/api/agent-management?view=upstreams')).json();
  const target=existing.upstreams.find((u:{baseUrl:string})=>u.baseUrl===baseUrl)?.keys.find((k:{name:string})=>k.name==='Grok 2');
  if(target)return target.id as string;
  const shared=await page.request.put(path,{data:{action:'save_key',name:'Grok 2',baseUrl,apiKey:'fixture-only-'+id,
    fields:{protocol:'responses',models:['fixture-model','grok-4.7']}}});
  expect(shared.ok()).toBeTruthy();
  return (await shared.json()).keyId as string;
}

export async function selectSharedProvider(dialog:Locator) {
  const account=dialog.getByLabel('目标账号');
  const option=account.locator('option').filter({hasText:/Grok 2$/});
  await account.selectOption(await option.getAttribute('value') as string);
  await dialog.getByLabel('目标模型').selectOption('grok-4.7');
}

export async function expectSharedProvider(workspace:Page|Locator) {
  const provider=workspace.getByRole('combobox',{name:'选择 Claude Provider'});
  await expect(provider).toHaveValue(/^claude-provider:_codex__key_/);
  await expect(provider.locator('option:checked')).toHaveText(/Grok 2$/);
  await expect(workspace.getByRole('combobox',{name:'选择模型'}).locator('option:checked')).toContainText('grok-4.7');
}
