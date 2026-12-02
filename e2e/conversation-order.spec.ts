import {expect,test} from '@playwright/test';
import {appendFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {join} from 'node:path';

test('sending, early native echoes, late history and reload preserve causal message order',async({page},testInfo)=>{
  const auth=await(await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const root=join(process.cwd(),'.test-data/e2e'),projectPath=join(root,'order-project');mkdirSync(projectPath,{recursive:true});
  const {project}=await(await page.request.post('/api/projects',{data:{name:'Message order',path:projectPath}})).json();
  const {session}=await(await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:projectPath,mode:'terminal'}})).json();
  const native='019ff001-aaaa-7aaa-8aaa-aaaaaaaaaaaa';const dir=join(root,'home/.codex/sessions');mkdirSync(dir,{recursive:true});const log=join(dir,`rollout-order-${native}.jsonl`);
  const id=(_turn:string,role:string,item:string)=>createHash('sha256').update(`item:${role}:${item}`).digest('hex').slice(0,32);
  const record=(turn:string,role:string,item:string,text:string,timestamp:string)=>JSON.stringify({type:'response_item',timestamp,payload:{type:'message',id:item,role,phase:role==='assistant'?'final_answer':undefined,internal_chat_message_metadata_passthrough:{turn_id:turn},content:[{type:role==='user'?'input_text':'output_text',text}]}})+'\n';
  writeFileSync(log,record('t0','user','q0','之前的问题','2099-01-01T00:00:00Z')+record('t0','assistant','a0','之前的答复','2099-01-02T00:00:00Z'));
  const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3'),db=new Database(join(root,'agentmanager.db'));
  try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'顺序测试'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
  let push!:(data:string)=>void;
  await page.routeWebSocket('**/conversation/stream*',socket=>{push=data=>socket.send(data);push(JSON.stringify({type:'snapshot',messages:[],busy:false,stage:'idle'}));});
  let release!:()=>void;let submitted:{input:string;client_id:string}|undefined;
  await page.route(`**/api/sessions/${session.id}/input`,async route=>{
    submitted=route.request().postDataJSON();await new Promise<void>(resolve=>{release=resolve;});
    await route.fulfill({status:202,contentType:'application/json',body:JSON.stringify({status:'submitted'})});
  });
  await page.goto('/');const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  await expect(chat.getByText('Event stream connected')).toBeVisible();
  const bodies=chat.locator('.session-chat-message .session-chat-body');
  const expectBodies=async(value:string[])=>expect.poll(()=>bodies.evaluateAll(nodes=>nodes.map(node=>{const clone=node.cloneNode(true) as HTMLElement;clone.querySelectorAll('.session-chat-message-meta').forEach(meta=>meta.remove());return clone.textContent?.trim()||'';}))).toEqual(value);
  const expected=['之前的问题','之前的答复'];await expectBodies(expected);
  for(let round=1;round<=2;round++) {
    submitted=undefined;
    await chat.getByRole('textbox').fill('继续');await chat.getByRole('button',{name:'发送消息',exact:true}).click();
    expected.push('继续');await expectBodies(expected);
    await expect.poll(()=>submitted?.client_id).toMatch(/^[a-f0-9]{32}$/);
    // The request is still deliberately blocked: clearing must not wait for
    // HTTP acknowledgement or a native user-message echo.
    await expect(chat.getByRole('textbox')).toHaveText('',{timeout:1000});
    if(round===2) {
      release();await expect(chat.getByRole('textbox')).toHaveText('');
      await expect(chat.getByText('尚未收到正文，收到后会立即逐段显示。',{exact:true})).toHaveCount(0);
    }
    const turn='t1',stamp=`201${round}-01-01T00:00:00Z`;
    // Public IDs follow the stable native item identity across live/history;
    // container turn IDs and timestamps do not determine identity or order.
    const user={id:id(turn,'user',`log-user-${round}`),role:'user',text:'继续',timestamp:stamp,turn_id:'live-'+turn,client_id:submitted!.client_id};
    const answer={id:id(turn,'assistant',`a${round}`),role:'assistant',phase:round===1?'commentary':'final',text:`第 ${round} 轮答复\n`,timestamp:stamp,turn_id:'live-'+turn,streaming:true};
    push(JSON.stringify({type:'snapshot',messages:[user,answer],busy:true,stage:'answering',turn_id:turn}));
    expected.push(answer.text.trim());await expectBodies(expected);
    await expect(chat.getByText('追问已提交，Codex 正在继续执行',{exact:true})).toHaveCount(0);
    appendFileSync(log,record(turn,'user',`log-user-${round}`,'继续',stamp)+record(turn,'assistant',`a${round}`,answer.text.trim(),stamp).replace('"phase":"final_answer"',`"phase":"${round===1?'commentary':'final_answer'}"`));
    push(JSON.stringify({type:'snapshot',messages:[user,{...answer,streaming:false}],busy:round===1,stage:round===1?'tools':'idle',turn_id:turn}));
    // Let durable reconciliation run before the HTTP send is acknowledged.
    await expect(chat.locator(`[data-chat-message-id="${id(turn,'user',`log-user-${round}`)}"]`)).toHaveCount(1);
    await expect(chat.locator(`[data-chat-message-id="${id(turn,'assistant',`a${round}`)}"]`)).toHaveAttribute('data-streaming','false');
    await expectBodies(expected);if(round===1)release();await expect(chat.getByRole('textbox')).toHaveText('');
    // Replaying the same live snapshot must not resurrect its aliased user ID.
    push(JSON.stringify({type:'snapshot',messages:[user,{...answer,streaming:false}],busy:round===1,stage:round===1?'tools':'idle',turn_id:turn}));
    await expectBodies(expected);
  }
  // A delayed progress event can arrive after the final answer. Both items
  // already exist when their authoritative history order becomes available.
  const progress={id:id('t2','assistant','progress'),role:'assistant',phase:'commentary',text:'正在整理',timestamp:'2026-01-01T00:00:00Z',turn_id:'t2'};
  const final={id:id('t2','assistant','final'),role:'assistant',phase:'final',text:'整理完成',timestamp:'2026-01-01T00:00:01Z',turn_id:'t2'};
  push(JSON.stringify({type:'snapshot',messages:[final,progress],busy:false,stage:'idle'}));
  await expectBodies([...expected,final.text,progress.text]);
  appendFileSync(log,record('t2','assistant','progress',progress.text,progress.timestamp).replace('"phase":"final_answer"','"phase":"commentary"')+record('t2','assistant','final',final.text,final.timestamp));
  const history=await expect.poll(async()=>{
    const response=await page.request.get(`/api/sessions/${session.id}/conversation`);
    const data=await response.json();return data.messages.filter((item:{id:string})=>[progress.id,final.id].includes(item.id));
  }).toHaveLength(2).then(async()=>{
    const response=await page.request.get(`/api/sessions/${session.id}/conversation`);const data=await response.json();
    return data.messages.filter((item:{id:string})=>[progress.id,final.id].includes(item.id));
  });
  push(JSON.stringify({type:'history',messages:history}));
  expected.push(progress.text,final.text);await expectBodies(expected);
  push(JSON.stringify({type:'history',messages:history}));await expectBodies(expected);
  // Native history includes injected context as a second user-role item in this turn.
  const stamp='2026-01-01T00:00:02Z', prompt='请按截图修改代码', answer='已按截图修改';
  appendFileSync(log,record('context-turn','user','submitted-input',prompt,stamp)
    +JSON.stringify({type:'event_msg',timestamp:stamp,payload:{type:'item_completed',turn_id:'context-turn',
      item:{type:'UserMessage',id:'input-echo',client_id:'browser-input',content:[{type:'text',text:prompt}]}}})+'\n'
    +record('context-turn','user','injected','<octoally_platform_skills>\n## Available platform skills\n</octoally_platform_skills>',stamp)
    +record('context-turn','assistant','answered',answer,stamp));
  const pageWithContext=await (await page.request.get(`/api/sessions/${session.id}/conversation`)).json();
  const turnMessages=pageWithContext.messages.filter((item:{turn_id?:string})=>item.turn_id==='context-turn');
  expect(turnMessages).toHaveLength(3);
  expect(turnMessages[0].client_id).toBe('browser-input');
  push(JSON.stringify({type:'history',messages:turnMessages}));
  expected.push(prompt,answer);
  await expectBodies(expected);
  await page.getByRole('button',{name:'原始终端',exact:true}).click();await page.getByRole('button',{name:'对话',exact:true}).click();await expectBodies(expected);
  await page.reload();await expect(chat.getByText('Event stream connected')).toBeVisible();await expectBodies(expected);
  await page.screenshot({path:testInfo.outputPath('message-order.png')});
  await page.request.delete(`/api/sessions/${session.id}`);
});
