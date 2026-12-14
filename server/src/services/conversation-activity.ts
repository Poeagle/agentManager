export interface ConversationActivity {
  id: string; label: string; status: 'running' | 'completed' | 'failed';
  started_at: string | null; completed_at: string | null; duration_ms: number | null;
  /** Presentation boundary, never a persisted assistant message. */
  after_message_id?: string | null; turn_id?: string | null;
  /** Public ID of the model response that issued this tool when available. */
  request_message_id?: string;
  tool_name?: string;
  arguments_preview?: string;
  result_preview?: string;
  input_preview?: string;
}

const PREVIEW_LIMIT = 2000;
const SENSITIVE_KEY = /(?:^|[_-])(?:(?:api|access|private|ssh)[_-]?key|(?:access|auth|refresh|session|bot)?[_-]?token|password|passphrase|(?:client[_-]?)?secret|authorization|credentials?|(?:set[_-]?)?cookies?)$/i;

function redactText(value: string): string {
  return value.replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/(Bearer\s+)\S+/gi, '$1[隐藏]')
    .replace(/(api[_-]?key|token|password|secret|authorization|credential|cookie)(["']?\s*[=:]\s*)("[^"\n]*"?|'[^'\n]*'?|[^\s"',;]+)/gi, '$1$2[隐藏]')
    .replace(/(--(?:api-key|token|password|secret|credential)\s+)("[^"\n]*"?|'[^'\n]*'?|\S+)/gi, '$1[隐藏]')
    .replace(/\b(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{12,}/g, '[隐藏]')
    .replace(/https?:\/\/[^\s"']+/g, url => {
      try {
        const parsed = new URL(url);
        parsed.username = '';
        parsed.password = '';
        parsed.search = '';
        parsed.hash = '';
        return parsed.toString();
      } catch { return '[URL]'; }
    });
}

function short(value: unknown, limit = 180): string {
  return typeof value === 'string' ? redactText(value).replace(/\s+/g, ' ').trim().slice(0, limit) : '';
}

/** Bounded display text for the browser stream. Structured values are sanitized before formatting. */
export function activityArgumentsPreview(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const text = redactText(value);
    return text.length <= PREVIEW_LIMIT ? text : text.slice(0, PREVIEW_LIMIT - 1) + '…';
  }
  if (value === undefined) return undefined;
  let text: string | undefined;
  try {
    text = JSON.stringify(value, (key, entry) => {
      if (SENSITIVE_KEY.test(key)) return '[隐藏]';
      return typeof entry === 'string' ? redactText(entry) : entry;
    }, 2);
  } catch {
    return undefined;
  }
  if (text === undefined || text.length <= PREVIEW_LIMIT) return text;
  return text.slice(0, PREVIEW_LIMIT - 2) + '\n…';
}

/** Non-text tool content stays outside the preview. Preserve line breaks for inspection. */
export function activityResultPreview(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (/^\s*[\[{]/.test(value)) {
    try { return activityArgumentsPreview(JSON.parse(value)); }
    catch { /* Some tools emit plain text beginning with a bracket. */ }
  }
  const text = redactText(value).trim();
  return text.length <= PREVIEW_LIMIT ? text : '…' + text.slice(1 - PREVIEW_LIMIT);
}

function textResult(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap(block =>
    ['text', 'inputText', 'outputText'].includes(block?.type) && typeof block.text === 'string' ? [block.text] : []);
  return parts.length || content.length === 0 ? parts.join('\n') : undefined;
}

/** Activity details stay in the authorized UI stream. */
export function conversationActivity(item: any, completed: boolean, previous?: ConversationActivity, observedAt: number | null = Date.now()): ConversationActivity | null {
  if (typeof item?.id !== 'string') return null;
  let label: string;
  let toolName: string | undefined;
  let args: unknown;
  if (item.type === 'commandExecution') {
    toolName = '终端命令';
    args = typeof item.command === 'string' ? {command:item.command, cwd:item.cwd} : undefined;
    label = '运行命令 · ' + (short(item.command) || toolName);
  } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    toolName = short([item.server, item.tool].filter(Boolean).join(' / ')) || previous?.tool_name ||
      (item.type === 'mcpToolCall' ? 'MCP 工具' : '工具');
    args = item.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); }
      catch { args = undefined; }
    }
    label = '调用工具 · ' + toolName;
  } else if (item.type === 'fileChange') {
    toolName = '修改文件';
    label = '修改文件 · ' + (short((item.changes || []).slice(0, 3).map((change: any) => change.path).filter(Boolean).join('、')) || '项目文件');
    args = Array.isArray(item.changes) ? {paths:item.changes.map((change: any) => change?.path)} : undefined;
  } else if (item.type === 'webSearch') {
    toolName = '网页搜索';
    const query = item.query || item.action?.query;
    label = '搜索 · ' + (short(query) || toolName);
    args = query ? {query} : undefined;
  } else if (item.type === 'contextCompaction') label = '压缩会话上下文';
  else return null;
  const started = typeof item.startedAtMs === 'number' && Number.isFinite(item.startedAtMs) ? item.startedAtMs : previous?.started_at ? Date.parse(previous.started_at) : completed ? null : observedAt;
  const ended = completed ? typeof item.completedAtMs === 'number' && Number.isFinite(item.completedAtMs) ? item.completedAtMs : observedAt : null;
  const output = item.aggregatedOutput ?? textResult(item.result?.content) ?? textResult(item.contentItems) ?? item.error?.message;
  const structured = item.result?.structuredContent;
  const preview = (output || structured === undefined ? activityResultPreview(output) : activityArgumentsPreview(structured))
    ?? previous?.result_preview;
  const input = (item.type === 'commandExecution' ? activityResultPreview(item.command) : undefined) ?? previous?.input_preview;
  const argumentsPreview = activityArgumentsPreview(args) ?? previous?.arguments_preview;
  const failed = ['failed','declined'].includes(item.status) || item.success === false || item.result?.isError === true;
  return {id: item.id, label, status: completed ? failed ? 'failed' : 'completed' : 'running',
    ...(toolName ? {tool_name:toolName} : {}),
    ...(preview !== undefined ? {result_preview:preview} : {}),
    ...(input !== undefined ? {input_preview:input} : {}),
    ...(argumentsPreview !== undefined ? {arguments_preview:argumentsPreview} : {}),
    started_at: started === null ? null : new Date(started).toISOString(), completed_at: ended === null ? null : new Date(ended).toISOString(),
    duration_ms: typeof item.durationMs === 'number' && item.durationMs >= 0 ? item.durationMs : started !== null && ended !== null ? Math.max(0, ended - started) : null};
}
