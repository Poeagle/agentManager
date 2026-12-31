import {expect,test} from '@playwright/test';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {mkdirSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {automaticConversationContext} from '../server/src/shared/conversation-context';

test('new empty Codex session survives its creation connection, reload and first manual input',async({page})=>{
 const require=createRequire(import.meta.url),{WebSocketServer}=require('../server/node_modules/ws');
 const root=join(process.cwd(),'.test-data/e2e'),path=join(root,'empty-session-project'),logs=join(root,'home/.codex/sessions');
 mkdirSync(path,{recursive:true});mkdirSync(logs,{recursive:true});
 const native='019ff001-5151-7515-8515-515151515151',log=join(logs,`rollout-${native}.jsonl`);
 const row=(type:string,payload:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';
 const fake=join(path,'fake-codex.mjs');writeFileSync(fake,"process.stdout.write('Ready\\n');setInterval(()=>{},1000);");
 const titleRequests:{messages:Array<{role:string;content:string}>}[]=[];
 const model=createServer(async(req,res)=>{
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  titleRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
  res.writeHead(200,{'Content-Type':'application/json'});
  res.end(JSON.stringify({choices:[{message:{content:'手动输入验证'}}]}));
 });
 const server=createServer(),wss=new WebSocketServer({server});let persisted=false,sessionId:string|undefined;const inputs:any[]=[],starts:any[]=[],injected:string[]=[];
 let releaseStart:(()=>void)|undefined;
 const emit=(method:string,params:unknown)=>{for(const client of wss.clients)if(client.readyState===1)client.send(JSON.stringify({method,params}));};
 wss.on('connection',(socket:any)=>socket.on('message',(bytes:any)=>{
  const f=JSON.parse(bytes);if(!f.id||!f.method)return;let result:any={};
  if(f.method==='thread/turns/list'&&!persisted){socket.send(JSON.stringify({id:f.id,error:{code:-32600,message:'thread '+native+' is not materialized yet; thread/turns/list is unavailable'}}));return;}
  if(f.method==='thread/resume'&&!persisted){socket.send(JSON.stringify({id:f.id,error:{code:-32600,message:`thread not loaded: ${native}`}}));return;}
  if(f.method==='thread/start'){
   // Reject speculative refills to keep the fixture single-threaded.
   if(persisted){socket.send(JSON.stringify({id:f.id,error:{code:-32600,message:'fixture has one slot'}}));return;}
   starts.push(f.params);
   releaseStart=()=>socket.send(JSON.stringify({id:f.id,result:{thread:{id:native}}}));
   return;
  }
  if(f.method==='thread/inject_items'){
   expect(f.params.items.every((item:any)=>item.role==='developer')).toBe(true);
   if(!persisted)writeFileSync(log,row('session_meta',{id:native}));
   persisted=true;
   for(const item of f.params.items){injected.push(item.content[0].text);appendFileSync(log,row('response_item',item));}
  }
  if(['thread/read','thread/resume'].includes(f.method))result={thread:{id:native,path:log,status:{type:'idle'}}};
  if(['thread/turns/list','thread/queue/list','model/list'].includes(f.method))result={data:[]};
  if(f.method==='turn/start'){
   inputs.push(f.params);result={turn:{id:'manual-turn'}};
   appendFileSync(log,row('event_msg',{type:'task_started',turn_id:'manual-turn'})+row('response_item',{type:'message',id:'manual-user',role:'user',content:[{type:'input_text',text:f.params.input[0].text}]})+row('response_item',{type:'message',id:'manual-answer',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'收到手动消息'}]})+row('event_msg',{type:'task_complete',turn_id:'manual-turn'}));
   setTimeout(()=>{emit('turn/started',{threadId:native,turn:{id:'manual-turn'}});emit('item/completed',{threadId:native,turnId:'manual-turn',item:{type:'agentMessage',id:'manual-answer',phase:'final_answer',text:'收到手动消息'}});emit('turn/completed',{threadId:native,turn:{id:'manual-turn',status:'completed'}});},50);
  }
  socket.send(JSON.stringify({id:f.id,result}));
 }));
 await new Promise<void>(resolve=>server.listen(join(root,'codex.sock'),resolve));
 await new Promise<void>(resolve=>model.listen(0,'127.0.0.1',resolve));
 try{
  const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBe(true);
  const modelPort=(model.address() as {port:number}).port;
  expect((await page.request.put('/api/platform-ai/config',{data:{enabled:true,source:{kind:'api'},endpoint:`http://127.0.0.1:${modelPort}/v1`,api_key:'fixture',model:'title-test'}})).ok()).toBe(true);
  const created=await page.request.post('/api/projects',{data:{name:'空白会话回归',path}});expect(created.ok()).toBe(true);
  const {project}=await created.json();
  await page.request.put('/api/settings',{data:{settings:{session_codex_command:`node '${fake}'`,statusline_prompted:'true'}}});
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'home'}}});
  await page.goto('/');await page.getByRole('button',{name:'在 空白会话回归 新建 agent',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'新建 agent · 空白会话回归'});await dialog.getByRole('combobox',{name:'选择打开方式'}).selectOption('codex');
  const creation=page.waitForResponse(response=>response.url().endsWith('/api/sessions')&&response.request().method()==='POST');
  let answered=false;
  void creation.then(()=>{answered=true;},()=>{});
  const submit=dialog.getByRole('button',{name:'新建 agent',exact:true});
  const chat=page.getByRole('region',{name:'会话对话'});
  await expect.poll(()=>!!releaseStart).toBe(true);
  expect(persisted).toBe(false);
  expect(answered).toBe(false);
  await expect(dialog).toBeVisible();
  await expect(chat).not.toBeVisible();
  await expect(submit).toBeDisabled();
  releaseStart!();
  await expect(submit).toBeEnabled();
  expect(starts).toHaveLength(1);
  expect(persisted).toBe(false);
  expect(inputs).toEqual([]);
  await submit.click();
  const response=await creation;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).not.toHaveProperty('task');
  const session=(await response.json()).session;
  sessionId=session.id;
  expect(session).toMatchObject({status:'running',native_session_id:native});
  expect(persisted).toBe(true);
  await expect(chat).toBeVisible();
  await expect(chat.getByText('Event stream connected',{exact:true})).toBeVisible();expect(persisted).toBe(true);expect(inputs).toEqual([]);
  expect(starts).toHaveLength(1);
  expect(starts[0]).not.toHaveProperty('developerInstructions');
  const startup=()=>injected.filter(text=>text.includes('<agents_tab_identity>'));
  expect(startup()).toHaveLength(1);
  expect(startup()[0].match(/<agents_tab_identity>/g)).toHaveLength(1);
  expect(startup()[0].match(/<agents_platform_skills>/g)).toHaveLength(1);
  expect(startup()[0]).toContain('agent-docs');
  expect(startup()[0]).not.toContain('8–12 个');
  expect(startup()[0]).toContain('未完成事项');
  expect(startup()[0]).toContain('自主决定');
  expect(startup()[0]).not.toMatch(/复杂任务先复述|任务结束前主动反思|before proceeding/);
  expect(startup()[0].match(/<agents_knowledge>/g)).toHaveLength(1);
  const check=async()=>{
   const response=await page.request.get(`/api/sessions/${sessionId}/conversation`);
   expect(response.status()).toBe(200);
   const {messages}=await response.json() as {messages:{text:string}[]};
   expect(messages.filter(message=>!automaticConversationContext(message.text))).toEqual([]);
   await expect(chat.getByRole('alert')).toHaveCount(0);
  };
  await check();await page.reload();await expect(chat.getByText('Event stream connected',{exact:true})).toBeVisible();await check();expect(inputs).toEqual([]);
  await chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'}).fill('这是首次手动输入');await chat.getByRole('button',{name:'发送消息',exact:true}).click();
  await expect.poll(()=>inputs.length).toBe(1);expect(inputs[0].input[0].text).toBe('这是首次手动输入');await expect(chat.getByText('收到手动消息',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'手动输入验证',exact:true})).toBeVisible();
  expect(titleRequests).toHaveLength(1);
  expect(JSON.parse(titleRequests[0].messages[1].content)).toEqual({question:'这是首次手动输入',answer:'收到手动消息'});
  await page.reload();await expect(chat.getByText('收到手动消息',{exact:true})).toHaveCount(1);expect(inputs).toHaveLength(1);
  await expect(page.getByRole('button',{name:'手动输入验证',exact:true})).toBeVisible();
  expect(startup()).toHaveLength(1);
 }finally{
  if (!persisted) releaseStart?.();
  if(sessionId)await page.request.delete(`/api/sessions/${sessionId}`,{timeout:3000}).catch(()=>{});
  await page.request.put('/api/settings',{data:{settings:{session_codex_command:'codex'}},timeout:3000}).catch(()=>{});
  await page.request.put('/api/platform-ai/config',{data:{enabled:false,clear_api_key:true,endpoint:'',model:''},timeout:3000}).catch(()=>{});
  model.closeAllConnections();await new Promise<void>(resolve=>model.close(()=>resolve()));
  for(const client of wss.clients)client.terminate();await new Promise<void>(resolve=>wss.close(()=>resolve()));await new Promise<void>(resolve=>server.close(()=>resolve()));
 }
});
