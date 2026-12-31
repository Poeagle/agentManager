import {useQuery} from '@tanstack/react-query';
import {api,type Project,type MyPermissions} from '../lib/api';
import {featureAllowed,hasPermission} from '../lib/permissions';

export function canViewAgents(permissions:MyPermissions,level:'read'|'write'='read') {
  return hasPermission(permissions,'agent_api',level) && featureAllowed(permissions,'sessions',level) && featureAllowed(permissions,'session_access',level);
}

type PermissionProject = Pick<Project,'id'|'name'|'path'|'owner'|'owner_id'> & {readAccess:boolean;writeAccess:boolean};

export function canViewProjectPermissions(permissions:MyPermissions) {
  const projects = hasPermission(permissions,'project_access') || hasPermission(permissions,'agent_api');
  return canViewAgents(permissions) || (projects && featureAllowed(permissions,'projects'));
}

export function usePermissionProjects(permissions:MyPermissions,currentUserId:string) {
  const directory = featureAllowed(permissions,'projects');
  const projects = useQuery({queryKey:['projects'],queryFn:()=>api.projects.list(),enabled:directory,retry:false});
  const sessions = useQuery({queryKey:['manageable-sessions',''],enabled:!directory && canViewAgents(permissions),
    queryFn:({signal})=>api.sessions.list(undefined,undefined,signal,'summary'),retry:false});
  if (!directory) {
    const names = new Map<string,string>();
    for (const tab of sessions.data?.sessions ?? []) {
      if (tab.can_manage_access && !tab.tab_closed && tab.project_id) names.set(tab.project_id,tab.project_name || tab.project_id);
    }
    return {...sessions,projects:[...names].map<PermissionProject>(([id,name])=>({id,name,path:'',readAccess:false,writeAccess:false}))};
  }
  const allowed = (projects.data?.projects ?? []).map<PermissionProject>(project=>{
    const owner = project.owner_id===currentUserId;
    return {...project,readAccess:owner || hasPermission(permissions,'project_access'),writeAccess:owner || hasPermission(permissions,'project_access','write')};
  }).filter(project=>project.readAccess || canViewAgents(permissions));
  return {...projects,projects:allowed};
}
