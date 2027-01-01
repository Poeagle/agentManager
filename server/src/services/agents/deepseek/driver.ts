import { nodeClient } from '../stdio/node-client.js';
import { sessionExecutable } from '../management-store.js';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { agentDocsMcpConnection } from '../../agent-docs-mcp.js';
import { tabArtifactDirectory } from '../../tab-storage.js';
import { conversationQuestions } from '../../conversation-interactions.js';
import { decision, toolText, type Driver } from '../stdio/protocol.js';
import type { Json } from '../stdio/rpc.js';

// The SDK stdio profile uses the public dsh-sdk-protocol wire contract.
const modelLimits = { contextWindow: 128000, maxTokens: 8192 };

const { command, executable } = sessionExecutable('deepseek', () => process.env.AGENTMANAGER_DSH_BIN || 'dsh');
const client = nodeClient(command,'dsh','@deepseek-ai/dsh',['0.4.0-rc.1', '0.4.0-rc.2'],'lib/bin.js','node24');
export const deepSeek: Driver = {
  nativeMessages: true,
  nativeGemini: true,
  directClient: client.directClient,
  requiresOwnedProject: true,
  proxyReason: 'unverified-installation-or-project',
  command, executable,
  installation: { registry: 'npm', packageName: '@deepseek-ai/dsh', binary: 'dsh', nodeMajor: 24 },
  supportsAttachments: true,
  modelLimits,
  completedMessagesOnly: true,
  program({ env, home, context, gateway }) {
    const { gemini, messages, model, url, chat, token, headers } = gateway;
    const mcp = agentDocsMcpConnection(context.platformToolEnvironment);
    const servers = mcp
      ? {
          agent_manager: {
            transport: 'streamable-http',
            url: mcp.url,
            enabled: true,
            headers: { Authorization: 'Bearer ${credential:OCTO_MCP}' },
          },
        }
      : {};
    // Preserve the SDK's workspace policy. Only the platform-owned delivery
    // directory for this session is writable in addition to the project.
    const artifacts = context.session.id && tabArtifactDirectory(context.session.id, true);
    const profile = [
      ...(artifacts
        ? [
            {
              id: 'sandbox-policy',
              config: {
                mode: 'workspace-write',
                workspaceRoot: context.projectPath,
                additionalWritableRoots: [artifacts],
              },
            },
          ]
        : []),
      {
        id: 'llm-pi-ai',
        config: {
          providers: {
            octo: {
              apiKeyEnv: 'OCTO_KEY',
              api: gemini ? 'google-generative-ai' : messages ? 'anthropic-messages' : chat ? 'openai-completions' : 'openai-responses',
              baseURL: messages ? url.replace(/\/v1$/, '') : url,
              headers,
              models: [{ id: model, input: ['text', 'image'], ...modelLimits }],
              retryPolicy: { mode: 'normal', maxRetries: 0 },
            },
          },
        },
      },
      { id: 'mcp-manager', config: { servers } },
    ];
    writeFileSync(join(home, 'cordis.patch.yml'), JSON.stringify(profile), { mode: 0o600 });
    return client.launch(gateway,['--profile', 'sdk'], {
        ...env,
        DSH_HOME: home,
        OCTO_KEY: token,
        ...(mcp ? { OCTO_MCP: mcp.headers.Authorization.slice(7) } : {}),
    });
  },
  async start(rpc, { context, gateway, remote }) {
    const hello = await rpc.call('initialize', {
      cwd: context.projectPath,
      provider: 'octo',
      model: gateway.model,
      approvalRequests: true,
      capabilities: { userQuestions: true },
    });
    if (hello.serverInfo?.name !== 'deepseek-harness-sdk-runtime') throw Error('无效的 DeepSeek SDK 服务');
    const sessionId = remote ?? randomUUID();
    if (remote) await rpc.call('session/resume', { sessionId });
    await rpc.call('session/working-directory/get', { sessionId });
    return sessionId;
  },
  receive(events, method, p, id, remote) {
    if (!remote) return false;
    if (p.parentSessionId === remote && method.startsWith('subagent.')) {
      events.activity(p.childSessionId, { name: '子 agent', status: method === 'subagent.finished' ? 'completed' : 'running' });
      return true;
    }
    if (p.sessionId !== remote) return false;
    if (method === 'session.event') {
      const { type, data } = p.event;
      if (type === 'assistant/message') {
        events.text(
          (data.message.content ?? [])
            .filter((b: Json) => b.type === 'text')
            .map((b: Json) => b.text)
            .join(''),
        );
      } else if (type === 'tool/call') events.activity(data.callId, { name: data.name, input: data.arguments });
      else if (type === 'tool/result')
        events.activity(data.message.toolCallId, {
          name: data.message.toolName,
          status: data.message.isError ? 'failed' : 'completed',
          result: toolText(data.message.content) ?? data.error?.reason,
        });
      else if (type === 'turn/end' && data.reason?.kind === 'error')
        events.error(
          data.reason.error?.message?.includes('malformed server-sent event JSON')
            ? 'Provider 返回了无法解析的流式响应'
            : 'dsh 未完成本轮请求，请检查模型和工具配置',
        );
      return true;
    }
    if (method === 'user-question.cancelled') {
      events.cancelQuestion(p.requestId);
      return true;
    }
    if (id !== undefined && method === 'approval/request') {
      events.ask(id, {
        card: {
          kind: 'command',
          title: '请求操作权限',
          detail: [p.toolName, p.reason].filter(Boolean).join('\n').slice(0, 4000),
        },
        answer: (value) => ({
          outcome:
            decision(value) === 'accept'
              ? 'allowed-once'
              : value.decision === 'cancel'
                ? 'cancelled'
                : 'rejected',
        }),
      });
      return true;
    }
    if (id !== undefined && method === 'user-question/ask' && Array.isArray(p.questions)) {
      const questions = conversationQuestions(
        p.questions.map((q: Json) => ({
          ...q,
          question: [q.question, q.detail].filter(Boolean).join('\n'),
          isOther: !q.intent,
        })),
      );
      if (!questions) return false;
      events.ask(id, {
        requestId: p.requestId,
        card: { kind: 'question', title: 'Agent 需要你的回答', detail: '', questions },
        answer: (value) => ({
          answers: questions.map((q) => {
            const input = value.answers[q.id].answers[0];
            return q.options?.some((o) => o.label === input)
              ? { id: q.id, selected: [input] }
              : { id: q.id, selected: [], custom: input };
          }),
        }),
      });
      return true;
    }
    return false;
  },
  submit(rpc, sessionId, text, images) {
    const accepted = rpc
      .call('session/prompt', { sessionId, contentBlocks: [{ type: 'text', text }, ...images] })
      .then((r) => {
        if (!r.messageId) throw Error('SDK 缺少消息回执');
      });
    return { accepted, finished: accepted.then(() => rpc.call('session/wait', { sessionId }, 3600000)) };
  },
};
