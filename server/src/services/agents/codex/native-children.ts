import {activityResultPreview} from '../../conversation-activity.js';
import {requireNative, type AgentNativeChild, type AgentNativeChildrenPort} from '../types.js';

type Request = (method: string, params: unknown) => Promise<any>;
const listeners = new Map<string, Set<() => void>>();
const keyFor = (socket: string, threadId: string) => JSON.stringify([socket, threadId]);

export function signalCodexNativeChildren(socket: string, threadId: string) {
  for (const changed of listeners.get(keyFor(socket, threadId)) ?? []) changed();
}

const statusByTurn = {inProgress: 'unknown', completed: 'completed', failed: 'failed', interrupted: 'interrupted'} as const;
const childLabel = (value: unknown) => activityResultPreview(value)?.replace(/\s+/g, ' ').slice(0, 160) || null;

export async function codexNativeChildTree(request: Request, root: string, allPages = false): Promise<AgentNativeChild[]> {
  const threads = [];
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= 10) throw Error('子线程列表超过安全上限，已保留历史');
    const response = await request('thread/list', {
      ancestorThreadId: root, limit: 100, sortDirection: 'asc', useStateDbOnly: true, ...(cursor ? {cursor} : {}),
    });
    if (!Array.isArray(response?.data) || response.data.length > 100) throw Error('Codex 未返回完整子线程列表');
    threads.push(...response.data);
    if (!allPages || !response.nextCursor) break;
    if (typeof response.nextCursor !== 'string' || response.nextCursor === cursor) throw Error('子线程分页异常，已保留历史');
    cursor = response.nextCursor;
  }
  const candidates = new Map<string, AgentNativeChild>();
  for (const thread of threads) {
    const spawn = thread?.source?.subagent?.thread_spawn;
    const parent = thread?.parentThreadId ?? spawn?.parent_thread_id;
    if (typeof thread?.id !== 'string' || !thread.id || thread.id.length > 200 || thread.id === root ||
        typeof parent !== 'string' || !parent || (spawn?.parent_thread_id && spawn.parent_thread_id !== parent)) continue;
    const status = thread.status?.type === 'active' ? 'running'
      : thread.status?.type === 'systemError' ? 'failed' : thread.status?.type === 'idle' ? 'idle' : 'unknown';
    candidates.set(thread.id, {
      id: thread.id, parent_id: parent, status,
      name: childLabel(thread.agentNickname ?? spawn?.agent_nickname) ?? childLabel(thread.agentRole ?? spawn?.agent_role) ?? '子 Agent',
      role: childLabel(thread.agentRole ?? spawn?.agent_role),
      model: childLabel(thread.model),
      updated_at: Number.isFinite(thread.updatedAt) && Math.abs(thread.updatedAt) < 8.64e12
        ? new Date(thread.updatedAt * 1000).toISOString() : null,
    });
  }
  // Older servers can ignore query fields. Verify every ancestry edge before
  // returning a row or using its ID to read any turn.
  return [...candidates.values()].filter(child => {
    const seen = new Set([child.id]);
    let parent = child.parent_id;
    while (parent && parent !== root && !seen.has(parent)) {
      seen.add(parent);
      parent = candidates.get(parent)?.parent_id ?? null;
    }
    return parent === root;
  }).map(child => ({...child, parent_id: child.parent_id === root ? null : child.parent_id}));
}

export async function listCodexNativeChildren(request: Request, root: string): Promise<AgentNativeChild[]> {
  const children = await codexNativeChildTree(request, root);
  const unresolved = children.filter(child => child.status === 'idle' || child.status === 'unknown');
  for (let index = 0; index < unresolved.length; index += 8) {
    await Promise.all(unresolved.slice(index, index + 8).map(async child => {
      const turn = await request('thread/turns/list', {threadId: child.id, limit: 1, itemsView: 'notLoaded'}).catch(() => null);
      const status = turn?.data?.[0]?.status;
      if (typeof status === 'string' && Object.hasOwn(statusByTurn, status)) child.status = statusByTurn[status as keyof typeof statusByTurn];
    }));
  }
  return children;
}

export async function readCodexNativeChildReplies(request: Request, root: string, childId: string): Promise<string[] | null> {
  // The same rooted lookup used by the sidebar authorizes this child.
  const children = await codexNativeChildTree(request, root);
  if (!children.some(child => child.id === childId)) return null;
  let items: unknown[];
  try {
    const result = await request('thread/items/list', {threadId: childId, limit: 50, sortDirection: 'desc'});
    if (!Array.isArray(result?.data)) throw Error('Codex 未返回子线程记录');
    items = result.data.map((entry: {item?: unknown}) => entry.item);
  } catch {
    const result = await request('thread/turns/list', {threadId: childId, limit: 3, itemsView: 'summary'});
    if (!Array.isArray(result?.data)) throw Error('Codex 未返回子线程记录');
    items = result.data.flatMap((turn: {items?: unknown[]}) => (turn.items ?? []).slice(-50).reverse());
  }
  return items.flatMap(item => {
    const message = item as {type?: string; text?: unknown} | null | undefined;
    const text = message?.type === 'agentMessage' ? activityResultPreview(message.text) : undefined;
    return text ? [text] : [];
  }).slice(0, 12).reverse();
}

async function readInParentEngine<T>(root: string, read: (request: Request) => Promise<T>): Promise<T> {
  const {inCodexThread} = await import('./engine-context.js');
  const {withCodexConnection} = await import('./stream.js');
  return inCodexThread(root, () => withCodexConnection(read));
}

export const codexNativeChildren: AgentNativeChildrenPort = {
  list: context => {
    const root = requireNative(context);
    return readInParentEngine(root, request => listCodexNativeChildren(request, root));
  },
  recentReplies: (context, childId) => {
    const root = requireNative(context);
    return readInParentEngine(root, request => readCodexNativeChildReplies(request, root, childId));
  },
  subscribe: (context, changed) => {
    const threadId = requireNative(context);
    let stop = () => {};
    let closed = false;
    void import('./engine-context.js').then(module => module.engineForThread(threadId)).then(engine => {
      if (closed) return;
      const key = keyFor(engine.socket, threadId);
      const callbacks = listeners.get(key) ?? new Set();
      callbacks.add(changed);
      listeners.set(key, callbacks);
      stop = () => {
        callbacks.delete(changed);
        if (!callbacks.size) listeners.delete(key);
      };
    }).catch(() => {});
    return () => { closed = true; stop(); };
  },
};
