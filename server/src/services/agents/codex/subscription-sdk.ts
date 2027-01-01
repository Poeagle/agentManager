import { randomUUID, createHash } from 'node:crypto';
import { getDb } from '../../../db/index.js';
import { sdkWorkspace } from '../../tab-storage.js';
import { leaseSdk, openSdk } from './sdk-runtime.js';
import { ModelSetupError, type ModelRequestTiming, type SdkRoute } from '../model-source.js';

type Json = Record<string, any>;
type Message = { role: 'developer' | 'assistant' | 'user'; text: string };

// A native turn owns its tools, prompt framing and output budget. Reject
// incompatible requests before admission instead of dropping these controls.
export function sdkInput(body: Json) {
  if (
    (body.tools != null && (!Array.isArray(body.tools) || body.tools.length)) ||
    (body.tool_choice != null && !['none', 'auto'].includes(body.tool_choice)) ||
    body.max_output_tokens != null ||
    body.max_tokens != null ||
    body.temperature != null ||
    body.top_p != null ||
    (body.include != null && (!Array.isArray(body.include) || body.include.length)) ||
    (body.text != null && (body.text.format?.type !== 'text' || Object.keys(body.text).length !== 1)) ||
    (body.reasoning != null &&
      (Object.keys(body.reasoning).some((k) => k !== 'effort') ||
        !['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(body.reasoning.effort))) ||
    (body.instructions != null && typeof body.instructions !== 'string')
  )
    return;
  const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input;
  if (!Array.isArray(input) || input.length > 512) return;
  const messages: Message[] = [];
  let bytes = 0;
  for (const item of input) {
    if (
      !['system', 'developer', 'assistant', 'user'].includes(item?.role) ||
      (item.type && item.type !== 'message')
    )
      return;
    const role = item.role === 'system' ? 'developer' : item.role;
    const text =
      typeof item.content === 'string'
        ? item.content
        : Array.isArray(item.content) &&
            item.content.every(
              (p: Json) =>
                p?.type === (role === 'assistant' ? 'output_text' : 'input_text') &&
                typeof p.text === 'string',
            )
          ? item.content.map((p: Json) => p.text).join('')
          : '';
    if (!text.trim()) return;
    messages.push({ role, text });
    bytes += Buffer.byteLength(text);
  }
  const last = messages.pop();
  if (last?.role !== 'user' || bytes + Buffer.byteLength(body.instructions ?? '') > 512 * 1024) return;
  return {
    messages,
    prompt: last.text,
    model: body.model as string,
    instructions: body.instructions as string | undefined,
    effort: body.reasoning?.effort as string | undefined,
  };
}

type Input = NonNullable<ReturnType<typeof sdkInput>>;
async function* responses(
  events: AsyncIterable<Json>,
  model: string,
  threadId: string,
  turnId: string,
  complete: (messages: Message[]) => void,
) {
  const base = {
    id: 'resp_' + randomUUID(),
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model,
  };
  let sequence = 0;
  const emit = (type: string, fields: Json) =>
    Buffer.from(
      'event: ' +
        type +
        '\ndata: ' +
        JSON.stringify({ type, sequence_number: sequence++, ...fields }) +
        '\n\n',
    );
  const output: Json[] = [];
  let usage: Json | undefined;
  let current: { id: string; text: string } | undefined;
  let size = 0;
  yield emit('response.created', { response: { ...base, status: 'in_progress', output } });
  try {
    for await (const { id, method, params: p } of events) {
      if (id != null && method) throw Error();
      if (p?.threadId !== threadId || (p.turnId && p.turnId !== turnId)) continue;
      if (method === 'thread/tokenUsage/updated') {
        // total is cumulative across resumed turns. The SDK reports the
        // current completion separately, including cached and reasoning tokens.
        const t = p.tokenUsage?.last;
        if (t)
          usage = {
            input_tokens: t.inputTokens,
            output_tokens: t.outputTokens,
            total_tokens: t.totalTokens,
            input_tokens_details: { cached_tokens: t.cachedInputTokens },
            output_tokens_details: { reasoning_tokens: t.reasoningOutputTokens },
          };
      }
      if (method === 'error' && !p.willRetry) throw Error();
      if (
        method === 'item/agentMessage/delta' ||
        (method === 'item/completed' && p.item?.type === 'agentMessage')
      ) {
        const done = method === 'item/completed';
        const itemId = done ? p.item.id : p.itemId;
        const index = { output_index: output.length };
        const part = { type: 'output_text', text: '', annotations: [] };
        const item = { type: 'message', role: 'assistant', id: itemId };
        const ref = { ...index, item_id: itemId, content_index: 0 };
        if (!current) {
          current = { id: itemId, text: '' };
          yield emit('response.output_item.added', {
            ...index,
            item: { ...item, status: 'in_progress', content: [] },
          });
          yield emit('response.content_part.added', { ...ref, part });
        }
        if (current.id !== itemId || (done && !p.item.text.startsWith(current.text))) throw Error();
        const delta = done ? p.item.text.slice(current.text.length) : p.delta;
        if (typeof delta !== 'string' || (size += Buffer.byteLength(delta)) > 1024 * 1024) throw Error();
        if (delta) {
          current.text += delta;
          yield emit('response.output_text.delta', { ...ref, delta });
        }
        if (done) {
          part.text = current.text;
          const message = { ...item, status: 'completed', content: [part] };
          yield emit('response.output_text.done', { ...ref, text: part.text });
          yield emit('response.content_part.done', { ...ref, part });
          yield emit('response.output_item.done', { ...index, item: message });
          output.push(message);
          current = undefined;
        }
      }
      if (method === 'turn/completed' && p.turn?.id === turnId) {
        if (p.turn.status !== 'completed' || current || !output.length) throw Error();
        complete(output.map((item) => ({ role: 'assistant', text: item.content[0].text })));
        yield emit('response.completed', { response: { ...base, status: 'completed', output, usage } });
        return;
      }
    }
  } catch {
    /* Never relay private SDK diagnostics or account identifiers. */
  }
  yield emit('response.failed', {
    response: {
      ...base,
      status: 'failed',
      error: { code: 'upstream_error', message: 'Codex SDK 回合未完成，请核对调用记录。' },
    },
  });
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// Reuse only a fully acknowledged transcript. Claim its mapping before
// submission so interruption or a crash can never resume an ambiguous turn.
export async function sdkSubscription(
  input: Input,
  route: SdkRoute,
  conversation: string,
  email: string,
  credentials: () => Promise<Json>,
  checkAccess: () => void,
  signal: AbortSignal,
  timing?: ModelRequestTiming,
  fingerprint = email,
) {
  const { account, key, limits, resume } = route;
  const paths = sdkWorkspace(account, key);
  const scope = resume
    ? digest([account, key, conversation, input.model, input.instructions ?? ''])
    : randomUUID();
  const db = getDb();
  const previous =
    resume && input.messages.length
      ? (db
          .prepare('SELECT thread FROM model_sdk_threads WHERE scope=? AND history=?')
          .pluck()
          .get(scope, digest(input.messages)) as string | undefined)
      : undefined;
  let lease: Awaited<ReturnType<typeof leaseSdk>>;
  let threadId: string | undefined, turnId: string | undefined;
  let submitted = false,
    completed = false;
  let disposing: Promise<void> | undefined;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(600000)]);
  function dispose() {
    bounded.removeEventListener('abort', dispose);
    return (disposing ??= (async () => {
      if (!lease) return;
      const { client } = lease;
      if (threadId) {
        client.unsubscribe(threadId);
        if (turnId && !completed) {
          await client.request('turn/interrupt', { threadId, turnId }).catch(() => {});
        }
      }
      lease.release(threadId, completed && resume);
    })());
  }
  try {
    bounded.throwIfAborted();
    checkAccess();
    lease = await leaseSdk(account, scope, previous, limits, fingerprint, async () =>
      openSdk(paths, await credentials(), email),
    );
    if (!lease) return new Response(null, { status: 429 });
    const { client } = lease;
    bounded.throwIfAborted();
    // SDK owns its network transport. Capture only the actual RPCs we submit.
    const calls: { method: string; params: Json }[] = [];
    function submit(method: string, params: Json) {
      calls.push({ method, params });
      return client.request(method, params);
    }
    if (previous && lease.warm) threadId = previous;
    else {
      const common = {
        model: input.model,
        modelProvider: 'openai',
        cwd: paths.cwd,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        baseInstructions: input.instructions || undefined,
      };
      const result = previous
        ? await submit('thread/resume', { ...common, threadId: previous, excludeTurns: true })
        : await submit('thread/start', {
            ...common,
            allowProviderModelFallback: false,
            ephemeral: false,
            environments: [],
            selectedCapabilityRoots: [],
          });
      threadId = result.thread?.id;
      if (
        !threadId ||
        (previous && threadId !== previous) ||
        result.thread.ephemeral ||
        result.cwd !== paths.cwd ||
        result.model !== input.model ||
        result.modelProvider !== 'openai'
      )
        throw Error('Unexpected SDK binding');
      if (!previous && input.messages.length)
        await submit('thread/inject_items', {
          threadId,
          items: input.messages.map(({ role, text }) => ({
            type: 'message',
            role,
            content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
          })),
        });
    }
    if (!threadId) throw Error();
    const events = client.subscribe(threadId);
    bounded.throwIfAborted();
    checkAccess();
    if (resume) db.prepare('DELETE FROM model_sdk_threads WHERE scope=?').run(scope);
    const params = {
      threadId,
      environments: [],
      effort: input.effort,
      input: [{ type: 'text', text: input.prompt, text_elements: [] }],
    };
    timing?.sending({
      method: 'SDK', url: null, headers: {}, payload: JSON.stringify([...calls, { method: 'turn/start', params }]),
    });
    submitted = true;
    const { turn } = await client.request('turn/start', params);
    turnId = turn?.id;
    if (!turnId) throw Error();
    timing?.headers();
    bounded.throwIfAborted();
    bounded.addEventListener('abort', dispose, { once: true });
    const stream = responses(events, input.model, threadId, turnId, (messages) => {
      if (resume && !bounded.aborted) {
        const history = digest([...input.messages, { role: 'user', text: input.prompt }, ...messages]);
        db.prepare(
          'INSERT OR REPLACE INTO model_sdk_threads(scope,history,thread,updated) VALUES(?,?,?,?)',
        ).run(scope, history, threadId, Date.now());
        db.prepare(
          'DELETE FROM model_sdk_threads WHERE scope IN (SELECT scope FROM model_sdk_threads ORDER BY updated DESC LIMIT 32 OFFSET 10000)',
        ).run();
      }
      completed = true;
    });
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const frame = await stream.next();
            if (frame.done) {
              await dispose();
              controller.close();
            } else controller.enqueue(frame.value);
          } catch (error) {
            await dispose();
            controller.error(error);
          }
        },
        cancel: dispose,
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  } catch (error) {
    await dispose();
    signal.throwIfAborted();
    if (!submitted && error instanceof ModelSetupError) throw error;
    if (!submitted) throw new ModelSetupError('connect', 0, 'Codex SDK 未就绪');
    throw Error('Codex SDK 提交结果未知');
  }
}
