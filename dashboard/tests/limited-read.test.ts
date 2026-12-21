import { expect, it, vi } from 'vitest';
import { createLimitedRead } from '../src/lib/limited-read';

it('bounds simultaneous reads, skips cancelled work and frees capacity after errors', async () => {
  const read = createLimitedRead(2);
  const signal = new AbortController().signal;
  const cancelled = new AbortController();
  const started: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const run = async (name: string) => {
    started.push(name);
    await gate;
    if (name === 'first') throw new Error('offline');
    return name;
  };
  const first = read(signal, () => run('first'));
  const second = read(signal, () => run('second'));
  const skipped = vi.fn();
  const third = read(cancelled.signal, skipped);
  const last = read(signal, () => run('last'));
  await Promise.resolve();
  expect(started).toEqual(['first', 'second']);
  cancelled.abort();
  await expect(third).rejects.toMatchObject({ name: 'AbortError' });
  finish();
  await expect(first).rejects.toThrow('offline');
  await expect(Promise.all([second, last])).resolves.toEqual(['second', 'last']);
  expect(skipped).not.toHaveBeenCalled();
});
