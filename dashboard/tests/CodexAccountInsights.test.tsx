import {reading} from './metric-reading';
import {render,screen,fireEvent,within} from '@testing-library/react';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {afterEach,it,expect,vi} from 'vitest';
import {usagePercent,readAccountPages} from '../src/components/usage-report-data';
import {useProviderUsage,type Usage,type UsageResponse} from '../src/components/ProviderUsageReport';
import type {AccountStatus} from '../src/components/codex-account-status';
import {CodexAccountInsights} from '../src/components/CodexAccountInsights';
import {fetchJSON} from '../src/lib/api';
vi.mock('../src/lib/api',()=>({fetchJSON:vi.fn()}));
afterEach(()=>{
 vi.restoreAllMocks();
 sessionStorage.clear();
});
type RankingFixture={usage:{view:'rankings';rows:import('../../server/src/shared/account-metrics').UsageRank[]}};
type ReportFixture=Pick<UsageResponse,'sources'>&{
 usage:Pick<Usage,'rows'>&Partial<Omit<Usage,'rows'|'progress'>>&{
  progress?:Partial<NonNullable<Usage['progress']>>;
 };
};
function mockReport(report:ReportFixture|((path:string)=>{usage:ReportFixture['usage']|RankingFixture['usage']}),account:AccountStatus={account:{email:null,plan:null},resets:null}){
 vi.mocked(fetchJSON).mockImplementation(async path=>{
  const endpoint=path.split('?')[0];
  if(endpoint.split('?')[0].endsWith('/insights'))return typeof report==='function'?report(path):report;
  if(endpoint.endsWith('/reset-credits'))return account;
  throw new Error('Unexpected account request '+path);
 });
}
const status=(usedPercent:number,availableCount:number,resetsAt:number)=>({
 account:{email:'fixture@example.invalid',plan:'pro'},
 windows:[{usedPercent,windowDurationMins:10080,resetsAt}],
 resets:{availableCount,credits:null},
});

it('shows the just-probed quota, reset time and card count after confirming one redemption',async()=>{
 const calls=vi.mocked(fetchJSON);
 calls.mockClear();
 const confirm=vi.spyOn(window,'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
 calls.mockImplementation(async(url)=>{
  if(url.split('?')[0].endsWith('/insights'))return {usage:{rows:[],timezone:'UTC'}};
  if(url.endsWith('/redeem'))return {outcome:'reset',refreshed:true,status:status(0,1,1900000000)};
  return status(98,2,1899000000);
 });
 const client=new QueryClient();
 const invalidate=vi.spyOn(client,'invalidateQueries');
 render(<QueryClientProvider client={client}><CodexAccountInsights id="reset-snapshot" name="Fixture"/></QueryClientProvider>);
 fireEvent.click(await screen.findByRole('button',{name:'重置卡 (2)'}));
 expect(screen.getByText(reading('剩余 2.00%'))).toBeVisible();
 fireEvent.click(screen.getByRole('button',{name:'重置额度'}));
 expect(calls.mock.calls.some(([url])=>url.endsWith('/redeem'))).toBe(false);
 fireEvent.click(screen.getByRole('button',{name:'重置额度'}));
 expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('fixture@example.invalid'));
 expect(await screen.findByText(reading('剩余 100.00%'))).toBeVisible();
 expect(screen.getByText('重置 2030-03-18 01:46:40')).toBeVisible();
 expect(screen.getByRole('button',{name:'重置卡 (1)'})).toBeVisible();
 expect(screen.getByRole('status')).toHaveTextContent('额度已重置。 额度与卡片已更新。');
 expect(invalidate).toHaveBeenCalled();
 const redemptions=calls.mock.calls.filter(([url])=>url.endsWith('/redeem'));
 expect(redemptions).toHaveLength(1);
 expect(JSON.parse(String(redemptions[0][1]?.body))).toEqual({expected_email:'fixture@example.invalid',request_id:expect.any(String)});
});

it('reuses the same request after an uncertain result, including after reopening the dialog',async()=>{
 const calls=vi.mocked(fetchJSON);
 calls.mockClear();
 const confirm=vi.spyOn(window,'confirm').mockReturnValue(true);
 let redeemCount=0;
 calls.mockImplementation(async(url)=>{
  if(url.split('?')[0].endsWith('/insights'))return {usage:{rows:[],timezone:'UTC'}};
  if(url.endsWith('/redeem'))return {
   outcome:++redeemCount===1?'unknown':'alreadyRedeemed',refreshed:true,status:status(0,0,1900000000),
  };
  return status(98,1,1899000000);
 });
 const client=new QueryClient();
 const dialog=()=> <QueryClientProvider client={client}><CodexAccountInsights id="reset-uncertain" name="Fixture"/></QueryClientProvider>;
 const initial=render(dialog());
 fireEvent.click(await screen.findByRole('button',{name:'重置卡 (1)'}));
 fireEvent.click(screen.getByRole('button',{name:'重置额度'}));
 expect(await screen.findByText(/尚未确认重置结果/)).toBeVisible();
 initial.unmount();
 render(dialog());
 fireEvent.click(await screen.findByRole('button',{name:'重置卡 (0)'}));
 fireEvent.click(screen.getByRole('button',{name:'核对重置结果'}));
 expect(await screen.findByText(/已确认这次重置成功/)).toBeVisible();
 expect(screen.getByRole('button',{name:'重置额度'})).toBeDisabled();
 const redemptions=calls.mock.calls.filter(([url])=>url.endsWith('/redeem'));
 expect(redemptions).toHaveLength(2);
 expect(redemptions[1][1]?.body).toBe(redemptions[0][1]?.body);
 expect(confirm).toHaveBeenCalledOnce();
});

it.each([
 [{balance:'1250.075',unlimited:false},false,'1250.08'],
 [{balance:'0',unlimited:false},false,'0.00'],
 [{balance:null,unlimited:true},false,'不限量'],
 [{balance:'35.25',unlimited:false},true,'35.25（上次）'],
 [undefined,false,'未提供'],
])('shows upstream credit balance in the quota header (%j)',async(usageCredits,stale,display)=>{
 vi.mocked(fetchJSON).mockImplementation(async path=>path.split('?')[0].endsWith('/insights')
  ? {usage:{rows:[],timezone:'UTC'}}
  : {account:{email:'fixture@example.invalid',plan:'pro'},windows:[{usedPercent:39,windowDurationMins:10080,resetsAt:null}],usageCredits,stale,resets:null});
 render(<QueryClientProvider client={new QueryClient()}><CodexAccountInsights id="credit-fixture" name="Fixture"/></QueryClientProvider>);
 const weekly=(await screen.findByText('周额度')).closest('section')!;
 expect(weekly).toHaveTextContent('剩余 61.00%');
 const balance=within(weekly).getByTitle('Codex 消费 Credits 余额');
 const number=balance.querySelector<HTMLElement>('[data-metric-value]');
 if(usageCredits?.balance!=null) {
  expect(number?.style.color).toContain(display==='1250.08'?'--usage-low':'--usage-high');
  expect(number?.textContent).toBe(display.replace('（上次）',''));
 } else expect(number).toBeNull();
 const remaining=within(weekly).getByText(/剩余/);
 expect(remaining.style.color).toBe('');
 expect(remaining.querySelector('[data-metric-value]')?.textContent).toBe('61.00');
 expect(within(weekly).getByTitle('Codex 消费 Credits 余额')).toHaveTextContent(`Credits 余额 ${display}`);
});
it('shows the initial background report state until a memory snapshot is available',async()=>{
 let ready=false;
 mockReport(()=>({usage:ready
  ?{initialized:true,partial:false,timezone:'UTC',rows:[{date:'2026-11-30',cwd:'/ready',tokens:{total_tokens:12}}]}
  :{report_pending:true,initialized:false,timezone:'UTC',rows:[]}}));
 render(<QueryClientProvider client={new QueryClient()}><CodexAccountInsights id="warmup" name="Warmup" canRebuild/></QueryClientProvider>);
 expect(await screen.findByText('统计数据加载中…')).toBeVisible();
 expect(screen.getByRole('button',{name:'重建用量'})).toBeDisabled();
 expect(screen.getByRole('group',{name:'Token 用量'})).not.toHaveTextContent('0.00');
 ready=true;
 fireEvent.click(screen.getByRole('button',{name:'刷新缓存'}));
 expect(await screen.findByText('/ready')).toBeVisible();
 expect(screen.queryByText('统计数据加载中…')).not.toBeInTheDocument();
 expect(screen.getByRole('button',{name:'重建用量'})).toBeEnabled();
});
it('shows a generation failure when the startup report is unavailable',async()=>{
 vi.mocked(fetchJSON).mockImplementation(async url=>String(url).split('?')[0].endsWith('/insights')
  ?{usage:{initialized:false,report_pending:false,partial:true,error:'用量报表生成失败，等待后台重试',rows:[],timezone:'UTC'}}
  :{account:{},resets:null});
 render(<QueryClientProvider client={new QueryClient()}><CodexAccountInsights id="failed-report" name="Fixture"/></QueryClientProvider>);
 expect(await screen.findByText('用量报表生成失败，等待后台重试')).toBeVisible();
 expect(screen.queryByText('所选范围暂无用量记录')).not.toBeInTheDocument();
});
it.each([{mode:'account',unit:'USD'},{mode:'api',unit:'CNY'}])('shows itemized $unit costs without currency symbols on date and project rows',async({mode,unit})=>{
 const tokens={input_tokens:100,cached_input_tokens:60,reasoning_output_tokens:5,output_tokens:20,total_tokens:120};
 const breakdown={input:0.01,cache:0.002,reasoning:0.001,output:0.018};
 const api_cost={amount:0.03,breakdown,coverage:{covered:1,total:1}};
 const metrics=mode==='api'?{api_cost}:{usd_breakdown:breakdown,estimated_usd:0.03,usd_coverage:{covered:1,total:1}};
 const pricing=mode==='api'?{api_pricing:{currency:'CNY',today:{...api_cost,date:'2026-11-22',partial:false}}}:{};
 mockReport({usage:{...pricing,rows:[{date:'2026-11-22',cwd:'/itemized',tokens,models:[{model:'fixture-model',tokens,...metrics}]}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="itemized" name="Itemized" groupId={mode==='api'?'group':undefined}/></QueryClientProvider>);
 await screen.findByText('/itemized');
 fireEvent.click(screen.getByRole('button',{name:'展开本页'}));
 for(const label of ['2026-11-22','/itemized']){
  const row=screen.getByText(label,{exact:true}).closest('tr')!;
  const amounts=['0.01','0.02','0.03'];
 expect(within(row).getAllByTitle(`预估耗费 (${unit})`).map(element=>element.textContent?.trim())).toEqual(amounts.map(amount=>`(${amount})`));
  expect(row.textContent).not.toMatch(/[$¥]|Credits|积分/);
 }
});
it('renders long token counts compactly while retaining exact counts in titles',async()=>{
 const tokens={input_tokens:423195205,cached_input_tokens:397674182,reasoning_output_tokens:340917,output_tokens:1027085,total_tokens:424222290};
 mockReport({usage:{initialized:true,partial:false,timezone:'UTC',rows:[{date:'2026-11-22',cwd:'/compact',tokens,models:[{model:'model',tokens}]}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="compact" name="Compact"/></QueryClientProvider>);
 const row=(await screen.findByText('/compact')).closest('tr')!;
 expect(row).toHaveTextContent('423.2M');
 expect(row).not.toHaveTextContent('397.67M');
 expect(within(row).getByTitle('423,195,205 Token')).toBeVisible();
 const summary=screen.getByRole('group',{name:'Token 用量'});
 expect(within(summary).getByText(reading('424.22M'))).toHaveAttribute('title', expect.stringContaining('总量'));
 expect(within(summary).getByText(reading('423.20M'))).toHaveAttribute('title', expect.stringContaining('输入'));
 expect(within(summary).getByText(reading('1.03M'))).toHaveAttribute('title', expect.stringContaining('输出'));
 expect(within(summary).getByText('总量')).not.toHaveClass('sr-only');
});
it('loads and groups precise UTC hourly records without changing daily statistics',async()=>{
 const metric={input_tokens:10,cached_input_tokens:0,output_tokens:0,total_tokens:10};
 mockReport(path=>({usage:{initialized:true,partial:false,timezone:'UTC',rows:[{date:'2026-11-11',...path.includes('granularity=hour')?{hour:'2026-11-11T12:00:00Z'}:{},cwd:'/hour-project',estimated_credits:1,tokens:metric,models:[{model:'model',estimated_credits:1,tokens:metric}]}]}}));
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="hourly" name="Hourly"/></QueryClientProvider>);
 expect(await screen.findByText('2026-11-11')).toBeVisible();fireEvent.change(screen.getByRole('combobox',{name:'统计维度'}),{target:{value:'hour'}});
 expect(await screen.findByText('2026-11-11 20:00')).toBeVisible();expect(vi.mocked(fetchJSON).mock.calls.some(([url])=>url.includes('granularity=hour'))).toBe(true);
});
it('shows local-day usage, formats collection time in the same zone and explicitly retains unassigned history',async()=>{
 mockReport({usage:{initialized:true,partial:true,timezone:'Asia/Taipei',progress:{issues:{invalid_counters:93,delta_mismatch:64,parse:2},history_state:'blocked',history_error:'tokens 2026-11-11 ×1 #ABCD'},quota_range:{unallocated_reasons:{no_receipt:7,unknown_weight:17,pending:.004,identity:0},gap_reasons:{gap:32,window:73,rollback:0,zero_shift:0,identity:0},gaps:105,start:'2026-11-11T16:00:00Z',end:'2026-11-11T16:30:00Z'},checked_at:'2026-11-11T16:34:39Z',unassigned:{tokens:{total_tokens:100},requests:1,estimated_credits:1},rows:[{date:'2026-11-12',cwd:'/local',estimated_credits:2,tokens:{input_tokens:20,cached_input_tokens:10,output_tokens:0,total_tokens:20}}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="local" name="Local"/></QueryClientProvider>);
 expect(await screen.findByText('/local')).toBeVisible();
 expect(screen.getByText('数据不完整')).toBeVisible();
 expect(screen.queryByText(/用量报表采集：/)).toBeNull();
 fireEvent.click(screen.getByText('采集详情'));
 expect(screen.getByText('原始计数不一致 93 · 累计变化与本次用量不符 64 · 解析失败 2')).toBeVisible();
 const unallocated=screen.getByText(/采样时未分摊（百分点）/);
 expect(unallocated).toBeVisible();
 expect(unallocated).toHaveTextContent('采样时未分摊（百分点） · 缺少回执 7.00 · 估价依据不足 17.00 · 等待补采 <0.01');
 expect(screen.queryByText(/零读数重置时间后移|读数回退/)).toBeNull();
 expect(screen.getByText(/采样超时 32 · 窗口变化 73/)).toBeVisible();
 expect(screen.getByText(/已采集 · 历史校验受阻/)).toBeVisible();
 expect(screen.getByText('tokens 2026-11-11 ×1 #ABCD')).toBeVisible();
 expect(screen.getByText(/用量报表采集：/)).toHaveTextContent('2026/11/12 00:34:39');
 expect(screen.getByText(/Asia\/Taipei/)).toBeVisible();
 expect(screen.getByText('2026-11-12')).toBeVisible();expect(screen.queryByText(reading(/已保留 100 Token/))).toBeNull();fireEvent.click(screen.getByRole('button',{name:'关闭采集详情'}));
 fireEvent.click(screen.getByRole('button',{name:'统计说明'}));
 expect(within(screen.getByRole('dialog',{name:'统计说明'})).getByText(/^金额按/)).toBeVisible();
});
it('orders dollar estimates before spend share and uses amounts rather than Token ratios at each level',async()=>{
 const item=(cwd:string,model:string,n:number,amount:number)=>({date:'2026-11-11',cwd,project_name:cwd.slice(1),estimated_usd:amount,tokens:{input_tokens:n,cached_input_tokens:0,output_tokens:0,total_tokens:n},models:[{model,estimated_usd:amount,usd_coverage:{covered:1,total:1},actual_quota:0.25,tokens:{input_tokens:n,cached_input_tokens:0,output_tokens:0,total_tokens:n}}]});
 mockReport({usage:{initialized:true,partial:false,timezone:'UTC',rows:[item('/Alpha','cheap',900,1),item('/Beta','expensive',100,9),item('/Zero','free',0,0)]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><div className="manager-ui"><CodexAccountInsights id="credit-share" name="Credits"/></div></QueryClientProvider>);
 await screen.findByText('/Alpha');const headers=screen.getAllByRole('columnheader').map(h=>h.textContent);expect(headers.slice(-2)).toEqual(['预估金额 | 额度','占比']);for(const header of screen.getAllByRole('columnheader'))expect(header).toHaveAttribute('title',expect.any(String));expect(screen.getByRole('columnheader',{name:'预估金额 | 额度'})).toHaveAttribute('title',expect.stringContaining('百分点'));const inputCell=within(screen.getByText('/Alpha').closest('tr')!).getAllByRole('cell')[2];fireEvent.mouseOver(inputCell);expect(inputCell).toHaveAttribute('title',expect.stringContaining('输入 Token'));
 expect(within(screen.getByText('/Alpha').closest('tr')!).getAllByRole('cell')[5]).toHaveTextContent('1.00 | 0.25 (4)');expect(screen.getByText('/Alpha').closest('tr')!.lastElementChild).toHaveTextContent('10.0%');expect(screen.getByText('/Beta').closest('tr')!.lastElementChild).toHaveTextContent('90.0%');expect(screen.getByText('/Zero').closest('tr')!.lastElementChild).toHaveTextContent('0.0%');
 expect(screen.queryByRole('option',{name:'模型'})).toBeNull();
 expect(screen.queryByText('cheap')).toBeNull();
 fireEvent.change(screen.getByLabelText('搜索项目或目录'),{target:{value:'Zero'}});expect((await screen.findByText('/Zero')).closest('tr')!.lastElementChild).toHaveTextContent('0.0%');
});
it('exposes reset expiry and expands dates into project usage',async()=>{
 mockReport({usage:{checked_at:null,error:null,partial:true,timezone:'UTC',rows:[{date:'2026-01-01',cwd:'/project',estimated_usd:1,tokens:{input_tokens:10,cached_input_tokens:null,output_tokens:0,total_tokens:10}}]}},{account:{email:'fixture@example.invalid',plan:'pro'},resets:{availableCount:2,credits:[{status:'available',expiresAt:1800000000,grantedAt:1700000000}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="a" name="Fixture"/></QueryClientProvider>);
 expect(await screen.findByText('/project')).toBeVisible();const refresh=screen.getByRole('button',{name:'刷新缓存'});const summary=screen.getByText((_,element)=>element?.classList.contains('ci-token-summary')===true);expect(summary.compareDocumentPosition(refresh)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();expect(screen.getAllByText(reading('100.0%'))).toHaveLength(2);expect(screen.queryByText('模型明细不可用')).toBeNull();expect(screen.queryByText('0 个模型')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:/收起 2026-01-01/}));expect(screen.queryByText('/project')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:/展开 2026-01-01/}));expect(screen.getByText('/project')).toBeVisible();
 fireEvent.click(screen.getByRole('button',{name:/^重置卡/}));expect(await screen.findByText('重置卡：2 张')).toBeVisible();expect(screen.getByText('服务未返回全部卡片明细。')).toBeVisible();
});
it('switches dimensions, recomputes range shares and applies dates before grouping',async()=>{
 const item=(date:string,cwd:string,model:string,n:number)=>({date,cwd,project_name:cwd.slice(1),estimated_usd:n/1000,tokens:{input_tokens:n,cached_input_tokens:n/2,output_tokens:0,total_tokens:n},models:[{model,estimated_usd:n/1000,tokens:{input_tokens:n,cached_input_tokens:n/2,output_tokens:0,total_tokens:n}}]});
 mockReport({usage:{checked_at:null,error:null,partial:false,timezone:'UTC',rows:[item('2026-11-09','/Alpha','model-one',100),item('2026-11-10','/Alpha','model-two',300),item('2026-11-10','/Beta','model-one',100)]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="c" name="Dimensions"/></QueryClientProvider>);
 await screen.findByText('/Alpha');const dimension=screen.getByRole('combobox',{name:'统计维度'});
 fireEvent.change(dimension,{target:{value:'week'}});expect((await screen.findByText('2026-11-09 ~ 2026-11-15'))).toBeVisible();expect((await screen.findByRole('columnheader',{name:'占比'}))).toBeVisible();
 fireEvent.change(dimension,{target:{value:'month'}});expect(screen.getByText('2026-11')).toBeVisible();
 fireEvent.change(dimension,{target:{value:'project'}});expect(screen.getByText('项目 ｜ 日期')).toBeVisible();const alpha=screen.getByText('/Alpha').closest('tr')!;expect(within(alpha).getByText(reading('80.0%'))).toBeVisible();
 expect(screen.getByText('2026-11-10')).toBeVisible();expect(screen.queryByText('model-two')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:/时间范围/}));
 fireEvent.change(screen.getByLabelText('开始日期'),{target:{value:'2026-11-10'}});
 fireEvent.click(screen.getByRole('button',{name:'应用'}));expect(screen.getAllByText(reading('75.0%'))[0]).toBeVisible();
 fireEvent.change(screen.getByLabelText('搜索项目或目录'),{target:{value:'Beta'}});expect(screen.queryByText('model-two')).toBeNull();expect(screen.getByText('/Beta')).toBeVisible();
});
it('merges project models and computes weighted cache rates with explicit unknown and zero handling',async()=>{
 const metrics=(input:number,cached:number|null)=>({input_tokens:input,cached_input_tokens:cached,output_tokens:0,total_tokens:input});
 mockReport({usage:{checked_at:null,error:null,partial:true,timezone:'UTC',progress:{files_complete:3,files_total:10,bytes_read:1048576,bytes_total:2097152},rows:[{date:'2026-01-02',cwd:'/weighted',project_name:'Weighted',estimated_credits:1,tokens:metrics(1000,900),models:[{model:'model-large',estimated_credits:1,tokens:metrics(900,900)},{model:'model-small',estimated_credits:.1,tokens:metrics(100,0)},{model:'model-zero',estimated_credits:0,tokens:metrics(0,0)}]}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="b" name="Models"/></QueryClientProvider>);
 await screen.findByText('/weighted');expect(screen.queryByText(/读取 3 个文件/)).toBeNull();expect(screen.getByRole('columnheader',{name:'工作目录'})).toBeVisible();expect(screen.getByText('/weighted').closest('td')).toHaveAttribute('title','/weighted');expect(within(screen.getByText('2026-01-02').closest('tr')!).getAllByRole('cell')[1]).toBeEmptyDOMElement();
 expect(screen.getByLabelText('缓存率 90.00%')).toBeVisible();expect(screen.getAllByText(reading('90.0%'))).toHaveLength(2);expect(screen.queryByText(reading('50.0%'))).toBeNull();
 expect(screen.queryByRole('button',{name:/展开 Weighted/})).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'展开本页'}));
 expect(screen.queryByText(/model-(large|small|zero)/)).toBeNull();
});
it('distinguishes historical inventory and retains rows with unknown estimates',async()=>{
 const metric={tokens:{input_tokens:100,cached_input_tokens:80,output_tokens:10,total_tokens:110},estimated_credits:1,estimated_usd:1};
 mockReport({usage:{initialized:true,checked_at:null,partial:false,error:null,timezone:'UTC',progress:{mode:'daily',history_files:965,files_selected:30,files_total:30,files_complete:30,bytes_total:100,bytes_read:100},rows:[{date:'2026-11-11',cwd:'/known',...metric,models:[{model:'known',...metric}]},{date:'2026-11-11',cwd:'/hidden',tokens:metric.tokens,estimated_credits:null,models:[{model:null,tokens:metric.tokens,estimated_credits:null}]}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="scope" name="Scope"/></QueryClientProvider>);
 await screen.findByText('/hidden');expect(screen.queryByText(/读取 30 个文件/)).toBeNull();expect(screen.getByText('/hidden')).toBeVisible();expect(screen.queryByText('暂不可估')).toBeNull();expect(screen.getByText('/known')).toBeVisible();expect(screen.getAllByText(reading('100.0%')).length).toBeGreaterThan(0);expect(screen.getByText(/2 条日期｜项目记录/)).toBeVisible();
});
it('filters leaves before grouping and sorts parents and children numerically',async()=>{
 const metric=(n:number)=>({input_tokens:n,cached_input_tokens:0,output_tokens:0,total_tokens:n});
 const row=(cwd:string,models:Array<{model:string;n:number}>)=>({date:'2026-11-11',cwd,project_name:cwd.split('/').pop(),tokens:metric(models.reduce((s,m)=>s+m.n,0)),estimated_usd:models.reduce((s,m)=>s+m.n,0),models:models.map(m=>({model:m.model,tokens:metric(m.n),estimated_usd:m.n}))});
 mockReport({usage:{initialized:true,checked_at:null,partial:false,error:null,timezone:'UTC',rows:[row('/work/dolphindb_manager',[{model:'small',n:9},{model:'large',n:1000}]),row('/work/other',[{model:'other-model',n:200}])]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="filtered" name="Filter"/></QueryClientProvider>);
 await screen.findByText('/work/dolphindb_manager');expect(screen.getByText((_,element)=>element?.classList.contains('ci-token-summary')===true)).toBeVisible();expect(screen.getByLabelText('缓存率 0.00%')).toBeVisible();fireEvent.click(screen.getByRole('button',{name:'筛选工作目录'}));const filter=screen.getByRole('dialog',{name:'工作目录筛选'});fireEvent.change(within(filter).getByLabelText('工作目录关键词'),{target:{value:'dolphindb_manager'}});fireEvent.click(within(filter).getByRole('button',{name:'筛选'}));
 expect(screen.queryByText('/work/other')).not.toBeInTheDocument();fireEvent.click(screen.getByRole('button',{name:'总量排序'}));fireEvent.click(screen.getByRole('button',{name:'总量排序'}));expect(screen.getByRole('columnheader',{name:'总量'})).toHaveAttribute('aria-sort','descending');
 expect(screen.queryByText('large')).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'筛选总量'}));const numbers=screen.getByRole('dialog',{name:'总量筛选'});fireEvent.change(within(numbers).getByLabelText('总量最小值'),{target:{value:'10'}});fireEvent.click(within(numbers).getByRole('button',{name:'筛选'}));expect(screen.queryByText('small')).not.toBeInTheDocument();expect(within((await screen.findByText('/work/dolphindb_manager')).closest('tr')!).getAllByRole('cell')[6]).toHaveTextContent('83.5%');
 fireEvent.click(screen.getByRole('button',{name:'清除全部'}));expect(screen.getByText('/work/other')).toBeVisible();expect(screen.getByRole('columnheader',{name:'总量'})).toHaveAttribute('aria-sort','none');
});
it('leaves missing usage cells blank while retaining an actual zero',async()=>{
 const tokens={input_tokens:10,cached_input_tokens:null,output_tokens:0,total_tokens:10};
 mockReport({usage:{initialized:true,partial:false,timezone:'UTC',rows:[{date:'2026-01-01',cwd:'/blank',tokens,models:[{model:'model',tokens,estimated_credits:null,actual_quota:0}]}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="blank" name="Blank"/></QueryClientProvider>);
 const row=(await screen.findByText('/blank')).closest('tr')!,cells=within(row).getAllByRole('cell');expect(cells[3]).toHaveTextContent("(—)");expect(cells[4]).toHaveTextContent("(—)");expect(cells[2]).toHaveTextContent("(—)");expect(cells[5]).toHaveTextContent('— | 0');expect(cells[6]).toBeEmptyDOMElement();expect(cells).toHaveLength(7);
});
it('omits account quota and estimated allocation columns for API engines',async()=>{
 const tokens={input_tokens:10,cached_input_tokens:0,output_tokens:0,total_tokens:10};
 mockReport({usage:{initialized:true,partial:false,timezone:'UTC',rows:[{date:'2026-01-01',cwd:'/api',tokens,models:[{model:'api-model',tokens}]}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="api" name="API" groupId="group" apiOverview={estimate=><span>{estimate}</span>}/></QueryClientProvider>);
 const row=(await screen.findByText('/api')).closest('tr')!;expect(within(row).getAllByRole('cell')).toHaveLength(5);expect(within(row).getAllByTitle('预估耗费未知：缺少可核验费率或必需 Token 数据')).toHaveLength(3);expect(row.lastElementChild).toHaveTextContent('10 (—)');expect(screen.queryByRole('columnheader',{name:'预估 Token 费用'})).toBeNull();expect(screen.getByRole('table',{name:'用量统计'})).not.toHaveAttribute('style');for(const label of ['耗用积分 | 额度','耗用额度','预估积分','占比'])expect(screen.queryByRole('columnheader',{name:label})).toBeNull();
});
it('shows a provider-multiplied API estimate instead of an unknown marker',async()=>{
 const tokens={input_tokens:1000000,cached_input_tokens:500000,output_tokens:100000,total_tokens:1100000};
 const api_cost={amount:0.455,coverage:{covered:1,total:1},breakdown:{input:0.25,cache:0.005,output:0.2,reasoning:0}};
 mockReport({usage:{initialized:true,partial:false,timezone:'Asia/Shanghai',api_pricing:{currency:'CNY',today:{...api_cost,date:'2026-11-23',partial:false}},rows:[{date:'2026-11-23',cwd:'/api-multiplier',tokens,api_cost,models:[{model:'deepseek-v4.1-flash',tokens,api_cost}]}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="api-multiplier" name="API" groupId="group" apiOverview={estimate=><span>{estimate}</span>}/></QueryClientProvider>);
 const row=(await screen.findByText('/api-multiplier')).closest('tr')!;
 expect(within(row).getAllByTitle('预估耗费 (CNY)').map(element=>element.textContent?.trim())).toEqual(['(0.26)','(0.20)','(0.46)']);
 expect(within(row).queryAllByTitle('预估耗费未知：缺少可核验费率或必需 Token 数据')).toHaveLength(0);
});
it('hides the historical reconciliation warning while keeping data available',async()=>{
 const tokens={input_tokens:10,cached_input_tokens:0,output_tokens:0,total_tokens:10};
 mockReport({usage:{initialized:true,partial:true,error:'历史缓存无法完整核对（部分历史请求无法从原始文件中找到），已保留旧数据；部分估算可能使用旧规则',timezone:'UTC',rows:[{date:'2026-01-01',cwd:'/retained',tokens,models:[{model:'model',tokens}]}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="retained" name="Retained"/></QueryClientProvider>);
 expect(await screen.findByText('/retained')).toBeVisible();expect(screen.queryByText(/历史缓存无法完整核对/)).toBeNull();
});
it('recomputes quota by the chosen period and does not redistribute after project search',async()=>{
 const item=(date:string,cwd:string,amount:number)=>({date,cwd,project_name:cwd.slice(1),estimated_credits:amount,estimated_usd:amount,tokens:{input_tokens:amount,cached_input_tokens:0,output_tokens:0,total_tokens:amount},models:[{model:'model',estimated_credits:amount,estimated_usd:amount,tokens:{input_tokens:amount,cached_input_tokens:0,output_tokens:0,total_tokens:amount}}]});
 const rows=[item('2026-11-09','/A',90),item('2026-11-09','/B',10),item('2026-11-10','/A',10),item('2026-11-10','/B',90)];
 mockReport({usage:{initialized:true,partial:false,timezone:'UTC',quota_hours:[{hour:'2026-11-09T01:00:00+00:00',quota:1},{hour:'2026-11-10T01:00:00+00:00',quota:3}],rows}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="period" name="Period"/></QueryClientProvider>);
 await screen.findByText('/A');let project=screen.getByText('/A').closest('tr')!;expect(within(project).getAllByRole('cell')[5]).toHaveTextContent(/\| 0\.3 \(/);
 fireEvent.change(screen.getByRole('combobox',{name:'统计维度'}),{target:{value:'week'}});project=(await screen.findByText('/A')).closest('tr')!;expect(within(project).getAllByRole('cell')[5]).toHaveTextContent(/\| 2 \(/);
 fireEvent.change(screen.getByLabelText('搜索项目或目录'),{target:{value:'A'}});project=screen.getByText('/A').closest('tr')!;expect(within(project).getAllByRole('cell')[5]).toHaveTextContent(/\| 2 \(/);expect(within(project).getAllByRole('cell')[6]).toHaveTextContent('50.0%');
});

it('omits the partial historical rule-refresh banner requested by the user',async()=>{
 mockReport({usage:{initialized:true,partial:true,error:'历史部分记录不可读取；已核对的数据已按新规则更新',timezone:'UTC',rows:[]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="partial-banner" name="Partial"/></QueryClientProvider>);await screen.findByText('所选范围暂无用量记录');expect(screen.queryByText('历史部分记录不可读取；已核对的数据已按新规则更新')).toBeNull();
});

it('keeps logs and cache identifiers out of report text and tooltips',async()=>{
 mockReport({sources:[{environment:'Fixture',history:['/fixture/.codex/sessions','/fixture/.codex/archived_sessions'],cache:'/fixture/usage-csv/account'}],usage:{storage:{kind:'csv',path:'/fixture/usage-csv/account'},progress:{files_complete:6},initialized:true,partial:false,checked_at:null,timezone:'UTC',rows:[]}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexAccountInsights id="sources" name="Sources"/></QueryClientProvider>);
 try{await screen.findByText('已更新');expect(view.container.innerHTML).not.toContain('/fixture/');expect(screen.queryByText(/读取 6 个文件/)).toBeNull();expect(screen.queryByRole('progressbar')).toBeNull();}finally{view.unmount();client.clear();}
});

it.each(['csv','database'] as const)('hides %s storage paths even when expanding the collection timestamp',async kind=>{
 const path=kind==='csv'?'/data/usage-csv/account':'/data/agentmanager.db';
 mockReport({usage:{storage:{kind,path},initialized:true,partial:false,checked_at:'2026-11-14T08:00:00Z',timezone:'UTC',rows:[]}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});const view=render(<QueryClientProvider client={client}><CodexAccountInsights id="storage" name="Storage"/></QueryClientProvider>);
 try{
  await screen.findByText('已更新');
  expect(view.container.innerHTML).not.toContain(path);
  fireEvent.click(screen.getByText('采集详情'));
  expect(screen.getByText(/用量报表采集：/)).toBeVisible();
  expect(screen.getByText(/用量报表采集：/)).toHaveTextContent('2026/11/14 16:00:00');
  expect(screen.getByRole('dialog',{name:'采集详情'}).innerHTML).not.toContain(path);
 }finally{view.unmount();client.clear();}
});

it.each([
 [0.01993981,4,'0.02 | 4 (<0.01)'],[0.0000194,1,'<0.01 | 1 (<0.01)'],
 [1000,20,'1,000.00 | 20 (50)'],[0,20,'0.00 | 20 (0)'],[1000,0,'1,000.00 | 0'],[0,0,'0.00 | 0'],
 [null,20,'— | 20'],[1000,null,'1,000.00 | —'],[null,null,''],[1,.0001,'1.00 | <0.01 (10,000)'],
] as const)('combines dollar estimate %s and quota %s without fabricating a ratio',async(amount,quota,expected)=>{
 const metrics={tokens:{input_tokens:10,output_tokens:0,total_tokens:10},estimated_usd:amount,actual_quota:quota};
 mockReport({usage:{initialized:true,partial:false,timezone:'UTC',rows:[{date:'2026-11-16',cwd:'/ratio',...metrics,models:[{model:'model',...metrics}]}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="ratio" name="Ratio"/></QueryClientProvider>);
 const row=(await screen.findByText('/ratio')).closest('tr')!;
 expect(within(row).getAllByRole('cell')).toHaveLength(7);expect(within(row).getAllByRole('cell')[5].textContent).toBe(expected);
 expect(screen.queryByRole('columnheader',{name:'耗用额度'})).toBeNull();expect(screen.queryByRole('columnheader',{name:'预估积分'})).toBeNull();
});
it('partitions quota by displayed dollars and shows one common price per point despite rounding',async()=>{
 const models=[
  {model:'first',estimated_usd:1,estimated_credits:90,tokens:{total_tokens:10}},
  {model:'second',estimated_usd:1,estimated_credits:10,tokens:{total_tokens:10}},
  {model:'third',estimated_usd:1,estimated_credits:0,tokens:{total_tokens:10}},
 ];
 mockReport({usage:{
  initialized:true,partial:false,timezone:'UTC',quota_hours:[{hour:'2026-11-16T01:00:00Z',quota:0.0004}],
  rows:[{date:'2026-11-16',cwd:'/allocation',tokens:{},models}],
 }});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="allocation" name="Allocation"/></QueryClientProvider>);
 await screen.findByText('/allocation');
 expect(screen.queryByText('first')).toBeNull();
 const amount=(label:string)=>within(screen.getByText(label,{exact:true}).closest('tr')!).getAllByRole('cell')[5].textContent;
 expect(amount('/allocation')).toBe('3.00 | <0.01 (7,500)');
 expect(amount('2026-11-16')).toBe('3.00 | <0.01 (7,500)');
});
it('computes the ratio from aggregate amounts and preserves partial pricing coverage',async()=>{
 const metric=(model:string,quota:number,covered:number)=>({model,tokens:{input_tokens:10,output_tokens:0,total_tokens:10},estimated_usd:1000,actual_quota:quota,usd_coverage:{covered,total:2}});
 mockReport({usage:{initialized:true,partial:true,timezone:'UTC',rows:[{date:'2026-11-16',cwd:'/aggregate',tokens:{},models:[metric('partial',20,1),metric('complete',10,2)]}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="aggregate" name="Aggregate"/></QueryClientProvider>);
 const row=(await screen.findByText('/aggregate')).closest('tr')!;
 expect(within(row).getAllByRole('cell')[5].textContent).toBe('2,000.00 * | 30 (66.67)');
 expect(screen.queryByText('partial')).toBeNull();
});
it('sorts and filters the combined column by numeric amount and preserves the share denominator',async()=>{
 const rows=[2,10,20].map(n=>({date:'2026-11-16',cwd:`/amount-${n}`,tokens:{},models:[{model:'model',tokens:{total_tokens:n},estimated_usd:n,actual_quota:1}]}));
 mockReport({usage:{initialized:true,partial:false,timezone:'UTC',rows}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="sort-credits" name="Sort"/></QueryClientProvider>);
 await screen.findByText('/amount-2');fireEvent.click(screen.getByRole('button',{name:'预估金额 | 额度排序'}));
 expect(screen.getByText('/amount-2').closest('tr')!.compareDocumentPosition(screen.getByText('/amount-10').closest('tr')!)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
 fireEvent.click(screen.getByRole('button',{name:'筛选预估金额 | 额度'}));
 const filter=screen.getByRole('dialog',{name:'预估金额 | 额度筛选'});fireEvent.change(within(filter).getByLabelText('预估金额 | 额度最小值'),{target:{value:'11'}});fireEvent.click(within(filter).getByRole('button',{name:'筛选'}));
 expect(screen.queryByText('/amount-2')).toBeNull();expect(screen.queryByText('/amount-10')).toBeNull();
 const row=(await screen.findByText('/amount-20')).closest('tr')!;expect(within(row).getAllByRole('cell')[5].textContent).toBe('20.00 | 1 (20)');expect(row.lastElementChild).toHaveTextContent('62.5%');
});

it('keeps the existing usage report readable during an accepted rebuild', async () => {
 const calls=vi.mocked(fetchJSON);
 let submitted=false;
 calls.mockImplementation(async url => {
  if (url.includes('/rebuild?background=true')) {
   submitted=true;
   return {ok:true,rebuild:{state:'running'}};
  }
  if (url.split('?')[0].endsWith('/insights')) return {usage:{rows:[],timezone:'UTC'},...(submitted?{rebuild:{state:'running'}}:{})};
  return status(10,1,1900000000);
 });
 const client=new QueryClient();
 render(<QueryClientProvider client={client}><CodexAccountInsights id="rebuild" name="Fixture" canRebuild/></QueryClientProvider>);
 await screen.findByText(reading('剩余 90.00%'));
 fireEvent.click(screen.getByRole('button',{name:'重建用量'}));
 expect(await screen.findByText('正在重建，继续显示已有报表')).toBeVisible();
 expect(screen.getByText(reading('剩余 90.00%'))).toBeVisible();
 expect(screen.getByRole('button',{name:'重建用量'})).toBeDisabled();
});

it('loads all report groups in bounded requests and changes the remote page size', async()=>{
 const version='a'.repeat(24);
 const read=vi.mocked(fetchJSON);
 read.mockClear();
 const groups=Array.from({length:101},(_,index)=>({
   key:String(index),kind:'date',label:'报表日期 '+(index+1),children:[],metrics:{tokens:{}},
 }));
 read.mockImplementation(async path=>{
   const {searchParams}=new URL(path,'http://localhost');
   const page=Number(searchParams.get('page')??0);
   const limit=Number(searchParams.get('limit'));
   return {usage:{groups:groups.slice(page*limit,(page+1)*limit),page,version,total:groups.length,rows:[],timezone:'UTC'}};
 });
 function Report(){
   return useProviderUsage(['remote-page'],'/fixture',true,{live:true}).tableContent();
 }
 render(<QueryClientProvider client={new QueryClient()}><Report/></QueryClientProvider>);
 const table=within(screen.getByRole('table',{name:'用量统计'}));
 expect(await table.findByText('报表日期 101',{exact:true})).toBeVisible();
 expect(read.mock.calls.map(([url])=>url)).toEqual([
   '/fixture?dimension=day&limit=100',
   '/fixture?dimension=day&limit=100&page=1&version='+version,
 ]);
 const pagination=within(screen.getByRole('group',{name:'用量统计分页'}));
 fireEvent.change(pagination.getByRole('combobox',{name:'每页条数'}),{target:{value:'25'}});
 expect(await table.findByText('报表日期 25',{exact:true})).toBeVisible();
 expect(table.queryByText('报表日期 26',{exact:true})).not.toBeInTheDocument();
 fireEvent.click(pagination.getByRole('button',{name:'下一页'}));
 expect(await table.findByText('报表日期 26',{exact:true})).toBeVisible();
 expect(table.queryByText('报表日期 25',{exact:true})).not.toBeInTheDocument();
});

it('separates carried scan warnings from an account whose older receipts cannot all be replayed',async()=>{
 const history_error='已核对 8，缺少原始回执 2，模型不同 1，日期不同 0';
 mockReport({usage:{
   initialized:true,partial:true,timezone:'UTC',checked_at:'2026-11-11T16:00:00Z',
   progress:{history_state:'retained',history_error,files_complete:100,files_total:100,errors:2,carried_errors:2,collection_error:'部分记录不可读取或缺少统计字段'},
   rows:[{date:'2026-11-11',cwd:'/retained',tokens:{total_tokens:10}}],
 }});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="retained" name="Retained"/></QueryClientProvider>);
 await screen.findByText('本次扫描无新增异常');
 fireEvent.click(screen.getByText('采集详情'));
 const dialog=within(screen.getByRole('dialog',{name:'采集详情'}));
 expect(dialog.getByText('本次扫描完成 · 新增异常 0')).toBeVisible();
 const toggle=dialog.getByText('历史核对与额度记录 · 既有异常 2');
 expect(toggle.closest('details')?.open).toBe(false);
 fireEvent.click(toggle);
 expect(dialog.getByText(history_error)).toBeVisible();
});

it.each([[3,2,100],[2,2,99],[2,undefined,100],[1,2,100]])('keeps recent, incomplete and ambiguous scans visible (%s errors, %s carried, %s files)',async(errors,carried,complete)=>{
 mockReport({usage:{initialized:true,partial:true,timezone:'UTC',checked_at:'2026-11-11T16:00:00Z',
   progress:{history_state:'retained',history_error:'历史缺少回执',files_total:100,files_complete:complete,
    errors,carried_errors:carried,collection_error:'部分记录不可读取或缺少统计字段'},rows:[]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="current" name="Current"/></QueryClientProvider>);
 await screen.findByText(/数据不完整/);
 fireEvent.click(screen.getByText('采集详情'));
 expect(screen.queryByText(/无新增异常/)).toBeNull();
 expect(screen.getByText('历史缺少回执')).toBeVisible();
 if(errors===3)expect(screen.getByText('本次新增异常 1 · 既有异常 2')).toBeVisible();
});

it('charts the full filtered report, keeps daily quota allocation before search and restores the table', async () => {
 const row = (date:string, name:string, amount:number) => {
  const metrics = {estimated_usd:amount,tokens:{total_tokens:amount*10}};
  return {date,cwd:'/'+name,project_name:name,last_active_ms:name==='Alpha'?Date.parse(date+'T05:46:17Z'):undefined,...metrics,models:[{model:'test-model',...metrics}]};
 };
 const rows = [row('2026-11-01','Alpha',30),row('2026-11-01','Beta',70),row('2026-11-03','Alpha',20)];
 vi.mocked(fetchJSON).mockImplementation(async path=>path.split('?')[0].endsWith('/insights')
  ? {usage:{rows,timezone:'UTC',quota_hours:[{hour:'2026-11-01T01:00:00Z',quota:10}]}}
  : {account:{},resets:null});
 render(<QueryClientProvider client={new QueryClient()}><CodexAccountInsights id="analysis" name="Fixture"/></QueryClientProvider>);
 await screen.findByText('2026-11-03');
 fireEvent.click(screen.getByRole('button',{name:'用量分析'}));
 expect((await screen.findByRole('button',{name:/预估金额/}))).toHaveTextContent('120.00');
 expect(screen.getByRole('button',{name:/预估金额/})).toHaveTextContent('日均 60.00');
 const shares=within(screen.getByRole('region',{name:'项目占比'}));
 expect(shares.getByText(reading('58.3%'))).toBeVisible();
 expect(shares.getByText('活跃时间')).toBeVisible();
 expect(shares.getByTitle('2026-11-03 13:46:17')).toHaveTextContent('11-03 13:46');
 expect(shares.getByText('—')).toBeVisible();
 fireEvent.change(screen.getByLabelText('搜索项目或目录'),{target:{value:'Alpha'}});
 fireEvent.click(await screen.findByRole('button',{name:/分摊额度/}));
 expect(screen.getByRole('button',{name:/分摊额度/})).toHaveTextContent('3 点');
 fireEvent.keyDown(screen.getByRole('slider'),{key:'Enter'});
 expect(screen.getByRole('region',{name:'项目占比'})).toHaveTextContent('11-01 13:46');
 fireEvent.keyDown(screen.getByRole('slider'),{key:'Escape'});
 expect(screen.getByRole('slider')).toHaveAttribute('aria-valuemax','1');
 expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext','2026-11-01 · 3 点');
 fireEvent.keyDown(screen.getByRole('slider'),{key:'Home'});
 expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext',expect.stringContaining('3 点'));
 fireEvent.click(screen.getByRole('button',{name:/时间范围/}));
 fireEvent.change(screen.getByLabelText('开始日期'),{target:{value:'2026-11-03'}});
 fireEvent.click(screen.getByRole('button',{name:'应用'}));
 expect(screen.queryByRole('button',{name:/分摊额度/})).toBeNull();
 expect(await screen.findByRole('slider')).toHaveAttribute('aria-valuetext','2026-11-03 · 20.00');
 fireEvent.click(screen.getByRole('button',{name:'每日项目用量'}));
 expect(screen.getByLabelText('搜索项目或目录')).toHaveValue('Alpha');
 expect(screen.getByRole('table',{name:'用量统计'})).not.toHaveTextContent('2026-11-01');
});

it('keeps missing hours in place, explains reference dollars and separates quota gaps from pricing',async()=>{
 const rows=[{date:'2026-11-10',hour:'2026-11-10T02:00:00Z',cwd:'/a',tokens:{total_tokens:2},estimated_usd:4,
  usd_references:[{model:'gpt-5.3-codex',reason:'spark',requests:1,amount:4}]},
  {date:'2026-11-10',hour:'2026-11-10T04:00:00Z',cwd:'/b',tokens:{total_tokens:0},estimated_usd:0}];
 vi.mocked(fetchJSON).mockImplementation(async path=>path.split('?')[0].endsWith('/insights')
  ? {usage:{rows,timezone:'UTC',partial:true,quota_range:{gaps:12}}} : {account:{},resets:null});
 render(<QueryClientProvider client={new QueryClient()}><CodexAccountInsights id="hour-gap" name="Test"/></QueryClientProvider>);
 fireEvent.click(screen.getByRole('button',{name:'用量分析'}));
 fireEvent.click(screen.getByRole('button',{name:'按小时'}));
 const slider=await screen.findByRole('slider');
 expect(slider).toHaveAttribute('aria-valuemax','3');
 expect(slider).toHaveAttribute('aria-valuetext','2026-11-10 12:00 · 0.00');
 expect(screen.getByRole('button',{name:/预估金额/})).toHaveTextContent('小时均值 2.00');
 fireEvent.keyDown(slider,{key:'ArrowLeft'});
 expect(slider).toHaveAttribute('aria-valuetext','2026-11-10 11:00 · 无记录');
 fireEvent.keyDown(slider,{key:'ArrowLeft'});
 expect(slider).toHaveAttribute('aria-valuetext',expect.stringContaining('4.00 · 含参考估价'));
 expect(screen.getByText(/Spark 参考 gpt-5.3-codex/)).toBeVisible();
 expect(screen.queryByText(/部分额度时段未覆盖/)).toBeNull();
});

it('distinguishes zero, partial and missing consumption without including unplaced hours in the mean',async()=>{
 const rows=[
  {date:'2026-11-10',hour:'2026-11-10T02:00:00Z',cwd:'/zero',tokens:{total_tokens:0},estimated_usd:0},
  {date:'2026-11-10',hour:'2026-11-10T03:00:00Z',cwd:'/missing',tokens:{total_tokens:null},estimated_usd:null},
  {date:'2026-11-10',hour:null,cwd:'/unknown',tokens:{total_tokens:120},estimated_usd:2,usd_coverage:{covered:1,total:3}},
 ];
 vi.mocked(fetchJSON).mockImplementation(async path=>path.split('?')[0].endsWith('/insights')
  ? {usage:{rows,timezone:'UTC',quota_hours:[],partial:true}}
  : {account:{},resets:null});
 render(<QueryClientProvider client={new QueryClient()}><CodexAccountInsights id="partial-analysis" name="Fixture"/></QueryClientProvider>);
 fireEvent.click(screen.getByRole('button',{name:'用量分析'}));
 fireEvent.click(screen.getByRole('button',{name:'按小时'}));
 const slider=await screen.findByRole('slider');
 expect(screen.getByRole('button',{name:/预估金额/})).toHaveTextContent('预估金额 *0.00小时均值 0.00');
 expect(screen.getByText(/已排除时间未知的记录/)).toBeVisible();
 expect(slider).toHaveAttribute('aria-valuemax','2');
 expect(slider).toHaveAttribute('aria-valuetext','2026-11-10 11:00 · 未计价');
 fireEvent.keyDown(slider,{key:'Home'});
 expect(slider).toHaveAttribute('aria-valuetext','2026-11-10 10:00 · 0.00');
 fireEvent.change(screen.getByLabelText('搜索项目或目录'),{target:{value:'/zero'}});
 expect(await screen.findAllByText('暂无可计算的占比')).toHaveLength(1);
});

it('uses API wallet pricing, measured hours and known project shares only',async()=>{
 const row=(hour:string,amount:number|null,model:string)=>{
  const tokens={total_tokens:12};
  const api_cost={amount,coverage:{covered:amount==null?0:1,total:1}};
  return {date:'2026-11-10',hour:'2026-11-10T'+hour+':00:00Z',cwd:'/'+model,tokens,
   models:[{model,tokens,api_cost,estimated_usd:999,actual_quota:3}]};
 };
 const rows=[row('01',3,'Alpha'),row('08',null,'Missing'),row('17',1,'Beta')];
 vi.mocked(fetchJSON).mockResolvedValue({usage:{rows,timezone:'UTC',api_pricing:{currency:'CNY',today:{amount:4}}}});
 render(<QueryClientProvider client={new QueryClient()}><CodexAccountInsights id="api" groupId="wallet" name="API"/></QueryClientProvider>);
 fireEvent.click(screen.getByRole('button',{name:'用量分析'}));
 expect(await screen.findByRole('slider')).toHaveAttribute('aria-valuetext','2026-11-10 · 4.00 · 仅已计价部分');
 expect(screen.queryByRole('button',{name:/分摊额度|重置卡/})).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'按小时'}));
 const slider=await screen.findByRole('slider');
 expect(slider).toHaveAttribute('aria-valuemax','17');
 expect(screen.getByRole('button',{name:/预估金额/})).toHaveTextContent('小时均值 2.00');
 expect(screen.queryByRole('region',{name:'模型占比'})).toBeNull();
 expect(screen.getByRole('region',{name:'项目占比'})).not.toHaveTextContent('Missing');
 fireEvent.keyDown(slider,{key:'ArrowLeft'});
 expect(slider).toHaveAttribute('aria-valuetext','2026-11-11 00:00 · 无记录');
 fireEvent.keyDown(slider,{key:'Home'});
 expect(slider).toHaveAttribute('aria-valuetext','2026-11-10 09:00 · 3.00');
 fireEvent.click(screen.getByRole('button',{name:/Token 总量/}));
 expect(screen.getByRole('slider')).toHaveAttribute('aria-valuemax','17');
 expect(screen.getByRole('region',{name:'项目占比'})).toHaveTextContent('Missing');
});

it('pages project rankings in centered dialogs without changing the six previews',async()=>{
 const rows=Array.from({length:51},(_,i)=>{
  const metrics={estimated_usd:51-i,tokens:{total_tokens:51-i}};
  return {date:'2026-12-01',cwd:'/project-'+i,last_active_ms:Date.parse('2026-12-01T00:00:00Z')+i*60000,...metrics,models:[{model:'model-'+i,...metrics}]};
 });
 vi.mocked(fetchJSON).mockImplementation(async url=>String(url).split('?')[0].endsWith('/insights')
  ?{usage:{rows,timezone:'UTC'}}:{account:{},resets:null});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexAccountInsights id="rankings" name="Fixture"/></QueryClientProvider>);
 try {
  fireEvent.click(screen.getByRole('button',{name:'用量分析'}));
  const title='项目占比',prefix='project';
  const preview=within(await screen.findByRole('region',{name:title}));
  fireEvent.click(preview.getByRole('button',{name:'查看全部 51 项'}));
  const panel=within(screen.getByRole('dialog',{name:title}));
  expect(panel.getByText(prefix+'-49')).toBeVisible();
  expect(panel.queryByText(prefix+'-50')).toBeNull();
  fireEvent.click(panel.getByRole('button',{name:'下一页'}));
  expect(panel.getByText(prefix+'-50')).toBeVisible();
  expect(panel.getByTitle('2026-12-01 08:50:00')).toHaveTextContent('12-01 08:50');
  expect(panel.getByRole('button',{name:'下一页'})).toBeDisabled();
  expect(preview.queryByText(prefix+'-6')).toBeNull();
  fireEvent.click(panel.getByRole('button',{name:'关闭'+title}));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('region',{name:'模型占比'})).toBeNull();
 } finally {view.unmount();client.clear();}
});

it('links a brushed time range to measured periods, account totals and shares across sparse metrics',async()=>{
 const item=(day:string,name:string,amount:number,cached:number)=>{
  const metrics={estimated_usd:amount,tokens:{total_tokens:amount*10,input_tokens:100,cached_input_tokens:cached}};
  return {date:'2026-11-'+day,cwd:'/'+name,...metrics,models:[{model:name+'-model',...metrics}]};
 };
 const rows=[item('01','Before',100,0),item('03','Alpha',12,90),item('04','Beta',6,30),item('07','Alpha',2,60),item('08','After',40,20)];
 const quota_hours=[{hour:'2026-11-03T01:00:00Z',quota:3},{hour:'2026-11-07T01:00:00Z',quota:1}];
 vi.mocked(fetchJSON).mockImplementation(async url=>String(url).split('?')[0].endsWith('/insights')
  ?{usage:{rows,quota_hours,timezone:'UTC'}}:{account:{},resets:null});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexAccountInsights id="brush" name="Fixture"/></QueryClientProvider>);
 try {
  fireEvent.click(screen.getByRole('button',{name:'用量分析'}));
  const slider=await screen.findByRole('slider');
  fireEvent.keyDown(slider,{key:'End'});
  fireEvent.keyDown(slider,{key:'ArrowLeft'});
  fireEvent.keyDown(slider,{key:'ArrowLeft',shiftKey:true});
  fireEvent.keyDown(slider,{key:'ArrowLeft',shiftKey:true});
  expect(slider).toHaveAttribute('aria-valuemax','5');
  expect(screen.getByRole('button',{name:/预估金额/})).toHaveTextContent('20.00日均 6.67');
  expect(screen.getByRole('button',{name:/分摊额度/})).toHaveTextContent('4 点日均 2 点');
  expect(screen.getByRole('button',{name:/Token 总量/})).toHaveTextContent('200日均 66.67');
  expect(screen.getByRole('group',{name:'Token 用量'})).toHaveTextContent('总量 200.00 (20.00)');
  expect(screen.getByLabelText('缓存率 60.00%')).toBeVisible();
  expect(screen.getByRole('region',{name:'消耗趋势'})).toHaveTextContent('峰值 12.00 · 2026-11-03');
  expect(screen.getByRole('region',{name:'项目占比'})).toHaveTextContent('70.0%');
  expect(screen.getByRole('region',{name:'项目占比'})).not.toHaveTextContent('Before');
  fireEvent.click(screen.getByRole('button',{name:/分摊额度/}));
  expect(screen.getByRole('region',{name:'项目占比'})).toHaveTextContent('Alpha4 点100.0%');
  expect(screen.getByRole('region',{name:'消耗趋势'})).toHaveTextContent('均值 2 点 · 2 天');
  fireEvent.keyDown(screen.getByRole('slider'),{key:'Escape'});
  expect(screen.getByRole('button',{name:/预估金额/})).toHaveTextContent('160.00');
  fireEvent.keyDown(screen.getByRole('slider'),{key:'Enter'});
  expect(screen.getByRole('button',{name:/预估金额/})).toHaveTextContent('2.00');
  fireEvent.click(screen.getByRole('region',{name:'项目占比'}));
  expect(screen.queryByRole('button',{name:'清除选区'})).toBeNull();
  expect(screen.getByRole('button',{name:/预估金额/})).toHaveTextContent('160.00');
  fireEvent.keyDown(screen.getByRole('slider'),{key:'Enter'});
  fireEvent.change(screen.getByLabelText('搜索项目或目录'),{target:{value:'Alpha'}});
  expect(screen.queryByRole('button',{name:'清除选区'})).toBeNull();
  expect(await screen.findByRole('button',{name:/预估金额/})).toHaveTextContent('14.00');
 } finally {view.unmount();client.clear();}
});

it('joins each reset period independently across account ranking pages',async()=>{
 const calls=vi.mocked(fetchJSON);
 calls.mockReset();
 const page=(name:string,next_offset:number|null)=>({usage:{version:'v',total_rows:2,next_offset,rows:[{name}],
   quota_segments:[{start:'00:00',end:'08:11',quota:19,rows:[{name}]},{start:'08:11',end:'09:00',quota:null,rows:next_offset?[{name:'b'}]:[]}]}});
 calls.mockResolvedValueOnce(page('a',1)).mockResolvedValueOnce(page('b',null));
 const {usage}=await readAccountPages('/report',new AbortController().signal);
 expect(usage.quota_segments).toMatchObject([{rows:[{name:'a'},{name:'b'}]},{rows:[{name:'b'}]}]);
});

it('restarts a changed report once and joins only pages of the new version',async()=>{
 const calls=vi.mocked(fetchJSON);
 calls.mockReset();
 const page=(version:string,date:string,next:number|null)=>({usage:{version,total_rows:2,next_offset:next,rows:[{date}]}});
 calls.mockResolvedValueOnce(page('old','stale',1)).mockRejectedValueOnce({status:409})
  .mockResolvedValueOnce(page('new','a',1)).mockResolvedValueOnce(page('new','b',null));
 const result=await readAccountPages('/report?granularity=hour',new AbortController().signal);
 expect(result.usage.rows).toEqual([{date:'a'},{date:'b'}]);
 expect(calls.mock.calls[3][0]).toContain('&version=new&offset=1');
 calls.mockResolvedValueOnce(page('old','a',1)).mockResolvedValueOnce(page('new','b',null));
 await expect(readAccountPages('/report',new AbortController().signal)).rejects.toThrow('已更新');
});

it.each([
 {partial:true,basis:undefined,share:undefined,expected:'10.00 | —'},
 {partial:true,basis:'interval',share:2,expected:'10.00 | 2 (5)'},
 {partial:false,basis:undefined,share:undefined,expected:'10.00 | 8 (1.25)'},
])('handles partial=$partial basis=$basis without reallocating missing projects',async({partial,basis,share,expected})=>{
 const date='2026-11-14';
 const row={date,cwd:'/visible',tokens:{},models:[{model:'known',tokens:{total_tokens:100},estimated_usd:10,actual_quota:share}]};
 mockReport({usage:{initialized:true,partial,quota_basis:basis,timezone:'UTC',quota_hours:[{hour:date+'T09:00:00Z',quota:8}],rows:[row]}},status(0,0,1900000000));
 render(<QueryClientProvider client={new QueryClient()}><CodexAccountInsights id="partial-share" name="Fixture"/></QueryClientProvider>);
 const project=(await screen.findByText('/visible')).closest('tr')!;
 expect(within(project).getAllByRole('cell')[5].textContent).toBe(expected);
});

it('keeps a later page partial',async()=>{
 const calls=vi.mocked(fetchJSON);
 calls.mockReset();
 const page=(partial:boolean,next_offset:number|null)=>({usage:{partial,version:'v',total_rows:2,next_offset,rows:[{date:'2026-11-14'}]}});
 calls.mockResolvedValueOnce(page(false,1)).mockResolvedValueOnce(page(true,null));
 const signal=new AbortController().signal;
 expect((await readAccountPages('/report',signal)).usage.partial).toBe(true);
});
it('rejects a short first page with no continuation',async()=>{
 vi.mocked(fetchJSON).mockResolvedValueOnce({usage:{partial:false,total_rows:2,next_offset:null,rows:[{date:'2026-11-14'}]}});
 await expect(readAccountPages('/report',new AbortController().signal)).rejects.toThrow('不完整');
});

it('appends row 5001 from the default continuation without repeating hourly observations',async()=>{
 const calls=vi.mocked(fetchJSON);
 calls.mockReset();
 const rows=Array.from({length:5001},(_,i)=>({date:'2026-12-26',cwd:'/'+i}));
 const quota_hours=[{hour:'2026-12-26T08:00:00Z',quota:3}];
 const base={version:'abc'.repeat(8),partial:false,total_rows:rows.length,quota_hours};
 calls.mockResolvedValueOnce({usage:{...base,next_offset:5000,rows:rows.slice(0,5000)}})
   .mockResolvedValueOnce({usage:{...base,next_offset:null,rows:rows.slice(5000)}});
 const {usage}=await readAccountPages('/report',new AbortController().signal);
 expect(calls.mock.calls[1][0]).toBe('/report?version='+base.version+'&offset=5000&limit=100');
 expect(usage.rows).toEqual(rows);
 expect(usage.quota_hours).toEqual(quota_hours);
 expect(usage.next_offset).toBeNull();
});

it('groups channel usage by agent under superAgent without merging a namesake project',async()=>{
 const makeRow=(cwd:string,amount:number,id?:string)=>{
  const metrics={tokens:{total_tokens:amount*10},estimated_usd:amount,actual_quota:amount/10};
  return {date:'2026-12-26',cwd,project_name:'superAgent',super_agent:id?{id,name:id==='a'?'QQ':'企微'}:undefined,...metrics,models:[{model:'test',...metrics}]};
 };
 const rows=[makeRow('/tabs/a/artifacts',2,'a'),makeRow('/workspaces/a',1,'a'),makeRow('/workspaces/b',4,'b'),makeRow('/project/superAgent',3)];
 vi.mocked(fetchJSON).mockImplementation(async path=>path.split('?')[0].endsWith('/insights')
  ? {usage:{rows,timezone:'UTC',quota_basis:'interval'}} : {account:{},resets:null});
 render(<QueryClientProvider client={new QueryClient()}><CodexAccountInsights id="channels" name="Fixture"/></QueryClientProvider>);
 await screen.findByText('2026-12-26');
 expect(screen.getAllByText('superAgent')).toHaveLength(2);
 const group=screen.getByText('3 个工作目录').closest('tr')!;
 expect(group).toHaveTextContent('70.0%');
 expect(screen.getByText('2 条日期｜项目记录')).toBeVisible();
 fireEvent.click(within(group).getByRole('button'));
 expect(screen.getByText('QQ').closest('tr')).toHaveTextContent('30.0%');
 expect(screen.getByText('企微').closest('tr')).toHaveTextContent('40.0%');
 fireEvent.change(screen.getByRole('combobox',{name:'统计维度'}),{target:{value:'project'}});
 expect((await screen.findAllByText('superAgent'))).toHaveLength(2);
 fireEvent.click(screen.getByRole('button',{name:'用量分析'}));
 const ranking=within(await screen.findByRole('region',{name:'项目占比'}));
 expect(ranking.getByText(reading('70.0%'))).toBeVisible();
 expect(ranking.getByText(reading('30.0%'))).toBeVisible();
 fireEvent.change(screen.getByLabelText('搜索项目或目录'),{target:{value:'QQ'}});
 fireEvent.click(screen.getByRole('button',{name:/分摊额度/}));
 expect(screen.getByRole('button',{name:/分摊额度/})).toHaveTextContent('0.3 点');
});

it('labels account usage from the current sidebar only and drops names on rename, unbinding and permission loss',async()=>{
 const client=new QueryClient();
 const tabsKey=['platform-ai-channel-tabs','viewer'];
 client.setQueryData(['auth-status'],{user:{id:'viewer',role:'admin'}});
 client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
 const web=(name:string)=>({name,channel_id:null,conversations:[{session_id:'web',title:'outdated'}]});
 const bot={channel_id:'robot',kind:'wecom_bot',name:'运维群',conversations:[{session_id:'chat',title:'小明'}]};
 client.setQueryData(tabsKey,{tabs:[web('JIRA'),bot]});
 client.setQueryData(['platform-ai-channel-tabs','other'],{tabs:[web('私有名称')]});
 const row=(id:string,name:string,cwd:string)=>{
  const metrics={estimated_usd:10,actual_quota:0.2,tokens:{total_tokens:100}};
  return {date:'2026-12-26',cwd,project_name:'superAgent',super_agent:{id,name},...metrics,models:[{model:'test',...metrics}]};
 };
 const rows=[row('web','网页 superAgent','/workspaces/web'),row('web','网页 superAgent','/tabs/web/artifacts'),row('chat','企微','/workspaces/chat')];
 vi.mocked(fetchJSON).mockImplementation(async path=>path.split('?')[0].endsWith('/insights')
  ? {usage:{rows,timezone:'UTC',quota_basis:'interval'}} : {account:{},resets:null});
 render(<QueryClientProvider client={client}><CodexAccountInsights id="names" name="Fixture"/></QueryClientProvider>);
 fireEvent.click(within((await screen.findByText('superAgent')).closest('tr')!).getByRole('button'));
 const agent=(await screen.findByText('平台 / JIRA')).closest('tr')!;
 expect(agent).toHaveTextContent('2 个工作目录');
 expect(agent).toHaveTextContent('20.00 | 0.4');
 expect(screen.getByText('企微 / 运维群 / 小明')).toBeVisible();
 expect(screen.queryByText(/私有名称|outdated/)).toBeNull();
 const input=screen.getByLabelText('搜索项目或目录');
 fireEvent.change(input,{target:{value:'jira'}});
 expect(screen.queryByText(/运维群/)).toBeNull();
 expect((await screen.findByText('平台 / JIRA')).closest('tr')).toHaveTextContent('66.7%');
 fireEvent.change(input,{target:{value:''}});
 client.setQueryData(tabsKey,{tabs:[web('工单')]});
 expect(await screen.findByText('平台 / 工单')).toBeVisible();
 expect(screen.getByText('企微')).toBeVisible();
 expect(screen.queryByText(/运维群|JIRA/)).toBeNull();
 client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'},feature_limits:{platform_ai:'none'}});
 expect(await screen.findByText('网页 superAgent')).toBeVisible();
 expect(screen.queryByText(/工单/)).toBeNull();
 client.setQueryData(['auth-status'],{user:{id:'viewer',role:'member'}});
 client.setQueryData(['rbac-me'],{permissions:{agent_api:'read'}});
 expect(await screen.findByText('网页 superAgent')).toBeVisible();
 client.setQueryData(['auth-status'],{user:{id:'viewer',role:'admin'}});
 expect(await screen.findByText('平台 / 工单')).toBeVisible();
 client.setQueryData(['rbac-me'],{permissions:{}});
 expect(await screen.findByText('网页 superAgent')).toBeVisible();
 expect(rows[0].super_agent.name).toBe('网页 superAgent');
});

it('keeps the date on top while drilling through projects and submitting users',async()=>{
 const date='2026-12-20',snapshot='2026-12-20T11:00:00Z';
 const m={tokens:{total_tokens:100},estimated_usd:5,actual_quota:2,requests:1,usd_coverage:{covered:1,total:1}};
 mockReport(path=>{
   const query=new URL(path,'https://example.test').searchParams;
   const dimension=query.get('dimension');
   const [a,b]=dimension==='user'?['成员甲','研发']:['研发','成员甲'];
   const rows=dimension?[{...m,name:a,directory_requests:dimension==='user'?1:undefined,children:[{...m,name:b,directory_requests:dimension==='user'?undefined:1}]}]:[{...m,date,project_count:1,cwd:''}];
   return {usage:{report_generated_at:snapshot,view:'periods',dimension,initialized:true,timezone:'UTC',partial:false,rows}} as unknown as ReportFixture;
 });
 render(<QueryClientProvider client={new QueryClient()}><CodexAccountInsights id="cross" name="Usage"/></QueryClientProvider>);
 expect(await screen.findByText(date)).toBeVisible();
 expect(screen.getByLabelText('展开顺序')).toHaveValue('project-user');
 expect(within(screen.getByLabelText('展开顺序')).getAllByRole('option')).toHaveLength(2);
 for(const [order,a,b] of [['project-user','研发','成员甲'],['user-project','成员甲','研发']]){
   fireEvent.change(screen.getByLabelText('展开顺序'),{target:{value:order}});
   fireEvent.click(await screen.findByRole('button',{name:'展开 '+a}));
   expect(screen.getByText(b)).toBeVisible();
   expect(screen.queryByRole('button',{name:'展开 '+b})).toBeNull();

   expect(screen.getByTitle(/1 笔按工作目录归属/)).toHaveTextContent('成员甲');
   expect(screen.getByText(date)).toBeVisible();
 }
});

it('opens period totals before details and scopes hourly expansions to one hour',async()=>{
 const calls:string[]=[];
 const date='2026-12-20',hour=date+'T10:00:00+08:00';
 const token={input_tokens:90,cached_input_tokens:10,output_tokens:10,total_tokens:100};
 const r={date,tokens:token,estimated_usd:5,actual_quota:2};
 const snapshot='2026-12-20T11:00:00Z';
 mockReport(path=>{
  calls.push(path);
  const hourly=path.includes('granularity=hour');
  const periods=path.includes('view=periods');
  if(path.includes('dimension=project'))return {usage:{view:'day',dimension:'project',report_generated_at:snapshot,rows:[{...r,name:'fixture',cwd:'/fixture'}]}} as unknown as ReportFixture;
  const row={...r,...hourly?{hour}:{},...periods?{project_count:1,cwd:''}:{cwd:'/fixture',models:[{...r,model:'example'}]}};
  return {usage:{partial:true,progress:{history_state:'retained'},report_generated_at:snapshot,...periods?{view:'periods' as const}:{},quota_basis:'interval',initialized:true,timezone:'Asia/Shanghai',rows:[row]}};
 });
 render(<QueryClientProvider client={new QueryClient()}><CodexAccountInsights id="period-account" name="Daily totals"/></QueryClientProvider>);
 expect(await screen.findByText('/fixture')).toBeVisible();
 expect(screen.queryByText(/部分项目的模型明细未返回/)).not.toBeInTheDocument();
 expect(screen.getByText(/数据不完整.*已保留旧账/)).toBeVisible();
 expect(calls[0]).toContain('view=periods');
 expect(calls[1]).toContain('from='+date+'&to='+date);
 fireEvent.change(screen.getByLabelText('统计维度'),{target:{value:'hour'}});
 expect(await screen.findByText(date+' 10:00')).toBeVisible();
 expect(screen.queryByText(/部分项目的模型明细未返回/)).not.toBeInTheDocument();
 expect(await screen.findByText('/fixture')).toBeVisible();
 expect(calls).toHaveLength(4);
 expect(calls[3]).toContain('granularity=hour&start_ms='+Date.parse(hour)+'&end_ms='+Date.parse(hour));
 fireEvent.change(screen.getByLabelText('统计维度'),{target:{value:'day'}});
 expect(screen.getByText('/fixture')).toBeVisible();
 expect(calls).toHaveLength(4);
});

it('automatically reads shares without blocking the chart or downloading project history',async()=>{
 const paths:string[]=[];
 const date='2026-12-20',hour=date+'T10:00:00+08:00';
 const metrics={tokens:{total_tokens:900},estimated_usd:5,actual_quota:2};
 let finish!:()=>void;
 const pending=new Promise<void>(resolve=>{finish=resolve;});
 vi.mocked(fetchJSON).mockImplementation(async path=>{
  if(path.includes('reset-credits'))return {account:{},resets:null};
  const hourly=path.includes('granularity=hour');
  const periods=path.includes('view=periods');
  if(hourly)paths.push(path);
  if(hourly&&!periods)await pending;
  const row={...metrics,date,...hourly?{hour}:{}};
  return {usage:{timezone:'Asia/Shanghai',partial:false,quota_basis:'interval',report_generated_at:date,
    ...(periods?{view:'periods',rows:[{...row,project_count:1}]}:{view:'rankings',rows:[{kind:'project' as const,key:'test-project',label:'test-project',tokens:900,amount:metrics.estimated_usd,quota:metrics.actual_quota}]})}};
 });
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexAccountInsights id="chart" name="Hourly"/></QueryClientProvider>);
 try{
  fireEvent.click(screen.getByRole('button',{name:'用量分析'}));
  await screen.findByRole('slider');
  fireEvent.click(screen.getByRole('button',{name:'按小时'}));
  const token=await screen.findByRole('button',{name:/Token 总量.*小时均值/});
  expect(paths).toEqual(['/codex/environments/chart/insights?granularity=hour&view=periods&include_rankings=true']);
  fireEvent.click(token);
  expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext',expect.stringContaining('900'));
  expect(screen.queryByText('未知模型')).toBeNull();
  expect(screen.queryByRole('button',{name:'查看项目占比'})).toBeNull();
  expect(await screen.findByText('正在读取项目占比…')).toBeVisible();
  expect(screen.getByRole('slider')).toBeVisible();
  finish();
  expect(await screen.findByRole('region',{name:'项目占比'})).toHaveTextContent('test-project');
  expect(screen.getByRole('button',{name:/Token 总量/})).toHaveAttribute('aria-pressed','true');
  expect(paths[1]).toContain('view=rankings');
  expect(paths).toHaveLength(2);
  fireEvent.keyDown(screen.getByRole('slider'),{key:'Enter'});
  await screen.findByText('正在读取项目占比…');
  expect(paths).toHaveLength(2);
  expect(await screen.findByRole('region',{name:'项目占比'})).toHaveTextContent('test-project');
  expect(paths[2]).toContain('start_ms='+Date.parse(hour)+'&end_ms='+Date.parse(hour));
 }finally{finish();view.unmount();client.clear();}
});

it('retains the chart on a failed ranking read and only requests the chosen dates on retry',async()=>{
 const date='2026-12-20',hour=date+'T10:00:00+08:00';
 const paths:string[]=[];
 const metrics={tokens:{total_tokens:77},actual_quota:0,estimated_usd:0};
 mockReport(path=>{
   const period=path.includes('view=periods');
   const row={date,hour,...metrics};
   if(!period){
     paths.push(path);
     if(paths.length===1)throw Error('temporary failure');
   }
   return {usage:{timezone:'Asia/Shanghai',partial:false,quota_basis:'interval',report_generated_at:date,
     ...period?{view:'periods',rows:[{...row,cwd:'',project_count:1}]}:{view:'rankings',rows:[{kind:'project' as const,key:'test-project',label:'test-project',api_amount:null,tokens:77,amount:metrics.estimated_usd,quota:metrics.actual_quota}]}}};
 });
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexAccountInsights id="retry-chart" name="Hourly"/></QueryClientProvider>);
 try{
   fireEvent.click(screen.getByRole('button',{name:'用量分析'}));
   fireEvent.click(screen.getByRole('button',{name:'按小时'}));
   await screen.findByRole('slider');
   fireEvent.click(screen.getByRole('button',{name:/时间范围/}));
   fireEvent.change(screen.getByLabelText('开始日期'),{target:{value:date}});
   fireEvent.change(screen.getByLabelText('结束日期'),{target:{value:date}});
   fireEvent.click(screen.getByRole('button',{name:'应用'}));
   expect(screen.queryByRole('button',{name:'查看项目占比'})).toBeNull();
   const alert=await screen.findByRole('alert');
   expect(screen.getByRole('button',{name:/Token 总量/})).toHaveTextContent('77');
   fireEvent.click(within(alert).getByRole('button',{name:'重试'}));
   expect(await screen.findByRole('region',{name:'项目占比'})).toBeVisible();
   expect(paths).toEqual(Array(2).fill('/codex/environments/retry-chart/insights?granularity=hour&view=rankings&from='+date+'&to='+date));
 }finally{view.unmount();client.clear();}
});

it('reads known detail pages with bounded concurrency and preserves row order',async()=>{
 let active=0,peak=0;
 vi.mocked(fetchJSON).mockImplementation(async path=>{
   const offset=Number(new URL(path,'http://fixture').searchParams.get('offset'));
   peak=Math.max(peak,++active);
   await new Promise(resolve=>setTimeout(resolve,offset===100?20:1));
   active--;
   return {usage:{version:'page',total_rows:601,rows:Array.from({length:Math.min(100,601-offset)},(_,n)=>({date:String(n+offset)})),next_offset:offset<600?offset+100:null}};
 });
 const {usage}=await readAccountPages('/report',new AbortController().signal);
 expect(usage.rows.map(row=>row.date)).toEqual(Array.from({length:601},(_,i)=>String(i)));
 expect(peak).toBeGreaterThan(1);
 expect(peak).toBeLessThanOrEqual(4);
});
it('shows exactly three token columns including the input price and weighted cache hit; details never add reasoning twice',async()=>{
 const tokens={input_tokens:1000,cached_input_tokens:750,reasoning_output_tokens:20,output_tokens:50,total_tokens:1050};
 const row={tokens,estimated_usd:1.5,usd_breakdown:{input:0.5,cache:0.2,output:0.8,reasoning:0.25}};
 mockReport({usage:{initialized:true,partial:false,timezone:'UTC',rows:[{date:'2026-11-22',cwd:'/compact-three',...row,models:[{model:'model',...row}]}]}});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><CodexAccountInsights id="three" name="Three"/></QueryClientProvider>);
 const tr=within((await screen.findByText('/compact-three')).closest('tr')!);
 const cells=tr.getAllByRole('cell');
 expect(cells).toHaveLength(7);
 expect(cells[2]).toHaveTextContent(/1K \(0.70\)\s*\|\s*75.0%/);
 expect(cells[3]).toHaveTextContent('50 (0.80)');
 expect(cells[4]).toHaveTextContent('1.05K (1.50)');
 expect(tr.queryByRole('button',{name:/输入明细/})).toBeNull();
 expect(screen.queryByRole('columnheader',{name:/推理|非缓存输入|缓存输入/})).toBeNull();
});

it('keeps missing, zero and nonzero sub-cent percentages distinct in the compact table',()=>{
 expect([undefined,0,.0001,.0099,.01,.046,75].map(value=>usagePercent(value,1)))
  .toEqual(['—','0.0%','<0.01%','<0.01%','0.01%','0.05%','75.0%']);
});
