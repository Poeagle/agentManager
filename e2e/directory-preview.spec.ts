import {seedConversation} from './session-fixture';
import {test,expect} from '@playwright/test';
import {createRequire} from 'node:module';
import {mkdirSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3');
test('directory links open a navigable readonly tree with file previews and retain state when docked',async({page,context},info)=>{
 const root=join(process.cwd(),'.test-data/e2e'),directory=join(root,'directory-preview-project'),docs=join(directory,'docs'),native='019ff001-4141-7414-8414-414141414142';
 mkdirSync(join(docs,'nested'),{recursive:true});mkdirSync(join(docs,'empty'));mkdirSync(join(docs,'reports.md'));writeFileSync(join(docs,'nested','README.md'),'# 从目录打开的文档\n\n目录树中的文件可以直接预览。');writeFileSync(join(docs,'index.html'),'<!doctype html><html><body><h1>目录内网页</h1></body></html>');
 writeFileSync(join(docs,'source.ts'),Array.from({length:180},(_,i)=>'export const line'+(i+1)+' = '+(i+1)+';').join('\n'));
 const logLines=Array.from({length:5200},(_,i)=>`日志记录 ${i+1}`);
 logLines[0]='x'.repeat(6*1024*1024);
 writeFileSync(join(docs,'server.log'),logLines.join('\n'));
 const columns=['环境','模型','执行结果','更新时间','版本','负责小组','产物','进度','备注','校验结果'];
 const table=[columns.join(' | '),columns.map(()=>'---').join(' | '),
  ...Array.from({length:35},(_,row)=>columns.map(col=>`${col}记录 ${row+1}`).join(' | '))].join('\n');
 const code=Array.from({length:55},(_,i)=>`const result${i+1} = '${'very-long-value-'.repeat(12)}';`).join('\n');
 const content=[
  '## 验收资料',
  '[浏览目录](docs/) · [空目录](docs/empty/) · [带扩展名的目录](docs/reports.md/) · [第一个源码位置](docs/source.ts:105:8) · [第二个源码位置](docs/source.ts#L150)',
  '[定位大日志](docs/server.log:1500) · [跳到日志后段](docs/server.log#L4200)',
  '运行时映射：`./runtime/libExample.so`。',
  '### 数据表',
  table,
  '### 流程图',
  '```mermaid\nflowchart TD\nA[提交] --> B[验收]\n```',
  '```ts\n'+code+'\n```',
 ].join('\n\n');
 writeFileSync(join(docs,'旧版交付说明.md'),[
  '# 交付物预览验收记录',
  '这份文件来自较早的对话。打开预览无需离开当前阅读位置。',
  '## 操作与结果',
  '| 操作 | 预期结果 |\n| --- | --- |\n| 单击文件名 | 居中打开文件 |\n| 按回车 | 打开选中的文件 |\n| 按 Esc | 返回原来的筛选结果 |',
  '## 阅读位置',
  '浏览其他文件时，原对话和已停靠的文件都保留在原位置。',
 ].join('\n\n'));
 const logs=join(root,'home/.codex/sessions');mkdirSync(logs,{recursive:true});const record=(type:string,payload:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';const olderHistory=Array.from({length:48},(_,i)=>
  record('event_msg',{type:'user_message',message:`历史问题 ${i+1}`})+
  record('event_msg',{type:'task_complete',last_agent_message:i===0?'隔离的历史检索词早期验收':i===1?'[旧版交付说明](docs/旧版交付说明.md)':'历史回复 '+(i+1)})).join('');
 writeFileSync(join(logs,`rollout-${native}.jsonl`),olderHistory+record('event_msg',{type:'user_message',message:'浏览目录'})+record('event_msg',{type:'task_complete',last_agent_message:content}));
 const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 const {project}=await(await page.request.post('/api/projects',{data:{name:'目录预览验证',path:directory}})).json();const {session}=await(await seedConversation(page, project.id)).json();
 const db=new Database(join(root,'agentmanager.db'));try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'目录预览'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
 const readDirectories:string[]=[];page.on('request',request=>{const url=new URL(request.url());if(url.pathname==='/api/files/read'&&[docs,join(docs,'nested')].includes(url.searchParams.get('path')||''))readDirectories.push(url.toString());});
 try{
  await context.grantPermissions(['clipboard-read','clipboard-write']);
  await page.addInitScript(()=>Object.defineProperty(window,'showSaveFilePicker',{value:undefined,configurable:true}));
  await page.setViewportSize({width:1600,height:950});await page.goto('/');await page.getByRole('link',{name:'浏览目录',exact:true}).click();const modal=page.getByRole('dialog',{name:'目录预览 · docs'});await expect(modal).toBeVisible();await modal.getByRole('button',{name:'nested',exact:true}).click();await modal.getByRole('button',{name:'README.md',exact:true}).click();await expect(modal.getByRole('heading',{name:'从目录打开的文档'})).toBeVisible();expect(readDirectories).toEqual([]);await expect(modal.getByRole('button',{name:'上传文件',exact:true})).toHaveCount(0);
  await modal.getByRole('button',{name:'最大化预览窗口'}).click();
  await expect(modal.getByRole('heading',{name:'从目录打开的文档'})).toBeInViewport();
  await modal.getByRole('button',{name:'还原预览窗口'}).click();
  const downloadEvent=page.waitForEvent('download');await modal.getByRole('button',{name:'下载原文件',exact:true}).click();const download=await downloadEvent;expect(download.suggestedFilename()).toBe('README.md');expect(readFileSync((await download.path())!)).toEqual(readFileSync(join(docs,'nested','README.md')));
  const handle=modal.getByRole('separator',{name:'调整文件树宽度'}),position=await handle.boundingBox(),tree=modal.getByLabel('文件上传区域'),before=await tree.boundingBox();await page.mouse.move(position!.x+2,position!.y+100);await page.mouse.down();await page.mouse.move(position!.x+70,position!.y+100,{steps:6});await page.mouse.up();expect((await tree.boundingBox())!.width).toBeGreaterThan(before!.width+40);
  await page.screenshot({path:info.outputPath('directory-tree-preview.png')});await modal.getByRole('button',{name:'显示到侧边'}).click();const side=page.getByRole('complementary',{name:'目录预览 · docs'});await expect(side.getByRole('heading',{name:'从目录打开的文档'})).toBeVisible();await expect(side.getByRole('button',{name:'nested',exact:true})).toBeVisible();await side.getByRole('button',{name:'居中显示'}).click();await expect(modal.getByRole('heading',{name:'从目录打开的文档'})).toBeVisible();
  await modal.getByRole('button',{name:'index.html',exact:true}).click();await expect(page.frameLocator('iframe[title="网页预览 · index.html"]').getByRole('heading',{name:'目录内网页'})).toBeVisible();await modal.getByRole('button',{name:'关闭目录预览 · docs'}).click();
  await page.getByRole('link',{name:'空目录',exact:true}).click();const empty=page.getByRole('dialog',{name:'目录预览 · empty'});await expect(empty.getByText('No files found')).toBeVisible();await expect(empty.getByText('Path is not a file')).toHaveCount(0);await empty.getByRole('button',{name:'关闭目录预览 · empty'}).click();await page.getByRole('link',{name:'带扩展名的目录',exact:true}).click();await expect(page.getByRole('dialog',{name:'目录预览 · reports.md'})).toBeVisible();
  await page.getByRole('dialog',{name:'目录预览 · reports.md'}).getByRole('button',{name:'关闭目录预览 · reports.md'}).click();
  await page.getByRole('link',{name:'第一个源码位置'}).click();
  const source=page.getByRole('dialog',{name:'文件预览 · source.ts'});
  const currentLine=source.locator('.cm-line.cm-linkedLine');
  await expect(currentLine).toHaveText('export const line105 = 105;');
  await expect(currentLine).toBeInViewport();
  await expect(source.getByText('第 105 行')).toBeVisible();
  const gutter=source.locator('.cm-lineNumbers .cm-activeLineGutter');
  await expect(gutter).toHaveText('105');
  await expect(currentLine).toHaveCSS('font-size','15px');
  await expect(currentLine).toHaveCSS('line-height','22px');
  await expect(currentLine).toHaveCSS('font-weight','700');
  await expect(currentLine.locator('span').first()).toHaveCSS('color','rgb(255, 154, 158)');
  await expect(gutter).toHaveCSS('font-size','12px');
  await expect(source.getByText(/预览 \d+–\d+ 行/)).toHaveCount(0);
  const density=await source.locator('.cm-scroller').evaluate(scroller=>{
   const rect=scroller.getBoundingClientRect();
   const lines=[...scroller.querySelectorAll('.cm-line')].filter(line=>{
    const bounds=line.getBoundingClientRect();
    return bounds.top>=rect.top && bounds.bottom<=rect.bottom;
   });
   const contentLine=scroller.querySelector('.cm-linkedLine')!.getBoundingClientRect();
   const lineNumber=scroller.querySelector('.cm-lineNumbers .cm-activeLineGutter')!.getBoundingClientRect();
   return {visible:lines.length,capacity:Math.floor(rect.height/22),offset:Math.abs(contentLine.top-lineNumber.top)};
  });
  expect(density.visible).toBeGreaterThanOrEqual(density.capacity-2);
  expect(density.offset).toBeLessThan(1);

  await page.setViewportSize({width:390,height:850});
  const copySource=source.getByRole('button',{name:'复制文本',exact:true});
  await expect(copySource).toBeInViewport({ratio:1});
  await copySource.press('Enter');
  await expect(source.getByRole('button',{name:'已复制',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(readFileSync(join(docs,'source.ts'),'utf8'));
  await page.setViewportSize({width:1600,height:950});

  await source.getByRole('button',{name:'显示到侧边'}).click();
  const dockedSource=page.getByRole('complementary',{name:'文件预览 · source.ts'});
  await page.getByRole('link',{name:'第二个源码位置'}).click();
  await expect(dockedSource.locator('.cm-line.cm-linkedLine')).toHaveText('export const line150 = 150;');
  await expect(dockedSource.locator('.cm-line.cm-linkedLine')).toBeInViewport();
  // Opening an indexed link must leave the docked file and its line intact.
  await page.getByRole('button',{name:'交付物索引',exact:true}).click();
  const dockIndex=page.getByRole('dialog',{name:'交付物索引'});
  await dockIndex.getByRole('button',{name:'server.log',exact:true}).click();
  const centeredLog=page.getByRole('dialog',{name:'文件预览 · server.log'});
  await expect(centeredLog.locator('.cm-line.cm-linkedLine')).toHaveText('日志记录 4200');
  await page.keyboard.press('Escape');
  await expect(centeredLog).toBeHidden();
  await expect(dockIndex).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dockedSource.locator('.cm-line.cm-linkedLine')).toHaveText('export const line150 = 150;');
  await dockedSource.getByRole('button',{name:'关闭文件预览 · source.ts'}).click();
  await page.getByRole('link',{name:'定位大日志'}).click();
  const log=page.getByRole('dialog',{name:'文件预览 · server.log'});
  const logTarget=log.locator('.cm-line.cm-linkedLine');
  await expect(log.getByText('预览 500–2500 行')).toBeVisible();
  await expect(logTarget).toHaveText('日志记录 1500');
  await expect(logTarget).toBeInViewport();
  await expect(log.locator('.cm-lineNumbers .cm-activeLineGutter')).toHaveText('1500');
  await expect(logTarget).toHaveCSS('font-weight','700');
  await log.getByRole('button',{name:'复制预览文本',exact:true}).click();
  await expect(log.getByRole('button',{name:'已复制',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(logLines.slice(499,2500).join('\n'));
  await log.getByText('日志记录 1501',{exact:true}).click();
  await expect(logTarget).toHaveText('日志记录 1500');
  await log.getByRole('button',{name:'显示到侧边'}).click();
  const dockedLog=page.getByRole('complementary',{name:'文件预览 · server.log'});
  await page.getByRole('link',{name:'跳到日志后段'}).click();
  await expect(dockedLog.getByText('预览 3200–5200 行')).toBeVisible();
  await expect(dockedLog.locator('.cm-line.cm-linkedLine')).toHaveText('日志记录 4200');
  await expect(dockedLog.locator('.cm-line.cm-linkedLine')).toBeInViewport();
  await expect(dockedLog.locator('.cm-lineNumbers .cm-activeLineGutter')).toHaveText('4200');
  // Exercise the plain HTTP copy path while keeping the test's clipboard read available.
  await page.evaluate(()=>Object.defineProperty(window,'isSecureContext',{value:false,configurable:true}));
  await dockedLog.getByRole('button',{name:'复制预览文本',exact:true}).click();
  await expect(dockedLog.getByRole('button',{name:'已复制',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(logLines.slice(3199).join('\n'));
  await dockedLog.getByRole('button',{name:'关闭文件预览 · server.log'}).click();
  await page.setViewportSize({width:860,height:850});
  const unavailablePath=page.getByText('./runtime/libExample.so',{exact:true});
  await expect(unavailablePath).toBeVisible();
  expect(await unavailablePath.evaluate(node=>node.closest('a'))).toBeNull();
  const firstReference=page.getByRole('link',{name:'第一个源码位置'});
  await expect(firstReference).toContainText('source.ts:105:8');
  await expect(firstReference).toHaveAttribute('title',join(docs,'source.ts')+':105:8');
  const tableRegion=page.getByRole('region',{name:'横向滚动表格'});
  await tableRegion.scrollIntoViewIfNeeded();
  const scroll=await tableRegion.evaluate(region=>{
   const header=region.querySelector('th')!;
   const before=header.getBoundingClientRect().top-region.getBoundingClientRect().top;
   region.scrollTop=250;
   region.scrollLeft=100;
   const after=header.getBoundingClientRect().top-region.getBoundingClientRect().top;
   return {before,after,top:region.scrollTop,left:region.scrollLeft};
  });
  expect(scroll.top).toBeGreaterThan(0);
  expect(scroll.left).toBeGreaterThan(0);
  expect(scroll.after).toBeCloseTo(scroll.before,0);
  await expect(page.getByLabel('代码内容').locator('code')).toHaveCSS('line-height','19.5px');
  const expand=page.getByRole('button',{name:'放大代码',exact:true});
  await expand.click();
  const expanded=page.getByRole('dialog',{name:'代码预览 · ts'});
  await expect(expanded).toBeVisible();
  const codeContent=expanded.getByLabel('代码内容');
  await expect(codeContent).toContainText('const result55');
  await expect(codeContent.locator('code')).toHaveCSS('font-size','13px');
  await expect(codeContent.locator('code')).toHaveCSS('line-height','19.5px');
  expect(await codeContent.evaluate(node=>node.scrollWidth>node.clientWidth&&node.scrollHeight>node.clientHeight)).toBe(true);
  const codeWindowHeight=(await expanded.boundingBox())!.height;
  await expanded.getByRole('button',{name:'最大化预览窗口'}).click();
  expect((await expanded.boundingBox())!.height).toBeGreaterThan(codeWindowHeight);
  await expanded.getByRole('button',{name:'还原预览窗口'}).click();
  expect((await expanded.boundingBox())!.height).toBe(codeWindowHeight);
  await expanded.getByRole('button',{name:'代码自动换行'}).click();
  expect(await codeContent.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(expanded).toBeHidden();
  await expect(expand).toBeFocused();
  await expect(page.getByRole('button',{name:'代码自动换行'})).toHaveAttribute('aria-pressed','true');
  const feed=page.getByRole('region',{name:'会话对话'}).locator('.session-chat-scroll');
  expect(await feed.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);

  await page.setViewportSize({width:1600,height:950});
  await expect(feed.getByText('隔离的历史检索词早期验收',{exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'交付物索引',exact:true}).click();
  const artifacts=page.getByRole('dialog',{name:'交付物索引'});
  const archiveQuery=artifacts.getByRole('searchbox');
  await archiveQuery.fill('旧版说明');
  const oldFile=artifacts.getByRole('button',{name:'旧版交付说明.md',exact:true});
  await expect(oldFile).toBeVisible();
  await expect(oldFile).toContainText('历史对话');
  const archivePreview=page.getByRole('dialog',{name:'文件预览 · 旧版交付说明.md'});
  const beforePreview=await feed.evaluate(el=>el.scrollTop);
  const olderRequests:string[]=[];
  page.on('request',req=>{
    const url=new URL(req.url());
    if(url.pathname.endsWith('/conversation')&&url.searchParams.has('before'))olderRequests.push(url.pathname);
  });
  await oldFile.click();
  await expect(archivePreview.getByRole('heading',{name:'交付物预览验收记录'})).toBeVisible({timeout:5000});
  const box=await archivePreview.boundingBox();
  expect(Math.abs(box!.x+box!.width/2-800)).toBeLessThan(2);
  expect(Math.abs(box!.y+box!.height/2-475)).toBeLessThan(2);
  await page.screenshot({path:info.outputPath('direct-preview.png')});
  await page.keyboard.press('Escape');
  await expect(archivePreview).toBeHidden();
  await expect(archiveQuery).toHaveValue('旧版说明');
  await expect(oldFile).toBeFocused();
  expect(await feed.evaluate(el=>el.scrollTop)).toBe(beforePreview);
  expect(olderRequests).toEqual([]);
  await expect(feed.getByText('隔离的历史检索词早期验收',{exact:true})).toHaveCount(0);
  await page.setViewportSize({width:390,height:850});
  await archiveQuery.press('Enter');
  await expect(archivePreview.getByRole('heading',{name:'交付物预览验收记录'})).toBeInViewport();
  await page.screenshot({path:info.outputPath('direct-preview-390.png')});
  await page.keyboard.press('Escape');
  await expect(archiveQuery).toBeFocused();
  expect(olderRequests).toEqual([]);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1600,height:950});
  await page.getByRole('button',{name:'搜索对话',exact:true}).click();
  const searchPanel=page.getByRole('dialog',{name:'搜索对话'});
  const query=searchPanel.getByRole('searchbox');
  await query.fill('历史验收');
  await searchPanel.getByRole('button',{name:/早期验收/}).click();
  const historyWindow=page.getByRole('dialog',{name:'原消息与上下文'});
  const hit=historyWindow.locator('article[data-target="true"]');
  await expect(hit).toContainText('隔离的历史检索词早期验收');
  await expect(hit).toBeInViewport();
  await historyWindow.getByRole('button',{name:'关闭原消息与上下文'}).click();
  await searchPanel.getByRole('button',{name:'关闭搜索对话'}).click();
  await expect(feed.getByText('隔离的历史检索词早期验收',{exact:true})).toHaveCount(0);

  await page.getByRole('button',{name:'交付物索引',exact:true}).click();
  const index=page.getByRole('dialog',{name:'交付物索引'});
  await expect(index.getByRole('button',{name:'source.ts',exact:true})).toHaveCount(1);
  await expect(index.getByRole('button',{name:'libExample.so',exact:true})).toHaveCount(0);
  await index.getByRole('button',{name:'定位 Mermaid 图表出处'}).click();
  const diagram=feed.getByRole('button',{name:'放大 Mermaid 图表'});
  await expect(diagram).toBeInViewport();
  await page.getByRole('button',{name:'交付物索引',exact:true}).click();
  await index.getByRole('button',{name:'Mermaid 图表',exact:true}).click();
  const chart=page.getByRole('dialog',{name:'图片预览 · Mermaid 图表'});
  await expect(chart).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(chart).toBeHidden();
  await index.getByRole('button',{name:'关闭交付物索引'}).click();

  await page.getByRole('button',{name:'固定章节目录',exact:true}).click();
  const outline=page.getByRole('dialog',{name:'章节目录'});
  await outline.getByRole('button',{name:'数据表',exact:true}).click();
  await expect(feed.getByRole('heading',{name:'数据表'})).toBeInViewport();
  await page.getByRole('button',{name:'固定章节目录',exact:true}).click();
  await outline.getByRole('button',{name:'验收资料',exact:true}).click();
  await expect(feed.getByRole('heading',{name:'验收资料'})).toBeInViewport();
  await expect(outline).toBeHidden();


 }finally{await page.request.delete(`/api/sessions/${session.id}`).catch(()=>{});}
});
