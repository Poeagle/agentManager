import { nodeClient } from '../stdio/node-client.js';
import { sessionExecutable } from '../management-store.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentDocsMcpConnection } from '../../agent-docs-mcp.js';
import { activityLabelPreview, activityResultPreview } from '../../conversation-activity.js';
import { conversationQuestions } from '../../conversation-interactions.js';
import { decision, toolText, type Driver } from '../stdio/protocol.js';
import { AgentSubmissionError } from '../submission.js';
import type { RpcCodec } from '../stdio/rpc.js';

// Pi acknowledges a prompt before generation. agent_end can precede more work.
// Only agent_settled closes the one active prompt on this process.
function piCodec(): RpcCodec {
  let prompt: number | undefined;
  return {
    encode({ method, params, id, result }) {
      if (!method) return { type: 'extension_ui_response', id, ...(result ?? { cancelled: true }) };
      if (method === 'prompt') prompt = id;
      return { type: method, id: id === undefined ? undefined : String(id), ...params };
    },
    decode(frame) {
      if (frame.type === 'response') {
        const id = Number(frame.id);
        if (frame.command === 'steer') {
          // A steer has its own receipt, never ownership of agent_settled.
          const accepted = prompt !== undefined && frame.success === true &&
            ['queued', 'handled'].includes(frame.data?.disposition);
          return { id, accepted, result: { rejected: frame.success === false } };
        }
        if (!frame.success) {
          if (id === prompt) prompt = undefined;
          return { id, error: { code: -1 } };
        }
        if (frame.command === 'prompt') {
          if (frame.data?.disposition !== 'started') return { id, error: { code: -2 } };
          return { id, accepted: true };
        }
        return { id, result: frame.data };
      }
      if (frame.type === 'agent_settled') {
        const id = prompt;
        prompt = undefined;
        return { id, result: { aborted: frame.aborted } };
      }
      const dialog = frame.type === 'extension_ui_request' &&
        ['confirm', 'input', 'select', 'editor'].includes(frame.method);
      return { method: frame.type, params: frame, id: dialog ? frame.id : undefined };
    },
  };
}

// Explicitly load only platform-owned code. Verify the hook is installed before
// accepting input, since the CLI can continue after an extension load error.
const approval = `export default function (pi) {
  pi.on('tool_call', async (event, ctx) => {
    try {
      if (await ctx.ui.confirm(event.toolName, JSON.stringify(event.input))) return;
    } catch {}
    return { block: true, reason: 'Operation denied' };
  });
  pi.registerCommand('octo-approval', { description: 'OctoAlly approval', handler: async () => {} });
}`;

const modelLimits = { contextWindow: 128000, maxTokens: 16384 };

const { command, executable } = sessionExecutable('pi', () => process.env.AGENTMANAGER_PI_BIN || 'pi');
const client = nodeClient(command,'pi','@earendil-works/pi-coding-agent','1.12.0','dist/bundle/cli.js');
export const pi: Driver = {
  nativeMessages: true,
  nativeGemini: true,
  directClient: client.directClient,
  projectCredential: 'environment',
  proxyReason: 'unverified-installation-or-project',
  command, executable,
  installation: { registry: 'npm', packageName: '@earendil-works/pi-coding-agent', binary: 'pi' },
  supportsAttachments: true,
  modelLimits,
  program({ context, env, home, remote, gateway }) {
    const { gemini, messages, model, url, chat, token, headers } = gateway;
    const dir = join(home, '.pi', 'agent');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const save = (file: string, data: unknown) =>
      writeFileSync(join(dir, file), JSON.stringify(data), { mode: 0o600 });
    save('models.json', {
      providers: { octo: {
        baseUrl: messages ? url.replace(/\/v1$/, '') : url, apiKey: gateway.direct ? '${OCTO_KEY}' : token, headers, api: gemini ? 'google-generative-ai' : messages ? 'anthropic-messages' : chat ? 'openai-completions' : 'openai-responses',
        models: [{ id: model, name: model, input: ['text', 'image'], ...modelLimits }],
      } },
    });
    save('settings.json', { retry: { enabled: false } });
    const mcp = agentDocsMcpConnection(context.platformToolEnvironment);
    save('mcp.json', { mcpServers: mcp ? { agent_manager: { ...mcp, exposure: 'direct' } } : {} });
    const hook = join(dir, 'approval.mjs');
    writeFileSync(hook, approval, { mode: 0o600 });
    return {
      ...client.launch(gateway, [
        '--mode', 'rpc', '--offline', '--no-approve', '--no-extensions', '-e', hook,
        ...(mcp ? ['-e', 'builtin:mcp'] : ['--no-mcp']),
        '--provider', 'octo', '--model', model, '--session-id', remote ?? context.nativeId!,
      ], { ...env, PI_CODING_AGENT_DIR: dir }),
      codec: piCodec(),
    };
  },
  async start(rpc, { remote, context, gateway }) {
    const state = await rpc.call('get_state', {});
    if (!state.sessionId || state.sessionId !== (remote ?? context.nativeId) ||
        state.model?.provider !== 'octo' || state.model.id !== gateway.model)
      throw Error('Pi 会话或模型不匹配');
    const { commands } = await rpc.call('get_commands', {});
    if (!commands?.some((command: { name: string }) => command.name === 'octo-approval'))
      throw Error('Pi 工具审批未就绪');
    return state.sessionId;
  },
  receive(events, method, data, id) {
    if (method === 'message_update') {
      const delta = data.assistantMessageEvent;
      if (delta?.type === 'text_delta' && typeof delta.delta === 'string') events.text(delta.delta);
    } else if (method === 'message_end' && data.message?.role === 'assistant') {
      if (data.message.stopReason === 'error') events.error('Pi 未能完成请求，请检查模型和工具配置');
    } else if (['tool_execution_start', 'tool_execution_update', 'tool_execution_end'].includes(method)) {
      events.activity(data.toolCallId, {
        name: data.toolName,
        input: data.args,
        result: toolText((data.result ?? data.partialResult)?.content),
        status: method !== 'tool_execution_end' ? 'running' : data.isError ? 'failed' : 'completed',
      });
    } else if (method === 'extension_ui_request' && id !== undefined) {
      const title = activityLabelPreview(data.title);
      if (data.method === 'confirm') {
        events.ask(id, {
          card: { kind: 'command', title: title || '请求操作权限', detail: activityResultPreview(data.message) ?? '' },
          answer: value => ({ confirmed: decision(value) === 'accept' }),
        });
      } else if (['input', 'select', 'editor'].includes(data.method)) {
        const questions = conversationQuestions([{
          id: 'q', question: title, options: data.options?.map((label: string) => ({ label })),
        }]);
        if (!questions) return false;
        events.ask(id, {
          card: { kind: 'question', title: 'Agent 需要你的回答', detail: '', questions },
          answer: value => ({ value: value.answers.q.answers[0] }),
        });
      } else return false;
    }
    return true;
  },
  submit(rpc, _sessionId, message, images) {
    let accept!: () => void;
    const receipt = new Promise<void>(resolve => { accept = resolve; });
    const finished = rpc.call('prompt', { message, images: images.length ? images : undefined }, 3600000, accept).then(result => {
      if (result.aborted) throw Error('已停止');
    });
    return { accepted: Promise.race([receipt, finished]), finished };
  },
  async steer(rpc, message, images, accept) {
    const result = await rpc.call('steer', { message, images: images.length ? images : undefined }, 10000, accept);
    if (result.rejected) throw new AgentSubmissionError('Pi 未接受本轮追问，消息尚未提交', 'rejected');
  },
  cancel(rpc) {
    // An aborted run must not carry unconsumed instructions into the next one.
    rpc.send({ method: 'clear_queue' });
    rpc.send({ method: 'abort' });
  },
};
