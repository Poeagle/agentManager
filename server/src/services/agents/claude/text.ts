import { isRecord, contentText, textCollector } from '../history-text.js';

const knowledgeUpdate = /^<octoally_knowledge_update>\n[\s\S]+\n<\/octoally_knowledge_update>$/;

export function claudeKnowledgeUpdate(content: unknown): string | undefined {
    if (Array.isArray(content) && content.length > 1) {
        const last = content.at(-1);
        if (isRecord(last) && last.type === 'text' && typeof last.text === 'string' && knowledgeUpdate.test(last.text)) {
            return last.text;
        }
    }
}

export function withoutClaudeKnowledgeUpdate(content: unknown) {
    return Array.isArray(content) && claudeKnowledgeUpdate(content) ? content.slice(0, -1) : content;
}

export function isClaudeInterruption(content: unknown, entry: Record<string, unknown>) {
    if (entry.promptSource || entry.turnOrigin || (isRecord(entry.origin) && entry.origin.kind === 'human')) return false;
    if (Array.isArray(content) && content.length !== 1) return false;
    return /^\[Request interrupted by user(?: for tool use)?\]$/.test(contentText(content, 'text'));
}

export function claudeUserText(content: unknown, entry: Record<string, unknown>) {
    if (isClaudeInterruption(content, entry)) return '';
    return contentText(withoutClaudeKnowledgeUpdate(content), 'text');
}

export function decodeClaudeText(entries: Iterable<unknown>, limit = 8000) {
    const { messages, append } = textCollector(limit);
    for (const entry of entries) {
        if (!isRecord(entry) || entry.isSidechain === true || entry.isMeta === true || !isRecord(entry.message))
            continue;
        const m = entry.message;
        if (entry.type === 'user' && m.role === 'user') {
            const origin = isRecord(entry.origin) ? entry.origin : null;
            if (!origin || !origin.kind || origin.kind === 'human')
                append('user', 'user', claudeUserText(m.content, entry), entry.timestamp);
        }
        if (entry.type === 'assistant' && m.role === 'assistant')
            append('assistant', m.stop_reason === 'end_turn' ? 'final' : 'commentary', contentText(m.content, 'text'), entry.timestamp);
    }
    return messages;
}
