import {asHistory} from '../src/lib/use-conversation-archive';
import * as phoneWorkspace from '../src/lib/phone-workspace';
import {readWaitingInputs,waitingInputKey} from '../src/lib/conversation-timeline';
import { mockBriefRead } from './brief-preparation-fixture';
import {composerKey,loadComposer,saveComposer,emptyComposer} from '../src/lib/batch-composer';
import {sessionAgent} from '../src/lib/agents';
import { act, fireEvent, render, screen, waitFor,within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, ApiError, type ConversationControlsData, type ConversationMessage, type ConversationPage, type ConversationStatistics, type SendGuardCheck, type Session } from '../src/lib/api';
import { SessionTabTitle } from '../src/lib/session-activity';
import { SessionConversation } from '../src/components/SessionConversation';
import * as filePreview from '../src/lib/file-preview';
import * as metadata from '../src/lib/conversation-timing';
import {CONVERSATION_HISTORY_HINT,parseBriefContext} from '../src/lib/conversation-brief-context';
import {parseConversationQuote,quotePrefix} from '../src/lib/conversation-quote';
import {notificationFocus} from '../src/lib/notifications';

vi.mock('../src/lib/permissions', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/permissions')>(),
  usePermissions: () => ({data: {}, isPending: false}), hasPermission: () => true,
}));
vi.mock('../src/components/ConversationReadingTools', async importOriginal => ({
  ...await importOriginal<typeof import('../src/components/ConversationReadingTools')>(),
  ConversationNavigator: () => null,
}));

class Socket {
  static latest: Socket;
  readyState = 1;
  send = vi.fn();
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  constructor() { Socket.latest = this; }
  close() {}
  emit(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}
const session = { id: 'send-session', project_id: 'project', status: 'running', cli_type: 'codex', codex_session_id: 'native', claude_session_id: null } as Session;
const controls:ConversationControlsData={
  native_id:'native', can_edit:true, loaded:true, models:[], limits:[], usage:null, model:null, effort:null, provider:null,
  cwd:null, cli_version:null, permission:null, approval:null, service_tier:null, pending:null, warning:null,
  checked_at:'2026-11-26T04:03:00Z', usage_observed_at:null,
};
function deferred<T>() { let resolve!: (value: T) => void, reject!: (reason: Error) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
type SendResult = Awaited<ReturnType<typeof api.agent.sendInput>>;
function blocked(check:Partial<SendGuardCheck>) {
  return new ApiError('需要发送确认',409,'rejected',check as SendGuardCheck);
}
function input(value: string) { const editor = screen.getByRole('textbox', { name: '发送给当前 Agent 的消息' }); editor.textContent = value; fireEvent.input(editor); return editor; }
it.each([0,1])('preserves foreground activity until the native stream is ready (socket state %i)',async state=>{
  const view=await mount({...session,created_by_user_id:'local'},vi.fn());
  const editor=screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
  const reconnect=()=>{
    fireEvent(window,new Event('online'));
    return Socket.latest;
  };
  const socket=reconnect();
  const hint=JSON.stringify({type:'fresh_interest',native_id:'native'});
  const snapshot={type:'snapshot',messages:[],busy:false,stage:'idle'};
  socket.readyState=state;
  fireEvent.pointerMove(editor);
  fireEvent.keyDown(editor,{key:'a'});
  socket.readyState=1;
  act(()=>{socket.onopen?.();socket.emit({type:'heartbeat'});});
  expect(socket.send).not.toHaveBeenCalledWith(hint);
  act(()=>{socket.emit(snapshot);socket.emit(snapshot);});
  expect(socket.send).toHaveBeenCalledWith(hint);
  expect(socket.send).toHaveBeenCalledTimes(1);
  const next=reconnect();
  act(()=>next.emit(snapshot));
  expect(next.send).not.toHaveBeenCalledWith(hint);
  view.unmount();
});
it('hints at a fresh switch only on foreground interaction and renews on a visible heartbeat',async()=>{
  const view=await mount({...session,created_by_user_id:'local'},vi.fn());
  const socket=Socket.latest;
  const hint=JSON.stringify({type:'fresh_interest',native_id:'native'});
  act(()=>{socket.onopen?.();socket.emit({type:'heartbeat'});});
  expect(socket.send).not.toHaveBeenCalledWith(hint);
  const editor=screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
  fireEvent.pointerMove(editor);
  fireEvent.pointerMove(editor);
  expect(socket.send).toHaveBeenCalledWith(hint);
  expect(socket.send).toHaveBeenCalledTimes(1);
  const now=Date.now();
  const time=vi.spyOn(Date,'now').mockReturnValue(now+16*60_000);
  try{
    act(()=>socket.emit({type:'heartbeat'}));
    expect(socket.send).toHaveBeenCalledTimes(2);
  }finally{time.mockRestore();view.unmount();}
});
it('renews a short standby before expiry only after visible foreground interaction',async()=>{
  const agent={...sessionAgent(session),freshInterestIntervalMs:100_000};
  const view=await mount({...session,agent,created_by_user_id:'local'},vi.fn());
  const socket=Socket.latest;
  const heartbeat=()=>act(()=>socket.emit({type:'heartbeat'}));
  const visibility=vi.spyOn(document,'visibilityState','get');
  const now=Date.now();
  const time=vi.spyOn(Date,'now').mockReturnValue(now);
  try{
    heartbeat();
    expect(socket.send).not.toHaveBeenCalled();
    fireEvent.pointerMove(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'}));
    time.mockReturnValue(now+75_000);
    heartbeat();
    expect(socket.send).toHaveBeenCalledTimes(1);
    time.mockReturnValue(now+100_000);
    heartbeat();
    expect(socket.send).toHaveBeenCalledTimes(2);
    visibility.mockReturnValue('hidden');
    time.mockReturnValue(now+210_000);
    heartbeat();
    expect(socket.send).toHaveBeenCalledTimes(2);
  }finally{time.mockRestore();visibility.mockRestore();view.unmount();}
});
async function mount(target:Session=session,onNewConversation?:(preference?:import('../src/lib/api').AgentModelPreference,expectedNativeId?:string)=>Promise<string|void>,resuming=false, channelMessages?:ConversationMessage[],projectPath?:string) {
  Socket.latest=undefined as unknown as Socket;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const view=render(<QueryClientProvider client={client}><SessionConversation session={target} projectPath={projectPath} active onRaw={() => {}} onNewConversation={onNewConversation} resuming={resuming} channelMessages={channelMessages}/></QueryClientProvider>);
  await waitFor(() => expect(Socket.latest?.onmessage).toBeTruthy());
  act(() => Socket.latest.emit({ type: 'snapshot', messages: [], busy: false, stage: 'idle' }));
  if (!target.parent_session_id) await waitFor(() => expect(screen.getByText('Event stream connected')).toBeInTheDocument());
  return view;
}
beforeEach(() => {
  mockBriefRead();
  vi.spyOn(api.agent,'controls').mockResolvedValue(controls);
  vi.spyOn(api.sessionEnvironments,'forSession').mockResolvedValue({current:'native',environments:[]});
  vi.spyOn(api.agent,'checkSend');
  vi.mocked(api.agent.checkSend,{partial:true}).mockResolvedValue({needs_confirmation:false});
  localStorage.clear();
  sessionStorage.clear();
  Socket.latest = undefined as unknown as Socket;
  vi.stubGlobal('WebSocket', Socket);
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  vi.spyOn(api.agent, 'conversation').mockResolvedValue({ messages: [], statistics: [], has_more: false, reset: false, available: true, generation: 'generation', session_id: session.id, native_id: 'native', session_active: true, session_status: 'running', runtime: { state: 'idle' }, interaction: null } as unknown as ConversationPage);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('conversation send transaction', () => {
  const boundaryPage=(kind:'new'|'brief',after_tokens:number|null)=>({
    state:'ready' as const,before:null,rows:[{id:'end-1',timestamp:null,kind,
      usage:{before_tokens:195107,after_tokens,total_tokens:320000,complete:true,costs:[]}}],
  });
  const usageFrame=(requests:number,input_tokens:number,native_id='native')=>({
    type:'session_metadata',native_id,metadata:{
      native_id,revision:requests,status:'pending',reasons:[],cache_drop_count:0,
      totals:{requests,tokens:{input_tokens},tool_calls:0,tool_rounds:0,cost:null},
      latest:{id:'request-'+requests,tokens:{input_tokens,total_tokens:input_tokens+90}},
    },
  });
  it.each(['claude','codex'] as const)('fills the %s switch from the first live receipt even when the archive lags',async agent=>{
    const kind=agent==='claude'?'brief':'new';
    const read=vi.spyOn(api.agent,'previousConversations').mockResolvedValue(boundaryPage(kind,null));
    await mount({...session,created_by_user_id:'local',cli_type:agent,native_session_id:'native'});
    const marker=await screen.findByRole('separator',{name:kind==='new'?'新开会话':'简要压缩'});
    act(()=>Socket.latest.emit(usageFrame(1,999,'old')));
    expect(marker).toHaveTextContent('195,107 → —');
    act(()=>{
      Socket.latest.emit(usageFrame(1,4200));
      Socket.latest.emit(usageFrame(2,8600));
    });
    expect(marker).toHaveTextContent('195,107 → 4,200 Token');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(['deepseek','opencode','pi','freehand'])('shows the first %s turn before settlement without counting previous sessions',async cli_type=>{
    const agent={...sessionAgent(session),id:cli_type};
    vi.mocked(api.agent.controls).mockResolvedValue({...controls,agent,model:'fixture',models:[{
      model:'fixture',name:'fixture',description:'',efforts:[],defaultEffort:'',context_window:256000,official_context_window:1050000,
    }]});
    await mount({...session,agent,cli_type,native_session_id:'native',created_by_user_id:'local'});
    const footer=await screen.findByLabelText('Model and session status');
    const progress={turn_id:'first',requests:2,complete:true,tool_calls:1,tool_rounds:1,last_total_tokens:64000,
      tokens:{total_tokens:120000,input_tokens:100000,cached_input_tokens:80000,output_tokens:20000}};
    const emit=(native_id:string,turn_id:string)=>Socket.latest.emit({type:'progress_statistics',native_id,progress:{...progress,turn_id}});
    act(()=>Socket.latest.emit({type:'snapshot',messages:[{id:'start',role:'user',text:'continue',turn_id:'first'}],turn_id:'first',busy:true,stage:'tools'}));
    act(()=>{emit('old','first');emit('native','previous');});
    await waitFor(()=>expect(footer).toHaveTextContent('Context 256K | —'));
    expect(footer).not.toHaveTextContent('120K');
    act(()=>{emit('native','first');emit('native','first');});
    await waitFor(()=>expect(footer).toHaveTextContent('Context 256K | 25%'));
    expect(footer).toHaveTextContent('Cache 80%');
    expect(footer).toHaveTextContent('120K');
    act(()=>Socket.latest.emit({type:'usage',native_id:'native',observed_at:'2027-01-01T00:00:00Z',usage:{window:256000,last:{total_tokens:128000},total:{total_tokens:248000}}}));
    await waitFor(()=>expect(footer).toHaveTextContent('Context 256K | 50%'));
    expect(footer).toHaveTextContent('248K');
    expect(footer).not.toHaveTextContent('120K');
  });

  it.each(['deepseek','opencode','pi','freehand'])('fills the %s brief without a separate statistics ledger',async agent=>{
    vi.spyOn(api.agent,'previousConversations').mockResolvedValue({
      state:'ready',before:null,rows:[{id:'end-1',kind:'brief',timestamp:null,before_tokens:45658}],
    });
    await mount({...session,created_by_user_id:'local',cli_type:agent,agent:{...sessionAgent(session),id:agent},native_session_id:'native'} as Session);
    const marker=await screen.findByRole('separator',{name:'简要压缩'});
    expect(marker).toHaveTextContent('45,658 → —');
    const user={id:'start',role:'user',text:'111',turn_id:'first',sequence:1};
    const emit=(turn_id:string,first_input_tokens:number)=>Socket.latest.emit({type:'progress_statistics',native_id:'native',
      progress:{turn_id,first_input_tokens,requests:2,tokens:{input_tokens:50000}}});
    act(()=>Socket.latest.emit({type:'snapshot',messages:[user],turn_id:'first',busy:true,stage:'running'}));
    act(()=>emit('first',15300));
    await waitFor(()=>expect(marker).toHaveTextContent('45,658 → 15,300 Token'));
    const answer={id:'answer',role:'assistant',text:'ok',phase:'final',turn_id:'first',sequence:2,
      statistics:{sequence:2,turn_id:'first',first_input_tokens:15300,requests:2,tokens:{input_tokens:50000}}};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[user,answer],busy:false,stage:'idle'}));
    act(()=>emit('later',33000));
    expect(marker).toHaveTextContent('45,658 → 15,300 Token');
  });

  it('discards the first input on source replacement and ignores inherited receipts',async()=>{
    vi.spyOn(api.agent,'previousConversations').mockResolvedValue(boundaryPage('new',null));
    await mount({...session,created_by_user_id:'local'});
    const marker=await screen.findByRole('separator',{name:'新开会话'});
    act(()=>Socket.latest.emit(usageFrame(1,4200)));
    expect(marker).toHaveTextContent('195,107 → 4,200 Token');
    const replacement=usageFrame(2,8000);
    await act(async()=>Socket.latest.emit({...replacement,metadata:{...replacement.metadata,generation:'replacement'}}));
    expect(marker).toHaveTextContent('195,107 → —');
    const copy=usageFrame(1,9000);
    await act(async()=>Socket.latest.emit({...copy,metadata:{...copy.metadata,generation:'copy',revision:3,
      latest:{...copy.metadata.latest,inherited:true}}}));
    expect(marker).toHaveTextContent('195,107 → —');
  });

  it('recovers the first input after a missed receipt and a stale archive read',async()=>{
    const read=vi.spyOn(api.agent,'previousConversations').mockResolvedValue(boundaryPage('brief',null));
    await mount({...session,created_by_user_id:'local'});
    const marker=await screen.findByRole('separator',{name:'简要压缩'});
    await act(async()=>Socket.latest.emit(usageFrame(3,8600)));
    await waitFor(()=>expect(read).toHaveBeenCalledTimes(2));
    expect(marker).toHaveTextContent('195,107 → —');
    read.mockResolvedValue(boundaryPage('brief',4200));
    act(()=>Socket.latest.emit(usageFrame(4,9400)));
    await waitFor(()=>expect(marker).toHaveTextContent('195,107 → 4,200 Token'));
    act(()=>Socket.latest.emit(usageFrame(5,9600)));
    expect(read).toHaveBeenCalledTimes(3);
  });

  it.each(['claude','codex'] as const)('shows the imported context on %s even with earlier archive rows',async agent=>{
    vi.mocked(api.agent.controls).mockResolvedValue({...controls,engine_transfer:{
      source_label:agent==='claude'?'Codex':'Claude',mode:'full',history_bytes:128,
    }});
    vi.spyOn(api.agent,'previousConversations').mockResolvedValue({state:'ready',before:null,rows:[
      {id:'1-a',timestamp:null,kind:'user',text:'上次的问题'},
      {id:'end-1',timestamp:null,kind:'switch'},
    ]});
    await mount({...session,created_by_user_id:'local',cli_type:agent,native_session_id:'native'});
    expect(await screen.findByRole('separator',{name:'会话切换'})).toBeVisible();
    expect(screen.getByText('上次的问题')).toBeVisible();
    expect(await screen.findByText(/已带入完整历史/)).toBeVisible();
    expect(screen.queryByText('还没有对话记录。')).toBeNull();
  });

  it.each(['claude','codex'] as const)('holds the %s transcript until the replacement archive is ready',async agent=>{
    const client=new QueryClient();
    const next=deferred<string>();
    const baseline=await api.agent.conversation(session.id);
    const history=deferred<Awaited<ReturnType<typeof api.agent.previousConversations>>>();
    const archiveRead=vi.spyOn(api.agent,'previousConversations').mockImplementation(async (_,id,before)=>id==='native'
      ? {state:'ready',before:null,rows:[]} : before==='1-a'
        ? {state:'ready',before:null,rows:[{id:'0-a',kind:'user',text:'上翻看到的旧问题',timestamp:null}]} : history.promise);
    vi.mocked(api.agent.conversation).mockResolvedValue({...baseline,messages:[
      {id:'last',role:'assistant',phase:'final',text:'切换前的回答',timestamp:null},
    ]});
    const pane=(native:string)=><QueryClientProvider client={client}><SessionConversation active onRaw={()=>{}}
      session={{...session,cli_type:agent,native_session_id:native,created_by_user_id:'local'}} onNewConversation={()=>next.promise}/></QueryClientProvider>;
    const view=render(pane('native'));
    const last=await screen.findByText('切换前的回答');
    const area=view.container.querySelector('.session-chat-scroll');
    fireEvent.click(await screen.findByRole('button',{name:'新开',exact:true}));
    const marker=screen.getByRole('separator',{name:'正在新开会话…'});
    vi.mocked(api.agent.conversation).mockResolvedValue({...baseline,native_id:'fresh'});
    await act(async()=>next.resolve('fresh'));
    view.rerender(pane('fresh'));
    await waitFor(()=>expect(api.agent.previousConversations).toHaveBeenCalledWith(session.id,'fresh',undefined,expect.anything()));
    expect(view.container.querySelector('.session-chat-scroll')).toBe(area);
    expect(screen.getByText('切换前的回答')).toBe(last);
    expect(last).toBeVisible();
    expect(screen.queryByText(/还没有对话记录|Loading conversation/)).toBeNull();
    fireEvent.wheel(area!,{deltaY:-100});
    await act(async()=>history.resolve({state:'ready',before:'1-a',rows:[
      {id:'1-a',kind:'final',text:'切换前的回答',timestamp:null},
      {id:'end-1',kind:'new',timestamp:null,duration_ms:2150,usage:{before_tokens:8000,after_tokens:1200,
        total_tokens:32000,complete:true,requests:7,tool_calls:6,
        tokens:{total_tokens:32000,input_tokens:30000,cached_input_tokens:24000,output_tokens:2000,reasoning_output_tokens:500},
        costs:[{unit:'credits',amount:50,complete:true,breakdown:{input:20,cache:10,output:20,reasoning:5}}],estimated_quota_percent:0.23}},
    ]}));
    expect(await screen.findByRole('separator',{name:'新开会话'})).toBe(marker);
    expect(screen.getByText('切换前的回答')).toBe(last);
    expect(await screen.findByText('上翻看到的旧问题')).toBeVisible();
    expect(archiveRead.mock.calls.filter(call=>call[2]==='1-a')).toHaveLength(1);
    expect(marker).toHaveTextContent('8,000 → 1,200');
    expect(marker).toHaveTextContent('32,000');
    expect(marker).toHaveTextContent('0.23%');
    expect(marker).toHaveTextContent('2.00');
    expect(marker).toHaveTextContent('2.15');
    const trigger=within(marker).getByRole('button',{name:'查看本段用量明细'});
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseEnter(trigger);
    const tip=screen.getByRole('tooltip');
    expect(tip).toHaveTextContent(/未缓存输入.*6,000.*0.80/);
    expect(tip).toHaveTextContent(/缓存命中.*24,000.*0.40/);
    expect(tip).toHaveTextContent('80%');
    expect(tip).toHaveTextContent(/输出.*2,000.*0.80/);
    expect(tip).toHaveTextContent(/其中推理.*500.*0.20/);
    expect(tip).toHaveTextContent('7 轮请求');
    expect(tip).toHaveTextContent('6 次工具调用');
    fireEvent.mouseLeave(trigger);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.focus(trigger);
    expect(screen.getByRole('tooltip')).toBeVisible();
    fireEvent.keyDown(trigger,{key:'Escape'});
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.getAllByText('切换前的回答')).toHaveLength(1);
  });

  it.each(['claude','codex'] as const)('renders %s stream events during a slow first history read after switching',async agent=>{
    const client=new QueryClient();
    const history=deferred<ConversationPage>();
    const baseline=await api.agent.conversation(session.id);
    const pane=(native:string)=><QueryClientProvider client={client}><SessionConversation active onRaw={()=>{}}
      session={{...session,cli_type:agent,native_session_id:native,created_by_user_id:'local'}}
      onNewConversation={async()=>'fresh'}/></QueryClientProvider>;
    vi.spyOn(api.agent,'previousConversations').mockResolvedValue({state:'ready',before:null,rows:[]});
    const view=render(pane('native'));
    await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
    const old=Socket.latest;
    vi.mocked(api.agent.conversation).mockReturnValue(history.promise);
    const open=await screen.findByRole('button',{name:'新开',exact:true});
    await act(async()=>{fireEvent.click(open);});
    view.rerender(pane('fresh'));
    const fresh=Socket.latest;
    expect(fresh).not.toBe(old);
    act(()=>{
      old.emit({type:'snapshot',messages:[{id:'old',role:'assistant',text:'过期回复'}]});
      fresh.emit({type:'snapshot',busy:true,turn_id:'turn',stage:'answering',messages:[
        {id:'input',role:'user',text:'最新问题'},
        {id:'reply',role:'assistant',phase:'final',turn_id:'turn',streaming:true,text:'实时'},
      ]});
    });
    expect(screen.getByText('最新问题')).toBeVisible();
    expect(screen.getByText('实时')).toBeVisible();
    expect(screen.queryByText('过期回复')).toBeNull();
    await act(async()=>history.resolve({...baseline,native_id:'fresh',messages:[{id:'input',role:'user',text:'最新问题',timestamp:null}]}));
    expect(Socket.latest).toBe(fresh);
    act(()=>fresh.emit({type:'patch',upserts:[],deltas:[{id:'reply',offset:2,text:'回复'}]}));
    expect(await screen.findByText('实时回复')).toBeVisible();
    expect(screen.getAllByText('最新问题')).toHaveLength(1);
    view.unmount();
    client.clear();
  });

  it('keeps the transcript, draft and controls usable after a failed replacement',async()=>{
    const next=deferred<string>();
    const baseline=await api.agent.conversation(session.id);
    vi.mocked(api.agent.conversation).mockResolvedValue({...baseline,messages:[
      {id:'original',role:'assistant',phase:'final',text:'原先的回答',timestamp:null},
    ]});
    vi.spyOn(api.agent,'previousConversations').mockResolvedValue({state:'ready',before:null,rows:[]});
    await mount({...session,created_by_user_id:'local'},()=>next.promise);
    const last=await screen.findByText('原先的回答');
    const editor=input('尚未发送的内容');
    const button=await screen.findByRole('button',{name:'新开',exact:true});
    fireEvent.click(button);
    expect(screen.getByRole('separator',{name:'正在新开会话…'})).toBeVisible();
    await act(async()=>next.reject(Error('切换失败')));
    expect(screen.getByText('切换失败')).toBeVisible();
    expect(screen.queryByRole('separator',{name:/新开会话/})).toBeNull();
    expect(screen.getByText('原先的回答')).toBe(last);
    expect(editor).toHaveTextContent('尚未发送的内容');
    expect(button).toBeEnabled();
  });

  it('loads earlier archive rows even when scrolling during a pending cleanup refresh',async()=>{
    const read = vi.spyOn(api.agent,'previousConversations')
      .mockResolvedValueOnce({state:'pending',before:'end-1',rows:[{id:'end-1',timestamp:null,kind:'new'}]})
      .mockImplementationOnce((_id,_native,_before,signal)=>new Promise((_resolve,reject)=>{
        signal?.addEventListener('abort',()=>reject(new Error('superseded')),{once:true});
      }))
      .mockResolvedValue({state:'ready',before:null,rows:[{id:'1-a',timestamp:null,kind:'user',text:'归档已完成'}]});
    const view=await mount({...session,created_by_user_id:'local'});
    await waitFor(()=>expect(read).toHaveBeenCalledTimes(2),{timeout:3000});
    fireEvent.wheel(view.container.querySelector('.session-chat-scroll')!,{deltaY:-100});
    expect(await screen.findByText('归档已完成')).toBeVisible();
    expect(read.mock.calls[2][2]).toBe('end-1');
  });

  for(const agent of ['claude','codex','opencode','deepseek'] as const)it.each(['new','brief'] as const)(
    'follows the sent message as '+agent+' history resizes after %s until the reader scrolls up',async kind=>{
      const observers=new Map<()=>void,Set<Element>>();
      vi.stubGlobal('ResizeObserver',class {
        private targets=new Set<Element>();
        constructor(private notify:()=>void){observers.set(notify,this.targets);}
        observe(el:Element){this.targets.add(el);}
        disconnect(){observers.delete(this.notify);}
      });
      vi.spyOn(api.agent,'previousConversations').mockResolvedValue({state:'ready',before:null,rows:[
        {id:'1-a',timestamp:null,kind:'final',text:'旧图表'},
        {id:'end-1',timestamp:null,kind},
      ]});
      const receipt=deferred<SendResult>();
      vi.spyOn(api.agent,'sendInput').mockReturnValue(receipt.promise);
      const descriptor=agent==='claude'||agent==='codex'?undefined:{...sessionAgent(session),id:agent,label:agent};
      const view=await mount({...session,created_by_user_id:'local',cli_type:agent,native_session_id:'native',agent:descriptor});
      await screen.findByText('旧图表');
      const area=view.container.querySelector<HTMLElement>('.session-chat-scroll')!;
      const feed=area.querySelector('.session-chat-feed')!;
      const resizeFeed=()=>act(()=>{for(const [notify,targets] of observers)if(targets.has(feed))notify();});
      let height=1100,top=100,viewport=500;
      Object.defineProperties(area,{clientHeight:{get:()=>viewport},scrollHeight:{get:()=>height},
        scrollTop:{get:()=>top,set:(value:number)=>{top=Math.min(value,height-viewport);}}});
      fireEvent.scroll(area);
      input('分割线后的问题');
      fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
      await waitFor(()=>expect(area.scrollTop).toBe(600));
      height+=400;
      resizeFeed();
      expect(area.scrollTop).toBe(1000);
      // Chromium clamps the old scroll position before the rewrapped text is observed.
      viewport=580;
      top=920;
      height+=212;
      fireEvent.scroll(area);
      resizeFeed();
      expect(area.scrollTop).toBe(1132);
      area.scrollTop=300;
      fireEvent.scroll(area);
      await act(async()=>receipt.resolve({status:'submitted'} as SendResult));
      await new Promise(resolve=>requestAnimationFrame(resolve));
      height+=200;
      resizeFeed();
      expect(area.scrollTop).toBe(300);
    },
  );

  it.each(['claude','codex'] as const)('keeps %s archived turns outside the current send and live stream',async agent=>{
    const target:Session={...session,created_by_user_id:'local',cli_type:agent,native_session_id:'native'};
    const read=vi.spyOn(api.agent,'previousConversations').mockResolvedValueOnce({state:'ready',before:'end-1',rows:[
      {id:'2-a',timestamp:'2026-12-24T14:02:00Z',kind:'user',text:'上一个问题'},
      {id:'2-step',timestamp:null,kind:'progress',text:'上一步检查'},
      {id:'2-b',timestamp:'2026-12-24T14:03:12Z',kind:'final',text:'上一个答案',
        statistics:{sequence:14,turn_id:'old',tokens:null,requests:8,tool_calls:5,tool_rounds:4,complete:true,
          conclusion:{start_at:null,end_at:null,elapsed_ms:null,tokens:{total_tokens:36000000},requests:3,
            tool_calls:2,tool_rounds:1,shared_messages:1,complete:true,cost:{unit:'USD',amount:19.83,complete:true}}}},
      {id:'end-2',timestamp:null,kind:'brief'},
    ]}).mockResolvedValue({state:'ready',before:null,rows:[
      {id:'1-a',timestamp:null,kind:'user',text:'最早的问题'},
      {id:'end-1',timestamp:null,kind:'switch'},
    ]});
    const send=vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);
    await mount(target);
    expect(await screen.findByRole('separator',{name:'简要压缩'})).toBeVisible();
    fireEvent.click(screen.getByRole('button',{name:'加载更早的对话'}));
    expect(await screen.findByText('最早的问题')).toBeVisible();
    expect(read.mock.calls[1][2]).toBe('end-1');
    expect(screen.getAllByText('上一个答案')).toHaveLength(1);
    const archived=screen.getByText('上一个答案').closest('.session-chat-progress')!;
    const footer=archived.querySelector('footer.session-chat-final-meta');
    expect(footer).toHaveTextContent('1m 12s');
    expect(footer).toHaveTextContent('36M (19.83)');
    expect(footer).toHaveTextContent('3 rounds | 2 calls');
    expect(archived.querySelector('summary')).toHaveTextContent('2 steps');
    expect(archived.querySelectorAll('.session-chat-agent-icon')).toHaveLength(1);
    expect(screen.getByText('上一步检查')).not.toBeVisible();
    expect(screen.getByText('上一个答案')).toBeVisible();
    expect(screen.queryByText('还没有对话记录。')).toBeNull();
    input('仅发送新需求');
    fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
    await waitFor(()=>expect(send).toHaveBeenCalledOnce());
    expect(send.mock.calls[0][1]).toBe('仅发送新需求');
  });

  it.each(['command','question'])('waits for a live %s notice and refreshes counts when it expires',async kind=>{
    const notice=notificationFocus({kind:kind==='command'?'approval':'question',native_id:'native',
      source_id:'interaction:["turn","cmd"]',message_id:'cmd',body:'确认'});
    const client=new QueryClient();
    const refresh=vi.spyOn(client,'invalidateQueries');
    const visible=vi.fn();
    render(<QueryClientProvider client={client}>
      <SessionConversation session={session} active userId="u" onRaw={()=>{}} focusTarget={notice} onFocusTargetVisible={visible}/>
    </QueryClientProvider>);
    await waitFor(()=>expect(Socket.latest).toBeTruthy());
    const frame={type:'snapshot',messages:[],connected:true,busy:false,stage:'idle',interactions:[]};
    act(()=>Socket.latest.emit(frame));
    await screen.findByText('Event stream connected');
    expect(screen.queryByText(/通知对应的消息/)).toBeNull();
    expect(visible).not.toHaveBeenCalled();
    const card={id:'cmd',kind,turn_id:'turn',title:'确认',blocking:true,submitted:false,detail:'执行'};
    act(()=>Socket.latest.emit({...frame,interactions:[{...card,turn_id:'different'}]}));
    await screen.findByText('确认');
    act(()=>Socket.latest.emit({...frame,interactions:[card]}));
    await waitFor(()=>expect(visible).toHaveBeenCalledOnce());
    expect(document.querySelector('[data-interaction-id="cmd"]')).toHaveAttribute('data-notification-focus','true');
    refresh.mockClear();
    act(()=>Socket.latest.emit(frame));
    await waitFor(()=>expect(refresh).toHaveBeenCalledWith({queryKey:['notifications','u']}));
    expect(screen.queryByText(/通知对应的消息/)).toBeNull();
  });

  it.each(['claude','codex'] as const)('recovers a skipped %s error behind the history cursor and expands it on each notification click', async agent => {
    const target: Session = agent === 'claude' ? {...session, cli_type:agent, codex_session_id:null, claude_session_id:'native'} : session;
    const page = await api.agent.conversation(session.id);
    const failure = {id:'failure', role:'assistant', phase:'error', error:{code:'submission_unknown',will_retry:false},
      text:'本轮未收到回复，执行结果未知。\n请核对后再决定是否重试。', timestamp:null, sequence:2} as const;
    const latest = {id:'latest', role:'assistant', phase:'final', text:'后续回复', timestamp:null, sequence:3} as const;
    const notice = notificationFocus({kind:'error', native_id:'native', source_id:'failed-turn', message_id:failure.id, body:failure.text});
    vi.mocked(api.agent.conversation).mockResolvedValue({...page, messages:[latest]});
    const client = new QueryClient();
    const pane = (requestId?:number) => <QueryClientProvider client={client}>
      <SessionConversation session={target} active onRaw={()=>{}} focusTarget={requestId ? {...notice,requestId} : null}/>
    </QueryClientProvider>;
    const view = render(pane());
    await screen.findByText(latest.text);
    vi.mocked(api.agent.conversation).mockImplementation(async (_,query) => ({...page, messages:query?.after ? [] : [failure,latest]}));
    view.rerender(pane(1));
    const error = await screen.findByRole('alert');
    await waitFor(()=>expect(error).toHaveAttribute('data-notification-focus','true'));
    const details = error.querySelector('details')!;
    expect(details.open).toBe(true);
    expect(error.querySelector('.session-chat-error-original')).toHaveTextContent('请核对后再决定是否重试。');
    expect(error).not.toHaveTextContent('本轮已停止');
    details.open = false;
    view.rerender(pane(2));
    await waitFor(()=>expect(details.open).toBe(true));
    expect(screen.getAllByText(latest.text)).toHaveLength(1);
  });

  it('dismisses a missing message warning until the notification is opened again', async () => {
    const notice = notificationFocus({kind:'result', native_id:'native', source_id:'result:gone', message_id:'gone', body:'任务完成'});
    const client = new QueryClient();
    const visible = vi.fn();
    const pane = (requestId:number) => <QueryClientProvider client={client}>
      <SessionConversation session={session} active onRaw={()=>{}} focusTarget={{...notice,requestId}} onFocusTargetVisible={visible}/>
    </QueryClientProvider>;
    const view = render(pane(1));
    const warning = await screen.findByText(/通知对应的消息/);
    fireEvent.click(screen.getByRole('button',{name:'关闭提示'}));
    expect(warning).not.toBeInTheDocument();
    act(()=>Socket.latest.emit({type:'snapshot',connected:true,busy:false,stage:'idle',messages:[],interactions:[]}));
    await screen.findByText('Event stream connected');
    expect(screen.queryByText(/通知对应的消息/)).toBeNull();
    view.rerender(pane(2));
    expect(await screen.findByText(/通知对应的消息/)).toBeVisible();
    expect(visible).not.toHaveBeenCalled();
  });

  it('shows the notification error text if the original message is unavailable and clears it on a new conversation', async () => {
    const notice = notificationFocus({kind:'error', native_id:'native', source_id:'missing-turn', message_id:'missing', body:'服务暂时不可用'});
    const client = new QueryClient();
    const pane = (native:string) => <QueryClientProvider client={client}>
      <SessionConversation session={{...session,codex_session_id:native}} active onRaw={()=>{}} focusTarget={notice}/>
    </QueryClientProvider>;
    const view = render(pane('native'));
    expect(await screen.findByRole('alert')).toHaveTextContent('服务暂时不可用');
    view.rerender(pane('next'));
    expect(screen.queryByText(/服务暂时不可用/)).not.toBeInTheDocument();
  });

  it('shows that an account switch is due to model access', async () => {
    await mount();
    act(()=>Socket.latest.emit({type:'quota_handoff',quota_handoff:{
      reason:'model_unsupported',stage:'preparing',source_account:'现用订阅',
      target_account:'备用订阅',failed_turn_id:null,remaining_ms:30000,
    }}));
    expect(await screen.findByText('「现用订阅」不支持所选模型，正在整理简要历史，准备切换到「备用订阅」…')).toBeInTheDocument();
  });

  it.each(['claude','codex'] as const)('resolves %s project report links in this agent after a project miss',async agent=>{
    const target={...session,agent_id:agent,cli_type:agent,native_session_id:'native',project_id:'project'};
    const page=await api.agent.conversation(session.id);
    const root='/tabs/send-session/artifacts';
    const filename='OPS-example-20261223.xlsx';
    const stat=vi.spyOn(filePreview,'getConversationPathInfo').mockImplementation(async path=>{
      if(path!==root+'/'+filename)throw new ApiError('missing',404);
      return {path,type:'file' as const};
    });
    vi.mocked(api.agent.conversation).mockResolvedValue({...page,artifact_directory:root,messages:[
      {id:'report',role:'assistant',phase:'final',text:'[下载仅分配给你的 Jira 清单](./artifacts/'+filename+')',timestamp:null},
    ]});
    await mount(target,undefined,false,undefined,'/work/project');
    const report=await screen.findByRole('link',{name:'下载仅分配给你的 Jira 清单'});
    expect(stat).toHaveBeenCalledWith('/work/project/artifacts/'+filename,'project',expect.any(AbortSignal));
    expect(report).toHaveAttribute('data-chat-artifact',root+'/'+filename);
    fireEvent.click(report);
    expect(await screen.findByRole('dialog',{name:'文件预览 · '+filename})).toBeVisible();
  });

  it.each(['claude','codex'] as const)('resolves %s channel report links under the session artifact directory', async agent => {
    const target = {...session,agent_id:agent,cli_type:agent,native_session_id:'native',project_id:null};
    const page = await api.agent.conversation(session.id);
    const root = '/tabs/send-session/artifacts';
    vi.spyOn(filePreview,'getConversationPathInfo').mockImplementation(async path => ({path,type:'file' as const}));
    vi.mocked(api.agent.conversation).mockResolvedValue({...page,artifact_directory:root,messages:[
      {id:'report',role:'assistant',phase:'final',text:'[最新验收报告](./reports/status-review.md)',timestamp:null},
    ]});
    await mount(target,undefined,false,[]);
    const report = await screen.findByRole('link',{name:'最新验收报告'});
    expect(report).toHaveAttribute('data-chat-artifact',root + '/reports/status-review.md');
  });

  it.each(['claude','codex'] as const)('keeps a QQ card beside its follow-up when the %s history page starts with the previous answer', async agent => {
    const target = {...session,agent_id:agent,cli_type:agent,native_session_id:'native',project_id:null};
    const page = await api.agent.conversation(session.id);
    const received = '2026-12-19T00:41:35.672Z';
    const card = {id:'card',client_id:'card',role:'user',text:'[卡片消息] 图文H5\n摘要: 推荐系统的记忆',timestamp:received,
      channel_record:{status:'done',channel_time_ms:Date.parse(received),quote:{text:'原消息内容'}}} as const;
    const followUp = {id:'follow-up',client_id:'follow-up',role:'user',text:'调研一下',timestamp:'2026-12-19T00:41:35.590Z',
      channel_record:{status:'done',channel_time_ms:Date.parse(received)-82}} as const;
    const native = {id:'native-card',role:'user',client_id:'card',text:card.text,timestamp:'2026-12-19T00:42:02.627Z',sequence:3} as const;
    const answer = {id:'answer',role:'assistant',phase:'final',text:'上一轮的答复',timestamp:'2026-12-19T00:42:02.609Z',sequence:2} as const;
    vi.mocked(api.agent.conversation).mockResolvedValue({...page,has_more:true,messages:[answer,native]});
    await mount(target,undefined,false,[followUp,card]);
    const check = () => {
      const cards = screen.getAllByText(/推荐系统的记忆/);
      expect(cards).toHaveLength(1);
      expect(screen.getByRole('group',{name:'QQ 引用'})).toHaveTextContent('原消息内容');
      expect(screen.getAllByText('原消息内容')).toHaveLength(1);
      const rows = [...document.querySelectorAll('article.session-chat-message')];
      expect(rows).toHaveLength(3);
      expect(rows[0]).toHaveTextContent(followUp.text);
      expect(rows[1]).toContainElement(cards[0]);
      expect(rows[2]).toHaveTextContent(answer.text);
      expect(rows.map(row=>row.querySelector('time')?.dateTime)).toEqual([undefined,undefined,answer.timestamp]);
      fireEvent.click(within(rows[1] as HTMLElement).getByRole('button',{name:'查看消息全文'}));
      const dialog=screen.getByRole('dialog',{name:'消息详情'});
      expect(dialog.querySelector('time')).toHaveAttribute('datetime',received);
      fireEvent.click(within(dialog).getByRole('button',{name:'关闭消息详情'}));
    };
    check();
    act(()=>Socket.latest.emit({type:'history',messages:[{...native,timestamp:'2026-12-19T00:42:04.000Z'}]}));
    check();
  });

  it('shows a rejected channel input as undelivered while keeping the native success receipt', async () => {
    const timestamp = '2026-11-26T04:03:00Z';
    const error = '当前会话需要确认发送提醒，请在网页处理。消息尚未投递。';
    const channelMessages: ConversationMessage[] = [
      {id:'channel-rejected',role:'user',text:'渠道追问',timestamp,channel_record:{status:'failed',error}},
      {id:'channel-pending',role:'user',text:'等待压缩的消息',timestamp,channel_record:{status:'queued'}},
      {id:'channel-unconfirmed',role:'user',text:'等待回执的消息',timestamp,channel_record:{status:'native_pending'}},
    ];
    const page = await api.agent.conversation(session.id);
    vi.mocked(api.agent.conversation).mockResolvedValue({...page,messages:[
      {id:'native-accepted',role:'user',text:'已投递问题',timestamp},
    ]});
    await mount(session,undefined,false,channelMessages);
    expect(screen.getByText(error)).toBeVisible();
    expect(screen.getByRole('status',{name:'未投递'})).toBeVisible();
    expect(screen.getByRole('status',{name:'排队中'})).toBeVisible();
    expect(screen.getByRole('status',{name:'发送结果待确认'})).toBeVisible();
    expect(screen.getAllByRole('status',{name:'已发送'})).toHaveLength(1);
  });

  it.each(['claude','codex'] as const)('keeps the %s child composer and settings available while blocking user sends', async agent => {
    const target:Session={...session,agent_id:agent,cli_type:agent,parent_session_id:'parent',native_session_id:'native'};
    const existing=await api.agent.conversation(session.id);
    vi.mocked(api.agent.conversation).mockResolvedValue({...existing,messages:[
      {id:'progress',role:'assistant',phase:'commentary',text:'已核对交付条件',timestamp:'2026-11-26T04:03:00Z'},
    ]});
    const models=['model-a','model-b'].map(model=>({model,name:model,defaultEffort:'high',efforts:[{value:'high',description:''}]}));
    vi.mocked(api.agent.controls).mockResolvedValue({
      ...controls,agent:{...sessionAgent(target),capabilities:{...sessionAgent(target).capabilities,contextBreakdown:true}},model:'model-a',effort:'high',models,
      usage:{total:{total_tokens:1000},last:{total_tokens:100},window:1000},
    });
    const currentEnvironment=agent==='claude'?'anthropic':'native';
    const nextEnvironment=agent==='claude'?'claude-provider:other':'account:other';
    vi.mocked(api.sessionEnvironments.forSession).mockResolvedValue({current:currentEnvironment,environments:[
      {id:currentEnvironment,name:'当前环境',kind:'native',enabled:true,allowed_user_ids:null,can_control:true},
      {id:nextEnvironment,name:'目标环境',kind:agent==='claude'?'provider':'account',enabled:true,allowed_user_ids:null,can_control:true},
    ]});
    const setControls=vi.spyOn(api.agent,'setControls').mockResolvedValue({ok:true,pending:null,model:'model-b',effort:'high'});
    const submit=vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);
    const readModels=vi.spyOn(api.sessionEnvironments,'sessionModels').mockResolvedValue({
      state:'ready',default_model:'model-a',checked_at:null,models,
    });
    const transfer=vi.spyOn(api.sessionEnvironments,'transfer').mockResolvedValue({ok:true});
    await mount(target);
    act(() => Socket.latest.emit({type:'snapshot', messages:[], busy:false, stage:'idle', interactions:[
      {id:'question',turn_id:'turn',kind:'question',title:'Agent 需要回答',detail:'需要用户决定',blocking:true,submitted:false},
    ]}));
    expect(await screen.findByText('已核对交付条件')).toBeInTheDocument();
    const editor=input('这是保留在子 agent 的草稿');
    expect(editor).toHaveAttribute('contenteditable','true');
    const sendButton=screen.getByRole('button',{name:'发送消息'});
    expect(sendButton).toBeDisabled();
    fireEvent.click(sendButton);
    fireEvent.keyDown(editor,{key:'Enter'});
    fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true});
    fireEvent.keyDown(editor,{key:'Enter',metaKey:true});
    fireEvent.submit(editor.closest('form')!);
    expect(api.agent.checkSend).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(editor).toHaveTextContent('这是保留在子 agent 的草稿');
    expect(screen.queryByText('Agent 需要回答')).not.toBeInTheDocument();

    const model=await screen.findByRole('combobox',{name:'选择模型'});
    fireEvent.change(model,{target:{value:within(model).getByRole<HTMLOptionElement>('option',{name:'model-b'}).value}});
    await waitFor(()=>expect(setControls).toHaveBeenCalledWith(target.id,{model:'model-b',effort:'high'}));
    const environment=await screen.findByRole('combobox',{name:agent==='claude'?'选择 Claude Provider':'选择 Codex 账号环境'});
    expect(environment).toBeEnabled();
    fireEvent.change(environment,{target:{value:nextEnvironment}});
    await waitFor(()=>expect(transfer).toHaveBeenCalledWith(target.id,expect.objectContaining({environment_id:nextEnvironment,model:expect.any(String)})));
    expect(readModels).toHaveBeenCalledWith(target.id,nextEnvironment,expect.any(AbortSignal));
    expect(screen.queryByRole('dialog',{name:agent==='claude'?'切换 Claude Provider':'保留上下文切换 Codex 环境'})).not.toBeInTheDocument();
    expect(editor).toHaveTextContent('这是保留在子 agent 的草稿');

    fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    fireEvent.click(screen.getByRole('button',{name:'加入批量'}));
    const batch=screen.getByRole('complementary',{name:'批量待发内容'});
    expect(batch).toHaveTextContent('这是保留在子 agent 的草稿');
    expect(within(batch).getByRole('button',{name:'发送批量内容'})).toBeDisabled();
    fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true});
    expect(api.agent.checkSend).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    const usage=await screen.findByLabelText('Cumulative token usage');
    expect(usage).toHaveTextContent('1K');
    expect(screen.getByRole('button',{name:'Details'})).toBeVisible();
    act(() => Socket.latest.emit({
      type:'usage',native_id:'native',observed_at:'2026-11-26T04:04:00Z',
      usage:{total:{total_tokens:2000},last:{total_tokens:200},window:1000},
    }));
    await waitFor(()=>expect(usage).toHaveTextContent('2K'));
    expect(screen.getByRole('button',{name:'View context token details'})).toHaveTextContent('20%');
  });

  it.each(['claude','codex','opencode','deepseek','pi','freehand'] as const)('omits quote in user details but quotes a %s reply, restores the draft, and links to its source',async cli_type=>{
    const agent=sessionAgent({cli_type});
    const target:Session={...session,cli_type,native_session_id:'native',agent:{...agent,id:cli_type,
      capabilities:{...agent.capabilities,history:true,input:true,stream:true}}};
    const timestamp='2026-11-23T04:02:00Z';
    const original={id:'review-answer',role:'assistant',phase:'final',text:'先检查窄屏布局。',timestamp} as const;
    const own={id:'review-request',role:'user',text:'请检查界面。',timestamp} as const;
    const existing=await api.agent.conversation(session.id);
    vi.mocked(api.agent.conversation).mockResolvedValue({...existing,messages:[own,original]});
    const submit=vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);
    const view=await mount(target);
    const originalNode=(await screen.findByText(original.text)).closest('article')!;
    const ownNode=screen.getByText(own.text).closest('article')!;
    expect(ownNode.querySelector('time')).toBeNull();
    input('这部分展开说一下。');
    expect(within(ownNode).queryByRole('button',{name:'引用这条消息'})).toBeNull();
    expect(within(ownNode).getByRole('status',{name:'已发送'}).querySelector('svg')).toBeNull();
    fireEvent.click(within(ownNode).getByRole('button',{name:'查看消息全文'}));
    const details=screen.getByRole('dialog',{name:'消息详情'});
    expect(details).toHaveTextContent(own.text);
    expect(details.querySelector('time')).toHaveAttribute('datetime',timestamp);
    expect(within(details).queryByRole('button',{name:'引用这条消息'})).toBeNull();
    fireEvent.click(within(details).getByRole('button',{name:'关闭消息详情'}));
    expect(screen.queryByRole('group',{name:'待发送引用'})).not.toBeInTheDocument();
    fireEvent.click(within(originalNode).getByRole('button',{name:'引用这条消息'}));
    expect(screen.getByRole('group',{name:'待发送引用'})).toHaveTextContent(original.text);
    expect(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toHaveTextContent('这部分展开说一下。');
    view.unmount();

    await mount(target);
    expect(screen.getByRole('group',{name:'待发送引用'})).toHaveTextContent(original.text);
    fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
    await waitFor(()=>expect(submit).toHaveBeenCalledOnce());
    const sent=submit.mock.calls[0][1];
    expect(sent).toContain(original.text);
    expect(sent).toContain('这部分展开说一下。');
    expect(screen.queryByRole('group',{name:'待发送引用'})).not.toBeInTheDocument();
    const quote=await screen.findByRole('button',{name:/跳到引用原消息/});
    fireEvent.click(quote);
    await waitFor(()=>expect(document.querySelector('[data-chat-message-id="review-answer"]')).toHaveAttribute('data-notification-focus','true'));
  });
  it('loads the referenced archive page on a phone after reopening a quoted conversation',async()=>{
    const phone=vi.spyOn(phoneWorkspace,'useTouchPhone').mockReturnValue(true);
    const read=vi.spyOn(api.agent,'previousConversations')
      .mockResolvedValueOnce({state:'ready',before:'next',rows:[{id:'end',kind:'brief',timestamp:null}]})
      .mockResolvedValue({state:'ready',before:null,rows:[{id:'old',kind:'final',text:'归档答复',timestamp:null}]});
    const page=await api.agent.conversation(session.id);
    const text=quotePrefix({messageId:'archive-old',role:'assistant',excerpt:'归档答复'})+'请继续';
    vi.mocked(api.agent.conversation).mockResolvedValue({...page,messages:[{id:'new',role:'user',text}]});
    const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
    const view=render(<QueryClientProvider client={client}><SessionConversation session={{...session,created_by_user_id:'local'}} active onRaw={()=>{}}/></QueryClientProvider>);
    try{
      const jump=await screen.findByRole('button',{name:/跳到引用原消息/});
      expect(read).not.toHaveBeenCalled();
      fireEvent.click(jump);
      await waitFor(()=>expect(document.querySelector('[data-chat-message-id="archive-old"]')).toHaveAttribute('data-notification-focus','true'));
      expect(read).toHaveBeenCalledTimes(2);
    }finally{view.unmount();client.clear();phone.mockRestore();}
  });

  it('keeps the original quote on rejection and preserves each batch part when staged or recalled',async()=>{
    const source={id:'source',role:'user',text:'请核对文件。',timestamp:'2026-11-23T04:02:00Z'} as const;
    const existing=await api.agent.conversation(session.id);
    vi.mocked(api.agent.conversation).mockResolvedValue({...existing,messages:[{...source,batch:[{text:source.text,attachments:[]}]}]});
    const receipt=deferred<SendResult>();
    const submit=vi.spyOn(api.agent,'sendInput')
      .mockReturnValueOnce(receipt.promise)
      .mockResolvedValue({status:'submitted'} as SendResult);
    await mount();
    fireEvent.click(await screen.findByRole('button',{name:/批量消息.*请核对文件/}));
    fireEvent.click(await screen.findByRole('button',{name:'引用这条消息'}));
    await screen.findByRole('group',{name:'待发送引用'});
    input('调整这个检查。');
    fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
    await waitFor(()=>expect(submit).toHaveBeenCalledOnce());
    expect(screen.queryByRole('button',{name:'引用这条消息'})).toBeNull();
    await act(async()=>receipt.reject(new ApiError('请重新提交',409,'rejected')));
    fireEvent.click(await screen.findByRole('button',{name:/批量消息.*请核对文件/}));
    expect(await screen.findByRole('button',{name:'引用这条消息'})).toBeVisible();
    fireEvent.click(within(screen.getByRole('dialog',{name:'批量消息 · 1 条'})).getByRole('button',{name:/关闭/}));
    expect(await screen.findByRole('alert')).toHaveTextContent('请重新提交');
    expect(screen.getByRole('group',{name:'待发送引用'})).toHaveTextContent(source.text);
    expect(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toHaveTextContent('调整这个检查。');

    fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    fireEvent.click(screen.getByRole('button',{name:'加入批量'}));
    const panel=screen.getByRole('complementary',{name:'批量待发内容'});
    expect(panel).toHaveTextContent(source.text);
    expect(panel).not.toHaveTextContent('agentmanager_quote');
    fireEvent.click(within(panel).getByRole('button',{name:'撤回第 1 条消息'}));
    expect(screen.getByRole('group',{name:'待发送引用'})).toHaveTextContent(source.text);
    fireEvent.click(screen.getByRole('button',{name:'加入批量'}));
    input('执行下一项。');
    fireEvent.click(screen.getByRole('button',{name:'加入批量'}));
    fireEvent.keyDown(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'}),{key:'Enter',ctrlKey:true});
    await waitFor(()=>expect(submit).toHaveBeenCalledTimes(2));
    const [, payload,, , segments]=submit.mock.calls[1];
    expect(segments).toHaveLength(2);
    const quotedPart=payload.slice(0,segments![0].length);
    expect(parseConversationQuote(quotedPart)?.quote).toEqual({messageId:source.id,role:source.role,excerpt:source.text});
    expect(payload.slice(segments![0].length)).toBe('\n\n执行下一项。');
  });
  it('keeps the composer editable while preventing sends during a session transition',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput');
    await mount(session,undefined,true);
    const editor=input('填入下一条草稿');
    expect(editor).toHaveAttribute('contenteditable','true');
    expect(screen.getByRole('button',{name:'发送消息'})).toBeDisabled();
    expect(screen.getByText('会话连接后可以发送')).toBeVisible();
    fireEvent.keyDown(editor,{key:'Enter'});
    expect(api.agent.checkSend).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(loadComposer(composerKey('local',session.id)).draft).toBe('填入下一条草稿');
  });
  it.each(['claude','codex'] as const)('submits an ordinary %s send in one request', async agent => {
    const response=deferred<SendResult>();
    const submit=vi.spyOn(api.agent,'sendInput').mockReturnValue(response.promise);
    await mount({...session,agent_id:agent,cli_type:agent,native_session_id:'native'});
    input('延迟发送的消息');
    fireEvent.click(screen.getByRole('button',{name:'发送消息',exact:true}));
    expect(api.agent.checkSend).not.toHaveBeenCalled();
    expect(await screen.findByText('正在发送…')).toBeVisible();
    expect(submit).toHaveBeenCalledOnce();
    await act(async()=>response.resolve({status:'submitted'} as SendResult));
    expect(await screen.findByRole('status',{name:'等待 Agent 接收'})).toBeVisible();
  });

  it('shows submission, waiting for native receipt and delivery across a browser remount',async()=>{
    const response=deferred<SendResult>();
    const submit=vi.spyOn(api.agent,'sendInput').mockReturnValue(response.promise);
    const view=await mount();
    input('等待回执的追加输入');
    fireEvent.click(screen.getByRole('button',{name:'发送消息',exact:true}));
    expect(await screen.findByRole('status',{name:'提交中'})).toBeVisible();
    const clientId=submit.mock.calls[0][2];
    await act(async()=>response.resolve({status:'submitted'} as SendResult));
    expect(await screen.findByRole('status',{name:'等待 Agent 接收'})).toBeVisible();
    expect(screen.queryByRole('status',{name:'已发送'})).not.toBeInTheDocument();
    view.unmount();
    await mount();
    expect(await screen.findByRole('status',{name:'等待 Agent 接收'})).toBeVisible();
    act(()=>Socket.latest.emit({type:'snapshot',messages:[{
      id:'confirmed-input',client_id:clientId,role:'user',text:'等待回执的追加输入',timestamp:'2026-11-20T04:02:00Z',
    }],busy:true,stage:'waiting',turn_id:'turn'}));
    expect(await screen.findByRole('status',{name:'已发送'})).toBeVisible();
    expect(screen.getAllByText('等待回执的追加输入')).toHaveLength(1);
    expect(screen.queryByRole('status',{name:'等待 Agent 接收'})).not.toBeInTheDocument();
    expect(screen.queryByRole('button',{name:'复制你的消息'})).not.toBeInTheDocument();
  });
  it('keeps an ambiguous input pending until the matching native receipt',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValue(new ApiError('接收结果暂未确认',503,'unknown'));
    await mount();
    input('结果待确认的消息');
    fireEvent.click(screen.getByRole('button',{name:'发送消息',exact:true}));
    expect(await screen.findByRole('status',{name:'发送结果待确认'})).toBeVisible();
    expect(screen.queryByRole('status',{name:'已发送'})).not.toBeInTheDocument();
    const id=submit.mock.calls[0][2];
    act(()=>Socket.latest.emit({type:'snapshot',messages:[{
      id:'echo',client_id:id,role:'user',text:'结果待确认的消息',timestamp:'2026-11-20T04:02:00Z',
    }],busy:true,stage:'waiting',turn_id:'turn'}));
    expect(await screen.findByRole('status',{name:'已发送'})).toBeVisible();
    expect(screen.queryByRole('status',{name:'发送结果待确认'})).not.toBeInTheDocument();
    expect(submit).toHaveBeenCalledOnce();
  });
  it.each(['claude','codex'] as const)('retires an older unconfirmed %s placeholder, including after remount', async agent => {
    const submit = vi.spyOn(api.agent,'sendInput').mockRejectedValue(new ApiError('接收结果暂未确认',503,'unknown'));
    const bound = {...session,agent_id:agent,cli_type:agent,native_session_id:'native'};
    const view = await mount(bound);
    input('检查其他场景');
    fireEvent.click(screen.getByRole('button',{name:'发送消息',exact:true}));
    const pending = await screen.findByRole('status',{name:'发送结果待确认'});
    const pendingBubble = pending.closest('article')!;
    expect(pendingBubble.querySelector('time')).toBeNull();
    const submittedAt = Date.now();
    const newInput = {
      id:'later-input',client_id:'different-send',role:'user',text:'检查其他场景',
      timestamp:new Date(submittedAt+1).toISOString(),sequence:2,
    };
    act(()=>Socket.latest.emit({type:'snapshot',messages:[newInput],busy:true,stage:'waiting',turn_id:'turn'}));
    await screen.findByRole('status',{name:'已发送'});
    expect(screen.queryByRole('status',{name:'发送结果待确认'})).not.toBeInTheDocument();
    expect(screen.queryByText('检查其他场景',{exact:true,selector:'.session-chat-user-text'})).toBeInTheDocument();
    const key = waitingInputKey('local',bound.id,'native');
    expect(readWaitingInputs(key)).toMatchObject([{optimistic:{retired:true,uncertain:true}}]);
    view.unmount();
    await mount(bound);
    expect(screen.queryByRole('status',{name:'发送结果待确认'})).not.toBeInTheDocument();
    act(()=>Socket.latest.emit({type:'snapshot',messages:[newInput],busy:true,stage:'waiting',turn_id:'turn'}));
    expect(submit).toHaveBeenCalledOnce();
    const clientId = submit.mock.calls[0][2];
    act(()=>Socket.latest.emit({type:'input_reconciliation',native_id:'native',messages:[{
      ...newInput,id:'original-echo',client_id:clientId,timestamp:new Date(submittedAt).toISOString(),sequence:1,
    }]}));
    await waitFor(()=>expect(screen.queryByRole('status',{name:'发送结果待确认'})).not.toBeInTheDocument());
    expect(screen.getAllByRole('status',{name:'已发送'})).toHaveLength(2);
    expect(readWaitingInputs(key)).toEqual([]);
  });
  it('shows the batch panel only while entries need sending and hides it after acceptance',async()=>{
    const response=deferred<SendResult>(),submit=vi.spyOn(api.agent,'sendInput').mockReturnValue(response.promise);await mount();
    const panel=()=>screen.queryByRole('complementary',{name:'批量待发内容'});
    fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    expect(panel()).not.toBeInTheDocument();input('staged');expect(panel()).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',{name:'加入批量'}));expect(panel()).toHaveTextContent('staged');
    expect(screen.getByRole('separator',{name:'调整批量待发区宽度'})).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',{name:'发送批量内容'}));await waitFor(()=>expect(submit).toHaveBeenCalledOnce());
    expect(panel()).toHaveTextContent('staged');
    await act(async()=>response.resolve({status:'submitted'} as SendResult));
    await waitFor(()=>expect(panel()).not.toBeInTheDocument());
    expect(screen.getByRole('combobox',{name:'发送模式'})).toHaveValue('batch');
    input('next');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));expect(panel()).toHaveTextContent('next');
    fireEvent.click(screen.getByRole('button',{name:'删除第 1 条消息'}));expect(panel()).not.toBeInTheDocument();
    input('recall');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));
    fireEvent.click(screen.getByRole('button',{name:'撤回第 1 条消息'}));expect(panel()).not.toBeInTheDocument();
    expect(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toHaveTextContent('recall');
  });
  it('omits the unknown progress duration but retains timestamp and usage', async()=>{
    await mount();
    const part={id:'old',tokens:{total_tokens:308100,input_tokens:300000,cached_input_tokens:290000},requests:1,tool_calls:0,tool_rounds:0,complete:true,start_at:null,end_at:'2026-11-15T05:30:00Z',elapsed_ms:null,end_reason:'input'};
    const message={id:'partial',role:'assistant',phase:'commentary',text:'Historical step',timestamp:part.end_at,turn_id:'turn',statistics:{...part,sequence:1,turn_id:'turn',segment:part}};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[message],busy:false,stage:'idle'}));
    const header=document.querySelector('summary.session-chat-progress-toggle')!;
    expect(header.querySelector('time[datetime]')).toBeTruthy();
    expect(header).toHaveTextContent('308.1K');
    expect(header.querySelector('.session-chat-progress-time')).toBeNull();
    expect(header.querySelector('.session-chat-timestamp + .session-chat-progress-usage')).toHaveTextContent(/^308\.1K/);
    expect(header).not.toHaveTextContent(/13:30:00\s*—/);
  });
  it('omits unknown timing and redundant scope labels from a restored final response',async()=>{
    await mount();
    const part={tokens:{total_tokens:100},requests:1,tool_calls:0,tool_rounds:0,complete:false,shared_messages:1,start_at:null,end_at:'2026-11-15T05:30:00Z',elapsed_ms:null};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[{id:'unknown-timing-final',role:'assistant',phase:'final',text:'Completed with unknown timing',timestamp:part.end_at,turn_id:'turn',statistics:{...part,sequence:1,turn_id:'turn',conclusion:part}}],busy:false,stage:'idle'}));
    const final=document.querySelector('[data-chat-message-id="unknown-timing-final"]')!;
    expect(final).toHaveTextContent('100');expect(final).not.toHaveTextContent('summary ·');expect(final).not.toHaveTextContent('Total: —');
    expect(final.querySelector('.session-chat-message-duration')).toBeNull();
  });
  it('retains the settled usage of an older page after a large live update',async()=>{
    const old={id:'earlier-final',role:'assistant',phase:'final',text:'Earlier reply',timestamp:null,turn_id:'old'} as const;
    const pending:ConversationStatistics={
      sequence:1, revision:1, message_id:old.id, turn_id:'old',
      tokens:null, requests:0, tool_calls:0, tool_rounds:0, complete:false,
    };
    const current={...old,id:'current-final',text:'Current reply',turn_id:'current'};
    vi.mocked(api.agent.conversation).mockImplementation(async(_id,query)=>({
      messages:query?.before?[old]:[current], statistics:query?.before?[pending]:[],
      has_more:!query?.before, reset:false, available:true, generation:'generation',
      native_id:'native', session_active:true, session_status:'running', runtime:{state:'idle'}, interaction:null,
    }) as ConversationPage);
    await mount();
    fireEvent.click(screen.getByRole('button',{name:'加载更早的对话'}));
    await screen.findByText('Earlier reply');
    const settled={...pending,revision:2,requests:1,tokens:{total_tokens:2420},complete:true};
    const emit=(statistics:ConversationStatistics[])=>act(()=>Socket.latest.emit({type:'statistics',native_id:'native',statistics}));
    emit([settled]);
    const label=document.querySelector('[data-chat-message-id="earlier-final"] .session-chat-message-statistics');
    expect(label).toHaveTextContent('2.4K');
    emit([pending,...Array.from({length:165},(_,index)=>({...settled,message_id:'later-'+index,sequence:2+index}))]);
    expect(label).toHaveTextContent('2.4K');
    expect(label).toHaveAttribute('title',expect.stringContaining('Total 2,420'));
    expect(label).toHaveTextContent('1 round | 0 calls');
  });
  it('keeps a draft editable after a rejected automatic brief without retrying it',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValueOnce(blocked({required_action:'brief',native_id:'native',can_new:false}));
    await mount();
    const editor=input('保留这条补充');
    const send=screen.getByRole('button',{name:'发送消息'});
    fireEvent.click(send);
    expect(await screen.findByText(/自动简要压缩未执行/)).toBeVisible();
    expect(editor).toHaveTextContent('保留这条补充');
    expect(editor).toHaveAttribute('contenteditable','true');
    expect(send).toBeEnabled();
    input('改过的补充');
    expect(loadComposer(composerKey('local',session.id)).draft).toBe('改过的补充');
    expect(submit).toHaveBeenCalledOnce();
  });
  it('closes the guard modal on compact-and-send and keeps a cancellable inline status',async()=>{
    const guard={needs_confirmation:true,matched:true,token:'confirmed',native_id:'native',context_tokens:800,context_window:1000,context_percent:80,idle_minutes:40,observed_at:null,can_compact:true,can_new:false};
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValueOnce(blocked(guard));await mount();input('preserved while compacting');fireEvent.click(screen.getByRole('button',{name:'发送消息'}));fireEvent.click(await screen.findByRole('button',{name:'压缩后发送'}));expect(screen.queryByRole('dialog',{name:'发送前检查'})).not.toBeInTheDocument();expect(screen.getByText('正在压缩，确认完成后自动发送。')).toBeVisible();expect(submit).toHaveBeenCalledOnce();expect(loadComposer(composerKey('local',session.id)).draft).toBe('preserved while compacting');
    fireEvent.click(screen.getByRole('button',{name:'取消后续发送'}));await waitFor(()=>expect(screen.getByRole('button',{name:'发送消息'})).toBeEnabled());expect(submit).toHaveBeenCalledOnce();expect(loadComposer(composerKey('local',session.id)).draft).toBe('preserved while compacting');
  });

  it('reads history once when the initial socket snapshot repeats the loaded history',async()=>{
    const initial=await api.agent.conversation(session.id);
    const message={id:'final',role:'assistant' as const,phase:'final' as const,text:'已加载的历史',timestamp:null};
    vi.mocked(api.agent.conversation).mockResolvedValue({...initial,messages:[message]});
    vi.mocked(api.agent.conversation).mockClear();
    await mount();
    await act(async()=>{
      Socket.latest.onopen?.();
      Socket.latest.emit({type:'snapshot',messages:[message],busy:false,stage:'idle'});
    });
    expect(screen.getByText(message.text)).toBeVisible();
    expect(api.agent.conversation).toHaveBeenCalledOnce();
  });
  it('connects when the native binding arrives after the initial conversation response',async()=>{
    const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
    const view=render(<QueryClientProvider client={client}><SessionConversation session={{...session,codex_session_id:null,native_session_id:null}} active onRaw={()=>{}}/></QueryClientProvider>);
    try{
      await waitFor(()=>expect(api.agent.conversation).toHaveBeenCalled());
      await waitFor(()=>expect(screen.queryByText('正在加载对话…')).not.toBeInTheDocument());
      expect(Socket.latest).toBeUndefined();
      view.rerender(<QueryClientProvider client={client}><SessionConversation session={session} active onRaw={()=>{}}/></QueryClientProvider>);
      await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
      act(()=>Socket.latest.emit({type:'snapshot',messages:[],busy:false,stage:'idle'}));
      expect(await screen.findByText('Event stream connected')).toBeVisible();
    }finally{view.unmount();client.clear();}
  });
  it('keeps the draft until risk confirmation and submits the confirmed payload once',async()=>{
    const guard={needs_confirmation:true,matched:true,token:'confirmed',context_tokens:800,context_window:1000,context_percent:80,idle_minutes:40,observed_at:null,can_compact:false,can_new:false};
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValueOnce(blocked(guard)).mockResolvedValue({status:'submitted'} as SendResult);await mount();input('protected draft');fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
    const dialog=await screen.findByRole('dialog',{name:'发送前检查'});expect(submit).toHaveBeenCalledOnce();expect(loadComposer(composerKey('local',session.id)).draft).toBe('protected draft');
    fireEvent.click(within(dialog).getByRole('button',{name:'原样发送'}));await waitFor(()=>expect(submit).toHaveBeenCalledTimes(2));expect(submit.mock.calls[1][1]).toBe('protected draft');expect(submit.mock.calls[1][5]).toBe('confirmed');
    expect(api.agent.checkSend).not.toHaveBeenCalled();
    expect(submit.mock.calls[0][2]).toBe(submit.mock.calls[1][2]);
  });
  it('sends the latest five rounds and the current draft once, then shows the brief card',async()=>{
    const guard={needs_confirmation:true,matched:true,enabled:true,token:'before',native_id:'native',context_tokens:800,context_window:1000,context_percent:80,idle_minutes:40,last_completed_at:null,observed_at:null,checked_at:'',can_compact:true,can_new:true};
    vi.mocked(api.agent.checkSend).mockResolvedValueOnce({...guard,native_id:'fresh',token:'after'});
    vi.mocked(api.agent.conversation).mockImplementation(async(_id,query)=>({
      session_id:session.id,messages:query?.limit?Array.from({length:6},(_,i)=>[
        {id:`old-user-${i+1}`,role:'user',text:`旧需求 ${i+1}`,timestamp:null},
        {id:`old-final-${i+1}`,role:'assistant',phase:'final',text:`旧结论 ${i+1}`,timestamp:null},
      ]).flat():[],
      statistics:[],has_more:false,reset:false,available:true,generation:'generation',native_id:'native',session_active:true,session_status:'running',runtime:{state:'idle'},interaction:null,
    }) as ConversationPage);
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValueOnce(blocked(guard)).mockResolvedValue({status:'submitted'} as SendResult),newSession=vi.fn().mockResolvedValue('fresh');
    await mount(session,newSession);input('这次的新需求');fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
    fireEvent.click(within(await screen.findByRole('dialog',{name:'发送前检查'})).getByRole('button',{name:'简要压缩后发送'}));
    await waitFor(()=>expect(submit).toHaveBeenCalledTimes(2));
    expect(newSession).toHaveBeenCalledExactlyOnceWith(undefined,'native',undefined,true,expect.any(Number),expect.objectContaining({input:expect.any(String)}));
    const sent=submit.mock.calls[1][1],brief=parseBriefContext(sent)!;
    expect(brief.input).toBe('这次的新需求');expect(brief.context.turns.map(turn=>turn.input)).toEqual(['旧需求 2','旧需求 3','旧需求 4','旧需求 5','旧需求 6']);
    expect(sent).toContain(CONVERSATION_HISTORY_HINT);
    expect(submit.mock.calls[1][5]).toBe('after');
    const card=await screen.findByRole('button',{
      name:(name,element)=>name==='简要压缩'&&!!element?.closest('[data-context-kind="brief_compaction"]'),
    });
    expect(screen.getByText('这次的新需求')).toBeVisible();
    expect(screen.queryByText('旧需求 2')).not.toBeInTheDocument();fireEvent.click(card);
    const details=screen.getByRole('dialog',{name:'简要压缩详情'});expect(within(details).getByText('旧需求 2')).toBeVisible();expect(within(details).getByText('旧结论 6')).toBeVisible();
  });
  it('preserves batch boundaries when brief history is prepended',async()=>{
    const guard={needs_confirmation:true,matched:true,enabled:true,token:'before',native_id:'native',context_tokens:800,context_window:1000,context_percent:80,idle_minutes:40,last_completed_at:null,observed_at:null,checked_at:'',can_compact:true,can_new:true};
    vi.mocked(api.agent.checkSend).mockResolvedValueOnce({...guard,native_id:'fresh',token:'after'});
    vi.mocked(api.agent.conversation).mockImplementation(async(_id,query)=>({
      session_id:session.id,messages:query?.limit?[{id:'old',role:'user',text:'上一轮',timestamp:null}]:[],statistics:[],has_more:false,reset:false,available:true,generation:'generation',native_id:'native',session_active:true,session_status:'running',runtime:{state:'idle'},interaction:null,
    }) as ConversationPage);
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValueOnce(blocked(guard)).mockResolvedValue({status:'submitted'} as SendResult);
    await mount(session,vi.fn().mockResolvedValue('fresh'));fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    input('one');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));input('two');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));
    fireEvent.click(screen.getByRole('button',{name:'发送批量内容'}));fireEvent.click(within(await screen.findByRole('dialog',{name:'发送前检查'})).getByRole('button',{name:'简要压缩后发送'}));
    await waitFor(()=>expect(submit).toHaveBeenCalledTimes(2));
    const sent=submit.mock.calls[1][1],brief=parseBriefContext(sent)!;
    expect(brief.input).toBe('one\n\ntwo');expect(submit.mock.calls[1][4]).toEqual([{length:brief.prefixLength+3,attachments:0},{length:3,attachments:0}]);
    fireEvent.click(await screen.findByRole('button',{name:/批量消息/}));
    const batch=screen.getByRole('dialog',{name:'批量消息 · 2 条'});expect(within(batch).getByLabelText('第 1 条消息')).toHaveTextContent('one');expect(within(batch).getByLabelText('第 1 条消息')).not.toHaveTextContent('上一轮');
  });
  it.each([
    ['codex',false],['codex',true],['claude',false],['claude',true],
  ] as const)('handles an automatic %s brief send when history changes (persistent: %s)',async(agent,persistent)=>{
    const guard:SendGuardCheck={
      needs_confirmation:false,required_action:'brief',enabled:true,native_id:'native',can_new:true,can_compact:true,
      token:null,matched:true,
      context_tokens:null,context_window:null,context_percent:null,idle_minutes:null,last_completed_at:null,observed_at:null,checked_at:'',
    };
    vi.mocked(api.agent.checkSend).mockResolvedValueOnce({...guard,native_id:'fresh',required_action:null,token:'after'});
    const initial=await api.agent.conversation(session.id);
    const cursors:Array<string|undefined>=[];
    vi.mocked(api.agent.conversation).mockImplementation(async(_id,query)=>{
      if(query?.limit!=='80')return initial;
      cursors.push(query.before);
      const latest={...initial,session_id:session.id};
      if(query.before)return {...latest,reset:true};
      if(persistent||cursors.length===1)return {...latest,has_more:true,messages:[{id:'stale',role:'user',text:'失效的历史',timestamp:null}]};
      return {...latest,messages:[{id:'updated',role:'user',text:'恢复后的历史',timestamp:null}]};
    });
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValueOnce(blocked(guard)).mockResolvedValue({status:'submitted'} as SendResult);
    const newSession=vi.fn().mockResolvedValue('fresh');
    const target:Session=agent==='claude'?{...session,cli_type:agent,codex_session_id:null,claude_session_id:'native'}:session;
    await mount(target,newSession);
    const editor=input('自动发送的原草稿');
    fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
    if(persistent){
      expect(await screen.findByRole('alert')).toHaveTextContent('会话历史持续变化');
      expect(cursors).toEqual([undefined,'stale',undefined,'stale',undefined,'stale']);
      expect(editor).toHaveTextContent('自动发送的原草稿');
      expect(loadComposer(composerKey('local',session.id)).draft).toBe('自动发送的原草稿');
      expect(newSession).not.toHaveBeenCalled();
      expect(submit).toHaveBeenCalledOnce();
    }else{
      await waitFor(()=>expect(submit).toHaveBeenCalledTimes(2));
      expect(cursors).toEqual([undefined,'stale',undefined]);
      expect(newSession).toHaveBeenCalledExactlyOnceWith(undefined,'native',undefined,true,expect.any(Number),expect.objectContaining({input:expect.any(String)}));
      const brief=parseBriefContext(submit.mock.calls[1][1]);
      expect(brief?.context.turns).toEqual([{input:'恢复后的历史'}]);
      expect(brief?.input).toBe('自动发送的原草稿');
      expect(screen.queryByText('会话历史已变化',{exact:false})).not.toBeInTheDocument();
    }
  });
  it('retains brief history with a rejected draft across reload and attaches it on retry',async()=>{
    const guard={needs_confirmation:true,matched:true,enabled:true,token:'before',native_id:'native',context_tokens:800,context_window:1000,context_percent:80,idle_minutes:40,last_completed_at:null,observed_at:null,checked_at:'',can_compact:true,can_new:true};
    vi.mocked(api.agent.checkSend).mockResolvedValueOnce({...guard,native_id:'fresh',token:'after'}).mockResolvedValue({...guard,needs_confirmation:false,native_id:'fresh',token:'retry'});
    vi.mocked(api.agent.conversation).mockImplementation(async(_id,query)=>({
      session_id:session.id,messages:query?.limit?[{id:'old',role:'user',text:'旧需求',timestamp:null}]:[],statistics:[],has_more:false,reset:false,available:true,generation:'generation',native_id:'native',session_active:true,session_status:'running',runtime:{state:'idle'},interaction:null,
    }) as ConversationPage);
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValueOnce(blocked(guard)).mockRejectedValueOnce(new ApiError('not accepted',409,'rejected')).mockResolvedValue({status:'submitted'} as SendResult);
    const view=await mount(session,vi.fn().mockResolvedValue('fresh'));input('需要保留的草稿');fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
    fireEvent.click(within(await screen.findByRole('dialog',{name:'发送前检查'})).getByRole('button',{name:'简要压缩后发送'}));
    expect(await screen.findByText('简要历史已保留，将与原草稿一起发送。')).toBeVisible();
    await waitFor(()=>expect(submit).toHaveBeenCalledTimes(2));await waitFor(()=>expect(loadComposer(composerKey('local',session.id)).draft).toBe('需要保留的草稿'));
    const first=submit.mock.calls[1][1],saved=loadComposer(composerKey('local',session.id)).briefContext;
    expect(saved?.nativeId).toBe('fresh');expect(parseBriefContext(first)?.input).toBe('需要保留的草稿');
    view.unmount();vi.mocked(api.agent.conversation).mockResolvedValue({session_id:session.id,messages:[],statistics:[],has_more:false,reset:false,available:true,generation:'new',native_id:'fresh',session_active:true,session_status:'running',runtime:{state:'idle'},interaction:null} as unknown as ConversationPage);
    await mount({...session,codex_session_id:'fresh',native_session_id:'fresh'});
    input('另一条输入');fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('当前内容与简要历史关联的原草稿不同');expect(submit).toHaveBeenCalledTimes(2);
    input('需要保留的草稿');fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
    await waitFor(()=>expect(submit).toHaveBeenCalledTimes(3));expect(submit.mock.calls[2][1]).toBe(first);
    await waitFor(()=>expect(loadComposer(composerKey('local',session.id)).briefContext).toBeUndefined());
  });
  it('cancels a batch warning and restores it after remount without dispatching',async()=>{
    const guard={needs_confirmation:true,token:'confirmed',context_tokens:800,context_window:1000,context_percent:80,idle_minutes:null,observed_at:null,can_compact:false,can_new:false};
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValueOnce(blocked(guard));const view=await mount();fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});input('staged risk');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));fireEvent.click(screen.getByRole('button',{name:'发送批量内容'}));
    fireEvent.click(within(await screen.findByRole('dialog',{name:'发送前检查'})).getByRole('button',{name:'取消'}));expect(submit).toHaveBeenCalledOnce();view.unmount();await mount();expect(loadComposer(composerKey('local',session.id)).entries[0].text).toBe('staged risk');expect(submit).toHaveBeenCalledOnce();
  });
  it('stages messages, restores draft and batch after reload, and sends one combined message',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);
    const view=await mount();fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    input('first');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));
    input('second');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));input('unfinished');
    const staged=loadComposer(composerKey('local',session.id)).entries;expect(staged.every(entry=>Number.isFinite(Date.parse(entry.createdAt!)))).toBe(true);
    expect(submit).not.toHaveBeenCalled();view.unmount();await mount();
    expect([...screen.getByRole('complementary',{name:'批量待发内容'}).querySelectorAll('time')].map(t=>t.dateTime)).toEqual(staged.map(e=>e.createdAt));
    expect(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toHaveTextContent('unfinished');
    expect(screen.getByRole('complementary',{name:'批量待发内容'})).toHaveTextContent('first');
    fireEvent.click(screen.getByRole('button',{name:'发送批量内容'}));
    await waitFor(()=>expect(submit).toHaveBeenCalledOnce());expect(submit.mock.calls[0][1]).toBe('first\n\nsecond');
    await waitFor(()=>expect(loadComposer(composerKey('local',session.id)).entries).toHaveLength(0));
    expect(loadComposer(composerKey('local',session.id)).draft).toBe('unfinished');
  });
  it('retains unknown submissions across reload without resending and reconciles the durable echo',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValue(new ApiError('unknown',503,'unknown'));
    const view=await mount();fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    input('keep me');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));fireEvent.click(screen.getByRole('button',{name:'发送批量内容'}));
    await waitFor(()=>expect(submit).toHaveBeenCalledOnce());await waitFor(()=>expect(screen.getByRole('button',{name:'发送批量内容'})).toBeDisabled());expect(screen.getByRole('complementary',{name:'批量待发内容'})).toHaveTextContent('keep me');
    expect(screen.getByRole('button',{name:'撤回第 1 条消息'})).toBeDisabled();expect(screen.getByRole('button',{name:'删除第 1 条消息'})).toBeDisabled();
    const id=submit.mock.calls[0][2];view.unmount();await mount();
    expect(screen.getByRole('button',{name:'发送批量内容'})).toBeDisabled();expect(submit).toHaveBeenCalledOnce();
    act(()=>Socket.latest.emit({type:'snapshot',messages:[{id:'echo',role:'user',text:'keep me',client_id:id,timestamp:new Date().toISOString()}],busy:false,stage:'idle'}));
    await waitFor(()=>expect(loadComposer(composerKey('local',session.id)).pending).toBeNull());
    expect(loadComposer(composerKey('local',session.id)).entries).toHaveLength(0);
  });
  it('keeps rejected batch contents available and protects new input during an in-flight send',async()=>{
    const response=deferred<SendResult>(),submit=vi.spyOn(api.agent,'sendInput').mockReturnValue(response.promise);
    await mount();fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    input('batch');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));fireEvent.click(screen.getByRole('button',{name:'发送批量内容'}));input('new input');
    await act(async()=>response.reject(new ApiError('not accepted',409,'rejected')));
    expect(loadComposer(composerKey('local',session.id)).draft).toBe('new input');
    expect(loadComposer(composerKey('local',session.id)).entries[0].text).toBe('batch');
    expect(screen.getByRole('button',{name:'发送批量内容'})).toBeEnabled();expect(submit).toHaveBeenCalledOnce();
  });
  it('sends staged content from its send button and opens a centered batch detail dialog',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);await mount();
    fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    input('one');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));input('two');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));
    const editor=screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
    fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true,isComposing:true});expect(submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'发送批量内容'}));await waitFor(()=>expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0][4]).toEqual([{length:3,attachments:0},{length:3,attachments:0}]);
    const sentAt='2026-11-14T06:00:00Z';act(()=>Socket.latest.emit({type:'snapshot',messages:[{id:'sent-batch',client_id:submit.mock.calls[0][2],role:'user',text:'one\n\ntwo',timestamp:sentAt}],busy:false,stage:'idle'}));
    fireEvent.click(screen.getByRole('button',{name:/批量消息/}));
    const dialog=screen.getByRole('dialog',{name:'批量消息 · 2 条'});expect(within(dialog).getByLabelText('第 1 条消息')).toHaveTextContent('one');expect(within(dialog).getByLabelText('第 2 条消息')).toHaveTextContent('two');
    expect(dialog.querySelector('header time')).toHaveAttribute('datetime',sentAt);
    expect(dialog.querySelectorAll('time')).toHaveLength(1);
    fireEvent.keyDown(dialog,{key:'Escape'});expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
  it('sends the staged batch with Ctrl+Enter when the editor is empty',async()=>{
    const response=deferred<SendResult>(),submit=vi.spyOn(api.agent,'sendInput').mockReturnValue(response.promise);await mount();
    fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});const editor=input('staged');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));
    fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true});fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true});await waitFor(()=>expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0][1]).toBe('staged');expect(submit.mock.calls[0][4]).toEqual([{length:6,attachments:0}]);await act(async()=>response.resolve({status:'submitted'} as SendResult));
    expect(screen.getByRole('button',{name:/批量消息/})).toBeInTheDocument();
  });
  it('sends the batch when focus remains on the add-to-batch button',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);await mount();
    fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});input('staged');const button=screen.getByRole('button',{name:'加入批量'});fireEvent.click(button);expect(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toHaveFocus();button.focus();
    fireEvent.keyDown(button,{key:'Enter',ctrlKey:true});await waitFor(()=>expect(submit).toHaveBeenCalledOnce());expect(submit.mock.calls[0][1]).toBe('staged');expect(submit.mock.calls[0][4]).toEqual([{length:6,attachments:0}]);
  });
  it('handles Command+Enter on a focused batch button and does not resend unknown batches',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValue(new ApiError('unknown',503,'unknown'));await mount();
    fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});const editor=input('staged');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));
    fireEvent.keyDown(screen.getByRole('button',{name:'发送批量内容'}),{key:'Enter',metaKey:true});await waitFor(()=>expect(screen.getByText('unknown')).toBeInTheDocument());
    fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true});expect(submit).toHaveBeenCalledOnce();
  });
  it('directly sends only the current input with Ctrl+Enter in batch mode as a plain message',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);await mount();
    fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    input('staged');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));const editor=input('direct');
    fireEvent.compositionStart(editor);fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true});expect(submit).not.toHaveBeenCalled();fireEvent.compositionEnd(editor);
    fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true,repeat:true});expect(submit).not.toHaveBeenCalled();
    fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true});await waitFor(()=>expect(submit).toHaveBeenCalledOnce());expect(submit.mock.calls[0][1]).toBe('direct');expect(submit.mock.calls[0][4]).toBeUndefined();
    expect(loadComposer(composerKey('local',session.id)).entries.map(e=>e.text)).toEqual(['staged']);expect(screen.queryByRole('button',{name:/批量消息/})).not.toBeInTheDocument();
  });
  it('sends an attachment-only input directly instead of consuming the staged batch',async()=>{
    const file={kind:'file' as const,name:'fixture.txt',path:'/fixture/fixture.txt',offset:0};
    saveComposer(composerKey('local',session.id),{...emptyComposer(),mode:'batch',draftAttachments:[file],entries:[{id:'staged',text:'keep staged',attachments:[]}]});
    const submit=vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);await mount();
    fireEvent.keyDown(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'}),{key:'Enter',ctrlKey:true});await waitFor(()=>expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0][1]).toBe('');expect(submit.mock.calls[0][3]?.[0].path).toBe(file.path);expect(submit.mock.calls[0][4]).toBeUndefined();expect(loadComposer(composerKey('local',session.id)).entries[0].text).toBe('keep staged');
  });
  it('does not reuse an uncertain batch identity for an identical direct message',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValueOnce(new ApiError('unknown',503,'unknown')).mockResolvedValue({status:'submitted'} as SendResult);await mount();
    fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});input('same');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));fireEvent.click(screen.getByRole('button',{name:'发送批量内容'}));
    await waitFor(()=>expect(screen.getByText('unknown')).toBeInTheDocument());const editor=input('same');fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true});await waitFor(()=>expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[0][2]).not.toBe(submit.mock.calls[1][2]);expect(submit.mock.calls[1][4]).toBeUndefined();expect(loadComposer(composerKey('local',session.id)).pending?.id).toBe(submit.mock.calls[0][2]);
  });
  it('recalls one staged message into the existing draft without losing either text',async()=>{
    await mount();fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    input('staged');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));input('editing');
    fireEvent.click(screen.getByRole('button',{name:'撤回第 1 条消息'}));
    const stored=loadComposer(composerKey('local',session.id));expect(stored.entries).toEqual([]);expect(stored.draft).toBe('editing\n\nstaged');
    expect(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toHaveTextContent('editing');
  });
  it('uses the conversation image preview in staged entries and restores recalled attachments after reload',async()=>{
    const image={kind:'image' as const,name:'fixture.png',path:'/fixture/fixture.png',offset:3};
    saveComposer(composerKey('local',session.id),{...emptyComposer(),mode:'batch',entries:[{id:'image',text:'pic',attachments:[image]}]});
    const view=await mount();fireEvent.click(screen.getByRole('button',{name:'打开附件 fixture.png'}));
    expect(screen.getByRole('dialog',{name:'图片预览 · fixture.png'})).toBeInTheDocument();fireEvent.click(screen.getByRole('button',{name:'关闭图片预览 · fixture.png'}));
    fireEvent.click(screen.getByRole('button',{name:'撤回第 1 条消息'}));
    expect(loadComposer(composerKey('local',session.id)).draftAttachments).toEqual([image]);view.unmount();await mount();
    expect(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toHaveTextContent('pic');expect(loadComposer(composerKey('local',session.id)).draftAttachments).toEqual([image]);
  });
  it('deletes a staged entry without changing the current input and persists the removal',async()=>{
    const view=await mount();fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    input('remove');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));input('keep');fireEvent.click(screen.getByRole('button',{name:'加入批量'}));input('editing');
    fireEvent.click(screen.getByRole('button',{name:'删除第 1 条消息'}));
    const saved=loadComposer(composerKey('local',session.id));expect(saved.entries.map(e=>e.text)).toEqual(['keep']);expect(saved.draft).toBe('editing');view.unmount();await mount();
    expect(screen.getByRole('complementary',{name:'批量待发内容'})).toHaveTextContent('keep');expect(screen.getByRole('complementary',{name:'批量待发内容'})).not.toHaveTextContent('remove');
  });
  it('reconciles the terminal echo when its native ID differs from the browser ID',async()=>{
    const response=deferred<SendResult>(),submit=vi.spyOn(api.agent,'sendInput').mockReturnValue(response.promise);await mount();input('terminal echo');fireEvent.click(screen.getByRole('button',{name:'发送消息'}));await waitFor(()=>expect(submit).toHaveBeenCalledOnce());
    const browser=submit.mock.calls[0][2],live={id:'live-terminal',client_id:'terminal-client',role:'user',text:'terminal echo',timestamp:new Date().toISOString()};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[live],busy:true,stage:'tools'}));expect(screen.getAllByText('terminal echo')).toHaveLength(2);
    const durable={...live,id:'durable-terminal',sequence:120,client_id:browser,native_client_id:'terminal-client'};
    act(()=>Socket.latest.emit({type:'input_reconciliation',native_id:'native',messages:[durable]}));expect(screen.getAllByText('terminal echo')).toHaveLength(1);
    act(()=>Socket.latest.emit({type:'snapshot',messages:[live],busy:true,stage:'tools'}));expect(screen.getAllByText('terminal echo')).toHaveLength(1);
    await act(async()=>response.resolve({status:'submitted'} as SendResult));
  });
  it('requests a stop only for the observed active turn and waits for its stream to finish',async()=>{
    const stop=deferred<{status:'accepted'}>();const call=vi.spyOn(api.agent,'stopTurn').mockReturnValue(stop.promise);
    const descriptor=sessionAgent(session);await mount({...session,agent:{...descriptor,capabilities:{...descriptor.capabilities,stopTurn:true}}});
    act(()=>Socket.latest.emit({type:'snapshot',messages:[],busy:true,stage:'tools',turn_id:'active-turn',started_at:new Date().toISOString()}));
    const button=await screen.findByRole('button',{name:'停止当前执行'});expect(button).toBeEnabled();fireEvent.click(button);fireEvent.click(button);expect(call).toHaveBeenCalledExactlyOnceWith(session.id,'active-turn');expect(button).toBeDisabled();expect(button).toHaveAccessibleName('正在停止当前执行');
    await act(async()=>stop.resolve({status:'accepted'}));expect(button).toBeDisabled();
    act(()=>Socket.latest.emit({type:'snapshot',messages:[],busy:false,stage:'idle',turn_id:'active-turn'}));expect(screen.queryByRole('button',{name:'停止当前执行'})).not.toBeInTheDocument();
  });
  it('uses Escape to stop the active conversation while respecting composition and dialogs',async()=>{
    const stop=deferred<{status:'accepted'}>(),call=vi.spyOn(api.agent,'stopTurn').mockReturnValue(stop.promise),descriptor=sessionAgent(session);
    await mount({...session,agent:{...descriptor,capabilities:{...descriptor.capabilities,stopTurn:true}}});
    const editor=screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'});fireEvent.keyDown(editor,{key:'Escape'});expect(call).not.toHaveBeenCalled();
    act(()=>Socket.latest.emit({type:'snapshot',messages:[],busy:true,stage:'tools',turn_id:'active-turn',started_at:new Date().toISOString()}));
    fireEvent.keyDown(editor,{key:'Escape',isComposing:true});fireEvent.keyDown(editor,{key:'Escape',repeat:true});expect(call).not.toHaveBeenCalled();
    const select=document.createElement('select');editor.closest('section')!.appendChild(select);fireEvent.keyDown(select,{key:'Escape'});expect(call).not.toHaveBeenCalled();select.remove();
    const modal=document.createElement('div');modal.setAttribute('role','dialog');modal.setAttribute('aria-modal','true');document.body.appendChild(modal);
    fireEvent.keyDown(editor,{key:'Escape'});expect(call).not.toHaveBeenCalled();modal.remove();
    const unrelated=document.createElement('input');document.body.appendChild(unrelated);fireEvent.keyDown(unrelated,{key:'Escape'});expect(call).not.toHaveBeenCalled();unrelated.remove();
    fireEvent.keyDown(editor,{key:'Escape'});fireEvent.keyDown(editor,{key:'Escape'});expect(call).toHaveBeenCalledExactlyOnceWith(session.id,'active-turn');
    await act(async()=>stop.resolve({status:'accepted'}));
  });
  it('keeps an uncertain stop from being retried until the turn state changes',async()=>{
    const call=vi.spyOn(api.agent,'stopTurn').mockRejectedValue(new Error('timeout'));const descriptor=sessionAgent(session);
    await mount({...session,agent:{...descriptor,capabilities:{...descriptor.capabilities,stopTurn:true}}});
    act(()=>Socket.latest.emit({type:'snapshot',messages:[],busy:true,stage:'tools',turn_id:'active-turn',started_at:new Date().toISOString()}));
    fireEvent.click(await screen.findByRole('button',{name:'停止当前执行'}));expect(await screen.findByRole('alert')).toHaveTextContent('停止结果暂未确认');
    expect(screen.getByRole('button',{name:'正在停止当前执行'})).toBeDisabled();expect(call).toHaveBeenCalledTimes(1);
    act(()=>Socket.latest.emit({type:'snapshot',messages:[],busy:false,stage:'idle',turn_id:'active-turn'}));await waitFor(()=>expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });
  it('creates the next numbered progress before text, streams tools there and replaces them with commentary',async()=>{
    await mount();
    const stamp=new Date(Date.now()-10000).toISOString();
    const prior=Array.from({length:4},(_,index)=>({id:`round-${index+1}`,role:'assistant',turn_id:'turn',phase:'commentary',text:`Finished ${index+1}`,timestamp:stamp}));
    const tool={id:'build',label:'运行命令 · npm run build',status:'running',started_at:stamp,completed_at:null,duration_ms:null,turn_id:'turn',after_message_id:'round-4'};
    const push=(messages:unknown[],activities:unknown[],stage='tools',busy=true)=>act(()=>Socket.latest.emit({type:'snapshot',messages,activities,busy,stage,turn_id:'turn',started_at:stamp}));
    push(prior,[tool]);
    const pending=await screen.findByRole('status',{name:'正在执行的进展 5'});
    expect(pending.closest('.session-chat-progress')).toHaveTextContent('5 steps');
    expect(pending.querySelector('.session-chat-live-tool')).toHaveTextContent('Run command · npm run build');
    expect(pending.querySelector('time')).toHaveAttribute('dateTime',stamp);expect(pending.querySelector('.session-chat-message-statistics')).toHaveAttribute('title',expect.stringContaining('Input'));
    const timing=screen.getByRole('group',{name:'实时进展计时'});
    expect(timing).toHaveTextContent('calling:');expect(timing).not.toHaveTextContent('npm run build');
    expect(screen.getByText('Event stream connected')).toBeVisible();
    fireEvent.click(pending.querySelector('.session-chat-live-tool')!);
    const details = screen.getByRole('dialog',{name:'工具调用详情'});
    expect(details).toHaveTextContent('等待工具输出…');
    push(prior,[{...tool,result_preview:'Compiling modules…'}]);
    expect(details).toHaveTextContent('Compiling modules…');
    expect(pending).not.toHaveTextContent('Compiling modules…');
    push(prior,[{...tool,status:'completed',result_preview:'Build succeeded',completed_at:stamp}]);
    expect(details).toHaveTextContent('Build succeeded');
    expect(pending.querySelector('.session-chat-live-tool')).toHaveTextContent('完成');
    expect(pending.querySelectorAll('.session-chat-live-tool')).toHaveLength(1);
    push(prior,[{...tool,status:'completed',result_preview:'Build succeeded'}, {...tool,id:'second',label:'运行命令 · npm test'}]);
    expect(pending.querySelector('.session-chat-live-tool')).toHaveTextContent('npm test');
    expect(pending).not.toHaveTextContent('Build succeeded');
    expect(details).toHaveTextContent('Build succeeded');
    fireEvent.keyDown(details,{key:'Escape'});
    expect(screen.queryByRole('dialog',{name:'工具调用详情'})).not.toBeInTheDocument();
    push([...prior,{id:'round-5',role:'assistant',turn_id:'turn',phase:'commentary',text:'The build passed.',timestamp:stamp,streaming:true}],[tool],'answering');
    expect(await screen.findByText('The build passed.')).toBeVisible();expect(screen.queryByText('Build succeeded')).not.toBeInTheDocument();expect(screen.queryByRole('status',{name:'正在执行的进展 5'})).not.toBeInTheDocument();
    push([...prior,{id:'round-5',role:'assistant',turn_id:'turn',phase:'commentary',text:'The build passed.',timestamp:stamp,streaming:false}],[tool]);
    expect(screen.queryByRole('status',{name:'正在执行的进展 6'})).not.toBeInTheDocument();
    push([...prior,{id:'final',role:'assistant',turn_id:'turn',phase:'final',text:'All done',timestamp:stamp}],[],'idle',false);
    expect(screen.queryByRole('status',{name:/正在执行的进展/})).not.toBeInTheDocument();
    expect(screen.getByTestId('conversation-activity-line')).toBeVisible();
  });
  it('starts the first live progress without assistant text and excludes tools from a previous input or turn',async()=>{
    await mount();const stamp=new Date().toISOString();
    const prompt={id:'input',role:'user',turn_id:'turn',text:'Begin',timestamp:stamp};
    const tools=[{id:'old',label:'Old step',status:'running',started_at:stamp,turn_id:'turn',after_message_id:'previous'},
      {id:'foreign',label:'Foreign step',status:'running',started_at:stamp,turn_id:'other',after_message_id:'input'},
      {id:'current',label:'Current step',status:'running',started_at:stamp,turn_id:'turn',after_message_id:'input'}];
    act(()=>Socket.latest.emit({type:'snapshot',messages:[prompt],activities:tools,busy:true,stage:'tools',turn_id:'turn',started_at:stamp}));
    const pending=await screen.findByRole('status',{name:'正在执行的进展 1'});expect(pending).toHaveTextContent('Current step');expect(pending).not.toHaveTextContent('Old step');expect(pending).not.toHaveTextContent('Foreign step');
    act(()=>Socket.latest.onclose?.());
    expect(screen.queryByText('Current step')).not.toBeInTheDocument();expect(screen.queryByRole('status',{name:'正在执行的进展 1'})).not.toBeInTheDocument();
  });
  it('renders a current-turn tool start immediately when the native event has no message anchor',async()=>{
    await mount();
    const inputAt=new Date(Date.now()-10000).toISOString();
    const prior={id:'prior-progress',role:'assistant',turn_id:'turn',phase:'commentary',text:'Previous progress',timestamp:inputAt};
    const followup={id:'followup-pending',role:'user',turn_id:'turn',text:'Continue',timestamp:inputAt,queued:true};
    const tool={id:'current-tool',label:'Run command · npm test',status:'running',started_at:new Date().toISOString(),completed_at:null,duration_ms:null,turn_id:'turn',after_message_id:null};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[prior,followup],activities:[tool],busy:true,stage:'tools',turn_id:'turn',started_at:inputAt}));
    const pending=screen.getByRole('status',{name:'正在执行的进展 2'});
    expect(pending.querySelector('.session-chat-live-tool')).toHaveTextContent('npm test');
    expect(screen.getByText('Event stream connected')).toBeVisible();
  });
  it('does not carry an earlier unanchored activity past a newer accepted input',async()=>{
    await mount();
    const previousToolAt=new Date(Date.now()-20000).toISOString();
    const inputAt=new Date(Date.now()-10000).toISOString();
    const inputMessage={id:'current-input',role:'user',turn_id:'turn',text:'Continue',timestamp:inputAt};
    const previousTool={id:'previous-tool',label:'Run command · old task',status:'completed',started_at:previousToolAt,completed_at:inputAt,duration_ms:10000,turn_id:'turn',after_message_id:null};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[inputMessage],activities:[previousTool],busy:true,stage:'tools',turn_id:'turn',started_at:inputAt}));
    expect(screen.queryByRole('status',{name:/正在执行的进展/})).not.toBeInTheDocument();
    expect(screen.queryByText('old task')).not.toBeInTheDocument();
  });
  it('leaves consecutive inserted inputs adjacent until a native reply or tool is observed',async()=>{
    await mount();const prior={id:'before-followup',role:'assistant',turn_id:'turn',phase:'commentary',text:'Prior work',timestamp:new Date(Date.now()-20000).toISOString()};const followup={id:'followup',role:'user',turn_id:'turn',text:'Continue please',timestamp:new Date(Date.now()-10000).toISOString()};
    const second={...followup,id:'second',text:'Another insertion',timestamp:new Date(Date.now()-9000).toISOString()};
    const empty={...prior,id:'empty',text:'',streaming:true};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[prior,followup,empty,second],busy:true,stage:'waiting',turn_id:'turn',started_at:new Date(Date.now()-20000).toISOString(),activities:[]}));
    act(()=>Socket.latest.emit({type:'progress_statistics',native_id:'native',progress:{turn_id:'turn',tokens:{total_tokens:12345},tool_calls:7,tool_rounds:5,complete:true}}));
    expect(screen.getByText('Another insertion')).toBeVisible();
    expect(screen.getAllByRole('region',{name:/进展$/})).toHaveLength(1);
    expect(screen.queryByRole('status',{name:/正在执行的进展/})).not.toBeInTheDocument();
    const oldPart={id:'old-segment',start_at:new Date(Date.now()-20000).toISOString(),end_at:followup.timestamp,elapsed_ms:10000,end_reason:'input',tokens:{total_tokens:1000},requests:1,tool_calls:3,tool_rounds:1,complete:true};
    const newPart={...oldPart,id:'new-segment',start_at:second.timestamp,end_at:null,elapsed_ms:null,end_reason:null,tokens:{total_tokens:200},tool_calls:1};
    act(()=>Socket.latest.emit({type:'statistics',native_id:'native',statistics:[{sequence:10,message_id:prior.id,turn_id:'turn',...oldPart,segment:oldPart}]}));
    act(()=>Socket.latest.emit({type:'progress_statistics',native_id:'native',progress:{turn_id:'turn',tokens:{total_tokens:1200},requests:2,tool_calls:4,tool_rounds:2,complete:true,segment:newPart}}));
    act(()=>Socket.latest.emit({type:'snapshot',messages:[prior,followup,empty,second],busy:true,stage:'tools',turn_id:'turn',
      activities:[{id:'tool',label:'Native-only tool',status:'running',turn_id:'turn',after_message_id:second.id}]}));
    const status=(await screen.findByRole('status',{name:'正在执行的进展 1'})).closest('.session-chat-progress')!.querySelector('summary')!;
    expect(status).toHaveTextContent('1 step');
    const statistics=status.querySelector('.session-chat-message-statistics')!;
    expect(statistics).toHaveTextContent('200 (—)｜—｜—｜—｜— · 1 round | 1 call');expect(statistics).not.toHaveTextContent('1.2K');
  });
  it('updates current tool counts before tokens, accepts authoritative step data without a complete prior snapshot, and patches late statistics',async()=>{
    await mount();const stamp=new Date(Date.now()-10000).toISOString();
    const prior={id:'prior-step',role:'assistant',phase:'commentary',turn_id:'turn',text:'Previous update',timestamp:stamp};
    const tool={id:'active-tool',label:'Run command · test',status:'running',started_at:stamp,turn_id:'turn',after_message_id:prior.id};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[prior],activities:[tool],busy:true,stage:'tools',turn_id:'turn',started_at:stamp}));
    const pending=await screen.findByRole('status',{name:'正在执行的进展 2'});expect(pending).toHaveTextContent('— rounds | ≥1 call');
    const segment={id:'live-segment',start_at:stamp,end_at:null,end_reason:null,elapsed_ms:null,tokens:{total_tokens:10000,input_tokens:9000,cached_input_tokens:8000,reasoning_output_tokens:100,output_tokens:1000},requests:2,tool_calls:4,tool_rounds:3,complete:false};
    const step={segment_id:segment.id,after_message_id:prior.id,after_sequence:null,start_at:stamp,tokens:{total_tokens:1100,input_tokens:1000,cached_input_tokens:900,reasoning_output_tokens:50,output_tokens:100},requests:1,tool_calls:2,tool_rounds:1,complete:true,shared_messages:1,cost:{unit:'credits',amount:3.21,complete:true}};
    const progress={turn_id:'turn',...segment,segment,step};
    act(()=>Socket.latest.emit({type:'progress_statistics',native_id:'native',progress}));const pendingStatistics=pending.querySelector('.session-chat-message-statistics')!;expect(pendingStatistics).toHaveTextContent('1.1K (0.13 | 90.00%)｜100 (—)｜900 (— | 90%)｜50 (—)｜100 (—)');expect(pendingStatistics).toHaveTextContent('1 round | 2 calls');
    act(()=>Socket.latest.emit({type:'statistics',native_id:'native',statistics:[{sequence:1,message_id:prior.id,turn_id:'turn',tokens:{total_tokens:200},requests:1,tool_calls:1,tool_rounds:1,complete:true,interval:{tokens:{total_tokens:200},requests:1,tool_calls:1,tool_rounds:1,complete:true,shared_messages:1}}]}));
    expect(document.querySelector('[data-chat-message-id="prior-step"] .session-chat-message-statistics')).toHaveTextContent('200 (—)｜');expect(pendingStatistics).toHaveTextContent('1.1K (0.13 | 90.00%)｜');
    const current={id:'streamed-step',role:'assistant',phase:'commentary',turn_id:'turn',text:'Current streamed text',timestamp:stamp,streaming:true};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[prior,current],activities:[tool],busy:true,stage:'answering',turn_id:'turn',started_at:stamp}));
    const bubble=document.querySelector('[data-chat-message-id="streamed-step"]')!;expect(bubble.querySelector('.session-chat-message-statistics')).toHaveTextContent('1.1K (0.13 | 90.00%)｜');expect(bubble.querySelector('time')).toBeNull();
    act(()=>Socket.latest.emit({type:'progress_statistics',native_id:'native',progress:{...progress,step:{...step,after_message_id:'wrong-boundary',tokens:{total_tokens:999999}}}}));
    expect(bubble.querySelector('.session-chat-message-statistics')).not.toHaveTextContent('1M');
  });
  it.each(['codex','claude','opencode','deepseek','pi','freehand'])('keeps recorded progress visible while the final reply streams after a tool in %s', async cli_type => {
    const descriptor=sessionAgent({cli_type});
    const agent={...descriptor,sessionHost:'managed' as const,
      capabilities:{...descriptor.capabilities,history:true,stream:true,usage:true}};
    await mount({...session,cli_type,agent,native_session_id:'native',codex_session_id:null});
    const stamp=new Date(Date.now()-5000).toISOString();
    const counts={tokens:{total_tokens:120},requests:1,tool_calls:1,tool_rounds:1,complete:true};
    const segment={...counts,id:'part',start_at:stamp,end_at:null,elapsed_ms:null,end_reason:null};
    const progress={...counts,segment,turn_id:'turn'};
    const prior={id:'step',role:'assistant',phase:'commentary',turn_id:'turn',text:'Checking files',timestamp:stamp,
      statistics:{...progress,message_id:'step',sequence:1,interval:{...counts,shared_messages:1}}};
    const answer={id:'reply',role:'assistant',phase:'final',turn_id:'turn',text:'Result',streaming:true,timestamp:stamp};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[prior,answer],activities:[],busy:true,stage:'answering',turn_id:'turn',started_at:stamp}));
    act(()=>Socket.latest.emit({type:'progress_statistics',native_id:'native',progress}));
    const footer=document.querySelector('.session-chat-final-meta .session-chat-message-statistics');
    expect(footer).toHaveAttribute('title',expect.stringContaining('Total 120;'));
    const next={...segment,requests:2,tokens:{total_tokens:420}};
    act(()=>Socket.latest.emit({type:'progress_statistics',native_id:'native',progress:{...next,turn_id:'turn',segment:next}}));
    expect(footer).toHaveAttribute('title',expect.stringContaining('Total 420;'));
  });
  it.each(['account:fixture','provider:fixture'])('updates the running Item and the whole Progress in %s',async(environment)=>{
    await mount({...session,agent_environment_id:environment});
    const stamp=new Date(Date.now()-5000).toISOString();
    const cost=environment.startsWith('account:')?{unit:'credits',amount:1,complete:true}:null;
    const counters=(total_tokens:number,requests:number,tool_calls:number)=>({tokens:{total_tokens},requests,tool_calls,tool_rounds:requests,complete:true,cost});
    const scope=(id:string,total_tokens:number,requests:number,tool_calls:number)=>({...counters(total_tokens,requests,tool_calls),id,start_at:stamp,end_at:null,elapsed_ms:null,end_reason:null});
    const first=scope('earlier',1000,1,1),second=scope('current',1700,2,2);
    const messages=Array.from({length:3},(_,index)=>({id:`item-${index}`,role:'assistant',phase:'commentary',turn_id:'turn',text:`Progress ${index}`,timestamp:stamp}));
    const emit=(frame:unknown)=>act(()=>Socket.latest.emit(frame));
    emit({type:'snapshot',messages,activities:[{id:'command',label:'Run command · npm test',status:'running',turn_id:'turn',after_message_id:'item-2'}],busy:true,stage:'tools',turn_id:'turn',started_at:stamp});
    emit({type:'statistics',native_id:'native',statistics:messages.map((message,index)=>({sequence:index+1,revision:1,message_id:message.id,turn_id:'turn',progress_id:index<2?first.id:second.id,segment:index<2?first:scope(second.id,1200,1,1)}))});
    const pending=await screen.findByRole('status',{name:'正在执行的进展 4'});
    emit({type:'usage',native_id:'native',observed_at:new Date().toISOString(),usage:{total:{total_tokens:2700},last:{total_tokens:500,input_tokens:400,cached_input_tokens:300,output_tokens:100},window:40000}});
    expect(await within(pending).findByText(/Latest request · 500 tokens/)).toBeVisible();
    emit({type:'progress_statistics',native_id:'native',progress:{...second,turn_id:'turn',revision:2,segment:second,
      step:{...counters(500,1,1),shared_messages:1,segment_id:second.id,after_message_id:'item-2',after_sequence:3,start_at:stamp}}});
    expect(pending.querySelector('.session-chat-metadata-row')).toHaveTextContent(/500.*1 round \| 1 call/);
    const header=pending.closest('.session-chat-progress')!.querySelector('summary')!;
    expect(header).toHaveTextContent('4 steps');
    const fields=Array.from(header.querySelectorAll('.session-chat-timestamp,.session-chat-progress-time,.session-chat-message-statistics,.session-chat-progress-count,.session-chat-kind'));
    expect(fields.map(node=>node.classList[0])).toEqual(['session-chat-timestamp','session-chat-progress-time','session-chat-message-statistics','session-chat-progress-count','session-chat-kind']);
    expect(header.querySelector('.session-chat-message-statistics')).toHaveAttribute('title',expect.stringContaining('Total 2,700;'));
    expect(header).toHaveTextContent('3 rounds | 3 calls');
    expect(header).not.toHaveTextContent('Est. USD');
    expect(header.querySelector('.session-chat-estimated-cost')?.textContent??null).toBe(cost===null?null:'0.08');
    expect(pending).toHaveTextContent('npm test');
  });
  it('updates the active progress total without mixing other native sessions',async()=>{
    await mount();const item={id:'progress',role:'assistant',turn_id:'turn',phase:'commentary',text:'working',timestamp:null};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[item],busy:true,stage:'tools',turn_id:'turn',started_at:new Date(Date.now()-120000).toISOString(),activities:[{id:'tool',label:'运行命令 · test',status:'completed',duration_ms:40000,started_at:null,completed_at:null}]}));await screen.findByText('working');
    const header=screen.getByRole('img',{name:'In progress'}).closest('summary')!;
    const timing=screen.getByRole('group',{name:'实时进展计时'});
    expect(timing.closest('.session-chat-composer')).toBeInTheDocument();
    expect(within(timing).getByText('Step 40s')).toHaveAttribute('title','Duration of the most recently completed tool step');
    expect(within(header).getByText(/^\d+m \d+s$/)).toHaveAttribute('title','Elapsed time for this progress segment');
    expect(header).not.toHaveTextContent('Step 40s');
    expect(timing).not.toHaveTextContent('Elapsed ');
    expect(timing).toHaveTextContent('unknown: —');
    act(()=>Socket.latest.emit({type:'snapshot',messages:[item],busy:true,stage:'tools',turn_id:'turn',started_at:new Date(Date.now()-120000).toISOString(),activities:[{id:'tool',label:'调用工具 · test',status:'running',started_at:new Date(Date.now()-35000).toISOString(),completed_at:null,duration_ms:null}]}));
    expect(timing).toHaveTextContent(/calling: 3[45]s/);expect(header).not.toHaveTextContent('test');
    act(()=>Socket.latest.emit({type:'snapshot',messages:[item],busy:true,stage:'tools',turn_id:'turn',started_at:new Date(Date.now()-120000).toISOString(),activities:[{id:'tool',label:'调用工具 · test',status:'completed',started_at:new Date(Date.now()-35000).toISOString(),completed_at:new Date(Date.now()-5000).toISOString(),duration_ms:30000}]}));
    expect(timing).toHaveTextContent(/waiting: [45]s/);
    const segment={id:'segment-one',start_at:new Date(Date.now()-90000).toISOString(),end_at:null,elapsed_ms:null,end_reason:null,tokens:{total_tokens:392100},requests:1,tool_calls:2,tool_rounds:2,complete:true};
    act(()=>Socket.latest.emit({type:'statistics',native_id:'native',statistics:[{sequence:1,message_id:item.id,turn_id:'turn',tokens:{total_tokens:392100},requests:1,tool_calls:2,tool_rounds:2,complete:true,segment}]}));
    expect(header).toHaveTextContent(/1m (29|30)s/);
    act(()=>Socket.latest.emit({type:'progress_statistics',native_id:'other',progress:{turn_id:'turn',tokens:{total_tokens:999},tool_calls:9,tool_rounds:9,complete:true}}));expect(screen.queryByText(/token: 999/)).not.toBeInTheDocument();
    act(()=>Socket.latest.emit({type:'progress_statistics',native_id:'native',progress:{turn_id:'another-turn',tokens:{total_tokens:999},tool_calls:9,tool_rounds:9,complete:true,segment:{...segment,tokens:{total_tokens:999}}}}));expect(header.querySelector('.session-chat-message-statistics')).toHaveTextContent('392.1K (—)｜');expect(header).not.toHaveTextContent('999');
    act(()=>Socket.latest.emit({type:'progress_statistics',native_id:'native',progress:{turn_id:'turn',tokens:{total_tokens:400000},tool_calls:3,tool_rounds:2,complete:true,segment:{...segment,tokens:{total_tokens:400000},tool_calls:3}}}));await waitFor(()=>expect(header.querySelector('.session-chat-message-statistics')).toHaveTextContent('400K (—)｜—｜—｜—｜— · 1 round | 3 calls'));
    const ended={...segment,end_at:new Date().toISOString(),elapsed_ms:90000,end_reason:'interrupted',tokens:{total_tokens:400000},tool_calls:3};
    act(()=>Socket.latest.emit({type:'statistics',native_id:'native',statistics:[{sequence:1,message_id:item.id,turn_id:'turn',tokens:{total_tokens:400000},requests:1,tool_calls:3,tool_rounds:2,complete:true,segment:ended}]}));
    act(()=>Socket.latest.emit({type:'snapshot',messages:[item],busy:false,stage:'idle',turn_id:'turn'}));
    expect(header.querySelector('.session-chat-message-statistics')).toHaveTextContent('400K (—)｜—｜—｜—｜— · 1 round | 3 calls');expect(header).toHaveTextContent('1m 30s');expect(header).toHaveTextContent('Interrupted');expect(screen.queryByRole('group',{name:'实时进展计时'})).not.toBeInTheDocument();
  });
  it('reconciles an executing Item and its Progress before and after the Item settles',async()=>{
    await mount();
    const timestamp=new Date(Date.now()-10000).toISOString();
    const usage=(tokens:number,requests:number,calls:number,amount:number)=>({
      tokens:{total_tokens:tokens},requests,tool_calls:calls,tool_rounds:calls,complete:true,coverage:'complete' as const,
      shared_messages:1,cost:{unit:'credits',amount,complete:true},
    });
    const itemUsage=usage(2900000,7,6,10.532),workUsage=usage(1400000,3,4,3.498);
    const timing={start_at:timestamp,end_at:null,end_reason:null,elapsed_ms:null};
    const old={id:'before',role:'assistant',phase:'commentary',turn_id:'turn',text:'Before the insert',timestamp,
      statistics:{...usage(3800000,9,9,12.733),sequence:1,turn_id:'turn',progress_id:'old',
        interval:usage(3800000,9,9,12.733),segment:{...usage(3800000,9,9,12.733),...timing,id:'old'}}};
    const user={id:'insert',role:'user',text:'Accepted insertion',turn_id:'turn',timestamp};
    const item={id:'local-first',role:'assistant',phase:'commentary',turn_id:'turn',text:'First local Item',timestamp,
      statistics:{...itemUsage,sequence:3,revision:1,turn_id:'turn',progress_id:'local',interval:itemUsage,
        segment:{...itemUsage,...timing,id:'local'}}};
    const activity={id:'tool',label:'Native tool',status:'running',turn_id:'turn',after_message_id:item.id};
    const send=(frame:unknown)=>act(()=>Socket.latest.emit(frame));
    send({type:'snapshot',messages:[old,user,item],activities:[activity],busy:true,stage:'tools',turn_id:'turn'});
    const total={...usage(4300000,10,10,14.03),...timing,id:'local'};
    send({type:'progress_statistics',native_id:'native',progress:{...total,revision:2,turn_id:'turn',
      segment:{...total,unassigned:workUsage},
      step:{...workUsage,segment_id:total.id,after_message_id:item.id,after_sequence:3,start_at:timestamp}}});
    const group=screen.getByText(item.text).closest('.session-chat-progress')!;
    const heading=group.querySelector('summary .session-chat-message-statistics')!;
    expect(heading).toHaveAttribute('title',expect.stringContaining('Total 4,300,000;'));
    expect(heading).toHaveTextContent('4.3M (0.56)');
    expect(heading).toHaveTextContent('10 rounds | 10 calls');
    expect(group.querySelector('[data-chat-message-id="local-first"] .session-chat-message-statistics')).toHaveTextContent('2.9M (0.42)');
    expect(within(group as HTMLElement).getByRole('status',{name:'正在执行的进展 2'})).toHaveTextContent('1.4M (0.14)');
    const settled={id:'local-next',role:'assistant',phase:'commentary',turn_id:'turn',text:'Second local Item',timestamp,
      statistics:{...workUsage,sequence:4,revision:3,turn_id:'turn',progress_id:'local',interval:workUsage,segment:total}};
    send({type:'snapshot',messages:[old,user,item,settled],activities:[],busy:true,stage:'waiting',turn_id:'turn'});
    expect(heading).toHaveTextContent('4.3M (0.56)');
    expect(group.querySelectorAll('.session-chat-progress-entry')).toHaveLength(2);
    expect(screen.queryByRole('status',{name:'正在执行的进展 2'})).not.toBeInTheDocument();
    expect(group.querySelector('[data-chat-message-id="local-next"] .session-chat-message-statistics')).toHaveTextContent('1.4M (0.14)');
  });
  it.each([false,true])('counts the conclusion once and restores totals with unassigned usage %s',async hasTail=>{
    const existing=await api.agent.conversation(session.id),item={id:'historical-progress',role:'assistant',turn_id:'turn',phase:'commentary',text:'Earlier work',timestamp:'2026-01-01T00:00:05Z'},final={id:'historical-final',role:'assistant',turn_id:'turn',phase:'final',text:'Complete',timestamp:'2026-01-01T00:01:00Z'};
    const total={id:'historical-segment',end_reason:'completed',tokens:{total_tokens:97400},requests:2,tool_calls:4,tool_rounds:3,complete:true,shared_messages:1,start_at:'2026-01-01T00:00:00Z',end_at:final.timestamp,elapsed_ms:60000};
    const segment=hasTail ? {...total,unassigned:{...total,tokens:{total_tokens:32000},requests:1,tool_calls:2}} : total;
    vi.mocked(api.agent.conversation).mockResolvedValue({...existing,messages:[item,final],
      statistics:[{sequence:1,message_id:final.id,turn_id:'turn',...total,conclusion:total,segment}]} as unknown as ConversationPage);
    await mount();
    const header=(await screen.findByRole('img',{name:'Final answer',exact:true})).closest('summary')!;
    const footer=header.closest('section')!.querySelector('footer')!;
    expect(footer).toBeInTheDocument();
    expect(header.querySelector('.session-chat-message-statistics')).toBeNull();
    expect(footer.querySelector('.session-chat-message-statistics')).toHaveTextContent('97.4K (—)｜—｜—｜—｜— · 2 rounds | 4 calls');
    const last=header.closest('section')!.querySelector('article[data-phase=final]')!;
    expect(last).toHaveTextContent('55s');
    expect(last.querySelector('.session-chat-final-step')).not.toHaveTextContent('97.4K');
    expect(last.querySelector('.conversation-markdown')!.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(footer).toHaveTextContent('1m 0s');
    expect(header).toHaveTextContent('2 steps');
    expect(header).not.toHaveTextContent('calling:');
    expect(header.closest('section')).not.toHaveTextContent('执行用量');
  });
  it('does not mark a progress segment completed just because an async question follows it',async()=>{
    const existing=await api.agent.conversation(session.id);
    vi.mocked(api.agent.conversation).mockResolvedValue({...existing,messages:[{id:'progress-before-question',role:'assistant',turn_id:'turn',phase:'commentary',text:'Working',timestamp:null},{id:'question-after-progress',role:'assistant',turn_id:'turn',phase:'final',text:'Choose',timestamp:null,async_questions:[{id:'q',title:'Choose',options:['A','B']}]}]} as unknown as ConversationPage);
    await mount();expect((await screen.findByRole('img',{name:'Progress',exact:true})).closest('summary')).not.toHaveTextContent('Completed');
  });
  it('keeps follow-up segments separate when history is restored and the native turn is the same',async()=>{
    const existing=await api.agent.conversation(session.id);
    const first={id:'first-segment',role:'assistant',turn_id:'turn',phase:'commentary',text:'First progress',timestamp:'2026-01-01T00:00:05Z'};
    const followup={id:'followup-boundary',role:'user',turn_id:'turn',text:'Continue',timestamp:'2026-01-01T00:00:10Z'};
    const second={id:'second-segment',role:'assistant',turn_id:'turn',phase:'commentary',text:'Second progress',timestamp:'2026-01-01T00:00:15Z'};
    const firstPart={id:'seg-a',start_at:'2026-01-01T00:00:00Z',end_at:'2026-01-01T00:00:10Z',elapsed_ms:10000,end_reason:'input',tokens:{total_tokens:1000},requests:1,tool_calls:2,tool_rounds:1,complete:true};
    const secondPart={...firstPart,id:'seg-b',start_at:followup.timestamp,end_at:'2026-01-01T00:00:20Z',elapsed_ms:10000,end_reason:'interrupted',tokens:{total_tokens:300},tool_calls:1};
    const stats=[{sequence:1,message_id:first.id,turn_id:'turn',...firstPart,segment:firstPart},{sequence:2,message_id:second.id,turn_id:'turn',...secondPart,segment:secondPart}];
    vi.mocked(api.agent.conversation).mockResolvedValue({...existing,messages:[first,followup,second],statistics:stats} as unknown as ConversationPage);
    await mount();const headers=(await screen.findAllByRole('img',{name:'Progress',exact:true})).map(node=>node.closest('summary')!);
    expect(headers[0].querySelector('.session-chat-message-statistics')).toHaveTextContent('1K (—)｜—｜—｜—｜— · 1 round | 2 calls');expect(headers[0]).toHaveTextContent('10s');
    expect(headers[1].querySelector('.session-chat-message-statistics')).toHaveTextContent('300 (—)｜—｜—｜—｜— · 1 round | 1 call');expect(headers[1]).toHaveTextContent('Interrupted');expect(headers[1]).not.toHaveTextContent('1K');
  });
  it('reloads the baseline instead of dropping older messages when another reader replaced the history generation',async()=>{
    const original=await api.agent.conversation(session.id);
    const old={id:'old',role:'user' as const,text:'保留之前的消息',timestamp:null};
    const latest={id:'new',role:'assistant' as const,text:'新消息正文',timestamp:null,phase:'final' as const,streaming:false};
    const read=vi.mocked(api.agent.conversation);read.mockResolvedValueOnce({...original,messages:[old]});await mount();
    expect(await screen.findByText(old.text)).toBeVisible();
    read.mockResolvedValueOnce({...original,generation:'replaced',messages:[latest],reset:false})
      .mockResolvedValue({...original,generation:'replaced',messages:[old,latest],reset:false});
    act(()=>Socket.latest.emit({type:'snapshot',messages:[latest],busy:false,stage:'idle'}));
    expect(await screen.findByText(latest.text)).toBeVisible();
    await waitFor(()=>expect(read.mock.calls.slice(-1)[0][1]).toEqual({include_context:'true',include_runtime:'false'}));
    expect(screen.getByText(old.text)).toBeVisible();
    expect(document.querySelectorAll('[data-chat-message-id]')).toHaveLength(2);
  });
  it('does not rerender completed message metadata when only the current answer changes',async()=>{
    const title=vi.spyOn(metadata,'metadataTimestampTitle');await mount();
    const old={id:'old-answer',role:'assistant',turn_id:'previous',phase:'final',text:'已完成的结论',timestamp:'2026-11-05T01:00:00Z',streaming:false};
    const live={id:'live-answer',role:'assistant',turn_id:'current',phase:'commentary',text:'当前正文',timestamp:null,streaming:true};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[old,live],busy:true,stage:'answering',turn_id:'current'}));await screen.findByText('当前正文');
    const before=title.mock.calls.filter(([message])=>message.id===old.id).length;expect(before).toBeGreaterThan(0);
    act(()=>Socket.latest.emit({type:'patch',upserts:[],deltas:[{id:live.id,offset:4,text:'继续输出'}]}));
    await screen.findByText('当前正文继续输出');expect(title.mock.calls.filter(([message])=>message.id===old.id)).toHaveLength(before);
  });
  it('recovers stale and half-open streams on browser resume without losing drafts or resending input',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);await mount();
    const editor=input('未发送的草稿'),first=Socket.latest;first.readyState=0;
    act(()=>window.dispatchEvent(new Event('online')));
    expect(Socket.latest).not.toBe(first);const second=Socket.latest;
    act(()=>second.emit({type:'snapshot',stream_id:'shared',stream_seq:1,messages:[],busy:false,stage:'idle'}));
    // Old sockets may finish their close handshake much later. Their events
    // cannot overwrite the replacement's state or restore stale messages.
    act(()=>first.emit({type:'snapshot',messages:[{id:'stale',role:'assistant',text:'stale text'}],busy:false,stage:'idle'}));
    expect(screen.queryByText('stale text')).not.toBeInTheDocument();
    const now=performance.now();vi.spyOn(performance,'now').mockReturnValue(now+61000);vi.spyOn(document,'visibilityState','get').mockReturnValue('visible');
    act(()=>document.dispatchEvent(new Event('visibilitychange')));expect(Socket.latest).not.toBe(second);
    expect(editor).toHaveTextContent('未发送的草稿');expect(submit).not.toHaveBeenCalled();
  });
  it('clears stale streaming indicators on disconnect and restores live streaming after reconnect',async()=>{
    await mount();const first=Socket.latest;
    const item={id:'partial',role:'assistant',text:'部分输出',phase:'commentary',streaming:true,turn_id:'turn'};
    act(()=>first.emit({type:'snapshot',messages:[item],busy:true,stage:'answering'}));
    await waitFor(()=>expect(screen.getByText('Streaming')).toBeInTheDocument());
    act(()=>first.emit({type:'unavailable',reason:'断线',retrying:true}));
    await waitFor(()=>expect(screen.queryByText('Streaming')).not.toBeInTheDocument());expect(screen.getByText('部分输出')).toBeInTheDocument();
    act(()=>first.emit({type:'snapshot',messages:[{...item,text:'部分输出继续'}],busy:true,stage:'answering'}));
    await waitFor(()=>expect(screen.getByText('Streaming')).toBeInTheDocument());expect(screen.getByText('部分输出继续')).toBeInTheDocument();
  });
  it('keeps the latest native overload wait visible even when its reused error card is older than tool activity', async () => {
    await mount();
    const retry = {
      id: 'native-retry', role: 'assistant', phase: 'error', text: 'Reconnecting... 1/5', turn_id: 'retry-turn',
      timestamp: '2026-11-22T07:34:50Z', error: { code: 'server_overloaded', will_retry: true },
    };
    const state = {
      busy: true, stage: 'tools', turn_id: 'retry-turn',
      native_retry: { message_id: retry.id, started_at: '2026-11-22T07:35:50Z' },
      activities: [{ id: 'old', label: 'Earlier tool', status: 'completed', turn_id: 'retry-turn', started_at: '2026-11-22T07:35:12Z' }],
    };
    act(() => Socket.latest.emit({ type: 'snapshot', messages: [retry], ...state }));
    const card = await screen.findByRole('alert');
    expect(card).toHaveTextContent('模型服务繁忙 · 等待自动重试 1/5');
    expect(card.querySelector('time')).toHaveAttribute('datetime', state.native_retry.started_at);
    act(() => Socket.latest.emit({ type: 'patch', upserts: [], deltas: [], state: { ...state, native_retry: null } }));
    expect(card).toHaveTextContent('模型服务重试 1/5 已结束');
  });
  it('ends a native retry when the same turn starts tools without emitting another message', async () => {
    await mount();
    const socket = Socket.latest;
    const turn = 'retry-turn';
    const retry = {
      id: 'native-retry', role: 'assistant', phase: 'error', text: 'Reconnecting... 1/5', turn_id: turn,
      timestamp: '2026-11-22T07:34:50Z', error: { will_retry: true },
    };
    const earlierTool = {
      id: 'earlier-tool', label: 'Run command · earlier', status: 'completed', turn_id: turn,
      started_at: '2026-11-22T07:34:45Z', completed_at: '2026-11-22T07:34:51Z',
    };
    const retryState = { busy: true, stage: 'waiting', turn_id: turn, activities: [earlierTool] };
    const snapshot = (target: Socket, state: object) => act(() => target.emit({ type: 'snapshot', messages: [retry], ...state }));
    snapshot(socket, retryState);
    expect(await screen.findByRole('alert')).toHaveTextContent('正在重连 1/5');
    snapshot(socket, { ...retryState, stage: 'tools' });
    expect(screen.getByRole('alert')).toHaveTextContent('正在重连 1/5');

    const resumedTool = {
      id: 'resumed-tool', label: 'Run command · resume check', status: 'running', turn_id: turn,
      started_at: '2026-11-22T07:35:19Z', after_message_id: earlierTool.id,
    };
    const resumed = { ...retryState, stage: 'tools', activities: [earlierTool, resumedTool] };
    act(() => socket.emit({ type: 'patch', upserts: [], deltas: [], state: resumed }));
    expect(await screen.findByText(resumedTool.label)).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('重连 1/5 已结束');

    socket.readyState = 0;
    act(() => window.dispatchEvent(new Event('online')));
    const replacement = Socket.latest;
    expect(replacement).not.toBe(socket);
    snapshot(replacement, resumed);
    expect(await screen.findByText(resumedTool.label)).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent('重连 1/5 已结束');

    act(() => replacement.emit({ type: 'snapshot', ...resumed, messages: [{ ...retry, error: { will_retry: false } }] }));
    expect(screen.getByRole('alert')).toHaveTextContent('本轮执行出错');
    expect(screen.queryByText(resumedTool.label)).not.toBeInTheDocument();
  });
  it('ignores a stale busy frame after a final reply and unlocks stop controls for a newer turn',async()=>{
    const descriptor = sessionAgent(session);
    await mount({...session,agent:{...descriptor,capabilities:{...descriptor.capabilities,stopTurn:true}}});
    const stamp=new Date(Date.now()-4000).toISOString();
    const user={id:'user',role:'user',text:'Hi',timestamp:stamp};
    const final={id:'final',role:'assistant',turn_id:'turn',phase:'final',text:'Done',timestamp:new Date().toISOString(),streaming:false};
    act(()=>Socket.latest.emit({type:'snapshot',messages:[user,final],busy:false,stage:'idle',turn_id:'turn'}));
    expect(await screen.findByText('Done')).toBeVisible();
    act(()=>Socket.latest.emit({type:'snapshot',messages:[user,final],busy:true,stage:'waiting',turn_id:'different-native-turn',started_at:stamp}));
    await waitFor(()=>expect(screen.queryByText(/Waiting for/)).not.toBeInTheDocument());
    expect(screen.queryByRole('button',{name:'停止当前执行'})).not.toBeInTheDocument();
    expect(screen.queryByRole('img',{name:'In progress'})).not.toBeInTheDocument();
    const later = new Date(Date.parse(final.timestamp) + 1000).toISOString();
    act(()=>Socket.latest.emit({type:'snapshot',messages:[user,final],busy:true,stage:'waiting',turn_id:'next-turn',started_at:later}));
    expect(await screen.findByRole('button',{name:'停止当前执行'})).toBeEnabled();
  });
  it('resynchronizes a missing delta sequence immediately without replaying a submitted message',async()=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);await mount();const first=Socket.latest;
    act(()=>first.emit({type:'snapshot',stream_id:'shared',stream_seq:1,messages:[],busy:false,stage:'idle'}));
    act(()=>first.emit({type:'patch',stream_id:'shared',stream_seq:3,upserts:[],deltas:[{id:'missing',offset:5,text:'tail'}]}));
    expect(Socket.latest).not.toBe(first);expect(submit).not.toHaveBeenCalled();
  });
  it('keeps dialogue usable while disabling unsupported attachment operations for another provider',async()=>{
    const descriptor=sessionAgent(session),target={...session,cli_type:'remote',agent_id:'remote',native_session_id:'native',agent:{...descriptor,id:'remote',label:'Remote',capabilities:{...descriptor.capabilities,attachments:false}}};
    const upload=vi.spyOn(api.sessions,'pasteFile').mockResolvedValue({path:'/project/note.txt'});await mount(target);
    const editor=input('仍然可以输入文字');fireEvent.paste(editor,{clipboardData:{files:[new File(['note'],'note.txt')],getData:()=>''}});
    expect(await screen.findByRole('alert')).toHaveTextContent('此 Agent 不支持附件');expect(upload).not.toHaveBeenCalled();expect(editor.textContent).toBe('仍然可以输入文字');
  });
  it('clears the composer before a delayed HTTP acknowledgement, without clearing a newer draft', async () => {
    const send = deferred<SendResult>(); vi.spyOn(api.agent, 'sendInput').mockReturnValue(send.promise);
    await mount();
    const editor = input('立即发送'); fireEvent.click(screen.getByRole('button', { name: '发送消息', exact: true }));
    await waitFor(()=>expect(api.agent.sendInput).toHaveBeenCalledOnce());
    expect(editor.textContent).toBe('');
    input('下一条草稿');
    await act(async () => send.resolve({ status: 'submitted' } as SendResult));
    expect(editor).toHaveTextContent('下一条草稿');
  });
  it('does not erase a new draft that happens to match the submitted text', async () => {
    const send = deferred<SendResult>(); vi.spyOn(api.agent, 'sendInput').mockReturnValue(send.promise); await mount();
    const editor = input('相同文字'); fireEvent.keyDown(editor, { key: 'Enter' });
    await waitFor(()=>expect(api.agent.sendInput).toHaveBeenCalledOnce());expect(editor.textContent).toBe(''); input('相同文字');
    await act(async () => send.resolve({ status: 'queued' } as SendResult));
    expect(editor).toHaveTextContent('相同文字');
  });
  it('restores a rejected draft and reuses its submission identity for an intentional retry', async () => {
    const send = deferred<SendResult>(); const submit = vi.spyOn(api.agent, 'sendInput').mockReturnValue(send.promise); await mount();
    const editor = input('保留失败内容'); fireEvent.keyDown(editor, { key: 'Enter' });
    await waitFor(()=>expect(submit).toHaveBeenCalledOnce());
    const clientId = submit.mock.calls[0][2]; expect(editor.textContent).toBe('');
    await act(async () => send.reject(new ApiError('消息未受理', 409, 'rejected')));
    expect(editor).toHaveTextContent('保留失败内容'); expect(screen.getByRole('alert')).toHaveTextContent('消息未受理');
    expect(screen.queryByRole('status',{name:'发送结果待确认'})).not.toBeInTheDocument();
    submit.mockResolvedValue({ status: 'submitted' } as SendResult);
    await act(async () => fireEvent.keyDown(editor, { key: 'Enter' }));
    expect(submit.mock.calls[1][2]).toBe(clientId); expect(editor.textContent).toBe('');
  });
  it('keeps a newer draft and exposes the failed one for explicit recovery', async () => {
    const send = deferred<SendResult>(); vi.spyOn(api.agent, 'sendInput').mockReturnValue(send.promise); await mount();
    const editor = input('发送失败的原文'); fireEvent.keyDown(editor, { key: 'Enter' }); await waitFor(()=>expect(api.agent.sendInput).toHaveBeenCalledOnce());input('等待时写的新内容');
    await act(async () => send.reject(new ApiError('消息未受理', 409, 'rejected')));
    expect(editor).toHaveTextContent('等待时写的新内容'); expect(screen.getByRole('button', { name: '恢复未发送内容' })).toBeDisabled();
    input(''); fireEvent.click(screen.getByRole('button', { name: '恢复未发送内容' }));
    expect(editor).toHaveTextContent('发送失败的原文'); expect(screen.queryByRole('button', { name: '恢复未发送内容' })).not.toBeInTheDocument();
  });
  it('does not restore or duplicate a message confirmed by the native echo when HTTP later fails', async () => {
    const send = deferred<SendResult>(); const submit = vi.spyOn(api.agent, 'sendInput').mockReturnValue(send.promise); await mount();
    const editor = input('原生已受理'); fireEvent.keyDown(editor, { key: 'Enter' });await waitFor(()=>expect(submit).toHaveBeenCalledOnce());
    act(() => Socket.latest.emit({ type: 'snapshot', messages: [{ id: 'native-echo', client_id: submit.mock.calls[0][2], role: 'user', text: '原生已受理', timestamp: new Date().toISOString() }], busy: true, stage: 'waiting' }));
    await waitFor(() => expect(document.querySelector('[data-chat-message-id="native-echo"]')).toBeInTheDocument());
    await act(async () => send.reject(new ApiError('响应超时', 503, 'unknown')));
    expect(editor.textContent).toBe(''); expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(document.querySelectorAll('.session-chat-message.user')).toHaveLength(1);
  });
  it.each([false,true])('reconciles a restored draft by receipt after reload, preserving edits (%s)',async(edited)=>{
    const submit=vi.spyOn(api.agent,'sendInput').mockRejectedValue(new ApiError('unknown',503,'unknown'));
    const first=await mount();
    fireEvent.keyDown(input('post-reset'),{key:'Enter'});
    await screen.findByRole('alert');
    const client_id=submit.mock.calls[0][2];
    first.unmount();
    await mount();
    const editor=screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
    expect(editor.textContent).toBe('post-reset');
    if(edited)input('my new draft');
    act(()=>Socket.latest.emit({type:'snapshot',messages:[{id:'confirmed',client_id,role:'user',text:'post-reset'}],busy:false,stage:'idle'}));
    await waitFor(()=>expect(editor.textContent).toBe(edited?'my new draft':''));
    expect(submit).toHaveBeenCalledOnce();
  });
  it.each(['openCode','dsh','Claude','Codex'])('uses the %s product name for native activity',label=>{
    const agent={...sessionAgent(session),id:'fixture',label};
    render(<SessionTabTitle session={{...session,agent}} label="current" showActivity/>);
    expect(screen.getByText('current').title).toContain(label+' 原生状态');
  });
  it('clears an uncertain delivery warning when the native receipt arrives later without resending',async()=>{
    const send=deferred<SendResult>(),submit=vi.spyOn(api.agent,'sendInput').mockReturnValue(send.promise);await mount();const editor=input('等待回执');fireEvent.keyDown(editor,{key:'Enter'});
    await act(async()=>send.reject(new ApiError('发送结果待确认',503,'unknown')));expect(screen.getByRole('alert')).toHaveTextContent('发送结果待确认');
    act(()=>Socket.latest.emit({type:'snapshot',messages:[{id:'late-native',client_id:submit.mock.calls[0][2],role:'user',text:'等待回执'}],busy:true,stage:'tools'}));
    await waitFor(()=>expect(screen.queryByRole('alert')).not.toBeInTheDocument());expect(submit).toHaveBeenCalledOnce();expect(editor).toHaveTextContent('等待回执');
  });
  it('clears attachments immediately and restores their original inline positions without reuploading', async () => {
    const send = deferred<SendResult>(); const submit = vi.spyOn(api.agent, 'sendInput').mockReturnValue(send.promise);
    const upload = vi.spyOn(api.sessions, 'pasteFile').mockResolvedValue({ path: '/project/note.txt' }); await mount();
    const editor = input('前文后文'), range = document.createRange(); range.setStart(editor.firstChild!, 2); range.collapse(true);
    const selection = window.getSelection()!; selection.removeAllRanges(); selection.addRange(range); fireEvent.mouseUp(editor);
    expect(screen.queryAllByRole('button', {name: /上传图片或文件|上传目录/})).toHaveLength(0);
    fireEvent.paste(editor, { clipboardData: { files: [new File(['note'], 'note.txt', { type: 'text/plain' })] } });
    await waitFor(() => expect(editor.querySelector('[data-status="ready"]')).toBeTruthy());
    expect(editor.textContent?.replaceAll('\u200b', '')).toBe('前文note.txt后文');
    fireEvent.click(screen.getByRole('button', { name: '发送消息', exact: true }));
    await waitFor(()=>expect(submit).toHaveBeenCalledOnce());expect(editor.textContent).toBe(''); expect(submit.mock.calls[0][3]?.[0]).toMatchObject({ path: '/project/note.txt', offset: 2 });
    await act(async () => send.reject(new ApiError('消息未受理', 409, 'rejected')));
    expect(editor.textContent?.replaceAll('\u200b', '')).toBe('前文note.txt后文'); expect(upload).toHaveBeenCalledOnce();
  });
});

it.each(['codex','claude'] as const)('shows only the last adjacent scheduled run per task in %s',async agent=>{
  const at=(n:number)=>new Date(Date.UTC(2026,10,20,1,n)).toISOString();
  const run=(n:number,task='A')=>({
    id:'run-'+n,name:'巡检',task_id:task,started_at:at(n),published_at:at(n),finished:at(n),status:'success' as const,
    result:{summary:'完成',content:[],level:'info',duration_ms:1,exit_code:0},
  });
  vi.spyOn(api.scheduledTasks,'results').mockResolvedValue({messages:[run(7),run(6),run(5,'B'),run(4),run(2),run(1)],before:null});
  const baseline=await api.agent.conversation(session.id);
  vi.mocked(api.agent.conversation).mockResolvedValue({...baseline,messages:[
    {id:'split',role:'user',text:'正常对话',timestamp:at(3)},
  ]});
  const view=await mount({...session,mode:'session',cli_type:agent,native_session_id:'native'});
  await screen.findByText('正常对话');
  const cards=await screen.findAllByRole('article',{name:'程序结果 巡检'});
  expect(cards.map(card=>card.querySelector('time')?.dateTime)).toEqual([2,4,5,7].map(at));
  view.unmount();
});

it.each(['claude','codex'] as const)('does not offer account transfer in a shared writable %s phone chat',async cli_type=>{
  const phone=vi.spyOn(phoneWorkspace,'useTouchPhone').mockReturnValue(true);
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const target={...session,created_by_user_id:'another',my_access_level:'write' as const,cli_type,native_session_id:'native'};
  vi.mocked(api.agent.controls).mockResolvedValue({...controls,agent:sessionAgent(target),
    models:[{model:'a',name:'A',description:'',efforts:[],defaultEffort:''}]});
  vi.mocked(api.sessionEnvironments.forSession).mockClear().mockRejectedValue(new ApiError('Session not found',404));
  const view=render(<QueryClientProvider client={client}><SessionConversation session={target} active onRaw={()=>{}}/></QueryClientProvider>);
  try {
    await screen.findByRole('combobox',{name:'选择模型'});
    expect(api.sessionEnvironments.forSession).not.toHaveBeenCalled();
    expect(screen.queryByText(/重试加载账号|重试加载服务/)).toBeNull();
  } finally {view.unmount();client.clear();phone.mockRestore();}
});

it.each(['claude','codex','opencode','deepseek','pi','freehand'])('keeps the refreshed %s context window when the stream replays a receipt',async cli_type=>{
  const phone=vi.spyOn(phoneWorkspace,'useTouchPhone').mockReturnValue(true);
  const descriptor=sessionAgent({cli_type});
  const agent={...descriptor,sessionHost:'managed' as const,capabilities:{...descriptor.capabilities,history:true,stream:true,controls:true,usage:true}};
  const target={...session,created_by_user_id:'local',cli_type,agent,native_session_id:'native'};
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const observed='2026-12-27T01:00:00Z';
  const usage={window:200000,last:{total_tokens:50000},total:{total_tokens:3000000}};
  const frame={type:'usage',native_id:'native',observed_at:observed,usage};
  vi.mocked(api.agent.controls).mockResolvedValue({...controls,agent,usage:{...usage,window:400000}});
  const view=render(<QueryClientProvider client={client}><SessionConversation session={target} active onRaw={()=>{}}/></QueryClientProvider>);
  try {
    const context=await screen.findByLabelText('当前会话上下文窗口');
    act(()=>Socket.latest.emit(frame));
    await waitFor(()=>expect(context).toHaveTextContent('200K (25%)'));
    vi.mocked(api.agent.controls).mockResolvedValue({...controls,agent,usage_observed_at:observed,usage:{...usage,window:100000}});
    await act(async()=>{await client.invalidateQueries({queryKey:['conversation-controls',target.id]});});
    await waitFor(()=>expect(context).toHaveTextContent('100K (50%)'));
    await act(async()=>{Socket.latest.emit(frame);await new Promise(resolve=>setTimeout(resolve,0));});
    expect(context).toHaveTextContent('100K (50%)');
    act(()=>Socket.latest.emit({...frame,usage:{...usage,window:500000}}));
    await waitFor(()=>expect(context).toHaveTextContent('500K (10%)'));
  } finally {view.unmount();client.clear();phone.mockRestore();}
});

it('uses the latest request, not turn totals, on a phone before settlement',async()=>{
  const phone=vi.spyOn(phoneWorkspace,'useTouchPhone').mockReturnValue(true);
  vi.mocked(api.agent.controls).mockResolvedValue({...controls,model:'fixture',models:[{
    model:'fixture',name:'fixture',description:'',efforts:[],defaultEffort:'',context_window:256000,
  }]});
  const target={...session,created_by_user_id:'local',native_session_id:'native'};
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const view=render(<QueryClientProvider client={client}><SessionConversation session={target} active onRaw={()=>{}}/></QueryClientProvider>);
  try {
    await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
    act(()=>Socket.latest.emit({type:'snapshot',messages:[],turn_id:'first',busy:true,stage:'tools'}));
    const context=await screen.findByLabelText('当前会话上下文窗口');
    expect(context).toHaveTextContent('256K (—)');
    act(()=>Socket.latest.emit({type:'progress_statistics',native_id:'native',progress:{
      turn_id:'first',requests:2,tokens:{total_tokens:120000},last_total_tokens:64000,
    }}));
    await waitFor(()=>expect(context).toHaveTextContent('256K (25%)'));
  } finally {view.unmount();client.clear();phone.mockRestore();}
});

it.each(['claude','codex'] as const)('shows the current %s phone context separately from daily totals',async cli_type=>{
  const phone=vi.spyOn(phoneWorkspace,'useTouchPhone').mockReturnValue(true);
  vi.spyOn(api.agent,'conversationUsageReport').mockResolvedValue({report:{rows:[],next_offset:null}} as Awaited<ReturnType<typeof api.agent.conversationUsageReport>>);
  const usage={window:200000,last:{total_tokens:50000},total:{total_tokens:3000000}};
  vi.mocked(api.agent.controls).mockResolvedValue({...controls,usage});
  const target={...session,created_by_user_id:'local',cli_type,native_session_id:'native'};
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const view=render(<QueryClientProvider client={client}><SessionConversation session={target} active onRaw={()=>{}}/></QueryClientProvider>);
  try {
    const today=await screen.findByLabelText('当前 agent 今日用量');
    await waitFor(()=>expect(today).toHaveTextContent('0 · 0.00 · 0 次'));
    const context=await screen.findByLabelText('当前会话上下文窗口');
    expect(context).toHaveTextContent('200K (25%)');
    const update=(native_id:string,last:number,window:number|null=200000)=>act(()=>Socket.latest.emit({
      type:'usage',native_id,observed_at:'2026-12-27T01:00:00Z',usage:{...usage,window,last:{total_tokens:last}},
    }));
    update('native',100000);
    await waitFor(()=>expect(context).toHaveTextContent('200K (50%)'));
    update('previous',170000);
    expect(context).toHaveTextContent('200K (50%)');
    update('native',1000,null);
    await waitFor(()=>expect(screen.queryByLabelText('当前会话上下文窗口')).toBeNull());
  } finally {view.unmount();client.clear();phone.mockRestore();}
});

it('only folds a complete handoff header at the start of archived user input',()=>{
  const header='[Agent Manager handoff · source_tab_id=dev-1 · message_id=98765432-abcd-4567-8123-123456789abc · reply_to=task-2 · closeout=完成后关闭]\r\n';
  const row={id:'1',timestamp:null,kind:'user' as const,text:header+'回复'};
  expect(asHistory(row)).toMatchObject({text:'回复',input_source:{kind:'agent_handoff'}});
  for (const example of [{...row,kind:'final' as const},{...row,text:'示例：'+row.text},
    {...row,text:row.text.replace('message_id','other')},{...row,text:header}]) {
    const message=asHistory(example);
    expect(message).toMatchObject({text:example.text});
    expect(message).not.toHaveProperty('input_source');
  }
});

it.each(['claude','codex','opencode','deepseek','pi','freehand'] as const)('opens the %s phone reader on recent messages and defers archived turns',async cli_type=>{
  const phone = vi.spyOn(phoneWorkspace,'useTouchPhone').mockReturnValue(true);
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  const read = vi.spyOn(api.agent,'previousConversations').mockResolvedValue({state:'ready',before:null,rows:[
    {id:'1-h',timestamp:null,kind:'user',text:'[Agent Manager handoff · source_tab_id=dev-1 · message_id=98765432-abcd-4567-8123-123456789abc]\n按要求同步：部署已完成。'},
    {id:'1-q',timestamp:null,kind:'user',text:'更早的问题'},
    {id:'1-a',timestamp:null,kind:'final',text:'更早的归档'},
  ]});
  vi.spyOn(api.agent,'conversationUsageReport').mockResolvedValue({report:{rows:[],next_offset:null}} as Awaited<ReturnType<typeof api.agent.conversationUsageReport>>);
  const page = await api.agent.conversation(session.id);
  vi.mocked(api.agent.conversation).mockClear().mockResolvedValue({...page,messages:[
    {id:'first',role:'assistant',phase:'final',text:'最新历史回复'},
  ]});
  const agent = {...sessionAgent({cli_type}),id:cli_type};
  const target={...session,created_by_user_id:'local',cli_type,native_session_id:'native',
    agent:{...agent,capabilities:{...agent.capabilities,history:true,input:true,stream:true}}};
  const view=render(<QueryClientProvider client={client}><SessionConversation session={target} active onRaw={()=>{}}/></QueryClientProvider>);
  try {
    await screen.findByText('最新历史回复');
    expect(vi.mocked(api.agent.conversation).mock.calls[0][1]?.limit).toBe('12');
    expect(read).not.toHaveBeenCalled();
    const area=view.container.querySelector<HTMLElement>('.session-chat-scroll')!;
    Object.defineProperties(area,{clientHeight:{value:500},scrollHeight:{value:530}});
    area.scrollTop=30;
    fireEvent.scroll(area);
    expect(read).not.toHaveBeenCalled();
    area.scrollTop=0;
    fireEvent.scroll(area);
    await screen.findByText('更早的归档');
    const card=screen.getByRole('button',{name:'交接消息'});
    expect(view.container).not.toHaveTextContent(/source_tab_id|message_id|按要求同步/);
    fireEvent.click(card);
    const detail=screen.getByRole('dialog',{name:'交接消息'});
    expect(detail).toHaveTextContent('按要求同步：部署已完成。');
    expect(detail).not.toHaveTextContent(/Agent Manager handoff|source_tab_id|message_id/);
    fireEvent.click(within(detail).getByRole('button',{name:/关闭/}));
    const draft=input('我的草稿');
    for (const text of ['更早的问题','更早的归档']) {
      const message=screen.getByText(text).closest<HTMLElement>('article')!;
      const full=within(message).queryByRole('button',{name:'查看消息全文',hidden:true});
      if(full) fireEvent.click(full);
      fireEvent.click(within(full?screen.getByRole('dialog',{name:'消息详情'}):message).getByRole('button',{name:'引用这条消息',hidden:true}));
      expect(await screen.findByRole('group',{name:'待发送引用'})).toHaveTextContent(text);
      expect(draft).toHaveFocus();
      fireEvent.click(screen.getByRole('button',{name:'移除引用'}));
      expect(draft).toHaveTextContent('我的草稿');
    }
    expect(read).toHaveBeenCalledTimes(1);
    const count=vi.mocked(api.agent.conversation).mock.calls.length;
    phone.mockReturnValue(false);
    await act(async()=>view.rerender(<QueryClientProvider client={client}><SessionConversation session={target} active onRaw={()=>{}}/></QueryClientProvider>));
    expect(api.agent.conversation).toHaveBeenCalledTimes(count);
  }finally{view.unmount();client.clear();phone.mockRestore();}
});

describe('active turn input capabilities', () => {
  function target(immediateInput: boolean) {
    const agent = sessionAgent(session);
    return {...session, native_session_id:'native', agent: {...agent, id: 'fixture', capabilities: {...agent.capabilities, immediateInput, followUpInput: false}}};
  }
  function activity(busy: boolean) {
    act(() => Socket.latest.emit({type:'snapshot', messages:[], busy, turn_id:busy?'turn':null, stage:busy?'running':'idle'}));
  }
  it('keeps the draft editable without sending or auto-replaying while steering is unavailable', async () => {
    const submit = vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);
    await mount(target(false));
    activity(true);
    const editor = input('补充信息');
    const button = screen.getByRole('button',{name:'发送消息'});
    expect(button).toBeDisabled();
    expect(screen.getByText('本轮结束后可发送')).toBeVisible();
    fireEvent.keyDown(editor,{key:'Enter'});
    fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true});
    expect(editor).toHaveTextContent('补充信息');
    expect(api.agent.checkSend).not.toHaveBeenCalled();
    activity(false);
    expect(button).toBeEnabled();
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(()=>expect(submit).toHaveBeenCalledTimes(1));
  });
  it('stages a batch but blocks dispatch during an unsupported turn', async () => {
    const submit = vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);
    await mount(target(false));
    activity(true);
    fireEvent.change(screen.getByRole('combobox',{name:'发送模式'}),{target:{value:'batch'}});
    const editor = input('先暂存');
    fireEvent.keyDown(editor,{key:'Enter'});
    const button = screen.getByRole('button',{name:'发送批量内容'});
    expect(button).toBeDisabled();
    fireEvent.keyDown(editor,{key:'Enter',ctrlKey:true});
    expect(submit).not.toHaveBeenCalled();
    activity(false);
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(()=>expect(submit).toHaveBeenCalledTimes(1));
  });
  it('permits steering without an after-turn queue', async () => {
    const submit = vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as SendResult);
    await mount(target(true));
    activity(true);
    fireEvent.keyDown(input('现在补充'),{key:'Enter'});
    await waitFor(()=>expect(submit).toHaveBeenCalledTimes(1));
  });
});
