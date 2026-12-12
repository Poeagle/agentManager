import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { PlatformCenter } from '../src/components/PlatformCenter';
import { fetchJSON, type AuthUser } from '../src/lib/api';

const access = vi.hoisted(()=>({api_keys:'write'}));
vi.mock('../src/lib/permissions', async original => ({
  ...await original<typeof import('../src/lib/permissions')>(),
  usePermissions: () => ({ data: { roles: [], permissions:{}, catalog:[], feature_limits:access }, isPending: false }),
}));
vi.mock('../src/lib/api', async original=>({...await original<typeof import('../src/lib/api')>(),fetchJSON:vi.fn()}));
beforeEach(()=>{
  access.api_keys='write';
  vi.mocked(fetchJSON).mockReset().mockResolvedValue({keys:[]});
});

it('offers account actions and key creation in the same toolbar', async () => {
  const logout = vi.fn();
  render(<PlatformCenter currentUser={{ username: 'member', display_name: 'Member' } as AuthUser} onClose={() => {}} onOpenSession={() => {}} onLogout={logout} />);
  const logoutButton=screen.getByRole('button', { name: '退出登录' });
  expect(logoutButton.closest('.account-overview')).toContainElement(screen.getByRole('button',{name:'修改密码'}));
  expect(logoutButton.closest('.account-overview')).toContainElement(screen.getByRole('button',{name:'新建 API'}));
  expect(await screen.findByText('暂无 API Key')).toBeVisible();
  fireEvent.click(logoutButton);
  expect(logout).toHaveBeenCalledOnce();
});

it('keeps the key list visible without creation rights', async () => {
  access.api_keys='read';
  render(<PlatformCenter currentUser={{username:'member',display_name:'member'} as AuthUser} onClose={()=>{}} onOpenSession={()=>{}} onLogout={()=>{}} />);
  expect(await screen.findByText('暂无 API Key')).toBeVisible();
  expect(screen.queryByText('@member')).toBeNull();
  expect(screen.queryByRole('button',{name:'新建 API'})).toBeNull();
  expect(screen.getByRole('button',{name:'退出登录'})).toBeVisible();
});

it('opens password editing without loading a restricted key list', () => {
  access.api_keys='none';
  render(<PlatformCenter currentUser={{ username: 'member', display_name: 'Member' } as AuthUser} onClose={() => {}} onOpenSession={() => {}} onLogout={() => {}} />);
  expect(fetchJSON).not.toHaveBeenCalled();
  expect(screen.queryByRole('table',{name:'API Key 列表'})).toBeNull();
  expect(screen.getByText('@member')).toBeVisible();
  expect(screen.queryByLabelText('当前密码')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', {name: '修改密码'}));
  const dialog=screen.getByRole('dialog',{name:'修改密码'});
  expect(within(dialog).getByLabelText('当前密码')).toBeVisible();
  expect(within(dialog).getByLabelText('新密码')).toBeVisible();
});
