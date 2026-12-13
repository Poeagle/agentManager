import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { FeatureEditor, UserFeatures } from '../src/components/PermissionEditor';
import { api, type MyPermissions } from '../src/lib/api';

const permissions: MyPermissions = {
  roles: [], permissions: { roles: 'write' },
  catalog: [{key:'agent_api',label:'Agent API',levels:['read','write']}],
  features: [{key:'files',label:'文件浏览与编辑',group:'项目与工具',levels:['none','read','write']}],
};

function show(editing = false) {
  vi.spyOn(api.rbac, 'userFeatures').mockResolvedValue({
    permissions:{agent_api:'write'}, role_limits:{files:'read'},
    feature_limits:{files:'write'}, effective_limits:{files:'read'},
  });
  const client = new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0}}});
  render(<QueryClientProvider client={client}>
    <UserFeatures userId="member" permissions={permissions} editing={editing}/>
  </QueryClientProvider>);
}

it('shows saved effective access without editable settings by default', async () => {
  show();
  const row = await screen.findByRole('row',{name:/文件浏览与编辑/});
  expect(within(row).queryByRole('combobox')).toBeNull();
  expect(within(row).getByText('只读')).toBeVisible();
  expect(screen.queryByRole('button',{name:'保存功能权限'})).toBeNull();
  expect(await screen.findByRole('row',{name:/Agent API/})).toHaveTextContent('可操作');
});

it('keeps the saved result visible while changing a personal limit', async () => {
  show(true);
  const row = await screen.findByRole('row',{name:/文件浏览与编辑/});
  await userEvent.selectOptions(within(row).getByRole('combobox'),'none');
  expect(within(row).getAllByRole('cell').at(-1)).toHaveTextContent('只读');
  await userEvent.selectOptions(within(row).getByRole('combobox'),'跟随角色');
  expect(within(row).getByRole('combobox')).toHaveValue('');
  expect(within(row).getAllByRole('cell').at(-1)).toHaveTextContent('只读');
});

it('distinguishes an unrestricted role from following the role on a user',()=>{
  const props = {features:permissions.features!,limits:{},onChange:vi.fn(),disabled:false};
  const {rerender} = render(<FeatureEditor {...props}/>);
  expect(within(screen.getByRole('table',{name:'功能权限'})).getByRole('combobox')).toHaveDisplayValue('未限制');
  rerender(<FeatureEditor {...props} inherited={{}} saved={{}}/>);
  expect(within(screen.getByRole('table',{name:'功能权限'})).getByRole('combobox')).toHaveDisplayValue('跟随角色');
  expect(screen.getByRole('cell',{name:'未限制'})).toBeVisible();
});
