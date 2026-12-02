import { useState } from 'react';
import { Bot, ChevronRight, Folder, Plus } from 'lucide-react';
import type { ChannelTab } from '../lib/platform-ai';
import { channelAddLabel, channelDirectoryFor, type ChannelDirectory } from '../lib/channel-directories';

export function ChannelNavigation({ directories, tabs, activeTab, canAdd, onAdd, onOpen }: {
  directories: readonly ChannelDirectory[];
  tabs: ChannelTab[];
  activeTab?: ChannelTab;
  canAdd: (directory: ChannelDirectory) => boolean;
  onAdd: (directory: ChannelDirectory) => void;
  onOpen: (tabId: string) => void;
}) {
  const [expansion, setExpansion] = useState<Map<string, boolean>>(() => new Map());
  const setExpanded = (id: string, expanded: boolean) =>
    setExpansion(current => new Map(current).set(id, expanded));

  return <div className="workspace-project-tabs workspace-channel-tabs">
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
          {channels.map(tab => {
            const active = tab.id === activeTab?.id;
            return <div key={tab.id} className="workspace-tab workspace-project-row" data-active={active}>
              <button type="button" className="workspace-tab-button"
                aria-current={active ? 'page' : undefined}
                title={tab.enabled ? tab.name : `${tab.name} · 已停用`} onClick={() => onOpen(tab.id)}>
                {tab.channel_id ? <span className="workspace-channel-dot" data-enabled={tab.enabled} aria-hidden="true" />
                  : <Bot size={13} className="workspace-channel-icon" aria-hidden="true" />}
                <span className="truncate">{tab.name}</span>
              </button>
            </div>;
          })}
        </div>
      </div>;
    })}
  </div>;
}
