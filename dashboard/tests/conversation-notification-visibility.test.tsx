import {useRef} from 'react';
import {act,render,waitFor} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {notificationApi} from '../src/lib/notifications';
import {useConversationNotificationVisibility} from '../src/lib/use-conversation-notification-visibility';

afterEach(()=>{vi.restoreAllMocks();vi.unstubAllGlobals();});
it('clears only visible message identities when the browser is foreground, including after a notification arrives',async()=>{
  let callback:IntersectionObserverCallback=()=>{};
  vi.stubGlobal('IntersectionObserver',class {constructor(cb:IntersectionObserverCallback){callback=cb;} observe(){} disconnect(){}});
  const focus=vi.spyOn(document,'hasFocus').mockReturnValue(false);
  const read=vi.spyOn(notificationApi,'readVisible').mockResolvedValue({ok:true});
  function Probe(){const root=useRef<HTMLDivElement>(null);useConversationNotificationVisibility(root,'session','native',true,'v');return <div ref={root}><article data-chat-message-id="visible" data-question-ids='["q"]'/><article data-chat-message-id="offscreen"/></div>;}
  const view=render(<Probe/>),node=view.container.querySelector('[data-chat-message-id="visible"]')!;
  act(()=>callback([{target:node,isIntersecting:true,intersectionRect:{height:80},boundingClientRect:{height:100}} as IntersectionObserverEntry],{} as IntersectionObserver));
  expect(read).not.toHaveBeenCalled();focus.mockReturnValue(true);act(()=>window.dispatchEvent(new Event('focus')));
  await waitFor(()=>expect(read).toHaveBeenCalledWith({session_id:'session',native_id:'native',message_ids:['visible'],question_ids:['q']}));
  read.mockClear();act(()=>window.dispatchEvent(new Event('agentmanager:notifications-changed')));
  await waitFor(()=>expect(read).toHaveBeenCalledTimes(1));view.unmount();
});

it('reads a visible scheduled result group only in foreground, even without a native conversation',async()=>{
  let callback:IntersectionObserverCallback=()=>{};
  const observe=vi.fn();
  vi.stubGlobal('IntersectionObserver',class {constructor(cb:IntersectionObserverCallback){callback=cb;} observe=observe;disconnect(){}});
  const focus=vi.spyOn(document,'hasFocus').mockReturnValue(false);
  const read=vi.spyOn(notificationApi,'readVisible').mockResolvedValue({ok:true});
  function Probe(){
    const root=useRef<HTMLDivElement>(null);
    useConversationNotificationVisibility(root,'session',null,true,'v');
    return <div ref={root}><article data-program-run-ids='["older","latest"]'/><article data-program-run-ids='["offscreen"]'/></div>;
  }
  const view=render(<Probe/>),node=view.container.querySelector('article')!;
  expect(observe).toHaveBeenCalledWith(node);
  act(()=>callback([{target:node,isIntersecting:true,intersectionRect:{height:30},boundingClientRect:{height:30}} as IntersectionObserverEntry],{} as IntersectionObserver));
  expect(read).not.toHaveBeenCalled();
  focus.mockReturnValue(true);act(()=>window.dispatchEvent(new Event('focus')));
  await waitFor(()=>expect(read).toHaveBeenCalledWith({session_id:'session',native_id:null,message_ids:[],question_ids:[],program_run_ids:['older','latest']}));
  view.unmount();
});

it('batches long scheduled groups and ignores a card that left the viewport before acknowledgement',async()=>{
  let callback:IntersectionObserverCallback=()=>{};
  vi.stubGlobal('IntersectionObserver',class {constructor(cb:IntersectionObserverCallback){callback=cb;} observe(){} disconnect(){}});
  vi.spyOn(document,'hasFocus').mockReturnValue(true);
  const read=vi.spyOn(notificationApi,'readVisible').mockResolvedValue({ok:true});
  const runs=Array.from({length:201},(_,i)=>'run-'+i);
  function Probe(){
    const root=useRef<HTMLDivElement>(null);
    useConversationNotificationVisibility(root,'session','native',true,'v');
    return <div ref={root}><article data-program-run-ids={JSON.stringify(runs)}/><article data-program-run-ids='["gone"]'/></div>;
  }
  const view=render(<Probe/>);
  const [visible,gone]=view.container.querySelectorAll('article');
  const entry=(target:Element,isIntersecting:boolean)=>({target,isIntersecting,intersectionRect:{height:30},boundingClientRect:{height:30}} as IntersectionObserverEntry);
  act(()=>{
    callback([entry(visible,true),entry(gone,true)],{} as IntersectionObserver);
    callback([entry(gone,false)],{} as IntersectionObserver);
  });
  await waitFor(()=>expect(read).toHaveBeenCalledTimes(2));
  expect(read.mock.calls.map(([body])=>body.program_run_ids)).toEqual([runs.slice(0,200),runs.slice(200)]);
  view.unmount();
});
