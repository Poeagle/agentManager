import type { StartupKind } from '../../../shared/conversation-context.js';
import type { AgentMessage } from '../types.js';

interface LaunchRecord {
  type?: string;
  subtype?: string;
  sessionId?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  timestamp?: string;
  attachment?: {
    type?: string;
    isInitial?: boolean;
    files?: Array<{type?: string}>;
    context?: {gitStatus?: string};
    systemPrompt?: string[];
  };
  rendered?: Array<{content?: string}>;
}

function launchSection(attachment: NonNullable<LaunchRecord['attachment']>): StartupKind | undefined {
  switch (attachment.type) {
    case 'environment': case 'model': case 'date': return attachment.type;
    case 'agent_listing_delta': return attachment.isInitial === true ? 'agents' : undefined;
    case 'skill_listing': return attachment.isInitial === true ? 'skills' : undefined;
    case 'instructions': {
      const files = attachment.files;
      if (Array.isArray(files) && files.length && files.every(file => file?.type === 'Project')) return 'project_rules';
      break;
    }
    case 'session_context': {
      const context = attachment.context;
      if (typeof context?.gitStatus === 'string' && Object.keys(context).length === 1) return 'workspace';
      break;
    }
    case 'prompt_snapshot': return 'system';
  }
}

function launchText(row: LaunchRecord, kind: StartupKind) {
  if (kind === 'system') {
    const sections = row.attachment?.systemPrompt;
    if (!Array.isArray(sections) || !sections.every(section => typeof section === 'string')) return;
    // The SDK appends platform instructions in a separate block. The managed
    // snapshot already provides the public prefix, including its original tags.
    return sections.filter(section => !/<(?:agents|octoally)_/.test(section)).join('\n\n');
  }
  const rendered = row.rendered;
  if (!Array.isArray(rendered) || !rendered.every(part => typeof part?.content === 'string')) return;
  return rendered.map(part => part.content).join('\n\n');
}

/** Claude writes its initial attachments after the first user input, before
 * the first API request. They never enter the dialogue or its paging index. */
export function claudeStartupContext(head: Buffer, nativeId?: string | null): AgentMessage[] {
  const sections = new Map<StartupKind, AgentMessage>();
  let sawInput = false;
  let offset = 0;
  while (offset < head.length) {
    const end = head.indexOf(10, offset);
    const sequence = offset;
    offset = end < 0 ? head.length : end + 1;
    let row: LaunchRecord;
    try {
      row = JSON.parse(head.toString('utf8', sequence, offset));
    } catch {
      continue;
    }
    if (typeof row?.type !== 'string' || row.isSidechain || (nativeId && row.sessionId && row.sessionId !== nativeId)) continue;
    if (row.type === 'assistant' || row.type.startsWith('api-request') || row.subtype === 'compact_boundary') break;
    if (row.isMeta) continue;
    if (row.type === 'user') {
      if (sawInput) break;
      sawInput = true;
    }
    if (row.type !== 'attachment' || !row.attachment) continue;
    const kind = launchSection(row.attachment);
    if (!kind || sections.has(kind)) continue;
    const text = launchText(row, kind);
    if (!text?.trim()) continue;
    sections.set(kind, {
      id: `startup:${sequence}`, role: 'user', startup_kind: kind, text, sequence,
      timestamp: typeof row.timestamp === 'string' ? row.timestamp : null,
    });
  }
  return [...sections.values()];
}
