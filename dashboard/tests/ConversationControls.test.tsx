import {reading} from './metric-reading';
import {sessionAgent} from '../src/lib/agents';
import {act,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {beforeEach,afterEach,describe,expect,it,vi} from 'vitest';
import {ConversationControls} from '../src/components/ConversationControls';
import {api,type ConversationControlsData} from '../src/lib/api';
import type {SessionMetadata} from '../src/lib/session-metadata';
vi.mock('../src/lib/api',()=>({api:{sessionEnvironments:{forSession:vi.fn(async()=>({current:'provider:provider-a',environments:[{id:'provider:provider-a',kind:'provider',provider:'provider-a',name:'A',auth_mode:'account',can_control:true},{id:'provider:provider-b',kind:'provider',provider:'provider-b',name:'B',can_control:true}]})),sessionModels:vi.fn(async()=>({state:'ready',models:[{model:'model-b',name:'B',provider:'provider-b',efforts:[{value:'low'}],defaultEffort:'low'}]})),transfer:vi.fn(async()=>({ok:true}))},agent:{tabUsage:vi.fn(async()=>({usage:null})),controls:vi.fn(),setControls:vi.fn(),contextBreakdown:vi.fn(),conversationMetadata:vi.fn(async()=>({metadata:null})),conversationUsageReport:vi.fn(async()=>({report:null})),conversationUsageIntervals:vi.fn(async()=>({intervals:null}))},sessions:{compactConversation:vi.fn().mockResolvedValue({ok:true})}}}));
let client:QueryClient,data:ConversationControlsData;
beforeEach(()=>{client=new QueryClient({defaultOptions:{queries:{retry:false}}});data={agent:{...sessionAgent({cli_type:'codex'}),capabilities:{...sessionAgent({cli_type:'codex'}).capabilities,contextBreakdown:true}},engine_version:'0.166.0',git:{branch:'main',changes:2},state:'active',model:'model-a',effort:'high',provider:'openai',cwd:'/project',cli_version:'0.test',permission:'workspace-write',approval:'never',service_tier:null,usage:{total:{total_tokens:400000},last:{total_tokens:12000,input_tokens:11000,cached_input_tokens:9000,output_tokens:1000},window:40000},limits:[{used_percent:25,minutes:10080,resets_at:1900000000}],models:[{model:'model-a',name:'Model A',description:'默认',efforts:[{value:'high',description:''}],defaultEffort:'high'},{model:'model-b',name:'Model B',description:'另一模型',efforts:[{value:'low',description:''},{value:'medium',description:''}],defaultEffort:'low'}],can_edit:true,loaded:true,pending:null,warning:null,native_id:'native',checked_at:'2026-10-31T02:00:00Z',usage_observed_at:'2026-10-31T01:59:00Z'};vi.mocked(api.agent.controls).mockImplementation(async()=>data);vi.mocked(api.agent.setControls).mockImplementation(async(_id,value)=>({ok:true,pending:null,...value}));});
afterEach(()=>client.clear());
const mount=()=>render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active/></QueryClientProvider>);
describe('compact conversation controls',()=>{
 it('keeps native occupancy without requesting unsupported breakdowns',async()=>{
  data.agent={...data.agent!,capabilities:{...data.agent!.capabilities,contextBreakdown:false}};
  vi.mocked(api.agent.contextBreakdown).mockClear();
  mount();fireEvent.click(await screen.findByText(reading('Context 40K | 30%')));
  expect(api.agent.contextBreakdown).not.toHaveBeenCalled();
  expect(screen.queryByRole('button',{name:'View context token details'})).toBeNull();
 });
 it('prefers the later observation when a cached usage frame and refreshed controls share one receipt',async()=>{
  const observed='2026-10-31T01:59:00Z';
  data.usage={total:{total_tokens:14062},last:{total_tokens:14062,input_tokens:14062,cached_input_tokens:0,output_tokens:0},window:100000};
  data.usage_observed_at=observed;
  client.setQueryData(['conversation-usage','s'],{native_id:'native',observed_at:observed,received_at:Date.now()-60000,usage:{...data.usage,window:1000000}});
  mount();
  expect(await screen.findByText(reading('Context 100K | 14%'))).toBeTruthy();
  act(()=>client.setQueryData(['conversation-usage','s'],{native_id:'native',observed_at:observed,received_at:Date.now()+1000,usage:{...data.usage,window:200000}}));
  expect(await screen.findByText(reading('Context 200K | 7%'))).toBeTruthy();
 });
 it('shows the upstream alongside the selected API Key without changing the provider ID',async()=>{
  data.agent={...data.agent!,id:'deepseek',label:'dsh',environmentSelector:undefined};
  data.provider='gpt';
  data.native_id='native-1';
  data.account_target={current:'bound',name:'Gateway · gpt',environments:[{id:'official',name:'Codex · 示例'},{id:'other',name:'Other · gpt'}]};
  mount();
  const choice=await screen.findByRole('combobox',{name:'选择账号 / API Key'});
  expect(choice).toHaveDisplayValue('Gateway · gpt');
  expect(choice).toHaveValue('bound');
  expect(screen.getByRole('option',{name:'Codex · 示例'})).toHaveValue('official');
  expect(screen.getByRole('option',{name:'Other · gpt'})).toHaveValue('other');
 });
 it.each(['pi','deepseek','opencode','freehand'])('shows the bound %s account even when no alternative is authorized',async id=>{
  data.agent={...data.agent!,id,label:id,environmentSelector:undefined};
  data.provider='Codex · 示例';
  data.native_id='native-1';
  data.account_target={current:'bound',environments:[]};
  mount();
  const choice=await screen.findByRole('combobox',{name:'选择账号 / API Key'});
  expect(choice).toHaveValue('bound');
  expect(choice).toHaveDisplayValue('Codex · 示例');
  expect(choice).toBeDisabled();
 });
 it.each(['codex','claude'])('limits phone controls to the current service and editable capabilities for %s',async agent=>{
  data.agent=sessionAgent({cli_type:agent});
  data.models[1].provider='other';
  data.can_edit_features={effort:false};
  render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active phone/></QueryClientProvider>);
  const select=await screen.findByRole('combobox',{name:'选择模型'});
  expect(within(select).getAllByRole('option')).toHaveLength(1);
  expect(select).toHaveDisplayValue('Model A');
  expect(screen.getAllByRole('combobox')).toHaveLength(1);
  expect(screen.queryByRole('button',{name:/Fast/})).toBeNull();
 });
 it.each(['codex','claude'])('keeps the current %s account on failed phone transfer and locks sending only during transfer',async agent=>{
  data.agent=sessionAgent({cli_type:agent});
  data.can_edit=false;
  const saving=vi.fn(), slot=document.createElement('div');
  const transfer=vi.mocked(api.sessionEnvironments.transfer).mockClear().mockRejectedValueOnce(Error('目标不可用'));
  const controls=(busy:boolean)=><QueryClientProvider client={client}>
   <ConversationControls active phone sessionId="s" busy={busy} accountTarget={slot} onSavingChange={saving}/>
  </QueryClientProvider>;
  const view=render(controls(true));
  const select=await within(slot).findByRole('combobox',{name:agent==='codex'?'选择 Codex 账号环境':'选择 Claude Provider'});
  expect(select).toHaveDisplayValue('A');
  expect(select).toBeDisabled();
  view.rerender(controls(false));
  expect(select).toBeEnabled();
  fireEvent.change(select,{target:{value:'provider:provider-b'}});
  expect(select).toBeDisabled();
  expect(select).toHaveDisplayValue('A');
  expect(await screen.findByRole('alert')).toHaveTextContent('目标不可用');
  expect(select).toHaveDisplayValue('A');
  expect(select).toBeEnabled();
  expect(saving.mock.calls).toEqual([[true],[false]]);
  expect(transfer).toHaveBeenCalledWith('s',{environment_id:'provider:provider-b',model:'model-b',
   effort:agent==='codex'?'low':'',provider:'provider-b',expected_native_id:'native'});
  fireEvent.click(screen.getByRole('button',{name:'关闭'}));
  expect(screen.queryByRole('alert')).toBeNull();
 });
 it('shows a phone account without switching rights and hides unauthorized alternatives',async()=>{
  vi.mocked(api.sessionEnvironments.forSession).mockResolvedValueOnce({current:'shared',environments:[
   {id:'shared',name:'只读',kind:'account',enabled:true,allowed_user_ids:null,can_control:false},
   {id:'hidden',name:'其他账号',kind:'account',enabled:true,allowed_user_ids:null,can_control:false},
   {id:'offline',name:'停用',kind:'account',enabled:false,allowed_user_ids:null,can_control:true},
  ]});
  const slot=document.createElement('div');
  render(<QueryClientProvider client={client}><ConversationControls active phone accountTarget={slot} sessionId="s"/></QueryClientProvider>);
  const select=await within(slot).findByRole('combobox');
  expect(select).toHaveDisplayValue('只读');
  expect(select).toBeDisabled();
  expect(within(select).queryByRole('option',{name:'其他账号'})).toBeNull();
  expect(within(select).getByRole('option',{name:'停用'})).toBeDisabled();
 });
 it('keeps the phone model and unlocks the composer after a failed change',async()=>{
  const saving=vi.fn();
  vi.mocked(api.agent.setControls).mockRejectedValueOnce(new Error('未能保存模型'));
  render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active phone onSavingChange={saving}/></QueryClientProvider>);
  const select=await screen.findByRole('combobox',{name:'选择模型'});
  fireEvent.change(select,{target:{value:'model-b'}});
  expect(await screen.findByRole('alert')).toHaveTextContent('未能保存模型');
  expect(select).toHaveDisplayValue('Model A');
  expect(saving.mock.calls).toEqual([[true],[false]]);
  fireEvent.click(screen.getByRole('button',{name:'关闭'}));
  expect(screen.queryByRole('alert')).toBeNull();
 });
 it.each(['codex','claude'])('keeps the refresh started by session replacement for %s',async agent=>{
  data.agent=sessionAgent({cli_type:agent});
  const controls=vi.mocked(api.agent.controls).mockClear();
  const replace=async()=>{void client.invalidateQueries({queryKey:['conversation-controls','s']});};
  render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active onNewConversation={replace}/></QueryClientProvider>);
  const button=await screen.findByRole('button',{name:'新开',exact:true});
  let finish!:()=>void;
  const pending=new Promise<void>(resolve=>{finish=resolve;});
  controls.mockImplementation(async()=>{await pending;return data;});
  fireEvent.click(button);
  await waitFor(()=>expect(button).toBeEnabled());
  await act(async()=>finish());
  expect(controls).toHaveBeenCalledTimes(2);
 });
 it.each(['codex','claude'])('shows the current use-only environment without granting control for %s',async agent=>{
  data.agent=sessionAgent({cli_type:agent});
  vi.mocked(api.sessionEnvironments.forSession).mockResolvedValueOnce({current:'shared',environments:[
   {id:'native',name:'Native',kind:'native',enabled:true,allowed_user_ids:null,can_control:true},
   {id:'shared',name:'Grok 2',kind:'provider',enabled:true,allowed_user_ids:null,can_control:false},
   {id:'other',name:'Other',kind:'provider',enabled:true,allowed_user_ids:null,can_control:false},
  ]});
  mount();
  const select=await screen.findByRole('combobox',{name:/选择 .+ (Provider|账号环境)/});
  expect(select).toHaveDisplayValue('Grok 2');
  expect(within(select).getByRole('option',{name:'Grok 2'})).toBeDisabled();
  expect(within(select).queryByRole('option',{name:'Other'})).toBeNull();
  expect(within(select).getByRole('option',{name:'Native'})).toBeEnabled();
 });
 it('never displays the first alternative as the current provider when its binding is unavailable',async()=>{
  data.agent=sessionAgent({cli_type:'claude'});
  vi.mocked(api.sessionEnvironments.forSession).mockResolvedValueOnce({current:'missing',environments:[
   {id:'native',name:'Anthropic',kind:'native',enabled:true,allowed_user_ids:null,can_control:true},
  ]});
  mount();
  const select=await screen.findByRole('combobox',{name:'选择 Claude Provider'});
  expect(select).toHaveDisplayValue('当前环境不可用');
  expect(select).toBeEnabled();
 });
 it('uses the provider selector even when the native environment is unavailable',async()=>{
  data.agent=sessionAgent({cli_type:'claude'});
  const transfer=vi.mocked(api.sessionEnvironments.transfer).mockClear();
  mount();
  const select=await screen.findByRole('combobox',{name:'选择 Claude Provider'});
  fireEvent.change(select,{target:{value:'provider:provider-b'}});
  await waitFor(()=>expect(transfer).toHaveBeenCalledWith('s',{
    environment_id:'provider:provider-b',provider:'provider-b',model:'model-b',effort:'',expected_native_id:'native',
  }));
 });
 it.each(['compact', 'brief', 'account'] as const)('waits for the active turn to settle before %s', async action => {
  let settle!: (id: string) => void;
  const beforeBusyAction = vi.fn(() => new Promise<string>(resolve => { settle = resolve; }));
  const onCompact = vi.fn().mockResolvedValue(undefined);
  const onBrief = vi.fn().mockResolvedValue(undefined);
  const transfer = vi.mocked(api.sessionEnvironments.transfer).mockClear();
  render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active busy
    beforeBusyAction={beforeBusyAction} onCompact={onCompact} onBrief={onBrief} /></QueryClientProvider>);
  if (action === 'account') {
   const account = await screen.findByRole('combobox', { name:'选择 Codex 账号环境' });
   expect(account).toBeEnabled();
   fireEvent.change(account, { target:{value:'provider:provider-b'} });
  } else {
   const button = await screen.findByRole('button', { name:action === 'compact' ? '压缩' : '简要压缩', exact:true });
   expect(button).toBeEnabled();
   fireEvent.click(button);
  }
  await waitFor(() => expect(beforeBusyAction).toHaveBeenCalledOnce());
  for (const operation of [onCompact, onBrief, transfer]) expect(operation).not.toHaveBeenCalled();
  await act(async () => settle('native'));
  await waitFor(() => expect({ compact:onCompact, brief:onBrief, account:transfer }[action]).toHaveBeenCalledOnce());
 });

 it('leaves the conversation unchanged when the stop result is unknown', async () => {
  const onCompact = vi.fn(), onBrief = vi.fn();
  const beforeBusyAction = vi.fn().mockRejectedValue(new Error('停止结果暂未确认'));
  render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active busy
    beforeBusyAction={beforeBusyAction} onCompact={onCompact} onBrief={onBrief} /></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button', { name:'简要压缩', exact:true }));
  expect(await screen.findByRole('alert')).toHaveTextContent('停止结果暂未确认');
  expect(onBrief).not.toHaveBeenCalled();
  expect(onCompact).not.toHaveBeenCalled();
 });

 it.each(['codex','claude'])('shows the actual usage status and clears it after settlement for %s',async agent=>{
  data={...data,agent:sessionAgent({cli_type:agent})};
  const pending:SessionMetadata={native_id:'native',revision:1,observed_at:null,status:'pending',reasons:[],
    totals:{tokens:{input_tokens:100,cached_input_tokens:90,output_tokens:10,total_tokens:110},requests:1,tool_calls:0,tool_rounds:0,cost:null},
    latest:null,user_inputs:1,completed_turns:0,cache_drop_count:0};
  const view=(metadata:SessionMetadata)=><QueryClientProvider client={client}><ConversationControls sessionId="s" active metadata={metadata}/></QueryClientProvider>;
  const {rerender}=render(view(pending));
  expect(await screen.findByText('等待用量回执')).toBeVisible();
  expect(screen.getByLabelText('Cumulative token usage')).toHaveTextContent('110');
  rerender(view({...pending,reasons:['backfill']}));
  expect(screen.getByText('正在回填历史用量')).toBeVisible();
  rerender(view({...pending,reasons:['incomplete_record']}));
  expect(screen.getByText('等待原生记录写入完成')).toBeVisible();
  rerender(view({...pending,status:'complete'}));
  expect(screen.queryByText(/等待用量|正在回填|等待原生记录/)).toBeNull();
 });
 it('retains all cumulative token metrics while displaying window capacity only in Context',async()=>{
  data={...data,usage:{total:{total_tokens:330800000,input_tokens:330200000,cached_input_tokens:327800000,reasoning_output_tokens:286200,output_tokens:627600},last:{total_tokens:104500},window:475000}};
  mount();expect(await screen.findByText(reading('Context 475K | 22%'))).toBeVisible();
  const tokens=screen.getByLabelText('Cumulative token usage');
  expect(tokens).toHaveTextContent('Tokens Total｜Input｜Cache｜Reasoning｜Output : 330.8M｜2.4M｜327.8M｜286.2K｜627.6K');
  expect(tokens).not.toHaveTextContent('Window');expect(tokens).not.toHaveTextContent('475K');
  expect(within(tokens).getByText(reading('327.8M'))).toHaveAttribute('title','累计命中缓存的输入 Token（327,800,000）');
  const calls=vi.mocked(api.agent.controls).mock.calls.length;
  await act(async()=>{client.setQueryData(['conversation-usage','s'],{native_id:'native',observed_at:'2026-11-16T01:00:00Z',usage:{total:{total_tokens:331000000,input_tokens:330400000,cached_input_tokens:328000000,reasoning_output_tokens:286300,output_tokens:627800},last:{total_tokens:120000},window:475000}});});
  await waitFor(()=>expect(tokens).toHaveTextContent('Tokens Total｜Input｜Cache｜Reasoning｜Output : 331M｜2.4M｜328M｜286.3K｜627.8K'));
  expect(api.agent.controls).toHaveBeenCalledTimes(calls);
 });
 it('shows total input including cache when only basic counts were returned',async()=>{
  data={...data,usage:{total:{total_tokens:16000,input_tokens:15910,output_tokens:90},last:{},window:128000}};
  mount();const tokens=await screen.findByLabelText('Cumulative token usage');
  expect(tokens).toHaveTextContent('Tokens Total｜总输入｜Output : 16K｜15.9K｜90');
  expect(tokens).not.toHaveTextContent(/Cache|Reasoning/);
 });
 it('shows known zero token counts and omits missing cumulative metrics',async()=>{
  data={...data,usage:{total:{input_tokens:0,output_tokens:1000},last:{},window:475000}};
  mount();const tokens=await screen.findByLabelText('Cumulative token usage');
  expect(tokens).toHaveTextContent('Tokens Input｜Output : 0｜1K');
  expect(tokens).not.toHaveTextContent(/Window|Total|Cache|Reasoning/);
  expect(screen.queryByRole('button',{name:'View context token details'})).not.toBeInTheDocument();
 });
 it.each([null,{total:{},last:{total_tokens:12000},window:40000}])('omits token consumption when cumulative counts are unavailable',async usage=>{
  data={...data,usage};mount();await screen.findByRole('button',{name:'Details'});
  expect(screen.queryByLabelText('Cumulative token usage')).not.toBeInTheDocument();
 });

 it.each(['codex','claude'])('distinguishes the active window from the model limit for %s',async agent=>{
  data.agent=sessionAgent({cli_type:agent});
  data.models[0]={...data.models[0],context_window:1050000,official_context_window:1050000};
  data.usage={total:{total_tokens:57478},last:{total_tokens:29068},window:237500};
  mount();
  expect(await screen.findByText(reading('Context 237.5K | 12%'))).toBeVisible();
  fireEvent.mouseEnter(screen.getByRole('combobox',{name:'选择模型'}).closest('label')!);
  const tooltip=screen.getByRole('tooltip');
  expect(tooltip).toHaveTextContent('当前可用上下文237,500 tokens');
  expect(tooltip).toHaveTextContent('官方上下文1,050,000 tokens');
  await act(async()=>{client.setQueryData(['conversation-usage','s'],{native_id:'native',observed_at:'2026-11-16T01:00:00Z',usage:{total:{},last:{total_tokens:40000},window:80000}});});
  expect(await screen.findByText(reading('Context 80K | 50%'))).toBeVisible();
  expect(tooltip).toHaveTextContent('当前可用上下文80,000 tokens');
 });
 it('shows window capacity beside context usage and updates both from live events',async()=>{
  data={...data,usage:{total:{total_tokens:9999999},last:{total_tokens:166250},window:475000}};
  mount();expect(await screen.findByText(reading('Context 475K | 35%'))).toBeVisible();
  expect(screen.getByRole('button',{name:'View context token details'})).toHaveAttribute('title',expect.stringContaining('475,000 tokens'));
  expect(screen.queryByText(/Tokens Window/)).not.toBeInTheDocument();expect(within(screen.getByLabelText('Cumulative token usage')).getByText(reading('10M'))).toBeVisible();
  await act(async()=>{client.setQueryData(['conversation-usage','s'],{native_id:'native',observed_at:'2026-11-16T01:00:00Z',usage:{total:{},last:{total_tokens:40000},window:80000}});});
  expect(await screen.findByText(reading('Context 80K | 50%'))).toBeVisible();
 });
 it.each([{total:{},last:{total_tokens:100}}, {total:{},last:{total_tokens:100},window:0}, {total:{},last:{},window:475000}])('omits the context indicator when capacity or recent usage is unknown',async usage=>{
  data={...data,usage};mount();await screen.findByRole('button',{name:'Details'});
  expect(screen.queryByRole('button',{name:'View context token details'})).not.toBeInTheDocument();
 });
 it.each(['codex','claude'])('omits weekly quota but keeps shorter limits in the %s status bar',async agent=>{
  data={...data,agent:sessionAgent({cli_type:agent}),limits:[...data.limits,{used_percent:40,minutes:300,resets_at:null}]};
  mount();
  expect(await screen.findByText(reading('5h remaining 60%'))).toBeVisible();
  expect(screen.queryByText(/Weekly remaining/)).not.toBeInTheDocument();
  expect(screen.queryByLabelText(/Weekly remaining/)).not.toBeInTheDocument();
 });
 it('dismisses model details while selecting and restores them after focus leaves',async()=>{
  mount();const select=await screen.findByRole('combobox',{name:'选择模型'}),label=select.closest('label')!;
  fireEvent.mouseEnter(label);expect(screen.getByRole('tooltip')).toBeVisible();fireEvent.pointerDown(select);fireEvent.focus(select);expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  fireEvent.mouseLeave(label);fireEvent.mouseEnter(label);expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();fireEvent.blur(select);fireEvent.mouseEnter(label);expect(screen.getByRole('tooltip')).toBeVisible();
 });
 it('does not present subscription reference credits as API pricing',async()=>{
  data.models[0]={...data.models[0],reference_credits:{input:25,cached:1.25,output:125,as_of:'2026-11-11'}};
  vi.mocked(api.sessionEnvironments.forSession).mockResolvedValueOnce({current:'provider:a',environments:[{id:'provider:a',name:'API',kind:'provider',auth_mode:'api',enabled:true,allowed_user_ids:null}]});
  mount();const select=await screen.findByRole('combobox',{name:'选择模型'});await waitFor(()=>expect(api.sessionEnvironments.forSession).toHaveBeenCalled());fireEvent.focus(select);
  const tooltip=screen.getByRole('tooltip');expect(tooltip).not.toHaveTextContent('Credits 每百万 Token');expect(tooltip).toHaveTextContent('计费标准未提供');expect(screen.queryByText(/Weekly remaining/)).not.toBeInTheDocument();
 });
 it('shows the official API model release and peak/off-peak tariff on hover',async()=>{
  data={...data,model:'deepseek-flash',models:[{...data.models[0],model:'deepseek-flash',name:'deepseek-flash',release_date:'2026-10-17',api_pricing:{currency:'CNY',peak:{cached:0.04,input:2,output:8},off_peak:{cached:0.02,input:1,output:4},timezone:'Asia/Shanghai',peak_hours:[[9,12],[14,18]],source:'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/'}}]};
  vi.mocked(api.sessionEnvironments.forSession).mockResolvedValueOnce({current:'provider:a',environments:[{id:'provider:a',name:'API',kind:'provider',auth_mode:'api',enabled:true,allowed_user_ids:null}]});
  mount();const select=await screen.findByRole('combobox',{name:'选择模型'});fireEvent.mouseEnter(select.closest('label')!);
  const tooltip=screen.getByRole('tooltip');expect(tooltip).toHaveTextContent('2026-10-17');expect(tooltip).toHaveTextContent(/高峰.*0.04.*2.*8/);expect(tooltip).toHaveTextContent(/空闲.*0.02.*1.*4/);expect(tooltip).toHaveTextContent(/09:00.*12:00.*14:00.*18:00/);
 });
 it('shows selected account model details and USD-equivalent reference pricing on focus',async()=>{
  data.models[0]={...data.models[0],context_window:128000,input_modalities:['text','image'],release_date:'2026-01-01',reference_credits:{input:25,cached:1.25,output:125,as_of:'2026-11-11'}};
  vi.mocked(api.sessionEnvironments.forSession).mockResolvedValueOnce({current:'native',environments:[{id:'native',name:'Account',kind:'native',auth_mode:'account',enabled:true,allowed_user_ids:null}]});
  mount();const select=await screen.findByRole('combobox',{name:'选择模型'});await waitFor(()=>expect(api.sessionEnvironments.forSession).toHaveBeenCalled());
  fireEvent.focus(select);const tooltip=screen.getByRole('tooltip');
  expect(tooltip).toHaveTextContent('2026-01-01');expect(tooltip).toHaveTextContent('128,000 tokens');expect(tooltip).toHaveTextContent('text、image');expect(tooltip).toHaveTextContent('USD 等值 / 百万 Token');expect(tooltip).toHaveTextContent('输入 1 · 缓存 0.05 · 输出 5');expect(tooltip).toHaveTextContent('非实际账单');expect(tooltip).not.toHaveTextContent('Credits');
  fireEvent.blur(select);expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
 });

 it.each(['codex','claude'])('shows the API multiplier used for converted prices even with account credits for %s',async agent=>{
  data.agent=sessionAgent({cli_type:agent});
  data.provider='provider-a';
  data.models[0]={...data.models[0],provider:'provider-a',
    reference_credits:{input:25,cached:1.25,output:125,as_of:'2026-11-11'},
    api_pricing:{currency:'USD',source:'official',reference_only:true,provider_multiplier:0.07,
      bands:[{rates:{input:8,cached:0.4,output:40}},{rates:{input:16,cached:0.8,output:60}}]}};
  vi.mocked(api.sessionEnvironments.forSession).mockResolvedValueOnce({current:'provider:a',environments:[
    {id:'provider:a',name:'API',kind:'provider',provider:'provider-a',auth_mode:'api',enabled:true,allowed_user_ids:null,can_control:true},
  ]});
  mount();
  const select=await screen.findByRole('combobox',{name:'选择模型'});
  await within(select).findByRole('option',{name:'Model A'});
  fireEvent.mouseEnter(select.closest('label')!);
  const tooltip=screen.getByRole('tooltip');
  expect(tooltip).toHaveTextContent('服务商倍率0.07×');
  expect(tooltip).toHaveTextContent('输入 0.56 · 缓存命中 0.028 · 输出 2.8');
  expect(tooltip).toHaveTextContent('输入 1.12 · 缓存命中 0.056 · 输出 4.2');
 });

 it('shows the Claude release date, reference tariff and configured gateway multiplier',async()=>{
  const model='claude-sonnet-5-5[1m]';
  data={...data,model,models:[{...data.models[0],model,name:model,release_date:'2026-09-28',
    api_pricing:{currency:'USD',reference_only:true,provider_multiplier:1.2,source:'https://platform.claude.com/docs/en/about-claude/pricing',
      bands:[{rates:{input:2,cached:0.1,output:10,cache_write_5m:2.5,cache_write_1h:4}}]}}]};
  mount();fireEvent.focus(await screen.findByRole('combobox',{name:'选择模型'}));
  const tooltip=screen.getByRole('tooltip');
  expect(tooltip).toHaveTextContent('2026-09-28');
  expect(tooltip).toHaveTextContent('官方 API 参考价');
  expect(tooltip).toHaveTextContent('输入 2 · 缓存命中 0.1 · 输出 10');
  expect(tooltip).toHaveTextContent('缓存写入 5 分钟 2.5 · 1 小时 4');
  expect(tooltip).toHaveTextContent('服务商倍率1.2×');
  expect(tooltip).toHaveTextContent('输入 2.4 · 缓存命中 0.12 · 输出 12');
 });

 it.each(['codex','claude','pi','deepseek','opencode','freehand'])('keeps the %s API binding out of model labels even without authentication metadata',async agent=>{
  const provider='_key_0123456789abcdef01234567';
  data={...data,agent:sessionAgent({cli_type:agent}),provider,model:'gpt-6.3-astra',
   models:[{...data.models[0],provider,model:'gpt-6.3-astra',name:'GPT 6.3 Astral'},{...data.models[1],provider}]};
  client.setQueryData(['session-environments','s'],{current:'bound',environments:[
   {id:'bound',name:'Gateway · Demo',kind:'provider',provider,auth_mode:null,can_control:true},
  ]});
  mount();
  const select=await screen.findByRole('combobox',{name:'选择模型'});
  expect(select).toHaveDisplayValue('GPT 6.3 Astral');
  expect(select).toHaveAttribute('title','GPT 6.3 Astral · 默认');
  expect(within(select).getByRole('option',{name:'Model B'})).toBeVisible();
  fireEvent.focus(select);
  expect(screen.getByRole('tooltip')).not.toHaveTextContent(provider);
  fireEvent.change(select,{target:{value:JSON.stringify([provider,'model-b'])}});
  await waitFor(()=>expect(api.agent.setControls).toHaveBeenCalledWith('s',{provider,model:'model-b',effort:'low'}));
 });
 it('uses the account display name only when a model belongs to another environment',async()=>{
  data={...data,provider:'provider-a',models:[{...data.models[0],provider:'provider-a',name:'DeepSeek V4.1 Flash'},{...data.models[1],provider:'provider-b'}]};
  vi.mocked(api.sessionEnvironments.forSession).mockResolvedValueOnce({current:'provider:provider-a',environments:[{id:'provider:provider-a',name:'API',kind:'provider',provider:'provider-a',auth_mode:'api',enabled:true,allowed_user_ids:null,can_control:true},{id:'provider:provider-b',name:'Account',kind:'provider',provider:'provider-b',auth_mode:'account',enabled:true,allowed_user_ids:null,can_control:true}]});
  mount();
  const model=await screen.findByRole('combobox',{name:'选择模型'});
  expect(await within(model).findByRole('option',{name:'Account · Model B'})).toBeVisible();
  expect(model).toHaveDisplayValue('DeepSeek V4.1 Flash');
  expect(model).toHaveAttribute('title',expect.stringContaining('DeepSeek V4.1 Flash'));
 });
 it('shows the cumulative cache hit rate before context and updates it live',async()=>{
  data={...data,usage:{...data.usage!,total:{total_tokens:400000,input_tokens:1000,cached_input_tokens:974}}};
  mount();const cache=await screen.findByLabelText('Cache hit rate 97.4%');expect(cache.querySelector('i')?.style.background).toMatch(/conic-gradient.*--usage-low.*97.4%/);expect(cache.compareDocumentPosition(screen.getByText(reading('Context 40K | 30%')))&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await act(async()=>{client.setQueryData(['conversation-usage','s'],{native_id:'native',observed_at:'2026-11-02T03:20:55Z',usage:{last:{total_tokens:1000,input_tokens:1000,cached_input_tokens:1000},total:{input_tokens:2000,cached_input_tokens:500},window:40000}});});
  expect(await screen.findByLabelText('Cache hit rate 25%')).toBeVisible();
  await act(async()=>{client.setQueryData(['conversation-usage','s'],{native_id:'native',observed_at:'2026-11-02T03:20:56Z',usage:{last:{input_tokens:1000,cached_input_tokens:1000},total:{input_tokens:0,cached_input_tokens:0},window:40000}});});
  await waitFor(()=>expect(screen.queryByLabelText(/Cache hit rate/)).not.toBeInTheDocument());
 });
 it('reads context categories only after clicking the usage indicator without reloading controls',async()=>{
  vi.mocked(api.agent.contextBreakdown).mockReset().mockResolvedValue({context:{source:'jsonl',exact:false,method:'characters_div_3',checked_at:'2026-11-11T12:00:00Z',observed_at:null,model:'model-a',usage:null,partial:false,warnings:[],files_read:1,records_read:1,bytes_read:100,compactions:0,categories:[{id:'user',name:'用户消息',tokens:100,count:1,detail:[]}]}});
  mount();await screen.findByText(reading('Context 40K | 30%'));expect(screen.queryByText(/Tokens Window/)).not.toBeInTheDocument();expect(api.agent.contextBreakdown).not.toHaveBeenCalled();const calls=vi.mocked(api.agent.controls).mock.calls.length;
  fireEvent.click(screen.getByRole('button',{name:'View context token details'}));const dialog=await screen.findByRole('dialog',{name:'上下文 Token 详情'});expect(await within(dialog).findByRole('rowheader',{name:'用户消息'})).toBeVisible();expect(api.agent.controls).toHaveBeenCalledTimes(calls);expect(api.agent.contextBreakdown).toHaveBeenCalledTimes(1);fireEvent.keyDown(dialog,{key:'Escape'});expect(screen.queryByRole('dialog')).toBeNull();
 });
 it('places editable controls in the composer slot and keeps usage below',async()=>{
  const slot=document.createElement('div');document.body.append(slot);
  const view=render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active toolbarTarget={slot} onNewConversation={async()=>{}}/></QueryClientProvider>);
  expect(await within(slot).findByLabelText('选择模型')).toBeVisible();
  expect(within(slot).getByLabelText('选择推理强度')).toBeVisible();
  expect(within(slot).getByRole('button',{name:'压缩'})).toBeVisible();
  expect(within(slot).getByRole('button',{name:'新开'})).toBeVisible();
  expect(within(slot).queryByText(reading('Context 40K | 30%'))).not.toBeInTheDocument();
  expect(within(view.container).getByText(reading('Context 40K | 30%'))).toBeVisible();
  expect(within(slot).queryByText('/project')).not.toBeInTheDocument();
  expect(within(view.container).queryByText('/project')).not.toBeInTheDocument();
  view.unmount();expect(slot).toBeEmptyDOMElement();slot.remove();
 });
 it('starts a new session on one click with no confirmation',async()=>{
  let ready!:()=>void;
  const open=vi.fn(()=>new Promise<void>(resolve=>{ready=resolve;}));
  render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active onNewConversation={open}/></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button',{name:'新开',exact:true}));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.getByRole('button',{name:'新开',exact:true})).toBeDisabled();
  expect(open).toHaveBeenCalledOnce();
  await act(async()=>ready());
  expect(screen.getByRole('button',{name:'新开',exact:true})).toBeEnabled();
 });
 it('offers brief compaction alongside existing session controls and disables it while busy',async()=>{
  const brief=vi.fn(),view=render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active onBrief={brief} onNewConversation={async()=>{}}/></QueryClientProvider>);
  await act(async () => fireEvent.click(await screen.findByRole('button',{name:'简要压缩'})));expect(brief).toHaveBeenCalledOnce();
  view.rerender(<QueryClientProvider client={client}><ConversationControls sessionId="s" active busy onBrief={brief} onNewConversation={async()=>{}}/></QueryClientProvider>);
  expect(screen.getByRole('button',{name:'简要压缩'})).toBeDisabled();
 });
 it('updates usage immediately without an extra controls request and ignores an older metadata refresh',async()=>{
  mount();await screen.findByText(reading('Context 40K | 30%'));const calls=vi.mocked(api.agent.controls).mock.calls.length;
  await act(async()=>{client.setQueryData(['conversation-usage','s'],{native_id:'native',observed_at:'2026-11-02T03:20:55Z',usage:{last:{total_tokens:2400,input_tokens:2000,cached_input_tokens:1900,output_tokens:400},total:{total_tokens:402400,input_tokens:400000,cached_input_tokens:380000},window:40000}});});
  expect(await screen.findByText(reading('Context 40K | 6%'))).toBeVisible();expect(api.agent.controls).toHaveBeenCalledTimes(calls);
  await act(async()=>{await client.invalidateQueries({queryKey:['conversation-controls','s']});});
  expect(screen.getByText(reading('Context 40K | 6%'))).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:'Details'}));const dialog=screen.getByRole('dialog',{name:'会话详情'});expect(within(dialog).getByRole('rowheader',{name:'缓存命中率'}).parentElement).toHaveTextContent('95.0%');
 });
 it('does not mix another native thread usage into this tab',async()=>{
  mount();await screen.findByText(reading('Context 40K | 30%'));
  await act(async()=>{client.setQueryData(['conversation-usage','s'],{native_id:'other',observed_at:'2026-11-02T03:20:55Z',usage:{last:{total_tokens:1000},total:{},window:40000}});});
  expect(screen.getByText(reading('Context 40K | 30%'))).toBeVisible();
 });
 it('refreshes every five minutes, ignores focus refresh and retains a manual refresh action',async()=>{
  vi.useFakeTimers();vi.mocked(api.agent.controls).mockClear();
  try {
   await act(async()=>{mount();await vi.advanceTimersByTimeAsync(0);});expect(api.agent.controls).toHaveBeenCalledTimes(1);
   await act(async()=>{await vi.advanceTimersByTimeAsync(299999);window.dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));});expect(api.agent.controls).toHaveBeenCalledTimes(1);
   await act(async()=>{await vi.advanceTimersByTimeAsync(1);});expect(api.agent.controls).toHaveBeenCalledTimes(2);
   await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'Refresh session status'}));await vi.advanceTimersByTimeAsync(0);});expect(api.agent.controls).toHaveBeenCalledTimes(3);
  }finally{vi.useRealTimers();}
 });

 it('opens the overview and switches among three table pages by keyboard',async()=>{
  mount();
  expect(await screen.findByText(reading('Context 40K | 30%'))).toBeVisible();
  expect(screen.queryByText(/Weekly remaining/)).not.toBeInTheDocument();
  const details=screen.getByRole('button',{name:'Details'});
  details.focus();
  fireEvent.click(details);
  const dialog=screen.getByRole('dialog',{name:'会话详情'});
  const overview=within(dialog).getByRole('tab',{name:'概览'});
  expect(overview).toHaveFocus();
  expect(within(dialog).getByRole('table',{name:'Token 用量'})).toBeVisible();
  expect(within(dialog).getByRole('rowheader',{name:'当前模型'}).parentElement).toHaveTextContent('model-a');
  fireEvent.keyDown(overview,{key:'ArrowRight'});
  const cache=within(dialog).getByRole('tab',{name:'缓存异常'});
  expect(cache).toHaveFocus();
  expect(within(dialog).getByRole('table',{name:'缓存命中输入减少明细'})).toBeVisible();
  expect(within(dialog).queryByRole('table',{name:'Token 用量'})).not.toBeInTheDocument();
  fireEvent.keyDown(cache,{key:'End'});
  const usage=within(dialog).getByRole('tab',{name:'会话详情'});
  expect(usage).toHaveAttribute('aria-selected','true');
  expect(within(dialog).getByRole('table',{name:'agent 用量'})).toBeVisible();
  fireEvent.keyDown(usage,{key:'Escape'});
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(details).toHaveFocus();
 });
 it('applies model and effort immediately and shows the confirmed current settings',async()=>{
  mount();const model=await screen.findByRole('combobox',{name:'选择模型'});fireEvent.change(model,{target:{value:'model-b'}});await waitFor(()=>expect(api.agent.setControls).toHaveBeenCalledWith('s',{model:'model-b',effort:'low'}));expect(await screen.findByText('已应用')).toBeVisible();expect(screen.getByRole('combobox',{name:'选择推理强度'})).toHaveValue('low');expect(screen.queryByText('下轮生效')).not.toBeInTheDocument();fireEvent.change(screen.getByRole('combobox',{name:'选择推理强度'}),{target:{value:'medium'}});await waitFor(()=>expect(api.agent.setControls).toHaveBeenLastCalledWith('s',{model:'model-b',effort:'medium'}));expect(model).toHaveValue('model-b');
 });
 it.each(['codex','claude','pi','deepseek','opencode','freehand'])('shows the Beijing daily estimate for the active %s agent only',async id=>{
  data.agent={...data.agent!,id};
  const report=vi.mocked(api.agent.conversationUsageReport);
  report.mockClear().mockResolvedValueOnce({report:{next_offset:null,rows:[{
    id:'today',kind:'group',at:null,expandable:false,
    usage:{tokens:{total_tokens:12345},requests:4,complete:true,shared_messages:0,tool_calls:0,tool_rounds:0,
      costs:[{unit:'credits',amount:25,complete:true},{unit:'CNY',amount:2,complete:false}]},
  }]}}).mockResolvedValueOnce({report:null}).mockResolvedValueOnce({report:{rows:[],next_offset:null}});
  const show=(sessionId:string,active=true)=><QueryClientProvider client={client}>
    <ConversationControls sessionId={sessionId} active={active} dailyScope={{userId:'viewer',nativeId:'native'}}/>
  </QueryClientProvider>;
  const view=render(show('s',false));
  expect(report).not.toHaveBeenCalled();
  view.rerender(show('s'));
  const today=()=>screen.getByLabelText('当前 agent 今日用量');
  await waitFor(()=>expect(today()).toHaveTextContent('agent 今日 1.00 USD 等值 · 2.00* CNY'));
  expect(Array.from(today().querySelectorAll('[data-metric-value]'), el=>el.textContent)).toEqual(['1.00','2.00']);
  expect(today().style.color).toBe('');
  expect(today()).toHaveAttribute('title',expect.stringMatching(/北京时间.*12,345 tokens.*4 次请求/));
  const [session,query]=report.mock.calls[0];
  expect(session).toBe('s');
  expect(query).toEqual({view:'total',timezone:'Asia/Shanghai',from:expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),to:query.from});
  view.rerender(show('other'));
  expect(screen.queryByText(reading(/1.00 USD 等值/))).toBeNull();
  await waitFor(()=>expect(report).toHaveBeenCalledTimes(2));
  await waitFor(()=>expect(today()).toHaveTextContent('agent 今日 —'));
  view.rerender(show('empty'));
  await waitFor(()=>expect(today()).toHaveTextContent('agent 今日 0.00'));
 });
 it('places lifetime usage beside the current estimate and removes the extra status fields',async()=>{
  const cost={unit:'credits',amount:22.5,complete:true};
  const totals={tokens:{total_tokens:4000000},requests:1,tool_rounds:0,tool_calls:0,cost};
  const metadata:SessionMetadata={native_id:'native',revision:1,observed_at:null,status:'complete',reasons:[],
    totals,latest:null,user_inputs:1,completed_turns:1,cache_drop_count:0};
  vi.mocked(api.agent.tabUsage).mockResolvedValueOnce({usage:{total_tokens:8000000,costs:[{...cost,amount:45}],complete:true}});
  render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active busy metadata={metadata} dailyScope={{userId:'viewer',nativeId:'native'}}/></QueryClientProvider>);
  const label=await screen.findByLabelText('agent 累计用量');
  expect(label).toHaveTextContent('agent 累计 1.80 USD 等值');
  expect(label).toHaveAttribute('title',expect.stringContaining('8,000,000 tokens'));
  const today=screen.getByLabelText('当前 agent 今日用量');
  expect(label.previousElementSibling).toBe(today);
  expect(today.previousElementSibling).toHaveTextContent('Est. 0.90');
  const footer=screen.getByLabelText('Session information');
  expect(footer).not.toHaveTextContent(/Git main|\/project|Running|Workspace write|Approval|Engine 0/);
  expect(api.agent.tabUsage).toHaveBeenCalledWith('s',expect.any(AbortSignal));
 });
 it.each([
  ['USD','预估金额','0.01'],
  ['CNY','预估金额','0.01'],
  ['credits','预估金额','<0.01'],
 ])('uses the recorded %s unit in the conversation footer and usage views',async(unit,heading,amount)=>{
  const cost={unit,amount:0.012345,complete:true,breakdown:{input:0.004,cache:0.006,output:0.002345,reasoning:null}};
  const totals={tokens:{input_tokens:5000,cached_input_tokens:4000,reasoning_output_tokens:5,output_tokens:10,total_tokens:5010},requests:1,tool_rounds:0,tool_calls:0,cost};
  const metadata:SessionMetadata={native_id:'native',generation:'same',revision:1,observed_at:null,status:'complete',reasons:[],
    totals,latest:null,user_inputs:1,completed_turns:1,cache_drop_count:0};
  vi.mocked(api.agent.conversationUsageReport).mockResolvedValueOnce({report:{next_offset:null,rows:[{
    id:'model',kind:'group',label:'model-a',detail:'default',expandable:false,at:null,
    usage:{...totals,complete:true,shared_messages:1},
  }]}});
  vi.mocked(api.agent.conversationUsageIntervals).mockResolvedValueOnce({intervals:{native_id:'native',generation:'same',revision:1,
    rows:[{id:'final',kind:'final',at:null,usage:{...totals,complete:true,shared_messages:1},expandable:false}],next_before:null}});
  render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active metadata={metadata}/></QueryClientProvider>);
  const footer=await screen.findByLabelText('Session information');
  expect(footer).toHaveTextContent(`Est. ${amount}`);
  fireEvent.click(screen.getByRole('button',{name:'Details'}));
  expect(screen.getByRole('rowheader',{name:heading}).parentElement).toHaveTextContent(amount);
  fireEvent.click(screen.getByRole('tab',{name:'会话详情'}));
  expect(within(screen.getByRole('tabpanel')).getAllByRole('table')).toHaveLength(1);
  const table=within(screen.getByRole('table',{name:'agent 用量'}));
  expect(table.getByRole('columnheader',{name:heading})).toBeVisible();
  expect(await table.findByRole('cell',{name:amount,exact:true})).toBeVisible();
  expect(table.getByRole('cell',{name:/^5,010\s*\(/})).toHaveTextContent(`5,010 (${amount})`);
  expect(table.getByRole('cell',{name:/^4,000\s*\(/})).toHaveTextContent('4,000 (<0.01)');
  expect(table.getByRole('cell',{name:/^5\s*\(/})).toHaveTextContent('5 (—)');
  fireEvent.change(screen.getByRole('combobox',{name:'agent 用量统计维度'}),{target:{value:'model'}});
  expect(await table.findByRole('rowheader',{name:'model-a'})).toBeVisible();
  expect(table.getByRole('columnheader',{name:heading})).toBeVisible();
  expect(table.getByRole('cell',{name:amount,exact:true})).toBeVisible();
  expect(table.getByRole('cell',{name:/^5,000\s*\(/})).toHaveTextContent(`5,000 (${amount})`);
 });
 it('reads the next 50 agent usage intervals only after navigation',async()=>{
  const load=vi.mocked(api.agent.conversationUsageIntervals).mockClear();
  const row=(id:string)=>({id,kind:'final' as const,at:null,usage:null,expandable:false});
  load.mockImplementation(async(_id,query)=>({intervals:{
    native_id:'native',generation:'same',revision:1,
    rows:query.before?[row('last')]:Array.from({length:50},(_,i)=>row(String(i))),
    next_before:query.before?null:'older-cursor',
  }}));
  mount();fireEvent.click(await screen.findByRole('button',{name:'Details'}));
  fireEvent.click(screen.getByRole('tab',{name:'会话详情'}));
  const pages=within(await screen.findByRole('group',{name:'agent 用量分页'}));
  await waitFor(()=>expect(load).toHaveBeenCalled());
  expect(load.mock.calls.some(([,q])=>q.before)).toBe(false);
  expect(pages.getByRole('combobox',{name:'每页条数'})).toHaveValue('50');
  fireEvent.click(pages.getByRole('button',{name:'下一页'}));
  await waitFor(()=>expect(load.mock.calls.some(([,q])=>q.before==='older-cursor')).toBe(true));
  expect(await pages.findByText('2 / 2')).toBeVisible();
 });
 it('removes the open interval on settlement while retaining loaded earlier Final rows',async()=>{
  let settled=false;
  const usage={coverage:'complete' as const,complete:true,tokens:{total_tokens:5010},requests:1,tool_rounds:0,tool_calls:0,shared_messages:1};
  const row=(id:string,total_tokens:number)=>({id,kind:'final' as const,at:null,usage:{...usage,tokens:{total_tokens}},expandable:true});
  vi.mocked(api.agent.conversationUsageIntervals).mockImplementation(async(_id,query)=>({intervals:{
    native_id:'native',generation:'same',revision:settled?2:1,
    rows:query.before?[row('older',4030)]:[
      settled?row('settled',6010):{id:'open',kind:'open' as const,at:null,usage:null,expandable:true},
      row('first',5010),
    ],next_before:query.before?null:'older-cursor',
  }}));
  mount();fireEvent.click(await screen.findByRole('button',{name:'Details'}));
  fireEvent.click(screen.getByRole('tab',{name:'会话详情'}));
  const table=screen.getByRole('table',{name:'agent 用量'});
  expect(await within(table).findByText('未完成答复')).toBeVisible();
  expect(within(screen.getByRole('group',{name:'agent 用量分页'})).getByRole('combobox',{name:'每页条数'})).toHaveValue('50');
  expect(await within(table).findByText('4,030')).toBeVisible();
  settled=true;
  await act(async()=>{await client.invalidateQueries({queryKey:['conversation-usage-intervals','s']});});
  expect(await within(table).findByText('6,010')).toBeVisible();
  expect(within(table).queryByText('未完成答复')).not.toBeInTheDocument();
  expect(within(table).getByText('4,030')).toBeVisible();
 });
 it('does not resubmit a control request that is waiting for native confirmation',async()=>{
  vi.mocked(api.agent.setControls).mockClear();data={...data,pending:{model:'model-b',effort:'low'},pending_status:'submitted'};mount();expect(await screen.findByText('已提交，等待原生模型确认')).toBeVisible();expect(api.agent.setControls).not.toHaveBeenCalled();expect(screen.queryByRole('button',{name:'应用',exact:true})).not.toBeInTheDocument();
 });
 it('retains the selected model and reports failed saves',async()=>{
  vi.mocked(api.agent.setControls).mockRejectedValueOnce(new Error('连接失败'));mount();const model=await screen.findByRole('combobox',{name:'选择模型'});fireEvent.change(model,{target:{value:'model-b'}});expect(await screen.findByRole('alert')).toHaveTextContent('连接失败');expect(model).toHaveValue('model-a');
 });
 it.each(['codex','claude'])('inherits live %s settings without overriding them from cached toolbar data',async agent=>{
  data={...data,agent:sessionAgent({cli_type:agent}),supports_fresh_model:true,service_tier:'priority'};
  const open=vi.fn().mockResolvedValue(undefined);
  render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active onNewConversation={open}/></QueryClientProvider>);
  await screen.findByRole('combobox',{name:'选择模型'});
  fireEvent.click(screen.getByRole('button',{name:'新开',exact:true}));
  await waitFor(()=>expect(open).toHaveBeenCalledTimes(1));
  expect(open.mock.calls[0][0]).toBeUndefined();
 });
 it('compacts once and starts a new conversation',async()=>{
  const open=vi.fn().mockResolvedValue(undefined);render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active onNewConversation={open}/></QueryClientProvider>);
  fireEvent.click(await screen.findByRole('button',{name:'压缩',exact:true}));await waitFor(()=>expect(api.sessions.compactConversation).toHaveBeenCalledWith('s'));expect(screen.queryByText('已开始压缩，进度会在当前会话中显示。')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button',{name:'新开',exact:true}));await waitFor(()=>expect(open).toHaveBeenCalledTimes(1));await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
 });
 it('sets and cancels Fast with a native catalog tier rather than guessing a provider setting',async()=>{
  data={...data,service_tier:'default',models:[{...data.models[0],service_tiers:[{id:'priority',name:'Fast',description:'Faster requests'}]},data.models[1]]};mount();
  const enable=await screen.findByRole('button',{name:'开启 Fast 模式'});fireEvent.click(enable);await waitFor(()=>expect(api.agent.setControls).toHaveBeenLastCalledWith('s',{model:'model-a',effort:'high',service_tier:'priority'}));
  const disable=await screen.findByRole('button',{name:'关闭 Fast 模式'});expect(disable).toHaveAttribute('aria-pressed','true');fireEvent.click(disable);await waitFor(()=>expect(api.agent.setControls).toHaveBeenLastCalledWith('s',{model:'model-a',effort:'high',service_tier:'default'}));
  expect(await screen.findByRole('button',{name:'开启 Fast 模式'})).toHaveAttribute('aria-pressed','false');
 });
 it('recognizes a catalog default Fast tier and disables it explicitly',async()=>{
  data={...data,service_tier:null,models:[{...data.models[0],default_service_tier:'priority',service_tiers:[{id:'priority',name:'Fast',description:'Faster requests'}]}]};mount();
  fireEvent.click(await screen.findByRole('button',{name:'关闭 Fast 模式'}));await waitFor(()=>expect(api.agent.setControls).toHaveBeenLastCalledWith('s',{model:'model-a',effort:'high',service_tier:'default'}));expect(await screen.findByRole('button',{name:'开启 Fast 模式'})).toHaveAttribute('aria-pressed','false');
 });
 it('copies history when switching providers instead of opening an empty conversation',async()=>{
  data={...data,supports_fresh_model:true,provider:'provider-a',models:[{...data.models[0],provider:'provider-a'},{...data.models[1],provider:'provider-b'}]};
  const open=vi.fn().mockResolvedValue(undefined);vi.mocked(api.agent.setControls).mockClear();render(<QueryClientProvider client={client}><ConversationControls sessionId="s" active onNewConversation={open}/></QueryClientProvider>);
  const model=await screen.findByRole('combobox',{name:'选择模型'});fireEvent.change(model,{target:{value:JSON.stringify(['provider-b','model-b'])}});
  expect(api.agent.setControls).not.toHaveBeenCalled();expect(open).not.toHaveBeenCalled();
  await waitFor(()=>expect(api.sessionEnvironments.transfer).toHaveBeenCalledWith('s',{
   environment_id:'provider:provider-b',provider:'provider-b',model:'model-b',effort:'low',expected_native_id:'native',
  }));
  expect(screen.queryByRole('dialog',{name:'保留上下文切换 Codex 环境'})).not.toBeInTheDocument();
  expect(open).not.toHaveBeenCalled();
 });
 it('shows a saved recovery model without resubmitting settings automatically',async()=>{
  data={...data,supports_model_recovery:true,loaded:false,pending:{model:'model-b',effort:'low'},pending_status:'saved'};vi.mocked(api.agent.setControls).mockClear();mount();
  expect(await screen.findByText('恢复或重载时应用')).toBeVisible();expect(screen.getByRole('combobox',{name:'选择模型'})).toBeEnabled();expect(api.agent.setControls).not.toHaveBeenCalled();
 });
 it('does not invent percentages or editable options for missing or read-only telemetry',async()=>{
  data={...data,can_edit:false,loaded:false,models:[],limits:[],usage:null,model:null,effort:null};mount();expect(await screen.findByRole('combobox',{name:'选择模型'})).toBeDisabled();expect(screen.queryByRole('button',{name:'View context token details'})).not.toBeInTheDocument();expect(screen.queryByText(/Weekly remaining/)).not.toBeInTheDocument();
 });
});

it.each(['pi','deepseek','opencode','freehand'])('keeps %s live counters without offering unindexed history tabs',async cli_type=>{
  data.agent=sessionAgent({cli_type});
  mount();
  fireEvent.click(await screen.findByRole('button',{name:'Details'}));
  const dialog=within(screen.getByRole('dialog',{name:'会话详情'}));
  expect(dialog.getByText('12,000')).toBeVisible();
  expect(dialog.getByText('400,000')).toBeVisible();
  expect(dialog.queryByRole('tab',{name:'缓存异常'})).toBeNull();
  expect(dialog.queryByRole('tab',{name:'会话详情'})).toBeNull();
  const overview=dialog.getByRole('tab');
  fireEvent.keyDown(overview,{key:'ArrowRight'});
  expect(overview).toHaveFocus();
  expect(dialog.getByText('12,000')).toBeVisible();
});

it.each(['pi','deepseek','opencode','freehand'])('shows only the current %s session estimate through refresh and live updates',async cli_type=>{
  data.agent=sessionAgent({cli_type});
  const usage={...data.usage!,costs:[{unit:'USD',basis:'api',amount:0.73,complete:true}]};
  data.usage=usage;
  const view=mount();
  expect(await screen.findByText(reading('本会话预估 0.73 USD'))).toBeVisible();
  const update=async(native_id:string)=>act(async()=>{client.setQueryData(['conversation-usage','s'],{
    native_id,observed_at:'2026-11-02T03:20:55Z',usage:{...usage,costs:[{unit:'USD',amount:1.25,complete:false}]},
  });});
  await update('other');
  expect(screen.getByText(reading('本会话预估 0.73 USD'))).toBeVisible();
  await update('native');
  expect(await screen.findByText(reading('本会话预估 1.25* USD'))).toBeVisible();
  fireEvent.click(screen.getByRole('button',{name:'Details'}));
  expect(within(screen.getByRole('dialog',{name:'会话详情'})).getByText(reading('1.25* USD'))).toBeVisible();
  view.unmount();client.clear();mount();
  expect(await screen.findByText(reading('本会话预估 0.73 USD'))).toBeVisible();
});
