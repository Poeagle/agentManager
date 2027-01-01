import { redactText } from '../../conversation-activity.js';
import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

export interface ProviderEvents {
  startup?(instructions: string): void;
  progress(label: string, writePreview?: string): void;
  thinking?(text: string): void;
  preview?(text: string): void;
  failed(reason: string): void;
}

// Accept only a top-level content string, optionally preceded by a path.
// Stop at its closing quote. Never splice later fields into an incomplete value.
function writePreview(args: string) {
  const prefix = /^\s*\{\s*(?:"(?:path|filePath|file_path)"\s*:\s*("(?:[^"\\]|\\.)*")\s*,\s*)?"content"\s*:\s*"/.exec(args);
  if (!prefix) return;
  try {
    if (prefix[1] && /(?:^|[\\/])(?:\.env(?:\.|$)|\.ssh[\\/]|credentials\b)|\.(?:pem|key)$/i.test(JSON.parse(prefix[1]))) return;
    const value = args.slice(prefix[0].length);
    // Incomplete escapes are retried with the next fragment.
    const raw = /^(?:[^"\\]|\\(?:u[\da-fA-F]{4}|["\\/bfnrt]))*/.exec(value)![0];
    const text = JSON.parse('"' + raw + '"') as string;
    if (/-----BEGIN [^-\n]*PRIVATE KEY/.test(text)) return;
    const safe = redactText(text.replace(/\b(?:sk-|ghp_|github_pat_)[\w-]*/g, '[隐藏]')).replace(/[\uD800-\uDBFF]$/, '');
    return safe.length > 2000 ? '…' + safe.slice(-1999).replace(/^[\uDC00-\uDFFF]/, '') : safe || undefined;
  } catch { return; }
}

// Some gateways interleave named keepalives without a data field. SDKs
// expecting JSON for every named event otherwise abort the whole turn.
export function providerStream(events?: ProviderEvents, toolNames?: ReadonlySet<string>) {
  const decoder = new StringDecoder('utf8');
  const limit = 8 * 1024 * 1024;
  let pending = '';
  let label = '';
  let completed = false;
  let draft: string | undefined;
  const progress = (next: string) => {
    if (next !== label) {
      if (draft) events?.progress(next, draft);
      else events?.progress(next);
    }
    label = next;
  };
  let heartbeats = 0;
  let phase = '已连接模型服务，等待正文';
  progress(phase);
  let characters = 0;
  let reported = 0;
  let lastReport = -Infinity;
  function change(next: string) {
    phase = next;
    heartbeats = 0;
    progress(next);
  }
  function heartbeat() {
    if (!completed && events)
      progress((phase || '等待模型继续输出') + ' · 上游心跳 ' + ++heartbeats + ' 次');
  }
  // Bound the temporary JSON prefix and parse only at the progress cadence.
  let writeArgs: string | undefined;
  let trailing: NodeJS.Timeout | undefined;
  let argumentLabel = '正在生成工具参数';
  let multipleTools = false;
  let startedTool = false;
  let itemId: string | undefined;
  function beginArguments(name: unknown, parallel = false) {
    // Counts belong to the request. Never attribute parallel calls to just one tool.
    reportArguments();
    multipleTools ||= parallel || startedTool || characters > 0;
    startedTool = true;
    const declared = !multipleTools && typeof name === 'string' && toolNames?.has(name) ? name : '';
    writeArgs = /^(write|write_file)$/i.test(declared) ? '' : undefined;
    draft = undefined;
    argumentLabel = declared ? '正在生成 ' + declared + ' 的调用参数' : '正在生成工具参数';
    if (!parallel || characters) change(argumentLabel);
  }
  function reportArguments() {
    clearTimeout(trailing);
    trailing = undefined;
    if (completed || reported === characters) return;
    draft = writeArgs ? writePreview(writeArgs) : undefined;
    reported = characters;
    lastReport = performance.now();
    change(argumentLabel + ' · 已接收 ' + characters + ' 个字符');
  }
  function count(value: unknown) {
    if (typeof value !== 'string') return;
    for (const _ of value) characters++;
    if (writeArgs !== undefined) {
      writeArgs = writeArgs.length + value.length <= 128 * 1024 ? writeArgs + value : undefined;
      trailing ??= setTimeout(reportArguments, 250).unref();
    }
  }
  function observe(event: any) {
    const parts = event.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) for (const part of parts) {
      if (part?.functionCall) beginArguments(part.functionCall.name);
      else if (!part?.thought && typeof part?.text === 'string') events?.preview?.(part.text);
    }
    const delta = event.choices?.[0]?.delta;
    const type = event.type;
    if (type === 'response.failed' || type === 'error' || event.error) {
      const code = event.response?.error?.code ?? event.error?.code ?? event.code;
      events?.failed(
        code === 'invalid_json_schema'
          ? 'Provider 不支持当前工具的参数格式'
          : code === 'upstream_error'
            ? 'Provider 上游执行失败，请检查本轮执行结果'
            : 'Provider 返回了执行错误',
      );
      completed = true;
      return;
    }
    if (type === 'content_block_start' && event.content_block?.type === 'tool_use') beginArguments(event.content_block.name);
    if (type === 'content_block_delta' && event.delta?.type === 'input_json_delta') count(event.delta.partial_json);
    if (type === 'message_stop' || type === 'response.completed' || type === 'response.incomplete') {
      reportArguments();
      completed = true;
      return;
    }
    if (type === 'ping' || type === 'keepalive') return heartbeat();
    if (type === 'message_start' || type === 'response.created' || type === 'response.in_progress' || delta?.role)
      change('模型已响应，等待正文');
    if (
      (type === 'content_block_delta' && event.delta?.type === 'thinking_delta') ||
      (type === 'response.output_item.added' && event.item?.type === 'reasoning') ||
      (delta?.reasoning_content && !delta.content)
    )
      change('模型正在推理');
    // Keep reasoning items, signatures, encrypted state and tool arguments
    // out of assistant text and summaries.
    const summary = type === 'response.reasoning_summary_text.delta' ? event.delta : delta?.reasoning_content;
    if (typeof summary === 'string' && summary) events?.thinking?.(summary);
    const text = type === 'content_block_delta' && event.delta?.type === 'text_delta' ? event.delta.text
      : type === 'response.output_text.delta' ? event.delta : delta?.content;
    if (typeof text === 'string' && text) {
      reportArguments();
      draft = writeArgs = undefined;
      phase = label = '';
      heartbeats = 0;
      events?.preview?.(text);
    }
    if (type === 'response.output_text.done') change('等待模型继续输出');
    const item = type === 'response.output_item.added' && event.item?.type;
    if (item === 'function_call' || item === 'custom_tool_call') {
      beginArguments(event.item.name);
      itemId = event.item.id;
      if (item === 'custom_tool_call') writeArgs = undefined;
    }
    if (type === 'response.function_call_arguments.delta' || type === 'response.custom_tool_call_input.delta') {
      if (writeArgs !== undefined && ((event.item_id && event.item_id !== itemId) || type !== 'response.function_call_arguments.delta'))
        beginArguments(undefined, true);
      count(event.delta);
    }
    if (Array.isArray(delta?.tool_calls) && delta.tool_calls.length) {
      for (const call of delta.tool_calls) {
        if (!multipleTools && (call?.function?.name || delta.tool_calls.length > 1 || call?.index > 0))
          beginArguments(call?.function?.name, delta.tool_calls.length > 1 || call?.index > 0);
        count(call?.function?.arguments);
      }
      if (!characters) change(argumentLabel);
    }
    if (
      characters !== reported &&
      (performance.now() - lastReport >= 250 ||
        type === 'response.function_call_arguments.done' ||
        type === 'response.custom_tool_call_input.done' ||
        event.choices?.[0]?.finish_reason)
    )
      reportArguments();
  }
  function frame(raw: string) {
    const lines = raw.split(/\r?\n/);
    const data = lines
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n');
    const ping = lines.some((line) => /^(?:event:|:)\s*(?:ping|keepalive)\s*$/i.test(line));
    if (!data.trim() || (ping && /^(ping|keepalive)$/i.test(data.trim()))) {
      if (ping) heartbeat();
      return ': keepalive\n\n';
    }
    if (data.trim() === '[DONE]') {
      reportArguments();
      completed = true;
      return 'data: [DONE]\n\n';
    }
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      if (ping) return ': keepalive\n\n';
      events?.failed('Provider 的流式响应格式无效，请检查接口协议');
      throw Error('Invalid provider event');
    }
    if (!completed && events && event) observe(event);
    return raw + '\n\n';
  }
  function feed(chunk: string, flush: boolean) {
    const records = (pending + chunk).split(/\r?\n\r?\n/);
    pending = flush ? '' : records.pop()!;
    if (pending.length > limit || records.some((record) => record.length > limit)) {
      events?.failed('Provider 单条流式事件过大');
      throw Error('Provider event exceeds limit');
    }
    return records.filter(Boolean).map(frame).join('');
  }
  return new Transform({
    destroy(error, next) {
      clearTimeout(trailing);
      next(error);
    },
    transform(bytes, _encoding, next) {
      try {
        next(null, feed(decoder.write(bytes), false));
      } catch (error) {
        next(error as Error);
      }
    },
    flush(next) {
      try {
        next(null, feed(decoder.end(), true));
      } catch (error) {
        next(error as Error);
      }
    },
  });
}
