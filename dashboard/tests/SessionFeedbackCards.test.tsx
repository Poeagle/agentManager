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

it('opens a three-field clue in the existing feedback card without assigning a category', async () => {
  const request = vi.fn(async () => Response.json({
    content: '# 外层滚动条反复出现\n\n## 发生了什么\n\n用户重复提醒。\n\n## 实际影响\n\n布局返工。\n\n## 证据\n\n提交 2cfe6fa6 已补回归。',
  }));
  vi.stubGlobal('fetch', request);
  const client = new QueryClient();
  render(<QueryClientProvider client={client}><SessionFeedbackCards tabId="tab" nativeId="native" records={[
    { id: 'clue-id', title: '外层滚动条反复出现', created_at: '2026-12-17T01:30:00Z', revision: 'one' },
  ]} /></QueryClientProvider>);

  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /^反馈\s*外层滚动条反复出现$/ }));
  const dialog = await screen.findByRole('dialog', { name: '外层滚动条反复出现' });
  const header = dialog.querySelector('header')!;
  expect(header).not.toHaveTextContent('外层滚动条反复出现');
  expect(await within(dialog).findByRole('heading', { name: '外层滚动条反复出现' })).toBeVisible();
  fireEvent.click(within(header).getByRole('button', { name: '查看源码' }));
  expect(dialog.querySelector('pre')).toHaveTextContent('# 外层滚动条反复出现');
  fireEvent.click(within(header).getByRole('button', { name: '返回预览' }));
  for (const text of ['用户重复提醒。', '布局返工。', '提交 2cfe6fa6 已补回归。']) {
    expect(await within(dialog).findByText(text)).toBeVisible();
  }
  fireEvent.click(within(header).getByRole('button', { name: '关闭外层滚动条反复出现' }));
  expect(dialog).not.toBeInTheDocument();
});
