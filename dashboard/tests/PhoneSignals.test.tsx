import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { Session } from '../src/lib/api';
import { builtinAgentDescriptors } from '../src/lib/agents';
import { LiveSessionSignalDot } from '../src/lib/session-signal';
import { useStreamStore } from '../src/lib/websocket';

afterEach(() =>
  act(() => {
    useStreamStore.setState({ liveStates: {} });
  }),
);

describe.each(builtinAgentDescriptors())('phone status for $label', (agent) => {
  const session = {
    id: 'work',
    agent,
    status: 'running',
    mode: 'session',
    native_session_id: 'opaque',
  } as Session;
  it('updates on process events without reopening the chat', () => {
    const { rerender } = render(<LiveSessionSignalDot session={session} phone />);
    const dot = () => screen.getByRole('img');
    expect(dot()).toHaveStyle({ background: '#6b7280' });
    for (const [state, color] of [
      ['busy', '#3b82f6'],
      ['waiting_for_input', '#eab308'],
      ['idle', '#22c55e'],
    ] as const) {
      act(() =>
        useStreamStore.getState().setLiveState(session.id, {
          processState: state,
          promptType: null,
          isPermission: false,
          at: Date.now(),
        }),
      );
      expect(dot()).toHaveStyle({ background: color });
    }
    rerender(<LiveSessionSignalDot session={{ ...session, status: 'failed' }} phone />);
    expect(dot()).toHaveStyle({ background: '#ef4444' });
    rerender(<LiveSessionSignalDot session={{ ...session, status: 'completed' }} phone />);
    expect(dot()).toHaveStyle({ background: '#22c55e' });
  });
  it('renders observed states and outstanding questions', () => {
    const { rerender } = render(<LiveSessionSignalDot session={session} phone />);
    for (const [state, pending_question_count, color] of [
      ['running', 0, '#3b82f6'],
      ['idle', 1, '#eab308'],
      ['idle', 0, '#22c55e'],
      ['failed', 0, '#ef4444'],
    ] as const) {
      const runtime = {
        state,
        pending_question_count,
        session_id: 'opaque',
        last_activity_at: null,
        last_turn_ended_at: null,
        source: 'test',
        observed_at: new Date().toISOString(),
      };
      rerender(<LiveSessionSignalDot session={{ ...session, agent_runtime: runtime }} phone />);
      expect(screen.getByRole('img')).toHaveStyle({ background: color });
    }
  });
});

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PhoneHome } from '../src/components/PhoneHome';
import type { Project } from '../src/lib/api';

it('ranks projects by their busiest agent, using names for concurrent runs and times for idle projects', () => {
  const projects = ['Empty', 'Stopped', 'Hidden', 'Zero', 'Delta', 'Charlie', 'Beta', 'Alpha'].map(
    (name) => ({ name, id: name }) as Project,
  );
  const session = (project_id: string, minute: number, running = false) =>
    ({
      id: project_id + minute,
      project_id,
      status: 'running',
      mode: 'terminal',
      cli_type: 'codex',
      last_activity_at: '2026-12-25T12:' + minute + ':00Z',
      agent_runtime: { state: running ? 'running' : 'idle' },
    }) as Session;
  const idle = [
    { ...session('Stopped', 45), status: 'completed' as const },
    { ...session('Hidden', 44), tab_closed: true },
    session('Charlie', 12),
    session('Delta', 10),
    session('Delta', 30),
    session('Zero', 12),
  ];
  const client = new QueryClient();
  const view = (sessions: Session[]) => (
    <QueryClientProvider client={client}>
      <PhoneHome
        userId="fixture"
        navigate={() => {}}
        openNotification={() => {}}
        openSession={() => {}}
        openChannel={() => {}}
        search={() => {}}
        visible
        page="agents"
        state={{ 'project:Stopped': { terminalInstances: [{ id: 'Stopped45', label: '已停止' }] } }}
        projects={projects}
        sessions={sessions}
        loading={false}
        error={false}
        channelLoading={false}
        channelError={false}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view([...idle, session('Beta', 28, true), session('Alpha', 11, true)]));
  const names = () =>
    [...screen.getByRole('list', { name: '我的项目' }).querySelectorAll('strong')].map((n) => n.textContent);
  expect(names()).toEqual(['Alpha', 'Beta', 'Delta', 'Charlie', 'Zero']);
  rerender(view([...idle, session('Beta', 28), session('Alpha', 11)]));
  expect(names()).toEqual(['Delta', 'Beta', 'Charlie', 'Zero', 'Alpha']);
  client.clear();
});
