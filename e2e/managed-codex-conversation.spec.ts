import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require=createRequire(import.meta.url);
const {WebSocketServer}=require('../server/node_modules/ws') as typeof import('../server/node_modules/ws');

import {configureTransferTarget, expectSharedProvider, selectSharedProvider} from './engine-transfer';

// Exercise Fast Refresh in one browser without enabling file watches or
// changing the dev server for the rest of the suite.
async function installAppRefresh(page:Page) {
  await page.route('**/src/main.tsx',route=>route.fulfill({
    contentType:'text/javascript',
    body:`import {injectIntoGlobalHook} from '/@react-refresh';
      injectIntoGlobalHook(window);
      await import('/src/main.tsx?boot');`,
  }));
  await page.route('**/src/App.tsx*',async route=>{
    const response=await route.fetch();
    await route.fulfill({response,body:await response.text()+`
      import {register} from '/@react-refresh';
      register(ProjectView, 'ProjectView');
      register(App, 'App');
      register(Dashboard, 'Dashboard');
    `});
  });
}

async function refreshApp(page:Page) {
  await page.evaluate(`(async()=>{
    const runtime=await import('/@react-refresh');
    const before=await import('/src/App.tsx');
    const after=await import('/src/App.tsx?t='+Date.now());
    await new Promise((resolve,reject)=>{
      window.__registerBeforePerformReactRefresh(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const error=runtime.validateRefreshBoundaryAndEnqueueUpdate('App',before,after);
      if(error)reject(Error(error));
    });
  })()`);
}

for(const scenario of ['managed','legacy','transfer','new','brief','live','move'])test(scenario==='move' ?
  'Moves selected agents across projects with a brief handoff and retains history on reload' : scenario==='live' ?
  'shows the first brief input and live answer after an app hot update without reloading' :scenario==='new'||scenario==='brief' ?
  'follows the sent message as archived diagrams finish rendering after '+scenario :scenario==='transfer' ? 'Switch engines twice in a project, retaining the draft on reload' : scenario==='legacy'
  ?'One reload converts a legacy Codex terminal to chat and keeps its draft'
  :'Codex opens a replacement conversation and accepts input without connecting the terminal', async ({page},testInfo) => {
  const follow=scenario==='brief'||scenario==='new';
  const chart=['```mermaid','pie','  "第一段" : 33','  "第二段" : 42','  "第三段" : 25','```'].join('\n');
  const legacy=scenario==='legacy';
  const suffix=testInfo.repeatEachIndex ? '-'+testInfo.repeatEachIndex : '';
  const root=join(process.cwd(),'.test-data/e2e');
  const projectPath=join(root,`${scenario}-codex`+suffix),historyPath=join(root,'home/.codex/sessions');
  mkdirSync(projectPath,{recursive:true});mkdirSync(historyPath,{recursive:true});
  const engine=createServer();
  const sockets=new WebSocketServer({server:engine});
  // Native thread/start alone does not create a rollout. Count only durable
  // conversations and separately verify that the browser can use a standby.
  const workspaces=new Map<string,string>();
  const extra:string[]=[];
  const blanks=new Set<string>();
  const switchBlanks=new Set<string>();
  const staleBlanks=new Set<string>();
  const created:string[]=[], sent:Array<{threadId:string;input:Array<{text:string}>}>=[];
  let forkHasPlatformTools=false;
  sockets.on('connection',socket=>socket.on('message',raw=>{
    const {id,method,params}=JSON.parse(raw.toString());
    if (!id) return;
    let result:unknown={};
    let threadId=params?.threadId;
    if (method==='thread/start') {
      threadId=randomUUID();blanks.add(threadId);workspaces.set(threadId,params.cwd);
      // A project creation slot must never satisfy a different agent's switch.
      if(sessionId && params.config?.shell_environment_policy?.set?.AGENT_MANAGER_COLLABORATION_SESSION?.startsWith('ad1.'+sessionId+'.'))
        switchBlanks.add(threadId);
    }
    if(method==='thread/delete')blanks.delete(threadId);
    if(method==='thread/turns/list'&&blanks.has(threadId)){
      socket.send(JSON.stringify({id,error:{code:-32600,message:'thread '+threadId+' is not materialized yet; thread/turns/list is unavailable'}}));
      return;
    }
    if((method==='thread/inject_items'||method==='turn/start')&&blanks.delete(threadId)){
      created.push(threadId);
      writeFileSync(join(historyPath,'rollout-'+threadId+'.jsonl'),JSON.stringify({
        type:'session_meta',timestamp:new Date().toISOString(),payload:{id:threadId,cwd:workspaces.get(threadId)??projectPath,model_provider:'openai'},
      })+'\n'+((scenario==='transfer'||scenario==='move') && created.length===1 ? ['user_message','task_complete'].map(type=>JSON.stringify({
        type:'event_msg',timestamp:new Date().toISOString(),payload:{type,message:'Earlier request',last_agent_message:'Earlier response'},
      })+'\n').join(''):(follow||scenario==='managed'||scenario==='live') && created.length===1
        ? Array.from({length:25},(_,i)=>follow && i===24 ? [
          ['event_msg',{type:'task_started',turn_id:'chart'}],
          ['event_msg',{type:'user_message',message:'归档前的问题 24'}],
          ['turn_context',{turn_id:'chart',model:'gpt-6.1-sol',service_tier:'default'}],
          ['response_item',{type:'message',id:'chart-final',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:chart}]}],
          ['token_usage_record',{turn_id:'chart',response_id:'chart-bill',usage:{input_tokens:10000,cached_input_tokens:9000,output_tokens:200,reasoning_output_tokens:20,total_tokens:10200}}],
          ['event_msg',{type:'task_complete',turn_id:'chart',last_agent_message:chart}],
        ].map(([type,payload],index)=>JSON.stringify({type,payload,timestamp:new Date(Date.now()-(5-index)*1000).toISOString()})+'\n').join('')
          : ['user_message','task_complete'].map(type=>JSON.stringify({
          type:'event_msg',timestamp:new Date().toISOString(),
          payload:{type,message:'归档前的问题 '+i,last_agent_message:'归档前的回答 '+i},
        })+'\n').join('')).join(''):''));
    }
    if(method==='thread/fork'){
      threadId=randomUUID();
      created.push(threadId);
      copyFileSync(join(historyPath,'rollout-'+params.threadId+'.jsonl'),join(historyPath,'rollout-'+threadId+'.jsonl'));
      forkHasPlatformTools=!!params.config?.['mcp_servers.agent_manager']&&!!params.config?.shell_environment_policy?.set?.AGENT_MANAGER_COLLABORATION_SESSION;
    }
    const thread={id:threadId,model:'model-a',reasoningEffort:'high',modelProvider:'openai',status:{type:'idle'},cwd:workspaces.get(threadId)??projectPath};
    if (method==='thread/read'&&staleBlanks.has(threadId))thread.status.type='active';
    if (method==='initialize') result={userAgent:'codex/0.166.0'};
    if (method==='config/read') result={config:{model:'model-a',model_provider:'openai'}};
    if (method==='model/list') result={data:[{model:'model-a',displayName:'Fixture model',
      supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'}]};
    if (['thread/read','thread/resume','thread/start','thread/fork'].includes(method))
      result={thread,model:'model-a',reasoningEffort:'high',sandbox:{type:'dangerFullAccess'},approvalPolicy:'never'};
    if (method==='thread/turns/list'||method==='thread/queue/list') result={data:[]};
    if (method==='turn/start') {sent.push(params);result={turn:{id:randomUUID(),status:'inProgress'}};}
    socket.send(JSON.stringify({id,result}));
  }));
  await new Promise<void>(resolve=>engine.listen(join(root,'codex.sock'),resolve));
  let sessionId:string|undefined;
  try {
    const auth=await(await page.request.get('/api/auth/status')).json();
    expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{
      data:{username:'e2e-admin',password:'test-password'},
    })).ok()).toBeTruthy();
    const terminalSockets:string[]=[];
    page.on('websocket',socket=>{ if(/\/sessions\/[^/]+\/(agent|terminal)(\?|$)/.test(socket.url()))terminalSockets.push(socket.url()); });
    const projectResponse=await page.request.post('/api/projects',{data:{name:scenario+' Codex'+suffix,path:projectPath}});
    expect(projectResponse.ok()).toBeTruthy();
    const {project}=await projectResponse.json();
    if (scenario==='transfer') await configureTransferTarget(page,'transfer-fixture');
    const create=await page.request.post('/api/sessions',{data:{
      project_id:project.id,project_path:projectPath,mode:'session',cli_type:'codex',
    }});
    expect(create.ok()).toBeTruthy();
    const {session}=await create.json();
    sessionId=session.id;
    expect(session).toMatchObject({status:'running',pid:null,native_session_id:created[0],
      agent:{sessionHost:'managed'}});
    expect(session.agent).not.toHaveProperty('terminal');
    if(legacy){
      const Database=require('../server/node_modules/better-sqlite3');
      const db=new Database(join(root,'agentmanager.db'));
      try{db.prepare("UPDATE sessions SET mode='terminal' WHERE id=?").run(sessionId);}
      finally{db.close();}
    }
    await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light',app_font_size:'16',app_font_family:''}}});
    await page.request.put('/api/user-state/app',{data:{value:{
      projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'project-'+project.id,
    }}});
    await page.request.put('/api/user-state/'+encodeURIComponent('project:'+project.id),{data:{value:{
      terminalInstances:[{id:session.id,label:'Managed Codex'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[],
    }}});
    if(scenario==='move'){
      const path=join(root,'move-destination'+suffix);
      mkdirSync(path,{recursive:true});
      const {project:target}=await(await page.request.post('/api/projects',{data:{name:'Destination'+suffix,path}})).json();
      for(let i=0;i<2;i++){
        const other=await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:projectPath,mode:'session',cli_type:'codex'}});
        extra.push((await other.json()).session.id);
      }
      const ids=[session.id,...extra];
      await page.request.put('/api/user-state/app',{data:{value:{
        projectTabs:[project,target].map(p=>({projectId:p.id,projectName:p.name})),activeTab:'project-'+project.id,
      }}});
      await page.request.put('/api/user-state/'+encodeURIComponent('project:'+project.id),{data:{value:{
        terminalInstances:ids.map((id,i)=>({id,label:'Work '+i,customLabel:'Work '+i})),activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[],
      }}});
      await page.goto('/');
      const group=(name:string)=>page.locator('.workspace-project-item').filter({has:page.locator('.workspace-project-row',{hasText:name})});
      const source=group(project.name), dest=group(target.name);
      const rows=source.locator('[data-session-id]');
      const header=dest.locator('.workspace-project-row');
      await expect(rows).toHaveCount(3);
      await rows.first().dragTo(header);
      const dialog=page.getByRole('dialog');
      await expect(dialog).toContainText('1 个 agent');
      await dialog.getByText('取消').click();
      await rows.first().locator('.workspace-tab-button').click({modifiers:['ControlOrMeta']});
      await expect(source.locator('[data-move-selected=true]')).toHaveCount(1);
      await rows.last().locator('.workspace-tab-button').click({modifiers:['Shift']});
      await rows.nth(1).locator('.workspace-tab-button').click({modifiers:['ControlOrMeta']});
      await expect(source.locator('[data-move-selected=true]')).toHaveCount(2);
      await rows.nth(1).locator('.workspace-tab-button').click({modifiers:['Meta']});
      await expect(source.locator('[data-move-selected=true]')).toHaveCount(3);
      await rows.first().dragTo(header);
      await expect(dialog).toContainText('3 个 agent');
      await expect(dialog.getByLabel('目标项目')).toHaveValue(target.id);
      await dialog.getByText('确认移动').click();
      await expect(dialog).toBeHidden({timeout:20000});
      await expect(dest.locator('[data-session-id]')).toHaveCount(3);
      await expect(rows).toHaveCount(0);
      expect(created.slice(3).map(id=>workspaces.get(id))).toEqual([path,path,path]);
      expect(sent).toEqual([]);
      await page.reload();
      await expect(dest.locator('[data-session-id]')).toHaveCount(3);
      await dest.locator('[data-session-id="'+session.id+'"] .workspace-tab-button').click();
      await expect(page.getByText('Earlier response',{exact:true}).first()).toBeVisible();
      await expect(dest.locator('[data-session-id="'+session.id+'"]')).toContainText('Work 0');
      const input=page.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
      await input.fill('在新项目继续');
      await page.getByRole('button',{name:'发送消息',exact:true}).click();
      await expect.poll(()=>sent).toMatchObject([{threadId:created[3],input:[{text:'在新项目继续'}]}]);
      await page.setViewportSize({width:390,height:760});
      const open=page.getByRole('button',{name:'项目导航',exact:true});
      if(!await dest.isVisible())await open.click();
      await dest.locator('[data-session-id="'+session.id+'"] .workspace-tab-button').click({button:'right'});
      await expect(dialog).toContainText('1 个 agent');
      expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth)).toBe(true);
      await dialog.getByText('取消').click();
      return;
    }
    const terminalConnections:string[]=[];
    page.on('websocket',socket=>{
      if (new URL(socket.url()).pathname==='/api/terminal/'+session.id) terminalConnections.push(socket.url());
    });
    // While the source is recovering, a fresh hint cannot be used. Hold the
    // initial stream and only accept hints after releasing its first snapshot.
    let releaseStream:(()=>void)|undefined;
    if(scenario==='brief')await page.routeWebSocket('**/conversation/stream*',socket=>{
      const server=socket.connectToServer();
      if(releaseStream)return;
      const backlog:Array<string|Buffer>=[];
      let ready=false;
      server.onMessage(frame=>{if(ready)socket.send(frame);else backlog.push(frame);});
      socket.onMessage(frame=>{
        if(ready||JSON.parse(frame.toString()).type!=='fresh_interest')server.send(frame);
      });
      releaseStream=()=>{
        ready=true;
        for(const frame of backlog)socket.send(frame);
        backlog.length=0;
      };
    });
    if(scenario==='live')await installAppRefresh(page);
    const workspace=scenario==='live'?page.waitForResponse(response=>{
      const url=new URL(response.url());
      return url.pathname==='/api/sessions'&&url.searchParams.get('project_id')===project.id&&
        url.searchParams.get('view')==='workspace'&&!url.searchParams.has('session_id')&&response.ok();
    }):undefined;
    await page.goto('/');
    const composer=page.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
    await composer.fill('新会话里的草稿');
    await expect(page.getByRole('button',{name:/原始终端/})).toHaveCount(0);
    expect(terminalSockets).toEqual([]);
    if(scenario==='managed'){
      const verifyCreateChoices=async()=>{
        const dialog=page.getByRole('dialog').filter({has:page.getByRole('combobox',{name:'选择打开方式'})});
        const select=dialog.getByRole('combobox',{name:'选择打开方式'});
        await expect(select).toBeVisible();
        await expect(select.locator('option[value="codex"]')).toHaveCount(1);
        await expect(select.locator('option[value="terminal"]')).toHaveCount(0);
        await expect(select).not.toContainText(/Terminal|终端/i);
        await expect(dialog.getByRole('button',{name:/Terminal|终端/i})).toHaveCount(0);
        await dialog.getByRole('button',{name:'取消',exact:true}).click();
      };
      await page.getByRole('button',{name:'在 '+project.name+' 新建 agent',exact:true}).click();
      await verifyCreateChoices();
      await page.getByRole('button',{name:'项目列表',exact:true}).click();
      await page.getByRole('button',{name:'打开项目 '+project.name,exact:true}).click();
      await verifyCreateChoices();
      await page.getByRole('toolbar',{name:'项目工具栏'}).getByRole('button',{name:'对话',exact:true}).click();
      await expect(composer).toBeVisible();
      const retired=await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:projectPath,mode:'terminal'}});
      expect(retired.status()).toBe(400);
      for(const route of ['display','output','rendered-output','agent']){
        expect((await page.request.get('/api/sessions/'+session.id+'/'+route)).status()).toBe(404);
      }
    }
    let prewarmed:Set<string>|undefined;
    if(scenario==='brief'){
      await expect.poll(()=>!!releaseStream).toBe(true);
      await composer.press('End');
      releaseStream!();
      await expect.poll(()=>switchBlanks.size).toBeGreaterThan(0);
      prewarmed=new Set(switchBlanks);
      expect(sent).toEqual([]);
    }
    if(scenario==='live'){
      const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
      await expect(chat.getByText('Event stream connected')).toBeVisible();
      // Let the initial summary refresh finish so it cannot mask a lost subscription.
      await (await workspace!).finished();
      await refreshApp(page);
      await expect(composer).toHaveText('新会话里的草稿');
      await composer.press('End');
      await expect.poll(()=>switchBlanks.size).toBeGreaterThan(0);
      // Reproduce a loss of availability between the last hint and the click.
      for(const id of switchBlanks)staleBlanks.add(id);
      await chat.getByRole('button',{name:'简要压缩',exact:true}).click();
      await expect.poll(()=>sent.length).toBe(1);
      expect(staleBlanks.has(sent[0].threadId)).toBe(false);
      expect(created).toHaveLength(2);
      expect(sent[0].input[0].text).toContain('归档前的回答 24');
      expect(sent[0].input[0].text).toContain('</agentmanager_brief_context>\n\n当前需求：\n新会话里的草稿');
      await expect(chat.getByRole('separator',{name:'简要压缩'})).toBeVisible();
      await expect(chat.locator('.session-chat-feed').getByText('新会话里的草稿',{exact:true})).toBeInViewport({timeout:5000});
      await expect(chat.getByText('Event stream connected')).toBeVisible();
      // Neither the mock rollout nor a completed item contains the answer.
      // Both chunks must reach the reader via the new thread's live stream.
      const threadId=sent[0].threadId,turnId='live-turn',itemId='live-answer';
      const emit=(method:string,params:unknown)=>{
        for(const socket of sockets.clients)if(socket.readyState===1)socket.send(JSON.stringify({method,params}));
      };
      emit('turn/started',{threadId,turn:{id:turnId,startedAt:Date.now()/1000}});
      emit('item/started',{threadId,turnId,item:{type:'agentMessage',id:itemId,phase:'final_answer',text:''}});
      emit('item/agentMessage/delta',{threadId,turnId,itemId,delta:'新会话实时'});
      await expect(chat.getByText('新会话实时',{exact:true})).toBeVisible({timeout:5000});
      emit('item/agentMessage/delta',{threadId,turnId,itemId,delta:'回复'});
      await expect(chat.getByText('新会话实时回复',{exact:true})).toBeInViewport({timeout:5000});
      expect(sent).toHaveLength(1);
      return;
    }
    if (scenario==='transfer') {
      const picker=page.getByRole('combobox',{name:'选择 Engine'});
      for(const [target,width] of [['claude',1280],['codex',390]] as const){
        await page.setViewportSize({width,height:844});
        if (width === 390) await page.getByRole('button',{name:'发送选项'}).click();
        await expect(picker).toBeEnabled();
        await picker.selectOption(target);
        const dialog=page.getByRole('dialog',{name:/→/});
        await expect(dialog.getByLabel('目标模型')).toBeEnabled();
        if (target==='claude') await selectSharedProvider(dialog);
        await dialog.getByLabel('完整迁移').check();
        await expect(dialog).toBeInViewport({ratio:1});
        await page.screenshot({path:testInfo.outputPath(`engine-${target}.png`)});
        const response=page.waitForResponse(res=>res.url().endsWith(`/sessions/${sessionId}/engine`));
        await dialog.getByRole('button',{name:'切换 Engine',exact:true}).click();
        const receipt=await response;
        expect(receipt.status(),await receipt.text()).toBe(200);
        await expect(picker).toHaveValue(target);
        if (target==='claude') await expectSharedProvider(page);
        await page.reload();
        if (width === 390) await page.getByRole('button',{name:'发送选项'}).click();
        await expect(picker).toHaveValue(target);
        if (target==='claude') await expectSharedProvider(page);
        await expect(page.getByText(/已带入完整历史/)).toBeVisible();
        await expect(composer).toHaveText('新会话里的草稿');
        const nativeId = (await receipt.json()).session.native_session_id;
        const brief = await page.request.get(`/api/sessions/${sessionId}/conversation/brief`, {
          params: { expected_native_id: nativeId, draft_bytes: 0 },
        });
        await expect(brief).toBeOK();
        const { prefix } = await brief.json();
        expect(prefix).toContain('Earlier request');
        expect(prefix).toContain('Earlier response');
        expect(sent).toEqual([]);
      }
      await page.getByRole('button',{name:'发送消息',exact:true}).click();
      await expect.poll(()=>sent).toMatchObject([{threadId:created[1],input:[{text:'新会话里的草稿'}]}]);
      return;
    }
    if(legacy){
      await expect(page.getByRole('button',{name:'重载 agent',exact:true})).toHaveCount(0);
      await expect(await page.request.post(`/api/sessions/${sessionId}/reload`)).toBeOK();
      await expect.poll(async()=>(await(await page.request.get('/api/sessions/'+sessionId)).json()).session?.mode).toBe('session');
      await expect(page.getByRole('button',{name:'对话',exact:true})).toHaveAttribute('aria-pressed','true');
      await expect(composer).toHaveText('新会话里的草稿');
      expect(forkHasPlatformTools).toBe(true);
      expect(created).toHaveLength(2);
      expect(terminalConnections).toEqual([]);
      expect(sent).toEqual([]);
      return;
    }
    if(follow){
      const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
      const scroll=chat.locator('.session-chat-scroll');
      const distance=()=>scroll.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop);
      const footer=scroll.locator('.session-chat-message[data-phase="final"]').filter({has:page.locator('.mermaid-diagram')}).locator('footer.session-chat-final-meta');
      await expect(footer).toContainText('10.2K');
      const usage=await footer.locator('.session-chat-final-info').innerText();
      expect(usage).toContain('2s');
      expect(usage).toContain('1 round | 0 calls');
      await page.reload();
      await expect(footer.locator('.session-chat-final-info')).toHaveText(usage,{useInnerText:true});
      await composer.fill('新会话里的草稿');
      await scroll.locator('.mermaid-diagram-image img').evaluate(img=>(img as HTMLImageElement).decode());
      const diagram=await scroll.locator('.mermaid-diagram').elementHandle();
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      if (scenario === 'brief') await page.route('**/conversation/archive?**', async route => {
        await gate;
        await route.continue();
      });
      const movement=await composer.evaluateHandle(editor=>{
        const start=editor.getBoundingClientRect().top;
        const result={frame:0,max:0};
        const sample=()=>{
          result.max=Math.max(result.max, Math.abs(editor.getBoundingClientRect().top-start));
          result.frame=requestAnimationFrame(sample);
        };
        sample();
        return result;
      });
      let checks=0;
      page.on('request',req=>{if(req.url().endsWith('/input-check'))checks++;});
      if(scenario==='brief'){
        // Delay only the first read-only guard. History must start before
        // it completes, but the source must stay attached until it succeeds.
        const history=page.waitForRequest('**/conversation/brief?*');
        let releaseCheck!:()=>void;
        const checking=new Promise<void>(resolve=>{releaseCheck=resolve;});
        let replacing=false;
        page.on('request',req=>{if(req.url().endsWith('/new-conversation'))replacing=true;});
        await page.route('**/input-check',async route=>{await checking;await route.continue();},{times:1});
        try{
          await chat.getByRole('button',{name:'简要压缩',exact:true}).click();
          await history;
          expect(replacing).toBe(false);
          expect(sent).toHaveLength(0);
        }finally{releaseCheck();}
      }else await chat.getByRole('button',{name:'新开',exact:true}).click();
      await expect(chat.getByRole('separator',{name:scenario==='new'?'新开会话':'简要压缩'})).toBeVisible();
      if(scenario==='new')await chat.getByRole('button',{name:'发送消息',exact:true}).click();
      await expect.poll(()=>sent.length).toBe(1);
      if(scenario==='brief')expect(checks).toBe(1);
      if(prewarmed)expect(prewarmed.has(sent[0].threadId)).toBe(true);
      const figure=scroll.locator('[data-archive-item] .mermaid-diagram');
      if (scenario === 'brief') {
        // The archive page omits one old question. A reader who scrolled up
        // before it arrived should keep seeing the same answer at the same Y.
        await expect(chat.getByText('新会话里的草稿',{exact:true})).toBeInViewport();
        await scroll.evaluate(el=>{el.scrollTop-=600;});
        const answer = scroll.getByText('归档前的回答 22', {exact:true});
        await expect(answer).toBeInViewport();
        const y = (await answer.boundingBox())!.y;
        release();
        await expect(figure).toBeAttached();
        expect((await answer.boundingBox())!.y).toBeCloseTo(y, 0);
        await scroll.evaluate(el=>{el.scrollTop=el.scrollHeight;});
      }
      await figure.locator('.mermaid-diagram-image img').evaluate(async img=>{
        await (img as HTMLImageElement).decode();
        await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
      });
      await expect(chat.getByText('新会话里的草稿',{exact:true})).toBeInViewport();
      expect(await movement.evaluate(result=>{
        cancelAnimationFrame(result.frame);
        return result.max;
      })).toBeLessThanOrEqual(1);
      expect(await figure.evaluate((node,original)=>node===original,diagram)).toBe(true);
      await expect(footer.locator('.session-chat-final-info')).toHaveText(usage,{useInnerText:true});
      const boundary = chat.getByRole('separator',{name:scenario==='new'?'新开会话':'简要压缩'});
      const amount = boundary.locator('.session-chat-estimated-cost--total');
      await expect(amount).toHaveCSS('font-weight','400');
      // This fixture costs less than one dollar. Only the numeric reading
      // uses the low band, including after the archive replaces the live view.
      const reading = amount.locator('[data-metric-value]');
      await expect(reading).toHaveAttribute('style', /--usage-low/);
      const costColor = await reading.evaluate(el=>getComputedStyle(el).color);
      // Simulate a late resize after the archive has taken over.
      const placeholder=await page.addStyleTag({content:'[data-archive-item] .mermaid-diagram{max-height:48px!important;overflow:hidden}'});
      const before=await scroll.evaluate(el=>el.scrollHeight);
      await placeholder.evaluate(el=>el.remove());
      await expect.poll(()=>scroll.evaluate(el=>el.scrollHeight)).toBeGreaterThan(before+100);
      await expect.poll(distance,{timeout:2500}).toBeLessThanOrEqual(1);
      await scroll.evaluate(el=>{el.scrollTop-=300;});
      await expect.poll(distance).toBeGreaterThan(250);
      const top=await scroll.evaluate(el=>el.scrollTop);
      await figure.evaluate(async el=>{
        el.style.paddingBottom='200px';
        await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())));
      });
      expect(await scroll.evaluate(el=>el.scrollTop)).toBeCloseTo(top,0);
      await page.reload();
      await expect(footer.locator('.session-chat-final-info')).toHaveText(usage,{useInnerText:true});
      const archived = footer.locator('.session-chat-estimated-cost--total [data-metric-value]');
      await expect(archived).toHaveText(await reading.innerText());
      await expect(archived).toHaveCSS('color',costColor);
      await expect(footer.locator('.session-chat-tool-counts')).toHaveCSS('color','rgb(29, 78, 216)');
      await footer.screenshot({path:testInfo.outputPath('archived-answer.png')});
      await boundary.screenshot({path:testInfo.outputPath('archive-boundary.png')});
      return;
    }
    const open=page.getByRole('button',{name:'新开',exact:true});
    await open.hover();
    // Count only this agent’s two switch slots. The project creation pool is independent.
    const available=()=>[...switchBlanks].filter(id=>blanks.has(id));
    await expect.poll(available).toHaveLength(2);
    expect(created).toHaveLength(1);
    expect(sent).toEqual([]);
    const prepared=new Set(available());
    await open.click();
    await expect(page.getByRole('img',{name:/Codex 新会话已就绪/}).first()).toBeVisible();
    expect(created).toHaveLength(2);
    expect(prepared.has(created[1])).toBe(true);
    expect(sent).toEqual([]);
    await expect(composer).toHaveText('新会话里的草稿');
    const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
    const boundary=chat.getByRole('separator',{name:'新开会话'});
    await expect(boundary).toBeInViewport();
    await expect(chat.getByText('归档前的回答 24',{exact:true})).toHaveCount(1);
    await expect(chat.getByText('归档前的问题 0',{exact:true})).toHaveCount(0);
    await page.screenshot({path:testInfo.outputPath('continuous-desktop.png')});
    const scroll=chat.locator('.session-chat-scroll');
    await scroll.evaluate(node=>node.scrollTop=0);
    await expect(chat.getByText('归档前的问题 0',{exact:true})).toHaveCount(1);
    await expect.poll(()=>scroll.evaluate(node=>node.scrollTop)).toBeGreaterThan(80);
    await page.setViewportSize({width:390,height:844});
    await page.reload();
    await expect(boundary).toBeInViewport();
    await expect(chat.getByText('归档前的回答 24',{exact:true})).toHaveCount(1);
    await expect(composer).toBeInViewport();
    expect(await scroll.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({path:testInfo.outputPath('continuous-project.png')});
    const send=page.getByRole('button',{name:'发送消息',exact:true});
    await expect(send).toBeEnabled();
    await send.click();
    await expect.poll(()=>sent).toMatchObject([{threadId:created[1],input:[{text:'新会话里的草稿'}]}]);
    expect(terminalConnections).toEqual([]);
  } finally {
    for(const id of extra)await page.request.delete('/api/sessions/'+id,{timeout:5000}).catch(()=>{});
    if (sessionId) await page.request.delete('/api/sessions/'+sessionId,{timeout:5000}).catch(()=>{});
    for (const ws of sockets.clients) ws.terminate();
    await new Promise<void>(resolve=>sockets.close(()=>resolve()));
    await new Promise<void>(resolve=>engine.close(()=>resolve()));
  }
});
