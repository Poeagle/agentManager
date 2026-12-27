export type ScheduleKind = 'interval' | 'daily' | 'weekly' | 'cron' | 'once';

export interface DailyExecutionWindow {
  daily_start_time?: string | null;
  daily_end_time?: string | null;
}

interface ParsedField {
  values: Set<number>;
  wildcard: boolean;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string): Intl.DateTimeFormat {
  let value = formatterCache.get(timezone);
  if (!value) {
    value = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      weekday: 'short',
    });
    // Force timezone validation now instead of during the scheduler tick.
    value.format(new Date());
    if (formatterCache.size >= 128) formatterCache.delete(formatterCache.keys().next().value!);
    formatterCache.set(timezone, value);
  }
  return value;
}

export function localScheduleTime(instant: string | number, timezone: string): string {
  const parts: Record<string, string> = {};
  for (const part of formatter(timezone).formatToParts(new Date(instant))) parts[part.type] = part.value;
  return parts.year + '-' + parts.month + '-' + parts.day + 'T' + parts.hour + ':' + parts.minute;
}

/** Check both offsets around a clock change. Never silently shift a nonexistent local time. */
export function scheduleInstant(value: string, timezone: string): string {
  const wall = Date.parse(value + ':00Z');
  if (/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value) && Number.isFinite(wall)) {
    for (const probe of [wall - 86400000, wall, wall + 86400000]) {
      const offset = Date.parse(localScheduleTime(probe, timezone) + ':00Z') - probe;
      const instant = wall - offset;
      if (localScheduleTime(instant, timezone) === value) return new Date(instant).toISOString();
    }
  }
  throw Error('请填写任务时区内有效的日期和时间');
}

export function isValidTimezone(timezone: string): boolean {
  if (!timezone || timezone.length > 100) return false;
  try {
    formatter(timezone);
    return true;
  } catch {
    return false;
  }
}

export function parseClock(value: string): { hour: number; minute: number } {
  const match = /^(\d{2}):(\d{2})$/.exec(value);
  if (!match) throw new Error('时间格式必须为 HH:mm');
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) throw new Error('时间格式必须为 HH:mm');
  return { hour, minute };
}

function expandPart(part: string, min: number, max: number, normalize?: (value: number) => number): number[] {
  const [base, stepRaw] = part.split('/');
  if (!base || part.split('/').length > 2) throw new Error('Cron 字段格式错误');
  const step = stepRaw === undefined ? 1 : Number(stepRaw);
  if (!Number.isInteger(step) || step < 1) throw new Error('Cron 步长必须为正整数');

  let start: number;
  let end: number;
  if (base === '*') {
    start = min;
    end = max;
  } else if (base.includes('-')) {
    const pair = base.split('-').map(Number);
    if (pair.length !== 2 || pair.some((value) => !Number.isInteger(value))) throw new Error('Cron 范围格式错误');
    [start, end] = pair;
  } else {
    start = Number(base);
    end = start;
  }
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
    throw new Error(`Cron 字段必须在 ${min}-${max} 之间`);
  }
  const values: number[] = [];
  for (let value = start; value <= end; value += step) values.push(normalize ? normalize(value) : value);
  return values;
}

function parseField(raw: string, min: number, max: number, normalize?: (value: number) => number): ParsedField {
  if (!raw) throw new Error('Cron 字段不能为空');
  const values = new Set<number>();
  for (const part of raw.split(',')) {
    for (const value of expandPart(part, min, max, normalize)) values.add(value);
  }
  if (values.size === 0) throw new Error('Cron 字段不能为空');
  return { values, wildcard: raw === '*' };
}

interface CronSpec {
  minute: ParsedField;
  hour: ParsedField;
  day: ParsedField;
  month: ParsedField;
  weekday: ParsedField;
}

function parseCron(value: string): CronSpec {
  const fields = value.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('Cron 必须包含 5 个字段：分 时 日 月 星期');
  return {
    minute: parseField(fields[0], 0, 59),
    hour: parseField(fields[1], 0, 23),
    day: parseField(fields[2], 1, 31),
    month: parseField(fields[3], 1, 12),
    weekday: parseField(fields[4], 0, 7, (day) => day === 7 ? 0 : day),
  };
}

const weekdayNumbers: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function localParts(at: number, timezone: string) {
  const values: Record<string, string> = {};
  for (const part of formatter(timezone).formatToParts(new Date(at))) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }
  return {
    year: Number(values.year),
    minute: Number(values.minute),
    hour: Number(values.hour),
    day: Number(values.day),
    month: Number(values.month),
    weekday: weekdayNumbers[values.weekday] ?? -1,
  };
}

function findNextMinute(timezone: string, fromMs: number, matches: (parts: ReturnType<typeof localParts>) => boolean): string {
  let candidate = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const maxCandidate = candidate + 370 * 24 * 60 * 60_000;
  while (candidate <= maxCandidate) {
    const parts = localParts(candidate, timezone);
    // Within a local day only hour and minute change. Verify the offset at
    // the end of the block and halve it across a clock change so both
    // occurrences of a repeated time remain eligible in absolute order.
    const first = parts.hour * 60 + parts.minute;
    let span = Math.min(1440 - first, 1 + (maxCandidate - candidate) / 60_000);
    while (span > 1) {
      const end = localParts(candidate + (span - 1) * 60_000, timezone);
      if (end.year === parts.year && end.month === parts.month && end.day === parts.day &&
          end.hour * 60 + end.minute === first + span - 1) break;
      span = Math.floor(span / 2);
    }
    for (let offset = 0; offset < span; offset++) {
      parts.hour = Math.floor((first + offset) / 60);
      parts.minute = (first + offset) % 60;
      if (matches(parts)) return new Date(candidate + offset * 60_000).toISOString();
    }
    candidate += span * 60_000;
  }
  throw new Error('无法在未来 370 天内找到下一次执行时间');
}

// 40 HH:mm values plus a full weekday prefix fit the 256-character tool field.
export const MAX_SCHEDULE_TIMES = 40;
export const programTimeoutHelp = 'For runtime=workflow, set timeouts only at program.steps[].timeout. Omit program.timeout. Standalone programs use program.timeout. Values are 1–3600 seconds, default 300.';
export const scheduleValueHelp = 'Once YYYY-MM-DDTHH:mm in task timezone, interval minutes, five-field cron, daily 09:00,13:30,17:00 or weekly 1,3@09:00,13:30 (0 = Sunday). Use 1–40 unique HH:mm times, returned in ascending order.';

export function parseCalendar(kind: 'daily' | 'weekly', value: string) {
  if (value.length > 256) throw new Error('执行计划过长');
  const parts = value.split('@');
  if (kind === 'weekly' && (parts.length !== 2 || !/^[0-6](?:,[0-6])*$/.test(parts[0]))) {
    throw new Error('每周计划格式必须为 星期列表@HH:mm，多个时间用逗号分隔');
  }
  const days = kind === 'weekly' ? [...new Set(parts[0].split(',').map(Number))].sort() : [];
  const times = (kind === 'weekly' ? parts[1] : value).split(',').map(time => time.trim());
  if (times.length > MAX_SCHEDULE_TIMES) throw new Error(`最多设置 ${MAX_SCHEDULE_TIMES} 个执行时间`);
  times.forEach(parseClock);
  if (new Set(times).size !== times.length) throw new Error('执行时间重复，请修改或删除重复项');
  return { days, times: times.sort() };
}

export function validateSchedule(kind: ScheduleKind, value: string, timezone: string): string {
  if (!isValidTimezone(timezone)) throw new Error('无效的时区');
  if (kind === 'once') {
    scheduleInstant(value, timezone);
    return value;
  }
  if (kind === 'interval') {
    const minutes = Number(value);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 525_600) {
      throw new Error('执行间隔必须为 1–525600 分钟');
    }
    return value;
  }
  if (kind === 'daily' || kind === 'weekly') {
    const { days, times } = parseCalendar(kind, value);
    return (days.length ? days.join(',') + '@' : '') + times.join(',');
  }
  if (kind === 'cron') {
    parseCron(value);
    return value;
  }
  throw new Error('不支持的周期类型');
}

export function validateDailyWindow(kind: ScheduleKind, window: DailyExecutionWindow): void {
  const start = window.daily_start_time;
  const end = window.daily_end_time;
  if (start == null && end == null) return;
  if (!start || !end) throw new Error('每日执行时段必须同时设置开始和结束时间');
  if (kind !== 'interval') throw new Error('每日执行时段仅适用于按间隔执行');
  parseClock(start);
  parseClock(end);
  if (start === end) throw new Error('每日开始和结束时间不能相同；全天执行请关闭时段限制');
}

function windowPosition(at: number, timezone: string, window: DailyExecutionWindow) {
  const start = parseClock(window.daily_start_time!);
  const end = parseClock(window.daily_end_time!);
  const parts = localParts(at, timezone);
  const startMinute = start.hour * 60 + start.minute;
  const endMinute = end.hour * 60 + end.minute;
  return {
    offset: (parts.hour * 60 + parts.minute - startMinute + 1440) % 1440,
    length: (endMinute - startMinute + 1440) % 1440,
  };
}

export function isWithinDailyWindow(window: DailyExecutionWindow, timezone: string, at = Date.now()): boolean {
  if (window.daily_start_time == null && window.daily_end_time == null) return true;
  validateDailyWindow('interval', window);
  const { offset, length } = windowPosition(at, timezone, window);
  return offset < length;
}

export function nextScheduledAt(kind: ScheduleKind, value: string, timezone: string, fromMs = Date.now(), window: DailyExecutionWindow = {}): string {
  const normalized = validateSchedule(kind, value, timezone);
  validateDailyWindow(kind, window);
  if (kind === 'once') {
    const instant = scheduleInstant(value, timezone);
    if (Date.parse(instant) <= fromMs) throw Error('单次执行时间必须晚于当前时间');
    return instant;
  }
  if (kind === 'interval' && window.daily_start_time && window.daily_end_time) {
    const start = parseClock(window.daily_start_time);
    const end = parseClock(window.daily_end_time);
    const startMinute = start.hour * 60 + start.minute;
    const length = (end.hour * 60 + end.minute - startMinute + 1440) % 1440;
    return findNextMinute(timezone, fromMs, (parts) => {
      const offset = (parts.hour * 60 + parts.minute - startMinute + 1440) % 1440;
      return offset < length && offset % Number(value) === 0;
    });
  }
  if (kind === 'interval') return new Date(fromMs + Number(value) * 60_000).toISOString();

  if (kind === 'daily' || kind === 'weekly') {
    const [first, second] = normalized.split('@');
    const days = second ? new Set(first.split(',').map(Number)) : null;
    const minutes = new Set((second ?? first).split(',').map(time => {
      const { hour, minute } = parseClock(time);
      return hour * 60 + minute;
    }));
    return findNextMinute(timezone, fromMs, parts =>
      (!days || days.has(parts.weekday)) && minutes.has(parts.hour * 60 + parts.minute));
  }

  const cron = parseCron(value);
  return findNextMinute(timezone, fromMs, (parts) => {
    const dayMatch = cron.day.values.has(parts.day);
    const weekdayMatch = cron.weekday.values.has(parts.weekday);
    const calendarDayMatch = cron.day.wildcard && cron.weekday.wildcard
      ? true
      : cron.day.wildcard
        ? weekdayMatch
        : cron.weekday.wildcard
          ? dayMatch
          : dayMatch || weekdayMatch;
    return cron.minute.values.has(parts.minute)
      && cron.hour.values.has(parts.hour)
      && cron.month.values.has(parts.month)
      && calendarDayMatch;
  });
}

export function stageDependencies(stage: {depends_on?: number[]}, index: number) {
  return stage.depends_on ?? (index ? [index] : []);
}
