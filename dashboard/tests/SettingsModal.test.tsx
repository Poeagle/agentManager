import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettingsModal } from '../src/components/SettingsModal';
import { api } from '../src/lib/api';
import {appFontStack,applyAppFont} from '../src/lib/app-font';

vi.mock('../src/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/api')>();
  return { ...actual, api: { ...actual.api,
    settings: { ...actual.api.settings, get: vi.fn(), update: vi.fn() },
    promptEnhancer: { ...actual.api.promptEnhancer, config: vi.fn() },
  } };
});

describe('settings', () => {
  let client: QueryClient;

  beforeEach(() => {
    client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    vi.mocked(api.settings.get).mockResolvedValue({ settings: {
      memory_cleanup_enabled: 'true', memory_cleanup_threshold_percent: '90', memory_cleanup_idle_minutes: '20',
    } });
    vi.mocked(api.settings.update).mockImplementation(async (settings) => ({ ok: true, settings }));
    vi.mocked(api.promptEnhancer.config).mockResolvedValue({ config: {
      enabled: false, endpoint: '', model: '', mode: 'standard', context_rounds: 3, timeout_ms: 30000, has_api_key: false,
    } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ json: async () => ({ addresses: [], port: 42010 }) }));
  });

  afterEach(() => { client.clear(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

  async function mount(readOnly = false) {
    render(<QueryClientProvider client={client}><SettingsModal onClose={vi.fn()} readOnly={readOnly} /></QueryClientProvider>);
    await screen.findByRole('button',{name:'外观'});
  }
  it('omits retired terminal cleanup settings for all users', async()=>{
    await mount();
    expect(screen.queryByLabelText('内存使用率阈值（%）')).toBeNull();
    expect(screen.queryByRole('button',{name:'服务器'})).toBeNull();
  });
  it('previews a custom font, saves it and restores the saved font after a later unsaved preview',async()=>{
    const view=render(<QueryClientProvider client={client}><SettingsModal onClose={vi.fn()}/></QueryClientProvider>);
    await screen.findByLabelText('平台字体');
    fireEvent.change(screen.getByLabelText('平台字体'),{target:{value:'custom'}});fireEvent.change(screen.getByLabelText('自定义字体名称'),{target:{value:'测试字体'}});
    expect(document.documentElement.style.getPropertyValue('--app-font-family')).toBe(appFontStack('测试字体'));fireEvent.click(screen.getByRole('button',{name:'保存设置'}));
    await waitFor(()=>expect(api.settings.update).toHaveBeenCalledWith(expect.objectContaining({app_font_family:'测试字体'})));
    await screen.findByText('已保存');fireEvent.change(screen.getByLabelText('平台字体'),{target:{value:'arial'}});view.unmount();expect(document.documentElement.style.getPropertyValue('--app-font-family')).toBe(appFontStack('测试字体'));
  });

  it('restores the persisted font if saving a preview fails',async()=>{
    vi.mocked(api.settings.get).mockResolvedValue({settings:{app_font_family:'Arial',app_font_size:'15'}});vi.mocked(api.settings.update).mockRejectedValueOnce(new Error('保存字体失败'));applyAppFont('Arial');
    const view=render(<QueryClientProvider client={client}><SettingsModal onClose={vi.fn()}/></QueryClientProvider>);await waitFor(()=>expect(screen.getByLabelText('平台字体')).toHaveValue('arial'));
    fireEvent.change(screen.getByLabelText('平台字体'),{target:{value:'yahei'}});
    fireEvent.change(screen.getByLabelText('应用字体大小'),{target:{value:'13'}});
    expect(document.documentElement.style.getPropertyValue('--app-font-size')).toBe('13px');
    fireEvent.click(screen.getByRole('button',{name:'保存设置'}));
    expect(await screen.findByRole('alert')).toHaveTextContent('保存字体失败');
    view.unmount();
    expect(document.documentElement.style.getPropertyValue('--app-font-family')).toBe(appFontStack('Arial'));
    expect(document.documentElement.style.getPropertyValue('--app-font-size')).toBe('15px');
  });
});
