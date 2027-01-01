export type QuotaSample={checked_at:string;reset_at:number;used:number;email:string};
export type QuotaEvent={estimatedUsd?:number;at:string;day:string;hour:string|null;cwd:string;model:string|null;tier:string|null;tokens:string};
export function validQuotaPair(before:QuotaSample,after:QuotaSample,start:number,end:number){
 return end>start&&end-start<=900_000&&!!before.email&&before.email===after.email&&
  // A whole-second countdown can round the same deadline either way.
  Number.isFinite(before.reset_at)&&Number.isFinite(after.reset_at)&&Math.abs(before.reset_at-after.reset_at)<=1&&
  end<Math.min(before.reset_at,after.reset_at)*1000&&
  before.used>=0&&after.used>=before.used&&after.used<=100;
}
// SQLite supplies chronological iterators. Preserve support for unordered
// arrays in the standalone allocation helpers and retain only one interval.
export function* quotaBatches(samples:QuotaSample[],events:Iterable<QuotaEvent>){
 if(samples.length<2)return;
 const ordered=Array.isArray(events)?[...events].sort((a,b)=>Date.parse(a.at)-Date.parse(b.at)):events;
 const iterator=ordered[Symbol.iterator]();
 try{
  let next=iterator.next();
  for(let i=1;i<samples.length;i++){
   const before=samples[i-1],after=samples[i],start=Date.parse(before.checked_at),end=Date.parse(after.checked_at);
   const batch:QuotaEvent[]=[];
   while(!next.done){
    const stamp=Date.parse(next.value.at);
    if(stamp>end)break;
    if(stamp>start&&end-start<=900000)batch.push(next.value);
    next=iterator.next();
   }
   yield {before,after,start,end,batch};
  }
 }finally{iterator.return?.();}
}
