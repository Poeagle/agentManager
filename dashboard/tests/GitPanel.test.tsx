import {act,render,screen} from '@testing-library/react';
import {it,expect,vi} from 'vitest';
import {GitPanel} from '../src/components/GitPanel';
import {api} from '../src/lib/api';
vi.mock('../src/lib/api',()=>({api:{git:{status:vi.fn(),log:vi.fn()}}}));
vi.mock('../src/components/DiffComponents',()=>({UnifiedDiff:()=>null,SplitDiff:()=>null}));
it('shows the actual Git failure instead of claiming an existing repository is missing',async()=>{
 vi.mocked(api.git.status).mockRejectedValue(new Error('Git 目录访问权限不足'));vi.mocked(api.git.log).mockResolvedValue({commits:[]});
 render(<GitPanel projectPath="/project" isVisible/>);
 expect(await screen.findByRole('alert')).toHaveTextContent('Git 目录访问权限不足');expect(screen.queryByText('Not a git repository')).not.toBeInTheDocument();expect(screen.getByRole('button',{name:'重试'})).toBeVisible();
});

it('reads Git only when the source control panel opens and fetches it once', async () => {
  vi.clearAllMocks();
  vi.mocked(api.git.status).mockResolvedValue({branch:'main',ahead:0,behind:0,files:[]});
  vi.mocked(api.git.log).mockResolvedValue({commits:[]});
  const view = render(<GitPanel projectPath="/project" isVisible={false}/>);
  expect(api.git.status).not.toHaveBeenCalled();
  expect(api.git.log).not.toHaveBeenCalled();
  view.rerender(<GitPanel projectPath="/project" isVisible/>);
  expect(await screen.findByText('main')).toBeVisible();
  expect(api.git.status).toHaveBeenCalledTimes(1);
  expect(api.git.log).toHaveBeenCalledTimes(1);
});

it('renders working tree status while the commit log is still loading', async () => {
  vi.mocked(api.git.status).mockResolvedValue({branch:'local-first',ahead:0,behind:0,files:[]});
  let resolveLog!: (value: { commits: [] }) => void;
  vi.mocked(api.git.log).mockImplementationOnce(() => new Promise(resolve => { resolveLog = resolve; }));
  render(<GitPanel projectPath="/project" isVisible/>);
  try {
    expect(await screen.findByText('local-first')).toBeVisible();
  } finally {
    await act(async () => resolveLog({commits:[]}));
  }
});
