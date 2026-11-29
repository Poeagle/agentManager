import {act,fireEvent,render,screen} from '@testing-library/react';
import {describe,expect,it,vi} from 'vitest';
import {ApiError} from '../src/lib/api';
import {CloseTabModal} from '../src/components/CloseTabModal';

describe('session close actions',()=>{
  it('offers cancel, stop and delete, focuses cancel, and exposes no background-hide action',()=>{
    const cancel=vi.fn();render(<CloseTabModal label="测试会话" type="session" onStop={vi.fn()} onDelete={vi.fn()} onCancel={cancel}/>);
    expect(screen.getByRole('button',{name:'取消',exact:true})).toHaveFocus();expect(screen.getByRole('button',{name:'停止并关闭',exact:true})).toBeEnabled();expect(screen.getByRole('button',{name:'删除会话',exact:true})).toBeEnabled();expect(screen.queryByText(/隐藏/)).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('dialog'),{key:'Escape'});expect(cancel).toHaveBeenCalledOnce();
  });
  it('disables both close actions until all scheduled tasks are paused', () => {
    const props = { label: '测试会话', type: 'session' as const, onStop: vi.fn(), onDelete: vi.fn(),
      onCancel: vi.fn(), onOpenScheduledTasks: vi.fn() };
    const { rerender } = render(<CloseTabModal {...props} scheduledTasksEnabled />);
    expect(screen.getByRole('alert')).toHaveTextContent('先停用所有关联任务');
    expect(screen.getByRole('button', { name: '停止并关闭' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '删除会话' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: '前往定时任务' }));
    expect(props.onOpenScheduledTasks).toHaveBeenCalledOnce();
    rerender(<CloseTabModal {...props} scheduledTasksEnabled={false} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: '删除会话' })).toBeEnabled();
  });

  it('blocks deletion when the API sees a newly enabled schedule', async () => {
    const onDelete = vi.fn().mockRejectedValue(new ApiError('blocked', 409, undefined, undefined, 'scheduled_tasks_enabled'));
    render(<CloseTabModal label="测试会话" type="session" onStop={vi.fn()} onDelete={onDelete}
      onCancel={vi.fn()} onOpenScheduledTasks={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '删除会话' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('先停用所有关联任务');
    expect(screen.getByRole('button', { name: '停止并关闭' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '前往定时任务' })).toBeEnabled();
  });

  it.each(['stop','delete'] as const)('locks repeated %s requests and retains errors for retry',async action=>{
    let reject!:(error:Error)=>void;const handler=vi.fn(()=>new Promise<void>((_,no)=>{reject=no;})),cancel=vi.fn();
    render(<CloseTabModal label="测试会话" type="session" onStop={action==='stop'?handler:vi.fn()} onDelete={action==='delete'?handler:vi.fn()} onCancel={cancel}/>);
    const button=screen.getByRole('button',{name:action==='stop'?'停止并关闭':'删除会话',exact:true});fireEvent.click(button);fireEvent.click(button);expect(handler).toHaveBeenCalledOnce();
    expect(screen.getByRole('button',{name:'取消',exact:true})).toBeDisabled();fireEvent.keyDown(screen.getByRole('dialog'),{key:'Escape'});expect(cancel).not.toHaveBeenCalled();
    await act(async()=>reject(new Error('暂时失败，记录保留')));expect(screen.getByRole('alert')).toHaveTextContent('暂时失败，记录保留');expect(button).toBeEnabled();
  });
});
