import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { api, type Session } from '../src/lib/api';
import { useWorkspaceSessionList } from '../src/lib/workspace-session-list';

it.each(['completed','running'])('polls only lists with live native sessions (%s)', async status => {
  vi.useFakeTimers();
  const client = new QueryClient();
  const session = {id:'tab',status,cli_type:'codex'} as Session;
  const list = vi.spyOn(api.sessions,'list').mockResolvedValue({sessions:[session]});
  function View() { useWorkspaceSessionList('project',{background:true}); return null; }
  const view = render(<QueryClientProvider client={client}><View/></QueryClientProvider>);
  try {
    await act(async () => { await vi.advanceTimersByTimeAsync(11_000); });
    if (status === 'running') expect(list.mock.calls.length).toBeGreaterThan(1);
    else expect(list).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
    client.clear();
    list.mockRestore();
    vi.useRealTimers();
  }
});
