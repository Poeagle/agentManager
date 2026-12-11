import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SessionFeedbackCards } from '../src/components/SessionFeedbackCards';

afterEach(() => vi.unstubAllGlobals());

it('loads the impact and evidence only when the feedback card is opened', async () => {
  const request = vi.fn(async () => Response.json({ content: '## 实际影响\n\n发布验收中断。' }));
  vi.stubGlobal('fetch', request);
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><SessionFeedbackCards tabId="tab" nativeId="native" records={[
    { id: 'feedback-id', title: '修正发布校验', category: 'workflow', created_at: '2026-12-10T01:30:00Z', revision: 'one' },
  ]} /></QueryClientProvider>);

  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /流程反馈\s*修正发布校验/ }));
  const dialog = await screen.findByRole('dialog', { name: '修正发布校验' });
  expect(await within(dialog).findByText('发布验收中断。')).toBeVisible();
  expect(request).toHaveBeenCalledWith('/api/sessions/tab/feedback?native_id=native&record_id=feedback-id', expect.anything());
});
