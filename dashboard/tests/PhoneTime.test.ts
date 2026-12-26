import { expect, it } from 'vitest';
import { phoneTimeLabel } from '../src/lib/phone-time';

const now = Date.parse('2026-11-01T08:10:00+08:00');

it('groups consecutive messages by the gap to their predecessor', () => {
  const first = '2026-11-01T00:00:00Z';
  expect(phoneTimeLabel(first, null, now)).toBe('08:00');
  expect(phoneTimeLabel('2026-11-01 00:04:59', first, now)).toBe('');
  expect(phoneTimeLabel('2026-11-01 00:05:00', first, now)).toBe('08:05');
  expect(phoneTimeLabel('invalid', first, now)).toBe('');
});

it('splits at Beijing midnight, adding the year only for earlier years', () => {
  const prior = '2026-10-31T15:59:59Z';
  expect(phoneTimeLabel(prior, null, now)).toBe('10-31 23:59');
  expect(phoneTimeLabel('2026-10-31T16:00:00Z', prior, now)).toBe('00:00');
  expect(phoneTimeLabel('2025-11-01 00:00:00', null, now)).toBe('2025-11-01 08:00');
});
