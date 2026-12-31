import {recordActivity,type UsageActivity,usageProjectKey,usageProjectName,mergeReferences,type Metrics,type UsageRank} from '../../../shared/account-metrics.js';

export const reportSnapshotRowLimit = 250_000;
export const usageReportPageSize = 100;
export type ProjectUsage = Metrics & UsageActivity & {date:string;hour?:string|null;cwd:string;models?:Metrics[];super_agent?:unknown};
export type RankRange={from?:string;to?:string;start_ms?:number;end_ms?:number};

export function accumulateRanks(groups:Map<string,UsageRank>,row:ProjectUsage&{project_name?:string},
  unit:'day'|'hour',{start_ms,end_ms}:RankRange){
  const stamp=Date.parse(unit==='hour'?row.hour??'':row.date+'T00:00:00Z');
  if(!Number.isFinite(stamp)||start_ms!=null&&stamp<start_ms||end_ms!=null&&stamp>end_ms)return;
  const key=usageProjectKey(row);
  let project=groups.get(key);
  if(!project){
    if(groups.size>=reportSnapshotRowLimit)throw Object.assign(Error('占比条目过多，请缩小范围'),{statusCode:413});
    project={kind:'project',key,label:usageProjectName(row),path:row.super_agent?undefined:row.cwd,
      tokens:null,quota:null,amount:null,api_amount:null};
    groups.set(key,project);
  }
  recordActivity(project,row.last_active_ms);
  if(project.path!==row.cwd)delete project.path;
  const add=(field:'tokens'|'quota'|'amount'|'api_amount',value?:number|null)=>{
    if(value!=null&&Number.isFinite(value)&&value>=0)project[field]=(project[field]??0)+value;
  };
  for(const leaf of row.models?.length?row.models:[row]){
    add('tokens',leaf.tokens.total_tokens);
    add('amount',leaf.estimated_usd);
    mergeReferences(project,leaf);
    add('api_amount',leaf.api_cost?.amount);
    add('quota',leaf.actual_quota);
  }
}
