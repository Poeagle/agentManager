import { describe, expect, it, vi } from 'vitest';
import { isWithinDailyWindow, nextScheduledAt, validateDailyWindow, validateSchedule } from '../src/shared/schedule.js';

describe('scheduled task recurrence', () => {
  const window = { daily_start_time: '09:00', daily_end_time: '18:00' };
  it('anchors interval times to the daily start rather than drifting from save or tick time', () => {
    const next = (from: string) => nextScheduledAt('interval', '30', 'Asia/Taipei', Date.parse(from), window);
    expect(next('2026-10-13T00:10:15Z')).toBe('2026-10-13T01:00:00.000Z');
    expect(next('2026-10-13T01:00:15Z')).toBe('2026-10-13T01:30:00.000Z');
    expect(next('2026-10-13T09:30:15Z')).toBe('2026-10-14T01:00:00.000Z');
    expect(next('2026-10-13T10:00:00Z')).toBe('2026-10-14T01:00:00.000Z');
    expect(isWithinDailyWindow(window, 'Asia/Taipei', Date.parse('2026-10-13T01:00:00Z'))).toBe(true);
    expect(isWithinDailyWindow(window, 'Asia/Taipei', Date.parse('2026-10-13T10:00:00Z'))).toBe(false);
  });

  it('supports cross-midnight windows and intervals longer than a window', () => {
    const overnight = { daily_start_time: '22:00', daily_end_time: '02:00' };
    expect(nextScheduledAt('interval', '90', 'UTC', Date.parse('2026-10-13T23:30:15Z'), overnight)).toBe('2026-10-14T01:00:00.000Z');
    expect(nextScheduledAt('interval', '90', 'UTC', Date.parse('2026-10-14T01:00:15Z'), overnight)).toBe('2026-10-14T22:00:00.000Z');
    expect(isWithinDailyWindow(overnight, 'UTC', Date.parse('2026-10-14T01:59:59Z'))).toBe(true);
    expect(isWithinDailyWindow(overnight, 'UTC', Date.parse('2026-10-14T02:00:00Z'))).toBe(false);
    expect(nextScheduledAt('interval', '1000', 'UTC', Date.parse('2026-10-13T09:00:01Z'), window)).toBe('2026-10-14T09:00:00.000Z');
  });

  it('uses the selected timezone across DST changes', () => {
    expect(nextScheduledAt('interval', '30', 'America/New_York', Date.parse('2026-03-07T23:00:00Z'), window)).toBe('2026-03-08T13:00:00.000Z');
    expect(nextScheduledAt('interval', '30', 'America/New_York', Date.parse('2026-10-31T22:00:00Z'), window)).toBe('2026-11-01T14:00:00.000Z');
  });

  it('rejects incomplete, equal, malformed and incompatible windows', () => {
    expect(() => validateDailyWindow('interval', { daily_start_time: '09:00' })).toThrow(/同时设置/);
    expect(() => validateDailyWindow('interval', { daily_start_time: '09:00', daily_end_time: '09:00' })).toThrow(/不能相同/);
    expect(() => validateDailyWindow('interval', { daily_start_time: '25:00', daily_end_time: '18:00' })).toThrow(/HH:mm/);
    expect(() => validateDailyWindow('daily', window)).toThrow(/仅适用于/);
  });
  it('calculates intervals without depending on a browser timezone', () => {
    expect(nextScheduledAt('interval', '15', 'Asia/Taipei', Date.parse('2026-08-13T00:00:00Z')))
      .toBe('2026-08-13T00:15:00.000Z');
  });

  it('calculates daily and weekly wall-clock times in the selected timezone', () => {
    expect(nextScheduledAt('daily', '09:30', 'Asia/Taipei', Date.parse('2026-08-13T00:00:00Z')))
      .toBe('2026-08-13T01:30:00.000Z');
    // 2026-08-13 is Thursday (4); the next Monday at 09:00 Taipei time.
    expect(nextScheduledAt('weekly', '1@09:00', 'Asia/Taipei', Date.parse('2026-08-13T02:00:00Z')))
      .toBe('2026-08-17T01:00:00.000Z');
  });

  it('uses exact clock pairs across days, weekdays and DST gaps', () => {
    const next = (from: string) => nextScheduledAt('daily', '17:00,09:00,13:30', 'Asia/Taipei', Date.parse(from));
    expect(next('2026-08-13T01:00:00Z')).toBe('2026-08-13T05:30:00.000Z');
    expect(next('2026-08-13T05:30:30Z')).toBe('2026-08-13T09:00:00.000Z');
    expect(next('2026-08-13T09:00:00Z')).toBe('2026-08-14T01:00:00.000Z');
    expect(nextScheduledAt('weekly', '0,4@08:00,15:15', 'UTC', Date.parse('2026-08-13T15:15Z')))
      .toBe('2026-08-16T08:00:00.000Z');
    expect(nextScheduledAt('daily', '02:30,03:15', 'America/New_York', Date.parse('2026-03-08T06:00Z')))
      .toBe('2026-03-08T07:15:00.000Z');
    for (const value of ['09:00,', '09:00,24:00', '09:00,09:00', '09:00,13:60', '9:00', '09:00,'.repeat(41)]) {
      expect(() => validateSchedule('daily', value, 'UTC')).toThrow();
      expect(() => validateSchedule('weekly', '1@' + value, 'UTC')).toThrow();
    }
  });

  it('supports five-field cron lists, ranges, and steps', () => {
    expect(nextScheduledAt('cron', '*/15 9-10 * * 1-5', 'UTC', Date.parse('2026-08-13T08:59:30Z')))
      .toBe('2026-08-13T09:00:00.000Z');
    expect(() => validateSchedule('cron', 'not cron', 'UTC')).toThrow(/5 个字段/);
    expect(() => validateSchedule('daily', '25:00', 'UTC')).toThrow(/HH:mm/);
    expect(() => validateSchedule('interval', '0', 'UTC')).toThrow(/1–525600/);
  });
});

it('uses the task zone for a single local date and rejects clock gaps or past triggers',()=>{
  expect(nextScheduledAt('once','2030-01-02T09:30','Asia/Taipei',0)).toBe('2030-01-02T01:30:00.000Z');
  expect(()=>nextScheduledAt('once','2026-03-08T02:30','America/New_York',0)).toThrow();
  expect(nextScheduledAt('once','2026-11-01T01:30','America/New_York',0)).toBe('2026-11-01T05:30:00.000Z');
  expect(()=>nextScheduledAt('once','2000-01-01T00:00','UTC',Date.parse('2001-01-01'))).toThrow();
});

it('bounds timezone conversions for weekly schedules and finds the second occurrence after a clock rollback', () => {
  expect(nextScheduledAt('daily','01:30','America/New_York',Date.parse('2026-11-01T05:45Z')))
    .toBe('2026-11-01T06:30:00.000Z');
  expect(nextScheduledAt('daily','01:45','Australia/Lord_Howe',Date.parse('2026-04-04T14:50Z')))
    .toBe('2026-04-04T15:15:00.000Z');
  const conversions = vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts');
  try {
    expect(nextScheduledAt('weekly','1@09:00','Asia/Taipei',Date.parse('2026-08-17T01:00Z')))
      .toBe('2026-08-24T01:00:00.000Z');
    expect(conversions.mock.calls.length).toBeLessThan(40);
  } finally { conversions.mockRestore(); }
});
