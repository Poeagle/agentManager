import {reading} from './metric-reading';
import { PhoneDailyUsage, AccountRankingButton, PhoneAgentUsage } from '../src/components/PhoneUsage';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { DailyUserUsageLabel } from '../src/components/DailyUserUsageLabel';
import { api, fetchJSON, type DailyUsageGroup } from '../src/lib/api';

vi.mock('../src/lib/api', async (original) => {
  const actual = await original<typeof import('../src/lib/api')>();
  return {
    ...actual,
    fetchJSON: vi.fn(),
    api: {
      ...actual.api,
      auth: { ...actual.api.auth, dailyUsage: vi.fn() },
      codexEnvironments: { ...actual.api.codexEnvironments, list: vi.fn(), quota: vi.fn() },
    },
  };
});

const group = (key: string, name: string, amount: number): DailyUsageGroup => ({
  key, name, children: [],
  usage: { complete: true, tokens: null, requests: 1, tool_calls: 0, tool_rounds: 0, shared_messages: 0 },
  estimated_credits: null, estimated_credits_complete: true,
  estimated_api_costs: [{amount,unit:'USD',complete:true}],
});
const apiEngine = group('provider:gpt', 'gpt', 0.90);
const free = group('account:free', 'account one', 0.80);
const report = {start_at:'2026-12-12T00:00:00.000Z',end_at:'2026-12-13T00:00:00.000Z',
  usage:apiEngine.usage,estimated_credits:null,estimated_credits_complete:true};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.auth.dailyUsage).mockImplementation(async (_zone, _signal, dimension) => ({
    ...report,reconciliation:{assigned:18,copies:5,missing_project:2,unassigned:3,unassigned_tokens:4000,inherited:1,
      projects:[{account:'Account A',project:'Alpha',requests:20,mine_usd:15.25,others_usd:2,pending_usd:0.75,pending_requests:1,total_usd:18}]},
    ...(dimension === 'engine' && {breakdown:{dimensions:['engine','project','model'],rows:[apiEngine,{...free,children:[{...group('alpha','Alpha',0.80),external_usage:{requests:199,estimated_usd:15.6414}}]}]}}),
  }));
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[
    {id:apiEngine.key!,name:apiEngine.name,kind:'provider',enabled:true,auth_mode:'api',allowed_user_ids:null},
    {id:free.key!,name:free.name,kind:'account',enabled:true,auth_mode:'account',subscription_plan:'free',allowed_user_ids:null},
  ]});
  vi.mocked(api.codexEnvironments.quota).mockResolvedValue({
    quota:{remainingPercent:95,usedPercent:5,planType:'free',checkedAt:'2026-12-12T13:01:00Z',windowDurationMins:10080,resetsAt:null},
  });
  vi.mocked(fetchJSON).mockResolvedValue({status:'available',auth_mode:'api',amount:12.34,currency:'USD',checkedAt:'2026-12-12T13:01:00Z'});
});

it.each(['admin','member'] as const)('identifies plans and shows balances only for an authorized %s', async role => {
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  client.setQueryData(['auth-status'],{user:{role}});
  const view = render(<QueryClientProvider client={client}><DailyUserUsageLabel userId="fixture"/></QueryClientProvider>);
  const user = userEvent.setup();
  try {
    await user.click(screen.getByRole('button',{name:'查看今日 Token 用量'}));
    const dialog = screen.getByRole('dialog',{name:'今日用量'});
    expect(vi.mocked(api.auth.dailyUsage).mock.calls[0][0]).toBe('Asia/Shanghai');
    expect(within(dialog).getByRole('button',{name:'按 Engine'})).toHaveAttribute('aria-pressed','true');
    const table = await within(dialog).findByRole('table',{name:'今日用量明细'});
    await within(table).findByText(reading('95%'));
    await within(table).findByText('Free');
    expect(within(table).queryAllByText(/^探测 /)).toHaveLength(0);
    expect(within(table).getByRole('row',{name:/gpt API/})).toBeVisible();
    expect(within(dialog).queryByLabelText('平台用量对账')).not.toBeInTheDocument();
    expect(dialog).not.toHaveTextContent(/全平台请求|项目金额核对|待确认 0.75/);
    expect(within(table).getByRole('columnheader',{name:'余额'})).toBeVisible();
    expect(within(table).getByText(reading('95%')).closest('td')).toBeVisible();
    expect(within(table).getByRole('rowheader',{name:/account one/})).not.toHaveTextContent('%');
    if (role==='admin') {
      const amount = await within(table).findByRole('cell',{name:'12.34'});
      expect(amount.closest('tr')?.querySelector('th')).not.toHaveTextContent('12.34');
      expect(api.auth.dailyUsage).toHaveBeenCalledWith('Asia/Shanghai',expect.any(AbortSignal),'engine','personal');
      await user.click(within(table).getByRole('button',{name:'展开 account one'}));
      const project=within(table).getByRole('row',{name:/Alpha/});
      expect(project.nextElementSibling).toHaveTextContent('平台外用量（按目录） · 199 次 · 15.64');
      expect(project).not.toHaveTextContent('15.64');
      await user.click(within(table).getByRole('button',{name:'收起 account one'}));
      expect(table).not.toHaveTextContent('15.64');
      expect(fetchJSON).toHaveBeenCalledWith('/codex/environments/provider%3Agpt/balance');
    } else {
      expect(within(dialog).queryByLabelText('平台用量对账')).not.toBeInTheDocument();
      expect(within(table).getByRole('row',{name:/gpt API/}).querySelector('td')).toBeEmptyDOMElement();
      expect(table.querySelector('tbody')).not.toHaveTextContent(/余额|12\.34/);
      expect(fetchJSON).not.toHaveBeenCalled();
    }

    await user.click(within(table).getByRole('button',{name:'预计费用排序'}));
    const labels = within(table).getAllByRole('rowheader');
    expect(labels[0]).toHaveTextContent('account one');
    expect(labels[1]).toHaveTextContent('gpt');
    await user.click(within(table).getByRole('button',{name:'筛选预计费用'}));
    const filter = within(screen.getByRole('dialog',{name:'预计费用筛选'}));
    await user.type(filter.getByRole('textbox',{name:'预计费用关键词'}),'0.90');
    await user.click(filter.getByRole('button',{name:'筛选',exact:true}));
    expect(within(table).queryByRole('rowheader',{name:/account one/})).not.toBeInTheDocument();
    expect(within(table).getByRole('rowheader',{name:/gpt/})).toBeVisible();
    await user.click(within(dialog).getByRole('button',{name:'按项目'}));
    await user.click(within(dialog).getByRole('button',{name:'关闭今日用量'}));
    await user.click(screen.getByRole('button',{name:'查看今日 Token 用量'}));
    expect(screen.getByRole('button',{name:'按 Engine'})).toHaveAttribute('aria-pressed','true');
  } finally {
    view.unmount();
    client.clear();
  }
});

it.each([[0,'0.00%'],[0.003,'<0.01%'],[1.25,'1.25%']] as const)('shows the matched quota share %s beside today’s estimated cost',async (quota,label)=>{
 const client=new QueryClient();
 vi.mocked(api.auth.dailyUsage).mockResolvedValueOnce({...report,estimated_quota_percent:quota,
   usage:{...report.usage,costs:[{unit:'credits',amount:50,complete:true}]}});
 const view=render(<QueryClientProvider client={client}><DailyUserUsageLabel userId="fixture"/></QueryClientProvider>);
 try{
  expect(await screen.findByText(reading(label))).toHaveAttribute('title',expect.stringContaining('已匹配请求'));
 }finally{view.unmount();client.clear();}
});

it('keeps personal totals separate on a phone and leaves missing estimates unknown', async () => {
  const client = new QueryClient();
  vi.mocked(api.auth.dailyUsage)
    .mockResolvedValueOnce({ ...report, usage: { ...report.usage, tokens: { total_tokens: 447300000, input_tokens: 421400000, cached_input_tokens: 387688000, output_tokens: 25900000 },
      costs: [{unit:'credits',amount:250,complete:true},{unit:'USD',amount:219.95,complete:true}] },
      estimated_quota_percent: 10.61 })
    .mockResolvedValueOnce({ ...report, usage: { ...report.usage, requests:0 }, estimated_quota_percent: null });
  const show = (id:string) => <QueryClientProvider client={client}><PhoneDailyUsage userId={id}/></QueryClientProvider>;
  const view = render(show('first'));
  try {
    expect(await screen.findByLabelText('总量 447.3M，缓存率 92%')).toHaveTextContent('447.3M (92%)');
    expect(screen.getByRole('group',{name:'当前用户今日用量'})).not.toHaveTextContent('今日');
    expect(screen.getByRole('button',{name:'查看我的今日项目排名'})).toHaveTextContent('229.95 | 10.61%');
    view.rerender(show('second'));
    expect(screen.queryByText(reading(/447\.3M/))).toBeNull();
    await screen.findByText('0');
    expect(screen.getByRole('button',{name:'查看我的今日项目排名'})).toHaveTextContent('— | —');
    expect(vi.mocked(api.auth.dailyUsage).mock.calls.map(args => args[0])).toEqual(['Asia/Shanghai','Asia/Shanghai']);
  } finally {
    view.unmount();
    client.clear();
  }
});

it('keeps quota shares separate when two subscriptions contribute to the same personal total',async()=>{
 const client=new QueryClient();
 const mixed={...report,estimated_quota_percent:null,quota_by_engine:[
   {environment_id:'native',name:'First',estimated_quota_percent:31.25},
   {environment_id:'account:two',name:'Second',estimated_quota_percent:0},
   {environment_id:'account:three',name:'Third',estimated_quota_percent:null}],
   usage:{...report.usage,costs:[{unit:'USD',amount:809.42,complete:true}]}};
 vi.mocked(api.auth.dailyUsage).mockResolvedValue(mixed);
 const view=render(<QueryClientProvider client={client}><DailyUserUsageLabel userId="fixture"/><PhoneDailyUsage userId="fixture"/></QueryClientProvider>);
 try{
  await screen.findAllByText(reading(/First 31.25%/));
  const desktop = view.container.querySelector('.conversation-daily-usage');
  expect(desktop).toHaveTextContent('First 31.25%');
  expect(desktop).toHaveTextContent('Second 0.00%');
  expect(desktop).toHaveTextContent('Third —');
  const phone = view.container.querySelector('.phone-daily');
  expect(phone).toHaveTextContent(/809.42 \| 31.25% · 0.00%$/);
  expect(phone).not.toHaveTextContent(/First|Second|Third|今日/);
 }finally{view.unmount();client.clear();}
});

it('shows all currencies separately in the mobile project ranking and itemized costs',async()=>{
 const client=new QueryClient();
 const usage={...report.usage,tokens:{total_tokens:12000,output_tokens:1200},costs:[
   {unit:'CNY',amount:1.25,complete:true,breakdown:{input:1,cache:0,output:0.25,reasoning:null}},
   {unit:'USD',amount:2,complete:true,breakdown:{input:0,cache:0,output:2,reasoning:null}},
 ]};
 vi.mocked(api.auth.dailyUsage).mockResolvedValue({...report,usage,breakdown:{dimensions:['project'],rows:[{...group('a','研发',1.25),usage}]}});
 const view=render(<QueryClientProvider client={client}><PhoneDailyUsage userId="fixture"/></QueryClientProvider>);
 try{
   await userEvent.click(screen.getByRole('button',{name:'查看我的今日项目排名'}));
   const row=await screen.findByRole('row',{name:/研发/});
   expect(within(row).getAllByRole('cell').at(-1)).toHaveTextContent(/^1.25 \/ 2.00$/);
   await userEvent.click(within(row).getByRole('button',{name:'展开 研发'}));
   expect(screen.getByRole('group',{name:'研发用量明细'})).toHaveTextContent('输出1.2K (0.25 / 2.00)');
 }finally{view.unmount();client.clear();}
});

it('opens my projects from the same snapshot and ranks them by unrounded daily cost',async()=>{
 const user=userEvent.setup();
 const client=new QueryClient();
 vi.mocked(api.auth.dailyUsage).mockImplementation(async (_zone,_signal,dimension)=>({
   ...report,estimated_quota_percent:8,
   usage:{...report.usage,requests:32,tokens:{total_tokens:74000},costs:[{unit:'USD',amount:5.005,complete:true}]},
   ...(dimension==='project'&&{breakdown:{dimensions:['project','model','engine'],rows:[
     group('a','研究',2.001),
     {...group('b','开发',2.004),usage:{...report.usage,requests:30,tool_calls:14,
       tokens:{input_tokens:20000,cached_input_tokens:18000,output_tokens:4000,reasoning_output_tokens:500,total_tokens:24000},
       cost:{unit:'credits',amount:50.1,complete:true,breakdown:{input:10,cache:5,output:35.1,reasoning:null}}}},
     {...group('c','文档',1),usage:{...report.usage,reasons:['counter_mismatch'],
       tokens:{input_tokens:200,cached_input_tokens:0,output_tokens:100,total_tokens:300}}},
   ]}}),
 }));
 const view=render(<QueryClientProvider client={client}><PhoneDailyUsage userId="fixture"/></QueryClientProvider>);
 try{
   await screen.findByText(reading('8.00%'));
   expect(api.auth.dailyUsage).toHaveBeenCalledTimes(1);
   await user.click(screen.getByRole('button',{name:'查看我的今日项目排名'}));
   const dialog=await screen.findByRole('dialog',{name:'我的今日项目排名'});
   await within(dialog).findByText('开发');
   expect(within(dialog).getAllByRole('rowheader').map(el=>el.textContent)).toEqual(['开发','研究','文档']);
   expect(dialog).toHaveTextContent('74K Token');
   expect(dialog).toHaveTextContent('32 次请求');
   expect(dialog).toHaveTextContent('预估 5.01');
   const dev=within(dialog).getByRole('row',{name:/开发/});
   expect(dev).toHaveTextContent('30');
   expect(dev).toHaveTextContent('90.00%');
   expect(dev).toHaveTextContent('24K');
   expect(dev).toHaveTextContent('2.00');
   expect(within(dialog).getByRole('row',{name:/文档/})).not.toHaveTextContent('0.00%');
   await user.click(within(dev).getByRole('button',{name:'展开 开发'}));
   const detail=within(dialog).getByRole('group',{name:'开发用量明细'});
   expect(detail).toHaveTextContent('输入20K (0.60)');
   expect(detail).not.toHaveTextContent('缓存输入');
   expect(detail).toHaveTextContent('输出4K (1.40)');
   expect(detail).not.toHaveTextContent('推理');
   expect(detail).toHaveTextContent('工具调用14');
   await user.click(within(dev).getByRole('button',{name:'收起 开发'}));
   expect(detail).not.toBeInTheDocument();
   expect(api.auth.dailyUsage).toHaveBeenCalledExactlyOnceWith('Asia/Shanghai',expect.any(AbortSignal),'project','ranking');
   await user.keyboard('{Escape}');
   expect(dialog).not.toBeInTheDocument();
 }finally{view.unmount();client.clear();}
});

it.each([false,true])('limits non-admin account rankings to personal usage for the selected account (alias=%s)',async alias=>{
 const client=new QueryClient();
 const other={...apiEngine,children:[group('other','其他账号项目',54)]};
 const current={...free,binding_aliases:['provider:legacy'],children:[{...group('a','本人项目',4),estimated_quota_percent:11.75}]};
 vi.mocked(api.auth.dailyUsage).mockResolvedValue({...report,breakdown:{dimensions:['engine','project','model'],rows:[other,current]}});
 const view=render(<QueryClientProvider client={client}>
   <AccountRankingButton name="测试账号" userId="member" amount="53%" isAdmin={false}
     account={{mode:'quota',id:alias?'provider:legacy':free.key!,path:'/unavailable'}}/>
 </QueryClientProvider>);
 try {
   await userEvent.click(screen.getByRole('button'));
   await screen.findByText('本人项目');
   expect(screen.getByText(reading('11.75%'))).toBeVisible();
   expect(screen.queryByText('其他账号项目')).toBeNull();
   expect(fetchJSON).not.toHaveBeenCalled();
 }finally{view.unmount();client.clear();}
});

it('does not carry daily amounts into a different agent or turn an unavailable report into zero',async()=>{
 const client=new QueryClient();
 const read=vi.spyOn(api.agent,'conversationUsageReport')
  .mockResolvedValueOnce({report:{rows:[{id:'1',kind:'group',at:null,expandable:false,
    usage:{...report.usage,tokens:{total_tokens:224000},cost:{amount:250,unit:'credits',complete:true}}}],next_offset:null}})
  .mockResolvedValueOnce({report:null})
  .mockResolvedValueOnce({report:{rows:[],next_offset:null}});
 const show=(id:string)=><QueryClientProvider client={client}><PhoneAgentUsage userId="fixture" sessionId={id} nativeId="n"/></QueryClientProvider>;
 const view=render(show('one'));
 try {
   const check=async(calls:number,tokens:string,amount:string,requests:string)=>waitFor(()=>{
     expect(read).toHaveBeenCalledTimes(calls);
     expect(client.isFetching()).toBe(0);
     const group=screen.getByRole('group',{name:'当前 agent 今日用量'});
     expect(within(group).getByTitle('Token 用量').textContent).toBe(tokens);
     expect(within(group).getByTitle('预估金额').textContent).toBe(amount);
     expect(group).toHaveTextContent(requests+' 次');
   });
   await check(1,'224K','10.00','1');
   view.rerender(show('two'));
   await check(2,'—','—','—');
   expect(screen.queryByText(reading(/224K/))).toBeNull();
   view.rerender(show('three'));
   await check(3,'0','0.00','0');
 }finally{view.unmount();client.clear();read.mockRestore();}
});

it('warms visible daily details once and shares the result with direct open',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const view=render(<QueryClientProvider client={client}><DailyUserUsageLabel userId="visible"/></QueryClientProvider>);
 try{
   const button=screen.getByRole('button',{name:'查看今日 Token 用量'});
   vi.spyOn(button,'getClientRects').mockReturnValue([new DOMRect(0,0,100,20)] as unknown as DOMRectList);
   const details=()=>vi.mocked(api.auth.dailyUsage).mock.calls.filter(args=>args[2]==='engine');
   await waitFor(()=>expect(details()).toHaveLength(1));
   expect(screen.queryByRole('dialog')).toBeNull();
   expect(api.codexEnvironments.quota).not.toHaveBeenCalled();
   await userEvent.click(button);
   await screen.findByRole('table',{name:'今日用量明细'});
   expect(details()).toHaveLength(1);
 }finally{view.unmount();client.clear();}
});

it('does not repeat background reconciliation on each totals update', async () => {
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  const view = render(<QueryClientProvider client={client}><DailyUserUsageLabel userId="updates"/></QueryClientProvider>);
  try {
    const button = screen.getByRole('button', {name:'查看今日 Token 用量'});
    vi.spyOn(button, 'getClientRects').mockReturnValue([new DOMRect(0,0,100,20)] as unknown as DOMRectList);
    const details = () => vi.mocked(api.auth.dailyUsage).mock.calls.filter(args=>args[2]==='engine');
    await waitFor(() => expect(details()).toHaveLength(1));
    const totals = client.getQueryCache().find({queryKey:['daily-user-usage','updates'], exact:false})!;
    client.removeQueries({queryKey:[...totals.queryKey,'breakdown']});
    client.setQueryData(totals.queryKey, {...report, usage:{...report.usage, requests:2}});
    await waitFor(() => expect(button).toHaveTextContent('2 rounds'));
    await new Promise(resolve => setTimeout(resolve,350));
    expect(details()).toHaveLength(1);
    await userEvent.click(button);
    await screen.findByRole('table',{name:'今日用量明细'});
    expect(details()).toHaveLength(2);
  } finally { view.unmount(); client.clear(); }
});

it('reads phone totals and the project ranking together without a second fetch on tap', async () => {
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const panel=render(<QueryClientProvider client={client}><PhoneDailyUsage userId="mobile"/></QueryClientProvider>);
  try {
    const button=screen.getByRole('button',{name:'查看我的今日项目排名'});
    vi.spyOn(button,'getClientRects').mockReturnValue([new DOMRect(0,0,60,20)] as unknown as DOMRectList);
    const projectReads=()=>vi.mocked(api.auth.dailyUsage).mock.calls.filter(args=>args[2]==='project');
    await waitFor(()=>expect(projectReads()).toHaveLength(1));
    expect(vi.mocked(api.auth.dailyUsage).mock.calls.some(args=>args[2]==='engine')).toBe(false);
    await userEvent.click(button);
    await screen.findByRole('dialog');
    expect(projectReads()).toHaveLength(1);
  } finally {panel.unmount();client.clear();}
});

it('uses compact counts for all daily dimensions including partial totals and expanded rows', async () => {
  const child = {...group('detail','detail',1),usage:{...apiEngine.usage,requests:999,tool_calls:0,tokens:{total_tokens:281920544}}};
  const parent = {...apiEngine,children:[child],usage:{...apiEngine.usage,complete:false,requests:12000,tool_calls:1000000,
    tokens:{total_tokens:3230000000,input_tokens:3229000000,cached_input_tokens:3200000000,output_tokens:1000000}}};
  vi.mocked(api.auth.dailyUsage).mockImplementation(async (_zone,_signal,dimension='engine')=>({
    ...report,breakdown:{dimensions:[dimension,dimension==='project'?'model':'project'],rows:[parent]},
  }));
  const client=new QueryClient();
  const user=userEvent.setup();
  const view=render(<QueryClientProvider client={client}><DailyUserUsageLabel userId="fixture"/></QueryClientProvider>);
  try {
    await user.click(screen.getByRole('button',{name:'查看今日 Token 用量'}));
    for (const name of ['按 Engine','按项目','按模型']) {
      await user.click(screen.getByRole('button',{name,exact:true}));
      const table=within(await screen.findByRole('table',{name:'今日用量明细'}));
      const toggle=await table.findByRole('button',{name:'展开 gpt'});
      expect(table.getByRole('row',{name:/gpt/}).textContent).toContain('≥3.23B');
      expect(table.getByRole('row',{name:/gpt/}).textContent).toContain('12K1M');
      await user.click(toggle);
      const row=await table.findByRole('row',{name:/detail/});
      expect(row).toHaveTextContent('281.92M');
      expect(row).toHaveTextContent('999');
    }
  } finally {view.unmount();client.clear();}
});

it.each([null,0])('keeps unavailable balances blank and preserves zero (%s)',async amount=>{
  vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[
    {id:apiEngine.key!,name:'gpt',kind:'provider',enabled:true,auth_mode:'api',allowed_user_ids:null},
  ]});
  vi.mocked(fetchJSON).mockResolvedValue({status:'available',auth_mode:'api',amount,currency:'USD'});
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  client.setQueryData(['auth-status'],{user:{role:'admin'}});
  const view=render(<QueryClientProvider client={client}><DailyUserUsageLabel userId="fixture"/></QueryClientProvider>);
  try {
    await userEvent.click(screen.getByRole('button',{name:'查看今日 Token 用量'}));
    const table=await screen.findByRole('table',{name:'今日用量明细'});
    await within(table).findByRole('rowheader',{name:'gpt API'});
    await waitFor(()=>expect(fetchJSON).toHaveBeenCalled());
    if(amount==null) expect(within(table).queryByRole('columnheader',{name:'余额'})).toBeNull();
    else {
      await within(table).findByRole('columnheader',{name:'余额'});
      expect(within(table).getByRole('row',{name:/gpt API/}).querySelector('td')).toHaveTextContent(/^0$/);
    }
  }finally{view.unmount();client.clear();}
});
