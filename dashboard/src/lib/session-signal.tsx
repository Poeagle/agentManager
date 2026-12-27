import { Lock } from 'lucide-react';
import type { Session } from './api';
import { useStreamStore } from './websocket';
import {useShallow} from 'zustand/react/shallow';
import { phoneSignalGroups, signalForSession, type Signal } from './session-signal-model';

/**
 * A session signal dot that subscribes to ONLY its own session's live state.
 * Rendering this as a leaf (instead of reading the whole `liveStates` map in a
 * big parent) keeps a session.state tick from re-rendering entire ProjectViews —
 * the zustand selector returns the same reference for unrelated sessions, so
 * only the dot whose session actually changed re-renders.
 */
export function LiveSessionSignalDot({
  session, active, size, resuming, phone,
}: {
  session: Session;
  active?: boolean;
  size?: number;
  resuming?: boolean;
  phone?: boolean;
}) {
  const live = useStreamStore((s) => s.liveStates[session.id]);
  const signal = resuming
    ? { color: '#6b7280', pulse: true, attention: false, lock: false, title: '正在恢复会话' }
    : signalForSession(session, live, phone);
  if (phone && signal) return <span className="phone-signal">
    <SessionSignalDot signal={signal} size={size} />
    {!signal.unknown && <span aria-hidden="true">{signal.title}</span>}
  </span>;
  return <SessionSignalDot signal={signal} active={active} size={size} />;
}

export function SessionSignalDot({
  signal,
  active,
  size = 7,
}: {
  signal: Signal | null;
  active?: boolean;
  size?: number;
}) {
  if (!signal) return null;
  const animate = signal.pulse || (signal.attention && !active);
  if (signal.lock) {
    return (
      <span
        role="img" aria-label={signal.title} title={signal.title}
        className={`shrink-0 inline-flex ${animate ? 'animate-pulse' : ''}`}
        style={{ color: signal.color }}
      >
        <Lock style={{ width: size + 2, height: size + 2 }} />
      </span>
    );
  }
  return (
    <span
      role="img" aria-label={signal.title} title={signal.title}
      className={`shrink-0 rounded-full ${animate ? 'animate-pulse' : ''}`}
      style={{
        width: size,
        height: size,
        background: signal.color,
        boxShadow: animate ? `0 0 6px ${signal.color}` : 'none',
      }}
    />
  );
}

// The compact picker uses dots only, including for permission prompts.
export function PhoneAgentDot({session}:{session:Session}) {
  const live=useStreamStore(state=>state.liveStates[session.id]);
  const signal=signalForSession(session,live,true);
  return signal && <SessionSignalDot signal={{...signal,lock:false}} size={8}/>;
}

export function PhoneProjectCounts({sessions}:{sessions:Session[]}) {
  const counts=useStreamStore(useShallow(state=>{
    const totals=phoneSignalGroups.map(()=>0);
    for(const session of sessions){
      const signal=signalForSession(session,state.liveStates[session.id],true);
      const index=phoneSignalGroups.findIndex(group=>group.color===signal?.color);
      if(index>=0)totals[index]++;
    }
    return totals;
  }));
  const groups=phoneSignalGroups.flatMap((group,i)=>counts[i]?[{...group,count:counts[i]}]:[]);
  if(!groups.length)return null;
  return <span className="phone-project-counts" role="group" aria-label="项目中的 agent 状态">
    ({groups.map(({color,label,count})=><span key={color} title={label+' '+count}>
      <i role="img" aria-label={label+' '+count} style={{background:color}}/>:{count}
    </span>)})
  </span>;
}
