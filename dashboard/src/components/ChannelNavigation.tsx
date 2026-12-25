import { useState } from 'react';
import { Bot, ChevronRight, Folder, MessageCircle, Plus, Settings2, Trash2 } from 'lucide-react';
import type { ChannelTab, ChannelTabConversation } from '../lib/platform-ai';
import { channelAddLabel, channelDirectoryFor, type ChannelDirectory } from '../lib/channel-directories';
import { ChannelInlineName } from './ChannelInlineName';
import { SessionScheduleButton } from '../lib/session-activity';
import { useSessionSchedules } from '../lib/use-session-schedules';

export function ChannelNavigation({directories, tabs, activeTab, activeChatId, canWrite, canAdd, onAdd, onOpen, onRename, canManageConnection, onSettings, onBind, onDelete}: {
  directories: readonly ChannelDirectory[];
  tabs: ChannelTab[];
  activeTab?: ChannelTab;
  activeChatId?: string;
  canWrite: boolean;
  canAdd: (directory: ChannelDirectory) => boolean;
  onAdd: (directory: ChannelDirectory) => void;
  onOpen: (tabId: string, chatId?: string) => void;
  onRename?: (tabId: string, name: string, chatId?: string) => Promise<void>;
  canManageConnection: (tab: ChannelTab) => boolean;
  onSettings: (tabId: string) => void;
  onBind: (tabId: string) => void;
  onDelete?: (tabId: string, chat: ChannelTabConversation) => void;
}) {
  const [expansion, setExpansion] = useState<Map<string, boolean>>(() => new Map());
  const setExpanded = (id: string, expanded: boolean) =>
    setExpansion(current => new Map(current).set(id, expanded));

  const { scheduleForSession, scheduledToggleError } = useSessionSchedules(
    undefined, tabs.some(tab => tab.conversations.some(chat => !!chat.session_id)),
  );

  function deleteButton(tab: ChannelTab, chat: ChannelTabConversation) {
    if (!canWrite || !onDelete || (chat.kind !== 'web' && !chat.binding_id)) return null;
    const label = chat.kind === 'web' ? '删除 agent' : '删除会话';
    return <button type="button" className="workspace-subtab-action workspace-project-create shrink-0"
      aria-label={label+'：'+chat.title} title={label} onClick={() => onDelete(tab.id,chat)}>
      <Trash2 size={13} aria-hidden="true" />
    </button>;
  }

  return <div className="workspace-project-tabs workspace-channel-tabs">
    {scheduledToggleError && <p role="alert" className="px-2 text-xs text-[var(--error)]">{scheduledToggleError}</p>}
    {directories.map(directory => {
      const key = 'directory:' + directory.id;
      const expanded = expansion.get(key) ?? true;
      const branchId = 'channel-directory-branch-' + directory.id;
      const channels = tabs.filter(tab => channelDirectoryFor(tab) === directory.id);
      return <div key={directory.id} className="workspace-project-item">
        <div className="workspace-tab workspace-project-row">
          <button type="button" className="workspace-tab-button workspace-channel-directory" aria-expanded={expanded}
            aria-controls={branchId} onClick={() => setExpanded(key, !expanded)}>
            <ChevronRight size={13} aria-hidden="true" />
            <Folder size={13} className="workspace-channel-icon" aria-hidden="true" />
            <span className="truncate">{directory.name}</span>
          </button>
          {canAdd(directory) && <button type="button" className="workspace-subtab-action workspace-project-create"
            aria-label={channelAddLabel(directory)} title={channelAddLabel(directory)} onClick={() => {
              setExpanded(key, true);
              onAdd(directory);
            }}><Plus size={14} aria-hidden="true" /></button>}
        </div>
        <div id={branchId} className="workspace-session-navigation-host workspace-channel-directory-branch"
          role="group" aria-label={directory.name + '渠道目录'} hidden={!expanded}>
          {channels.length===0 && !canAdd(directory) && <p className="px-3 py-1 text-xs text-[var(--text-secondary)]">
            暂无可用连接
          </p>}
          {channels.map(tab => {
            const active = tab.id === activeTab?.id;
            const external = !!tab.channel_id;
            const hasChats = external && tab.conversations.length > 0;
            const webChat = external ? undefined : tab.conversations[0];
            const schedule = scheduleForSession(webChat?.session_id, tab.name, canWrite && tab.enabled && !!webChat?.can_send);
            const open = expansion.get(tab.id) ?? true;
            const chatBranchId = 'channel-chat-branch-' + tab.id;
            const nameCounts = new Map<string, number>();
            for (const chat of tab.conversations) nameCounts.set(chat.title, (nameCounts.get(chat.title) ?? 0) + 1);
            const settingsLabel = '机器人设置：' + tab.name;
            const bindLabel = (tab.kind === 'wecom_webhook' ? '添加通知订阅：' : '添加用户绑定：') + tab.name;
            return <div key={tab.id} className="workspace-channel-bot">
              <div className="workspace-tab workspace-project-row" data-active={active && (!hasChats || !open)}>
                {external && <button type="button" className="workspace-channel-disclosure" disabled={!hasChats}
                  aria-label={tab.name + '的会话'} aria-expanded={open && hasChats} aria-controls={hasChats ? chatBranchId : undefined}
                  onClick={() => setExpanded(tab.id, !open)}>
                  <ChevronRight size={12} aria-hidden="true" />
                </button>}
                <ChannelInlineName name={tab.name} editLabel="编辑渠道名称" className="workspace-tab-button"
                  current={active && (!hasChats || !open)} detail={tab.enabled ? undefined : '已停用'}
                  onOpen={() => { if (hasChats) setExpanded(tab.id, true); onOpen(tab.id); }}
                  onRename={onRename ? name => onRename(tab.id, name) : undefined}
                  icon={external ? <span className="workspace-channel-dot" data-enabled={tab.enabled} aria-hidden="true" />
                    : <Bot size={13} className="workspace-channel-icon" aria-hidden="true" />} />
                {schedule && <SessionScheduleButton {...schedule} />}
                {webChat && deleteButton(tab, {...webChat,title:tab.name})}
                {external && (canWrite || canManageConnection(tab)) && <button type="button" className="workspace-subtab-action workspace-project-create"
                  aria-label={settingsLabel} title={settingsLabel + '（连接参数、测试和提示词）'} onClick={() => onSettings(tab.id)}>
                  <Settings2 size={13} aria-hidden="true" />
                </button>}
                {external && canManageConnection(tab) && <button type="button" className="workspace-subtab-action workspace-project-create"
                  aria-label={bindLabel} title={bindLabel} onClick={() => { setExpanded(tab.id, true); onBind(tab.id); }}>
                  <Plus size={14} aria-hidden="true" />
                </button>}
              </div>
              {hasChats && <div id={chatBranchId} className="workspace-session-navigation-host workspace-channel-chat-branch"
                role="group" aria-label={tab.name + '的会话'} hidden={!open}>
                {tab.conversations.map(chat => {
                  const selected = active && chat.id === activeChatId;
                  const hasSameName = (nameCounts.get(chat.title) ?? 0) > 1;
                  const chatSchedule = scheduleForSession(chat.session_id, chat.title, canWrite && tab.enabled && chat.can_send);
                  return <div key={chat.id} className="workspace-tab workspace-project-row" data-active={selected}>
                    <ChannelInlineName name={chat.title} editLabel="编辑会话名称" className="workspace-tab-button" current={selected}
                      detail={chat.address} onOpen={() => onOpen(tab.id,chat.id)}
                      onRename={onRename ? name => onRename(tab.id,name,chat.id) : undefined}
                      icon={<MessageCircle size={12} className="workspace-channel-icon" aria-hidden="true" />} />
                    {chatSchedule && <SessionScheduleButton {...chatSchedule} />}
                    {hasSameName && chat.address && <span className="workspace-channel-address truncate" title={chat.address}>{chat.address}</span>}
                    {deleteButton(tab, chat)}
                  </div>;
                })}
              </div>}
            </div>;
          })}
        </div>
      </div>;
    })}
  </div>;
}
