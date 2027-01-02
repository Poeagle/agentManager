import { randomBytes, randomUUID } from 'node:crypto';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { tmpdir } from 'node:os';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { it, expect, vi } from 'vitest';
import { authHook, createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { agentDocsRoutes } from '../src/routes/agent-docs.js';
import { agentDocsLaunch } from '../src/services/agent-docs.js';
import { initializeArchiveEncryption } from '../src/services/archive-encryption-migration.js';
import { sessionAgentContext } from '../src/services/agents/session.js';
import { getAgent } from '../src/services/agents/index.js';
import { startHistoryReads } from '../src/services/prompt-context.js';
import { getSession } from '../src/services/session-manager.js';
import { captureTabConversationMemory } from '../src/services/tab-conversation-memory.js';
import { createTestDatabase } from './helpers/database.js';

// Explicit opt-in only. No running instance, external engine or production records.
it.runIf(process.env.HISTORY_LOAD_AGENTS)(
  'exhausts long native and encrypted histories through MCP while serving normal requests',
  async () => {
    const count = Number(process.env.HISTORY_LOAD_AGENTS);
    if (!Number.isInteger(count) || count < 2 || count > 1000) throw Error('Expected 2–1000 agents');
    const db = createTestDatabase(),
      app = Fastify();
    const loop = monitorEventLoopDelay({ resolution: 1 });
    let stopReads: ReturnType<typeof startHistoryReads> | undefined;
    let stopped = false,
      monitor: Promise<void> | undefined;
    const key = join(tmpdir(), randomUUID() + '.key');
    try {
      await writeFile(key, randomBytes(32), { mode: 0o600 });
      vi.stubEnv('AGENTMANAGER_ARCHIVE_KEY_FILE', key);
      await initializeArchiveEncryption();
      const owner = createUser({ username: 'search-load', password: 'fixture-only', role: 'admin' }).id;
      getDb()
        .prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('load','Fixture',?,?)")
        .run(join(db.dir, 'repo'), owner);
      const insert = getDb().prepare(
        "INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id) VALUES(?,'load','fixture','running','session','codex','codex',?,?)",
      );
      const update = getDb().prepare('UPDATE sessions SET native_session_id=? WHERE id=?');
      const path = (native: string) => join(db.dir, native + '.jsonl');
      vi.spyOn(getAgent('codex').history.file!, 'locate').mockImplementation(async (c) => path(c.nativeId!));
      const code = () => randomBytes(16).toString('hex');
      const missing = code(),
        needle = code();
      let characters = 0;
      const diverse = process.env.HISTORY_LOAD_DIVERSE === '1';
      const generate = (id: number, old: boolean) => {
        const rows = [];
        for (let i = 0; i < 50; i++) {
          const uuid = code();
          const prefix = id === 0 && old && i < 2 ? (i === 0 ? needle : '对应答复') : uuid;
          const text = diverse
            ? `${prefix} ${id} ${i} 归档样本 ${randomBytes(1500).toString('base64')}`.slice(0, 2000)
            : `${prefix} ${id} ${i} 这是隔离的历史检索性能样本。${`第${id}号项目中的第${i}项任务，核对文件、图片与交付历史。 ${uuid} abcdef0123456789 `.repeat(50)}`.slice(
                0,
                2000,
              );
          characters += text.length;
          const payload =
            i % 2 ? { type: 'task_complete', last_agent_message: text } : { type: 'user_message', message: text };
          rows.push(
            JSON.stringify({ type: 'event_msg', timestamp: new Date(1700000000000 + i * 1000).toISOString(), payload }),
          );
        }
        return rows.join('\n') + '\n';
      };
      const start = performance.now();
      for (let i = 0; i < count; i++) {
        const id = 'load-' + i,
          old = randomUUID(),
          native = randomUUID();
        insert.run(id, old, owner);
        await writeFile(path(old), generate(i, true));
        const context = sessionAgentContext(getSession(id)!);
        expect(await captureTabConversationMemory(context)).toBe('saved');
        update.run(native, id);
        await writeFile(path(native), generate(i, false));
        if ((i + 1) % 200 === 0) console.info('generated', i + 1, Math.round(performance.now() - start));
      }
      expect(characters).toBe(200000 * count);
      stopReads = startHistoryReads();
      app.addHook('onRequest', authHook);
      await app.register(agentDocsRoutes, { prefix: '/api' });
      const url = (await app.listen({ host: '127.0.0.1', port: 0 })) + '/api/agent-docs';
      const credential = agentDocsLaunch(getSession('load-' + (count - 1))!)!.environment
        .AGENT_MANAGER_COLLABORATION_SESSION;
      const headers = { authorization: 'Bearer ' + credential };
      const ordinary = async () => {
        const start = performance.now();
        const res = await fetch(url + '/projects', { headers });
        await res.arrayBuffer();
        if (!res.ok) throw Error('project read failed');
        return performance.now() - start;
      };
      function stats(samples: number[]) {
        const values = [...samples].sort((a, b) => a - b);
        return {
          n: values.length,
          p50: values[Math.ceil(values.length * 0.5) - 1],
          p95: values[Math.ceil(values.length * 0.95) - 1],
          max: values.at(-1),
        };
      }
      const scan = async (query: string, positive = false, local = false) => {
        const started = performance.now(),
          pages: number[] = [],
          hits = [];
        let cursor: string | undefined,
          scanned = 0;
        do {
          const begin = performance.now();
          const result = await fetch(url + '/mcp', {
            method: 'POST',
            headers: { ...headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: {
                name: 'platform_api',
                arguments: {
                  action: 'invoke_tool',
                  tool: 'history',
                  arguments: { action: local ? 'find' : 'global', category: 'dialogue', query, cursor },
                },
              },
            }),
          });
          const data = ((await result.json()) as any).result.structuredContent;
          pages.push(performance.now() - begin);
          expect(data.more).toEqual([]);
          scanned += data.scanned;
          hits.push(...data.results);
          cursor = data.next_cursor;
          if (!cursor) expect(data.complete).toBe(true);
          if (pages.length > count) throw Error('unexpected continuation');
        } while (cursor);
        expect(scanned).toBe(local ? 1 : count);
        expect(hits).toHaveLength(positive ? 1 : 0);
        if (positive)
          expect(hits[0]).toMatchObject({
            tab_id: 'load-0',
            turn: {
              question: { text: expect.stringContaining(needle) },
              answer: { text: expect.stringContaining('对应答复') },
            },
          });
        return { scanned, first: pages[0], total: performance.now() - started, hits: hits.length, ...stats(pages) };
      };
      await ordinary();
      const idle = [];
      for (let i = 0; i < 50; i++) idle.push(await ordinary());
      console.info('idle', stats(idle));
      loop.enable();
      const busy: number[] = [];
      monitor = (async () => {
        while (!stopped) {
          busy.push(await ordinary());
          await delay(10);
        }
      })();
      for (const [label, q, positive] of [
        ['cold', missing, false],
        ['miss', code(), false],
        ['warm', code(), false],
        ['last', needle, true],
      ] as const) {
        loop.reset();
        const prior = busy.length;
        console.info(
          label,
          await scan(q, positive),
          'project reads',
          stats(busy.slice(prior)),
          'event loop p95 ms',
          loop.percentile(95) / 1e6,
        );
      }
      console.info('quoted miss', await scan(`"${code()}"`));
      console.info('under load', stats(busy), 'peak RSS MiB', Math.round(process.resourceUsage().maxRSS / 1024));
      loop.reset();
      const offset = busy.length;
      console.info('parallel', await Promise.all([scan(code()), scan(needle, true)]));
      console.info(
        'parallel load',
        stats(busy.slice(offset)),
        'event loop p95 ms',
        loop.percentile(95) / 1e6,
        'peak RSS MiB',
        Math.round(process.resourceUsage().maxRSS / 1024),
      );
      stopped = true;
      await monitor;
      await scan(code(), false, true);
      const single = [];
      for (let i = 0; i < 50; i++) single.push((await scan(code(), false, true)).total);
      console.info('local', stats(single));
    } finally {
      stopped = true;
      loop.disable();
      await monitor?.catch(() => {});
      await app.close();
      await stopReads?.();
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      db.cleanup();
      await rm(key, { force: true });
    }
  },
  600000,
);
