import {CodexProviderPage} from '../src/components/CodexProviderPages';
import type {CodexEnvironment} from '../src/lib/api';

import {ClaudeWallet} from '../src/components/ClaudeWallet';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {fireEvent,render,screen,within} from '@testing-library/react';
import {it,expect,vi} from 'vitest';
import {CodexEngineBalanceGroupPage,CodexEngineBalancePage} from '../src/components/CodexEngineBalance';
import {WalletUsageDetails} from '../src/components/WalletUsageDetails';
import {fetchJSON} from '../src/lib/api';
vi.mock('../src/components/RequestInsights',()=>({
 AnalysisButton:({scope,account,accounts,name}:{scope:string;account?:string;accounts?:string[];name:string})=>
  <button title={name} data-scope={scope} data-account={account} data-accounts={accounts?.join(',')}>分析</button>,
}));
function checkAnalysis(id:string|string[],name?:string){
 const button=screen.getByRole('button',{name:'分析'});
 expect(button).toHaveAttribute('data-scope','platform');
 if(name)expect(button).toHaveAttribute('title',name);
 if(Array.isArray(id)){
  expect(button).toHaveAttribute('data-accounts',id.join(','));
  expect(button).not.toHaveAttribute('data-account');
 }else{
  expect(button).toHaveAttribute('data-account',id);
  expect(button).not.toHaveAttribute('data-accounts');
 }
 expect(screen.queryByText(/每日项目用量|用量分析/)).toBeNull();
 expect(screen.queryByRole('table',{name:'用量统计'})).toBeNull();
}

vi.mock('../src/lib/api',()=>({fetchJSON:vi.fn(async(url:string)=>url.endsWith('/balance')?{auth_mode:'api',status:'stale',accountName:'Shared',amount:url.includes('/rounded/')?12.5418:42,currency:'USD',todayActualCost:1.25,error:'timeout',checkedAt:'2026-01-01T00:00:00Z',origin:'https://api.example.invalid'}:{usage:{rows:[],partial:false,initialized:true,checked_at:null}})}));
it('rounds the wallet balance to two decimal places',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});const view=render(<QueryClientProvider client={client}><CodexEngineBalancePage id="rounded" name="Engine"/></QueryClientProvider>);
 expect(await screen.findByText('12.54')).toBeVisible();view.unmount();client.clear();
});
it('shows a wallet with actual cost, stale status and a clear error',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexEngineBalancePage id="native" name="Engine"/></QueryClientProvider>);
 expect(await screen.findByText('42.00')).toBeVisible();
 expect(screen.getByText('42.00').style.color).toContain('color-mix');
 expect(screen.getByText('1.25').style.color).toContain('--usage-low');
 expect(screen.getByText('1.25')).toBeVisible();expect(screen.getByText('上次成功值 · 余额查询超时')).toBeVisible();expect(screen.getByText('上次成功数据 · 已过期')).toBeVisible();
 view.unmount();client.clear();
});
it('shows a shared upstream wallet with Key selection',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexEngineBalanceGroupPage group="group" provider={{id:'provider:a',name:'API A'}} members={[{id:'native',name:'Host'},{id:'provider:a',name:'API A'}]}/></QueryClientProvider>);
 const dialog=view.container;await screen.findAllByText(/42\.00/);
 const table=within(dialog).getByRole('table',{name:'Provider 钱包与实际扣费'});
 expect(within(table).getAllByRole('row')).toHaveLength(2);
 expect(within(table).getByRole('combobox')).toHaveTextContent(/Host.*API A/);
 expect(table).toHaveTextContent('42.00 · 已过期');
 const link=within(table).getByRole('link',{name:'https://api.example.invalid'});
 expect(link).toHaveAttribute('href','https://api.example.invalid/');
 expect(link).toHaveAttribute('target','_blank');
 expect(link).toHaveAttribute('rel','noopener noreferrer');
 expect(within(table).getByText('按 Key 查看')).toBeVisible();
 expect(screen.queryByText('重置卡')).not.toBeInTheDocument();view.unmount();client.clear();
});
it('uses the latest successful upstream reading including a zero balance',async()=>{
 vi.mocked(fetchJSON).mockImplementation(async(url:string)=>url.endsWith('/balance')?{auth_mode:'api',status:'available',accountName:'Shared',...(url.includes('provider%3Aa')?{amount:18,checkedAt:'2026-01-01T00:00:00Z'}:{amount:0,checkedAt:'2026-01-02T00:00:00Z'}),currency:'USD'}:{usage:{rows:[],partial:false}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});const view=render(<QueryClientProvider client={client}><CodexEngineBalanceGroupPage group="group" provider={{id:'provider:a',name:'API A'}} members={[{id:'native',name:'Host'},{id:'provider:a',name:'API A'}]}/></QueryClientProvider>);
 const dialog=view.container;expect(await within(dialog).findByText('0.00')).toBeVisible();expect(within(dialog).queryByText(/18\.00/)).toBeNull();view.unmount();client.clear();vi.restoreAllMocks();
});

it('does not turn an unsafe upstream URL into a link',async()=>{
 vi.mocked(fetchJSON).mockImplementation(async(url:string)=>url.endsWith('/balance')?{auth_mode:'api',status:'available',amount:42,currency:'USD',origin:'javascript:alert(1)'}:{usage:{rows:[],partial:false}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});const view=render(<QueryClientProvider client={client}><CodexEngineBalanceGroupPage group="group" provider={{id:'native',name:'Host'}} members={[{id:'native',name:'Host'}]}/></QueryClientProvider>);
 const dialog=view.container;await screen.findByText('42.00');expect(within(dialog).queryByRole('link',{name:'javascript:alert(1)'})).not.toBeInTheDocument();expect(dialog).toHaveTextContent('未提供');view.unmount();client.clear();
});
it('shows the Beijing daily estimate and coverage alongside the official wallet',async()=>{
 const api_cost={amount:2.73,coverage:{covered:2,total:3}};
 vi.mocked(fetchJSON).mockImplementation(async url=>String(url).endsWith('/balance')?{auth_mode:'api',status:'available',amount:12.34,currency:'CNY',origin:'https://api.deepseek.com'}:{usage:{initialized:true,partial:false,timezone:'Asia/Shanghai',api_pricing:{currency:'CNY',today:{...api_cost,date:'2026-11-22',partial:true}},rows:[{date:'2026-11-22',cwd:'/project',tokens:{total_tokens:1100000},api_cost,models:[{model:'deepseek-flash',tokens:{total_tokens:1100000},api_cost}]}]}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexEngineBalanceGroupPage group="deepseek" provider={{id:'provider:ds',name:'ds'}} members={[{id:'provider:ds',name:'ds'}]}/></QueryClientProvider>);
 const dialog=view.container;
 const wallet=within(dialog).getByRole('table',{name:'Provider 钱包与实际扣费'});
 expect(within(wallet).getByRole('columnheader',{name:'今日预估费用'})).toBeVisible();
 const daily=await within(wallet).findByTitle('今日预估 Token 费用（北京时间 2026-11-22）');
 expect(daily).toHaveTextContent(/2\.73.*部分统计/);
 checkAnalysis('provider:ds','ds');
 view.unmount();client.clear();
});

it.each(['account','grok','gemini','api'] as const)('opens unified analysis for a single %s environment',async auth_mode=>{
 const provider={id:'solo',name:'Solo',auth_mode} as CodexEnvironment;
 vi.mocked(fetchJSON).mockImplementation(async url=>url.endsWith('/balance')
   ?{status:'available',amount:10}:url.endsWith('/reset-credits')?{account:{},resets:null}:{usage:{timezone:'UTC',rows:[]}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexProviderPage provider={provider} providers={[provider]}/></QueryClientProvider>);
 try {
  checkAnalysis('solo','Solo');
  if(auth_mode!=='account')expect(screen.queryByRole('button',{name:/重置卡/})).toBeNull();
 } finally {view.unmount();client.clear();}
});

it('keeps unassigned wallet readings separate and switches both wallet and analysis when selecting a Key',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 vi.mocked(fetchJSON).mockImplementation(async url=>String(url).endsWith('/balance')
   ? {auth_mode:'api',status:'available',amount:String(url).includes('/first/')?12:56,currency:'USD',todayActualCost:7}
   : {usage:{rows:[],initialized:true,partial:false}});
 const members=[{id:'first',name:'Key A'},{id:'second',name:'Key B'}];
 const view=render(<QueryClientProvider client={client}><CodexEngineBalanceGroupPage group="unassigned" provider={members[0]} members={members}/></QueryClientProvider>);
 try {
  const table=screen.getByRole('table',{name:'Provider 钱包与实际扣费'});
  const select=within(table).getByRole('combobox');
  await within(table).findByText('全部读取成功');
  expect(table).toHaveTextContent('按上游汇总 · 2 个 Key');
  expect(table).not.toHaveTextContent(/12\.00|56\.00|7\.00/);
  checkAnalysis(['first','second']);
  fireEvent.change(select,{target:{value:'second'}});
  expect(await screen.findByText('56.00')).toBeVisible();
  expect(screen.getByText('7.00')).toBeVisible();
  checkAnalysis('second','Key B');
  fireEvent.change(screen.getByRole('combobox',{name:'按 Key 查看用量'}),{target:{value:''}});
  expect(screen.queryByText('56.00')).toBeNull();
  checkAnalysis(['first','second']);
 }finally{view.unmount();client.clear();}
});

it('shows upstream cache hits and apportions the recorded charge by model prices across periods, days and models', () => {
 const client=new QueryClient();
 const rates={input:2,cached:0.2,output:10,cache_write_5m:2.5};
 client.setQueryData(['agent-model-catalog'],{models:[{model:'demo',api_pricing:{currency:'USD',bands:[{rates}]}}]});
 const counters={inputTokens:1000000,cacheReadTokens:8000000,cacheWriteTokens:1000000,outputTokens:100000,totalTokens:10100000};
 const data={currency:'USD',upstreamRate:0.04,todayInputTokens:1000000,todayCacheReadTokens:8000000,todayCacheWriteTokens:1000000,
  todayOutputTokens:100000,todayTokens:10100000,todayActualCost:3.55,todayCost:7.1,
  totalInputTokens:0,totalCacheReadTokens:0,totalCacheWriteTokens:0,totalOutputTokens:0,totalTokens:0,totalActualCost:0,
  modelStats:[{model:'demo',...counters,actualCost:7.1}],dailyUsage:[{date:'2026-12-29',...counters,actualCost:1.42}]};
 const view=render(<QueryClientProvider client={client}><WalletUsageDetails name="Key" data={data}/></QueryClientProvider>);
 try {
  fireEvent.click(screen.getByRole('button',{name:'用量概览'}));
  const table=within(screen.getByRole('table',{name:'Key 用量'}));
  expect(table.getAllByRole('columnheader').map(cell=>cell.textContent)).toEqual(['周期','总输入','缓存读取','非缓存输入','缓存写入','缓存命中率','输出','总 Token','标准费用','实际扣费']);
  expect(table.getAllByRole('row')[1].textContent).toContain('10M (3.05)8M (0.80)1M (1.00)1M (1.25)80.0%100K (0.50)10.1M7.103.55');
  expect(table.getByTitle('8,000,000 Token')).toBeVisible();
  expect(screen.queryByText('用量汇总')).toBeNull();
  expect(screen.queryByText(/括号内为预估分项费用/)).toBeNull();
  expect(table.getByTitle('预估分项费用 0.80')).toBeVisible();
  expect(within(screen.getByRole('tabpanel')).queryByLabelText('精确数值')).toBeNull();
  expect(screen.getByLabelText('精确数值')).toBeVisible();
  expect(table.getAllByRole('row')[2]).toHaveTextContent('—');
  fireEvent.click(screen.getByRole('tab',{name:'每日用量'}));
  expect(screen.getByText(/上游仅提供自然日账单/)).toBeVisible();
  expect(screen.getByRole('table',{name:'Key 每日用量'})).toHaveTextContent('8M (0.32)');
  fireEvent.click(screen.getByRole('tab',{name:'模型用量'}));
  expect(screen.getByRole('table',{name:'Key 模型用量'})).toHaveTextContent('8M (1.60)');
 } finally {view.unmount();client.clear();}
});

it('keeps unknown amounts unknown and derives missing writes only when token totals reconcile', () => {
 const client=new QueryClient();
 const view=render(<QueryClientProvider client={client}><WalletUsageDetails name="Key" data={{currency:'USD',
  todayInputTokens:20,todayOutputTokens:3,todayCacheReadTokens:80,todayTokens:103,todayActualCost:0.45,
  totalInputTokens:20,totalCacheReadTokens:80,totalTokens:190}}/></QueryClientProvider>);
 try {
  fireEvent.click(screen.getByRole('button',{name:'用量概览'}));
  const rows=within(screen.getByRole('table',{name:'Key 用量'})).getAllByRole('row');
  expect(rows[1]).toHaveTextContent('100802080.0%31030.45');
  expect(rows[2]).toHaveTextContent('—8020——190—');
  expect(rows[1].textContent).not.toContain('(');
 } finally {view.unmount();client.clear();}
});

it('blends unit prices by component and leaves unpriced model charges unsplit', () => {
 const client=new QueryClient();
 const models=[{model:'a',input:2,cached:1},{model:'b',input:6,cached:3}].map(({model,input,cached})=>({
  model,api_pricing:{currency:'USD',bands:[{rates:{input,cached,output:10}}]},
 }));
 client.setQueryData(['agent-model-catalog'],{models});
 const data={currency:'USD',todayInputTokens:100,todayCacheReadTokens:100,todayCacheWriteTokens:0,todayOutputTokens:0,
  todayActualCost:5.5,modelStats:[
   {model:'a',inputTokens:75,cacheReadTokens:25,cacheWriteTokens:0,outputTokens:0,actualCost:1.75},
   {model:'b',inputTokens:25,cacheReadTokens:75,cacheWriteTokens:0,outputTokens:0,actualCost:3.75},
   {model:'unknown',inputTokens:10,cacheReadTokens:90,cacheWriteTokens:0,outputTokens:0,actualCost:1.11},
  ]};
 const view=render(<QueryClientProvider client={client}><WalletUsageDetails name="Key" data={data}/></QueryClientProvider>);
 try {
  fireEvent.click(screen.getByRole('button',{name:'用量概览'}));
  const table=screen.getByRole('table',{name:'Key 用量'});
  expect(table).toHaveTextContent('200 (5.50)100 (2.50)100 (3.00)');
  fireEvent.click(screen.getByRole('tab',{name:'模型用量'}));
  const unknown=screen.getByRole('row',{name:/unknown/});
  expect(unknown).toHaveTextContent('90.0%');
  expect(unknown).toHaveTextContent('1.11');
  expect(unknown.textContent).not.toContain('(');
 } finally {view.unmount();client.clear();}
});

it('omits empty wallet pages, rows and columns but keeps real zero readings',()=>{
 const client=new QueryClient();
 const renderKey=(requests?:number)=> <QueryClientProvider client={client}><WalletUsageDetails name="Key"
  data={{currency:'USD',modelStats:[{model:'empty'}],dailyUsage:[{date:'2026-12-29'},
    {date:'2026-12-30',requests,actualCost:requests}]}}/></QueryClientProvider>;
 const view=render(renderKey());
 try {
  expect(view.container).toBeEmptyDOMElement();
  view.rerender(renderKey(0));
  fireEvent.click(screen.getByRole('button',{name:'每日用量 · 1 天'}));
  const dialog=within(screen.getByRole('dialog',{name:'Key 上游用量'}));
  expect(dialog.getAllByRole('tab')).toHaveLength(1);
  expect(dialog.getAllByRole('columnheader').map(cell=>cell.textContent)).toEqual(['日期','请求次数','实际扣费']);
  expect(dialog.getAllByRole('cell').map(cell=>cell.textContent)).toEqual(['2026-12-30','0','0.00']);
  view.rerender(renderKey());
  expect(screen.queryByRole('dialog')).toBeNull();
 } finally {view.unmount();client.clear();}
});

it('charts daily wallet readings by metric and filters the table without filling in missing dates',()=>{
 const client=new QueryClient();
 const data={currency:'USD',dailyUsage:[
  {date:'2026-12-05',actualCost:9,totalTokens:900,requests:35},
  {date:'2026-12-01',actualCost:0,totalTokens:0,requests:0},
  {date:'2026-12-03',cost:40,totalTokens:300,requests:12},
  {date:'2026-12-04',actualCost:3,requests:9},
 ]};
 const view=render(<QueryClientProvider client={client}><WalletUsageDetails name="Key" data={data}/></QueryClientProvider>);
 try {
  fireEvent.click(screen.getByRole('button',{name:'每日用量 · 4 天'}));
  const dialog=within(screen.getByRole('dialog',{name:'Key 上游用量'}));
  const trend=()=>dialog.getByRole('region',{name:'消耗趋势'});
  expect(dialog.getByRole('button',{name:/实际扣费.*12.00/})).toHaveAttribute('aria-pressed','true');
  expect(trend()).toHaveTextContent('均值 4.00 · 3 天');
  expect(trend()).toHaveTextContent('峰值 9.00 · 2026-12-05');
  const slider=dialog.getByRole('slider');
  expect(slider).toHaveAttribute('aria-valuemax','3');
  fireEvent.keyDown(slider,{key:'Home'});
  expect(slider).toHaveAttribute('aria-valuetext','2026-12-01 · 0.00');
  fireEvent.keyDown(slider,{key:'ArrowRight'});
  expect(slider).toHaveAttribute('aria-valuetext','2026-12-04 · 3.00');
  fireEvent.keyDown(slider,{key:'ArrowRight',shiftKey:true});
  expect(dialog.getAllByRole('row')).toHaveLength(3);
  expect(dialog.getByRole('table')).not.toHaveTextContent('2026-12-03');
  fireEvent.click(dialog.getByRole('button',{name:/Token 总量/}));
  expect(trend()).toHaveTextContent('均值 900 · 1 天');
  fireEvent.click(dialog.getByRole('button',{name:'清除选区'}));
  expect(dialog.getAllByRole('row')).toHaveLength(5);
  fireEvent.click(dialog.getByRole('button',{name:/请求次数/}));
  expect(trend()).toHaveTextContent('均值 14 · 4 天');
  fireEvent.click(dialog.getByRole('button',{name:'收起趋势图'}));
  expect(dialog.queryByRole('slider')).toBeNull();
  expect(dialog.getAllByRole('row')).toHaveLength(5);
 } finally {view.unmount();client.clear();}
});

it('labels standard cost separately and falls back to requests if no costs are provided',()=>{
 const client=new QueryClient();
 const report=(cost?:number)=><QueryClientProvider client={client}><WalletUsageDetails name="Key"
  data={{currency:'CNY',dailyUsage:[{date:'2026-12-01',requests:0,cost},{date:'2026-12-02',requests:0}]}}/></QueryClientProvider>;
 const view=render(report(2));
 try {
  fireEvent.click(screen.getByRole('button',{name:'每日用量 · 2 天'}));
  expect(screen.getByRole('button',{name:/标准费用/})).toHaveTextContent('2.00');
  expect(screen.queryByRole('button',{name:/实际扣费|Token 总量/})).toBeNull();
  view.rerender(report());
  expect(screen.getByRole('button',{name:/请求次数/})).toHaveAttribute('aria-pressed','true');
  expect(screen.getByRole('region',{name:'消耗趋势'})).toHaveTextContent('均值 0 · 2 天');
  expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext','2026-12-02 · 0');
 } finally {view.unmount();client.clear();}
});

it.each([
 ['expired',{amount:21,valid:true,upstreamStatus:'expired'},'Key 已过期'],
 ['exhausted',{amount:0,valid:true,upstreamStatus:'quota_exhausted'},'Key 额度已耗尽'],
 ['rolling',{rateLimits:[{window:'5h',limit:12,used:12,remaining:0}],upstreamStatus:'active'},'5 小时额度已用尽'],
 ['normal',{amount:24.68,valid:true},'未验证'],
] as const)('separates usage reads from call status on both wallet pages (%s)',async (scenario,input,status)=>{
 const data={status:'available',currency:'USD',...input};
 vi.mocked(fetchJSON).mockImplementation(async (url:string)=>url.endsWith('/balance')?data:{usage:{rows:[],partial:false}});
 for(const provider of ['codex','claude']){
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const view=render(<QueryClientProvider client={client}>{provider==='codex'
   ?<CodexEngineBalanceGroupPage group="group" provider={{id:'native',name:'Host'}} members={[{id:'native',name:'Host'}]}/>
   :<ClaudeWallet name="Host" id="host" actions={null} wallet={{data,isError:false,isPending:false} as Parameters<typeof ClaudeWallet>[0]["wallet"]}/>}
  </QueryClientProvider>);
  try{
   const wallet=within(screen.getByRole('table',{name:'Provider 钱包与实际扣费'}));
   expect(await wallet.findByText('读取成功')).toBeVisible();
   checkAnalysis(provider==='codex'?'native':'host','Host');
   expect(wallet.getByText(status)).toBeVisible();
   expect(wallet.queryByText('有效')).toBeNull();
   if(scenario==='rolling'){
    const limit=wallet.getByText('12.00');
    expect(limit.parentElement).toHaveTextContent('5 小时 0.00 / 12.00');
    expect(limit.style.color).toBe('');
    expect(within(limit.parentElement!).getByText('0.00').style.color).toContain('--usage-high');
   }
  }finally{view.unmount();client.clear();}
 }
});
it('shows the canonical server provider name in provider statistics',async()=>{
 vi.mocked(fetchJSON).mockImplementation(async(url:string)=>url.endsWith('/balance')?{auth_mode:'api',status:'available',amount:5,currency:'USD',origin:'http://192.168.0.104:42011'}:{usage:{rows:[],partial:false}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexEngineBalancePage id="provider:a" name="test" upstream_name="test" key_name="t1"/></QueryClientProvider>);
 expect(await screen.findByRole('button',{name:'查看 test 上游用量'})).toBeVisible();
 view.unmount();client.clear();
});
it('uses the configured upstream name for a single-key shared wallet and key names for a group',async()=>{
 vi.mocked(fetchJSON).mockImplementation(async(url:string)=>url.endsWith('/balance')?{auth_mode:'api',status:'available',amount:5,currency:'USD',origin:'http://192.168.0.104:42011'}:{usage:{rows:[],partial:false}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const provider={id:'provider:a',name:'test',upstream_name:'test',key_name:'t1'};
 const view=render(<QueryClientProvider client={client}><CodexEngineBalanceGroupPage group="group" provider={provider} members={[provider]}/></QueryClientProvider>);
 expect(await screen.findByRole('button',{name:'查看 test 上游用量'})).toBeVisible();
 view.unmount();client.clear();
 const second={id:'provider:b',name:'test · t2',upstream_name:'test',key_name:'t2'};
 const group=render(<QueryClientProvider client={client}><CodexEngineBalanceGroupPage group="group" provider={{...provider,name:'test · t1'}} members={[provider,second]}/></QueryClientProvider>);
 const picker=await screen.findByRole('combobox',{name:'按 Key 查看用量'});
 expect(within(picker).getByRole('option',{name:/t1/})).toBeInTheDocument();
 expect(within(picker).getByRole('option',{name:/t2/})).toBeInTheDocument();
 group.unmount();client.clear();
});

it('shows captured Sub2API peak multiplier and window in wallet details',async()=>{
 const data={auth_mode:'api' as const,status:'available' as const,amount:5,currency:'USD',peakRateEnabled:true,peakMultiplier:1.5,peakStart:'09:00',peakEnd:'18:00',timeZone:'Asia/Shanghai'};
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><WalletUsageDetails name="test" data={data} trigger="name"/></QueryClientProvider>);
 fireEvent.click(screen.getByRole('button',{name:'查看 test 上游用量'}));
 expect(await screen.findByText('1.5×')).toBeVisible();
 expect(screen.getByText('09:00–18:00 Asia/Shanghai')).toBeVisible();
 view.unmount();
});
