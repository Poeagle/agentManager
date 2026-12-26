import {calibrateBrowserClock,resetBrowserClock,formatDisplayTimestamp} from '../src/lib/display-clock';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentQuotaIndicator } from '../src/components/AgentQuotaIndicator';
import { sessionAgent } from '../src/lib/agents';
import { api } from '../src/lib/api';

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    api: { ...actual.api, agentQuota: { read: vi.fn() } },
  };
});

describe('AgentQuotaIndicator with Codex', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(api.agentQuota.read).mockResolvedValue({
      quota: {
        usedPercent: 35,
        remainingPercent: 65,
        windowDurationMins: 10_080,
        resetsAt: 1_787_196_804,
        planType: 'pro',
        checkedAt: '2026-08-13T08:00:00.000Z',
      },
    });
  });

  afterEach(() => { resetBrowserClock(); vi.useRealTimers(); vi.clearAllMocks(); });

  it('shows API-key quota as not applicable without a failure indicator',async()=>{
    vi.mocked(api.agentQuota.read).mockResolvedValue({quota:null,reason:'not_applicable',message:'API key billing'});
    const client=new QueryClient({defaultOptions:{queries:{retry:false}}});render(<QueryClientProvider client={client}><AgentQuotaIndicator agent={sessionAgent({cli_type: 'codex'})}/></QueryClientProvider>);
    await act(async()=>{await vi.advanceTimersByTimeAsync(0);});
    expect(screen.getByText('N/A')).toBeVisible();expect(screen.queryByText('刷新失败')).not.toBeInTheDocument();expect(screen.getByLabelText('Codex 周额度')).toHaveAttribute('title','API key billing');client.clear();
  });

  it('shows the global weekly quota and refreshes it every five minutes', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><AgentQuotaIndicator agent={sessionAgent({cli_type: 'codex'})} /></QueryClientProvider>);

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByLabelText('Codex 周额度剩余 65%')).toBeInTheDocument();
    expect(screen.getByLabelText('Codex 周额度剩余 65%')).toHaveAttribute('title', expect.stringContaining('额度采集完成时间'));
    expect(screen.getByLabelText('Codex 周额度剩余 65%')).toHaveAttribute('title',expect.stringContaining('每分钟后台采集'));
    expect(screen.queryByText(/检测 \d{2}:\d{2}:\d{2}/)).not.toBeInTheDocument();
    expect(api.agentQuota.read).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(api.agentQuota.read).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(295_000); });
    expect(api.agentQuota.read).toHaveBeenCalledTimes(2);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '刷新 Codex 额度' })); });
    expect(api.agentQuota.read).toHaveBeenLastCalledWith('codex', true);
    client.clear();
  });
  it('pauses automatic polling when the page is hidden', async () => {
    const { focusManager } = await import('@tanstack/react-query');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><AgentQuotaIndicator agent={sessionAgent({cli_type: 'codex'})} /></QueryClientProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    focusManager.setFocused(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
    expect(api.agentQuota.read).toHaveBeenCalledTimes(1);
    client.clear(); focusManager.setFocused(undefined);
  });

  it('keeps the weekly reset and checked time in the hover tooltip while preserving card height', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><AgentQuotaIndicator agent={sessionAgent({cli_type: 'codex'})} /></QueryClientProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    act(()=>calibrateBrowserClock(90000,0,0));
    const date = new Date(1_787_196_804 * 1000);
    const card = screen.getByLabelText('Codex 周额度剩余 65%');
    expect(card).toHaveAttribute('title', expect.stringContaining(`周额度重置时间（本地时间）：${date.toLocaleString(undefined, { timeZoneName: 'short' })}`));
    expect(card).toHaveAttribute('title', expect.stringContaining(formatDisplayTimestamp('2026-08-13T08:00:00.000Z')));
    expect(screen.queryByText(/^周重置 /)).not.toBeInTheDocument();
    expect(card).toHaveClass('h-6');
    client.clear();
  });

  it.each([null, 0, -1, NaN, Infinity, 1e20])('shows unknown for an unavailable or invalid reset (%s)', async (resetsAt) => {
    const response = await api.agentQuota.read('codex');
    vi.mocked(api.agentQuota.read).mockResolvedValue({ quota: { ...response.quota, resetsAt } });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><AgentQuotaIndicator agent={sessionAgent({cli_type: 'codex'})} /></QueryClientProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(screen.getByText('65%')).toBeVisible();
    expect(screen.getByLabelText('Codex 周额度剩余 65%')).toHaveAttribute('title', expect.stringContaining('周额度重置时间未知'));
    client.clear();
  });

  it('updates the reset time after a manual refresh', async () => {
    const response = await api.agentQuota.read('codex');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><AgentQuotaIndicator agent={sessionAgent({cli_type: 'codex'})} /></QueryClientProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const nextReset = 1_787_196_804 + 7 * 24 * 60 * 60;
    vi.mocked(api.agentQuota.read).mockResolvedValue({ quota: { ...response.quota, resetsAt: nextReset } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '刷新 Codex 额度' }));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(api.agentQuota.read).toHaveBeenLastCalledWith('codex', true);
    expect(screen.getByLabelText('Codex 周额度剩余 65%')).toHaveAttribute('title',
      expect.stringContaining(new Date(nextReset * 1000).toLocaleString(undefined, { timeZoneName: 'short' })));
    client.clear();
  });

});
