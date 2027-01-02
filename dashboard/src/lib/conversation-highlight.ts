import {classHighlighter,highlightTree} from '@lezer/highlight';
export interface CodeToken {from:number;to:number;className:string}
type Parser={parse:(source:string)=>Parameters<typeof highlightTree>[0]};
const cache=new Map<string,Promise<Parser|null>>();
async function parser(language:string):Promise<Parser|null> {
  switch(language){
    case 'js':case 'javascript':case 'jsx':case 'ts':case 'typescript':case 'tsx': {
      const grammar=await import('@codemirror/lang-javascript');return (language==='tsx'?grammar.tsxLanguage:language==='ts'||language==='typescript'?grammar.typescriptLanguage:language==='jsx'?grammar.jsxLanguage:grammar.javascriptLanguage).parser;
    }
    case 'json':case 'jsonc':return (await import('@codemirror/lang-json')).jsonLanguage.parser;
    case 'py':case 'python':return (await import('@codemirror/lang-python')).pythonLanguage.parser;
    case 'css':return (await import('@codemirror/lang-css')).cssLanguage.parser;
    case 'html':case 'xml':return (await import('@codemirror/lang-html')).htmlLanguage.parser;
    case 'c':case 'cpp':case 'c++':return (await import('@codemirror/lang-cpp')).cppLanguage.parser;
    case 'rust':case 'rs':return (await import('@codemirror/lang-rust')).rustLanguage.parser;
    case 'java':return (await import('@codemirror/lang-java')).javaLanguage.parser;
    default:return null;
  }
}
// Keep shell quotes local to a line so an outer shell wrapper does not obscure a whole script.
function shellTokens(source:string,offset=0) {
  const pattern=/"(?:\\[^\r\n]|[^"\\\r\n])*"|'[^'\r\n]*'|\\[^\r\n]|#[^\r\n]*|(?:^|(?<=[|;&])(?<!\\[|;&]))[ \t]*[./\w-]+|\$\w+|[|;&<>]+|(?<=\s)--?[\w-]+/gm;
  return Array.from(source.matchAll(pattern),match=>{
    const value=match[0].trimStart();
    const to=offset+match.index+match[0].length;
    const className=value.startsWith('\\')?'tok-escape':/^['"]/.test(value)?'tok-string':value.startsWith('#')?'tok-comment':
      /^[|;&<>]/.test(value)?'tok-operator':/^[-$]/.test(value)?'tok-keyword':'tok-definition';
    return {from:to-value.length,to,className};
  });
}

async function highlightShell(source:string):Promise<CodeToken[]> {
  const start=/\bpython(?:3(?:\.\d+)?)?[ \t]+(?:-[ \t]*)?<<[ \t]*['"]?(\w+)['"]?[ \t]*\r?\n/.exec(source);
  if (!start) {
    const tokens=shellTokens(source);
    if(source.length>64 && !source.includes('\n')) for(const token of tokens){
      if(token.className==='tok-operator' && [';','&&','||'].includes(source.slice(token.from,token.to)) && token.to<source.length)
        token.className+=' tool-shell-break';
    }
    return tokens;
  }
  const from=start.index+start[0].length;
  // The captured delimiter contains only word characters.
  const end=new RegExp('^'+start[1]+'[ \\t]*\\r?$','m').exec(source.slice(from));
  if (!end) return shellTokens(source);
  const to=from+end.index;
  const python=await highlightConversationCode(source.slice(from,to),'python');
  return [...shellTokens(source.slice(0,from)),...python.map(t=>({...t,from:from+t.from,to:from+t.to})),
    ...shellTokens(source.slice(to),to)];
}

export async function highlightConversationCode(source:string,language:string):Promise<CodeToken[]> {
  if(source.length>100000)return [];
  const key=language.toLowerCase();
  if (key==='shell') return highlightShell(source);
  let grammar=cache.get(key);if(!grammar){grammar=parser(key).catch(()=>null);cache.set(key,grammar);}
  const loaded=await grammar;if(!loaded)return [];
  const tokens:CodeToken[]=[];
  highlightTree(loaded.parse(source),classHighlighter,(from,to,className)=>{
    tokens.push({from,to,className});
  });
  return tokens;
}
