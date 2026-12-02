import { useState } from 'react';
import { Bot, ChevronRight, Folder, Plus } from 'lucide-react';
import type { ChannelTab } from '../lib/platform-ai';
import { channelAddLabel, channelDirectoryFor, type ChannelDirectory } from '../lib/channel-directories';
import { ChannelInlineName } from './ChannelInlineName';

export function ChannelNavigation({ directories, tabs, activeTab, canAdd, onAdd, onOpen, onRename }: {
  directories: readonly ChannelDirectory[];
  tabs: ChannelTab[];
  activeTab?: ChannelTab;
  canAdd: (directory: ChannelDirectory) => boolean;
  onAdd: (directory: ChannelDirectory) => void;
  onOpen: (tabId: string) => void;
  onRename?: (tabId: string, name: string) => Promise<void>;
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
              <ChannelInlineName name={tab.name} editLabel="编辑渠道名称" className="workspace-tab-button" current={active}
                detail={tab.enabled ? undefined : '已停用'} onOpen={() => onOpen(tab.id)}
                onRename={onRename ? name => onRename(tab.id, name) : undefined}
                icon={tab.channel_id ? <span className="workspace-channel-dot" data-enabled={tab.enabled} aria-hidden="true" />
                  : <Bot size={13} className="workspace-channel-icon" aria-hidden="true" />} />
            </div>;
          })}
        </div>
      </div>;
    })}
  </div>;
}
