import { act, render, screen } from '@testing-library/react';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { SessionTabBadges } from '../src/lib/session-activity';
import { createSessionActivityOrder, formatActivityAge, sessionActivityMs } from '../src/lib/session-activity-model';
import type { Session } from '../src/lib/api';
import { useStreamStore } from '../src/lib/websocket';
import {signalForSession,rollupSignal} from '../src/lib/session-signal-model';
import { sessionAgent } from '../src/lib/agents';

describe('session activity time', () => {
  it.each(['codex', 'claude'])('uses the %s tab lifecycle ahead of the last native turn and live PTY state', cli_type => {
    const record = { id: 'tab', cli_type, native_session_id: 'native', agent_runtime: {
      state: 'idle', pending_question_count: 1,
    } } as Session;
    const descriptor = sessionAgent(record);
    const session = { ...record, agent: { ...descriptor, capabilities: { ...descriptor.capabilities, runtime: true } } };
    const live = { tab: { processState: 'idle' as const, promptType: null, isPermission: false, at: 1 } };
    expect(signalForSession({ ...session, status: 'completed' }, live.tab)).toMatchObject({ color: '#6b7280', title: '会话已停止 · 可恢复' });
    expect(signalForSession({ ...session, status: 'cancelled', stop_reason: 'memory_pressure' }, live.tab)).toMatchObject({ color: '#6b7280', title: '内存压力过高 · 会话已暂停' });
    expect(signalForSession({ ...session, status: 'failed' }, live.tab)).toMatchObject({ color: '#ef4444', title: '会话异常退出 · 可恢复' });
    for (const status of ['pending', 'launching', 'detached', 'released'] as const) {
      expect(signalForSession({ ...session, status }, live.tab)?.color).toBe('#6b7280');
    }
    expect(signalForSession({ ...session, status: 'running' }, live.tab)?.color).toBe('#eab308');
    expect(signalForSession({ ...session, status: 'running', agent_runtime: { ...session.agent_runtime!, pending_question_count: 0 } }, live.tab)?.color).toBe('#22c55e');
  });
  it('shows a fresh conversation as ready while retaining grey for interrupted or missing native state',()=>{
    const session={id:'new',cli_type:'codex',status:'running',agent_runtime:{state:'ready'}} as Session;
    expect(signalForSession(session)).toMatchObject({color:'#22c55e',title:'Codex 新会话已就绪 · 等待输入'});
    expect(signalForSession({...session,agent_runtime:{...session.agent_runtime!,state:'interrupted'}})).toMatchObject({color:'#6b7280',title:'Codex 本轮已中断'});
  });
  it('uses terminal state for an open shell without an Agent binding', () => {
    const session = { id: 'shell', cli_type: 'codex', mode: 'terminal', status: 'running', native_session_id: null } as Session;
    expect(signalForSession(session, { processState: 'idle', promptType: null, isPermission: false, at: 1 }))
      .toMatchObject({ color: '#22c55e', title: '终端空闲 · 等待输入' });
    expect(signalForSession({ ...session, status: 'completed' })).toMatchObject({ color: '#6b7280', title: '已结束' });
  });
  it('shows unanswered async questions as yellow attention without falsifying the native execution state',()=>{
    const session={id:'q',cli_type:'codex',status:'running',agent_runtime:{state:'idle',pending_question_count:1}} as Session;
    const yellow=signalForSession(session);
    expect(yellow).toMatchObject({color:'#eab308',attention:true,title:'有 1 个问题待回答 · 本轮已结束'});
    const working={...session,agent_runtime:{...session.agent_runtime!,state:'running' as const}};
    expect(signalForSession(working)?.title).toContain('Agent 仍在执行');
    expect(working.agent_runtime.state).toBe('running');
    expect(signalForSession({...session,agent_runtime:{...session.agent_runtime!,pending_question_count:0}})).toMatchObject({color:'#22c55e',attention:false});
    const blue=signalForSession({...working,agent_runtime:{...working.agent_runtime,pending_question_count:0}});
    expect(rollupSignal([blue,yellow])?.color).toBe('#eab308');
  });
  it('uses only Codex native activity and state even if the terminal reports newer activity or becomes idle',()=>{
    const session={id:'codex',project_id:'p',task:'Work',status:'running',pid:null,started_at:null,completed_at:null,exit_code:null,created_at:'2099-01-01T00:00:00Z',cli_type:'codex',
      last_activity_at:'2099-01-01T00:00:00Z',processState:'idle',agent_runtime:{source:'codex_rollout',session_id:'native',state:'running',last_activity_at:'2026-10-29T10:00:00Z',observed_at:'2026-10-29T11:00:00Z',reason:'native'}} satisfies Session;
    expect(sessionActivityMs(session,Date.parse('2099-01-01T00:00:00Z'))).toBe(Date.parse('2026-10-29T10:00:00Z'));
    expect(signalForSession(session,{processState:'idle',promptType:null,isPermission:false,at:1})?.title).toBe('Codex 运行中 · 原生执行记录');
    expect(sessionActivityMs({...session,agent_runtime:undefined})).toBeNull();
    expect(signalForSession({...session,agent_runtime:undefined})?.title).toBe('Codex 原生状态未知');
  });
  it('formats compact relative ages for tab labels', () => {
    const now = Date.UTC(2026, 7, 5, 12, 0, 0);
    expect(formatActivityAge(now - 20_000, now)).toBe('刚刚');
    expect(formatActivityAge(now - 5 * 60_000, now)).toBe('5分');
    expect(formatActivityAge(now - 3 * 60 * 60_000, now)).toBe('3时');
    expect(formatActivityAge(now - 4 * 24 * 60 * 60_000, now)).toBe('4天');
  });

  it('refreshes an idle tab’s relative age through the shared clock', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-01T10:00:00Z'));
    const view = render(createElement(SessionTabBadges, { activityAt: Date.now() - 50_000 }));
    try {
      expect(screen.getByText('刚刚')).toBeInTheDocument();
      act(() => vi.advanceTimersByTime(30_000));
      expect(screen.getByText('1分')).toBeInTheDocument();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it('prefers newer live activity over the durable API timestamp', () => {
    const session = {
      id: 'session-1',
      project_id: 'project-1',
      task: 'Terminal',
      status: 'running',
      pid: null,
      started_at: null,
      completed_at: null,
      exit_code: null,
      created_at: '2026-08-05T10:00:00.000Z',
      last_activity_at: '2026-08-05T11:00:00.000Z',
    } satisfies Session;
    expect(sessionActivityMs(session, Date.parse('2026-08-05T11:30:00.000Z')))
      .toBe(Date.parse('2026-08-05T11:30:00.000Z'));
  });

  it('does not let an older stream event move activity backwards', () => {
    useStreamStore.setState({ activityAt: {} });
    useStreamStore.getState().setActivity('session-1', 2000);
    useStreamStore.getState().setActivity('session-1', 1000);
    expect(useStreamStore.getState().activityAt['session-1']).toBe(2000);
  });

  it('holds the same sidebar rows through activity bursts until the order changes', () => {
    const first = { id: 'first', mode: 'terminal', last_activity_at: '2026-10-01T10:00:00Z' } as Session;
    const second = { id: 'second', mode: 'terminal', last_activity_at: '2026-10-01T09:00:00Z' } as Session;
    const order = createSessionActivityOrder([first, second], new Map([[first.id, first], [second.id, second]]));
    const original = order({});
    expect(order({ unrelated: 1 })).toBe(original);
    const latest = Date.parse('2026-10-01T10:30:00Z');
    for (let tick = 0; tick < 100; tick++) expect(order({ first: latest + tick })).toBe(original);
    const reordered = order({ first: latest + 99, second: latest + 100 });
    expect(reordered.map(row => row.tab.id)).toEqual(['second', 'first']);
    expect(order({ first: latest + 99, second: latest + 101 })).toBe(reordered);
  });
});
