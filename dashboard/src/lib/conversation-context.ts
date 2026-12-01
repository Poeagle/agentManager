export {automaticConversationContext, automaticContextMarkdown, omitRepeatedSharedResourceNotices, sessionContextParts} from '../../../server/src/shared/conversation-context';

const inlineMarkdown = (value: string) => value.replace(/\s+/g, ' ').replace(/[!-/:-@\[-`{-~]/g, '\\$&');

export function memoryTitleMarkdown(body: string) {
  const lines = body.split('\n');
  const data = lines.pop();
  if (!data) return body;
  try {
    const titles = JSON.parse(data) as Record<'project' | 'platform', unknown>;
    const groups = (['project', 'platform'] as const).flatMap(scope => {
      const values = titles[scope];
      if (!Array.isArray(values) || values.length === 0 || !values.every(title => typeof title === 'string')) return [];
      const bullets = values.map(title => '- ' + inlineMarkdown(title));
      return [(scope === 'project' ? '### 当前项目' : '### 全平台') + '\n\n' + bullets.join('\n')];
    });
    return [...(groups.length ? groups : ['暂无已发布的共享记忆标题。']), lines.slice(1).join('\n')].join('\n\n');
  } catch {
    return body;
  }
}

export function sharedSkillMarkdown(body: string) {
  const lines = body.split('\n');
  try {
    const entries = JSON.parse(lines.pop() ?? '') as Record<string, unknown>[];
    const bullets = entries.map(({ title, id, scope, description }) => {
      if (typeof title !== 'string' || typeof id !== 'string' || typeof description !== 'string') return '';
      const label = scope === 'project' ? '当前项目' : '全平台';
      return `- **${inlineMarkdown(title)}**（${label} · ${inlineMarkdown(id)}） ${inlineMarkdown(description)}`;
    }).filter(Boolean);
    return bullets.length ? [bullets.join('\n'), lines.join('\n')].join('\n\n') : body;
  } catch {
    return body;
  }
}
