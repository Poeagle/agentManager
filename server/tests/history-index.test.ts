import { expect, it } from 'vitest';
import { searchDocuments, dropHistoryIndex } from '../src/services/history-index.js';
import { parseSearch, readingMatch } from '../src/shared/history-search.js';

it('verifies terms, phrases, identifiers, compatibility forms and bounded fuzzy matches', async () => {
  const texts = [
    '闲聊显示在活跃列表',
    '闲聊 活跃',
    '活跃记录之前的闲聊',
    'ＡＰＩ reports/v0.4.0-rc.1',
    '闲中间聊',
    '🌊海豚',
    '[报告](reports/%E6%B5%B7%E8%B1%9A.csv)',
  ];
  const docs = texts.map((text, i) => ({
    id: String(i),
    key: String(i),
    timestamp: '2026-12-20T02:00:00Z',
    kind: 'user' as const,
    read: async () => text,
  }));
  const ids = async (q: string) => (await searchDocuments('words', docs, parseSearch(q))).rows.map((r) => r.id);
  expect(await ids('闲聊 活跃')).toEqual(['0', '1', '2']);
  expect(await ids('"闲聊 活跃"')).toEqual(['1']);
  expect(await ids('from:me "闲聊" after:2026-12-20')).toEqual(['0', '1', '2']);
  expect(await ids('闲聊')).toEqual(['0', '1', '2', '4']);
  expect(await ids('from:ai 闲聊')).toEqual([]);
  expect(await ids('after:2026-12-21 闲聊')).toEqual([]);
  expect(await ids('api "0.4.0"')).toEqual(['3']);
  const api = parseSearch('api');
  expect((await searchDocuments('words', docs, api, false, 'literal')).rows).toHaveLength(0);
  expect((await searchDocuments('words', docs, api, false, 'fulltext')).rows.map((r) => r.id)).toEqual(['3']);
  expect(await ids('🌊')).toEqual(['5']);
  expect(await ids('聊')).toEqual(['0', '1', '2', '4']);
  expect(
    (await searchDocuments('words', [{ ...docs[6], kind: 'final' }], parseSearch('海豚'), true)).links,
  ).toHaveLength(1);
  expect(await ids('abc OR *')).toEqual([]);
  expect(readingMatch('闲聊' + 'x'.repeat(300) + '活跃和闲聊', ['闲聊', '活跃'])?.start).toBe(302);
  dropHistoryIndex('words');
});
it('avoids re-reading unrelated bodies even for file searches, incrementally indexes additions and evicts on delete', async () => {
  let reads = 0;
  const docs = Array.from({ length: 120 }, (_, i) => ({
    id: String(i),
    key: String(i),
    kind: 'final' as const,
    timestamp: null,
    read: async () => {
      reads++;
      return i === 72 ? '关键词 命中' : '普通回答 ' + i;
    },
  }));
  const query = parseSearch('关键词');
  await searchDocuments('agent', docs, query);
  expect(reads).toBe(120);
  reads = 0;
  const result = await searchDocuments('agent', docs, query, true);
  expect(result.rows.map((row) => row.id)).toEqual(['72']);
  expect(reads).toBe(1);
  const appended = {
    ...docs[1],
    id: '120',
    key: '120',
    read: async () => {
      reads++;
      return '额外记录';
    },
  };
  reads = 0;
  expect((await searchDocuments('agent', [appended, ...docs], parseSearch('额外'))).rows.map((r) => r.id)).toEqual([
    '120',
  ]);
  expect(reads).toBe(1);
  const unrelated = { ...docs[0], read: async () => '关键词 其他 agent' };
  expect((await searchDocuments('other', [unrelated], query)).rows[0].text).toContain('其他');
  dropHistoryIndex('agent');
  expect((await searchDocuments('agent', [unrelated], query)).rows).toHaveLength(1);
  dropHistoryIndex('agent');
  dropHistoryIndex('other');
});

it('runs cold indexing and warm queries away from the request loop, retaining per-agent eviction',async()=>{
 const {startHistoryReads}=await import('../src/services/prompt-context.js');
 const {default:Database}=await import('better-sqlite3');
 const {vi}=await import('vitest');
 const exec=vi.spyOn(Database.prototype,'exec');
 const stop=startHistoryReads();
 const query=parseSearch('精准');
 let reads=0;
 const docs=Array.from({length:100},(_,i)=>({id:String(i),key:String(i),kind:'user' as const,timestamp:null,
   read:async()=>{reads++;return i===1?'精准':'普通';}}));
 try {
   const search=()=>searchDocuments('isolated',docs,query);
   expect((await search()).rows.map(r=>r.id)).toEqual(['1']);
   expect(exec.mock.calls.some(([sql])=>String(sql).includes('USING fts5'))).toBe(false);
   reads=0;
   expect((await search()).rows).toHaveLength(1);
   expect(reads).toBe(1);
   dropHistoryIndex('isolated');
   reads=0;
   expect((await search()).rows).toHaveLength(1);
   expect(reads).toBe(100);
 }finally{exec.mockRestore();await stop();}
},20000);

it('stops cold archive searches at the last requested match without indexing the unread tail', async () => {
  let reads = 0;
  const docs = Array.from({ length: 120 }, (_, i) => ({
    id: String(i),
    key: String(i),
    kind: 'final' as const,
    timestamp: null,
    read: async () => {
      reads++;
      return i === 1 ? '无关' : '额度';
    },
  }));
  for (const mode of ['literal', 'fulltext'] as const) {
    reads = 0;
    const result = await searchDocuments('bounded-' + mode, docs, parseSearch('额度'), false, mode, 3);
    expect(reads).toBe(4);
    expect(result.rows.map((r) => r.id)).toEqual(['0', '2', '3']);
  }
});

it('excludes only verified misses on the same revision, retaining fuzzy matches and evicting on deletion', async () => {
  const { rememberSearchText, excludesSearch, startHistoryFilters } = await import('../src/services/history-filter.js');
  const stop = startHistoryFilters();
  try {
    const key = 'compact\0native';
    const miss = parseSearch('xyz');
    expect(await excludesSearch(key, 'a', miss)).toBe(false);
    rememberSearchText(key, 'a', ['闲中间聊', 'ＡＰＩ', '🌊 文件.png']);
    expect(await excludesSearch(key, 'a', miss)).toBe(true);
    for (const term of ['闲聊', 'api', '🌊', '文件.png', 'from:ai'])
      expect(await excludesSearch(key, 'a', parseSearch(term))).toBe(false);
    expect(await excludesSearch(key, 'a', parseSearch('"闲聊"'))).toBe(true);
    expect(await excludesSearch(key, 'b', miss)).toBe(false);
    dropHistoryIndex('compact');
    expect(await excludesSearch(key, 'a', miss)).toBe(false);
  } finally {
    await stop();
  }
});

it('releases history read slots on failures, rejects overflow and cancels expired waits', async () => {
  const { withHistoryRead } = await import('../src/services/history-read-limit.js');
  const { vi } = await import('vitest');
  vi.useFakeTimers();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const active = Array.from({ length: 4 }, () => withHistoryRead(() => gate));
  const read = vi.fn(async () => true);
  try {
    const waiting = Promise.allSettled(Array.from({ length: 96 }, () => withHistoryRead(read)));
    await expect(withHistoryRead(read)).rejects.toMatchObject({ statusCode: 503 });
    await vi.advanceTimersByTimeAsync(801);
    expect((await waiting).every((r) => r.status === 'rejected')).toBe(true);
  } finally {
    release();
    await Promise.all(active);
    vi.useRealTimers();
  }
  expect(read).not.toHaveBeenCalled();
  await expect(
    withHistoryRead(async () => {
      throw Error('failed');
    }),
  ).rejects.toThrow('failed');
  await expect(withHistoryRead(read)).resolves.toBe(true);
});
