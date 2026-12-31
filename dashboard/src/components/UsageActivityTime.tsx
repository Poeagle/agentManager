import {formatDisplayTimestamp} from '../lib/display-clock';

export function UsageActivityTime({at,showDate=true}:{at?:number;showDate?:boolean}){
  if(at==null||!Number.isFinite(at)||Math.abs(at)>8.64e15)return <>—</>;
  const stamp=formatDisplayTimestamp(at);
  return <time title={stamp} dateTime={new Date(at).toISOString()}>
    {showDate&&<span>{stamp.slice(5,10)} </span>}{stamp.slice(11,16)}
  </time>;
}
