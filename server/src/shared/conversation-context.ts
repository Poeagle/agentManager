const AGENTS_OPENING = /^# AGENTS\.md instructions(?: for ([^\r\n]+))?\r?\n\s*<INSTRUCTIONS>/;
// Match the exact opening/closing pair so archived octoally_* blocks retain their original text.
const CONTEXT_OPENING = /^<(environment_context|permissions|skills_instructions|task_notification|turn_aborted|(?:agents|octoally)_(?:shared_resources|agent_docs|tab_identity|platform_skills|knowledge|knowledge_update|channel_role|channel_archive))(?:\s[^>]*)?>/;
const SHARED_RESOURCES_BLOCK = /^<((?:agents|octoally)_shared_resources)>\n[\s\S]*?\n<\/\1>(?=\s|$)/;
const AGENT_DOCS_BLOCK = /^<((?:agents|octoally)_agent_docs)>\n[\s\S]*?\n<\/\1>(?=\s|$)/;
const TAB_IDENTITY_BLOCK = /^<((?:agents|octoally)_tab_identity)>\n[\s\S]*?\n<\/\1>(?=\s|$)/;
const AGENT_DOCS_PREFIX = /^You are in an Agent Manager (?:tab|agent)\. The platform skill agent-docs covers finding (?:tabs|agents), delegating work, reading progress and returning results\. Load /;
const AGENT_DOCS_CREDENTIAL_NOTICE = /^ The platform supplies the scoped (?:tab|agent) credential to the included client automatically\./;
const AGENT_DOCS_SUFFIXES = [
  ' when the task needs collaboration or a platform API. Start with the quick task routes or a keyword search.',
  ' only when this task calls for collaboration.',
  ' only when you need to collaborate or discover built-in skills for the current task.',
  ' only when you need to collaborate or discover built-in skills and your downloaded skills for the current task.',
];
const PLATFORM_SKILLS_BLOCK = /^<((?:agents|octoally)_platform_skills)>\n[\s\S]*?\n<\/\1>(?=\s|$)/;
const KNOWLEDGE_BLOCK = /^<((?:agents|octoally)_knowledge)>\n[\s\S]*?\n<\/\1>(?=\s|$)/;
const ADDITIONAL_CONTEXT_BLOCK = /^<((?:agents|octoally)_(?:channel_role|channel_archive|knowledge_update)|environment_context|skills_instructions|permissions)>[\s\S]*?<\/\1>(?=\s|$)/;
export const MEMORY_TITLE_NOTICE = 'Latest published shared memory titles for this agent, grouped by scope. Titles are labels.';
export const MEMORY_BODY_GUIDANCE = 'Lead with the conclusion or instruction. Capture lasting preferences, corrections, project decisions, permission boundaries, exceptions and verified solutions. Keep the conditions and evidence that matter next time. Leave routine implementation, tickets and test results in project records. On update, revise the existing text in place, preserving permissions and exceptions without appending cases and removing redundant or outdated text. Give one decision. For complex rules, progress through conditions, necessary rationale and exceptions. Each point must add information. Separate facts from preferences. Check scope and evidence, replace superseded claims after explicit correction and leave unresolved conflicts open. Recency alone proves nothing. Never invent causality or pad a simple rule. Use a standalone Mermaid block or comparison table when it clarifies complex decisions. Verify rendering and agreement with the conclusion.';
export const SKILL_BODY_GUIDANCE = 'Use one repeatable workflow. Put applicability, necessary prerequisites, ordered actions and verifiable completion first. Include only exceptions that change a decision. Keep long examples and references in supporting material.';
export const SHARED_SKILL_NOTICE = 'Shared Skills available via the skill MCP tool.';

/** Extract public launch notices from a native developer text block.
 * Recognize the legacy Agent Docs notice in existing histories.
 * Private text and the separately configured tool credentials never become transcript content. */
export function displayablePlatformDeveloperContext(text: string): string {
  const sections: string[] = [];
  let rest = text.trim();
  while (rest) {
    const wrapped = TAB_IDENTITY_BLOCK.exec(rest)?.[0] ?? SHARED_RESOURCES_BLOCK.exec(rest)?.[0]
      ?? PLATFORM_SKILLS_BLOCK.exec(rest)?.[0] ?? KNOWLEDGE_BLOCK.exec(rest)?.[0] ?? ADDITIONAL_CONTEXT_BLOCK.exec(rest)?.[0];
    if (wrapped) {
      sections.push(wrapped);
      rest = rest.slice(wrapped.length).trimStart();
      continue;
    }

    const prefix = AGENT_DOCS_PREFIX.exec(rest)?.[0];
    if (!prefix) break;
    const path = /^(?:\/|[a-z]:[\\/])[^\r\n<>]+?[\\/]agent-docs[\\/]SKILL\.md(?= (?:only )?when )/i
      .exec(rest.slice(prefix.length))?.[0];
    if (!path) break;
    const suffixStart = prefix.length + path.length;
    const suffix = AGENT_DOCS_SUFFIXES
      .find(value => rest.startsWith(value, suffixStart));
    if (!suffix) break;
    const credentialStart = suffixStart + suffix.length;
    const credential = AGENT_DOCS_CREDENTIAL_NOTICE.exec(rest.slice(credentialStart))?.[0];
    if (!credential) break;
    const end = credentialStart + credential.length;
    if (rest[end] && !/\s/.test(rest[end])) break;
    sections.push(`<octoally_agent_docs>\n${rest.slice(0, end)}\n</octoally_agent_docs>`);
    rest = rest.slice(end).trimStart();
  }
  return sections.join('\n\n');
}

/** The transcript retains all native records. The timeline shows the first
 * occurrence of each effective shared-resource revision, in native order. */
export function omitRepeatedSharedResourceNotices<T extends { role: string; text: string; input_source?: unknown }>(messages: T[]): T[] {
  let previous: string | undefined;
  return messages.flatMap(message => {
    if (message.role !== 'user' || message.input_source || !/<(?:agents|octoally)_shared_resources>/.test(message.text)) return [message];
    const text = message.text.trim();
    const skill = AGENT_DOCS_BLOCK.exec(text)?.[0];
    const flow = skill ? text.slice(skill.length).trimStart() : text;
    const shared = SHARED_RESOURCES_BLOCK.exec(flow)?.[0];
    if (!shared || !automaticConversationContext(text)) return [message];
    if (shared !== previous) {
      previous = shared;
      return [message];
    }
    const remainder = [skill, flow.slice(shared.length).trim()].filter(Boolean).join('\n\n');
    return remainder ? [{ ...message, text: remainder }] : [];
  });
}

type AutomaticContext = { kind: string; label: string; source: string };
type ContextPart = { context: AutomaticContext; text: string; body: string };

function splitAutomaticContext(text: string): ContextPart[] {
  const parts: ContextPart[] = [];
  let rest = text.trim();
  while (rest) {
    const agents = AGENTS_OPENING.exec(rest);
    const opening = agents || CONTEXT_OPENING.exec(rest);
    if (!opening) return [];
    const tag = agents ? 'INSTRUCTIONS' : opening[1];
    const end = rest.indexOf(`</${tag}>`, opening[0].length);
    if (end < 0) return [];
    const length = end + tag.length + 3;
    const wrapped = rest.slice(0, length);
    const context = singleContext(wrapped);
    if (!context) return [];
    parts.push({ context, text: wrapped, body: rest.slice(opening[0].length, end).trim() });
    rest = rest.slice(length).trim();
  }
  return parts;
}

/** Recognize native wrappers only, never ordinary prose mentioning rules. */
export function automaticConversationContext(text: string): AutomaticContext | null {
  const parts = splitAutomaticContext(text).map(part => part.context);
  if (parts.length < 2) return parts[0] ?? null;
  return {
    kind: 'combined',
    label: [...new Set(parts.map(part => part.label))].join(' · '),
    source: parts.map(part => part.source).filter(Boolean).join(' · '),
  };
}

const startupLabels = {
  system: '基础指令', environment: '运行环境', model: '模型说明', agents: '可用助手',
  skills: '技能说明', project_rules: '项目规则', workspace: '工作区状态', date: '会话日期',
};
export type StartupKind = keyof typeof startupLabels;

export function sessionContextParts(text: string, kind?: StartupKind): ContextPart[] {
  if (kind && Object.hasOwn(startupLabels, kind)) {
    const body = /^\s*<system-reminder>([\s\S]*)<\/system-reminder>\s*$/.exec(text)?.[1].trim() ?? text;
    return [{ context: { kind, label: startupLabels[kind], source: '' }, text, body }];
  }
  const parts = splitAutomaticContext(text);
  return parts.every(({ context }) => context.kind !== 'task_notice' && context.kind !== 'execution_notice') ? parts : [];
}

function knowledgeSections(text: string) {
  return sessionContextParts(text)
    .filter(({ context }) => ['memory_titles', 'shared_skill_catalog', 'platform_skills'].includes(context.kind))
    .map(part => part.text);
}
export function platformKnowledgeNotices(text: string) {
  return knowledgeSections(text).join('\n\n');
}
export function platformChannelRole(text: string) {
  return sessionContextParts(text).find(({context}) => context.kind === 'channel_role')?.text;
}

export function platformRecordGuidance(text: string) {
  const identity = TAB_IDENTITY_BLOCK.exec(text.trim())?.[0]
    ?? sessionContextParts(text).find(({ context }) => context.kind === 'tab_identity')?.text;
  return identity && /^<((?:agents|octoally)_(?:record|feedback)_guidance)>\n[\s\S]*?\n<\/\1>$/m.exec(identity)?.[0];
}

/** Guidance revisions can accompany catalog snapshots on existing managed threads. */
export function platformTurnNotices(text: string) {
  return [...knowledgeSections(text), platformRecordGuidance(text), platformChannelRole(text)].filter((part): part is string => !!part);
}
function singleContext(text:string):AutomaticContext|null {
  const value=text.trim();
  if (/^<(?:agents|octoally)_knowledge_update>/.test(value)) return {kind:'knowledge_update', label:'知识更新', source:''};
  if (/^<(?:agents|octoally)_channel_role>/.test(value)) return {kind:'channel_role', label:'superAgent 角色与提示词', source:''};
  if (/^<(?:agents|octoally)_channel_archive>/.test(value)) return {kind:'channel_archive', label:'迁移的渠道历史', source:''};
  if(SHARED_RESOURCES_BLOCK.exec(value)?.[0] === value) {
    const file=/^凭据文件：([^\r\n]+)$/m.exec(value)?.[1]?.trim();
    return {kind:'shared_resources',label:'共享资源',source:file?`.env · ${file}`:''};
  }
  if(AGENT_DOCS_BLOCK.exec(value)?.[0] === value)
    return {kind:'agent_docs',label:'agent-docs',source:''};
  if(TAB_IDENTITY_BLOCK.exec(value)?.[0] === value)
    return {kind:'tab_identity',label:'agent 身份',source:''};
  if(PLATFORM_SKILLS_BLOCK.exec(value)?.[0] === value) {
    return {kind:'platform_skills',label:'平台 Skills',source:''};
  }
  if(KNOWLEDGE_BLOCK.exec(value)?.[0] === value) {
    if (value.split('\n', 2)[1]?.replace('for this tab,', 'for this agent,') === MEMORY_TITLE_NOTICE)
      return {kind:'memory_titles',label:'共享记忆标题',source:''};
    if(value.slice(value.indexOf('\n')+1).startsWith(SHARED_SKILL_NOTICE))
      return {kind:'shared_skill_catalog',label:'共享 Skills',source:''};
    return {kind:'knowledge',label:'已发布的共享记忆与 Skill',source:''};
  }
  const agents=AGENTS_OPENING.exec(value);
  if(agents&&value.endsWith('</INSTRUCTIONS>'))
    return {kind:'project_rules',label:'项目规则',source:agents[1]?`AGENTS.md · ${agents[1].trim()}`:'AGENTS.md'};
  for(const [tag,kind,label] of [['environment_context','environment','运行环境'],['permissions','permissions','权限说明'],['skills_instructions','skills','技能说明'],['task_notification','task_notice','任务通知'],['turn_aborted','execution_notice','执行通知']]) {
    if(new RegExp(`^<${tag}(?:\\s[^>]*)?>[\\s\\S]*<\\/${tag}>$`).test(value))return {kind,label,source:''};
  }
  return null;
}
/** Native wrapper tags are transport metadata, not HTML. Remove only complete
 * recognized wrappers so Markdown remains visible without enabling raw HTML. */
export function automaticContextMarkdown(text: string): string {
  const parts = splitAutomaticContext(text);
  if (!parts.length) return text;
  return parts.map(({ context, body }) => {
    const content = body.startsWith('<') ? '```xml\n' + body + '\n```' : body;
    return `## ${context.label}\n\n${content}`;
  }).join('\n\n');
}
export function isEngineHistory(text: unknown) {
  return typeof text === 'string' && /^<(?:agents|octoally)_engine_history>\n/.test(text);
}
export function engineHistoryBlock(history: string) {
  return `<agents_engine_history>\n以下是之前的对话记录，仅供参考。请按当前用户的新消息继续。\n${history}\n</agents_engine_history>`;
}
