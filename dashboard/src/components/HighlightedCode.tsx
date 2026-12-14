import {memo,useEffect,useState,type ReactNode} from 'react';
import {highlightConversationCode,type CodeToken} from '../lib/conversation-highlight';

export const HighlightedCode=memo(function HighlightedCode({code,language,streaming=false}:{
  code:string; language:string; streaming?:boolean;
}) {
  const [highlighted,setHighlighted]=useState<{source:string;tokens:CodeToken[]}|null>(null);
  useEffect(()=>{
    let disposed=false;const timer=setTimeout(()=>{void highlightConversationCode(code,language).then(tokens=>{if(!disposed)setHighlighted({source:code,tokens});});},streaming?150:0);
    return ()=>{disposed=true;clearTimeout(timer);};
  },[code,language,streaming]);
  const tokens=highlighted?.source===code?highlighted.tokens:[];const pieces:ReactNode[]=[];let offset=0;
  for(const token of tokens){if(token.from>offset)pieces.push(code.slice(offset,token.from));pieces.push(<span key={token.from} className={token.className}>{code.slice(token.from,token.to)}</span>);offset=token.to;}
  if(offset<code.length)pieces.push(code.slice(offset));
  return <code>{pieces}</code>;
});
