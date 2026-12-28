import {randomUUID} from 'node:crypto';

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
  command_preview?: CommandPreview;
}

const PREVIEW_LIMIT = 2000;
const SENSITIVE_KEY = /(?:^|[_-])(?:(?:api|access|private|ssh)[_-]?key|(?:access|auth|refresh|session|bot)?[_-]?token|password|passphrase|(?:client[_-]?)?secret|authorization|credentials?|(?:set[_-]?)?cookies?)$/i;

export function redactText(value: string): string {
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

export function activityLabelPreview(value: unknown): string {
  return typeof value === 'string' ? redactText(value).replace(/\s+/g, ' ').trim().slice(0, 180) : '';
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

interface CommandPreview {
  head: string;
  tail?: string;
  cwd?: string;
  ref?: string;
}

// Only the exact preview objects delivered to a socket can resolve a command.
// Full text is never an enumerable property of a stream frame.
const commands = new WeakMap<CommandPreview, string>();
export function readActivityCommand(preview: CommandPreview | undefined) {
  return preview && commands.get(preview);
}

export class ActivityCommands {
  private recent: CommandPreview[] = [];

  clear() {
    for (const preview of this.recent) commands.delete(preview);
    this.recent = [];
  }

  preview(value: string, directory: unknown, previous?: CommandPreview): CommandPreview {
    const command = redactText(value);
    const cwd = typeof directory === 'string' && directory.length <= 1024 ? redactText(directory) : undefined;
    if (previous && previous.cwd === cwd && commands.get(previous) === command) return previous;
    if (command.length <= PREVIEW_LIMIT) return {head: command, cwd};

    // Split before serializing JSON, without cutting a surrogate pair.
    const start = command.slice(0, 420).replace(/[\uD800-\uDBFF]$/, '');
    const end = command.slice(-320).replace(/^[\uDC00-\uDFFF]/, '');
    const firstLines = start.split('\n');
    const lastLines = end.split('\n');
    // Prefer whole lines. A single long shell line still needs both ends.
    const head = firstLines.slice(0, -1).slice(0, 7).join('\n') || start;
    const tail = lastLines.slice(1).slice(-5).join('\n') || end;
    const preview: CommandPreview = {head, tail, cwd};
    if (Buffer.byteLength(command) <= 128 * 1024) {
      preview.ref = randomUUID();
      commands.set(preview, command);
      this.recent.push(preview);
      if (this.recent.length > 8) commands.delete(this.recent.shift()!);
    }
    return preview;
  }
}
