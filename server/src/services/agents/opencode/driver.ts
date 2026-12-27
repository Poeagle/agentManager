import { acp } from '../stdio/acp.js';
import type { Driver } from '../stdio/protocol.js';
export const openCode: Driver = {
  ...acp((id) => 'octo/' + id),
  program({ env, gateway: { chat, model, url, token } }) {
    const config = {
      enabled_providers: ['octo'],
      model: 'octo/' + model,
      small_model: 'octo/' + model,
      provider: {
        octo: {
          name: 'OctoAlly',
          npm: chat ? '@ai-sdk/openai-compatible' : '@ai-sdk/openai',
          options: { baseURL: url, apiKey: token },
          models: { [model]: { name: model } },
        },
      },
      permission: 'ask',
      autoupdate: false,
      share: 'disabled',
    };
    return {
      command: process.env.AGENTMANAGER_OPENCODE_BIN || 'opencode',
      args: ['acp'],
      env: {
        ...env,
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
      },
    };
  },
};
