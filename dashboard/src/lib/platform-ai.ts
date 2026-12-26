import type {AiSource} from './ai-source';
import { fetchJSON } from './api';

export interface PlatformAiConfig {
  source?:AiSource;
  enabled: boolean; endpoint: string; model: string; api_key_configured: boolean;
  timeout_ms: number; max_tool_rounds: number; observation_interval_seconds: number;
  assessment_interval_seconds: number; notification_interval_seconds: number;
}
export interface ModelConnectionDraft { source?:AiSource; endpoint: string; model?: string; api_key?: string; timeout_ms: number }
export interface ModelProbeResult {
  ok: boolean; model: string; elapsed_ms: number;
  checks: Record<'connection' | 'response' | 'tools', {status: 'passed' | 'failed' | 'skipped'; message: string}>;
}
export type ChannelKind = 'webhook' | 'wecom' | 'wecom_bot' | 'wecom_webhook' | 'wechat' | 'qq';
export interface AiChannel {
  id: string; name: string; kind: ChannelKind; enabled: number; config: Record<string, string>;
  secret_fields_configured: string[]; callback_path: string | null;
  connection?: {state: string; message: string; updated_at: string};
}
export interface AiBinding { id: string; channel_id: string; external_user_id: string; user_id: string; username: string; display_name: string }
export interface AiSender {channel_id: string; external_user_id: string; last_chat_id: string; last_seen_at: string}
export interface AiNotificationTarget {id: string; channel_id: string; user_id: string; username: string; display_name: string}
export interface ProjectNotificationRule {
  id: string; project_id: string; recipient_id: string; conversation_id: string; enabled: number; on_complete: number; on_input: number;
}
export type AgentNotice={id:string;project_id:string;name:string;mode:'inherit'|'custom'|'off';policy:'smart'|'alerts'|'always';recipient_ids:string[]};
export type ChatOverride={session_id:string;project_id:string;selected:boolean};
export interface ProjectNotificationSettings {
  agents?:AgentNotice[];
  custom_rules?:ProjectNotificationRule[];
  projects: Array<{id: string; name: string}>;
  recipients: Array<{id: string; name: string; channel_id: string; chat_id: string; external_user_id: string}>;
  rules: ProjectNotificationRule[];
}
export interface AiConversation { id: string; title: string; channel_id: string | null; channel_name?: string; updated_at?: string; session_id?: string | null }
export interface AiAttachment {id: string; status: string; mime: string; bytes: number; error: string | null}
export interface ChannelTabConversation {id: string; session_id?: string | null; title: string; updated_at: string; address: string; kind: 'web' | 'single' | 'chat' | 'notification'; can_send: boolean; binding_id?: string}
export const channelTabsKey = ['platform-ai-channel-tabs'] as const;
export interface ChannelTab {preferred_account: string | null; id: string; name: string; channel_id: string | null; channel_name?: string; can_manage_connection?: boolean; kind: ChannelKind | null; enabled: boolean; prompt: string; conversations: ChannelTabConversation[]}
export interface AiMessage { id: string; channel_time_ms?: number | null; native_client_id?: string | null; quoted_text?: string | null; quote_unavailable?: boolean; quoted_image_count?: number | null; role: 'user' | 'assistant' | 'notice'; content: string; status: string; error: string | null; created_at: string; progress?: string; partial_content?: string; attachments?: AiAttachment[]; report?: {status: string; error: string | null; content: string | null; delivered_content?: string | null} }
export interface WorkAgent { cli_type: string; label: string; status: 'available' | 'unavailable' | 'unknown'; reason: string }
export interface AiTask { id: string; conversation_id: string; session_id: string; project_id: string | null; requirement: string; status: string; summary: string; evidence: string; updated_at: string }
export interface AiDelivery { id: string; conversation_id: string; status: string; attempts: number; error: string | null; created_at: string; channel_name?: string | null }
export interface ChannelInput { name: string; kind: ChannelKind; enabled: boolean; config: Record<string, string>; secrets: Record<string, string> }
const json = (method: string, value: unknown) => ({ method, body: JSON.stringify(value) });
const base = '/platform-ai';
export const platformAiApi = {
  status: () => fetchJSON<{enabled: boolean}>(`${base}/status`),
  projectNotifications: () => fetchJSON<ProjectNotificationSettings>(`${base}/project-notifications?scope=owned&agents=true`),
  setNotification:(value:{project_id:string;recipient_ids:string[];scope:'agents'|'project';session_ids?:string[];mode?:AgentNotice['mode'];policy?:AgentNotice['policy']})=>fetchJSON<{ok:true}>(`${base}/project-notifications`,json('PUT',value)),
  agents: () => fetchJSON<{agents: WorkAgent[]}>(`${base}/agents`),
  config: () => fetchJSON<{config: PlatformAiConfig}>(`${base}/config`),
  saveConfig: (value: Partial<PlatformAiConfig> & {api_key?: string; clear_api_key?: boolean}) => fetchJSON<{config: PlatformAiConfig}>(`${base}/config`, json('PUT', value)),
  discoverModels: (value: ModelConnectionDraft) => fetchJSON<{models: string[]}>(`${base}/config/models`, json('POST', value)),
  testConnection: (value: ModelConnectionDraft) => fetchJSON<ModelProbeResult>(`${base}/config/test`, json('POST', value)),
  openChannelSession: (id: string, activate: boolean) => fetchJSON<{session_id:string}>(`${base}/channel-tabs/conversations/${encodeURIComponent(id)}/session`, json('POST', {activate})),
  channelTabs: () => fetchJSON<{tabs: ChannelTab[]}>(`${base}/channel-tabs`),
  saveChannelTab: (value: {
    channel_id?: string | null; name?: string; prompt?: string;
    conversation?: {id: string; title: string};
    projects?: {recipient_id?: string; project_ids: string[];overrides?:ChatOverride[]};
  }, id?: string) => fetchJSON<{id: string}>(
    `${base}/channel-tabs${id ? '/' + encodeURIComponent(id) : ''}`, json(id ? 'PUT' : 'POST', value)),
  deleteConversation: (id: string) =>
    fetchJSON<{ok:true;accepted?:true}>(`${base}/conversations/${encodeURIComponent(id)}`,{method:'DELETE'}),
  conversations: () => fetchJSON<{conversations: AiConversation[]}>(`${base}/conversations?scope=platform`),
  conversation: (id: string, signal?: AbortSignal) => fetchJSON<{conversation: AiConversation; messages: AiMessage[]}>(`${base}/conversations/${encodeURIComponent(id)}`, {signal}),
  send: (value: {content: string; request_id: string; conversation_id?: string; images?: string[]}) => fetchJSON<{conversation_id: string; message_id: string; duplicate: boolean}>(`${base}/messages`, json('POST', value)),
  tasks: () => fetchJSON<{tasks: AiTask[]}>(`${base}/tasks`),
  stopTracking: (id: string) => fetchJSON<{ok: boolean}>(`${base}/tasks/${encodeURIComponent(id)}/stop-tracking`, json('POST', {})),
  deliveries: () => fetchJSON<{deliveries: AiDelivery[]}>(`${base}/deliveries`),
  channels: (channelId: string) => fetchJSON<{channels: AiChannel[]; bindings: AiBinding[]; senders?: AiSender[]; notification_targets?: AiNotificationTarget[]}>(`${base}/channels?channel_id=${encodeURIComponent(channelId)}`),
  revealBotSecret: (id: string) => fetchJSON<{bot_secret: string}>(`${base}/channels/${encodeURIComponent(id)}/bot-secret`, {method: 'POST', cache: 'no-store'}),
  saveChannel: (value: ChannelInput, id?: string) => fetchJSON<{channel: AiChannel}>(`${base}/channels${id ? '/' + encodeURIComponent(id) : '?create_tab=true'}`, json(id ? 'PUT' : 'POST', value)),
  testChannel: (id: string) => fetchJSON<{ok: boolean; message: string}>(`${base}/channels/${encodeURIComponent(id)}/test`, json('POST', {})),
  reconnectChannel: (id: string) => fetchJSON<{ok: boolean}>(`${base}/channels/${encodeURIComponent(id)}/reconnect`, json('POST', {})),
  deleteChannel: (id: string) => fetchJSON<{ok: boolean}>(`${base}/channels/${encodeURIComponent(id)}`, {method: 'DELETE'}),
  saveNotificationTarget: (value: {channel_id: string; user_id: string}) => fetchJSON<{ok: boolean}>(`${base}/notification-targets`, json('POST', value)),
  deleteNotificationTarget: (id: string) => fetchJSON<{ok: boolean}>(`${base}/notification-targets/${encodeURIComponent(id)}`, {method: 'DELETE'}),
  saveBinding: (value: {channel_id: string; external_user_id: string; user_id: string; chat_id?: string}) =>
    fetchJSON<{ok: boolean; conversation_id?: string}>(`${base}/bindings`, json('POST', value)),
  deleteBinding: (id: string) => fetchJSON<{ok: boolean}>(`${base}/bindings/${encodeURIComponent(id)}`, {method: 'DELETE'}),
  tools: () => fetchJSON<{tools: unknown[]; endpoints: Array<{endpoint_id: string; description: string}>}>(`${base}/tools`),
};
