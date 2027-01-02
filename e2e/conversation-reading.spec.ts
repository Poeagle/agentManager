import {seedConversation} from './session-fixture';
import {touchScreen} from './phone-touch';
import {expect,test,type Locator} from '@playwright/test';
import {xlsxFixture} from '../server/tests/helpers/office-fixtures';
import {appendFileSync,readFileSync,mkdirSync,writeFileSync,existsSync,mkdtempSync,rmSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';

test.use({userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36'});

test('conversation controls share the project toolbar and rich content remains navigable',async({page,context},testInfo)=>{
  const authStatus=await(await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(authStatus.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const root=join(process.cwd(),'.test-data/e2e'),projectPath=join(root,'reading-project');mkdirSync(projectPath,{recursive:true});writeFileSync(join(projectPath,'README.md'),'# 本地文件已打开\n阅读工具测试。\n');
  mkdirSync(join(projectPath,'etc','security'),{recursive:true});
  writeFileSync(join(projectPath,'etc','security','limits.conf'),'fixture\n'.repeat(33)+'anchor-line\n'+'fixture\n'.repeat(66));
  const {project}=await(await page.request.post('/api/projects',{data:{name:'Reading controls',path:projectPath}})).json();
  const {session}=await(await seedConversation(page, project.id)).json();
  try {
  const native='019ff001-9999-7999-8999-999999999999';const dir=join(root,'home/.codex/sessions');mkdirSync(dir,{recursive:true});const log=join(dir,`rollout-reading-${native}.jsonl`);
  let ordinal=0;const entry=(type:string,payload:unknown)=>JSON.stringify({type,timestamp:new Date(Date.UTC(2026,9,29,10,0,ordinal++)).toISOString(),payload})+'\n';
  const code=`const result = ${JSON.stringify('长代码需要横向滚动'.repeat(20))};\nconsole.log(result);`;
  const revision = '8da7c812bf962f5c52e2a1ff45a0ef47262067892691b0bb4c61b08b9f40519a';
  const revisions = [
    '| 序号 | ID | revision |',
    '| ---: | --- | --- |',
    '| **76** | `a26e9270-3ad2-4c0c-857e-396bd9477c83` | `' + revision + '` |',
    '| 89 | `d71a9062-e06f-48de-bc37-8b31475283c1` | `22964ce2920faf8157c3ff3e04784bc8c513ff247fd56fcb722e189e293ffbf4` |',
  ].join('\n');
  const wideTable=`| ${Array.from({length:9},(_,i)=>`配置列${i}`).join(' | ')} |\n| ${Array.from({length:9},()=>'---').join(' | ')} |\n| ${Array.from({length:9},()=> '项目配置内容需要独立水平滚动'.repeat(3)).join(' | ')} |`;
  const fraction = String.raw`\[\frac{\partial R}{\partial D} = E \times A \times L\]`;
  const wideFormula = `$$${'x + '.repeat(80)}y$$`;
  let fixture='';
  for(let index=1;index<=4;index++){
    fixture+=entry('event_msg',{type:'user_message',message:`问题 ${index}：分析第 ${index} 个部分`});
    const snippet=index===2 ? 'ts\nconst changes = rows.filter(row => row.revision !== previous);\nconsole.log(changes.length);'
      : index===4?'text\n用户输入问题\n    ↓\n匹配评分与候选筛选\n    └── 明确匹配 → 注入调用模板':'ts\n'+code;
    const math = index === 3 ? `${fraction}\n\n${wideFormula}\n\n` : '';
    const answer=`## 第 ${index} 部分\n\n这是 **重点说明**，包含中文、列表与代码。\n\n${'这一段用于验证阅读定位和换行。'.repeat(18)}\n\n### 细节 ${index}\n\n- [x] 已检查\n- [ ] 待处理\n\n${index === 2 ? revisions + '\n\n' : ''}\`\`\`${snippet}\n\`\`\`\n\n${wideTable}\n| 备用配置 |\n\n${math}[本地说明](README.md)\n\n> 这是一段引用。`+(index===4?'\n\n[limits.conf](etc/security/limits.conf)\n\n[下载仅分配给你的 Jira 清单](./artifacts/OPS-example.xlsx)':'');
    fixture+=entry('response_item',{type:'message',id:`answer-${index}`,role:'assistant',phase:'final_answer',internal_chat_message_metadata_passthrough:{turn_id:`turn-${index}`},content:[{type:'output_text',text:answer}]});
  }
  writeFileSync(log,fixture);
  const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3');const db=new Database(join(root,'agentmanager.db'));
  try{db.prepare("UPDATE sessions SET mode='session',cli_type=?,codex_session_id=? WHERE id=?").run('codex',native,session.id);}finally{db.close();}
  const {artifact_directory}=await (await page.request.get(`/api/sessions/${session.id}/conversation`)).json();
  expect(artifact_directory).toMatch(new RegExp('/tabs/'+session.id+'/artifacts$'));
  mkdirSync(artifact_directory,{recursive:true});
  const workbook=xlsxFixture(),reportPath=join(artifact_directory,'OPS-example.xlsx');
  writeFileSync(reportPath,workbook);
  mkdirSync(join(artifact_directory,'历史'),{recursive:true});
  writeFileSync(join(artifact_directory,'历史','服务部署验收报告.md'),'# 独立交付报告');
  await page.addInitScript(()=>Object.defineProperty(window,'showSaveFilePicker',{value:undefined,configurable:true}));
  let push:((data:string)=>void)|undefined;
  await page.routeWebSocket('**/conversation/stream*',socket=>{push=data=>socket.send(data);socket.send(JSON.stringify({type:'snapshot',messages:[],busy:false,stage:'idle'}));});
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'阅读测试'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
  const phone=await context.browser()!.newContext({storageState:await context.storageState(),
    baseURL:testInfo.project.use.baseURL,hasTouch:true,isMobile:true,viewport:{width:390,height:844}});
  try {
    const mobile=await phone.newPage();
    let reconnects=0;
    let deliver:(data:string)=>void;
    // This archived transcript has no live process. Use the same idle
    // snapshot as the desktop reader, including after the network recovers.
    await mobile.routeWebSocket('**/conversation/stream*',socket=>{
      reconnects++;
      deliver=data=>socket.send(data);
      socket.send(JSON.stringify({type:'snapshot',messages:[],busy:false,stage:'idle'}));
    });
    // The newest page may contain only a single short reply after a switch.
    let previousPages = 0;
    const latest = '最新一轮简短回复';
    await mobile.route(`**/api/sessions/${session.id}/conversation?*`, async route => {
      const params = new URL(route.request().url()).searchParams;
      if (params.has('before')) previousPages++;
      if (params.has('before') || params.has('after')) return route.continue();
      const response = await route.fetch();
      const history = await response.json();
      const reply = history.messages.at(-1);
      reply.text = latest + '\n\n' + reply.text.slice(reply.text.indexOf('[limits.conf]'));
      return route.fulfill({response,json:{...history,messages:history.messages.slice(-2),has_more:true}});
    });
    let knowledgeReads = 0;
    await mobile.route('**/knowledge/tabs/*/changes', route => {
      knowledgeReads++;
      return route.fulfill({json:{changes:[]}});
    });
    await mobile.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
    await mobile.goto('/');
    const tabs=mobile.getByRole('navigation',{name:'手机主导航'});
    await tabs.getByRole('button',{name:'我的',exact:true}).tap();
    await mobile.getByRole('button',{name:'外观',exact:true}).tap();
    await mobile.getByRole('button',{name:'跟随系统',exact:true}).tap();
    await mobile.getByRole('button',{name:'返回管理分类'}).tap();
    await mobile.emulateMedia({colorScheme:'light'});
    await tabs.getByRole('button',{name:'Agent',exact:true}).tap();
    await mobile.getByRole('list',{name:'我的项目'}).getByRole('button',{name:project.name,exact:true}).tap();
    await mobile.getByRole('list',{name:project.name+'的 agent'}).getByRole('button').first().tap();
    const last = mobile.getByText(latest,{exact:true});
    await expect(last).toBeInViewport();
    await expect(last).toHaveCSS('font-family', /^"Microsoft YaHei", .*sans-serif$/);
    await expect(mobile.locator('.session-chat-editor:visible')).toHaveCSS('font-weight', '400', {timeout:2000});
    await expect(last).toHaveCSS('font-weight', '400');
    await expect(last).toHaveCSS('font-size', '16px');
    await expect.poll(() => knowledgeReads).toBeGreaterThan(0);
    await expect.soft(mobile.getByRole('button',{name:'查看消息全文'})).toHaveCount(0,{timeout:450});
    await expect(mobile.getByRole('heading',{name:'第 3 部分',exact:true})).toBeVisible({timeout:3000});
    await mobile.evaluate(()=>document.fonts.ready);
    const area = mobile.locator('.session-chat-scroll:visible');
    const editor = mobile.locator('.session-chat-composer:visible');
    const header = mobile.locator('.workspace-header');
    // Measure both edges in one frame while the usage footer loads.
    const box = await area.evaluate(el => {
      const { y, height, bottom } = el.getBoundingClientRect();
      const composer = el.closest('.session-chat')!.querySelector('.session-chat-composer')!;
      return { y, height, bottom, editorTop: composer.getBoundingClientRect().top, scrollHeight: el.scrollHeight };
    });
    expect(box.y).toBeCloseTo((await header.boundingBox())!.height,0);
    expect(box.bottom).toBeCloseTo(box.editorTop,0);
    expect(box.scrollHeight).toBeGreaterThan(box.height);
    await expect(last).toBeInViewport();
    expect(previousPages).toBe(1);
    await mobile.screenshot({path:testInfo.outputPath('chat-full.png')});
    await mobile.emulateMedia({colorScheme:'dark'});
    await expect(mobile.locator('html')).toHaveAttribute('data-theme','midnight');
    await expect(last).toBeInViewport();
    const fileLink=mobile.getByRole('link',{name:'下载仅分配给你的 Jira 清单'});
    const contrast=await fileLink.evaluate(link=>{
      const luminance=(rgb:string)=>rgb.match(/\d+/g)!.slice(0,3).map(n=>Number(n)/255)
        .map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4)
        .reduce((sum,v,i)=>sum+v*[0.2126,0.7152,0.0722][i],0.05);
      return luminance(getComputedStyle(link).color)/luminance(getComputedStyle(link.closest('.session-chat')!).backgroundColor);
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
    await mobile.screenshot({path:testInfo.outputPath('chat-night.png'),animations:'disabled'});
    const webkitGesture = (el: Element) => el.dispatchEvent(new Event('gesturestart',{bubbles:true,cancelable:true}));
    for (const target of [header, area, editor]) expect(await target.evaluate(webkitGesture)).toBe(false);
    const scale = () => mobile.evaluate(() => window.visualViewport!.scale);
    const afterPaint = () => mobile.evaluate(() => new Promise<void>(done =>
      requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    const pinch = async (direction: 'out' | 'in' | 'scroll') => {
      const fingers = touchScreen(mobile);
      const steps = direction === 'in' ? [155, 120, 90, 60, 30, 12] : [45, 60, 80, 100, 120];
      try {
        if (direction === 'scroll') {
          await fingers.start([150, 430]);
          await fingers.move([150, 390]);
          await fingers.move([150, 355]);
        }
        for (const d of steps) {
          const send = d === steps[0] ? fingers.start : fingers.move;
          await send([195 - d, 400 - d], [195 + d, 400 + d]);
        }
        await fingers.end();
        await afterPaint();
      } finally { await fingers.detach(); }
    };
    await pinch('out');
    expect(await scale()).toBe(1);
    await expect(last).toBeInViewport();
    await pinch('scroll');
    expect(await scale()).toBe(1);
    const finger=touchScreen(mobile);
    await finger.start([45,box.y+box.height-35]);
    await finger.move([242,box.y+box.height-35]);
    await expect.poll(async()=>(await header.boundingBox())!.x).toBeCloseTo(197,0);
    await mobile.screenshot({path:testInfo.outputPath('chat-swipe.png')});
    await finger.cancel();
    await finger.detach();
    await expect.poll(async()=>(await header.boundingBox())!.x).toBe(0);
    await expect(last).toBeInViewport();
    // Track the same point on the actual text or image, including while the
    // midpoint moves. Measuring just the outer pane misses nested scrolling.
    const pinchAt = async (target: Locator, x: number, y: number) => {
      const before = (await target.boundingBox())!;
      const u = (x - before.x) / before.width;
      const v = (y - before.y) / before.height;
      const fingers = touchScreen(mobile);
      try {
        await fingers.start([x - 22, y], [x + 22, y]);
        for (const d of [32, 52, 72]) {
          const shift = (d - 22) / 2;
          await fingers.move([x - d, y + shift], [x + d, y + shift]);
          await afterPaint();
          const box = (await target.boundingBox({timeout:2000}))!;
          expect(Math.abs(box.x + u * box.width - x)).toBeLessThan(2);
          expect(Math.abs(box.y + v * box.height - y - shift)).toBeLessThan(2);
        }
      } finally {
        await fingers.end();
        await fingers.detach();
      }
      expect(await scale()).toBe(1);
    };
    const beforeFile=await area.evaluate(el=>el.scrollTop);
    await fileLink.tap();
    const sheet=mobile.getByRole('dialog',{name:'文件预览 · OPS-example.xlsx'});
    await expect(sheet.getByRole('button',{name:'下载原文件'})).toBeInViewport();
    await expect(sheet.getByRole('button',{name:/侧边|预览窗口/})).toHaveCount(0,{timeout:1000});
    expect((await sheet.boundingBox())!.width).toBe(390);
    if (existsSync('/usr/lib/libreoffice/program/libsclo.so') && existsSync('/usr/bin/bwrap'))
      await expect(sheet.getByRole('cell',{name:'42',exact:true})).toBeVisible({timeout:12000});
    else await expect(sheet.getByRole('alert')).toContainText('LibreOffice');
    await mobile.screenshot({path:testInfo.outputPath('phone-document.png')});
    // Match Safari's browser download path in the mobile Chromium context.
    await mobile.evaluate(()=>Object.defineProperty(window,'showSaveFilePicker',{value:undefined,configurable:true}));
    const downloadRequest=mobile.waitForEvent('download',{timeout:4000});
    await sheet.getByRole('button',{name:'下载原文件'}).tap();
    expect((await downloadRequest).suggestedFilename()).toBe('OPS-example.xlsx');
    await expect(sheet).toBeVisible();
    const sheetStage = sheet.locator('.conversation-file-preview-stage');
    const sheetWidth = async () => (await sheetStage.boundingBox())!.width;
    const originalWidth = await sheetWidth();
    expect(await sheet.evaluate(webkitGesture)).toBe(false);
    await pinchAt(sheetStage,108,275);
    expect(await sheetWidth()).toBeGreaterThan(originalWidth * 1.5);
    expect(await scale()).toBe(1);
    // End the pinch before starting a separate one-finger pan.
    await afterPaint();
    const leftBeforeDrag = (await sheetStage.boundingBox())!.x;
    const pan = touchScreen(mobile);
    try {
      await pan.start([255,460]);
      await pan.move([205,460]);
      await pan.move([135,460]);
      await pan.end();
    } finally { await pan.detach(); }
    await expect.poll(async () => (await sheetStage.boundingBox())!.x).toBeLessThan(leftBeforeDrag - 30);
    await pinch('in');
    expect(await sheetWidth()).toBeCloseTo(originalWidth, 0);
    await pinch('out');
    expect(await sheetWidth()).toBeGreaterThan(originalWidth * 1.5);
    await mobile.touchscreen.tap(186,460);
    await expect(sheet).toBeHidden({timeout:1500});
    await expect.poll(scale,{timeout:1200}).toBe(1);
    await expect(editor).toBeInViewport();
    await expect.poll(()=>area.evaluate(el=>el.scrollTop)).toBeCloseTo(beforeFile,0);
    await mobile.getByRole('link',{name:'etc/security/limits.conf',exact:true}).tap();
    const source=mobile.getByRole('dialog',{name:'文件预览 · limits.conf'});
    const codeLine=source.getByText('fixture',{exact:true});
    await expect(codeLine.first()).toBeVisible({timeout:4000});
    // The first line can paint before CodeMirror has measured the scrollable document.
    const scroller=source.locator('.cm-scroller');
    await expect.poll(()=>scroller.evaluate(el=>el.scrollHeight-el.clientHeight)).toBeGreaterThan(264);
    await afterPaint();
    // Let the touch gesture finish scrolling before positioning the line for the pinch check.
    const dragScroll = await scroller.evaluateHandle(el => ({
      finished: new Promise<void>(resolve => el.addEventListener('scrollend', () => resolve(), {once:true})),
    }));
    const drag=touchScreen(mobile);
    try {
      await drag.start([150,510]);
      await drag.move([150,410]);
      await drag.move([150,340]);
      await drag.end();
    } finally { await drag.detach(); }
    await expect(source).toBeVisible();
    await expect.poll(()=>scroller.evaluate(el=>el.scrollTop)).toBeGreaterThan(0);
    await dragScroll.evaluate(scroll => scroll.finished);
    await dragScroll.dispose();
    await scroller.evaluate(el=>el.scrollTop=264);
    await afterPaint();
    await expect.poll(()=>scroller.evaluate(el=>el.scrollTop)).toBe(264);
    const selectedLine=source.getByText('anchor-line',{exact:true});
    await expect(selectedLine).toBeInViewport();
    const lineRect=(await selectedLine.boundingBox())!;
    expect((await source.boundingBox())!.width).toBe(390);
    await pinchAt(selectedLine,178,Math.round(lineRect.y+lineRect.height/2));
    await expect.poll(()=>scroller.evaluate(el=>el.scrollTop)).toBe(264);
    expect((await scroller.boundingBox())!.width).toBeGreaterThan(390);
    const closeFile = source.getByRole('button',{name:/关闭文件预览/});
    await expect(closeFile).toBeInViewport({ratio:1});
    await closeFile.tap();
    await expect(source).toBeHidden();
    expect(await scale()).toBe(1);
    await mobile.getByRole('link',{name:'etc/security/limits.conf',exact:true}).tap();
    await expect(scroller).toBeVisible();
    expect((await source.locator('.conversation-file-preview-stage').boundingBox())!.width).toBe(originalWidth);
    await codeLine.first().tap({timeout:3500});
    await expect(source).toBeHidden({timeout:1500});
    await expect.poll(()=>area.evaluate(el=>el.scrollTop)).toBeCloseTo(beforeFile,0);
    await expect(sheet).toBeHidden();
    const earlierQuestion='问题 2：分析第 2 个部分';
    const article=area.locator('.session-chat-message.user').filter({hasText:earlierQuestion});
    const directoryButton = mobile.getByRole('button',{name:'我的消息',exact:true});
    await expect(directoryButton).toBeVisible({timeout:3000});
    await directoryButton.tap();
    const directory = mobile.getByRole('dialog',{name:'我的消息'});
    await expect(directory).toBeVisible();
    await expect(directory.getByRole('searchbox')).not.toBeFocused();
    await expect(directory.getByRole('status')).toContainText('共 4 项');
    await expect(directory).not.toContainText('重点说明');
    await directory.getByRole('button',{name:earlierQuestion,exact:true}).tap();
    await expect(directory).toBeHidden();
    await expect(article).toHaveAttribute('data-reading-focus','true');
    await expect.poll(async()=> (await article.boundingBox())!.y).toBeCloseTo(box.y + 20, 0);
    const top=(await article.boundingBox())!.y;
    await expect(mobile.locator('.session-chat-live-label[data-state=connected]')).toBeAttached();
    const before=reconnects;
    await mobile.evaluate(()=>window.dispatchEvent(new Event('online')));
    await expect.poll(()=>reconnects).toBeGreaterThan(before);
    await expect(mobile.locator('.session-chat-live-label[data-state=connected]')).toBeAttached();
    await expect(article).toBeInViewport();
    expect(Math.abs((await article.boundingBox())!.y-top)).toBeLessThan(5);
    // Reading older messages survives a reconnect, but explicitly reopening
    // even the same warm agent must land on the latest reply.
    await expect(last).not.toBeInViewport();
    const back=touchScreen(mobile);
    await back.start([45,top+4]);
    await back.move([255,top+4]);
    await back.end();
    await back.detach();
    await expect(tabs).toBeVisible({timeout:2500});
    await expect(mobile.locator('.workspace-root')).toHaveAttribute('data-home','true');
    expect(await tabs.evaluate(webkitGesture)).toBe(true);
    await mobile.getByRole('list',{name:project.name+'的 agent'}).getByRole('button').first().tap();
    await expect(last).toBeInViewport({timeout:2500});
    await expect.poll(()=>area.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight),{timeout:2000}).toBeLessThan(2);
    const times=area.locator('.phone-message-time');
    await expect(times).toHaveCount(1,{timeout:2000});
    const clock=(await times.first().boundingBox())!;
    expect(Math.abs(clock.x+clock.width/2-195)).toBeLessThan(2);
    await expect(times.first()).toHaveCSS('text-align','center');
    await expect(area.locator('.session-chat-message-meta time:visible')).toHaveCount(0);
    const readOlder = async () => {
      await article.evaluate(el=>el.scrollIntoView({block:'center'}));
      await expect(last).not.toBeInViewport();
      await area.evaluate(el=>el.dispatchEvent(new Event('scroll')));
    };
    const atEnd=()=>area.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight);
    await readOlder();
    const readingY = (await article.boundingBox())!.y;
    const reply={id:'incoming',role:'assistant',phase:'final',text:'新回复第一段',timestamp:'2026-10-30T00:00:00Z',streaming:true};
    deliver!(JSON.stringify({type:'history',messages:[reply]}));
    await expect(mobile.getByText(reply.text,{exact:true})).toBeVisible();
    expect.soft((await article.boundingBox())!.y).toBeCloseTo(readingY,0);
    await expect.soft(mobile.getByText('有新消息',{exact:true})).toHaveCount(0,{timeout:500});
    const more={...reply,text:reply.text+'，第二段继续。',streaming:false};
    deliver!(JSON.stringify({type:'history',messages:[more]}));
    await expect(mobile.getByText(more.text,{exact:true})).toBeVisible({timeout:2000});
    expect.soft((await article.boundingBox())!.y).toBeCloseTo(readingY,0);
    // Only returning to the bottom should resume following the next chunk.
    await area.evaluate(el=>{el.scrollTop=el.scrollHeight;el.dispatchEvent(new Event('scroll'));});
    const progress={...reply,id:'live-progress',phase:'commentary',text:'手机上把时间放在两段消息之间，居中用小号灰字显示。连续聊天不重复标时间，间隔五分钟或跨天时再显示一次，今天只显示时分，较早的消息带日期。'};
    deliver!(JSON.stringify({type:'history',messages:[progress],busy:true}));
    await area.locator('.session-chat-progress-disclosure').last().evaluate((el:HTMLDetailsElement)=>{el.open=true});
    await expect.poll(atEnd,{timeout:1500}).toBeLessThan(2);
    for (const text of [more.text,progress.text]){
      const paragraph=mobile.getByText(text,{exact:true});
      await expect(paragraph).toBeVisible({timeout:2000});
      const box=(await paragraph.boundingBox())!;
      // Only expanded progress reserves a 14px gutter for the timeline.
      expect(box.x).toBeCloseTo(text===progress.text?26:12,0);
      expect(box.x+box.width).toBeCloseTo(378,0);
      // WebKit shortens all lines with text-wrap:pretty, even on a full-width paragraph.
      await expect(paragraph).toHaveCSS('text-wrap-style','auto');
      if(text===progress.text){
        const right=await paragraph.evaluate(el=>{
          const range=document.createRange();
          range.selectNodeContents(el);
          return Math.max(...Array.from(range.getClientRects(),rect=>rect.right));
        });
        expect(right).toBeGreaterThan(box.x+box.width-24);
      }
    }
    await expect.soft(times).toHaveCount(2,{timeout:600});
    await mobile.screenshot({path:testInfo.outputPath('phone-time.png')});
    const canvas=await mobile.evaluate(()=>{
      const canvas=document.createElement('canvas');
      canvas.width=900; canvas.height=500;
      const ctx=canvas.getContext('2d')!;
      ctx.fillStyle='#1e60ac';ctx.fillRect(0,0,900,500);
      ctx.fillStyle='#e5f1fe';ctx.fillRect(40,40,820,420);
      return canvas.toDataURL();
    });
    await mobile.route('**/files/preview?*',route=>route.fulfill({contentType:'image/png',body:Buffer.from(canvas.split(',')[1],'base64')}));
    deliver!(JSON.stringify({type:'history',messages:[{id:'sent-photo',role:'user',text:'查看这张图片',timestamp:'2026-10-30T00:01:00Z',
      attachments:[{kind:'image',name:'demo.png',path:projectPath+'/demo.png'}]}]}));
    const thumbnail=mobile.getByRole('button',{name:'打开附件 demo.png'}).getByRole('img');
    await expect.poll(()=>thumbnail.evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(900);
    expect.soft((await thumbnail.boundingBox())!.height).toBeLessThanOrEqual(112);
    await expect.soft.poll(atEnd,{timeout:900}).toBeLessThan(2);
    await mobile.screenshot({path:testInfo.outputPath('thumbnail.png')});
    const topBeforeTap=await area.evaluate(el=>el.scrollTop);
    await thumbnail.tap();
    const opened=mobile.getByRole('dialog',{name:/图片预览.*demo.png/});
    await expect(opened).toBeVisible({timeout:2000});
    await expect.poll(async()=>(await opened.getByRole('img').boundingBox())?.height??0).toBeGreaterThan(200);
    const fittedWidth = (await opened.getByRole('img').boundingBox())!.width;
    expect(await opened.evaluate(webkitGesture)).toBe(false);
    await pinchAt(opened.getByRole('img'),110,390);
    expect((await opened.getByRole('img').boundingBox())!.width).toBeGreaterThan(390);
    expect(await scale()).toBe(1);
    await mobile.touchscreen.tap(186,460);
    await expect(opened).toBeHidden({timeout:1500});
    expect(await scale()).toBe(1);
    await expect(editor).toBeInViewport();
    await expect(thumbnail).toBeInViewport();
    await thumbnail.tap();
    await expect.poll(async () => (await opened.getByRole('img').boundingBox())?.width).toBeCloseTo(fittedWidth,0);
    await pinch('out');
    await opened.getByRole('button',{name:/关闭图片预览/}).tap();
    await expect(opened).toBeHidden();
    expect(await scale()).toBe(1);
    await expect.poll(()=>area.evaluate(el=>el.scrollTop)).toBeCloseTo(topBeforeTap,0);
    // Long messages should still have an unmistakable sender on narrow screens.
    const question='我出门前想先在手机上过一下今天的改动。帮我整理一下进度，再列出明天要确认的两件事。';
    const answer='今天已经完成项目切换和图片预览。明天需要确认键盘弹出时的布局，以及网络重连后能否回到原来的阅读位置。';
    deliver!(JSON.stringify({type:'history',busy:false,messages:[
      {...more,id:'phone-short',text:'图片可以正常打开。',timestamp:'2026-10-30T00:01:30Z'},
      {id:'phone-speaker',role:'user',text:question,timestamp:'2026-10-30T00:07:00Z'},
      {...more,id:'phone-answer',text:answer,timestamp:'2026-10-30T00:07:10Z'},
    ]}));
    const mine=area.locator('.session-chat-message.user').filter({hasText:question});
    const theirs=area.locator('.session-chat-message.assistant').filter({hasText:answer});
    await expect(theirs).toBeInViewport();
    for(const [scheme,width] of [['dark',390],['light',390],['light',320]] as const){
      await mobile.emulateMedia({colorScheme:scheme});
      await expect(mobile.locator('html')).toHaveAttribute('data-theme',scheme==='dark'?'midnight':'light');
      await mobile.setViewportSize({width,height:844});
      await expect.poll(atEnd).toBeLessThan(2);
      await mobile.screenshot({path:testInfo.outputPath('speaker-'+scheme+'-'+width+'.png'),animations:'disabled'});
      const myBubble=mine.locator('.session-chat-body');
      const me=(await myBubble.boundingBox())!;
      const avatar=(await mine.getByRole('img',{name:'我',exact:true}).boundingBox())!;
      expect(avatar.x).toBeGreaterThan(me.x+me.width);
      expect(avatar.x+avatar.width).toBeCloseTo(width-12,0);
      await expect(myBubble).not.toHaveCSS('background-color','rgba(0, 0, 0, 0)');
      await expect(theirs.locator('.session-chat-body')).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
      const answerText=theirs.locator('.conversation-markdown');
      const agent=(await answerText.boundingBox())!;
      expect(agent.x).toBeCloseTo(12,0);
      expect(agent.x+agent.width).toBeCloseTo(width-12,0);
      expect(me.x-agent.x).toBeGreaterThanOrEqual(16);
      const copy=theirs.getByRole('button',{name:'复制Agent 回复'});
      const button=(await copy.boundingBox())!;
      const line=await answerText.locator('p').last().evaluate(el=>{
        const range=document.createRange();
        range.selectNodeContents(el);
        const last=Array.from(range.getClientRects()).at(-1)!;
        return {middle:last.y+last.height/2,right:last.right};
      });
      expect(Math.abs(button.y+button.height/2-line.middle)).toBeLessThan(5);
      expect(button.x+button.width).toBeCloseTo(width-12,0);
      expect(line.right).toBeLessThanOrEqual(button.x);
      for(const content of [mine.locator('.session-chat-user-content'),answerText]){
        expect(await content.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
      }
      expect(await area.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    }
    await mobile.evaluate(()=>Object.defineProperty(navigator,'clipboard',{value:{
      writeText:async(text:string)=>{document.body.dataset.copied=text;},
    }}));
    const samples=[{row:theirs,text:answer}];
    for (const [kind,text] of [
      ['list','- 已完成第一步\n- 第二步需要检查项目列表的切换和网络重连情况。'],
      ['code','```js\nconsole.log("hello world");\n```'],
      ['table','本次检查覆盖了手机端的常用操作。\n\n> 重新连接后，页面应保留原来的阅读位置。\n\n## 检查结果\n\n| 名称 | 状态 |\n| --- | --- |\n| 图片预览 | 完成 |\n| 网络重连 | 待检查 |'],
    ]) {
      const id='phone-'+kind;
      deliver!(JSON.stringify({type:'history',busy:false,messages:[{...more,id,text}]}));
      const row=area.locator(`[data-chat-message-id="${id}"]`);
      const copy=row.getByRole('button',{name:'复制Agent 回复'});
      await expect(copy).toBeInViewport();
      const button=(await copy.boundingBox())!;
      const block=(await row.locator('.conversation-markdown > :last-child').boundingBox())!;
      expect(button.x+button.width).toBeCloseTo(308,0);
      expect(button.x).toBeGreaterThanOrEqual(block.x+block.width);
      expect(button.y+button.height/2).toBeLessThan(block.y+block.height);
      samples.push({row,text});
    }
    const report = area.locator('[data-chat-message-id="phone-table"]');
    await expect(report.locator('blockquote p')).toHaveCSS('color', 'rgb(116, 70, 50)');
    await expect(report.locator('blockquote p')).toHaveCSS('font-weight', '400');
    await expect(report.locator('p').first()).toHaveCSS('font-weight', '400');
    const tableFont = await report.locator('td').first().evaluate(el => getComputedStyle(el).fontFamily);
    for (const text of [
      report.locator('p').first(), report.locator('blockquote p'), report.locator('h2'), report.locator('th').first(),
      area.locator('[data-chat-message-id="phone-list"] li').first(),
      mine.locator('.session-chat-user-text'), editor.locator('.session-chat-editor'),
    ]) {
      await expect(text).toHaveCSS('font-family', tableFont);
    }
    await expect(area.locator('[data-chat-message-id="phone-code"] code').first()).toHaveCSS('font-family', /monospace/);
    await mobile.screenshot({path:testInfo.outputPath('copy-rich.png')});
    for(const {row,text} of samples){
      await row.getByRole('button',{name:'复制Agent 回复'}).tap();
      await expect(mobile.locator('body')).toHaveAttribute('data-copied',text);
    }

    // Open a cold long transcript. Only an upward read should request the preceding page.
    const reads: number[] = [];
    const history = Array.from({length:120}, (_,i) => ({
      ...more,id:(i+1).toString(16).padStart(32,'0'),
      role:i%2 ? 'assistant' : 'user', phase:i%2 ? 'final' : undefined,
      text:'历史窗口第 '+(i+1)+' 条 '+ '内容用于验证定位。'.repeat(4),
    }));
    await mobile.route(`**/api/sessions/${session.id}/conversation?*`,async route=>{
      const params = new URL(route.request().url()).searchParams;
      const response=await route.fetch();
      const body=await response.json();
      const limit=Number(params.get('limit') || 40);
      const end=params.has('before') ? parseInt(params.get('before')!,16)-1 : history.length;
      const messages=params.has('after') ? [] : history.slice(Math.max(0,end-limit),end);
      if (!params.has('after')) reads.push(messages.length);
      await route.fulfill({response,json:{...body,messages,reset:false,has_more:end>limit}});
    });
    await mobile.reload();
    const projectGroup=mobile.getByRole('list',{name:'我的项目'}).getByRole('button',{name:project.name,exact:true});
    await projectGroup.tap();
    const agentRow=mobile.getByRole('list',{name:project.name+'的 agent'}).getByRole('button').first();
    await agentRow.tap();
    await expect(area.getByText(/^历史窗口第 120 条/)).toBeInViewport();
    await expect.poll(atEnd).toBeLessThan(2);
    expect(reads).toEqual([12]);
    const anchor=area.getByText(/^历史窗口第 109 条/);
    const oldY=await anchor.evaluate(el=>{
      el.closest<HTMLElement>('.session-chat-scroll')!.scrollTop=1;
      return el.getBoundingClientRect().y;
    });
    await expect(area.getByText(/^历史窗口第 97 条/)).toBeAttached();
    await expect.poll(async()=>Math.abs((await anchor.boundingBox())!.y-oldY)).toBeLessThan(3);
    expect(reads).toEqual([12,12]);
    const goBack=touchScreen(mobile);
    await goBack.start([95,25]); await goBack.move([239,26]); await goBack.end(); await goBack.detach();
    await agentRow.tap();
    await expect.poll(atEnd).toBeLessThan(2);
    await expect(area.getByText(/^历史窗口第 120 条/)).toBeInViewport();
    await mobile.screenshot({path:testInfo.outputPath('phone-latest.png')});
  } finally { await phone.close(); await page.bringToFront(); }
  await page.goto('/');
  const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});await expect(chat.getByRole('heading',{name:'第 4 部分',exact:true})).toBeVisible();
  const toolbar = page.getByRole('toolbar', { name: '项目工具栏' });
  const conversation = toolbar.getByRole('button', { name: '对话', exact: true });
  await expect(conversation).toHaveAttribute('aria-pressed', 'true');
  const toolbarBox = (await toolbar.boundingBox())!;
  const buttonBox = (await conversation.boundingBox())!;
  expect(Math.abs(toolbarBox.y + toolbarBox.height / 2 - buttonBox.y - buttonBox.height / 2)).toBeLessThan(2);
  await expect(page.locator('.session-pane-toolbar')).toHaveCount(0);
  const feed = chat.locator('.session-chat-feed');
  const form = chat.locator('.session-chat-composer form');
  await page.getByRole('button',{name:'任务跟踪',exact:true}).click();
  const tracking=page.getByRole('dialog',{name:'任务跟踪'});
  await expect(tracking.getByText('暂无委派')).toBeVisible();
  await expect(tracking.getByText('暂无运行记录')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(tracking).toHaveCount(0);
  async function checkLayout() {
    await expect(chat.getByRole('separator', {name:/阅读宽度/, includeHidden:true})).toHaveCount(0);
    const scroll = chat.locator('.session-chat-scroll');
    const available = await scroll.evaluate(node => node.clientWidth);
    const bounds = (await feed.boundingBox())!;
    expect(available - bounds.width).toBeLessThanOrEqual(92);
    expect(await scroll.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect((await chat.boundingBox())!.width - (await form.boundingBox())!.width).toBeLessThanOrEqual(92);
    const paragraph = feed.locator('.conversation-markdown > p').first();
    expect((await paragraph.boundingBox())!.width).toBeCloseTo(bounds.width, 0);
    const item = feed.locator('.conversation-markdown li').first();
    const listBox = (await item.boundingBox())!;
    expect(listBox.x + listBox.width).toBeCloseTo(bounds.x + bounds.width, 0);
    return bounds.width;
  }
  async function checkMath() {
    const formulas = feed.locator('.katex-display');
    await expect(formulas).toHaveCount(2);
    await page.evaluate(() => document.fonts.ready);
    await expect(formulas.first().locator('.mfrac')).toBeVisible();
    expect(await formulas.first().evaluate(node => ({
      x: node.scrollWidth - node.clientWidth,
      y: node.scrollHeight - node.clientHeight,
    }))).toEqual({x: 0, y: 0});
    expect(await formulas.last().evaluate(node => {
      node.scrollLeft = 100;
      return node.scrollLeft;
    })).toBeGreaterThan(0);
  }
  const example = chat.locator('.session-chat-message.assistant').nth(1);
  const value = example.locator('td code').filter({hasText:revision});
  const block = example.locator('.conversation-code');
  await expect(value).toHaveText(revision);
  await expect(value).toHaveCSS('font-family', /monospace/);
  await expect(value).toHaveCSS('font-size', '13px');
  await expect(value).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(block).toHaveCSS('border-top-width', '1px');
  await expect(block.locator('.conversation-code-toolbar')).toHaveCSS('border-bottom-width', '1px');
  expect(await value.evaluate(node => node.getClientRects().length)).toBe(1);
  await expect(block.locator('pre code')).toHaveCSS('font-family', /monospace/);
  const revisionTable = example.locator('.conversation-table-scroll').filter({hasText:revision});
  await revisionTable.evaluate(node => node.scrollIntoView({block:'center'}));
  const top = (await revisionTable.boundingBox())!;
  const bottom = (await block.boundingBox())!;
  const clip = {x:top.x-8, y:top.y-8, width:top.width+16, height:bottom.y+bottom.height-top.y+16};
  await page.screenshot({path:testInfo.outputPath('markdown-code.png'), clip});
  await page.evaluate(() => { document.documentElement.dataset.theme = 'midnight'; });
  const quote = feed.locator('blockquote p').first();
  await expect(quote).toHaveCSS('color', 'rgb(229, 195, 170)');
  await expect(revisionTable.locator('th').first()).toHaveCSS('color','rgb(244, 239, 229)');
  await expect(value).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await page.screenshot({path:testInfo.outputPath('markdown-code-dark.png'), clip});
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });

  const filePath=feed.getByRole('link',{name:'etc/security/limits.conf',exact:true});
  await expect(filePath).toHaveAttribute('data-chat-artifact',join(projectPath,'etc','security','limits.conf'));
  await expect(filePath).toHaveText('etc/security/limits.conf');
  await filePath.screenshot({path:testInfo.outputPath('full-file-path.png')});
  const report=feed.getByRole('link',{name:'下载仅分配给你的 Jira 清单'});
  await expect(report).toHaveAttribute('data-chat-artifact',reportPath);
  await report.click();
  const dialog=page.getByRole('dialog',{name:'文件预览 · OPS-example.xlsx'});
  const downloadEvent=page.waitForEvent('download');
  await dialog.getByRole('button',{name:'下载原文件'}).click();
  const download=await downloadEvent;
  expect(download.suggestedFilename()).toBe('OPS-example.xlsx');
  expect(readFileSync((await download.path())!)).toEqual(workbook);
  await dialog.getByRole('button',{name:'关闭文件预览 · OPS-example.xlsx'}).click();
  await expect(feed.locator('.conversation-markdown > p').first()).toHaveCSS('margin-bottom','12.75px');
  await expect(feed.locator('.conversation-markdown li').first()).toHaveCSS('margin-bottom','4px');
  const prose = feed.locator('.conversation-markdown > p').first();
  await expect(chat).toHaveCSS('background-color', 'rgb(251, 250, 247)');
  await expect(form).toHaveCSS('background-color', 'rgb(255, 254, 250)');
  await expect(prose).toHaveCSS('font-size', '17px');
  await expect(prose).toHaveCSS('line-height', '29.75px');
  await expect(prose).toHaveCSS('font-weight', '400');
  await expect(page.locator('body')).toHaveCSS('font-weight', '400');
  await expect(feed.locator('.session-chat-user-text').first()).toHaveCSS('font-weight', '400');
  await expect(prose).toHaveCSS('color', 'rgb(35, 36, 33)');
  await expect(prose).toHaveCSS('font-family', /Source Serif 4 Variable.*Noto Serif SC Variable.*serif$/);
  const tableHeader = feed.locator('table th').first();
  const tableCell = feed.locator('table td').first();
  await expect(tableHeader).toHaveCSS('background-color', 'rgb(251, 250, 247)');
  await expect(tableCell).toHaveCSS('border-inline-end-width', '0px');
  await expect(tableCell).toHaveCSS('font-size', '14px');
  await expect(tableHeader).toHaveCSS('color','rgb(35, 36, 33)');
  await expect(tableHeader).toHaveCSS('font-size','15px');
  await expect(tableHeader).toHaveCSS('font-weight','600');
  await expect(feed.locator('.conversation-table-scroll').first()).toHaveCSS('border-top-width','0px');
  await expect(tableHeader).toHaveCSS('padding-left','0px');
  await expect(feed.locator('h2').first()).toHaveCSS('font-size','22px');
  const stripe = feed.locator('table tbody tr:nth-child(2)').first();
  // Read the mixed background as sRGB bytes regardless of CSS serialization.
  expect(await stripe.evaluate(row => {
    const context = new OffscreenCanvas(1, 1).getContext('2d')!;
    context.fillStyle = getComputedStyle(row).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  })).toEqual([0, 0, 0, 0]);
  await expect(tableHeader).toHaveCSS('font-family', await prose.evaluate(el => getComputedStyle(el).fontFamily));
  await expect(tableHeader).toHaveCSS('line-height', '24px');
  await expect(tableCell).toHaveCSS('font-family', /Inter Variable/);
  await expect(prose).toHaveCSS('font-kerning', 'normal');
  const editor = chat.locator('.session-chat-editor');
  await expect(editor).toHaveCSS('font-family', /Inter Variable/);
  await expect(editor).toHaveCSS('font-kerning', 'normal');
  await expect(editor).toHaveCSS('font-size', '16px');
  await expect(editor).toHaveCSS('font-weight', '400');
  await expect(form).toHaveCSS('border-radius','17px');
  await expect(form.locator('.session-chat-input-tools')).toHaveCSS('border-top-width','0px');
  const setFont = (font: string) => page.evaluate(async name => {
    const modulePath = '/src/lib/app-font.ts';
    (await import(modulePath)).applyAppFont(name);
  }, font);
  const firstHeading = feed.locator('h2').first();
  const emphasis = feed.locator('.conversation-markdown p strong').filter({hasText:'重点说明'}).first();
  const emphasizedNumber = feed.locator('table td strong').filter({hasText:'76'}).first();
  await setFont('人文阅读');
  for (const bold of [emphasis,emphasizedNumber,tableHeader]) {
    await expect(bold).toHaveCSS('font-family', /Newsreader Variable.*Noto Serif SC Variable/);
    await expect(bold).toHaveCSS('font-weight', '600');
  }
  await expect(tableCell).toHaveCSS('font-family', /Inter Variable.*Noto Sans SC Variable/);
  await expect(firstHeading).toHaveCSS('font-family', /Newsreader Variable.*Noto Serif SC Variable/);
  for (const text of [prose, feed.locator('.session-chat-user-text').first(), editor]) {
    await expect(text).toHaveCSS('font-family', /Inter Variable.*, "Noto Sans SC Variable", sans-serif/);
    await expect(text).toHaveCSS('font-size', '16px');
    await expect(text).toHaveCSS('font-weight', '400');
  }
  await expect(prose).toHaveCSS('line-height', '28px');
  await expect(feed.locator('pre code').first()).toHaveCSS('font-family', /JetBrains Mono Variable/);
  await setFont('Arial');
  await expect(emphasis).toHaveCSS('font-family', await prose.evaluate(el=>getComputedStyle(el).fontFamily));
  await expect(tableHeader).toHaveCSS('font-family', /^"?Arial"?,/);
  await expect(firstHeading).toHaveCSS('font-family', /^"?Arial"?,/);
  await expect(prose).toHaveCSS('font-family', /^"?Arial"?,/);
  await setFont('');
  await expect(prose).toHaveCSS('font-family', /Source Serif 4 Variable.*Noto Serif SC Variable.*serif$/);
  await expect(quote).toHaveCSS('text-wrap-style', 'balance');
  await expect(quote).toHaveCSS('color', 'rgb(116, 70, 50)');
  await expect(quote).toHaveCSS('font-weight', '400');
  await expect(feed.locator('pre code').first()).toHaveCSS('font-family', /monospace/);
  const initial = await checkLayout();
  expect((await feed.locator('.conversation-code').first().boundingBox())!.width).toBeCloseTo(initial, 0);
  await checkMath();
  await page.getByRole('button', {name:'收起侧栏',exact:true}).click();
  await expect.poll(async () => (await feed.boundingBox())!.width).toBeGreaterThan(initial + 100);
  await checkLayout();
  await page.getByRole('button', {name:'展开侧栏',exact:true}).click();
  await expect.poll(async () => (await feed.boundingBox())!.width).toBeCloseTo(initial, 0);
  const nav=chat.getByRole('navigation',{name:'对话目录'});const third=nav.getByRole('button',{name:/跳转到第 3 段对话/});
  expect((await feed.boundingBox())!.x + initial).toBeLessThanOrEqual((await nav.boundingBox())!.x);
  await third.hover();const preview=nav.getByRole('dialog',{name:'对话预览'});await expect(preview).toContainText('问题 3');await expect(preview).toContainText('Agent 输出');await expect(preview).toContainText('重点说明');await expect(preview.getByRole('button',{name:'问题 3：分析第 3 个部分',exact:true})).toHaveClass('conversation-nav-question');expect(await preview.locator('.conversation-nav-preview-content').evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('navigation-preview.png')});
  await preview.getByRole('button',{name:'细节 3',exact:true}).click();const heading=chat.getByRole('heading',{name:'细节 3',exact:true});
  await expect.poll(async()=>{const h=await heading.boundingBox();const area=await chat.locator('.session-chat-scroll').boundingBox();return Math.abs(h!.y-area!.y-20);}).toBeLessThan(5);
  await expect(third).toHaveAttribute('aria-current','location');
  const answer=chat.locator('.session-chat-message.assistant').nth(2);await expect(answer.locator('.tok-keyword').first()).toContainText('const');
  await expect(answer.locator('pre code')).toHaveCSS('font-size','13px');
  await expect(answer.locator('pre code')).toHaveCSS('font-weight','400');
  const table=answer.getByRole('region',{name:'横向滚动表格'});expect(await table.evaluate(node=>node.scrollWidth>node.clientWidth)).toBe(true);
  await answer.getByRole('button',{name:'代码自动换行'}).click();await expect(answer.locator('pre')).toHaveCSS('white-space','pre-wrap');
  await context.grantPermissions(['clipboard-read','clipboard-write']);await answer.getByRole('button',{name:'复制代码',exact:true}).click();expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(code);
  await page.screenshot({path:testInfo.outputPath('reading-tools.png')});
  // Reopen the same conversation with Windows defaults.
  await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', {
    value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
  }));
  await page.reload();await expect(feed).toBeVisible();await checkLayout();await expect(chat.getByText('Event stream connected',{exact:true})).toBeVisible();
  await expect(report).toHaveAttribute('data-chat-artifact',reportPath);
  await expect(chat).toHaveCSS('background-color', 'rgb(251, 250, 247)');
  await expect(tableHeader).toHaveCSS('background-color', 'rgb(251, 250, 247)');
  const uiFont = /Inter Variable.*Noto Sans SC Variable/;
  const readingFont = /Source Serif 4 Variable.*Noto Serif SC Variable/;
  await expect(prose).toHaveCSS('font-family', readingFont);
  await expect(tableHeader).toHaveCSS('font-family', readingFont);
  for (const text of [tableCell, feed.locator('.session-chat-user-text').first(), chat.locator('.session-chat-editor')]) {
    await expect(text).toHaveCSS('font-family', uiFont);
  }
  await expect(prose).toHaveCSS('font-size', '17px');
  await expect(prose).toHaveCSS('line-height', '29.75px');
  await expect(prose).toHaveCSS('font-weight', '400');
  await expect(feed.locator('pre code').first()).toHaveCSS('font-family', /monospace/);
  await setFont('Arial');
  await expect(prose).toHaveCSS('font-family', /^"?Arial"?,/);
  await expect(tableCell).toHaveCSS('font-family', /^"?Arial"?,/);
  await setFont('');
  await expect(prose).toHaveCSS('font-family', readingFont);
  await expect(tableCell).toHaveCSS('font-family', uiFont);
  await expect(tableCell).toHaveCSS('font-variant-numeric', 'tabular-nums');
  await editor.fill('梳理一下这几个方案的差异，列出最值得优先验证的两点。');
  await expect(editor).toBeFocused();
  expect((await form.boundingBox())!.width).toBeGreaterThanOrEqual(initial);
  await page.screenshot({path:testInfo.outputPath('reading-desktop.png')});
  await editor.fill('');
  await page.getByRole('button',{name:'交付物索引',exact:true}).click();
  await expect(page.getByRole('button',{name:'OPS-example.xlsx',exact:true})).toHaveAttribute('title',reportPath);
  const files=page.getByRole('dialog',{name:'交付物索引'});
  await expect(files.getByRole('button',{name:'服务部署验收报告.md',exact:true})).toBeVisible();
  await page.screenshot({path:testInfo.outputPath('artifact-list.png')});
  await files.getByRole('button',{name:'OPS-example.xlsx',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'下载原文件'})).toBeVisible();
  await dialog.getByRole('button',{name:'关闭文件预览 · OPS-example.xlsx'}).click();
  await page.getByRole('button',{name:'关闭交付物索引',exact:true}).click();
  const another=join(root,'another-project');mkdirSync(another,{recursive:true});
  const other=await page.request.post('/api/projects',{data:{name:'Another workspace',path:another}});
  expect(other.ok()).toBeTruthy();
  await page.reload();
  await page.getByRole('button',{name:'全局搜索',exact:true}).click();
  await page.getByRole('searchbox',{name:'全局关键词'}).fill('Another workspace');
  await page.getByRole('button',{name:'Another workspace',exact:true}).last().click();
  await expect(page.getByRole('dialog',{name:'全局搜索'})).toBeHidden();
  await page.keyboard.press('Control+k');
  const global=page.getByRole('dialog',{name:'全局搜索'});
  const input=global.getByRole('searchbox');
  await input.fill('部署报告');
  await expect(global.getByRole('button',{name:'服务部署验收报告.md',exact:true})).toBeVisible();
  await input.press('Enter');
  await expect(page.getByRole('heading',{name:'独立交付报告'})).toBeVisible();
  await page.keyboard.press('Escape');
  await input.fill('分析 部分');
  await expect(global.getByRole('button',{name:/问题 4：分析第/})).toBeVisible();
  await expect(global.getByRole('button',{name:/问题 2/})).toHaveCount(0);
  await global.getByRole('button',{name:/^\d+ 条$/}).click();
  await expect(global.getByRole('button',{name:/问题 2/})).toBeVisible();
  await page.screenshot({path:testInfo.outputPath('spotlight.png')});
  const previous=page.viewportSize()!;
  await page.setViewportSize({width:390,height:844});
  await expect(global).toBeInViewport();
  await page.screenshot({path:testInfo.outputPath('spotlight-390.png')});
  await page.setViewportSize(previous);
  await global.getByRole('button',{name:'对话',exact:true}).click();
  await global.getByRole('button',{name:/^\d+ 条$/}).click();
  await expect(global.getByRole('button',{name:/问题 4：分析第/})).toHaveAttribute('aria-current','true');
  await input.press('ArrowDown');
  await input.press('ArrowDown');
  await expect(global.getByRole('button',{name:/问题 2/})).toHaveAttribute('aria-current','true');
  await input.press('Enter');
  await expect(chat.locator('[data-notification-focus]').filter({hasText:'问题 2'})).toBeInViewport();
  await page.getByRole('button',{name:'固定章节目录',exact:true}).click();
  const outline=page.getByRole('dialog',{name:'章节目录'});
  await expect(outline.getByRole('button',{name:'细节 3',exact:true})).toHaveCount(1);
  await page.screenshot({path:testInfo.outputPath('outline.png')});
  await page.keyboard.press('Escape');
  const flow=chat.locator('pre code').filter({hasText:'用户输入问题'});
  await expect(flow).toBeVisible();
  await page.getByTitle('My account').click();
  await page.route('**/api/settings/agent-programs', route => route.fulfill({ json: { programs: [] } }));
  const settings=page.getByRole('dialog',{name:'平台管理'});
  await settings.getByRole('navigation',{name:'平台管理分类'}).getByRole('button',{name:'平台设置',exact:true}).click();
  await settings.getByRole('button',{name:'外观',exact:true}).click();
  await settings.getByRole('button',{name:'平台字体',exact:true}).click();
  const fontMenu = page.getByRole('dialog',{name:'选择平台字体'});
  await fontMenu.getByRole('searchbox',{name:'搜索字体'}).fill('Arial');
  await fontMenu.getByRole('button',{name:/Arial/}).click();
  await settings.getByRole('slider',{name:'应用字体大小'}).fill('13');
  await page.screenshot({path:testInfo.outputPath('appearance-13.png')});
  for (const [text, weight] of [
    [prose,'400'], [settings.getByLabel('字体预览'),'400'],
    [settings.getByText('输入框 · Agent 0123'),'400'],
    [feed.locator('.session-chat-user-text').first(),'400'], [editor,'400'],
  ] as const) {
    await expect(text).toHaveCSS('font-family', /^"?Arial"?,/);
    await expect(text).toHaveCSS('font-size','13px',{timeout:2000});
    await expect(text).toHaveCSS('font-weight', weight);
  }
  await expect(tableCell).toHaveCSS('font-family', /^"?Arial"?,/);
  await settings.getByRole('button',{name:'关闭平台管理'}).click();
  await expect(prose).toHaveCSS('font-family',readingFont);
  await expect(prose).toHaveCSS('font-size','17px');
  const setFontSize=(size:number)=>page.evaluate(px=>document.documentElement.style.setProperty('--app-font-size',px),size+'px');
  const codeLabel = block.locator('.conversation-code-toolbar');
  await setFontSize(14);
  await expect(codeLabel).toHaveCSS('font-size','10.5px');
  await expect(flow).toHaveCSS('font-size','13px');
  await expect(answer.locator('.tok-keyword').first()).toHaveCSS('font-size','13px');
  await setFontSize(20);
  await expect(codeLabel).toHaveCSS('font-size','15px');
  await expect(answer.locator('h2')).toHaveCSS('font-size','27.5px');
  await expect(answer.locator('p').first()).toHaveCSS('font-size','21.25px');
  await checkMath();
  await expect(flow).toHaveCSS('font-size','16.25px');
  await setFontSize(14);
  const messages=(await(await page.request.get(`/api/sessions/${session.id}/conversation`)).json()).messages;const last=messages.filter((message:{role:string})=>message.role==='assistant').at(-1);
  push?.(JSON.stringify({type:'snapshot',busy:true,stage:'answering',turn_id:last.turn_id,messages:[{...last,text:last.text+'\n\n## 流式新增章节\n\n第一段',streaming:true}]}));
  await expect(chat.getByRole('heading',{name:'流式新增章节'})).toBeAttached();
  push?.(JSON.stringify({type:'snapshot',busy:true,stage:'answering',turn_id:last.turn_id,messages:[{...last,text:last.text+'\n\n## 流式新增章节\n\n第一段继续增长。',streaming:true}]}));
  await expect(chat.getByText('第一段继续增长。',{exact:true})).toBeAttached();
  await nav.getByRole('button',{name:/跳转到第 4 段对话/}).hover();await expect(nav.getByRole('button',{name:'流式新增章节',exact:true})).toBeVisible();
  await page.setViewportSize({width:390,height:844});await checkLayout();
  await expect(value).toHaveText(revision);
  expect(await value.evaluate(node => node.getClientRects().length)).toBeGreaterThan(1);
  expect(await value.evaluate(node => node.parentElement!.scrollWidth <= node.parentElement!.clientWidth)).toBe(true);
  await expect(nav).not.toBeVisible();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await expect(flow).toHaveCSS('font-size','13px');
  await expect(feed).toHaveCSS('margin-left','16px');
  await checkMath();
  await expect(report).toHaveAttribute('data-chat-artifact',reportPath);
  await expect(chat).toHaveCSS('background-color', 'rgb(251, 250, 247)');
  await page.screenshot({path:testInfo.outputPath('reading-mobile.png')});
  await value.evaluate(node => node.scrollIntoView({block:'center', inline:'end'}));
  await revisionTable.evaluate(node => { node.scrollLeft = node.scrollWidth; });
  await expect(value).toBeInViewport({ratio: 1});
  await value.evaluate(node => window.getSelection()!.selectAllChildren(node));
  await page.keyboard.press('ControlOrMeta+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(revision);
  await page.evaluate(() => window.getSelection()!.removeAllRanges());
  await expect(revisionTable.locator('th').first()).toHaveCSS('font-weight','600');
  await revisionTable.screenshot({path:testInfo.outputPath('markdown-code-mobile.png')});
  await page.setViewportSize({width:1280,height:860});await expect(feed).toBeVisible();await checkLayout();
  await nav.getByRole('button',{name:/跳转到第 1 段对话/}).click();await chat.locator('.session-chat-message.assistant').first().getByRole('link',{name:'本地说明'}).click();
  await expect(page.getByRole('heading',{name:'本地文件已打开'})).toBeVisible();
  await page.getByRole('button',{name:'关闭文件预览 · README.md'}).click();
  await expect(page.getByRole('dialog',{name:'文件预览 · README.md'})).toBeHidden();
  // A fresh file revision must invalidate the warm page. An early result
  // opens its own bounded window without rewinding the active transcript.
  appendFileSync(log,Array.from({length:120},(_,n)=>entry('event_msg',{type:'user_message',message:'新增历史消息 '+n})).join(''));
  await page.keyboard.press('Control+k');
  await input.fill('from:me "问题 2"');
  const old=global.getByRole('button',{name:/问题 2：分析第/});
  await expect(old).toBeVisible();
  const reads:string[]=[];
  const targetPath='/api/sessions/'+encodeURIComponent(session.id)+'/conversation';
  page.on('request',request=>{
    const url=new URL(request.url());
    if(url.pathname===targetPath || url.pathname.startsWith(targetPath+'/')) reads.push(url.pathname+url.search);
  });
  await old.click();
  const windowDialog=page.getByRole('dialog',{name:'原消息与上下文'});
  await expect(windowDialog.getByText('问题 2',{exact:true})).toBeInViewport();
  await expect(windowDialog).toContainText('问题 3');
  await page.screenshot({path:testInfo.outputPath('history-window.png')});
  expect(reads.filter(url=>url.includes('/conversation/search'))).toHaveLength(1);
  expect(reads.some(url=>url.includes('before='))).toBe(false);
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue('from:me "问题 2"');
  await input.fill('from:me "新增历史消息 118"');
  await expect(global.getByRole('button',{name:'新增历史消息 118'})).toBeVisible();
  await page.keyboard.press('Escape');
  } finally {
    await page.request.delete(`/api/sessions/${session.id}`);
    await page.request.delete(`/api/projects/${project.id}`);
  }
});

test('conversation tables keep compact thumbnails and open the full image', async ({page}) => {
  const root = join(process.cwd(), 'dashboard/.test-data');
  mkdirSync(root, {recursive:true});
  const dir = mkdtempSync(join(root, 'table-thumbnails-'));
  const fixture = join(dir, 'table.tsx');
  const content = [
    '| 图片 | 简介 | 时长 | 链接 |', '| --- | --- | --- | --- |',
    '| ![横图](https://image.invalid/900x600) | 山间日出 | 5 分 | [打开](https://example.invalid) |',
    '| ![竖图](https://image.invalid/600x900) | 林间小径 | 3 分 | 详情 |',
    '| ![小图](https://image.invalid/60x40) | 湖面 | 2 分 | 详情 |',
    '| ![宽图](https://image.invalid/1600x600) | 全景 | 8 分 | 详情 |',
    '', '![正文](https://image.invalid/960x640)',
  ].join('\n');
  try {
    writeFileSync(fixture, `import React from 'react';import {createRoot} from 'react-dom/client';
      import {ConversationMarkdown} from '../../src/components/ConversationMarkdown';
      import '../../src/index.css';import '../../src/components/SessionConversation.css';
      createRoot(document.getElementById('root')).render(<ConversationMarkdown content={${JSON.stringify(content)}}
        messageId="table" projectId={null} onNavigate={()=>{}}/>);`);
    await page.route('https://image.invalid/**',route=>{
      const [width,height] = new URL(route.request().url()).pathname.slice(1).split('x');
      return route.fulfill({contentType:'image/svg+xml',body:`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="teal"/></svg>`});
    });
    await page.route('**/table-thumbnails',route=>route.fulfill({contentType:'text/html',body:`<!doctype html>
      <script type="module">import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>
      <div id="root" class="session-chat"></div><script type="module" src="/@fs${fixture}"></script>`}));
    await page.setViewportSize({width:1630,height:920});
    await page.goto('/table-thumbnails');
    const images=page.getByRole('img');
    await expect(images).toHaveCount(5);
    await images.evaluateAll(nodes=>Promise.all(nodes.map(img=>(img as HTMLImageElement).decode())));
    const sizes=()=>images.evaluateAll(nodes=>nodes.map(img=>[img.clientWidth,img.clientHeight]));
    const desktop = await sizes();
    expect(desktop.slice(0,4)).toEqual([[144,96],[64,96],[60,40],[144,54]]);
    expect(desktop[4][0]).toBeGreaterThan(144);
    const trigger=page.getByRole('button',{name:'预览图片 横图'});
    expect((await page.getByRole('row').filter({has:trigger}).boundingBox())!.height).toBeLessThanOrEqual(125);
    await trigger.click();
    const dialog=page.getByRole('dialog',{name:/横图/});
    await expect(dialog.getByText('900 × 600')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await page.setViewportSize({width:390,height:844});
    expect((await sizes()).every(([width,height])=>width<=104 && height<=104)).toBe(true);
    await expect(page.getByRole('link',{name:'打开'})).toBeVisible();
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});

test('linked thumbnails sit eight pixels apart on wide screens and wrap by their painted size', async ({page}) => {
  const styles = ['ConversationImagePreview', 'SessionConversation'].map(name =>
    readFileSync(join(process.cwd(), 'dashboard/src/components', name + '.css'), 'utf8')).join('\n');
  // Exercise intrinsic sizing with the dimensions of a font sample, desktop capture and portrait.
  const images = [[974,307],[1536,1140],[1080,1920]].map(([width,height]) => {
    const src = encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#444"/></svg>`);
    return `<button class="conversation-inline-image"><img src="data:image/svg+xml,${src}"></button>`;
  });
  await page.setContent(`<style>button{padding:0;border:none}img{display:block}${styles}</style>
    <div class="conversation-markdown"><div class="conversation-linked-images">${images.join('')}</div></div>`);
  await page.evaluate(() => Promise.all([...document.images].map(img=>img.decode())));
  for (const width of [1660, 1380, 390, 280]) {
    await page.setViewportSize({width, height:800});
    const bounds=await page.locator('img').evaluateAll(items=>items.map(img=>img.getBoundingClientRect().toJSON()));
    for (let i=1; i<bounds.length; i++) {
      if (bounds[i].top === bounds[i-1].top) expect(bounds[i].left-bounds[i-1].right).toBeCloseTo(8,0);
      else expect(bounds[i].left).toBe(bounds[0].left);
    }
    expect(bounds[1].top).toBe(bounds[0].top);
    if(width===280) expect(bounds[2].top).toBeGreaterThan(bounds[1].top);
    expect(bounds.every(item=>item.right<=width)).toBe(true);
  }
});


test.describe('phone reading rail',()=>{
  test.use({hasTouch:true,isMobile:true,viewport:{width:390,height:844}});
  test('previews sent messages only and jumps to the selected user message on release',async({page:mobile})=>{
    const auth=await (await mobile.request.get('/api/auth/status')).json();
    expect((await mobile.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{
      data:{username:'e2e-admin',password:'test-password'},
    })).ok()).toBeTruthy();
    const path=join(process.cwd(),'.test-data/e2e/phone-rail');
    mkdirSync(path,{recursive:true});
    const {project}=await (await mobile.request.post('/api/projects',{data:{name:'阅读刻度',path}})).json();
    const {session}=await (await seedConversation(mobile,project.id)).json();
    await mobile.request.put('/api/user-state/app',{data:{value:{
      projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`,
    }}});
    await mobile.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{
      terminalInstances:[{id:session.id,label:'长文'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[],
    }}});
    const section=(title:string,rows:number)=>`## ${title}\n\n`+Array.from({length:rows},(_,i)=>`第 ${i} 行`).join('\n\n');
    const messages=['先看背景','怎么实现？','总结一下'].flatMap((text,i)=>[
      {id:`question-${i}`,role:'user',text,timestamp:null},
      {id:`reply-${i}`,role:'assistant',text:section(['长文定位','实现方法','结论'][i],[12,80,32][i]),timestamp:null},
    ]);
    const native='019ff001-9999-7999-8999-999999999998';
    const Database=createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
    const db=new Database(join(process.cwd(),'.test-data/e2e/agentmanager.db'),{fileMustExist:true});
    try {db.prepare('UPDATE sessions SET codex_session_id=? WHERE id=?').run(native,session.id);} finally {db.close();}
    let connections=0;
    await mobile.routeWebSocket('**/conversation/stream*',socket=>{
      connections++;
      socket.send(JSON.stringify({type:'snapshot',messages,busy:false,stage:'idle'}));
    });
    await mobile.route(`**/api/sessions/${session.id}/conversation?*`,async route=>{
      const response=await route.fetch();
      await route.fulfill({response,json:{...await response.json(),native_id:native,messages,has_more:false}});
    });
    await mobile.goto('/');
    await mobile.getByRole('navigation',{name:'手机主导航'}).getByRole('button',{name:'Agent',exact:true}).tap();
    await mobile.getByRole('list',{name:'我的项目'}).getByRole('button',{name:project.name,exact:true}).tap({timeout:12000});
    await mobile.getByRole('list',{name:project.name+'的 agent'}).getByRole('button').first().tap({timeout:12000});
    const area = mobile.locator('.session-chat-scroll:visible');
    await expect(area.getByRole('heading',{name:'长文定位'})).toBeVisible();
    await mobile.evaluate(()=>document.fonts.ready);
    const rail = mobile.getByRole('slider',{name:'按我的消息跳转'});
    await expect(rail).toBeVisible();
    await expect(rail).toHaveAttribute('aria-valuemax','3');
    const track = (await rail.boundingBox())!;
    const nav = (await mobile.getByRole('navigation',{name:'对话目录'}).boundingBox())!;
    const reading = (await area.boundingBox())!;
    expect(nav.y + nav.height / 2).toBeCloseTo(reading.y + reading.height / 2, 0);
    expect(track.x + track.width).toBeGreaterThanOrEqual(380);
    expect(track.height).toBeGreaterThan(140);
    const position = () => area.evaluate(el=>el.scrollTop);
    const offset = (name:string) => area.locator('.session-chat-message.user').filter({hasText:name}).evaluate(el=>
      el.getBoundingClientRect().top-el.closest('.session-chat-scroll')!.getBoundingClientRect().top);
    const before = await position();
    expect(before).toBeGreaterThan(0);
    const point = (ratio:number) => [track.x+track.width/2,track.y+track.height*ratio];
    const preview = rail.locator('[data-selected=true]');
    const scrub = touchScreen(mobile);
    try {
      await scrub.start(point(.85));
      await expect(preview).toHaveText('总结一下');
      await scrub.move(point(.15));
      await expect(preview).toHaveText('先看背景');
      expect(await position()).toBe(before);
      await scrub.cancel();
      await expect(preview).toBeHidden();
      expect(await position()).toBe(before);
      await scrub.start(point(.15));
      await scrub.move(point(.5));
      await expect(preview).toHaveText('怎么实现？');
      expect(await position()).toBe(before);
      await scrub.end();
    } finally {await scrub.detach();}
    await expect(preview).toBeHidden();
    await expect.poll(()=>offset('怎么实现？')).toBeCloseTo(20,0);
    await expect(mobile.getByRole('dialog',{name:'我的消息'})).toBeHidden();
    await expect(mobile.locator('.session-chat-live-label[data-state=connected]')).toBeAttached();
    const previous=connections;
    await mobile.evaluate(()=>window.dispatchEvent(new Event('online')));
    await expect.poll(()=>connections).toBeGreaterThan(previous);
    await expect(mobile.locator('.session-chat-live-label[data-state=connected]')).toBeAttached();
    await expect.poll(()=>offset('怎么实现？')).toBeCloseTo(20,0);
    await expect(rail).toHaveAttribute('aria-valuemax','3');
    await mobile.touchscreen.tap(track.x+track.width/2,track.y+track.height*.85);
    await expect.poll(()=>offset('总结一下')).toBeCloseTo(20,0);
    await mobile.getByRole('button',{name:'我的消息',exact:true}).tap();
    const directory=mobile.getByRole('dialog',{name:'我的消息'});
    await expect(directory.locator('.reading-info strong')).toHaveText(['总结一下','怎么实现？','先看背景']);
    await expect(directory).not.toContainText(/长文定位|实现方法|结论/);
    await directory.getByRole('searchbox').fill('背景');
    await expect(directory.locator('.reading-info strong')).toHaveText(['先看背景']);
    await directory.getByRole('button',{name:'先看背景',exact:true}).tap();
    await expect(directory).toBeHidden();
    await expect(area.locator('[data-chat-message-id="question-0"]')).toBeInViewport();
  });
});
