import type { KnowledgeScope } from './shared-knowledge';

export {automaticConversationContext, automaticContextMarkdown, omitRepeatedSharedResourceNotices, sessionContextParts} from '../../../server/src/shared/conversation-context';

const inlineMarkdown = (value: string) => value.replace(/\s+/g, ' ').replace(/[!-/:-@\[-`{-~]/g, '\\$&');

export function platformInstructionSections(body: string) {
  const sections = new Map<string, string[]>();
  let heading = '平台指令';
  const rules = body.replace(/^Platform (?:agent|tab) identity: .*\n?/, '')
    .replace(/^<((?:agents|octoally)_(?:feedback|record)_guidance)>\n([\s\S]*?)\n<\/\1>$/gm, '$2');
  for (const line of rules.split('\n')) {
    if (!line.trim()) continue;
    if (line.startsWith('## ')) {
      heading = inlineMarkdown(line.slice(3));
      continue;
    }
    // Only the prompt's headings and labels are Markdown. Paths and legacy text stay literal.
    const bullet = /^- \*\*([^*]+)\*\* (.+)$/.exec(line);
    const text = bullet ? `**${inlineMarkdown(bullet[1])}** ${inlineMarkdown(bullet[2])}` : inlineMarkdown(line);
    const lines = sections.get(heading) ?? [];
    lines.push(`- ${text}`);
    sections.set(heading, lines);
  }
  return sections;
}

const memoryTitleHeadings = {
  project: '当前项目',
  platform: '全平台',
  'private-project': '项目个人',
  'private-platform': '平台个人',
} satisfies Record<KnowledgeScope, string>;

export function memoryTitleMarkdown(body: string) {
  const lines = body.split('\n');
  const data = lines.pop();
  if (!data) return body;
  try {
    const titles = JSON.parse(data) as Record<string, unknown>;
    const groups = Object.entries(memoryTitleHeadings).flatMap(([scope, heading]) => {
      const values = titles[scope];
      if (!Array.isArray(values) || values.length === 0 || !values.every(title => typeof title === 'string')) return [];
      const bullets = values.map(title => '- ' + inlineMarkdown(title));
      return [`### ${heading}\n\n${bullets.join('\n')}`];
    });
    const preferences = titles.preferences;
    if (preferences && typeof preferences === 'object') {
      for (const scope of ['private-project','private-platform'] as const) {
        const items = (preferences as Record<string,unknown>)[scope];
        if (!Array.isArray(items)) continue;
        const defaults = items.flatMap(item => typeof item?.summary === 'string' ? ['- ' + inlineMarkdown(item.summary)] : []);
        if (defaults.length) groups.push('### ' + memoryTitleHeadings[scope] + '偏好\n\n' + defaults.join('\n'));
      }
    }
    return [...(groups.length ? groups : ['暂无可用的记忆标题。']), lines.slice(1).join('\n')].join('\n\n');
  } catch {
    return body;
  }
}

export function sharedSkillMarkdown(body: string) {
  const lines = body.split('\n');
  try {
    const entries = JSON.parse(lines.pop() ?? '') as Record<string, unknown>[];
    const bullets = entries.map(({ title, skill_id, source, id = skill_id, scope = source, description }) => {
      if (typeof title !== 'string' || typeof id !== 'string' || typeof description !== 'string') return '';
      const label = scope === 'personal' ? '个人' : memoryTitleHeadings[scope as KnowledgeScope] ?? '全平台';
      return `- **${inlineMarkdown(title)}**（${label} · ${inlineMarkdown(id)}） ${inlineMarkdown(description)}`;
    }).filter(Boolean);
    return bullets.length ? [bullets.join('\n'), lines.join('\n')].join('\n\n') : body;
  } catch {
    return body;
  }
}
