import {automaticConversationContext} from '../lib/conversation-context';
import {memo,useEffect,useId,useMemo,useRef,useState,type RefObject,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {ChevronUp,ExternalLink,FolderOpen,ListTree,LocateFixed,Search,X} from 'lucide-react';
import {parseConversationInput} from '../lib/conversation-attachments';
import {parseBriefContext} from '../lib/conversation-brief-context';
import {formatConversationTimestamp} from '../lib/conversation-timing';
import type {ConversationMessage} from '../lib/api';

const DEFAULT_WIDTH=784;
export function readingWidth(preference:number|null,available:number) {
  const maximum=Math.max(0,available-(available>=760?144:32));
  return Math.min(maximum,Math.max(Math.min(480,maximum),preference??DEFAULT_WIDTH));
}

type ReadingWidthSettings = {
  root: RefObject<HTMLElement | null>;
  storageKey: string;
  fillByDefault?: boolean;
};

export function ConversationWidthHandles({root,scroll,active,storageKey,fillByDefault}:ReadingWidthSettings & {
  scroll:RefObject<HTMLDivElement|null>;active:boolean;
}) {
  const preference=useRef<number|null>(null);
  const [size,setSize]=useState(DEFAULT_WIDTH);
  const [maximum,setMaximum]=useState(DEFAULT_WIDTH);
  const gesture=useRef<{side:'left'|'right';origin:number;base:number;pointer:number;element:HTMLElement;latest:number;anchor:Element|null;offset:number}|null>(null);
  const frame=useRef<number|null>(null);
  const publish=useRef<(value:number|null)=>number>(()=>DEFAULT_WIDTH);
  const commit=useRef<(value:number|null)=>void>(()=>{});
  const cancel=useRef<()=>void>(()=>{});
  useEffect(()=>{
    const element=root.current;if(!element)return;
    try {const stored=localStorage.getItem(storageKey);const parsed=Number(stored);preference.current=stored!==null && Number.isFinite(parsed) && parsed>0?parsed:null;}catch{preference.current=null;}
    publish.current=(value)=>{
      const available=element.clientWidth;
      if(available<=0)return value??DEFAULT_WIDTH;
      const width=readingWidth(value ?? (fillByDefault ? available : null),available);
      const cssWidth=`${width}px`;
      if(element.style.getPropertyValue('--chat-reading-width')!==cssWidth)element.style.setProperty('--chat-reading-width',cssWidth);
      setSize(width);setMaximum(readingWidth(Number.MAX_SAFE_INTEGER,available));
      return width;
    };
    commit.current=value=>{preference.current=value;publish.current(value);try{if(value===null)localStorage.removeItem(storageKey);else localStorage.setItem(storageKey,String(value));}catch{/* Optional local preference. */}};
    cancel.current=()=>{
      if(frame.current!==null)cancelAnimationFrame(frame.current);frame.current=null;
      const current=gesture.current;gesture.current=null;
      if(!current)return;
      if(current.element.hasPointerCapture?.(current.pointer))current.element.releasePointerCapture(current.pointer);
      delete element.dataset.readingResize;publish.current(preference.current);
    };
    const resize=()=>{if(!gesture.current)publish.current(preference.current);};
    resize();const observer=typeof ResizeObserver==='undefined'?null:new ResizeObserver(resize);observer?.observe(element);
    window.addEventListener('resize',resize);window.addEventListener('blur',cancel.current);
    const onBlur=cancel.current;
    return ()=>{observer?.disconnect();window.removeEventListener('resize',resize);window.removeEventListener('blur',onBlur);cancel.current();};
  },[root,storageKey,fillByDefault]);
  useEffect(()=>{
    if(!active){cancel.current();return;}
    try{const stored=localStorage.getItem(storageKey);const value=Number(stored);preference.current=stored!==null && Number.isFinite(value) && value>0?value:null;}catch{/* Keep the in-memory preference when storage is unavailable. */}
    publish.current(preference.current);
  },[active,storageKey]);
  function apply() {
    frame.current=null;const current=gesture.current;if(!current)return;
    publish.current(current.base+(current.latest-current.origin)*(current.side==='right'?2:-2));
    if(current.anchor && scroll.current)scroll.current.scrollTop+=current.anchor.getBoundingClientRect().top-current.offset;
  }
  return <>{(['left','right'] as const).map(side=><div key={side} className={`conversation-width-handle ${side}`} role="separator" tabIndex={0}
    aria-label={side==='left'?'左侧阅读宽度':'右侧阅读宽度'} aria-orientation="vertical" aria-valuemin={Math.min(480,maximum)} aria-valuemax={Math.round(maximum)} aria-valuenow={Math.round(size)}
    title="拖动调整阅读宽度；双击恢复默认；方向键微调"
    onPointerDown={event=>{
      if(event.button!==0)return;event.preventDefault();
      const area=scroll.current;const top=area?.getBoundingClientRect().top??0;
      let anchor:Element|null=null;let distance=Infinity;
      for(const node of area?.querySelectorAll('.session-chat-message p, [data-chat-heading], .session-chat-user-text')||[]) {
        const rect=node.getBoundingClientRect();if(rect.bottom<top)continue;
        const candidate=Math.abs(rect.top-top);if(candidate<distance){distance=candidate;anchor=node;}
      }
      gesture.current={side,origin:event.clientX,base:size,pointer:event.pointerId,element:event.currentTarget,latest:event.clientX,anchor,offset:anchor?.getBoundingClientRect().top??0};
      event.currentTarget.setPointerCapture?.(event.pointerId);if(root.current)root.current.dataset.readingResize='true';
    }}
    onPointerMove={event=>{const current=gesture.current;if(!current||current.pointer!==event.pointerId)return;current.latest=event.clientX;if(frame.current===null)frame.current=requestAnimationFrame(apply);}}
    onPointerUp={event=>{
      const current=gesture.current;if(!current||current.pointer!==event.pointerId)return;
      current.latest=event.clientX;if(frame.current!==null)cancelAnimationFrame(frame.current);apply();
      gesture.current=null;if(event.currentTarget.hasPointerCapture?.(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);
      if(root.current)delete root.current.dataset.readingResize;
      if(current.origin!==current.latest)commit.current(readingWidth(current.base+(current.latest-current.origin)*(side==='right'?2:-2),root.current?.clientWidth??0));
    }}
    onPointerCancel={()=>cancel.current()} onLostPointerCapture={()=>{if(gesture.current)cancel.current();}}
    onDoubleClick={()=>commit.current(null)}
    onKeyDown={event=>{let next:number|null;if(event.key==='ArrowLeft')next=size-32;else if(event.key==='ArrowRight')next=size+32;else if(event.key==='Home')next=480;else if(event.key==='End')next=maximum;else if(event.key==='Enter')next=null;else return;event.preventDefault();commit.current(next===null?null:readingWidth(next,root.current?.clientWidth??0));}}
  ><span/></div>)}</>;
}

export interface ConversationOutlineItem {id:string;prompt:string;question:string;response:string;answers:string[];streaming:boolean}
function excerpt(text:string,limit:number) {return text.slice(0,limit*3).replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/[*_#>`~]/g,'').replace(/\s+/g,' ').trim().slice(0,limit);}
export function conversationOutline(messages:ConversationMessage[]):ConversationOutlineItem[] {
  const items:ConversationOutlineItem[]=[];
  for(const message of messages) {
    if(message.role==='user'&&automaticConversationContext(message.text))continue;
    if(message.role==='user'){
      const {text}=parseConversationInput(message.text);
      items.push({id:message.id,prompt:excerpt(text,140)||'未命名提问',question:text.slice(0,4000)||'附件提问',response:'',answers:[],streaming:false});
    }
    else {
      if(!items.length)items.push({id:message.id,prompt:'较早的回复',question:'',response:'',answers:[],streaming:false});
      const item=items[items.length-1];item.answers.push(message.id);item.streaming ||= !!message.streaming;
      if(message.text.trim())item.response=excerpt(message.text,200);
    }
  }
  return items;
}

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

type ReadingPanel = 'search' | 'artifacts' | 'outline';
const readingPanels = {
  search: { name: '搜索对话', action: '搜索对话', icon: Search },
  artifacts: { name: '交付物索引', action: '交付物索引', icon: FolderOpen },
  outline: { name: '章节目录', action: '固定章节目录', icon: ListTree },
} as const;
const searchBatchPages = 5;
const searchResultsPerPage = 40;

function searchConversation(messages: ConversationMessage[], query: string) {
  if (!query) return [];
  const needle = query.toLowerCase();
  return messages.flatMap(message => {
    if (message.queued || automaticConversationContext(message.text) || message.presentation) return [];
    const body = message.role === 'user'
      ? parseConversationInput(message.text).text.slice(parseBriefContext(message.text)?.prefixLength ?? 0)
      : message.content_blocks?.filter(block => block.type === 'text').map(block => block.text).join('\n') || message.text;
    const index = body.toLowerCase().indexOf(needle);
    if (index < 0) return [];
    const start = Math.max(0, index - 38), end = Math.min(body.length, index + query.length + 72);
    const preview = `${start ? '…' : ''}${body.slice(start, end).replace(/\s+/g, ' ')}${end < body.length ? '…' : ''}`;
    return [{ id: message.id, role: message.role, timestamp: message.timestamp, preview }];
  }).reverse();
}

type Artifact = { key: string; name: string; detail: string; node: HTMLElement; disabled: boolean };

function conversationArtifacts(area: HTMLElement) {
  const artifacts = new Map<string, Artifact>();
  const nodes = area.querySelectorAll<HTMLElement>('article.assistant[data-chat-message-id] [data-chat-artifact]');
  for (const node of nodes) {
    const value = node.dataset.chatArtifact!;
    const messageId = node.closest<HTMLElement>('[data-chat-message-id]')!.dataset.chatMessageId;
    const key = value ? `file:${value}` : `diagram:${messageId}:${artifacts.size}`;
    if (artifacts.has(key)) continue;
    artifacts.set(key, { key, name: node.dataset.chatArtifactName || value, detail: value, node, disabled: node instanceof HTMLButtonElement && node.disabled });
  }
  return [...artifacts.values()].reverse();
}

export function ConversationReadingWorkspace({ enabled, active, messages, scroll, hasMore, loadingOlder, onLoadOlder, onNavigate, width, actions, usage, context, toolbarHost, children }: {
  enabled: boolean; active: boolean; messages: ConversationMessage[]; scroll: RefObject<HTMLDivElement | null>;
  hasMore: boolean; loadingOlder: boolean; onLoadOlder: () => Promise<boolean | undefined>; onNavigate: () => void;
  width?: ReadingWidthSettings; actions?: ReactNode; usage?: ReactNode; context?: ReactNode; toolbarHost?: HTMLElement | null; children: ReactNode;
}) {
  const [panel, setPanel] = useState<ReadingPanel | null>(null);
  const [draft, setDraft] = useState('');
  const [query, setQuery] = useState('');
  const [remaining, setRemaining] = useState(0);
  const [limit, setLimit] = useState(searchResultsPerPage);
  const [scopeRevision, refreshScope] = useState(0);
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const controls = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const load = useRef(onLoadOlder);
  load.current = onLoadOlder;
  const panelId = useId();

  const results = useMemo(() => panel === 'search' ? searchConversation(messages, query) : [], [messages, panel, query]);
  const outline = useMemo(() => panel === 'outline' ? conversationOutline(messages) : [], [messages, panel]);

  useEffect(() => {
    if (!enabled || !active || panel !== 'search' || !query || !remaining || loadingOlder || !hasMore) return;
    const frame = requestAnimationFrame(() => {
      setRemaining(value => value - 1);
      void load.current().then(loaded => { if (!loaded) setRemaining(0); });
    });
    return () => cancelAnimationFrame(frame);
  }, [enabled, active, panel, query, remaining, loadingOlder, hasMore]);

  useEffect(() => {
    if (panel === 'search' && active) searchInput.current?.focus();
  }, [panel, active]);

  useEffect(() => {
    const area = scroll.current;
    if (!enabled || !active || !area || (panel !== 'artifacts' && panel !== 'outline')) return;
    let frame: number | undefined;
    const update = () => {
      frame = undefined;
      if (panel === 'artifacts') {
        const current = conversationArtifacts(area);
        setArtifacts(previous => current.length === previous.length && current.every((item, i) =>
          item.node === previous[i].node && item.key === previous[i].key && item.name === previous[i].name && item.disabled === previous[i].disabled) ? previous : current);
      } else refreshScope(value => value + 1);
    };
    update();
    const observer = new MutationObserver(() => { frame ??= requestAnimationFrame(update); });
    observer.observe(area, { subtree: true, childList: true, characterData: true, attributeFilter: ['disabled', 'data-chat-artifact', 'data-chat-artifact-name'] });
    // Renders may replace headings and references while a response streams.
    return () => { observer.disconnect(); if (frame != null) cancelAnimationFrame(frame); };
  }, [scroll, panel, enabled, active]);

  const headings = useMemo(() => {
    const byMessage = new Map<string, HTMLElement[]>();
    if (panel === 'outline') for (const node of scroll.current?.querySelectorAll<HTMLElement>('[data-chat-heading]') ?? []) {
      const id = node.closest<HTMLElement>('[data-chat-message-id]')?.dataset.chatMessageId;
      if (!id) continue;
      const group = byMessage.get(id) ?? [];
      group.push(node);
      byMessage.set(id, group);
    }
    return byMessage;
  }, [scroll, panel, outline, scopeRevision]);

  function jump(node: HTMLElement | null) {
    if (!node?.isConnected) return;
    const area = scroll.current;
    area?.querySelector('[data-reading-focus]')?.removeAttribute('data-reading-focus');
    node.dataset.readingFocus = 'true';
    jumpToConversationNode(area, node, onNavigate);
  }

  function close() {
    controls.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus();
    setPanel(null);
    setRemaining(0);
  }

  const toolbar = (enabled || actions || usage || context) && <div className="conversation-reading-toolbar">
      {(enabled || actions) && <div ref={controls} className="conversation-reading-actions" role="group" aria-label="对话阅读工具">
        {enabled && (Object.keys(readingPanels) as ReadingPanel[]).map(kind => {
          const { action, icon: Icon } = readingPanels[kind];
          return <button key={kind} type="button" aria-pressed={panel === kind} aria-controls={panel === kind ? panelId : undefined}
            aria-label={action} title={action} onClick={() => {
              setRemaining(0);
              setPanel(value => value === kind ? null : kind);
            }}><Icon size={14} aria-hidden="true" /></button>;
        })}
        {actions}
      </div>}
      {usage}
      {context}
    </div>;

  return <>
    {toolbarHost === undefined ? toolbar : toolbarHost && active && createPortal(toolbar, toolbarHost)}
    <div className="conversation-reading-layout" data-external-toolbar={toolbarHost ? '' : undefined} data-panel={enabled && panel ? panel : undefined}>
      <div className="conversation-reading-main">
        {children}
        {width && <ConversationWidthHandles {...width} scroll={scroll} active={active} />}
        {enabled && <ConversationNavigator messages={messages} scroll={scroll} active={active}
          hasMore={hasMore} loadingOlder={loadingOlder} onLoadOlder={onLoadOlder} onNavigate={onNavigate} />}
      </div>
      {enabled && panel && <aside id={panelId} className="conversation-reading-panel" aria-label={readingPanels[panel].name}
        onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
        <header><h2>{readingPanels[panel].name}</h2><button type="button" onClick={close}
          aria-label={`关闭${readingPanels[panel].name}`}><X size={15} aria-hidden="true" /></button></header>
        {panel === 'search' && <>
          <form role="search" onSubmit={event => {
            event.preventDefault();
            setQuery(draft.trim());
            setLimit(searchResultsPerPage);
            setRemaining(draft.trim() ? searchBatchPages : 0);
          }}>
            <input ref={searchInput} type="search" maxLength={160} aria-label="对话关键词" placeholder="输入关键词" value={draft} onChange={event => setDraft(event.target.value)} />
            <button type="submit" disabled={!draft.trim()} aria-label="查找关键词" title="查找关键词"><Search size={14} aria-hidden="true" /></button>
          </form>
          {query && <p className="conversation-reading-status" role="status">
            {remaining > 0 && hasMore ? '正在查找更早的对话…' : `找到 ${results.length} 条匹配`}
          </p>}
          <div className="conversation-reading-panel-list">
            {results.slice(0, limit).map(result => <button type="button" key={result.id} className="conversation-reading-hit"
              onClick={() => jump(conversationNode(scroll.current, result.id))}>
              <span>{result.role === 'user' ? '你的消息' : 'Agent 回复'}{result.timestamp && <time>{formatConversationTimestamp(result.timestamp)}</time>}</span>
              <strong>{result.preview}</strong>
            </button>)}
            {results.length > limit && <button type="button" className="conversation-reading-more" onClick={() => setLimit(value => value + searchResultsPerPage)}>显示更多匹配</button>}
            {query && hasMore && remaining === 0 && <button type="button" className="conversation-reading-more"
              disabled={loadingOlder} onClick={() => setRemaining(searchBatchPages)}>继续搜索更早对话</button>}
          </div>
        </>}
        {panel === 'artifacts' && <div className="conversation-reading-panel-list">
          {!artifacts.length && <p className="conversation-reading-status">当前对话还没有文件或图表。</p>}
          {artifacts.map(item => <div className="conversation-reading-artifact" key={item.key}>
            <button type="button" title={item.detail || '定位图表出处'}
              aria-label={item.detail ? item.name : `定位 ${item.name}出处`} onClick={() => jump(item.node)}>
              <LocateFixed size={13} aria-hidden="true" /><span>{item.name}</span>
            </button>
            <button type="button" aria-label={`打开 ${item.name}`} title={`打开 ${item.name}`}
              disabled={item.disabled}
              onClick={() => item.node.isConnected && item.node.click()}><ExternalLink size={13} aria-hidden="true" /></button>
          </div>)}
          {hasMore && <button type="button" className="conversation-reading-more" disabled={loadingOlder}
            onClick={() => void load.current()}>{loadingOlder ? '正在读取…' : '加载更早对话的交付物'}</button>}
        </div>}
        {panel === 'outline' && <div className="conversation-reading-panel-list">
          {hasMore && <button type="button" className="conversation-reading-more" disabled={loadingOlder}
            onClick={() => void load.current()}>{loadingOlder ? '正在读取…' : '加载更早对话'}</button>}
          {outline.map(item => <div className="conversation-reading-outline" key={item.id}>
            <button type="button" title={item.prompt} onClick={() => jump(conversationNode(scroll.current, item.id))}>{item.prompt}</button>
            {item.answers.flatMap(answer => headings.get(answer) ?? []).map(heading =>
              <button key={heading.id} type="button" className="conversation-reading-heading"
                style={{ paddingInlineStart: 8 + Math.min(Number(heading.dataset.chatHeading) - 1, 3) * 8 }}
                title={heading.textContent} onClick={() => jump(heading)}>{heading.textContent}</button>)}
          </div>)}
        </div>}
      </aside>}
    </div>
  </>;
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
