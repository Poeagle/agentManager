import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import { DAILY_USAGE_QUERY_KEY, useStreamStore } from '../lib/websocket';
import { UsageStatisticsLabel } from './ConversationStatisticsLabel';

const creditNumber = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });
const browserDay = () => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return start.getTime();
};

export function DailyUserUsageLabel({userId}: {userId: string}) {
  const [day, setDay] = useState(browserDay);
  const connected = useStreamStore(state => state.connected);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const {data, isError} = useQuery({
    queryKey: [...DAILY_USAGE_QUERY_KEY, userId, timezone, day],
    queryFn: ({signal}) => api.auth.dailyUsage(timezone, signal),
    staleTime: connected ? Infinity : 0,
    refetchOnWindowFocus: true,
    refetchInterval: connected ? false : 30_000,
    retry: false,
  });

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timer);
      setDay(browserDay());
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      timer = setTimeout(update, midnight.getTime() - Date.now() + 50);
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, []);

  const credits = data?.estimated_credits;
  const complete = data?.estimated_credits_complete === true;
  const estimate = credits == null ? '—' : credits > 0 && credits < 0.01 ? '<0.01' : creditNumber.format(credits);
  const creditTitle = credits == null ? '尚无可估算的 Codex Credits 用量'
    : complete ? '按 Codex 请求的模型与速度估算 Credits'
    : '按已知费率估算 Codex Credits，部分请求缺少用量或费率';
  return <div className="conversation-daily-usage" role="group" aria-label="当前用户今日用量">
    <span className="conversation-daily-usage-breakdown">
      <span className="conversation-daily-usage-heading">今日用量</span>
      {data?.usage.requests === 0 ? <span>0 tokens · 0 rounds | 0 calls</span>
        : data ? <UsageStatisticsLabel value={data.usage} description={`Usage recorded today for your platform account (${timezone}).`}/>
          : <span title={isError ? '今日用量读取失败' : '正在读取今日用量'}>—</span>}
    </span>
    <span className="conversation-daily-usage-credits" title={creditTitle}>
      预计消耗额度 {estimate}{credits != null && <>{complete ? '' : '*'} Credits</>}
    </span>
  </div>;
}
