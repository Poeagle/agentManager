import {test,expect} from '@playwright/test';
test('keeps quota, Credits, Tokens and their controls in one row at desktop and mobile widths',async({page})=>{
 const metrics={
  estimated_usd:39078.67,
  usd_breakdown:{input:7930.41,cache:25233.44,reasoning:2185.98,output:5914.82},
  tokens:{input_tokens:79742000000,cached_input_tokens:78070920352,reasoning_output_tokens:103604000,output_tokens:262357000,total_tokens:80004357000},
 };
 await page.route('**/api/codex/environments/*/insights*',route=>route.fulfill({json:{
  usage:{rows:[{date:'2026-12-10',cwd:'/project',...metrics}],timezone:'UTC',initialized:true},
 }}));
 let balance='58599.9431330000';
 await page.route('**/api/codex/environments/*/reset-credits',route=>route.fulfill({json:{
  account:{email:'fixture@example.invalid',plan:'pro'},
  windows:[{usedPercent:39.875,windowDurationMins:10080,resetsAt:1796878800}],
  usageCredits:{balance,unlimited:false},resets:{availableCount:2,credits:null},
 }}));
 await page.setViewportSize({width:1490,height:850});
 await page.goto('/tests/fixtures/usage-insights.html');
 await page.addStyleTag({url:'/src/index.css?direct'});
 const credits=page.getByTitle('Codex 消费 Credits 余额');
 const summary=page.getByRole('region',{name:'账号额度与用量'});
 const refresh=page.getByRole('button',{name:'刷新缓存'});
 const close=page.getByRole('button',{name:'关闭Usage'});
 const cacheRate=page.getByLabel('缓存率 97.90%');
 await expect(credits).toHaveText('Credits 余额 58599.94');
 await expect(page.getByText('剩余 60.13%',{exact:true})).toBeVisible();
 await expect(summary).toContainText('80.00B (39,078.67)');
 await expect(cacheRate).toHaveText('缓存率 97.90%');

 for(const width of [1490,390]){
  await page.setViewportSize({width,height:850});
  await expect(refresh).toBeInViewport();
  await expect(close).toBeInViewport();
  const elements=[summary.getByText('周额度',{exact:true}),credits,summary.getByText('80.00B (39,078.67)'),cacheRate,refresh];
  const boxes=await Promise.all(elements.map(async element=>(await element.boundingBox())!));
  const centers=boxes.map(({y,height})=>y+height/2);
  expect(Math.max(...centers)-Math.min(...centers)).toBeLessThan(3);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 }
 expect(await summary.evaluate(node=>node.scrollWidth>node.clientWidth)).toBe(true);
 await summary.focus();
 await page.keyboard.press('ArrowRight');
 await expect.poll(()=>summary.evaluate(node=>node.scrollLeft)).toBeGreaterThan(0);
 await cacheRate.scrollIntoViewIfNeeded();
 await expect(cacheRate).toBeInViewport();
 await expect(refresh).toBeEnabled();
 balance='0';
 await refresh.click();
 await expect(credits).toHaveText('Credits 余额 0.00');
 await expect(page.getByRole('button',{name:'重置卡 (2)'})).toBeVisible();
});

test('period allocations remain coherent across dimensions, expansion and search',async({page})=>{
 const item=(date:string,cwd:string,n:number)=>({date,hour:`${date}T01:00:00+00:00`,cwd,project_name:cwd.slice(1),estimated_credits:1,estimated_usd:n/25,tokens:{input_tokens:n,cached_input_tokens:0,output_tokens:0,total_tokens:n},models:[{model:'fixture-model',estimated_credits:1,estimated_usd:n/25,tokens:{input_tokens:n,cached_input_tokens:0,output_tokens:0,total_tokens:n}}]});
 await page.route('**/api/codex/**',route=>route.fulfill({json:route.request().url().includes('/insights')?{usage:{storage:{kind:'csv',path:'/fixture/usage-csv/account'},checked_at:'2026-11-14T08:00:00Z',initialized:true,partial:true,quota_basis:'period',timezone:'UTC',quota_hours:[{hour:'2026-11-09T01:00:00+00:00',quota:1},{hour:'2026-11-10T01:00:00+00:00',quota:3}],rows:[item('2026-11-09','/A',90),item('2026-11-09','/B',10),item('2026-11-10','/A',10),item('2026-11-10','/B',90)]}}:{account:{email:'fixture@example.invalid',plan:'pro'},resets:null}}));
 await page.goto('/tests/fixtures/usage-insights.html');const project=()=>page.getByRole('row').filter({has:page.getByText('/A',{exact:true})});
 const status=page.locator('.ci-report-status');
 await expect(status.getByText('数据不完整')).toBeVisible();
 await expect(page.getByText(/用量报表采集：/)).toBeHidden();
 await status.getByText('采集详情').click();
 const details=page.getByRole('dialog',{name:'采集详情'});
 await expect(details).toBeVisible();
 expect(await details.innerHTML()).not.toContain('/fixture/usage-csv/account');
 await expect(page.getByText('用量报表采集：2026/11/14 16:00:00')).toBeVisible();
 await details.getByRole('button',{name:'关闭采集详情'}).click();
 await expect(project().locator('td.ci-usage-cost')).toHaveText('0.40 | 0.3 (1.33)');
 const usageTable=page.locator('.ci-usage-table').first();
 await expect(usageTable.getByRole('columnheader')).toHaveText([/日期/,/工作目录/,/输入.*缓存率/,/输出/,/总量/,/预估金额/,/占比/]);
 expect(await usageTable.locator('th,td,th button,td span,td strong').evaluateAll(nodes=>Array.from(new Set(nodes.map(n=>getComputedStyle(n).fontWeight))))).toEqual(['400']);
 await page.getByLabel('统计维度').selectOption('week');await expect(project().locator('td.ci-usage-cost')).toHaveText('4.00 | 2 (2)');
 await page.getByLabel('搜索项目或目录').fill('A');await expect(project().locator('td.ci-usage-cost')).toHaveText('4.00 | 2 (2)');await expect(project().locator('td.ci-usage-share')).toHaveText('50.0%');await expect(page.getByText('fixture-model',{exact:true})).toHaveCount(0);
 await page.getByLabel('统计维度').selectOption('hour');await expect(project().locator('td.ci-usage-cost')).toHaveText('0.40 | 0.3 (1.33)');await page.getByLabel('统计维度').selectOption('month');await expect(project().locator('td.ci-usage-cost')).toHaveText('4.00 | 2 (2)');
});

for(const api of [false,true])test(`selected dates remain exact for weeks/months and total (${api?'API':'subscription'})`,async({page})=>{
 const item=(date:string,cwd:string,n:number)=>({date,cwd,project_name:cwd.slice(1),estimated_credits:n,estimated_usd:n/25,tokens:{input_tokens:n,cached_input_tokens:0,output_tokens:0,total_tokens:n},models:[{model:'fixture-model',estimated_credits:n,estimated_usd:n/25,tokens:{input_tokens:n,cached_input_tokens:0,output_tokens:0,total_tokens:n}}]});
 const rows=[item('2026-11-08','/Before',100),item('2026-11-09','/A',90),item('2026-11-09','/B',10),item('2026-11-14','/A',10),item('2026-11-14','/B',90),item('2026-11-15','/A',20),item('2026-11-15','/B',80),item('2026-11-30','/After',100),item('2026-12-01','/December',500)];
 const quota_hours=[['2026-11-08',5],['2026-11-09',1],['2026-11-14',3],['2026-11-15',2],['2026-11-30',4],['2026-12-01',7]].map(([date,quota])=>({hour:`${date}T01:00:00+08:00`,quota}));let reads=0;
 await page.route('**/api/codex/**',route=>{if(route.request().url().includes('/insights')){reads++;return route.fulfill({json:{usage:{initialized:true,partial:false,timezone:'Asia/Taipei',rows,quota_hours}}});}return route.fulfill({json:{account:{email:'fixture@example.invalid',plan:'pro'},resets:null}});});
 await page.goto('/tests/fixtures/usage-insights.html'+(api?'?api=1':''));await expect(page.getByText('/December',{exact:true})).toBeVisible();
 await page.getByRole('button',{name:/^时间范围/}).click();
 await page.getByLabel('开始日期').fill('2026-11-14');await page.getByLabel('结束日期').fill('2026-11-15');await page.getByRole('button',{name:'应用',exact:true}).click();await page.getByLabel('统计维度').selectOption('total');
 const root=page.locator('tr.ci-day'),project=(name:string)=>page.getByRole('row').filter({has:page.getByText(name,{exact:true})});
 await expect(root).toHaveCount(1);await expect(root).toContainText('2026-11-14 ~ 2026-11-15');await expect(root.locator('td.ci-usage-total')).toHaveText(api?'200 (—)':'200 (8.00)');
 if(api){await expect(page.getByRole('columnheader',{name:'耗用额度',exact:true})).toHaveCount(0);await expect(page.getByRole('columnheader',{name:'预估金额 | 额度',exact:true})).toHaveCount(0);}else{await expect(project('/A').locator('td.ci-usage-cost')).toHaveText('1.20 | 0.75 (1.6)');await expect(root.locator('td.ci-usage-cost')).toHaveText('8.00 | 5 (1.6)');}
 await page.getByLabel('统计维度').selectOption('week');await expect(root).toContainText('2026-11-09 ~ 2026-11-15');await expect(root.locator('td.ci-usage-total')).toHaveText(api?'200 (—)':'200 (8.00)');await expect(page.getByText('统计范围：2026-11-14 ~ 2026-11-15')).toBeVisible();
 if(!api)await expect(project('/A').locator('td.ci-usage-cost')).toHaveText('1.20 | 0.75 (1.6)');
 await page.getByLabel('统计维度').selectOption('month');await expect(root.locator('td.ci-usage-total')).toHaveText(api?'200 (—)':'200 (8.00)');await expect(page.getByText('/Before',{exact:true})).toHaveCount(0);await expect(page.getByText('/After',{exact:true})).toHaveCount(0);await expect(page.getByText('/December',{exact:true})).toHaveCount(0);
 await page.getByLabel('统计维度').selectOption('total');await page.getByLabel('搜索项目或目录').fill('A');await expect(project('/B')).toHaveCount(0);await expect(root).toContainText('2026-11-14 ~ 2026-11-15');
 if(!api){await expect(project('/A').locator('td.ci-usage-cost')).toHaveText('1.20 | 0.75 (1.6)');await expect(project('/A').locator('td.ci-usage-share')).toHaveText('15.0%');}
 expect(reads).toBe(2); // One calendar view and one detailed report shared across the other dimensions.
 await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('keeps large counts and costs readable and pins project names while scrolling',async({page},info)=>{
 const project='quantitative_strategy',directory='/workspace/quantitative/strategy-engine/market-data';
 const metrics={estimated_credits:3757.13,estimated_usd:3757.13/25,actual_quota:15,usd_breakdown:{input:4.88,cache:130.29,output:15.12,reasoning:5.02},
  tokens:{input_tokens:852254294,cached_input_tokens:837980928,output_tokens:2856707,total_tokens:855111001}};
 const rows=[{date:'2026-11-16',cwd:directory,project_name:project,...metrics,models:[{model:'fixture-model',...metrics}]}];
 await page.route('**/api/codex/**',route=>route.fulfill({json:route.request().url().includes('/insights')
  ?{usage:{initialized:true,partial:false,timezone:'UTC',rows}}
  :{account:{email:'fixture@example.invalid',plan:'pro'},resets:null}}));
 await page.setViewportSize({width:1548,height:850});
 await page.goto('/tests/fixtures/usage-insights.html');
 await page.addStyleTag({url:'/src/index.css?direct'});
 await page.addStyleTag({content:'.ci-usage-table td:nth-child(n+3) { font-family: monospace; }'});

 const table=page.getByRole('table',{name:'用量统计'});
 const scroll=page.getByRole('region',{name:'用量统计，可横向滚动查看全部列'});
 const row=table.getByRole('row').filter({has:page.getByText(directory,{exact:true})});
 const label=row.getByText(project,{exact:true}),path=row.getByText(directory,{exact:true}),cost=row.locator('.ci-usage-cost');
 await expect(table.getByRole('columnheader')).toHaveCount(7);
 await expect(table.getByRole('columnheader',{name:'预估金额 | 额度',exact:true})).toBeVisible();
 await expect(cost).toHaveText('150.29 | 15 (10.02)');
 await expect(label).toHaveCSS('white-space','nowrap');
 await expect(path).toHaveCSS('white-space','nowrap');
 await expect(path).toHaveAttribute('title',directory);
 expect(await label.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
 expect(await path.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
 await expect.poll(() => row.locator('td').evaluateAll(cells => cells.slice(2)
  .filter(cell => cell.scrollWidth > cell.clientWidth).map(cell => cell.textContent))).toEqual([]);
 expect(await scroll.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
 await page.screenshot({path:info.outputPath('combined-usage-cost.png')});

 await expect(page.getByRole('option',{name:'模型'})).toHaveCount(0);
 await expect(table.getByText('fixture-model',{exact:true})).toHaveCount(0);
 await page.setViewportSize({width:390,height:844});
 await expect(path).toHaveCSS('text-overflow','ellipsis');
 expect(await scroll.evaluate(node=>node.scrollWidth>node.clientWidth)).toBe(true);
 await expect(table.getByRole('columnheader').nth(1)).toHaveAttribute('aria-label','总量');
 await expect(row.locator('td').nth(1)).toHaveText('855.11M (150.29)');
 await expect(row.locator('.ci-usage-total')).toBeInViewport();
 const left=(await label.boundingBox())!.x;
 await scroll.evaluate(node=>{node.scrollLeft=node.scrollWidth;});
 await cost.scrollIntoViewIfNeeded();
 await expect(label).toBeInViewport();
 expect((await label.boundingBox())!.x).toBeCloseTo(left,0);
 await expect(cost).toBeInViewport();
 expect(await scroll.evaluate(node=>node.scrollLeft)).toBeGreaterThan(0);
 expect(await cost.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
 await page.screenshot({path:info.outputPath('combined-usage-cost-mobile.png')});
});

test('compares daily and hourly consumption, shares and missing periods on desktop and mobile',async({page},info)=>{
 const projects=['数据平台','research-lab','应用开发','文档中心','报表服务','测试环境','资料整理'];
 const dates=Array.from({length:30},(_,i)=>'2026-11-'+String(i+1).padStart(2,'0'));
 const costs=[58,74,47,65,52,24,18,39,69,93,82,61,20,34,77,102,86,68,71,25,18,71,93,135,128,95,42,31,52,72];
 const rows=dates.flatMap((date,i)=>projects.map((name,j)=>{
  const estimated_usd=costs[i]*[.32,.24,.15,.12,.09,.06,.02][j];
  const total_tokens=Math.round(estimated_usd*1500000);
  const metrics={estimated_usd,usd_breakdown:{input:estimated_usd*.09,cache:estimated_usd*.7,output:estimated_usd*.21,reasoning:estimated_usd*.03},tokens:{total_tokens,input_tokens:total_tokens-100,cached_input_tokens:total_tokens-250,output_tokens:100,reasoning_output_tokens:50}};
  return {date,cwd:'/work/'+name,project_name:name,...metrics,models:[{...metrics,model:['gpt-5.4','gpt-5.3-codex','gpt-5.2','gpt-5.1'][j%4]}]};
 }));
 const hour=(date:string,n:number)=>date+'T'+String(n).padStart(2,'0')+':00:00+08:00';
 const quota_hours=dates.flatMap((date,i)=>[8,11,14,17].map(n=>({hour:hour(date,n),quota:(i%6+1)*0.25})));
 await page.route('**/api/codex/**',route=>{
  const url=new URL(route.request().url());
  const hourly=url.searchParams.get('granularity')==='hour';
  return route.fulfill({json:url.pathname.endsWith('/insights')?{usage:{
   storage:{kind:'csv',path:'/fixture/usage-csv/account'},checked_at:'2026-11-30T12:00:00Z',timezone:'Asia/Taipei',initialized:true,partial:false,quota_hours,
   rows:hourly?rows.map((row,i)=>({...row,hour:hour(row.date,[8,11,14,17][i%4])})):rows,
  }}:{account:{email:'demo@example.invalid',plan:'Pro'},windows:[{windowDurationMins:10080,usedPercent:35,resetsAt:1796256000}],resets:{availableCount:0,credits:null}}});
 });
 await page.setViewportSize({width:1490,height:850});
 await page.goto('/tests/fixtures/usage-insights.html');
 await page.addStyleTag({url:'/src/index.css?direct'});
 await page.evaluate(()=>{document.documentElement.dataset.theme='light';});
 const summary=page.locator('.ci-report-status');
 await expect(summary).toContainText('已更新');
 await expect(summary).toContainText('统计范围');
 const dialog=page.getByRole('dialog',{name:'Usage'});
 const nav=dialog.getByRole('navigation',{name:'账号详情栏目'});
 const tabs=()=>nav.getByRole('button').evaluateAll(items=>items.map(item=>{
  const {x,y,height}=item.getBoundingClientRect();
  return [x,y,height,getComputedStyle(item).fontSize];
 }));
 await expect(page.getByText('/work/数据平台',{exact:true})).toBeVisible();
 const grid=dialog.getByRole('table',{name:'用量统计'});
 const header=grid.getByRole('columnheader',{name:'总量',exact:true});
 const dataRow=grid.locator('tbody .ci-day').first();
 await expect(header).toHaveCSS('font-size','12px');
 await expect(dataRow.locator('td').first()).toHaveCSS('font-size','12px');
 await expect(dataRow.locator('td:has(.ci-token-cost)').first()).toHaveCSS('font-size','12px');
 await expect(dataRow.locator('td').last()).toHaveCSS('font-size','12px');
 await expect(dataRow.locator('td').last()).toHaveCSS('line-height','22px');
 expect(await grid.evaluate(el=>el.scrollWidth<=el.parentElement!.clientWidth+1)).toBe(true);
 expect(await dataRow.locator('td').last().evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
 const positions=await tabs();
 await page.mouse.move(0,0);
 await dialog.screenshot({path:info.outputPath('usage-table.png')});
 await nav.getByRole('button',{name:/重置卡/}).click();
 expect(await tabs()).toEqual(positions);
 await dialog.screenshot({path:info.outputPath('usage-cards.png')});
 await page.getByRole('button',{name:'用量分析'}).click();
 const slider=page.getByRole('slider');
 await expect(slider).toHaveAttribute('aria-valuemax','30');
 expect(await tabs()).toEqual(positions);
 expect((await page.locator('.ci-metrics').boundingBox())!.height).toBeLessThan(40);
 const ranking=page.getByRole('region',{name:'项目占比'});
 const more=ranking.getByRole('button',{name:'查看全部 7 项'});
 await more.click();
 const panel=page.getByRole('dialog',{name:'项目占比'});
 await expect(panel.getByText('资料整理')).toBeVisible();
 await expect(ranking.locator('.ci-share')).toHaveCount(6);
 const rect=(await panel.boundingBox())!;
 expect(Math.abs(rect.x+rect.width/2-745)).toBeLessThan(2);
 expect(Math.abs(rect.y+rect.height/2-425)).toBeLessThan(2);
 await page.screenshot({path:info.outputPath('usage-ranking.png')});
 await page.keyboard.press('Escape');
 await expect(more).toBeFocused();
 await expect(slider).toHaveAttribute('aria-valuetext','2026-11-30 · 72.00');
 await expect(page.getByRole('region',{name:'项目占比'})).toContainText('32.0%');
 await expect(page.getByRole('region',{name:'模型占比'})).toHaveCount(0);
 await slider.press('Home');
 await expect(slider).toHaveAttribute('aria-valuetext','2026-11-01 · 58.00');
 await slider.hover({position:{x:5,y:18}});
 await slider.press('End');
 await page.getByRole('button',{name:'用量分析'}).click();
 await page.mouse.move(10,10);
 await dialog.screenshot({path:info.outputPath('usage-analysis.png')});
 const box=(await slider.boundingBox())!;
 const x=(slot:number)=>box.x+(slot+.5)*box.width/30;
 const y=box.y+box.height*.4;
 const clear=page.getByRole('button',{name:'清除选区'});
 await page.mouse.move(x(24),y);
 await page.mouse.down();
 await page.mouse.move(x(17),y,{steps:7});
 // Metrics update in place even before release. The surrounding bars stay put.
 await expect(page.getByRole('button',{name:/预估金额/})).toContainText('609.00');
 await page.mouse.up();
 await expect(slider).toHaveAttribute('aria-valuemax','30');
 await expect(page.getByText('已选 2026-11-18 至 2026-11-25')).toBeVisible();
 await expect(page.getByText('峰值 135.00 · 2026-11-24')).toBeVisible();
 await expect(page.getByRole('button',{name:/Token 总量/})).toContainText('913.5M');
 await expect(page.getByRole('button',{name:/分摊额度/})).toContainText('28 点');
 await expect(ranking).toContainText('194.88');
 await dialog.screenshot({path:info.outputPath('usage-selection.png')});
 const handle=slider.locator('[data-edge=end]');
 const grip=(await handle.boundingBox())!;
 expect(grip.width).toBeGreaterThanOrEqual(16);
 // Both edges remain draggable without a thick mark over the chart.
 expect(await slider.locator('[data-edge]').evaluateAll(edges=>
  edges.map(edge=>getComputedStyle(edge,'::before').content))).toEqual(['none','none']);
 await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2);
 await page.mouse.down();
 await page.mouse.move(grip.x+grip.width/2-box.width/30,grip.y+grip.height/2);
 await page.mouse.up();
 await expect(page.getByRole('button',{name:/预估金额/})).toContainText('481.00');
 await more.click();
 await expect(panel).toContainText('481.00');
 await panel.getByText('资料整理').click();
 await page.keyboard.press('Escape');
 await expect(clear).toBeVisible();
 await summary.getByText('已更新').click();
 await expect(clear).toHaveCount(0);
 await expect(slider).toHaveAttribute('aria-valuetext','2026-11-30 · 72.00');
 await expect(slider.locator('[data-muted=true]')).toHaveCount(0);
 await expect(page.getByText(/均值 .* · 30 天/)).toBeVisible();
 await dialog.screenshot({path:info.outputPath('usage-restored.png')});
 await slider.click({position:{x:5,y:15}});
 await clear.click();
 await expect(clear).toHaveCount(0);
 await page.getByRole('button',{name:/分摊额度/}).click();
 await expect(slider).toHaveAttribute('aria-valuetext','2026-11-30 · 6 点');
 await page.clock.setFixedTime(new Date('2026-11-30T12:00:00Z'));await page.getByRole('button',{name:/^时间范围/}).click();
 await page.getByRole('button',{name:'近 7 天'}).click();
 await expect(slider).toHaveAttribute('aria-valuemax','7');
 await page.getByRole('button',{name:'按小时'}).click();
 await expect(slider).toHaveAttribute('aria-valuetext','2026-11-30 17:00 · 1.5 点');
 await slider.press('ArrowLeft');
 await expect(slider).toHaveAttribute('aria-valuetext','2026-11-30 16:00 · 无记录');
 await slider.press('ArrowLeft');
 await slider.press('ArrowLeft');
 await expect(slider).toHaveAttribute('aria-valuetext','2026-11-30 14:00 · 1.5 点');
 await expect(slider).toHaveAttribute('aria-valuemax','72');
 await slider.press('Shift+End');
 await expect(page.getByRole('button',{name:/分摊额度/})).toContainText('3 点小时均值 1.5 点');
 await expect(page.getByText('已选 2026-11-30 14:00 至 2026-11-30 17:00')).toBeVisible();
 await slider.press('Escape');
 await expect(clear).toHaveCount(0);
 await expect(dialog).toBeVisible();
 await slider.press('Enter');
 await expect(clear).toBeVisible();
 await expect(page.getByRole('button',{name:'上一段时间'})).toBeEnabled();
 await page.clock.setFixedTime(new Date('2026-11-30T12:00:00Z'));await page.getByRole('button',{name:/^时间范围/}).click();
 await page.getByRole('button',{name:'近 30 天'}).click();
 await expect(slider).toHaveAttribute('aria-valuemax','72');
 await expect(clear).toHaveCount(0);
 await slider.press('Shift+Home');
 await expect(clear).toBeVisible();
 await page.getByRole('button',{name:'上一段时间'}).click();
 await expect(clear).toHaveCount(0);
 await expect(page.getByRole('button',{name:'下一段时间'})).toBeEnabled();
 await page.getByRole('button',{name:'下一段时间'}).click();
 await page.getByRole('button',{name:/预估金额/}).click();
 const hours=(await slider.boundingBox())!;
 await page.mouse.move(hours.x+hours.width*.60,hours.y+hours.height*.4);
 await page.mouse.down();
 await page.mouse.move(hours.x+hours.width*.76,hours.y-8,{steps:5});
 await page.mouse.up();
 // Releasing a captured drag outside the plot is not an outside click.
 await expect(clear).toBeVisible();
 const trend=page.getByRole('region',{name:'消耗趋势'});
 await dialog.screenshot({path:info.outputPath('usage-hourly-selected.png')});
 await page.evaluate(()=>{document.documentElement.dataset.theme='midnight';});
 await dialog.screenshot({path:info.outputPath('usage-hourly-selected-dark.png')});
 await trend.click({position:{x:2,y:2}});
 await expect(clear).toHaveCount(0);
 await page.getByRole('button',{name:/^时间范围/}).click();await expect(page.getByLabel('开始日期')).toHaveValue('2026-11-01');await page.keyboard.press('Escape');
 await expect(slider).toHaveAttribute('aria-valuemax','72');
 await dialog.screenshot({path:info.outputPath('usage-hourly.png')});
 await page.setViewportSize({width:390,height:844});
 await page.evaluate(()=>{document.documentElement.dataset.theme='light';});
 await page.clock.setFixedTime(new Date('2026-11-30T12:00:00Z'));await page.getByRole('button',{name:/^时间范围/}).click();
 await page.getByRole('button',{name:'近 7 天'}).click();
 await page.getByRole('button',{name:'按日'}).click();
 await page.getByRole('button',{name:/Token 总量/}).click();
 await expect(slider).toHaveAttribute('aria-valuemax','7');
 await expect(page.locator('.ci-analysis')).toBeVisible();
 expect(await page.locator('.codex-insights').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
 const status=page.locator('.ci-report-status');
 expect(await status.innerHTML()).not.toContain('/fixture/');
 expect(await status.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
 await page.screenshot({path:info.outputPath('usage-mobile.png')});
 const mobile=(await slider.boundingBox())!;
 const session=await page.context().newCDPSession(page);
 const point=(i:number)=>({x:mobile.x+(i+.5)*mobile.width/7,y:mobile.y+mobile.height/2});
 await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point(1)]});
 await session.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[point(4)]});
 await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
 await session.detach();
 await expect(page.getByText('已选 2026-11-25 至 2026-11-28')).toBeVisible();
 await expect(page.getByRole('button',{name:/Token 总量/})).toContainText('444M');
 expect(await page.locator('.codex-insights').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
 await page.screenshot({path:info.outputPath('usage-selection-mobile.png')});
 await page.getByRole('region',{name:'项目占比'}).scrollIntoViewIfNeeded();
 await expect(page.getByRole('region',{name:'项目占比'})).toBeInViewport();
 await page.getByRole('button',{name:'每日项目用量'}).click();
 await page.getByRole('button',{name:/^时间范围/}).click();await expect(page.getByLabel('开始日期')).toHaveValue('2026-11-24');await page.keyboard.press('Escape');
 await expect(page.getByRole('table',{name:'用量统计'})).toBeVisible();
 await expect(page.getByText('已选 2026-11-25 至 2026-11-28')).toBeVisible();
 await expect(page.locator('tr.ci-day')).toHaveCount(4);
 await page.screenshot({path:info.outputPath('usage-table-mobile.png')});
 await page.getByRole('button',{name:'用量分析'}).click();
 await expect(page.getByRole('button',{name:/Token 总量/})).toContainText('444M');
 await page.getByRole('button',{name:'清除选区'}).click();
});

test('analyzes a shared API wallet with sparse periods and switches to Token when prices are missing',async({page},info)=>{
 const groups=['行情分析','研发工具','文档管理','基础服务'];
 const rows=[1,2,4,6,9,12,15,21,23,27,28,30].flatMap((day,i)=>groups.map((project_name,j)=>{
  const date='2026-11-'+String(day).padStart(2,'0');
  const amount=[4,8,5,11,6,9,7,12,14,8,5,6][i]*[.45,.32,.14,.09][j];
  const tokens={total_tokens:Math.round(amount*10000)};
  const api_cost={amount,coverage:{covered:1,total:1}};
  return {date,cwd:'/work/'+project_name,project_name,tokens,models:[{model:['alpha','beta','gamma','beta'][j],api_cost,tokens,estimated_usd:999}]};
 }));
 await page.route('**/api/codex/environments/*/balance',route=>route.fulfill({json:{amount:102.08,status:'available',currency:'CNY',todayActualCost:4.21,origin:'https://example.invalid'}}));
 await page.route('**/api/codex/balance-groups/*/insights*',route=>{
  const hourly=route.request().url().includes('granularity=hour');
  const items=hourly?rows.map(row=>({...row,hour:row.date+'T08:00:00Z',models:row.models.map(m=>({...m,api_cost:undefined}))})):rows;
  return route.fulfill({json:{usage:{initialized:true,timezone:'UTC',rows:items,api_pricing:{currency:'CNY',today:{amount:6,date:'2026-11-30'}}}}});
 });
 await page.setViewportSize({width:1490,height:850});
 await page.goto('/tests/fixtures/usage-insights.html?api=1');
 await page.addStyleTag({url:'/src/index.css?direct'});
 await page.evaluate(()=>{document.documentElement.dataset.theme='light';});
 await page.getByRole('button',{name:'用量分析'}).click();
 await expect(page.getByRole('slider')).toHaveAttribute('aria-valuemax','12');
 await expect(page.getByRole('slider')).toHaveAttribute('aria-valuetext','2026-11-30 · 6.00');
 await expect(page.getByRole('button',{name:/重置卡|分摊额度/})).toHaveCount(0);
 await expect(page.getByRole('region',{name:'项目占比'})).toContainText('45.0%');
 await page.mouse.move(0,0);
 await page.getByRole('dialog',{name:'Usage'}).screenshot({path:info.outputPath('usage-api.png')});
 await page.getByRole('slider').click({position:{x:10,y:15}});
 await expect(page.getByRole('button',{name:/预估金额/})).toContainText('4.00');
 await expect(page.getByRole('button',{name:/Token 总量/})).toContainText('40K');
 await expect(page.getByText('已选 2026-11-01')).toBeVisible();
 await page.getByRole('button',{name:'按小时'}).click();
 await expect(page.getByRole('button',{name:/Token 总量/})).toHaveAttribute('aria-pressed','true');
 await expect(page.locator('.ci-metrics button')).toHaveCount(1);
 await expect(page.getByRole('button',{name:'清除选区'})).toHaveCount(0);
 await expect(page.getByRole('slider')).toHaveAttribute('aria-valuetext','2026-11-30 16:00 · 60K');
});

test('keeps totals, pagination and close together in the project ranking dialog',async({page},info)=>{
 const rows=Array.from({length:155},(_,i)=>{
  const metrics={tokens:{total_tokens:(155-i)*5995000}};
  return {date:'2026-11-30',cwd:'/project-'+i,...metrics,models:[{model:'model-'+i,...metrics}]};
 });
 await page.route('**/api/codex/**',route=>route.fulfill({json:route.request().url().includes('/insights')
  ?{usage:{rows,initialized:true,timezone:'UTC'}}:{account:{},resets:null}}));
 await page.goto('/tests/fixtures/usage-insights.html');
 await page.addStyleTag({url:'/src/index.css?direct'});
 await page.evaluate(()=>{document.documentElement.dataset.theme='light';});
 await page.getByRole('button',{name:'用量分析'}).click();
 await page.getByRole('button',{name:/Token 总量/}).click();
 const title='项目占比';
 await page.setViewportSize({width:1080,height:800});
 await page.getByRole('region',{name:title}).getByRole('button',{name:'查看全部 155 项'}).click();
 const dialog=page.getByRole('dialog',{name:title});
 const summary=dialog.getByText(/Token 总量.*155 项/);
 const next=dialog.getByRole('button',{name:'下一页'});
 const close=dialog.getByRole('button',{name:'关闭'+title});
 await expect(dialog.getByRole('heading')).toHaveCount(0);
 const controls=[summary,dialog.getByRole('button',{name:'上一页'}),next,close];
 const checkRow=async()=>{
  const centers=await Promise.all(controls.map(async item=>{
   const box=(await item.boundingBox())!;
   return box.y+box.height/2;
  }));
  expect(Math.max(...centers)-Math.min(...centers)).toBeLessThan(2);
 };
 await checkRow();
 await dialog.screenshot({path:info.outputPath(title+'-desktop.png')});
 await dialog.locator('.ci-share').last().scrollIntoViewIfNeeded();
 await expect(next).toBeInViewport();
 await next.click();
 await expect(dialog.locator('.ci-share').first()).toBeInViewport();
 await expect(dialog).toContainText('51 – 100');
 await page.setViewportSize({width:390,height:800});
 await checkRow();
 await dialog.screenshot({path:info.outputPath(title+'-mobile.png')});
 await page.setViewportSize({width:320,height:700});
 for(const control of controls) await expect(control).toBeInViewport();
 expect(await dialog.evaluate(node=>[node,node.querySelector('header')!].every(el=>el.scrollWidth<=el.clientWidth+1))).toBe(true);
 await close.click();
});

test('retains legacy interval shares when the full denominator is unavailable on mobile',async({page})=>{
 const date='2026-11-14', version='abcd'.repeat(6);
 const item=(name:string,points:number)=>{
  const metrics={estimated_usd:10,tokens:{input_tokens:100,cached_input_tokens:0,output_tokens:0,total_tokens:100}};
  return {...metrics,date,cwd:'/'+name,project_name:name,hour:date+'T09:00:00Z',
   models:[{...metrics,model:'fixture',actual_quota:points}]};
 };
 const offsets:string[]=[];
 await page.route('**/api/codex/**',route=>{
  const url=new URL(route.request().url());
  if(!url.pathname.endsWith('/insights'))return route.fulfill({json:{account:{email:'fixture@example.invalid',plan:'pro'},windows:[],resets:null}});
  const offset=url.searchParams.get('offset');
  if(offset)offsets.push(url.searchParams.get('version')??'');
  return route.fulfill({json:{usage:{
   initialized:true,partial:!!offset,timezone:'UTC',version,total_rows:2,next_offset:offset?null:1,
   quota_basis:'interval',quota_hours:[{hour:date+'T09:00:00Z',quota:15}],
   quota_range:{start:date+'T09:00:00Z',end:date+'T09:05:00Z',observed:15,unallocated:3,seconds:300,unallocated_reasons:{no_receipt:1,unknown_weight:2,pending:0,identity:0},gaps:3,gap_reasons:{gap:1,window:0,rollback:1,zero_shift:1,identity:0}},
   source_tokens:{platform:100,pending:100,external:null},rows:[offset?item('Bravo',2):item('Alpha',10)],
  }}});
 });
 await page.goto('/tests/fixtures/usage-insights.html');
 const project=page.getByRole('row').filter({has:page.getByText('/Bravo',{exact:true})});
 const amount=project.locator('td.ci-usage-cost');
 await expect(page.locator('.ci-report-status')).toContainText('数据不完整');
 await expect(amount).toHaveText('10.00 | 2 (5)');
 await page.getByLabel('搜索项目或目录').fill('Bravo');
 for(const unit of ['week','month','hour','total']){
  await page.getByLabel('统计维度').selectOption(unit);
  await expect(amount).toHaveText('10.00 | 2 (5)');
 }
 expect(offsets).toEqual([version,version,version]); // Calendar, filtered daily detail and hourly detail.
 await page.setViewportSize({width:390,height:844});
 await page.locator('.ci-report-status').getByText('采集详情').click();
 const details=page.getByRole('dialog',{name:'采集详情'});
 await expect(details).toContainText('未分摊 3.00');
 await expect(details).toContainText('缺少回执 1.00 · 估价依据不足 2.00');
 await expect(details).toContainText('采样超时 1 · 零读数重置时间后移 1 · 读数回退 1');
 await expect(details).toContainText('待确认 100');
 await expect(details).toContainText('平台外 未知');
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('rolls up historical and current superAgent paths with separate agent drilldown',async({page},info)=>{
 const date='2026-12-26';
 const row=(cwd:string,amount:number,id?:string,name?:string)=>{
  const metrics={estimated_usd:amount,actual_quota:amount/10,tokens:{input_tokens:amount*100,cached_input_tokens:0,output_tokens:0,total_tokens:amount*100}};
  return {date,hour:date+'T09:00:00Z',cwd,project_name:id?'superAgent':'work',super_agent:id?{id,name}:undefined,
   ...metrics,models:[{model:'fixture',...metrics}]};
 };
 const rows=[row('/workspaces/a',1,'a','网页 superAgent'),row('/tab-memory/a/artifacts',2,'a','网页 superAgent'),
  row('/workspaces/b',3,'b','QQ'),row('/workspaces/c',1,'c','企微'),row('/work',3)];
 await page.route('**/api/codex/**',route=>route.fulfill({json:route.request().url().includes('/insights')
  ?{usage:{rows,initialized:true,partial:true,quota_basis:'interval',timezone:'UTC'}}:{account:{plan:'pro'},windows:[],resets:null}}));
 await page.setViewportSize({width:1490,height:820});
 await page.goto('/tests/fixtures/usage-insights.html?sidebar');
 await page.addStyleTag({url:'/src/index.css?direct'});
 await page.evaluate(()=>document.documentElement.dataset.theme='light');
 const project=page.getByRole('row').filter({has:page.getByText('superAgent',{exact:true})});
 await expect(project).toContainText('3 agent');
 await expect(project.locator('.ci-usage-cost')).toContainText('7.00 | 0.7');
 await project.getByRole('button').click();
 const web=page.getByRole('row').filter({has:page.getByText('平台 / JIRA',{exact:true})});
 await expect(web.locator('.ci-usage-cost')).toContainText('3.00 | 0.3');
 await expect(page.getByText('网页 superAgent',{exact:true})).toHaveCount(0);
 await expect(page.getByText('QQ / QQ 机器人 / Demo',{exact:true})).toBeVisible();
 const bot=page.getByText('企微 / 运维平台群聊 / AI 运维平台',{exact:true});
 await expect(bot).toBeVisible();
 await expect(web.getByRole('button')).toHaveCount(0);
 await expect(page.getByText('fixture',{exact:true})).toHaveCount(0);
 await page.screenshot({path:info.outputPath('superagent-usage.png')});
 await page.setViewportSize({width:390,height:844});
 await expect(bot).toBeInViewport({ratio:1});
 expect(await bot.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
 await page.screenshot({path:info.outputPath('agents-mobile.png')});
 await page.getByLabel('搜索项目或目录').fill('jira');
 await expect(web).toBeVisible();
 await expect(bot).toHaveCount(0);
 await page.getByLabel('搜索项目或目录').fill('QQ');
 await expect(project.locator('.ci-usage-cost')).toContainText('3.00 | 0.3');
 await expect(page.getByText('平台 / JIRA',{exact:true})).toHaveCount(0);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test('opens cached account periods and reads only expanded dates without replaying historical pages',async({page},info)=>{
 const queries:string[]=[];
 const tokens={input_tokens:91,cached_input_tokens:5,output_tokens:9,reasoning_output_tokens:0,total_tokens:100};
 const row={tokens,actual_quota:1,estimated_usd:2};
 await page.route('**/api/codex/**',route=>{
  const url=new URL(route.request().url()),params=url.searchParams;
  if(!url.pathname.endsWith('/insights'))return route.fulfill({json:{account:{email:null,plan:'pro'},resets:null}});
  queries.push(url.search);
  const dimension=params.get('dimension');
  if(dimension){
    const detail={...row,requests:1,usd_coverage:{covered:1,total:1},usd_breakdown:{input:1,cache:0.2,output:0.8,reasoning:0}};
    return route.fulfill({json:{usage:{dimension,report_generated_at:'2026-12-26T13:00:00Z',
      rows:dimension==='project'?[{...detail,name:'fixture',cwd:'/fixture',children:[{...detail,name:'成员甲'}]}]:
        [{...detail,name:'成员甲',children:[{...detail,name:'研发工作台',cwd:'/workspace'}]}]}}});
  }
  const hourly=params.get('granularity')==='hour';
  const periods=params.get('view')==='periods';
  const rows=Array.from({length:periods?(hourly?1500:100):1},(_,n)=>{
   const dateTime=new Date(Date.parse('2026-12-25T16:00:00Z')-n*(hourly?3600000:86400000)).toISOString();
   return {...row,date:dateTime.slice(0,10),...hourly?{hour:dateTime}:{},...periods?{project_count:1}:{cwd:'/fixture',models:[{...row,model:'fixture-model'}]}};
  });
  return route.fulfill({json:{usage:{rows,initialized:true,report_generated_at:'2026-12-26T13:00:00Z',quota_basis:'interval',timezone:'UTC',...periods?{view:'periods'}:{}}}});
 });
 await page.goto('/tests/fixtures/usage-insights.html');
 await expect(page.getByText('/fixture',{exact:true})).toBeVisible();
 await page.getByLabel('统计维度').selectOption('hour');
 await expect(page.getByText('2026-12-26 00:00',{exact:true})).toBeVisible();
 await expect(page.getByText('/fixture',{exact:true})).toBeVisible();
 await expect(page.getByText(/部分项目的模型明细未返回/)).toHaveCount(0);
 expect(queries).toHaveLength(4);
 expect(queries.filter(q=>q.includes('view=periods'))).toHaveLength(2);
 expect(queries.filter(q=>q.includes('from=2026-12-25&to=2026-12-25'))).toHaveLength(2);
 await page.getByLabel('统计维度').selectOption('day');
 await expect(page.getByText('/fixture',{exact:true})).toBeVisible();
 await expect(page.locator('tr.ci-day')).toHaveCount(10);
 await page.getByLabel('统计维度').selectOption('hour');
 await expect(page.getByText('2026-12-26 00:00',{exact:true})).toBeVisible();
 await expect(page.locator('tr.ci-day')).toHaveCount(10);
 expect(queries).toHaveLength(4);
 const ms=Date.parse('2026-12-25T16:00:00Z');
 expect(queries.at(-1)).toContain('granularity=hour&start_ms='+ms+'&end_ms='+ms);
 await page.getByLabel('展开顺序').selectOption('user-project');
 await page.getByRole('button',{name:'展开 成员甲'}).click();
 await expect(page.getByText('研发工作台',{exact:true})).toBeVisible();
 expect(queries.at(-1)).toContain('dimension=user&secondary=project&granularity=hour');
 await page.getByLabel('统计维度').selectOption('day');
 await page.setViewportSize({width:1560,height:860});
 await page.emulateMedia({colorScheme:'light'});
 await page.getByLabel('展开顺序').selectOption('user-project');
 await page.getByRole('button',{name:'展开 成员甲'}).click();
 await expect(page.getByText('研发工作台',{exact:true})).toBeVisible();
 await expect(page.getByLabel('展开顺序').locator('option')).toHaveCount(2);
 await expect(page.locator('tr.ci-day')).toHaveCount(10);
 expect(queries.at(-1)).toContain('dimension=user&secondary=project');
 await page.locator('.ci-section').screenshot({path:info.outputPath('daily-users.png')});
});

test('hourly analysis renders all 2130 periods without requesting 7439 project rows',async({page},info)=>{
 const hourlyRequests:string[]=[];
 const metrics={tokens:{total_tokens:1000},estimated_usd:1,actual_quota:0.1};
 const rows=Array.from({length:2130},(_,i)=>{
  const hour=new Date(Date.UTC(2026,11,10)-i*3600000).toISOString();
  return {...metrics,date:hour.slice(0,10),hour,project_count:4};
 });
 await page.route('**/api/codex/**',route=>{
  const url=new URL(route.request().url());
  if(!url.pathname.endsWith('/insights'))return route.fulfill({json:{account:{},resets:null}});
  const hourly=url.searchParams.get('granularity')==='hour';
  if(hourly)hourlyRequests.push(url.search);
  const periods=url.searchParams.get('view')==='periods';
  const detail={...metrics,date:'2026-12-10',cwd:'/project',models:[{...metrics,model:'test'}]};
  const offset=Number(url.searchParams.get('offset')??0);
  if(url.searchParams.get('view')==='rankings')return route.fulfill({json:{usage:{view:'rankings',rows:[
   {kind:'project',key:'project',label:'project',path:'/project',last_active_ms:Date.parse('2026-12-09T20:34:45Z'),tokens:145000,amount:145,quota:14.5},
  ]}}});
  const count=offset?100:5000;
  const total=7439;
  return route.fulfill({json:{usage:{initialized:true,timezone:'UTC',quota_basis:'interval',partial:false,
   ...hourly&&periods?{view:'periods',rows,total_rows:rows.length,rankings:[
    {kind:'project',key:'project',label:'全时段项目',last_active_ms:Date.parse('2026-12-10T00:42:49Z'),tokens:2130000,amount:2130,quota:213},
   ]}:hourly?{
    rows:Array.from({length:Math.min(count,total-offset)},(_,j)=>({...detail,hour:rows[(j+offset)%rows.length].hour})),
    version:'a'.repeat(24),total_rows:total,next_offset:offset+count<total?offset+count:null
   }:{rows:[detail]}}}});
 });
 await page.goto('/tests/fixtures/usage-insights.html');
 await page.getByRole('button',{name:'用量分析'}).click();
 const slider=page.getByRole('slider');
 await expect(slider).toHaveAttribute('aria-valuemax','1');
 const start=Date.now();
 await page.getByRole('button',{name:'按小时'}).click();
 await expect(page.locator('.ci-average')).toContainText('2130 小时');
 console.log('Hourly chart ms',Date.now()-start,'requests',hourlyRequests.length);
 await expect(page.getByRole('region',{name:'模型占比'})).toHaveCount(0);
 await expect(page.getByRole('region',{name:'项目占比'})).toContainText('全时段项目');
 await page.addStyleTag({url:'/src/index.css?direct'});
 await page.evaluate(()=>{document.documentElement.dataset.theme='light';});
 const shares=page.getByRole('region',{name:'项目占比'});
 await expect(shares.getByText('活跃时间')).toBeVisible();
 await expect(shares.locator('time')).toHaveText('12-10 08:42');
 expect(hourlyRequests).toEqual(['?granularity=hour&view=periods&include_rankings=true']);
 await page.getByRole('button',{name:/Token 总量/}).click();
 await expect(slider).toHaveAttribute('aria-valuetext',/1K/);
 await page.clock.setFixedTime(new Date('2026-12-10T12:00:00Z'));await page.getByRole('button',{name:/^时间范围/}).click();
 await page.getByRole('button',{name:'近 7 天'}).click();
 await expect(page.locator('.ci-average')).toContainText('145 小时');
 await expect(page.getByRole('button',{name:'查看项目占比'})).toHaveCount(0);
 await expect(page.getByRole('region',{name:'项目占比'})).toContainText('100.0%');
 await expect(shares.locator('time')).toHaveText('12-10 04:34');
 await expect(shares.locator('time')).toHaveAttribute('title','2026-12-10 04:34:45');
 for(const width of [1440,390]){
  await page.setViewportSize({width,height:850});
  await expect(shares.locator('time')).toBeVisible();
  expect(await shares.locator('.ci-share').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await shares.screenshot({path:info.outputPath('activity-'+width+'.png')});
 }
 expect(hourlyRequests).toHaveLength(2);
 expect(hourlyRequests[1]).toContain('view=rankings');
});

test('hourly amounts remain visible with gaps and a partial history',async({page},info)=>{
 const rows=Array.from({length:76},(_,i)=>{
  const hour=new Date(Date.UTC(2026,10,1,i)).toISOString();
  return {date:hour.slice(0,10),hour,cwd:'/fixture',tokens:{total_tokens:i*2000},estimated_usd:i===75?54.44:Math.round(10+65*(1+Math.sin(i/3))),
   usd_coverage:{covered:1,total:i===75?2:1},
   ...(i===74?{usd_references:[{model:'gpt-5.3-codex',reason:'spark',requests:1,amount:2}]}:{})};
 }).filter((_,i)=>i%10!==3&&i!==73);
 await page.route('**/api/codex/**',route=>route.fulfill({json:route.request().url().includes('/insights')
  ?{usage:{initialized:true,partial:true,timezone:'UTC',quota_range:{gaps:142},rows}}
  :{account:{plan:'pro'},resets:null}}));
 await page.setViewportSize({width:1490,height:850});
 await page.goto('/tests/fixtures/usage-insights.html');
 await page.addStyleTag({url:'/src/index.css?direct'});
 await page.getByRole('button',{name:'用量分析'}).click();
 await page.getByRole('button',{name:'按小时'}).click();
 const slider=page.getByRole('slider');
 await expect(slider).toHaveAttribute('aria-valuemax','72');
 await expect(slider).toHaveAttribute('aria-valuetext',/54.44 · 仅已计价部分/);
 const trend=page.getByRole('region',{name:'消耗趋势'});
 for(const width of [1490,390]){
  await page.setViewportSize({width,height:850});
  await expect(slider.getByText('54.44',{exact:true})).toBeVisible();
  expect(await trend.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
  await trend.screenshot({path:info.outputPath('usage-'+width+'.png')});
 }
 await slider.press('ArrowLeft');
 await expect(slider).toHaveAttribute('aria-valuetext',/含参考估价/);
 await slider.press('ArrowLeft');
 await expect(slider).toHaveAttribute('aria-valuetext',/无记录/);
 await page.getByRole('button',{name:'上一段时间'}).click();
 await expect(slider).toHaveAttribute('aria-valuemax','4');
});

test('replaces the startup loading state automatically when the account report is published',async({page})=>{
 let ready=false;
 await page.route('**/api/codex/**',route=>route.fulfill({json:route.request().url().includes('/insights')
  ? {usage:ready
   ? {initialized:true,partial:false,timezone:'UTC',rows:[{date:'2026-11-30',cwd:'/restored',tokens:{total_tokens:12}}]}
   : {report_pending:true,initialized:false,partial:true,timezone:'UTC',rows:[]}}
  : {account:{},resets:null}}));
 await page.goto('/tests/fixtures/usage-insights.html');
 const loading=page.getByText('统计数据加载中…',{exact:true});
 await expect(loading).toBeVisible();
 await expect(page.getByText('所选范围暂无用量记录')).toHaveCount(0);
 await page.setViewportSize({width:390,height:844});
 await expect(loading).toBeVisible();
 ready=true;
 await expect(page.getByText('/restored',{exact:true})).toBeVisible({timeout:12000});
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
 await page.goto('/tests/fixtures/usage-insights.html');
 await page.addStyleTag({url:'/src/index.css?direct'});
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

test('keeps yesterday expanded on a today-only patch and reloads it for a late correction',async({page})=>{
 const days=['2026-12-28','2026-12-27'];
 const versions=['a','b','c'].map(s=>s.repeat(24));
 const details:string[]=[];
 const bases:(string|null)[]=[];
 let tick=0;
 await page.route('**/api/codex/**',route=>{
  const url=new URL(route.request().url()),p=url.searchParams;
  if(!url.pathname.endsWith('/insights'))return route.fulfill({json:{account:{},resets:null}});
  const facts={tokens:{input_tokens:95,cached_input_tokens:5,output_tokens:5,total_tokens:100},estimated_usd:2};
  const meta={initialized:true,timezone:'UTC',report_generated_at:days[0]+'T01:0'+tick+':00Z',quota_basis:'interval'};
  if(p.get('view')==='periods'){
   bases.push(p.get('since'));
   const dates=tick?[days[tick-1]]:days;
   return route.fulfill({json:{usage:{...meta,view:'periods',version:versions[tick],total_rows:dates.length,
     ...tick?{base_version:versions[tick-1],replace_dates:dates,full_rows:2}:{},
     rows:dates.map(date=>({...facts,date,project_count:1}))}}});
  }
  const date=p.get('from')!;
  details.push(date);
  const cwd=date===days[0]?'/today-'+tick:tick===2?'/corrected':'/yesterday';
  return route.fulfill({json:{usage:{...meta,dimension:'project',rows:[{...facts,cwd,name:'Project',actual_quota:null,usd_coverage:{covered:1,total:1},requests:1}]}}});
 });
 await page.goto('/tests/fixtures/usage-insights.html');
 await expect(page.getByText('/today-0',{exact:true})).toBeVisible();
 await page.locator('tr.ci-day').filter({hasText:days[1]}).locator('button').first().click();
 await expect(page.getByText('/yesterday',{exact:true})).toBeVisible();
 for(tick=1;tick<=2;tick++){
  await page.getByRole('button',{name:'刷新缓存'}).click();
  await expect(page.getByText('/today-1',{exact:true})).toBeVisible();
  await expect(page.getByText(tick===1?'/yesterday':'/corrected',{exact:true})).toBeVisible();
 }
 expect(bases).toEqual([null,...versions.slice(0,2)]);
 expect(details).toEqual([...days,...days]);
});

test('aligns short and fractional quotas and grades usage without bold totals',async({page},info)=>{
 const rows=[3,22,56.2959].map((quota,i)=>{
  const input=[150_000,155_000_000,2_110_000_000][i];
  return {date:'2026-12-1'+i,cwd:'/workspace/team',project_name:'team',actual_quota:quota,
   estimated_usd:[3.13,376.20,1258.71][i],usd_breakdown:{input:10,cache:2,reasoning:0.1,output:1},
   tokens:{input_tokens:input,cached_input_tokens:input*[0.02,0.65,0.98][i],reasoning_output_tokens:12000,output_tokens:33000,total_tokens:input+33000}};
 });
 await page.route('**/api/codex/**',route=>route.fulfill({json:route.request().url().includes('/insights')
  ?{usage:{rows,initialized:true,partial:false,quota_basis:'interval',timezone:'UTC'}}
  :{account:{plan:'pro'},windows:[],resets:null}}));
 await page.setViewportSize({width:1548,height:850});
 await page.goto('/tests/fixtures/usage-insights.html');
 await page.addStyleTag({url:'/src/index.css?direct'});
 const table=page.getByRole('table',{name:'用量统计'});
 const days=table.locator('tr.ci-day');
 await expect(days).toHaveCount(3);
 await page.evaluate(()=>document.fonts.ready);
 for(const theme of ['light','midnight']){
  await page.evaluate(t=>document.documentElement.dataset.theme=t,theme);
  await table.screenshot({path:info.outputPath('amounts-'+theme+'.png')});
  const totals=days.locator('.ci-usage-total');
  await expect(totals.first()).toHaveCSS('font-weight','400',{timeout:1500});
  const amounts=days.locator('.ci-usage-cost > div > :first-child');
  await expect(amounts.first()).toHaveCSS('font-weight','400');
  const quotas=days.locator('.ci-usage-cost > div > :nth-child(3)');
  await expect(quotas).toHaveText(['56.3','22','3']);
  const rates=days.locator('.ci-rate');
  await expect(rates).toHaveCount(3);
  await expect(rates.first().locator('[data-metric-value]')).toHaveAttribute('style',/--usage-low/);
  await expect(rates.last().locator('[data-metric-value]')).toHaveAttribute('style',/--usage-high/);
  await expect(amounts.first().locator('[data-metric-value]')).toHaveAttribute('style',/--usage-high/);
  for(const column of [amounts,quotas,rates]){
   expect(new Set(await column.evaluateAll(nodes=>nodes.map(el=>getComputedStyle(el).color))).size).toBe(1);
   expect(new Set(await column.evaluateAll(nodes=>nodes.map(el=>getComputedStyle(el.querySelector('[data-metric-value]')!).color))).size).toBe(3);
  }
  const edges=await quotas.evaluateAll(nodes=>nodes.map(el=>{
   const range=document.createRange();range.selectNodeContents(el);
   const bar=el.previousElementSibling!.getBoundingClientRect();
   return {bar:bar.left,gap:range.getBoundingClientRect().left-bar.right};
  }));
  for(const edge of edges){
   expect(Math.abs(edge.bar-edges[0].bar)).toBeLessThan(1);
   expect(edge.gap).toBeGreaterThanOrEqual(0);
   expect(edge.gap).toBeLessThanOrEqual(5);
  }
 }
});
