import {useEffect,type RefObject} from 'react';
import {notificationApi,setVisibleConversation} from './notifications';

function collectIds(raw:string|undefined, ids:Set<string>) {
  if (!raw) return;
  try {
    const values:unknown=JSON.parse(raw);
    if(Array.isArray(values))for(const value of values)if(typeof value==='string' && value)ids.add(value);
  } catch { /* Invalid DOM metadata does not mark content read. */ }
}

/** Only content actually visible in an active foreground conversation counts
 * as read. Hidden project panes and off-screen messages remain unread. */
export function useConversationNotificationVisibility(root:RefObject<HTMLElement|null>,sessionId:string,nativeId:string|null,active:boolean,version:string) {
  useEffect(()=>{
    if(!active||!root.current||typeof IntersectionObserver==='undefined')return;
    const owner={},visible=new Set<HTMLElement>();
    let timer:ReturnType<typeof setTimeout>|undefined;
    const identities=()=>{
      const messageIds=new Set<string>(),questionIds=new Set<string>(),programIds=new Set<string>();
      for(const node of visible){
        if(!node.isConnected)continue;
        collectIds(node.dataset.programRunIds,programIds);
        if(!nativeId)continue;
        const id=node.dataset.chatMessageId||node.dataset.interactionId;
        if(id)messageIds.add(id);
        collectIds(node.dataset.questionIds,questionIds);
      }
      return {messageIds,questionIds,programIds};
    };
    const foreground=()=>document.visibilityState==='visible'&&document.hasFocus();
    const sync=()=>{
      if(timer||!foreground())return;
      timer=setTimeout(()=>{
        timer=undefined;
        if(!foreground())return;
        const {messageIds,questionIds,programIds}=identities();
        const messages=[...messageIds],questions=[...questionIds],programs=[...programIds];
        const count=Math.max(messages.length,questions.length,programs.length);
        for(let i=0;i<count;i+=200){
          void notificationApi.readVisible({
            session_id:sessionId,native_id:nativeId,message_ids:messages.slice(i,i+200),question_ids:questions.slice(i,i+200),
            ...(programs.length>i && {program_run_ids:programs.slice(i,i+200)}),
          }).catch(()=>{});
        }
      },100);
    };
    const observer=new IntersectionObserver(entries=>{
      for(const entry of entries){
        const node=entry.target as HTMLElement;
        if(entry.isIntersecting&&entry.intersectionRect.height>=Math.min(60,entry.boundingClientRect.height*.5))visible.add(node);
        else visible.delete(node);
      }
      if(nativeId){
        const {messageIds,questionIds}=identities();
        setVisibleConversation(owner,{sessionId,nativeId,messageIds,questionIds});
      }
      sync();
    },{root:root.current,threshold:[0,.1,.5,1]});
    window.addEventListener('focus',sync);document.addEventListener('visibilitychange',sync);window.addEventListener('agentmanager:notifications-changed',sync);
    root.current.querySelectorAll<HTMLElement>('[data-chat-message-id],[data-interaction-id],[data-program-run-ids]').forEach(node=>observer.observe(node));
    return()=>{clearTimeout(timer);observer.disconnect();window.removeEventListener('focus',sync);document.removeEventListener('visibilitychange',sync);window.removeEventListener('agentmanager:notifications-changed',sync);setVisibleConversation(owner,null);};
  },[root,sessionId,nativeId,active,version]);
}
