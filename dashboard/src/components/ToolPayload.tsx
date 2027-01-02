import type {CommandPreview,CommandLoader} from '../lib/tool-command';
import {memo,useEffect,useMemo,useRef,useState} from 'react';
import {AlertCircle,Check,ChevronRight,Copy,FolderOpen,ListFilter,SquareTerminal,TextAlignStart,WrapText} from 'lucide-react';
import {copyConversationText} from '../lib/conversation-clipboard';
import {formatToolText} from '../lib/tool-payload-text';
import {MarkdownContent} from './MarkdownContent';
import {HighlightedCode} from './HighlightedCode';

type Fields = Record<string,unknown>;
const isGroup = (value:unknown):value is Fields | unknown[] => !!value && typeof value==='object';
function parseGroup(text:string) {
  try {
    const parsed:unknown=JSON.parse(text);
    return isGroup(parsed)?parsed:undefined;
  } catch {
    return undefined;
  }
}

function parsePayload(value:unknown) {
  if (typeof value!=='string' || !/^\s*[{[]/.test(value)) {
    return {fields:isGroup(value)?value:undefined,clipped:false};
  }
  // Activity previews mark clipped JSON with a newline and an ellipsis.
  // Only accept a top-level string cut mid-value. Never invent missing keys.
  if (!value.endsWith('\n…')) return {fields:parseGroup(value),clipped:false};
  const prefix=value.slice(0,-2);
  let fields=parseGroup(prefix+'"}');
  if (!fields) {
    // A cut inside a JSON escape leaves no complete character to display.
    const complete=prefix.replace(/\\(?:u[\da-f]{0,3})?$/i,'');
    if (complete!==prefix) fields=parseGroup(complete+'"}');
  }
  return {fields,clipped:true};
}

// Tool results are untrusted. Render prose without fetching images or running document previews.
function markdownFile(fields:Fields|unknown[]|undefined) {
  if(!fields || Array.isArray(fields))return;
  const file=fields.file??fields.path??fields.file_path;
  if(typeof file==='string' && /\.(md|markdown)$/i.test(file)
    && typeof fields.content==='string' && fields.content.trim())return {file,content:fields.content};
}

function CopyButton({text,label}:{text:string;label:string}) {
  const [state,setState]=useState<'idle'|'copied'|'failed'>('idle');
  useEffect(()=>{
    if (state==='idle') return;
    const timer=setTimeout(()=>setState('idle'),1800);
    return ()=>clearTimeout(timer);
  },[state]);
  const title=state==='failed'?'复制失败，请手动选择':state==='copied'?'已复制':label;
  return <button type="button" title={title} aria-label={title} onClick={()=>{
    void copyConversationText(text).then(()=>setState('copied'),()=>setState('failed'));
  }}>{state==='copied'?<Check size={14}/>:state==='failed'?<AlertCircle size={14}/>:<Copy size={14}/>}</button>;
}

function lineCount(text:string) {
  return (text.match(/\n/g)?.length??0)+Number(!text.endsWith('\n'));
}

function WrapButton({wrap,onToggle}:{wrap:boolean;onToggle:()=>void}) {
  return <button type="button" title="自动换行" aria-label="自动换行" aria-pressed={wrap} onClick={onToggle}><WrapText size={15}/></button>;
}

function CodeView({text,language,wrap,fragment=false}:{text:string;language:string;wrap:boolean;fragment?:boolean}) {
  const lines=lineCount(text);
  const numbered=!fragment && lines>1 && lines<=2000 && text.length<=100000;
  return <pre className={wrap?'conversation-code-wrap':undefined} data-numbered={numbered}>
    <HighlightedCode code={text} language={language} numbered={numbered}/>
  </pre>;
}

// Decode the command exactly once. Keep additional arguments visible, and the original payload copyable.
function commandView(fields:Fields|unknown[]|undefined) {
  if (!fields || Array.isArray(fields)) return;
  const command=fields.command??fields.cmd;
  const directory=fields.workdir??fields.cwd;
  if (!command || typeof command!=='string') return;
  const description=typeof fields.description==='string'?fields.description:undefined;
  const options=Object.entries(fields).filter(([k,v])=>!(
    (k===(fields.command!=null?'command':'cmd')) || (k==='description' && description) ||
    (k===(fields.workdir!=null?'workdir':'cwd') && typeof v==='string' && v)));
  return {command,directory:typeof directory==='string'?directory:undefined,description,options};
}

// Older servers supplied a separate, sometimes overlapping tail. Never join
// fragments into a runnable string or infer a missing range from matching text.
function legacyPreview(fields:Fields|unknown[]|undefined,summary?:string):CommandPreview|undefined {
  const parsed=commandView(fields);
  if(!parsed)return;
  return {head:parsed.command,tail:summary?.startsWith('…')?summary.slice(1):''};
}

export const ToolPayload=memo(function ToolPayload({title,value,summary,empty,status,preview,loadCommand}:{
  title:string;value:unknown;summary?:string;empty:string;status?:'completed'|'failed'|'running';
  preview?:CommandPreview;loadCommand?:CommandLoader;
}) {
  const [raw,setRaw]=useState(false);
  const {fields,clipped}=useMemo(()=>{
    if(!status)return parsePayload(value);
    if(typeof value==='string' && value.length<=100000 && /^\s*\{/.test(value))return parsePayload(value);
    return {fields:undefined,clipped:typeof value==='string' && (value.startsWith('…')||value.endsWith('\n…'))};
  },[status,value]);
  const markdown=status==='completed'?markdownFile(fields):undefined;
  const showingMarkdown=markdown&&!raw;
  const text=typeof value==='string'?value:JSON.stringify(value,null,2);
  const [open,setOpen]=useState(true);
  const [wrap,setWrap]=useState(true);
  const [full,setFull]=useState<string>();
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState('');
  const pending=useRef<AbortController|null>(null);
  useEffect(()=>()=>pending.current?.abort(),[]);
  const detail=preview??(!status&&clipped?legacyPreview(fields,summary):undefined);
  const split=detail?.tail!==undefined&&full===undefined&&!raw;
  const parsed=status?undefined:commandView(fields);
  const shell=detail?{...parsed,command:full??detail.head,directory:detail.cwd??parsed?.directory}:clipped?undefined:parsed;
  const command=raw?undefined:shell;
  const canLoad=split && !!detail?.ref && !!loadCommand;
  const format=typeof value==='string' && !shell && !markdown;
  const formatted=useMemo(()=>format && text ? formatToolText(text) : text,[format,text]);
  const code=showingMarkdown?markdown.content:command?.command??formatted;
  const language=command?'shell':code && (/^\s*[{[]/.test(code)||/"[^"\n]+"[ \t]*:/.test(code))?'json':'' ;
  const Icon=command?SquareTerminal:status?TextAlignStart:ListFilter;
  const heading=command?'命令':title;
  const modeLabel=raw?(markdown?'预览':'命令'):detail?'参数预览':'原文';
  const load=async()=>{
    if(!detail?.ref||!loadCommand||pending.current)return;
    const controller=new AbortController();
    pending.current=controller;
    setLoading(true);setError('');setOpen(true);
    try{
      const result=await loadCommand(detail.ref,controller.signal);
      if(!controller.signal.aborted)setFull(result);
    }catch(failure){
      if(!controller.signal.aborted)setError(failure instanceof Error?failure.message:'命令读取失败');
    }finally{
      pending.current=null;
      if(!controller.signal.aborted)setLoading(false);
    }
  };
  return <section aria-label={title} data-status={status}>
    <div className="tool-section-heading">
      <h4>
        <button type="button" aria-expanded={open} onClick={()=>setOpen(!open)}>
          <Icon size={16}/>{heading}
          {command && <span>Shell</span>}
          {code && !split && <span>{lineCount(code)} 行</span>}
          <ChevronRight size={13}/>
        </button>
      </h4>
      {clipped && !command && <span className="tool-clipped">预览已截断</span>}
      {split && !canLoad && <span className="tool-clipped">仅有预览</span>}
      {canLoad && <button type="button" className="tool-load-command" onClick={load} disabled={loading}>
        {loading?'加载中…':error?'重新加载':'加载完整命令'}
      </button>}
      <div className="conversation-code-actions">
        {(shell||markdown) && <button type="button" className="tool-mode" onClick={()=>{setRaw(!raw);setOpen(true);}}>{modeLabel}</button>}
        {code && !showingMarkdown && <WrapButton wrap={wrap} onToggle={()=>setWrap(!wrap)}/>}
        {text && !split && <CopyButton label={!status&&!command&&clipped?'复制参数预览':'复制'+heading} text={command?.command??text}/>}
      </div>
    </div>
    {open && <div className="tool-payload" tabIndex={0}>
      {error && split && <p role="alert">{error}，已保留预览。</p>}
      {command?.description && <strong className="tool-purpose">{command.description}</strong>}
      {!!command?.options?.length && <div className="tool-options">{command.options.map(([key,v])=>
        <span key={key}>{key==='timeout_s' && typeof v==='number' ? `超时 ${v} 秒` : `${key}: ${JSON.stringify(v)}`}</span>)}</div>}
      {command?.directory && <div className="tool-directory">
        <FolderOpen size={14} aria-label="工作目录"/><span>{command.directory}</span>
        <div className="conversation-code-actions"><CopyButton label="复制工作目录" text={command.directory}/></div>
      </div>}
      {clipped && !status && !detail && summary && <div className="tool-directory"><span>{summary}</span></div>}
      {text===undefined ? <p>{empty}</p>
        : showingMarkdown ? <>
          <div className="tool-directory"><span>{markdown.file}</span></div>
          <div className="markdown-preview conversation-markdown">
            <MarkdownContent components={{
              img:({alt})=><span>{alt}</span>,
              pre:({children})=><pre>{children}</pre>,
              a:({href,children})=>href && /^https?:\/\//i.test(href)
                ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>,
            }}>{markdown.content}</MarkdownContent>
          </div>
        </>
        : split && detail ? <div className="conversation-code">
          <CodeView text={detail.head} language="shell" wrap={wrap} fragment/>
          <div className="tool-command-gap">{detail.tail?'中间部分已省略':'后续内容已省略'}</div>
          {detail.tail && <CodeView text={detail.tail} language="shell" wrap={wrap} fragment/>}
        </div>
        : code ? <div className="conversation-code"><CodeView text={code} language={language} wrap={wrap}/></div>
        : <p>{status?'无输出':'空文本'}</p>}
    </div>}
  </section>;
});
