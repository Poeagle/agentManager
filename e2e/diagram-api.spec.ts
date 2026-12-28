import {test,expect} from '@playwright/test';
import {execFileSync} from 'node:child_process';
import {mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {diagramExamples,usageFork} from './mermaid-examples';

const dir = resolve('dashboard/.test-data','renderer-'+(process.env.E2E_API_PORT || '43110'));
const table = [
  '| 批次 | 收到（条） | 通过（条） | 待复核（条） | 通过率 |',
  '|:---|---:|---:|---:|---:|','| 第一批 | 200 | 190 | 10 | 95% |',
  '| 第二批 | 250 | 230 | 20 | 92% |','| 第三批 | 150 | 150 | 0 | 100% |','| 合计 | 600 | 570 | 30 | 95% |',
].join('\n');
const inputs = [
  ...['批次通过量','复核比例'].map(name=>({type:'mermaid',content:diagramExamples.find(x=>x.name===name)!.source})),
  {type:'table',content:table},
  {type:'svg',content:'<svg viewBox="0 0 90 80"><circle cx="45" cy="40" r="32" fill="#286dd6"/></svg>'},
  {type:'mermaid',content:diagramExamples.find(x=>x.name==='协作与工具反馈')!.source},
  {type:'mermaid',content:diagramExamples.find(x=>x.name==='效率提升与两种结果')!.source},
  {type:'mermaid',content:diagramExamples.find(x=>x.name==='单列任务闭环')!.source},
  {type:'mermaid',content:'flowchart LR\n subgraph input[输入]\n A[收件箱]:::highlight\n end\n A ==> B[处理] --> C[结果]'},
  {type:'mermaid',content:usageFork},
  {type:'mermaid',content:diagramExamples.find(x=>x.name==='每周处理量')!.source},
];
const endpoint = '/api/diagrams/render';
test.use({deviceScaleFactor:2, viewport:{width:860,height:900}});

test.beforeAll(async () => {
  test.setTimeout(240000);
  mkdirSync(dir,{recursive:true});
  execFileSync(process.execPath,['node_modules/vite/bin/vite.js','build','--mode','diagram-renderer','--outDir',dir],
    {cwd:'dashboard',timeout:210000,stdio:'pipe'});
});
test.afterAll(()=>rmSync(dir,{recursive:true,force:true}));
test.beforeEach(async ({request})=>{
  const auth = await (await request.get('/api/auth/status')).json();
  expect((await request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data:{username:'e2e-admin',password:'test-password'},
  })).ok()).toBeTruthy();
});

test('same chart, table and SVG pixels as chat while the API remains responsive',async({page,request},info)=>{
  test.setTimeout(180000);
  const fixture=join(dir,'chat.tsx');
  writeFileSync(fixture,[
    "import React from 'react';import {createRoot} from 'react-dom/client';",
    "import {ConversationMarkdown} from '../../src/components/ConversationMarkdown';import '../../src/index.css';",
    'createRoot(document.getElementById("root")).render(<ConversationMarkdown content={window.content} messageId="test" projectId={null} onNavigate={()=>{}}/>);',
  ].join('\n'));
  let markdown='', color='light';
  await page.route('**/diagram-chat',route=>route.fulfill({contentType:'text/html; charset=utf-8',body:
    '<!doctype html><html lang="zh-CN" data-theme="'+color+'"><script type="module">window.content='+JSON.stringify(markdown)+';import RefreshRuntime from "/@react-refresh";'+
    'RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;'+
    'window.__vite_plugin_react_preamble_installed__=true;</script>'+
    '<body class="session-chat"><section id="root" class="session-chat-message session-chat-message-final"></section>'+
    '<script type="module" src="/@fs'+fixture+'"></script></body></html>'}));
  const times:number[]=[];
  for (const [width,theme] of [[860,'light'],[320,'dark'],[320,'light'],[860,'dark']] as const) {
    await page.setViewportSize({width,height:900});
    for (const [index,input] of inputs.entries()) {
      const data={...input,width,theme,scale:2};
      markdown=input.type==='mermaid' ? '\x60\x60\x60mermaid\n'+input.content+'\n\x60\x60\x60' : input.content;
      color=theme==='light'?'light':'midnight';
      await page.goto('/diagram-chat');
      const target=page.locator(input.type==='table'?'.conversation-table-scroll':'figure img');
      await expect(target).toBeVisible();
      if(input.type!=='table') await target.evaluate((img:HTMLImageElement)=>img.decode());
      else {
        // Capture the whole wide table, including the paper beyond the mobile viewport.
        const tableWidth = await target.evaluate(el => {
          if (el.scrollWidth > el.clientWidth) {
            el.style.maxWidth = 'none';
            el.style.width = el.scrollWidth + el.offsetWidth - el.clientWidth + 'px';
          }
          return el.offsetWidth;
        });
        if (tableWidth > width) await page.setViewportSize({width:tableWidth,height:900});
      }
      const name=theme+'-'+width+'-'+['bar','pie','table','svg','feedback','branches','cycle','focus','unequal-fork','comparison'][index];
      const chat=await target.screenshot({path:info.outputPath(name+'-chat.png')});
      if (input.type === 'table') await page.setViewportSize({width,height:900});
      const start=performance.now();
      let done=false;
      const pending=request.post(endpoint,{data}).finally(()=>{done=true;});
      if(index===0) {
        await new Promise(resolve=>setTimeout(resolve,80));
        expect((await request.post(endpoint,{data})).status()).toBe(429);
        while (!done && performance.now()-start<4000) {
          const before=performance.now();
          expect((await request.get('/api/health')).ok()).toBeTruthy();
          if (!done) times.push(Math.round(performance.now()-before));
          await new Promise(resolve=>setTimeout(resolve,40));
        }
      }
      const res=await pending;
      expect(res.status(),await res.text()).toBe(200);
      const {items:[item]}=await res.json();
      expect(item).toMatchObject({type:input.type,index:0});
      const id=item.png.path_params.id;
      const png=await (await request.get(endpoint+'/'+id+'/png')).body();
      writeFileSync(info.outputPath(name+'-api.png'),png);
      expect([item.width,item.height]).toEqual([png.readUInt32BE(16),png.readUInt32BE(20)]);
      console.log(name,item.width,item.height,'px',Math.round(performance.now()-start),'ms',png.equals(chat)?'identical':'different');
      if (index!==2) {
        const svg=await (await request.get(endpoint+'/'+id+'/svg')).text();
        for(const label of [['190','230','150'],['570','30','95%','5%'],[],['circle'],['L_I_F_', '更多算力与更完善的工具'],['L_F_B_', '生活、思考、体验与创造'],['L_H_A_', '归纳原因'],['收件箱', 'pointEnd-margin-emphasis'],['L_E_G_', '个人与项目用量'],['A 组 86','B 组 48','stroke-dasharray']][index]) expect(svg).toContain(label);
      }
      expect.soft(png.equals(chat),name).toBe(true);
    }
  }
  times.sort((a,b)=>a-b);
  console.log('Concurrent health checks',times.length,'p95',times[Math.floor(times.length*.95)],'max',times.at(-1),'ms');
  expect(times.length).toBeGreaterThan(0);
});

test('rejects unsafe resources and mixed inputs and releases the slot',async({request})=>{
  test.setTimeout(90000);
  for(const [type,content] of [
    ['svg','<svg><script>alert(1)</script></svg>'],
    ['svg','<svg><use href="https://example.invalid/a.svg"/></svg>'],
    ['mermaid','flowchart LR\nA[<img src="https://example.invalid/a">]'],
    ['table',table+'\n\nother text'],['table',table.replace('合计','![x](https://example.invalid)')],
  ]) {
    const response=await request.post(endpoint,{data:{type,content}});
    expect(response.status()).toBe(422);
    expect((await response.json()).error).toContain(type+'[0]');
  }
  const large=await request.post(endpoint,{data:{type:'table',content:table+'\n'+('|a|b|c|d|e|\n').repeat(200),scale:3}});
  expect(large.status()).toBe(422);
  // A deliberately stalled trusted test entry exercises the real deadline,
  // browser cleanup and subsequent request without running user scripts.
  const html=join(dir,'diagram.html');
  const original=readFileSync(html);
  try {
    writeFileSync(join(dir,'assets/stall.js'),'window.drawDiagram=()=>new Promise(()=>{})');
    writeFileSync(html,'<!doctype html><script src="/assets/stall.js"></script>');
    const stalled=await request.post(endpoint,{data:inputs[3]});
    expect(stalled.status()).toBe(422);
    expect((await stalled.json()).error).toContain('超时');
  } finally { writeFileSync(html,original); }
  const ok=await request.post(endpoint,{data:{...inputs[3],scale:3}});
  expect((await ok.json()).items[0]).toMatchObject({width:270,height:240});
});
