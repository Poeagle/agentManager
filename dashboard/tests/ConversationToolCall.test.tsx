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
  expect(dialog).toHaveStyle({maxWidth:'88vw',maxHeight:'66dvh'});
  const heading=within(dialog).getByRole('heading',{name:'工具调用详情'});
  const header=heading.closest('header')!;
  expect(within(header).getByText('Read',{exact:true})).toBeVisible();
  expect(within(header).getByText('完成',{exact:true})).toBeVisible();
  expect(within(dialog).getAllByText('Read',{exact:true})).toHaveLength(1);
  const args=within(dialog).getByRole('region',{name:'传入参数'});
  expect(args).not.toHaveTextContent('文件路径');
  expect(args).toHaveTextContent('/project/README.md');
  expect(within(args).queryByRole('button',{name:'原文'})).toBeNull();
  expect(args).toHaveTextContent('"file_path": "/project/README.md"');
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

it('shows a clipped live Write preview as inert multiline code with its separate path and exact raw text',()=>{
  const source='<!doctype html>\n<html lang="zh-CN">\n  <script>alert("test")</script>';
  const input=JSON.stringify({content:source},null,2).slice(0,-3)+'\n…';
  render(<ToolCallDialog name="Write" input={input} summary="/tmp/demo.html" status="completed" result="Created" onClose={()=>{}}/>);
  const args=screen.getByRole('region',{name:'传入参数'});
  expect(args).toHaveTextContent('预览已截断');
  expect(args).toHaveTextContent('/tmp/demo.html');
  expect(args.querySelector('script')).toBeNull();
  expect(args.querySelector('code')?.textContent).toBe(input);
  expect(within(args).getByRole('button',{name:'复制参数预览'})).toBeVisible();
});

it('shows arguments and records directly as indented JSON, without labels or tables',()=>{
  const input={content:'  line 1\nline 2\n',file_path:'/tmp/demo.txt'};
  const result='[{"id":0,"ok":false},{"id":2,"ok":null}]';
  render(<ToolCallDialog name="Write" input={input} status="completed" result={result} onClose={()=>{}}/>);
  const code=(name:string)=>screen.getByRole('region',{name}).querySelector('code')?.textContent;
  expect(code('传入参数')).toBe(JSON.stringify(input,null,2));
  expect(code('输出结果')).toBe(JSON.stringify(JSON.parse(result),null,2));
  expect(screen.queryByRole('table')).toBeNull();
});

it.each(['\\','\\u00'])('keeps a truncated escape exactly as received: %s',suffix=>{
  const input='{\n  "content": "line 1\\nline 2'+suffix+'\n…';
  render(<ToolCallDialog input={input} status="running" onClose={()=>{}}/>);
  expect(screen.getByRole('region',{name:'传入参数'}).querySelector('code')?.textContent).toBe(input);
});

it('preserves plain output and cut fragments, formatting complete JSON lines without changing literals',()=>{
  const view=render(<ToolCallDialog status="running" result={'[in progress]\njob started'} onClose={()=>{}}/>);
  const output=screen.getByRole('region',{name:'输出结果'});
  expect(output.querySelector('pre')?.textContent).toBe('[in progress]\njob started');
  const result='…orm","private-project"],"dream_command":{}\n{"id":9007199254740993,"id":1e+7,"n":"a, b: { }"}\n  bash: line 1: not found\n';
  view.rerender(<ToolCallDialog status="failed" result={result} onClose={()=>{}}/>);
  expect(output).toHaveTextContent('预览已截断');
  expect(output.querySelector('pre')?.textContent).toBe('…orm","private-project"],"dream_command":{}\n{\n  "id": 9007199254740993,\n  "id": 1e+7,\n  "n": "a, b: { }"\n}\n  bash: line 1: not found\n');
});

it.each(['command','cmd'])('keeps %s, working directory and numbered mixed output independently readable',async key=>{
  const command="/bin/zsh -lc \"python3 - <<'PY'\nimport json\nprint('{}')\nPY\nrg --files | head\"";
  const input=JSON.stringify({[key]:command,cwd:'/project/worktree'});
  const result='FILE tsconfig.json\n{\n  "strict": true\n}\n';
  render(<ToolCallDialog input={input} status="completed" result={result} onClose={()=>{}}/>);
  const args=screen.getByRole('region',{name:'传入参数'});
  const output=screen.getByRole('region',{name:'输出结果'});
  expect(args).toHaveTextContent('/project/worktree');
  expect(args.querySelector('code')?.textContent).toBe(command);
  expect(output).toHaveTextContent('4 行');
  expect(output.querySelector('code')?.textContent).toBe(result);
  const wrap=within(output).getByRole('button',{name:'自动换行'});
  fireEvent.click(wrap);
  expect(wrap).toHaveAttribute('aria-pressed','false');
  expect(within(args).getByRole('button',{name:'自动换行'})).toHaveAttribute('aria-pressed','true');
  expect(await within(args).findByText('import')).toBeVisible();
  expect(await within(output).findByText('"strict"')).toBeVisible();
  expect(output.querySelector('code')?.textContent).toBe(result);
  fireEvent.click(within(args).getByRole('button',{name:/命令.*5 行/}));
  expect(args.querySelector('code')).toBeNull();
  expect(output.querySelector('code')).toBeVisible();
  fireEvent.click(within(args).getByRole('button',{name:'原文'}));
  expect(args.querySelector('pre')?.textContent).toBe(input);
  expect(within(args).getByRole('button',{name:'复制传入参数'})).toBeVisible();
});

it.each(['command','cmd'])('lays out shell steps inside %s without rewriting the argument text',async key=>{
  const command=String.raw`git -c safe.directory=$PWD log -1; echo "one; two" && printf a\;b | head -7; python3 -c 'print("a;b")'`;
  const input={[key]:command,description:'echo description; not a command',timeout_s:10};
  const text=JSON.stringify(input,null,2);
  render(<ToolCallDialog input={JSON.stringify(input)} result={text} status="completed" onClose={()=>{}}/>);
  const args=screen.getByRole('region',{name:'传入参数'});
  expect(await within(args).findByText('git')).toBeVisible();
  expect(Array.from(args.querySelectorAll('.tok-definition'),n=>n.textContent)).toEqual(['git','echo','printf','head','python3']);
  expect(Array.from(args.querySelectorAll('.tool-shell-break'),n=>n.textContent)).toEqual([';','&&',';']);
  expect(args.querySelector('code')?.textContent).toBe(command);
  expect(screen.getByRole('region',{name:'输出结果'}).querySelector('.tool-shell-break')).toBeNull();
  fireEvent.click(within(args).getByRole('button',{name:'自动换行'}));
  expect(args.querySelector('pre')).not.toHaveClass('conversation-code-wrap');
  expect(args.querySelector('code')?.textContent).toBe(command);
});

it('keeps extra command options and stderr accessible',()=>{
  render(<ToolCallDialog input={{cmd:'pwd',timeout:250}} status="failed"
    result={'{"stderr":"missing","exit_code":1}'} onClose={()=>{}}/>);
  expect(screen.getByRole('region',{name:'传入参数'})).toHaveTextContent('timeout: 250');
  expect(screen.getByRole('region',{name:'传入参数'}).querySelector('code')?.textContent).toBe('pwd');
  expect(screen.getByRole('region',{name:'输出结果'})).toHaveTextContent('missing');
});

it('keeps the start and end in execution order for old clipped commands without offering a partial command copy',()=>{
  const input=JSON.stringify({command:'echo "first"\necho interrupted'},null,2).slice(0,-3)+'\n…';
  render(<ToolCallDialog input={input} summary={'…last line'} status="completed" onClose={()=>{}}/>);
  const args=screen.getByRole('region',{name:'传入参数'});
  expect(args).not.toHaveTextContent('调用摘要');
  expect(args.textContent).toMatch(/first[\s\S]*中间部分[\s\S]*last line/);
  expect(within(args).queryByRole('button',{name:'复制命令'})).toBeNull();
  expect(within(args).queryByRole('button',{name:'加载完整命令'})).toBeNull();
  fireEvent.click(within(args).getByRole('button',{name:'参数预览'}));
  expect(args.querySelector('pre')?.textContent).toBe(input);
});

it('discards an in-flight command when the reference changes and keeps a preview for oversized commands',async()=>{
  const input='{"command":"echo first\n…';
  let signal:AbortSignal|undefined;
  let finish!:(value:string)=>void;
  const loadCommand=(_ref:string,abort:AbortSignal)=>new Promise<string>(resolve=>{signal=abort;finish=resolve;});
  const dialog=(ref?:string)=><ToolCallDialog input={input} status="running" preview={{head:'echo first',tail:'echo last',ref}} loadCommand={loadCommand} onClose={()=>{}}/>;
  const view=render(dialog('old'));
  fireEvent.click(screen.getByRole('button',{name:'加载完整命令'}));
  expect(screen.getByRole('button',{name:'加载中…'})).toBeDisabled();
  view.rerender(dialog());
  expect(signal?.aborted).toBe(true);
  finish('old command');
  await Promise.resolve();
  expect(screen.queryByText('old command')).toBeNull();
  expect(screen.getByText('仅有预览')).toBeVisible();
  expect(screen.queryByRole('button',{name:'复制命令'})).toBeNull();
});

it('keeps complete quoted shell text when only its serialized JSON was clipped',()=>{
  const head='echo "quoted"\n'.repeat(130);
  render(<ToolCallDialog input={'{"command":"echo \\\n…'} status="completed" preview={{head}} onClose={()=>{}}/>);
  expect(screen.getByRole('button',{name:'复制命令'})).toBeVisible();
  expect(screen.getByRole('region',{name:'传入参数'}).querySelector('code')?.textContent).toBe(head);
  expect(screen.queryByRole('button',{name:'加载完整命令'})).toBeNull();
});

it.each(['','\\','\\u00'])('renders the complete Markdown prefix of a clipped file result (%s)',suffix=>{
  const result=JSON.stringify({file:'references/dense-tools.md',content:'# 密度\n\n- **对齐**\n'},null,2).slice(0,-3)+suffix+'\n…';
  render(<ToolCallDialog status="completed" result={result} onClose={()=>{}}/>);
  const output=within(screen.getByRole('region',{name:'输出结果'}));
  expect(output.getByRole('heading',{name:'密度'})).toBeVisible();
  expect(output.getByRole('listitem')).toHaveTextContent('对齐');
  expect(output.getByText('references/dense-tools.md')).toBeVisible();
  expect(output.getByText('预览已截断')).toBeVisible();
  fireEvent.click(output.getByRole('button',{name:'原文'}));
  expect(output.getByRole('code').textContent).toBe(result);
  expect(output.getByRole('button',{name:'复制输出结果'})).toBeVisible();
  fireEvent.click(output.getByRole('button',{name:'预览'}));
  expect(output.getByRole('heading',{name:'密度'})).toBeVisible();
});

it('previews only Markdown file output and keeps markup and remote images inert',()=>{
  const payload={file:'README.MD',content:'# Title\n\n<script>alert(1)</script>\n\n![pic](https://example.org/a.png)'};
  const dialog=(file:string)=><ToolCallDialog status="completed" input={payload} result={JSON.stringify({...payload,file})} onClose={()=>{}}/>;
  const view=render(dialog(payload.file));
  expect(screen.getByRole('heading',{name:'Title'})).toBeVisible();
  expect(screen.getByRole('region',{name:'传入参数'})).toHaveTextContent('# Title');
  const output=screen.getByRole('region',{name:'输出结果'});
  expect(output.querySelector('img,script')).toBeNull();
  view.rerender(dialog('README.txt'));
  expect(output.querySelector('code')).toHaveTextContent('# Title');
});

it('leads with purpose and displays a Python heredoc verbatim even with timeout and options',async()=>{
  const command=`python3 <<'PY'\nimport json\nfor num in [1, 2]:\n    print(json.dumps(num))\nPY`;
  const input=JSON.stringify({command,description:'逐行输出数字',timeout_s:40,workdir:'/fixture',extra:true});
  render(<ToolCallDialog input={input} status="completed" onClose={()=>{}}/>);
  const args=screen.getByRole('region',{name:'传入参数'});
  expect(within(args).getByText('逐行输出数字')).toBeVisible();
  expect(args).toHaveTextContent('超时 40 秒');
  expect(args.querySelector('code')?.textContent).toBe(command);
  expect(args).toHaveTextContent('extra');
  fireEvent.click(within(args).getByRole('button',{name:'原文'}));
  expect(args.querySelector('code')?.textContent).toBe(input);
});
