import { capabilities, requireNative, type AgentDefinition } from '../types.js';
import { deleteTranscript, readHistory } from './transcript.js';
import {
  AntigravityError,
  antigravityCommand,
  assertAntigravityCommand,
} from './protocol.js';
import {
  antigravityUserMessageId,
  applyAntigravityControls,
  createAntigravitySession,
  discardAntigravity,
  drainAntigravity,
  ensureAntigravitySession,
  interruptAntigravity,
  observeAntigravity,
  readAntigravityControls,
  readAntigravityRuntime,
  releaseAntigravity,
  stopAntigravityTurn,
  subscribeAntigravityRuntime,
  validateAntigravityControls,
} from './runtime.js';
import { inspectAntigravity } from './management.js';

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const antigravityAdapter: AgentDefinition = {
  descriptor: {
    sessionHost: 'managed',
    id: 'antigravity',
    label: 'Antigravity',
    presentation: { icon: 'agent', order: 30, color: '#1A73E8' },
    capabilities: capabilities([
      'history',
      'runtime',
      'input',
      'stream',
      'controls',
      'model',
      'effort',
      'newConversation',
      'interrupt',
      'stopTurn',
      'questions',
      'launch',
      'resume',
    ]),
  },
  identity: {
    read: session => session.native_session_id ?? null,
    purgeHistory: async context => {
      if (context.nativeId) await deleteTranscript(context.nativeId);
    },
  },
  history: {
    read: (context, query) => readHistory(context.nativeId, query),
  },
  runtime: {
    read: context => readAntigravityRuntime(context.nativeId),
    subscribe: (context, changed) => context.nativeId ? subscribeAntigravityRuntime(context.nativeId, changed) : () => {},
  },
  input: {
    supportsClientIdentity: true,
    supportsInitialClientIdentity: true,
    messageId: clientId => USER_ID.test(clientId) ? antigravityUserMessageId(clientId, clientId) : undefined,
    submit: async (context, text, clientId, attachments) => {
      if (attachments?.length) throw new AntigravityError('当前 Antigravity 适配器只接收文本。', 'rejected');
      const nativeId = requireNative(context);
      if (!context.projectPath) throw new AntigravityError('Antigravity 会话缺少项目目录。', 'rejected');
      const session = await ensureAntigravitySession(nativeId, context.projectPath);
      return session.submit(text, clientId);
    },
  },
  stream: {
    scope: context => context.projectPath || '',
    seed: async context => {
      const page = await readHistory(context.nativeId, { limit: 80 });
      return { messages: page.messages, generation: page.generation };
    },
    observe: observeAntigravity,
  },
  controls: {
    read: context => readAntigravityControls(requireNative(context)),
    validate: (context, value) => validateAntigravityControls(requireNative(context), value),
    apply: async (context, value) => {
      if (!context.projectPath) throw new AntigravityError('Antigravity 会话缺少项目目录。', 'rejected');
      return applyAntigravityControls(requireNative(context), context.projectPath, value);
    },
  },
  lifecycle: {
    supportsFreshModel: true,
    drainForShutdown: async () => { await drainAntigravity(); },
    preflight: async () => {
      await assertAntigravityCommand(antigravityCommand().command);
      return null;
    },
    bind: async () => {},
    prepareFresh: async (context, preference) => {
      if (!context.projectPath) throw new AntigravityError('Antigravity 会话缺少项目目录。', 'rejected');
      const session = await createAntigravitySession(context.projectPath);
      if (preference?.model) {
        await session.setOption('model', preference.model);
        if (preference.effort) await session.setOption('thought_level', preference.effort);
      }
      return session.nativeId;
    },
    discardFresh: context => discardAntigravity(context.nativeId),
    release: context => releaseAntigravity(context.nativeId),
    interrupt: context => interruptAntigravity(context.nativeId),
    stopTurn: (context, turnId) => stopAntigravityTurn(requireNative(context), turnId),
  },
  launch: {
    supportsInitialClientId: true,
    prepare: async (context, task, resume, initialClientId) => {
      if (!context.projectPath) throw new AntigravityError('Antigravity 会话缺少项目目录。', 'rejected');
      if (resume) {
        if (!context.nativeId) throw new AntigravityError('没有可恢复的 Antigravity 会话。', 'rejected');
        await ensureAntigravitySession(context.nativeId, context.projectPath);
        return { nativeId: context.nativeId, sessionHost: 'managed' };
      }
      const session = await createAntigravitySession(context.projectPath);
      if (task.trim()) {
        await session.submit(task, initialClientId);
        const initialMessageId = initialClientId && USER_ID.test(initialClientId)
          ? antigravityUserMessageId(initialClientId, initialClientId)
          : undefined;
        return { nativeId: session.nativeId, sessionHost: 'managed', ...(initialMessageId ? { initialMessageId } : {}) };
      }
      return { nativeId: session.nativeId, sessionHost: 'managed' };
    },
    ready: async () => {},
  },
  management: {
    inspect: () => inspectAntigravity(),
  },
};
