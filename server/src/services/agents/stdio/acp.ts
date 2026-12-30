import { agentDocsMcpConnection } from '../../agent-docs-mcp.js';
import { conversationQuestions } from '../../conversation-interactions.js';
import { decision, toolText, type Driver, type Interaction } from './protocol.js';
import type { Json, Rpc } from './rpc.js';

function form(params: Json): Interaction | undefined {
  const schema = params.requestedSchema;
  if (!schema?.properties || params.mode === 'url') return;
  const entries = Object.entries<Json>(schema.properties);
  if (entries.some(([, item]) => item.type !== 'string')) return;
  const questions = conversationQuestions(
    entries.map(([id, field]) => ({
      id,
      question: field.description || field.title || params.message || id,
      options: field.enum?.map((label: string) => ({ label })),
    })),
  );
  if (questions)
    return {
      card: { kind: 'question', title: 'Agent 需要你的回答', detail: params.message || '', questions },
      answer: (value) => ({
        action: 'accept',
        content: Object.fromEntries(questions.map((q) => [q.id, value.answers[q.id].answers[0]])),
      }),
    };
}

type AcpProfile = {
  modelId?: (id: string) => string;
  load?: boolean;
  name?: string;
  cwd?: (path: string) => string;
  mcpUrl?: string;
  elicitation?: boolean;
};
export function acp({modelId, load, name, mcpUrl, elicitation, cwd}: AcpProfile): Omit<Driver, 'program'> {
  const imageInputs = new WeakSet<Rpc>();
  return {
    canSendImages: rpc => imageInputs.has(rpc),
    async start(rpc, { context, remote, gateway }) {
      const hello = await rpc.call('initialize', {
        protocolVersion: 1,
        clientCapabilities: elicitation ? { elicitation: { form: {} } } : {},
      });
      if (name && hello.agentInfo?.name !== name) throw Error('ACP 引擎身份不匹配');
      if (hello.agentCapabilities?.promptCapabilities?.image) imageInputs.add(rpc);
      const canResume = load
        ? hello.agentCapabilities?.loadSession
        : hello.agentCapabilities?.sessionCapabilities?.resume;
      if (hello.protocolVersion !== 1 || !canResume)
        throw Error('当前 ACP 版本缺少会话续接能力');
      const mcp = agentDocsMcpConnection(context.platformToolEnvironment);
      if (mcp && !hello.agentCapabilities.mcpCapabilities?.http) throw Error('Agent 不支持平台 HTTP MCP');
      const params = {
        cwd: cwd ? cwd(context.projectPath!) : context.projectPath,
        mcpServers: mcp
          ? [
              {
                type: 'http',
                name: 'agent_manager',
                url: mcpUrl ?? mcp.url,
                headers: mcpUrl ? [] : Object.entries(mcp.headers).map(([name, value]) => ({ name, value })),
              },
            ]
          : [],
      };
      const result = remote
        ? await rpc.call(load ? 'session/load' : 'session/resume', { ...params, sessionId: remote })
        : await rpc.call('session/new', params);
      const id = remote ?? result.sessionId;
      if (typeof id !== 'string' || !id || id.length > 2048) throw Error('ACP 未返回会话标识');
      const model = result.configOptions?.find((option: Json) => option.id === 'model');
      if (modelId && model && model.currentValue !== modelId(gateway.model))
        await rpc.call('session/set_config_option', {
          sessionId: id,
          configId: 'model',
          value: modelId(gateway.model),
        });
      return id;
    },
    receive(events, method, p, id, remote) {
      if (!remote || p.sessionId !== remote) return false;
      if (method === 'session/update') {
        const u = p.update;
        if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text')
          events.text(u.content.text);
        if (u?.sessionUpdate === 'tool_call' || u?.sessionUpdate === 'tool_call_update') {
          const blocks = Array.isArray(u.content)
            ? u.content.map((item: Json) => item?.type === 'content' ? item.content : item)
            : [];
          const output = u.rawOutput;
          events.activity(u.toolCallId, {
            name: u.kind === 'execute' && typeof u.rawInput?.command === 'string' ? 'bash' : u.title,
            input: u.rawInput ?? undefined,
            status: u.status === 'completed' || u.status === 'failed' ? u.status : 'running',
            result: toolText(blocks) ?? (typeof output === 'string' ? output : output?.error ?? output?.output),
          });
        }
        return true;
      }
      if (id !== undefined && method === 'session/request_permission') {
        const options: Json[] = p.options ?? [];
        events.ask(id, {
          card: {
            kind: 'command',
            title: '请求操作权限',
            detail: String(p.toolCall?.title || '工具调用').slice(0, 4000),
          },
          answer: (value) => {
            const choice = decision(value);
            const option =
              choice === 'cancel'
                ? undefined
                : options.find((o) => o.kind === (choice === 'accept' ? 'allow_once' : 'reject_once'));
            if (choice === 'accept' && !option) throw Error('该操作不支持单次授权');
            return {
              outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' },
            };
          },
        });
        return true;
      }
      if (elicitation && id !== undefined && method === 'elicitation/create') {
        const question = form(p);
        if (!question) return false;
        events.ask(id, question);
        return true;
      }
      return false;
    },
    submit(rpc, sessionId, text, images) {
      return {
        finished: rpc
          .call('session/prompt', { sessionId, prompt: [{ type: 'text', text }, ...images] }, 3600000)
          .then((result) => {
            if (result.stopReason === 'cancelled') throw Error('已停止');
            if (result.stopReason !== 'end_turn') throw Error('Agent 未正常完成');
          }),
      };
    },
    cancel(rpc, sessionId) {
      rpc.send({ method: 'session/cancel', params: { sessionId } });
    },
  };
}
