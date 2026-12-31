import {userCanUseSessionTool} from '../../auth.js';
import {channelConversationForSession,nativeChannelConversation,notificationChannelId} from '../platform-ai/channel-tabs.js';
import {getDb} from '../../db/index.js';
import {agentForSession,getAgent,defaultProjectAgent} from './index.js';
import type {AgentSession} from './types.js';

// Resolve only on creation. Updates keep the stored target, even when requested from another agent.
export function scheduleForSender(task: Record<string, unknown>, sender?: string | null) {
  if (task.target_type !== undefined && task.target_type !== 'existing') return task;
  const id = task.target_session_id ?? sender;
  const target = typeof id === 'string'
    ? getDb().prepare('SELECT project_id FROM sessions WHERE id=?').get(id) as { project_id: string | null } | undefined
    : undefined;
  const useSender = task.target_session_id == null && !task.program;
  const bound = {
    ...task,
    target_type: 'existing',
    target_session_id: id,
    project_id: useSender || task.project_id === undefined ? target?.project_id : task.project_id,
  };
  // A project argument for a Channels program selects the workspace, never a different conversation.
  if (target?.project_id === null && typeof task.project_id === 'string' && task.program &&
      typeof task.program === 'object' && !Array.isArray(task.program)) {
    const config = task.program as Record<string, unknown>;
    if (config.execution_project_id === undefined || config.execution_project_id === task.project_id) {
      return { ...bound, project_id: null, program: { ...config, execution_project_id: task.project_id } };
    }
  }
  return bound;
}

export interface AgentTaskTarget {
  target_type:string;
  new_cli_type?:string|null;
  new_mode?:string|null;
  target_session_id?:string|null;
}
function targetSession(target:AgentTaskTarget){
  return target.target_session_id?getDb().prepare('SELECT * FROM sessions WHERE id=?').get(target.target_session_id) as (AgentSession&{mode?:string|null})|undefined:undefined;
}
export function taskAgent(target:AgentTaskTarget){
  if(target.target_type==='new')return getAgent(target.new_cli_type||defaultProjectAgent);
  const session=targetSession(target);if(!session)throw Error('找不到任务目标会话');
  return agentForSession(session);
}
export function targetSupportsQuota(target:AgentTaskTarget):boolean {
  try{
    if(target.target_type==='new')return target.new_mode!=='terminal'&&taskAgent(target).descriptor.capabilities.quota;
    const session=targetSession(target);
    return !!session&&session.mode!=='terminal'&&agentForSession(session).descriptor.capabilities.quota;
  }catch{return false;}
}

export function canScheduleChannelSession(sessionId: string, userId: string): boolean {
  const conversation = channelConversationForSession(sessionId);
  if (!conversation || conversation.user_id !== userId || !nativeChannelConversation(conversation)) return false;
  const channelId = conversation.channel_id || notificationChannelId(conversation.id);
  const session = targetSession({target_type:'existing', target_session_id:sessionId});
  if (!session) return false;
  return (!channelId || !!getDb().prepare('SELECT 1 FROM platform_ai_channels WHERE id=? AND enabled=1').get(channelId)) &&
    userCanUseSessionTool(userId, sessionId, agentForSession(session).descriptor.id, 'session', 'write');
}
