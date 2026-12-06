import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { CloseTabModal } from '../src/components/CloseTabModal';

it('confirms stopping a project and permits retrying rejected stops', async () => {
  let fail!: (error: Error) => void;
  const stop = vi.fn(() => new Promise<void>((_, reject) => { fail = reject; }));
  const cancel = vi.fn();
  render(<CloseTabModal label="项目" sessionCount={2} onStop={stop} onCancel={cancel} />);
  expect(screen.getByRole('button', { name: '取消' })).toHaveFocus();
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(cancel).toHaveBeenCalledOnce();
  expect(screen.getByText(/2 个会话正在运行/)).toBeVisible();
  const action = screen.getByRole('button', { name: '停止并关闭' });
  fireEvent.click(action);
  fireEvent.click(action);
  expect(stop).toHaveBeenCalledOnce();
  expect(action).toBeDisabled();
  await act(async () => fail(new Error('暂时失败，记录保留')));
  expect(screen.getByRole('alert')).toHaveTextContent('暂时失败，记录保留');
  expect(action).toBeEnabled();
});
