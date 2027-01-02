import {seedConversation} from './session-fixture';
import {ActivityCommands,activityArgumentsPreview,readActivityCommand} from '../server/src/services/conversation-activity';
import {expect,test} from '@playwright/test';
import {mkdirSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';

test('live progress owns tool updates and result previews while public history stays unchanged',async({page},testInfo)=>{
  const status=await(await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const root=join(process.cwd(),'.test-data/e2e'),projectPath=join(root,'activity-project');mkdirSync(projectPath,{recursive:true});
  const {project}=await(await page.request.post('/api/projects',{data:{name:'执行状态与耗时',path:projectPath}})).json();
  const {session}=await(await seedConversation(page, project.id)).json();
  const native='019ff001-1313-7131-8131-131313131313',dir=join(root,'home/.codex/sessions');mkdirSync(dir,{recursive:true});
  const now=Date.now(),stamp=(offset:number)=>new Date(now+offset).toISOString();
  const line=(payload:unknown,offset:number)=>JSON.stringify({type:'event_msg',payload,timestamp:stamp(offset)})+'\n';
  writeFileSync(join(dir,`rollout-activity-${native}.jsonl`),line({type:'user_message',message:'检查项目部署'},-180000)
    +line({type:'agent_message',message:'开始检查项目配置。'},-170000)
    +line({type:'agent_message',message:'配置检查完成，正在部署。'},-64000));
  const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3'),db=new Database(join(root,'agentmanager.db'));
  try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
  let push:((value:unknown)=>void)|undefined;
  const activity=(id:string,label:string)=>({id,label,status:'running',started_at:stamp(-5000),completed_at:null,duration_ms:null,turn_id:'turn',after_message_id:'tool-only-message'});
  const runningBuild={...activity('one','运行命令 · npm run build'),started_at:stamp(-100000)};
  const frame=(activities:unknown[],busy=true)=>({type:'snapshot',messages:[],activities,busy,stage:busy?'tools':'idle',turn_id:'turn',started_at:stamp(-180000)});
  const longCommand=[
    "python3 - <<'PY'",'from pathlib import Path','import json','',
    'root = Path("src")','files = sorted(root.rglob("*.ts"))','checks = []',
    ...Array.from({length:64},(_,n)=>'checks.append(("module-'+(n+1)+'", root / "feature-'+(n+1)+'.ts"))'),
    'for name, path in checks:','    if path.exists():','        print(name, path.stat().st_size)',
    'print(json.dumps({"files": len(files)}))','PY','npm run build'
  ].join('\n');
  const preview=new ActivityCommands().preview(longCommand,'/project/dashboard');
  let reads=0;
  await page.routeWebSocket('**/conversation/stream*',socket=>{
    push=value=>socket.send(JSON.stringify(value));
    socket.onMessage(data=>{
      const request=JSON.parse(String(data));
      if(request.type!=='tool_command')return;
      expect(request.ref).toBe(preview.ref);
      reads++;
      socket.send(JSON.stringify({type:'tool_command_result',request_id:request.request_id,
        ...(reads===1?{error:'unavailable'}:{command:readActivityCommand(preview)})}));
    });
  });
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'部署状态'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
  await page.goto('/');const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  const connection=chat.locator('.session-chat-live-label');
  const dotColor=()=>connection.evaluate(element=>getComputedStyle(element,'::before').backgroundColor);
  await expect(connection).toHaveText('Connecting live stream…');await expect.poll(dotColor).toBe('rgb(234, 179, 8)');
  push?.(frame([runningBuild]));
  await expect(connection).toHaveText('Event stream connected');await expect.poll(dotColor).toBe('rgb(34, 168, 121)');
  push?.({type:'unavailable',retrying:false,reason:'Fixture disconnected'});
  await expect(connection).toHaveText('Live stream unavailable');await expect.poll(dotColor).toBe('rgb(239, 68, 68)');
  push?.({type:'unavailable',retrying:true,reason:'Fixture retrying'});
  await expect(connection).toHaveText('Reconnecting live stream…');await expect.poll(dotColor).toBe('rgb(234, 179, 8)');
  push?.(frame([runningBuild]));
  await expect(connection).toHaveText('Event stream connected');await expect.poll(dotColor).toBe('rgb(34, 168, 121)');
  const footer=chat.getByTestId('conversation-activity-line');
  await expect(footer).toBeHidden();await expect(connection).toBeVisible();
  const composer=chat.locator('.session-chat-composer');
  const timing=composer.getByRole('group',{name:'实时进展计时'});
  const editor=composer.getByRole('textbox');
  const assertTimingLayout=async()=>{
    await expect(timing).toBeVisible();
    const timingBox=(await timing.locator('time').first().boundingBox())!;
    const editorBox=(await editor.boundingBox())!;
    const editorPadding=await editor.evaluate(node=>parseFloat(getComputedStyle(node).paddingLeft));
    expect(Math.abs(timingBox.x-editorBox.x-editorPadding)).toBeLessThan(2);
    expect(timingBox.y+timingBox.height).toBeLessThan(editorBox.y);
    const row=(await timing.boundingBox())!;
    expect(row.x+row.width).toBeLessThanOrEqual((await connection.boundingBox())!.x);
  };
  // A cold browser can spend over 20 seconds loading the project after the fixture is stamped.
  const expectElapsed=async (node:typeof timing, pattern:RegExp, started:number)=>{
    await expect.poll(async()=>{
      const match=(await node.textContent())?.match(pattern);
      return match ? Math.abs(+match[1]*60 + +match[2] - (Date.now()-started)/1000) : Infinity;
    }).toBeLessThan(4);
  };
  await expectElapsed(timing,/Step (\d+)m (\d+)s.*calling: \d+s/,Date.parse(runningBuild.started_at));
  const heading=chat.locator('.session-chat-progress-toggle');
  const progress=chat.locator('.session-chat-progress');
  const checkColumns=async()=>{
    const rows=await progress.evaluate(root=>Array.from(root.querySelectorAll('summary.session-chat-progress-toggle, .session-chat-progress-entry .session-chat-message-meta'),row=>{
      const stamp=row.querySelector('.session-chat-timestamp, time[datetime]')!;
      const duration=row.querySelector('.session-chat-progress-time, .session-chat-message-duration')!;
      const usage=row.querySelector('.session-chat-message-statistics')!;
      const text=document.createRange();text.selectNodeContents(duration);
      return {time:stamp.getBoundingClientRect().x,start:duration.getBoundingClientRect().x,gap:usage.getBoundingClientRect().left-text.getBoundingClientRect().right};
    }));
    expect(rows.length).toBeGreaterThan(2);
    for(const row of rows){
      expect(row.time).toBeCloseTo(rows[0].time,0);
      expect(row.start).toBeCloseTo(rows[0].start,0);
      expect(row.gap).toBeGreaterThanOrEqual(10);
      expect(row.gap).toBeLessThan(17);
    }
  };
  await checkColumns();
  await expectElapsed(heading.locator('.session-chat-progress-time'),/(\d+)m (\d+)s/,now-180000);
  const usage=(await heading.locator('.session-chat-message-statistics').boundingBox())!;
  const steps=(await heading.locator('.session-chat-progress-count').boundingBox())!;
  const spinner=(await heading.getByRole('img',{name:'In progress'}).boundingBox())!;
  expect(steps.x-usage.x-usage.width).toBeCloseTo(5, 0);
  const columnGaps = await progress.locator('.session-chat-reply-info, .session-chat-progress-entry .session-chat-message-meta')
    .evaluateAll(rows => rows.map(row => getComputedStyle(row).columnGap));
  expect([...new Set(columnGaps)]).toEqual(['5px']);
  expect(spinner.x).toBeGreaterThan(steps.x+steps.width);
  await progress.screenshot({path:testInfo.outputPath('running-columns.png')});
  await expect(timing.locator('time')).toHaveCount(2);
  for(const time of await timing.locator('time').all()){
    await expect(time).toHaveCSS('color',await timing.evaluate(node=>getComputedStyle(node).color));
  }
  await assertTimingLayout();
  const editorY=(await editor.boundingBox())!.y;
  await composer.screenshot({path:testInfo.outputPath('live-timing-desktop.png')});
  await page.setViewportSize({width:390,height:844});
  await assertTimingLayout();
  expect(await progress.evaluate(node=>node.scrollWidth-node.clientWidth)).toBe(0);
  const countBox=(await heading.locator('.session-chat-progress-count').boundingBox())!;
  const iconBox=(await heading.getByRole('img',{name:'In progress'}).boundingBox())!;
  expect(countBox.y).toBeCloseTo(iconBox.y,0);
  await progress.screenshot({path:testInfo.outputPath('running-columns-narrow.png')});
  await editor.fill('检查进展时仍可输入');await expect(editor).toHaveText('检查进展时仍可输入');await editor.clear();await editor.blur();
  await composer.screenshot({path:testInfo.outputPath('live-timing-mobile.png')});
  await page.setViewportSize({width:1280,height:720});
  const ticker=chat.locator('.session-chat-progress-pending');
  await expect(ticker.locator('.session-chat-progress-marker svg')).toHaveCSS('color', 'rgb(166, 56, 29)');
  await expect(progress.locator('.session-chat-progress-entry[data-active=false] .session-chat-progress-marker svg').first())
    .toHaveCSS('color', 'rgb(22, 163, 74)');
  await progress.screenshot({path:testInfo.outputPath('progress-colors.png')});
  await expect(ticker).toContainText('Run command · npm run build');await expect(chat.locator('.session-chat-progress-toggle')).not.toContainText(/npm run build|calling:/);
  await expect(chat.locator('.session-chat-progress-entry').getByText('1m 46s',{exact:true})).toBeVisible();
  await expect(timing).not.toContainText('npm run build');
  const long='调用工具 · tools / exec_command · '+Array.from({length:18},()=> '本轮实时工具活动').join(' ');
  push?.(frame([activity('one','运行命令 · npm run build'),activity('two',long)]));
  await expect(ticker.locator('.session-chat-live-tool .conversation-card-title')).toContainText('exec_command');
  await expect(ticker.locator('.session-chat-live-tool')).toHaveCount(1);
  await expect(ticker.locator('.session-chat-live-tool')).not.toContainText('npm run build');
  await expect(timing).not.toContainText('本轮实时工具活动');
  const tool={...activity('two',long),tool_name:'exec_command',arguments_preview:'{"command":"npm run build"}'};
  push?.(frame([tool]));
  const trigger=ticker.getByRole('button',{name:/exec_command/});
  await expect(trigger.locator('.conversation-card-title')).toHaveCSS('font-weight','400');
  await expect(trigger).toHaveAttribute('aria-expanded','false');
  await trigger.click();
  const details=page.getByRole('dialog',{name:'工具调用详情'});
  const header=details.locator('header');
  const title=header.getByRole('heading',{name:'工具调用详情'});
  const name=header.getByText('exec_command',{exact:true});
  const running=header.getByText('运行中',{exact:true});
  await expect(name).toBeVisible();
  await expect(running).toBeVisible();
  await expect(details.getByRole('region',{name:'传入参数'})).toContainText('npm run build');
  await expect(details.getByRole('region',{name:'输出结果'})).toContainText('等待工具输出…');
  push?.(frame([{...tool,status:'completed',completed_at:stamp(0),result_preview:'Build succeeded'}]));
  await expect(details.getByRole('region',{name:'输出结果'})).toContainText('Build succeeded');
  for (const width of [1280,390]) {
    await page.setViewportSize({width,height:844});
    const box=(await details.boundingBox())!;
    expect(Math.abs(box.x+box.width/2-width/2)).toBeLessThan(2);
    expect(Math.abs(box.y+box.height/2-844/2)).toBeLessThan(2);
    expect(box.x).toBeGreaterThan(0);
    const titleBox=(await title.boundingBox())!;
    const nameBox=(await name.boundingBox())!;
    const statusBox=(await header.getByText('完成',{exact:true}).boundingBox())!;
    const centerY=(rect:{y:number;height:number})=>rect.y+rect.height/2;
    expect(Math.abs(centerY(titleBox)-centerY(nameBox))).toBeLessThan(2);
    expect(Math.abs(centerY(titleBox)-centerY(statusBox))).toBeLessThan(2);
  }
  await page.setViewportSize({width:1280,height:720});
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toContainText('完成',{timeout:1000});
  await expect(timing).toContainText('waiting:');
  expect(Math.abs((await editor.boundingBox())!.y-editorY)).toBeLessThan(2);
  await expect(ticker.locator('.session-chat-metadata-row>span>time')).toHaveCount(1);

  const file_path='/tmp/pelican-bike.html';
  const content=['<!doctype html>','<html lang="zh-CN">','<head>','  <meta charset="utf-8">',
    '  <title>鹈鹕骑自行车</title>','  <style>','    body { margin: 0; background: #dff3ff; }',
    '    main { display: grid; place-items: center; }','  </style>','</head>','<body>',
    '  <main>','    <h1>鹈鹕骑自行车</h1>','    <svg viewBox="0 0 900 600" role="img" aria-label="骑行的鹈鹕">',
    '      <rect width="900" height="600" fill="#dff3ff" />','      <!-- '+ 'x'.repeat(2200)+' -->'].join('\n');
  const write={...activity('write','写入文件 · '+file_path),tool_name:'Write',input_preview:file_path,
    status:'completed',completed_at:stamp(0),arguments_preview:activityArgumentsPreview({content,file_path}),
    result_preview:'File created successfully at: '+file_path};
  push?.(frame([write]));
  await ticker.getByRole('button',{name:/pelican-bike/}).click();
  const args=details.getByRole('region',{name:'传入参数'});
  await expect(args).toContainText(file_path);
  await expect(args).toContainText('预览已截断');
  expect(await args.locator('code').textContent()).toBe(write.arguments_preview);
  await expect(args.getByRole('button',{name:'原文'})).toHaveCount(0);
  for (const width of [960,390]) {
    await page.setViewportSize({width,height:760});
    expect(await details.evaluate(node=>[node,...node.querySelectorAll('pre,section')].every(el=>el.scrollWidth<=el.clientWidth+1))).toBe(true);
    await expect(details.getByText(write.result_preview)).toBeInViewport();
    await details.screenshot({path:testInfo.outputPath('tool-write-'+width+'.png')});
  }
  await page.context().grantPermissions(['clipboard-read','clipboard-write']);
  await args.getByRole('button',{name:'复制参数预览'}).click();
  const copied=await page.evaluate(()=>navigator.clipboard.readText());
  expect(copied).toBe(await args.locator('code').textContent());
  expect(copied).toBe(write.arguments_preview);
  const foldArgs=args.getByRole('button',{name:/^传入参数/});
  await foldArgs.click();
  expect((await args.boundingBox())!.height).toBeLessThan(50);
  await foldArgs.click();
  expect(await args.locator('pre').textContent()).toBe(write.arguments_preview);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1280,height:720});
  const cwd='/Users/demo/sources/agentManager-worktrees/provider-probe-min-tokens';
  const command=["/bin/zsh -lc \"python3 - <<'PY'",'import json','from pathlib import Path',
    "for p in ['server/tsconfig.json', 'server/tsconfig.test.json']:",'    path = Path(p)',
    "    print('FILE', p, path.exists())",'    if path.exists():','        print(path.read_text()[:1500])',
    'PY','rg \\"noUnused\\" server/tsconfig*.json | head"'].join('\n');
  const config={compilerOptions:{target:'ES2022',module:'ESNext',moduleResolution:'Bundler',outDir:'dist',rootDir:'src',
    strict:true,esModuleInterop:true,skipLibCheck:true,forceConsistentCasingInFileNames:true,sourceMap:true},
    include:['src'],exclude:['dist','node_modules']};
  const result=['tsconfig','tsconfig.test'].map(file=>'FILE server/'+file+'.json True\n'+JSON.stringify(config,null,2)).join('\n');
  push?.(frame([{...activity('config','检查编译配置'),tool_name:'exec_command',status:'completed',completed_at:stamp(0),
    arguments_preview:JSON.stringify({command,cwd}),result_preview:result}]));
  await ticker.getByRole('button',{name:/检查编译配置/}).click();
  const output=details.getByRole('region',{name:'输出结果'});
  await expect(args.getByText('import',{exact:true}).first()).toBeVisible();
  await expect(output.getByText('"strict"',{exact:true}).first()).toBeVisible();
  for (const width of [1440,1060,960,390]) {
    await page.setViewportSize({width,height:820});
    const box=(await details.boundingBox())!;
    if (width>=960) expect(box.width).toBeCloseTo(Math.min(width*0.96,1200),0);
    expect(box.x).toBeGreaterThan(0);
    expect(box.x+box.width).toBeLessThan(width);
    const left=(await args.boundingBox())!;
    const right=(await output.boundingBox())!;
    if (width>=1060) {
      expect(left.x+left.width).toBeLessThan(right.x);
      expect(left.y).toBeCloseTo(right.y,0);
      expect(left.width).toBeCloseTo(right.width,0);
    } else {
      expect(left.y+left.height).toBeLessThan(right.y);
    }
    await expect(output.getByText('"target"',{exact:true}).first()).toBeInViewport();
    expect(await details.evaluate(node=>[node,...node.querySelectorAll('pre,section')].every(el=>el.scrollWidth<=el.clientWidth+1))).toBe(true);
    if(width===960) await expect(args.getByText('head',{exact:true})).toBeInViewport();
    await details.screenshot({path:testInfo.outputPath('tool-command-'+width+'.png')});
  }
  await page.mouse.move(0,0);
  await args.getByRole('button',{name:'复制命令'}).click();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(command);
  await output.getByRole('button',{name:'复制输出结果'}).click();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(result);
  await page.setViewportSize({width:1280,height:820});
  await expect(output.getByRole('button',{name:'复制输出结果'})).toBeVisible();
  const sideWidth=(await output.boundingBox())!.width;
  await args.getByRole('button',{name:/命令.*Shell/}).click();
  expect((await output.boundingBox())!.width).toBeGreaterThan(sideWidth*1.8);
  await args.getByRole('button',{name:/命令.*Shell/}).click();
  await output.locator('.tool-payload').evaluate(el=>el.scrollTop=100);
  expect(await output.locator('.tool-payload').evaluate(el=>el.scrollTop)).toBeGreaterThan(0);
  expect(await args.locator('.tool-payload').evaluate(el=>el.scrollTop)).toBe(0);
  await output.locator('.tool-payload').evaluate(el=>el.scrollTop=0);
  await page.evaluate(()=>document.documentElement.dataset.theme='midnight');
  await details.screenshot({path:testInfo.outputPath('tool-command-dark.png')});
  await page.evaluate(()=>document.documentElement.dataset.theme='light');
  await page.keyboard.press('f');
  await expect(details.getByRole('button',{name:'还原预览窗口'})).toBeVisible();
  await args.getByRole('button',{name:/命令.*10 行/}).click();
  await expect(output.locator('code')).toHaveText(result);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1280,height:720});
  const longTool={...activity('cmd-long','运行命令 · 检查源码'),tool_name:'exec_command',
    input_preview:preview.head+'…',command_preview:preview,arguments_preview:activityArgumentsPreview({command:longCommand})};
  push?.(frame([longTool]));
  await ticker.getByRole('button',{name:/python3/}).click();
  await expect(args).toContainText('中间部分已省略');
  await expect(args).not.toContainText('调用摘要');
  await expect(args).not.toContainText('feature-32');
  await expect(args.getByRole('button',{name:'复制命令'})).toHaveCount(0);
  await expect(args.locator('code')).toHaveText([preview.head,preview.tail!]);
  push?.(frame([{...longTool,status:'completed',completed_at:stamp(0),result_preview:result}]));
  await expect(output.locator('code')).toHaveText(result);
  for(const width of [1440,390,320]){
    await page.setViewportSize({width,height:820});
    await expect(args.getByRole('button',{name:'加载完整命令'})).toBeInViewport();
    expect((await args.locator('.tool-section-heading').boundingBox())!.height).toBeLessThan(50);
    await expect(args.getByText('中间部分已省略')).toBeInViewport();
    expect(await details.evaluate(node=>[node,...node.querySelectorAll('pre,section')].every(el=>el.scrollWidth<=el.clientWidth+1))).toBe(true);
    await details.screenshot({path:testInfo.outputPath('command-preview-'+width+'.png')});
  }
  expect(reads).toBe(0);
  await args.getByRole('button',{name:'加载完整命令'}).click();
  await expect(args.getByRole('alert')).toContainText('不可用');
  await args.getByRole('button',{name:'重新加载'}).click();
  await expect(args.locator('code')).toHaveCount(1);await expect(args.locator('code')).toHaveText(longCommand);
  await args.getByRole('button',{name:'复制命令'}).click();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(longCommand);
  await page.setViewportSize({width:1280,height:720});
  await page.evaluate(()=>document.documentElement.dataset.theme='midnight');
  await details.screenshot({path:testInfo.outputPath('command-full-dark.png')});
  await page.evaluate(()=>document.documentElement.dataset.theme='light');
  await page.keyboard.press('Escape');
  const commandChain=`git -c safe.directory=$PWD log -1 --oneline feature/usage -- dashboard/src/components/UsageDetail.tsx; git diff --stat main..feature/usage | tail -7; echo '{"action":"read","select":["state","messages.text"]}' | python3 -c 'import sys; print(sys.stdin.read())'`;
  const inputText=JSON.stringify({command:commandChain,description:'检查命令结果',timeout_s:10});
  const mixed='…orm","private-project"],"dream_command":{}\n{"status":"failed","items":[1,2]}\nbash: command not found';
  push?.(frame([{...activity('shell-options','检查命令结果'),tool_name:'bash',arguments_preview:inputText,
    status:'failed',completed_at:stamp(0),result_preview:mixed}]));
  await ticker.getByRole('button',{name:/检查命令结果/}).click();
  expect(await args.locator('code').textContent()).toBe(JSON.stringify(JSON.parse(inputText),null,2));
  await expect(args.locator('.tok-definition')).toHaveText(['git','git','tail','echo','python3']);
  const shellSteps=args.locator('.tok-definition').filter({hasText:/^(git|echo)$/});
  const positions=()=>shellSteps.evaluateAll(nodes=>nodes.map(node=>node.getBoundingClientRect().top));
  await args.getByRole('button',{name:'自动换行'}).click();
  expect(new Set(await positions()).size).toBe(1);
  await args.getByRole('button',{name:'自动换行'}).click();
  await expect(output).toContainText('预览已截断');
  await expect(output.locator('code')).toContainText('bash: command not found');
  await args.getByRole('button',{name:'复制传入参数'}).click();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(inputText);
  for(const width of [1280,390]) {
    await page.setViewportSize({width,height:820});
    expect(await details.evaluate(node=>[node,...node.querySelectorAll('pre,section')].every(el=>el.scrollWidth<=el.clientWidth+1))).toBe(true);
    expect(new Set(await positions()).size).toBe(3);
    await details.screenshot({path:testInfo.outputPath('tool-shell-'+width+'.png')});
  }
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1280,height:720});
  const files=[{name:'index.html',size:1024,modified:'2026-12-14'},{name:'style.css',size:512,modified:'2026-12-13'},
    {name:'main.js',size:2048,modified:'2026-12-12'}];
  push?.(frame([{...activity('list','列出文件'),tool_name:'list_files',arguments_preview:'{"path":"/project/public"}',
    status:'completed',completed_at:stamp(0),result_preview:JSON.stringify({files})}]));
  await ticker.getByRole('button',{name:/列出文件/}).click();
  await expect(details.getByRole('table')).toHaveCount(0);
  expect(await output.locator('code').textContent()).toBe(JSON.stringify({files},null,2));
  await output.getByRole('button',{name:'复制输出结果'}).click();
  expect(await page.evaluate(()=>navigator.clipboard.readText())).toBe(JSON.stringify({files}));
  await details.screenshot({path:testInfo.outputPath('tool-json.png')});
  await page.setViewportSize({width:390,height:844});
  expect(await details.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1280,height:720});
  const publicPage=await(await page.request.get(`/api/sessions/${session.id}/conversation`)).json();
  expect(JSON.stringify(publicPage.messages)).not.toContain('本轮实时工具活动');
  await page.screenshot({path:testInfo.outputPath('activity-timing-desktop.png')});
  await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await expect(connection).toBeVisible();await expect.poll(dotColor).toBe('rgb(34, 168, 121)');
  await expect(timing).not.toContainText('npm run build');await page.screenshot({path:testInfo.outputPath('activity-timing-mobile.png')});
  const completed=new Date().toISOString(),compaction={id:'automatic-compact',status:'completed',started_at:stamp(-10000),completed_at:completed,duration_ms:10000};
  push?.({...frame([]),compaction});await expect(chat.getByText('Context compaction complete',{exact:true})).toBeVisible();
  push?.({...frame([{...activity('new-work','运行命令 · 最新步骤'),started_at:new Date(Date.parse(completed)+1).toISOString()}]),compaction});
  await expect(ticker).toContainText('最新步骤',{timeout:1000});await expect(chat.getByText('Context compaction complete',{exact:true})).toHaveCount(0);
  push?.({...frame([]),compaction});await expect(chat.getByText('Context compaction complete',{exact:true})).toHaveCount(0);
  const second={...compaction,id:'second-compact',completed_at:new Date().toISOString()};
  push?.({...frame([]),compaction:second});await expect(chat.getByText('Context compaction complete',{exact:true})).toBeVisible();
  await expect(chat.getByText('Context compaction complete',{exact:true})).toHaveCount(0,{timeout:4000});
  push?.({...frame([]),compaction:{...second,completed_at:new Date().toISOString()}});await expect(chat.getByText('Context compaction complete',{exact:true})).toHaveCount(0);
  push?.(frame([],false));await expect(footer).toContainText('Ready for your next message');await expect(ticker).toHaveCount(0);await expect(timing).toHaveCount(0);
  push?.({...frame([],false),messages:[{id:'after-tools',role:'assistant',phase:'commentary',turn_id:'turn',text:'Verification finished',timestamp:new Date().toISOString(),streaming:false}]});
  await expect(ticker).toHaveCount(0);await chat.locator('.session-chat-progress-disclosure:not([open])>summary').click();await expect(chat.getByText('Verification finished',{exact:true})).toBeVisible();await expect(chat.locator('.session-chat-feed')).not.toContainText('Build succeeded');
  await page.request.delete(`/api/sessions/${session.id}`);
});
