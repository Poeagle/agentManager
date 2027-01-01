import {expect,test} from '@playwright/test';
import {mkdirSync} from 'node:fs';
import {join} from 'node:path';

test('creates, discovers, edits and selects the same Claude Provider in a new session',async({page},testInfo)=>{
 const status=await(await page.request.get('/api/auth/status')).json();
 expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{
  data:{username:'e2e-admin',password:'test-password'},
 })).ok()).toBeTruthy();
 const projectPath=join(process.cwd(),'.test-data/e2e/claude-provider-project');
 mkdirSync(projectPath,{recursive:true});
 const {project}=await(await page.request.post('/api/projects',{
  data:{name:'Claude Provider flow',path:projectPath},
 })).json();
 const endpoint='/api/agent-management/upstreams';
 await page.route('**'+endpoint+'/detect',route=>{
  expect(route.request().postDataJSON().protocol).toBe('anthropic_messages');
  return route.fulfill({json:{protocol:'anthropic_messages',models:[
   {model:'claude-fable-5',name:'Claude Fable 5'},
   {model:'claude-fable-5-1',name:'Claude Fable 5.1',context_window:500000,input_modalities:['text','image']},
  ]}});
 });
 await page.route('**/api/sessions',async route=>{
  if(route.request().method()!=='POST')return route.continue();
  const body=route.request().postDataJSON();
  return route.fulfill({json:{
   ok:true,
   session:{
    id:'claude-provider-flow',project_id:project.id,task:'',status:'pending',mode:'session',
    cli_type:'claude',agent_id:'claude',agent_environment_id:body.environment_id,
    native_session_id:'019ff001-2222-7222-8222-222222222222',
    pid:null,created_at:new Date().toISOString(),
   },
  }});
 });
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
 await page.setViewportSize({width:1440,height:1000});
 await page.goto('/');
 await page.getByTitle('My account').click();
 await page.getByRole('button',{name:'Agent 配置'}).click();
 await expect(page.getByRole('tab',{name:'API 上游'})).toHaveAttribute('aria-selected','true');
 await expect(page.getByRole('tab',{name:'其他接入'})).toHaveCount(0);
 await expect(page.getByRole('button',{name:'Anthropic Messages',exact:true})).toHaveCount(0);
 await page.getByRole('button',{name:'新增上游'}).click();
 const parent=page.getByRole('dialog',{name:'新增上游'});
 await parent.getByLabel('上游名称').fill('Claude fixture');
 await parent.getByLabel('API 地址').fill('https://claude.example.invalid');
 await parent.getByRole('button',{name:'保存并添加 Key'}).click();
 const form=page.getByRole('dialog',{name:/添加 Key ·/});
 await form.getByLabel('Key 名称').fill('Messages fixture');
 await form.getByLabel('Key 协议').selectOption('anthropic_messages');
 await form.getByLabel('API Key',{exact:true}).fill('fixture-only');
 await form.getByRole('button',{name:'探测模型'}).click();
 await form.getByLabel('启用 claude-fable-5-1',{exact:true}).check();
 const saved=page.waitForResponse(r=>r.url().endsWith(endpoint)&&r.request().method()==='PUT');
 await form.getByRole('button',{name:'保存 Key'}).click();
 const response=await saved;
 expect(response.ok()).toBe(true);
 const fields=response.request().postDataJSON().fields;
 expect(JSON.parse(fields.modelCapabilities)).toMatchObject({'claude-fable-5-1':{context_window:500000,input_modalities:['text','image']}});
 const environment='claude-provider:_codex_'+(await response.json()).keyId;
 const button=page.getByRole('button',{name:'编辑 Key Messages fixture'});
 await button.click();
 const edit=page.getByRole('dialog',{name:/编辑 Key ·/});
 await expect(edit.getByLabel('Key 协议')).toHaveValue('anthropic_messages');
 await edit.getByLabel('claude-fable-5-1 上下文长度').fill('500001');
 await edit.getByLabel(/计费倍率/).fill('1.2');
 await edit.getByRole('button',{name:'保存 Key'}).click();
 await expect(edit).toHaveCount(0);
 await page.setViewportSize({width:390,height:844});
 await button.click();
 await expect(edit.getByLabel('claude-fable-5-1 上下文长度')).toHaveValue('500001');
 await expect(edit.getByLabel(/计费倍率/)).toHaveValue('1.2');
 expect(await edit.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
 await page.setViewportSize({width:1440,height:1000});
 await testInfo.attach('claude-provider-form',{
  body:await page.screenshot({fullPage:true}),contentType:'image/png',
 });

 await page.goto('/');
 await page.getByRole('button',{name:'项目列表',exact:true}).click();
 await page.getByRole('button',{name:'打开项目 Claude Provider flow'}).click();
 const dialog=page.getByRole('dialog').last();
 const mode=page.getByRole('combobox',{name:'选择打开方式'});
 await mode.selectOption('claude');
 await expect(mode).toHaveValue('claude');
 const providerSelect=page.getByRole('combobox',{name:'新会话 Claude Provider'});
 await providerSelect.selectOption(environment);
 const created=page.waitForRequest(request=>
  new URL(request.url()).pathname==='/api/sessions'&&request.method()==='POST');
 await dialog
  .getByRole('button',{name:'新建 agent',exact:true}).click();
 expect((await created).postDataJSON()).toMatchObject({
  cli_type:'claude',environment_id:environment,client_id:expect.stringMatching(/^[a-f0-9]{32}$/),
 });
});
