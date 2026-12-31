import { useEffect, useMemo, useRef, useState } from 'react';
import { prepareWhenIdle } from './idle-preparation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type DailyUsageDimension } from './api';
import { displayTimeZone, estimatedServerNow, formatDisplayTimestamp, useServerClockSample } from './display-clock';
import { DAILY_USAGE_QUERY_KEY, useStreamStore } from './websocket';

const beijingDay = () => Date.parse(formatDisplayTimestamp(estimatedServerNow()).slice(0,10)+'T00:00:00+08:00');

export function dailyBreakdown(queryKey:readonly unknown[],timezone:string,groupBy:DailyUsageDimension) {
  return {
    queryKey:[...queryKey,'breakdown',groupBy],
    queryFn:({signal}:{signal:AbortSignal})=>api.auth.dailyUsage(timezone,signal,groupBy,'personal'),
    staleTime:30_000,retry:false,
  };
}

export function useBeijingDay() {
  const [day, setDay] = useState(beijingDay);
  const clock=useServerClockSample();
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
  return day;
}

export function useDailyUsageScope(userId: string) {
  const day = useBeijingDay();
  const connected = useStreamStore(state => state.connected);
  const timezone = displayTimeZone;
  const queryKey = useMemo(()=>[...DAILY_USAGE_QUERY_KEY, userId, timezone, day],[userId,timezone,day]);
  return {day, connected, timezone, queryKey};
}

export function useDailyAgentUsage(userId:string,sessionId:string,nativeId:string) {
  const day=useBeijingDay();
  const date=formatDisplayTimestamp(day).slice(0,10);
  const {data,isError}=useQuery({
    queryKey:[...DAILY_USAGE_QUERY_KEY,userId,displayTimeZone,day,'agent',sessionId,nativeId],
    queryFn:({signal})=>api.agent.conversationUsageReport(sessionId,{view:'total',timezone:displayTimeZone,from:date,to:date},signal),
    retry:false,staleTime:15_000,
  });
  const usage=isError?null:data?.report?.rows[0]?.usage;
  const empty=!isError && data?.report?.rows.length===0;
  return {usage,empty};
}

export function useDailyUserUsage(userId: string) {
  const {day, connected, timezone, queryKey} = useDailyUsageScope(userId);
  const {data, isError} = useQuery({
    queryKey,
    queryFn: ({signal}) => api.auth.dailyUsage(timezone, signal),
    staleTime: connected ? Infinity : 0,
    refetchOnWindowFocus: true,
    refetchInterval: connected ? false : 30_000,
    retry: false,
  });

  return { data, isError, day, connected, timezone, queryKey };
}

export function usePrepareDailyBreakdown(
  {data,isError,queryKey,timezone}: Pick<ReturnType<typeof useDailyUserUsage>, 'data'|'isError'|'queryKey'|'timezone'>,
  dimension: DailyUsageDimension, open: boolean,
) {
  const client=useQueryClient();
  const trigger=useRef<HTMLButtonElement>(null);
  const prepare=()=>void client.prefetchQuery(dailyBreakdown(queryKey,timezone,dimension));
  // A totals update can evict the breakdown. Avoid starting another
  // reconciliation for every event while the panel stays closed.
  const mayPrepare = !!data && !isError && !open;
  useEffect(()=>{
    if(!mayPrepare)return;
    return prepareWhenIdle(()=>{
      if(!trigger.current?.getClientRects().length)return;
      const options=dailyBreakdown(queryKey,timezone,dimension);
      const previous=client.getQueryState(options.queryKey);
      if(previous&&Date.now()-previous.dataUpdatedAt<options.staleTime)return;
      void client.prefetchQuery(options);
    },250);
  },[client,mayPrepare,queryKey,timezone,dimension]);

  return {trigger,prepare};
}
