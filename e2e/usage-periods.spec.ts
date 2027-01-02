import {test,expect,type Page} from '@playwright/test';

async function openManagement(page:Page,limited=false){
 await page.route('**/api/codex/environments',route=>route.fulfill({json:{environments:[
  {id:'account:fixture',name:'工作账号',kind:'account',enabled:true,auth_mode:'account'},
 ]}}));
 await page.route('**/api/codex/environments/*/quota',route=>route.fulfill({json:{quota:null}}));
 await page.route('**/api/claude/environments',route=>route.fulfill({json:{environments:[]}}));
 await page.route('**/api/agent-management/claude',route=>route.fulfill({json:{state:{providers:[]}}}));
 await page.route('**/api/agent-management/upstreams/insights?**',route=>route.fulfill({json:{
  points:[],groups:[],keys:[],rows:[],count:0,page:1,interval:'hour',timezone:'Asia/Shanghai',options:{},summary:{requests:0,priced:0,total:0},
 }}));
 await page.goto('/tests/fixtures/usage-insights.html'+(limited?'?limited':''));
 await page.getByRole('button',{name:'Usage',exact:true}).click();
 const title=limited?'我的用量分析':'全局分析';
 await page.getByRole('dialog',{name:title}).getByRole('button',{name:'账号管理'}).click();
 return page.getByRole('dialog',{name:'Usage'});
}

for(const limited of [false,true])test(`locks analysis to the selected subscription (${limited?'mine':'platform'})`,async({page})=>{
 await page.route('**/api/codex/environments/*/reset-credits',route=>route.fulfill({json:{
  account:{email:'fixture@example.invalid',plan:'pro'},resets:{availableCount:1,credits:null},
  windows:[{windowDurationMins:10080,usedPercent:35,resetsAt:1900000000}],usageCredits:{balance:'123.45'},
 }}));
 const reads:string[]=[];
 await page.route('**/api/codex/environments/*/insights*',route=>{
  reads.push(new URL(route.request().url()).search);
  return route.fulfill({json:{usage:{initialized:true,rows:[],next_offset:1,total_rows:120}}});
 });
 const dialog=await openManagement(page,limited);
 const overview=dialog.getByRole('table',{name:'Codex 账号总览'});
 await expect(overview).toContainText('65.00%');
 await expect(overview).toContainText('123.45');
 const analysis=dialog.getByRole('button',{name:'分析',exact:true});
 await expect(dialog.getByText('已更新')).toBeVisible();
 await expect(dialog.getByText(/每日项目用量|用量分析/)).toHaveCount(0);
 await expect(dialog.getByRole('table',{name:'用量统计'})).toHaveCount(0);
 for(const width of [1366,390,320]){
  await page.setViewportSize({width,height:850});
  for(const button of [analysis,dialog.getByRole('button',{name:'重置卡 (1)'}),dialog.getByRole('button',{name:'重建用量'})]){
   await expect(button).toBeInViewport({ratio:1});
  }
 }
 const request=page.waitForRequest(r=>new URL(r.url()).searchParams.get('account')==='account:fixture');
 await analysis.click();
 expect(new URL((await request).url()).searchParams.get('scope')).toBe(limited?'mine':'platform');
 const dialogs=page.getByRole('dialog',{name:limited?'我的用量分析':'全局分析'});
 await expect(dialogs.last().getByText('工作账号',{exact:true})).toBeVisible();
 await page.keyboard.press('Escape');
 await expect(analysis).toBeFocused();
 await page.keyboard.press('Escape');
 await expect(dialog).toHaveCount(0);
 await expect(dialogs).toHaveCount(1);
 expect(reads).toEqual(['?view=periods&limit=1']);
});

test('replaces the startup loading state automatically when the account report is published',async({page})=>{
 let ready=false;
 await page.route('**/api/codex/**',route=>route.fulfill({json:route.request().url().includes('/insights')
  ? {usage:ready
   ? {initialized:true,partial:false,timezone:'UTC',rows:[{date:'2026-11-30',cwd:'/restored',tokens:{total_tokens:12}}]}
   : {report_pending:true,initialized:false,partial:true,timezone:'UTC',rows:[]}}
  : {account:{},resets:null}}));
 await openManagement(page);
 const loading=page.getByText('统计数据加载中…',{exact:true});
 await expect(loading).toBeVisible();
 await expect(page.getByText('所选范围暂无用量记录')).toHaveCount(0);
 await page.setViewportSize({width:390,height:844});
 await expect(loading).toBeVisible();
 ready=true;
 await expect(page.getByText('已更新',{exact:true})).toBeVisible({timeout:12000});
 await expect(loading).toHaveCount(0);
});

test('shows the latest scan first and keeps carried warnings available on demand',async({page},info)=>{
 await page.route('**/api/codex/**',route=>route.fulfill({json:route.request().url().includes('/insights')?{
  usage:{initialized:true,partial:true,timezone:'Asia/Taipei',checked_at:'2026-12-28T00:27:01Z',
   progress:{history_state:'retained',history_error:'历史数据部分可核对，已保留旧账',collection_error:'部分记录不可读取或缺少统计字段',
    files_complete:1716,files_total:1716,errors:131,carried_errors:131,issues:{parse:2,invalid_counters:68,delta_mismatch:61},
    elapsed_ms:37,bytes_read:212092,transfer_bytes:52938,recalculated_daily_rows:4},
   quota_range:{start:'2026-11-13T08:26:27Z',end:'2026-12-28T00:26:01Z'},rows:[]},
 }:{account:{},resets:null}}));
 await openManagement(page);
 await expect(page.getByText('本次扫描无新增异常')).toBeVisible();
 await page.getByText('采集详情').click();
 const dialog=page.getByRole('dialog',{name:'采集详情'});
 for(const width of [1220,375]){
  await page.setViewportSize({width,height:820});
  await expect(dialog.getByText('本次扫描完成 · 新增异常 0')).toBeVisible();
  await expect(dialog.getByText(/原始计数不一致/)).toBeHidden();
  await dialog.screenshot({path:info.outputPath('collection-'+width+'.png')});
  const toggle=dialog.getByText('历史核对与额度记录 · 既有异常 131');
  await toggle.click();
  await expect(dialog.getByText(/原始计数不一致 68/)).toBeVisible();
  expect(await dialog.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await toggle.click();
 }
});

test('last month, user ranking, sampled requests and adjacent detail pages share one analysis read',async({page})=>{
 const usage=await openManagement(page);
 await page.keyboard.press('Escape');
 await expect(usage).toHaveCount(0);
 const dialog=page.getByRole('dialog',{name:'全局分析'});
 const reads:URLSearchParams[]=[];
 await page.route('**/api/agent-management/upstreams/insights?**',route=>{
   const params=new URL(route.request().url()).searchParams;
   reads.push(params);
   const start=Number(params.get('from'));
   const metric={requests:1,total:100,read:20,input:40,output:60,cost:1,priced:1};
   const summary={...metric,requests:320612,priced:320612};
   const points=Array.from({length:5000},(_,i)=>({...metric,at:start+i*1000,until:start+i*1000+1,events:[]}));
   const rows=points.slice(-90).reverse().map((p,i)=>({...p,id:String(i),model:'test-'+i,key:''}));
   return route.fulfill({json:{summary,groups:[],keys:[],options:{user:['viewer'],model:['m','n'],project:['p','q'],agent:['a','b'],account:['api','sub'],engine:['codex','claude'],origin:['平台内','平台外']},names:{user:{viewer:'测试用户'},account:{api:'团队 API · example',sub:'订阅 · example'}},
     points:[0,1,6].map(day=>({...metric,at:start+day*86400000,until:start+(day+1)*86400000})),interval:'day',timezone:'Asia/Shanghai',
     breakdowns:{
       ...Object.fromEntries(['account','project','engine','model'].map((key,n)=>[key,{groups:Array.from({length:[5,5,80,3][n]},(_,i)=>({...metric,id:key+i,name:key==="project"?"一个很长的项目名称-"+i:key+i,cost:1234567.89,total:157314300,hit:99.98})),points:points.map(()=>key+'0')}])),
       origin:{groups:['平台内','平台外'].map(id=>({...metric,id,name:id})),points:['平台内']},
       user:{groups:[{...summary,id:'viewer',name:'测试用户'}],points:['viewer']}},
     requestSeries:{ids:{user:points.map(()=>'viewer')},points,rows,count:320612,page:1,limited:true},
     rows,count:320612,page:1}});
 });
 await dialog.getByRole('button',{name:/时间范围/}).click();
 await page.getByRole('button',{name:'上月',exact:true}).click();
 const dims=dialog.getByRole('group',{name:'分组维度'});
 await expect(dims).toBeVisible();
 const trigger=dialog.getByRole('button',{name:'Provider筛选',exact:true});
 const before=page.viewportSize()!;
 for(const width of [1366,390,320]){
   await page.setViewportSize({width,height:780});
   const header=dialog.locator('header').first();
   if(width>=960){
     const refresh=dialog.getByRole('button',{name:'刷新',exact:true});
     expect(Math.abs((await trigger.boundingBox())!.y-(await refresh.boundingBox())!.y)).toBeLessThan(4);
   }
   if(width<700){
     await dims.getByRole('button',{name:'项目'}).click();
     const mobile=dialog.getByRole('table',{name:'用量分布'});
     await expect(mobile.getByRole('columnheader')).toHaveCount(4);
     await expect(mobile.getByRole('columnheader')).toHaveText(['项目',/金额/,/总 Token/,/缓存率/]);
     await dialog.screenshot({path:test.info().outputPath('compact-'+width+'.png')});
     const axes=dialog.locator('.ri-level span');
     expect(await axes.count()).toBeGreaterThan(0);
     expect(await axes.evaluateAll(els=>els.every(el=>{
       const r=el.getBoundingClientRect();
       return r.left>=0 && r.right<=innerWidth && r.height<=15;
     }))).toBeTruthy();
     expect(await mobile.evaluate(table=>{
       const grid=table.closest('.ri-grid')!;
       return Math.max(grid.scrollWidth-grid.clientWidth,
         ...Array.from(table.querySelectorAll('th, td:not(:first-child)'),cell=>cell.scrollWidth-cell.clientWidth));
     })).toBeLessThanOrEqual(1);
     await expect(dims.getByRole('button',{name:'时间'})).toHaveCount(0);
   }
   await trigger.click();
   const search=dialog.getByRole('searchbox',{name:'搜索筛选项'});
   if(width<700){
     await expect(search).not.toBeFocused({timeout:1500});
     await search.click();
     expect(await search.evaluate(e=>parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(16);
     expect(await search.evaluate(e=>getComputedStyle(e).outlineStyle)).toBe('none');
     await page.evaluate(()=>{
       const viewport=window.visualViewport!;
       Object.defineProperty(viewport,'height',{value:310, configurable:true});
       viewport.dispatchEvent(new Event('resize'));
     });
     const form=dialog.locator('.ri-filter-panel');
     const apply=dialog.getByRole('button',{name:'应用',exact:true});
     await expect.poll(()=>apply.evaluate(el=>el.getBoundingClientRect().bottom)).toBeLessThan(310);
     expect(await form.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
     await form.screenshot({path:test.info().outputPath('filter-'+width+'.png')});
     await search.fill('订阅');
     await expect(dialog.getByLabel('团队 API')).toHaveCount(0);
     await search.fill('');
     await page.evaluate(()=>{
       Reflect.deleteProperty(window.visualViewport!,'height');
       window.visualViewport!.dispatchEvent(new Event('resize'));
     });
   }else await expect(search).toBeFocused();
   await expect(dialog.getByLabel('团队 API')).toBeInViewport({ratio:1});
   await expect(dialog.getByLabel('订阅 · example')).toBeInViewport({ratio:1});
   expect(await header.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
   await page.keyboard.press('Escape');
   await expect(trigger).toBeFocused();
 }
 await page.setViewportSize(before);
 expect(reads).toHaveLength(1);
 expect(reads[0].get('breakdowns')).toBe('1');
 expect(Number(reads[0].get('until'))-Number(reads[0].get('from'))).toBeGreaterThanOrEqual(28*86400000);
 const grid=dialog.getByRole('table',{name:'用量分布'});
 await dims.getByRole('button',{name:'用户'}).click();
 await expect(grid).toContainText('测试用户');
 for(const width of [1366,390]){
   await page.setViewportSize({width,height:780});
   const cells=await grid.evaluate(table=>['thead th','tbody tr[data-rank] td'].map(selector=>{
     const cell=table.querySelector(selector)!;
     const box=cell.querySelector('input')!.getBoundingClientRect();
     const range=document.createRange();
     const text=cell.querySelector('.ri-name')??cell.lastChild!;
     range.selectNodeContents(text);
     const label=range.getBoundingClientRect();
     return {left:label.left,gap:label.left-box.right,size:box.width,dy:Math.abs(label.top+label.height/2-box.top-box.height/2)};
   }));
   expect(cells[0].gap).toBeGreaterThanOrEqual(6);
   expect(Math.max(...cells.map(c=>c.dy))).toBeLessThanOrEqual(2);
   expect(cells[0].size).toEqual(cells[1].size);
   expect(Math.abs(cells[0].left-cells[1].left)).toBeLessThan(1);
 }
 await page.setViewportSize(before);
 await expect(dims.getByRole('button',{name:'时间'})).toHaveCount(0);
 const menu=dialog.locator('.ri-pane-tools summary');
 await menu.click();
 const totalLine=dialog.getByRole('slider',{name:'多指标趋势'}).getByRole('button',{name:'总 Token',exact:true});
 await expect(totalLine).toHaveAttribute('aria-pressed','true');
 await expect(dialog.locator('[data-series=total] path:first-child')).toHaveAttribute('d',/^M[^M]+L[^M]+M[^L]+$/);
 await menu.click();
 const field=dialog.locator('.ri-field');
 const box=await field.boundingBox();
 await field.hover({position:{x:box!.width/2,y:box!.height/2}});
 await expect(field.locator('.ri-cursor')).toHaveCount(0);
 await menu.click();
 await totalLine.click();
 await expect(dialog.locator('[data-series=total]')).toHaveCount(0);
 await totalLine.click();
 await expect(dialog.locator('[data-series=total]')).toBeVisible();
 await menu.click();
 await dialog.getByRole('button',{name:'主图切换为总 Token'}).click();
 await expect(field.locator('.ri-pane').first().locator('[data-series=total]')).toBeVisible();
 await dialog.getByRole('button',{name:'活跃时段'}).click();
 await expect(field.locator('.ri-gap')).toContainText('省略');
 await dialog.getByRole('button',{name:'连续时间'}).click();
 await dialog.getByLabel('统计粒度').selectOption('request');
 await dims.getByRole('button',{name:'时间'}).click();
 await expect(grid.locator('[data-index="1"]')).toBeVisible();
 const durations=await dialog.evaluate(async root=>{
   const slider=root.querySelector('.ri-dual');
   const path=slider?.querySelector('path');
   const times:number[]=[];
   for (const label of ['Provider','模型','项目','Agent','来源','用户','时间','Provider','项目','Agent','用户','时间']) {
     const button=[...root.querySelectorAll<HTMLButtonElement>('.ri-dim button')].find(b=>b.textContent===label)!;
     await new Promise(resolve=>requestAnimationFrame(resolve));
     const t=performance.now();
     button.click();
     await Promise.resolve();
     const table=root.querySelector<HTMLElement>('.ri-panel[aria-hidden=false] .ri-grid table')!;
     if(!table.offsetHeight||!table.querySelector('th')?.textContent?.includes(label)||root.querySelector('.ri-dual')!==slider ||
        slider?.querySelector('path')!==path)throw Error('stale dimension or chart remounted');
     times.push(Math.round((performance.now()-t)*10)/10);
   }
   return times;
 });
 console.log('REGROUP',JSON.stringify(durations));
 await dims.getByRole('button',{name:'用户'}).click();
 await expect(grid).toContainText('测试用户');
 await dialog.getByRole('button',{name:/请求明细/}).click();
 const table=dialog.getByRole('table',{name:'请求明细'});
 await expect(table).toContainText('test-0');
 await dialog.getByRole('button',{name:'下一页'}).click();
 await expect(table).toContainText('test-30');
 expect(reads).toHaveLength(1);
 await dialog.getByRole('button',{name:/请求明细/}).click();
 await dims.getByRole('button',{name:'项目'}).click();
 const row=grid.locator('tr[data-rank]');
 const first=(await row.nth(0).boundingBox())!,third=(await row.nth(2).boundingBox())!;
 await page.mouse.move(first.x+first.width/2,first.y+12);
 await page.mouse.down();
 await page.mouse.move(third.x+third.width/2,third.y+12,{steps:5});
 await page.mouse.up();
 await expect.poll(()=>reads.at(-1)?.get('multi')).toBe(JSON.stringify({project:['project0','project1','project2']}));
 await grid.getByRole('checkbox',{name:'选择 一个很长的项目名称-1',exact:true}).uncheck();
 await expect.poll(()=>reads.at(-1)?.get('multi')).toBe(JSON.stringify({project:['project0','project2']}));
 await expect(grid.getByRole('checkbox',{name:'选择 一个很长的项目名称-2',exact:true})).toBeChecked();
 await dims.getByRole('button',{name:'用户'}).click();
 await grid.getByRole('checkbox',{name:'选择 测试用户'}).check();
 await expect.poll(()=>reads.at(-1)?.get('user')).toBe('viewer');
 expect(reads.at(-1)?.get('multi')).toBe(JSON.stringify({project:['project0','project2']}));

});
