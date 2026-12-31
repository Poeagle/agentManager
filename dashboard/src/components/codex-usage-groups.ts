import {formatDisplayTimestamp} from '../lib/display-clock';
import {usageDateRange,usageRangeLabel,type UsageDateRange} from './usage-date-range';
import type {Metrics,UsageActivity} from '../../../server/src/shared/account-metrics';
import {aggregateMetrics,usageProjectKey} from '../../../server/src/shared/account-metrics';
export {aggregateMetrics};
export type {ApiCost,Metrics} from '../../../server/src/shared/account-metrics';
export type ModelUsage=Metrics&{model:string|null};
export type UsageRow=Metrics&UsageActivity&{project_count?:number;date:string;hour?:string|null;cwd:string;project_name?:string;super_agent?:{id:string;name:string};models?:ModelUsage[]};
export type Dimension='hour'|'day'|'week'|'month'|'total'|'project';
export const dimensionLabels:Record<Dimension,string>={hour:'小时',day:'日',week:'周',month:'月',total:'总量',project:'项目'};
export type UsageGroup={period?:UsageRow;key:string;label:string;title?:string;detail?:string;kind:'date'|'project'|'agent'|'user'|'model';metrics:Metrics;children:UsageGroup[];childCount?:number;childKind?:'date'|'project'};
export {usageProjectKey};
export function usageUserTitle(name:string,directoryRequests?:number){
 return directoryRequests?`${name} · ${directoryRequests} 笔按工作目录归属`:undefined;
}
type Leaf={models?:ModelUsage[];agent?:UsageRow['super_agent'];projectKey:string;date:string;hour?:string|null;cwd:string;project:string;metrics:Metrics};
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
export function groupUsage(rows:UsageRow[],dimension:Dimension,range?:UsageDateRange,showModels=false):UsageGroup[]{
 const totalLabel=dimension==='total'?usageRangeLabel(range??usageDateRange('','','total',rows.map(row=>row.date))):'';
 const leaves:Leaf[]=rows.map(row=>({
  date:row.date,hour:row.hour,cwd:row.cwd,projectKey:usageProjectKey(row),agent:row.super_agent,
  project:row.project_name||row.cwd?.split('/').filter(Boolean).pop()||'Unassigned',
  models:row.models,metrics:row.models?.length?aggregateMetrics(row.models):row
 }));
 type Kind=UsageGroup['kind'];
 const order:Kind[]=dimension==='project'?['project','date']:['date','project'];
 function groupKey(item:Leaf,kind:Kind,top:boolean){
  if(kind==='project')return item.projectKey;
  if(kind==='agent')return item.agent!.id;
  if(top&&dimension==='total')return 'all';
  if(top&&dimension==='hour')return item.hour?item.hour.replace('T',' ').replace(':00:00Z',':00 UTC').replace(/:00:00([+-])/,':00 UTC$1'):`${item.date} time unknown`;
  return period(item.date,top?dimension:'day');
 }
 function build(items:Leaf[],levels:Kind[],parent:string):UsageGroup[]{
  if(!levels.length){
   if(!showModels||!items.some(item=>item.models?.length))return [];
   const models=new Map<string|null, Metrics[]>();
   for(const item of items){
    for(const row of item.models?.length?item.models:[{...item.metrics,model:null}]){
     const entries=models.get(row.model)??[];
     entries.push(row);
     models.set(row.model,entries);
    }
   }
   return [...models].map(([model,entries])=>({
    key:JSON.stringify([parent,'model',model]),kind:'model' as const,label:model||'未识别模型',
    metrics:aggregateMetrics(entries),children:[],
   }));
  }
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
   }else if(levels===order&&dimension==='total')label=totalLabel;
   else if(levels===order&&dimension==='hour'){
    label=first.hour ? formatDisplayTimestamp(first.hour).slice(0,16) : id;
    title=id;
   }
   const summary=first.metrics as UsageRow;
   if(levels===order && kind==='date' && summary.project_count!=null && group.length===1)
     return {key,kind,label,title,metrics:summary,period:summary,children:[],childCount:summary.project_count,childKind:'project' as const};
   const children=kind==='project'&&first.agent?build(group,['agent',...rest],key):build(group,rest,key);
   return {key,kind,label,title,detail,metrics:aggregateMetrics(group.map(g=>g.metrics)),children};
  }).sort((a,b)=>kind==='date'?b.label.localeCompare(a.label):(b.metrics.tokens.total_tokens??0)-(a.metrics.tokens.total_tokens??0)||a.label.localeCompare(b.label));
 }
 return build(leaves,order,dimension);
}
