import {test,expect} from '@playwright/test';
import {createRequire} from 'node:module';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3');
test('directory links open a navigable readonly tree with file previews and retain state when docked',async({page},info)=>{
 const root=join(process.cwd(),'.test-data/e2e'),directory=join(root,'directory-preview-project'),docs=join(directory,'docs'),native='019ff001-4141-7414-8414-414141414142';
 mkdirSync(join(docs,'nested'),{recursive:true});mkdirSync(join(docs,'empty'));mkdirSync(join(docs,'reports.md'));writeFileSync(join(docs,'nested','README.md'),'# 从目录打开的文档\n\n目录树中的文件可以直接预览。');writeFileSync(join(docs,'index.html'),'<!doctype html><html><body><h1>目录内网页</h1></body></html>');
 writeFileSync(join(docs,'source.ts'),Array.from({length:180},(_,i)=>'export const line'+(i+1)+' = '+(i+1)+';').join('\n'));
 const logs=join(root,'home/.codex/sessions');mkdirSync(logs,{recursive:true});const record=(type:string,payload:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';writeFileSync(join(logs,`rollout-${native}.jsonl`),record('event_msg',{type:'user_message',message:'浏览目录'})+record('event_msg',{type:'task_complete',last_agent_message:'[浏览目录](docs/) · [空目录](docs/empty/) · [带扩展名的目录](docs/reports.md/) · [第一个源码位置](docs/source.ts:105:8) · [第二个源码位置](docs/source.ts#L150)'}));
 const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 const {project}=await(await page.request.post('/api/projects',{data:{name:'目录预览验证',path:directory}})).json();const {session}=await(await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:directory,mode:'terminal'}})).json();
 const db=new Database(join(root,'agentmanager.db'));try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'目录预览'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
 const readDirectories:string[]=[];page.on('request',request=>{const url=new URL(request.url());if(url.pathname==='/api/files/read'&&[docs,join(docs,'nested')].includes(url.searchParams.get('path')||''))readDirectories.push(url.toString());});
 try{
  await page.addInitScript(()=>Object.defineProperty(window,'showSaveFilePicker',{value:undefined,configurable:true}));
  await page.setViewportSize({width:1600,height:950});await page.goto('/');await page.getByRole('link',{name:'浏览目录',exact:true}).click();const modal=page.getByRole('dialog',{name:'目录预览 · docs'});await expect(modal).toBeVisible();await modal.getByRole('button',{name:'nested',exact:true}).click();await modal.getByRole('button',{name:'README.md',exact:true}).click();await expect(modal.getByRole('heading',{name:'从目录打开的文档'})).toBeVisible();expect(readDirectories).toEqual([]);await expect(modal.getByRole('button',{name:'上传文件',exact:true})).toHaveCount(0);
  const downloadEvent=page.waitForEvent('download');await modal.getByRole('button',{name:'下载原文件',exact:true}).click();const download=await downloadEvent;expect(download.suggestedFilename()).toBe('README.md');expect(readFileSync((await download.path())!)).toEqual(readFileSync(join(docs,'nested','README.md')));
  const handle=modal.getByRole('separator',{name:'调整文件树宽度'}),position=await handle.boundingBox(),tree=modal.getByLabel('文件上传区域'),before=await tree.boundingBox();await page.mouse.move(position!.x+2,position!.y+100);await page.mouse.down();await page.mouse.move(position!.x+70,position!.y+100,{steps:6});await page.mouse.up();expect((await tree.boundingBox())!.width).toBeGreaterThan(before!.width+40);
  await page.screenshot({path:info.outputPath('directory-tree-preview.png')});await modal.getByRole('button',{name:'显示到侧边'}).click();const side=page.getByRole('complementary',{name:'目录预览 · docs'});await expect(side.getByRole('heading',{name:'从目录打开的文档'})).toBeVisible();await expect(side.getByRole('button',{name:'nested',exact:true})).toBeVisible();await side.getByRole('button',{name:'居中显示'}).click();await expect(modal.getByRole('heading',{name:'从目录打开的文档'})).toBeVisible();
  await modal.getByRole('button',{name:'index.html',exact:true}).click();await expect(page.frameLocator('iframe[title="网页预览 · index.html"]').getByRole('heading',{name:'目录内网页'})).toBeVisible();await modal.getByRole('button',{name:'关闭目录预览 · docs'}).click();
  await page.getByRole('link',{name:'空目录',exact:true}).click();const empty=page.getByRole('dialog',{name:'目录预览 · empty'});await expect(empty.getByText('No files found')).toBeVisible();await expect(empty.getByText('Path is not a file')).toHaveCount(0);await empty.getByRole('button',{name:'关闭目录预览 · empty'}).click();await page.getByRole('link',{name:'带扩展名的目录',exact:true}).click();await expect(page.getByRole('dialog',{name:'目录预览 · reports.md'})).toBeVisible();
  await page.getByRole('dialog',{name:'目录预览 · reports.md'}).getByRole('button',{name:'关闭目录预览 · reports.md'}).click();
  await page.getByRole('link',{name:'第一个源码位置'}).click();
  const source=page.getByRole('dialog',{name:'文件预览 · source.ts'});
  const currentLine=source.locator('.cm-line.cm-activeLine');
  await expect(currentLine).toHaveText('export const line105 = 105;');
  await expect(currentLine).toBeInViewport();
  await expect(source.getByText('第 105 行')).toBeVisible();
  await source.getByRole('button',{name:'显示到侧边'}).click();
  const dockedSource=page.getByRole('complementary',{name:'文件预览 · source.ts'});
  await page.getByRole('link',{name:'第二个源码位置'}).click();
  await expect(dockedSource.locator('.cm-line.cm-activeLine')).toHaveText('export const line150 = 150;');
  await expect(dockedSource.locator('.cm-line.cm-activeLine')).toBeInViewport();

 }finally{await page.request.delete(`/api/sessions/${session.id}`).catch(()=>{});}
});
