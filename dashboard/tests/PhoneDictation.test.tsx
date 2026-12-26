import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, act } from '@testing-library/react';
import { PhoneDictation } from '../src/components/PhoneDictation';

class Input {
  start = vi.fn();
  stop = vi.fn();
  abort = vi.fn();
  declare onend: () => void;
  declare onerror: (event: { error: string }) => void;
  declare onresult: (event: { results: unknown[] }) => void;
}
afterEach(() => vi.unstubAllGlobals());
function setup() {
  const input = new Input();
  vi.stubGlobal(
    'SpeechRecognition',
    class {
      constructor() {
        return input;
      }
    },
  );
  const insert = vi.fn();
  const view = render(<PhoneDictation insert={insert} />);
  fireEvent.click(screen.getByRole('button', { name: '语音输入' }));
  expect(input.start).toHaveBeenCalledOnce();
  return { input, insert, view };
}
it('falls back to keyboard dictation when speech recognition is unavailable', () => {
  vi.stubGlobal('SpeechRecognition', undefined);
  vi.stubGlobal('webkitSpeechRecognition', undefined);
  const focus = vi.fn();
  render(<PhoneDictation insert={focus} />);
  fireEvent.click(screen.getByRole('button', { name: '语音输入' }));
  expect(focus).toHaveBeenCalledWith('');
  expect(screen.getByRole('status')).toHaveTextContent('键盘');
});
it('handles a denied microphone without inserting partial results', () => {
  const { input, insert } = setup();
  act(() => input.onerror({ error: 'not-allowed' }));
  expect(screen.getByRole('status')).toHaveTextContent('权限');
  expect(insert).not.toHaveBeenCalled();
});
it.each(['cancel', 'leave', 'switch'])('discards late recognition after %s', (action) => {
  const { input, insert, view } = setup();
  if (action === 'cancel') fireEvent.click(screen.getByRole('button', { name: '取消语音输入' }));
  if (action === 'leave') fireEvent(window, new Event('pagehide'));
  if (action === 'switch') view.unmount();
  expect(input.abort).toHaveBeenCalledOnce();
  act(() => {
    input.onresult({ results: [{ isFinal: true, 0: { transcript: '不应插入' } }] });
    input.onend();
  });
  expect(insert).not.toHaveBeenCalled();
});
it('keeps the editor usable if speech recognition stops unexpectedly', () => {
  const { input, insert } = setup();
  input.stop.mockImplementation(() => {
    throw new Error('session closed');
  });
  fireEvent.click(screen.getByRole('button', { name: '结束语音输入' }));
  expect(screen.getByRole('status')).toHaveTextContent('重试');
  expect(insert).not.toHaveBeenCalled();
});
