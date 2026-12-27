import { api, type ConversationMessage } from './api';
import { asHistory } from './use-conversation-archive';

export type ReadingScope = {
  id: string;
  owner: boolean;
  user?:string;
  project: string | null;
  native?: string | null;
  generation?: string | null;
  before?: string;
  archiveBefore?: string | null;
  archiveReady?: boolean;
  root?: string;
  artifacts?: string;
};

export async function* filePages(s: ReadingScope, signal: AbortSignal) {
  if (!s.owner) return;
  const queue = [''];
  for (const directory of queue) {
    let offset: number | undefined = 0;
    do {
      if (signal.aborted) return;
      const page = await api.agent.artifacts(s.id, directory, offset, signal);
      if (signal.aborted) return;
      queue.push(...page.directories);
      yield page.files;
      offset = page.next_offset;
    } while (offset != null);
  }
}

export async function* messagePages(s: ReadingScope, signal: AbortSignal, latest = false) {
  let cursor = s.before,
    native = s.native,
    generation = s.generation;
  while ((latest || cursor) && !signal.aborted) {
    const page = await api.agent.conversation(
      s.id,
      { ...(cursor ? { before: cursor } : {}), include_runtime: 'false' },
      signal,
    );
    if (signal.aborted) return;
    if (latest) {
      native = page.native_id;
      generation = page.generation;
      latest = false;
    }
    if (page.reset || page.generation !== generation || native !== page.native_id)
      throw Error('对话已切换，请重新打开');
    const next = page.messages[0]?.id;
    if (page.has_more && (!next || next === cursor)) throw Error('早期对话读取中断');
    yield { messages: page.messages, native, artifacts: page.artifact_directory };
    cursor = page.has_more ? next : undefined;
  }
  if (s.owner && native && (!s.archiveReady || s.archiveBefore)) {
    let before = s.archiveBefore ?? undefined;
    do {
      if (signal.aborted) return;
      const page = await api.agent.previousConversations(s.id, native, before, signal);
      if (signal.aborted) return;
      if (page.state !== 'ready') throw Error(page.state === 'pending' ? '历史归档中' : '部分归档暂不可用');
      yield {
        messages: page.rows.map(asHistory).filter((m): m is ConversationMessage => 'role' in m),
        native,
        artifacts: s.artifacts,
      };
      if (!page.before || page.before === before) break;
      before = page.before;
    } while (!signal.aborted);
  }
}
