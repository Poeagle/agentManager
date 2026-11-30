import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {render,screen,fireEvent,waitFor,within,act} from '@testing-library/react';
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
import {CodexAccountProviderEditor} from '../src/components/CodexAccountProviderEditor';
import {EnvironmentDiagnostic} from '../src/components/CodexEnvironmentPanel';
import {ConversationEnvironmentSelector} from '../src/components/ConversationEnvironmentSelector';
import {ProjectSessionCreateDialog} from '../src/components/ProjectSessionCreateDialog';
import {copyConversationText} from '../src/lib/conversation-clipboard';
import {api,type Project,type CodexEnvironment,type Session} from '../src/lib/api';
vi.mock('../src/lib/api',async original=>{const actual=await original<typeof import('../src/lib/api')>();return {...actual,api:{...actual.api,projects:{...actual.api.projects,list:vi.fn(async()=>({projects:[]}))},codexEnvironments:{management:vi.fn(),list:vi.fn(),save:vi.fn(),checkConnection:vi.fn(),preflight:vi.fn(),forSession:vi.fn(),sessionPreflight:vi.fn(),transfer:vi.fn(),usage:vi.fn(),remove:vi.fn(),closeTabs:vi.fn()},claudeEnvironments:{list:vi.fn()},sessions:{...actual.api.sessions,create:vi.fn()}}};});
vi.mock('../src/lib/conversation-clipboard',()=>({copyConversationText:vi.fn(async()=>{})}));
const native:CodexEnvironment={id:'native',name:'xlli 默认账号',kind:'native',enabled:true,allowed_user_ids:null};
const account:CodexEnvironment={id:'account:ymchen',name:'ymchen Codex',kind:'account',enabled:true,allowed_user_ids:['ymchen'],connection:{authMethod:'key',username:'ymchen',port:22,identityFile:'',codexCommand:'codex',codexHome:''}};
const model={model:'fixture-model',provider:'openai',name:'Fixture',description:'',efforts:[{value:'high',description:''}],defaultEffort:'high'};
let client:QueryClient;
beforeEach(()=>{vi.clearAllMocks();client=new QueryClient({defaultOptions:{queries:{retry:false}}});vi.mocked(api.codexEnvironments.management).mockResolvedValue({environments:[native,account],users:[{id:'ymchen',username:'ymchen',display_name:null},{id:'xlli',username:'xlli',display_name:null}]});vi.mocked(api.codexEnvironments.list).mockResolvedValue({environments:[account]});vi.mocked(api.claudeEnvironments.list).mockResolvedValue({current:'anthropic',environments:[{id:'anthropic',name:'Anthropic 原生',kind:'native',enabled:true,allowed_user_ids:null,can_control:true},{id:'claude-provider:xindu',name:'Xindu',kind:'provider',enabled:true,allowed_user_ids:null,provider:'xindu',auth_mode:'api',can_control:true}]});vi.mocked(api.codexEnvironments.forSession).mockResolvedValue({current:'native',environments:[{...native,can_control:true},{...account,can_control:true}]});vi.mocked(api.codexEnvironments.sessionPreflight).mockResolvedValue({ok:true,checks:[{stage:'codex_authentication',ok:true,message:'已登录'}],models:[model]});vi.mocked(api.codexEnvironments.transfer).mockResolvedValue({ok:true});vi.mocked(api.codexEnvironments.usage).mockResolvedValue({tabs:[],busy:false,verified:true});vi.mocked(api.codexEnvironments.remove).mockResolvedValue({ok:true});});
afterEach(()=>client.clear());
const mount=(child:React.ReactNode)=>render(<QueryClientProvider client={client}>{child}</QueryClientProvider>);
describe('Codex environments UI',()=>{
 it('explains executable-only input immediately and prevents misleading SSH checks with CLI flags',async()=>{
  mount(<CodexAccountProviderEditor onSaved={vi.fn()}/>);
  fireEvent.change(screen.getByRole('textbox',{name:'账号 Provider 名称'}),{target:{value:'Private'}});
  fireEvent.change(screen.getByRole('textbox',{name:'系统用户名'}),{target:{value:'ymchen'}});
  fireEvent.change(screen.getByRole('combobox',{name:'SSH 认证方式'}),{target:{value:'key'}});
  expect(screen.getByLabelText('账号连接预检').compareDocumentPosition(screen.getByRole('textbox',{name:'Codex 命令'})) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const command=screen.getByRole('textbox',{name:'Codex 命令'});
  fireEvent.change(command,{target:{value:'codex --dangerously-bypass-approvals-and-sandbox'}});
  expect(command).toHaveAttribute('aria-invalid','true');expect(screen.getByRole('alert')).toHaveTextContent('例如填写 codex');
  expect(screen.getByRole('button',{name:'预检连接、已有登录、模型与项目'})).toBeDisabled();expect(screen.getByRole('button',{name:'保存账号 Provider'})).toBeDisabled();
  expect(api.codexEnvironments.checkConnection).not.toHaveBeenCalled();
  fireEvent.change(command,{target:{value:'codex'}});expect(command).toHaveAttribute('aria-invalid','false');expect(screen.getByRole('button',{name:'保存账号 Provider'})).toBeEnabled();
 });
 it('keeps occupancy hidden until Delete opens a dialog and closes it without deleting anything on cancel',async()=>{
  vi.mocked(api.codexEnvironments.usage).mockResolvedValue({tabs:[{id:'s',user_id:'ymchen',username:'ymchen',project_id:'p',project_name:'Project',name:'Busy tab',status:'running',native_id:'n',model:'Model',busy:true}],busy:true,verified:true});
  mount(<CodexAccountProviderEditor environment={account} onSaved={vi.fn()}/>);
  await waitFor(()=>expect(api.codexEnvironments.usage).toHaveBeenCalled());
  expect(screen.queryByRole('table',{name:'Provider 占用标签页列表'})).not.toBeInTheDocument();
  expect(screen.getByRole('button',{name:'保存账号 Provider'})).toBeDisabled();
  fireEvent.click(screen.getByRole('button',{name:'删除账号 Provider'}));
  const dialog=await screen.findByRole('dialog',{name:'删除 Provider · ymchen Codex'});
  expect(await within(dialog).findByText('Busy tab')).toBeVisible();expect(within(dialog).getByRole('button',{name:'确认删除 Provider'})).toBeDisabled();
  fireEvent.click(within(dialog).getByRole('button',{name:'取消',exact:true}));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();expect(screen.queryByRole('table')).not.toBeInTheDocument();expect(api.codexEnvironments.remove).not.toHaveBeenCalled();
 });

 it('configures SSH password and user grants in one account Provider form using the existing Codex login',async()=>{
  const saved=vi.fn();mount(<CodexAccountProviderEditor onSaved={saved}/>);await screen.findByLabelText('账号 Provider 名称');
  expect(screen.getByText(/已经登录/)).toBeVisible();fireEvent.change(screen.getByRole('textbox',{name:'账号 Provider 名称'}),{target:{value:'private'}});fireEvent.change(screen.getByRole('textbox',{name:'系统用户名'}),{target:{value:'ymchen'}});
  expect(screen.getByRole('button',{name:'保存账号 Provider'})).toBeDisabled();fireEvent.change(screen.getByLabelText('SSH 登录密码'),{target:{value:'dummy-test-password'}});expect(screen.queryByRole('checkbox',{name:'允许 ymchen 使用'})).not.toBeInTheDocument();
  vi.mocked(api.codexEnvironments.checkConnection).mockResolvedValueOnce({ok:false,checks:[{stage:'ssh_authentication',ok:false,message:'SSH 密码认证失败'}]});fireEvent.click(screen.getByRole('button',{name:'预检连接、已有登录、模型与项目'}));expect(await screen.findByRole('alert')).toHaveTextContent('SSH 密码认证失败');
  vi.mocked(api.codexEnvironments.save).mockResolvedValueOnce({environment:account});fireEvent.click(screen.getByRole('button',{name:'保存账号 Provider'}));await waitFor(()=>expect(saved).toHaveBeenCalledWith(account));expect(api.codexEnvironments.save).toHaveBeenCalledWith(expect.objectContaining({name:'private',allowed_user_ids:[],connection:expect.objectContaining({username:'ymchen',authMethod:'password',password:'dummy-test-password'})}),undefined);
 });
 it('requires a successful destination preflight and retains the source selector when transfer fails',async()=>{
  mount(<ConversationEnvironmentSelector sessionId="s" busy={false}/>);const select=await screen.findByRole('combobox',{name:'选择 Codex 账号环境'});fireEvent.change(select,{target:{value:account.id}});
  const dialog=screen.getByRole('dialog');expect(within(dialog).getByRole('button',{name:'复制历史并切换'})).toBeDisabled();
  fireEvent.click(within(dialog).getByRole('button',{name:'预检连接、登录、模型与项目权限'}));await within(dialog).findByRole('combobox',{name:'目标环境模型'});
  vi.mocked(api.codexEnvironments.transfer).mockRejectedValueOnce(Error('目标恢复失败，原会话保持不变'));fireEvent.click(within(dialog).getByRole('button',{name:'复制历史并切换'}));expect(await within(dialog).findByRole('alert')).toHaveTextContent('原会话保持不变');expect(select).toHaveValue('native');
  expect(api.codexEnvironments.transfer).toHaveBeenCalledWith('s',{environment_id:account.id,provider:'openai',model:'fixture-model',effort:'high'});
 });
 it.each(['preflight','transfer'])('keeps %s repair commands readable and copyable, then allows retry',async(stage)=>{
  const message="历史附件权限不足：/fixture/paste.png\n目标系统用户：fixture\nsudo setfacl -m 'u:fixture:r--' -- '/fixture/paste.png'\n执行后重新预检并重试切换。";
  if(stage==='preflight')vi.mocked(api.codexEnvironments.sessionPreflight).mockResolvedValueOnce({ok:false,checks:[{stage:'project_access',ok:false,message}]});
  else vi.mocked(api.codexEnvironments.transfer).mockRejectedValueOnce(Error(message));
  mount(<ConversationEnvironmentSelector sessionId="s" busy={false}/>);
  const select=await screen.findByRole('combobox',{name:'选择 Codex 账号环境'});fireEvent.change(select,{target:{value:account.id}});
  const dialog=screen.getByRole('dialog');fireEvent.click(within(dialog).getByRole('button',{name:'预检连接、登录、模型与项目权限'}));
  if(stage==='transfer'){await within(dialog).findByRole('combobox',{name:'目标环境模型'});fireEvent.click(within(dialog).getByRole('button',{name:'复制历史并切换'}));}
  const error=await within(dialog).findByRole('alert');expect(error).toHaveTextContent('sudo setfacl');expect(within(error).getByText(message,{exact:true,normalizer:t=>t})).toHaveStyle({whiteSpace:'pre-wrap'});
  fireEvent.click(within(dialog).getByRole('button',{name:'复制诊断与命令'}));await waitFor(()=>expect(copyConversationText).toHaveBeenCalledWith(message));
  expect(select).toHaveValue('native');
  fireEvent.click(within(dialog).getByRole('button',{name:'预检连接、登录、模型与项目权限'}));await within(dialog).findByRole('combobox',{name:'目标环境模型'});
  fireEvent.click(within(dialog).getByRole('button',{name:'复制历史并切换'}));await waitFor(()=>expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
 });
 it.each(['codex','claude'] as const)('removes %s transfer diagnostics when the switch dialog is dismissed',async(agent)=>{
  const isClaude=agent==='claude';
  const source=isClaude?{...native,id:'claude-provider:anthropic'}:native;
  const target=isClaude?{...account,id:'claude-provider:other',kind:'provider' as const}:account;
  vi.mocked(api.codexEnvironments.forSession).mockResolvedValueOnce({current:source.id,
   environments:[{...source,can_control:true},{...target,can_control:true}]});
  vi.mocked(api.codexEnvironments.transfer).mockRejectedValueOnce(Error('目标系统用户无法访问历史附件。\n路径：/fixture/paste.png'));
  mount(<ConversationEnvironmentSelector sessionId="s" busy={false}/>);
  const select=await screen.findByRole('combobox',{name:isClaude?'选择 Claude Provider':'选择 Codex 账号环境'});
  fireEvent.change(select,{target:{value:target.id}});
  const dialog=within(screen.getByRole('dialog'));
  fireEvent.click(dialog.getByRole('button',{name:isClaude?'读取 Provider 模型':'预检连接、登录、模型与项目权限'}));
  await dialog.findByRole('combobox',{name:'目标环境模型'});
  fireEvent.click(dialog.getByRole('button',{name:isClaude?'切换 Provider':'复制历史并切换',exact:true}));
  expect(await dialog.findByRole('alert')).toHaveTextContent('目标系统用户无法访问历史附件');
  fireEvent.click(dialog.getByRole('button',{name:'取消',exact:true}));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(select).toHaveValue(source.id);
 });
 it('keeps diagnostics selectable when clipboard access fails',async()=>{
  vi.mocked(copyConversationText).mockRejectedValueOnce(Error('clipboard denied'));
  mount(<EnvironmentDiagnostic message={'权限不足\nsudo repair-command'}/>);
  fireEvent.click(screen.getByRole('button',{name:'复制诊断与命令'}));
  expect(await screen.findByRole('status')).toHaveTextContent('复制失败，请手动选择文本复制');expect(screen.getByText(/sudo repair-command/)).toBeVisible();
 });
 it.each(['codex','claude'] as const)('shows %s switch progress and applies the confirmed environment before background refresh',async(agent)=>{
  const isClaude=agent==='claude';
  const target=isClaude?{...account,id:'claude-provider:other',kind:'provider' as const}:account;
  const source=isClaude?{...native,id:'claude-provider:anthropic'}:native;
  const selectName=isClaude?'选择 Claude Provider':'选择 Codex 账号环境';
  vi.mocked(api.codexEnvironments.forSession).mockResolvedValueOnce({current:source.id,environments:[{...source,can_control:true},{...target,can_control:true}]});
  let complete!:(result:{ok:boolean;session:Session})=>void;
  vi.mocked(api.codexEnvironments.transfer).mockReturnValueOnce(new Promise(resolve=>{complete=resolve;}));
  const onTransferred=vi.fn();
  mount(<ConversationEnvironmentSelector sessionId="s" busy={false} onTransferred={onTransferred}/>);
  const select=await screen.findByRole('combobox',{name:selectName});
  fireEvent.change(select,{target:{value:target.id}});
  const dialog=screen.getByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button',{name:isClaude?'读取 Provider 模型':'预检连接、登录、模型与项目权限'}));
  await within(dialog).findByRole('combobox',{name:'目标环境模型'});
  vi.mocked(api.codexEnvironments.forSession).mockImplementationOnce(()=>new Promise(()=>{}));
  fireEvent.click(within(dialog).getByRole('button',{name:isClaude?'切换 Provider':'复制历史并切换'}));
  expect(within(dialog).getByText(`正在从「${source.name}」切换到「${target.name}」${isClaude?'…':'并恢复会话…'}`)).toHaveAttribute('role','status');
  expect(select).toHaveValue(source.id);
  await act(async()=>complete({ok:true,session:{id:'s',project_id:'p',agent_environment_id:target.id} as Session}));
  await waitFor(()=>expect(select).toHaveValue(target.id));
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(onTransferred).toHaveBeenCalledOnce();
 });
 it('disables account switching while a task is running',async()=>{mount(<ConversationEnvironmentSelector sessionId="s" busy/>);expect(await screen.findByRole('combobox',{name:'选择 Codex 账号环境'})).toBeDisabled();});
 it('creates a new Codex tab with the authorized account instead of falling back to native',async()=>{
  const p:Project={id:'p',name:'Project',path:'/fixture/project',description:null,session_prompt:null,openclaw_prompt:null,color:'',created_at:'',tool_access:{can_session:true,can_terminal:false,session_clients:['codex']}};
  vi.mocked(api.sessions.create).mockResolvedValueOnce({ok:true,session:{id:'s'} as any});mount(<ProjectSessionCreateDialog project={p} onClose={vi.fn()} onSessionCreated={vi.fn()}/>);
  await waitFor(()=>expect(screen.getByRole('combobox',{name:'新标签页 Codex 环境'})).toHaveValue(account.id));await waitFor(()=>expect(screen.getByRole('button',{name:'新建会话'})).toBeEnabled());fireEvent.click(screen.getByRole('button',{name:'新建会话'}));await waitFor(()=>expect(api.sessions.create).toHaveBeenCalledWith(expect.objectContaining({environment_id:account.id,cli_type:'codex'})));
 });
 it('blocks new tabs when no Codex environments are authorized',async()=>{vi.mocked(api.codexEnvironments.list).mockResolvedValueOnce({environments:[]});const ready=vi.fn();const {CodexCreateEnvironment}=await import('../src/components/CodexCreateEnvironment');mount(<CodexCreateEnvironment projectId="p" onChange={vi.fn()} onReady={ready}/>);expect(await screen.findByRole('alert')).toHaveTextContent('没有可使用');expect(ready).toHaveBeenLastCalledWith(false);});
 it('creates a Claude tab with the selected Provider through the normal project flow',async()=>{
  const p:Project={id:'p',name:'Project',path:'/fixture/project',description:null,session_prompt:null,openclaw_prompt:null,color:'',created_at:'',tool_access:{can_session:true,can_terminal:false,session_clients:['claude']}};
  vi.mocked(api.sessions.create).mockResolvedValueOnce({ok:true,session:{id:'s'} as any});
  mount(<ProjectSessionCreateDialog project={p} onClose={vi.fn()} onSessionCreated={vi.fn()}/>);
  const select=await screen.findByRole('combobox',{name:'新会话 Claude Provider'});
  await waitFor(()=>expect(select).toHaveValue('anthropic'));
  fireEvent.change(select,{target:{value:'claude-provider:xindu'}});
  fireEvent.click(screen.getByRole('button',{name:'新建会话'}));
  await waitFor(()=>expect(api.sessions.create).toHaveBeenCalledWith(expect.objectContaining({
   cli_type:'claude',environment_id:'claude-provider:xindu',client_id:expect.stringMatching(/^[a-f0-9]{32}$/),
  })));
 });
 it('creates a Claude tab with the native Provider without an environment authorization error',async()=>{
  const p:Project={id:'p',name:'Project',path:'/fixture/project',description:null,session_prompt:null,openclaw_prompt:null,color:'',created_at:'',tool_access:{can_session:true,can_terminal:false,session_clients:['claude']}};
  vi.mocked(api.sessions.create).mockResolvedValueOnce({ok:true,session:{id:'s'} as any});
  mount(<ProjectSessionCreateDialog project={p} onClose={vi.fn()} onSessionCreated={vi.fn()}/>);
  await waitFor(()=>expect(screen.getByRole('combobox',{name:'新会话 Claude Provider'})).toHaveValue('anthropic'));
  await waitFor(()=>expect(screen.getByRole('button',{name:'新建会话'})).toBeEnabled());
  fireEvent.click(screen.getByRole('button',{name:'新建会话'}));
  await waitFor(()=>expect(api.sessions.create).toHaveBeenCalledWith(expect.objectContaining({
   cli_type:'claude',environment_id:'anthropic',client_id:expect.stringMatching(/^[a-f0-9]{32}$/),
  })));
 });
});
