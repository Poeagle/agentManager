import {seedConversation} from './session-fixture';
import {expect,test,type Locator} from '@playwright/test';
import {appendFileSync,mkdirSync,writeFileSync,readFileSync,unlinkSync,utimesSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {createServer} from 'node:http';
let nativeServer:any,nativeWss:any,nativeInputs:any[]=[];
test.beforeEach(async()=>{nativeInputs=[];const require=createRequire(import.meta.url),{WebSocketServer}=require('../server/node_modules/ws');nativeServer=createServer();nativeWss=new WebSocketServer({server:nativeServer});nativeWss.on('connection',(socket:any)=>socket.on('message',(bytes:any)=>{const f=JSON.parse(bytes.toString());if(!f.method)return;if(f.method==='turn/start')nativeInputs.push(f.params);socket.send(JSON.stringify({id:f.id,result:f.method==='thread/read'?{thread:{status:{type:'idle'}}}:f.method==='thread/turns/list'?{data:[]}: {}}));}));await new Promise<void>(resolve=>nativeServer.listen(join(process.cwd(),'.test-data/e2e/codex.sock'),resolve));});
test.afterEach(async()=>{for(const client of nativeWss.clients)client.terminate();await new Promise<void>(resolve=>nativeWss.close(()=>resolve()));await new Promise<void>(resolve=>nativeServer.close(()=>resolve()));});

async function dropPath(editor: Locator, path: string) {
  await editor.scrollIntoViewIfNeeded();
  const bounds = (await editor.boundingBox())!;
  const page = editor.page();
  const cdp = await page.context().newCDPSession(page);
  try {
    const data = {items: [], files: [path], dragOperationsMask: 1};
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
      await cdp.send('Input.dispatchDragEvent', {type, x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2, data});
    }
  } finally {
    await cdp.detach();
  }
}

function publishFinal(threadId: string, turnId: string, itemId: string, text: string) {
  for (const client of nativeWss.clients) {
    if (client.readyState !== 1) continue;
    client.send(JSON.stringify({ method: 'item/completed', params: {
      threadId, turnId, item: { type: 'agentMessage', id: itemId, phase: 'final_answer', text },
    } }));
    client.send(JSON.stringify({ method: 'turn/completed', params: {
      threadId, turn: { id: turnId, status: 'completed' },
    } }));
  }
}

test('chat uploads pasted images and dropped files, retains drafts, and restores attachment history',async({page},testInfo)=>{
  test.setTimeout(90_000);
  const status=await(await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const root=join(process.cwd(),'.test-data','e2e'),path=join(root,`attachments-project-${testInfo.retry}`);mkdirSync(path,{recursive:true});
  const created=await page.request.post('/api/projects',{data:{name:'Chat Attachments',path}});
  expect(created.ok()).toBe(true);
  const {project}=await created.json();
  const {session}=await(await seedConversation(page, project.id)).json();
  const id=`019ff001-7777-7777-8777-77777777777${testInfo.retry}`,directory=join(root,'home','.codex','sessions');mkdirSync(directory,{recursive:true});
  const log=join(directory,`rollout-attachments-${id}.jsonl`),entry=(type:string,payload:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';
  writeFileSync(log,entry('event_msg',{type:'user_message',message:'附件测试'})+entry('event_msg',{type:'task_complete',last_agent_message:'可以发附件。'}));
  const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3'),db=new Database(join(root,'agentmanager.db'));
  try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',id,session.id);}finally{db.close();}
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'附件测试'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
  await page.goto('/');
  const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true}),input=chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'}),send=chat.getByRole('button',{name:'发送消息',exact:true});
  await expect(chat.getByText('可以发附件。',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'对话',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(send).toBeDisabled();
  await input.fill('前文后文');await input.evaluate(node=>{const range=document.createRange();range.setStart(node.firstChild!,2);range.collapse(true);const selection=window.getSelection()!;selection.removeAllRanges();selection.addRange(range);node.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));});
  await input.evaluate(node=>{
    const canvas=document.createElement('canvas');canvas.width=1008;canvas.height=275;const context=canvas.getContext('2d')!;context.fillStyle='#ffffff';context.fillRect(0,0,1008,275);context.fillStyle='#24304a';context.font='16px sans-serif';for(let index=0;index<8;index++)context.fillText('原图文字清晰度验证 · Token 2.3M · 工具 8次 / 8轮 · 保留图片原始比例',20,30+index*30);
    const bytes=Uint8Array.from(atob(canvas.toDataURL('image/png').split(',')[1]),c=>c.charCodeAt(0));
    const data=new DataTransfer();data.items.add(new File([bytes],'截图.png',{type:'image/png'}));
    node.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
  });
  await expect(chat.locator('.session-chat-inline-attachment[data-status="ready"]')).toHaveCount(1);
  expect(await input.evaluate(node=>node.textContent?.replaceAll('\u200b',''))).toBe('前文图片 1后文');const geometry=await input.evaluate(node=>{const range=document.createRange();range.selectNodeContents(node.firstChild!);const label=document.createRange();label.selectNodeContents(node.querySelector('[data-attachment-preview]')!);return {text:range.getBoundingClientRect().y,image:label.getBoundingClientRect().y};});expect(Math.abs(geometry.text-geometry.image)).toBeLessThan(3);await page.screenshot({path:testInfo.outputPath('draft-inline-image.png')});
  await input.evaluate(node=>{const data=new DataTransfer();data.items.add(new File(['attachment payload'],'说明.txt',{type:'text/plain'}));node.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:data}));});
  await expect(chat.locator('.session-chat-inline-attachment[data-status="ready"]')).toHaveCount(2);
  const draftImage=chat.getByRole('button',{name:'预览待发送图片 截图.png'});await draftImage.hover();const hover=page.getByRole('tooltip',{name:'图片缩略预览 · 截图.png'});await expect(hover).toBeVisible();await expect.poll(()=>hover.getByRole('img').evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(1008);const hoverBox=await hover.boundingBox();expect(hoverBox!.width).toBeGreaterThan(700);expect(hoverBox!.width).toBeLessThanOrEqual(960);expect(hoverBox!.x+hoverBox!.width).toBeLessThanOrEqual(page.viewportSize()!.width);await page.screenshot({path:testInfo.outputPath('hover-original-resolution.png')});expect(await input.evaluate(node=>node.textContent?.replaceAll('\u200b',''))).toBe('前文图片 1说明.txt后文');await input.hover({position:{x:2,y:2}});await expect(hover).toHaveCount(0);await draftImage.click();const pendingPreview=page.getByRole('dialog',{name:'图片预览 · 截图.png'});await expect(pendingPreview).toBeVisible();await expect.poll(()=>pendingPreview.getByRole('img').evaluate(node=>(node as HTMLImageElement).naturalWidth)).toBe(1008);await expect(pendingPreview.getByText("1008 × 275",{exact:true})).toBeVisible();const frameSize=await pendingPreview.boundingBox(),previewImage=await pendingPreview.getByRole('img').boundingBox();expect(frameSize!.width).toBeLessThan(1080);expect(frameSize!.height-previewImage!.height).toBeLessThan(200);
  const stage=pendingPreview.getByLabel('图片预览区域');
  const overflow=()=>stage.evaluate(node=>[node.scrollWidth-node.clientWidth,node.scrollHeight-node.clientHeight]);
  await expect.poll(overflow).toEqual([0,0]);
  await pendingPreview.getByRole('button',{name:'放大图片'}).click();
  await expect.poll(overflow).toEqual([0,0]);
  const larger=await pendingPreview.boundingBox();
  expect(larger!.width).toBeGreaterThan(frameSize!.width);
  expect(larger!.height).toBeGreaterThan(frameSize!.height);
  expect(larger!.width).toBeLessThanOrEqual(page.viewportSize()!.width-32);
  await pendingPreview.getByRole('button',{name:'放大图片'}).click();
  await expect.poll(overflow).toEqual([0,0]);
  await pendingPreview.getByRole('button',{name:'放大图片'}).click();
  await expect.poll(async()=>(await overflow())[0]).toBeGreaterThan(0);
  await pendingPreview.getByRole('button',{name:'适应窗口'}).click();
  await expect.poll(overflow).toEqual([0,0]);
  expect(await pendingPreview.boundingBox()).toEqual(frameSize);

  await page.context().grantPermissions(['clipboard-read','clipboard-write']);
  const copy=pendingPreview.getByRole('button',{name:'复制图片'});
  const clipboardImage=async(type:string)=>page.evaluate(async mime=>{
    const [item]=await navigator.clipboard.read();
    const bitmap=await createImageBitmap(await item.getType(mime));
    try{return {width:bitmap.width,height:bitmap.height};}finally{bitmap.close();}
  },type);
  await pendingPreview.getByRole('button',{name:'缩小图片'}).click();
  await expect.poll(()=>pendingPreview.getByRole('img').evaluate(node=>node.getBoundingClientRect().width)).toBeLessThan(1008);
  await copy.click();
  await expect(pendingPreview.getByText('已复制 PNG',{exact:true})).toBeVisible();
  expect(await clipboardImage('image/png')).toEqual({width:1008,height:275});
  const format=pendingPreview.getByRole('combobox');
  await format.click();
  await pendingPreview.getByRole('option',{name:'JPEG',exact:true}).click();
  await copy.click();
  await expect(pendingPreview.getByText('已复制 JPEG（通用粘贴支持 PNG）',{exact:true})).toBeVisible();
  expect(await clipboardImage('web image/jpeg')).toEqual({width:1008,height:275});
  expect(await clipboardImage('image/png')).toEqual({width:1008,height:275});
  await pendingPreview.getByRole('button',{name:'适应窗口'}).click();

  const desktop=page.viewportSize()!;
  await page.setViewportSize({width:390,height:700});
  await expect.poll(overflow).toEqual([0,0]);
  // Phone preview fills the screen and has its own header. Resizing
  // back must restore the full desktop toolbar and original frame.
  const phoneHeader=pendingPreview.locator('.phone-image-header');
  await expect(phoneHeader).toBeVisible();
  await expect.poll(async()=>{const box=await pendingPreview.boundingBox();return [box?.x,box?.width];}).toEqual([0,390]);
  await expect(phoneHeader.getByRole('button',{name:'下载图片'})).toBeInViewport();
  await expect(phoneHeader.getByRole('button',{name:/关闭图片预览/})).toBeInViewport();
  await expect(pendingPreview.getByRole('group',{name:'图片缩放'})).toHaveCount(0);
  await page.setViewportSize(desktop);
  await expect(copy).toBeInViewport();
  await expect.poll(()=>pendingPreview.boundingBox()).toEqual(frameSize);
  await page.keyboard.press('Escape');await expect(pendingPreview).toHaveCount(0);await expect(input).toContainText('图片 1');
  await expect(input).toContainText('图片 1');
  await expect(chat.getByText('Event stream connected',{exact:true})).toBeVisible();
  await expect(send).toBeEnabled();
  // Use the operating system clipboard, then send the restored draft.
  await input.focus();
  await page.keyboard.press('Control+a');
  await expect(input.locator('[data-attachment-id][data-selected]')).toHaveCount(2);
  await page.keyboard.press('Control+c');
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe('前文[截图.png][说明.txt]后文');
  await page.keyboard.press('Backspace');
  await expect(input).toBeEmpty();
  await expect(input.locator('[data-attachment-id]')).toHaveCount(0);
  await page.keyboard.press('Control+v');
  await expect(input.locator('[data-attachment-id][data-status="ready"]')).toHaveCount(2);
  expect(await input.evaluate(node=>node.textContent?.replaceAll('\u200b',''))).toBe('前文图片 1说明.txt后文');
  let posted:any;
  await page.route(`**/api/sessions/${session.id}/input`,async route=>{posted=route.request().postDataJSON();await route.fulfill({response:await route.fetch()});});
  await send.click();await expect(input.locator('[data-attachment-id]')).toHaveCount(0);
  expect(posted.input).toBe('前文后文');expect(posted.attachments.map((item:any)=>item.offset)).toEqual([2,2]);expect(posted.attachments.map((item:any)=>item.kind)).toEqual(['image','file']);
  for(const attachment of posted.attachments){expect(attachment.path.startsWith(path+'/')).toBe(false);expect(attachment.path).toContain('/attachments/paste-');}
  expect(readFileSync(posted.attachments[1].path,'utf8')).toBe('attachment payload');
  await expect.poll(()=>nativeInputs.length).toBe(1);
  const text=nativeInputs.at(-1).input[0].text;expect(text).toContain('前文[Image #1]后文');expect(nativeInputs.at(-1).input[0].text_elements).toEqual([{byteRange:{start:6,end:16},placeholder:'[Image #1]'}]);
  appendFileSync(log,entry('response_item',{type:'message',role:'user',content:[{type:'input_text',text},...posted.attachments.filter((item:any)=>item.kind==='image').flatMap((item:any,index:number)=>[{type:'input_text',text:`<image name=[Image #${index+1}] path="${item.path}">`},{type:'input_image',image_url:'data:image/png;base64,'}])]})+
    entry('response_item',{type:'message',id:'attachment-final',role:'assistant',phase:'final_answer',internal_chat_message_metadata_passthrough:{turn_id:'attachment-turn'},content:[{type:'output_text',text:'已接收图片和文件。'}]})+
    entry('event_msg',{type:'task_complete',turn_id:'attachment-turn'}));
  publishFinal(id,'attachment-turn','attachment-final','已接收图片和文件。');
  await expect(chat.getByText('已接收图片和文件。',{exact:true})).toBeVisible();
  await expect(chat.getByRole('button',{name:'打开附件 截图.png'})).toHaveCount(1);
  await expect(chat).not.toContainText('agentmanager_attachments');
  await expect(chat.locator('.session-chat-message-attachment img')).toHaveCount(0);
  await page.route(`**/api/sessions/${session.id}/conversation?*`,async route=>{const response=await route.fetch(),body=await response.json();body.messages=body.messages.map((item:any)=>item.role==='user'&&item.attachments?.length?{...item,text:item.text+'\n\n'}:item);await route.fulfill({response,json:body});});
  await page.reload();await expect(chat.getByRole('button',{name:'打开附件 说明.txt'})).toHaveCount(1);
  await expect(chat.getByText('Event stream connected',{exact:true})).toBeVisible();
  await expect(chat.getByRole('button',{name:'打开附件 截图.png'})).toHaveCount(1);
  await input.fill('预览后保留草稿');
  const thumb=chat.getByRole('button',{name:'打开附件 截图.png'});await thumb.scrollIntoViewIfNeeded();await expect(thumb).toHaveText('图片 1');await expect(thumb.locator('xpath=ancestor::*[contains(@class,"session-chat-user-text")]')).toContainText('前文图片 1说明.txt后文');const sentLayout=await thumb.evaluate(node=>{const text=node.previousSibling!,range=document.createRange();range.setStart(text,(text.textContent?.length||1)-1);range.setEnd(text,text.textContent?.length||1);const label=document.createRange();label.selectNodeContents(node);return {text:range.getBoundingClientRect().y,image:label.getBoundingClientRect().y};});expect(Math.abs(sentLayout.text-sentLayout.image)).toBeLessThan(3);await page.screenshot({path:testInfo.outputPath('sent-inline-image.png')});await expect(thumb.locator('img')).toHaveCount(0);
  const location=page.url(),tabs=page.context().pages().length,area=chat.locator('.session-chat-scroll'),position=await area.evaluate(node=>node.scrollTop);
  await expect(thumb).toHaveCSS('font-weight','450');
  const sentRow=thumb.locator('xpath=ancestor::article');
  await expect(sentRow.locator('.session-chat-body')).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
  await expect(sentRow.locator('.conversation-card-chevron')).toBeVisible();
  // Hold the first uncached response across paints. A final-size assertion alone misses the jump.
  const preview=page.getByRole('dialog',{name:'图片预览 · 截图.png'});
  let releaseImage!:()=>void;
  const imageReady=new Promise<void>(resolve=>{releaseImage=resolve;});
  await page.route('**/files/preview?*',async route=>{
    await imageReady;
    await route.continue();
  },{times:1});
  await thumb.click();
  try {
    await expect(preview.locator('img')).toBeAttached();
    await expect(preview.getByLabel('图片预览区域')).toBeHidden({timeout:1000});
    await expect(preview.getByRole('group',{name:'图片缩放'})).toBeHidden({timeout:1000});
    await expect(preview.getByRole('button',{name:/正在加载图片.*取消/})).toBeVisible();
  } finally {releaseImage();}
  await expect(preview.getByText('1008 × 275')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(preview).toHaveCount(0);
  const messageDialog=page.getByRole('dialog',{name:'消息详情'});
  for (const size of [{width:390,height:844}, desktop]) {
    await page.setViewportSize(size);
    const gap=await sentRow.evaluate(row=>{
      const feed=row.closest('.session-chat-feed')!;
      return feed.getBoundingClientRect().right-row.querySelector('.session-chat-message-meta')!.getBoundingClientRect().right;
    });
    expect(Math.abs(gap)).toBeLessThan(1);
    await page.screenshot({path:testInfo.outputPath(`message-card-${size.width}.png`)});
    await sentRow.getByRole('button',{name:'查看消息全文'}).click({timeout:4000});
    await expect(messageDialog).toContainText('前文说明.txt后文');
    await expect(messageDialog.locator('..')).toHaveCSS('backdrop-filter','none');
    const picture=messageDialog.getByRole('img',{name:'截图.png'});
    await expect(picture).toHaveJSProperty('naturalWidth',1008);
    await expect(picture).toBeVisible();
    expect(await messageDialog.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    await expect(messageDialog.locator('header time')).toBeVisible();
    await expect(messageDialog.locator('h3')).toHaveCSS('font-size','13px');
    await expect(messageDialog.locator('section')).toHaveCSS('font-size','14px');
    await page.screenshot({path:testInfo.outputPath(`message-detail-${size.width}.png`)});
    await page.keyboard.press('Escape');
    await expect(messageDialog).toHaveCount(0);
  }
  await thumb.hover();const sentHover=page.getByRole('tooltip',{name:'图片缩略预览 · 截图.png'});await expect(sentHover).toBeVisible();await expect.poll(()=>sentHover.getByRole('img').evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(1008);expect(page.url()).toBe(location);await expect(input).toHaveText('预览后保留草稿');await thumb.click();await expect(sentHover).toHaveCount(0);const image=page.getByRole('dialog',{name:'图片预览 · 截图.png'});await expect(image).toBeVisible();await image.getByRole('button',{name:'放大图片'}).click();await expect(image.getByLabel('图片缩放比例')).toContainText('%');await page.screenshot({path:testInfo.outputPath('image-centered.png')});await page.keyboard.press('Escape');await expect(image).toHaveCount(0);expect(page.url()).toBe(location);expect(page.context().pages()).toHaveLength(tabs);await expect(input).toHaveText('预览后保留草稿');expect(await area.evaluate(node=>node.scrollTop)).toBe(position);
  await chat.getByRole('button',{name:'打开附件 说明.txt'}).click();const file=page.getByRole('dialog',{name:'文件预览 · 说明.txt'});await expect(file).toContainText('attachment payload');await page.keyboard.press('Control+w');await expect(file).toHaveCount(0);await expect(input).toHaveText('预览后保留草稿');
  writeFileSync(join(path,'REPORT.md'),'# 完整审查报告\n\n结果已经核对。\n');appendFileSync(log,entry('response_item',{type:'message',id:'report-link',role:'assistant',phase:'final_answer',internal_chat_message_metadata_passthrough:{turn_id:'report-turn'},content:[{type:'output_text',text:'报告已生成：[查看完整报告](REPORT.md)'}]}));publishFinal(id,'report-turn','report-link','报告已生成：[查看完整报告](REPORT.md)');await chat.getByRole('link',{name:'查看完整报告'}).click();const report=page.getByRole('dialog',{name:'文件预览 · REPORT.md'});await expect(report.getByRole('heading',{name:'完整审查报告'})).toBeVisible();await page.screenshot({path:testInfo.outputPath('file-centered.png')});await page.keyboard.press('Escape');await expect(report).toHaveCount(0);await expect(input).toHaveText('预览后保留草稿');
  await expect.poll(async()=>{const value=await(await page.request.get(`/api/sessions?project_id=${project.id}`)).json();return value.sessions.find((s:any)=>s.id===session.id)?.content_summary;}).toContain('报告已生成');
  const enhanceButton=chat.getByRole('button',{name:'优化当前输入',exact:true}),enhanceBox=await enhanceButton.boundingBox(),sendBox=await send.boundingBox();expect(enhanceBox!.x+enhanceBox!.width).toBeLessThanOrEqual(sendBox!.x);expect(Math.abs(enhanceBox!.y-sendBox!.y)).toBeLessThan(2);await expect(page.locator('.workspace-sidebar-button[aria-label="优化当前输入"]')).toHaveCount(0);let enhanceRequest:any;await page.route('**/api/prompt-enhancer/enhance',async route=>{enhanceRequest=route.request().postDataJSON();await route.fulfill({json:{prompt:'优化后的反馈',context:{requested_rounds:2,included_rounds:1}}});});await page.getByRole('button',{name:'优化当前输入',exact:true}).click();const enhance=page.getByRole('dialog',{name:'优化当前输入'});await expect(enhance.getByRole('textbox',{name:'优化结果'})).toHaveValue('优化后的反馈');expect(enhanceRequest).toMatchObject({session_id:session.id,prompt:'预览后保留草稿'});await expect(input).toHaveText('预览后保留草稿');await enhance.getByRole('button',{name:'应用到输入框'}).click();await expect(input).toHaveText('优化后的反馈');await expect(enhance).toHaveCount(0);
  await input.fill('保留这个草稿');
  await page.route(`**/api/sessions/${session.id}/paste-file?*`,route=>route.fulfill({status:500,json:{error:'模拟上传失败'}}));
  writeFileSync(join(path,'failed.txt'),'failed upload');
  await dropPath(input,join(path,'failed.txt'));
  await expect(chat.getByRole('alert')).toContainText('模拟上传失败');await expect(send).toBeDisabled();await expect(input).toContainText('保留这个草稿');
  await chat.getByRole('button',{name:'移除附件 failed.txt'}).click();await expect(send).toBeEnabled();
  await page.screenshot({path:testInfo.outputPath('attachments.png')});
  await page.route(`**/api/sessions/${session.id}/conversation?*`,async route=>{
    const response=await route.fetch();
    const body=await response.json();
    const message=body.messages.find((item:any)=>item.role==='user'&&item.attachments?.length);
    const image=message.attachments[0];
    message.text='第一组\n第二组';
    message.attachments=[{...image,offset:3},{...image,name:'对照.png',offset:3},{...image,name:'详情.png',offset:7}];
    await route.fulfill({response,json:body});
  });
  await page.reload();
  await chat.getByRole('article').filter({hasText:'第一组'}).getByRole('button',{name:'查看消息全文'}).click();
  const images=messageDialog.getByRole('img');
  await expect(images).toHaveCount(3);
  for (const size of [desktop,{width:390,height:844}]) {
    await page.setViewportSize(size);
    for (const image of await images.all()) await expect(image).toHaveJSProperty('naturalWidth',1008);
    const [first,second,third]=await images.evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().toJSON()));
    if (size.width===390) expect(second.top).toBeGreaterThan(first.bottom);
    else {
      expect(second.top).toEqual(first.top);
      expect(second.left).toBeGreaterThan(first.right);
    }
    expect(third.top).toBeGreaterThan(second.bottom);
    await messageDialog.screenshot({path:testInfo.outputPath(`gallery-${size.width}.png`)});
  }
  await page.request.delete(`/api/sessions/${session.id}`);
});

test('uploads dropped directories as ZIP attachments with nested paths intact',async({page})=>{
 const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 const root=join(process.cwd(),'.test-data/e2e'),projectPath=join(root,'directory-upload-project'),source=join(root,'folder-source');mkdirSync(projectPath,{recursive:true});mkdirSync(join(source,'子目录'),{recursive:true});writeFileSync(join(source,'说明.txt'),'目录说明');writeFileSync(join(source,'子目录','data.csv'),'a,b\n1,2');
 const {project}=await(await page.request.post('/api/projects',{data:{name:'目录上传',path:projectPath}})).json();const {session}=await(await seedConversation(page, project.id)).json();
 const native='019ff001-7777-7777-8777-777777777779',logs=join(root,'home/.codex/sessions');mkdirSync(logs,{recursive:true});writeFileSync(join(logs,`rollout-${native}.jsonl`),JSON.stringify({timestamp:new Date().toISOString(),type:'event_msg',payload:{type:'task_complete',last_agent_message:'可以上传目录。'}})+'\n');
 const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3'),{unzipSync,strFromU8}=require('../server/node_modules/fflate'),db=new Database(join(root,'agentmanager.db'));try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'目录上传'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
 try{
  await page.goto('/');const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true}),editor=chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'});await expect(chat.getByText('可以上传目录。')).toBeVisible();await editor.fill('请检查这些目录');
  const uploaded=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith(`/sessions/${session.id}/paste-file`)&&response.request().method()==='POST');
  await dropPath(editor,source);
  const result=await(await uploaded).json();
  await expect(chat.getByRole('button',{name:'预览待发送文件 folder-source.zip'})).toHaveAttribute('data-status','ready');
  const zip=unzipSync(readFileSync(result.path));expect(strFromU8(zip['folder-source/说明.txt'])).toBe('目录说明');expect(strFromU8(zip['folder-source/子目录/data.csv'])).toContain('1,2');await expect(editor).toContainText('请检查这些目录');
  const dropped=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith(`/sessions/${session.id}/paste-file`)&&response.request().method()==='POST');
  await editor.evaluate(node=>{
   const f={name:'note.txt',isDirectory:false,file:(done:(file:File)=>void)=>done(new File(['dropped content'],'note.txt'))};
   const directory=(name:string,batches:unknown[][])=>({name,isDirectory:true,createReader:()=>{let index=0;return{readEntries:(done:(files:unknown[])=>void)=>done(batches[index++]||[])}}});
   const entry=directory('拖入目录',[[directory('nested',[[f]])],[directory('empty',[])]]),transfer=new DataTransfer();transfer.items.add(new File([''],'placeholder'));
   Object.defineProperty(transfer,'items',{value:[{kind:'file',webkitGetAsEntry:()=>entry,getAsFile:()=>null}]});node.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:transfer}));
  });
  const dropResult=await(await dropped).json();await expect(chat.getByRole('button',{name:'预览待发送文件 拖入目录.zip'})).toHaveAttribute('data-status','ready');const second=unzipSync(readFileSync(dropResult.path));expect(strFromU8(second['拖入目录/nested/note.txt'])).toBe('dropped content');expect(Object.keys(second)).toContain('拖入目录/empty/');
  await chat.getByRole('button',{name:'发送消息',exact:true}).click();await expect.poll(()=>nativeInputs.length).toBe(1);expect(nativeInputs[0].input[0].text).toContain('folder-source.zip');expect(nativeInputs[0].input[0].text).toContain('拖入目录.zip');await expect(editor).toHaveText('');
 }finally{await page.request.delete(`/api/sessions/${session.id}`).catch(()=>{});}
});


test('captures dropped desktop file bytes through retries and recovers a stale browser snapshot', async ({page}) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: {username: 'e2e-admin', password: 'test-password'},
  })).ok()).toBe(true);
  const root = join(process.cwd(), '.test-data/e2e');
  const projectPath = join(root, 'native-drop-project');
  mkdirSync(projectPath, {recursive: true});
  const {project} = await (await page.request.post('/api/projects', {data: {name: 'Native Drop', path: projectPath}})).json();
  const {session} = await (await seedConversation(page, project.id)).json();
  const nativeId = '019ff001-7777-7777-8777-777777777780';
  const logs = join(root, 'home/.codex/sessions');
  mkdirSync(logs, {recursive: true});
  writeFileSync(join(logs, `rollout-${nativeId}.jsonl`), JSON.stringify({
    timestamp: new Date().toISOString(), type: 'event_msg',
    payload: {type: 'task_complete', last_agent_message: '可以拖入文件。'},
  }) + '\n');
  const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db = new Database(join(root, 'agentmanager.db'));
  try {
    db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex', nativeId, session.id);
  } finally {
    db.close();
  }
  await page.request.put('/api/settings', {data: {settings: {statusline_prompted: 'true'}}});
  await page.request.put('/api/user-state/app', {data: {value: {
    projectTabs: [{projectId: project.id, projectName: project.name}], activeTab: `project-${project.id}`,
  }}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, {data: {value: {
    terminalInstances: [{id: session.id, label: 'Native Drop'}], activeTerminalId: session.id,
    explorerInstances: [], hiddenSessionIds: [],
  }}});

  const filename = '中文报告.docx';
  const payload = Buffer.from([0x50, 0x4b, 0, 0x80, 0xff]);
  const source = join(root, filename);
  writeFileSync(source, payload);
  let releaseUpload!: () => void;
  const blocked = new Promise<void>(resolve => {releaseUpload = resolve;});
  let firstStarted!: () => void;
  const started = new Promise<void>(resolve => {firstStarted = resolve;});
  let attempts = 0;
  await page.route(`**/api/sessions/${session.id}/paste-file?*`, async route => {
    if (new URL(route.request().url()).searchParams.get('filename') === 'queue.txt') {
      firstStarted();
      await blocked;
      await route.continue();
    } else if (++attempts === 1) {
      await route.abort('failed');
    } else {
      await route.continue();
    }
  });

  try {
    await page.goto('/');
    const chat = page.getByRole('region', {name: '会话对话'}).filter({visible: true});
    const editor = chat.getByRole('textbox', {name: '发送给当前 Agent 的消息'});
    await expect(chat.getByText('可以拖入文件。', {exact: true})).toBeVisible();
    await editor.fill('保留草稿');
    writeFileSync(join(projectPath,'queue.txt'),'queue');
    await dropPath(editor,join(projectPath,'queue.txt'));
    await started;

    // Playwright supplies a real disk-backed File via the browser file input.
    // Remove its backing file before letting the queued upload run.
    await page.evaluate(() => {
      const source = document.createElement('input');
      source.type = 'file';
      source.id = 'desktop-drop-source';
      source.hidden = true;
      document.body.append(source);
    });
    await page.locator('#desktop-drop-source').setInputFiles(source);
    await editor.evaluate(node => {
      const source = document.querySelector<HTMLInputElement>('#desktop-drop-source')!;
      const transfer = new DataTransfer();
      transfer.items.add(source.files![0]);
      source.remove();

      // Wait for any read started in the drop handler, while the queue is blocked.
      const reads: Promise<void>[] = [];
      const original = FileReader.prototype.readAsArrayBuffer;
      FileReader.prototype.readAsArrayBuffer = function (blob) {
        reads.push(new Promise(resolve => this.addEventListener('loadend', () => resolve(), {once: true})));
        original.call(this, blob);
      };
      try {
        node.dispatchEvent(new DragEvent('drop', {bubbles: true, cancelable: true, dataTransfer: transfer}));
      } finally {
        FileReader.prototype.readAsArrayBuffer = original;
      }
      return Promise.all(reads);
    });
    unlinkSync(source);
    releaseUpload();

    const retry = chat.getByRole('button', {name: `重试上传 ${filename}`});
    await expect(retry).toBeVisible();
    const uploaded = page.waitForResponse(response => response.ok() && new URL(response.url()).searchParams.get('filename') === filename, {timeout: 5000});
    await retry.click();
    const {path} = await (await uploaded).json();
    expect(readFileSync(path)).toEqual(payload);
    expect(attempts).toBe(2);
    await expect(chat.getByRole('button', {name: `预览待发送文件 ${filename}`})).toHaveAttribute('data-status', 'ready');
    await expect(editor).toContainText('保留草稿');

    const staleName = '中文表格.xlsx';
    const stalePath = join(root, staleName);
    writeFileSync(stalePath, payload);
    await page.evaluate(() => {
      const input = document.createElement('input');
      input.type = 'file';
      input.id = 'stale-drop-source';
      input.hidden = true;
      document.body.append(input);
    });
    await page.locator('#stale-drop-source').setInputFiles(stalePath);
    const lastModified = await editor.evaluate(node => {
      const input = document.querySelector<HTMLInputElement>('#stale-drop-source')!;
      const staleFile = input.files![0];
      input.remove();
      // Use the stale File in the drop's FileList while keeping Chromium's
      // native file item, which grants access to reopen the same disk file.
      node.addEventListener('drop', event => {
        const transfer = (event as DragEvent).dataTransfer!;
        Object.defineProperty(transfer, 'files', {value: [staleFile]});
      }, {capture: true, once: true});
      return staleFile.lastModified;
    });
    const changed = new Date(lastModified + 10_000);
    utimesSync(stalePath, changed, changed);
    const recovered = page.waitForResponse(response => response.ok() && new URL(response.url()).searchParams.get('filename') === staleName, {timeout: 5000});
    try {
      await dropPath(editor,stalePath);
      const result = await (await recovered).json();
      expect(readFileSync(result.path)).toEqual(payload);
      await expect(chat.getByRole('button', {name: `预览待发送文件 ${staleName}`})).toHaveAttribute('data-status', 'ready');
    } finally {
      unlinkSync(stalePath);
    }
  } finally {
    releaseUpload();
    await page.request.delete(`/api/sessions/${session.id}`).catch(() => {});
  }
});

test('copies an image and a binary file to another agent after leaving the source page', async ({page}) => {
  const auth=await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  })).ok()).toBe(true);
  const root=join(process.cwd(),'.test-data/e2e'),path=join(root,'clipboard-project');
  mkdirSync(path,{recursive:true});
  const {project}=await (await page.request.post('/api/projects',{data:{name:'复制附件',path}})).json();
  const logs=join(root,'home/.codex/sessions');
  mkdirSync(logs,{recursive:true});
  const ids:string[]=[];
  const Database=createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db=new Database(join(root,'agentmanager.db'));
  try{
    for(const suffix of ['81','82']){
      const {session}=await (await seedConversation(page,project.id)).json();
      ids.push(session.id);
      const native='019ff001-7777-7777-8777-7777777777'+suffix;
      writeFileSync(join(logs,`rollout-${native}.jsonl`),JSON.stringify({
        timestamp:new Date().toISOString(),type:'event_msg',payload:{type:'task_complete',last_agent_message:'复制测试'+suffix},
      })+'\n');
      db.prepare('UPDATE sessions SET codex_session_id=? WHERE id=?').run(native,session.id);
    }
  }finally{db.close();}
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
  await page.request.put('/api/user-state/app',{data:{value:{
    projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'project-'+project.id,
  }}});
  const editor=page.getByRole('textbox',{name:'发送给当前 Agent 的消息'}).filter({visible:true});
  async function openAgent(index:number){
    await page.request.put('/api/user-state/'+encodeURIComponent('project:'+project.id),{data:{value:{
      terminalInstances:ids.map((id,i)=>({id,label:'输入框'+i})),activeTerminalId:ids[index],explorerInstances:[],hiddenSessionIds:[],
    }}});
    await page.goto('/');
    await expect(page.getByText('复制测试'+(81+index),{exact:true}).filter({visible:true}).first()).toBeVisible();
    await editor.focus();
  }
  const uploads=(id:string)=>Promise.all(['paste-image','paste-file'].map(async endpoint=>{
    const response=await page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/sessions/'+id+'/'+endpoint));
    expect(response.ok()).toBe(true);
    return (await response.json()).path as string;
  }));
  try{
    await openAgent(0);
    const originals=uploads(ids[0]);
    await editor.evaluate(node=>{
      const canvas=document.createElement('canvas');
      const bytes=Uint8Array.from(atob(canvas.toDataURL().split(',')[1]),c=>c.charCodeAt(0));
      const data=new DataTransfer();
      data.items.add(new File([bytes],'样图.png',{type:'image/png'}));
      data.items.add(new File([new Uint8Array([0,1,255,42])],'原件.bin'));
      node.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
    });
    const source=await originals;
    await expect(editor.locator('[data-status="ready"][data-attachment-id]')).toHaveCount(2);
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+c');
    await page.goto('about:blank');
    await openAgent(1);
    await page.setViewportSize({width:390,height:844});
    await editor.focus();
    const copies=uploads(ids[1]);
    await page.keyboard.press('Control+v');
    await expect(editor.locator('[data-status="ready"][data-attachment-id]')).toHaveCount(2);
    const target=await copies;
    for(const [i,file] of target.entries()){
      expect(file).not.toBe(source[i]);
      expect(readFileSync(file).equals(readFileSync(source[i]))).toBe(true);
    }
    await expect(editor.getByRole('button',{name:'预览待发送图片 样图.png'})).toBeVisible();
    await expect(editor.getByRole('button',{name:'预览待发送文件 原件.bin'})).toBeVisible();
    await page.keyboard.insertText('末尾');
    expect(await editor.evaluate(node=>node.textContent?.replaceAll('\u200b',''))).toBe('图片 1原件.bin末尾');
    expect(await editor.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    await page.setViewportSize({width:1280,height:800});
    await page.reload();
    await expect(editor.locator('[data-attachment-id]')).toHaveCount(2);
    expect(await editor.evaluate(node=>node.textContent?.replaceAll('\u200b',''))).toBe('图片 1原件.bin末尾');
  }finally{for(const id of ids)await page.request.delete('/api/sessions/'+id);}
});
