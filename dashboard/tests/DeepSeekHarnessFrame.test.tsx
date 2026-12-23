import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { DeepSeekHarnessFrame } from '../src/components/DeepSeekHarnessFrame';

it('names the Agents workspace plugin when the Harness connection times out and allows retry', () => {
  vi.useFakeTimers();
  try {
    const { unmount } = render(<DeepSeekHarnessFrame url="https://harness.example.test" path="/project" />);
    act(() => vi.advanceTimersByTime(20_000));
    expect(screen.getByRole('alert')).toHaveTextContent('Agents 工作区插件');
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(screen.getByRole('status')).toHaveTextContent('正在打开 DeepSeek Harness 工作区');
    unmount();
  } finally {
    vi.useRealTimers();
  }
});
