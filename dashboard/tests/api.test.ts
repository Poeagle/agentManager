import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, scopeProjectFiles } from '../src/lib/api';

afterEach(() => vi.unstubAllGlobals());

describe('dashboard API client', () => {
  it('requests full schedule pages with the same project and cancellation signal', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ tasks:[{id:'a'}], next_offset:1 }))
      .mockResolvedValueOnce(Response.json({ tasks:[{id:'b'}], next_offset:null }));
    vi.stubGlobal('fetch', fetch);
    const {signal}=new AbortController();
    expect(await api.scheduledTasks.list('p',signal)).toEqual({tasks:[{id:'a'},{id:'b'}]});
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [index,[url,options]] of fetch.mock.calls.entries()) {
      const query=new URL(url,'http://localhost').searchParams;
      expect(Object.fromEntries(query)).toMatchObject({project_id:'p',view:'full',limit:'100',offset:String(index)});
      expect(options.signal).toBe(signal);
    }
  });
  it('carries the selected project on all file read/write/export operations', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const files = scopeProjectFiles(api.files, 'project-1');
    await files.list('/project');
    await files.read('/project/a');
    await files.write('/project/a', 'content');
    await files.diff('/project/a', '/project/b');
    await files.rename('/project/a', 'b');
    await files.delete('/project/a');
    await files.move('/project/a', '/project/sub');
    await files.copy('/project/a', '/project/sub');
    await files.export('/project/a');
    await files.preview('/project/a');
    expect(fetchMock).toHaveBeenCalledTimes(10);
    expect(fetchMock.mock.calls[4][0]).toContain('/files/move?');
    expect(JSON.parse(fetchMock.mock.calls[4][1].body)).toEqual({src:'/project/a',new_name:'b'});
    for (const index of [6,7]) expect(JSON.parse(fetchMock.mock.calls[index][1].body)).toEqual({src:'/project/a',dest_dir:'/project/sub'});
    for (const [url] of fetchMock.mock.calls) {
      expect(new URL(url, 'http://localhost').searchParams.get('project_id')).toBe('project-1');
    }
  });
  it('sends explicit target states for Git and status line changes',async()=>{
    const fetch=vi.fn().mockImplementation(async()=>Response.json({ok:true}));
    vi.stubGlobal('fetch',fetch);
    await api.git.setStaged('/repo',['file'],false);
    await api.settings.statusline.setInstalled(true);
    expect(fetch.mock.calls.map(([url,options])=>[url,options.method,JSON.parse(options.body)])).toEqual([
      ['/api/git/index','PUT',{path:'/repo',files:['file'],staged:false}],
      ['/api/settings/statusline','PUT',{installed:true}],
    ]);
  });
  it('marks automatic resume requests for server-side circuit breaking', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      ok: true,
      session: { id: 'session-1' },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await api.sessions.resume('session-1', true);

    expect(fetchMock).toHaveBeenCalledWith('/api/sessions/session-1/resume', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ automatic: true }),
    }));
  });

  it('encodes durable user-state keys and payloads', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const value = { activeTerminalId: 'session-1' };

    await api.userState.set('project:abc', value);

    expect(fetchMock).toHaveBeenCalledWith('/api/user-state/project%3Aabc', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ value }),
    }));
  });

  it('surfaces the server error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: 'No native conversation' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    })));
    await expect(api.sessions.resume('missing')).rejects.toThrow('No native conversation');
  });

  it('reads the global Codex quota without tying it to a project or tab type', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({
      quota: { remainingPercent: 65 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    await api.agentQuota.read('codex');

    expect(fetchMock).toHaveBeenCalledWith('/api/agent-quota/codex', expect.objectContaining({ headers: {} }));
  });

  it('requests project session history without filtering by runtime', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ sessions: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    const { signal } = new AbortController();
    await api.sessions.list(undefined, 'project-1', signal);

    expect(fetchMock).toHaveBeenCalledWith('/api/sessions?project_id=project-1', expect.objectContaining({ headers: {}, signal }));
  });

  it('bounds the batch submission wait and reports an unknown result without retrying', async () => {
    const timeout = AbortSignal.abort(new DOMException('Timeout', 'TimeoutError'));
    const timeoutSignal = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout);
    try {
      const fetchMock = vi.fn((_url: string, init?: RequestInit) => init?.signal?.aborted
        ? Promise.reject(init.signal.reason) : Promise.resolve(new Response('{}')));
      vi.stubGlobal('fetch', fetchMock);
      await expect(api.sessions.queueEndedRecordDeletions('second-project', ['session'])).rejects.toThrow('未能确认删除提交结果');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      timeoutSignal.mockRestore();
    }
  });

  it('sends enhancement requests through the server with the active agent id', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ prompt: 'Improved prompt' }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await api.promptEnhancer.enhance({ session_id: 'tab-1', prompt: 'fix it', mode: 'standard' });

    expect(fetchMock).toHaveBeenCalledWith('/api/prompt-enhancer/enhance', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ session_id: 'tab-1', prompt: 'fix it', mode: 'standard' }),
    }));
  });

  it('detects models through the server-side LLM proxy', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ models: ['gpt-4.1-mini'] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    vi.stubGlobal('fetch', fetchMock);

    await api.promptEnhancer.models({ endpoint: 'https://llm.example/v1' });

    expect(fetchMock).toHaveBeenCalledWith('/api/prompt-enhancer/models', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ endpoint: 'https://llm.example/v1' }),
    }));
  });

  it('streams Engine operation stages and keeps the completed Provider state', async () => {
    const provider = {
      id: 'provider-a',
      name: 'Provider A',
      kind: 'responses',
      enabled: true,
      managed: true,
      status: 'ready',
      statusText: 'Engine running',
      authentication: { status: 'authenticated', method: 'fixture' },
      models: ['model-a'],
      defaultModel: 'model-a',
      fields: [],
    };
    const body = [
      { type: 'progress', stage: 'command', message: 'Checking command', progress: 15 },
      { type: 'progress', stage: 'socket', message: 'Waiting for socket', progress: 75 },
      { type: 'complete', provider },
    ].map(event => JSON.stringify(event)).join('\n');
    const fetchMock = vi.fn().mockResolvedValue(new Response(`${body}\n`, {
      status: 200,
      headers: { 'Content-Type': 'application/x-ndjson' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const stages: string[] = [];

    const result = await api.agentManagement.providerActionStream(
      'codex',
      'provider-a',
      'restart',
      progress => stages.push(`${progress.progress}:${progress.message}`),
    );

    expect(stages).toEqual(['15:Checking command', '75:Waiting for socket']);
    expect(result.provider).toMatchObject({ id: 'provider-a', status: 'ready' });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/agent-management/codex/providers/provider-a/action-stream',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ action: 'restart' }),
      }),
    );
  });
  it('sends provider updates with PUT and reads the operation stream', async () => {
    const provider={id:'fixture',status:'ready'};
    const fetchMock=vi.fn().mockResolvedValue(new Response(JSON.stringify({type:'complete',provider})+'\n',{status:200}));
    vi.stubGlobal('fetch',fetchMock);
    expect(await api.agentManagement.updateProviderStream('codex','fixture',{fields:{models:['model']}})).toEqual({provider});
    expect(fetchMock).toHaveBeenCalledWith('/api/agent-management/codex/providers/fixture/update-stream',expect.objectContaining({method:'PUT'}));
  });
});
