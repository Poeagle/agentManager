import {createRef} from 'react';
import {ReadingPalette} from '../src/components/ReadingDialog';
import {act,fireEvent,render,screen,within} from '@testing-library/react';
import {describe,expect,it,vi} from 'vitest';
import {conversationOutline} from '../src/lib/reading-index';
import {ConversationNavigator,ConversationReadingWorkspace} from '../src/components/ConversationReadingTools';
import type {ConversationMessage} from '../src/lib/api';

describe('conversation reading controls',()=>{
  it('opens an older deliverable in place by click or Enter without loading the source message',()=>{
    const open=vi.fn(),jump=vi.fn(),close=vi.fn();
    render(<ReadingPalette panel="artifacts" rows={[{
      id:'old',path:'/docs/report.md',name:'report.md',category:'文档',meta:'历史对话',message:'unloaded',open,
    }]} draft="" setDraft={vi.fn()} onClose={close} jump={jump} pending={false} problem="" retry={vi.fn()}/>);
    fireEvent.click(screen.getByRole('button',{name:'report.md'}));
    expect(open).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole('searchbox'),{key:'Enter'});
    expect(open).toHaveBeenCalledTimes(2);
    expect(jump).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(screen.queryByText('正在定位原消息…')).toBeNull();
  });

  it('shows the hovered reading action and dismisses the label without opening a panel',()=>{
    render(<ConversationReadingWorkspace enabled active messages={[]} scroll={createRef<HTMLDivElement>()}
      hasMore={false} loadingOlder={false} onLoadOlder={vi.fn()} onNavigate={vi.fn()}>{null}</ConversationReadingWorkspace>);
    for (const name of ['搜索对话','交付物索引','固定章节目录']) {
      const button = screen.getByRole('button',{name});
      fireEvent.pointerEnter(button, {pointerType:'mouse'});
      expect(screen.getByRole('tooltip')).toHaveTextContent(name);
      fireEvent.keyDown(document,{key:'Escape'});
      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(button).toHaveAttribute('aria-pressed','false');
      fireEvent.pointerLeave(button);
    }
  });
  it('keeps navigation without manual reading width controls',()=>{
    const scroll=createRef<HTMLDivElement>();
    render(<ConversationReadingWorkspace active enabled scroll={scroll} messages={[]}
      onNavigate={()=>{}} hasMore={false} loadingOlder={false} onLoadOlder={async()=>false}>
      <div ref={scroll}/>
    </ConversationReadingWorkspace>);
    expect(screen.getByRole('button',{name:'固定章节目录'})).toBeInTheDocument();
    expect(screen.queryByRole('separator',{name:/阅读宽度/,hidden:true})).not.toBeInTheDocument();
  });
  it('previews only sent messages and jumps to the picked occurrence even when text repeats',()=>{
    const area=document.createElement('div');
    const messages:ConversationMessage[]=[
      {id:'q',role:'user',text:'怎么做？',timestamp:null},
      {id:'a',role:'assistant',text:'## 示例',timestamp:null},
      {id:'task',role:'user',text:'自动巡检',input_source:{kind:'scheduled',label:'巡检'},timestamp:null},
      {id:'q2',role:'user',text:'继续',timestamp:null},
      {id:'q3',role:'user',text:'继续',timestamp:null},
    ];
    area.innerHTML=messages.map(m=>`<article data-chat-message-id="${m.id}">${m.role==='assistant'?'<h2 data-chat-heading="2">示例</h2>':m.text}</article>`).join('');
    Object.defineProperties(area,{scrollHeight:{value:2400},clientHeight:{value:400}});
    area.scrollTo=vi.fn();
    [...area.children].forEach((node,i)=>{node.getBoundingClientRect=()=>new DOMRect(0,i*225,100,20);});
    const navigate=vi.fn();
    render(<ConversationReadingWorkspace phone enabled active scroll={{current:area}} messages={messages}
      onNavigate={navigate} hasMore={false} loadingOlder={false} onLoadOlder={async()=>false}>{null}</ConversationReadingWorkspace>);
    const rail=screen.getByRole('slider');
    rail.getBoundingClientRect=()=>new DOMRect(0,0,30,300);
    rail.setPointerCapture=vi.fn();
    expect(rail).toHaveAttribute('aria-valuemax','3');
    expect(rail).toHaveAttribute('aria-valuetext','怎么做？');
    fireEvent.pointerDown(rail,{clientY:10,pointerId:1});
    fireEvent.pointerMove(rail,{clientY:160,pointerId:1});
    expect(rail).toHaveAttribute('aria-valuetext','继续');
    expect(rail).toHaveTextContent('怎么做？继续继续');
    fireEvent.pointerCancel(rail,{pointerId:1});
    expect(rail).toHaveAttribute('aria-valuetext','怎么做？');
    fireEvent.pointerDown(rail,{clientY:10,pointerId:2});
    fireEvent.pointerMove(rail,{clientY:290,pointerId:2});
    expect(area.scrollTo).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.pointerUp(rail,{clientY:290,pointerId:2});
    expect(area.scrollTo).toHaveBeenCalledTimes(1);
    expect(area.scrollTo).toHaveBeenCalledWith(expect.objectContaining({top:880}));
    expect(navigate).toHaveBeenCalledOnce();
  });
  it('never adds reply headings to the phone rail, even while streaming',async()=>{
    const area=document.createElement('div');
    area.innerHTML='<article data-chat-message-id="a"><h2 data-chat-heading="2">开头</h2></article>';
    const reply:ConversationMessage={id:'a',role:'assistant',text:'## 开头',timestamp:null,streaming:true};
    const workspace=(messages:ConversationMessage[])=><ConversationReadingWorkspace phone enabled active scroll={{current:area}} messages={messages}
      onNavigate={vi.fn()} hasMore={false} loadingOlder={false} onLoadOlder={async()=>false}>{null}</ConversationReadingWorkspace>;
    const view=render(workspace([reply]));
    expect(screen.queryByRole('slider')).toBeNull();
    area.insertAdjacentHTML('afterbegin','<article data-chat-message-id="q">看方法</article>');
    view.rerender(workspace([{id:'q',role:'user',text:'看方法',timestamp:null},reply]));
    const rail=screen.getByRole('slider');
    await act(async()=>{area.lastElementChild!.insertAdjacentHTML('beforeend','<h2 data-chat-heading="2">结论</h2>');});
    expect(rail).toHaveAttribute('aria-valuetext','看方法');
    expect(rail).toHaveAttribute('aria-valuemax','1');
  });
  it('keeps replies, quotes and automated inputs out of the phone message list and search',()=>{
    const messages:ConversationMessage[]=[
      {id:'early',role:'assistant',text:'早期回复',timestamp:null},
      {id:'q',role:'user',text:'<agentmanager_quote>\n引用自 Agent 的原消息 "early"\n> 早期回复\n</agentmanager_quote>\n\n怎么做？',timestamp:null},
      {id:'a',role:'assistant',text:'## 示例\n回复摘要',timestamp:null},
      {id:'task',role:'user',text:'自动巡检',input_source:{kind:'scheduled',label:'巡检'},timestamp:null},
      {id:'handoff',role:'user',text:'代办',input_source:{kind:'agent_handoff',label:'转发'},timestamp:null},
      {id:'q2',role:'user',text:'回复你的提问：选择方案',question_replies:[{question_id:'id',question:'选择方案',answer:'第二种'}],timestamp:null},
    ];
    const scroll=createRef<HTMLDivElement>();
    render(<ConversationReadingWorkspace phone enabled active scroll={scroll} messages={messages}
      onNavigate={vi.fn()} hasMore={false} loadingOlder={false} onLoadOlder={async()=>false}>
      <div ref={scroll}>{messages.map(m=><article key={m.id} data-chat-message-id={m.id}/>)}</div>
    </ConversationReadingWorkspace>);
    fireEvent.click(within(screen.getByRole('navigation')).getByRole('button'));
    const dialog=within(screen.getByRole('dialog'));
    expect(dialog.getByRole('status')).toHaveTextContent('共 2 项');
    expect(dialog.getByRole('button',{name:'第二种'})).toBeInTheDocument();
    expect(dialog.getByRole('button',{name:'怎么做？'})).toBeInTheDocument();
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/回复摘要|早期回复|示例|巡检|代办|选择方案/);
    fireEvent.change(dialog.getByRole('searchbox'),{target:{value:'示例'}});
    expect(dialog.getByRole('status')).toHaveTextContent('找到 0 项');
  });
  it('finds a previous session input and loads its original anchor only when selected',async()=>{
    const history=vi.spyOn(api.agent,'previousConversations').mockResolvedValue({state:'ready',before:null,rows:[
      {id:'first',kind:'user',timestamp:null,text:'最初的需求'},
      {id:'reply',kind:'final',timestamp:null,text:'## 旧标题'},
    ]});
    const scroll=createRef<HTMLDivElement>();
    const load=vi.fn(async()=>{
      scroll.current!.insertAdjacentHTML('afterbegin','<article data-chat-message-id="archive-first"/>');
      return true;
    });
    try {
      render(<ConversationReadingWorkspace phone enabled active scroll={scroll} hasMore loadingOlder={false}
        scope={{id:'work',project:'project',owner:true,native:'current'}} onNavigate={vi.fn()} onLoadOlder={load}
        messages={[{id:'last',role:'assistant',text:'当前回复',timestamp:null}]}>
        <div ref={scroll}><article data-chat-message-id="last"/></div>
      </ConversationReadingWorkspace>);
      scroll.current!.scrollTo=vi.fn();
      fireEvent.click(screen.getByRole('button',{name:'我的消息'}));
      const original=await screen.findByRole('button',{name:'最初的需求'});
      expect(screen.getByRole('dialog')).not.toHaveTextContent(/当前回复|旧标题/);
      expect(load).not.toHaveBeenCalled();
      fireEvent.click(original);
      await vi.waitFor(()=>expect(screen.queryByRole('dialog')).toBeNull());
      expect(load).toHaveBeenCalledOnce();
      expect(scroll.current!.querySelector('[data-reading-focus]')).toHaveAttribute('data-chat-message-id','archive-first');
    } finally {history.mockRestore();}
  });
  it('measures a long conversation with one DOM scan and skips the scan at the bottom',()=>{
    const area=document.createElement('div');
    const messages:ConversationMessage[]=Array.from({length:100},(_,i)=>({id:String(i),role:'user',text:'提问 '+i,timestamp:null}));
    area.innerHTML=messages.map(({id})=>'<article data-chat-message-id="'+id+'"></article>').join('');
    Object.defineProperty(area,'scrollHeight',{value:2000});
    [...area.children].forEach((node,i)=>{node.getBoundingClientRect=()=>new DOMRect(0,i*20,100,20);});
    const scan=vi.spyOn(area,'querySelectorAll');
    const scroll={current:area};
    const nav=(active:boolean)=><ConversationNavigator scroll={scroll} messages={messages} active={active} onNavigate={()=>{}}/>;
    const view=render(nav(true));
    expect(screen.getByRole('button',{name:/第 3 段对话/})).toHaveAttribute('aria-current','location');
    expect(scan).toHaveBeenCalledTimes(1);
    view.rerender(nav(false));area.scrollTop=1990;
    view.rerender(nav(true));
    expect(screen.getByRole('button',{name:/第 100 段对话/})).toHaveAttribute('aria-current','location');
    expect(scan).toHaveBeenCalledTimes(1);
  });
  it('highlights the user question above agent output and navigates to the exact anchor',()=>{
    const messages:ConversationMessage[]=[{id:'u1',role:'user',text:'先分析项目',timestamp:null},{id:'a1',role:'assistant',text:'## 结构\n项目说明',timestamp:null},{id:'u2',role:'user',text:'再看部署',timestamp:null},{id:'a2',role:'assistant',text:'部署方式',timestamp:null}];
    const outline=conversationOutline(messages);expect(outline.map(item=>item.answers)).toEqual([['a1'],['a2']]);
    const scroll=createRef<HTMLDivElement>();const navigate=vi.fn();const scrollTo=vi.fn();
    render(<><div ref={scroll}><article data-chat-message-id="u1">first</article><article data-chat-message-id="a1"><h2 id="structure" data-chat-heading="2">结构</h2></article><article data-chat-message-id="u2">second</article></div><ConversationNavigator messages={messages} scroll={scroll} active hasMore={false} loadingOlder={false} onLoadOlder={()=>{}} onNavigate={navigate}/></>);
    scroll.current!.scrollTo=scrollTo;
    const mark=screen.getByRole('button',{name:'跳转到第 1 段对话：先分析项目'});fireEvent.focus(mark);
    expect(screen.getByRole('dialog',{name:'对话预览'})).toHaveTextContent('项目说明');expect(screen.getByRole('dialog',{name:'对话预览'})).toHaveTextContent('先分析项目');expect(screen.getByRole('button',{name:'先分析项目',exact:true})).toHaveClass('conversation-nav-question');fireEvent.click(screen.getByRole('button',{name:'先分析项目',exact:true}));expect(navigate).toHaveBeenCalledOnce();fireEvent.focus(mark);fireEvent.click(screen.getByRole('button',{name:'结构',exact:true}));
    expect(navigate).toHaveBeenCalledTimes(2);expect(scrollTo).toHaveBeenCalled();
  });
  it('jumps to the agent reply and never substitutes a pending question for output',()=>{
    const messages:ConversationMessage[]=[{id:'u1',role:'user',text:'用户的问题',timestamp:null},{id:'a1',role:'assistant',text:'Agent 的回答',timestamp:null},{id:'u2',role:'user',text:'还没答的问题',timestamp:null}];
    const scroll=createRef<HTMLDivElement>(),scrollTo=vi.fn();
    render(<><div ref={scroll}><article data-chat-message-id="u1"/><details><summary>进展</summary><article data-chat-message-id="a1"/></details><article data-chat-message-id="u2"/></div><ConversationNavigator messages={messages} scroll={scroll} active hasMore={false} loadingOlder={false} onLoadOlder={()=>{}} onNavigate={()=>{}}/></>);
    scroll.current!.scrollTo=scrollTo;
    const answer=scroll.current!.querySelector<HTMLElement>('[data-chat-message-id="a1"]')!;answer.getBoundingClientRect=()=>({top:200,bottom:240,height:40,left:0,right:100,width:100,x:0,y:200,toJSON:()=>({})});
    fireEvent.click(screen.getByRole('button',{name:'跳转到第 1 段对话：用户的问题'}));expect(scroll.current!.querySelector('details')?.open).toBe(true);expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({top:180}));
    fireEvent.focus(screen.getByRole('button',{name:'跳转到第 2 段对话：还没答的问题'}));const preview=screen.getByRole('dialog',{name:'对话预览'});expect(preview).toHaveTextContent('Agent 尚未回复');expect(preview).toHaveTextContent('还没答的问题');
  });

});

import {readableText,readingMatch,searchTerms} from '../src/lib/reading-index';

it('strips handoffs and old brief payloads and keeps the actual question',()=>{
  expect(readableText({role:'user',timestamp:null,id:'q',text:'[Agent Manager handoff · source_tab_id=aa-b · message_id=123]\n以下是上一会话的记录节选，仅供参考：\n<agentmanager_brief_context>{}</agentmanager_brief_context>\n当前需求：部署验收'})).toBe('部署验收');
});
it('ranks phrases before unordered keywords and bounded fuzzy matches',()=>{
  const terms=searchTerms('部署报告');
  expect(readingMatch('部署报告',terms)?.rank).toBe(0);
  expect(readingMatch('发布部署验收报告',terms)?.rank).toBe(3);
  expect(readingMatch('报告 · 部署 AI',searchTerms('ai 部署'))?.rank).toBe(2);
  expect(readingMatch('部署'+'。'.repeat(50)+'报告',terms)).toBeNull();
});

import {api,type ConversationPage} from '../src/lib/api';
import {filePages,messagePages} from '../src/lib/reading-pages';

it('searches the latest page, earlier messages and previous sessions with their original navigation IDs',async()=>{
  const scope={id:'work',project:'project',owner:true};
  const signal=new AbortController().signal;
  const page=(id:string,more:boolean)=>({
    messages:[{id,text:id,role:'user',timestamp:null}],has_more:more,reset:false,native_id:'bound',generation:'one'
  } as ConversationPage);
  const read=vi.spyOn(api.agent,'conversation').mockResolvedValueOnce(page('current',true)).mockResolvedValueOnce(page('early',false));
  const archive=vi.spyOn(api.agent,'previousConversations').mockResolvedValueOnce({state:'ready',before:'end-1',rows:[
    {id:'end-2',kind:'brief',timestamp:null},{id:'prior',kind:'user',timestamp:null,text:'第一轮'}
  ]}).mockResolvedValueOnce({state:'ready',before:null,rows:[{id:'old',kind:'final',text:'已交付',timestamp:null}]});
  try{
    const ids:string[]=[];
    for await(const part of messagePages(scope,signal,true))ids.push(...part.messages.map(m=>m.id));
    expect(ids).toEqual(['current','early','archive-prior','archive-old']);
    expect(read.mock.calls[0][1]).not.toHaveProperty('before');
    expect(read.mock.calls[1][1]?.before).toBe('current');
    expect(archive.mock.calls[1][2]).toBe('end-1');
  }finally{read.mockRestore();archive.mockRestore()}
});

it('never enumerates owner-only files or archived turns for a shared agent and stops on cancellation',async()=>{
  const scope={id:'shared',project:'project',native:'native',owner:false};
  const abort=new AbortController();
  const files=vi.spyOn(api.agent,'artifacts');
  const archive=vi.spyOn(api.agent,'previousConversations');
  const history=vi.spyOn(api.agent,'conversation');
  try{
    expect((await filePages(scope,abort.signal).next()).done).toBe(true);
    expect((await messagePages(scope,abort.signal).next()).done).toBe(true);
    abort.abort();
    expect((await messagePages({...scope,owner:true},abort.signal,true).next()).done).toBe(true);
    expect(files).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
  }finally{files.mockRestore();archive.mockRestore();history.mockRestore()}
});

it('scopes the global scan before collecting results and keeps files reachable beyond 2000 matches',async()=>{
  const {GlobalSearch}=await import('../src/components/GlobalSearch');
  const sessions=[{id:'a',project_id:'p',created_by_user_id:'owner',cli_type:'codex',tab_name:'Fixture'}];
  const inventory=vi.spyOn(api.sessions,'list').mockResolvedValue({sessions} as any);
  const files=vi.spyOn(api.agent,'artifacts').mockResolvedValue({files:[{name:'needle.pdf',path:'/data/needle.pdf'}],directories:[]} as any);
  const history=vi.spyOn(api.agent,'searchHistory').mockResolvedValue({native:null,next:null,links:[],rows:Array.from({length:2000},(_,i)=>({id:String(i),kind:'user',timestamp:null,text:'needle',match:{rank:0,start:0,hits:[[0,6]]}}))});
  try{
    const view=render(<GlobalSearch initial="needle" user="owner" projects={[{id:'p',name:'project',path:'/data'}] as any} sessions={sessions as any} go={vi.fn()} onClose={vi.fn()}/>);
    fireEvent.click(screen.getByRole('button',{name:'对话'}));
    await screen.findByText(/匹配较多/);
    expect(files).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button',{name:'交付物'}));
    await screen.findByRole('button',{name:'needle.pdf'});
    fireEvent.click(screen.getByRole('button',{name:'项目'}));
    history.mockClear(); files.mockClear();
    await new Promise(resolve=>setTimeout(resolve,350));
    expect(history).not.toHaveBeenCalled();expect(files).not.toHaveBeenCalled();
    view.unmount();
  }finally{inventory.mockRestore();files.mockRestore();history.mockRestore();}
});

it('keeps manual search across projects without offering agent access grants',async()=>{
  const {GlobalSearch}=await import('../src/components/GlobalSearch');
  const projects=['p','q'].map(id=>({id,name:id,path:'/data/'+id}));
  const sessions=projects.map(({id})=>({id:'agent-'+id,project_id:id,created_by_user_id:'owner',mode:'session',cli_type:'codex'}));
  const inventory=vi.spyOn(api.sessions,'list').mockResolvedValue({sessions} as any);
  const history=vi.spyOn(api.agent,'searchHistory').mockImplementation(async id=>({
    native:null,next:null,links:[],rows:[{id:'same-id',kind:'user',timestamp:null,text:'查找 '+id,match:{rank:0,start:0,hits:[[0,2]]}}],
  }));
  try{
    const view=render(<GlobalSearch initial="from:me 查找" user="owner" projects={projects as any} sessions={[]} go={vi.fn()} onClose={vi.fn()}/>);
    for(const {id} of sessions)await screen.findByRole('button',{name:'查找 '+id});
    view.unmount();
    const {ReadingDialog}=await import('../src/components/ReadingDialog');
    render(<ReadingDialog panel="search" scope={{id:'agent-p',project:'p',owner:true}} messages={[]}
      scroll={createRef<HTMLDivElement>()} revision={0} onClose={vi.fn()} jump={vi.fn()}/>);
    expect(screen.getByRole('searchbox')).toBeVisible();
    expect(screen.queryByRole('button',{name:'回查授权'})).toBeNull();
  }finally{inventory.mockRestore();history.mockRestore();}
});
