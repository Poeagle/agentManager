import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectSkillsPanel } from '../src/components/ProjectSkillsPanel';
import { api, fetchJSON, type PlatformSkill, type SkillMarketplaceSearchResponse } from '../src/lib/api';

vi.mock('../src/components/FileExplorer', () => ({ FileExplorer: () => <div>File explorer</div> }));

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    fetchJSON: vi.fn(),
    api: {
      ...actual.api,
      rbac: { ...actual.api.rbac, me: vi.fn() },
      skills: {
        ...actual.api.skills,
        library: vi.fn(),
        list: vi.fn(),
        marketplaceSearch: vi.fn(),
        marketplaceInstall: vi.fn(),
        removePersonal: vi.fn(),
      },
    },
  };
});

const downloaded: PlatformSkill = {
  id: 'fixture-package', source: 'personal', name: 'React Helper', description: 'React help', entry: 'SKILL.md',
};
const builtin: PlatformSkill = {
  id: 'agent-docs', source: 'builtin', name: 'agent-docs', description: 'Platform guide', entry: 'SKILL.md',
};
const marketResponse: SkillMarketplaceSearchResponse = {
  query: '',
  providers: [{ id: 'clawhub', label: 'ClawHub', enabled: true, ok: true }],
  skills: [{
    id: 'clawhub:react-helper',
    provider: 'clawhub',
    providerLabel: 'ClawHub',
    slug: 'react-helper',
    name: 'React Helper',
    description: 'Helps with React.',
    author: 'acme',
    downloads: 1234,
    installs: 42,
    version: '1.0.0',
    url: 'https://clawhub.ai/acme/skills/react-helper',
    featured: false,
    official: false,
    installed: false,
  }],
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.rbac.me).mockResolvedValue({ permissions: { agent_api: 'write' } } as Awaited<ReturnType<typeof api.rbac.me>>);
  vi.mocked(api.skills.list).mockResolvedValue({ groups: [] });
  vi.mocked(api.skills.library).mockResolvedValue({ skills: [builtin] });
  vi.mocked(api.skills.marketplaceSearch).mockResolvedValue(marketResponse);
  vi.mocked(api.skills.marketplaceInstall).mockImplementation(async () => {
    vi.mocked(api.skills.library).mockResolvedValue({ skills: [builtin, downloaded] });
    vi.mocked(api.skills.marketplaceSearch).mockResolvedValue({
      ...marketResponse, skills: [{ ...marketResponse.skills[0], installed: true }],
    });
    return { ok: true, skill: downloaded };
  });
  vi.mocked(fetchJSON).mockImplementation(async (endpoint) => {
    if (endpoint.startsWith('/knowledge?')) return { items: [], can_write: true, can_recover_drafts: false, can_promote: false };
    const file = new URL(endpoint, 'http://test.invalid').searchParams.get('file');
    return file ? { content: '# Read on demand', file_path: `/fixture/${file}` } : { root: 'Skill', files: ['SKILL.md', 'references/guide.md', 'script.py'] };
  });
});

function view(projectId: string, currentUserId = 'owner') {
  const project = { id: projectId, name: projectId, path: `/fixtures/${projectId}`, description: null, color: '', created_at: '' };
  return <ProjectSkillsPanel key={currentUserId + projectId} projects={[project]} currentUserId={currentUserId} />;
}

describe('Platform Skill library', () => {
  it('downloads one copy and previews its files from another project', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    const panel = render(<QueryClientProvider client={client}>{view('project-one')}</QueryClientProvider>);

    await user.click(screen.getByRole('button', { name: '浏览 Skill 市场' }));
    expect(await screen.findByText('React Helper')).toBeInTheDocument();
    expect(screen.queryByRole('complementary', { name: 'Skills 目录' })).not.toBeInTheDocument();
    expect(vi.mocked(fetchJSON).mock.calls.some(([url]) => url.startsWith('/skills/library/'))).toBe(false);
    await user.click(screen.getByRole('button', { name: '下载到我的 Skills' }));
    await waitFor(() => expect(api.skills.marketplaceInstall).toHaveBeenCalledWith(
      'project-one', expect.objectContaining({ slug: 'react-helper' }),
    ));
    expect(await screen.findByRole('button', { name: '已下载' })).toBeDisabled();
    expect(vi.mocked(fetchJSON).mock.calls.some(([url]) => url.startsWith('/skills/library/'))).toBe(false);

    panel.rerender(<QueryClientProvider client={client}>{view('project-two')}</QueryClientProvider>);
    await user.click(await screen.findByRole('button', { name: '查看 React Helper', exact: true }));
    expect(await screen.findByRole('heading', { name: 'Read on demand' })).toBeInTheDocument();
    expect(fetchJSON).toHaveBeenCalledWith('/skills/library/personal/fixture-package?file=SKILL.md', expect.anything());
    const header = within(screen.getByRole('dialog', { name: 'React Helper' }).querySelector('header')!);
    await user.click(header.getByRole('button', { name: '查看源码' }));
    expect(header.getByRole('button', { name: '返回预览' })).toBeVisible();
    expect(screen.getByText('# Read on demand')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'SKILL.md', exact: true }));
    expect(screen.getByRole('heading', { name: 'Read on demand' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'guide.md' }));
    expect(await screen.findByText('/fixture/references/guide.md')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'script.py' }));
    expect(await screen.findByText('/fixture/script.py')).toBeInTheDocument();
    expect(header.queryByRole('button', { name: /查看源码|返回预览/ })).not.toBeInTheDocument();

    vi.mocked(api.skills.library).mockResolvedValue({ skills: [builtin] });
    panel.rerender(<QueryClientProvider client={client}>{view('project-two', 'other')}</QueryClientProvider>);
    expect(screen.queryByRole('button', { name: '查看 React Helper', exact: true })).not.toBeInTheDocument();
  });

  it('omits empty Skill directories and keeps the project creation action available', async () => {
    vi.mocked(api.skills.list).mockResolvedValue({ groups: [{
      key: 'codex:project', tool: 'codex', toolLabel: 'Codex / 通用 Agents', scope: 'project',
      label: '本项目 · .agents/skills', dir: '/project/.agents/skills', readOnly: false, skills: [],
    }] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    render(<QueryClientProvider client={client}>{view('project-one')}</QueryClientProvider>);

    expect(await screen.findByRole('button', { name: '查看 agent-docs' })).toBeInTheDocument();
    expect(screen.queryByText('本项目 · .agents/skills')).not.toBeInTheDocument();
    expect(screen.queryByText('我的 Skills', { exact: true })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: '新建项目 Skill' }));
    expect(await screen.findByRole('combobox', { name: '目录' })).toHaveTextContent('本项目 · .agents/skills');
  });

  it('opens details in a dialog and offers deletion only for writable rows', async () => {
    vi.mocked(api.skills.library).mockResolvedValue({ skills: [builtin, downloaded] });
    vi.mocked(api.skills.removePersonal).mockImplementation(async () => {
      vi.mocked(api.skills.library).mockResolvedValue({ skills: [builtin] });
      return { ok: true };
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const user = userEvent.setup();
    render(<QueryClientProvider client={client}>{view('project-one')}</QueryClientProvider>);
    const open = await screen.findByRole('button', { name: '查看 agent-docs', exact: true });
    await user.click(open);
    const detail = await screen.findByRole('dialog', { name: 'agent-docs' });
    expect(await within(detail).findByRole('heading', { name: 'Read on demand' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(open).toHaveFocus();
    expect(screen.queryByRole('button', { name: '删除 agent-docs' })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: '删除 React Helper' }));
    await user.click(within(screen.getByRole('dialog', { name: '删除技能' })).getByRole('button', { name: '删除', exact: true }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '查看 React Helper', exact: true })).not.toBeInTheDocument());
    expect(api.skills.removePersonal).toHaveBeenCalledWith(downloaded.id);
  });
});

it('starts project memory and dream reads on intent and reuses each read on open',async()=>{
  const user=userEvent.setup();
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  render(<QueryClientProvider client={client}>{view('project-one')}</QueryClientProvider>);
  const shared=await screen.findByRole('button',{name:'共享知识'});
  const calls=(part:string)=>vi.mocked(fetchJSON).mock.calls.filter(([url])=>url.includes(part)).length;
  await user.hover(shared);
  await waitFor(()=>expect(calls('kind=memory')).toBe(1));
  // The idle read can start before the pointer reaches the button.
  vi.mocked(fetchJSON).mockImplementation(url => url.includes('/knowledge/dreams')
    ? new Promise(() => {}) : Promise.resolve({items:[]}));
  await user.click(shared);
  const dreams=screen.getByRole('button',{name:'梦境'});
  await user.hover(dreams);
  await waitFor(()=>expect(calls('/knowledge/dreams')).toBe(1));
  await user.click(dreams);
  expect(calls('kind=memory')).toBe(1);
  expect(calls('/knowledge/dreams')).toBe(1);
  client.clear();
});

it('starts one bounded batch per scope and keeps individual project keys on intent',async()=>{
  const {prepareSkills}=await import('../src/lib/workspace-queries');
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const projects=Array.from({length:10},(_,i)=>({id:'p'+i,name:'project '+i,path:'/fixture/'+i,description:null,color:'',created_at:''}));
  vi.mocked(fetchJSON).mockImplementation(async url=>{
    if(!url.includes('/workspace?'))return {items:[]};
    const ids=new URL(url,'http://test.invalid').searchParams.get('project_ids')!.split(',');
    return {projects:ids.map(project_id=>({project_id,data:url.startsWith('/skills')?{groups:[]}:{items:[]}}))};
  });
  prepareSkills(client,projects,'owner');
  await waitFor(()=>expect(client.isFetching()).toBe(0));
  const batches=vi.mocked(fetchJSON).mock.calls.filter(([url])=>url.includes('/workspace?'));
  expect(batches).toHaveLength(3);
  expect(client.getQueryData(['skills','p7','owner'])).toEqual({groups:[]});
  expect(client.getQueryData(['skills','p7','other'])).toBeUndefined();
  expect(client.getQueryData(['skills','p8','owner'])).toBeUndefined();
  client.clear();
});

it('continues at page 50, isolates a denied project and cancels only the departing query',async()=>{
  const {knowledgeQueries}=await import('../src/lib/workspace-queries');
  const [a,b,c]=knowledgeQueries([{id:'a'},{id:'b'},{id:'c'}],'project','memory','','user');
  const abort=new AbortController();
  let finish!:()=>void;
  vi.mocked(fetchJSON).mockImplementation(async (url,init)=>{
    if(url.includes('/workspace?')){
      await new Promise<void>(resolve=>{finish=resolve;});
      expect(init?.signal?.aborted).toBe(false);
      return {projects:[
        {project_id:'c',error:404},
        {project_id:'b',data:{items:Array.from({length:50},(_,i)=>({id:String(i)}))}},
        {project_id:'a',data:{items:[]}},
      ]};
    }
    expect(url).toContain('offset=50');
    return {items:[{id:'next'}]};
  });
  const result=Promise.allSettled([a.queryFn({signal:abort.signal}),b.queryFn({signal:new AbortController().signal}),c.queryFn({signal:new AbortController().signal})]);
  await Promise.resolve();
  abort.abort();
  finish();
  const rows=await result;
  expect(rows.map(row=>row.status)).toEqual(['rejected','fulfilled','rejected']);
  if(rows[1].status==='fulfilled')expect(rows[1].value.items).toHaveLength(51);
  expect(fetchJSON).toHaveBeenCalledTimes(2);
});

it('groups pending draft reads for eligible projects without combining their results',async()=>{
  const {draftQueries}=await import('../src/lib/workspace-queries');
  vi.mocked(fetchJSON).mockClear().mockResolvedValueOnce({projects:[
    {project_id:'a',data:{drafts:[{id:'mine'}]}},{project_id:'b',data:{drafts:[]}},
  ]});
  const queries=draftQueries([{id:'a'},{id:'b'}],'project','owner');
  const result=await Promise.all(queries.map(query=>query.queryFn({signal:new AbortController().signal})));
  expect(fetchJSON).toHaveBeenCalledTimes(1);
  expect(result).toEqual([{drafts:[{id:'mine'}]},{drafts:[]}]);
});

it('prepares larger workspaces in bounded batches and only rereads invalidated skills',async()=>{
  const {prepareWorkspaceSkills}=await import('../src/lib/workspace-queries');
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const projects=Array.from({length:100},(_,i)=>({id:'w'+i,name:'p'+i,path:'/work/'+i,description:null,color:'',created_at:''}));
  const sizes:number[]=[];
  vi.mocked(fetchJSON).mockImplementation(async url=>{
    if(!url.includes('/workspace?'))return {items:[]};
    const ids=new URL(url,'http://test.invalid').searchParams.get('project_ids')!.split(',');
    sizes.push(ids.length);
    return {projects:ids.map(project_id=>({project_id,data:url.startsWith('/skills')?{groups:[]}:{items:[]}}))};
  });
  try {
    await prepareWorkspaceSkills(client,projects,'owner');
    expect(sizes).toEqual(Array(24).fill(8));
    expect(client.getQueryData(['skills','w15','owner'])).toEqual({groups:[]});
    expect(client.getQueryData(['skills','w63','owner'])).toEqual({groups:[]});
    expect(client.getQueryData(['skills','w64','owner'])).toBeUndefined();
    expect(client.getQueryData(['skills','w15','other'])).toBeUndefined();
    await client.invalidateQueries({queryKey:['skills','w15']});
    await prepareWorkspaceSkills(client,projects,'owner');
    expect(api.skills.list).toHaveBeenCalledTimes(1);
    expect(api.skills.list).toHaveBeenCalledWith('w15');
    expect(sizes).toHaveLength(24);
  } finally {client.clear();}
});

it('starts the dream summary when shared memory opens even without a browser idle period', async () => {
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  vi.stubGlobal('requestIdleCallback', () => 1);
  vi.stubGlobal('cancelIdleCallback', () => {});
  const panel = render(<QueryClientProvider client={client}>{view('project-one')}</QueryClientProvider>);
  try {
    await userEvent.click(await screen.findByRole('button', {name:'共享知识'}));
    await screen.findByRole('button', {name:'梦境'});
    const reads = () => vi.mocked(fetchJSON).mock.calls.filter(([url]) => url.includes('/knowledge/dreams'));
    await waitFor(() => expect(reads()).toHaveLength(1));
  } finally {
    panel.unmount();
    client.clear();
    vi.unstubAllGlobals();
  }
});

it('stops speculative work after the first batch if the workspace is no longer current', async () => {
  const {prepareWorkspaceSkills} = await import('../src/lib/workspace-queries');
  const client = new QueryClient({defaultOptions:{queries:{retry:false}}});
  const projects = Array.from({length:200},(_,i)=>({id:'s'+i,name:'p',path:'/fixture/'+i,description:null,color:null,created_at:''}));
  let cancelled = false;
  vi.mocked(fetchJSON).mockImplementation(async url=>{
    if (!url.includes('/workspace?')) return {items:[]};
    cancelled=true;
    const ids=new URL(url,'http://test.invalid').searchParams.get('project_ids')!.split(',');
    return {projects:ids.map(project_id=>({project_id,data:url.startsWith('/skills')?{groups:[]}:{items:[]}}))};
  });
  try {
    await prepareWorkspaceSkills(client,projects,'owner',()=>cancelled);
    expect(client.getQueryData(['skills','s7','owner'])).toEqual({groups:[]});
    expect(client.getQueryState(['skills','s8','owner'])).toBeUndefined();
  } finally {client.clear();}
});

it.each([undefined,'格式不完整'])('keeps dream actions with pending memories and warning %s',async warning=>{
  const user=userEvent.setup();
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const at='2026-12-28T19:00:00.000Z';
  vi.mocked(fetchJSON).mockImplementation(async url=>url.includes('/knowledge/dreams')?
    {inventory:{memories:74,pending:3},checked:at,lastApplied:at,settings:{enabled:true,ai:true},
      latest:{at,applied:1,retained:1,warning}}:{items:[],can_write:true});
  render(<QueryClientProvider client={client}>{view('project-one')}</QueryClientProvider>);
  await user.click(await screen.findByRole('button',{name:'共享知识'}));
  await user.click(await screen.findByRole('button',{name:'梦境'}));
  const table=await screen.findByRole('table',{name:'项目梦境'});
  expect(await within(table).findByText(/已应用 1 项.*保留 1 组/)).toBeVisible();
  expect(within(table).getByText('3')).toBeVisible();
  client.clear();
});

it('shows the last applied count after recovery and keeps historical warnings out of current status',async()=>{
  const user=userEvent.setup();
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const at='2026-12-28T19:00:00.000Z';
  vi.mocked(fetchJSON).mockImplementation(async url=>url.includes('/knowledge/dreams')?
    {inventory:{memories:74,pending:0},checked:at,lastApplied:at,settings:{enabled:true,ai:true},
      latest:{at,applied:1,retained:1,warning:"部分返回不完整"}}:{items:[],can_write:true});
  render(<QueryClientProvider client={client}>{view('project-one')}</QueryClientProvider>);
  await user.click(await screen.findByRole('button',{name:'共享知识'}));
  await user.click(await screen.findByRole('button',{name:'梦境'}));
  const table=await screen.findByRole('table',{name:'项目梦境'});
  expect(await within(table).findByText(/已应用 1 项.*保留 1 组/)).toBeVisible();
  expect(within(table).queryByText(/有提示/)).toBeNull();
  client.clear();
});

it('saves a scoped dream model together with the existing schedule and restores automatic selection',async()=>{
  const user=userEvent.setup();
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const model={agentId:'test',modelId:'chosen'};
  const settings={enabled:true,ai:true,onChanges:true,time:'04:10',mode:'smart'};
  const state={version:3,settings,availableModels:[model],runs:[],timezone:'Asia/Shanghai',next:null,inventory:{memories:3,pending:1}};
  vi.mocked(fetchJSON).mockImplementation(async (url,init)=>{
    if (!url.includes('/knowledge/dreams')) return {items:[],can_write:true};
    if (init?.method==='POST') {
      const body=JSON.parse(String(init.body));
      state.settings=body.command.settings;
      state.version++;
    }
    return {...state};
  });
  render(<QueryClientProvider client={client}>{view('project-one')}</QueryClientProvider>);
  await user.click(await screen.findByRole('button',{name:'共享知识'}));
  await user.click(await screen.findByRole('button',{name:'梦境'}));
  await user.click((await screen.findAllByRole('button',{name:'查看详情'}))[0]);
  const open=async()=>{
    await user.click(await screen.findByRole('button',{name:'整理设置'}));
    return screen.findByRole('combobox',{name:'整理模型'});
  };
  await user.selectOptions(await open(),'test · chosen');
  await user.click(screen.getByRole('button',{name:'保存设置'}));
  await waitFor(()=>expect(state.settings).toEqual({...settings,model}));
  const select=await open();
  expect(select).toHaveDisplayValue('test · chosen');
  await user.selectOptions(select,'自动选择');
  expect(screen.getByText(/执行者已授权账号的默认模型/)).toBeVisible();
  await user.click(screen.getByRole('button',{name:'保存设置'}));
  await waitFor(()=>expect(state.settings).toEqual(settings));
  client.clear();
});

it('shows one row per dream adjustment and undoes the original index after sorting',async()=>{
  const user=userEvent.setup();
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const at='2026-12-28T19:00:00.000Z';
  const proposals=['Zeta','Alpha'].map(title=>({action:'simplify',reason:'去除重复',status:'applied',
    before:[{title,kind:'memory',id:title,content:'原文'}],after:[{title,kind:'memory',id:title,content:'新内容'}]}));
  const state={version:1,settings:{enabled:true,ai:true},checked:at,inventory:{memories:2,pending:0,skills:0},
    runs:[{id:'latest',at,trigger:'daily',count:2,reviewed:2,proposals}]};
  const sent=vi.fn();
  vi.mocked(fetchJSON).mockImplementation(async (url,init)=>{
    if(!url.includes('/knowledge/dreams')) return {items:[],can_write:true};
    if(init?.method==='POST') sent(JSON.parse(String(init.body)).command);
    return state;
  });
  render(<QueryClientProvider client={client}>{view('project-one')}</QueryClientProvider>);
  await user.click(await screen.findByRole('button',{name:'共享知识'}));
  await user.click(await screen.findByRole('button',{name:'梦境'}));
  await user.click((await screen.findAllByRole('button',{name:'查看详情'}))[0]);
  const table=await screen.findByRole('table',{name:'梦境调整记录'});
  expect(within(table).getAllByRole('row')).toHaveLength(3);
  await user.click(within(table).getByText('记忆标题'));
  const first=within(table).getAllByRole('row')[1];
  expect(first).toHaveTextContent('Alpha');
  await user.click(within(first).getByRole('button',{name:'详情'}));
  const dialog=await screen.findByRole('dialog',{name:/Alpha/});
  expect(dialog).toHaveTextContent('整理前');
  expect(dialog).toHaveTextContent('整理后');
  await user.click(within(dialog).getByRole('button',{name:'撤销此项'}));
  await waitFor(()=>expect(sent).toHaveBeenCalledWith({action:'undo',run:'latest',index:1}));
  client.clear();
});

it.each([true,false])('distinguishes an empty schedule and historical missing reviews, empty=%s',async empty=>{
  const at='2026-12-28T19:00:00.000Z';
  const user=userEvent.setup();
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const proposals=['未收到完整的独立复核结果，保留来源。','已确认无需变更'].map((reason,i)=>({
    action:'review',reason,status:'retained',before:[{id:String(i),title:'记忆'+i}],after:[]}));
  const state={version:1,settings:{enabled:true,ai:true},next:at,checked:empty?undefined:at,
    inventory:{memories:empty?0:2,pending:empty?0:1,skills:0},
    runs:empty?[]:[{id:'latest',at,trigger:'daily',count:2,warning:'格式不完整',proposals}]};
  vi.mocked(fetchJSON).mockImplementation(async url=>url.includes('/knowledge/dreams')?state:{items:[],can_write:true});
  render(<QueryClientProvider client={client}>{view('project-one')}</QueryClientProvider>);
  await user.click(await screen.findByRole('button',{name:'共享知识'}));
  await user.click(await screen.findByRole('button',{name:'梦境'}));
  await user.click((await screen.findAllByRole('button',{name:'查看详情'}))[0]);

  if(empty) expect(await screen.findByText(/定时检查会跳过/)).toBeVisible();
  else {
    expect(await screen.findByText(/缺复核 1 组/)).toHaveTextContent('保留 1 组');
    expect(screen.getByText('格式不完整')).toBeVisible();
    expect(screen.getByRole('heading',{name:'1 条记忆待整理'})).toBeVisible();
  }
  client.clear();
});
