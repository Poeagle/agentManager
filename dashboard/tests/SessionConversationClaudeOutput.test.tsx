import {act,fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {beforeEach,expect,it,vi} from 'vitest';
import {api,type ConversationPage,type Session} from '../src/lib/api';
import {readableText} from '../src/lib/reading-index';
import {sessionAgent} from '../src/lib/agents';
import {SessionConversation} from '../src/components/SessionConversation';
import {ConversationImagePreviewRoot} from '../src/components/ConversationImagePreview';
import {ConversationThinking} from '../src/components/ConversationThinking';
type ConvMessage=NonNullable<ConversationPage['messages']>[number];

vi.mock('../src/lib/permissions', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/permissions')>(),
  usePermissions: () => ({data: {}, isPending: false}), hasPermission: () => true,
}));
vi.mock('../src/components/ConversationControls',()=>({ConversationControls:()=>null}));
vi.mock('../src/components/ConversationReadingTools', async importOriginal => ({
  ...await importOriginal<typeof import('../src/components/ConversationReadingTools')>(),
  ConversationNavigator: () => null,
}));
vi.mock('../src/lib/use-conversation-compaction',()=>({useConversationCompaction:()=>({state:null,running:false,start:vi.fn(),usage:vi.fn(),observe:vi.fn(),disconnected:vi.fn()})}));

class Socket {
  static latest:Socket;
  readyState=1;onmessage:((event:{data:string})=>void)|null=null;onopen:(()=>void)|null=null;
  constructor(){Socket.latest=this;}
  close(){}
  connect(){this.onopen?.();}
  emit(frame:unknown){this.onmessage?.({data:JSON.stringify(frame)});}
}
const session={id:'claude-ui',project_id:'p',status:'running',cli_type:'claude',claude_session_id:'claude-native',codex_session_id:null} as Session;

beforeEach(()=>{
  Object.defineProperty(HTMLElement.prototype,'scrollIntoView',{configurable:true,value:vi.fn()});
  localStorage.clear();
  Socket.latest=undefined as unknown as Socket;
  vi.stubGlobal('WebSocket',Socket);
  vi.spyOn(api.agent,'conversation').mockResolvedValue({
    messages:[],statistics:[],has_more:false,reset:false,available:true,generation:'g',
    native_id:'claude-native',session_active:true,session_status:'running',runtime:{state:'idle'},interaction:null,
  } as unknown as ConversationPage);
  vi.spyOn(api.agent,'checkSend').mockResolvedValue({needs_confirmation:false,matched:false,enabled:true,context_tokens:null,context_window:null,context_percent:null,idle_minutes:null,last_completed_at:null,observed_at:null,native_id:'claude-native',checked_at:new Date().toISOString(),can_compact:false,can_new:false,token:''});
});

async function renderSnapshot(agent: Pick<Session,'id'|'project_id'|'status'|'cli_type'|'claude_session_id'|'codex_session_id'|'native_session_id'>,messages:ConvMessage[],initialTurn='turn'){
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  vi.spyOn(api.agent,'conversation').mockResolvedValue({
    messages:[],statistics:[],has_more:false,reset:false,available:true,generation:'g',
    native_id:agent.native_session_id||agent.claude_session_id||agent.codex_session_id,session_active:true,session_status:'running',runtime:{state:'idle'},interaction:null,
  } as unknown as ConversationPage);
  const view=render(<QueryClientProvider client={client}><SessionConversation session={agent as Session} active onRaw={()=>{}}/></QueryClientProvider>);
  await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
  act(()=>Socket.latest.emit({type:'snapshot',busy:false,turn_id:initialTurn,stage:'idle',messages}));
  return view;
}
const failedInput={id:'user',role:'user',text:'Inspect this',timestamp:'2026-11-23T16:18:45Z',turn_id:'turn'} as const;
const failure={id:'error',role:'assistant',phase:'error',error:{will_retry:false,code:'rate_limit'},text:'API Error: 429',timestamp:'2026-11-23T16:18:46Z',turn_id:'turn'} as const;
it.each(['claude','codex','opencode','deepseek'] as const)('keeps one local image per %s turn across renamed copies',async agent=>{
  const descriptor=sessionAgent({agent_id:agent});
  const current={...session,cli_type:agent,claude_session_id:null,native_session_id:'native',
    agent:{...descriptor,sessionHost:'managed' as const,capabilities:{...descriptor.capabilities,history:true,stream:true}}};
  const preview=vi.spyOn(api.files,'preview').mockResolvedValue(new Blob(['same bytes']));
  const create=vi.spyOn(URL,'createObjectURL').mockReturnValue('blob:picture');
  const revoke=vi.spyOn(URL,'revokeObjectURL').mockImplementation(()=>{});
  try{
    const answer={role:'assistant',phase:'final',timestamp:'2026-11-23T16:18:46Z',text:'![原图](/project/picture.png)\n\n![副本](/project/renamed.png)'} as const;
    const view=await renderSnapshot(current,[failedInput,{...answer,id:'first',turn_id:'turn'},
      {...failedInput,id:'user2',turn_id:'next',timestamp:'2026-11-23T16:18:47Z'},
      {...answer,id:'second',turn_id:'next',timestamp:'2026-11-23T16:18:48Z'}],'next');
    await waitFor(()=>expect(view.container.querySelectorAll('.conversation-inline-image img[src]')).toHaveLength(2));
    await waitFor(()=>expect(view.container.querySelectorAll('.conversation-inline-image')).toHaveLength(2));
    for(const id of ['first','second'])expect(view.container.querySelectorAll(`[data-chat-message-id="${id}"] .conversation-inline-image`)).toHaveLength(1);
    view.unmount();
    expect(revoke).toHaveBeenCalledTimes(2);
  }finally{preview.mockRestore();create.mockRestore();revoke.mockRestore();}
});
it.each(['claude','codex'] as const)('shows only the active retry for %s and clears stale details on recovery',async agent=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}><SessionConversation session={{...session,native_session_id:'claude-native',agent:sessionAgent({cli_type:agent})}} active onRaw={()=>{}}/></QueryClientProvider>);
  await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
  const messages=[failedInput,{...failure,text:'HTTP 429 · 1/3',error:{will_retry:true,code:'rate_limit'}}];
  act(()=>Socket.latest.emit({type:'snapshot',busy:true,stage:'waiting',turn_id:'turn',messages}));
  const card=await screen.findByRole('alert');
  expect(card).not.toHaveTextContent(agent==='claude'?'Codex':'Claude');
  expect(card).toHaveTextContent('1/3');
  expect(within(card).queryByRole('button',{name:'重试本轮'})).toBeNull();
  act(()=>Socket.latest.emit({type:'snapshot',busy:false,stage:'idle',turn_id:'turn',messages:[...messages,{id:'final',role:'assistant',phase:'final',text:'Done',turn_id:'turn',timestamp:'2026-11-23T16:18:47Z'}]}));
  await screen.findByText('Done');
  expect(document.querySelector('.session-chat-error-notice')).not.toHaveTextContent('正在重试');
});
it.each(['claude','codex'] as const)('keeps the %s answer visible under one disclosure and one total',async agent=>{
  const current={...session,cli_type:agent,codex_session_id:agent==='codex'?'native':null,claude_session_id:agent==='claude'?'native':null};
  const progress={id:'step',role:'assistant',turn_id:'turn',phase:'commentary',text:'Inspecting',timestamp:'2026-11-23T16:18:46Z'} as const;
  const answer={...progress,id:'done',phase:'final',text:'Verified',timestamp:'2026-11-23T16:19:41Z'} as const;
  const interval={tokens:{total_tokens:300},requests:1,tool_calls:0,tool_rounds:0,shared_messages:1,complete:true};
  const statistics={...interval,sequence:2,turn_id:'turn',tokens:{total_tokens:800},requests:2,interval};
  const {container}=await renderSnapshot(current,[failedInput,progress,{...answer,statistics}]);
  const reply=container.querySelector('.session-chat-progress')!;
  const header=reply.querySelector('summary')!;
  expect(header).toHaveAttribute('aria-expanded','false');
  expect(header).toHaveTextContent('2 steps');
  expect(header).toHaveAttribute('aria-label','展开进展（2 条）');
  const footer=reply.querySelector('footer')!;
  expect(footer).toHaveTextContent('56s');
  expect(footer.querySelector('time')).toHaveTextContent(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  expect(header.querySelectorAll('.session-chat-message-statistics')).toHaveLength(0);
  expect(container.querySelectorAll('.session-chat-agent-icon')).toHaveLength(1);
  expect(reply.querySelector('article[data-phase=final]')).toHaveTextContent('Verified');
  expect(screen.getByText('Verified')).toBeVisible();
  expect(screen.getByText('Inspecting')).not.toBeVisible();
  fireEvent.click(header);
  await waitFor(()=>expect(screen.getByText('Inspecting')).toBeVisible());
  const last=screen.getByLabelText('进展序号 2').closest('article')!;
  expect(last).toHaveTextContent('Verified');
  expect(last.querySelector('time')).toHaveAttribute('datetime',answer.timestamp);
  expect(last).toHaveTextContent('Elapsed: 55s');
  expect(last.querySelector('.session-chat-message-statistics')).toHaveAttribute('title',expect.stringContaining('Total 300;'));
  expect(footer.querySelector('.session-chat-message-statistics')).toHaveAttribute('title',expect.stringContaining('Total 800;'));
  expect(screen.getByLabelText('进展序号 2').querySelector('svg')?.getAttribute('width'))
    .toEqual(screen.getByLabelText('进展序号 1').querySelector('svg')?.getAttribute('width'));
  expect(screen.getByText('Verified')).toBeVisible();
});
it.each(['rate_limit','provider_connection_failed'])('retries the latest %s input once from the error card',async code=>{
  const send=vi.spyOn(api.agent,'sendInput').mockResolvedValue({status:'submitted'} as never);
  await renderSnapshot(session,[failedInput,{...failure,error:{will_retry:false,code}}]);
  const retry=await screen.findByRole('button',{name:'重试本轮'});
  fireEvent.click(retry);fireEvent.click(retry);
  await waitFor(()=>expect(send).toHaveBeenCalledTimes(1));
  expect(send.mock.calls[0].slice(0,2)).toEqual([session.id,failedInput.text]);
});
it('keeps uncertain submissions out of manual retry',async()=>{
  await renderSnapshot(session,[failedInput,{...failure,error:{will_retry:false,code:'submission_unknown'}}]);
  await screen.findByRole('alert');
  expect(screen.queryByRole('button',{name:'重试本轮'})).toBeNull();
});
function readConversationDom(agentLabel:string){
  const progress=screen.getByLabelText(`${agentLabel} 进展`);
  const tool=within(progress).getByText('Read').closest('.session-chat-tool')!;
  return {
    progressClass:progress.className,
    progressHeading:progress.querySelector('.session-chat-progress-toggle')?.textContent?.replace(/^(?:Claude|codex)/,'').replace(/\s+/g,' ').trim(),
    toolClass:tool.className,
    toolSummary:tool.querySelector('summary')?.textContent?.replace(/\s+/g,' ').trim(),
    hasCompactTool:!!progress.querySelector('.session-chat-tool-compact'),
    progressContent:progress.textContent?.replace(/(?:Claude|codex)(?=progress)/,'').replace(/\s+/g,' ').trim(),
    finalText:screen.getByText('The project is ready.').textContent,
  };
}
it.each(['claude','codex'] as const)('shows the recorded send time on a live %s scheduled task card',async agent=>{
  const timestamp='2026-11-23T16:18:45Z';
  const source={kind:'scheduled',label:'UI审查'} as const;
  await renderSnapshot({
    ...session,cli_type:agent,claude_session_id:agent==='claude'?'native':null,codex_session_id:agent==='codex'?'native':null,
  },[
    {id:'scheduled-with-time',role:'user',text:'执行界面审查',timestamp,input_source:source},
    {id:'scheduled-without-time',role:'user',text:'执行历史界面审查',timestamp:null,input_source:{...source,label:'旧版UI审查'}},
  ]);
  const card=await screen.findByRole('button',{name:/定时任务\s*UI审查/});
  expect(card.querySelector('time')).toHaveAttribute('datetime',timestamp);
  expect(card.querySelector('time')).toBeVisible();
  expect(screen.getByRole('button',{name:/定时任务\s*旧版UI审查/}).querySelector('time')).toBeNull();
});
it.each(['claude','codex'] as const)('shows a sourced handoff using the platform message card in %s',async agent=>{
  await renderSnapshot({
    ...session,cli_type:agent,claude_session_id:agent==='claude'?'native':null,codex_session_id:agent==='codex'?'native':null,
  },[{id:'handoff',role:'user',text:'请验证 DBM-1234',timestamp:'2026-11-25T00:00:00Z',queued:true,
    input_source:{kind:'agent_handoff',label:'DBM-1234 开发'}}]);
  const card=await screen.findByRole('button',{name:/^DBM-1234 开发/});
  expect(card).toHaveTextContent('已排队');
  expect(card).not.toHaveTextContent('Agent 协作');
  fireEvent.click(card);
  expect(screen.getByRole('dialog',{name:'DBM-1234 开发'})).toHaveTextContent('请验证 DBM-1234');
});
it.each(['claude','codex'] as const)('leaves live Progress when %s publishes a settled Final',async agent=>{
  const descriptor=sessionAgent({cli_type:agent});
  const bound={...session,cli_type:agent,agent: {...descriptor,capabilities:{...descriptor.capabilities,stopTurn:true}},
    native_session_id:'claude-native',codex_session_id:agent==='codex'?'claude-native':null,
    claude_session_id:agent==='claude'?'claude-native':null} as Session;
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}><SessionConversation session={bound} active onRaw={()=>{}}/></QueryClientProvider>);
  await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
  const timestamp=new Date().toISOString();
  const messages=[
    {id:'user',role:'user',text:'Inspect',timestamp},
    {id:'round',role:'assistant',turn_id:'turn',phase:'commentary',text:'Reading the repository.',timestamp,streaming:true},
  ];
  const activity={id:'read',label:'读取文件 · README.md',input_preview:'README.md',status:'running',started_at:timestamp,
    completed_at:null,duration_ms:null,turn_id:'turn',after_message_id:'round'};
  act(()=>Socket.latest.emit({type:'snapshot',busy:true,turn_id:'turn',started_at:timestamp,stage:'tools',messages,activities:[activity]}));
  const live=await screen.findByRole('status',{name:'正在执行的进展 2'});
  expect(within(live).getByText('README.md')).toBeVisible();
  expect(screen.getByRole('button',{name:'停止当前执行'})).toBeInTheDocument();
  act(()=>Socket.latest.emit({type:'snapshot',busy:false,turn_id:'turn',stage:'idle',
    started_at:timestamp,completed_at:timestamp,activities:[{...activity,status:'completed',completed_at:timestamp}],
    messages:[...messages.map(message=>({...message,streaming:false})),{id:'final',role:'assistant',turn_id:'turn',phase:'final',text:'The repository is ready.',timestamp}]}));
  expect(await screen.findByText('The repository is ready.')).toBeVisible();
  expect(screen.queryByRole('status',{name:'正在执行的进展 2'})).not.toBeInTheDocument();
  expect(screen.queryByRole('button',{name:'停止当前执行'})).not.toBeInTheDocument();
  expect(screen.getByTestId('conversation-activity-line')).toHaveTextContent('Ready for your next message');
  client.clear();
});
it('shows a live Claude tool whose tool-only assistant message is omitted from the snapshot',async()=>{
  const timestamp=new Date().toISOString();
  const messages=[{id:'input',role:'user',turn_id:'live-turn',text:'Inspect',timestamp}] as ConvMessage[];
  const view=await renderSnapshot(session,messages);
  const activity={id:'read',label:'读取文件 · README.md',input_preview:'README.md',status:'running',started_at:timestamp,
    completed_at:null,duration_ms:null,turn_id:'live-turn',after_message_id:'hidden-tool-only-message'};
  act(()=>Socket.latest.emit({type:'snapshot',busy:true,turn_id:'live-turn',started_at:timestamp,stage:'tools',messages,activities:[activity]}));
  const pending=screen.getByRole('status',{name:'正在执行的进展 1'});
  expect(within(pending).getByText('README.md')).toBeVisible();
  view.unmount();
});
it('keeps live tool counts visible before the usage receipt and renders native Final before idle',async()=>{
  const timestamp=new Date().toISOString();
  const messages=[{id:'input',role:'user',turn_id:'turn',text:'Check',timestamp},
    {id:'first',role:'assistant',turn_id:'turn',phase:'commentary',text:'First progress',timestamp,streaming:true},
    {id:'second',role:'assistant',turn_id:'turn',phase:'commentary',text:'Second progress',timestamp,streaming:true}] as ConvMessage[];
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const view=render(<QueryClientProvider client={client}><SessionConversation session={session} active onRaw={()=>{}}/></QueryClientProvider>);
  await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
  const activity=(id:string)=>({id,label:'搜索 · '+id,input_preview:id,status:'running',started_at:timestamp,
    completed_at:null,duration_ms:null,turn_id:'turn',after_message_id:'first',request_message_id:'request-2'});
  act(()=>Socket.latest.emit({type:'snapshot',busy:true,turn_id:'turn',started_at:timestamp,stage:'tools',messages,
    activities:[activity('Search A'),activity('Search B'),activity('Search B')]}));
  const pending=await screen.findByRole('status',{name:'正在执行的进展 3'});
  expect(within(pending).getByText('Search B')).toBeVisible();
  expect(pending.querySelector('.session-chat-tool-counts')).toHaveTextContent('1 round | 2 calls');
  expect(screen.queryByText('Streaming',{exact:true})).not.toBeInTheDocument();
  act(()=>Socket.latest.emit({type:'snapshot',busy:true,turn_id:'turn',started_at:timestamp,stage:'answering',
    messages:[...messages.map(message=>({...message,streaming:false})),
      {id:'answer',role:'assistant',turn_id:'turn',phase:'final',text:'Final response',timestamp}],activities:[]}));
  expect(screen.getByText('Final response').closest('[data-phase]')).toHaveAttribute('data-phase','final');
  expect(screen.queryByRole('status',{name:'正在执行的进展 3'})).not.toBeInTheDocument();
  view.unmount();
});
it('renders identical tool and thinking structure for Claude and Codex',async()=>{
  const messages=[
    {id:'user',role:'user',text:'Inspect the project',timestamp:'2026-11-19T23:45:45.000Z'},
    {id:'progress',role:'assistant',turn_id:'turn',phase:'commentary',text:'',timestamp:'2026-11-19T23:45:45.000Z',content_blocks:[
      {type:'thinking',index:0,text:'I should inspect the repository first.'},
      {type:'tool_use',index:1,id:'tool-1',name:'Read',input:{file_path:'/p/README.md'},status:'completed',result:'# Project'},
    ]},
    {id:'assistant',role:'assistant',text:'The project is ready.',timestamp:'2026-11-19T23:45:50.000Z',turn_id:'turn',phase:'final',usage:{input_tokens:120,cached_input_tokens:80,output_tokens:30,total_tokens:150}},
  ] as ConvMessage[];
  const codex={id:'codex-ui',project_id:'p',status:'running',cli_type:'codex',claude_session_id:null,codex_session_id:'codex-native'} as Session;
  const first=await renderSnapshot(session,messages);
  const claude=readConversationDom('Claude');
  first.unmount();
  Socket.latest=undefined as unknown as Socket;
  const second=await renderSnapshot(codex,messages);
  const codexView=readConversationDom('codex');
  second.unmount();
  expect(claude).toEqual(codexView);
  expect(claude.toolClass).toBe('session-chat-tool');
  expect(claude.hasCompactTool).toBe(false);
  expect(claude.progressContent).toContain('I should inspect the repository first.');
  expect(claude.progressContent).toContain('Read');
  expect(claude.finalText).toBe('The project is ready.');
});
it.each(['claude','codex'] as const)('keeps %s thinking inside its numbered step as the step text arrives',async agent=>{
  const current={...session,cli_type:agent,codex_session_id:agent==='codex'?'claude-native':null,claude_session_id:agent==='claude'?'claude-native':null};
  const stamp='2026-11-19T23:45:45.000Z';
  const messages:ConvMessage[]=[
    {id:'user',role:'user',text:'Inspect the project',timestamp:stamp},
    {id:'older',role:'assistant',turn_id:'thinking-turn',phase:'commentary',text:'Earlier progress',timestamp:stamp,
      content_blocks:[{type:'thinking',index:0,text:'Previous reasoning.'}]},
  ];
  await renderSnapshot(current,messages);
  const push=(thinking:string,text='',busy=true)=>act(()=>Socket.latest.emit({
    type:'snapshot',busy,turn_id:'thinking-turn',stage:busy?'answering':'idle',messages:[...messages,{
      id:'current',role:'assistant',turn_id:'thinking-turn',phase:'commentary',streaming:busy,text,timestamp:stamp,
      content_blocks:[{type:'thinking',index:0,text:thinking},...(text?[{type:'text',index:1,text}]:[])],
    }],
  }));
  const name=agent==='claude'?'Claude':'codex';
  push('Checking files.\n\nReview');
  const progress=await screen.findByLabelText(`${name} 进展`);
  const reasoning=within(progress).getByLabelText(`${name} 正在思考`);
  const preview=reasoning.querySelector('.session-chat-thinking-preview');
  expect(preview).toHaveTextContent('Review');
  expect(reasoning).toHaveAttribute('aria-haspopup','dialog');
  expect(reasoning).toHaveAttribute('aria-expanded','false');
  const step=reasoning.closest('.session-chat-progress-entry')! as HTMLElement;
  expect(within(step).getByLabelText('进展序号 2')).toBeVisible();
  expect(within(step).queryByText('Previous reasoning.')).not.toBeInTheDocument();
  expect(within(progress).getByLabelText('进展序号 1').closest('.session-chat-progress-entry')).toHaveTextContent('Previous reasoning.');

  push('Checking files.\n\nReviewing the output.');
  expect(within(progress).getByLabelText(`${name} 正在思考`)).toBe(reasoning);
  expect(preview).toHaveTextContent('Reviewing the output.');
  reasoning.focus();
  fireEvent.click(reasoning);
  const dialog=screen.getByRole('dialog',{name:`${name} 正在思考`});
  expect(reasoning).toHaveAttribute('aria-expanded','true');
  expect(progress).not.toContainElement(dialog);
  expect(dialog.querySelector('.session-chat-thinking-body')?.textContent).toBe('Checking files.\nReviewing the output.');
  push('Checking files.\n\nReviewing the output.\nDone.');
  expect(dialog).toHaveTextContent('Done.');
  push('Checking files.\n\nReviewing the output.\nDone.','Response starts here.');
  expect(within(step).getByLabelText(`${name} 的思考过程`)).toBe(reasoning);
  expect(screen.getByRole('dialog',{name:`${name} 的思考过程`})).toBe(dialog);
  expect(within(step).getByText('Response starts here.')).toBeVisible();
  fireEvent.keyDown(dialog,{key:'Escape'});
  expect(dialog).not.toBeInTheDocument();
  expect(reasoning).toHaveFocus();
});
it('dismisses a thinking dialog when its conversation becomes inactive',()=>{
  const conversation=(active:boolean)=>(
    <ConversationImagePreviewRoot active={active}>
      <ConversationThinking agentName="Claude" text="Reviewing files." streaming={false}/>
    </ConversationImagePreviewRoot>
  );
  const view=render(conversation(true));
  fireEvent.click(screen.getByRole('button',{name:'Claude 的思考过程'}));
  expect(screen.getByRole('dialog')).toBeVisible();
  view.rerender(conversation(false));
  expect(screen.queryByRole('dialog')).toBeNull();
  view.rerender(conversation(true));
  expect(screen.getByRole('button',{name:'Claude 的思考过程'})).toHaveAttribute('aria-expanded','false');
});
it('does not reserve numbered items for Claude thinking-only request snapshots',async()=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}><SessionConversation session={session} active onRaw={()=>{}}/></QueryClientProvider>);
  await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
  const stamp='2026-11-19T23:45:45.000Z';
  act(()=>Socket.latest.emit({
    type:'snapshot',busy:true,turn_id:'turn',stage:'tools',
    messages:[
      {id:'user',role:'user',text:'Inspect the project',timestamp:stamp},
      {id:'thought-1',role:'assistant',turn_id:'turn',phase:'commentary',text:'',timestamp:stamp,content_blocks:[
        {type:'thinking',index:0,text:'First private reasoning.'},
      ]},
      {id:'commentary',role:'assistant',turn_id:'turn',phase:'commentary',text:'I found the relevant files.',timestamp:stamp},
      {id:'thought-2',role:'assistant',turn_id:'turn',phase:'commentary',text:'',timestamp:stamp,content_blocks:[
        {type:'thinking',index:0,text:'Second private reasoning.'},
      ]},
      {id:'tool',role:'assistant',turn_id:'turn',phase:'commentary',text:'',timestamp:stamp,content_blocks:[
        {type:'tool_use',index:0,id:'read',name:'Read',input:{file_path:'/p/README.md'},status:'completed',result:'README'},
      ]},
    ],
  }));
  const progress=await screen.findByLabelText('Claude 进展');
  const entries=progress.querySelectorAll('.session-chat-progress-entry:not(.session-chat-progress-pending)');
  expect(entries).toHaveLength(2);
  expect(within(entries[0] as HTMLElement).getByText('I found the relevant files.')).toBeVisible();
  expect(within(entries[1] as HTMLElement).getByText('Read')).toBeVisible();
  for (const [index,entry] of entries.entries()) {
    const marker = within(entry).getByLabelText(`进展序号 ${index+1}`);
    expect(marker.querySelector('svg')).toBeVisible();
    expect(marker.textContent).toBe('');
  }
  expect(within(progress).getByLabelText('进展序号 2')).toBeInTheDocument();
  expect(entries[0].querySelector('.session-chat-thinking-preview')).toHaveTextContent('First private reasoning.');
  expect(entries[1].querySelector('.session-chat-thinking-preview')).toHaveTextContent('Second private reasoning.');
  expect(progress.querySelector('.session-chat-progress-toggle')).toHaveTextContent('2 steps');
});
it.each(['claude','codex'] as const)('places separate %s reasoning inside Final for a direct answer',async agent=>{
  const current={...session,cli_type:agent,codex_session_id:agent==='codex'?'codex-native':null,claude_session_id:agent==='claude'?'claude-native':null};
  const timestamp='2026-11-19T23:45:45.000Z';
  const {container}=await renderSnapshot(current,[
    {id:'user',role:'user',text:'Answer directly',timestamp},
    {id:'thought',role:'assistant',turn_id:'turn',phase:'commentary',text:'',timestamp,
      content_blocks:[{type:'thinking',index:0,text:'Direct reasoning.'}]},
    {id:'answer',role:'assistant',turn_id:'turn',phase:'final',text:'Direct answer.',timestamp},
  ]);
  const final=container.querySelector('[data-phase="final"]')!;
  const heading=final.querySelector('.session-chat-agent')!;
  const thinking=final.querySelector('.session-chat-thinking-block')!;
  const answer=within(final as HTMLElement).getByText('Direct answer.');
  expect(thinking).toHaveTextContent('Direct reasoning.');
  expect(heading.compareDocumentPosition(thinking)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(thinking.compareDocumentPosition(answer)&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(container.querySelector('.session-chat-progress')).toBeNull();
});
it('renders Claude through the same conversation structure as every other agent',async()=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}><SessionConversation session={session} active onRaw={()=>{}}/></QueryClientProvider>);
  await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
  act(()=>Socket.latest.emit({
    type:'snapshot',busy:false,turn_id:'turn',stage:'idle',
    messages:[
      {id:'user',role:'user',text:'Inspect the project',timestamp:new Date().toISOString()},
      {id:'assistant',role:'assistant',text:'The project is ready.',timestamp:new Date(Date.now()+5000).toISOString(),turn_id:'turn',phase:'final',usage:{input_tokens:120,cached_input_tokens:80,output_tokens:30,total_tokens:150},content_blocks:[
        {type:'text',index:0,text:'The project is ready.'},
        {type:'tool_use',index:1,id:'tool-1',name:'Read',input:{file_path:'/p/README.md'},status:'completed',result:'# Project'},
        {type:'thinking',index:2,text:'I should inspect the repository first.'},
      ]},
    ],
  }));
  const thinking=screen.getByRole('button',{name:'Claude 的思考过程'});
  expect(thinking).toHaveAttribute('aria-expanded','false');
  expect(thinking.parentElement?.firstElementChild).toBe(thinking);
  fireEvent.click(thinking);
  const dialog=screen.getByRole('dialog',{name:'Claude 的思考过程'});
  expect(within(dialog).getByText('I should inspect the repository first.')).toBeVisible();
  fireEvent.click(within(dialog).getByRole('button',{name:'关闭Claude 的思考过程'}));
  expect(thinking).toHaveAttribute('aria-expanded','false');
  expect(dialog).not.toBeInTheDocument();
  expect(screen.getByText('Read')).toBeVisible();
  expect(screen.getByText('The project is ready.')).toBeVisible();
  expect(screen.getAllByRole('img',{name:'Claude'})[0]).toBeVisible();
  expect(document.querySelector('.session-chat-tool-compact')).toBeNull();
  expect(document.querySelector('.session-chat-tool button')).toHaveTextContent('Read完成');
  expect(document.querySelector('.session-chat-message.assistant')).toBeInTheDocument();
  expect(document.querySelector('.claudian-message')).not.toBeInTheDocument();
  expect(screen.getByRole('button',{name:'复制Agent 回复'})).toBeInTheDocument();
});

it('does not leave a Claude turn clock or stop control after a completed snapshot',async()=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}><SessionConversation session={session} active onRaw={()=>{}}/></QueryClientProvider>);
  await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
  act(()=>Socket.latest.emit({type:'snapshot',busy:false,turn_id:'turn',completed_at:new Date().toISOString(),stage:'idle',messages:[{id:'a',role:'assistant',turn_id:'turn',phase:'final',text:'Done',timestamp:new Date().toISOString()}]}));
  await waitFor(()=>expect(screen.queryByRole('button',{name:'停止当前执行'})).not.toBeInTheDocument());
  expect(screen.queryByText(/esc to interrupt/)).not.toBeInTheDocument();
});

it('groups Claude tool rounds with the final answer using the shared progress structure',async()=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}><SessionConversation session={session} active onRaw={()=>{}}/></QueryClientProvider>);
  await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
  act(()=>Socket.latest.emit({type:'snapshot',busy:false,stage:'idle',messages:[],stream_id:'group-test',stream_seq:1}));
  const stamp='2026-11-15T05:00:00.000Z';
  act(()=>Socket.latest.emit({
    type:'snapshot',busy:false,turn_id:'turn',stage:'idle',stream_id:'group-test',stream_seq:2,
    messages:[
      {id:'user',role:'user',text:'介绍一下项目',timestamp:stamp},
      {id:'tool-round',role:'assistant',turn_id:'turn',phase:'commentary',text:'',timestamp:stamp,content_blocks:[
        {type:'tool_use',index:0,id:'read-one',name:'Read',input:{file_path:'/p/README.md'},status:'completed',result:'README'},
        {type:'tool_use',index:1,id:'read-two',name:'Bash',input:{command:'npm test'},status:'completed',result:'ok'},
      ]},
      {id:'tool-round-two',role:'assistant',turn_id:'turn',phase:'commentary',text:'',timestamp:stamp,content_blocks:[
        {type:'tool_use',index:0,id:'read-three',name:'Read',input:{file_path:'/p/package.json'},status:'completed',result:'package'},
      ]},
      {id:'final',role:'assistant',turn_id:'turn',phase:'final',text:'项目介绍已完成。',timestamp:stamp},
    ],
  }));
  const progress=await screen.findByLabelText('Claude 进展');
  const tool=within(progress).getAllByText('Read')[0].closest('.session-chat-tool')!;
  expect(tool.querySelector('button')).toHaveAttribute('aria-expanded','false');
  expect(tool).toHaveClass('session-chat-tool');
  expect(tool.querySelector('.session-chat-tool-detail')).toBeNull();
  expect(screen.getByText('项目介绍已完成。')).toBeVisible();
  expect(within(progress).getByText('项目介绍已完成。')).toBeVisible();
});
it('groups Claude progress across native record turns and shows recorded usage without a segment',async()=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  vi.mocked(api.agent.conversation).mockResolvedValue({
    messages:[
      {id:'user',role:'user',text:'Inspect',timestamp:'2026-11-19T23:45:45.000Z'},
      {id:'one',role:'assistant',turn_id:'record-one',phase:'commentary',text:'Read the README',timestamp:'2026-11-19T23:45:46.000Z'},
      {id:'two',role:'assistant',turn_id:'record-two',phase:'commentary',text:'Run the tests',timestamp:'2026-11-19T23:45:47.000Z'},
      {id:'three',role:'assistant',turn_id:'record-three',phase:'commentary',text:'Check the result',timestamp:'2026-11-19T23:45:48.000Z'},
      {id:'final',role:'assistant',turn_id:'record-four',phase:'final',text:'Done',timestamp:'2026-11-19T23:45:50.000Z'},
    ],
    statistics:[
      {sequence:2,message_id:'one',turn_id:'user-record',tokens:{total_tokens:1200,input_tokens:1000,output_tokens:200},requests:1,tool_calls:2,tool_rounds:1,complete:true},
      {sequence:3,message_id:'two',turn_id:'user-record',tokens:{total_tokens:2600,input_tokens:2300,output_tokens:300},requests:2,tool_calls:4,tool_rounds:2,complete:true},
      {sequence:4,message_id:'three',turn_id:'user-record',tokens:{total_tokens:4200,input_tokens:3800,output_tokens:400},requests:3,tool_calls:5,tool_rounds:3,complete:true},
    ],
    has_more:false,reset:false,available:true,generation:'g',native_id:'claude-native',
    session_active:true,session_status:'running',runtime:{state:'idle'},interaction:null,
  } as unknown as ConversationPage);
  render(<QueryClientProvider client={client}><SessionConversation session={session} active onRaw={()=>{}}/></QueryClientProvider>);
  await waitFor(()=>expect(Socket.latest?.onmessage).toBeTruthy());
  const progress=await screen.findByLabelText('Claude 进展');
  const header=progress.querySelector('.session-chat-progress-toggle')!;
  expect(header).toHaveTextContent('4 steps');
  const statistics=progress.querySelector('footer .session-chat-message-statistics');
  expect(statistics).toHaveTextContent('4.2K (—)｜总输入 3.8K｜—｜—｜400 · 3 rounds | 5 calls');
  expect(statistics).toHaveAttribute('title',expect.stringContaining('total input 3,800'));
  expect(header).not.toHaveTextContent('— rounds | — calls');
  expect(within(progress).getByText('Check the result')).toBeInTheDocument();
  expect(screen.getByText('Done')).toBeVisible();
});

it.each(['claude','codex'] as const)('keeps %s progress on the same clock across delayed statistics and interruptions',async agent=>{
  const current={...session,cli_type:agent,codex_session_id:agent==='codex'?'native':null,claude_session_id:agent==='claude'?'native':null};
  const {container}=await renderSnapshot(current,[],'previous');
  const now=Date.now();
  const at=(seconds:number)=>new Date(now+seconds*1000).toISOString();
  const input={...failedInput,timestamp:at(-148)};
  const step={id:'first',role:'assistant',phase:'commentary',text:'First progress',timestamp:at(-70),turn_id:'turn'};
  const second={...step,id:'second',text:'Second progress',timestamp:at(-22)};
  const snapshot={type:'snapshot',busy:true,stage:'tools',turn_id:'turn',started_at:at(-148),messages:[input,step,second],
    activities:[{id:'tool',turn_id:'turn',after_message_id:second.id,label:'checking',status:'running',started_at:at(-20)}]};
  const emit=(value:unknown)=>act(()=>Socket.latest.emit(value));
  emit(snapshot);
  const heading=container.querySelector('summary.session-chat-progress-toggle')!;
  expect(heading).toHaveTextContent(/Elapsed: 2m 2[78]s/);
  const segment={id:'late',tokens:null,requests:1,tool_calls:1,tool_rounds:1,complete:true,
    start_at:at(-32),last_request_at:at(-5),end_at:null,end_reason:null,elapsed_ms:null};
  const sendStats=(part:unknown,revision:number)=>emit({type:'statistics',native_id:'native',statistics:[
    {...segment,message_id:second.id,sequence:3,turn_id:'turn',segment:part,revision}]});
  sendStats(segment,1);
  expect(heading).toHaveTextContent(/Elapsed: 2m 2[78]s/);
  expect(heading.querySelector('time')).toHaveAttribute('datetime',at(-5));
  expect(heading.querySelector('time')).toHaveAttribute('title',expect.stringContaining('最近一次请求时间'));
  expect(container.querySelector('.session-chat-progress-pending')).toHaveTextContent(/Elapsed: 2[12]s/);
  sendStats({...segment,end_reason:'interrupted',end_at:at(0),elapsed_ms:32000},2);
  emit({...snapshot,busy:false,stage:'idle',activities:[]});
  expect(heading).toHaveTextContent('Elapsed: 2m 28s');
  expect(heading).toHaveTextContent('Interrupted');
});

const link = '11111111-1111-4111-8111-111111111111';
const reply = '67f64d6d-5af2-4d8f-93be-42d985acf79c';
const receipt = `[OctoAlly 远程实例 · result · link_id=${link} · t1 · reply_to=${reply}]\n仅作为远端回执或信息处理，不要自动回信。\n验收通过，服务正常。\n\n**已同步**`;
it.each(['freehand','codex','claude','opencode','deepseek','pi'])('renders remote receipts as a compact card in %s',async agent=>{
  const descriptor=sessionAgent({agent_id:agent});
  const current={...session,cli_type:agent,claude_session_id:null,native_session_id:'native',
    agent:{...descriptor,sessionHost:'managed' as const,capabilities:{...descriptor.capabilities,history:true,stream:true}}};
  await renderSnapshot(current,[
    {id:'remote',role:'user',text:receipt,timestamp:'2026-12-31T12:11:17Z'},
  ]);
  const card=await screen.findByRole('button',{name:/远程回执.*t1.*验收通过/});
  expect(card).not.toHaveTextContent(/link_id|reply_to|自动回信|\*\*/);
  fireEvent.click(card);
  const dialog=screen.getByRole('dialog',{name:'远程回执 · t1'});
  expect(within(dialog).getByText('已同步').tagName).toBe('STRONG');
  expect(within(dialog).getByText('消息信息')).toBeVisible();
  fireEvent.click(within(dialog).getByText('消息信息'));
  expect(dialog).toHaveTextContent(link);
  expect(dialog).toHaveTextContent(reply);
});
it('keeps incomplete remote headers, quoted text and assistant examples out of remote cards',async()=>{
  await renderSnapshot(session,[
    {id:'bad',role:'user',text:receipt.replace('仅作为','示例：仅作为'),timestamp:null},
    {id:'example',role:'assistant',text:receipt,phase:'final',timestamp:null},
    {id:'quoted',role:'user',text:'这段是示例\n'+receipt,timestamp:null},
  ]);
  await waitFor(()=>expect(document.querySelector('[data-chat-message-id="bad"]')).toBeTruthy());
  expect(screen.queryByRole('button',{name:/远程回执/})).toBeNull();
});
it('separates the remote task prompt from its routing instructions',async()=>{
  const task=`[OctoAlly 远程实例 · task · link_id=${link} · Mac · 开发]\n请核对本机权限和任务范围，完成后用 agents.remote_send 回传脱敏结果，intent=result，reply_to=${reply}，使用新的 request_id。\n核对运行版本`;
  const row={id:'task',role:'user',text:task,timestamp:null} as const;
  expect(readableText(row)).toBe('核对运行版本');
  await renderSnapshot(session,[row]);
  const card=await screen.findByRole('button',{name:/远程任务.*Mac · 开发.*核对运行版本/});
  expect(card).not.toHaveTextContent('agents.remote_send');
  fireEvent.click(card);
  expect(screen.getByRole('dialog',{name:'远程任务 · Mac · 开发'})).toHaveTextContent('任务编号 '+reply);
});
