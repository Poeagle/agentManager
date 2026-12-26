import {estimatedServerNow} from './display-clock';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Session } from './api';
import {agentNativeId} from './agents';

export interface SessionResumeState {
  action?:'resume'|'reload'|'new';
  phase: 'starting' | 'connecting' | 'ready' | 'error';
  startedAt: number;
  error?: string;
  warning?:string;
  scheduled?:boolean;
  deletionQueued?:boolean;
}

/** Keep feedback alive across the history-to-terminal transition. */
export function useSessionResume(projectId: string) {
  const queryClient = useQueryClient();
  const [states, setStates] = useState<Record<string, SessionResumeState>>({});
  const pending = useRef(new Set<string>());
  const automaticRecovery = useRef(new Map<string,Promise<Session|undefined>>());
  const replacing=useRef(new Set<string>());
  const failedConnections = useRef(new Set<string>());
  const successTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const timers = successTimers.current;
    return () => { for (const timer of timers.values()) clearTimeout(timer); };
  }, []);

  const run = useCallback(async (sessionId: string,action:'resume'|'reload'|'new',preference?:import('./api').AgentModelPreference,expectedNativeId?:string,environmentId?:string,brief?:boolean,preparationMs?:number) => {
    // A ref guards double clicks before React has painted the disabled button.
    if (pending.current.has(sessionId)) return;
    pending.current.add(sessionId);
    if(action!=='resume')replacing.current.add(sessionId);
    failedConnections.current.delete(sessionId);
    const timer = successTimers.current.get(sessionId);
    if (timer) clearTimeout(timer);
    successTimers.current.delete(sessionId);
    const startedAt = estimatedServerNow();
    setStates((current) => ({ ...current, [sessionId]: { phase: 'starting', startedAt,action } }));
    try {
      let request;
      if(action==='reload')request=api.sessions.reload(sessionId);
      else if(action==='resume')request=expectedNativeId?api.sessions.resume(sessionId,true,expectedNativeId):api.sessions.resume(sessionId);
      else if(brief)request=api.sessions.newConversation(sessionId,preference,expectedNativeId,environmentId,true,preparationMs);
      else if(environmentId)request=api.sessions.newConversation(sessionId,preference,expectedNativeId,environmentId);
      else if(expectedNativeId)request=api.sessions.newConversation(sessionId,preference,expectedNativeId);
      else request=api.sessions.newConversation(sessionId,preference);
      const result=await request;
      const {session}=result;
      replacing.current.delete(sessionId);
      if('scheduled' in result&&result.scheduled){
        pending.current.delete(sessionId);
        setStates((current)=>({...current,[sessionId]:{phase:'ready',startedAt,action,scheduled:true,warning:'当前任务结束后将自动切换到对话。'}}));
        return;
      }
      // Both queries feed ProjectView; an old ended row must not override the
      // resumed row and leave the user looking at history after a successful POST.
      for (const queryKey of [['sessions'], ['project-sessions', projectId]]) {
        void queryClient.cancelQueries({queryKey,exact:true});
        queryClient.setQueryData<{ sessions: Session[]; view?: 'summary' }>(queryKey, (current) => ({
          ...current,
          sessions: [session, ...(current?.sessions ?? []).filter((row) => row.id !== sessionId)],
        }));
      }
      const managed=session.agent?.sessionHost==='managed';
      if(managed)pending.current.delete(sessionId);
      const warning='warning' in result&&typeof result.warning==='string'?result.warning:undefined;
      const deletionQueued='previous_conversation_deletion' in result&&result.previous_conversation_deletion==='pending';
      setStates((current) => ({ ...current, [sessionId]: { phase: managed?'ready':'connecting', startedAt,action,warning,deletionQueued } }));
      if(managed&&!warning)successTimers.current.set(sessionId,setTimeout(()=>{
        setStates((current)=>{const next={...current};delete next[sessionId];return next;});
        successTimers.current.delete(sessionId);
      },3000));
      void queryClient.invalidateQueries({ queryKey: ['sessions'] });
      void queryClient.invalidateQueries({ queryKey: ['project-sessions', projectId] });
      void queryClient.invalidateQueries({queryKey:['conversation-controls',sessionId]});
      if('account_handoff' in result&&result.account_handoff)
        void queryClient.invalidateQueries({queryKey:['session-environments',sessionId]});
      return session;
    } catch (error) {
      replacing.current.delete(sessionId);
      pending.current.delete(sessionId);
      setStates((current) => ({
        ...current,
        [sessionId]: { phase: 'error', startedAt,action,error: error instanceof Error ? error.message : 'Unable to resume session' },
      }));
      void queryClient.invalidateQueries({queryKey:['sessions']});
      void queryClient.invalidateQueries({queryKey:['project-sessions',projectId]});
      if(action!=='resume'||expectedNativeId&&(error instanceof TypeError||error instanceof ApiError&&error.status>=500))throw error;
    }
  }, [projectId, queryClient]);

  const terminalReady = useCallback((sessionId: string) => {
    const wasPending = pending.current.delete(sessionId);
    const wasConnectionFailure = failedConnections.current.delete(sessionId);
    if (!wasPending && !wasConnectionFailure) return;
    setStates((current) => ({ ...current, [sessionId]: { ...current[sessionId], phase: 'ready' } }));
    successTimers.current.set(sessionId, setTimeout(() => {
      setStates((current) => {
        if(current[sessionId]?.warning)return current;
        const next = { ...current };
        delete next[sessionId];
        return next;
      });
      successTimers.current.delete(sessionId);
    }, 3000));
  }, []);

  const terminalFailed = useCallback((sessionId: string, error: string) => {
    if(replacing.current.has(sessionId))return;
    if (!pending.current.delete(sessionId)) return;
    failedConnections.current.add(sessionId);
    setStates((current) => ({
      ...current,
      [sessionId]: { ...current[sessionId], phase: 'error', error },
    }));
  }, []);

  const terminalExited = useCallback((sessionId: string) => {
    if(replacing.current.has(sessionId))return;
    const wasPending = pending.current.delete(sessionId);
    const wasConnectionFailure = failedConnections.current.delete(sessionId);
    if (!wasPending && !wasConnectionFailure) return;
    setStates((current) => ({
      ...current,
      [sessionId]: { ...current[sessionId], phase: 'error', error: 'The session exited before the terminal connected. Try Resume again.' },
    }));
  }, []);

  const forget = useCallback((sessionId: string) => {
    replacing.current.delete(sessionId);
    pending.current.delete(sessionId);
    failedConnections.current.delete(sessionId);
    const timer = successTimers.current.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    successTimers.current.delete(sessionId);
    setStates((current) => {
      if (!current[sessionId]) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }, []);

  const resume=useCallback((id:string)=>run(id,'resume'),[run]);
  const recoverOnOpen=useCallback((id:string,nativeId:string)=>{
    const key=JSON.stringify([id,nativeId]);
    const pending=automaticRecovery.current.get(key);
    if(pending)return pending;
    const operation=run(id,'resume',undefined,nativeId).finally(()=>automaticRecovery.current.delete(key));
    automaticRecovery.current.set(key,operation);
    return operation;
  },[run]);
  const reload=useCallback((id:string)=>run(id,'reload'),[run]);
  const newConversation=useCallback(async(id:string,preference?:import('./api').AgentModelPreference,expectedNativeId?:string,environmentId?:string,brief?:boolean,preparationMs?:number)=>{
    const session=await run(id,'new',preference,expectedNativeId,environmentId,brief,preparationMs);return session?agentNativeId(session)??undefined:undefined;
  },[run]);
  return { states, resume,recoverOnOpen,reload,newConversation, terminalReady, terminalExited, terminalFailed, forget };
}
