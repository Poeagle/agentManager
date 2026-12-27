import {usageProjectKey,mergeReferences,type Metrics,type UsageRank} from '../../../shared/account-metrics.js';

export const reportSnapshotRowLimit = 250_000;
export const usageReportPageSize = 100;
export type ProjectUsage = Metrics & {date:string;hour?:string|null;cwd:string;models?:Metrics[];super_agent?:unknown};
export type RankRange={from?:string;to?:string;start_ms?:number;end_ms?:number};

export function accumulateRanks(groups:Map<string,UsageRank>,row:ProjectUsage&{project_name?:string},
  unit:'day'|'hour',{start_ms,end_ms}:RankRange){
  function rank(kind:UsageRank['kind'],key:string,label:string,path?:string){
    const id=kind+':'+key;
    let entry=groups.get(id);
    if(!entry){
      if(groups.size>=reportSnapshotRowLimit)throw Object.assign(Error('占比条目过多，请缩小范围'),{statusCode:413});
      entry={kind,key,label,path,tokens:null,quota:null,amount:null,api_amount:null};
      groups.set(id,entry);
    }
    return entry;
  }
  const stamp=Date.parse(unit==='hour'?row.hour??'':row.date+'T00:00:00Z');
  if(!Number.isFinite(stamp)||start_ms!=null&&stamp<start_ms||end_ms!=null&&stamp>end_ms)return;
  const project=row.super_agent?rank('project','superAgent','superAgent'):
    rank('project',usageProjectKey(row),row.project_name||row.cwd.split(/[\\/]/).filter(Boolean).pop()||'未归属',row.cwd);
  if(project.path!==row.cwd)delete project.path;
  for(const leaf of row.models?.length?row.models:[row]){
    const name='model' in leaf&&typeof leaf.model==='string'?leaf.model:'';
    const model=rank('model',name,name||'未知模型');
    for(const group of [project,model]){
      const add=(key:'tokens'|'quota'|'amount'|'api_amount',value?:number|null)=>{
        if(value!=null&&Number.isFinite(value)&&value>=0)group[key]=(group[key]??0)+value;
      };
      add('tokens',leaf.tokens.total_tokens);
      add('amount',leaf.estimated_usd);
      mergeReferences(group,leaf);
      add('api_amount',leaf.api_cost?.amount);
      add('quota',leaf.actual_quota);
    }
  }
}
