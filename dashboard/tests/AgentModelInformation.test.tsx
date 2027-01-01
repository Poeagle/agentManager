import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {render,screen,within,fireEvent} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
import {AgentModelInformation} from '../src/components/AgentModelInformation';
import {api} from '../src/lib/api';

vi.mock('../src/lib/api',async original=>{
 const actual=await original<typeof import('../src/lib/api')>();
 return {...actual,api:{...actual.api,agentManagement:{...actual.api.agentManagement,modelCatalog:vi.fn(),refreshModelCatalog:vi.fn()}}};
});

afterEach(()=>vi.clearAllMocks());

it('refreshes official data on demand, shows per-source failures and limits refresh to writers',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 const sources=[{vendor:'Google',last_success_at:'2026-12-15T00:00:00Z',stale:true,error:'HTTP 503'}];
 vi.mocked(api.agentManagement.modelCatalog).mockResolvedValueOnce({models:[],sources})
  .mockResolvedValue({models:[{model:'gpt-new',vendor:'OpenAI',providers:[]}],sources});
 vi.mocked(api.agentManagement.refreshModelCatalog).mockResolvedValue({sources});
 const view=render(<QueryClientProvider client={client}><AgentModelInformation readOnly/></QueryClientProvider>);
 fireEvent.click(await screen.findByRole('button',{name:/1 家异常/}));
 const dialog=screen.getByRole('dialog',{name:'同步状态'});
 expect(dialog).toHaveTextContent('Google');
 expect(dialog).toHaveTextContent('HTTP 503');
 expect(dialog).toHaveTextContent('已过期');
 expect(dialog).toHaveTextContent('2026-12-15');
 fireEvent.click(within(dialog).getByRole('button',{name:/关闭/}));
 expect(screen.queryByRole('button',{name:'更新资料'})).toBeNull();
 view.rerender(<QueryClientProvider client={client}><AgentModelInformation/></QueryClientProvider>);
 fireEvent.click(screen.getByRole('button',{name:'更新资料'}));
 expect(await screen.findByText('gpt-new')).toBeVisible();
 expect(api.agentManagement.refreshModelCatalog).toHaveBeenCalledOnce();
 client.clear();
});

it('keeps the loaded models visible if reading the catalog after a refresh fails',async()=>{
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 vi.mocked(api.agentManagement.modelCatalog).mockResolvedValueOnce({models:[{model:'gpt-existing',vendor:'OpenAI',providers:[]}]})
  .mockRejectedValueOnce(Error('读取模型资料失败'));
 vi.mocked(api.agentManagement.refreshModelCatalog).mockResolvedValue({sources:[]});
 render(<QueryClientProvider client={client}><AgentModelInformation/></QueryClientProvider>);
 await screen.findByText('gpt-existing');
 fireEvent.click(screen.getByRole('button',{name:'更新资料'}));
 expect(await screen.findByText('读取模型资料失败')).toBeVisible();
 expect(screen.getByText('gpt-existing')).toBeVisible();
 client.clear();
});

it('shows the vendor, release, context, and separated official token rates in one table',async()=>{
 vi.mocked(api.agentManagement.modelCatalog).mockResolvedValue({models:[{
  vendor:'DeepSeek',model:'deepseek-flash',providers:['DeepSeek API'],release_date:'2026-10-17',updated_at:'2026-12-01T12:30:00.000Z',context_window:1_000_000,
  api_pricing:{currency:'CNY',source:'official',peak:{input:2,cached:0.04,output:8},off_peak:{input:1,cached:0.02,output:4},timezone:'Asia/Shanghai'},
 }]});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 render(<QueryClientProvider client={client}><AgentModelInformation/></QueryClientProvider>);
 const table=await screen.findByRole('table',{name:'模型资料'});await within(table).findByText('deepseek-flash');expect(within(table).getByText('DeepSeek')).toBeVisible();
 const row=within(table).getByRole('row',{name:/deepseek-flash/});
 expect(row).toHaveTextContent('deepseek-flash');expect(row).not.toHaveTextContent('deepseek-v4.1-flash');expect(row).toHaveTextContent('2026-10-17');expect(row).toHaveTextContent('1M');
 expect(within(row).getByText('¥2')).toBeInTheDocument();
 expect(within(table).getByText('更新时间')).toBeVisible();
 expect(row.querySelector('time')).toHaveAttribute('datetime','2026-12-01T12:30:00.000Z');
 expect(within(row).getByText('¥4')).toBeInTheDocument();
 expect(within(row).getByText('¥0.04')).toBeInTheDocument();
 expect(within(row).getAllByText('高峰')).toHaveLength(3);
 expect(within(row).getAllByText('空闲')).toHaveLength(3);
 client.clear();
});

it('shows every official context pricing band for GPT models in the catalog table',async()=>{
 vi.mocked(api.agentManagement.modelCatalog).mockResolvedValue({models:[{
  vendor:'OpenAI',model:'gpt-6.2-sol',providers:['OpenAI API'],release_date:'2026-11-17',context_window:1_050_000,
  api_pricing:{currency:'USD',source:'official',bands:[
   {label:'≤ 272K 输入 Token',min_input_tokens:0,rates:{input:2,cached:0.1,output:10}},
   {label:'> 272K 输入 Token',min_input_tokens:272_001,rates:{input:4,cached:0.2,output:15}},
  ]},
 }]});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 render(<QueryClientProvider client={client}><AgentModelInformation/></QueryClientProvider>);
 const table=await screen.findByRole('table',{name:'模型资料'});
 await within(table).findByText('gpt-6.2-sol');
 const row=within(table).getByRole('row',{name:/gpt-6\.2-sol/});
 expect(within(row).getAllByText('输入 ≤272K')).toHaveLength(3);
 expect(within(row).getAllByText('输入 >272K')).toHaveLength(3);
 for(const price of ['$2','$4','$10','$15','$0.1','$0.2'])expect(within(row).getByText(price)).toBeInTheDocument();
 client.clear();
});

it('keeps missing official prices explicit instead of displaying a fabricated value',async()=>{
 vi.mocked(api.agentManagement.modelCatalog).mockResolvedValue({models:[{vendor:'其他',model:'private-model',providers:['Custom API']}]});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 render(<QueryClientProvider client={client}><AgentModelInformation/></QueryClientProvider>);
 const table=await screen.findByRole('table',{name:'模型资料'});await within(table).findByText('private-model');const row=within(table).getByRole('row',{name:/private-model/});
 expect(within(row).getAllByLabelText('未提供')).toHaveLength(6);
 client.clear();
});

it('condenses English token thresholds without rounding the rate',async()=>{
 vi.mocked(api.agentManagement.modelCatalog).mockResolvedValue({models:[{
  vendor:'Anthropic',model:'claude-haiku-5-5',providers:[],
  api_pricing:{currency:'USD',source:'official',bands:[
   {label:'for prompts up to 100,000 tokens',rates:{input:0.125}},
   {label:'for prompts over 100,000 tokens',rates:{input:0.25}},
  ]},
 }]});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 render(<QueryClientProvider client={client}><AgentModelInformation/></QueryClientProvider>);
 const row=await screen.findByRole('row',{name:/claude-haiku-5-5/});
 expect(within(row).getByText('输入 ≤100K')).toBeInTheDocument();
 expect(within(row).getByText('输入 >100K')).toBeInTheDocument();
 expect(within(row).getByText('$0.125')).toBeInTheDocument();
 client.clear();
});

it('shows bundled catalog models that have no configured provider',async()=>{
 vi.mocked(api.agentManagement.modelCatalog).mockResolvedValue({models:[{
  vendor:'Google',model:'gemini-4-neon',providers:[],release_date:'2026-11-18',
  official_context_window:1_048_576,context_window:1_048_576,input_modalities:['text','image','video','audio','pdf'],
  api_pricing:{currency:'USD',source:'official',bands:[{rates:{input:3,cached:0.15,output:15}}]},
 }]});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 render(<QueryClientProvider client={client}><AgentModelInformation/></QueryClientProvider>);
 const table=await screen.findByRole('table',{name:'模型资料'});
 const row=await within(table).findByRole('row',{name:/gemini-4-neon/});
 expect(row).toHaveTextContent('2026-11-18');
 expect(row).toHaveTextContent('1.05M');
 fireEvent.click(within(row).getByRole('button',{name:'查看模型 gemini-4-neon'}));
 expect(screen.getByRole('dialog')).toHaveTextContent('1,048,576');
 expect(row).toHaveTextContent('$3');
 expect(within(table).getByTitle('官方模型资料')).toBeInTheDocument();
 client.clear();
});

it('shows verified Claude context and release metadata from the official catalog',async()=>{
 vi.mocked(api.agentManagement.modelCatalog).mockResolvedValue({models:[{
  vendor:'Anthropic',model:'claude-sonnet-5-5',providers:['Anthropic'],release_date:'2026-09-28',
  official_context_window:1_000_000,context_window:1_000_000,input_modalities:['text','image'],
  api_pricing:{currency:'USD',source:'official',bands:[{rates:{input:2,cached:0.1,output:10}}]},
 }]});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 render(<QueryClientProvider client={client}><AgentModelInformation/></QueryClientProvider>);
 const table=await screen.findByRole('table',{name:'模型资料'});
 const row=await within(table).findByRole('row',{name:/claude-sonnet-5-5/});
 expect(row).toHaveTextContent('2026-09-28');
 expect(row).toHaveTextContent('1M');
 expect(row).toHaveTextContent('$2');
 client.clear();
});

it('collapses a repeated vendor without hiding models from other vendors',async()=>{
 const models=['one','two','three'].map((model,index)=>({model,vendor:index<2?'Alpha':'Beta',providers:[]}));
 vi.mocked(api.agentManagement.modelCatalog).mockResolvedValue({models});
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
 render(<QueryClientProvider client={client}><AgentModelInformation/></QueryClientProvider>);
 const table=within(await screen.findByRole('table',{name:'模型资料'}));
 const collapse=await table.findByRole('button',{name:'收起厂商 Alpha'});
 const parent=within(collapse.closest('tr')!);
 expect(parent.getAllByRole('cell')).toHaveLength(1);
 expect(parent.getByText('2 个模型')).toBeVisible();
 expect(table.getByRole('columnheader',{name:'厂商 / 模型'})).toBeVisible();
 expect(table.getByText('one').closest('td')?.cellIndex).toBe(0);
 expect(table.queryByText('↳')).toBeNull();
 fireEvent.click(collapse);
 expect(table.queryByText('two')).toBeNull();
 expect(table.getByText('three')).toBeVisible();
 fireEvent.click(table.getByRole('button',{name:'展开厂商 Alpha'}));
 fireEvent.click(table.getByRole('button',{name:'查看模型 two'}));
 expect(screen.getByRole('dialog',{name:'two 模型资料'})).toHaveTextContent('Alpha');
 client.clear();
});
