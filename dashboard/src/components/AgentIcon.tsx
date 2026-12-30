import { Bot, Feather } from 'lucide-react';
import { ClaudeIcon, CodexIcon, DeepSeekIcon, OpenCodeIcon, PiIcon } from './CliIcons';
import { sessionAgent } from '../lib/agents';
import type { Session } from '../lib/api';

const icons = new Map<string, typeof CodexIcon | typeof Feather>([
  ['codex', CodexIcon], ['claude', ClaudeIcon], ['pi', PiIcon],
  ['deepseek', DeepSeekIcon], ['opencode', OpenCodeIcon], ['freehand', Feather],
]);

export function AgentIcon({ session, className }: { session: Partial<Session>; className?: string }) {
  const agent = sessionAgent(session);
  const {icon, color} = agent.presentation;
  // Cached descriptors from older servers use the generic icon key.
  const key = icon === 'agent' ? agent.id : icon;
  const Icon = icons.get(key) ?? Bot;
  return <Icon className={className} data-agent-icon={key} style={{color}} aria-hidden="true"/>;
}
