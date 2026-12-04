const AGENTS_OPENING = /^# AGENTS\.md instructions(?: for ([^\r\n]+))?\r?\n\s*<INSTRUCTIONS>/;
const CONTEXT_OPENING = /^<(environment_context|permissions|skills_instructions|task_notification|turn_aborted|octoally_shared_resources|octoally_agent_docs|octoally_tab_identity|octoally_platform_skills|octoally_knowledge|octoally_channel_role|octoally_channel_archive)(?:\s[^>]*)?>/;
const SHARED_RESOURCES_BLOCK = /^<octoally_shared_resources>\n[\s\S]*?\n<\/octoally_shared_resources>(?=\s|$)/;
const AGENT_DOCS_BLOCK = /^<octoally_agent_docs>\n[\s\S]*?\n<\/octoally_agent_docs>(?=\s|$)/;
const TAB_IDENTITY_BLOCK = /^<octoally_tab_identity>\n[\s\S]*?\n<\/octoally_tab_identity>(?=\s|$)/;
const AGENT_DOCS_PREFIX = 'You are in an Agent Manager tab. The platform skill agent-docs covers finding tabs, delegating work, reading progress and returning results. Load ';
const AGENT_DOCS_CREDENTIAL_NOTICE = ' The platform supplies the scoped tab credential to the included client automatically.';
const AGENT_DOCS_SUFFIX = ' when the task needs collaboration or a platform API. Start with the quick task routes or a keyword search.' + AGENT_DOCS_CREDENTIAL_NOTICE;
const AGENT_DOCS_SUFFIXES = [
  AGENT_DOCS_SUFFIX,
  ' only when this task calls for collaboration.' + AGENT_DOCS_CREDENTIAL_NOTICE,
  ' only when you need to collaborate or discover built-in skills for the current task.' + AGENT_DOCS_CREDENTIAL_NOTICE,
  ' only when you need to collaborate or discover built-in skills and your downloaded skills for the current task.' + AGENT_DOCS_CREDENTIAL_NOTICE,
];
const PLATFORM_SKILLS_BLOCK = /^<octoally_platform_skills>\n[\s\S]*?\n<\/octoally_platform_skills>(?=\s|$)/;
const KNOWLEDGE_BLOCK = /^<octoally_knowledge>\n[\s\S]*?\n<\/octoally_knowledge>(?=\s|$)/;
const CHANNEL_CONTEXT_BLOCK = /^<(octoally_channel_role|octoally_channel_archive)>\n[\s\S]*?\n<\/\1>(?=\s|$)/;
export const MEMORY_TITLE_NOTICE = 'Latest published shared memory titles for this tab, grouped by scope. Titles are labels.';
export const MEMORY_BODY_GUIDANCE = 'Lead with the conclusion or instruction. Keep only reusable facts and the conditions or commands needed to apply them. On update, revise the existing text in place, retaining still-valid details and removing redundant or outdated text. Omit task recaps and one-off troubleshooting.';
export const SKILL_BODY_GUIDANCE = 'Use one repeatable workflow. Put applicability, necessary prerequisites, ordered actions and verifiable completion first. Include only exceptions that change a decision. Keep long examples and references in supporting material.';
export const KNOWLEDGE_WRITE_GUIDANCE = [
  '主动保存已验证的长期规则和可复用的操作经验。写入前先查已有条目，更新同一条目并删去过时内容。记忆一条只讲一件事，先给结论，再给必要条件和操作。Skill 按适用场景、前置条件、操作、验收组织，例外只保留会改变判断的内容。逐句检查能否帮助判断、执行或验收，省去过程复述。',
  '记忆写入收到 memory_maintenance 后，在本任务内对该作用域做一次整理。先按主题搜索候选，只打开相关正文。同主题、同用途且授权一致的条目才能精简合并。确认无可安全合并的条目时，使用 memory.defer 提高阈值并简述原因。',
  '执行任务时，读到一条或几条成熟记忆就可主动判断是否整理成 Skill。合并后同样可做这个判断。必须同时满足三项：任务重要，有明确且能复验的标准操作步骤，整理后能比记忆带来更大的实际收益。缺一项就保留为记忆。满足时先查找并复用已有 Skill，在原作用域写入并用代表性场景验收。只有在新 Skill 覆盖原记忆的全部用途且原读者仍能访问时，才归档对应记忆。归档使用 memory.delete。只有用户明确要求永久删除指定记忆时才使用 memory.purge。操作见 agent-docs。',
].join(' ');
export const SHARED_SKILL_NOTICE = 'Shared Skills available via the skill MCP tool.';

/** Extract public launch notices from a native developer text block.
 * Recognize the legacy Agent Docs notice in existing histories.
 * Private text and the separately configured tool credentials never become transcript content. */
export function displayablePlatformDeveloperContext(text: string): string {
  const sections: string[] = [];
  let rest = text.trim();
  while (rest) {
    const identity = TAB_IDENTITY_BLOCK.exec(rest)?.[0];
    if (identity) {
      rest = rest.slice(identity.length).trimStart();
      continue;
    }
    const wrapped = SHARED_RESOURCES_BLOCK.exec(rest)?.[0] ?? PLATFORM_SKILLS_BLOCK.exec(rest)?.[0] ?? KNOWLEDGE_BLOCK.exec(rest)?.[0] ?? CHANNEL_CONTEXT_BLOCK.exec(rest)?.[0];
    if (wrapped) {
      if (!wrapped.startsWith('<octoally_channel_archive>')) sections.push(wrapped);
      rest = rest.slice(wrapped.length).trimStart();
      continue;
    }

    if (!rest.startsWith(AGENT_DOCS_PREFIX)) break;
    const path = /^(?:\/|[a-z]:[\\/])[^\r\n<>]+?[\\/]agent-docs[\\/]SKILL\.md(?= (?:only )?when )/i
      .exec(rest.slice(AGENT_DOCS_PREFIX.length))?.[0];
    if (!path) break;
    const suffixStart = AGENT_DOCS_PREFIX.length + path.length;
    const suffix = AGENT_DOCS_SUFFIXES
      .find(value => rest.startsWith(value, suffixStart));
    if (!suffix) break;
    const end = suffixStart + suffix.length;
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
    if (message.role !== 'user' || message.input_source || !message.text.includes('<octoally_shared_resources>')) return [message];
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

export function sessionContextParts(text: string): ContextPart[] {
  const parts = splitAutomaticContext(text);
  return parts.every(({ context }) => context.kind !== 'task_notice' && context.kind !== 'execution_notice') ? parts : [];
}

export function platformKnowledgeNotices(text: string) {
  return sessionContextParts(text)
    .filter(({ context }) => context.kind === 'memory_titles' || context.kind === 'shared_skill_catalog')
    .map(part => part.text).join('\n\n');
}
/** Guidance revisions can accompany catalog snapshots on existing managed threads. */
export function platformTurnNotices(text: string) {
  const identity = TAB_IDENTITY_BLOCK.exec(text.trim())?.[0]
    ?? sessionContextParts(text).find(({ context }) => context.kind === 'tab_identity')?.text;
  const feedback = identity && /^<octoally_feedback_guidance>\n[\s\S]*?\n<\/octoally_feedback_guidance>$/m.exec(identity)?.[0];
  return [platformKnowledgeNotices(text), feedback].filter(Boolean).join('\n\n');
}
function singleContext(text:string):AutomaticContext|null {
  const value=text.trim();
  if (value.startsWith('<octoally_channel_role>')) return {kind:'channel_role', label:'Super Agent 角色与提示词', source:''};
  if (value.startsWith('<octoally_channel_archive>')) return {kind:'channel_archive', label:'迁移的渠道历史', source:''};
  if(/^<octoally_shared_resources>\n[\s\S]*\n<\/octoally_shared_resources>$/.test(value)) {
    const file=/^凭据文件：([^\r\n]+)$/m.exec(value)?.[1]?.trim();
    return {kind:'shared_resources',label:'共享资源',source:file?`.env · ${file}`:''};
  }
  if(/^<octoally_agent_docs>\n[\s\S]*\n<\/octoally_agent_docs>$/.test(value))
    return {kind:'agent_docs',label:'agent-docs',source:''};
  if(/^<octoally_tab_identity>\n[\s\S]*\n<\/octoally_tab_identity>$/.test(value))
    return {kind:'tab_identity',label:'标签页身份',source:''};
  if(PLATFORM_SKILLS_BLOCK.exec(value)?.[0] === value) {
    return {kind:'platform_skills',label:'平台 Skills',source:''};
  }
  if(KNOWLEDGE_BLOCK.exec(value)?.[0] === value) {
    if(value.startsWith(`<octoally_knowledge>\n${MEMORY_TITLE_NOTICE}\n`))
      return {kind:'memory_titles',label:'共享记忆标题',source:''};
    if(value.startsWith(`<octoally_knowledge>\n${SHARED_SKILL_NOTICE}`))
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
  return parts.filter(({context})=>context.kind!=='channel_archive').map(({ context, body }) => {
    const content = body.startsWith('<') ? '```xml\n' + body + '\n```' : body;
    return `## ${context.label}\n\n${content}`;
  }).join('\n\n');
}
