const load = process.env.FAKE_ACP_LOAD && JSON.parse(process.env.FAKE_ACP_LOAD);
const pi = process.argv.includes('rpc');
const piConfig = pi && JSON.parse(require('node:fs').readFileSync(process.env.PI_CODING_AGENT_DIR + '/models.json')).providers.octo;
const piEvent = event => console.log(JSON.stringify(event));
const sdk = process.argv.includes('sdk');
const send = (frame) => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
let turn, sessionId;
const update = (update) => send({ method: 'session/update', params: { sessionId, update } });
function output(text) {
  if (pi) return piEvent({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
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
  if (pi) return piEvent({ type: 'agent_settled', aborted: false });
  send({ id: turn, result: sdk ? {} : { stopReason: 'end_turn' } });
}
let mode;
function promptMode(text, images = []) {
  if (!images.length) return inputMode(text);
  const image = images[0];
  if (images.length !== 1 || image.type !== 'image' || image.mimeType !== 'image/png' ||
      image.data !== 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' ||
      text.includes('shot.png')) return 'wrong image';
  if (text.endsWith('请查看附件。')) return 'image received';
  const file = text.split('看图\n\n附件：\n- note.txt: ')[1];
  return file && require('node:fs').readFileSync(file, 'utf8') === 'fixture note' ? 'image and file received' : 'wrong file';
}
function inputMode(text) {
  const last = text.split('\n').at(-1);
  if (last === 'check-import') return text.includes('source-question') ? 'imported' : 'missing';
  return last;
}
require('node:readline')
  .createInterface({ input: process.stdin })
  .on('line', (line) => {
    const record = JSON.parse(line);
    if (pi) {
      const { type, id } = record;
      const reply = data => piEvent({ type: 'response', id, command: type, success: true, data });
      if (type === 'get_state') return reply({
        sessionId: process.argv[process.argv.indexOf('--session-id') + 1],
        model: { provider: 'octo', id: piConfig.models[0].id },
      });
      if (type === 'get_commands') return reply({ commands: [{ name: 'octo-approval' }] });
      if (type === 'abort') return piEvent({ type: 'agent_settled', aborted: true });
      if (type === 'extension_ui_response') return finish(record.value || (record.confirmed ? 'approved' : 'denied'));
      if (type === 'clear_queue') return reply({});
      if (type === 'steer') {
        if (record.message === 'refuse') return piEvent({ type: 'response', id, command: type, success: false });
        if (record.message === 'lost-steer') process.exit(5);
        if (record.message === 'late') finish('original');
        reply({ disposition: 'queued' });
        if (record.message === 'hold' || record.message === 'late') return;
        if (record.images) return finish(promptMode(record.message, record.images));
        return finish('received ' + record.message);
      }
      if (type !== 'prompt') process.exit(7);
      mode = promptMode(record.message, record.images);
      if (mode === 'lost') process.exit(5);
      reply({ disposition: 'started' });
      if (mode === 'partial') return output('working');
      if (mode === 'ask' || mode === 'approve')
        return piEvent({ type: 'extension_ui_request', id: 'one', method: mode === 'ask' ? 'input' : 'confirm', title: 'Which?' });
      record.method = 'session/wait';
    }
    const { method, id, params: p, result } = record;
    if (method === 'initialize')
      return send({
        id,
        result: load ? {protocolVersion: 1, agentInfo:{name:'freehand'},
          agentCapabilities: {loadSession:true, promptCapabilities:{image:true}, mcpCapabilities:{http:true}}} : sdk
          ? { serverInfo: { name: 'deepseek-harness-sdk-runtime' } }
          : {
              protocolVersion: 1,
              agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true } },
            },
      });
    if (!method)
      return finish(
        result.outcome === 'allowed-once' || result.outcome?.optionId === 'once'
          ? 'approved'
          : result.content?.q || result.answers?.[0].custom || 'denied',
      );
    if (load && method === 'session/resume') process.exit(4);
    if (load && method === 'session/load') {
      if (p.sessionId !== 'opaque/remote:1' || p.mcpServers.some(s=>s.headers.length)) process.exit(4);
      sessionId = p.sessionId;
      output('replayed text must stay private');
      update({sessionUpdate:'tool_call',toolCallId:'replayed',title:'replayed tool',rawInput:{}});
      return send({id,result:{}});
    }
    if (method === 'session/new') return send({ id, result: { sessionId: 'opaque/remote:1' } });
    if (method === 'session/resume' && !sdk && p.sessionId !== 'opaque/remote:1') process.exit(4);
    if (method === 'session/cancel') return send({ id: turn, result: { stopReason: 'cancelled' } });
    if (load && method === '_octoally/steer') {
      if (!turn || p.sessionId !== sessionId || p.promptId !== turn) process.exit(6);
      const [body, ...images] = p.prompt;
      if (body.text === 'lost-steer') process.exit(5);
      if (body.text === 'late') finish('original');
      send({ id, result: { disposition: body.text === 'refuse' ? 'rejected' : 'queued' } });
      if (['refuse', 'hold', 'late'].includes(body.text)) return;
      return finish(images.length ? promptMode(body.text, images) : 'received ' + body.text);
    }
    if (method === 'session/prompt') {
      sessionId = p.sessionId;
      const [body, ...images] = sdk ? p.contentBlocks : p.prompt;
      mode = promptMode(body.text, images);
      if (sdk && mode === 'lost') return process.exit(5);
      if (sdk) return send({ id, result: { messageId: 'receipt' } });
    } else if (method !== 'session/wait') return send({ id, result: {} });
    turn = id;
    if (load && mode === 'partial') return output('working');
    if (mode === 'image received' || mode === 'image and file received') return finish(mode);
    if (mode === 'imported' || mode === 'missing') return finish(mode);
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
      const name = mode.startsWith('shell') ? 'bash' : 'agent_manager_agents';
      const args = mode.startsWith('shell') ? { command: 'printf start --token hidden-input ' + 'x'.repeat(1500) + ' verify-full-command ' + 'y'.repeat(1500) + ' end', cwd: '/work' } : { action: 'list', token: 'hidden-input' };
      const text = failed ? 'Permission denied' : 'Project agents';
      const native = (type, data) => send({ method: 'session.event', params: { sessionId, event: { type, data } } });
      if (pi) {
        const tool = { toolName: name, toolCallId: 'one' };
        piEvent({ ...tool, type: 'tool_execution_start', args });
        piEvent({ ...tool, type: 'tool_execution_update', partialResult: { content: [{ type: 'text', text: 'loading' }] } });
        piEvent({ ...tool, type: 'tool_execution_end', isError: failed,
          result: { content: [{ type: 'text', text }], details: 'hidden-data' } });
        piEvent({ type: 'agent_end' });
      } else if (sdk) {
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
    if (mode === 'shell' || mode === 'progress' || mode === 'tool-failure') {
      output('prelude');
      tool(mode === 'tool-failure');
    }
    const ordinary =
      mode === '1'
        ? 'first reply'
        : mode === '在不在啊'
          ? 'second reply'
          : mode === 'brief check' ? 'brief answer'
          : mode === 'post-reset'
            ? 'fresh answer'
            : undefined;
    if (mode === 'shell-meter' || mode === 'meter' || ['model', 'stream', 'reject'].includes(mode) || ordinary) {
      const target = load || (pi ? piConfig : sdk
        ? JSON.parse(require('node:fs').readFileSync(process.env.DSH_HOME + '/cordis.patch.yml'))
            .find((entry) => entry.id === 'llm-pi-ai').config.providers.octo
        : JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).provider.octo.options);
      const key = sdk ? process.env.OCTO_KEY : target.apiKey;
      const model = load ? load.model : sdk || pi
        ? target.models[0].id
        : JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).model.slice(5);
      if (mode === 'model') return finish(model);
      const call = () =>
        fetch((target.baseURL ?? target.baseUrl) + '/responses', {
          method: 'POST',
          headers: { ...target.headers, Authorization: 'Bearer ' + key },
          body: JSON.stringify({
            model,
            stream: true,
            instructions: 'native instructions ' + mode + ' token=hide-me',
            input: [{ role: 'user', content: 'not a system instruction' }],
            tools: [{ type: 'function', name: 'read' }, { type: 'function', name: 'write' }],
            test: mode,
            fixtureWindow: load?.contextWindow,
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
          if (pi) {
            if (mode === 'reject') piEvent({ type: 'message_end', message: { role: 'assistant', stopReason: 'error' } });
            return piEvent({ type: 'agent_settled', aborted: false });
          }
          if (mode === 'reject')
            return send({ id: turn, error: { code: -32000, message: 'private upstream' } });
          if (sdk) finish('首段追加完毕');
          else send({ id: turn, result: { stopReason: 'end_turn' } });
        });
      if (ordinary) return model === 'fixture' ? finish(ordinary) : call().then(() => finish(ordinary));
      return call()
        .then(() => {
          if (mode === 'shell-meter') output('正在检查文件');
          tool(true);
          return call();
        })
        .then(() => finish('measured'));
    }
    finish('done');
  });
