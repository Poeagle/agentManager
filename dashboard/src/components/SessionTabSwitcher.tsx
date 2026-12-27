import {PhoneAgentDot,PhoneProjectCounts} from '../lib/session-signal';
import type {Session} from '../lib/api';
import { useTouchPhone } from '../lib/phone-workspace';
import { useRef, useState } from 'react';
import { Dialog } from './Dialog';
import { SessionScheduleButton, SessionTabBadges, type SessionScheduleAction } from '../lib/session-activity';

export function SessionTabSwitcher({
  projects,
  tabs,
  activeId,
  scheduleError,
  onSelect,
  onClose,
}: {
  projects?: () => void;
  tabs: { id: string; label: string; schedule?: SessionScheduleAction; account?: string; session?:Session; sessions?:Session[] }[];
  activeId?: string | null;
  scheduleError?: string | null;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const phone = useTouchPhone();
  const list = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState('');
  const search = query.trim().toLocaleLowerCase();
  const matches = tabs.filter((tab) => tab.label.toLocaleLowerCase().includes(search));

  return (
    <Dialog
      className="agent-picker-sheet"
      title={projects ? '切换项目' : '切换 agent'}
      actions={
        projects && (
          <button type="button" className="px-3 text-sm text-[var(--accent-ink)]" onClick={projects}>
            项目列表
          </button>
        )
      }
      onClose={onClose}
      initialFocus={window.matchMedia?.('(pointer: coarse)').matches ? list : undefined}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const first = matches[0];
          if (first) onSelect(first.id);
        }}
      >
        <input
          type="search"
          aria-label={projects ? '搜索项目' : '搜索 agent'}
          placeholder={projects ? '搜索项目' : '搜索 agent 名称'}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="mb-2 w-full max-md:text-base rounded-md border border-[var(--border)] bg-[var(--bg-secondary)] px-3 py-2 text-sm focus-visible:outline-[var(--accent)]"
        />
      </form>
      {!phone && scheduleError && (
        <p role="alert" className="px-2 py-1 text-xs text-[var(--error)]">
          {scheduleError}
        </p>
      )}
      {matches.length ? (
        <ul
          ref={list}
          tabIndex={-1}
          className="outline-none"
          aria-label={projects ? '可用项目' : '已打开的 agent'}
        >
          {matches.map((tab) => (
            <li key={tab.id} className="flex items-center gap-1">
              <button
                type="button"
                aria-current={tab.id === activeId ? true : undefined}
                aria-description={tab.account ? `账号：${tab.account}` : undefined}
                onClick={() => onSelect(tab.id)}
                className="flex min-w-0 flex-1 items-center max-md:min-h-11 gap-2 rounded-md px-3 py-2 text-left text-sm hover:bg-[var(--bg-tertiary)] aria-[current=true]:font-semibold aria-[current=true]:bg-[var(--selection)]"
                aria-label={phone?tab.label:undefined}
                title={tab.label}
              >
                {phone && tab.session && <PhoneAgentDot session={tab.session}/>}
                <span className="truncate">{tab.label}</span>
                {phone && tab.sessions && <PhoneProjectCounts sessions={tab.sessions}/>}
                {!phone && <SessionTabBadges account={tab.account} />}
              </button>
              {!phone && tab.schedule && <SessionScheduleButton {...tab.schedule} />}
            </li>
          ))}
        </ul>
      ) : (
        <p role="status" className="px-3 py-2 text-sm text-[var(--text-secondary)]">
          {projects ? '没有匹配的项目' : tabs.length ? '没有匹配的 agent' : '当前项目没有已打开的 agent'}
        </p>
      )}
    </Dialog>
  );
}
