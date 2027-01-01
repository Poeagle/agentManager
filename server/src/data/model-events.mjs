// Loaded only in managed Node and Bun clients. The native SDK builds and
// sends the request. The host receives bounded usage, tool and preview events.
import { createReadStream, createWriteStream } from 'node:fs';
import { Socket } from 'node:net';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const pi = !!process.env.PI_CODING_AGENT_DIR;
if (pi) {
  // Pi looks up ${OCTO_KEY} by name. Do not enumerate it into child environments.
  const value = process.env.OCTO_KEY;
  delete process.env.OCTO_KEY;
  process.env = Object.defineProperty({ ...process.env }, 'OCTO_KEY', { value });
}
// Bun's net.Socket cannot adopt this descriptor. Its file streams can.
const bun = !!process.versions.bun;
const pipe = bun
  ? createWriteStream('', { fd: 3, autoClose: false })
  : new Socket({ fd: 3, readable: true, writable: true });
const input = createInterface({ input: bun ? createReadStream('', { fd: 3, autoClose: false }) : pipe });
const [line] = await once(input, 'line');
const { key, url, model, protocol, headers, effort } = JSON.parse(line);
const endpoint = new URL(url);
const preview = !!process.env.DSH_HOME;
const gemini = protocol === 'gemini';
const messages = protocol === 'anthropic_messages';
const chat = protocol === 'chat_completions';
const xindu = endpoint.origin === 'https://xindu.xyz';
const waiting = [];
let serial = 0;
pipe.unref?.();
input.on('line', () => {
  waiting.shift()?.();
  if (!waiting.length) pipe.unref?.();
});
pipe.on('error', () => pipe.destroy());
pipe.on('close', () => {
  for (const resolve of waiting.splice(0)) resolve();
});

function send(frame) {
  const data = JSON.stringify(frame);
  if (pipe.destroyed || data.length > 1024 * 1024 || pipe.writableLength > 2 * 1024 * 1024)
    throw Error('Model event channel unavailable');
  pipe.write(data + '\n');
}

// Drop full final answers, hidden reasoning and repeated input. Pi and OpenCode publish
// text itself. Harness publishes completed messages and needs a live preview.
function metadata(e) {
  const { type, id, usage } = e;
  if (gemini)
    return {
      responseId: e.responseId,
      usageMetadata: e.usageMetadata,
      candidates: e.candidates?.map(({ finishReason, content }) => ({
        finishReason,
        content: {
          parts: content?.parts?.map((part) =>
            part.functionCall
              ? { functionCall: { name: part.functionCall.name } }
              : preview && !part.thought
                ? { text: part.text }
                : {},
          ),
        },
      })),
    };
  if (type === 'message_start') return { type, message: { id: e.message?.id, usage: e.message?.usage } };
  if (type === 'message_delta' || type === 'message') return { type, id, usage };
  if (type === 'response.completed' || type === 'response.incomplete')
    return { type, response: { id: e.response?.id, usage: e.response?.usage } };
  if (type === 'response.output_item.added')
    return { type, item: { type: e.item?.type, name: e.item?.name, id: e.item?.id } };
  if (type === 'content_block_start')
    return { type, content_block: { type: e.content_block?.type, name: e.content_block?.name } };
  if (type === 'content_block_delta' && e.delta?.type === 'thinking_delta')
    return { type, delta: { type: 'thinking_delta' } };
  if (type === 'response.output_text.delta' || type === 'content_block_delta')
    return !preview && (type === 'response.output_text.delta' || e.delta?.type === 'text_delta')
      ? null
      : { type, delta: e.delta };
  if (
    type === 'response.function_call_arguments.delta' ||
    type === 'response.custom_tool_call_input.delta' ||
    type === 'response.reasoning_summary_text.delta'
  )
    return { type, delta: e.delta, item_id: e.item_id };
  if (e.error) return { type: 'error' };
  if (e.choices?.length) {
    const { delta, finish_reason } = e.choices[0];
    if (!preview && !usage && !delta?.tool_calls && !delta?.reasoning_content && !finish_reason) return null;
    return { id, usage, choices: [{ delta, finish_reason }] };
  }
  return type || usage ? { type, id, usage } : null;
}

async function observe(native, target, init) {
  const body = JSON.parse(init.body);
  if ((gemini ? 'model' in body : body.model !== model) || Buffer.byteLength(init.body) > 64 * 1024 * 1024)
    throw Error('Invalid model binding');
  const id = ++serial;
  const tools = (body.tools ?? [])
    .slice(0, 512)
    .map((t) => (t.function ?? t).name)
    .filter((n) => typeof n === 'string' && n.length <= 128);
  const stream = gemini || body.stream === true;
  let changed = false;
  if (messages && xindu && url.endsWith('/v1/messages') && !('cache_control' in body)) {
    const parts = [body.system, body.tools, ...body.messages.map((m) => m.content)];
    if (!parts.some((blocks) => Array.isArray(blocks) && blocks.some((b) => b?.cache_control))) {
      body.cache_control = { type: 'ephemeral' };
      changed = true;
    }
  }
  if (!gemini && !messages) {
    // Match the proxy's limited compatibility rewrite for platform MCP schemas.
    for (const entry of body.tools ?? []) {
      const spec = chat ? entry?.function : entry;
      const schema = spec?.parameters;
      if (
        entry?.type === 'function' &&
        /^(?:mcp__agent_manager__|agent_manager_)/.test(spec?.name) &&
        Array.isArray(schema?.dependencies?.action?.oneOf)
      ) {
        delete schema.dependencies.action;
        if (!Object.keys(schema.dependencies).length) delete schema.dependencies;
        changed = true;
      }
    }
  }
  if (chat && stream && !body.stream_options?.include_usage) {
    body.stream_options = { ...body.stream_options, include_usage: true };
    changed = true;
  }
  if (!gemini && !chat && !messages) {
    if (url === 'https://xindu.xyz/v1/responses') {
      body.prompt_cache_key = headers.session_id;
      changed = true;
    }
    if (effort) {
      body.reasoning = { ...body.reasoning, effort };
      changed = true;
    }
  }
  let instructions;
  if (id === 1) {
    const system = body.system ?? body.instructions ?? body.systemInstruction?.parts ?? body.messages?.[0]?.content;
    const text = Array.isArray(system)
      ? system
          .map((b) => b?.text)
          .filter(Boolean)
          .join('\n\n')
      : system;
    if (
      typeof text === 'string' &&
      text.length <= 65536 &&
      (body.system || body.instructions || body.systemInstruction || body.messages?.[0]?.role === 'system')
    )
      instructions = text;
  }
  const raw = changed ? JSON.stringify(body) : init.body;
  send({ id, start: { url, model, stream, tools, bytes: Buffer.byteLength(raw), instructions } });
  let closed = false,
    status;
  function end(complete) {
    if (closed || pipe.destroyed) return;
    closed = true;
    send({ id, end: true, status, complete });
    // Settle accounting before the SDK reports completion. Never wait for the
    // host on the way to the upstream, including tool continuations.
    return new Promise((resolve) => {
      pipe.ref?.();
      const timer = setTimeout(() => pipe.destroy(), 5000).unref();
      waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  try {
    if (key) {
      // OpenCode config and tool environments carry no usable credential.
      // Attach it only after checking the exact model endpoint and body.
      const auth = new Headers(init.headers);
      if (messages) auth.set('x-api-key', key);
      else if (gemini) auth.set('x-goog-api-key', key);
      else auth.set('authorization', 'Bearer ' + key);
      init = { ...init, headers: auth };
    }
    const response = await native(target, { ...init, body: raw, redirect: 'error' });
    status = response.status;
    if (!response.ok || !response.body) {
      await end(false);
      await response.body?.cancel();
      return new Response(JSON.stringify({ error: { message: 'Provider HTTP ' + status } }), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '',
      skip = false;
    function feed(text, last) {
      const lines = stream ? text.split('\n') : [text];
      for (let i = 0; i < lines.length; i++) {
        if (pending.length + lines[i].length > 2 * 1024 * 1024) skip = true;
        if (!skip) pending += lines[i];
        if (!last && i === lines.length - 1) break;
        const value = !skip && (!stream || pending.startsWith('data:')) && (stream ? pending.slice(5) : pending);
        pending = '';
        skip = false;
        if (!value || value.trim() === '[DONE]') continue;
        let parsed;
        try {
          parsed = JSON.parse(value);
        } catch {
          continue;
        }
        const event = parsed && metadata(parsed);
        if (event && JSON.stringify(event).length <= 262144) send({ id, event });
      }
    }
    return new Response(
      new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            feed(decoder.decode(value, { stream: !done }), done);
            if (done) {
              await end(true);
              controller.close();
            } else controller.enqueue(value);
          } catch {
            await end(false);
            controller.error(Error('Model stream interrupted'));
          }
        },
        async cancel(reason) {
          await reader.cancel(reason).finally(() => end(false));
        },
      }),
      { status, headers: response.headers },
    );
  } catch {
    await end(false);
    throw Error('Model connection failed');
  }
}

// Pi installs its own Undici dispatcher after preload. Keep that transport.
function watch(native) {
  return async (target, init) => {
    const address = new URL(target.url ?? target);
    if (address.origin !== endpoint.origin) return native(target, init);
    if (
      address.pathname !== endpoint.pathname ||
      init?.method !== 'POST' ||
      typeof init.body !== 'string' ||
      (address.search !== endpoint.search && !(messages && address.search === '?beta=true'))
    )
      throw Error('Invalid model URL');
    return observe(native, target, init);
  };
}
let current = watch(globalThis.fetch);
Object.defineProperty(globalThis, 'fetch', {
  configurable: true,
  get: () => current,
  set(fn) {
    if (fn !== current) current = watch(fn);
  },
});

// OpenCode imports a module once and instantiates its plugin per workspace.
export default async () => ({});
