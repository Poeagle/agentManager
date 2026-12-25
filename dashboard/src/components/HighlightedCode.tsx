import {memo,useEffect,useState,type ReactNode} from 'react';
import {highlightConversationCode,type CodeToken} from '../lib/conversation-highlight';

export const HighlightedCode=memo(function HighlightedCode({code,language,streaming=false,numbered=false}:{
  code:string; language:string; streaming?:boolean; numbered?:boolean;
}) {
  const [highlighted,setHighlighted]=useState<{source:string;tokens:CodeToken[]}|null>(null);
  useEffect(()=>{
    let disposed=false;const timer=setTimeout(()=>{void highlightConversationCode(code,language).then(tokens=>{if(!disposed)setHighlighted({source:code,tokens});});},streaming?150:0);
    return ()=>{disposed=true;clearTimeout(timer);};
  },[code,language,streaming]);
  const tokens=highlighted?.source===code?highlighted.tokens:[];
  const pieces:ReactNode[]=[];
  let offset=0;
  let line=1;
  let newline=numbered?code.indexOf('\n'):-1;
  function marker() {
    pieces.push(<span key={'line'+line} aria-hidden="true" className="tool-line-number" data-line={line++}/>);
  }
  function append(to:number,className?:string) {
    while (offset<to) {
      const end=newline>=0 && newline<to?newline+1:to;
      const text=code.slice(offset,end);
      pieces.push(className?<span key={offset} className={className}>{text}</span>:text);
      offset=end;
      if (offset===newline+1 && offset<code.length) {
        marker();
        newline=code.indexOf('\n',offset);
      }
    }
  }
  if (numbered) marker();
  for (const token of tokens) {
    append(token.from);
    append(token.to,token.className);
  }
  append(code.length);
  return <code>{pieces}</code>;
});
