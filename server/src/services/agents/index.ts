/** Application composition root. Native implementations are selected here. */
import { registerAgent } from './registry.js';
import { codexAdapter } from './codex/adapter.js';
import { claudeAdapter } from './claude/adapter.js';
export * from './registry.js';
export type * from './types.js';
import { modelAccounts } from './model-accounts.js';
export { modelAccounts };
import { stdioAdapter } from './stdio/adapter.js';
import { deepSeek } from './deepseek/driver.js';
import { freehand } from './freehand/driver.js';
import { pi } from './pi/driver.js';
import { openCode } from './opencode/driver.js';
registerAgent(codexAdapter);
registerAgent(claudeAdapter);
registerAgent(stdioAdapter('opencode', 'openCode', '#2563eb', openCode, modelAccounts));
registerAgent(stdioAdapter('deepseek', 'dsh', '#4d6bfe', deepSeek, modelAccounts));
registerAgent(stdioAdapter('pi', 'Pi', '#0d9488', pi, modelAccounts));
registerAgent(stdioAdapter('freehand', 'Freehand', '#7c3aed', freehand, modelAccounts));
