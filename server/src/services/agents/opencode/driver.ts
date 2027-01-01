import { nodeClient } from '../stdio/node-client.js';
import { sessionExecutable } from '../management-store.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acp } from '../stdio/acp.js';
import type { Driver } from '../stdio/protocol.js';
const { command, executable } = sessionExecutable('opencode', () => process.env.AGENTMANAGER_OPENCODE_BIN || 'opencode');
const client = nodeClient(command, 'opencode', `opencode-${process.platform}-${process.arch}`, ['1.19.6'], 'bin/opencode', {
  wrapper: 'opencode-ai', bin: 'bin/opencode.exe',
});
export const openCode: Driver = {
  nativeMessages: true,
  nativeGemini: true,
  directClient: client.directClient,
  requiresOwnedProject: true,
  proxyReason: 'unverified-installation-or-project',
  command, executable,
  installation: { registry: 'npm', packageName: 'opencode-ai', binary: 'opencode' },
  supportsAttachments: true,
  ...acp({modelId: (id) => 'octo/' + id, elicitation: true}),
  program({ env, gateway }) {
    const { gemini, messages, chat, model, url, token, headers, direct } = gateway;
    // OpenCode also runs a background plugin install when default plugins
    // are disabled. Scope offline mode to its private config, never the project.
    const dir = join(env.XDG_CONFIG_HOME, 'opencode');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(join(dir, '.npmrc'), 'offline=true\n', { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const config = {
      // Bun loads the observer in-process. The config is inherited by tools,
      // so only the observer reads the key from the private startup pipe.
      ...(direct && { plugin: [client.observer] }),
      enabled_providers: ['octo'],
      model: 'octo/' + model,
      small_model: 'octo/' + model,
      // The platform owns the visible title. Avoid a second model request
      // competing with the first reply for the same provider slot.
      agent: { title: { disable: true } },
      provider: {
        octo: {
          name: 'OctoAlly',
          npm: gemini ? '@ai-sdk/google' : messages ? '@ai-sdk/anthropic' : chat ? '@ai-sdk/openai-compatible' : '@ai-sdk/openai',
          options: { baseURL: url, apiKey: direct ? 'managed' : token, headers },
          models: {
            [model]: {
              name: model,
              attachment: true,
              modalities: { input: ['text', 'image'], output: ['text'] },
              ...(!gemini && !messages && !chat && { options: { store: false } }),
            },
          },
        },
      },
      permission: 'ask',
      autoupdate: false,
      share: 'disabled',
    };
    return client.launch(gateway, ['acp'], {
      ...env,
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
    });
  },
};
