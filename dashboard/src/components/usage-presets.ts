export function shiftDate(date: string, days: number) {
  return new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
}
export function usagePresets(timezone: string, now = Date.now()) {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(now);
  const yesterday = shiftDate(today, -1),
    first = today.slice(0, 7) + '-01',
    last = shiftDate(first, -1);
  return [
    { label: '今天', from: today, to: today },
    { label: '昨天', from: yesterday, to: yesterday },
    { label: '近 24 小时', from: '', to: '', rolling: true },
    ...[7, 14, 30].map((n) => ({ label: `近 ${n} 天`, from: shiftDate(today, 1 - n), to: today })),
    { label: '本月', from: first, to: today },
    { label: '上月', from: last.slice(0, 7) + '-01', to: last },
  ];
}
