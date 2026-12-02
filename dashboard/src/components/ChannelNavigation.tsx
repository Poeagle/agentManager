import { useState } from 'react';
import { Bell, Bot, ChevronRight, MessageCircle, MessagesSquare } from 'lucide-react';
import type { ChannelTab, ChannelTabConversation } from '../lib/platform-ai';
import { SessionTabBadges } from '../lib/session-activity';
import { timestampMs } from '../lib/session-activity-model';

export function ChannelNavigation({ tabs, activeTab, activeChat, onOpen, onSelect }: {
  tabs: ChannelTab[];
  activeTab?: ChannelTab;
  activeChat?: ChannelTabConversation;
  onOpen: (tabId: string) => void;
  onSelect: (tabId: string, chatId: string) => void;
}) {
  const [expansion, setExpansion] = useState<Map<string, boolean>>(() => new Map());
  const setExpanded = (id: string, expanded: boolean) =>
    setExpansion(current => new Map(current).set(id, expanded));

  return <div className="workspace-project-tabs workspace-channel-tabs">
    {tabs.map(tab => {
      const active = tab.id === activeTab?.id;
      const hasChats = !!tab.channel_id && tab.conversations.length > 0;
      const expanded = expansion.get(tab.id) ?? active;
      const branchId = `channel-chat-branch-${tab.id}`;
      return <div key={tab.id} className="workspace-project-item">
        <div className="workspace-tab workspace-project-row" data-active={active}>
          {hasChats ? <button type="button" className="workspace-project-disclosure"
            aria-label={`${expanded ? '收起' : '展开'} ${tab.name} 的会话`}
            aria-expanded={expanded} aria-controls={branchId} onClick={() => setExpanded(tab.id, !expanded)}>
            <ChevronRight size={13} aria-hidden="true" />
          </button> : <span className="workspace-channel-disclosure-spacer" aria-hidden="true" />}
          <button type="button" className="workspace-tab-button"
            aria-current={active && (!hasChats || !expanded) ? 'page' : undefined}
            title={tab.enabled ? tab.name : `${tab.name} · 已停用`}
            onClick={() => {
              if (hasChats) setExpanded(tab.id, true);
              onOpen(tab.id);
            }}>
            {tab.channel_id ? <span className="workspace-channel-dot" data-enabled={tab.enabled} aria-hidden="true" />
              : <Bot size={13} className="workspace-channel-icon" aria-hidden="true" />}
            <span className="truncate">{tab.name}</span>
          </button>
        </div>
        {hasChats && <div id={branchId} className="workspace-session-navigation-host workspace-channel-branch"
          role="group" aria-label={`${tab.name} 的会话`} hidden={!expanded}>
          {expanded && tab.conversations.map(chat => {
            const Icon = chat.kind === 'single' ? MessageCircle : chat.kind === 'notification' ? Bell : MessagesSquare;
            const kind = chat.kind === 'single' ? '私聊' : chat.kind === 'notification' ? '群通知' : '聊天';
            const label = chat.title || chat.address || kind;
            const detail = [...new Set([kind, label, chat.address].filter(Boolean))].join(' · ');
            const updatedAt = chat.updated_at.includes('T') ? chat.updated_at : chat.updated_at.replace(' ', 'T') + 'Z';
            const selected = active && chat.id === activeChat?.id;
            return <button key={chat.id} type="button" className="workspace-tab workspace-tab-button workspace-channel-chat"
              data-active={selected} aria-current={selected ? 'page' : undefined}
              title={detail} onClick={() => onSelect(tab.id, chat.id)}>
              <Icon size={12} className="workspace-channel-icon" aria-hidden="true" />
              <span className="truncate">{label}</span>
              <SessionTabBadges activityAt={timestampMs(updatedAt)} />
            </button>;
          })}
        </div>}
      </div>;
    })}
  </div>;
}
