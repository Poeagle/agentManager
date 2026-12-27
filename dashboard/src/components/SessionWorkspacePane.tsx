import {agentNativeId} from '../lib/agents';
import {memo,useCallback,useEffect,useLayoutEffect,useRef,type ReactNode} from 'react';
import type {ConversationMessage,Session} from '../lib/api';
import {SessionConversation} from './SessionConversation';
import {hasPermission,usePermissions} from '../lib/permissions';
import type {ConversationFocus} from '../lib/notifications';
import { isSessionEnded } from '../lib/session-signal-model';

const WorkspaceConversation = memo(SessionConversation);

export function SessionWorkspacePane({session,userId,active,onResume,onRecoverOnOpen,onNewConversation,onClose,resuming,resumeFailed,sessionTools,shareAction,projectPath,onOpenFile,focusTarget,channelMessages}: {
  session:Session;userId:string;active:boolean;
  onResume?:()=>void;onNewConversation?:(preference?:import('../lib/api').AgentModelPreference,expectedNativeId?:string,environmentId?:string,brief?:boolean,preparationMs?:number,briefCheck?:import('../lib/api').BriefCheck)=>Promise<string|void>;onClose?:()=>void;resuming?:boolean;resumeFailed?:boolean;
  onRecoverOnOpen?:(id:string,nativeId:string)=>Promise<unknown>;
  sessionTools?: ReactNode;
  shareAction?:ReactNode;
  projectPath?:string;onOpenFile?:(path:string)=>void;
  focusTarget?:ConversationFocus|null;
  channelMessages?:ConversationMessage[];
}) {
  const canChat=session.mode!=='terminal'||!!agentNativeId(session);
  const permissions=usePermissions();
  const ended=isSessionEnded(session.status);
  const canRecoverOnOpen=ended&&session.can_recover_on_open&&session.my_access_level!=='read'&&hasPermission(permissions.data,'agent_api','write');
  const nativeId=agentNativeId(session);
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
  // Parent renders recreate tab actions. Keep their latest committed behavior
  // without rendering a retained transcript for every sibling change.
  const actions = useRef({onNewConversation, onResume, onClose});
  useLayoutEffect(() => { actions.current = {onNewConversation, onResume, onClose}; });
  const resume = useCallback(() => actions.current.onResume?.(), []);
  const close = useCallback(() => actions.current.onClose?.(), []);
  const replace = useCallback<NonNullable<typeof onNewConversation>>(async (...args) =>
    actions.current.onNewConversation?.(...args), []);
  return <div className="session-pane">
    <div className="session-pane-content">
      {canChat ? <div className="absolute inset-0">
        <WorkspaceConversation session={session} userId={userId} projectPath={projectPath} onOpenFile={onOpenFile}
          active={active} onResume={onResume && resume} onNewConversation={onNewConversation && replace}
          onClose={onClose && close} resuming={resuming} resumeFailed={resumeFailed} focusTarget={focusTarget}
          channelMessages={channelMessages} readingActions={shareAction} sessionTools={sessionTools}/>
      </div> : <p role="status" className="p-3 text-sm">此历史记录没有关联的对话。{onClose && <button onClick={close}>关闭</button>}</p>}
    </div>
  </div>;
}
