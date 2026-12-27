const sdk = process.argv.includes('sdk');
const send = (frame) => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
let turn, sessionId;
const update = (update) => send({ method: 'session/update', params: { sessionId, update } });
function output(text) {
  if (sdk) {
    send({
      method: 'session.event',
      params: {
        sessionId,
        event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } },
      },
    });
  } else update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
}
function finish(text) {
  output(text);
  send({ id: turn, result: sdk ? {} : { stopReason: 'end_turn' } });
}
let mode;
require('node:readline')
  .createInterface({ input: process.stdin })
  .on('line', (line) => {
    const { method, id, params: p, result } = JSON.parse(line);
    if (method === 'initialize')
      return send({
        id,
        result: sdk
          ? { serverInfo: { name: 'deepseek-harness-sdk-runtime' } }
          : {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } },
            },
      });
    if (!method)
      return finish(
        result.outcome === 'allowed-once' || result.outcome?.optionId === 'once'
          ? 'approved'
          : result.content?.q || result.answers?.[0].custom || 'denied',
      );
    if (method === 'session/new') return send({ id, result: { sessionId: 'opaque/remote:1' } });
    if (method === 'session/resume' && !sdk && p.sessionId !== 'opaque/remote:1') process.exit(4);
    if (method === 'session/cancel') return send({ id: turn, result: { stopReason: 'cancelled' } });
    if (method === 'session/prompt') {
      sessionId = p.sessionId;
      mode = (p.prompt ?? p.contentBlocks)[0].text.split('\n').at(-1);
      if (sdk && mode === 'lost') return process.exit(5);
      if (sdk) return send({ id, result: { messageId: 'receipt' } });
    } else if (method !== 'session/wait') return send({ id, result: {} });
    turn = id;
    if (mode === 'wait') return;
    if (mode === 'crash') return process.exit(3);
    if (mode === 'approve')
      return send({
        id: 100,
        method: sdk ? 'approval/request' : 'session/request_permission',
        params: {
          sessionId,
          toolName: 'read',
          toolCall: { title: 'read' },
          options: [{ kind: 'allow_once', optionId: 'once' }],
        },
      });
    if (mode === 'ask' && !sdk)
      return send({
        id: 101,
        method: 'elicitation/create',
        params: { sessionId, requestedSchema: { properties: { q: { type: 'string', title: 'Which?' } } } },
      });
    if (mode === 'ask')
      return send({
        id: 101,
        method: 'user-question/ask',
        params: { sessionId, questions: [{ id: 'q', question: 'Which?' }] },
      });
    if (mode === 'progress') {
      output('prelude');
      if (sdk)
        send({
          method: 'session.event',
          params: { sessionId, event: { type: 'tool/call', data: { callId: 'read', name: 'read' } } },
        });
      else update({ sessionUpdate: 'tool_call', toolCallId: 'read', title: 'read', status: 'in_progress' });
    }
    const ordinary =
      mode === '1'
        ? 'first reply'
        : mode === '在不在啊'
          ? 'second reply'
          : mode === 'post-reset'
            ? 'fresh answer'
            : undefined;
    if (mode === 'meter' || ordinary) {
      const target = sdk
        ? JSON.parse(require('node:fs').readFileSync(process.env.DSH_HOME + '/cordis.patch.yml'))[0].config
            .providers.octo
        : JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider.octo.options;
      const key = sdk ? process.env.OCTO_KEY : target.apiKey;
      const model = sdk
        ? target.models[0].id
        : JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).model.slice(5);
      const call = () =>
        fetch(target.baseURL + '/responses', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + key },
          body: JSON.stringify({ model, stream: true }),
        }).then((r) => r.text());
      if (ordinary) return model === 'fixture' ? finish(ordinary) : call().then(() => finish(ordinary));
      return call()
        .then(() => {
          if (sdk)
            send({
              method: 'session.event',
              params: { sessionId, event: { type: 'tool/call', data: { callId: 'read', name: 'read' } } },
            });
          else
            update({ sessionUpdate: 'tool_call', toolCallId: 'read', title: 'read', status: 'in_progress' });
          if (sdk)
            send({
              method: 'session.event',
              params: {
                sessionId,
                event: { type: 'tool/result', data: { message: { toolCallId: 'read', toolName: 'read' } } },
              },
            });
          else update({ sessionUpdate: 'tool_call_update', toolCallId: 'read', status: 'completed' });
          return call();
        })
        .then(() => finish('measured'));
    }
    finish('done');
  });
