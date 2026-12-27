import type {Session} from './api';

export function isPhoneAgent(session:Session,hidden:ReadonlySet<string>) {
  return !hidden.has(session.id) && !session.tab_closed && !session.parent_session_id &&
    session.record_deletion!=='pending' && isLiveSessionStatus(session.status);
}

export function isLiveSessionStatus(status: string) {
  return status === 'running'
    || status === 'detached'
    || status === 'pending'
    || status === 'launching';
}

export interface TerminalInstance {
  id: string;
  label: string;
  /** User-set tab name. Falls back to the auto-generated label when empty. */
  customLabel?: string;
}

export function nextDefaultTabName(prefix: string, tabs: TerminalInstance[]): string {
  const used = new Set(tabs.map(tab => (tab.customLabel?.trim() || tab.label).toLocaleLowerCase()));
  let number = 1;
  while (used.has(`${prefix} ${number}`.toLocaleLowerCase())) number++;
  return `${prefix} ${number}`;
}

/** Automatic session tabs use their task when it identifies a new conversation,
 * then fall back to a unique ordinal. Generic launcher tasks are not names. */
export function automaticSessionTabName(task:string|undefined,tabs:TerminalInstance[],id:string):string|null{
  const title=task?.trim().replace(/\s+/g,' ').slice(0,100);
  if(!title||['Terminal','新会话','工作会话'].includes(title))return null;
  return uniqueTabName(title,tabs,id);
}

export function uniqueTabName(name: string, tabs: TerminalInstance[], id: string): string {
  const used = new Set(tabs.filter(tab => tab.id !== id).map(tab => (tab.customLabel?.trim() || tab.label).toLocaleLowerCase()));
  if (!used.has(name.toLocaleLowerCase())) return name;
  let suffix = 2;
  while (used.has(`${name} (${suffix})`.toLocaleLowerCase())) suffix++;
  return `${name} (${suffix})`;
}

/**
 * Reconcile the fast localStorage snapshot with the cross-device server state.
 *
 * The server list is authoritative for durable open tabs. Local-only tabs are
 * retained only when their session is currently alive or was just created and
 * has not reached the server query yet. This prevents a stale browser cache
 * from resurrecting ended tabs after an application restart.
 */
export function reconcileHydratedTerminalInstances(
  localInstances: TerminalInstance[],
  serverInstances: TerminalInstance[],
  hiddenSessionIds: ReadonlySet<string>,
  retainLocalSessionIds: ReadonlySet<string>,
): TerminalInstance[] {
  const localById = new Map(
    localInstances
      .filter((terminal) => !hiddenSessionIds.has(terminal.id))
      .map((terminal) => [terminal.id, terminal]),
  );
  const reconciled: TerminalInstance[] = [];
  const includedIds = new Set<string>();

  for (const saved of serverInstances) {
    if (hiddenSessionIds.has(saved.id) || includedIds.has(saved.id)) continue;
    const local = localById.get(saved.id);
    reconciled.push(
      local
        ? { ...saved, ...local, customLabel: local.customLabel || saved.customLabel }
        : saved,
    );
    includedIds.add(saved.id);
  }

  for (const local of localInstances) {
    if (
      includedIds.has(local.id)
      || hiddenSessionIds.has(local.id)
      || !retainLocalSessionIds.has(local.id)
    ) continue;
    reconciled.push(local);
    includedIds.add(local.id);
  }

  return reconciled;
}

/** Native metadata updates automatic labels; explicit user names remain authoritative. */
export function applyNativeTabTitles(tabs:TerminalInstance[],titles:Record<string,string|null|undefined>):TerminalInstance[]{
 const result:TerminalInstance[]=[];
 for(const tab of tabs){const title=titles[tab.id]?.trim();const label=!tab.customLabel?.trim()&&title?uniqueTabName(title,[...tabs,...result],tab.id):tab.label;result.push(label===tab.label?tab:{...tab,label});}
 return result;
}

/** Migrate the former automatic "Session N" / "Terminal N" labels to the
 * session task once it is available. Custom names and native titles win. */
export function applySessionTabTasks(
  tabs:TerminalInstance[],
  tasks:Record<string,string|undefined>,
  titles:Record<string,string|null|undefined>={},
):TerminalInstance[]{
  const result:TerminalInstance[]=[];
  for(const tab of tabs){
    const automatic=/^(?:Session|Terminal) \d+$/i.test(tab.label);
    const title=titles[tab.id]?.trim();
    const taskName=automatic&&!tab.customLabel?.trim()&&!title?automaticSessionTabName(tasks[tab.id],tabs,tab.id):null;
    const label=taskName??(automatic&&title?uniqueTabName(title,[...tabs,...result],tab.id):tab.label);
    result.push(label===tab.label?tab:{...tab,label});
  }
  return result;
}
