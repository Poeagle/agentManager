const handoffPrefix = 'Another language model started to solve this problem and produced a summary of its thinking process. You also have access to the state of the tools that were used by that language model. Use this to build on the work that has already been done and avoid duplicating work. Here is the summary produced by the other language model, use the information in this summary to assist with your own analysis:';

export function codexCompactionSummaryBody(payload: {message?: unknown; compaction_response_id?: unknown} | undefined) {
  if (typeof payload?.compaction_response_id !== 'string' || typeof payload.message !== 'string') return undefined;
  const message = payload.message.replace(/\r\n/g, '\n');
  if (!message.startsWith(handoffPrefix + '\n')) return undefined;
  return message.slice(handoffPrefix.length).trim() || undefined;
}

// Rehydrated items are context, not a new user request or a running tool.
export const inheritedTurn='octoally-compacted-context';
export function inheritedContext(record:any) {
  return record?.type==='response_item'&&record.payload?.internal_chat_message_metadata_passthrough?.turn_id===inheritedTurn;
}
