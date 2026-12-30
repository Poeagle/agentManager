import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {fireEvent,render,screen,within} from '@testing-library/react';
import {it,expect,vi} from 'vitest';
import {CodexEngineBalanceGroupPage,CodexEngineBalancePage} from '../src/components/CodexEngineBalance';
import {fetchJSON} from '../src/lib/api';
vi.mock('../src/lib/api',()=>({fetchJSON:vi.fn(async(url:string)=>url.endsWith('/balance')?{auth_mode:'api',status:'stale',accountName:'Shared',amount:url.includes('/rounded/')?12.5418:42,currency:'USD',todayActualCost:1.25,error:'timeout',checkedAt:'2026-01-01T00:00:00Z',origin:'https://api.example.invalid'}:{usage:{rows:[],partial:false,initialized:true,checked_at:null}})}));
it('rounds the wallet balance to two decimal places',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});const view=render(<QueryClientProvider client={client}><CodexEngineBalancePage id="rounded" name="Engine"/></QueryClientProvider>);
 expect(await screen.findByText('12.54')).toBeVisible();view.unmount();client.clear();
});
it('shows a wallet with actual cost, stale status and a clear error',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexEngineBalancePage id="native" name="Engine"/></QueryClientProvider>);
 expect(await screen.findByText('42.00')).toBeVisible();
 expect(screen.getByText('1.25')).toBeVisible();expect(screen.getByText('余额查询超时')).toBeVisible();expect(screen.getByText('上次成功数据 · 已过期')).toBeVisible();
 view.unmount();client.clear();
});
it('shows a shared upstream wallet with the common statistics view',async()=>{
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
 vi.mocked(fetchJSON).mockImplementation(async(url:string)=>url.endsWith('/balance')?{auth_mode:'api',status:'available',accountName:'Shared',...(url.includes('provider%3Aa')?{amount:18,checkedAt:'2026-01-01T00:00:00Z'}:{amount:0,checkedAt:'2026-01-02T00:00:00Z'}),currency:'USD'} as any:{usage:{rows:[],partial:false}} as any);
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});const view=render(<QueryClientProvider client={client}><CodexEngineBalanceGroupPage group="group" provider={{id:'provider:a',name:'API A'}} members={[{id:'native',name:'Host'},{id:'provider:a',name:'API A'}]}/></QueryClientProvider>);
 const dialog=view.container;expect(await within(dialog).findByText('0.00')).toBeVisible();expect(within(dialog).queryByText(/18\.00/)).toBeNull();view.unmount();client.clear();vi.restoreAllMocks();
});

it('does not turn an unsafe upstream URL into a link',async()=>{
 vi.mocked(fetchJSON).mockImplementation(async(url:string)=>url.endsWith('/balance')?{auth_mode:'api',status:'available',amount:42,currency:'USD',origin:'javascript:alert(1)'} as any:{usage:{rows:[],partial:false}} as any);
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});const view=render(<QueryClientProvider client={client}><CodexEngineBalanceGroupPage group="group" provider={{id:'native',name:'Host'}} members={[{id:'native',name:'Host'}]}/></QueryClientProvider>);
 const dialog=view.container;await screen.findByText('42.00');expect(within(dialog).queryByRole('link',{name:'javascript:alert(1)'})).not.toBeInTheDocument();expect(dialog).toHaveTextContent('未提供');view.unmount();client.clear();
});
it('shows the Beijing daily estimate and coverage alongside the official wallet',async()=>{
 const api_cost={amount:2.73,coverage:{covered:2,total:3}};
 vi.mocked(fetchJSON).mockImplementation(async url=>String(url).endsWith('/balance')?{auth_mode:'api',status:'available',amount:12.34,currency:'CNY',origin:'https://api.deepseek.com'} as any:{usage:{initialized:true,partial:false,timezone:'Asia/Shanghai',api_pricing:{currency:'CNY',today:{...api_cost,date:'2026-11-22',partial:true}},rows:[{date:'2026-11-22',cwd:'/project',tokens:{total_tokens:1100000},api_cost,models:[{model:'deepseek-flash',tokens:{total_tokens:1100000},api_cost}]}]}} as any);
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexEngineBalanceGroupPage group="deepseek" provider={{id:'provider:ds',name:'ds'}} members={[{id:'provider:ds',name:'ds'}]}/></QueryClientProvider>);
 const dialog=view.container;
 const wallet=within(dialog).getByRole('table',{name:'Provider 钱包与实际扣费'});
 expect(within(wallet).getByRole('columnheader',{name:'今日预估费用'})).toBeVisible();
 const daily=await within(wallet).findByTitle('今日预估 Token 费用（北京时间 2026-11-22）');
 expect(daily).toHaveTextContent(/2\.73.*部分统计/);
 const table=within(dialog).getByRole('table',{name:'用量统计'});
 expect(within(table).queryByRole('columnheader',{name:'预估 Token 费用'})).toBeNull();
 expect(within(table).getAllByText(/2\.73\*/)).toHaveLength(2);
 fireEvent.click(within(table).getByRole('button',{name:'展开 project'}));
 expect(within(table).getByText('deepseek-flash')).toBeVisible();
 expect(within(table).getAllByText(/2\.73\*/)).toHaveLength(3);
 view.unmount();client.clear();vi.restoreAllMocks();
});

it('offers hourly analysis for API providers without a wallet group',async()=>{
 const rows=[{date:'2026-11-12',hour:'2026-11-12T10:00:00Z',cwd:'/project',tokens:{total_tokens:50},
  models:[{model:'demo',tokens:{total_tokens:50},api_cost:{amount:2,coverage:{covered:1,total:1}}}]}];
 vi.mocked(fetchJSON).mockImplementation(async url=>String(url).endsWith('/balance')
  ?{status:'available',amount:10}:{usage:{timezone:'UTC',rows}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><CodexEngineBalancePage id="solo" name="Solo"/></QueryClientProvider>);
 try {
  fireEvent.click(screen.getByRole('button',{name:'用量分析'}));
  fireEvent.click(screen.getByRole('button',{name:'按小时'}));
  expect(await screen.findByRole('slider')).toHaveAttribute('aria-valuetext','2026-11-12 18:00 · 2.00');
  expect(screen.getByRole('region',{name:'消耗趋势'})).toHaveTextContent('币种未提供');
  expect(screen.queryByRole('button',{name:/重置卡|分摊额度/})).toBeNull();
  expect(fetchJSON).toHaveBeenCalledWith('/codex/environments/solo/insights?granularity=hour&view=periods&include_rankings=true',expect.anything());
 } finally {view.unmount();client.clear();}
});

it('keeps unassigned wallet readings separate and switches both wallet and report when selecting a Key',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 vi.mocked(fetchJSON).mockImplementation(async url=>String(url).endsWith('/balance')
   ? {auth_mode:'api',status:'available',amount:String(url).includes('/first/')?12:56,currency:'USD',todayActualCost:7} as any
   : {usage:{rows:[],initialized:true,partial:false}} as any);
 const members=[{id:'first',name:'Key A'},{id:'second',name:'Key B'}];
 const view=render(<QueryClientProvider client={client}><CodexEngineBalanceGroupPage group="unassigned" provider={members[0]} members={members}/></QueryClientProvider>);
 try {
  const table=screen.getByRole('table',{name:'Provider 钱包与实际扣费'});
  const select=within(table).getByRole('combobox');
  await within(table).findByText('有效');
  expect(table).toHaveTextContent('按上游汇总 · 2 个 Key');
  expect(table).not.toHaveTextContent(/12\.00|56\.00|7\.00/);
  fireEvent.change(select,{target:{value:'second'}});
  expect(await screen.findByText('56.00')).toBeVisible();
  expect(screen.getByText('7.00')).toBeVisible();
  expect(vi.mocked(fetchJSON).mock.calls.some(([url])=>String(url).includes('/codex/environments/second/insights'))).toBe(true);
  fireEvent.change(screen.getByRole('combobox',{name:'按 Key 查看用量'}),{target:{value:''}});
  expect(screen.queryByText('56.00')).toBeNull();
  expect(vi.mocked(fetchJSON).mock.calls.some(([url])=>String(url).includes('/codex/balance-groups/unassigned/insights'))).toBe(true);
 }finally{view.unmount();client.clear();}
});
