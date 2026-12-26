import {cleanup,render,screen,within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {afterEach,expect,it,vi} from 'vitest';
import {ConversationAutomaticContext, ConversationSessionContext} from '../src/components/ConversationAutomaticContext';
afterEach(cleanup);
it('opens the compaction summary in a centered dialog and restores focus',async()=>{
 const user=userEvent.setup(),copy=vi.fn(),message={id:'summary',role:'assistant' as const,text:'## Summary\n\n- **关键内容**',timestamp:null,presentation:'compaction_summary' as const,compaction:{before_tokens:141965,after_tokens:7212,duration_ms:2300}};
 render(<ConversationAutomaticContext message={message} context={{kind:'compaction_summary',label:'压缩',source:'Codex'}} copied={false} onCopy={copy} projectId={null} onNavigate={()=>{}}/>);
 const trigger=screen.getByRole('button',{name:'查看压缩摘要'});expect(trigger).toHaveTextContent(/^压缩$/);expect(screen.getByRole('separator',{name:'压缩'})).toHaveTextContent(/2.3 秒.*141,965 → 7,212 Token/);expect(screen.queryByRole('dialog')).toBeNull();
 await user.click(trigger);const dialog=screen.getByRole('dialog',{name:'压缩'});expect(within(dialog).getByRole('heading',{name:'Summary'})).toBeVisible();expect(within(dialog).getByText('关键内容').tagName).toBe('STRONG');await user.click(within(dialog).getByRole('button',{name:'复制压缩摘要'}));expect(copy).toHaveBeenCalledOnce();await user.keyboard('{Escape}');expect(screen.queryByRole('dialog')).toBeNull();expect(trigger).toHaveFocus();
});
it('renders one divider and one detail button for separate native measurements and summary text',()=>{
 const base={role:'assistant' as const,timestamp:null,presentation:'compaction_summary' as const};
 const props={context:{kind:'compaction_summary',label:'压缩',source:'Claude'},copied:false,onCopy:vi.fn(),projectId:null,onNavigate:()=>{}};
 render(<>
   <ConversationAutomaticContext {...props} message={{...base,id:'metrics',text:'',compaction:{before_tokens:82000,after_tokens:3200,duration_ms:950}}}/>
   <ConversationAutomaticContext {...props} message={{...base,id:'details',text:'摘要内容'}}/>
 </>);
 expect(screen.getByRole('separator',{name:'压缩'})).toHaveTextContent(/0.95 秒.*82,000 → 3,200 Token/);
 expect(screen.getAllByRole('button',{name:'查看压缩摘要'})).toHaveLength(1);
});
it('opens automatic wrappers as complete Markdown in the dialog',async()=>{
 const user=userEvent.setup(),copy=vi.fn(),message={id:'injection',role:'user' as const,text:'<octoally_shared_resources>\n## 项目说明\n\n**按需读取**\n\n- 保留配置\n</octoally_shared_resources>',timestamp:null};
 render(<ConversationAutomaticContext message={message} context={{kind:'shared_resources',label:'共享资源',source:'.env'}} copied={false} onCopy={copy} projectId={null} onNavigate={()=>{}}/>);
 await user.click(screen.getByRole('button',{name:/自动信息\s*共享资源/}));const dialog=screen.getByRole('dialog',{name:'自动信息 · 共享资源'});expect(within(dialog).getByRole('heading',{name:'项目说明'})).toBeVisible();expect(within(dialog).getByText('按需读取').tagName).toBe('STRONG');expect(within(dialog).getByText('保留配置').tagName).toBe('LI');await user.click(within(dialog).getByRole('button',{name:'复制自动信息 · 共享资源'}));expect(copy).toHaveBeenCalledOnce();
});
it('closes a dialog when its conversation becomes inactive and keeps it closed on return',async()=>{
 const user=userEvent.setup(),message={id:'auto',role:'user' as const,text:'<environment_context>linux</environment_context>',timestamp:null};
 const renderCard=(active:boolean)=><ConversationAutomaticContext active={active} message={message} context={{kind:'environment',label:'运行环境',source:''}} copied={false} onCopy={()=>{}} projectId={null} onNavigate={()=>{}}/>;
 const view=render(renderCard(true));await user.click(screen.getByRole('button',{name:/自动信息\s*运行环境/}));expect(screen.getByRole('dialog')).toBeVisible();
 view.rerender(renderCard(false));expect(screen.queryByRole('dialog')).toBeNull();view.rerender(renderCard(true));expect(screen.queryByRole('dialog')).toBeNull();
});

it('separates the coordinator and AGENTS.md from common instructions without double counting',async()=>{
 const user=userEvent.setup();
 const entries=['platform_skills','channel_role','project_rules','environment'].map((kind,i)=>({
   id:kind,role:'user' as const,timestamp:null,original:'abc'.repeat(i+1),text:'正文 '+kind,
   context:{kind,label:kind,source:kind==='project_rules'?'AGENTS.md':''},
 }));
 render(<ConversationSessionContext entries={entries} projectId={null} onNavigate={()=>{}}/>);
 await user.click(screen.getByText('会话上下文'));
 const list=within(screen.getByRole('list',{name:'已注入的上下文'}));
 expect(list.getAllByRole('button').map(b=>b.textContent)).toEqual([
   'superAgent 提示词约 2 tokens20.0%','平台约 1 tokens10.0%','agent 自带约 4 tokens40.0%','AGENTS.md约 3 tokens30.0%',
 ]);
 await user.click(list.getByRole('button',{name:/superAgent/}));
 const dialog=screen.getByRole('dialog');
 expect(dialog).toHaveTextContent('正文 channel_role');
 expect(dialog).not.toHaveTextContent('正文 platform_skills');
});
