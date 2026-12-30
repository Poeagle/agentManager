import { randomUUID } from 'node:crypto';
import { chatInput, frames } from './protocol-bridge.js';
import { modelReceipt } from './response-usage.js';

type Json = Record<string, any>;
type RecordUsage = (tokens: NonNullable<ReturnType<typeof modelReceipt>>) => void;
const named = (value: unknown) => typeof value === 'string' && !!value.trim();

// Only translate fields after the customer route has checked the Chat allowlist.
export function chatRequest(body: Json) {
  const {
    messages,
    tools,
    tool_choice: choice,
    response_format: format,
    reasoning_effort,
    max_tokens,
    max_completion_tokens,
    stop,
    stream_options,
    ...common
  } = body;
  if (stop != null && !(Array.isArray(stop) && !stop.length))
    return { error: 'unsupported_parameter' } as const;
  if (
    messages.some(
      (m: Json) =>
        (m.role === 'tool' && !named(m.tool_call_id)) ||
        m.tool_calls?.some(
          (call: Json) =>
            !named(call.id) || !named(call.function?.name) || typeof call.function.arguments !== 'string',
        ),
    )
  )
    return { error: 'unsupported_input' } as const;
  if (
    tools?.some((t: Json) => !named(t.function?.name)) ||
    (choice?.type === 'function' &&
      (!named(choice.function?.name) || !tools?.some((t: Json) => t.function.name === choice.function.name)))
  )
    return { error: 'unsupported_tools' } as const;
  if (
    format != null &&
    (!['text', 'json_object', 'json_schema'].includes(format.type) ||
      (format.type === 'json_schema' && !named(format.json_schema?.name)))
  )
    return { error: 'unsupported_parameter' } as const;
  const payload: Json = {
    ...common,
    input: chatInput(messages),
    max_output_tokens: max_completion_tokens ?? max_tokens,
    reasoning: reasoning_effort ? { effort: reasoning_effort } : undefined,
    text: format
      ? {
          format:
            format.type === 'json_schema'
              ? {
                  type: 'json_schema',
                  name: format.json_schema.name,
                  schema: format.json_schema.schema,
                  strict: format.json_schema.strict,
                  description: format.json_schema.description,
                }
              : { type: format.type },
        }
      : undefined,
    tools: tools?.map(({ function: fn }: Json) => ({
      type: 'function',
      name: fn.name,
      description: fn.description,
      parameters: fn.parameters,
      strict: fn.strict,
    })),
    tool_choice: choice?.type === 'function' ? { type: 'function', name: choice.function.name } : choice,
  };
  return { payload, includeUsage: stream_options?.include_usage === true } as const;
}

function usageForChat(response: Json, record: RecordUsage) {
  const tokens = modelReceipt(response.usage);
  if (!tokens) return;
  record(tokens);
  const { input_tokens, output_tokens, total_tokens, cached_input_tokens, reasoning_output_tokens } = tokens;
  return {
    prompt_tokens: input_tokens,
    completion_tokens: output_tokens,
    total_tokens,
    prompt_tokens_details: cached_input_tokens == null ? undefined : { cached_tokens: cached_input_tokens },
    completion_tokens_details:
      reasoning_output_tokens == null ? undefined : { reasoning_tokens: reasoning_output_tokens },
  };
}

function toolCall(item: Json) {
  if (!named(item.call_id) || !named(item.name) || typeof item.arguments !== 'string')
    throw Error('Invalid function call');
  return { id: item.call_id, type: 'function', function: { name: item.name, arguments: item.arguments } };
}

function finishReason(response: Json, tools: boolean) {
  if (response.status === 'incomplete')
    return response.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length';
  return tools ? 'tool_calls' : 'stop';
}

function messageParts(item: Json) {
  let content = '',
    refusal = '';
  for (const part of item.content ?? []) {
    if (part.type === 'output_text') content += part.text;
    if (part.type === 'refusal') refusal += part.refusal;
  }
  return { content, refusal };
}

async function* events(upstream: Response, sse: boolean): AsyncGenerator<Json> {
  if (sse) {
    yield* frames(upstream);
    return;
  }
  const reader = upstream.body!.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > 16 * 1024 * 1024) throw Error('Response too large');
      chunks.push(value);
    }
    yield { type: 'response.completed', response: JSON.parse(Buffer.concat(chunks).toString()) };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function terminal(event: Json) {
  if (event.type === 'error' || event.error) throw Error('Upstream failure');
  if (!['response.completed', 'response.incomplete'].includes(event.type)) return;
  const response = event.response;
  if (
    !response ||
    response.error ||
    (response.status && !['completed', 'incomplete'].includes(response.status))
  )
    throw Error('Invalid response');
  if (event.type === 'response.incomplete') response.status = 'incomplete';
  return response as Json;
}

function envelope(model: string, stream: boolean) {
  return {
    id: 'chatcmpl-' + randomUUID(),
    created: Math.floor(Date.now() / 1000),
    model,
    object: stream ? 'chat.completion.chunk' : 'chat.completion',
  };
}

export async function chatCompletion(upstream: Response, sse: boolean, model: string, record: RecordUsage) {
  for await (const event of events(upstream, sse)) {
    const response = terminal(event);
    if (!response) continue;
    const usage = usageForChat(response, record);
    const calls = [];
    let content = '',
      refusal = '';
    for (const item of response.output ?? []) {
      if (item.type === 'function_call') calls.push(toolCall(item));
      if (item.type === 'message') {
        const parts = messageParts(item);
        content += parts.content;
        refusal += parts.refusal;
      }
    }
    content ||= response.output_text ?? '';
    if (!content && !refusal && !calls.length && response.status !== 'incomplete')
      throw Error('Missing output');
    const message = {
      role: 'assistant',
      content: content || null,
      refusal: refusal || null,
      tool_calls: calls.length ? calls : undefined,
    };
    return {
      ...envelope(model, false),
      choices: [{ index: 0, message, finish_reason: finishReason(response, !!calls.length) }],
      usage,
    };
  }
  throw Error('Missing final response');
}

// Stream each delta once. Providers can also send only a completed item or
// a final snapshot. Responses output indices include reasoning, Chat tool indices do not.
export async function* chatStream(
  upstream: Response,
  sse: boolean,
  model: string,
  includeUsage: boolean,
  record: RecordUsage,
  observe: (event: Json) => void,
) {
  const base = envelope(model, true);
  const frame = (value: Json) => {
    observe(value);
    return 'data: ' + JSON.stringify(value) + '\n\n';
  };
  const chunk = (delta: Json, finish_reason: string | null = null) =>
    frame({ ...base, choices: [{ index: 0, delta, finish_reason }] });
  const seen = new Set<number>();
  const calls = new Map<number, { index: number; length: number }>();
  function* itemDelta(item: Json, key: number, added = false) {
    if (item.type === 'function_call') {
      const call = toolCall({ ...item, arguments: item.arguments ?? '' });
      let entry = calls.get(key);
      if (!entry) {
        entry = { index: calls.size, length: call.function.arguments.length };
        calls.set(key, entry);
        yield chunk({ tool_calls: [{ index: entry.index, ...call }] });
      } else if (call.function.arguments.length > entry.length) {
        const args = call.function.arguments.slice(entry.length);
        entry.length += args.length;
        yield chunk({ tool_calls: [{ index: entry.index, function: { arguments: args } }] });
      }
    } else if (!added && item.type === 'message' && !seen.has(key)) {
      const { content, refusal } = messageParts(item);
      if (content || refusal) seen.add(key);
      if (content) yield chunk({ content });
      if (refusal) yield chunk({ refusal });
    }
  }
  try {
    let started = false;
    for await (const event of events(upstream, sse)) {
      const final = terminal(event);
      if (!started) {
        yield chunk({ role: 'assistant', content: '' });
        started = true;
      }
      const key = event.output_index ?? 0;
      if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') {
        if (event.delta) {
          seen.add(key);
          yield chunk(
            event.type === 'response.refusal.delta' ? { refusal: event.delta } : { content: event.delta },
          );
        }
      } else if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
        yield* itemDelta(event.item, key, event.type === 'response.output_item.added');
      } else if (
        event.type === 'response.function_call_arguments.delta' ||
        event.type === 'response.function_call_arguments.done'
      ) {
        const call = calls.get(key);
        if (!call) continue; // The completed item carries the full arguments.
        const args = event.type.endsWith('.done') ? event.arguments.slice(call.length) : event.delta;
        if (!args) continue;
        call.length += args.length;
        yield chunk({ tool_calls: [{ index: call.index, function: { arguments: args } }] });
      } else if (final) {
        const usage = usageForChat(final, record);
        for (const [i, item] of (final.output ?? []).entries()) yield* itemDelta(item, i);
        if (!seen.size && final.output_text) {
          seen.add(0);
          yield chunk({ content: final.output_text });
        }
        if (!seen.size && !calls.size && final.status !== 'incomplete') throw Error('Missing output');
        yield chunk({}, finishReason(final, !!calls.size));
        if (includeUsage && usage) yield frame({ ...base, choices: [], usage });
        yield 'data: [DONE]\n\n';
        return;
      }
    }
  } catch {
    /* Never send provider diagnostics or partial input back as a successful completion. */
  }
  yield frame({
    error: {
      type: 'upstream_error',
      code: 'invalid_response',
      message: 'Upstream response failed or incomplete',
    },
  });
}
