import {fireEvent, render, screen, waitFor} from '@testing-library/react';
import {QueryClient, QueryClientProvider} from '@tanstack/react-query';
import {expect,it,vi} from 'vitest';
import {ConversationEngineSelector} from '../src/components/ConversationEngineSelector';
import {api} from '../src/lib/api';

it('prepares only a blank destination, never waits for preparation or switches before confirmation', async()=>{
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}});
  const env={id:'env',name:'Key'};
  const target={id:'freehand',label:'Freehand',environments:[env]};
  const prepare=vi.spyOn(api.sessions,'prepareEngine').mockImplementation(()=>new Promise(()=>{}));
  const confirm=vi.spyOn(api.sessions,'switchEngine').mockRejectedValue(new Error('offline'));
  vi.spyOn(api.sessions,'engineModels').mockResolvedValue({models:[{model_id:'model',label:'Model',is_default:true,reasoning_efforts:[]}]});
  const view=render(<QueryClientProvider client={client}><ConversationEngineSelector sessionId="tab" nativeId="old" agent={{id:'codex',label:'Codex'}} targets={[target]} disabled={false} onWorking={()=>{}} onNotice={()=>{}}/></QueryClientProvider>);
  try {
    expect(prepare).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('选择 Engine'),{target:{value:'freehand'}});
    await waitFor(()=>expect(prepare).toHaveBeenCalledWith('tab',expect.objectContaining({agent_id:'freehand',environment_id:'env',model_id:'model',expected_native_id:'old'})));
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('简要迁移'));
    fireEvent.click(screen.getByRole('button',{name:'切换 Engine'}));
    expect(confirm).toHaveBeenCalledWith('tab',expect.objectContaining({mode:'brief'}));
    expect(await screen.findByRole('alert')).toBeVisible();
  } finally {view.unmount();client.clear();vi.restoreAllMocks();}
});
