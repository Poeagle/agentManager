import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {render,screen,waitFor} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {beforeEach,expect,it,vi} from 'vitest';
import {TabAccessDialog} from '../src/components/TabAccessDialog';
import {api} from '../src/lib/api';

vi.mock('../src/lib/api',()=>({api:{sessions:{access:vi.fn(),setAccess:vi.fn(),removeAccess:vi.fn()}}}));

beforeEach(()=>{
  vi.clearAllMocks();
  vi.mocked(api.sessions.access).mockResolvedValue({users:[{id:'recipient',username:'recipient',display_name:'Recipient'}],grants:[]});
  vi.mocked(api.sessions.setAccess).mockResolvedValue({ok:true});
  vi.mocked(api.sessions.removeAccess).mockResolvedValue({ok:true});
});

it('shares one agent at a selected level and shows the effective grant',async()=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const user=userEvent.setup();
  render(<QueryClientProvider client={client}><TabAccessDialog sessionId="tab" label="Task" onClose={()=>{}}/></QueryClientProvider>);
  expect(await screen.findByRole('combobox',{name:'授权用户'})).toHaveValue('recipient');
  await user.selectOptions(screen.getByRole('combobox',{name:'agent 权限级别'}),'write');
  vi.mocked(api.sessions.access).mockResolvedValue({users:[{id:'recipient',username:'recipient',display_name:'Recipient'}],
    grants:[{user_id:'recipient',username:'recipient',display_name:'Recipient',level:'write',effective_level:'read',
      granted_by:'owner',created_at:'2026-12-01',updated_at:'2026-12-01'}]});
  await user.click(screen.getByRole('button',{name:'保存授权'}));
  await waitFor(()=>expect(api.sessions.setAccess).toHaveBeenCalledWith('tab','recipient','write'));
  expect(await screen.findByRole('row',{name:/Recipient 可操作 只读/})).toBeVisible();
  await user.click(screen.getByRole('button',{name:'撤销'}));
  await waitFor(()=>expect(api.sessions.removeAccess).toHaveBeenCalledWith('tab','recipient'));
});
