import { nanoid } from 'nanoid';
import { z } from 'zod';
import { getDb } from '../../db/index.js';
import { userCanUseSessionTool } from '../../auth.js';
import { userHasPermission } from '../rbac.js';
import { deniedFeature, featureLimits } from '../feature-permissions.js';
import { getSession } from '../session-manager.js';
import { agentForSession } from '../agents/index.js';
import { ChannelError } from './channels.js';
import { channelChatDisplayName } from './channel-tabs.js';

export const chatSelection = z.array(z.strictObject({
  conversation_id: z.string().min(1).max(100), receive: z.boolean(), reply: z.boolean(), send: z.boolean(),
})).max(100);
type Selection = z.infer<typeof chatSelection>[number];
type Grant = { id:string; binding_id:string; session_id:string; project_id:string; conversation_id:string;
  receive:number; reply:number; send:number };
type Chat = { conversation_id:string; binding_id:string; kind:string; name:string; title:string; personal:number };

const chats = `SELECT c.id conversation_id,b.id binding_id,ch.kind,ch.name,c.title,c.external_chat_id=c.external_user_id personal
  FROM platform_ai_conversations c JOIN platform_ai_channels ch ON ch.id=c.channel_id
  JOIN platform_ai_bindings b ON b.channel_id=c.channel_id AND b.external_user_id=c.external_user_id AND b.user_id=c.user_id
  WHERE c.user_id=? AND ch.enabled=1 AND ch.kind IN ('qq','wecom_bot') AND NOT EXISTS
    (SELECT 1 FROM session_record_deletions d WHERE d.session_id=c.session_id AND d.close_tab=1)`;

function describe(chat:Chat) {
  return {conversation_id:chat.conversation_id,kind:chat.kind,
    name:chat.name+' · '+channelChatDisplayName(chat.title,!!chat.personal)};
}
function permissions(row:Grant):Selection {
  return {conversation_id:row.conversation_id,receive:!!row.receive,reply:!!row.reply,send:!!row.send};
}
export function chatSettings(user:string) {
  const db=getDb();
  const targets=(db.prepare(chats).all(user) as Chat[]).map(describe);
  const grants=db.prepare(`SELECT a.* FROM platform_ai_agent_chats a JOIN platform_ai_conversations c ON c.id=a.conversation_id
    WHERE c.user_id=?`).all(user) as Grant[];
  return {targets,grants:grants.map(row=>({session_id:row.session_id,...permissions(row)}))};
}

function writable(user:string,project:string,id:string) {
  const s=getSession(id);
  return s && s.mode==='session' && !s.parent_session_id && s.project_id===project && s.created_by_user_id===user &&
    s.private_knowledge_state!=='isolated' &&
    getDb().prepare('SELECT 1 FROM projects WHERE owner_id=? AND id=?').get(user,project) &&
    userHasPermission(user,'agent_api','write') &&
    !deniedFeature(featureLimits(user),['platform_ai','channel_notifications','collaboration'],'write') &&
    userCanUseSessionTool(user,id,agentForSession(s).descriptor.id,'session','write');
}

// Replacing or revoking a grant invalidates queued work even if the same chat is later re-enabled.
export function replaceChats(user:string,project:string,session:string,selected:Selection[]) {
  const db=getDb();
  if(!writable(user,project,session))throw new ChannelError('仅可绑定本人项目中的可写独立会话',403);
  const prev=db.prepare('SELECT * FROM platform_ai_agent_chats WHERE session_id=?').all(session) as Grant[];
  const seen=new Set<string>();
  for(const row of selected){
    const id=row.conversation_id;
    if(seen.has(id)||row.reply&&!row.receive||!row.receive&&!row.send)throw new ChannelError('聊天重复或收发权限无效',400);
    seen.add(id);
    const chat=db.prepare(chats+' AND c.id=?').get(user,id) as Chat|undefined;
    if(!chat)throw new ChannelError('聊天不可用或未授权',403);
    if(row.receive&&db.prepare('SELECT 1 FROM platform_ai_agent_chats WHERE conversation_id=? AND receive=1 AND session_id<>?').get(id,session))
      throw new ChannelError('已有其他 agent 接收此聊天，请先取消原接收设置',409);
    const old=prev.find(g=>g.conversation_id===id);
    if(old && !!old.receive===row.receive && !!old.reply===row.reply && !!old.send===row.send)continue;
    db.prepare(`INSERT INTO platform_ai_agent_chats(id,session_id,project_id,conversation_id,binding_id,receive,reply,send)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(session_id,conversation_id) DO UPDATE SET
      id=excluded.id,binding_id=excluded.binding_id,receive=excluded.receive,reply=excluded.reply,send=excluded.send`)
      .run(nanoid(),session,project,id,chat.binding_id,+row.receive,+row.reply,+row.send);
  }
  for(const row of prev)if(!seen.has(row.conversation_id))db.prepare('DELETE FROM platform_ai_agent_chats WHERE id=?').run(row.id);
}

export function requireChat(user:string,conversation:string,grantId:string,action:'send'|'receive'|'reply') {
  const db=getDb();
  const grant=db.prepare('SELECT * FROM platform_ai_agent_chats WHERE id=? AND conversation_id=?').get(grantId,conversation) as Grant|undefined;
  if(!grant?.[action] || !db.prepare(chats+' AND c.id=? AND b.id=?').get(user,conversation,
      grant.binding_id) ||
      !writable(user,grant.project_id,grant.session_id))throw new ChannelError('聊天或 agent 收发授权已失效',403,true);
  return grant;
}
export function chatTargets(user:string,session:string) {
  const db=getDb();
  const rows=db.prepare(`SELECT a.*,c.name,c.kind,c.title,c.personal FROM platform_ai_agent_chats a
    JOIN (${chats}) c ON c.conversation_id=a.conversation_id AND c.binding_id=a.binding_id
    WHERE a.session_id=?`).all(user,session) as (Grant & Chat)[];
  if(!rows.length||!writable(user,rows[0].project_id,session))return [];
  return rows.map(row=>({...describe(row),...permissions(row)}));
}
