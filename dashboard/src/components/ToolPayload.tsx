import type {CommandPreview,CommandLoader} from '../lib/tool-command';
import {memo,useEffect,useRef,useState} from 'react';
import {AlertCircle,Check,ChevronRight,Copy,FolderOpen,ListFilter,SquareTerminal,TextAlignStart,WrapText} from 'lucide-react';
import {copyConversationText} from '../lib/conversation-clipboard';
import {ScrollableTable} from './MarkdownContent';
import {HighlightedCode} from './HighlightedCode';

type Fields = Record<string,unknown>;
const isGroup = (value:unknown):value is Fields | unknown[] => !!value && typeof value==='object';
const labels = new Map(Object.entries({
  file_path:'文件路径',path:'路径',cwd:'工作目录',workdir:'工作目录',command:'命令',cmd:'命令',
  content:'内容',old_string:'原内容',new_string:'新内容',query:'查询',pattern:'匹配模式',
  stdout:'标准输出',stderr:'错误输出',exit_code:'退出码',
}));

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

function codeLanguage(key:string,text:string,path:unknown) {
  if (key==='command'||key==='cmd') return 'shell';
  if (/^\s*<(?:!doctype html|html\b)/i.test(text)) return 'html';
  if (/^\s*<svg\b/i.test(text)) return 'xml';
  if (typeof path!=='string'||!['content','old_string','new_string'].includes(key)) return '';
  const ext=path.match(/\.(html?|xml|svg|css|jsx?|tsx?|jsonc?|py|rs|java|cpp|c)$/i)?.[1]?.toLowerCase();
  return ext==='svg'?'xml':ext==='htm'?'html':ext||'';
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

function TextField({name,text,path}:{name:string;text:string;path:unknown}) {
  const [open,setOpen]=useState(true);
  const [wrap,setWrap]=useState(true);
  const language=codeLanguage(name,text,path);
  const lines=lineCount(text);
  return <div className="conversation-code">
    <div className="conversation-code-toolbar">
      <button type="button" className="tool-field-toggle" title={name} aria-expanded={open} onClick={()=>setOpen(!open)}>
        <ChevronRight size={13}/><strong>{labels.get(name)??name}</strong>
        {language && <span>{language.toUpperCase()}</span>}<span>{lines} 行</span>
      </button>
      <div>
        <WrapButton wrap={wrap} onToggle={()=>setWrap(!wrap)}/>
        <CopyButton label={'复制'+(labels.get(name)??name)} text={text}/>
      </div>
    </div>
    {open && <CodeView text={text} language={language} wrap={wrap}/>}
  </div>;
}

function scalar(value:unknown) {
  return <span className="tool-scalar" data-kind={value===null?'null':typeof value}>{value===''?'""':String(value)}</span>;
}

// Keep large, uneven or nested rows in the general field view.
function tableData(rows:unknown[]) {
  if (rows.length<2 || rows.length>100 || !rows.every((row):row is Fields=>isGroup(row)&&!Array.isArray(row))) return;
  const columns=Object.keys(rows[0]);
  if (!columns.length || columns.length>10) return;
  const fits=rows.every(row=>Object.keys(row).length===columns.length &&
    columns.every(key=>Object.hasOwn(row,key) && !isGroup(row[key]) && String(row[key]).length<=160));
  if (fits) return {rows,columns};
}

function RecordTable({rows,columns}:{rows:Fields[];columns:string[]}) {
  return <ScrollableTable columns={columns}>
    {rows.map((row,index)=><tr key={index}>{columns.map(key=><td key={key}>{scalar(row[key])}</td>)}</tr>)}
  </ScrollableTable>;
}

function GroupField({name,value,depth}:{name:string;value:Fields|unknown[];depth:number}) {
  const [open,setOpen]=useState(()=>depth===0 && Array.isArray(value) && !!tableData(value));
  return <div className="tool-group">
    <button type="button" className="tool-field-toggle" title={name} aria-expanded={open} onClick={()=>setOpen(!open)}>
      <ChevronRight size={13}/><strong>{name}</strong><span>{Object.keys(value).length} 项</span>
    </button>
    {open && <FieldList fields={value} depth={depth+1}/>}
  </div>;
}

function FieldList({fields,depth=0,hint}:{fields:Fields|unknown[];depth?:number;hint?:string}) {
  const entries=Object.entries(fields);
  if (!entries.length || depth>=5 || entries.length>100) return <pre>{JSON.stringify(fields,null,2)}</pre>;
  const array=Array.isArray(fields);
  const table=array?tableData(fields):undefined;
  if (table) return <RecordTable {...table}/>;
  const path=array?undefined:fields.file_path??fields.path;
  const priority=(key:string)=>['file_path','path','cwd','workdir'].includes(key)?0:1;
  if (!array) entries.sort(([a],[b])=>priority(a)-priority(b));
  return <div className="tool-fields">
    {hint && !entries.some(([,value])=>value===hint) && <div className="tool-row"><span>{!array && typeof fields.content==='string' && /^(?:[./~]|[A-Za-z]:)/.test(hint)?'文件路径':'补充信息'}</span>{scalar(hint)}</div>}
    {entries.map(([key,value])=>{
      const name=array?'['+key+']':key||'""';
      if (isGroup(value)) return <GroupField key={key} name={name} value={value} depth={depth}/>;
      if (typeof value==='string' && value && (value.includes('\n') || value.length>180 || ['content','old_string','new_string','cmd','command'].includes(key)))
        return <TextField key={key} name={name} text={value} path={path??hint}/>;
      return <div key={key} className="tool-row">
        <span title={key}>{labels.get(key)??name}</span>{scalar(value)}
      </div>;
    })}
  </div>;
}

// Only fold the toolbar into the section heading if every argument is still visible.
function commandView(fields:Fields|unknown[]|undefined) {
  if (!fields || Array.isArray(fields)) return;
  const command=fields.command??fields.cmd;
  const directory=fields.workdir??fields.cwd;
  if (!command || typeof command!=='string') return;
  if (Object.keys(fields).length!==1+Number(directory!==undefined)) return;
  if (directory===undefined || (typeof directory==='string' && directory)) return {command,directory};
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
  const {fields,clipped}=parsePayload(value);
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
  const command=status||raw?undefined:
    detail?{command:full??detail.head,directory:detail.cwd}:clipped?undefined:commandView(fields);
  const canLoad=split && !!detail?.ref && !!loadCommand;
  const modeLabel=detail?(raw?'命令':'参数预览'):(raw?'结构化':'原文');
  const code=command?.command??(raw || !fields ? text : undefined);
  const language=command?'shell':raw && fields?'json':code && /^[ \t]*"[^"\n]+"[ \t]*:/m.test(code)?'json':'';
  const Icon=command?SquareTerminal:status?TextAlignStart:ListFilter;
  const heading=command?'命令':title;
  const showRaw=Boolean(fields||detail);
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
        {showRaw && <button type="button" className="tool-mode" onClick={()=>{setRaw(!raw);setOpen(true);}}>{modeLabel}</button>}
        {code && <WrapButton wrap={wrap} onToggle={()=>setWrap(!wrap)}/>}
        {text && !split && <CopyButton label={raw&&clipped?'复制参数预览':'复制'+heading} text={command?.command??text}/>}
      </div>
    </div>
    {open && <div className="tool-payload" tabIndex={0}>
      {error && split && <p role="alert">{error}，已保留预览。</p>}
      {command?.directory && <div className="tool-directory">
        <FolderOpen size={14} aria-label="工作目录"/><span>{command.directory}</span>
        <div className="conversation-code-actions"><CopyButton label="复制工作目录" text={command.directory}/></div>
      </div>}
      {text===undefined ? <p>{empty}</p> : fields && !raw && !command ? <FieldList fields={fields} hint={clipped?summary:undefined}/>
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
