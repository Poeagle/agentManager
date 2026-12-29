import {
  ActivityCommands,
  activityArgumentsPreview,
  activityLabelPreview,
  activityResultPreview,
  type ConversationActivity,
} from '../../conversation-activity.js';

function textResult(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap(block =>
    ['text', 'inputText', 'outputText'].includes(block?.type) && typeof block.text === 'string' ? [block.text] : []);
  return parts.length || content.length === 0 ? parts.join('\n') : undefined;
}

function commandToolName(source: unknown): string | undefined {
  if (source === 'unifiedExecStartup') return 'exec_command';
  if (source === 'unifiedExecInteraction') return 'write_stdin';
  // The generic agent source covers several shell tools and carries no tool name.
  return undefined;
}

/** Activity details stay in the authorized UI stream. */
export function codexConversationActivity(item: any, completed: boolean, previous?: ConversationActivity, observedAt: number | null = Date.now(), commands = new ActivityCommands()): ConversationActivity | null {
  if (typeof item?.id !== 'string') return null;
  let label: string;
  let toolName = previous?.tool_name;
  let args: unknown;
  if (item.type === 'commandExecution') {
    toolName = commandToolName(item.source) ?? toolName;
    args = typeof item.command === 'string' ? {command:item.command, cwd:item.cwd} : undefined;
    label = '运行命令 · ' + (activityLabelPreview(item.command) || '终端命令');
  } else if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
    toolName = activityLabelPreview(item.tool) || toolName;
    const qualifiedName = [activityLabelPreview(item.server), toolName].filter(Boolean).join(' / ');
    args = item.arguments;
    if (typeof args === 'string') {
      try { args = JSON.parse(args); }
      catch { args = undefined; }
    }
    label = '调用工具 · ' + (qualifiedName || (item.type === 'mcpToolCall' ? 'MCP 工具' : '工具'));
  } else if (item.type === 'imageView') {
    toolName = 'view_image';
    const path = typeof item.path === 'string' && !/^data:/i.test(item.path) ? item.path : '';
    const filename = activityLabelPreview(path.split(/[\\/]/).at(-1));
    label = filename ? '查看图片 · ' + filename : previous?.label ?? '查看图片';
    args = path ? {path} : undefined;
  } else if (item.type === 'fileChange') {
    label = '修改文件 · ' + (activityLabelPreview((item.changes || []).slice(0, 3).map((change: any) => change.path).filter(Boolean).join('、')) || '项目文件');
    args = Array.isArray(item.changes) ? {paths:item.changes.map((change: any) => change?.path)} : undefined;
  } else if (item.type === 'webSearch') {
    const query = item.query || item.action?.query;
    label = '搜索 · ' + (activityLabelPreview(query) || '网页搜索');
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
  const command = item.type === 'commandExecution' ? item.command : undefined;
  const commandPreview = typeof command !== 'string' ? previous?.command_preview
    : argumentsPreview?.endsWith('\n…') ? commands.preview(command, item.cwd, previous?.command_preview) : undefined;
  const failed = ['failed','declined'].includes(item.status) || item.success === false || item.result?.isError === true;
  return {id: item.id, label, status: completed ? failed ? 'failed' : 'completed' : 'running',
    ...(toolName ? {tool_name:toolName} : {}),
    ...(preview !== undefined ? {result_preview:preview} : {}),
    ...(commandPreview ? {command_preview:commandPreview,input_preview:commandPreview.head+(commandPreview.tail?'…':'')}
      : input !== undefined ? {input_preview:input} : {}),
    ...(argumentsPreview !== undefined ? {arguments_preview:argumentsPreview} : {}),
    started_at: started === null ? null : new Date(started).toISOString(), completed_at: ended === null ? null : new Date(ended).toISOString(),
    duration_ms: typeof item.durationMs === 'number' && item.durationMs >= 0 ? item.durationMs : started !== null && ended !== null ? Math.max(0, ended - started) : null};
}
