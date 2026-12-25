import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const statePath = process.env.AGY_FAKE_STATE;
let state = { sessions: {}, events: [] };
if (statePath) {
  try { state = JSON.parse(readFileSync(statePath, 'utf8')); }
  catch { /* A new fake state starts empty. */ }
}

function save() {
  if (!statePath) return;
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state));
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function defaultOptions() {
  return [
    {
      id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-test',
      options: [
        { value: 'gemini-test', name: 'Gemini Test' },
        { value: 'gemini-other', name: 'Gemini Other' },
      ],
    },
    {
      id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'low',
      options: [
        { value: 'none', name: 'None' },
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
    {
      id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default',
      options: [
        { value: 'default', name: 'Default' },
        { value: 'accept-edits', name: 'Accept edits' },
        { value: 'auto', name: 'Auto' },
        { value: 'plan', name: 'Plan' },
      ],
    },
  ];
}

let nextPermission = 1;
const permissionWaiters = new Map();

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(code === -32002 ? { data: { sessionId: message } } : {}) } });
}

function update(sessionId, body) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: body } });
}

async function handle(message) {
  state.events.push(message.method);
  save();
  if (message.method === 'initialize') {
    if (process.env.AGY_FAKE_AUTH === 'missing') {
      fail(message.id, -32000, 'Authentication required');
      return;
    }
    send({
      jsonrpc: '2.0',
      id: message.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        authMethods: [],
      },
    });
    return;
  }
  if (message.method === 'session/new') {
    const id = `sess-${Object.keys(state.sessions).length + 1}`;
    state.sessions[id] = { cwd: message.params.cwd, messages: [], options: defaultOptions(), prompts: 0, cancels: 0, configSets: [], permissions: [] };
    save();
    send({ jsonrpc: '2.0', id: message.id, result: { sessionId: id, configOptions: state.sessions[id].options } });
    return;
  }
  if (message.method === 'session/resume' || message.method === 'session/load') {
    const session = state.sessions[message.params.sessionId];
    if (!session) {
      fail(message.id, -32002, 'Session not found');
      return;
    }
    if (message.method === 'session/load') {
      for (const item of session.messages) {
        update(message.params.sessionId, {
          sessionUpdate: item.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
          messageId: `${item.role}-${session.messages.indexOf(item)}`,
          content: { type: 'text', text: item.text },
        });
      }
    }
    send({ jsonrpc: '2.0', id: message.id, result: { configOptions: session.options } });
    return;
  }
  if (message.method === 'session/set_config_option') {
    const session = state.sessions[message.params.sessionId];
    if (!session) {
      fail(message.id, -32002, 'Session not found');
      return;
    }
    const option = session.options.find(item => item.id === message.params.configId);
    if (!option || !option.options.some(choice => choice.value === message.params.value)) {
      fail(message.id, -32602, 'Invalid config option');
      return;
    }
    option.currentValue = message.params.value;
    session.configSets.push(message.params.configId);
    save();
    send({ jsonrpc: '2.0', id: message.id, result: { configOptions: session.options } });
    return;
  }
  if (message.method === 'session/cancel') {
    const session = state.sessions[message.params.sessionId];
    if (!session) return;
    session.cancels += 1;
    session.cancelRequested = true;
    session._cancel?.();
    save();
    return;
  }
  if (message.method === 'session/prompt') {
    const session = state.sessions[message.params.sessionId];
    if (!session) {
      fail(message.id, -32002, 'Session not found');
      return;
    }
    const text = (message.params.prompt ?? []).map(block => block.text || '').join('');
    if (text.includes('无效')) {
      fail(message.id, -32602, 'Invalid prompt');
      return;
    }
    session.prompts += 1;
    session.messages.push({ role: 'user', text });
    session.cancelRequested = false;
    save();
    update(message.params.sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先看一下' } });
    if (text.includes('等待')) {
      const cancelled = await new Promise(resolve => {
        if (session.cancelRequested) { resolve(true); return; }
        const timer = setTimeout(() => resolve(false), 8000);
        session._cancel = () => { clearTimeout(timer); resolve(true); };
      });
      send({ jsonrpc: '2.0', id: message.id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
      return;
    }
    update(message.params.sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: '查看文件',
      name: 'read_file',
      kind: 'read',
      status: 'pending',
      rawInput: { path: 'README.md' },
    });
    if (text.includes('需要确认')) {
      const permissionId = nextPermission++;
      send({
        jsonrpc: '2.0',
        id: permissionId,
        method: 'session/request_permission',
        params: {
          sessionId: message.params.sessionId,
          toolCall: { toolCallId: 'call-1', title: '修改 README.md', kind: 'edit', rawInput: { path: 'README.md' } },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      const response = await new Promise(resolve => { permissionWaiters.set(permissionId, resolve); });
      const optionId = response.result?.outcome?.optionId ?? response.result?.outcome?.outcome;
      session.permissions.push(optionId);
      const allowed = optionId === 'allow-once';
      update(message.params.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: allowed ? 'completed' : 'failed' });
      const reply = allowed ? '已执行' : '已拒绝';
      update(message.params.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `agent-${session.prompts}`, content: { type: 'text', text: reply } });
      session.messages.push({ role: 'assistant', text: reply });
      save();
      send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
      return;
    }
    update(message.params.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '文件很短' } }] });
    const reply = `收到：${text}`;
    update(message.params.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: `agent-${session.prompts}`, content: { type: 'text', text: reply } });
    session.messages.push({ role: 'assistant', text: reply });
    save();
    send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (message.id !== undefined) fail(message.id, -32601, 'Method not found');
}

const lines = createInterface({ input: process.stdin });
lines.on('line', line => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.method) {
    void handle(message);
    return;
  }
  const waiter = permissionWaiters.get(message.id);
  if (waiter) {
    permissionWaiters.delete(message.id);
    waiter(message);
  }
});
