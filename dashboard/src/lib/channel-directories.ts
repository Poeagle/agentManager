import type { ChannelKind, ChannelTab } from './platform-ai';

export type ChannelDirectoryId = 'wecom' | 'wechat' | 'qq' | 'webhook' | 'platform';

export interface ChannelDirectory {
  id: ChannelDirectoryId;
  name: string;
  kinds: readonly ChannelKind[];
}

export const CHANNEL_DIRECTORIES: readonly ChannelDirectory[] = [
  {id: 'wecom', name: '企微', kinds: ['wecom_bot', 'wecom_webhook', 'wecom']},
  {id: 'wechat', name: '微信', kinds: ['wechat']},
  {id: 'qq', name: 'QQ', kinds: ['qq']},
  {id: 'webhook', name: 'Webhook', kinds: ['webhook']},
  {id: 'platform', name: '平台', kinds: []},
];

export const channelDirectoryKey = (id: ChannelDirectoryId) => 'channel-directory:' + id;
export const channelAddLabel = (directory: ChannelDirectory) =>
  directory.id === 'platform' ? '新建 superAgent' : `添加${directory.name}渠道`;

export function channelDirectoryFor(tab: ChannelTab): ChannelDirectoryId {
  if (!tab.channel_id) return 'platform';
  return CHANNEL_DIRECTORIES.find(directory => tab.kind && directory.kinds.includes(tab.kind))?.id ?? 'webhook';
}
