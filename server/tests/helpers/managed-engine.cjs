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
    const tool = (failed) => {
      const name = 'agent_manager_agents';
      const args = { action: 'list', token: 'hidden-input' };
      const text = failed ? 'Permission denied' : 'Project agents';
      const native = (type, data) => send({ method: 'session.event', params: { sessionId, event: { type, data } } });
      if (sdk) {
        native('tool/call', { callId: 'one', name, arguments: JSON.stringify(args) });
        native('tool/result', { message: { toolCallId: 'one', toolName: name, isError: failed,
          content: [{ type: 'text', text }, { type: 'image', data: 'hidden-data' }] } });
      } else {
        update({ sessionUpdate: 'tool_call', toolCallId: 'one', title: name, status: 'pending', rawInput: {} });
        const patch = (fields) => update({ sessionUpdate: 'tool_call_update', toolCallId: 'one', ...fields });
        patch({ status: 'in_progress', rawInput: args });
        patch(failed
          ? { status: 'failed', rawOutput: { error: text, metadata: 'hidden-data' } }
          : { status: 'completed', title: 'summary', content: [
              { type: 'content', content: { type: 'text', text } },
              { type: 'content', content: { type: 'image', data: 'hidden-data' } },
            ] });
        patch({ locations: [] });
      }
    };
    if (mode === 'progress' || mode === 'tool-failure') {
      output('prelude');
      tool(mode === 'tool-failure');
    }
    const ordinary =
      mode === '1'
        ? 'first reply'
        : mode === '在不在啊'
          ? 'second reply'
          : mode === 'post-reset'
            ? 'fresh answer'
            : undefined;
    if (mode === 'meter' || ['model', 'stream', 'reject'].includes(mode) || ordinary) {
      const target = sdk
        ? JSON.parse(require('node:fs').readFileSync(process.env.DSH_HOME + '/cordis.patch.yml'))
            .find((entry) => entry.id === 'llm-pi-ai').config.providers.octo
        : JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider.octo.options;
      const key = sdk ? process.env.OCTO_KEY : target.apiKey;
      const model = sdk
        ? target.models[0].id
        : JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).model.slice(5);
      if (mode === 'model') return finish(model);
      const call = () =>
        fetch(target.baseURL + '/responses', {
          method: 'POST',
          headers: { Authorization: 'Bearer ' + key },
          body: JSON.stringify({
            model,
            stream: true,
            tools: [{ type: 'function', name: 'read' }],
            test: mode,
          }),
        }).then(async (r) => {
          if (sdk || mode !== 'stream') return r.text();
          let pending = '';
          for await (const text of r.body.pipeThrough(new TextDecoderStream())) {
            const frames = (pending + text).split('\n\n');
            pending = frames.pop();
            for (const frame of frames) {
              if (!frame.startsWith('data: {')) continue;
              const event = JSON.parse(frame.slice(5));
              if (event.type === 'response.output_text.delta') output(event.delta);
            }
          }
        });
      if (mode === 'stream' || mode === 'reject')
        return call().then(() => {
          if (mode === 'reject')
            return send({ id: turn, error: { code: -32000, message: 'private upstream' } });
          if (sdk) finish('首段追加完毕');
          else send({ id: turn, result: { stopReason: 'end_turn' } });
        });
      if (ordinary) return model === 'fixture' ? finish(ordinary) : call().then(() => finish(ordinary));
      return call()
        .then(() => {
          tool(true);
          return call();
        })
        .then(() => finish('measured'));
    }
    finish('done');
  });
