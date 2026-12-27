import { readdirSync, statSync, unlinkSync } from 'fs';
import { lstat, unlink } from 'node:fs/promises';
import { join } from 'path';
import { homedir } from 'os';
import { getDb } from '../../../db/index.js';
import { resolveClaudeDir, encodeDir } from './archive.js';
import { processStartedAt } from '../process.js';
import { readFilePrefix } from '../file-prefix.js';
import { explicitClaudeSessionId, selectClaudeSessionCandidate } from './identity-parsing.js';
import type { AgentContext } from '../types.js';
/** Snapshot existing .jsonl UUIDs in a Claude project dir (for diffing after spawn) */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function purgeClaudeIdentity(context: AgentContext) { if (!context.nativeId || !UUID_RE.test(context.nativeId) || !context.projectPath)
    return; const directory = resolveClaudeDir(context.projectPath); if (directory)
    try {
        unlinkSync(join(directory, `${context.nativeId}.jsonl`));
    }
    catch { } }

export async function purgeClaudeHistory(context: AgentContext) {
    if (!context.nativeId || !UUID_RE.test(context.nativeId) || !context.projectPath) return;
    const directory = resolveClaudeDir(context.projectPath);
    if (!directory) return;
    try {
        if (!(await lstat(directory)).isDirectory()) throw Error('Claude 原生历史目录不是普通目录');
        const path = join(directory, `${context.nativeId}.jsonl`);
        if (!(await lstat(path)).isFile()) throw Error('Claude 原生记录不是普通文件');
        await unlink(path);
    } catch(error) {
        if ((error as NodeJS.ErrnoException).code!=='ENOENT') throw error;
    }
}
