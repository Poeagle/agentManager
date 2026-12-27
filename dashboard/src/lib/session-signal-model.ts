import {agentNativeId, agentSupports, sessionAgent} from './agents';
import type { Session } from './api';
import type { LiveSessionState } from './websocket';

export interface Signal {
  color: string;
  pulse: boolean;
  attention: boolean;
  lock: boolean;
  title: string;
  unknown?: boolean;
}

const C = {
  blue: '#3b82f6',
  yellow: '#eab308',
  green: '#22c55e',
  red: '#ef4444',
  grey: '#6b7280',
};

export const phoneSignalGroups = [
  { color:C.blue, label:'运行中' },
  { color:C.yellow, label:'待回答或授权' },
  { color:C.green, label:'已完成或就绪' },
  { color:C.red, label:'报错' },
  { color:C.grey, label:'其他或未知' },
] as const;

const idleSignal: Signal = {
  color: C.green, pulse: false, attention: false, lock: false, title: '空闲',
};

type LiveLike = Pick<LiveSessionState, 'processState' | 'promptType' | 'isPermission'> | undefined | null;

export function isSessionEnded(status: Session['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function liveFromSession(session: Session): LiveLike {
  if (!session.processState) return undefined;
  return {
    processState: session.processState,
    promptType: session.promptType ?? null,
    isPermission: !!session.isPermission,
  };
}

export function sessionSignal(status: string | undefined, live: LiveLike): Signal | null {
  if (live) {
    if (live.processState === 'busy') {
      return { color: C.blue, pulse: true, attention: false, lock: false, title: '运行中' };
    }
    if (live.processState === 'waiting_for_input') {
      if (live.isPermission) {
        return { color: C.yellow, pulse: false, attention: true, lock: true, title: '等待授权' };
      }
      const title = live.promptType === 'confirmation'
        ? '等待确认 (Y/n)'
        : live.promptType === 'choice'
          ? '等待选择'
          : '等待输入';
      return { color: C.yellow, pulse: false, attention: true, lock: false, title };
    }
    if (live.processState === 'idle') {
      return { ...idleSignal, title: '空闲 · 等待输入' };
    }
  }

  switch (status) {
    case 'completed': return { color: C.grey, pulse: false, attention: false, lock: false, title: '已结束' };
    case 'failed': return { color: C.red, pulse: false, attention: true, lock: false, title: '出错' };
    case 'running': return { color: C.blue, pulse: true, attention: false, lock: false, title: '运行中' };
    case 'pending':
    case 'launching': return { color: C.grey, pulse: false, attention: false, lock: false, title: '启动中' };
    case 'detached': return { color: C.grey, pulse: false, attention: false, lock: false, title: '游离(未连接)' };
    case 'released': return { color: C.grey, pulse: false, attention: false, lock: false, title: '已脱离平台管理' };
    case 'cancelled': return { color: C.grey, pulse: false, attention: false, lock: false, title: '已取消' };
    default: return null;
  }
}

export function signalForSession(session: Session, live?: LiveSessionState, phone = false): Signal | null {
  if (session.status !== 'running') {
    const signal = sessionSignal(session.status, null);
    if (!signal || !isSessionEnded(session.status)) return signal;
    if (session.stop_reason === 'memory_pressure') return { ...signal, title: '内存压力过高 · 会话已暂停' };
    if (phone && session.status === 'failed') return { ...signal, title: '执行失败' };
    if (phone && session.status === 'completed') return { ...signal, color: C.green, title: '已完成' };
    if (agentNativeId(session) && agentSupports(session, 'resume')) {
      return { ...signal, title: session.status === 'failed' ? '会话异常退出 · 可恢复' : '会话已停止 · 可恢复' };
    }
    return signal;
  }
  if (phone && (!session.agent_runtime || session.agent_runtime.state === 'unknown') &&
      !session.agent_runtime?.pending_question_count) {
    // Prefer tracker events while a visible row waits for a native observation.
    const tracker = live ?? liveFromSession(session);
    if (tracker?.processState === 'idle') return idleSignal;
    return tracker ? sessionSignal(session.status, tracker)
      : {color:C.grey, pulse:false, attention:false, lock:false, unknown:true, title:'执行状态未知'};
  }
  if ((phone && session.agent_runtime) || agentSupports(session,'runtime') && (session.mode !== 'terminal' || agentNativeId(session))) {
    const label=sessionAgent(session).label;
    const native = session.agent_runtime?.state ?? 'unknown';
    const questions = session.agent_runtime?.pending_question_count || 0;
    if (questions && native !== 'failed') {
      const detail = { running: ' · Agent 仍在执行', waiting_for_input: ' · 等待输入', idle: ' · 本轮已结束' };
      const suffix = native === 'running' || native === 'waiting_for_input' || native === 'idle' ? detail[native] : '';
      return { color: C.yellow, pulse: false, attention: true, lock: false, title: phone ? '待回答' : `有 ${questions} 个问题待回答${suffix}` };
    }
    if (native === 'ready' || native === 'idle') {
      if (phone) return idleSignal;
      const detail = native === 'ready' ? '新会话已就绪' : '本轮已结束';
      return { ...idleSignal, title: `${label} ${detail} · 等待输入` };
    }
    const map: Record<string, Signal> = {
      running:{color:C.blue,pulse:true,attention:false,lock:false,title:`${label} 运行中 · 原生执行记录`},
      waiting_for_input:{color:C.yellow,pulse:false,attention:true,lock:false,title:`${label} 等待用户输入`},
      interrupted:{color:C.grey,pulse:false,attention:false,lock:false,title:`${label} 本轮已中断`},
      failed:{color:C.red,pulse:false,attention:true,lock:false,title:`${label} 执行失败`},
      unknown:{color:C.grey,pulse:false,attention:false,lock:false,title:`${label} 原生状态未知`},
    };
    const signal=map[native];
    if (phone && signal) {
      const titles = {running:'运行中', waiting_for_input:'等待回答',
        interrupted:'已中断', failed:'执行失败', unknown:'状态未知'};
      return {...signal, title:titles[native]};
    }
    return session.agent_runtime?.queued_answer_count&&native==='running'?{...signal,title:`${label} 运行中 · 回答已排队，等待接收`}:signal;
  }
  return sessionSignal(session.status, live ?? liveFromSession(session));
}
