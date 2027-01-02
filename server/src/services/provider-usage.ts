import {createHash} from 'node:crypto';
import type Database from 'better-sqlite3';
import {firstBinding,sourceProject} from './daily-usage-bindings.js';
import {addMetrics,emptyMetrics,hourReader,type Hour,type Metrics} from './provider-hours.js';

type Kind='date'|'project';
export type ProviderQuery={
  dimension?:'hour'|'day'|'week'|'month'|'total'|'project';
  from?:string;to?:string;search?:string;project?:string;model?:string;
  filters?:Record<string,{text?:string;min?:string;max?:string}>;
  sort?:string;direction?:'asc'|'desc';page?:number;limit?:number;version?:string;parent?:string[];
};
type Source={platform:number;source:string;environment:string;project:string|null;cwd:string|null;name:string|null;
  lag:number;caught_up:number;reasons:string|null;status:string|null;observed:string|null;revision:number};
type Leaf={date:string;hour:string|null;project_id:string|null;project_name:string;cwd:string;model:string|null;metrics:Metrics};
type Group={kind:Kind;label:string;detail?:string;key:string;metrics:Metrics;childCount:number;childKind?:Kind};
const collator=new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'});
const dateLabel=(date:Date)=>date.toISOString().slice(0,10);
function utcHour(day:string,end=false){
  if(!day)return end?'~':'';
  const local=new Date(day+'T00:00:00');
  if(end){local.setDate(local.getDate()+1);local.setTime(local.getTime()-1);}
  return local.toISOString().slice(0,13);
}
function boundary(value:string,dimension:ProviderQuery['dimension'],end=false){
  if(!value||dimension!=='week'&&dimension!=='month')return value;
  const date=new Date(value+'T00:00:00Z');
  if(dimension==='week')date.setUTCDate(date.getUTCDate()-(date.getUTCDay()+6)%7+(end?6:0));
  else if(end)date.setUTCMonth(date.getUTCMonth()+1,0);
  else date.setUTCDate(1);
  return dateLabel(date);
}
function period(leaf:Leaf,dimension:ProviderQuery['dimension']){
  if(dimension==='total')return 'all';
  if(dimension==='month')return leaf.date.slice(0,7);
  if(dimension==='week')return `${boundary(leaf.date,'week')} ~ ${boundary(leaf.date,'week',true)}`;
  return leaf.hour?.replace('T',' ')??leaf.date;
}
function value(group:Group,key:string){
  const t=group.metrics.tokens,input=t.input_tokens,cached=t.cached_input_tokens;
  switch(key){
    case 'label':return group.label;
    case 'cwd':return group.detail||null;
    case 'cached':return cached;
    case 'uncached':return input!=null&&cached!=null?input-cached:null;
    case 'hit':return input&&cached!=null?100*cached/input:null;
    case 'reasoning':return t.reasoning_output_tokens;
    default:return t[key+'_tokens']??null;
  }
}
const includes=(text:string,needle?:string)=>!needle||text.toLowerCase().includes(needle.toLowerCase());
function groupPage(leaves:Leaf[],query:ProviderQuery,range:{from:string;to:string},version:string){
  const {dimension,filters={},sort,direction}=query;
  const order:Kind[]=dimension==='project'?['project','date']:['date','project'];
  const reset=!!query.version&&query.version!==version;
  const parent=reset?[]:query.parent??[];
  const groups=new Map<string,{group:Group;children:Set<string>}>();
  for(const leaf of leaves){
    const ids={date:period(leaf,dimension),project:leaf.project_id??''};
    if(parent.some((id,index)=>ids[order[index]]!==id))continue;
    const kind=order[parent.length],id=ids[kind],childKind=order[parent.length+1];
    let entry=groups.get(id);
    if(!entry){
      const label=kind==='project'?leaf.project_name:
        dimension==='total'?(range.from===range.to?range.from:`${range.from} ~ ${range.to}`):id;
      const detail=kind==='project'?leaf.cwd||'工作目录未知':undefined;
      entry={group:{kind,key:JSON.stringify([...parent,id]),label,detail,metrics:emptyMetrics(),childKind,childCount:0},children:new Set()};
      groups.set(id,entry);
    }
    if(childKind)entry.children.add(ids[childKind]);
    addMetrics(entry.group.metrics,leaf.metrics);
  }
  const summary=emptyMetrics();
  const entries=[...groups.values()].flatMap(({group,children})=>{
    if(!parent.length && Object.entries(filters).some(([key,filter])=>{
      if(key==='label'||key==='cwd')return false;
      const n=value(group,key);
      return typeof n!=='number'||!!filter.min&&n<Number(filter.min)||!!filter.max&&n>Number(filter.max);
    }))return [];
    group.childCount=children.size;
    addMetrics(summary,group.metrics);
    return [{...group,children:[]}];
  });
  entries.sort((a,b)=>{
    const key=sort??(a.kind==='date'?'label':'total');
    const x=value(a,key),y=value(b,key);
    if((x==null)!==(y==null))return x==null?1:-1;
    const cmp=typeof x==='number'&&typeof y==='number'?x-y:collator.compare(String(x),String(y));
    return (sort&&direction==='asc'?cmp:-cmp)||collator.compare(a.label,b.label)||a.key.localeCompare(b.key);
  });
  const limit=query.limit??10;
  const page=reset?0:Math.min(query.page??0,Math.max(0,Math.ceil(entries.length/limit)-1));
  return {summary,page,total:entries.length,groups:entries.slice(page*limit,(page+1)*limit)};
}

function diagnostics(rows:Source[]){
  const reasons:Record<string,number>={};
  let issues=0,lag_bytes=0,pending=0,last_change:string|null=null;
  for(const row of rows){
    const flags=new Set<string>(JSON.parse(row.reasons??'[]'));
    if(!row.caught_up){pending++;flags.add('backfill');}
    if(!flags.size&&row.status&&row.status!=='complete')flags.add(row.status);
    if(flags.size)issues++;
    for(const flag of flags)reasons[flag]=(reasons[flag]??0)+1;
    lag_bytes+=row.lag;
    if(row.observed&&(!last_change||row.observed>last_change))last_change=row.observed;
  }
  return {total:rows.length,issues,pending,lag_bytes,reasons,last_change,undated:0,latest:''};
}

export function providerUsageIncomplete(initialized:boolean,sources:ReturnType<typeof diagnostics>){
  return !initialized||sources.issues>0||sources.undated>0;
}

export function providerSources(db:Database.Database,scope:{agent:string;environments:string}){
  return db.prepare(`WITH bindings AS MATERIALIZED (
        SELECT n.source,n.agent,n.environment,n.native_id,n.revision,n.caught_up,MAX(n.length-n.offset,0) lag,
          json_extract(summary,'$.reasons') reasons,json_extract(summary,'$.status') status,json_extract(summary,'$.observed_at') observed,
          ${firstBinding('owner_id')} binding_owner,${firstBinding('fact')} binding
        FROM session_statistics_sources n WHERE agent=@agent AND environment IN (SELECT value FROM json_each(@environments))
      ), assigned AS MATERIALIZED (
        SELECT b.*,COALESCE(json_extract(binding,'$.platform_project_id'),
          CASE WHEN a.source IS NOT NULL THEN a.project_id ELSE ${sourceProject('b.binding_owner')} END) project
        FROM (SELECT *,json_extract(binding,'$.platform_session_id') binding_tab FROM bindings) b
        LEFT JOIN statistics_attribution a ON a.source=b.source AND a.environment=b.environment
      ) SELECT s.*,p.name,p.path cwd,
        (s.binding IS NOT NULL OR EXISTS(SELECT 1 FROM sessions t WHERE t.agent_id=s.agent
          AND t.native_session_id=s.native_id AND coalesce(t.agent_environment_id,'native')=s.environment)
          OR EXISTS(SELECT 1 FROM session_tab_usage_sources h WHERE h.source=s.source)
          OR EXISTS(SELECT 1 FROM session_statistics_events e WHERE e.source=s.source AND e.evidence='platform')) platform
        FROM assigned s LEFT JOIN projects p ON p.id=s.project ORDER BY source`).all(scope) as Source[];
}

const cache=new WeakMap<Database.Database,Map<string,{json:string;bytes:number}>>();
export function readProviderUsage(db:Database.Database,agent:string,environments:string[],granularity:'day'|'hour',query:ProviderQuery={},owner=''){
  const timezone=Intl.DateTimeFormat().resolvedOptions().timeZone;
  const now=new Date(),date=new Intl.DateTimeFormat('sv-SE',{timeZone:timezone}).format(now);
  const reader=hourReader(db,timezone);
  const dimension=query.dimension??granularity;
  const from=query.from??'',to=query.to??'';
  const scope={agent,environments:JSON.stringify(environments)};
  const snapshot=db.transaction(()=>{
    const rows=providerSources(db,scope);
    const inventory=db.prepare('SELECT success_at,result FROM statistics_inventory WHERE agent=?').get(agent) as {success_at:string|null;result:string}|undefined;
    const bounds={...scope,timezone,low:utcHour(from),high:utcHour(to,true),today:utcHour(date),tomorrow:utcHour(date,true)};
    // UTC buckets intersecting either local interval are split by local hour when built.
    const hours=db.prepare(`WITH selected AS MATERIALIZED (
        SELECT source FROM session_statistics_sources WHERE agent=@agent AND environment IN (SELECT value FROM json_each(@environments))
      ), wanted AS (
        SELECT source,hour FROM selected JOIN provider_usage_hours USING(source) WHERE hour BETWEEN @low AND @high
        UNION SELECT source,hour FROM selected JOIN provider_usage_hours USING(source) WHERE hour BETWEEN @today AND @tomorrow
        UNION SELECT source,'' FROM selected
        UNION SELECT source,(SELECT MAX(hour) FROM provider_usage_hours h WHERE h.source=s.source) FROM selected s
      ) SELECT h.source,h.hour,h.revision,CASE WHEN h.timezone=@timezone THEN h.metrics END metrics
      FROM wanted JOIN provider_usage_hours h USING(source,hour) ORDER BY h.source,h.hour`).iterate(bounds) as Iterable<Hour>;
    const hash=createHash('sha256').update(JSON.stringify([owner,scope,timezone,date,rows]));
    const buckets:Hour[]=[];
    for(const row of hours){hash.update(row.revision);buckets.push(row);}
    const version=hash.digest('hex').slice(0,24);
    const key=JSON.stringify([version,granularity,query]);
    const store=cache.get(db)??new Map<string,{json:string;bytes:number}>();
    cache.set(db,store);
    function build(){
      const sources=diagnostics(rows),bySource=new Map(rows.map(row=>[row.source,row]));
      const daily=emptyMetrics(),items=new Map<string,Leaf>();
      let first='',last='',received=0;
      for(const bucket of buckets){
        const source=bySource.get(bucket.source)!;
        for(const {local,model,metrics} of reader.get(bucket)){
          const day=local.slice(0,10),hour=dimension==='hour'?local:null;
          const count=metrics.api_cost.coverage.total;
          received+=count;
          if(!day){sources.undated+=count;continue;}
          if(day>sources.latest)sources.latest=day;
          if(day===date)addMetrics(daily,metrics);
          if(from&&day<from||to&&day>to)continue;
          if(!first||day<first)first=day;
          if(day>last)last=day;
          const project_id=source.project,cwd=source.cwd??'',project_name=source.name??(project_id?'已删除项目':'未归属项目');
          const label=`${day} ${hour??''} ${project_name} ${model??''}`;
          if(query.project&&query.project!==project_id||query.model&&query.model!==model||
            !includes(`${project_name} ${cwd} ${model??''}`,query.search)||!includes(label,query.filters?.label?.text)||!includes(cwd,query.filters?.cwd?.text))continue;
          if(!project_id)metrics.unassigned=count;
          if(source.environment==='native')metrics.native=count;
          const id=JSON.stringify([hour??day,project_id,query.dimension?null:model]);
          let item=items.get(id);
          if(!item){item={date:day,hour,project_id,cwd,project_name,model,metrics:emptyMetrics()};items.set(id,item);}
          addMetrics(item.metrics,metrics);
        }
      }
      const range={from:from||first,to:to||last};
      const leaves=[...items.values()];
      const page=groupPage(leaves,{...query,dimension},range,version);
      const legacy=query.dimension?[]:leaves.sort((a,b)=>(b.hour??b.date).localeCompare(a.hour??a.date)).map(({metrics,model,...leaf})=>
        ({...leaf,...metrics,models:[{model,...metrics}]}));
      const {coverage,amount}=daily.api_cost;
      const initialized=received>0||rows.some(row=>row.caught_up);
      const risk=providerUsageIncomplete(initialized,sources);
      const today={date,amount,coverage,partial:risk||daily.valid<coverage.total||coverage.covered<coverage.total};
      const prices=page.summary.api_cost.coverage;
      return {...page,rows:legacy,version,range,sources,initialized,timezone,error:null,
        partial:risk||page.summary.valid<prices.total||prices.covered<prices.total,
        storage:{kind:'database',path:db.name},api_pricing:{currency:'CNY',timezone,today}};
    }
    const hit=store.get(key);
    const report:ReturnType<typeof build>=hit?JSON.parse(hit.json):build();
    if(!hit&&report.rows.length<1000){
      const json=JSON.stringify(report),bytes=Buffer.byteLength(json);
      if(bytes<1_048_576){
        store.set(key,{json,bytes});
        let size=[...store.values()].reduce((n,v)=>n+v.bytes,0);
        for(const [id,entry] of store){if(size<=8_388_608&&store.size<=64)break;store.delete(id);size-=entry.bytes;}
      }
    }
    const scan=inventory?{...JSON.parse(inventory.result),success_at:inventory.success_at}:null;
    return {...report,partial:report.partial||!!scan?.failed,checked_at:now.toISOString(),inventory:scan};
  })();
  reader.publish();
  return snapshot;
}
