import * as phoneWorkspace from '../src/lib/phone-workspace';
import {sessionAgent} from '../src/lib/agents';
import {StrictMode,useEffect} from 'react';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {act,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {SessionWorkspacePane} from '../src/components/SessionWorkspacePane';
import {SessionConversation} from '../src/components/SessionConversation';
import {api,ApiError,type ConversationPage,type Session} from '../src/lib/api';
import {waitingInputKey} from '../src/lib/conversation-timeline';
vi.mock('../src/lib/api',async(original)=>{
  const actual=await original<typeof import('../src/lib/api')>();
  return {...actual,api:{...actual.api,agent:{...actual.api.agent,conversation:vi.fn(),sendInput:vi.fn(),checkSend:vi.fn()},sessions:{...actual.api.sessions,reconnect:vi.fn(),pasteImage:vi.fn(),pasteFile:vi.fn()},rbac:{...actual.api.rbac,me:vi.fn()}}};
});
const session={id:'chat',project_id:'p',task:'Work',status:'running',mode:'session',cli_type:'codex',codex_session_id:'native',pid:null,started_at:null,completed_at:null,exit_code:null,created_at:'2026-10-29T10:00:00Z'} satisfies Session;
let client:QueryClient;let page:ConversationPage;
function Raw({visible,suspended,ready}:{visible:boolean;suspended:boolean;ready:()=>void}) {useEffect(()=>{ready();},[]);return <div data-testid="raw" data-suspended={suspended} data-visible={visible}>raw tool result</div>;}
beforeEach(()=>{
  localStorage.clear();sessionStorage.clear();vi.clearAllMocks();Element.prototype.scrollIntoView=vi.fn();
  vi.mocked(api.agent.checkSend).mockResolvedValue({needs_confirmation:false,matched:false,enabled:false,context_tokens:null,context_window:null,context_percent:null,idle_minutes:null,last_completed_at:null,observed_at:null,native_id:'native',checked_at:'2026-11-14T00:00:00Z',can_compact:false,can_new:false,token:''});
  client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  page={messages:[{id:'a'.repeat(32),role:'user',text:'检查代码',timestamp:null},{id:'b'.repeat(32),role:'assistant',text:'检查已完成。',timestamp:null}],has_more:false,available:true,reset:false,generation:'native',session_id:'chat',native_id:'native',session_active:true,session_status:'running',runtime:null,interaction:{processState:'idle',promptType:null,isPermission:false,choices:null}};
  vi.mocked(api.sessions.pasteImage).mockResolvedValue({ok:true,path:'/project/.agentmanager/pastes/image.png'});vi.mocked(api.sessions.pasteFile).mockResolvedValue({ok:true,path:'/project/.agentmanager/pastes/note.txt'});
  vi.mocked(api.rbac.me).mockResolvedValue({permissions:{agent_api:'write'},roles:[],catalog:[]});
  vi.mocked(api.agent.conversation).mockImplementation(async()=>page);vi.mocked(api.agent.sendInput).mockResolvedValue({status:'submitted'});
});
afterEach(()=>{client.clear();vi.unstubAllGlobals();});
function typeDraft(node:HTMLElement,value:string){node.textContent=value;fireEvent.input(node);}
function mount() {return render(<QueryClientProvider client={client}><SessionWorkspacePane session={session} userId="u" active renderTerminal={(visible,suspended,ready)=><Raw visible={visible} suspended={suspended} ready={ready}/>} /></QueryClientProvider>);}
describe('chat/raw terminal display',()=>{
  it.each(['codex','claude'] as const)('requests the initial %s transcript once when effects remount',async agent=>{
    client.setQueryData(['rbac-me'],{permissions:{agent_api:'write'},roles:[],catalog:[]});
    const row={...session,cli_type:agent,agent:sessionAgent({cli_type:agent}),native_session_id:'native'};
    render(<StrictMode><QueryClientProvider client={client}>
      <SessionWorkspacePane session={row} userId="u" active renderTerminal={()=>null}/>
    </QueryClientProvider></StrictMode>);
    expect(await screen.findByText('检查已完成。')).toBeVisible();
    expect(api.agent.conversation).toHaveBeenCalledTimes(1);
  });
  it.each(['codex','claude'] as const)('paints the latest %s turn first and fills earlier turns without rereading',async agent=>{
    const frames=new Map<number,FrameRequestCallback>();
    let next=0;
    vi.stubGlobal('requestAnimationFrame',(callback:FrameRequestCallback)=>{frames.set(++next,callback);return next;});
    vi.stubGlobal('cancelAnimationFrame',(id:number)=>frames.delete(id));
    const row={...session,cli_type:agent,agent:sessionAgent({cli_type:agent}),native_session_id:'native'};
    page.messages=Array.from({length:20},(_,i)=>[
      {id:'u'+i,role:'user' as const,text:'问题 '+i,timestamp:null},
      {id:'a'+i,role:'assistant' as const,phase:'final' as const,text:'答复 '+i,timestamp:null},
    ]).flat();
    render(<QueryClientProvider client={client}><SessionWorkspacePane session={row} userId="u" active renderTerminal={()=>null}/></QueryClientProvider>);
    const latest=await screen.findByText('答复 19');
    expect(screen.queryByText('答复 0')).toBeNull();
    for(let i=0;i<2;i++){
      const callbacks=[...frames.values()];frames.clear();
      await act(async()=>callbacks.forEach(callback=>callback(performance.now())));
    }
    expect(await screen.findByText('答复 0')).toBeVisible();
    expect(screen.getByText('答复 19')).toBe(latest);
    expect(api.agent.conversation).toHaveBeenCalledTimes(1);
  });
  it('keeps the draft on legacy migration without a reload button',async()=>{
    const legacy={...session,mode:'terminal' as const};
    const pane=(row:Session)=><QueryClientProvider client={client}><SessionWorkspacePane session={row} userId="u" active
      renderTerminal={(visible,suspended,ready)=><Raw visible={visible} suspended={suspended} ready={ready}/>} /></QueryClientProvider>;
    const view=render(pane(legacy));
    const composer=await screen.findByRole('textbox',{name:'发送给当前 Agent 的消息'});
    typeDraft(composer,'这条草稿继续保留');
    fireEvent.click(screen.getByRole('button',{name:'原始终端',exact:true}));
    expect(screen.queryByRole('button',{name:'重载 agent'})).not.toBeInTheDocument();
    view.rerender(pane({...session,native_session_id:'promoted-native',agent:{...sessionAgent(session),sessionHost:'managed'}}));
    expect(screen.getByRole('button',{name:'对话',exact:true})).toHaveAttribute('aria-pressed','true');
    expect(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toHaveTextContent('这条草稿继续保留');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it.each(['full','notification'] as const)('keeps message and progress statistics scoped to the %s presentation',async presentation=>{
    const statistics={turn_id:'turn',sequence:1,complete:true,requests:1,tool_calls:3,tool_rounds:2,tokens:{total_tokens:500,input_tokens:400,output_tokens:100}};
    page.messages=[page.messages[0],{id:'progress',role:'assistant',phase:'commentary',text:'检查进展',timestamp:'2026-11-17T00:00:01Z',turn_id:'turn',statistics},{...page.messages[1],phase:'final',turn_id:'turn',statistics}];
    render(<QueryClientProvider client={client}><SessionConversation session={session} userId="u" active presentation={presentation} onRaw={()=>{}}/></QueryClientProvider>);
    await screen.findByText('检查已完成。');
    if(presentation==='notification'){
      expect(document.querySelectorAll('.session-chat-message-statistics,.session-chat-message-duration')).toHaveLength(0);
      expect(screen.queryByRole('combobox',{name:'发送模式'})).not.toBeInTheDocument();
      expect(screen.queryByRole('button',{name:'优化当前输入'})).not.toBeInTheDocument();
      expect(screen.getByRole('button',{name:'更多回复选项'})).toHaveAttribute('aria-expanded','false');
      fireEvent.click(screen.getByRole('button',{name:'更多回复选项'}));
      expect(screen.getByRole('combobox',{name:'发送模式'})).toBeInTheDocument();
    }else expect(document.querySelectorAll('.session-chat-message-statistics').length).toBeGreaterThan(0);
  });
  it('retains an unconfirmed reply in the compact notification composer',async()=>{
    vi.mocked(api.agent.sendInput).mockRejectedValueOnce(new Error('连接中断，接收结果待核对'));
    render(<QueryClientProvider client={client}><SessionConversation session={session} userId="u" draftScope="notifications" active presentation="notification" onRaw={()=>{}}/></QueryClientProvider>);
    const input=await screen.findByRole('textbox',{name:'发送给当前 Agent 的消息'});typeDraft(input,'保留这条回复');
    await waitFor(()=>expect(screen.getByRole('button',{name:'发送消息'})).toBeEnabled());
    fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
    await waitFor(()=>expect(screen.getByRole('alert')).toHaveTextContent('连接中断'));
    expect(input).toHaveTextContent('保留这条回复');expect(api.agent.sendInput).toHaveBeenCalledTimes(1);
  });
  it('opens the raw terminal when an error notification explicitly requests it',async()=>{
    render(<QueryClientProvider client={client}><SessionWorkspacePane session={session} userId="u" active focusTarget={{nativeId:'native',requestId:1,view:'terminal'}} renderTerminal={(visible,suspended,ready)=><Raw visible={visible} suspended={suspended} ready={ready}/>} /></QueryClientProvider>);
    await waitFor(()=>expect(screen.getByTestId('raw')).toHaveAttribute('data-visible','true'));
    expect(screen.getByRole('button',{name:'原始终端',exact:true})).toHaveAttribute('aria-pressed','true');
  });
  it('switches to chat and locates the source message when opening a notification from a saved raw view',async()=>{
    localStorage.setItem('agentmanager-session-view:u:chat','terminal');
    render(<QueryClientProvider client={client}><SessionWorkspacePane session={session} userId="u" active focusTarget={{nativeId:'native',messageId:'b'.repeat(32),requestId:2,view:'chat'}} renderTerminal={(visible,suspended,ready)=><Raw visible={visible} suspended={suspended} ready={ready}/>} /></QueryClientProvider>);
    const source=await screen.findByText('检查已完成。');await waitFor(()=>expect(source.closest('[data-chat-message-id]')).toHaveAttribute('data-notification-focus','true'));
    expect(screen.getByRole('button',{name:'对话',exact:true})).toHaveAttribute('aria-pressed','true');expect(api.agent.sendInput).not.toHaveBeenCalled();
  });
  it('mounts a plain terminal even when its default agent descriptor uses a managed host',async()=>{
    const plain={...session,mode:'terminal' as const,cli_type:'claude',codex_session_id:null,native_session_id:null,agent:{...sessionAgent(session),id:'claude',sessionHost:'managed' as const}};
    render(<QueryClientProvider client={client}><SessionWorkspacePane session={plain} userId="u" active renderTerminal={(visible,suspended,ready)=><Raw visible={visible} suspended={suspended} ready={ready}/>} /></QueryClientProvider>);
    expect(await screen.findByTestId('raw')).toHaveAttribute('data-visible','true');
  });
  it('renders a service-backed agent without mounting a terminal or showing terminal controls',async()=>{
    const remote={...session,cli_type:'remote_agent',native_session_id:'opaque/session',agent:{...sessionAgent(session),id:'remote_agent',label:'Remote Agent',sessionHost:'managed' as const}};page.native_id='opaque/session';
    const terminal=vi.fn(()=>null);render(<QueryClientProvider client={client}><SessionWorkspacePane session={remote} userId="u" active renderTerminal={terminal}/></QueryClientProvider>);
    await screen.findByText('检查已完成。');expect(screen.queryByRole('button',{name:'原始终端',exact:true})).not.toBeInTheDocument();expect(terminal).not.toHaveBeenCalled();
  });

  it('sends from managed Codex and mounts its terminal only while requested',async()=>{
    const descriptor=sessionAgent(session);
    const managed={...session,agent:{...descriptor,sessionHost:'managed' as const,terminal:{...descriptor.terminal!,onDemand:true}}};
    render(<QueryClientProvider client={client}><SessionWorkspacePane session={managed} userId="u" active renderTerminal={(visible,suspended,ready)=><Raw visible={visible} suspended={suspended} ready={ready}/>} /></QueryClientProvider>);
    await screen.findByText('检查已完成。');
    expect(screen.queryByTestId('raw')).not.toBeInTheDocument();
    typeDraft(screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'}),'直接提交');
    fireEvent.click(screen.getByRole('button',{name:'发送消息'}));
    await waitFor(()=>expect(api.agent.sendInput).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button',{name:'原始终端',exact:true}));
    expect(await screen.findByTestId('raw')).toHaveAttribute('data-visible','true');
    fireEvent.click(screen.getByRole('button',{name:'对话',exact:true}));
    expect(screen.queryByTestId('raw')).not.toBeInTheDocument();
  });

  it('shows statistics during streaming while keeping completion time until the message finishes',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    const message={id:'streaming-progress',role:'assistant',phase:'commentary',text:'检查进展',turn_id:'work',streaming:true,timestamp:'2026-11-03T00:00:00Z',statistics:{complete:true,requests:1,tool_calls:3,tool_rounds:2,tokens:{total_tokens:500}}};
    const send=(message:unknown)=>act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:true,stage:'answering',turn_id:'work',started_at:'2026-11-03T00:00:00Z',messages:[message]})}));
    send(message);let bubble=document.querySelector('[data-chat-message-id="streaming-progress"]')!;
    expect(bubble.querySelector('time')).toBeNull();expect(bubble.querySelector('.session-chat-message-statistics')).toHaveTextContent('500 (—)｜');
    send({...message,text:'检查结束',streaming:false,timestamp:'2026-11-03T00:00:05Z'});bubble=document.querySelector('[data-chat-message-id="streaming-progress"]')!;
    expect(bubble.querySelector('time')).toHaveAttribute('datetime','2026-11-03T00:00:05Z');expect(bubble.querySelector('.session-chat-message-statistics')).toHaveTextContent('500 (—)｜—｜—｜—｜— · 1 round | 3 calls');
  });
  it('uses newer durable completion to clear a lost RPC busy snapshot while rejecting older completion',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:true,stage:'tools',turn_id:'current',started_at:'2026-11-03T00:01:00Z',activities:[{id:'tool',label:'运行命令 · 活动步骤',status:'running',turn_id:'current',after_message_id:'b'.repeat(32),started_at:'2026-11-03T00:01:00Z',completed_at:null,duration_ms:null}],messages:[]})}));
    const push=(last_activity_at:string,observed_at:string,completed_turn_id='current')=>act(()=>window.dispatchEvent(new CustomEvent('agentmanager:session-runtime',{detail:{sessionId:'chat',runtime:{session_id:'native',state:'idle',last_activity_at,observed_at,completed_turn_id}}})));
    push('2026-11-03T00:00:59Z','2026-11-03T00:01:01Z');expect(screen.getByRole('status',{name:'正在执行的进展 1'})).toHaveTextContent('活动步骤');
    push('2026-11-03T00:01:02Z','2026-11-03T00:01:02Z','other');expect(screen.getByRole('status',{name:'正在执行的进展 1'})).toHaveTextContent('活动步骤');
    push('2026-11-03T00:01:03Z','2026-11-03T00:01:03Z');expect(screen.getByTestId('conversation-activity-line')).toHaveTextContent('Ready for your next message');
  });
  it('updates pending questions from native runtime push without waiting for a conversation refetch',async()=>{
    const question={id:'q',title:'已有问题',options:['A','B']};
    const runtime={source:'codex_rollout' as const,session_id:'native',state:'idle' as const,last_activity_at:null,observed_at:'2026-11-03T00:00:00Z',reason:'native',pending_questions:[{id:'call',timestamp:null,questions:[question]}],ignored_question_ids:[] as string[]};
    page.runtime=runtime;page.messages=[{id:'question',role:'assistant',text:question.title,timestamp:null,async_questions:[question]}];
    mount();await screen.findByRole('radio',{name:/A/});const calls=vi.mocked(api.agent.conversation).mock.calls.length;
    const push=(runtime:unknown)=>act(()=>window.dispatchEvent(new CustomEvent('agentmanager:session-runtime',{detail:{sessionId:'chat',runtime}})));
    push({...runtime,observed_at:'2026-11-03T00:00:01Z',ignored_question_ids:['q'],pending_questions:[]});
    expect(screen.queryByRole('button',{name:'提交回答',exact:true})).not.toBeInTheDocument();expect(document.querySelector('.session-chat-question-summary')).toBeNull();
    push({...runtime,observed_at:'2026-11-03T00:00:02Z',ignored_question_ids:['q'],pending_questions:[{id:'new-call',timestamp:null,questions:[{...question,id:'q2',title:'新问题'}]}]});
    expect(screen.getByRole('region',{name:'codex 向你提问'})).toHaveTextContent('新问题');
    expect(vi.mocked(api.agent.conversation).mock.calls).toHaveLength(calls);
  });
  it('shows a pending question from the sidebar while the loaded conversation is behind', async () => {
    const question = { id: 'earlier-question', title: '故障发生在哪台机器？', options: null };
    const earlier = {
      source: 'codex_stream', session_id: 'native', state: 'idle' as const,
      last_activity_at: null, observed_at: '2026-11-03T00:00:00Z', reason: 'native',
      pending_question_count: 0, pending_questions: [],
    };
    page = { ...page, has_more: true, runtime: earlier };
    const sidebar = { ...earlier, observed_at: '2026-11-03T00:00:01Z', pending_question_count: 1,
      pending_questions: [{ id: 'earlier-call', timestamp: '2026-11-02T00:00:00Z', questions: [question] }] };
    const pane = (agent_runtime: Session['agent_runtime']) => (
      <QueryClientProvider client={client}>
        <SessionWorkspacePane session={{ ...session, agent_runtime }} userId="u" active
          renderTerminal={(visible, suspended, ready) => <Raw visible={visible} suspended={suspended} ready={ready} />} />
      </QueryClientProvider>
    );
    const view = render(pane({ ...sidebar, session_id: 'previous-native' }));
    await screen.findByText('检查已完成。');
    expect(screen.queryByRole('region', { name: 'codex 向你提问' })).toBeNull();
    view.rerender(pane(sidebar));
    expect(screen.getByRole('region', { name: 'codex 向你提问' })).toHaveTextContent(question.title);
    expect(screen.getByText(/1 个问题待回答/)).toBeVisible();

    // The history row has a different message ID from the runtime placeholder.
    const answer=()=>screen.getByRole('textbox',{name:question.title});
    typeDraft(answer(),'测试机');
    const area=view.container.querySelector<HTMLElement>('.session-chat-scroll')!;
    Object.defineProperties(area,{clientHeight:{value:400},scrollHeight:{value:1200}});
    page={...page,has_more:false,messages:[{id:'d'.repeat(32),role:'assistant',phase:'final',
      timestamp:sidebar.pending_questions[0].timestamp,text:question.title,async_questions:[question]}]};
    fireEvent.scroll(area);
    await waitFor(()=>expect(view.container.querySelector('[data-chat-message-id="'+page.messages[0].id+'"]')).toBeTruthy());
    expect(answer()).toHaveTextContent('测试机');

    act(() => window.dispatchEvent(new CustomEvent('agentmanager:session-runtime', { detail: {
      sessionId: 'chat', runtime: { ...earlier, observed_at: '2026-11-03T00:00:02Z', ignored_question_ids: [question.id] },
    } })));
    expect(screen.queryByRole('region', { name: 'codex 向你提问' })).toBeNull();
    expect(screen.getByTestId('conversation-activity-line')).toHaveTextContent('Ready for your next message');
    expect(api.agent.conversation).toHaveBeenCalledTimes(2);
  });
  it('restores an unresolved question after a later ordinary message retires a local unconfirmed answer', async () => {
    const id = JSON.stringify(['request_user_input_async', 'old-call', 0]);
    const question = { id, title: '故障发生在哪台机器？', options: null };
    page.messages = [
      { id: 'a'.repeat(32), role: 'assistant', phase: 'final', text: question.title,
        timestamp: '2026-11-03T00:00:01Z', sequence: 1, async_questions: [question] },
      { id: 'b'.repeat(32), role: 'user', text: '先查另一个报错', timestamp: '2026-11-03T00:00:03Z', sequence: 3 },
      { id: 'c'.repeat(32), role: 'assistant', phase: 'final', text: '另一个报错已检查。',
        timestamp: '2026-11-03T00:00:04Z', sequence: 4 },
    ];
    page.runtime = { source: 'codex_stream', session_id: 'native', state: 'idle',
      last_activity_at: '2026-11-03T00:00:04Z', observed_at: '2026-11-03T00:00:05Z', reason: 'native',
      pending_question_count: 1, pending_questions: [{ id: 'old-call', timestamp: page.messages[0].timestamp, questions: [question] }] };
    const key = waitingInputKey('u', 'chat', 'native')!;
    sessionStorage.setItem(key, JSON.stringify([{
      id: 'pending-answer', client_id: 'unconfirmed-answer', role: 'user', text: '测试机',
      timestamp: '2026-11-03T00:00:02Z', optimistic: { afterSequence: 1, uncertain: true },
      question_replies: [{ question_id: id, question: question.title, answer: '测试机' }],
    }]));

    mount();
    await screen.findByText('另一个报错已检查。');
    expect(JSON.parse(sessionStorage.getItem(key)!)[0].optimistic).toMatchObject({ retired: true, uncertain: true });
    expect(screen.getByRole('region', { name: 'codex 向你提问' })).toHaveTextContent(question.title);
    expect(screen.getByRole('button', { name: '全部忽略' })).toBeVisible();
    expect(api.agent.sendInput).not.toHaveBeenCalled();
  });
  it('reattaches a detached chat without opening raw terminal or losing its draft',async()=>{
    page={...page,session_active:false,session_status:'detached'};
    let finish!:()=>void;vi.mocked(api.sessions.reconnect).mockImplementation(()=>new Promise(resolve=>{finish=()=>{page={...page,session_active:true,session_status:'running'};resolve({ok:true,session});};}));
    mount();const input=await screen.findByRole('textbox',{name:'发送给当前 Agent 的消息'});typeDraft(input,'继续处理');
    await screen.findByRole('button',{name:'正在重新连接…'});expect(api.sessions.reconnect).toHaveBeenCalledExactlyOnceWith('chat');expect(screen.getByRole('button',{name:'发送消息'})).toBeDisabled();expect(screen.getByTestId('raw')).not.toBeVisible();
    await act(async()=>finish());await waitFor(()=>expect(screen.getByRole('button',{name:'发送消息'})).toBeEnabled());expect(input).toHaveTextContent('继续处理');fireEvent.click(screen.getByRole('button',{name:'发送消息'}));await waitFor(()=>expect(api.agent.sendInput).toHaveBeenCalledExactlyOnceWith('chat','继续处理',expect.any(String),undefined,undefined,undefined,'native'));
  });
  it('shows a failed reattachment and retries explicitly instead of looping forever',async()=>{
    page={...page,session_active:false,session_status:'detached'};vi.mocked(api.sessions.reconnect).mockRejectedValueOnce(new Error('现有终端暂不可用'));
    mount();expect(await screen.findByRole('alert')).toHaveTextContent('现有终端暂不可用');expect(api.sessions.reconnect).toHaveBeenCalledTimes(1);
    vi.mocked(api.sessions.reconnect).mockImplementation(async()=>{page={...page,session_active:true,session_status:'running'};return {ok:true,session};});
    fireEvent.click(screen.getByRole('button',{name:'重新连接',exact:true}));await waitFor(()=>expect(screen.queryByText('会话连接已断开')).not.toBeInTheDocument());expect(api.sessions.reconnect).toHaveBeenCalledTimes(2);
  });
  it.each(['failed','completed','cancelled','released','pending','launching'] as const)('never automatically resumes or starts a %s session',async status=>{
    page={...page,session_active:false,session_status:status};mount();await screen.findByText('检查已完成。');expect(api.sessions.reconnect).not.toHaveBeenCalled();expect(api.agent.sendInput).not.toHaveBeenCalled();
  });
  it('refreshes stale startup permissions once the terminal becomes ready without waiting five minutes',async()=>{
    const cached={model:'a',effort:'high',models:[{model:'a',name:'A',efforts:[{value:'high'}],defaultEffort:'high'}],usage:null,limits:[],loaded:true,can_edit:false,pending:null};
    client.setQueryData(['conversation-controls',session.id],cached);
    const get=vi.spyOn(api.agent,'controls').mockResolvedValue({...cached,can_edit:true} as Awaited<ReturnType<typeof api.agent.controls>>);
    try{render(<QueryClientProvider client={client}><SessionWorkspacePane session={session} userId="u" active renderTerminal={(_visible,_suspended,ready)=><button onClick={ready}>测试终端就绪</button>}/></QueryClientProvider>);const select=await screen.findByRole('combobox',{name:'选择模型'});expect(select).toBeDisabled();fireEvent.click(screen.getByText('测试终端就绪'));await waitFor(()=>expect(select).toBeEnabled());expect(get).toHaveBeenCalledTimes(1);}finally{get.mockRestore();}
  });
  it.each(['codex','claude'] as const)('retains %s content while hiding quote actions and message details in the background', async agent => {
    const row={...session,cli_type:agent,agent:sessionAgent({cli_type:agent}),native_session_id:'native'};
    const pane=(active:boolean)=><QueryClientProvider client={client}>
      <SessionWorkspacePane session={row} userId="u" active={active} renderTerminal={()=>null}/>
    </QueryClientProvider>;
    const view=render(pane(true));
    const answer=await screen.findByText('检查已完成。');
    const quotes=()=>screen.queryAllByRole('button',{name:'引用这条消息'});
    expect(quotes()).toHaveLength(2);
    const openMessage = screen.getByRole('button',{name:'查看消息全文'});
    const card = openMessage.closest('.conversation-user-card')!;
    expect(card.firstElementChild).toHaveClass('session-chat-user-text');
    fireEvent.click(openMessage);
    view.rerender(pane(false));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(quotes()).toHaveLength(0);
    view.rerender(pane(true));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByText('检查已完成。')).toBe(answer);
    expect(quotes()).toHaveLength(2);
  });
  it('opens the complete ordinary message while keeping the attachment independently accessible',async()=>{
    page.messages=[{id:'image-user',role:'user',text:'查看结果\n第二行',timestamp:null,attachments:[{kind:'image',name:'image.png',path:'/project/image.png',offset:0}]}];
    const pane=(active:boolean)=><QueryClientProvider client={client}><SessionWorkspacePane session={session} userId="u" active={active} renderTerminal={()=>null}/></QueryClientProvider>;
    const view=render(pane(true));
    const image=await screen.findByRole('button',{name:'打开附件 image.png'});
    const open=screen.getByRole('button',{name:'查看消息全文'});
    expect(open).not.toContainElement(image);
    fireEvent.click(open);
    const dialog=screen.getByRole('dialog',{name:'消息详情'});
    expect(dialog.textContent).toContain('查看结果\n第二行');
    expect(within(dialog).getByRole('img',{name:'image.png'})).toBeVisible();
    expect(within(dialog).getByRole('button',{name:'打开附件 image.png'})).toBeVisible();
    view.rerender(pane(false));
    expect(dialog).not.toBeInTheDocument();
    view.rerender(pane(true));
    expect(screen.queryByRole('dialog',{name:'消息详情'})).toBeNull();
    expect(screen.getByRole('button',{name:'打开附件 image.png'})).toBe(image);
  });
  it('does not preserve native trailing newlines before inline image text',async()=>{
    page.messages=[{id:'image-user',role:'user',text:'这段正文\n\n',timestamp:null,attachments:[{kind:'image',name:'image.png',path:'/project/image.png'}]}];mount();const image=await screen.findByRole('button',{name:'打开附件 image.png'});const parent=image.closest('.session-chat-user-text')!;expect(image.previousSibling?.textContent).toBe('这段正文');expect(parent).toHaveTextContent('这段正文图片 1');expect(parent.querySelector('img')).toBeNull();
  });
  it.each([0,2,4])('restores an attachment at its recorded text offset %s',async offset=>{
    page.messages=[{id:'image-user',role:'user',text:'前文后文',timestamp:null,attachments:[{kind:'image',name:'image.png',path:'/project/image.png',offset}]}];mount();const image=await screen.findByRole('button',{name:'打开附件 image.png'});expect(image.previousSibling?.textContent||'').toBe('前文后文'.slice(0,offset));expect(image.closest('.session-chat-user-text')?.textContent).toBe('前文后文'.slice(0,offset)+'图片 1'+'前文后文'.slice(offset));
  });
  it('folds injected project instructions with a clear automatic category',async()=>{
    page.startup_context=[{id:'rules',role:'user',text:'# AGENTS.md instructions for /project\n\n<INSTRUCTIONS>\n'+('项目规则\n'.repeat(50))+'</INSTRUCTIONS>',timestamp:'2026-10-31T03:00:00Z'}];
    mount();
    const context=await screen.findByText('会话上下文');
    expect(context.closest('details')).not.toHaveAttribute('open');
    fireEvent.click(context);
    expect(context.closest('details')).toHaveAttribute('open');
    fireEvent.click(await screen.findByRole('button',{name:/^AGENTS\.md/}));
    expect(screen.getByRole('dialog',{name:'系统提示词 · AGENTS.md'})).toHaveTextContent('项目规则');
  });
  it('counts the most recent recorded role once across the Agents tag rename and preserves both originals',async()=>{
    const legacy='<octoally_channel_role>\n旧版角色\n</octoally_channel_role>';
    const role='<agents_channel_role>\n平台直接查办\n</agents_channel_role>';
    page.startup_context=[legacy,role].map((text,i)=>({id:'role-'+i,role:'user' as const,text,timestamp:null}));
    mount();
    fireEvent.click(await screen.findByText('会话上下文'));
    const button=await screen.findByRole('button',{name:/^superAgent 提示词/});
    expect(button).toHaveTextContent(Math.ceil(role.length/3)+' tokens');
    fireEvent.click(button);
    const dialog=screen.getByRole('dialog',{name:'系统提示词 · superAgent 提示词'});
    expect(dialog).toHaveTextContent('平台直接查办');
    expect(dialog).not.toHaveTextContent('旧版角色');
    fireEvent.click(within(dialog).getByRole('button',{name:'关闭系统提示词 · superAgent 提示词'}));
    fireEvent.click(screen.getByRole('button',{name:'启动原文'}));
    expect(screen.getByRole('dialog',{name:'启动原文'}).querySelector('pre')?.textContent).toBe(legacy+'\n\n'+role);
  });
  it('counts unwrapped native prompts and retains the exact original for each source', async()=>{
    const native = '本机指令🌱';
    const skills = '<system-reminder>初始技能</system-reminder>';
    page.startup_context = [
      {id:'base',role:'user',timestamp:null,startup_kind:'system',text:native},
      {id:'list',role:'user',timestamp:null,startup_kind:'skills',text:skills},
      {id:'project',role:'user',timestamp:null,startup_kind:'project_rules',text:'项目说明'},
    ];
    mount();
    fireEvent.click(await screen.findByText('会话上下文'));
    const button = screen.getByRole('button',{name:/^agent 自带/});
    expect(button).toHaveTextContent(`${2+Math.ceil(skills.length/3)} tokens`);
    expect(screen.getByRole('button',{name:/^其他/})).toHaveTextContent('2 tokens');
    fireEvent.click(button);
    const dialog = screen.getByRole('dialog',{name:'系统提示词 · agent 自带'});
    expect(dialog).toHaveTextContent('基础指令');
    expect(dialog).toHaveTextContent('初始技能');
    fireEvent.click(within(dialog).getByRole('button',{name:'本组原文'}));
    expect(dialog.querySelector('pre')?.textContent).toBe(native+'\n\n'+skills);
  });
  it.each(['codex','claude'] as const)('shows only the initial environment and instructions for %s after runtime updates',async cli_type=>{
    const snapshot = (id: string, cwd: string, sequence: number) => ({
      id, role:'user' as const, text:`<environment_context><cwd>${cwd}</cwd></environment_context>`, timestamp:null, sequence,
    });
    const environment = snapshot('startup','/previous/workspace',1);
    const platform = '<octoally_tab_identity>\n启动规则\n</octoally_tab_identity>';
    const skills = '<skills_instructions>内置技能</skills_instructions>';
    const rules = '# AGENTS.md instructions for /project\n<INSTRUCTIONS>项目要求</INSTRUCTIONS>';
    page.startup_context = [environment,{id:'instructions',role:'user',timestamp:null,text:[platform,skills,rules].join('\n\n')}];
    const update = '<octoally_knowledge_update>\n动态知识\n</octoally_knowledge_update>';
    page.managed_knowledge_context = {id:'live',role:'user',timestamp:null,text:'<octoally_platform_skills>\n最新目录\n</octoally_platform_skills>'};
    page.messages[0].injected_context = update;
    page.messages.push({id:'update',role:'user',timestamp:null,text:update});
    page.messages.unshift(snapshot('replayed','/previous/workspace',2), snapshot('current','/current/workspace',3));
    render(<QueryClientProvider client={client}><SessionConversation session={{...session,cli_type,native_session_id:'native'}}
      userId="u" active onRaw={()=>{}}/></QueryClientProvider>);
    await screen.findByText('检查已完成。');
    fireEvent.click(screen.getByText(/^会话上下文/));
    const list = within(screen.getByRole('list',{name:'已注入的上下文'}));
    const buttons = list.getAllByRole('button');
    expect(buttons).toHaveLength(3);
    const estimates = [Math.ceil(platform.length/3),Math.ceil(environment.text.length/3)+Math.ceil(skills.length/3),Math.ceil(rules.length/3)];
    const total = estimates.reduce((sum,count)=>sum+count,0);
    for (const [index,label] of ['平台','agent 自带','AGENTS.md'].entries()) {
      expect(buttons[index]).toHaveTextContent(label);
      expect(buttons[index]).toHaveTextContent(estimates[index]+' tokens');
      expect(buttons[index]).toHaveTextContent((estimates[index]*100/total).toFixed(1)+'%');
    }
    fireEvent.click(buttons[1]);
    const details = screen.getByRole('dialog',{name:'系统提示词 · agent 自带'});
    expect(within(details).getByText('/previous/workspace',{exact:true})).toBeVisible();
    expect(details).toHaveTextContent('内置技能');
    expect(details).not.toHaveTextContent(/current\/workspace|启动规则|项目要求/);
    fireEvent.click(within(details).getByRole('button',{name:'关闭系统提示词 · agent 自带'}));
    fireEvent.click(buttons[0]);
    const info = screen.getByRole('dialog',{name:'系统提示词 · 平台'});
    expect(info).toHaveTextContent('启动规则');
    expect(info).not.toHaveTextContent(/最新目录|动态知识/);
    fireEvent.click(within(info).getByRole('button',{name:'本组原文'}));
    expect(info.querySelector('pre')?.textContent).toEqual(platform);
    expect(info).not.toHaveTextContent(/最新目录|动态知识|current\/workspace/);
    fireEvent.click(within(info).getByRole('button',{name:'关闭系统提示词 · 平台'}));
    const context=screen.getByText('会话上下文').closest('details')!;
    expect(context.open).toBe(true);
    fireEvent.click(screen.getByText('首轮系统提示词'));
    expect(context.open).toBe(true);
    fireEvent.click(screen.getByText('检查已完成。'));
    expect(context.open).toBe(false);
  });
  it('shows verified scheduled inputs as folded cards without folding ordinary messages',async()=>{
    page.messages=[{id:'ordinary',role:'user',text:'普通消息',timestamp:null},{id:'scheduled',role:'user',text:'定时提示正文\n第二行',timestamp:'2026-10-31T03:00:00Z',input_source:{kind:'scheduled',label:'每日检查'}}];
    mount();const label=await screen.findByText('每日检查');const trigger=label.closest('button')!;
    expect(trigger).toHaveTextContent('定时任务');expect(screen.getByText('普通消息').closest('button')).toBeNull();expect(screen.queryByRole('dialog')).toBeNull();
    trigger.focus();fireEvent.click(trigger);const dialog=screen.getByRole('dialog',{name:'定时任务 · 每日检查'});expect(dialog).toHaveTextContent('定时提示正文');expect(within(dialog).getByRole('status',{name:'已发送'})).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('dialog'),{key:'Escape'});expect(screen.queryByRole('dialog')).toBeNull();expect(trigger).toHaveFocus();
  });
  it('updates a live input to a sourced card on durable reconciliation without duplication',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    const message={id:'live-input',role:'user',text:'巡检正文',timestamp:null,client_id:'schedule'};
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:true,stage:'waiting',turn_id:'work',messages:[message]})}));
    expect(screen.getByText('巡检正文').closest('details')).toBeNull();
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'input_reconciliation',native_id:'native',messages:[{...message,sequence:100,input_source:{kind:'scheduled',label:'定时巡检'}}]})}));
    expect(screen.queryByText('巡检正文')).toBeNull();const trigger=screen.getByRole('button',{name:/定时巡检/});fireEvent.click(trigger);expect(screen.getByRole('dialog',{name:'定时任务 · 定时巡检'})).toHaveTextContent('巡检正文');
  });
  it('closes the scheduled detail when its session becomes inactive',async()=>{
    page.messages=[{id:'scheduled',role:'user',text:'定时正文',timestamp:null,input_source:{kind:'scheduled',label:'切换检查'}}];
    const pane=(active:boolean)=><QueryClientProvider client={client}><SessionWorkspacePane session={session} userId="u" active={active} renderTerminal={(visible,suspended,ready)=><Raw visible={visible} suspended={suspended} ready={ready}/>} /></QueryClientProvider>;
    const view=render(pane(true));fireEvent.click(await screen.findByRole('button',{name:/切换检查/}));expect(screen.getByRole('dialog',{name:'定时任务 · 切换检查'})).toBeVisible();
    view.rerender(pane(false));expect(screen.queryByRole('dialog')).toBeNull();view.rerender(pane(true));expect(screen.queryByRole('dialog')).toBeNull();
  });
  it.each(['codex','claude'] as const)('keeps %s question state when the dialog is deferred or the agent is inactive', async agent => {
    const row={...session,cli_type:agent,agent:sessionAgent({cli_type:agent})};
    page.messages=[{id:'pending',role:'assistant',text:'选一个',timestamp:null,async_questions:[{id:'q',title:'选一个',options:['第一项','第二项']}]}];
    const pane=(active:boolean)=><QueryClientProvider client={client}><SessionWorkspacePane session={row} userId="u" active={active} renderTerminal={()=>null}/></QueryClientProvider>;
    const view=render(pane(true));
    await screen.findByRole('dialog',{name:/向你提问/});
    const option=screen.getByRole('radio',{name:/第二项/});
    fireEvent.click(option);
    view.rerender(pane(false));
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(pane(true));
    expect(await screen.findByRole('dialog',{name:/向你提问/})).toBeVisible();
    fireEvent.keyDown(screen.getByRole('radio',{name:/第二项/}),{key:'Escape'});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
    fireEvent.click(screen.getByRole('button',{name:/^待回答/}));
    expect(screen.getByRole('radio',{name:/第二项/})).toBeChecked();
    fireEvent.click(screen.getByRole('button',{name:/关闭.*向你提问/}));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(api.agent.sendInput).not.toHaveBeenCalled();
  });
  it('renders real async question messages as choice cards and replies without clearing the composer draft',async()=>{
    page.messages=[page.messages[0],{id:'question-message',role:'assistant',phase:'final',text:'免费旅行，你最想去哪里？',timestamp:null,async_questions:[{id:'native-question',title:'免费旅行，你最想去哪里？',options:['太空','深海','森林']}]},{id:'after-question',role:'assistant',text:'问题已发出。',timestamp:null}];
    mount();await screen.findByRole('radio',{name:/太空/});fireEvent.click(screen.getByRole('button',{name:'稍后回答'}));const draft=screen.getByRole('textbox',{name:'发送给当前 Agent 的消息'});typeDraft(draft,'这份草稿先留着');
    fireEvent.click(screen.getByRole('button',{name:/^待回答/}));fireEvent.click(screen.getByRole('radio',{name:/太空/}));await act(async()=>fireEvent.click(screen.getByRole('button',{name:'提交回答',exact:true})));
    expect(api.agent.sendInput).toHaveBeenCalledExactlyOnceWith('chat',expect.stringContaining('<send_user_message_question_reply>'),expect.any(String),undefined,undefined,undefined,'native');expect(draft).toHaveTextContent('这份草稿先留着');expect(screen.queryByRole('button',{name:'提交回答',exact:true})).not.toBeInTheDocument();expect(screen.getByText('已提交 · 等待接收')).toBeVisible();
  });
  it('keeps an async answer editable after failure and unrelated followups on restore',async()=>{
    const question={id:'question',role:'assistant' as const,text:'哪个？',timestamp:null,async_questions:[{id:'native-id',title:'哪个？',options:['A','B']}]};page.messages=[page.messages[0],question];vi.mocked(api.agent.sendInput).mockRejectedValueOnce(new ApiError('回答被拒绝',400,'rejected'));
    const view=mount();fireEvent.click(await screen.findByRole('radio',{name:/A/}));await act(async()=>fireEvent.click(screen.getByRole('button',{name:'提交回答',exact:true})));expect(await screen.findByRole('alert')).toHaveTextContent('回答被拒绝');expect(screen.getByRole('button',{name:'提交回答',exact:true})).toBeEnabled();view.unmount();
    page.messages=[...page.messages,{id:'next-user',role:'user',text:'下一个问题',timestamp:null}];mount();expect(await screen.findByRole('button',{name:'提交回答',exact:true})).toBeEnabled();expect(screen.queryByText('已继续对话')).not.toBeInTheDocument();
  });
  it.each(['codex','claude'] as const)('opens %s answers in a dialog without duplicating or resending the reply',async agent=>{
    const row={...session,cli_type:agent,agent:sessionAgent({cli_type:agent})};
    const question='安装目录是否需要递归列出全部文件？',answer='只说明一级目录，保留完整解释。';
    page.messages=[{id:'question',role:'assistant',text:question,timestamp:null,phase:'final',async_questions:[{id:'q',title:question,options:['只处理一级','递归全部']}]},{id:'reply',role:'user',text:`回复你的提问：\n1. ${question}\n我的回答：${answer}`,timestamp:null,question_replies:[{question_id:'q',question,answer}]}];
    render(<QueryClientProvider client={client}><SessionWorkspacePane session={row} userId="u" active renderTerminal={()=>null}/></QueryClientProvider>);
    await screen.findByText('已回答');
    expect(document.querySelector('[data-chat-message-id="reply"]')).toBeNull();
    const summary=document.querySelector('.session-chat-question-summary')!;
    expect(summary).toHaveTextContent(question);
    const trigger=screen.getByRole('button',{name:/已回答/});
    expect(trigger).toHaveAttribute('aria-haspopup','dialog');
    fireEvent.click(trigger);
    const dialog=screen.getByRole('dialog',{name:'问答详情'});
    expect(dialog.querySelector('dt')).toHaveTextContent(question);
    expect(dialog).toHaveTextContent(answer);
    expect(summary).not.toHaveTextContent(answer);
    fireEvent.click(within(dialog).getByRole('button',{name:'关闭问答详情'}));
    expect(dialog).not.toBeInTheDocument();
    expect(api.agent.sendInput).not.toHaveBeenCalled();
  });
  it('keeps the answer visible when its question card is not in the loaded history',async()=>{
    page.messages=[{id:'reply-only',role:'user',text:'Answer text',timestamp:null,question_replies:[{question_id:'missing',question:'Question',answer:'Answer text'}]}];
    mount();expect(await screen.findByText('Answer text')).toBeVisible();expect(document.querySelector('[data-chat-message-id="reply-only"]')).not.toBeNull();
  });
  it('shows one server retry status for the latest failure in the plan',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    const failure={id:'capacity-error',role:'assistant',phase:'error',text:'Selected model is at capacity.',turn_id:'failed',timestamp:null,error:{will_retry:false}};
    const retry={session_id:'chat',native_id:'native',root_turn_id:'failed',failed_turn_ids:['failed'],attempt:0,max_attempts:3,status:'waiting',next_retry_at:new Date(Date.now()+10000).toISOString()};
    act(()=>{sockets[0].onmessage?.({data:JSON.stringify({type:'retry',retry})});sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:false,stage:'idle',turn_id:'failed',messages:[failure]})});});
    expect(await screen.findByRole('alert')).toHaveTextContent('自动重试（1/3）');expect(screen.getByRole('button',{name:'停止自动重试'})).toBeVisible();
    const nextFailure={...failure,id:'retry-failure',turn_id:'retry',text:'Still at capacity.'};
    act(()=>{
      sockets[0].onmessage?.({data:JSON.stringify({type:'retry',retry:{...retry,attempt:3,failed_turn_ids:['failed','retry'],status:'exhausted',next_retry_at:null}})});
      sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:false,stage:'idle',turn_id:'retry',messages:[failure,nextFailure]})});
    });
    const statuses=screen.getAllByRole('alert').flatMap(card=>within(card).queryAllByRole('status'));
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toHaveTextContent('自动重试已达上限');
    expect(statuses[0].closest('article')).toHaveTextContent(nextFailure.text);
    expect(screen.queryByRole('button',{name:'停止自动重试'})).not.toBeInTheDocument();
  });
  it('shows native errors with time, stops stale busy/caret indicators and retains the error after switching views',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    const failure={id:'error-one',role:'assistant' as const,phase:'error' as const,text:'Selected model is at capacity. Please try a different model.',turn_id:'failed',timestamp:'2026-10-30T07:00:00Z',error:{code:'server_overloaded',will_retry:false}};
    page.messages=[...page.messages,failure];
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:true,stage:'tools',turn_id:'failed',messages:[failure]})}));
    const alert=await screen.findByRole('alert');expect(alert).toHaveTextContent(failure.text);expect(alert).toHaveTextContent('当前模型繁忙');expect(alert.querySelector('time')).toHaveAttribute('datetime',failure.timestamp);
    expect(screen.getByText('Turn failed; resolve the error and retry')).toBeVisible();expect(document.querySelectorAll('.session-chat-caret')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button',{name:'查看原始终端',exact:true}));expect(screen.getByTestId('raw')).toBeVisible();
    fireEvent.click(screen.getByRole('button',{name:'对话',exact:true}));expect(await screen.findAllByRole('alert')).toHaveLength(1);
  });
  it.each(['codex','claude'] as const)('shows a single error line and keeps the complete original text available for %s',async(agent)=>{
    const heading='Request failed';
    const text=`${heading}\n${heading}\nUpstream returned 503`;
    page.messages=[page.messages[0],{id:'native-error',role:'assistant',phase:'error',text,turn_id:'failed',timestamp:null,error:{will_retry:false}}];
    const current={...session,cli_type:agent,native_session_id:'native',agent:{...sessionAgent(session),id:agent}};
    render(<QueryClientProvider client={client}><SessionConversation session={current} userId="u" active onRaw={()=>{}}/></QueryClientProvider>);
    const card=await screen.findByRole('alert');
    const details = card.querySelector('details.conversation-card')!;
    const summary = details.querySelector('summary')!;
    expect(details).not.toHaveAttribute('open');
    expect(summary).toHaveTextContent(heading);
    expect(within(summary).getByText(heading, {exact:true})).toHaveAttribute('title', text);
    expect(within(card).getByText(/Upstream returned 503/)).not.toBeVisible();
    fireEvent.click(summary);
    expect(within(card).getByText(/Upstream returned 503/)).toBeVisible();
  });
  it('explains provider balance exhaustion and points to switching providers',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    const failure={id:'balance-error',role:'assistant' as const,phase:'error' as const,text:'API Error: 402 {"error":{"message":"insufficient balance","type":"insufficient_balance"}}',turn_id:'balance',timestamp:null,error:{code:'insufficient_balance',will_retry:false}};
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:false,stage:'idle',turn_id:'balance',messages:[failure]})}));
    expect(await screen.findByRole('alert')).toHaveTextContent('当前 Provider 余额不足');
    expect(screen.getByRole('alert')).toHaveTextContent('切换到其他 Provider');
  });
  it('shows an actionable error card when the Claude provider has no accounts',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    const failure={id:'provider-error',role:'assistant' as const,phase:'error' as const,text:'API Error: 503 {"error":{"message":"No available accounts: no available accounts","type":"api_error"},"type":"error"}',turn_id:'provider',timestamp:null,error:{code:'provider_unavailable',will_retry:false}};
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:false,stage:'idle',turn_id:'provider',messages:[failure]})}));
    const card=await screen.findByRole('alert');
    expect(card).toHaveTextContent('当前 Provider 暂时不可用');
    expect(card).not.toHaveTextContent('final');
  });
  it('explains an unavailable selected model without suggesting a provider retry loop',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    const failure={id:'model-error',role:'assistant' as const,phase:'error' as const,text:"There's an issue with the selected model (grok-4.5). It may not exist or you may not have access to it.",turn_id:'model',timestamp:null,error:{code:'model_unavailable',will_retry:false}};
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:false,stage:'idle',turn_id:'model',messages:[failure]})}));
    expect(await screen.findByRole('alert')).toHaveTextContent('当前模型不存在或该 Provider 无访问权限');
  });
  it('distinguishes automatic retry from a final error and ends the retry notice after progress resumes',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    const failure={id:'retry-error',role:'assistant',phase:'error',text:'Network connection interrupted',turn_id:'retry',timestamp:null,error:{code:'response_stream_disconnected',will_retry:true}};
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:true,stage:'waiting',turn_id:'retry',messages:[failure]})}));
    expect(screen.getByRole('alert')).toHaveTextContent('正在自动重试');expect(screen.queryByText('Turn failed; resolve the error and retry')).not.toBeInTheDocument();
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:true,stage:'answering',turn_id:'retry',messages:[failure,{id:'recovered',role:'assistant',phase:'commentary',text:'连接已恢复，继续检查',turn_id:'retry',timestamp:null,streaming:true}]})}));
    expect(screen.getByRole('alert')).toHaveTextContent('重试已结束');expect(screen.getByText('连接已恢复，继续检查')).toBeVisible();
    expect(screen.getByRole('group',{name:'实时进展计时'})).toBeVisible();
    expect(screen.queryByText('Receiving response…')).not.toBeInTheDocument();
  });
  it('updates one compact retry notice and reconstructs it from history',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    const view=mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    const failure=(n:number)=>({id:`reconnect-${n}`,role:'assistant' as const,phase:'error' as const,text:`Reconnecting... ${n}/5`,turn_id:'turn-1',timestamp:null,error:{code:'response_stream_disconnected',will_retry:true}});
    const send=(messages:unknown[])=>act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',busy:true,stage:'waiting',turn_id:'turn-1',messages})}));
    send([failure(2)]);
    const card = screen.getByRole('alert');
    const details = card.querySelector('details.conversation-card');
    expect(details).toBeInTheDocument();
    expect(details).not.toHaveAttribute('open');
    expect(details?.querySelector('summary')).toHaveTextContent('重连 2/5');
    expect(within(card).getByRole('button', {name:'复制错误信息'})).toBeVisible();
    send([failure(2),failure(3),failure(4)]);expect(screen.getAllByRole('alert')).toHaveLength(1);expect(screen.getByRole('alert')).toBe(card);expect(card).toHaveTextContent('重连 4/5');expect(card).not.toHaveTextContent('重连 2/5');
    page.messages=[...page.messages,failure(2),failure(3),failure(4)];view.unmount();mount();await screen.findByText('检查已完成。');expect(screen.getAllByRole('alert')).toHaveLength(1);expect(screen.getByRole('alert')).toHaveTextContent('重连 4/5');
  });
  it('shows only dialogue by default and switches the same terminal without remounting it',async()=>{
    mount();expect(await screen.findByText('检查已完成。')).toBeVisible();expect(screen.getByText('raw tool result')).not.toBeVisible();
    const raw=screen.getByTestId('raw');expect(raw).toHaveAttribute('data-suspended','true');
    fireEvent.click(screen.getByRole('button',{name:'原始终端',exact:true}));
    expect(raw).toBeVisible();expect(raw).toHaveAttribute('data-suspended','false');expect(screen.queryByRole('button',{name:'优化当前输入'})).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',{name:'对话',exact:true}));expect(screen.getByTestId('raw')).toBe(raw);
    expect(screen.getByText('检查已完成。')).toBeVisible();
  });
  it('sends directly to the current session once and keeps composer drafts through switching',async()=>{
    mount();const input=await screen.findByRole('textbox',{name:'发送给当前 Agent 的消息'});
    await screen.findByText('检查已完成。');
    typeDraft(input,'继续修复');fireEvent.click(screen.getByRole('button',{name:'原始终端',exact:true}));fireEvent.click(screen.getByRole('button',{name:'对话',exact:true}));
    expect(input).toHaveTextContent('继续修复');fireEvent.click(screen.getByRole('button',{name:'发送消息',exact:true}));
    await waitFor(()=>expect(api.agent.sendInput).toHaveBeenCalledWith('chat','继续修复',expect.any(String),undefined,undefined,undefined,'native'));
    expect(api.agent.sendInput).toHaveBeenCalledTimes(1);await waitFor(()=>expect(input).toHaveTextContent(''));
  });
  it('reserves send order after preflight and reconciles an echo and streamed answer before the HTTP response',async()=>{
    let acknowledge!:(result:{status:string})=>void;
    vi.mocked(api.agent.sendInput).mockImplementation(()=>new Promise(resolve=>{acknowledge=resolve;}));
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class {onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    // Browser and native clocks can differ by much more than five seconds.
    page.messages[0].timestamp='2099-01-01T00:00:00Z';page.messages[1].timestamp='2099-01-02T00:00:00Z';
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    const input=screen.getByRole('textbox');typeDraft(input,'继续修复');
    fireEvent.click(screen.getByRole('button',{name:'发送消息',exact:true}));
    await waitFor(()=>expect(api.agent.sendInput).toHaveBeenCalledTimes(1));
    const order=()=>Array.from(document.querySelectorAll('.session-chat-message .session-chat-body')).map(node=>{const copy=node.cloneNode(true) as HTMLElement;copy.querySelectorAll('.session-chat-message-meta').forEach(meta=>meta.remove());return (copy.querySelector('.session-chat-user-text')||copy).textContent;});
    expect(order()).toEqual(['检查代码','检查已完成。','继续修复']);
    const clientId=vi.mocked(api.agent.sendInput).mock.calls[0][2];
    const echo={id:'d'.repeat(32),role:'user' as const,text:'继续修复',timestamp:'2020-01-01T00:00:00Z',client_id:clientId};
    const answer={id:'e'.repeat(32),role:'assistant' as const,text:'本轮答复',timestamp:'2019-01-01T00:00:00Z',streaming:true};
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',messages:[echo,answer],busy:true})}));
    expect(order()).toEqual(['检查代码','检查已完成。','继续修复','本轮答复']);
    await act(async()=>{acknowledge({status:'submitted'});});
    expect(order()).toEqual(['检查代码','检查已完成。','继续修复','本轮答复']);
    page={...page,messages:[...page.messages,{...echo,sequence:200},{...answer,sequence:300,streaming:false}]};
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',messages:[echo,{...answer,streaming:false}],busy:false})}));
    await waitFor(()=>expect(document.querySelector(`[data-chat-message-id="${answer.id}"]`)).toHaveAttribute('data-streaming','false'));
    fireEvent.click(screen.getByRole('button',{name:'原始终端',exact:true}));fireEvent.click(screen.getByRole('button',{name:'对话',exact:true}));
    await waitFor(()=>expect(api.agent.conversation).toHaveBeenCalled());
    expect(order()).toEqual(['检查代码','检查已完成。','继续修复','本轮答复']);
  });
  it('exposes recovery retry in chat after failure and disables it while resuming',async()=>{
    const resume=vi.fn(),ended={...session,status:'completed' as const};
    const pane=(resuming:boolean)=><QueryClientProvider client={client}><SessionWorkspacePane session={ended} userId="u" active resumeFailed resuming={resuming} onResume={resume} renderTerminal={(visible,suspended,ready)=><Raw visible={visible} suspended={suspended} ready={ready}/>} /></QueryClientProvider>;
    const view=render(pane(false));
    fireEvent.click(await screen.findByRole('button',{name:'重试恢复会话',exact:true}));expect(resume).toHaveBeenCalledTimes(1);
    view.rerender(pane(true));expect(screen.getByRole('button',{name:'正在恢复…',exact:true})).toBeDisabled();
  });
  it('pastes an image, uploads a file and sends both to the same conversation without losing them on a view switch',async()=>{
    mount();await screen.findByText('检查已完成。');const input=screen.getByRole('textbox');
    fireEvent.paste(input,{clipboardData:{files:[new File(['image'],'截图.png',{type:'image/png'})]}});
    await waitFor(()=>expect(api.sessions.pasteImage).toHaveBeenCalledTimes(1));await waitFor(()=>expect(screen.queryByText('正在上传…')).not.toBeInTheDocument());
    fireEvent.paste(input,{clipboardData:{files:[new File(['report'],'报告.txt',{type:'text/plain'})]}});
    await waitFor(()=>expect(api.sessions.pasteFile).toHaveBeenCalledTimes(1));await waitFor(()=>expect(screen.queryByText('正在上传…')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button',{name:'原始终端',exact:true}));fireEvent.click(screen.getByRole('button',{name:'对话',exact:true}));
    expect(screen.getByRole('button',{name:'预览待发送图片 截图.png'})).toHaveTextContent('图片 1');expect(screen.getByRole('button',{name:'预览待发送文件 报告.txt'})).toHaveTextContent('报告.txt');
    fireEvent.click(screen.getByRole('button',{name:'发送消息',exact:true}));
    await waitFor(()=>expect(api.agent.sendInput).toHaveBeenCalledWith('chat','',expect.any(String),[{kind:'image',name:'截图.png',path:'/project/.agentmanager/pastes/image.png',offset:0},{kind:'file',name:'报告.txt',path:'/project/.agentmanager/pastes/note.txt',offset:0}],undefined,undefined,'native'));
    await waitFor(()=>expect(screen.queryByLabelText('待发送附件')).not.toBeInTheDocument());expect(screen.getByRole('button',{name:'打开附件 截图.png'})).toBeVisible();expect(document.body.textContent).not.toContain('agentmanager_attachments');
  });
  it('keeps failed uploads and unsent drafts visible and never sends before upload completion',async()=>{
    vi.mocked(api.sessions.pasteFile).mockRejectedValue(new Error('上传失败'));
    mount();await screen.findByText('检查已完成。');typeDraft(screen.getByRole('textbox'),'保留文字');
    fireEvent.paste(screen.getByRole('textbox'),{clipboardData:{files:[new File(['report'],'报告.txt',{type:'text/plain'})]}});
    expect(await screen.findByRole('alert')).toHaveTextContent('上传失败');expect(screen.getByRole('button',{name:'发送消息',exact:true})).toBeDisabled();expect(screen.getByRole('textbox')).toHaveTextContent('保留文字');expect(api.agent.sendInput).not.toHaveBeenCalled();
    fireEvent.keyDown(screen.getByRole('button',{name:'预览待发送文件 报告.txt'}),{key:'Backspace'});expect(screen.queryByLabelText('待发送附件')).not.toBeInTheDocument();expect(screen.getByRole('button',{name:'发送消息',exact:true})).toBeEnabled();
  });
  it('keeps interactive confirmation visible and routes it to the original terminal',async()=>{
    page={...page,interaction:{processState:'waiting_for_input',promptType:'choice',isPermission:true,choices:['Allow','Deny']}};
    mount();expect(await screen.findByText('Agent 需要授权')).toBeVisible();
    expect(screen.getByRole('button',{name:'发送消息',exact:true})).toBeDisabled();
    fireEvent.click(screen.getByRole('button',{name:'切到原始终端处理'}));expect(screen.getByTestId('raw')).toBeVisible();
  });
  it.each(['idle','running','failed'] as const)('does not turn Outlook instructions into a choice prompt when native Codex is %s',async state=>{
    page={...page,runtime:{source:'codex_rollout',session_id:'native',state,last_activity_at:null,observed_at:new Date().toISOString(),reason:'native execution'},interaction:{processState:'waiting_for_input',promptType:'choice',isPermission:false,choices:['打开齿轮 → 邮件 → 规则','点击 ▶ 立即运行规则']}};
    mount();await screen.findByText('检查已完成。');expect(screen.queryByText('Agent 需要你确认或选择')).not.toBeInTheDocument();
    expect(screen.queryByRole('button',{name:'切到原始终端处理'})).not.toBeInTheDocument();expect(screen.getByRole('textbox')).toBeEnabled();
  });
  it('still shows genuine native requests for user input',async()=>{
    page={...page,runtime:{source:'codex_rollout',session_id:'native',state:'waiting_for_input',last_activity_at:null,observed_at:new Date().toISOString(),reason:'native request'},interaction:{processState:'waiting_for_input',promptType:'choice',isPermission:false,choices:['继续','取消']}};
    mount();expect(await screen.findByText('Agent 需要你确认或选择')).toBeVisible();expect(screen.getByRole('textbox')).toHaveAttribute('aria-disabled','true');
  });
  it('does not retry ambiguous sends or discard text on failure',async()=>{
    vi.mocked(api.agent.sendInput).mockRejectedValue(new Error('发送未能确认'));
    mount();await screen.findByText('检查已完成。');const input=screen.getByRole('textbox');typeDraft(input,'保留草稿');
    await act(async()=>{fireEvent.click(screen.getByRole('button',{name:'发送消息',exact:true}));});
    expect(await screen.findByRole('alert')).toHaveTextContent('请查看原始终端确认后再重试');expect(input).toHaveTextContent('保留草稿');expect(api.agent.sendInput).toHaveBeenCalledTimes(1);
  });
  it('keeps a native terminal draft from being combined with chat input',async()=>{
    mount();await screen.findByText('检查已完成。');
    fireEvent.click(screen.getByRole('button',{name:'原始终端',exact:true}));
    const listener=(event:Event)=>(event as CustomEvent).detail.respond(true);
    window.addEventListener('agentmanager:check-terminal-draft',listener);
    try {
      fireEvent.click(screen.getByRole('button',{name:'对话',exact:true}));
      expect(screen.getByTestId('raw')).toBeVisible();
      expect(screen.getByRole('alert')).toHaveTextContent('还有未发送的内容');
      expect(api.agent.sendInput).not.toHaveBeenCalled();
    } finally {window.removeEventListener('agentmanager:check-terminal-draft',listener);}
    fireEvent.click(screen.getByRole('button',{name:'对话',exact:true}));
    expect(screen.getByText('检查已完成。')).toBeVisible();
  });
  it('updates a single live answer in place and keeps it after settlement and a view switch',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null;close:ReturnType<typeof vi.fn>}> = [];
    vi.stubGlobal('WebSocket',class {
      onmessage:((event:{data:string})=>void)|null=null;onclose=null;onerror=null;close=vi.fn();
      constructor(){sockets.push(this);}
    });
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',messages:[],busy:true,stage:'waiting',turn_id:'next',started_at:new Date(Date.now()-17000).toISOString()})}));
    expect(screen.queryByRole('status',{name:'正在执行的进展 1'})).not.toBeInTheDocument();
    expect(screen.getByText('Waiting for codex')).toBeVisible();
    expect(screen.queryByText('The response will appear as it arrives.')).not.toBeInTheDocument();
    expect(document.querySelector('.session-chat-thinking time')).toBeVisible();
    expect(screen.queryByText('Receiving response…')).not.toBeInTheDocument();
    const message={id:'c'.repeat(32),role:'assistant' as const,text:'真正的',timestamp:'2026-10-29T10:01:00Z',turn_id:'next',streaming:true};
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',messages:[message],busy:true,stage:'answering',turn_id:'next'})}));
    expect(screen.queryByText('Waiting for codex')).not.toBeInTheDocument();
    expect(screen.getByText('Receiving response…')).toBeVisible();
    const bubble=screen.getByText('真正的').closest('article');expect(bubble).toHaveAttribute('data-streaming','true');
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',messages:[{...message,text:'真正的流式回复'}],busy:true})}));
    expect(screen.getByText('真正的流式回复').closest('article')).toBe(bubble);
    page={...page,messages:[...page.messages,{...message,text:'真正的流式回复',streaming:false}]};
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',messages:[{...message,text:'真正的流式回复',streaming:false}],busy:false})}));
    await waitFor(()=>expect(bubble).toHaveAttribute('data-streaming','false'));
    expect(screen.getAllByText('真正的流式回复')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button',{name:'原始终端',exact:true}));expect(sockets[0].close).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'对话',exact:true}));expect(screen.getAllByText('真正的流式回复')).toHaveLength(1);
  });
  it('keeps an executing task active while a followup waits and starts the new Progress on native work',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    page.messages=[{id:'first-user',role:'user',text:'整理文档',turn_id:'active',timestamp:null},{id:'first-progress',role:'assistant',text:'正在补充差异说明',phase:'commentary',turn_id:'active',timestamp:null}];
    mount();await screen.findByText('正在补充差异说明');await waitFor(()=>expect(sockets).toHaveLength(1));
    const frame=(messages:unknown[],stage='tools',activities:unknown[]=[])=>act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',messages,activities,busy:true,stage,turn_id:'active',started_at:new Date(Date.now()-120000).toISOString()})}));
    frame([]);typeDraft(screen.getByRole('textbox'),'请用通俗语言解释');
    fireEvent.click(screen.getByRole('button',{name:'发送消息',exact:true}));await waitFor(()=>expect(api.agent.sendInput).toHaveBeenCalled());
    expect(await screen.findByRole('status',{name:'等待 Agent 接收'})).toBeVisible();
    expect(within(screen.getByRole('region',{name:/codex 进展/i})).getByRole('img',{name:'In progress'})).toBeVisible();
    expect(screen.queryByRole('status',{name:'正在执行的进展 1'})).not.toBeInTheDocument();
    const [,text,clientId]=vi.mocked(api.agent.sendInput).mock.calls[0];
    const echo={id:'followup-echo',role:'user',text,client_id:clientId,turn_id:'active',timestamp:new Date().toISOString()};
    frame([echo]);expect(screen.getAllByText('请用通俗语言解释')).toHaveLength(1);
    expect(screen.queryByRole('status',{name:'正在执行的进展 1'})).not.toBeInTheDocument();
    frame([echo],'tools',[{id:'actual-tool',label:'Native tool',status:'running',turn_id:'active',after_message_id:echo.id}]);
    expect(await screen.findByRole('status',{name:'正在执行的进展 1'})).toBeVisible();
    const progress={id:'new-progress',role:'assistant',phase:'commentary',text:'我会用',turn_id:'active',streaming:true,timestamp:new Date().toISOString()};
    frame([echo,progress],'answering');const article=screen.getByText('我会用').closest('article');expect(article).toHaveAttribute('data-streaming','true');
    expect(document.querySelector('.session-chat-progress-pending')).toBeNull();
    frame([echo,{...progress,text:'我会用具体数字逐项解释'}],'answering');expect(screen.getByText('我会用具体数字逐项解释').closest('article')).toBe(article);
    expect(screen.getAllByText('请用通俗语言解释')).toHaveLength(1);
  });
  it('shows at most one live caret and clears all stale carets while tools run or a turn ends',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    mount();await screen.findByText('检查已完成。');await waitFor(()=>expect(sockets).toHaveLength(1));
    const messages=['第一段进展','第二段进展'].map((text,index)=>({id:`progress-${index}`,role:'assistant',phase:'commentary',text,turn_id:'active-turn',streaming:true,timestamp:null}));
    const frame=(stage:string,busy=true)=>act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',messages,busy,stage,turn_id:'active-turn'})}));
    frame('answering');expect(document.querySelectorAll('.session-chat-caret')).toHaveLength(1);expect(screen.getByText('第一段进展').closest('article')).toHaveAttribute('data-streaming','false');
    frame('tools');expect(document.querySelectorAll('.session-chat-caret')).toHaveLength(0);
    frame('idle',false);expect(document.querySelectorAll('.session-chat-caret')).toHaveLength(0);
  });
  it('updates one progress region in place, keeps final replies separate and starts a new region after a followup',async()=>{
    const sockets:Array<{onmessage:((event:{data:string})=>void)|null}>=[];
    vi.stubGlobal('WebSocket',class{onmessage=null;onclose=null;onerror=null;close=vi.fn();constructor(){sockets.push(this);}});
    page.messages=[...page.messages,{id:'progress-one',role:'assistant',phase:'commentary',text:'开始检查',turn_id:'turn',timestamp:'2026-10-30T06:59:01Z'}];
    mount();await screen.findByText('开始检查');await waitFor(()=>expect(sockets).toHaveLength(1));
    const region=screen.getByRole('region',{name:'codex 进展'});
    const progress={id:'progress-two',role:'assistant',phase:'commentary',text:'正在核对日志',turn_id:'turn',streaming:true,timestamp:'2026-10-30T06:59:05Z'};
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',messages:[progress],busy:true,stage:'answering',turn_id:'turn'})}));
    expect(screen.getByRole('region',{name:'codex 进展'})).toBe(region);expect(region).toHaveTextContent('开始检查');expect(region).toHaveTextContent('正在核对日志');
    for (const number of [1,2]) {
      const marker = screen.getByLabelText(`进展序号 ${number}`);
      expect(marker.querySelector('svg')).toBeVisible();
      expect(marker.textContent).toBe('');
    }
    expect(screen.getAllByLabelText('进展完成时间').map(node=>node.getAttribute('datetime'))).toEqual(['2026-10-30T06:59:01Z']);
    for(const time of screen.getAllByLabelText('进展完成时间'))expect(time).toHaveTextContent(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    const final={id:'final-answer',role:'assistant',phase:'final',text:'最终结论：检查通过',turn_id:'turn',timestamp:null};
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',messages:[{...progress,streaming:false},final],busy:false,stage:'idle',turn_id:'turn'})}));
    const completed=screen.getByRole('region',{name:'codex 进展'});
    expect(completed).toContainElement(screen.getByText('最终结论：检查通过'));
    expect(completed.querySelector('summary')).toHaveAttribute('aria-expanded','false');
    expect(completed.querySelectorAll('.session-chat-caret')).toHaveLength(0);
    act(()=>sockets[0].onmessage?.({data:JSON.stringify({type:'snapshot',messages:[{id:'followup',role:'user',text:'继续核对',turn_id:'turn-two',timestamp:null},{...progress,id:'next-progress',text:'新一轮进展',turn_id:'turn-two'}],busy:true,stage:'answering',turn_id:'turn-two'})}));
    expect(screen.getAllByRole('region',{name:'codex 进展'})).toHaveLength(2);expect(screen.getAllByRole('region',{name:'codex 进展'})[1]).toHaveTextContent('新一轮进展');
  });
});

it('returns from a scheduled message on a phone tap without interrupting selection or scrolling',async()=>{
  const phone=vi.spyOn(phoneWorkspace,'useTouchPhone').mockReturnValue(true);
  const selection=window.getSelection()!;
  try {
    page.messages=[{id:'scheduled',role:'user',text:'巡检正文',timestamp:null,input_source:{kind:'scheduled',label:'每日检查'}}];
    mount();
    const trigger=(await screen.findByText('每日检查')).closest('button')!;
    trigger.focus();
    fireEvent.click(trigger);
    const text=await screen.findByText('巡检正文');
    const down=()=>fireEvent(text,Object.assign(new MouseEvent('pointerdown',{bubbles:true}),{pointerType:'touch',isPrimary:true}));
    selection.selectAllChildren(text);
    down();
    fireEvent.click(text);
    selection.removeAllRanges();
    down();
    fireEvent.pointerMove(text,{clientY:70});
    fireEvent.click(text);
    expect(screen.getByRole('dialog')).toBeVisible();
    down();
    fireEvent.click(text);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(trigger).toHaveFocus();
  } finally {selection.removeAllRanges();phone.mockRestore();}
});
