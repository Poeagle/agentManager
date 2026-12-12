import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { api, type Session } from '../src/lib/api';
import { projectSessionSummaryOptions, useWorkspaceSessionList } from '../src/lib/workspace-session-list';
import { useStreamStore } from '../src/lib/websocket';

it.each([true, false])('uses a lightweight workspace view and only reads live results when disconnected (%s)', async connected => {
  vi.useFakeTimers();
  const wasConnected = useStreamStore.getState().connected;
  useStreamStore.getState().setConnected(connected);
  const client = new QueryClient();
  const session = { id: 'tab', status: 'running', cli_type: 'codex' } as Session;
  const list = vi.spyOn(api.sessions, 'list').mockImplementation(async (_status, _project, _signal, view) =>
    view ? { sessions: [session], view } : { sessions: [session] });
  function View() { useWorkspaceSessionList('project', { background: true }); return null; }
  const view = render(<QueryClientProvider client={client}><View /></QueryClientProvider>);
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0][3]).toBe('summary');
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(list.mock.calls.map(call => call[3])).toEqual(['summary', 'workspace']);
    await act(async () => { await vi.advanceTimersByTimeAsync(14_999); });
    expect(list).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(list).toHaveBeenCalledTimes(connected ? 2 : 3);
  } finally {
    view.unmount();
    client.clear();
    list.mockRestore();
    useStreamStore.getState().setConnected(wasConnected);
    vi.useRealTimers();
  }
});

it.each([true, false])('keeps history reads lightweight after background polling and invalidation (connected: %s)', async connected => {
  vi.useFakeTimers();
  const client = new QueryClient();
  const list = vi.spyOn(api.sessions, 'list').mockResolvedValue({ sessions: [], view: 'summary' });
  function History() { useQuery(projectSessionSummaryOptions(connected, 'project')); return null; }
  const view = render(<QueryClientProvider client={client}><History /></QueryClientProvider>);
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(list).toHaveBeenCalledExactlyOnceWith(undefined, 'project', expect.any(AbortSignal), 'summary', undefined, true);
    await act(async () => { await vi.advanceTimersByTimeAsync(14000); });
    expect(list).toHaveBeenCalledTimes(connected ? 1 : 2);
    await act(async () => { await client.invalidateQueries({ queryKey: ['project-sessions', 'project'] }); });
    expect(list).toHaveBeenCalledTimes(connected ? 2 : 3);
    expect(list.mock.calls.every(call => call[3] === 'summary')).toBe(true);
  } finally {
    view.unmount();
    client.clear();
    list.mockRestore();
    vi.useRealTimers();
  }
});

it('does not read native previews in the global navigation list', async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  const list = vi.spyOn(api.sessions, 'list').mockResolvedValue({sessions:[],view:'summary'});
  function View() { useWorkspaceSessionList(undefined, {background:true}); return null; }
  const view = render(<QueryClientProvider client={client}><View/></QueryClientProvider>);
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    await act(async () => { await client.invalidateQueries({queryKey:['sessions']}); });
    expect(list.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(list.mock.calls.every(call => call[3] === 'summary')).toBe(true);
  } finally {
    view.unmount(); client.clear(); list.mockRestore(); vi.useRealTimers();
  }
});
