import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { displayTimeZone, estimatedServerNow, formatDisplayTimestamp, useServerClockSample } from './display-clock';
import { DAILY_USAGE_QUERY_KEY, useStreamStore } from './websocket';

const beijingDay = () => Date.parse(formatDisplayTimestamp(estimatedServerNow()).slice(0,10)+'T00:00:00+08:00');

export function useDailyUserUsage(userId: string) {
  const [day, setDay] = useState(beijingDay);
  const connected = useStreamStore(state => state.connected);
  const timezone = displayTimeZone;
  const clock=useServerClockSample();
  const queryKey = [...DAILY_USAGE_QUERY_KEY, userId, timezone, day];
  const {data, isError} = useQuery({
    queryKey,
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
      const start=beijingDay();
      setDay(start);
      timer = setTimeout(update, start + 86_400_000 - estimatedServerNow() + 50);
    };
    update();
    document.addEventListener('visibilitychange', update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', update);
    };
  }, [clock]);
  return { data, isError, day, connected, timezone, queryKey };
}
