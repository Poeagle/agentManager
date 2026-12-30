import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { UserManagementPanel } from '../src/components/UserManagementPanel';
import { PermissionCenter } from '../src/components/PermissionCenter';
import { api, type AuthUser, type MyPermissions } from '../src/lib/api';

vi.mock('../src/lib/api', async (original) => {
  const actual = await original<typeof import('../src/lib/api')>();
  return { ...actual, api: {
    ...actual.api,
    users: { list: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn(), engineAccess: vi.fn(), setEngineAccess: vi.fn() },
    projects: {...actual.api.projects, list:vi.fn(), access:vi.fn(), setAccess:vi.fn()},
    rbac: { ...actual.api.rbac, assignableRoles: vi.fn(), assignRoles: vi.fn() },
  } };
});

const admin: AuthUser = { id: 'admin', username: 'ymchen', display_name: 'ymchen', role: 'admin', role_ids: ['admin'] };
const fullPermissions: MyPermissions = { permissions: { users: 'delete', roles: 'write' }, roles: [], catalog: [] };
let users: AuthUser[];

beforeEach(() => {
  vi.clearAllMocks();
  users = [
    { ...admin },
    { id: 'member', username: 'member', display_name: '普通成员', role: 'member', role_ids: ['member'], disabled: 0, max_tabs: 10 },
    { id: 'disabled', username: 'disabled', display_name: '已禁用成员', role: 'member', role_ids: ['member'], disabled: 1, max_tabs: 10 },
    { id: 'creator', username: 'creator', display_name: '项目创建者', role: 'member', role_ids: ['member', 'project-creator'], disabled: 0 },
  ];
  vi.mocked(api.users.list).mockImplementation(async () => ({ users: users.map(user => ({ ...user })) }));
  vi.mocked(api.rbac.assignableRoles).mockResolvedValue({ roles: [
    { id: 'admin', name: '平台管理员', builtin: true },
    { id: 'member', name: '普通成员', builtin: true },
    { id: 'project-creator', name: '项目创建者', builtin: true },
  ] });
  vi.mocked(api.users.update).mockImplementation(async (id, data) => {
    users = users.map(user => user.id === id ? {
      ...user,
      ...(data.disabled !== undefined ? { disabled: Number(data.disabled) } : {}),
      ...(data.max_tabs !== undefined ? { max_tabs: data.max_tabs } : {}),
    } : user);
    return { user: users.find(user => user.id === id)! };
  });
  vi.mocked(api.users.delete).mockImplementation(async id => {
    users = users.filter(user => user.id !== id);
    return { ok: true, closed_sessions: 0 };
  });
  vi.mocked(api.rbac.assignRoles).mockResolvedValue({ ok: true });
  vi.mocked(api.users.engineAccess).mockResolvedValue({administrator:false,environments:[
    {id:'native',agent_id:'codex',name:'Main Engine',kind:'native',enabled:true,access:'inherit',effective:true,can_control:false},
    {id:'provider',agent_id:'claude',name:'Second Engine',kind:'provider',enabled:true,access:'allow',effective:true,can_control:true},
  ]});
  vi.mocked(api.users.setEngineAccess).mockResolvedValue({ok:true});
  vi.mocked(api.projects.list).mockResolvedValue({projects:[{id:'p',name:'Project',path:'/tmp/p',description:null,color:'blue',created_at:'2026-01-01'}]});
  vi.mocked(api.projects.access).mockResolvedValue({access:[],clients:[{id:'codex',label:'codex'}],users:[]});
  vi.mocked(api.projects.setAccess).mockResolvedValue({ok:true,access:{user_id:'member',username:'member',display_name:'普通成员',role:'member',can_session:true,can_terminal:false,session_clients:['codex']}});
});

async function show(permissions = fullPermissions) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(<QueryClientProvider client={client}><UserManagementPanel currentUser={admin} permissions={permissions} /></QueryClientProvider>);
  await screen.findByRole('button', { name: 'member', exact: true });
  return userEvent.setup();
}

function button(name:string) {
  return screen.getByRole('button',{name,exact:true});
}

it('opens the permitted resource directly without loading the user directory for project-only managers', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const permissions: MyPermissions = {permissions:{project_access:'read'}, roles:[], catalog:[]};
  render(<QueryClientProvider client={client}><PermissionCenter currentUser={users[1]} permissions={permissions}/></QueryClientProvider>);
  expect(await screen.findByRole('table',{name:'项目列表'})).toBeVisible();
  expect(screen.getByRole('button',{name:'项目与工具',pressed:true})).toBeVisible();
  expect(screen.queryByRole('button',{name:'角色定义'})).toBeNull();
  expect(screen.queryByLabelText('搜索用户')).toBeNull();
  expect(api.users.list).not.toHaveBeenCalled();
  expect(api.rbac.assignableRoles).not.toHaveBeenCalled();
});

it('shows one user beside the searchable list and keeps drafts through selection and filtering', async () => {
  const user = await show();
  const list = within(screen.getByRole('complementary', { name: '用户列表' }));
  expect(list.getByRole('button', { pressed: true, name:'member' })).toBeVisible();
  expect(screen.queryByRole('spinbutton')).toBeNull();
  await user.click(button('编辑'));
  const quota = screen.getByRole('spinbutton');
  await user.clear(quota);
  await user.type(quota, '32');
  await user.click(button('creator'));
  expect(screen.getByRole('region', {name:'creator 权限'})).toBeVisible();
  expect(screen.queryByRole('spinbutton')).toBeNull();
  await user.click(button('编辑'));
  expect(screen.getByRole('spinbutton')).toHaveValue(10);
  const search = list.getByLabelText('搜索用户');
  await user.type(search, 'missing');
  expect(screen.queryByRole('spinbutton')).toBeNull();
  await user.clear(search);
  await user.click(button('member'));
  await user.click(button('编辑'));
  expect(screen.getByRole('spinbutton')).toHaveValue(32);
  await user.click(button('新建用户'));
  expect(screen.queryByRole('spinbutton')).toBeNull();
  await user.click(button('取消新建'));
  await user.click(button('编辑'));
  expect(screen.getByRole('spinbutton')).toHaveValue(32);
  await user.click(button('退出编辑'));
  await user.click(button('编辑'));
  expect(screen.getByRole('spinbutton')).toHaveValue(10);
});

it('shows actions for the selected user and protects the current account', async () => {
  const user = await show();
  for (const name of ['重置密码', '禁用', '删除']) expect(screen.queryByRole('button',{name,exact:true})).toBeNull();
  await user.click(button('编辑'));
  for (const name of ['重置密码', '禁用', '删除']) expect(button(name)).toBeVisible();
  await user.click(button('disabled'));
  await user.click(button('编辑'));
  expect(button('启用')).toBeVisible();
  await user.click(button('ymchen'));
  await user.click(button('编辑'));
  expect(screen.queryByRole('button', { name: '禁用' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument();
});

it('edits role and quota inline', async () => {
  const user = await show();
  await user.click(button('编辑'));
  await user.click(button('角色与额度'));
  const quota = screen.getByRole('spinbutton', { name: '最多活动 agent' });
  expect(quota.closest('[role=dialog]')).toBeNull();
  await user.clear(quota);
  await user.type(quota, '20');
  await user.click(screen.getByRole('button', { name: '保存额度' }));
  await waitFor(() => expect(api.users.update).toHaveBeenCalledWith('member', { max_tabs: 20 }));
  await screen.findByRole('status');
  await user.click(screen.getByRole('checkbox', { name: '项目创建者' }));
  await user.click(screen.getByRole('button', { name: '保存角色分配' }));
  await waitFor(() => expect(api.rbac.assignRoles).toHaveBeenCalledWith('member', ['member', 'project-creator']));
});

it('opens and focuses password reset without changing it until explicitly submitted', async () => {
  const user = await show();
  await user.click(button('编辑'));
  await user.click(button('重置密码'));
  const password = screen.getByLabelText('新密码');
  expect(password).toHaveFocus();
  expect(api.users.update).not.toHaveBeenCalled();
  await user.click(button('角色与额度'));
  await user.click(button('重置密码'));
  const reopenedPassword = screen.getByLabelText('新密码');
  expect(reopenedPassword).toHaveFocus();
  await user.type(reopenedPassword, 'a-test-password');
  await user.click(button('确认重置密码'));
  await waitFor(() => expect(api.users.update).toHaveBeenCalledWith('member', { password: 'a-test-password' }));
  expect(await screen.findByText('密码已重置，现有登录和活动会话已关闭')).toBeVisible();
});

it('updates the selected account status in place', async () => {
  const user = await show();
  await user.click(button('编辑'));
  await user.click(button('禁用'));
  await waitFor(() => expect(api.users.update).toHaveBeenCalledWith('member', { disabled: true }));
  await waitFor(() => expect(button('启用')).toBeEnabled());
  expect(button('member')).toHaveTextContent('已禁用');
  await user.click(button('启用'));
  await waitFor(() => expect(api.users.update).toHaveBeenCalledWith('member', { disabled: false }));
  await waitFor(() => expect(button('禁用')).toBeEnabled());
});

it('requires deletion confirmation, supports cancellation and refreshes after deletion', async () => {
  const user = await show();
  await user.click(button('编辑'));
  await user.click(button('删除'));
  expect(screen.getByRole('heading', { name: '删除用户' })).toBeVisible();
  expect(api.users.delete).not.toHaveBeenCalled();
  await user.click(screen.getByRole('button', { name: '取消', exact: true }));
  expect(api.users.delete).not.toHaveBeenCalled();
  await user.click(button('删除'));
  await user.click(screen.getAllByRole('button', { name: '删除', exact: true }).at(-1)!);
  await waitFor(() => expect(api.users.delete).toHaveBeenCalledWith('member'));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'member', exact: true })).not.toBeInTheDocument());
  expect(await screen.findByText('用户已删除')).toBeVisible();
  expect(button('creator')).toHaveAttribute('aria-pressed','true');
});

it('only shows viewing for read-only users', async () => {
  await show({ permissions: { users: 'read' }, roles: [], catalog: [] });
  expect(screen.queryByRole('spinbutton')).toBeNull();
  for (const name of ['编辑', '重置密码', '启用', '禁用', '删除']) expect(screen.queryByRole('button', { name, exact: true })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: '新建用户' })).not.toBeInTheDocument();
});

it('preserves role-management protection for administrators and users with additional roles', async () => {
  const user = await show({ permissions: { users: 'delete' }, roles: [], catalog: [] });
  await user.click(button('编辑'));
  expect(button('删除')).toBeVisible();
  await user.click(button('creator'));
  expect(screen.queryByRole('spinbutton')).toBeNull();
  for (const name of ['编辑', '重置密码', '禁用', '删除']) expect(screen.queryByRole('button', { name, exact: true })).not.toBeInTheDocument();
});

it('reports mutation failures and leaves the account unchanged', async () => {
  const user = await show();
  await user.click(button('编辑'));
  vi.mocked(api.users.update).mockRejectedValueOnce(new Error('无权修改此用户'));
  await user.click(button('禁用'));
  expect(await screen.findByRole('alert')).toHaveTextContent('无权修改此用户');
  expect(screen.getByRole('region',{name:'member 权限'})).toHaveTextContent('正常');
  expect(button('禁用')).toBeEnabled();
});

it('keeps distinct same-name credentials separate and counts a forwarded grant only once', async () => {
  const base = {name:'one.invalid · gpt', kind:'provider' as const, enabled:true, effective:true,
    can_control:true, access:'inherit' as const};
  vi.mocked(api.users.engineAccess).mockResolvedValue({administrator:true, environments:[
    {...base, id:'a', agent_id:'codex', key_group_id:'a'},
    {...base, id:'b', agent_id:'claude', key_group_id:'b'},
    {...base, id:'alias', agent_id:'codex', key_group_id:'b', grant_id:'b'},
  ]});
  const user = await show({...fullPermissions, permissions:{...fullPermissions.permissions,settings:'write'}});
  await user.click(button('ymchen'));
  await user.click(button('Engine'));
  const table = within(await screen.findByRole('table',{name:'Engine 权限'}));
  expect(table.getAllByRole('row')).toHaveLength(3);
  expect(table.getAllByText(base.name)).toHaveLength(2);
  expect(table.queryByRole('button',{name:/展开/})).toBeNull();
  expect(table.queryByRole('combobox')).toBeNull();
});

it('counts one shared Key once and edits only the selected binding when policies differ', async () => {
  const shared = ['codex','opencode','deepseek','pi'].map((source, index) => ({
    id: 'binding-' + source, name: 'one.invalid · gpt', kind: 'provider' as const, agent_id: 'codex',
    source_agent_id: source, key_group_id: 'binding-codex', enabled: true, effective: index !== 3,
    can_control: false, access: index === 3 ? 'deny' as const : 'inherit' as const,
  }));
  vi.mocked(api.users.engineAccess).mockResolvedValue({administrator:false, environments:[
    ...shared, {...shared[0], id:'other', key_group_id:'other', name:'two.invalid · gpt'},
  ]});
  const user = await show({...fullPermissions, permissions:{...fullPermissions.permissions,settings:'write'}});
  await user.click(button('编辑'));
  await user.click(button('Engine'));
  const table = within(await screen.findByRole('table',{name:'Engine 权限'}));
  expect(table.getAllByRole('row')).toHaveLength(3);
  expect(table.getByText('one.invalid · gpt')).toBeVisible();
  expect(table.getByText('部分可使用')).toBeVisible();
  expect(table.getByText('策略不同')).toBeVisible();
  await user.click(table.getByRole('button',{name:/展开one.invalid · gpt/}));
  await user.selectOptions(table.getByRole('combobox',{name:'one.invalid · gpt · pi Engine 权限'}),'use');
  await user.click(button('保存 Engine 权限'));
  await waitFor(()=>expect(api.users.setEngineAccess).toHaveBeenCalledWith('member',[{id:'binding-pi',access:'use'}]));
});

it('edits a user project and Engine access together without changing another user',async()=>{
 const permissions={...fullPermissions,permissions:{...fullPermissions.permissions,settings:'write' as const,project_access:'write' as const}};
 const user=await show(permissions);
 await user.click(button('编辑'));
 await user.click(button('项目与工具'));
 const dialog=screen.getByRole('region',{name:'项目与工具权限'});
 expect(await within(dialog).findByRole('table',{name:'项目与工具权限'})).toBeVisible();
 await within(dialog).findByRole('checkbox',{name:'codex'});
 await user.selectOptions(within(dialog).getByRole('combobox',{name:'项目权限级别'}),'write');
 await user.click(await within(dialog).findByRole('checkbox',{name:'codex'}));
 await user.click(within(dialog).getByRole('button',{name:'保存项目权限'}));
 await waitFor(()=>expect(api.projects.setAccess).toHaveBeenCalledWith('p','member',{access_level:'write',can_session:true,can_terminal:false,session_clients:['codex']}));
 await user.click(button('Engine'));
 const engines = await screen.findByRole('table', { name: 'Engine 权限' });
 for (const name of ['Engine 名称','类型','使用权','控制权','授权策略']) {
   expect(within(engines).getByRole('columnheader', { name })).toBeVisible();
 }
 expect(within(engines).getByRole('row',{name:/Main Engine/})).toHaveTextContent('不可控制');
 expect(within(engines).getByRole('row',{name:/Second Engine/})).toHaveTextContent('可控制');
 await user.selectOptions(await screen.findByRole('combobox',{name:'Main Engine Engine 权限'}),'use');
 await user.click(button('保存 Engine 权限'));
 await waitFor(()=>expect(api.users.setEngineAccess).toHaveBeenCalledWith('member',[{id:'native',access:'use'}]));
});

it('loads the administrator project matrix with all tools enabled and locked', async () => {
  const user = await show({...fullPermissions, permissions:{...fullPermissions.permissions, project_access:'write'}});
  await user.click(button('ymchen'));
  await user.click(button('项目与工具'));
  const table = await screen.findByRole('table', {name:'项目与工具权限'});
  const tool = await within(table).findByRole('checkbox', {name:'codex'});
  expect(tool).toBeChecked();
  expect(tool).toBeDisabled();
  expect(within(table).getByText('可删除')).toBeVisible();
  expect(within(table).queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('button', {name:'保存项目权限'})).toBeNull();
});

it('shows no effective project tools for a disabled account with a saved grant', async () => {
  vi.mocked(api.projects.access).mockResolvedValue({users:[],clients:[{id:'codex',label:'codex'}],access:[{
    user_id:'disabled',username:'disabled',display_name:'已禁用成员',role:'member',access_level:'write',can_session:true,can_terminal:true,session_clients:['codex'],
  }]});
  const user = await show({...fullPermissions,permissions:{...fullPermissions.permissions,project_access:'write'}});
  await user.click(button('disabled'));
  await user.click(button('项目与工具'));
  const table = await screen.findByRole('table',{name:'项目与工具权限'});
  expect(await within(table).findByText('无权限')).toBeVisible();
  for (const tool of ['codex','执行程序']) expect(within(table).getByRole('checkbox',{name:tool})).not.toBeChecked();
});

it('keeps edits across project pages and skips reverted rows', async () => {
  const projects = Array.from({length:11}, (_,i)=>({id:`p${i}`, name:`Project ${i}`, path:`/tmp/p${i}`, description:null, color:'', created_at:''}));
  vi.mocked(api.projects.list).mockResolvedValue({projects});
  const user = await show({...fullPermissions, permissions:{...fullPermissions.permissions, project_access:'write'}});
  await user.click(button('编辑'));
  await user.click(button('项目与工具'));
  const table = await screen.findByRole('table', {name:'项目与工具权限'});
  expect(await within(table).findByRole('row', {name:/Project 10/})).toBeVisible();
  const pagination = screen.getByRole('group', {name:'项目与工具权限分页'});
  const size = within(pagination).getByRole('combobox', {name:'每页条数'});
  expect(size).toHaveValue('all');
  expect(table.compareDocumentPosition(pagination) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  await user.selectOptions(size, '10');
  expect(within(table).queryByRole('row', {name:/Project 10/})).toBeNull();
  const first = within(await within(table).findByRole('row', {name:/Project 0/}));
  await user.selectOptions(await first.findByRole('combobox'), 'read');
  const second = within(within(table).getByRole('row', {name:/Project 1/}));
  await user.selectOptions(second.getByRole('combobox'), 'write');
  await user.selectOptions(second.getByRole('combobox'), '');
  await user.click(within(pagination).getByRole('button', {name:'下一页'}));
  await user.selectOptions(await within(table).findByRole('combobox'), 'write');
  await user.type(screen.getByRole('searchbox', {name:'搜索项目'}), 'Project 0');
  expect(within(table).getByRole('row', {name:/Project 0/})).toBeVisible();
  expect(within(pagination).getByRole('button', {name:'上一页'})).toBeDisabled();
  await user.click(button('保存项目权限'));
  await screen.findByText('项目权限已保存');
  expect(vi.mocked(api.projects.setAccess).mock.calls.map(([id])=>id)).toEqual(['p0','p10']);
});

it('edits projects in parallel rows and retries only the failed project', async () => {
  vi.mocked(api.projects.list).mockResolvedValue({projects:['Alpha','Beta','Gamma'].map(name => ({
    id:name, name, path:`/tmp/${name}`, description:null, color:'', created_at:'',
  }))});
  vi.mocked(api.projects.setAccess).mockRejectedValueOnce(new Error('授权失败'));
  const user = await show({...fullPermissions, permissions:{...fullPermissions.permissions, project_access:'write'}});
  await user.click(button('编辑'));
  await user.click(button('项目与工具'));
  const table = await screen.findByRole('table', {name:'项目与工具权限'});
  const alpha = within(await within(table).findByRole('row', {name:/Alpha/}));
  const beta = within(within(table).getByRole('row', {name:/Beta/}));
  await user.selectOptions(await alpha.findByRole('combobox'), 'write');
  await user.click(alpha.getByRole('checkbox', {name:'codex'}));
  await user.selectOptions(beta.getByRole('combobox'), 'write');
  await user.click(beta.getByRole('checkbox', {name:'执行程序'}));
  await user.selectOptions(beta.getByRole('combobox'), 'read');
  expect(beta.getByRole('checkbox', {name:'执行程序'})).toBeDisabled();
  expect(beta.getByRole('checkbox', {name:'执行程序'})).not.toBeChecked();
  await user.click(button('保存项目权限'));
  expect(await alpha.findByRole('alert')).toHaveTextContent('授权失败');
  expect(alpha.getByRole('checkbox', {name:'codex'})).toBeChecked();
  await user.click(button('保存项目权限'));
  await screen.findByText('项目权限已保存');
  expect(vi.mocked(api.projects.setAccess).mock.calls.map(([project]) => project)).toEqual(['Alpha','Beta','Alpha']);
});
