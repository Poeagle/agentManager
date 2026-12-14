import {memo,useEffect,useState} from 'react';
import {AlertCircle,ArrowRightToLine,Check,CheckCircle2,ChevronRight,Copy,ListFilter,WrapText} from 'lucide-react';
import {copyConversationText} from '../lib/conversation-clipboard';
import {ScrollableTable} from './AiReply';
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

function TextField({name,text,path}:{name:string;text:string;path:unknown}) {
  const [open,setOpen]=useState(true);
  const [wrap,setWrap]=useState(true);
  const language=codeLanguage(name,text,path);
  const lines=(text.match(/\n/g)?.length??0)+Number(!text.endsWith('\n'));
  return <div className="conversation-code">
    <div className="conversation-code-toolbar">
      <button type="button" className="tool-field-toggle" title={name} aria-expanded={open} onClick={()=>setOpen(!open)}>
        <ChevronRight size={13}/><strong>{labels.get(name)??name}</strong>
        {language && <span>{language.toUpperCase()}</span>}<span>{lines} 行</span>
      </button>
      <div>
        <button type="button" title="自动换行" aria-label="自动换行" aria-pressed={wrap} onClick={()=>setWrap(!wrap)}><WrapText size={14}/></button>
        <CopyButton label={'复制'+(labels.get(name)??name)} text={text}/>
      </div>
    </div>
    {open && <pre tabIndex={0} className={wrap?'conversation-code-wrap':undefined}>
      <HighlightedCode code={text} language={language}/>
    </pre>}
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
  return <ScrollableTable className="tool-table">
    <thead><tr>{columns.map(key=><th key={key} scope="col">{key}</th>)}</tr></thead>
    <tbody>{rows.map((row,index)=><tr key={index}>{columns.map(key=><td key={key}>{scalar(row[key])}</td>)}</tr>)}</tbody>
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
    {hint && !entries.some(([,value])=>value===hint) && <div className="tool-row"><span>调用摘要</span>{scalar(hint)}</div>}
    {entries.map(([key,value])=>{
      const name=array?'['+key+']':key||'""';
      if (isGroup(value)) return <GroupField key={key} name={name} value={value} depth={depth}/>;
      if (typeof value==='string' && value && (value.includes('\n') || value.length>180 || ['content','old_string','new_string'].includes(key)))
        return <TextField key={key} name={name} text={value} path={path??hint}/>;
      return <div key={key} className="tool-row">
        <span title={key}>{labels.get(key)??name}</span>{scalar(value)}
      </div>;
    })}
  </div>;
}

export const ToolPayload=memo(function ToolPayload({title,value,summary,empty,status}:{
  title:string;value:unknown;summary?:string;empty:string;status?:'completed'|'failed'|'running';
}) {
  const [raw,setRaw]=useState(false);
  const {fields,clipped}=parsePayload(value);
  const text=typeof value==='string'?value:JSON.stringify(value,null,2);
  const Icon=status==='failed'?AlertCircle:status==='completed'?CheckCircle2:status?ArrowRightToLine:ListFilter;
  return <section aria-label={title} data-status={status}>
    <div className="tool-section-heading">
      <h4><Icon size={15}/>{title}</h4>
      {clipped && <span className="tool-clipped">预览已截断</span>}
      <div className="conversation-code-actions">
        {fields && <button type="button" className="tool-mode" onClick={()=>setRaw(!raw)}>{raw?'结构化':'原文'}</button>}
        {text && <CopyButton label={'复制'+title} text={text}/>}
      </div>
    </div>
    <div className="tool-payload">
      {text===undefined ? <p>{empty}</p> : fields && !raw ? <FieldList fields={fields} hint={clipped?summary:undefined}/>
        : <pre>{text || (status?'无输出':'空文本')}</pre>}
    </div>
  </section>;
});
