import type {ReportResult} from './usage-reports.js';
export const usageReportCacheLimit = 128 * 1024 * 1024;
type Report = Omit<ReportResult, 'bytes'>;
const sizes=new WeakMap<object,number>();
export function immutableBytes(value:object){
  let bytes=sizes.get(value);
  if(bytes===undefined){
    bytes=Buffer.byteLength(JSON.stringify(value));
    sizes.set(value,bytes);
  }
  return bytes;
}
export function reportBytes(report:Report){
  const hierarchy=report.hierarchy;
  if(!hierarchy)return Buffer.byteLength(JSON.stringify(report));
  let extra=0;
  const dates=Object.fromEntries(Object.entries(hierarchy.dates).map(([date,item])=>{
    extra+=immutableBytes(item.orders)-2;
    if(item.hours)extra+=immutableBytes(item.hours)-2;
    return [date,{...item,orders:{},hours:item.hours?[]:item.hours}];
  }));
  // Expanded rows and native calendar objects have already been finalized
  // by the quota pass. Charge each immutable element and the separators
  // instead of serializing the entire history again on a minute tick.
  const small={...report,hierarchy:{...hierarchy,dates},
    packed:report.packed&&{...report.packed},
    periods:report.periods&&{...report.periods},rankBuckets:report.rankBuckets&&{...report.rankBuckets}};
  const contents=(rows:object[])=>rows.reduce((sum,row)=>sum+immutableBytes(row),Math.max(0,rows.length-1));
  for(const unit of ['day','hour'] as const){
    extra+=contents(report[unit].rows);
    small[unit]={...report[unit],rows:[]};
    const periods=small.periods?.[unit];
    if(periods){extra+=contents(periods);small.periods![unit]=[];}
    const buckets=small.rankBuckets?.[unit];
    if(buckets){extra+=contents(buckets);small.rankBuckets![unit]=[];}
    // Blocks are base64 strings. Account for JSON quotes and delimiters
    // without serializing the already compressed historical pages again.
    const packed=small.packed?.[unit];
    if(packed){
      for(const block of packed.blocks)extra+=block.length+2;
      extra+=Math.max(0,packed.blocks.length-1);
      small.packed![unit]={...packed,blocks:[]};
    }
  }
  return Buffer.byteLength(JSON.stringify(small))+extra;
}
