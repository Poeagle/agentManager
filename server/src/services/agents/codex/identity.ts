import { readFileSync, mkdirSync } from 'fs';
import { lstat, readdir, realpath, unlink, mkdir, writeFile, rename } from 'fs/promises';
import { getDb } from '../../../db/index.js';
import { dirname, join } from 'path';
import { config } from '../../../config.js';
import { homedir } from 'os';
import { engineForEnvironment, getCodexEnvironment, environmentConnection } from './environments.js';
import { runInCodexEngine } from './engine-context.js';
import { localHome, forgetEnvironmentRollout } from './account-files.js';
import { accountCommand } from './account-transport.js';
import { withCodexConnection } from './stream.js';
export async function persistCodexBinding(sessionId: string, nativeId: string) {
    const directory = join(dirname(config.dbPath), 'codex-bindings');
    await mkdir(directory, { recursive: true });
    const path = join(directory, `${sessionId}.json`), temp = `${path}.new`;
    try {
        await writeFile(temp, JSON.stringify({ session_id: nativeId, source: 'new-conversation' }));
        await rename(temp, path);
    } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
    }
}
const CODEX_SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function codexBindingFile(sessionId: string) { const directory = join(dirname(config.dbPath), 'codex-bindings'); mkdirSync(directory, { recursive: true }); return join(directory, `${sessionId}.json`); }

/** Delete only the selected Codex thread's source rollout in its bound Engine.
 * Provider switching/new conversations create new native IDs and historical
 * rows retain their original environment, so never search other Engines here. */
export async function purgeCodexHistory(context: {session: {agent_environment_id?: string | null}; nativeId: string | null}): Promise<void> {
    const nativeId = context.nativeId;
    if (!nativeId || !CODEX_SESSION_ID_RE.test(nativeId)) return;
    const environmentId = context.session.agent_environment_id || 'native';
    const environment = getCodexEnvironment(environmentId);
    let preservingChildren = false;
    try {
        const engine = await engineForEnvironment(environmentId, { history: true });
        await runInCodexEngine(engine, () => withCodexConnection(async request => {
            // thread/delete can remove the entire spawn tree before the next
            // inventory tick. Unlike a failed delete, a failed flush must not
            // fall through to the file-only cleanup.
            preservingChildren = true;
            const { codexNativeChildTree } = await import('./native-children.js');
            const children = await codexNativeChildTree(request, nativeId, true);
            if (children.length) {
                const { environmentRollout } = await import('./account-files.js');
                const { flushSessionFactsBeforeDelete } = await import('../../session-statistics.js');
                const { codexSessionFacts } = await import('./session-facts.js');
                for (const child of children) {
                    if (!CODEX_SESSION_ID_RE.test(child.id) || child.status === 'running')
                        throw Error('子线程尚不能安全清理，已保留历史');
                    const childContext = { nativeId: child.id, projectPath: null,
                        session: { agent_id: 'codex', agent_environment_id: environmentId } };
                    const path = await environmentRollout(childContext, engine);
                    if (path) await flushSessionFactsBeforeDelete(childContext, path);
                    await codexSessionFacts.preserveAccountUsage!(childContext);
                }
            }
            preservingChildren = false;
            await request('thread/delete', { threadId: nativeId });
        }));
    } catch (error) {
        if (preservingChildren) throw error;
        // An ended thread may already be unloaded or unavailable. File cleanup
        // below remains the fallback and must not resurrect it in the UI.
    }
    if (environment.kind === 'account') {
        const connection = environmentConnection(environment);
        const home = connection.codexHome?.trim() || '~/.codex';
        const script = `import os,pathlib,sys,json\n` +
            `home=pathlib.Path(${JSON.stringify(home)}).expanduser().resolve()\n` +
            `candidates=[home/name for name in ('sessions','archived_sessions')]\n` +
            `if any(root.is_symlink() for root in candidates): raise ValueError('HISTORY_ACCESS')\n` +
            `roots=[root.resolve() for root in candidates]\n` +
            `files=[];count=0\n` +
            `def fail(error): raise error\n` +
            `for root in roots:\n` +
            ` if root.is_symlink(): raise ValueError('HISTORY_ACCESS')\n` +
            ` if not root.exists(): continue\n` +
            ` for current,dirs,names in os.walk(root,followlinks=False,onerror=fail):\n` +
            `  dirs[:]=[name for name in dirs if not pathlib.Path(current,name).is_symlink()]\n` +
            `  for name in names:\n` +
            `   count+=1\n` +
            `   if count>20000: raise ValueError('HISTORY_LIMIT')\n` +
            `   if name.startswith('rollout-') and name.lower().endswith(${JSON.stringify('-'+nativeId.toLowerCase()+'.jsonl')}):\n` +
            `    path=pathlib.Path(current,name)\n` +
            `    if path.is_symlink(): raise ValueError('HISTORY_ACCESS')\n` +
            `    resolved=path.resolve(strict=True)\n` +
            `    if not any(str(resolved).startswith(str(root)+os.sep) for root in roots): raise ValueError('HISTORY_ACCESS')\n` +
            `    if not resolved.is_file(): raise ValueError('HISTORY_ACCESS')\n` +
            `    files.append(resolved)\n` +
            `for path in files: path.unlink()\n` +
            `print(len(files))`;
        await accountCommand(connection, script, 30000);
        await forgetEnvironmentRollout(environmentId, nativeId);
        return;
    }

    const home = environment.kind === 'native'
        ? (process.env.CODEX_HOME || join(homedir(), '.codex'))
        : localHome(environment);
    const roots = ['sessions', 'archived_sessions'].map(name => join(home, name));
    const files: string[] = [];
    let visited = 0;
    for (const root of roots) {
        let rootReal: string;
        try {
            if ((await lstat(root)).isSymbolicLink()) throw Error('Codex Engine 历史目录是符号链接，拒绝删除');
            rootReal = await realpath(root);
        }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
        const visit = async (directory: string): Promise<void> => {
            const entries = await readdir(directory, { withFileTypes: true });
            for (const entry of entries) {
                if (++visited > 20000) throw Error('Codex 会话历史目录超过安全扫描上限，未删除文件');
                const path = join(directory, entry.name);
                const selected = entry.name.startsWith('rollout-') && entry.name.toLowerCase().endsWith(`-${nativeId.toLowerCase()}.jsonl`);
                if (selected && !entry.isFile()) throw Error('Codex 原生记录不是普通文件');
                if (entry.isSymbolicLink()) continue;
                if (entry.isDirectory()) await visit(path);
                else if (selected) {
                    const resolved = await realpath(path);
                    if (!resolved.startsWith(`${rootReal}/`)) throw Error('Codex 会话文件路径超出 Engine 历史目录');
                    files.push(resolved);
                }
            }
        };
        await visit(rootReal);
    }
    for (const file of files) await unlink(file);
    await forgetEnvironmentRollout(environmentId, nativeId);
}
/** Read a hook-written binding and persist it into the canonical session row. */
export function ingestCodexSessionBinding(sessionId: string): string | null {
    try {
        const parsed = JSON.parse(readFileSync(codexBindingFile(sessionId), 'utf8')) as {
            session_id?: unknown;
        };
        const nativeId = typeof parsed.session_id === 'string' ? parsed.session_id : '';
        if (!CODEX_SESSION_ID_RE.test(nativeId))
            return null;
        const row = getDb().prepare('SELECT cli_type, codex_session_id FROM sessions WHERE id = ?').get(sessionId) as {
            cli_type: string | null;
            codex_session_id: string | null;
        } | undefined;
        if (!row || row.cli_type !== 'codex')
            return null;
        // A SessionStart hook also runs on resume. It must confirm the same UUID,
        // never silently rebind an existing tab to a different Codex conversation.
        if (row.codex_session_id && row.codex_session_id !== nativeId) {
            console.warn(`  Ignoring conflicting Codex binding for ${sessionId}: ${nativeId}`);
            return null;
        }
        if (!row.codex_session_id) {
            getDb().prepare('UPDATE sessions SET codex_session_id = ?, updated_at = datetime(\'now\') WHERE id = ?')
                .run(nativeId, sessionId);
            console.log(`  Captured Codex conversation ${nativeId} for session ${sessionId}`);
        }
        return nativeId;
    }
    catch {
        return null;
    }
}
