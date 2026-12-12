import {useState} from 'react';
import {useQuery} from '@tanstack/react-query';
import {BookOpen, Bot, Folder, ShieldCheck, Users, KeyRound} from 'lucide-react';
import {ApiKeys} from './ApiKeys';
import {api,type AuthUser,type MyPermissions,type Project} from '../lib/api';
import {knowledgeApi,type PersonalKnowledgeAccess} from '../lib/shared-knowledge';
import {featureAllowed,hasPermission} from '../lib/permissions';
import {UserManagementPanel} from './UserManagementPanel';
import {RoleManagementPanel} from './RoleManagementPanel';
import {PermissionDirectory} from './PermissionEditor';
import {ProjectAccessDialog} from './ProjectAccessDialog';
import {TabAccessDialog} from './TabAccessDialog';
import {PersonalKnowledgeAccessDialog} from './PersonalKnowledgeAccessDialog';
import './PermissionCenter.css';

export function PermissionCenter({currentUser,permissions}:{currentUser:AuthUser;permissions:MyPermissions}) {
  const canUse = hasPermission(permissions,'agent_api');
  const sections = [
    {name:'用户权限',icon:Users,allowed:hasPermission(permissions,'users')},
    {name:'角色定义',icon:ShieldCheck,allowed:hasPermission(permissions,'roles')},
    {name:'项目授权',icon:Folder,allowed:(canUse || hasPermission(permissions,'project_access')) && featureAllowed(permissions,'projects')},
    {name:'agent 授权',icon:Bot,allowed:canUse && featureAllowed(permissions,'sessions') && featureAllowed(permissions,'session_access')},
    {name:'知识与 Skill',icon:BookOpen,allowed:canUse && featureAllowed(permissions,'knowledge') && featureAllowed(permissions,'knowledge_access')},
    {name:'我的 API Key',icon:KeyRound,allowed:featureAllowed(permissions,'api_keys')},
  ].filter(item=>item.allowed);
  const [selected,setSelected] = useState('');
  const active = sections.find(item=>item.name===selected)?.name ?? sections[0]?.name;
  const projects = useQuery({queryKey:['projects'],queryFn:()=>api.projects.list(),enabled:['项目授权','知识与 Skill'].includes(active) && featureAllowed(permissions,'projects')});
  const canEdit = hasPermission(permissions,'agent_api','write');
  return <div className="permission-center">
    <div className="permission-tabs" aria-label="权限管理分类">{sections.map(({name,icon:Icon})=><button key={name} type="button" aria-pressed={active===name} onClick={()=>setSelected(name)}><Icon size={15}/>{name}</button>)}</div>
    {active==='用户权限' && <UserManagementPanel currentUser={currentUser} permissions={permissions}/>}
    {active==='角色定义' && <RoleManagementPanel permissions={permissions}/>}
    {active==='我的 API Key' && <div className="page-content min-h-0 overflow-auto"><ApiKeys permissions={permissions}/></div>}
    {active==='项目授权' && (projects.error ? <p role="alert">{projects.error.message}</p> : projects.isPending ? <p>正在读取项目…</p> :
      <ProjectPermissions projects={projects.data.projects.filter(project=>project.owner_id===currentUser.id || hasPermission(permissions,'project_access'))} currentUser={currentUser} permissions={permissions}/>)}
    {active==='agent 授权' && <AgentPermissions readOnly={!canEdit || !featureAllowed(permissions,'sessions','write') || !featureAllowed(permissions,'session_access','write')}/>}
    {active==='知识与 Skill' && <KnowledgePermissions projects={projects.data?.projects ?? []} skills={featureAllowed(permissions,'skills')} readOnly={!canEdit || !featureAllowed(permissions,'knowledge','write') || !featureAllowed(permissions,'knowledge_access','write')}/>}
    {!active && <p>当前账号没有可管理的资源</p>}
  </div>;
}

function ProjectPermissions({projects,currentUser,permissions}:{projects:Project[];currentUser:AuthUser;permissions:MyPermissions}) {
  const [selected,setSelected] = useState('');
  const project = projects.find(item=>item.id===selected) ?? projects[0];
  return <PermissionDirectory label="项目" items={projects.map(item=>({id:item.id,name:item.name,detail:item.path}))} selected={project?.id} onSelect={setSelected}>
    {project && <><h3>{project.name}</h3><ProjectAccessDialog projectId={project.id} name={project.name} ownerId={project.owner_id ?? null}
      readOnly={project.owner_id!==currentUser.id && !hasPermission(permissions,'project_access','write')}/></>}
  </PermissionDirectory>;
}

function AgentPermissions({readOnly}:{readOnly:boolean}) {
  const [selected,setSelected] = useState('');
  const query = useQuery({queryKey:['manageable-sessions'],queryFn:({signal})=>api.sessions.list(undefined,undefined,signal,'summary')});
  if (query.isPending) return <p>正在读取 agent…</p>;
  if (query.error) return <p role="alert">{query.error.message}</p>;
  const items = query.data.sessions.filter(item=>item.can_manage_access).map(item=>({id:item.id,name:item.native_title || item.task || item.id,detail:item.id}));
  const agent = items.find(item=>item.id===selected) ?? items[0];
  return <PermissionDirectory label="agent" items={items} selected={agent?.id} onSelect={setSelected}>
    {agent && <><h3>{agent.name}</h3><TabAccessDialog label={agent.name} sessionId={agent.id} readOnly={readOnly}/></>}
  </PermissionDirectory>;
}

function KnowledgePermissions({projects,skills,readOnly}:{projects:Project[];skills:boolean;readOnly:boolean}) {
  const [projectId,setProjectId] = useState('');
  const [selected,setSelected] = useState('');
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
  const item = items.find(entry=>entry.id===selected) ?? items[0];
  return <>
    <label className="permission-tools px-4 py-2">个人资源范围<select value={projectId} onChange={event=>{setProjectId(event.target.value);setSelected('');}}><option value="">平台个人</option>{projects.map(project=><option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
    {query.isPending ? <p>正在读取个人资源…</p> : query.error ? <p role="alert">{query.error.message}</p> :
      <PermissionDirectory label="知识与 Skill" items={items} selected={item?.id} onSelect={setSelected}>
        {item && <><h3>{item.name}</h3><PersonalKnowledgeAccessDialog target={item.target} title={item.name} archived={item.archived} readOnly={readOnly}/></>}
      </PermissionDirectory>}
  </>;
}
