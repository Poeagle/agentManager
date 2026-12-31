import { QueryClient, QueryClientProvider, QueryObserver } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectSessionCreateDialog } from '../src/components/ProjectSessionCreateDialog';
import { api, type Project, type Session } from '../src/lib/api';
import { builtinAgentDescriptors } from '../src/lib/agents';

vi.mock('../src/lib/api', async (original) => {
  const actual = await original<typeof import('../src/lib/api')>();
  return { ...actual, api: { ...actual.api, codexEnvironments: { ...actual.api.codexEnvironments, list: vi.fn(async()=>({environments:[{id:"native",name:"默认 Codex",kind:"native",enabled:true,allowed_user_ids:null}]})) }, sessions: { ...actual.api.sessions, launchModels:vi.fn(async()=>({models:[]})), prepare:vi.fn(async()=>({ready:true})), create: vi.fn() } } };
});
const project: Project = {
  id: 'p1', name: 'DolphinDB Manager', path: '/workspace/dolphindb-manager', description: null,
  color: '', created_at: '2026-10-14T00:00:00Z',
  tool_access: { can_session: true, can_terminal: true, session_clients: ['codex'] },
};
const created: Session = { id: 'new-session', project_id: 'p1', task: 'Test task', status: 'running', native_session_id:'native-ready', pid: null, started_at: null, completed_at: null, exit_code: null, created_at: '2026-10-14T00:00:00Z' };
beforeEach(() => { vi.clearAllMocks(); vi.mocked(api.sessions.create).mockResolvedValue({ ok: true, session: created }); });
function mount(selectSession?: (client: QueryClient) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const onClose = vi.fn(), onSessionCreated = vi.fn(() => selectSession?.(client));
  const view = render(<QueryClientProvider client={client}><ProjectSessionCreateDialog project={project} onClose={onClose} onSessionCreated={onSessionCreated} /></QueryClientProvider>);
  return { client, onClose, onSessionCreated, dispose: () => { view.unmount(); client.clear(); } };
}
describe('shared project creation dialog', () => {
  it.each([{status:'launching',native_session_id:'tentative'},{status:'running',native_session_id:null}] as const)(
    'does not open a new agent without a ready engine and a binding (%j)',async incomplete=>{
      vi.mocked(api.sessions.create).mockResolvedValueOnce({ok:true,session:{...created,...incomplete}});
      const mounted=mount();
      try {
        const submit=screen.getByRole('button',{name:'新建 agent'});
        await waitFor(()=>expect(submit).toBeEnabled());
        await userEvent.click(submit);
        expect(await screen.findByText(/尚未确认引擎就绪/)).toBeVisible();
        expect(mounted.onSessionCreated).not.toHaveBeenCalled();
        expect(mounted.onClose).not.toHaveBeenCalled();
        expect(api.sessions.create).toHaveBeenCalledOnce();
      } finally {mounted.dispose();}
    });
  it('requires a verified blank before allowing creation without starting a hidden agent',async()=>{
    let ready!:()=>void;
    vi.mocked(api.sessions.prepare).mockImplementationOnce(()=>new Promise(resolve=>{ready=()=>resolve({ready:true,count:1});}));
    const mounted=mount();
    try {
      await waitFor(()=>expect(api.sessions.prepare).toHaveBeenCalledWith(project,'native',undefined,undefined,'codex'));
      const button=screen.getByRole('button',{name:'新建 agent'});
      expect(button).toBeDisabled();
      expect(api.sessions.create).not.toHaveBeenCalled();
      ready();
      await waitFor(()=>expect(button).toBeEnabled());
      await userEvent.click(button);
      await waitFor(()=>expect(mounted.onSessionCreated).toHaveBeenCalledWith(created));
      expect(api.sessions.create).toHaveBeenCalledTimes(1);
    } finally { mounted.dispose(); }
  });
  it('shows authorized choices directly and cancels without creating a session', async () => {
    const user = userEvent.setup(), mounted = mount();
    try {
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
      expect(screen.queryByRole('option', { name: 'Claude' })).not.toBeInTheDocument();
      const mode = screen.getByRole('combobox', { name: '选择打开方式' });
      expect(mode).toHaveValue('codex');
      expect(mode).toHaveFocus();
      expect(screen.queryAllByRole('radio')).toHaveLength(0);
      await user.click(screen.getByRole('button', { name: '取消' }));
      expect(mounted.onClose).toHaveBeenCalled(); expect(api.sessions.create).not.toHaveBeenCalled();
    } finally { mounted.dispose(); }
  });
  it('opens without sending project instructions or a greeting and adds the returned session to the shared cache', async () => {
    const user = userEvent.setup(), mounted = mount();
    try {
      const submit=screen.getByRole('button',{name:'新建 agent'});await waitFor(()=>expect(submit).toBeEnabled());await user.click(submit);
      await waitFor(() => expect(mounted.onSessionCreated).toHaveBeenCalledWith(created));
      expect(api.sessions.create).toHaveBeenCalledWith({client_id:expect.stringMatching(/^[a-f0-9]{32}$/),project_id:'p1',project_path:project.path,mode:'session',cli_type:'codex',environment_id:'native',require_prepared:true});
      expect(mounted.client.getQueryData(['sessions'])).toEqual({ sessions: [created] });
      expect(mounted.client.getQueryData(['project-sessions', project.id])).toEqual({ sessions: [created] });
    } finally { mounted.dispose(); }
  });
  it('refreshes the authoritative lists after the workspace selects the new agent', async () => {
    const keys = [['sessions'], ['project-sessions', project.id]];
    const mounted = mount(client => {
      for (const queryKey of keys) expect(client.getQueryData(queryKey)).toEqual({ sessions: [created] });
    });
    const running = { ...created, status: 'running' as const, started_at:'2026-12-27T00:00:00Z' };
    const subscriptions = keys.map(queryKey => {
      mounted.client.setQueryData(queryKey, { sessions: [] });
      return new QueryObserver(mounted.client, {
        queryKey, queryFn: async () => ({ sessions: [running] }), staleTime: Infinity,
      }).subscribe(() => {});
    });
    try {
      const submit = screen.getByRole('button', { name: '新建 agent' });
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.click(submit);
      await waitFor(() => {
        for (const queryKey of keys) expect(mounted.client.getQueryData(queryKey)).toEqual({ sessions: [running] });
      });
    } finally {
      for (const unsubscribe of subscriptions) unsubscribe();
      mounted.dispose();
    }
  });
  it('creates a shareable session when personal knowledge is disabled', async () => {
    const user = userEvent.setup(), mounted = mount();
    try {
      await user.click(screen.getByRole('checkbox', { name: '使用个人记忆与 Skill' }));
      const submit = screen.getByRole('button', { name: '新建 agent' });
      await waitFor(() => expect(submit).toBeEnabled());
      await user.click(submit);
      await waitFor(() => expect(api.sessions.create).toHaveBeenCalledWith(expect.objectContaining({ allow_private_knowledge: false })));
    } finally { mounted.dispose(); }
  });
  it('omits standalone shell even with program execution permission', async () => {
    const mounted = mount();
    try {
      expect(screen.queryByRole('option',{name:/Terminal|终端/i})).not.toBeInTheDocument();
      expect(api.sessions.create).not.toHaveBeenCalled();
    } finally { mounted.dispose(); }
  });
  it('waits for the Claude Provider after switching from Codex and submits its identity', async () => {
    const supported = builtinAgentDescriptors();
    const p: Project = {
      ...project,
      agent_catalog: ['codex', 'claude'].map(id => supported.find(agent => agent.id === id)!),
      tool_access: { can_session: true, can_terminal: false, session_clients: ['codex', 'claude'] },
    };
    let resolveClaude!: (value: Awaited<ReturnType<typeof api.claudeEnvironments.list>>) => void;
    vi.spyOn(api.claudeEnvironments,'list').mockImplementationOnce(() => new Promise(resolve => { resolveClaude = resolve; }));
    const client = new QueryClient({defaultOptions:{queries:{retry:false},mutations:{retry:false}}});
    const view=render(<QueryClientProvider client={client}><ProjectSessionCreateDialog project={p} onClose={vi.fn()} onSessionCreated={vi.fn()}/></QueryClientProvider>);
    try {
      const submit = screen.getByRole('button', { name: '新建 agent' });
      await waitFor(() => expect(submit).toBeEnabled());
      fireEvent.change(screen.getByRole('combobox', { name: '选择打开方式' }), { target: { value: 'claude' } });
      expect(submit).toBeDisabled();
      fireEvent.click(submit);
      expect(api.sessions.create).not.toHaveBeenCalled();
      resolveClaude({
        current: 'claude-provider:anthropic',
        environments: [{ id: 'claude-provider:anthropic', name: 'Anthropic', kind: 'native', enabled: true, allowed_user_ids: null }],
      });
      await waitFor(()=>expect(screen.getByRole('combobox',{name:'新会话 Claude Provider'})).toHaveValue('claude-provider:anthropic'));
      await waitFor(()=>expect(screen.getByRole('button',{name:'新建 agent'})).toBeEnabled());
      fireEvent.click(screen.getByRole('button',{name:'新建 agent'}));
      await waitFor(()=>expect(api.sessions.create).toHaveBeenCalledWith(expect.objectContaining({cli_type:'claude',environment_id:'claude-provider:anthropic',client_id:expect.stringMatching(/^[a-f0-9]{32}$/)})));
    } finally {view.unmount();client.clear();}
  });
});

it.each(['codex','claude'])('uses the chosen phone name, account and model for %s without sending a prompt',async cli=>{
 const user=userEvent.setup();
 const client=new QueryClient();
 const p={...project,tool_access:{can_session:true,can_terminal:true,session_clients:[cli]}};
 const env=(id:string)=>({id,name:id,kind:'account' as const,enabled:true,allowed_user_ids:null,can_control:true});
 const options={current:'a',environments:[env('a'),env('b')]};
 if(cli==='claude')vi.spyOn(api.claudeEnvironments,'list').mockResolvedValueOnce(options);
 else vi.mocked(api.codexEnvironments.list).mockResolvedValueOnce(options);
 const read=vi.spyOn(api.sessions,'launchModels').mockImplementation(async(_,agent,id)=>({
   models:[{model_id:'model-'+id,reasoning_efforts:agent==='codex'?['high']:[],service_tiers:[]}],
 }));
 const phone={userId:'me',sessions:[{...created,created_by_user_id:'me',cli_type:cli}]};
 const view=render(<QueryClientProvider client={client}><ProjectSessionCreateDialog project={p} phone={phone} onSessionCreated={vi.fn()} onClose={vi.fn()}/></QueryClientProvider>);
 try{
   expect(screen.queryByRole('option',{name:'Terminal'})).toBeNull();
   const name=screen.getByLabelText('agent 名称');
   const model=await screen.findByRole('combobox',{name:'模型'});
   await screen.findByRole('option',{name:/model-a/i});
   await user.click(name);
   fireEvent.compositionStart(name);
   fireEvent.input(name,{target:{value:'ri zhi'},isComposing:true});
   fireEvent.keyDown(name,{key:'Enter',keyCode:229,isComposing:true});
   fireEvent.submit(name.closest('form')!);
   await waitFor(()=>expect(name).toHaveFocus());
   expect(name).toHaveValue('ri zhi');
   expect(api.sessions.create).not.toHaveBeenCalled();
   fireEvent.input(name,{target:{value:'  日志'},isComposing:true});
   fireEvent.compositionEnd(name,{data:'日志'});
   await user.keyboard('{End}核查  {Enter}');
   expect(name).toHaveValue('  日志核查  ');
   expect(api.sessions.create).not.toHaveBeenCalled();
   await user.selectOptions(model,'model-a');
   await user.selectOptions(screen.getByRole('combobox',{name:/新 agent Codex 环境|新会话 Claude Provider/}),'b');
   await screen.findByRole('option',{name:/model-b/i});
   expect(screen.queryByRole('option',{name:/model-a/i})).toBeNull();
   expect(screen.getByRole('combobox',{name:'模型'})).toHaveValue('');
   await user.selectOptions(screen.getByRole('combobox',{name:'模型'}),'model-b');
   await user.click(screen.getByRole('button',{name:'新建 agent'}));
   await waitFor(()=>expect(api.sessions.create).toHaveBeenCalledTimes(1));
   const body=vi.mocked(api.sessions.create).mock.calls[0][0];
   expect(body).toMatchObject({tab_name:'日志核查',project_id:p.id,mode:'session',cli_type:cli,
     environment_id:'b',launch_preference:{model_id:'model-b'}});
   expect(body).not.toHaveProperty('task');
 }finally{view.unmount();client.clear();read.mockRestore();}
});

it.each(['codex','claude'])('creates a named phone %s agent after the keyboard closes without compositionend',async cli=>{
  const client=new QueryClient();
  const onSessionCreated=vi.fn(),onClose=vi.fn();
  const p={...project,tool_access:{...project.tool_access,session_clients:[cli]}};
  const options={current:'a',environments:[{id:'a',name:'A',kind:'account' as const,enabled:true,allowed_user_ids:null,can_control:true}]};
  if(cli==='claude')vi.spyOn(api.claudeEnvironments,'list').mockResolvedValueOnce(options);
  else vi.mocked(api.codexEnvironments.list).mockResolvedValueOnce(options);
  const models=vi.spyOn(api.sessions,'launchModels').mockResolvedValue({models:[]});
  const view=render(<QueryClientProvider client={client}><ProjectSessionCreateDialog project={p}
    phone={{userId:'me',sessions:[]}} onSessionCreated={onSessionCreated} onClose={onClose}/></QueryClientProvider>);
  try{
    const submit=screen.getByRole('button',{name:'新建 agent'});
    await waitFor(()=>expect(submit).toBeEnabled());
    const name=screen.getByLabelText('agent 名称');
    name.focus();
    fireEvent.compositionStart(name);
    fireEvent.input(name,{target:{value:'xian liao'},isComposing:true});
    fireEvent.keyDown(name,{key:'Enter',keyCode:229,isComposing:true});
    fireEvent.submit(name.closest('form')!);
    expect(api.sessions.create).not.toHaveBeenCalled();
    fireEvent.input(name,{target:{value:'闲聊'},isComposing:false});
    name.blur();
    fireEvent.click(submit);
    await waitFor(()=>expect(onSessionCreated).toHaveBeenCalledWith(created));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.sessions.create).toHaveBeenCalledTimes(1);
    const body=vi.mocked(api.sessions.create).mock.calls[0][0];
    expect(body).toMatchObject({tab_name:'闲聊',environment_id:'a',cli_type:cli});
    expect(body).not.toHaveProperty('launch_preference');
  }finally{view.unmount();client.clear();models.mockRestore();}
});

describe('catalog-based managed launchers',()=>{
  it.each(['opencode','deepseek','pi','freehand'])('submits the authorized provider and model on %s',async id=>{
    const client=new QueryClient();
    const agent={...builtinAgentDescriptors()[0],id,label:id,idle_prepare:true,launch_providers:[
      {id:'provider:mock',name:'Mock',models:['one','two'],defaultModel:'one'},
      {id:'provider:second',name:'Second',models:['other'],defaultModel:'other'}]};
    const fixture={...project,agent_catalog:[agent],tool_access:{...project.tool_access!,session_clients:[id]}};
    const providerLabel=id==='deepseek'?'账号':'账号 / API Key';
    const view=render(<QueryClientProvider client={client}><ProjectSessionCreateDialog project={fixture}
      phone={id==='deepseek'?{userId:'u',sessions:[]}:undefined} onClose={()=>{}} onSessionCreated={()=>{}}/></QueryClientProvider>);
    try {
      expect(screen.getByLabelText('模型')).toHaveValue('one');
      fireEvent.change(screen.getByLabelText(providerLabel),{target:{value:'provider:second'}});
      expect(screen.getByLabelText('模型')).toHaveValue('other');
      fireEvent.change(screen.getByLabelText(providerLabel),{target:{value:'provider:mock'}});
      fireEvent.change(screen.getByLabelText('模型'),{target:{value:'two'}});
      await waitFor(()=>expect(api.sessions.prepare).toHaveBeenCalledWith(fixture,'provider:mock','two',undefined,id));
      await waitFor(()=>expect(screen.getByRole('button',{name:'新建 agent'})).toBeEnabled());
      await userEvent.click(screen.getByRole('button',{name:'新建 agent'}));
      await waitFor(()=>expect(api.sessions.create).toHaveBeenCalledWith(expect.objectContaining({
        cli_type:id,require_prepared:true,environment_id:'provider:mock',launch_preference:{model_id:'two'}})));
    } finally{view.unmount();client.clear();}
  });
  it('uses one source selector, keeps its account across engines and resets model effort',async()=>{
    const client=new QueryClient();
    const catalog=['pi','opencode'].map(id=>({...builtinAgentDescriptors()[0],id,label:id,idle_prepare:true,launch_providers:[
      {id:'api:'+id+':key',name:'API / A',models:['api'],defaultModel:'api'},
      {id:'provider:_sub_native',api_key_id:'_sub_native',name:'Codex · Example Pro',models:['one','two'],defaultModel:'one',
        reasoning_efforts:{one:['low','high'],two:['medium']}}]}));
    const view=render(<QueryClientProvider client={client}><ProjectSessionCreateDialog project={{...project,agent_catalog:catalog,
      tool_access:{...project.tool_access!,session_clients:['pi','opencode']}}} onClose={vi.fn()} onSessionCreated={vi.fn()}/></QueryClientProvider>);
    try {
      const choose=(label:string,value:string)=>fireEvent.change(screen.getByLabelText(label),{target:{value}});
      expect(screen.getAllByLabelText('账号 / API Key')).toHaveLength(1);
      choose('选择打开方式','pi');
      choose('账号 / API Key','provider:_sub_native');
      choose('推理强度','high');
      choose('模型','two');
      expect(screen.getByLabelText('推理强度')).toHaveValue('');
      choose('选择打开方式','opencode');
      expect(screen.getByLabelText('账号 / API Key')).toHaveValue('provider:_sub_native');
      choose('推理强度','low');
      await waitFor(()=>expect(api.sessions.prepare).toHaveBeenCalledWith(expect.anything(),'provider:_sub_native','one',undefined,'opencode','low'));
      await waitFor(()=>expect(screen.getByRole('button',{name:'新建 agent'})).toBeEnabled());
      await userEvent.click(screen.getByRole('button',{name:'新建 agent'}));
      await waitFor(()=>expect(api.sessions.create).toHaveBeenCalledWith(expect.objectContaining({
        cli_type:'opencode',environment_id:'provider:_sub_native',launch_preference:{model_id:'one',reasoning_effort:'low'}})));
    } finally {view.unmount();client.clear();}
  });
  it('offers ordinary creation only on an explicit click after a failed preparation', async()=>{
    const client=new QueryClient();
    const agent={...builtinAgentDescriptors()[0],id:'pi',idle_prepare:true,launch_providers:[
      {id:'env',name:'Local',models:['m'],defaultModel:'m'}]};
    const fixture={...project,agent_catalog:[agent],tool_access:{...project.tool_access!,session_clients:['pi']}};
    vi.mocked(api.sessions.prepare).mockRejectedValueOnce(new Error('No standby available'));
    const view=render(<QueryClientProvider client={client}><ProjectSessionCreateDialog project={fixture}
      onClose={()=>{}} onSessionCreated={()=>{}}/></QueryClientProvider>);
    try {
      expect(await screen.findByRole('alert')).toHaveTextContent('可直接新建');
      expect(api.sessions.create).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole('button',{name:'新建 agent'}));
      await waitFor(()=>expect(api.sessions.create).toHaveBeenCalledTimes(1));
      expect(vi.mocked(api.sessions.create).mock.calls[0][0]).not.toHaveProperty('require_prepared');
    } finally {view.unmount();client.clear();}
  });
  it('blocks creation without an accessible provider',()=>{
    const client=new QueryClient();
    const agent={...builtinAgentDescriptors()[0],id:'custom',launch_providers:[]};
    const view=render(<QueryClientProvider client={client}><ProjectSessionCreateDialog
      project={{...project,agent_catalog:[agent],tool_access:{...project.tool_access!,session_clients:['custom']}}}
      onClose={()=>{}} onSessionCreated={()=>{}}/></QueryClientProvider>);
    try {
      expect(screen.getByRole('alert')).toHaveTextContent('暂无已授权');
      expect(screen.getByRole('button',{name:'新建 agent'})).toBeDisabled();
    }finally{view.unmount();client.clear();}
  });
});

describe('foreground provider preparation', () => {
  it('prepares an authorized implicit account from the catalog without assuming an engine name',async()=>{
    const {foregroundDefault}=await import('../src/components/project-open-modes');
    const agent={...builtinAgentDescriptors()[0],id:'future',idle_prepare:true,idle_default_environment:'default-engine'};
    const fixture={...project,agent_catalog:[agent],tool_access:{...project.tool_access!,session_clients:['future']}};
    expect(foregroundDefault(fixture)).toEqual({engine:'future',environment:'default-engine'});
    expect(foregroundDefault({...fixture,tool_access:project.tool_access})).toBeUndefined();
    expect(foregroundDefault({...fixture,agent_catalog:[{...agent,idle_prepare:false}]})).toBeUndefined();
  });

  it.each(['pi','deepseek','opencode','freehand'])('only warms the current owner’s recent authorized %s default', async id => {
    const { foregroundProvider } = await import('../src/components/project-open-modes');
    const agent={...builtinAgentDescriptors()[0],id,idle_prepare:true,launch_providers:[
      {id:'default',name:'Default',models:['one'],defaultModel:'one'}]};
    const fixture={...project,agent_catalog:[agent],tool_access:{...project.tool_access!,session_clients:[id,'codex']}};
    const recent={...created,agent_id:id,project_id:project.id,created_by_user_id:'owner',mode:'session' as const,created_at:'2026-12-10'};
    const other={...recent,agent_id:'codex',created_at:'2026-12-12'};
    expect(foregroundProvider(fixture, 'owner', [recent,{...other,created_by_user_id:'another'},{...other,project_id:'elsewhere'}]))
      .toEqual({engine:id,environment:'default',model:'one'});
    expect(foregroundProvider(fixture,'owner',[recent,other])).toBeUndefined();
    expect(foregroundProvider({...fixture,tool_access:project.tool_access},'owner',[recent])).toBeUndefined();
    expect(foregroundProvider(fixture,'owner',[])).toBeUndefined();
  });
});
