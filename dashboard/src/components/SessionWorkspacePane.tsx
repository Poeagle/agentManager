import {sessionAgent,agentNativeId,agentHasTerminal} from '../lib/agents';
import {memo,useCallback,useEffect,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import type {ConversationMessage,Session} from '../lib/api';
import {SessionConversation} from './SessionConversation';
import {useQueryClient} from '@tanstack/react-query';
import type {ConversationControlsData} from '../lib/api';
import {hasPermission,usePermissions} from '../lib/permissions';
import type {ConversationFocus} from '../lib/notifications';
import { isSessionEnded } from '../lib/session-signal-model';

const WorkspaceConversation = memo(SessionConversation);

export function SessionWorkspacePane({session,userId,active,renderTerminal,onResume,onRecoverOnOpen,onNewConversation,onClose,resuming,resumeFailed,controlsHost,sessionTools,shareAction,projectPath,onOpenFile,focusTarget,channelMessages}: {
  session:Session;userId:string;active:boolean;
  renderTerminal:(visible:boolean,suspend:boolean,onReady:()=>void)=>ReactNode;
  onResume?:()=>void;onNewConversation?:(preference?:import('../lib/api').AgentModelPreference,expectedNativeId?:string,environmentId?:string,brief?:boolean,preparationMs?:number)=>Promise<string|void>;onClose?:()=>void;resuming?:boolean;resumeFailed?:boolean;
  onRecoverOnOpen?:(id:string,nativeId:string)=>Promise<unknown>;
  controlsHost?:HTMLElement|null;
  sessionTools?: ReactNode;
  shareAction?:ReactNode;
  projectPath?:string;onOpenFile?:(path:string)=>void;
  focusTarget?:ConversationFocus|null;
  channelMessages?:ConversationMessage[];
}) {
  const queryClient=useQueryClient();
  function terminalReady(){setReady(true);const key=['conversation-controls',session.id],cached=queryClient.getQueryData<ConversationControlsData>(key);if(cached?.loaded&&!cached.can_edit)void queryClient.invalidateQueries({queryKey:key});}
  const managed=sessionAgent(session).sessionHost==='managed';
  const terminalAvailable=!session.parent_session_id&&(session.mode==='terminal'||agentHasTerminal(session));
  const canChat=session.mode!=='terminal'||!!agentNativeId(session);
  const key=`agentmanager-session-view:${userId}:${session.id}`;
  const [view,setView]=useState<'chat'|'terminal'>(()=>{
    try {const saved=localStorage.getItem(key);if(saved==='chat'||saved==='terminal') return saved;}catch{/* Private mode. */}
    return canChat?'chat':'terminal';
  });
  const [ready,setReady]=useState(false);
  const [openedRaw,setOpenedRaw]=useState(view==='terminal');
  const [switchError,setSwitchError]=useState('');
  const permissions=usePermissions();
  useEffect(()=>{if(resuming||session.status==='pending'||session.status==='launching'||session.status==='detached') setReady(false);},[resuming,session.status]);
  const raw=terminalAvailable&&(view==='terminal'||!canChat);
  const ended=isSessionEnded(session.status);
  const canRecoverOnOpen=ended&&session.can_recover_on_open&&session.my_access_level!=='read'&&hasPermission(permissions.data,'agent_api','write');
  const nativeId=agentNativeId(session);
  const previousMode=useRef(session.mode);
  useEffect(()=>{
    if(previousMode.current==='terminal'&&session.mode==='session'){
      setView('chat');
      try{localStorage.setItem(key,'chat');}catch{/* Storage unavailable. */}
    }
    previousMode.current=session.mode;
  },[key,session.mode]);
  useEffect(()=>{
    if(!active||!canRecoverOnOpen||!onRecoverOnOpen||!nativeId)return;
    let closed=false;
    let recovering=false;
    let timer:ReturnType<typeof setTimeout>|undefined;
    let delay=1000;
    const recover=()=>{
      clearTimeout(timer);
      if(recovering)return;
      recovering=true;
      void onRecoverOnOpen(session.id,nativeId).catch(()=>{
        if(closed)return;
        timer=setTimeout(recover,delay);
        delay=Math.min(delay*2,30_000);
      }).finally(()=>{recovering=false;});
    };
    recover();
    window.addEventListener('online',recover);
    return ()=>{
      closed=true;
      clearTimeout(timer);
      window.removeEventListener('online',recover);
    };
  },[active,canRecoverOnOpen,onRecoverOnOpen,session.id,nativeId]);
  function choose(next:'chat'|'terminal') {
    if(next==='chat' && raw && !ended) {
      let hasDraft=false;
      window.dispatchEvent(new CustomEvent('agentmanager:check-terminal-draft',{detail:{sessionId:session.id,respond:(value:boolean)=>{hasDraft ||= value;}}}));
      if(hasDraft) {setSwitchError('原始终端还有未发送的内容，请先发送或清空后切换。');return;}
    }
    setSwitchError('');setView(next);if(next==='terminal') setOpenedRaw(true);try{localStorage.setItem(key,next);}catch{/* Storage unavailable. */}
  }
  const targetRequest=useRef<number|null>(null);
  // Parent renders recreate tab actions. Keep their latest committed behavior
  // without rendering a retained transcript for every sibling change.
  const actions = useRef({choose, onNewConversation, onResume, onClose});
  useLayoutEffect(() => { actions.current = {choose, onNewConversation, onResume, onClose}; });
  const showRaw = useCallback(() => actions.current.choose('terminal'), []);
  const resume = useCallback(() => actions.current.onResume?.(), []);
  const close = useCallback(() => actions.current.onClose?.(), []);
  const replace = useCallback<NonNullable<typeof onNewConversation>>(async (...args) =>
    actions.current.onNewConversation?.(...args), []);
  useEffect(()=>{if(active&&focusTarget&&targetRequest.current!==focusTarget.requestId){targetRequest.current=focusTarget.requestId;actions.current.choose(focusTarget.view||'chat');}},[active,focusTarget]);
  const controls=<div className="session-pane-switch" role="group" aria-label="会话显示方式"><button disabled={!canChat} title={canChat?'显示你的消息、Agent 进展和回答':'当前为 Shell，绑定 Agent 后可查看对话'} aria-pressed={!raw} onClick={()=>choose('chat')}>对话</button>{terminalAvailable&&<button aria-pressed={raw} onClick={()=>choose('terminal')}>{session.my_access_level==='read'?'终端输出':'原始终端'}</button>}
    {raw && shareAction}
  </div>;
  return <div className="session-pane">
    {controlsHost ? active && createPortal(controls,controlsHost) : controlsHost===undefined && <div className="session-pane-inline-controls">{controls}</div>}
    {(raw || !canChat) && sessionTools && <div className="conversation-reading-actions px-4 py-1">{sessionTools}</div>}
    {switchError && <p role="alert" className="session-pane-warning">{switchError}</p>}
    <div className="session-pane-content">
      <div className="absolute inset-0" style={{visibility:active&&raw?'visible':'hidden',pointerEvents:active&&raw?'auto':'none'}} aria-hidden={!raw}>
        {terminalAvailable&&(managed?raw:!ended||openedRaw||raw) && renderTerminal(active&&raw,!raw&&ready,terminalReady)}
      </div>
      {canChat && <div className="absolute inset-0" style={{display:raw?'none':'block'}}><WorkspaceConversation session={session} userId={userId} projectPath={projectPath} onOpenFile={onOpenFile} active={active&&!raw} onRaw={showRaw} onResume={onResume && resume} onNewConversation={onNewConversation && replace} onClose={onClose && close} resuming={resuming} resumeFailed={resumeFailed} focusTarget={focusTarget} channelMessages={channelMessages}
        readingActions={raw ? undefined : shareAction} sessionTools={sessionTools}/></div>}
    </div>
  </div>;
}
