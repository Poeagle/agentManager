import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { activityResultPreview } from '../../conversation-activity.js';
import { NATIVE_SESSION_ID_RE } from '../native-identifiers.js';
import { requireNative, type AgentContext, type AgentNativeChildrenPort } from '../types.js';
import { resolveClaudeDir } from './archive.js';
import { childEvents } from './notifications.js';

const maxMessages = 4096;
const maxBytes = 16 * 1024 * 1024;

async function children(context: AgentContext) {
  const root = requireNative(context);
  const dir = context.projectPath;
  if (!dir || !NATIVE_SESSION_ID_RE.test(root)) throw Error('Claude 子会话缺少有效的父会话或项目目录');
  const { listSubagents } = await import('@anthropic-ai/claude-agent-sdk');
  const ids = await listSubagents(root, {dir});
  return {root, dir, ids:ids.filter(id => id !== root && /^[\w.-]{1,200}$/.test(id)).slice(0, 100)};
}

export const claudeNativeChildren: AgentNativeChildrenPort = {
  subscribe: childEvents.subscribe,
  async list(context) {
    const {root, ids} = await children(context);
    const runtime = (await import('./sdk-runtime.js')).claudeRuntime(root);
    return ids.map(id => runtime?.child(id) ?? {
      id, parent_id:null, name:'子 Agent', role:null, model:null, status:'unknown', updated_at:null,
    });
  },
  async recentReplies(context, childId) {
    const {root, dir, ids} = await children(context);
    if (!ids.includes(childId)) return null;
    const directory = resolveClaudeDir(dir);
    if (directory) {
      const file = await lstat(join(directory,root,'subagents',`agent-${childId}.jsonl`));
      if (!file.isFile() || file.size > maxBytes) throw Error('Claude 子会话文件超出预览上限或不可用');
    }
    const { getSubagentMessages } = await import('@anthropic-ai/claude-agent-sdk');
    // SDK offsets start at the oldest message. A truncated page cannot represent recent replies.
    const messages = await getSubagentMessages(root, childId, {dir,limit:maxMessages + 1});
    if (messages.length > maxMessages) throw Error('Claude 子会话记录超出预览上限');
    const replies: string[] = [];
    for (let index = messages.length - 1; index >= 0 && replies.length < 12; index--) {
      const record = messages[index];
      if (record.type !== 'assistant') continue;
      const content = (record.message as {content?:unknown} | null)?.content;
      const text = Array.isArray(content) ? content.flatMap(block =>
        block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n') : content;
      const reply = typeof text === 'string' && activityResultPreview(text);
      if (reply) replies.push(reply);
    }
    return replies.reverse();
  },
};
