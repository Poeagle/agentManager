import { agentForSession } from './agents/index.js';
import { sessionAgentContext, sessionAgentHost } from './agents/session.js';
import type { AgentRuntime } from './agents/types.js';
import { getActiveSession, getLiveWorkAgent, sessionStatusMayHaveProcess, type Session } from './session-manager.js';
import { nativeConversationId } from './session-identity.js';
import { getTracker } from './session-state.js';

export const unknownSessionExecutionState = {state: 'unknown', state_source: 'unavailable', state_observed_at: null} as const;

type RuntimeObservation = Pick<AgentRuntime, 'state' | 'observed_at'>;
type ExecutionState = {
  state: AgentRuntime['state'];
  state_source: 'agent_runtime' | 'terminal' | 'unavailable';
  state_observed_at: string | null;
};

export async function sessionExecutionState(session: Session, runtime?: RuntimeObservation | null): Promise<ExecutionState> {
  if (!sessionStatusMayHaveProcess(session.status)) return unknownSessionExecutionState;
  if (runtime && runtime.state !== 'unknown') {
    return {state: runtime.state, state_source: 'agent_runtime', state_observed_at: runtime.observed_at || null};
  }
  const tracker = getTracker(session.id)?.state;
  if (!tracker || sessionAgentHost(session) === 'managed') return unknownSessionExecutionState;
  if (await getLiveWorkAgent(session.id).catch(() => null) !== agentForSession(session).descriptor.id) {
    return unknownSessionExecutionState;
  }
  return {state: tracker.processState === 'busy' ? 'running' : tracker.processState,
    state_source: 'terminal', state_observed_at: new Date().toISOString()};
}

function indexedState(state?:AgentRuntime['state']):ExecutionState|undefined {
  if(!state || state==='unknown')return;
  return {state,state_source:'agent_runtime',state_observed_at:new Date().toISOString()};
}

export function liveSessionExecution(session: Session, runningOnly: boolean) {
  if(!sessionStatusMayHaveProcess(session.status))return unknownSessionExecutionState;
  const native=nativeConversationId(session);
  if(!native)return;
  return indexedState(agentForSession(session).runtime.liveExecution?.(session,native,runningOnly));
}

export function indexedSessionExecution(session: Session) {
  const native=nativeConversationId(session);
  if(!native)return;
  try {
    return agentForSession(session).runtime.indexedExecution?.(session,native)?.then(state=>{
      if(state==='running'||state==='waiting_for_input'){
        // A historical start alone cannot establish liveness. A managed
        // session without a terminal can recover only via a new live signal.
        if(sessionAgentHost(session)==='managed'&&!getActiveSession(session.id)?.businessReady)
          return liveSessionExecution(session,false)??unknownSessionExecutionState;
        return undefined;
      }
      return indexedState(state);
    },()=>undefined);
  } catch { return undefined; }
}

export async function readSessionExecutionState(session: Session, options: {runningOnly?:boolean} = {}): Promise<ExecutionState> {
  return liveSessionExecution(session,!!options.runningOnly) ?? await indexedSessionExecution(session) ??
    probeSessionExecution(session,options);
}

export async function probeSessionExecution(session: Session, options: {runningOnly?:boolean} = {}): Promise<ExecutionState> {
  const runtime = sessionStatusMayHaveProcess(session.status) && nativeConversationId(session)
    ? await agentForSession(session).runtime.read(sessionAgentContext(session,{verifyProcess:true,executionOnly:true,runningOnly:options.runningOnly})).catch(() => null)
    : null;
  return sessionExecutionState(session, runtime);
}
