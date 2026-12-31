import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api, type ConversationArchivePage, type ConversationMessage } from './api';

type ArchiveRow = ConversationArchivePage['rows'][number];
type HistoryItem = ConversationMessage | Exclude<ArchiveRow, {text:string}>;

// Project archives retain the handoff envelope, not a verified sender label.
// Recognize it for display only; never infer a sender from the embedded IDs.
const handoffHeader = /^\[Agent Manager handoff · source_tab_id=[\w-]+ · message_id=[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}(?: · reply_to=[\w-]+)?(?: · (?:child_tab|closeout)=[^\r\n]+)?\]\r?\n/;

export function asHistory(row: ArchiveRow): HistoryItem {
  const id = 'archive-' + row.id;
  if (!('text' in row)) return {...row,id};
  const header = row.kind === 'user' && handoffHeader.exec(row.text);
  if (header && row.text.length > header[0].length) {
    return {id, role:'user', text:row.text.slice(header[0].length), timestamp:row.timestamp, client_id:row.client_id,
      input_source:{kind:'agent_handoff', label:'交接消息'}};
  }
  return {id, text:row.text, timestamp:row.timestamp, client_id:row.client_id, statistics:row.statistics,
    role:row.kind === 'user' ? 'user' : 'assistant',
    phase:row.kind === 'progress' ? 'commentary' : row.kind === 'final' ? 'final' : undefined};
}

// A channel receipt can outlive the native turn. Keep its images, quotes and
// delivery state, and match by submission identity, never by repeated text.
export function joinChannelHistory(rows: ArchiveRow[], receipts?: ConversationMessage[], more = false, live?: ConversationMessage[]) {
  const items = rows.map(asHistory);
  if (!receipts?.length || !items.length) return {items, current:receipts};
  const cutoff = Date.parse(items.at(-1)?.timestamp ?? '');
  const oldest = Date.parse(items.find(item => item.timestamp)?.timestamp ?? '');
  const inputs = new Map(items.flatMap((item,index) =>
    'role' in item && item.role === 'user' && item.client_id ? [[item.client_id,index] as const] : []));
  const liveInputs = new Set(live?.flatMap(message => message.role === 'user'
    ? [message.client_id,message.native_client_id] : []));
  const matched = new Set<number>();
  const current: ConversationMessage[] = [];
  const extras: ConversationMessage[] = [];
  for (const receipt of receipts) {
    // A send guard may have replaced the native session after the channel received this input.
    if (receipt.client_id && liveInputs.has(receipt.client_id)) {
      current.push(receipt);
      continue;
    }
    const index = receipt.client_id ? inputs.get(receipt.client_id) : undefined;
    if (index !== undefined) {
      if (!matched.has(index)) extras.push(receipt);
      matched.add(index);
      continue;
    }
    const time = Date.parse(receipt.timestamp ?? '');
    if (time < cutoff) {
      if (!more || !(time < oldest)) extras.push(receipt);
    } else current.push(receipt);
  }
  // Merge by channel receive time while preserving tie order and untimed boundaries.
  const merged: HistoryItem[] = [];
  extras.sort((a,b) => Date.parse(a.timestamp!) - Date.parse(b.timestamp!));
  let next = 0;
  items.forEach((item,index) => {
    if (matched.has(index)) return;
    while (next < extras.length && (index === items.length - 1 ||
        Date.parse(extras[next].timestamp!) <= Date.parse(item.timestamp ?? ''))) merged.push(extras[next++]);
    merged.push(item);
  });
  return {items:merged,current};
}

export function useConversationArchive(userId:string, sessionId:string, nativeId:string|null|undefined,
  enabled:boolean, active:boolean, receipts?:ConversationMessage[], live?:ConversationMessage[], deferInitial=false) {
  const client=useQueryClient();
  const maxRefreshes=10;
  const queryKey=['conversation-archive',userId,sessionId,nativeId];
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam:undefined as string|undefined,
    queryFn:({pageParam,signal}) => api.agent.previousConversations(sessionId,nativeId!,pageParam,signal),
    getNextPageParam:page => page.before ?? undefined,
    // A phone can fetch the first older page explicitly with fetchNextPage.
    // Once loaded, keep the normal pending-archive refresh behavior.
    enabled:query => enabled && active && !!nativeId && (!deferInitial || !!query.state.data),
    gcTime:0, staleTime:Infinity, retry:false,
    refetchInterval:query => query.state.data?.pages[0]?.state === 'pending' && query.state.dataUpdateCount < maxRefreshes
      ? Math.min(5000,500 * query.state.dataUpdateCount) : false,
  });
  const pages = enabled && nativeId ? query.data?.pages : undefined;
  const history = useMemo(() => joinChannelHistory(pages?.slice().reverse().flatMap(page => page.rows) ?? [],
    receipts, query.hasNextPage,live), [pages,receipts,query.hasNextPage,live]);
  const messages = useMemo(() => history.items.filter((row):row is ConversationMessage => 'role' in row),[history]);
  const awaitingArchive=pages?.[0]?.state==='pending'&&(client.getQueryState(queryKey)?.dataUpdateCount??0)<maxRefreshes;
  return {...history,messages,query,awaitingArchive,state:pages?.[0]?.state};
}
