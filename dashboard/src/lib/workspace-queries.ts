import type { QueryClient } from '@tanstack/react-query';
import type { DreamSummary } from '../../../server/src/shared/knowledge-dreams';
import {api, fetchJSON, type Project, type SkillGroup} from './api';
import {knowledgeApi, knowledgeItemsKey, type KnowledgeKind, type KnowledgePage, type KnowledgeScope} from './shared-knowledge';

const batchSize=8;
type ProjectRef={id:string};
type Batch<T>={projects:Array<{project_id:string;data?:T;error?:number}>;global?:SkillGroup[]};

// Coalesce only simultaneous reads from the same query set. React Query
// still owns each user's per-project cache, invalidation and pagination.
function projectReader<T>(url:string,single:(id:string,signal:AbortSignal)=>Promise<T>,
  merge?:(data:T,global:SkillGroup[])=>T) {
  type Read={id:string;signal:AbortSignal;resolve:(data:T)=>void;reject:(error:unknown)=>void};
  let pending:Read[]=[];
  async function dispatch(group:Read[]){
    if(pending===group)pending=[];
    const reads=group.filter(read=>!read.signal.aborted);
    for(const read of group)if(read.signal.aborted)read.reject(read.signal.reason);
    if(!reads.length)return;
    if(reads.length===1){
      const read=reads[0];
      try{read.resolve(await single(read.id,read.signal));}catch(error){read.reject(error);}
      return;
    }
    const controller=new AbortController();
    const cancel=()=>{if(reads.every(read=>read.signal.aborted))controller.abort();};
    for(const read of reads)read.signal.addEventListener('abort',cancel);
    try{
      const ids=reads.map(read=>encodeURIComponent(read.id)).join(',');
      const result=await fetchJSON<Batch<T>>(url+'project_ids='+ids,{signal:controller.signal});
      for(const read of reads){
        const row=result.projects.find(row=>row.project_id===read.id);
        if(read.signal.aborted)read.reject(read.signal.reason);
        else if(row?.data)read.resolve(merge?merge(row.data,result.global??[]):row.data);
        else read.reject(new Error(row?.error===403?'没有读取权限':row?.error===404?'项目不可访问':'项目数据读取失败'));
      }
    }catch(error){for(const read of reads)read.reject(error);}
    finally{for(const read of reads)read.signal.removeEventListener('abort',cancel);}
  }
  return (id:string,signal:AbortSignal)=>new Promise<T>((resolve,reject)=>{
    if(pending.length===batchSize || pending.some(read=>read.id===id))pending=[];
    const group=pending;
    if(!group.length)queueMicrotask(()=>void dispatch(group));
    group.push({id,signal,resolve,reject});
  });
}

function firstPage(scope:KnowledgeScope,kind:KnowledgeKind){
  const preview=kind==='memory';
  return projectReader<KnowledgePage>('/knowledge/workspace?view='+kind+'&scope='+scope+'&',
    (id,signal)=>knowledgeApi.page(scope,id,kind,'',preview,0,signal));
}

export function skillQueries(projects:readonly Project[],userId:string){
  const platform={id:'',name:'全平台'};
  const locations=[
    ...(['platform','private-platform'] as const).map(scope=>({scope,project:platform})),
    ...projects.flatMap(project=>(['project','private-project'] as const).map(scope=>({scope,project}))),
  ];
  const pages={project:firstPage('project','skill'),'private-project':firstPage('private-project','skill')};
  const directories=projectReader<{groups:SkillGroup[]}>('/skills/workspace?',id=>api.skills.list(id),
    ({groups},global)=>({groups:[...groups,...global]}));
  return {
    locations,
    library:{queryKey:['skill-library',userId],queryFn:api.skills.library,staleTime:1000},
    knowledge:locations.map(({scope,project})=>({
      queryKey:knowledgeItemsKey(scope,project.id,'skill','',false,userId),
      queryFn:({signal}:{signal:AbortSignal})=>knowledgeApi.list(scope,project.id,'skill','',false,signal,
        scope==='project'||scope==='private-project'?pages[scope](project.id,signal):undefined),
      retry:false,staleTime:1000,
    })),
    groups:projects.map(({id})=>({
      queryKey:['skills',id,userId],queryFn:({signal}:{signal:AbortSignal})=>directories(id,signal),retry:false,staleTime:1000,
    })),
  };
}

export function prepareSkills(client:QueryClient,projects:readonly Project[],userId:string){
  const queries=skillQueries(projects.slice(0,batchSize),userId);
  return Promise.all([
    client.prefetchQuery(queries.library),
    ...queries.groups.map(query=>client.prefetchQuery(query)),
    ...queries.knowledge.map(query=>client.prefetchQuery(query)),
  ]);
}

// Only the current batch is in flight. Stop before early results become
// stale, when the tab changes, or at eight batches even on a fast link.
export async function prepareProjectBatches<T>(
  projects: readonly T[], cancelled: () => boolean,
  prepare: (batch: readonly T[], first: boolean) => Promise<unknown>,
) {
  const deadline = performance.now() + 700;
  for (let offset = 0; offset < 8 * batchSize; offset += batchSize) {
    if (cancelled() || (offset && (offset >= projects.length || performance.now() >= deadline))) break;
    await prepare(projects.slice(offset, offset + batchSize), offset === 0);
  }
}

export function prepareWorkspaceSkills(client: QueryClient, projects: readonly Project[], userId: string,
  cancelled: () => boolean = () => false) {
  return prepareProjectBatches(projects, cancelled, (batch, first) => {
    if (first) return prepareSkills(client, batch, userId);
    const next = skillQueries(batch, userId);
    return Promise.all([
      ...next.groups.map(query => client.prefetchQuery(query)),
      ...next.knowledge.filter((_, index) => next.locations[index].project.id !== '')
        .map(query => client.prefetchQuery(query)),
    ]);
  });
}

export function knowledgeQueries(projects:readonly ProjectRef[],scope:KnowledgeScope,kind:KnowledgeKind,query:string,userId?:string){
  const page=!query && kind==='memory' && (scope==='project'||scope==='private-project')?firstPage(scope,kind):undefined;
  return projects.map(({id})=>({
    queryKey:knowledgeItemsKey(scope,id,kind,query,true,userId),
    queryFn:({signal}:{signal:AbortSignal})=>knowledgeApi.list(scope,id,kind,query,true,signal,page?.(id,signal)),
    retry:false,staleTime:1000,
  }));
}

export function dreamQueries(projects:readonly ProjectRef[],scope:KnowledgeScope,userId?:string){
  const read=projectReader<DreamSummary>('/knowledge/workspace?view=dreams&scope='+scope+'&',
    (id,signal)=>knowledgeApi.dreamSummary(scope,id,signal));
  return projects.map(({id})=>({
    queryKey:['shared-knowledge',id,scope,userId,'dream-summary'],
    queryFn:({signal}:{signal:AbortSignal})=>read(id,signal),
    retry:false,staleTime:1000,gcTime:5000,
  }));
}

export function draftQueries(projects:readonly ProjectRef[],scope:KnowledgeScope,userId?:string){
  const read=projectReader<Awaited<ReturnType<typeof knowledgeApi.legacyDrafts>>>(
    '/knowledge/workspace?view=drafts&scope='+scope+'&',
    id=>knowledgeApi.legacyDrafts(scope,id));
  return projects.map(({id})=>({
    queryKey:['shared-knowledge',id,scope,userId,'drafts'],
    queryFn:({signal}:{signal:AbortSignal})=>read(id,signal),
    retry:false,
  }));
}
