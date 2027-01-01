import { publicTokenCounters } from '../../conversation-usage.js';
import type { AgentContextBreakdown } from '../types.js';
import type { Receipt } from './history.js';

const labels = {
  system: '系统指令', tools: '工具定义', user: '用户消息', assistant: '助手消息',
  calls: '工具调用', results: '工具结果', images: '图片',
};
type Kind = keyof typeof labels;
export type VisibleCounts = {
  partial: boolean;
  counts: Partial<Record<Kind, {count: number; characters: number}>>;
};

// Never copy request strings, tool names or payload keys into the persisted snapshot.
function counter() {
  const visible: VisibleCounts = {partial:false, counts:{}};
  function add(kind: Kind, text: unknown) {
    if (typeof text !== 'string') { visible.partial = true; return; }
    const entry = visible.counts[kind] ??= {count:0, characters:0};
    entry.count++;
    entry.characters += text.length;
  }
  return {visible, add};
}

/** Only called for the primary, tool-bearing request. Telemetry must never fail delivery. */
export function countRequest(payload: Record<string, any>, chat: boolean, bytes: number): VisibleCounts {
  const {visible, add} = counter();
  let left = 8192;
  const each = (items: unknown, visit: (value:any)=>void) => {
    if (!Array.isArray(items)) { visible.partial = true; return; }
    for (const item of items) {
      if (--left < 0) { visible.partial = true; break; }
      visit(item);
    }
  };
  const serialized = (kind: Kind, value: unknown) => {
    if (bytes > 4 * 1024 * 1024) { visible.partial = true; return; }
    add(kind,JSON.stringify(value));
  };
  const content = (kind: Kind, value: unknown) => {
    if (typeof value === 'string') return add(kind,value);
    each(value, part => {
      if (['input_image','image_url','image'].includes(part?.type)) {
        add('images','');
        visible.partial = true;
      } else if (['text','input_text','output_text'].includes(part?.type)) add(kind,part.text);
      else if (part?.type === 'tool_use') serialized('calls',part);
      else if (part?.type === 'tool_result') serialized('results',part);
      else visible.partial = true;
    });
  };
  try {
    if (payload.previous_response_id || payload.conversation) visible.partial = true;
    if (payload.system) content('system',payload.system);
    if (payload.instructions) add('system',payload.instructions);
    if (payload.tools) each(payload.tools, tool => serialized('tools',tool));
    const input = chat ? payload.messages : payload.input;
    if (typeof input === 'string') add('user',input);
    else each(input, item => {
      if (item?.type === 'function_call_output') content('results',item.output);
      else if (item?.type === 'function_call') serialized('calls',item);
      else if (item?.role === 'system' || item?.role === 'developer') content('system',item.content);
      else if (item?.role === 'tool' || item?.role === 'function') content('results',item.content);
      else if (item?.role === 'user') content('user',item.content);
      else if (item?.role === 'assistant') {
        if (item.content != null) content('assistant',item.content);
        if (item.tool_calls) each(item.tool_calls, call => serialized('calls',call));
        if (item.function_call) serialized('calls',item.function_call);
        if (item.reasoning_content) visible.partial = true;
      } else visible.partial = true;
    });
  } catch { visible.partial = true; }
  return visible;
}

export function countJournal(messages: Iterable<{body:string|null;accepted:number}>) {
  const {visible, add} = counter();
  visible.partial = true;
  for (const row of messages) {
    if (!row.body || row.accepted < 0) continue;
    const message = JSON.parse(row.body);
    if (message.role === 'user' && row.accepted === 1) add('user',message.text);
    if (message.role === 'assistant' && message.phase !== 'error') add('assistant',message.text);
  }
  return visible;
}

export function contextDetails(receipt: Receipt | undefined, window: number | null): AgentContextBreakdown {
  const sample = receipt?.visible ?? receipt?.history;
  const categories: AgentContextBreakdown['categories'] = [];
  for (const id of Object.keys(labels) as Kind[]) {
    const bin = sample?.counts[id];
    if (!bin) continue;
    if (!Number.isSafeInteger(bin.count) || bin.count < 1 || !Number.isSafeInteger(bin.characters) || bin.characters < 0)
      throw Error('无效的会话计数');
    categories.push({id,name:labels[id],count:bin.count,tokens:id==='images'?null:Math.ceil(bin.characters/3),detail:[]});
  }
  const warnings = receipt?.visible
    ? (sample?.partial ? ['仅包含可识别的请求片段，省略的内容或服务端引用未计入。'] : [])
    : [categories.length ? '没有请求快照。仅列最近的公开对话片段，无法据此确定模型当前上下文。' : '暂无可分类的请求或公开对话记录。'];
  return {
    source: receipt?.visible ? 'model_request' : 'journal', exact:false, method:'characters_div_3',
    checked_at:new Date().toISOString(), observed_at:receipt?.observed_at ?? null, model:receipt?.model ?? null,
    usage:receipt?.observed_at ? {total:publicTokenCounters(receipt.total),last:publicTokenCounters(receipt.last),window,window_source:'catalog'} : null,
    categories, partial:sample?.partial ?? true, warnings,
    records_read:categories.reduce((n,c)=>n+c.count,0),
  };
}
