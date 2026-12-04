import type { ScheduledTask } from './api';

export const sessionScheduleDialogWidth = 1040;

export const DAYS = [
  { value: 1, label: '一' },
  { value: 2, label: '二' },
  { value: 3, label: '三' },
  { value: 4, label: '四' },
  { value: 5, label: '五' },
  { value: 6, label: '六' },
  { value: 0, label: '日' },
];

export function scheduleDescription(task: Pick<ScheduledTask, 'schedule_kind' | 'schedule_value' | 'timezone' | 'daily_start_time' | 'daily_end_time' | 'start_conditions' | 'daily_stop_conditions'>): string {
  if (task.schedule_kind === 'interval' && (task.start_conditions || task.daily_stop_conditions)) return `每 ${task.schedule_value} 分钟 · 按条件执行`;
  if (task.schedule_kind === 'interval') return task.daily_start_time && task.daily_end_time
    ? `每天 ${task.daily_start_time}–${task.daily_end_time}${task.daily_end_time < task.daily_start_time ? '（次日）' : ''} · 每 ${task.schedule_value} 分钟`
    : `每 ${task.schedule_value} 分钟 · 全天`;
  if (task.schedule_kind === 'daily') return `每天 ${task.schedule_value}`;
  if (task.schedule_kind === 'weekly') {
    const match = /^([0-6](?:,[0-6])*)@(\d{2}:\d{2})$/.exec(task.schedule_value);
    if (!match) return task.schedule_value;
    const labels = match[1].split(',').map((value) => DAYS.find((day) => day.value === Number(value))?.label).filter(Boolean);
    return `每周${labels.join('、')} ${match[2]}`;
  }
  return `Cron · ${task.schedule_value}`;
}

export function formatScheduledDate(value: string | null, timezone: string, precise = false): string {
  if (!value) return '未安排';
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone,
    ...(precise ? { year: 'numeric' as const, second: '2-digit' as const } : {}),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function scheduledTaskStatus(task: ScheduledTask): string {
  if (!task.enabled) return task.stop_reason ? '已停止' : '已暂停';
  if (task.daily_paused_until && Date.parse(task.daily_paused_until) > Date.now()) return '今日暂停';
  if (task.waiting_reason) return '条件未满足';
  return task.last_status === 'failed' ? '执行失败' : '已启用';
}
