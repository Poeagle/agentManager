import {formatDisplayTimestamp} from '../lib/display-clock';
import {usageDateRange,usageRangeLabel,type UsageDateRange} from './usage-date-range';
import type {Metrics} from '../../../server/src/shared/account-metrics';
import {aggregateMetrics,usageProjectKey} from '../../../server/src/shared/account-metrics';
export {aggregateMetrics};
export type {ApiCost,Metrics} from '../../../server/src/shared/account-metrics';
export type ModelUsage=Metrics&{model:string|null};
export type UsageRow=Metrics&{project_count?:number;date:string;hour?:string|null;cwd:string;project_name?:string;super_agent?:{id:string;name:string};models?:ModelUsage[]};
export type Dimension='hour'|'day'|'week'|'month'|'total'|'project'|'model';
export const dimensionLabels:Record<Dimension,string>={hour:'小时',day:'日',week:'周',month:'月',total:'总量',project:'项目',model:'模型'};
export type UsageGroup={period?:UsageRow;key:string;label:string;title?:string;detail?:string;kind:'date'|'project'|'agent'|'model'|'user';metrics:Metrics;children:UsageGroup[];missingModels:boolean;childCount?:number;childKind?:'date'|'project'|'model'};
export {usageProjectKey};
export function usageUserTitle(name:string,directoryRequests?:number){
 return directoryRequests?`${name} · ${directoryRequests} 笔按工作目录归属`:undefined;
}
type Leaf={agent?:UsageRow['super_agent'];projectKey:string;date:string;hour?:string|null;cwd:string;project:string;model:string|null;missing:boolean;metrics:Metrics};
/** Keep counters and denominators consistent with the records visible in the UI. */
export function estimatableUsageRows(rows:UsageRow[]):UsageRow[]{
 return rows.flatMap(row=>{
  if(!row.models?.length)return row.estimated_credits!=null?[row]:[];
  const models=row.models.filter(model=>model.estimated_credits!=null);
  return models.length?[{...row,...aggregateMetrics(models),models}]:[];
 });
}
function period(date:string,dimension:Dimension){
 if(dimension==='month')return date.slice(0,7);
 if(dimension!=='week')return date;
 const start=new Date(date+'T00:00:00Z');start.setUTCDate(start.getUTCDate()-(start.getUTCDay()+6)%7);
 const end=new Date(start);end.setUTCDate(end.getUTCDate()+6);
 return `${start.toISOString().slice(0,10)} ~ ${end.toISOString().slice(0,10)}`;
}
/** Dates already belong to the report's local timezone. UTC arithmetic above
 * only walks date labels without DST shifts. Each counter contributes once. */
export function groupUsage(rows:UsageRow[],dimension:Dimension,range?:UsageDateRange):UsageGroup[]{
 const totalLabel=dimension==='total'?usageRangeLabel(range??usageDateRange('','','total',rows.map(row=>row.date))):'';
 const leaves:Leaf[]=rows.flatMap(row=>(row.models?.length?row.models:[{...row,model:null}]).map(model=>({
  date:row.date,hour:row.hour,cwd:row.cwd,projectKey:usageProjectKey(row),agent:row.super_agent,
  project:row.project_name||row.cwd?.split('/').filter(Boolean).pop()||'Unassigned',
  model:model.model,missing:!row.models?.length,metrics:model
 })));
 type Kind=UsageGroup['kind'];
 const order:Kind[]=dimension==='project'?['project','model','date']:dimension==='model'?['model','project','date']:['date','project','model'];
 function groupKey(item:Leaf,kind:Kind,top:boolean){
  if(kind==='project')return item.projectKey;
  if(kind==='agent')return item.agent!.id;
  if(kind==='model')return JSON.stringify([item.model,item.missing]);
  if(top&&dimension==='total')return 'all';
  if(top&&dimension==='hour')return item.hour?item.hour.replace('T',' ').replace(':00:00Z',':00 UTC').replace(/:00:00([+-])/,':00 UTC$1'):`${item.date} time unknown`;
  return period(item.date,top?dimension:'day');
 }
 function build(items:Leaf[],levels:Kind[],parent:string):UsageGroup[]{
  if(!levels.length)return [];
  const [kind,...rest]=levels,groups=new Map<string,Leaf[]>();
  for(const item of items){
   const id=groupKey(item,kind,levels===order);
   const group=groups.get(id)||[];
   group.push(item);
   groups.set(id,group);
  }
  const names=new Map<string,number>();
  if(kind==='agent')for(const [first] of groups.values()){
   const name=first.agent!.name;
   names.set(name,(names.get(name)??0)+1);
  }
  return [...groups].map(([id,group])=>{
   const first=group[0],key=JSON.stringify([parent,kind,id]);
   let label=id,detail:string|undefined,title:string|undefined;
   if(kind==='project'||kind==='agent'){
    const count=new Set(group.map(item=>item.cwd)).size;
    detail=count>1?count+' 个工作目录':first.cwd||'Working directory unavailable';
    label=kind==='project'?first.project:first.agent!.name;
    if(kind==='agent'&&(names.get(label)??0)>1)label+=' · '+id;
   }else if(kind==='model'){
    label=first.missing?'Model details unavailable':first.model||'Model not recorded';
   }else if(levels===order&&dimension==='total')label=totalLabel;
   else if(levels===order&&dimension==='hour'){
    label=first.hour ? formatDisplayTimestamp(first.hour).slice(0,16) : id;
    title=id;
   }
   const summary=first.metrics as UsageRow;
   if(levels===order && kind==='date' && summary.project_count!=null && group.length===1)
     return {key,kind,label,title,metrics:summary,period:summary,children:[],childCount:summary.project_count,childKind:'project' as const,missingModels:false};
   const children=kind==='project'&&first.agent?build(group,['agent',...rest],key):build(group,rest,key);
   return {key,kind,label,title,detail,metrics:aggregateMetrics(group.map(g=>g.metrics)),children,missingModels:group.some(g=>g.missing)};
  }).sort((a,b)=>kind==='date'?b.label.localeCompare(a.label):(b.metrics.tokens.total_tokens??0)-(a.metrics.tokens.total_tokens??0)||a.label.localeCompare(b.label));
 }
 return build(leaves,order,dimension);
}
