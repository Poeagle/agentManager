import {apiSources} from './api-keys.js';
import {getDb} from '../../db/index.js';
import {readAgentManagement} from './management-store.js';
import {getAgent} from './registry.js';

export interface EnvironmentRecord {id:string;agent_id:string;name:string;kind:string;enabled:number;config:string;allowed_user_ids:string|null}
// The execution index checks many bindings per page. Reuse only the SQL
// statement so a revoked or replaced account takes effect on the next read.
function environmentQuery(db:ReturnType<typeof getDb>) {
  return db.prepare<[string],EnvironmentRecord>('SELECT * FROM agent_environments WHERE id=?');
}
const environmentQueries=new WeakMap<ReturnType<typeof getDb>,ReturnType<typeof environmentQuery>>();
export function environmentRecord(id:string):EnvironmentRecord|undefined {
  const db=getDb();
  let query=environmentQueries.get(db);
  if (!query) environmentQueries.set(db,query=environmentQuery(db));
  return query.get(id);
}
export function environmentGrant(id:string,userId:string) {
  const row=getDb().prepare('SELECT allowed,can_control FROM agent_environment_user_access WHERE environment_id=? AND user_id=?').get(id,userId) as {allowed:number;can_control:number}|undefined;
  if (!row) return 'inherit';
  if (!row.allowed) return 'deny';
  return row.can_control ? 'allow' : 'use';
}
export function environmentUserOverride(id:string,userId:string,operation:'use'|'control'='use'):boolean|null {
  const grant=environmentGrant(id,userId);
  return grant==='inherit' ? null : grant==='allow' || (grant==='use' && operation==='use');
}
export function isRetiredEnvironment(id:string|null|undefined):boolean {
 if(!id)return false;const row=environmentRecord(id);if(!row)return false;try{return JSON.parse(row.config).retired===true;}catch{return false;}
}
/** Administrators can see and use every configured environment. Allow lists
 * restrict regular platform users; runtime availability is checked by the engine. */
export function canUseEnvironment(agentId:string,id:string|null|undefined,userId:string):boolean {
  return canUseAdapterEnvironment(agentId,id,userId,'use');
}

function canUseAdapterEnvironment(agentId:string,id:string|null|undefined,userId:string,operation:'use'|'control'):boolean {
  if(!id)return true;
  if(isRetiredEnvironment(id))return false;
  if (agentId === 'codex' && id.startsWith('provider:')) return canUseApiKey(id.slice(9), userId, operation);
  if (agentId === 'codex' && id === 'native') return storedAccess(agentId,id,userId,operation);
  let environment:ReturnType<typeof getAgent>['environment'];
  try { environment=getAgent(agentId).environment; } catch { return false; }
  if(environment)try {
    return operation==='use'
      ? environment.canUse(id,userId)
      : environment.canControl(id,userId);
  } catch {
    // A missing or stale Agent provider is unavailable to this session, not
    // an error that should make unrelated records or routes fail together.
    return false;
  }
  return storedAccess(agentId,id,userId,operation);
}

export function canUseApiKey(route: string, userId: string, operation: 'use'|'control' = 'use'): boolean {
  const id = route === 'native' ? route : 'provider:' + route;
  if (isRetiredEnvironment(id)) return false;
  if (route === 'native' && !readAgentManagement('codex').providers.some(p => p.id === route && p.enabled && p.fields.authMode !== 'account')) return false;
  const user = getDb().prepare('SELECT role FROM users WHERE id=? AND disabled=0').get(userId) as {role:string}|undefined;
  if (!user) return false;
  if (route.startsWith('_claude_')) {
    const source = route.slice(8);
    const provider = readAgentManagement('claude').providers.find(p => p.id === source);
    const binding = 'claude-provider:' + source;
    return !!provider?.enabled && (user.role === 'admin' || (environmentUserOverride(binding,userId,operation) ?? operation === 'use'));
  }
  if (route.startsWith('_key_')) {
    const provider = apiSources().find(p => p.id === route);
    if (!provider?.enabled) return false;
    const {sourceBinding,allowedUsers} = provider.fields;
    if (typeof sourceBinding === 'string' && (environmentUserOverride(sourceBinding,userId) === false ||
      Array.isArray(allowedUsers) && !allowedUsers.includes(userId))) return false;
  }
  return storedAccess('codex',id,userId,operation);
}

function storedAccess(agentId:string,id:string,userId:string,operation:'use'|'control') {
  const row=environmentRecord(id);
  if(row && row.agent_id!==agentId)return false;
  const admin=(getDb().prepare('SELECT role FROM users WHERE id=? AND disabled=0').get(userId) as {role:string}|undefined)?.role==='admin';
  if(!row && id!=='native' && !id.startsWith('provider:'))return false;
  if(id.startsWith('provider:')&&!id.startsWith('provider:_key_')) {
    const provider=readAgentManagement(agentId).providers.find(p=>p.id===id.slice(9));
    if(!provider||!provider.enabled&&!admin)return false;
  }
  if(admin)return true;
  if(row&&!row.enabled)return false;
  const override=agentId==='codex'?environmentUserOverride(id,userId,operation):null;
  if(override!==null)return override;
  if(row?.allowed_user_ids!==null&&row?.allowed_user_ids!==undefined) {
    try {const users:unknown=JSON.parse(row.allowed_user_ids);return Array.isArray(users)&&users.includes(userId);}catch{return false;}
  }
  return row?.kind!=='account';
}

export function assertEnvironmentUse(agentId:string,id:string,userId:string):void {
  if(!canUseEnvironment(agentId,id,userId))throw Object.assign(Error('无权使用该环境，或环境已停用'),{statusCode:403});
}
export function canUseSessionEnvironment(session:{agent_id?:string|null;cli_type?:string|null;agent_environment_id?:string|null},userId:string):boolean {
  if(session.agent_environment_id&&isRetiredEnvironment(session.agent_environment_id)){const row=environmentRecord(session.agent_environment_id)!;const admin=(getDb().prepare('SELECT role FROM users WHERE id=? AND disabled=0').get(userId) as {role:string}|undefined)?.role==='admin';try{return admin||(environmentUserOverride(session.agent_environment_id!,userId) ?? (JSON.parse(row.allowed_user_ids||'[]') as string[]).includes(userId));}catch{return admin;}}
  const agent=session.agent_id||session.cli_type||'claude';
  return canUseEnvironment(agent,session.agent_environment_id||(agent==='codex'?'native':null),userId);
}
export function validateEnvironmentUsers(value:unknown):string[]|null {
  if(value===null)return null;
  if(!Array.isArray(value)||value.length>200||value.some(id=>typeof id!=='string'||id.length>100))throw Object.assign(Error('使用者必须是平台用户 ID 列表'),{statusCode:400});
  const ids=[...new Set(value)] as string[];
  for(const id of ids)if(!getDb().prepare('SELECT 1 FROM users WHERE id=? AND disabled=0').get(id))throw Object.assign(Error('授权名单包含不存在或已停用的平台用户'),{statusCode:400});
  return ids;
}

export function canControlEnvironment(id:string,userId:string,agentId='codex'):boolean {
 if(!canUseAdapterEnvironment(agentId,id,userId,'control'))return false;
 if (agentId !== 'codex') {
   try { if(getAgent(agentId).environment)return true; } catch { return false; }
 }
 const row=environmentRecord(id);
 if(environmentUserOverride(id,userId)===true)return true;
 if(row?.allowed_user_ids!==null&&row?.allowed_user_ids!==undefined)return true;
 return (getDb().prepare('SELECT role FROM users WHERE id=?').get(userId) as {role:string}|undefined)?.role==='admin';
}

const environmentListeners=new Set<()=>void>();
export function environmentAccessChanged():void {for(const listener of [...environmentListeners])listener();}
export function watchSessionEnvironment(sessionId:string,userId:string,onChanged:()=>void):()=>void {
 const read=()=>getDb().prepare('SELECT agent_id,cli_type,agent_environment_id,native_session_id FROM sessions WHERE id=?').get(sessionId) as {agent_id:string|null;cli_type:string|null;agent_environment_id:string|null;native_session_id:string|null}|undefined;
 const original=read();
 const check=()=>{const next=read();if(!next||isRetiredEnvironment(next.agent_environment_id)||!canUseSessionEnvironment(next,userId)||next.agent_environment_id!==original?.agent_environment_id||next.native_session_id!==original?.native_session_id)onChanged();};
 environmentListeners.add(check);return ()=>{environmentListeners.delete(check);};
}
