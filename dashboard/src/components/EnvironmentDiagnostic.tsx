import {useState,useEffect} from 'react';
import {copyConversationText} from '../lib/conversation-clipboard';
export function EnvironmentDiagnostic({message}:{message:string}) {
 const [copyState,setCopyState]=useState('');
 useEffect(()=>setCopyState(''),[message]);
 async function copy(){try{await copyConversationText(message);setCopyState('已复制');}catch{setCopyState('复制失败，请手动选择文本复制');}}
 return <><span style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{message}</span>{message.includes('\n')&&<span className="mt-2 flex flex-wrap items-center gap-2"><button type="button" className="conversation-action-button conversation-action-button--compact" onClick={()=>void copy()}>复制诊断与命令</button>{copyState&&<span role="status">{copyState}</span>}</span>}</>;
}
