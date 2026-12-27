// Reuse the formatter across all quota samples in the same zone.
let clock:{zone:string;formatter:Intl.DateTimeFormat}|undefined;

/** One platform-local clock for every account, including SSH collectors. */
export const usageTimezone=()=>Intl.DateTimeFormat().resolvedOptions().timeZone;
export function usageDay(at:number=Date.now(),timezone=usageTimezone()){
 if(clock?.zone!==timezone)clock={zone:timezone,formatter:new Intl.DateTimeFormat('en-CA',{
  timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',
 })};
 const parts=clock.formatter.formatToParts(at);
 const field=(type:string)=>parts.find(p=>p.type===type)?.value;
 return `${field('year')}-${field('month')}-${field('day')}`;
}
