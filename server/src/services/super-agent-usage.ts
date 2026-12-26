import {sep} from 'node:path';
import {legacyTabStorageRoot,tabStorageRoot,superAgentWorkspaceRoot} from './tab-storage.js';

export function workspaceAgentId(){
 const workspace=superAgentWorkspaceRoot()+sep;
 const roots=[legacyTabStorageRoot()+sep];
 try{
  const current=tabStorageRoot()+sep;
  if(current!==roots[0])roots.unshift(current);
 }catch{ /* An unavailable custom root must not block regular project reports. */ }
 return (cwd:string)=>{
  const root=cwd.startsWith(workspace)?workspace:roots.find(prefix=>cwd.startsWith(prefix));
  if(!root)return;
  const parts=cwd.slice(root.length).split(sep),[id,kind]=parts;
  if(!/^[\w-]{1,100}$/.test(id)||parts.includes('..')||(root!==workspace&&kind!=='artifacts'))return;
  return {id};
 };
}

// Shared channel labels. Personal daily usage can additionally resolve visible sidebar names.
export const superAgentChannelNames = new Map([['web','网页 superAgent'],['qq','QQ'],['wecom','企微'],['wechat','微信'],['webhook','Webhook']]);

export function superAgentChannelSql(tab: string, owner?: string) {
  return `SELECT CASE WHEN c.channel_id IS NULL AND c.external_chat_id GLOB 'manager:*' THEN 'web'
     WHEN c.channel_id IS NULL AND EXISTS (
       SELECT 1 FROM platform_ai_project_notifications r
       JOIN platform_ai_notification_targets t ON r.recipient_id='target:'||t.id AND r.user_id=t.user_id
       JOIN platform_ai_channels dest ON dest.id=t.channel_id AND dest.kind='wecom_webhook'
       WHERE r.conversation_id=c.id AND r.user_id=c.user_id
     ) THEN 'wecom'
     WHEN ch.kind IN ('wecom','wecom_bot','wecom_webhook') THEN 'wecom'
     ELSE ch.kind END
   FROM platform_ai_conversations c JOIN sessions s ON s.id=c.session_id
   LEFT JOIN platform_ai_channels ch ON ch.id=c.channel_id
   WHERE c.session_id=${tab} AND s.project_id IS NULL${owner ? ` AND c.user_id=${owner}` : ''}`;
}
