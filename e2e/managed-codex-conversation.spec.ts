import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const {WebSocketServer}=createRequire(import.meta.url)('../server/node_modules/ws') as typeof import('../server/node_modules/ws');

test('Codex opens a replacement conversation and accepts input without connecting the terminal', async ({page}) => {
  const root=join(process.cwd(),'.test-data/e2e');
  const projectPath=join(root,'managed-codex'),historyPath=join(root,'home/.codex/sessions');
  mkdirSync(projectPath,{recursive:true});mkdirSync(historyPath,{recursive:true});
  const engine=createServer();
  const sockets=new WebSocketServer({server:engine});
  const created:string[]=[], sent:Array<{threadId:string;input:Array<{text:string}>}>=[];
  sockets.on('connection',socket=>socket.on('message',raw=>{
    const {id,method,params}=JSON.parse(raw.toString());
    if (!id) return;
    let result:unknown={};
    let threadId=params?.threadId;
    if (method==='thread/start') {
      threadId=randomUUID();created.push(threadId);
      writeFileSync(join(historyPath,'rollout-'+threadId+'.jsonl'),JSON.stringify({
        type:'session_meta',timestamp:new Date().toISOString(),payload:{id:threadId,cwd:projectPath,model_provider:'openai'},
      })+'\n');
    }
    const thread={id:threadId,model:'model-a',reasoningEffort:'high',modelProvider:'openai',status:{type:'idle'},cwd:projectPath};
    if (method==='initialize') result={userAgent:'codex/0.166.0'};
    if (method==='config/read') result={config:{model:'model-a',model_provider:'openai'}};
    if (method==='model/list') result={data:[{model:'model-a',displayName:'Fixture model',
      supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'}]};
    if (method==='thread/read'||method==='thread/resume'||method==='thread/start')
      result={thread,sandbox:{type:'dangerFullAccess'},approvalPolicy:'never'};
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
    const {project}=await(await page.request.post('/api/projects',{data:{name:'Managed Codex',path:projectPath}})).json();
    const create=await page.request.post('/api/sessions',{data:{
      project_id:project.id,project_path:projectPath,mode:'session',cli_type:'codex',
    }});
    expect(create.ok()).toBeTruthy();
    const {session}=await create.json();
    sessionId=session.id;
    expect(session).toMatchObject({status:'running',pid:null,native_session_id:created[0],
      agent:{sessionHost:'managed',terminal:{onDemand:true}}});
    await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
    await page.request.put('/api/user-state/app',{data:{value:{
      projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'project-'+project.id,
    }}});
    await page.request.put('/api/user-state/'+encodeURIComponent('project:'+project.id),{data:{value:{
      terminalInstances:[{id:session.id,label:'Managed Codex'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[],
    }}});
    const terminalConnections:string[]=[];
    page.on('websocket',socket=>{
      if (new URL(socket.url()).pathname==='/api/terminal/'+session.id) terminalConnections.push(socket.url());
    });
    await page.goto('/');
    const composer=page.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
    await composer.fill('新会话里的草稿');
    await page.getByRole('button',{name:'新开',exact:true}).click();
    await expect(page.getByRole('img',{name:/Codex 新会话已就绪/}).first()).toBeVisible();
    expect(created).toHaveLength(2);
    await expect(composer).toHaveText('新会话里的草稿');
    const send=page.getByRole('button',{name:'发送消息',exact:true});
    await expect(send).toBeEnabled();
    await send.click();
    await expect.poll(()=>sent).toMatchObject([{threadId:created[1],input:[{text:'新会话里的草稿'}]}]);
    expect(terminalConnections).toEqual([]);
  } finally {
    if (sessionId) await page.request.delete('/api/sessions/'+sessionId,{timeout:5000}).catch(()=>{});
    for (const ws of sockets.clients) ws.terminate();
    await new Promise<void>(resolve=>sockets.close(()=>resolve()));
    await new Promise<void>(resolve=>engine.close(()=>resolve()));
  }
});
