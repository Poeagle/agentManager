import { usePhoneCardDismissals } from '../src/lib/phone-card-dismissals';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as phoneWorkspace from '../src/lib/phone-workspace';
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
  expect(dialog.querySelector('footer')).toBeNull();
  expect(request).toHaveBeenCalledWith('/api/sessions/tab/feedback?native_id=native&record_id=feedback-id', expect.anything());
});

it('keeps the body first and moves only the generated metadata below the evidence', async () => {
  const request = vi.fn(async () => Response.json({
    content: '# 外层滚动条反复出现\r\n> 项目 ID `demo` · 用户 ID `user` · agent ID `tab`\r\n> 记录时间 2026-12-17T01:30:00Z\r\n> 来源消息 ID `source`\r\n\r\n## 发生了什么\n\n用户重复提醒。\n\n- 保留正文列表\n\n> 保留正文引用 · 原话\n\n## 实际影响\n\n布局返工。\n\n## 证据\n\n提交 2cfe6fa6 已补回归。',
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
  const evidence = await within(dialog).findByText('提交 2cfe6fa6 已补回归。');
  const footer = within(dialog).getByLabelText('反馈来源');
  const metadata = within(footer).getByRole('list');
  expect(within(dialog).getByText('保留正文列表').closest('footer')).toBeNull();
  expect(evidence.compareDocumentPosition(metadata) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(metadata).getAllByRole('listitem').map(item => item.textContent)).toEqual([
    '项目 ID demo', '用户 ID user', 'agent ID tab', '记录时间 2026-12-17T01:30:00Z', '来源消息 ID source',
  ]);
  expect(dialog.querySelectorAll('blockquote')).toHaveLength(1);
  expect(dialog.querySelector('blockquote')).toHaveTextContent('保留正文引用 · 原话');
  expect(within(dialog).queryByRole('heading', { level: 1 })).not.toBeInTheDocument();
  expect(within(dialog).getByRole('heading', { name: '发生了什么' })).toBeVisible();
  expect(within(dialog).queryByRole('button', { name: /查看源码|返回预览/ })).not.toBeInTheDocument();
  for (const text of ['用户重复提醒。', '布局返工。', '提交 2cfe6fa6 已补回归。']) {
    expect(await within(dialog).findByText(text)).toBeVisible();
  }
  fireEvent.click(within(header).getByRole('button', { name: '关闭外层滚动条反复出现' }));
  expect(dialog).not.toBeInTheDocument();
});

it('returns from enlarged code to feedback and then to the phone conversation one tap at a time', async () => {
  const phone = vi.spyOn(phoneWorkspace, 'useTouchPhone').mockReturnValue(true);
  vi.stubGlobal('fetch', async () => Response.json({ content: '检查结果\n\n```ts\nconst count = 0;\n```' }));
  const client = new QueryClient();
  const view = render(<QueryClientProvider client={client}><SessionFeedbackCards tabId="tab" nativeId="native" records={[
    { id: 'code-feedback', title: '检查记录', created_at: '2026-12-10T01:30:00Z', revision: 'one' },
  ]} /></QueryClientProvider>);
  const tap = (target: HTMLElement) => {
    fireEvent(target, Object.assign(new MouseEvent('pointerdown', { bubbles: true }), { pointerType: 'touch', isPrimary: true }));
    fireEvent.click(target);
  };
  try {
    tap(screen.getByRole('button', { name: /反馈.*检查记录/ }));
    const feedback = screen.getByRole('dialog', { name: '检查记录' });
    const body = await within(feedback).findByText('检查结果');
    tap(within(feedback).getByRole('button', { name: '放大代码' }));
    const code = screen.getByRole('dialog', { name: /代码预览/ });
    tap(within(code).getByLabelText('代码内容'));
    expect(code).not.toBeInTheDocument();
    expect(feedback).toBeVisible();
    fireEvent.click(body);
    expect(feedback).toBeVisible();
    tap(body);
    expect(feedback).not.toBeInTheDocument();
  } finally {
    view.unmount();
    client.clear();
    phone.mockRestore();
  }
});

it('limits phone dismissals to the same account, conversation and record version', () => {
  function Cards({ user, native = 'a', revision = 'one' }: { user: string | null; native?: string; revision?: string }) {
    const dismissals = usePhoneCardDismissals(user);
    return <SessionFeedbackCards tabId="tab" nativeId={native} dismissals={dismissals} records={[
      { id: 'sample', title: '示例', created_at: '2026-12-10T01:30:00Z', revision },
    ]} />;
  }
  const storage = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => storage.get(key), setItem: (key: string, value: string) => storage.set(key, value) });
  const view = render(<Cards user="owner" />);
  const card = () => screen.queryByRole('button', { name: /反馈.*示例/ });
  fireEvent.keyDown(card()!, { key: 'Delete' });
  expect(card()).toBeNull();
  view.rerender(<Cards user="owner" revision="two" />);
  expect(card()).toBeVisible();
  view.rerender(<Cards user="owner" native="b" />);
  expect(card()).toBeVisible();
  view.rerender(<Cards user="other" />);
  expect(card()).toBeVisible();
  view.rerender(<Cards user={null} />);
  expect(card()).toBeVisible();
  view.rerender(<Cards user="owner" />);
  expect(card()).toBeNull();
});
