import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {api,type AuthUser,type MyPermissions} from '../lib/api';
import {knowledgeApi,type PersonalKnowledgeAccess} from '../lib/shared-knowledge';
import {featureAllowed,hasPermission} from '../lib/permissions';
import {UserManagementPanel} from './UserManagementPanel';
import {PermissionDirectory} from './PermissionEditor';
import {ProjectMembers} from './ProjectPermissionTable';
import {AgentPermissions} from './AgentPermissions';
import {PersonalKnowledgeAccessDialog} from './PersonalKnowledgeAccessDialog';
import './PermissionCenter.css';

export function PermissionCenter({currentUser,permissions}:{currentUser:AuthUser;permissions:MyPermissions}) {
  const canUse = hasPermission(permissions,'agent_api');
  const canEdit = hasPermission(permissions,'agent_api','write');
  const editAgents = canEdit && featureAllowed(permissions,'sessions','write') && featureAllowed(permissions,'session_access','write');
  const editKnowledge = canEdit && featureAllowed(permissions,'knowledge','write') && featureAllowed(permissions,'knowledge_access','write');
  const resources = [
    {
      name:'项目授权', allowed:(canUse || hasPermission(permissions,'project_access')) && featureAllowed(permissions,'projects'),
      editable:canUse || hasPermission(permissions,'project_access','write'),
      content:(editing:boolean,user?:AuthUser)=> <ProjectPermissions currentUser={currentUser} permissions={permissions} editing={editing} recipient={user}/>,
    },
    {
      name:'agent 授权', allowed:canUse && featureAllowed(permissions,'sessions') && featureAllowed(permissions,'session_access'),
      editable:editAgents,
      content:(editing:boolean,user?:AuthUser,revision?:number)=> <AgentPermissions user={user} revision={revision} currentUserId={currentUser.id} readOnly={!editing || !editAgents} permissions={permissions}/>,
    },
    {
      name:'知识与 Skill', allowed:canUse && featureAllowed(permissions,'knowledge') && featureAllowed(permissions,'knowledge_access'),
      editable:editKnowledge,
      content:(editing:boolean,user?:AuthUser)=> <KnowledgePermissions user={user} permissions={permissions} readOnly={!editing || !editKnowledge}/>,
    },
  ].filter(item=>item.allowed);
  return <div className="permission-center">
    {hasPermission(permissions,'users') || hasPermission(permissions,'roles') || resources.length
      ? <UserManagementPanel currentUser={currentUser} permissions={permissions} resources={resources}/>
      : <p>当前账号没有可管理的资源</p>}
  </div>;
}

function ProjectPermissions({currentUser,permissions,editing,recipient}:{currentUser:AuthUser;permissions:MyPermissions;editing:boolean;recipient?:AuthUser}) {
  const query = useQuery({queryKey:['projects'],queryFn:()=>api.projects.list()});
  if (query.error) return <p role="alert">{query.error.message}</p>;
  if (query.isPending) return <p>正在读取项目…</p>;
  const projects = query.data.projects.filter(project=>project.owner_id===currentUser.id || hasPermission(permissions,'project_access'));
  return <PermissionDirectory label="项目" items={projects} columns={[
    {key:'owner',title:'所属用户',value:item=>item.owner?.display_name || item.owner?.username},
    {key:'path',title:'目录',value:item=>item.path},
  ]}>
    {project => <ProjectMembers project={project} recipient={recipient} canWrite={editing && (project.owner_id===currentUser.id || hasPermission(permissions,'project_access','write'))}/>}
  </PermissionDirectory>;
}

function KnowledgePermissions({permissions,readOnly,user}:{permissions:MyPermissions;readOnly:boolean;user?:AuthUser}) {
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
        {item => <PersonalKnowledgeAccessDialog target={item.target} title={item.name} archived={item.archived} readOnly={readOnly} recipientId={user?.id}/>}
      </PermissionDirectory>}
  </>;
}
