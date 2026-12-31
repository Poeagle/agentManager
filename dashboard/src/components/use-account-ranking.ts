import {useEffect,useEffectEvent,useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import type {AccountRankingRow,RankingDimension} from '../../../server/src/shared/account-metrics';
import type {UsageSelection} from './usage-date-range';
import {readAccountPages} from './usage-report-data';

// Keep both levels on the same published snapshot as the calendar or trend.
export function useAccountRanking({path,queryKey,date,dimension,secondary,selection,snapshot,revision,refresh}:{
 path:string;queryKey:string[];date:string;dimension:RankingDimension;secondary?:RankingDimension;
 selection?:UsageSelection|null;snapshot?:string;revision?:string;refresh:()=>void;
}){
 const params=new URLSearchParams({from:date,to:date,dimension});
 if(secondary)params.set('secondary',secondary);
 if(selection){
   params.set('granularity','hour');
   params.set('start_ms',String(selection.from));
   params.set('end_ms',String(selection.to));
 }
 const url=path+'?'+params;
 const [settled,setSettled]=useState(url);
 const dragging=!!selection&&settled!==url;
 useEffect(()=>{
   if(!dragging)return;
   const timer=setTimeout(()=>setSettled(url),150);
   return ()=>clearTimeout(timer);
 },[dragging,url]);
 const result=useQuery({
   queryKey:[...queryKey,url,revision??snapshot],meta:{publishedDetail:true},enabled:!dragging,
   staleTime:snapshot?Infinity:30_000,gcTime:60_000,retry:false,
   queryFn:async({signal})=>{
     const {usage}=await readAccountPages<AccountRankingRow>(url,AbortSignal.any([signal,AbortSignal.timeout(20_000)]));
     if(usage.report_pending===false||usage.dimension!==dimension||snapshot&&!usage.report_pending&&!usage.report_generated_at)
       throw Error('用量明细不可用');
     return {snapshot,usage};
   },
   refetchInterval:q=>q.state.data?.usage.report_pending&&!q.state.error?5000:false,
 });
 const usage=result.data?.usage;
 const obsolete=!!result.data?.snapshot&&!!usage?.report_generated_at&&usage.report_generated_at!==result.data.snapshot;
 const reload=useEffectEvent(refresh);
 useEffect(()=>{if(obsolete)reload();},[obsolete]);
 return {usage:obsolete||usage?.report_pending||usage?.initialized===false?undefined:usage,
   isError:result.isError,refetch:result.refetch};
}
