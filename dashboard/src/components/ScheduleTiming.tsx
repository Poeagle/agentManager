import {estimatedServerNow,useServerClockSample} from '../lib/display-clock';
import { useMemo, useRef } from 'react';
import { Clock3, Plus, X } from 'lucide-react';
import {
  MAX_SCHEDULE_TIMES,
  nextScheduledAt,
  parseCalendar,
  validateSchedule,
} from '../../../server/src/shared/schedule';
import type { ScheduledTask, ScheduleKind } from '../lib/api';
import { DAYS, formatScheduledDate } from '../lib/scheduled-tasks';

export interface Timing {
  scheduleKind: ScheduleKind;
  once: string;
  missedPolicy:'latest'|'skip';
  intervalMinutes: string;
  cron: string;
  weeklyDays: number[];
  times: string[];
  timezone: string;
}

export function timingFromTask(task?: ScheduledTask): Timing {
  const kind = task?.schedule_kind ?? 'daily';
  const value = task?.schedule_value ?? '09:00';
  const calendar = kind === 'daily' || kind === 'weekly' ? parseCalendar(kind, value) : null;
  return {
    scheduleKind: kind,
    once: kind === 'once' ? value : '',
    missedPolicy:task?.missed_policy ?? 'latest',
    intervalMinutes: kind === 'interval' ? value : '60',
    cron: kind === 'cron' ? value : '0 9 * * 1-5',
    weeklyDays: calendar?.days.length ? calendar.days : [1, 2, 3, 4, 5],
    times: calendar?.times ?? ['09:00'],
    timezone: task?.timezone ?? (Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'),
  };
}

function clockText(input: string) {
  const match = /^(\d{1,2})[:：]?(\d{2})$/.exec(input.trim());
  return match ? match[1].padStart(2, '0') + ':' + match[2] : input;
}

export function scheduleValue({ scheduleKind, once, intervalMinutes, cron, weeklyDays, times }: Timing) {
  if (scheduleKind === 'once') return once;
  if (scheduleKind === 'interval') return intervalMinutes;
  if (scheduleKind === 'cron') return cron;
  return (
    (scheduleKind === 'weekly' ? [...weeklyDays].sort().join(',') + '@' : '') +
    times.map(clockText).sort().join(',')
  );
}

export function timingError(timing: Timing) {
  if (timing.scheduleKind === 'weekly' && !timing.weeklyDays.length) return '请至少选择一天';
  if (['daily', 'weekly'].includes(timing.scheduleKind) && timing.times.includes('')) return '请补全执行时间';
  try {
    validateSchedule(timing.scheduleKind, scheduleValue(timing), timing.timezone);
    return '';
  } catch (error) {
    return error instanceof Error ? error.message : '请检查执行计划';
  }
}

const dayChoices = [
  { label: '周一至周五', days: [1, 2, 3, 4, 5] },
  { label: '周末', days: [6, 0] },
  { label: '全选', days: [1, 2, 3, 4, 5, 6, 0] },
];

export function ScheduleTiming({
  timing,
  change,
  error,
  guarded,
}: {
  timing: Timing;
  change: (patch: Partial<Timing>) => void;
  error: string;
  guarded: boolean;
}) {
  const { scheduleKind: kind, weeklyDays, times, timezone } = timing;
  const weekly = kind === 'weekly';
  const value = scheduleValue(timing);
  const inputs = useRef<HTMLDivElement>(null);
  const clock=useServerClockSample();
  const preview = useMemo(() => {
    if (error || (kind !== 'daily' && kind !== 'weekly')) return [];
    let cursor = estimatedServerNow(clock);
    return Array.from({ length: 3 }, () => {
      const next = nextScheduledAt(kind, value, timezone, cursor);
      cursor = Date.parse(next);
      return formatScheduledDate(next);
    });
  }, [error, kind, value, timezone, clock]);

  function addTime() {
    change({ times: [...times, ''] });
    requestAnimationFrame(() =>
      inputs.current?.querySelectorAll<HTMLInputElement>('input[type=text]')[times.length]?.focus(),
    );
  }
  return (
    <div className="schedule-cycle text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex items-center gap-2">
          执行周期
          <select
            aria-label="执行周期"
            value={kind}
            onChange={(e) => change({ scheduleKind: e.target.value as ScheduleKind })}
          >
            <option value="once">仅一次</option>
            <option value="interval">按间隔</option>
            <option value="daily">每天</option>
            <option value="weekly">每周</option>
            <option value="cron">Cron</option>
          </select>
        </label>
        {kind === 'once' && <label>执行日期时间
          <input type="datetime-local" required value={value} onChange={e=>change({once:e.target.value})}/>
        </label>}
        {kind === 'interval' && (
          <>
            <label className="inline-flex items-center gap-2">
              每
              <input
                aria-label="执行间隔"
                type="number"
                required
                min={1}
                max={525600}
                value={value}
                className="w-24"
                onChange={(e) => change({ intervalMinutes: e.target.value })}
              />
              分钟
            </label>
            <div className="schedule-shortcuts">
              {[5, 15, 30, 60].map((n) => (
                <button
                  key={n}
                  type="button"
                  aria-pressed={value === String(n)}
                  onClick={() => change({ intervalMinutes: String(n) })}
                >
                  {n === 60 ? '1 小时' : n + ' 分钟'}
                </button>
              ))}
            </div>
          </>
        )}
        <label className="inline-flex items-center gap-2">错过计划
          <select value={timing.missedPolicy} onChange={e=>change({missedPolicy:e.target.value as Timing['missedPolicy']})}>
            <option value="latest">合并补跑一次</option>
            <option value="skip">迟到满 1 分钟跳过</option>
          </select>
        </label>
        {kind === 'cron' && (
          <>
            <label className="inline-flex items-center gap-2">
              Cron 表达式
              <input
                className="w-44 font-mono"
                required
                value={value}
                onChange={(e) => change({ cron: e.target.value })}
              />
            </label>
            <span>分　时　日　月　星期</span>
          </>
        )}
        {weekly && (
          <>
            <div className="schedule-weekdays">
              {DAYS.map((day) => {
                const active = weeklyDays.includes(day.value);
                return (
                  <button
                    type="button"
                    key={day.value}
                    aria-label={`星期${day.label}`}
                    aria-pressed={active}
                    onClick={() =>
                      change({
                        weeklyDays: active
                          ? weeklyDays.filter((d) => d !== day.value)
                          : [...weeklyDays, day.value],
                      })
                    }
                  >
                    {day.label}
                  </button>
                );
              })}
            </div>
            <div className="schedule-shortcuts">
              {dayChoices.map(({ label, days }) => (
                <button
                  key={label}
                  type="button"
                  onClick={() => change({ weeklyDays: days })}
                  aria-pressed={
                    days.length === weeklyDays.length && days.every((day) => weeklyDays.includes(day))
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      {(weekly || kind === 'daily') && (
        <div ref={inputs} className="schedule-times">
          <span>执行时间</span>
          {times.map((time, index) => (
            <div className="schedule-clock" key={index}>
              <input
                type="text"
                required
                placeholder="HH:mm"
                inputMode="numeric"
                maxLength={5}
                aria-label={(weekly ? '每周执行时间' : '执行时间') + (index ? ' ' + (index + 1) : '')}
                value={time}
                aria-invalid={!!time && times.indexOf(time) !== index}
                onFocus={(e) => e.target.select()}
                onBlur={() => change({ times: times.map((t, i) => (i === index ? clockText(t) : t)) })}
                onPaste={(e) => {
                  const pasted = e.clipboardData
                    .getData('text')
                    .trim()
                    .split(/[,，、;；\s]+/)
                    .map(clockText);
                  if (pasted.length < 2) return;
                  e.preventDefault();
                  if (times.length + pasted.length - 1 > MAX_SCHEDULE_TIMES) {
                    e.currentTarget.setCustomValidity('最多设置 ' + MAX_SCHEDULE_TIMES + ' 个执行时间');
                    e.currentTarget.reportValidity();
                    e.currentTarget.setCustomValidity('');
                    return;
                  }
                  e.currentTarget.setCustomValidity('');
                  change({ times: [...times.slice(0, index), ...pasted, ...times.slice(index + 1)] });
                }}
                onChange={(e) => {
                  e.target.setCustomValidity('');
                  change({ times: times.map((t, i) => (i === index ? e.target.value : t)) });
                }}
              />
              <label className="schedule-picker" title="选择时间">
                <Clock3 size={14} />
                <input
                  type="time"
                  aria-label={`选择时间 ${index + 1}`}
                  value={/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : ''}
                  onClick={(e) => {
                    if (e.currentTarget.showPicker) {
                      try {
                        e.currentTarget.showPicker();
                        e.preventDefault();
                      } catch {
                        /* Native picker fallback. */
                      }
                    }
                  }}
                  onChange={(e) => change({ times: times.map((t, i) => (i === index ? e.target.value : t)) })}
                />
              </label>
              {times.length > 1 && (
                <button
                  type="button"
                  aria-label={`删除时间 ${index + 1}`}
                  onClick={() => change({ times: times.filter((_, i) => i !== index) })}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          ))}
          <button
            type="button"
            className="schedule-add"
            title="也可以在时间框粘贴多组时间"
            onClick={addTime}
            disabled={times.length >= MAX_SCHEDULE_TIMES || times.includes('')}
          >
            <Plus size={14} />
            添加时间
          </button>
          {times.length === 1 && (
            <span className="text-[var(--text-secondary)]">可粘贴多个时间，如 09:00、13:30</span>
          )}
        </div>
      )}
      {error ? (
        <p role="alert" tabIndex={-1} className="text-[var(--error)]">
          {error}
        </p>
      ) : (
        preview.length > 0 && (
          <div className="schedule-preview" aria-live="polite">
            <span>接下来 3 次计划（北京时间）</span>
            {preview.map((date, i) => (
              <time key={i}>{date}</time>
            ))}
            {guarded && <span>触发时仍会检查条件和截止限制</span>}
          </div>
        )
      )}
    </div>
  );
}
