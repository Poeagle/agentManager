import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {BookOpen, Bot, Folder, ShieldCheck} from 'lucide-react';
import {api,type AuthUser,type MyPermissions} from '../lib/api';
import {knowledgeApi,type PersonalKnowledgeAccess} from '../lib/shared-knowledge';
import {featureAllowed,hasPermission} from '../lib/permissions';
import {UserManagementPanel} from './UserManagementPanel';
import {RoleManagementPanel} from './RoleManagementPanel';
import {PermissionDirectory} from './PermissionEditor';
import {ProjectMembers} from './ProjectPermissionTable';
import {TabAccessDialog} from './TabAccessDialog';
import {PersonalKnowledgeAccessDialog} from './PersonalKnowledgeAccessDialog';
import './PermissionCenter.css';

export function PermissionCenter({currentUser,permissions}:{currentUser:AuthUser;permissions:MyPermissions}) {
  const canUse = hasPermission(permissions,'agent_api');
  const canEdit = hasPermission(permissions,'agent_api','write');
  const resources = [
    {
      name:'角色定义', icon:ShieldCheck, allowed:hasPermission(permissions,'roles'),
      content:<RoleManagementPanel permissions={permissions}/>,
    },
    {
      name:'项目授权', icon:Folder, allowed:(canUse || hasPermission(permissions,'project_access')) && featureAllowed(permissions,'projects'),
      content:<ProjectPermissions currentUser={currentUser} permissions={permissions}/>,
    },
    {
      name:'agent 授权', icon:Bot, allowed:canUse && featureAllowed(permissions,'sessions') && featureAllowed(permissions,'session_access'),
      content:<AgentPermissions readOnly={!canEdit || !featureAllowed(permissions,'sessions','write') || !featureAllowed(permissions,'session_access','write')}/>,
    },
    {
      name:'知识与 Skill', icon:BookOpen, allowed:canUse && featureAllowed(permissions,'knowledge') && featureAllowed(permissions,'knowledge_access'),
      content:<KnowledgePermissions permissions={permissions} readOnly={!canEdit || !featureAllowed(permissions,'knowledge','write') || !featureAllowed(permissions,'knowledge_access','write')}/>,
    },
  ].filter(item=>item.allowed);
  return <div className="permission-center">
    {hasPermission(permissions,'users') || resources.length
      ? <UserManagementPanel currentUser={currentUser} permissions={permissions} resources={resources}/>
      : <p>当前账号没有可管理的资源</p>}
  </div>;
}

function ProjectPermissions({currentUser,permissions}:{currentUser:AuthUser;permissions:MyPermissions}) {
  const query = useQuery({queryKey:['projects'],queryFn:()=>api.projects.list()});
  if (query.error) return <p role="alert">{query.error.message}</p>;
  if (query.isPending) return <p>正在读取项目…</p>;
  const projects = query.data.projects.filter(project=>project.owner_id===currentUser.id || hasPermission(permissions,'project_access'));
  return <PermissionDirectory label="项目" items={projects} columns={[
    {key:'owner',title:'所属用户',value:item=>item.owner?.display_name || item.owner?.username},
    {key:'path',title:'目录',value:item=>item.path},
  ]}>
    {project => <ProjectMembers project={project} canWrite={project.owner_id===currentUser.id || hasPermission(permissions,'project_access','write')}/>}
  </PermissionDirectory>;
}

function AgentPermissions({readOnly}:{readOnly:boolean}) {
  const query = useQuery({queryKey:['manageable-sessions'],queryFn:({signal})=>api.sessions.list(undefined,undefined,signal,'summary')});
  if (query.isPending) return <p>正在读取 agent…</p>;
  if (query.error) return <p role="alert">{query.error.message}</p>;
  const items = query.data.sessions.filter(item=>item.can_manage_access).map(item=>({
    id:item.id,name:item.native_title || item.task || item.id, type:item.agent_id || item.cli_type || item.mode,
  }));
  return <PermissionDirectory label="agent" items={items} columns={[
    {key:'type',title:'类型',value:item=>item.type}, {key:'id',title:'ID',value:item=>item.id},
  ]}>
    {agent => <TabAccessDialog label={agent.name} sessionId={agent.id} readOnly={readOnly}/>}
  </PermissionDirectory>;
}

function KnowledgePermissions({permissions,readOnly}:{permissions:MyPermissions;readOnly:boolean}) {
  const skills = featureAllowed(permissions,'skills');
  const canListProjects = featureAllowed(permissions,'projects');
  const projectQuery = useQuery({queryKey:['projects'],queryFn:()=>api.projects.list(),enabled:canListProjects});
  const projects = canListProjects ? projectQuery.data?.projects ?? [] : [];
  const [selectedProject,setProjectId] = useState('');
  const projectId = projects.some(project=>project.id===selectedProject) ? selectedProject : '';
  const scope = projectId ? 'private-project' : 'private-platform';
  const query = useQuery({queryKey:['permission-knowledge',projectId,skills],queryFn:async({signal})=>{
    const items:Array<{id:string;name:string;detail:string;archived?:boolean;target:PersonalKnowledgeAccess}> = [];
    const [memory,skill,library] = await Promise.all([
      knowledgeApi.list(scope,projectId,'memory','',false,signal),
      skills ? knowledgeApi.list(scope,projectId,'skill','',false,signal) : undefined,
      skills && !projectId ? api.skills.library() : undefined,
    ]);
    for (const entry of [...memory.items,...(skill?.items ?? [])]) {
      if (!entry.owner_id) items.push({id:entry.kind+':'+entry.id,name:entry.title,detail:entry.kind==='memory'?'记忆':'Skill',archived:entry.archived,target:{scope,projectId,id:entry.id,kind:entry.kind}});
    }
    for (const entry of library?.skills ?? []) {
      if (entry.source==='personal' && !entry.owner_id) items.push({id:'personal:'+entry.id,name:entry.name,detail:'个人 Skill',target:{scope:'personal',projectId,id:entry.id,kind:'skill'}});
    }
    return items;
  }});
  const items = query.data ?? [];
  return <>
    <label className="permission-tools px-4 pt-2">个人资源范围<select value={projectId} onChange={event=>setProjectId(event.target.value)}><option value="">平台个人</option>{projects.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
    {query.isPending ? <p>正在读取个人资源…</p> : query.error ? <p role="alert">{query.error.message}</p> :
      <PermissionDirectory key={projectId} label="知识与 Skill" items={items} columns={[
        {key:'type',title:'类型',value:item=>item.detail}, {key:'status',title:'状态',value:item=>item.archived?'已归档':'正常'},
      ]}>
        {item => <PersonalKnowledgeAccessDialog target={item.target} title={item.name} archived={item.archived} readOnly={readOnly}/>}
      </PermissionDirectory>}
  </>;
}
