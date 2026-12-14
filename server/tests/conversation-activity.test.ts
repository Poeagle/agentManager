import {expect,it} from 'vitest';
import {activityResultPreview} from '../src/services/conversation-activity.js';
import {codexConversationActivity as conversationActivity} from '../src/services/agents/codex/activity.js';
it('shows bounded tool labels and real elapsed time without output, reasoning or credentials',()=>{
  const item={id:'tool',type:'commandExecution',command:'curl --token my-private-token https://example.test',output:'PRIVATE_OUTPUT'};
  const start=conversationActivity(item,false,undefined,1000)!;
  expect(start.label).toContain('[隐藏]');expect(start.input_preview).toContain('curl');expect(start.input_preview).not.toContain('my-private-token');expect(JSON.stringify(start)).not.toMatch(/my-private-token|PRIVATE_OUTPUT/);
  expect(conversationActivity(item,true,start,4500)).toMatchObject({status:'completed',duration_ms:3500});
  expect(conversationActivity({id:'reason',type:'reasoning',text:'private'},false)).toBeNull();
  expect(conversationActivity({id:'mcp',type:'mcpToolCall',server:'tools',tool:'exec',arguments:'PRIVATE_ARGUMENTS'},false)?.label).toBe('调用工具 · tools / exec');
});
it('keeps unknown historical activity times unknown on reconnect',()=>{
  const item={id:'tool',type:'commandExecution',command:'rg src'};
  expect(conversationActivity(item,true,undefined,null)).toMatchObject({started_at:null,completed_at:null,duration_ms:null});
  expect(conversationActivity({...item,startedAtMs:1000,completedAtMs:4000},true,undefined,null)?.duration_ms).toBe(3000);
});

it('includes only bounded redacted text results and ignores non-text or malformed blocks',()=>{
  const result=conversationActivity({id:'mcp',type:'mcpToolCall',result:{content:[{type:'text',text:'tests passed token=private-secret'},{type:'image',data:'PRIVATE_IMAGE'}]}},true)!;
  expect(result.result_preview).toContain('tests passed');expect(result.result_preview).not.toContain('private-secret');expect(JSON.stringify(result)).not.toContain('PRIVATE_IMAGE');
  expect(conversationActivity({id:'bad',type:'mcpToolCall',result:{content:'malformed'}},true)?.result_preview).toBeUndefined();
  expect(activityResultPreview('x'.repeat(10000)+'newest result')).toHaveLength(2000);
  expect(activityResultPreview('x'.repeat(10000)+'newest result')).toContain('newest result');
  expect(activityResultPreview('https://user:pass@example.test/path?token=hidden')).toBe('https://example.test/path');
});

it('keeps readable arguments and outcomes for dynamic calls while redacting nested credentials', () => {
  const item={id:'call',type:'dynamicToolCall',tool:'lookup',arguments:{query:'docs',max_tokens:100,
    credentials:{password:'line one\nline two'},url:'https://user:pass@example.test/doc?token=hidden'}};
  const started=conversationActivity(item,false)!;
  expect(started.tool_name).toBe('lookup');
  expect(JSON.parse(started.arguments_preview!)).toEqual({
    query:'docs',max_tokens:100,credentials:'[隐藏]',url:'https://example.test/doc',
  });
  const done=conversationActivity({id:'call',type:'dynamicToolCall',
    success:false,contentItems:[{type:'inputText',text:'first line\nsecond line'}]},true,started)!;
  expect(done).toMatchObject({tool_name:'lookup',status:'failed',arguments_preview:started.arguments_preview,
    result_preview:'first line\nsecond line'});
});

it('bounds multiline previews and keeps empty tool output distinct from unavailable output', () => {
  const item={id:'tool',type:'mcpToolCall',server:'tools',tool:'read',arguments:{path:'x'.repeat(3000)},
    result:{content:[{type:'text',text:''}]}};
  const activity=conversationActivity(item,true)!;
  expect(activity.arguments_preview).toHaveLength(2000);
  expect(activity.arguments_preview).toMatch(/…$/);
  expect(activity.result_preview).toBe('');
});

it.each([
  ['unifiedExecStartup', 'exec_command'],
  ['unifiedExecInteraction', 'write_stdin'],
  ['agent', undefined],
  ['userShell', undefined],
  [undefined, undefined],
])('projects an original command tool name for native source %s only when identified', (source, name) => {
  const item={id:'tool',type:'commandExecution',command:'pwd',source};
  const started=conversationActivity(item,false)!;
  expect(started.tool_name).toBe(name);
  expect(conversationActivity({...item,source:undefined},true,started)?.tool_name).toBe(name);
});
