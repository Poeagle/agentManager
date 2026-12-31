import {codexClient} from './codex/auxiliary.js';
import {claudeClient} from './claude/auxiliary.js';
export type {AiClientDiscovery} from './auxiliary.js';
export const auxiliaryClients = {codex:codexClient, claude:claudeClient};
export const clientKinds = Object.keys(auxiliaryClients) as Array<keyof typeof auxiliaryClients>;
