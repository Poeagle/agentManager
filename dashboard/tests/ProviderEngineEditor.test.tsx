import {reading} from './metric-reading';
import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {render,screen,fireEvent,waitFor,within,act} from '@testing-library/react';
import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {AgentManagementPanel} from '../src/components/AgentManagementPanel';
import {api,type AgentManagementState,type AgentProviderState,type AgentModelConfig,type CodexAccountDetails} from '../src/lib/api';
vi.mock('../src/lib/api',async original=>{const actual=await original<typeof import('../src/lib/api')>();return {...actual,api:{...actual.api,agentManagement:{...actual.api.agentManagement,list:vi.fn(),get:vi.fn(),provider:vi.fn(),modelCatalog:vi.fn(),modelConfigs:vi.fn(),updateModelConfigs:vi.fn(),updateProvider:vi.fn(),updateProviderStream:vi.fn(),providerActionStream:vi.fn(),detectModels:vi.fn(),detectKey:vi.fn()},codexEnvironments:{...actual.api.codexEnvironments,management:vi.fn(),usage:vi.fn(),details:vi.fn(),configFiles:vi.fn(async()=>({files:[]})),quota:vi.fn(async()=>({quota:null,reason:'not_applicable'})),grokAllowance:vi.fn(async()=>({allowance:{usedPercent:37,remainingPercent:63,resetsAt:4_102_444_800,checkedAt:'2026-12-24T00:00:00.000Z'}}))}}};});
let client:QueryClient,provider:AgentProviderState,state:AgentManagementState,configs:AgentModelConfig[];
const createFixture=()=>({
 provider:{id:'fixture',name:'Fixture API',kind:'responses',enabled:true,managed:true,status:'ready',statusText:'Engine 运行中 · PID 123',authentication:{status:'authenticated',method:'加密 API Key'},models:['model-a','model-b'],defaultModel:'model-a',codexHome:'/fixture/codex',pid:123,launchCommand:'codex app-server --fixture',configFiles:[{path:'/fixture/config.toml',exists:true,format:'TOML',writable:true}],fields:[{key:'baseUrl',label:'OpenAI 兼容 API 地址',type:'text',value:'https://fixture.invalid/v1',required:true},{key:'envKey',label:'API Key',type:'password',value:'',configured:true,description:'密钥安全保存'},{key:'codexHome',label:'独立 CODEX_HOME',type:'text',value:'/fixture/codex'},{key:'command',label:'启动命令',type:'text',value:'codex'},{key:'launchArgs',label:'附加启动参数',type:'string-list',value:[]},{key:'models',label:'模型',type:'string-list',value:['model-a','model-b']},{key:'defaultModel',label:'默认模型',type:'text',value:'model-a'}]} as AgentProviderState,
 configs:['model-a','model-b'].map((model,i)=>({provider:'fixture',model,name:`Model ${i+1}`,contextWindow:200000,maxContextWindow:200000,effectiveContextWindowPercent:95,inputModalities:['text'],supportsImages:false,sourceFile:'/fixture/models.json'})) as AgentModelConfig[],
});
beforeEach(()=>{
 vi.clearAllMocks();client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const fixture=createFixture();provider=fixture.provider;configs=fixture.configs;
 state={agent:{id:'codex',label:'Codex'},providers:[provider],defaults:[],providerManagement:{create:true}} as AgentManagementState;
 vi.mocked(api.agentManagement.list).mockImplementation(async()=>({agents:[{agent:state.agent,state}]}));vi.mocked(api.agentManagement.get).mockImplementation(async()=>({state}));vi.mocked(api.agentManagement.provider).mockImplementation(async()=>({provider}));vi.mocked(api.agentManagement.modelConfigs).mockImplementation(async()=>({models:configs}));
 vi.mocked(api.agentManagement.modelCatalog).mockImplementation(async()=>({models:provider.models.map(model=>({vendor:'OpenAI',model,providers:[provider.name],context_window:200000,api_pricing:{currency:'USD',source:'official',reference_only:true,bands:[{rates:{input:2,cached:0.2,output:8}}]}}))}));
 vi.mocked(api.agentManagement.updateModelConfigs).mockImplementation(async(_id,patches)=>{configs=configs.map(c=>({...c,...patches.find(p=>p.model===c.model)}));return {models:configs};});
 vi.mocked(api.agentManagement.detectModels).mockResolvedValue({models:['model-a','model-b'].map(model=>({model,name:model,description:'',efforts:[],defaultEffort:'',context_window:200000,input_modalities:['text']}))});
 vi.mocked(api.agentManagement.detectKey).mockReset().mockResolvedValue({protocol:'responses',models:['model-a','model-b'].map(model=>({model,name:model,description:'',efforts:[],defaultEffort:'',context_window:200000,input_modalities:['text']}))});
 vi.mocked(api.agentManagement.updateProvider).mockImplementation(async(_agentId,_providerId,input)=>{provider={...provider,models:input.fields?.models as string[]??provider.models,defaultModel:String(input.fields?.defaultModel??provider.defaultModel),fields:provider.fields.map(field=>({...field,value:input.fields?.[field.key]??field.value}))};state={...state,providers:[provider]};return {state};});
 vi.mocked(api.agentManagement.updateProviderStream).mockImplementation(async(_id,_p,input)=>{provider={...provider,models:input.fields?.models as string[]||provider.models,fields:provider.fields.map(f=>({...f,value:input.fields?.[f.key]??f.value}))};state={...state,providers:[provider]};return {provider,state};});
 vi.mocked(api.codexEnvironments.management).mockResolvedValue({environments:[],users:[]});vi.mocked(api.codexEnvironments.usage).mockResolvedValue({tabs:[],busy:false,verified:true});
});
afterEach(()=>{client.clear();vi.restoreAllMocks();vi.unstubAllGlobals();});
const mount=(readOnly=false)=>render(<QueryClientProvider client={client}><AgentManagementPanel userId="alice" readOnly={readOnly}/></QueryClientProvider>);
const open=async (name='Fixture API',readOnly=false)=>{
 mount(readOnly);
 if(provider.authentication.mode==='account')fireEvent.click(screen.getByRole('tab',{name:'官方账号'}));
 fireEvent.click(await screen.findByRole('button',{name:`${readOnly?'查看':'编辑'} ${name} · Codex`}));
 return screen.findByRole('dialog',{name:`${readOnly?'查看':'编辑'} Provider · ${name}`});
};
it('uses an unrelated engine’s declared auth mode even when its method resembles a subscription',async()=>{
 provider={...provider,id:'native',name:'Fixture identity',kind:'native',fields:[],
  authentication:{status:'authenticated',method:'Grok 订阅兼容',mode:'account'}};
 state={...state,agent:{...state.agent,id:'fixture_agent',label:'Fixture'},providers:[provider]};
 mount();
 fireEvent.click(screen.getByRole('tab',{name:'官方账号'}));
 const row=await screen.findByRole('row',{name:/Fixture identity/});
 expect(within(row).getByText('账号')).toBeVisible();
 expect(api.codexEnvironments.management).not.toHaveBeenCalled();
 expect(screen.queryByRole('button',{name:'添加官方账号'})).not.toBeInTheDocument();
});
it('keeps a native Codex account in the account details instead of the API form',async()=>{
 provider={...provider,id:'native',name:'Native Account',kind:'native',authentication:{status:'authenticated',method:'ChatGPT',mode:'account'},models:['model-a'],defaultModel:'model-a',codexHome:'/fixture/.codex',fields:[
  {key:'baseUrl',label:'OpenAI 兼容 API 地址',type:'text',value:'https://old.invalid',required:true},
  {key:'envKey',label:'API Key',type:'password',value:'',configured:true},
 ]};state={...state,providers:[provider]};
 vi.mocked(api.codexEnvironments.management).mockResolvedValue({environments:[{id:'native',name:'Native Account',kind:'native',enabled:true,auth_mode:null,allowed_user_ids:null}],users:[]});
 vi.mocked(api.codexEnvironments.details).mockResolvedValue({details:{id:'native',checked_at:'',home:'/fixture/.codex',executable:'codex',version:'0.test',engine:{state:'connected',pid:1},authentication:{status:'authenticated',type:'chatgpt',email:'account@example.invalid',plan:'plus'},config:{path:'/fixture/.codex/config.toml',exists:true,notice:null},settings:{model:'model-a'},models:[{model:'model-a',name:'Model A'}]}});
 const dialog=await open('Native Account');
 expect(await within(dialog).findByRole('heading',{name:'账号与运行状态'})).toBeInTheDocument();
 expect(within(dialog).queryByRole('button',{name:'保存连接配置并重启 Engine'})).not.toBeInTheDocument();
 expect(within(dialog).queryByRole('textbox',{name:'OpenAI 兼容 API 地址'})).not.toBeInTheDocument();
 fireEvent.click(within(dialog).getByRole('button',{name:'编辑配置'}));
 expect(within(dialog).getByRole('button',{name:'重命名'})).toBeInTheDocument();
 expect(within(dialog).queryByRole('button',{name:/探测模型/})).not.toBeInTheDocument();
 expect(within(dialog).queryByRole('checkbox',{name:'启用 model-a'})).not.toBeInTheDocument();
});
it.each(['native','account'] as const)('uses the Provider model table for the %s Codex environment',async kind=>{
 const id=kind==='native'?'native':'account:fixture',name='Official';
 provider={...provider,id:'native',name,kind:'native',models:['model-a'],authentication:{status:'authenticated',method:'ChatGPT',mode:'account'},fields:[]};
 state={...state,providers:kind==='native'?[provider]:[]};
 vi.mocked(api.codexEnvironments.management).mockResolvedValue({environments:[{id,kind,name,enabled:true,auth_mode:'account',allowed_user_ids:null}],users:[]});
 vi.mocked(api.codexEnvironments.quota).mockResolvedValueOnce({quota:{remainingPercent:72,usedPercent:28,windowDurationMins:10080,resetsAt:null,planType:'plus',checkedAt:'2026-11-17T00:00:00Z'}});
 vi.stubGlobal('fetch',vi.fn(async()=>new Response(JSON.stringify({account:{email:'official@example.invalid'}}))));
 const details:CodexAccountDetails={
  id,checked_at:'',executable:null,version:null,home:null,
  engine:{state:'connected',pid:1},authentication:{status:'authenticated',type:'chatgpt',email:null,plan:'plus'},
  config:{path:null,exists:true,notice:null},settings:{model_context_window:'700000'},
  models:[{model:'model-a'},{model:'model-b',name:'Model B',context_window:500000,official_context_window:1050000,input_modalities:['text','image'],release_date:'2026-11-17'}],
 };
 vi.mocked(api.codexEnvironments.details).mockResolvedValue({details});
 mount();fireEvent.click(screen.getByRole('tab',{name:'官方账号'}));
 const providerTable=within(await screen.findByRole('table',{name:'Agent Provider'}));
 const providerRow=within(await providerTable.findByRole('row',{name:/Official/}));
 const providerHeaders=providerTable.getAllByRole('columnheader');
 expect(providerTable.queryByRole('columnheader',{name:'账号'})).not.toBeInTheDocument();
 const connectionColumn=providerHeaders.indexOf(providerTable.getByRole('columnheader',{name:'连接'}));
 await providerRow.findByRole('cell',{name:'official@example.invalid'});
 expect(providerRow.getAllByRole('cell')[connectionColumn]).toHaveTextContent('official@example.invalid');
 const rateColumn=providerHeaders.indexOf(providerTable.getByRole('columnheader',{name:'倍率'}));
 expect(providerRow.getAllByRole('cell')[rateColumn]).toHaveTextContent('—');
 expect(await providerRow.findByRole('cell',{name:'72%'})).toBeVisible();
 expect(api.codexEnvironments.quota).toHaveBeenCalledWith(id);
 expect(api.codexEnvironments.details).not.toHaveBeenCalled();
 fireEvent.click(await providerRow.findByRole('button',{name:`展开Provider ${name} 的模型`}));
 const table=await screen.findByRole('table',{name:'Provider 模型'});
 const model=await within(table).findByRole('row',{name:/model-b/});
 expect(within(table).getAllByRole('columnheader').map(column=>column.getAttribute('aria-label'))).toEqual(['模型 ID','模型名称','上下文长度','官方上下文','图片输入','发布时间']);
 expect(within(model).getByRole('cell',{name:'Model B'})).toBeVisible();
 expect(within(model).getByRole('cell',{name:'700,000（配置）'})).toBeVisible();
 expect(within(model).getByRole('cell',{name:'1,050,000'})).toBeVisible();
 expect(model).toHaveTextContent('支持');
 expect(screen.queryByRole('button',{name:/探测.*模型/})).not.toBeInTheDocument();
 expect(api.codexEnvironments.details).toHaveBeenCalledWith(id);
 expect(api.agentManagement.updateProvider).not.toHaveBeenCalled();
 act(()=>{client.setQueryData(['codex-account-details',id],{details:{...details,settings:{model_context_window:null}}});});
 expect(await within(model).findByText('500,000')).toBeInTheDocument();
});
it.each(['opencode','deepseek','pi','freehand','codex','claude'])('edits %s billing and model overrides through a single upstream key',async id=>{
 const key={...provider,kind:'api',sources:[id+':fixture'],fields:[...provider.fields,
  {key:'providerRateMultiplier',label:'Provider 计费倍率',type:'text' as const,value:'1.2'},
  {key:'protocol',label:'协议',type:'text' as const,value:'responses'}]};
 const gateway={id:'gateway',name:'Gateway',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[key]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[gateway]});
 const save=vi.spyOn(api.agentManagement,'saveUpstream').mockRejectedValueOnce(new Error('保存失败')).mockResolvedValue({upstreams:[gateway],initialization:[]});
 mount();
 fireEvent.click(await screen.findByRole('button',{name:'编辑 Key Fixture API'}));
 const dialog=within(screen.getByRole('dialog',{name:/编辑 Key/}));
 expect(dialog.getByLabelText('API Key')).toHaveValue('');
 fireEvent.change(dialog.getByLabelText('Provider 计费倍率'),{target:{value:'0.09'}});
 fireEvent.click(dialog.getByRole('button',{name:'保存倍率'}));
 expect(await dialog.findByText('保存失败')).toBeVisible();
 fireEvent.change(dialog.getByLabelText('model-a 上下文长度'),{target:{value:'250000'}});
 fireEvent.click(dialog.getByRole('button',{name:'保存 Key'}));
 await waitFor(()=>expect(save).toHaveBeenLastCalledWith(expect.objectContaining({id:'fixture',upstreamId:'gateway',fields:expect.objectContaining({models:['model-a','model-b'],providerRateMultiplier:'0.09',modelContextOverrides:JSON.stringify({'model-a':{context_window:250000}})})})));
 expect(api.agentManagement.updateProvider).not.toHaveBeenCalled();
 expect(api.agentManagement.providerActionStream).not.toHaveBeenCalled();
});
it('initializes every supported engine, batches model and image settings and retries only failures',async()=>{
 const other={...state.agent,id:'pi',label:'Pi'};
 const second={...provider,id:'extra',name:'Another',fields:provider.fields.map(f=>f.key==='baseUrl'?{...f,value:'https://fixture.invalid/v1/'}:f)};
 const upstream={id:'gateway',name:'Gateway',baseUrl:'https://fixture.invalid/v1',initialize:['pi'],keys:[]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state},{agent:other,state:{...state,agent:other,providers:[second]}}],upstreams:[upstream]});
 const save=vi.spyOn(api.agentManagement,'saveUpstream').mockResolvedValue({upstreams:[upstream],initialization:[]});
 save.mockResolvedValueOnce({upstreams:[upstream],keyId:'day',initialization:[
   {agent:'codex',status:'prepared'},{agent:'pi',status:'failed'},
 ]});
 const refresh=vi.spyOn(client,'invalidateQueries');

 mount();
 fireEvent.click(await screen.findByRole('button',{name:'添加 Key'}));
 const dialog=within(screen.getByRole('dialog',{name:'添加 Key · Gateway'}));
 expect(dialog.queryByLabelText('Agent')).toBeNull();
 const protocol=dialog.getByLabelText('Key 协议');
 expect(within(protocol).getAllByRole('option').map(el=>el.getAttribute('value'))).toEqual(['auto','responses','chat_completions','anthropic_messages','gemini']);
 fireEvent.change(protocol,{target:{value:'responses'}});
 expect(dialog.queryByText('提前初始化')).toBeNull();
 expect(dialog.queryByRole('checkbox',{name:/Pi|Codex/})).toBeNull();
 expect(dialog.queryByLabelText(/批量操作/)).toBeNull();
 for(const [label,value] of [['Key 名称','day'],['API Key','fixture'],['账号','team'],['分组','A'],['Provider 计费倍率','0.09']])
   fireEvent.change(dialog.getByLabelText(label),{target:{value}});
 fireEvent.click(dialog.getByRole('button',{name:'探测模型'}));
 await waitFor(()=>expect(api.agentManagement.detectKey).toHaveBeenCalledWith(expect.objectContaining({protocol:'responses'})));
 const bulk=await dialog.findByLabelText('批量操作（2 个模型）');
 fireEvent.click(dialog.getByLabelText('启用 model-a'));
 fireEvent.change(bulk,{target:{value:'disable'}});
 expect(dialog.getByRole('button',{name:'保存 Key'})).toBeDisabled();
 expect(dialog.getByLabelText('启用 model-b')).not.toBeChecked();
 fireEvent.change(bulk,{target:{value:'images-on'}});
 expect(dialog.getByLabelText('model-a 图片输入')).toBeChecked();
 expect(dialog.getByLabelText('model-b 图片输入')).toBeChecked();
 expect(dialog.getByLabelText('启用 model-a')).not.toBeChecked();
 fireEvent.change(bulk,{target:{value:'enable'}});
 expect(dialog.getByLabelText('默认模型')).toHaveValue('model-a');
 fireEvent.change(bulk,{target:{value:'images-off'}});
 expect(dialog.getByLabelText('model-a 图片输入')).not.toBeChecked();
 fireEvent.click(dialog.getByText('各引擎默认模型'));
 fireEvent.change(dialog.getByLabelText('Pi 默认模型'),{target:{value:'model-b'}});
 fireEvent.click(dialog.getByRole('button',{name:'保存 Key'}));
 await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({upstreamId:'gateway',account:'team',group:'A',initialize:['codex','pi'],defaults:{pi:'model-b'},fields:expect.objectContaining({models:['model-a','model-b'],providerRateMultiplier:'0.09',modelImageOverrides:JSON.stringify({'model-a':false,'model-b':false})})})));
 await waitFor(()=>expect(refresh).toHaveBeenCalledWith({queryKey:['projects']}));
 expect(screen.queryByText('Another')).toBeNull();
 expect(screen.getByText('Pi · 初始化失败')).toBeVisible();
 expect(screen.queryByText(/已准备，按需启动/)).toBeNull();
 fireEvent.click(screen.getByRole('button',{name:'重试失败项'}));
 await waitFor(()=>expect(save).toHaveBeenLastCalledWith({action:'initialize',id:'day',initialize:['pi']}));
 expect(screen.getAllByText('https://fixture.invalid/v1')).toHaveLength(1);
});
it('opens Grok authorization once when that access type is selected', async () => {
  vi.spyOn(api.agentManagement, 'previewGrokModels').mockResolvedValue({cancelled:true});
  const openPage = vi.fn(() => null);
  vi.stubGlobal('open', openPage);
  const start = vi.spyOn(api.agentManagement, 'startGrokSubscription').mockResolvedValue({
    authUrl: 'https://auth.x.ai/oauth2/authorize?state=s', sessionId: 'session-1', state: 's',
  });
  mount();
  fireEvent.click(screen.getByRole('tab',{name:'官方账号'}));
  await waitFor(()=>expect(screen.getByRole('button',{name:'添加官方账号'})).toBeEnabled());
  fireEvent.click(screen.getByRole('button',{name:'添加官方账号'}));
  const dialog = within(screen.getByRole('dialog', { name: '添加官方账号' }));
  expect(dialog.queryByLabelText('API Key')).toBeNull();
  fireEvent.change(dialog.getByLabelText('Provider 接入类型'), { target: { value: 'grok' } });
  expect(await dialog.findByLabelText('Grok 回调地址')).toBeVisible();
  expect(start).toHaveBeenCalledTimes(1);
  expect(openPage).toHaveBeenCalledTimes(1);
  expect(dialog.queryByLabelText('API Key')).toBeNull();
  expect(dialog.queryByLabelText('OpenAI 兼容 API 地址')).toBeNull();
  expect(dialog.queryByLabelText('Provider ID')).toBeNull();
});

it('discards a late response when the Key changes',async()=>{
 const upstream={id:'gateway',name:'Gateway',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[upstream]});
 let finish!:(value:Awaited<ReturnType<typeof api.agentManagement.detectKey>>)=>void;
 const detect=vi.spyOn(api.agentManagement,'detectKey').mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
 mount();fireEvent.click(await screen.findByRole('button',{name:'添加 Key'}));
 fireEvent.change(screen.getByRole('textbox',{name:'Key 名称'}),{target:{value:'new'}});
 fireEvent.change(screen.getByLabelText('API Key'),{target:{value:'fixture'}});
 fireEvent.click(screen.getByRole('button',{name:'探测模型'}));await waitFor(()=>expect(detect).toHaveBeenCalled());
 fireEvent.change(screen.getByLabelText('API Key'),{target:{value:'another'}});
 await act(async()=>finish({protocol:'responses',models:[{model:'stale',name:'Stale',description:'',defaultEffort:'',efforts:[]}]}));
 expect(screen.queryByText('Stale')).toBeNull();expect(screen.getByRole('button',{name:'保存 Key'})).toBeDisabled();
});

it('shows the remaining weekly Grok allowance instead of an API wallet', async () => {
  provider = {...provider, id:'grok-2', name:'Grok 2', authentication:{status:'authenticated', method:'Grok 订阅 · owner@example.invalid', mode:'grok'},
    fields:provider.fields.map(field => field.key==='baseUrl' ? {...field, value:'https://cli-chat-proxy.grok.com/v1'} : field)};
  state = {...state, providers:[provider]};
  vi.mocked(api.codexEnvironments.management).mockResolvedValue({environments:[{id:'provider:grok-2', name:'Grok 2', kind:'provider', enabled:true, auth_mode:null, allowed_user_ids:null}], users:[]});
  mount();fireEvent.click(screen.getByRole('tab',{name:'官方账号'}));
  const table = await screen.findByRole('table', {name:'Agent Provider'});
  const row = await within(table).findByRole('row', {name:/Grok 2/});
  expect(await within(row).findByText((_, node) => node?.classList.contains('agent-provider-balance') === true && node.textContent === '63%')).toBeVisible();
  expect(within(row).queryByText('暂不可用')).toBeNull();
  expect(api.codexEnvironments.grokAllowance).toHaveBeenCalledWith('provider:grok-2');
  fireEvent.click(screen.getByRole('button', {name:'编辑 Grok 2 · Codex'}));
  expect(await screen.findByText('每周额度剩余：')).toBeVisible();
  expect(screen.queryByText('钱包余额：')).toBeNull();
});

it('keeps the enabled models and default when replacing an API key and filtering models',async()=>{
 const models=Array.from({length:9},(_,i)=>'model-'+i);
 provider={...provider,kind:'api',models,defaultModel:models[4]};
 const gateway={id:'gateway',name:'Gateway',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[provider]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[gateway]});
 const save=vi.spyOn(api.agentManagement,'saveUpstream').mockResolvedValue({upstreams:[gateway],initialization:[]});
 mount();
 fireEvent.click(await screen.findByRole('button',{name:'编辑 Key Fixture API'}));
 const dialog=within(screen.getByRole('dialog',{name:/编辑 Key/}));
 fireEvent.change(dialog.getByLabelText('API Key'),{target:{value:'fixture-key'}});
 expect(dialog.getByLabelText('默认模型')).toHaveValue('model-4');
 fireEvent.change(dialog.getByLabelText('搜索模型'),{target:{value:'model-1'}});
 fireEvent.click(dialog.getByRole('checkbox',{name:'启用 model-1'}));
 fireEvent.click(dialog.getByRole('button',{name:'保存 Key'}));
 await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({
   apiKey:'fixture-key',fields:expect.objectContaining({models:models.filter(m=>m!=='model-1'),defaultModel:'model-4'}),
 })));
});

it('confirms deletion from the Key row and keeps the target visible on refusal',async()=>{
 state.providers=[{...provider,id:'native',kind:'native',authentication:{...provider.authentication,mode:'api'}}];
 const upstream={id:'shared',name:'fixture.invalid',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[
  {...provider,sources:['pi:fixture']},{...provider,id:'bound',name:'Bound',sources:['codex:native']}]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[upstream]});
 const save=vi.spyOn(api.agentManagement,'saveUpstream').mockRejectedValue(new Error('仍有 agent 使用此 Key，请先关闭'));
 mount();
 const remove=await screen.findByRole('button',{name:'删除 Key Fixture API'});
 const bound=screen.getByRole('button',{name:'删除 Key Bound'});
 expect(bound).toBeDisabled();
 expect(bound).toHaveAccessibleDescription('本机默认配置仍引用此 Key，无法删除');
 fireEvent.click(remove);
 const dialog=within(screen.getByRole('dialog',{name:'删除 Key'}));
 expect(dialog.getByText(/Fixture API/)).toHaveTextContent('fixture.invalid');
 fireEvent.click(dialog.getByRole('button',{name:'取消'}));
 expect(save).not.toHaveBeenCalled();
 fireEvent.click(remove);
 fireEvent.click(screen.getByRole('button',{name:'确认删除'}));
 expect(await screen.findByRole('alert')).toHaveTextContent('仍有 agent 使用此 Key');
 expect(save).toHaveBeenCalledExactlyOnceWith({action:'delete_key',id:'fixture'});
 fireEvent.click(screen.getByRole('button',{name:'取消'}));
 expect(remove).toBeEnabled();
});

it('does not offer Key deletion to read-only viewers',async()=>{
 const upstream={id:'shared',name:'fixture.invalid',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[{...provider,sources:['pi:fixture']}]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[upstream]});
 mount(true);
 fireEvent.click(await screen.findByRole('button',{name:'查看 Key Fixture API'}));
 expect(screen.queryByLabelText(/批量操作/)).toBeNull();
 expect(screen.queryByRole('button',{name:/删除 Key/})).toBeNull();
});

it('edits an old shared Key once without showing or restarting the backing engine',async()=>{
 const upstream={id:'',name:'fixture.invalid',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[
  {...provider,sources:['codex:fixture','pi:extra'],aliases:['Fixture API','Other name']}]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[upstream]});
 const save=vi.spyOn(api.agentManagement,'saveUpstream').mockResolvedValue({upstreams:[upstream],initialization:[]});
 mount();
 const edit=await screen.findByRole('button',{name:'编辑 Key Fixture API'});
 expect(screen.getByText('1 / 1 启用')).toBeVisible();
 fireEvent.click(edit);
 const dialog=within(screen.getByRole('dialog',{name:/编辑 Key/}));
 expect(dialog.queryByRole('button',{name:'删除'})).toBeNull();
 expect(dialog.queryByText(/Engine|保存并重启|Codex 设置/)).toBeNull();
 fireEvent.change(dialog.getByLabelText('Key 名称'),{target:{value:'日常'}});
 fireEvent.click(dialog.getByRole('button',{name:'保存 Key'}));
 await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({id:'fixture',name:'日常',initialize:[]})));
 expect(api.agentManagement.updateProviderStream).not.toHaveBeenCalled();
 expect(api.agentManagement.providerActionStream).not.toHaveBeenCalled();
});

it('shows per-Key prices before the first request and groups each billing fact only once',async()=>{
 const model='deepseek-v4.1-flash';
 const key={...provider,models:[model],defaultModel:model,sources:['codex:fixture','pi:extra'],modelPricing:[{
  model,pricing:{currency:'CNY',source:'fixture',reference_only:true,provider_multiplier:0.25,bands:[{rates:{input:2,cached:0.04,output:8}}]},
 }]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[{
  id:'gateway',name:'Gateway',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[key],
 }]});
 client.setQueryData(['codex-engine-balance','provider:fixture'],{status:'available',currency:'USD',amount:92.46,
  upstreamRate:0.1,groupRate:0.1,resolvedRate:0.1,peakRateEnabled:false,groupName:'A',planName:'钱包余额',
  rateObservedAt:'2027-01-02T01:52:44Z',checkedAt:'2027-01-02T01:52:45Z',rpm:7,tpm:4526029});
 mount();
 fireEvent.click(await screen.findByRole('button',{name:'查看 Fixture API 上游用量'}));
 const dialog=within(screen.getByRole('dialog',{name:'Fixture API 上游用量'}));
 for(const field of ['峰时计费','倍率观测','读取时间','钱包余额','0.1×',model])expect(dialog.getAllByText(field)).toHaveLength(1);
 expect(dialog.queryByText('更新时间')).toBeNull();
 const prices=within(dialog.getByRole('table',{name:'模型单价'}));
 for(const label of ['钱包余额','分组','峰时计费','读取时间','0.1×'])expect(prices.getByText(label)).toBeVisible();
 expect(prices.getAllByRole('columnheader').map(cell=>cell.textContent)).toEqual(['模型 CNY / 百万 Token','计价','输入','缓存命中','输出']);
 expect(dialog.queryByRole('heading')).toBeNull();
 expect(dialog.queryByRole('checkbox',{name:'精确数值'})).toBeNull();
 const rows=prices.getAllByRole('row');
 expect(rows.slice(1).map(row=>within(row).getAllByRole('cell').slice(-3).map(cell=>cell.textContent))).toEqual([['2','0.04','8'],['0.2','0.004','0.8']]);
 expect(dialog.getByText(/CNY \/ 百万 Token/)).toBeVisible();
 expect(dialog.getByText('折算价')).toBeVisible();
});

it('separates upstream summaries from Key columns and keeps optional account names in details',async()=>{
 const key={...provider,fields:[...provider.fields,{key:'account',label:'账号',type:'text' as const,value:'billing-team'}],sources:['codex:fixture']};
 const upstream={id:'shared',name:'Gateway',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[key]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[upstream]});
 client.setQueryData(['codex-engine-balance','provider:fixture'],{status:'available',amount:1,accountName:'reported-owner'});
 mount();
 const table=within(await screen.findByRole('table',{name:'上游与 Key'}));
 expect(table.queryByRole('columnheader',{name:'账号'})).toBeNull();
 expect(table.getByRole('columnheader',{name:'Key 名称'})).toBeVisible();
 const parent=within(table.getByRole('button',{name:'收起上游 Gateway'}).closest('tr')!);
 expect(parent.getAllByRole('cell')).toHaveLength(1);
 expect(parent.getByText(upstream.baseUrl)).toBeVisible();
 expect(parent.getByText('1 / 1 启用')).toBeVisible();
 expect(table.queryByText('billing-team')).toBeNull();
 fireEvent.click(table.getByRole('button',{name:'查看 Fixture API 上游用量'}));
 const details=within(screen.getByRole('dialog',{name:'Fixture API 上游用量'}));
 expect(details.getByText('billing-team')).toBeVisible();
 expect(details.getByText('reported-owner')).toBeVisible();
});

it('sorts and filters upstream keys by the displayed costs and keeps the usage rows with their Key',async()=>{
 const upstream={id:'shared',name:'fixture.invalid',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[
  {...provider,sources:['codex:fixture']},{...provider,id:'small',name:'Small API',sources:['pi:small']}]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[upstream]});
 for(const [id,cost] of [['fixture',12],['small',2]] as const){
  client.setQueryData(['codex-engine-balance','provider:'+id],{
   status:'available',currency:'USD',amount:10,todayActualCost:cost,todayRequests:0,totalTokens:1234,averageDurationMs:9980,
   dailyUsage:[{date:'2026-12-31',actualCost:2,cacheWriteTokens:19}],modelStats:[{model:'demo',cost:25,actualCost:2}],
  });
 }
 mount();
 const table=within(await screen.findByRole('table',{name:'上游与 Key'}));
 expect(table.getAllByRole('row')).toHaveLength(4);
 expect(table.getAllByRole('row')[1]).toHaveTextContent('fixture');
 expect(table.getByRole('columnheader',{name:/协议/})).toBeVisible();
 expect(table.getAllByText('查看')).toHaveLength(2);
 fireEvent.click(table.getByRole('button',{name:'查看 Small API 上游用量'}));
 const usage=within(screen.getByRole('dialog',{name:'Small API 上游用量'}));
 expect(usage.getByText(reading('9.98 秒'))).toBeVisible();
 fireEvent.click(usage.getByRole('tab',{name:'每日用量'}));
 expect(usage.getByRole('tab',{name:'每日用量',selected:true})).toBeVisible();
 expect(usage.getByRole('table')).toHaveTextContent('2026-12-31');
 expect(usage.queryByText(reading('9.98 秒'))).toBeNull();
 fireEvent.click(usage.getByRole('tab',{name:'模型用量'}));
 expect(usage.getByRole('table')).toHaveTextContent('demo');
 fireEvent.click(usage.getByRole('button',{name:/关闭/}));
 fireEvent.click(table.getByRole('button',{name:'今日费用排序'}));
 expect(table.getAllByRole('row')[2]).toHaveTextContent('Small API');
 fireEvent.click(table.getByRole('button',{name:'查看 Small API 上游用量'}));
 const overview=within(screen.getByRole('dialog',{name:'Small API 上游用量'}));
 expect(overview.getByText(reading('9.98 秒'))).toBeVisible();
 const today=within(overview.getByRole('table',{name:'Small API 用量'})).getAllByRole('row')[1];
 expect(within(today).getAllByRole('cell').map(cell=>cell.textContent)).toEqual(['今日','0','—','$2.00']);
 fireEvent.click(overview.getByRole('button',{name:'关闭Small API 上游用量'}));
 fireEvent.click(table.getByRole('button',{name:'筛选今日费用'}));
 const popup=within(screen.getByRole('dialog',{name:'今日费用筛选'}));
 fireEvent.change(popup.getByLabelText('最小值'),{target:{value:'10'}});
 fireEvent.submit(screen.getByRole('dialog',{name:'今日费用筛选'}));
 expect(table.queryByText('Small API')).toBeNull();
 expect(screen.queryByRole('dialog',{name:'Small API 上游用量'})).toBeNull();
 expect(table.getByText(reading('$12.00'))).toBeVisible();
});

it('combines normalized legacy and managed urls without dropping either Key',async()=>{
 const parent={id:'shared',name:'fixture.invalid',baseUrl:'https://fixture.invalid/v1',initialize:[]};
 const one={...provider,sources:['codex:fixture']};
 const two={...provider,id:'second',name:'Second',sources:['pi:second']};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[
  {...parent,keys:[one]},{...parent,id:'',baseUrl:parent.baseUrl+'/',keys:[two]}]});
 mount();
 const table=within(await screen.findByRole('table',{name:'上游与 Key'}));
 expect(table.getAllByRole('row')).toHaveLength(4);
 expect(table.getByText('Fixture API')).toBeVisible();
 expect(table.getByText('Second')).toBeVisible();
 expect(table.getAllByRole('button',{name:'添加 Key'})).toHaveLength(1);
});

it('saves ordered native protocols for a single model while keeping the Key default',async()=>{
 const upstream={id:'shared',name:'fixture.invalid',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[{...provider,sources:['codex:fixture']}]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[upstream]});
 const save=vi.spyOn(api.agentManagement,'saveUpstream').mockResolvedValue({upstreams:[upstream],initialization:[]});
 mount();
 fireEvent.click(await screen.findByRole('button',{name:'编辑 Key Fixture API'}));
 const dialog=within(screen.getByRole('dialog',{name:/编辑 Key/}));
 fireEvent.click(dialog.getByText(/按模型设置协议/));
 fireEvent.click(dialog.getByLabelText('Anthropic Messages'));
 fireEvent.click(dialog.getByLabelText('OpenAI Responses'));
 fireEvent.click(dialog.getByRole('button',{name:'保存 Key'}));
 await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({fields:expect.objectContaining({
   protocol:'responses',modelProtocols:JSON.stringify({'model-a':['anthropic_messages','responses']})})})));
});

it('changes only the selected old Key protocol using its saved credential',async()=>{
 const upstream={id:'shared',name:'fixture.invalid',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[
  {...provider,sources:['codex:fixture']},{...provider,id:'two',name:'Second',sources:['pi:two']}]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[upstream]});
 const detect=vi.spyOn(api.agentManagement,'detectKey').mockImplementation(async()=>({models:provider.models.map(model=>({model,name:model,description:'',efforts:[],defaultEffort:''})),protocol:'gemini'}));
 const save=vi.spyOn(api.agentManagement,'saveUpstream').mockResolvedValue({upstreams:[upstream],initialization:[]});
 mount();
 fireEvent.click(await screen.findByRole('button',{name:'编辑 Key Fixture API'}));
 const dialog=within(screen.getByRole('dialog',{name:/编辑 Key/}));
 const mode=dialog.getByRole('combobox',{name:'Key 协议'});
 expect(mode).toHaveValue('responses');
 fireEvent.change(mode,{target:{value:'gemini'}});
 expect(dialog.getByRole('button',{name:'保存 Key'})).toBeDisabled();
 fireEvent.click(dialog.getByRole('button',{name:'探测模型'}));
 await waitFor(()=>expect(detect).toHaveBeenCalledWith(expect.objectContaining({providerId:'fixture',protocol:'gemini',apiKey:''})));
 await waitFor(()=>expect(dialog.getByRole('button',{name:'保存 Key'})).toBeEnabled());
 fireEvent.click(dialog.getByRole('button',{name:'保存 Key'}));
 await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({id:'fixture',apiKey:undefined,fields:expect.objectContaining({protocol:'gemini'})})));
 expect(save).toHaveBeenCalledOnce();
});

it('shows one independent row per legacy credential even if two keys share a name',async()=>{
 const variant={...provider,id:'other',sources:['pi:other'],fields:[...provider.fields,{key:'protocol',type:'text' as const,label:'协议',value:'gemini'}]};
 const upstream={id:'shared',name:'fixture.invalid',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[
  {...provider,sources:['codex:fixture'],variants:[variant]}]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[upstream]});
 mount();
 const table=within(await screen.findByRole('table',{name:'上游与 Key'}));
 const rows=table.getAllByRole('row');
 expect(rows).toHaveLength(4);
 expect(rows[2]).toHaveTextContent('Responses');
 expect(rows[3]).toHaveTextContent('Gemini');
 fireEvent.click(within(rows[3]).getByRole('button',{name:/编辑 Key/}));
 expect(screen.getByRole('combobox',{name:'Key 协议'})).toHaveValue('gemini');
});

it('offers the listed models after failed generation and retries only the chosen model before saving',async()=>{
 const upstream={id:'gateway',name:'Gateway',baseUrl:'https://fixture.invalid/v1',initialize:[],keys:[]};
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[{agent:state.agent,state}],upstreams:[upstream]});
 const original=await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
 vi.mocked(api.agentManagement.detectKey).mockImplementation(original.api.agentManagement.detectKey);
 const request=vi.fn().mockResolvedValueOnce(Response.json({error:'生成验证失败（Responses 400）',code:'generation_failed',modelIds:['a','b']},{status:400}))
   .mockResolvedValueOnce(Response.json({protocol:'responses',models:[{model:'b',name:'B'},{model:'a',name:'A'}]}));
 vi.stubGlobal('fetch',(url:string,init?:RequestInit)=>url.endsWith('/upstreams/detect')?request(url,init):Promise.resolve(Response.json({})));
 mount();fireEvent.click(await screen.findByRole('button',{name:'添加 Key'}));
 const dialog=within(screen.getByRole('dialog',{name:'添加 Key · Gateway'}));
 fireEvent.change(dialog.getByLabelText('Key 名称'),{target:{value:'new'}});
 fireEvent.change(dialog.getByLabelText('API Key'),{target:{value:'fixture'}});
 fireEvent.click(dialog.getByRole('button',{name:'探测模型'}));
 expect(await dialog.findByText(/Responses 400/)).toBeVisible();
 expect(dialog.getByRole('button',{name:'保存 Key'})).toBeDisabled();
 fireEvent.change(dialog.getByLabelText('验证模型'),{target:{value:'b'}});
 fireEvent.click(dialog.getByRole('button',{name:'探测模型'}));
 await waitFor(()=>expect(dialog.getByLabelText('默认模型')).toHaveValue('b'));
 expect(JSON.parse(request.mock.calls.at(-1)![1].body)).toMatchObject({probeModel:'b'});
 expect(dialog.queryByLabelText('验证模型')).toBeNull();
 expect(dialog.getByRole('button',{name:'保存 Key'})).toBeEnabled();
});

it.each([false,true])('uses only the upstream inventory, not engine configurations (phone=%s)', async phone=>{
 const agents=['claude','opencode','deepseek','pi','freehand','codex'].map(id=>{
  const agent={...state.agent,id,label:id};
  return {agent,state:{...state,agent,providers:[{...provider,name:'engine-only',models:[],defaultModel:null,fields:[],authentication:{...provider.authentication,mode:'api' as const}}]}};
 });
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents,upstreams:[{id:'u',baseUrl:'https://fixture.invalid/v1',name:'Gateway',initialize:[],keys:[provider]}]});
 render(<QueryClientProvider client={client}><AgentManagementPanel userId="alice" phone={phone}/></QueryClientProvider>);
 expect(await screen.findByText('Fixture API')).toBeVisible();
 expect(screen.queryByText('未配置地址')).toBeNull();
 expect(screen.queryByText('engine-only')).toBeNull();
 expect(screen.queryByRole('button',{name:'Anthropic Messages'})).toBeNull();
 expect(api.agentManagement.provider).not.toHaveBeenCalled();
 expect(api.codexEnvironments.management).not.toHaveBeenCalled();
});

it('groups protocol endpoints without mixing tenants or ports and lets a new Key choose its endpoint',async()=>{
 const make=(id:string,path:string,host='example.invalid')=>({id,name:id,baseUrl:'https://'+host+path,initialize:[],keys:[{...provider,id:'key-'+id,name:'key-'+id}]});
 const upstreams=[make('primary','/v1'),make('legacy','/'),make('messages','/anthropic'),make('other','/tenant/v1'),make('port','','example.invalid:8443')];
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[],upstreams});
 const save=vi.spyOn(api.agentManagement,'saveUpstream').mockResolvedValue({upstreams,initialization:[]});
 mount();
 const table=within(await screen.findByRole('table',{name:'上游与 Key'}));
 expect(table.getAllByRole('button',{name:'添加 Key'})).toHaveLength(3);
 expect(table.getByText('3 / 3 启用')).toBeVisible();
 fireEvent.click(table.getByRole('button',{name:'编辑 Key key-messages'}));
 const dialog=within(screen.getByRole('dialog',{name:/编辑 Key/}));
 expect(dialog.getByText('https://example.invalid/anthropic')).toBeVisible();
 fireEvent.change(dialog.getByLabelText('Key 名称'),{target:{value:'new-name'}});
 fireEvent.click(dialog.getByRole('button',{name:'保存 Key'}));
 await waitFor(()=>expect(save).toHaveBeenCalledWith(expect.objectContaining({id:'key-messages',upstreamId:'messages'})));
 await waitFor(()=>expect(screen.queryByRole('dialog',{name:/编辑 Key/})).toBeNull());
 fireEvent.click(table.getAllByRole('button',{name:'添加 Key'})[0]);
 const add=within(screen.getByRole('dialog',{name:/添加 Key/}));
 fireEvent.change(add.getByLabelText('接入地址'),{target:{value:'messages'}});
 fireEvent.change(add.getByLabelText('Key 协议'),{target:{value:'anthropic_messages'}});
 fireEvent.change(add.getByLabelText('API Key'),{target:{value:'sample'}});
 fireEvent.click(add.getByRole('button',{name:'探测模型'}));
 await waitFor(()=>expect(api.agentManagement.detectKey).toHaveBeenCalledWith(expect.objectContaining({upstreamId:'messages',protocol:'anthropic_messages'})));
});

it.each([false,true])('shows effective protocol order and distinguishes per-model choices (phone=%s)',async phone=>{
 const order=['chat_completions','responses'];
 const key=(id:string,rules:Record<string,string[]>)=>({...provider,id,name:id,fields:[...provider.fields,
  {key:'modelProtocols',type:'text' as const,label:'协议',value:JSON.stringify(rules)}]});
 const keys=[key('shared',{'model-a':order,'model-b':order}),key('mixed',{'model-a':order})];
 vi.mocked(api.agentManagement.list).mockResolvedValue({agents:[],upstreams:[{id:'u',name:'Gateway',baseUrl:'https://fixture.invalid',initialize:[],keys}]});
 render(<QueryClientProvider client={client}><AgentManagementPanel userId="alice" phone={phone}/></QueryClientProvider>);
 const shared=await screen.findByRole('row',{name:/shared/});
 expect(within(shared).getByTitle('Chat → Responses')).toHaveTextContent(phone?'多协议':'Chat → Responses');
 expect(await screen.findByRole('row',{name:/mixed/})).toHaveTextContent('按模型');
});
