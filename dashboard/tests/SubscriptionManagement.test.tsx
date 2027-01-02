import {reading} from './metric-reading';
import {render,screen,fireEvent,within} from '@testing-library/react';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {afterEach,it,expect,vi} from 'vitest';
import {usagePercent} from '../src/components/usage-report-data';
import {useAccountPages} from '../src/components/codex-provider-status';
import {ProviderDialog} from '../src/components/ProviderDialog';
import {fetchJSON,type CodexEnvironment} from '../src/lib/api';
vi.mock('../src/lib/api',async original=>({
 ...await original<typeof import('../src/lib/api')>(),
 api:{codexEnvironments:{quota:async()=>({quota:null})}},fetchJSON:vi.fn(),
}));
function Account({id,name}:{id:string;name:string}){
 const pages=useAccountPages([{id,name,auth_mode:'account'} as CodexEnvironment]);
 return <ProviderDialog providers={pages} onClose={()=>{}}/>;
}
afterEach(()=>{
 vi.restoreAllMocks();
 sessionStorage.clear();
});
function mockReport(report:object|(()=>object)){
 vi.mocked(fetchJSON).mockImplementation(async path=>{
  if(path.includes('/insights'))return typeof report==='function'?report():report;
  if(path.endsWith('/reset-credits'))return {account:{email:null,plan:null},resets:null};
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
 render(<QueryClientProvider client={client}><Account id="reset-snapshot" name="Fixture"/></QueryClientProvider>);
 fireEvent.click(await screen.findByRole('button',{name:'重置卡 (2)'}));
 expect(screen.getByText(reading('2.00%'))).toBeVisible();
 fireEvent.click(screen.getByRole('button',{name:'重置额度'}));
 expect(calls.mock.calls.some(([url])=>url.endsWith('/redeem'))).toBe(false);
 fireEvent.click(screen.getByRole('button',{name:'重置额度'}));
 expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('fixture@example.invalid'));
 expect(await screen.findByText(reading('100.00%'))).toBeVisible();
 expect(screen.getByText('2030-03-18 01:46:40')).toBeVisible();
 expect(screen.getByRole('button',{name:'重置卡 (1)'})).toBeVisible();
 expect(within(screen.getByRole('region',{name:'重置卡'})).getByRole('status')).toHaveTextContent('额度已重置。 额度与卡片已更新。');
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
 const dialog=()=> <QueryClientProvider client={client}><Account id="reset-uncertain" name="Fixture"/></QueryClientProvider>;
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
 render(<QueryClientProvider client={new QueryClient()}><Account id="credit-fixture" name="Fixture"/></QueryClientProvider>);
 const table=await screen.findByRole('table',{name:'Codex 账号总览'});
 expect(await within(table).findByText(reading(stale?'61.00%（上次）':'61.00%'))).toBeVisible();
 expect(within(table).getByRole('columnheader',{name:'Credits 余额'})).toBeVisible();
 const balance=within(table).getAllByRole('cell').at(-1)!;
 const number=balance.querySelector<HTMLElement>('[data-metric-value]');
 if(usageCredits?.balance!=null) {
  expect(number?.style.color).toContain(display==='1250.08'?'--usage-low':'--usage-high');
  expect(number?.textContent).toBe(display.replace('（上次）',''));
 } else expect(number).toBeNull();
 expect(balance).toHaveTextContent(display);
});
it('shows the initial background report state until a memory snapshot is available',async()=>{
 let ready=false;
 mockReport(()=>({usage:ready
  ?{initialized:true,partial:false,timezone:'UTC',rows:[{date:'2026-11-30',cwd:'/ready',tokens:{total_tokens:12}}]}
  :{report_pending:true,initialized:false,timezone:'UTC',rows:[]}}));
 render(<QueryClientProvider client={new QueryClient()}><Account id="warmup" name="Warmup"/></QueryClientProvider>);
 expect(await screen.findByText('统计数据加载中…')).toBeVisible();
 expect(screen.getByRole('button',{name:'重建用量'})).toBeDisabled();
 expect(screen.queryByRole('group',{name:'Token 用量'})).toBeNull();
 ready=true;
 fireEvent.click(screen.getByRole('button',{name:'刷新缓存'}));
 expect(await screen.findByText('已更新')).toBeVisible();
 expect(screen.queryByText('/ready')).toBeNull();
 expect(screen.queryByText('统计数据加载中…')).not.toBeInTheDocument();
 expect(screen.getByRole('button',{name:'重建用量'})).toBeEnabled();
});
it('shows a generation failure when the startup report is unavailable',async()=>{
 vi.mocked(fetchJSON).mockImplementation(async url=>String(url).split('?')[0].endsWith('/insights')
  ?{usage:{initialized:false,report_pending:false,partial:true,error:'用量报表生成失败，等待后台重试',rows:[],timezone:'UTC'}}
  :{account:{},resets:null});
 render(<QueryClientProvider client={new QueryClient()}><Account id="failed-report" name="Fixture"/></QueryClientProvider>);
 expect(await screen.findByText('用量报表生成失败，等待后台重试')).toBeVisible();
 expect(screen.queryByText('所选范围暂无用量记录')).not.toBeInTheDocument();
});
it('keeps logs and cache identifiers out of report text and tooltips',async()=>{
 mockReport({sources:[{environment:'Fixture',history:['/fixture/.codex/sessions','/fixture/.codex/archived_sessions'],cache:'/fixture/usage-csv/account'}],usage:{storage:{kind:'csv',path:'/fixture/usage-csv/account'},progress:{files_complete:6},initialized:true,partial:false,checked_at:null,timezone:'UTC',rows:[]}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><Account id="sources" name="Sources"/></QueryClientProvider>);
 try{await screen.findByText('已更新');expect(screen.getByRole('dialog',{name:'Usage'}).innerHTML).not.toContain('/fixture/');expect(screen.queryByText(/读取 6 个文件/)).toBeNull();expect(screen.queryByRole('progressbar')).toBeNull();}finally{view.unmount();client.clear();}
});

it.each(['csv','database'] as const)('hides %s storage paths even when expanding the collection timestamp',async kind=>{
 const path=kind==='csv'?'/data/usage-csv/account':'/data/agentmanager.db';
 mockReport({usage:{storage:{kind,path},initialized:true,partial:false,checked_at:'2026-11-14T08:00:00Z',timezone:'UTC',rows:[]}});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});const view=render(<QueryClientProvider client={client}><Account id="storage" name="Storage"/></QueryClientProvider>);
 try{
  await screen.findByText('已更新');
  expect(screen.getByRole('dialog',{name:'Usage'}).innerHTML).not.toContain(path);
  fireEvent.click(screen.getByText('采集详情'));
  expect(screen.getByText(/用量报表采集：/)).toBeVisible();
  expect(screen.getByText(/用量报表采集：/)).toHaveTextContent('2026/11/14 16:00:00');
  expect(screen.getByRole('dialog',{name:'采集详情'}).innerHTML).not.toContain(path);
 }finally{view.unmount();client.clear();}
});

it('keeps the account quota readable during an accepted rebuild', async () => {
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
 render(<QueryClientProvider client={client}><Account id="rebuild" name="Fixture"/></QueryClientProvider>);
 await screen.findByText(reading('90.00%'));
 fireEvent.click(screen.getByRole('button',{name:'重建用量'}));
 expect(await screen.findByText('正在重建用量…')).toBeVisible();
 expect(screen.getByText(reading('90.00%'))).toBeVisible();
 expect(screen.getByRole('button',{name:'重建用量'})).toBeDisabled();
});
it('separates carried scan warnings from an account whose older receipts cannot all be replayed',async()=>{
 const history_error='已核对 8，缺少原始回执 2，模型不同 1，日期不同 0';
 mockReport({usage:{
   initialized:true,partial:true,timezone:'UTC',checked_at:'2026-11-11T16:00:00Z',
   progress:{history_state:'retained',history_error,files_complete:100,files_total:100,errors:2,carried_errors:2,collection_error:'部分记录不可读取或缺少统计字段'},
   rows:[{date:'2026-11-11',cwd:'/retained',tokens:{total_tokens:10}}],
 }});
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><Account id="retained" name="Retained"/></QueryClientProvider>);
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
 render(<QueryClientProvider client={new QueryClient({defaultOptions:{queries:{retry:false}}})}><Account id="current" name="Current"/></QueryClientProvider>);
 await screen.findByText(/数据不完整/);
 fireEvent.click(screen.getByText('采集详情'));
 expect(screen.queryByText(/无新增异常/)).toBeNull();
 expect(screen.getByText('历史缺少回执')).toBeVisible();
 if(errors===3)expect(screen.getByText('本次新增异常 1 · 既有异常 2')).toBeVisible();
});
it('keeps missing, zero and nonzero sub-cent percentages distinct in the compact table',()=>{
 expect([undefined,0,.0001,.0099,.01,.046,75].map(value=>usagePercent(value,1)))
  .toEqual(['—','0.0%','<0.01%','<0.01%','0.01%','0.05%','75.0%']);
});
