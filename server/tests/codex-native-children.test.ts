import {describe, expect, it, vi} from 'vitest';
import {listCodexNativeChildren, readCodexNativeChildReplies} from '../src/services/agents/codex/native-children.js';

const threads = [
  {id: 'nested', parentThreadId: 'child', agentNickname: 'Rice', status: {type: 'notLoaded'}},
  {id: 'child', parentThreadId: 'root', agentNickname: 'Ada', agentRole: 'explorer', status: {type: 'active'}},
  {id: 'saved', source: {subagent: {thread_spawn: {parent_thread_id: 'root'}}}, status: {type: 'idle'}},
  {id: 'stranger', parentThreadId: 'another-root'},
  {id: 'cycle-a', parentThreadId: 'cycle-b'},
  {id: 'cycle-b', parentThreadId: 'cycle-a'},
  {id: 'conflict', parentThreadId: 'root', source: {subagent: {thread_spawn: {parent_thread_id: 'another-root'}}}},
];

describe('Codex native children', () => {
  it('projects verified descendants, active status and stored turn outcomes', async () => {
    const request = vi.fn(async (method, params) => method === 'thread/list' ? {data: threads}
      : {data: [{status: params.threadId === 'nested' ? 'interrupted' : 'completed'}]});
    expect(await listCodexNativeChildren(request, 'root')).toEqual([
      expect.objectContaining({id: 'nested', parent_id: 'child', name: 'Rice', status: 'interrupted'}),
      expect.objectContaining({id: 'child', parent_id: null, name: 'Ada', role: 'explorer', status: 'running'}),
      expect.objectContaining({id: 'saved', parent_id: null, status: 'completed'}),
    ]);
    expect(request).toHaveBeenCalledWith('thread/list', expect.objectContaining({ancestorThreadId: 'root', useStateDbOnly: true}));
    expect(request.mock.calls.slice(1).map(([, params]) => params.threadId)).toEqual(['nested', 'saved']);
  });

  it('allows recent assistant replies only for verified descendants', async () => {
    const request = vi.fn(async (method) => method === 'thread/list' ? {data: threads} : {data: [
      {item: {type: 'agentMessage', text: 'Complete token=private-example'}},
      {item: {type: 'commandExecution', aggregatedOutput: 'Internal command output'}},
      {item: {type: 'agentMessage', text: 'Starting'}},
    ]});
    expect(await readCodexNativeChildReplies(request, 'root', 'stranger')).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    expect(await readCodexNativeChildReplies(request, 'root', 'nested')).toEqual(['Starting', 'Complete token=[隐藏]']);
    expect(request.mock.calls.map(([method]) => method)).toEqual(['thread/list', 'thread/list', 'thread/items/list']);
  });

  it('reads recent replies on a legacy store without item pagination', async () => {
    const request = vi.fn(async method => {
      if (method === 'thread/list') return {data: threads};
      if (method === 'thread/items/list') throw Error('unsupported');
      return {data: [{items: [{type: 'agentMessage', text: 'Legacy reply'}]}]};
    });
    expect(await readCodexNativeChildReplies(request, 'root', 'child')).toEqual(['Legacy reply']);
  });

  it('keeps unavailable or stale historical state distinct from a running child', async () => {
    const request = vi.fn(async (method, params) => {
      if (method === 'thread/list') return {data: threads};
      if (params.threadId === 'saved') throw Error('not yet persisted');
      return {data: [{status: 'inProgress'}]};
    });
    expect(await listCodexNativeChildren(request, 'root')).toEqual(expect.arrayContaining([
      expect.objectContaining({id: 'nested', status: 'unknown'}),
      expect.objectContaining({id: 'saved', status: 'idle'}),
    ]));
  });
});
