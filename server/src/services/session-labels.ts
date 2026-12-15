import {nativeSessionTitleLookup} from './native-session-titles.js';
import { getDb } from '../db/index.js';
import { LEGACY_FRESH_SESSION_TASK } from './session-tabs.js';

interface LabelledSession {
  id: string; project_id?: string | null; created_by_user_id?: string | null;
  mode?: string | null; task?: string | null;
}
type Tab = {id?: unknown; customLabel?: unknown; label?: unknown};
interface TabState {
  terminalInstances?: Tab[];
  terminalLabels?: Record<string, unknown>;
  hiddenSessionIds?: unknown[];
}
const text = (value: unknown) => typeof value === 'string' ? value.trim().slice(0,160) : '';
function automaticTitle(value: unknown) {
  const title = text(value);
  return title === LEGACY_FRESH_SESSION_TASK ? '' : title;
}

/** Call only after session access has been checked. Cache UI rows per response. */
export function sessionPresenter(viewerId: string) {
  const states = new Map<string, {tabs: Map<string, Tab>; hidden: Set<unknown>; labels?: TabState['terminalLabels']}>();
  const projects = new Map<string, string>();
  const nativeSessionTitle = nativeSessionTitleLookup();
  const readState = (userId: string, projectId: string) => {
    const key = JSON.stringify([userId, projectId]);
    if (!states.has(key)) {
      const row = getDb().prepare('SELECT value FROM user_ui_state WHERE user_id=? AND key=?').get(userId, `project:${projectId}`) as {value: string} | undefined;
      let state: TabState = {};
      try { state = JSON.parse(row?.value || '{}') ?? {}; } catch { /* Ignore unreadable UI state. */ }
      const tabs = new Map<string, Tab>();
      if (Array.isArray(state.terminalInstances)) {
        for (const tab of state.terminalInstances) {
          if (typeof tab?.id === 'string' && !tabs.has(tab.id)) tabs.set(tab.id, tab);
        }
      }
      const hidden = new Set(Array.isArray(state.hiddenSessionIds) ? state.hiddenSessionIds : []);
      states.set(key, {tabs, hidden, labels: state.terminalLabels});
    }
    return states.get(key)!;
  };
  return (session: LabelledSession) => {
    let name = '', isOpen = false;
    const nativeTitle = automaticTitle(nativeSessionTitle(session.id));
    if (session.project_id) {
      for (const userId of [...new Set([viewerId, session.created_by_user_id].filter(Boolean) as string[])]) {
        const state = readState(userId, session.project_id);
        const tab = state.tabs.get(session.id);
        name = text(tab?.customLabel) || text(state.labels?.[session.id]) || nativeTitle || automaticTitle(tab?.label);
        isOpen = !!tab && !state.hidden.has(session.id);
        if (name) break;
      }
      if (!projects.has(session.project_id)) {
        const project = getDb().prepare('SELECT name FROM projects WHERE id=?').get(session.project_id) as {name: string} | undefined;
        projects.set(session.project_id, project?.name || '');
      }
    }
    if (!name&&nativeTitle) name=nativeTitle;
    const taskTitle = automaticTitle(session.task?.split('\n')[0]).slice(0,100);
    if (!name) name = taskTitle && taskTitle !== 'Terminal' ? taskTitle : session.mode === 'terminal' ? '终端' : '工作会话';
    return {native_title:nativeTitle || null,display_name: name, tab_name: name, project_name: session.project_id ? projects.get(session.project_id) || '' : '', is_open_tab: isOpen};
  };
}
