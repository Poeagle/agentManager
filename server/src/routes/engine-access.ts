import type {FastifyPluginAsync} from 'fastify';
import {getDb} from '../db/index.js';
import {requirePermission,userRoleIds} from '../services/rbac.js';
import {keyInventory,library} from '../services/agents/api-keys.js';
import {canControlEnvironment,canUseEnvironment,canUseSessionEnvironment,environmentGrant,environmentAccessChanged,managedEnvironments} from '../services/agents/environment-access.js';
import {revokeUserConnections} from '../services/user-connections.js';
import {getSession,killSession} from '../services/session-manager.js';

// Group for display only. Grants still belong to the original environment IDs.
function engineAccessBindings() {
 const environments=managedEnvironments();
 const ids=new Set(environments.map(env=>env.id));
 const {all,labels}=keyInventory();
 const keys=new Map<string,{key_group_id:string;source_agent_id?:string;grant_id?:string}>();
 for(const members of all){
  const key_group_id='provider:'+members[0].route;
  for(const {route,agent,local} of members){
   const source={key_group_id,...(agent!==library&&{source_agent_id:agent})};
   // A forwarded environment with its own managed source delegates access to that source.
   const grant_id=local&&ids.has(local)?local:undefined;
   keys.set('provider:'+route,{...source,grant_id});
   if(grant_id)keys.set(grant_id,source);
  }
 }
 return environments.map(env=>({
  ...env,...keys.get(env.id),name:labels.get(env.id)??env.name,
 }));
}

// Keep the published URL for clients using the original environment grants.
export const engineAccessRoutes:FastifyPluginAsync=async app=>{
 app.get<{Params:{id:string}}>('/users/:id/codex-environments',async(req,reply)=>{
  if(!requirePermission(req,reply,'users','read')||!requirePermission(req,reply,'settings','read'))return;
  const user=getDb().prepare('SELECT id,role,disabled FROM users WHERE id=?').get(req.params.id) as {id:string;role:string;disabled:number}|undefined;
  if(!user)return reply.code(404).send({error:'用户不存在'});
  return {environments:engineAccessBindings().map(e=>({...e,access:environmentGrant(e.grant_id??e.id,user.id),
    effective:!user.disabled&&e.enabled&&canUseEnvironment(e.agent_id,e.id,user.id),
    can_control:!user.disabled&&e.enabled&&canControlEnvironment(e.id,user.id,e.agent_id),
  })),administrator:user.role==='admin'};
 });
 app.put<{Params:{id:string};Body:{entries?:unknown}}>('/users/:id/codex-environments',async(req,reply)=>{
  if(!requirePermission(req,reply,'users','write')||!requirePermission(req,reply,'settings','write'))return;
  const user=getDb().prepare('SELECT id,role FROM users WHERE id=?').get(req.params.id) as {id:string;role:string}|undefined;
  if(!user)return reply.code(404).send({error:'用户不存在'});
  if(user.role==='admin')return reply.code(400).send({error:'管理员始终可以使用已配置的 Engine'});
  if(userRoleIds(user.id).some(id=>id!=='member')&&!requirePermission(req,reply,'roles','write'))return;
  const entries=req.body?.entries, valid=new Set(engineAccessBindings().map(e=>e.grant_id??e.id));
  if(!Array.isArray(entries)||entries.length>200||entries.some(e=>!e||typeof e!=='object'||typeof e.id!=='string'||!valid.has(e.id)||!['inherit','allow','use','deny'].includes(e.access))||new Set(entries.map(e=>e.id)).size!==entries.length)return reply.code(400).send({error:'Engine 授权无效'});
  const db=getDb();
  const remove=db.prepare('DELETE FROM agent_environment_user_access WHERE environment_id=? AND user_id=?');
  const save=db.prepare(`INSERT INTO agent_environment_user_access(environment_id,user_id,allowed,can_control) VALUES(?,?,?,?)
    ON CONFLICT(environment_id,user_id) DO UPDATE SET allowed=excluded.allowed,can_control=excluded.can_control`);
  db.transaction(()=>{
    for(const entry of entries) {
      if(entry.access==='inherit') remove.run(entry.id,user.id);
      else save.run(entry.id,user.id,Number(entry.access!=='deny'),Number(entry.access==='allow'));
    }
  })();
  revokeUserConnections(user.id);
  environmentAccessChanged();
  const affected=getDb().prepare(`SELECT id FROM sessions WHERE created_by_user_id=? AND status IN ('pending','running','detached','released')`).all(user.id) as Array<{id:string}>;
  const denied=affected.map(row=>getSession(row.id)).filter((session):session is NonNullable<typeof session>=>
    !!session&&!canUseSessionEnvironment(session,user.id));
  const stopped=await Promise.allSettled(denied.map(session=>killSession(session.id)));
  const failures=denied.filter((_,index)=>{const result=stopped[index];return result.status==='rejected'||result.value!==true;}).map(session=>session.id);
  if(failures.length)return reply.code(503).send({error:'Engine 授权已更新，但部分运行会话未能停止',session_ids:failures});
  return {ok:true};
 });
};
