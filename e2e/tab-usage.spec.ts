import {registerStatisticsCodec} from '../server/src/db/statistics-storage';
import {seedConversation} from './session-fixture';
import {attachStatistics,statisticsSchema} from '../server/src/db/statistics-database';
import {expect,test} from '@playwright/test';
import {createHash} from 'node:crypto';
import {mkdirSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';

test('shows lifetime usage with children after tab changes and reload',async({page})=>{
  const root=join(process.cwd(),'.test-data/e2e'),path=join(root,'tab-usage-project');
  mkdirSync(path,{recursive:true});
  const auth=await(await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  })).ok()).toBeTruthy();
  const {project}=await(await page.request.post('/api/projects',{data:{name:'专项用量',path}})).json();
  const create=async()=>{
    const response=await seedConversation(page, project.id);
    expect(response.ok()).toBeTruthy();
    return (await response.json()).session.id as string;
  };
  const parent=await create(),child=await create(),independent=await create();
  const nativeParent='019ff001-aaab-7aab-8aab-aaaaaaaaaaaa',nativeChild='019ff001-aaac-7aac-8aac-aaaaaaaaaaaa';
  const now=new Date().toISOString();
  const Database=createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db=new Database(join(root,'agentmanager.db'));
  try {
    const bind=db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=?,parent_session_id=? WHERE id=?');
    registerStatisticsCodec(db);
    attachStatistics(db);
    for(const [id,native,ancestor,tokens,amount] of [
      [parent,nativeParent,null,4000000,22.5],
      [child,nativeChild,parent,2000000,12.5],
    ] as const){
      bind.run('codex',native,ancestor,id);
      const key=createHash('sha256').update(JSON.stringify(['codex','native',native])).digest('hex').slice(0,32);
      const totals=db.prepare(`INSERT OR REPLACE INTO ${statisticsSchema(db,key)}.session_statistics_sources VALUES(?,?,?,'native',100,'fixture',0,0,'','','',0,1,1,'null','{}',?)`);
      totals.run(key,'codex',native,JSON.stringify({native_id:native,status:'complete',reasons:[],revision:1,observed_at:now,
        totals:{tokens:{total_tokens:tokens},requests:2,tool_calls:0,tool_rounds:0,cost:{amount,unit:'credits',complete:true}}}));
      db.prepare(`INSERT INTO ${statisticsSchema(db,key)}.session_statistics_events VALUES(?,? ,?,1,'native',NULL,?)`).run(key,'event',new Date(Date.parse(now)-1000).toISOString(),JSON.stringify({action:'compact',state:'completed'}));
      const insert=db.prepare(`INSERT INTO ${statisticsSchema(db,key)}.session_statistics_requests VALUES(?,?,'generation',0,NULL,0,?)`);
      for(const [index,at] of [now,new Date(Date.parse(now)-86400000).toISOString()].entries()){
        insert.run(key,'receipt-'+index,JSON.stringify({id:'receipt-'+index,at,
          tokens:{input_tokens:tokens/2-(index?100:200),cached_input_tokens:index?1000000:0,output_tokens:index?100:200,total_tokens:tokens/2},
          cost:{amount:index===0?10:amount-10,unit:'credits',complete:true}}));
      }
    }
  } finally {db.close();}
  expect(await(await page.request.get(`/api/sessions/${independent}/tab-usage`)).json()).toEqual({usage:null});
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{
    terminalInstances:[{id:parent,label:'专项父 agent',customLabel:'UI'},{id:child,label:'专项子 agent'},{id:independent,label:'独立标签'}],
    activeTerminalId:parent,explorerInstances:[],hiddenSessionIds:[],
  }}});
  await page.goto('/');
  const total=page.getByLabel('agent 累计用量').filter({visible:true});
  await expect(total).toHaveText('agent 累计 1.40');
  await total.click();
  const insights=page.getByRole('dialog',{name:'agent 用量分析'});
  await expect(insights.getByRole('button',{name:/^agent(筛选)?$/})).toHaveCount(0);
  await expect(insights.getByRole('table',{name:'用量分布'}).locator('.ri-sum')).toContainText('6M');
  await expect(insights.getByRole('table',{name:'用量分布'}).locator('.ri-sum')).toContainText('1.4');
  await insights.getByRole('button',{name:'今天',exact:true}).click();
  await expect(insights.getByRole('table',{name:'用量分布'}).locator('.ri-sum')).toContainText('3M');
  await expect(insights.getByRole('table',{name:'用量分布'}).locator('.ri-sum')).toContainText('0.8');
  await expect(insights.getByRole('table',{name:'用量分布'}).locator('.ri-sum')).not.toContainText('6M');
  await expect(insights).not.toContainText('当前 agent');
  await expect(insights).not.toContainText('agent 用量分析');
  await expect(insights).not.toContainText('数据覆盖');
  await expect(insights.locator('header').getByRole('group',{name:'分析主题'})).toBeVisible();
  await expect(insights.getByRole('button',{name:/^(项目|项目筛选|引擎筛选)$/})).toHaveCount(0);
  await expect(insights.getByRole('button',{name:'Provider筛选'})).toBeDisabled();
  await expect(insights.getByRole('button',{name:/^(原生会话|来源)(筛选)?$/})).toHaveCount(0);
  const filters=await insights.locator('header').boundingBox();
  expect((await insights.locator('.ri-dual').boundingBox())!.y-filters!.y-filters!.height).toBeLessThan(12);
  await expect(insights.getByRole('table',{name:'用量分布'})).not.toContainText(nativeParent.slice(0,8));
  await expect(insights.getByRole('button',{name:/^(性能|可靠性|吞吐)$/})).toHaveCount(0);
  const dimensions=insights.getByRole('group',{name:'分组维度'});
  let regroupReads=0;
  page.on("request", request=>{if(new URL(request.url()).pathname.endsWith("/upstreams/insights"))regroupReads++});
  await dimensions.getByRole('button',{name:'Agent'}).click();
  await expect.soft(insights.getByRole('table',{name:'用量分布'})).toContainText(/codex/i,{timeout:1500});
  expect(regroupReads).toBe(0);
  await expect(insights.getByRole('button',{name:'全周期',exact:true})).toBeVisible();
  await insights.getByRole('button',{name:'全周期',exact:true}).click();
  await expect(insights.getByRole('table',{name:'用量分布'}).locator('.ri-sum')).toContainText('6M');
  await expect(insights.getByRole('table',{name:'用量分布'})).toContainText(/codex/i);
  await insights.getByRole('button',{name:'今天',exact:true}).click();
  await insights.getByRole('button',{name:'轨迹',exact:true}).click();
  const timeline=insights.getByRole('region',{name:'agent 轨迹'});
  await expect(timeline).toContainText('2M');
  await expect(timeline).not.toContainText('6M');
  await expect(insights.getByRole('button',{name:'对比上期'})).toHaveCount(0);
  await expect(timeline.getByRole('slider')).toHaveCount(0);
  await insights.getByRole('button',{name:'全周期',exact:true}).click();
  const graph=timeline.getByRole('slider');
  await expect(graph).toHaveAttribute('aria-valuemax','2');
  await expect(graph).toContainText('输入 Token');
  await expect(graph).toContainText('缓存率');
  await expect(graph.locator('.ri-ticks span').first()).toHaveText(/\d\d:\d\d:\d\d/);
  await expect(timeline.locator('.ri-sample')).not.toContainText('第 ');
  const box=(await graph.boundingBox())!;
  const zoomed=page.waitForResponse(response=>{
    const url=new URL(response.url());
    return url.pathname.endsWith('/upstreams/insights') && url.searchParams.get('timeline')==='1'
      && url.searchParams.get('from')===String(Date.parse(now)-86400000) && response.ok();
  });
  await page.mouse.move(box.x+box.width-1,box.y+10);
  await page.mouse.down();
  await page.mouse.move(box.x+1,box.y+10,{steps:5});
  await page.mouse.up();
  await zoomed;
  await expect(graph).toHaveAttribute('aria-valuemax','2');
  await expect(insights.getByText(/还原缩放/)).toHaveCount(0);
  expect((await graph.boundingBox())!.y).toBeCloseTo(box.y,0);
  const restored=page.waitForResponse(response=>{
    const url=new URL(response.url());
    return url.pathname.endsWith('/upstreams/insights') && url.searchParams.get('timeline')==='1'
      && url.searchParams.get('from')==='0' && response.ok();
  });
  await page.keyboard.press('Escape');
  await restored;
  await expect(insights).toBeVisible();
  await graph.press('ArrowLeft');
  await expect(graph).toHaveAttribute('aria-valuenow','1');
  await expect(timeline.locator('.ri-sample')).toContainText('缓存输入 1M');
  await timeline.getByRole('button',{name:'压缩',exact:true}).click();
  await expect(graph).toHaveAttribute('aria-valuenow','2');
  await expect(timeline.locator('.ri-sample')).toContainText('缓存输入 1M → 0');
  await expect(insights.getByText(/输入最大下降|缓存率最大回落|费用最大增加/)).toHaveCount(0);
  await expect(graph.getByText('50%',{exact:true})).toBeVisible();
  await timeline.getByRole('button',{name:/请求明细/}).click();
  await graph.press('Home');
  await expect(timeline.locator('.ri-mark-selected')).toContainText('1M');
  await timeline.getByRole('table',{name:'轨迹请求明细'}).locator('tbody tr').first().hover();
  await expect(graph).toHaveAttribute('aria-valuenow','2');
  await page.setViewportSize({width:390,height:844});
  await expect(graph).toBeInViewport();
  const mobile=timeline.locator('.ri-trace-table');
  for(const width of [390,320]){
    await page.setViewportSize({width,height:844});
    await insights.screenshot({path:test.info().outputPath('trace-'+width+'.png')});
    expect(await graph.evaluate(el=>el.clientWidth/el.parentElement!.clientWidth)).toBeGreaterThan(0.72);
    await expect(mobile.getByRole('columnheader')).toHaveText(['时间','金额','总 Token','缓存率']);
    expect(await mobile.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await timeline.getByRole('button',{name:/事件/}).first().click();
    expect(await mobile.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await timeline.getByRole('button',{name:/请求明细/}).click();
  }
  const denseRoute='**/api/agent-management/upstreams/insights?**';
  await page.route(denseRoute, async route=>{
    const original=await route.fetch();
    const report=await original.json();
    const calls=Array.from({length:12785},(_,i)=>{
      const input=5000+Math.round(170000*(i%371)/371);
      const read=i%72?input-1200:0;
      return {at:Date.parse(now)-(12784-i)*200000,model:'example-model',segment:1+Math.floor(i/500),
        input,read,fresh:input-read,output:1000,unit:'USD',cost:i%90?0.1:1.9};
    });
    const events=Array.from({length:126},(_,i)=>({kind:'compact',at:calls[100*i].at}));
    await route.fulfill({response:original,json:{...report,timeline:{calls,events,limited:false}}});
  });
  await insights.getByRole('button',{name:'刷新',exact:true}).click();
  await expect(graph).toHaveAttribute('aria-valuemax','12785');
  await timeline.getByRole('button',{name:/事件/}).first().click();
  for(const width of [320,393]){
    await page.setViewportSize({width,height:844});
    await expect(timeline.locator('.ri-trace-caption')).toContainText('均值');
    await insights.screenshot({path:test.info().outputPath('dense-'+width+'.png')});
    expect(await timeline.evaluate(e=>e.scrollWidth-e.clientWidth)).toBeLessThanOrEqual(1);
    const layout=await timeline.evaluate(e=>{
      const bounds=(s:string)=>e.querySelector(s)!.getBoundingClientRect();
      return [bounds('.ri-trace-caption').top-bounds('.ri-sample').bottom,
        bounds('.ri-axis-col.hit span').top-bounds('.ri-trace-caption').bottom,
        bounds('.ri-phone-events').height];
    });
    expect(layout[0]).toBeGreaterThan(0);
    expect(layout[1]).toBeGreaterThan(0);
    expect(layout[2]).toBeGreaterThan(120);
    await graph.press('Home');
    await graph.press('ArrowRight');
    await expect(graph).toHaveAttribute('aria-valuenow','2');
  }
  await page.unroute(denseRoute);
  await page.setViewportSize({width:1280,height:850});
  await insights.getByRole('button',{name:'用量',exact:true}).click();
  await expect(insights.getByRole('table',{name:'用量分布'})).toBeVisible();
  await insights.getByRole('button',{name:'关闭agent 用量分析'}).click();
  await expect(total).toHaveText('agent 累计 1.40');
  await expect(total).toHaveAttribute('title',/6,000,000 tokens/);
  await page.reload();

  await expect(total).toHaveText('agent 累计 1.40');
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'发送选项',exact:true}).click();
  await expect(total).toBeVisible();
  await expect(page.getByRole('button',{name:'当前 agent 今日用量'})).toHaveCount(0);
  await expect(total).toBeInViewport({ratio:1});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBeTruthy();
});
