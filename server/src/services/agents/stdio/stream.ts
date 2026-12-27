import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

export interface ProviderEvents {
  progress(label: string): void;
  preview?(text: string): void;
  failed(reason: string): void;
}

// Some gateways interleave named keepalives without a data field. SDKs
// expecting JSON for every named event otherwise abort the whole turn.
export function providerStream(events?: ProviderEvents) {
  const decoder = new StringDecoder('utf8');
  const limit = 8 * 1024 * 1024;
  let pending = '';
  let label = '';
  let completed = false;
  const progress = (next: string) => {
    if (next !== label) events?.progress(next);
    label = next;
  };
  function observe(event: any) {
    const delta = event.choices?.[0]?.delta;
    if (event.type === 'response.failed' || event.type === 'error' || event.error)
      events?.failed('Provider 返回了执行错误');
    if (event.type === 'response.completed' || event.type === 'response.incomplete') completed = true;
    if (event.type === 'response.created' || event.type === 'response.in_progress' || delta?.role)
      progress('模型已响应，等待正文');
    if (
      event.type === 'response.function_call_arguments.delta' ||
      (event.type === 'response.output_item.added' && event.item?.type === 'function_call') ||
      delta?.tool_calls?.length
    )
      progress('正在生成工具调用');
    if (event.type === 'response.output_item.added' && event.item?.type === 'reasoning')
      progress('模型正在推理');
    const text = event.type === 'response.output_text.delta' ? event.delta : delta?.content;
    if (typeof text === 'string' && text) events?.preview?.(text);
  }
  function frame(raw: string) {
    const lines = raw.split(/\r?\n/);
    const data = lines
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n');
    if (!data.trim()) return ': keepalive\n\n';
    if (data.trim() === '[DONE]') {
      completed = true;
      return 'data: [DONE]\n\n';
    }
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      if (lines.some((line) => /^event:\s*(ping|keepalive)\s*$/i.test(line))) return ': keepalive\n\n';
      events?.failed('Provider 的流式响应格式无效，请检查接口协议');
      throw Error('Invalid provider event');
    }
    if (!completed && event) observe(event);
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
