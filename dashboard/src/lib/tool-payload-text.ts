// Only change whitespace between JSON tokens. Parsing and re-serializing would
// lose duplicate keys, reorder numeric keys and round large integer literals.
function indentJson(source:string):string|undefined {
  const body=source.trim();
  if(!((body.startsWith('{')&&body.endsWith('}'))||(body.startsWith('[')&&body.endsWith(']'))))return;
  try { JSON.parse(body); } catch { return; }
  let depth=0;
  let result='';
  const newline=()=> '\n'+'  '.repeat(depth);
  for(const [token] of body.matchAll(/"(?:[^"\\]|\\.)*"|\{\s*\}|\[\s*\]|[{}[\],:]|[^\s{}[\],:"]+/g)) {
    if(token==='{'||token==='[') {
      if(++depth>32)return source;
      result+=token+newline();
    } else if(token==='}'||token===']') {
      depth--;
      result+=newline()+token;
    } else if(token===',')result+=','+newline();
    else if(token===':')result+=': ';
    else result+=token;
    if(result.length>100000)return source;
  }
  return source.slice(0,source.indexOf(body))+result+source.slice(source.trimEnd().length);
}

export function formatToolText(text:string) {
  if(text.length>100000)return text;
  const formatted=indentJson(text);
  if(formatted!==undefined)return formatted;
  // Logs may interleave JSON lines, shell output and truncated fragments.
  if(!text.includes('\n'))return text;
  let size=text.length;
  const parts=text.split(/(\r?\n)/);
  for(let i=0;i<parts.length;i+=2) {
    const line=indentJson(parts[i]);
    if(line===undefined)continue;
    size+=line.length-parts[i].length;
    parts[i]=line;
    if(size>100000)return text;
  }
  return parts.join('');
}
