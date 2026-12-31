import { ReadingToolButton } from './ReadingToolButton';
import {conversationOutline,type ConversationOutlineItem} from '../lib/reading-index';
import {ReadingDialog,type ReadingScope,type ReadingPanel} from './ReadingDialog';
import {memo,useEffect,useId,useLayoutEffect,useMemo,useRef,useState,type RefObject,type ReactNode} from 'react';
import {WorkTracking} from './WorkTracking';
import {ListChecks,ChevronDown,ChevronUp,FolderOpen,ListTree,Search} from 'lucide-react';

import type {ConversationMessage} from '../lib/api';

function conversationNode(area: HTMLElement | null, id: string) {
  return [...(area?.querySelectorAll<HTMLElement>('[data-chat-message-id]') ?? [])]
    .find(node => node.dataset.chatMessageId === id) ?? null;
}

function jumpToConversationNode(area: HTMLElement | null, node: HTMLElement | null, onNavigate: () => void) {
  if (!area || !node) return;
  onNavigate();
  for (let parent = node.parentElement; parent && parent !== area; parent = parent.parentElement)
    if (parent instanceof HTMLDetailsElement) parent.open = true;
  const top = area.scrollTop + node.getBoundingClientRect().top - area.getBoundingClientRect().top - 20;
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  area.scrollTo({ top: Math.max(0, top), behavior: reducedMotion ? 'auto' : 'smooth' });
}


const readingPanels = {
  search: { name: '搜索对话', action: '搜索对话', icon: Search },
  artifacts: { name: '交付物索引', action: '交付物索引', icon: FolderOpen },
  outline: { name: '章节目录', action: '固定章节目录', icon: ListTree },
} as const;
export function ConversationReadingWorkspace({ scope,enabled, phone, active, messages, scroll, hasMore, loadingOlder, onLoadOlder, onNavigate, actions, usage, context, children }: {
  scope?:ReadingScope;enabled: boolean; phone?: boolean; active: boolean; messages: ConversationMessage[]; scroll: RefObject<HTMLDivElement | null>;
  hasMore: boolean; loadingOlder: boolean; onLoadOlder: () => Promise<boolean | undefined>; onNavigate: () => void;
  actions?: ReactNode; usage?: ReactNode; context?: ReactNode; children: ReactNode;
}) {
  const [panel, setPanel] = useState<ReadingPanel | null>(null);
  const [tracking,setTracking]=useState<string>();
  if (tracking !== undefined && (!active || !enabled || tracking !== scope?.id)) setTracking(undefined);
  if (panel && (!active || !enabled)) setPanel(null);
  const controls=useRef<HTMLDivElement>(null);
  const [revision,refresh]=useState(0);
  const state=useRef({hasMore,loadingOlder,onLoadOlder});
  useLayoutEffect(() => {
    state.current = {hasMore, loadingOlder, onLoadOlder};
  }, [hasMore, loadingOlder, onLoadOlder]);
  const current=useRef(0);
  useEffect(()=>{
    const root=scroll.current;
    if(!active||!enabled||!root||!panel)return;
    const observer=new MutationObserver(()=>refresh(v=>v+1));
    if(panel==='artifacts')observer.observe(root,{subtree:true,childList:true,attributeFilter:['disabled','data-chat-artifact']});
    return ()=>{current.current++;observer.disconnect()};
  },[panel,active,enabled,scroll]);
  function close(){
    current.current++;
    controls.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    setPanel(null);
  }
  async function jump(id:string,target?:HTMLElement,heading?:string){
    const request=++current.current;
    const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
    let waits=0;
    for(let page=0;page<320&&current.current===request;){
      const area=scroll.current;
      if(!area)return false;
      const message=conversationNode(area,id);
      if(message){
        const section=heading&&[...message.querySelectorAll<HTMLElement>('[data-chat-heading]')].find(h=>h.textContent?.trim()===heading);
        const node=target?.isConnected?target:section||message;
        area.querySelector('[data-reading-focus]')?.removeAttribute('data-reading-focus');
        node.dataset.readingFocus='true';
        jumpToConversationNode(area,node,onNavigate);
        return true;
      }
      if(state.current.loadingOlder||!state.current.hasMore){
        if(++waits>120)return false;
        await frame();continue;
      }
      if(!await state.current.onLoadOlder())return false;
      page++;waits=0;
      await frame();await frame();
    }
    return false;
  }
  const [mobileSection, setMobileSection] = useState<'tools' | 'usage'>();
  const toolbar = (enabled || actions || usage || context) && <div className="conversation-reading-toolbar" data-section={mobileSection}>
      {(enabled || actions) && <button type="button" className="conversation-mobile-toggle"
        aria-expanded={mobileSection === 'tools'} onClick={() => setMobileSection(mobileSection === 'tools' ? undefined : 'tools')}>
        对话工具<ChevronDown size={14} />
      </button>}
      {usage && <button type="button" className="conversation-mobile-toggle"
        aria-expanded={mobileSection === 'usage'} onClick={() => setMobileSection(mobileSection === 'usage' ? undefined : 'usage')}>
        账号用量<ChevronDown size={14} />
      </button>}
      {(enabled || actions) && <div ref={controls} className="conversation-reading-actions" role="group" aria-label="对话阅读工具">
        {enabled && (Object.keys(readingPanels) as ReadingPanel[]).map(kind => {
          const { action, icon: Icon } = readingPanels[kind];
          return <ReadingToolButton key={kind} aria-pressed={panel === kind} aria-haspopup="dialog"
            aria-label={action} onClick={() => {

              setPanel(value => value === kind ? null : kind);
            }}><Icon size={14} aria-hidden="true" /></ReadingToolButton>;
        })}
        {enabled && scope?.owner && <ReadingToolButton aria-label="任务跟踪" aria-haspopup="dialog"
          aria-pressed={tracking===scope.id} onClick={()=>{setPanel(null);setTracking(scope.id);}}>
          <ListChecks size={14} aria-hidden="true" />
        </ReadingToolButton>}
        {actions}
      </div>}
      {usage}
      {context}
    </div>;

  return <>
    {!phone && toolbar}
    <div className="conversation-reading-layout">
      <div className="conversation-reading-main">
        {children}
        {phone && enabled && active && messages.length > 0 && <PhoneReadingRail scroll={scroll}
          onNavigate={onNavigate} expanded={panel === 'outline'} open={() => setPanel('outline')} />}
        {!phone && enabled && <ConversationNavigator messages={messages} scroll={scroll} active={active}
          hasMore={hasMore} loadingOlder={loadingOlder} onLoadOlder={onLoadOlder} onNavigate={onNavigate} />}
      </div>
      {active && enabled && scope?.owner && scope.id===tracking &&
        <WorkTracking session={tracking} onClose={()=>setTracking(undefined)} />}
      {enabled&&panel&&active&&<ReadingDialog key={panel} panel={panel} scope={scope} scroll={scroll} messages={messages}
        revision={revision} jump={jump} onClose={close}/>}
    </div>
  </>;
}

function PhoneReadingRail({scroll, onNavigate, expanded, open}: {
  scroll: RefObject<HTMLDivElement | null>; onNavigate: () => void; expanded: boolean; open: () => void;
}) {
  const slider = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const area = scroll.current, rail = slider.current;
    if (!area || !rail) return;
    // A long single answer needs continuous navigation too. Mirror the actual
    // scroll range without rebuilding the message index on every touch move.
    const sync = () => {
      const range = area.scrollHeight - area.clientHeight;
      rail.hidden = range <= 0;
      rail.valueAsNumber = range > 0 ? 100 * area.scrollTop / range : 0;
    };
    sync();
    area.addEventListener('scroll', sync, {passive:true});
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    observer?.observe(area);
    if (area.firstElementChild) observer?.observe(area.firstElementChild);
    return () => {
      area.removeEventListener('scroll', sync);
      observer?.disconnect();
    };
  }, [scroll]);
  return <nav className="conversation-phone-rail" aria-label="对话目录">
    <button type="button" aria-label={readingPanels.outline.name} aria-haspopup="dialog" aria-expanded={expanded} onClick={open}>
      <ChevronUp size={13} aria-hidden="true" />
    </button>
    <input ref={slider} type="range" aria-label="对话阅读位置" aria-orientation="vertical" min={0} max={100} step="any"
      onInput={event => {
        const area = scroll.current;
        if (!area) return;
        const range = area.scrollHeight - area.clientHeight;
        const top = range * event.currentTarget.valueAsNumber / 100;
        if (range - top > 2) onNavigate();
        area.scrollTo({top, behavior: 'instant'});
      }} />
  </nav>;
}

export const ConversationNavigator=memo(function ConversationNavigator({messages,scroll,active,hasMore,loadingOlder,onLoadOlder,onNavigate}:{
  messages:ConversationMessage[];scroll:RefObject<HTMLDivElement|null>;active:boolean;hasMore:boolean;loadingOlder:boolean;onLoadOlder:()=>void;onNavigate:()=>void;
}) {
  // Rail previews have a bounded vocabulary; later stream chunks do not rebuild
  // hundreds of marks just because the answer's trailing text grew.
  const signature=useMemo(()=>JSON.stringify(conversationOutline(messages)),[messages]);
  const items=useMemo(()=>JSON.parse(signature) as ConversationOutlineItem[],[signature]);
  const [current,setCurrent]=useState<string|null>(null);
  const [preview,setPreview]=useState<{id:string;top:number;headings:Array<{id:string;text:string;level:number}>}|null>(null);
  const nav=useRef<HTMLElement>(null);const ladder=useRef<HTMLDivElement>(null);const hovering=useRef(false);const previewId=useId();
  function target(id:string) {return conversationNode(scroll.current,id);}
  useEffect(()=>{
    const area=scroll.current;if(!active||!area)return;
    let frame:number|null=null;
    const measure=()=>{
      frame=null;
      if(!items.length || area.scrollHeight-area.scrollTop-area.clientHeight<24){
        setCurrent(items.at(-1)?.id??null);
        return;
      }
      const top=area.getBoundingClientRect().top+48;
      const nodes=new Map<string,HTMLElement>();
      for(const node of area.querySelectorAll<HTMLElement>('[data-chat-message-id]')){
        const id=node.dataset.chatMessageId!;
        if(!nodes.has(id))nodes.set(id,node);
      }
      for(let i=items.length-1;i>=0;i--){
        const item=items[i],node=nodes.get(item.answers.at(-1)||item.id);
        const visible=node?.closest('details:not([open])')||node;
        if(visible && visible.getBoundingClientRect().top<=top){
          setCurrent(item.id);
          return;
        }
      }
      setCurrent(items[0].id);
    };
    const schedule=()=>{if(frame===null)frame=requestAnimationFrame(measure);};
    measure();area.addEventListener('scroll',schedule,{passive:true});
    const observer=typeof ResizeObserver==='undefined'?null:new ResizeObserver(schedule);const feed=area.firstElementChild;if(feed)observer?.observe(feed);
    return ()=>{area.removeEventListener('scroll',schedule);observer?.disconnect();if(frame!==null)cancelAnimationFrame(frame);};
  },[active,items,scroll]);
  useEffect(()=>{
    if(hovering.current || !current || !ladder.current)return;
    const mark=ladder.current.querySelector<HTMLElement>('[aria-current="location"]');
    if(mark && (mark.offsetTop<ladder.current.scrollTop || mark.offsetTop>ladder.current.scrollTop+ladder.current.clientHeight-16))ladder.current.scrollTop=mark.offsetTop-ladder.current.clientHeight/2;
  },[current]);
  function show(item:ConversationOutlineItem,button:HTMLButtonElement) {
    const headings=item.answers.flatMap(id=>[...(target(id)?.querySelectorAll<HTMLElement>('[data-chat-heading]')||[])].map(node=>({id:node.id,text:node.textContent||'',level:Number(node.dataset.chatHeading)})));
    const bounds=nav.current?.getBoundingClientRect();const area=scroll.current?.getBoundingClientRect();
    const top=button.getBoundingClientRect().top-(bounds?.top||0);
    const height=Math.min(420,Math.max(96,(area?.height||420)-16));
    setPreview({id:item.id,top:Math.max((area?.top||0)-(bounds?.top||0)+8,Math.min(top,(area?.bottom||innerHeight)-(bounds?.top||0)-height-8)),headings});
  }
  function jump(node:HTMLElement|null) {
    jumpToConversationNode(scroll.current, node, onNavigate);
    setPreview(null);
  }
  const item=items.find(entry=>entry.id===preview?.id);
  if(items.length<2&&!hasMore)return null;
  return <nav ref={nav} className="conversation-navigator" aria-label="对话目录" onPointerEnter={()=>{hovering.current=true;}} onPointerLeave={()=>{hovering.current=false;setPreview(null);}} onKeyDown={event=>{if(event.key==='Escape')setPreview(null);}}>
    {hasMore && <button className="conversation-older-mark" title="加载更早对话" aria-label="目录加载更早对话" disabled={loadingOlder} onClick={onLoadOlder}><ChevronUp size={13}/></button>}
    <div className="conversation-navigator-scroll" ref={ladder}>{items.map((entry,index)=><button key={entry.id} className="conversation-nav-mark" aria-label={`跳转到第 ${index+1} 段对话：${entry.prompt}`} aria-current={current===entry.id?'location':undefined} aria-haspopup="dialog" aria-expanded={preview?.id===entry.id} data-streaming={entry.streaming}
      onPointerEnter={event=>show(entry,event.currentTarget)} onFocus={event=>show(entry,event.currentTarget)} onBlur={event=>{if(!nav.current?.contains(event.relatedTarget))setPreview(null);}}
      onClick={()=>jump(target(entry.answers.at(-1)||entry.id))}><span/></button>)}</div>
    {item && preview && <div className="conversation-nav-preview" style={{top:preview.top}} role="dialog" aria-label="对话预览" id={previewId}><div className="conversation-nav-preview-content" style={{maxHeight:Math.min(394,Math.max(64,(scroll.current?.clientHeight||316)-42)),overflowY:'auto',overflowX:'hidden'}}>
      {item.question&&<div className="conversation-nav-title conversation-nav-question-label">你的问题</div>}
      {item.question&&<button className="conversation-nav-question" onClick={()=>jump(target(item.id))}>{item.question}</button>}
      <div className="conversation-nav-title">Agent 输出</div>
      <button className="conversation-nav-response" disabled={!item.answers.length} onClick={()=>jump(target(item.answers.at(-1)||item.id))}>{item.response||'Agent 尚未回复'}</button>
      {preview.headings.length>0 && <div className="conversation-nav-headings" aria-label="回复章节">{preview.headings.map(heading=><button key={heading.id} style={{paddingLeft:Math.min(heading.level-1,3)*8}} onClick={()=>jump([...(scroll.current?.querySelectorAll<HTMLElement>('[data-chat-heading]')||[])].find(node=>node.id===heading.id)||null)}>{heading.text}</button>)}</div>}
    </div></div>}
  </nav>;
});
