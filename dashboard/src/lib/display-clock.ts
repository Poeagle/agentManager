import {useSyncExternalStore} from 'react';

export const displayTimeZone='Asia/Shanghai';
const formatter=new Intl.DateTimeFormat('sv-SE',{
  timeZone:displayTimeZone,year:'numeric',month:'2-digit',day:'2-digit',
  hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',
});

// Zone-less database timestamps are UTC. A supplied offset describes the original instant.
export function eventTimeMs(value:string):number {
  const utc=/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(value);
  return Date.parse(utc ? value.replace(' ','T')+'Z' : value);
}

/** Stored events never depend on a browser clock reading or a latency estimate. */
export function formatDisplayTimestamp(value:string|number|Date|null|undefined):string {
  const time=value==null?NaN:value instanceof Date?value.getTime():typeof value==='number'?value:eventTimeMs(value);
  return Number.isFinite(time)&&Math.abs(time)<=8.64e15?formatter.format(time):'时间未知';
}

export function beijingDateTimeInput(time:number) {
  return formatDisplayTimestamp(time).slice(0,16).replace(' ','T');
}
export function parseBeijingDateTime(input:string) {
  return Date.parse(input+'+08:00');
}

interface Sample {server:number;monotonic:number;roundTrip:number}
let sample:Sample|null=null;
const listeners=new Set<()=>void>();
export function subscribeServerClock(listener:()=>void){
  listeners.add(listener);
  return ()=>{listeners.delete(listener);};
}
const currentSample=()=>sample;
export function useServerClockSample(){
  return useSyncExternalStore(subscribeServerClock,currentSample,currentSample);
}

/** Estimate server now only for running durations, deadlines and day boundaries.
 * The elapsed part uses a monotonic clock, including when the device clock changes. */
export function calibrateServerClock(serverTime:number,roundTrip:number){
  if(!Number.isFinite(serverTime)||!Number.isFinite(roundTrip)||roundTrip<0||roundTrip>10000)return;
  const monotonic=performance.now();
  if(sample&&monotonic-sample.monotonic<60000&&roundTrip>sample.roundTrip)return;
  sample={server:serverTime+roundTrip/2,monotonic,roundTrip};
  for(const listener of listeners)listener();
}
export function estimatedServerNow(clock=sample){return clock?clock.server+performance.now()-clock.monotonic:Date.now();}

// Public share pages do not fetch settings. Bootstrap from the HTTP Date header
// (whole seconds) until a precise settings sample is available.
export function bootstrapServerClock(headers:Headers|undefined){
  if(sample)return;
  const date=headers?.get?.('date');
  if(!date)return;
  const time=Date.parse(date);
  if(!Number.isFinite(time))return;
  sample={server:time+500,monotonic:performance.now(),roundTrip:Infinity};
  for(const listener of listeners)listener();
}
export function resetServerClock(){sample=null;for(const listener of listeners)listener();}
