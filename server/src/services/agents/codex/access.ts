import {getDb} from '../../../db/index.js';
import {environmentRecord,environmentUserOverride} from '../environment-access.js';
import {canUseApiKey,storedAccountAccess} from '../provider-interop.js';

export function codexEnvironmentAccess(id:string,userId:string,operation:'use'|'control'):boolean {
  return id.startsWith('provider:') ? canUseApiKey(id.slice(9),userId,operation) : storedAccountAccess(id,userId,operation);
}

export function controlCodexEnvironment(id:string,userId:string):boolean {
 if(!codexEnvironmentAccess(id,userId,'control'))return false;
 const row=environmentRecord(id);
 if(environmentUserOverride(id,userId)===true)return true;
 if(row?.allowed_user_ids!==null&&row?.allowed_user_ids!==undefined)return true;
 return (getDb().prepare('SELECT role FROM users WHERE id=?').get(userId) as {role:string}|undefined)?.role==='admin';
}
