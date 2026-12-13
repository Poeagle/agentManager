import {expect, type Page} from '@playwright/test';

export async function configureTransferTarget(page:Page, id:string) {
  const provider = await page.request.post('/api/agent-management/claude/providers',{data:{
    id,name:'Fixture Claude',apiKey:'fixture-only',
    fields:{baseUrl:'http://127.0.0.1:1',models:['fixture-model'],defaultModel:'fixture-model'},
  }});
  // The offline fixture can be saved even when model verification is unavailable.
  expect([200,201,502],await provider.text()).toContain(provider.status());
}
