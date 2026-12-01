import {QueryClient,QueryClientProvider} from '@tanstack/react-query';
import {render,screen,waitFor} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {beforeEach,expect,it,vi} from 'vitest';
import {ProjectAccessDialog} from '../src/components/ProjectAccessDialog';
import {api} from '../src/lib/api';

vi.mock('../src/lib/api',()=>({api:{projects:{access:vi.fn(),setAccess:vi.fn(),removeAccess:vi.fn()}}}));
beforeEach(()=>{
  vi.clearAllMocks();
  vi.mocked(api.projects.access).mockResolvedValue({access:[],clients:[{id:'codex',label:'Codex'}],
    users:[{id:'owner',username:'owner',display_name:'Owner',role:'member'},
      {id:'recipient',username:'recipient',display_name:'Recipient',role:'member'}]});
  vi.mocked(api.projects.setAccess).mockResolvedValue({ok:true,access:{user_id:'recipient',username:'recipient',display_name:'Recipient',role:'member',access_level:'read',can_session:false,can_terminal:false,session_clients:[]}});
});

it('lets the project owner save read-only access without creation rights',async()=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const user=userEvent.setup();
  render(<QueryClientProvider client={client}><ProjectAccessDialog projectId="project" name="Project" ownerId="owner" onClose={()=>{}}/></QueryClientProvider>);
  expect(await screen.findByRole('combobox',{name:'项目授权用户'})).toHaveValue('recipient');
  await user.selectOptions(screen.getByRole('combobox',{name:'项目权限级别'}),'read');
  expect(screen.getByRole('checkbox',{name:'Codex'})).toBeDisabled();
  await user.click(screen.getByRole('button',{name:'保存授权'}));
  await waitFor(()=>expect(api.projects.setAccess).toHaveBeenCalledWith('project','recipient',{
    access_level:'read',can_session:false,can_terminal:false,session_clients:[],
  }));
});
