import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {render, screen, within} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {expect, it, vi} from 'vitest';
import {UserProjects} from '../src/components/ProjectPermissionTable';
import {AgentPermissions} from '../src/components/AgentPermissions';
import {api, type AuthUser, type MyPermissions, type Session} from '../src/lib/api';

it('requires an explicit text review before sharing private Claude and Codex agents',async()=>{
  const client = new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0}}});
  const member:AuthUser = {id:'member',role:'member',username:'member',display_name:'成员'};
  vi.spyOn(api.sessions,'list').mockResolvedValue({sessions:['claude','codex'].map(id=>({
    id,project_id:'p',agent_id:id,tab_name:id,can_manage_access:true,created_by_user_id:'admin',private_knowledge_state:'used',
  } as Session))});
  vi.spyOn(api.sessions,'access').mockResolvedValue({users:[member],grants:[]});
  const onEdit=vi.fn();
  vi.spyOn(api.agent,'conversation').mockResolvedValue({messages:[{id:'answer',role:'assistant',phase:'final',text:'可分享的答复'},{id:'internal',role:'assistant',phase:'commentary',text:'内部推理'}]} as unknown as Awaited<ReturnType<typeof api.agent.conversation>>);
  render(<QueryClientProvider client={client}>
    <AgentPermissions projectId="p" readOnly={false} editor={{user:member,currentUserId:'admin',projectLevel:'write',drafts:{},saving:false,onEdit}}/>
  </QueryClientProvider>);
  for (const id of ['claude','codex']) {
    const row = within(await screen.findByRole('row',{name:new RegExp(id)}));
    await userEvent.selectOptions(await row.findByRole('combobox'),'write');
    const dialog=within(await screen.findByRole('dialog',{name:'确认分享内容'}));
    expect(dialog.getByRole('button',{name:'确认正文'})).toBeDisabled();
    await userEvent.click(await dialog.findByText(/可分享的答复/));
    expect(dialog.queryByText(/内部推理/)).toBeNull();
    await userEvent.click(dialog.getByRole('button',{name:'确认正文'}));
    expect(onEdit).toHaveBeenLastCalledWith(expect.objectContaining({id,level:'write',history:'agent · 可分享的答复'}),'');
  }
});

it('keeps failed agent edits for retry and caps actual access by the saved session policy', async ()=>{
  const user = userEvent.setup();
  const client = new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0}}});
  const member:AuthUser = {id:'member',role:'member',username:'member',display_name:'成员'};
  const permissions:MyPermissions = {roles:[],catalog:[],permissions:{roles:'read',agent_api:'write'}};
  vi.spyOn(api.projects,'list').mockResolvedValue({projects:[{id:'p',name:'项目',owner_id:'admin',path:'/tmp/p',description:null,color:'',created_at:''}]});
  vi.spyOn(api.projects,'access').mockResolvedValue({access:[],clients:[],users:[]});
  const list = vi.spyOn(api.sessions,'list').mockResolvedValue({sessions:['claude','codex','other'].map(id=>({
    id,project_id:id==='other'?'q':'p',project_name:'项目',agent_id:id,tab_name:id,can_manage_access:true,
  } as Session))});
  vi.spyOn(api.rbac,'userFeatures').mockResolvedValue({permissions:{agent_api:'write'},role_limits:{sessions:'read'},
    effective_limits:{sessions:'read'},feature_limits:{}});
  vi.spyOn(api.sessions,'access').mockResolvedValue({users:[member],grants:[{
    user_id:'member',username:'member',display_name:'成员',level:'write',effective_level:'write',granted_by:null,created_at:'',updated_at:'',
  }]});
  const save = vi.spyOn(api.sessions,'setAccess').mockRejectedValueOnce(new Error('保存失败')).mockResolvedValue({ok:true});
  render(<QueryClientProvider client={client}>
    <UserProjects user={member} permissions={permissions} currentUserId="admin" editing/>
  </QueryClientProvider>);
  const expand = await screen.findByRole('button',{name:'展开项目 项目'});
  expect(list).not.toHaveBeenCalled();
  await user.click(expand);
  expect(list).toHaveBeenCalledWith(undefined,'p',expect.anything(),'summary');
  expect(screen.queryByText(/无法共享给/)).toBeNull();
  for (const id of ['claude','codex']) {
    const select = await screen.findByRole('combobox',{name:`${id} 授权`});
    expect(select.closest('table')).toBe(screen.getByRole('table',{name:'项目与工具权限'}));
    expect(within(select.closest('tr')!).getAllByRole('cell').at(-1)).toHaveTextContent('只读');
    await user.selectOptions(select,'delete');
    expect(within(select.closest('tr')!).getByText('待保存')).toBeVisible();
  }
  expect(screen.queryByText('other')).toBeNull();
  await user.click(screen.getByRole('button',{name:'收起项目 项目'}));
  const submit = screen.getByRole('button',{name:'保存项目权限'});
  await user.click(submit);
  expect(await screen.findByText('保存失败 · claude')).toBeVisible();
  await user.click(expand);
  expect(await screen.findByRole('combobox',{name:'claude 授权'})).toHaveValue('delete');
  await user.click(submit);
  expect(await screen.findByText('项目权限已保存')).toBeVisible();
  expect(save.mock.calls).toEqual([['claude','member','delete'],['codex','member','delete'],['claude','member','delete']]);
});
