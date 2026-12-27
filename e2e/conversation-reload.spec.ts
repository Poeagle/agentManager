import {seedConversation} from './session-fixture';
import {test,expect} from '@playwright/test';
import {createServer} from 'http';
import {createRequire} from 'module';
import {mkdirSync,writeFileSync,appendFileSync} from 'fs';
import {join} from 'path';
const require=createRequire(import.meta.url),{WebSocketServer}=require('../server/node_modules/ws'),Database=require('../server/node_modules/better-sqlite3');
test('a managed session with a failed native config read retains its client, draft and images on rejected reload',async({page},testInfo)=>{
 const root=join(process.cwd(),'.test-data/e2e'),path=join(root,'reload-project'),native='019ff001-dead-7bee-8bee-deadbeef1238';mkdirSync(path,{recursive:true});mkdirSync(join(root,'home/.codex/sessions'),{recursive:true});
 const version='0.167.0',record=(payload:any)=>JSON.stringify({type:'event_msg',timestamp:new Date().toISOString(),payload})+'\n',log=join(root,'home/.codex/sessions',`rollout-${native}.jsonl`);
 const auto='# AGENTS.md instructions for /test\n\n<INSTRUCTIONS>\n项目规则，自动上下文。\n</INSTRUCTIONS>';
 writeFileSync(log,record({type:'user_message',message:auto})+record({type:'user_message',message:'请核对这段短消息'})+record({type:'task_complete',last_agent_message:'结果已经核对。'}));
 const fake=join(path,'fake-codex.mjs');writeFileSync(fake,"process.stdout.write('Isolated reload client ready\\n');setInterval(()=>{},1000);");
 const server=createServer(),wss=new WebSocketServer({server});let inputs=0,reads=0,rejectConfig=false;
 wss.on('connection',(socket:any)=>socket.on('message',(bytes:any)=>{const f=JSON.parse(bytes.toString());if(!f.id||!f.method)return;if(rejectConfig&&f.method==='config/read'){socket.send(JSON.stringify({id:f.id,error:{code:-32000,message:'Native config read rejected'}}));return;}let result:any={};if(f.method==='initialize')result={userAgent:`codex_cli_rs/${version}`};if(f.method==='thread/read'){reads++;result={thread:{id:native,status:{type:'idle'},model:'model-a',reasoningEffort:'high',cwd:path,cliVersion:'0.145.0'}};}if(f.method==='thread/turns/list')result={data:[]};if(f.method==='model/list')result={data:[{model:'model-a',displayName:'Model A',supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'}]};if(f.method==='turn/start')inputs++;socket.send(JSON.stringify({id:f.id,result}));}));await new Promise<void>(r=>server.listen(join(root,'codex.sock'),r));let id:string|undefined;
 try {
  const status=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const {project}=await(await page.request.post('/api/projects',{data:{name:'重载与特殊图片文字',path}})).json();const {session}=await(await seedConversation(page, project.id)).json();id=session.id;
  const db=new Database(join(root,'agentmanager.db'));try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,id);}finally{db.close();}
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light',session_codex_command:`node '${fake}'`}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id,label:'重载验证'}],activeTerminalId:id,explorerInstances:[],hiddenSessionIds:[]}}});
  await page.goto('/');const chat=page.getByRole('region',{name:'会话对话'}),input=chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'});await expect(chat.getByText('结果已经核对。',{exact:true})).toBeVisible();
  const context=chat.getByText('会话上下文',{exact:true});await expect(context).toBeVisible();expect((await context.boundingBox())!.height).toBeLessThanOrEqual(30);await context.click();await expect(chat.getByRole('list',{name:'已注入的上下文'}).getByRole('button',{name:/^AGENTS\.md/})).toHaveAttribute('aria-haspopup','dialog');await context.click();
  const body=chat.locator('.session-chat-message.user .session-chat-body').filter({hasText:'请核对这段短消息'});await expect(body.locator('time')).toHaveCount(1);const textBox=(await body.locator('.session-chat-user-text').boundingBox())!,timeBox=(await body.locator('time').boundingBox())!;expect(timeBox.y).toBeLessThan(textBox.y+textBox.height);
  await input.fill('保留草稿并预览图片');await input.evaluate(node=>{const canvas=document.createElement('canvas');canvas.width=24;canvas.height=24;canvas.getContext('2d')!.fillRect(0,0,24,24);const bytes=Uint8Array.from(atob(canvas.toDataURL().split(',')[1]),c=>c.charCodeAt(0));const data=new DataTransfer();data.items.add(new File([bytes],'first.png',{type:'image/png'}));data.items.add(new File([bytes],'second.png',{type:'image/png'}));node.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));});
  await expect(input.locator('[data-attachment-id][data-status=ready]')).toHaveCount(2);await expect(input).toContainText('图片 1');await expect(input).toContainText('图片 2');await expect(input.getByRole('button',{name:/移除/})).toHaveCount(2);await expect(input.locator('img')).toHaveCount(0);
  await input.getByRole('button',{name:'预览待发送图片 second.png'}).click();const image=page.getByRole('dialog',{name:'图片预览 · second.png'});await expect.poll(()=>image.getByRole('img').evaluate(node=>(node as HTMLImageElement).naturalWidth)).toBe(24);await page.keyboard.press('Escape');
  await expect(page.getByRole('button',{name:'重载 agent',exact:true})).toHaveCount(0);
  // Check reload permissions only after the original client has finished connecting.
  await expect(chat.getByText('Event stream connected',{exact:true})).toBeVisible();
  await expect.poll(()=>reads).toBeGreaterThan(0);
  const old=(await(await page.request.get(`/api/sessions/${id}`)).json()).session;
  // Reconnecting the same managed thread checks the native service, without creating a new thread.
  rejectConfig=true;
  const response=await page.request.post(`/api/sessions/${id}/reload`);
  rejectConfig=false;
  expect(response.status()).toBe(409);
  expect((await response.json()).error).toContain('Native config read rejected');
  expect((await (await page.request.get(`/api/sessions/${id}`)).json()).session.pid).toBe(old.pid);
  const current=(await(await page.request.get(`/api/sessions/${id}`)).json()).session;expect(current.codex_session_id).toBe(native);expect(current.status).toBe('running');await expect(input).toContainText('保留草稿并预览图片');await expect(input.locator('[data-attachment-id][data-status=ready]')).toHaveCount(2);await expect(chat.getByText('结果已经核对。',{exact:true})).toBeVisible();expect(inputs).toBe(0);
  await page.screenshot({path:testInfo.outputPath('inline-images-retained.png')});
  await input.evaluate(node=>{const token=node.querySelectorAll('[data-attachment-id]')[1],range=document.createRange();range.setStartAfter(token);range.collapse(true);const selection=window.getSelection()!;selection.removeAllRanges();selection.addRange(range);(node as HTMLElement).focus();});await page.keyboard.press('Backspace');await expect(input.locator('[data-attachment-id]')).toHaveCount(1);await expect(input).toContainText('图片 1');await expect(input).not.toContainText('图片 2');
  const before=reads;await page.getByRole('button',{name:'Refresh session status'}).click();await expect.poll(()=>reads).toBeGreaterThan(before);
  await expect(chat.getByText('Event stream connected',{exact:true})).toBeVisible();
  appendFileSync(log,JSON.stringify({type:'response_item',timestamp:new Date().toISOString(),payload:{type:'message',id:'file-update',role:'assistant',phase:'commentary',internal_chat_message_metadata_passthrough:{turn_id:'file-update-turn'},content:[{type:'output_text',text:'文件变化实时显示'}]}})+'\n');for(const client of wss.clients){client.send(JSON.stringify({method:'turn/started',params:{threadId:native,turn:{id:'file-update-turn',status:'inProgress'}}}));client.send(JSON.stringify({method:'item/completed',params:{threadId:native,turnId:'file-update-turn',item:{type:'agentMessage',id:'file-update',phase:'commentary',text:'文件变化实时显示'}}}));}await expect.poll(async()=>{const response=await page.request.get(`/api/sessions/${id}/conversation`);return (await response.json()).messages.some((m:any)=>m.text==='文件变化实时显示');},{timeout:5000}).toBe(true);await expect(chat.getByRole('region',{name:'codex 进展'})).toBeVisible({timeout:5000});await expect(chat.getByText('文件变化实时显示',{exact:true})).toBeVisible();
 }finally {if(id)await page.request.delete(`/api/sessions/${id}`,{timeout:3000}).catch(()=>{});await page.request.put('/api/settings',{data:{settings:{session_codex_command:'codex'}},timeout:3000}).catch(()=>{});for(const client of wss.clients)client.terminate();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));}
});
