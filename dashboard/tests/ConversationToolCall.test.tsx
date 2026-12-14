import {fireEvent,render,screen,within} from '@testing-library/react';
import {expect,it} from 'vitest';
import {ConversationToolCall,ToolCallDialog} from '../src/components/ConversationToolCall';

const block={
  type:'tool_use' as const,index:1,id:'tool-1',name:'Read',
  input:{file_path:'/project/README.md'},status:'completed' as const,
  result:'# Project',
};

it('opens a centered dialog with the original tool input and result',()=>{
  const {container}=render(<ConversationToolCall block={block} active/>);
  const trigger=screen.getByRole('button',{name:/Read/});
  expect(trigger).toHaveAttribute('aria-expanded','false');
  expect(screen.queryByText('# Project')).not.toBeInTheDocument();
  trigger.focus();
  fireEvent.click(trigger);
  const dialog=screen.getByRole('dialog',{name:'工具调用详情'});
  expect(dialog).toHaveAttribute('aria-modal','true');
  expect(container).not.toContainElement(dialog);
  const heading=within(dialog).getByRole('heading',{name:'工具调用详情'});
  const header=heading.closest('header')!;
  expect(within(header).getByText('Read',{exact:true})).toBeVisible();
  expect(within(header).getByText('完成',{exact:true})).toBeVisible();
  expect(within(dialog).getAllByText('Read',{exact:true})).toHaveLength(1);
  expect(within(dialog).getByRole('region',{name:'传入参数'})).toHaveTextContent('"file_path": "/project/README.md"');
  expect(within(dialog).getByRole('region',{name:'输出结果'})).toHaveTextContent('# Project');
  fireEvent.keyDown(dialog,{key:'Escape'});
  expect(dialog).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();
});

it.each([
  {status:'running',result:undefined,display:'等待工具输出…'},
  {status:'completed',result:undefined,display:'暂无结果记录'},
  {status:'completed',result:'',display:'无输出'},
  {status:'failed',result:'Permission denied',display:'Permission denied'},
] as const)('distinguishes $status with result $result',({status,result,display})=>{
  render(<ConversationToolCall block={{...block,status,result,input:{}}} active/>);
  fireEvent.click(screen.getByRole('button',{name:/Read/}));
  const dialog=within(screen.getByRole('dialog',{name:'工具调用详情'}));
  expect(dialog.getByRole('region',{name:'传入参数'})).toHaveTextContent('{}');
  expect(dialog.getByRole('region',{name:'输出结果'})).toHaveTextContent(display);
});

it('dismisses the tool dialog when the conversation becomes inactive',()=>{
  const view=render(<ConversationToolCall block={block} active/>);
  fireEvent.click(screen.getByRole('button',{name:/Read/}));
  expect(screen.getByRole('dialog')).toBeVisible();
  view.rerender(<ConversationToolCall block={block} active={false}/>);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
});

it('shows when the native record has no original tool name',()=>{
  render(<ToolCallDialog status="completed" onClose={()=>{}}/>);
  const header=screen.getByRole('heading',{name:'工具调用详情'}).closest('header')!;
  expect(within(header).getByText('工具名未记录')).toBeVisible();
});
