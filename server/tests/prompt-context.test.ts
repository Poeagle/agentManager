import {extractClaudePromptContext} from '../src/services/agents/claude/prompt-context.js';
import {extractCodexPromptContext} from '../src/services/agents/codex/prompt-context.js';
import { describe, expect, it, vi } from 'vitest';
import { appendFileSync, renameSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  extractAgentMessages,
  limitPromptContext,
  loadPromptContextFromFile, loadAgentMessagesFromFile, startHistoryReads,
  MAX_PROMPT_CONTEXT_CHARS,
} from '../src/services/prompt-context.js';

describe('prompt enhancement conversation context', () => {
  it('keeps automatic goal replies associated with the original human task and hides internal instructions', () => {
    const prompt='查看未完成 Jira [Platform task reference: original-task]';
    const internal='<codex_internal_context source="goal">internal continuation instructions</codex_internal_context>';
    const entries=[
      {type:'event_msg',payload:{type:'user_message',message:prompt}},
      {type:'event_msg',payload:{type:'task_complete',last_agent_message:'正在检查连接'}},
      {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:internal}]}},
      {type:'response_item',payload:{type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'继续检查项目历史'}]}},
      {type:'event_msg',payload:{type:'task_complete',last_agent_message:'仍未找到接入，请提供 Jira 项目链接。'}},
      {type:'event_msg',payload:{type:'user_message',message:internal}},
      {type:'event_msg',payload:{type:'task_complete',last_agent_message:'任务受阻，请提供 Jira 项目或筛选器链接。'}},
    ];
    const messages=extractAgentMessages(entries,'codex');
    expect(messages.filter(message=>message.role==='user').map(message=>message.text)).toEqual([prompt]);
    expect(messages.at(-1)).toMatchObject({phase:'final',task_reference:'original-task',text:'任务受阻，请提供 Jira 项目或筛选器链接。'});
    expect(JSON.stringify(messages)).not.toContain('internal continuation instructions');
    expect(extractCodexPromptContext(entries,1)).toEqual([{user:prompt,assistant:'任务受阻，请提供 Jira 项目或筛选器链接。'}]);
    // A genuine new human prompt breaks the old task association.
    const next=[...entries,{type:'event_msg',payload:{type:'user_message',message:'改查别的项目'}},{type:'event_msg',payload:{type:'task_complete',last_agent_message:'新请求的答复'}}];
    expect(extractAgentMessages(next,'codex').at(-1)?.task_reference).toMatch(/^native:/);
    expect(extractCodexPromptContext(next,1)).toEqual([{user:'改查别的项目',assistant:'新请求的答复'}]);
  });
  it('extracts Codex progress and final messages while excluding tools, reasoning and duplicate event records', () => {
    const messages=extractAgentMessages([
      {type:'event_msg',payload:{type:'user_message',message:'查询 Jira'}},
      {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'查询 Jira'}]}},
      {type:'response_item',payload:{type:'reasoning',text:'hidden thought'}},
      {type:'response_item',payload:{type:'function_call',arguments:'private arguments'}},
      {type:'response_item',payload:{type:'function_call_output',output:'private result'}},
      {type:'event_msg',payload:{type:'agent_message',message:'正在检查已有配置'}},
      {type:'response_item',payload:{type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'正在检查已有配置'}]}},
      {type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'找到三个未完成问题'}]}},
      {type:'event_msg',payload:{type:'task_complete',last_agent_message:'找到三个未完成问题'}},
    ],'codex');
    expect(messages.map(({role,phase,text})=>({role,phase,text}))).toEqual([
      {role:'user',phase:'user',text:'查询 Jira'},
      {role:'assistant',phase:'commentary',text:'正在检查已有配置'},
      {role:'assistant',phase:'final',text:'找到三个未完成问题'},
    ]);
  });
  it('extracts Claude text messages while ignoring nested tool results, thinking and sidechains', () => {
    const messages=extractAgentMessages([
      {type:'user',message:{role:'user',content:'检查配置'}},
      {type:'assistant',message:{role:'assistant',content:[{type:'thinking',thinking:'hidden'},{type:'tool_use',input:{token:'private'}},{type:'text',text:'正在检查'}]}},
      {type:'user',message:{role:'user',content:[{type:'tool_result',content:[{type:'text',text:'private result'}]}]}},
      {type:'assistant',isSidechain:true,message:{role:'assistant',content:'subagent detail'}},
      {type:'assistant',message:{role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'需要你确认项目范围'}]}},
    ],'claude');
    expect(messages.map(m=>m.text)).toEqual(['检查配置','正在检查','需要你确认项目范围']);
    expect(messages.at(-1)?.phase).toBe('final');
  });
  it('keeps Claude human prompts and end-turn text while excluding tools, thinking, and unfinished work', () => {
    const turns = extractClaudePromptContext([
      { type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: '修复 agent 黑屏' } },
      { type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: '我先检查。' }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'secret command output' }] } },
      { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已修复重挂载导致的黑屏。' }] } },
      { type: 'system', subtype: 'turn_duration' },
      { type: 'user', message: { role: 'user', content: '这轮还没完成' } },
      { type: 'assistant', message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'text', text: '中间进度，不是结论。' }] } },
      { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'no visible conclusion' }] } },
    ], 5);

    expect(turns).toEqual([
      { user: '修复 agent 黑屏', assistant: '已修复重挂载导致的黑屏。' },
    ]);
    expect(JSON.stringify(turns)).not.toContain('secret command output');
    expect(JSON.stringify(turns)).not.toContain('我先检查');
  });

  it('uses Codex user_message and final answer events, never commentary or reasoning', () => {
    const turns = extractCodexPromptContext([
      { type: 'event_msg', payload: { type: 'user_message', message: '排查复制问题' } },
      { type: 'response_item', payload: { type: 'reasoning', summary: 'hidden reasoning' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '正在检查。' }] } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '候选最终回答' }] } },
      { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '已隔离复制操作，不会写入终端。' } },
      { type: 'event_msg', payload: { type: 'user_message', message: '未完成问题' } },
      { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: '未完成进度' }] } },
    ], 5);

    expect(turns).toEqual([
      { user: '排查复制问题', assistant: '已隔离复制操作，不会写入终端。' },
    ]);
    expect(JSON.stringify(turns)).not.toContain('正在检查');
    expect(JSON.stringify(turns)).not.toContain('hidden reasoning');
  });
  it('reads Codex response-item user prompts when user_message events are absent', () => {
    const turns = extractCodexPromptContext([
      {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'<environment_context>metadata</environment_context>'}]}},
      {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'只读分析项目 [Platform task reference: task-one]'}]}},
      {type:'response_item',payload:{type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'正在读取文件'}]}},
      {type:'response_item',payload:{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'已完成源码分析，未修改文件。'}]}},
      {type:'event_msg',payload:{type:'task_complete',last_agent_message:'已完成源码分析，未修改文件。'}},
    ],1);
    expect(turns).toEqual([{user:'只读分析项目 [Platform task reference: task-one]',assistant:'已完成源码分析，未修改文件。'}]);
  });
  it('deduplicates dual-format Codex prompts and keeps later interrupted work out', () => {
    const prompt={type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'完成第一轮'}]}};
    expect(extractCodexPromptContext([
      {type:'event_msg',payload:{type:'user_message',message:'完成第一轮'}},prompt,
      {type:'event_msg',payload:{type:'task_complete',last_agent_message:'第一轮结果'}},
      {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:'未完成第二轮'}]}},
      {type:'response_item',payload:{type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'还在处理中'}]}},
    ],5)).toEqual([{user:'完成第一轮',assistant:'第一轮结果'}]);
  });

  it('keeps only the configured newest rounds within the context budget', () => {
    const turns = Array.from({ length: 12 }, (_, index) => ({
      user: `user-${index}-${'u'.repeat(2_000)}`,
      assistant: `answer-${index}-${'a'.repeat(2_000)}`,
    }));
    const selected = limitPromptContext(turns, 10);

    expect(selected.at(-1)?.user).toContain('user-11');
    expect(selected[0].user).not.toContain('user-0');
    expect(selected.reduce((sum, turn) => sum + turn.user.length + turn.assistant.length, 0))
      .toBeLessThanOrEqual(MAX_PROMPT_CONTEXT_CHARS);
    expect(limitPromptContext(turns, 0)).toEqual([]);
  });

  it('reads backward from a large Codex log until enough complete turns are found', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentmanager-context-tail-'));
    const file = join(dir, 'rollout.jsonl');
    const completed = (index: number) => [
      { type: 'event_msg', payload: { type: 'user_message', message: `user-${index}` } },
      { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: `final-${index}` } },
    ];
    const entries = [
      ...completed(1),
      ...completed(2),
      { type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'x'.repeat(6 * 1024 * 1024) } },
      ...completed(3),
    ];
    try {
      writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n'));
      await expect(loadPromptContextFromFile(file, 'codex', 3)).resolves.toEqual([
        { user: 'user-1', assistant: 'final-1' },
        { user: 'user-2', assistant: 'final-2' },
        { user: 'user-3', assistant: 'final-3' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it.each(['codex','claude'])('reads %s public history off thread, never reusing appended or replaced files',async kind=>{
  const root=mkdtempSync(join(tmpdir(),'history-worker-'));
  const path=join(root,'conversation.jsonl');
  const user=(text:string)=>JSON.stringify(kind==='codex'
    ?{type:'event_msg',payload:{type:'user_message',message:text}}
    :{type:'user',message:{role:'user',content:text}})+'\n';
  const {getAgent}=await import('../src/services/agents/index.js');
  const scan=vi.spyOn(getAgent(kind).history.file!,'relevant');
  const stop=startHistoryReads();
  const read=async()=>(await loadAgentMessagesFromFile(path,kind)).map(item=>item.text);
  try{
    writeFileSync(path,user('first'));
    expect(await Promise.all([read(),read()])).toEqual([['first'],['first']]);
    appendFileSync(path,user('second'));
    expect(await read()).toEqual(['first','second']);
    writeFileSync(path+'.new',user('third')+user('fourth'));
    renameSync(path+'.new',path);
    expect(await read()).toEqual(['third','fourth']);
    expect(scan).not.toHaveBeenCalled();
  }finally{
    scan.mockRestore();
    await stop();
    rmSync(root,{recursive:true,force:true});
  }
},15000);

it.each(['claude','codex'])('skips decoding large unrelated records before the %s adapter',async kind=>{
  const dir=mkdtempSync(join(tmpdir(),'history-candidates-'));
  const file=join(dir,'history.jsonl');
  const {getAgent}=await import('../src/services/agents/index.js');
  const filter=vi.spyOn(getAgent(kind).history.file!,'relevant');
  const records=kind==='codex' ? [
    {type:'event_msg',payload:{type:'user_message',message:'查询🙂'}},
    {type:'event_msg',payload:{type:'task_complete',last_agent_message:'结果'}},
  ] : [
    {type:'user',message:{role:'user',content:'查询🙂'}},
    {type:'assistant',message:{role:'assistant',stop_reason:'end_turn',content:'结果'}},
  ];
  try{
    writeFileSync(file,[JSON.stringify(records[0],null,0),
      JSON.stringify({type:'response_item',payload:{type:'tool_output',output:'无关'.repeat(300000)}}),
      JSON.stringify(records[1]).replaceAll('"type":','"type" \t: '),
    ].join('\r\n'));
    const result=await loadPromptContextFromFile(file,kind,1);
    expect(result).toEqual([{user:'查询🙂',assistant:'结果'}]);
    expect(filter.mock.calls.some(([line])=>line.length>100000)).toBe(false);
  }finally{
    filter.mockRestore();
    rmSync(dir,{recursive:true,force:true});
  }
});

it('wipes shared memory and keeps concurrent files and decoding policies independent',async()=>{
  const root=mkdtempSync(join(tmpdir(),'history-requests-'));
  const {decodeHistoryTail}=await import('../src/services/prompt-context.js');
  const scratch=Buffer.alloc(4096);
  const stop=startHistoryReads();
  try{
    const files=Array.from({length:16},(_,i)=>{
      const file=join(root,String(i)+'.jsonl');
      writeFileSync(file,[{type:'user_message',message:'user'+i},{type:'task_complete',last_agent_message:'answer'+i}]
        .map(payload=>JSON.stringify({type:'event_msg',payload})).join('\n'));
      return file;
    });
    await decodeHistoryTail({kind:'codex',filePath:files[0]},scratch);
    expect(scratch.every(v=>!v)).toBe(true);
    const {getAgent}=await import('../src/services/agents/index.js');
    const filter=vi.spyOn(getAgent('codex').history.file!,'relevant').mockImplementationOnce(()=>{throw Error('test');});
    try {
      await expect(decodeHistoryTail({kind:'codex',filePath:files[1]},scratch)).rejects.toThrow('test');
      expect(scratch.every(v=>!v)).toBe(true);
    }finally{filter.mockRestore();}
    await Promise.all(files.map(async (path,i)=>{
      const [messages,turns]=await Promise.all([
        loadAgentMessagesFromFile(path,'codex'),loadPromptContextFromFile(path,'codex',1),
      ]);
      expect(messages.map(m=>m.text)).toEqual(['user'+i,'answer'+i]);
      expect(turns).toEqual([{user:'user'+i,assistant:'answer'+i}]);
    }));
  }finally{await stop();rmSync(root,{recursive:true,force:true});}
},15000);

it.each(['claude','codex'])('decodes %s companion summaries from the same inputs without reprocessing an expanded tail',async kind=>{
 const dir=mkdtempSync(join(tmpdir(),'history-expand-')),filePath=join(dir,'log');
 const {getAgent}=await import('../src/services/agents/index.js');
 const {decodeHistoryTail}=await import('../src/services/prompt-context.js');
 const turn=(text:string)=>kind==='codex'?[
  {type:'event_msg',payload:{type:'user_message',message:text}},
  {type:'event_msg',payload:{type:'task_complete',last_agent_message:'result'}},
 ]:[
  {type:'user',message:{role:'user',content:text}},
  {type:'assistant',message:{role:'assistant',stop_reason:'end_turn',content:'result'}},
 ];
 const filter=vi.spyOn(getAgent(kind).history.file!,'relevant');
 try{
  writeFileSync(filePath,[...turn('earlier'),{type:'ignored',text:'x'.repeat(5*1024*1024)},...turn('recent')].map(v=>JSON.stringify(v)).join('\n'));
  const companion=vi.fn();
  expect(await decodeHistoryTail({kind,filePath,rounds:2},undefined,companion)).toMatchObject({turns:[{user:'earlier'},{user:'recent'}]});
  expect(filter.mock.calls.filter(([line])=>line.includes('recent'))).toHaveLength(1);
  expect(companion).toHaveBeenCalledWith({messages:[expect.objectContaining({text:'recent'}),expect.objectContaining({text:'result'})]});
 }finally{filter.mockRestore();rmSync(dir,{recursive:true,force:true});}
});

it.each(['claude','codex'])('reads a small complete %s message tail and expands a sparse one',async kind=>{
 const dir=mkdtempSync(join(tmpdir(),'history-small-')),filePath=join(dir,'log');
 const {getAgent}=await import('../src/services/agents/index.js');
 const {decodeHistoryTail}=await import('../src/services/prompt-context.js');
 const user=(text:string)=>JSON.stringify(kind==='codex'
   ? {type:'event_msg',payload:{type:'user_message',message:text}}
   : {type:'user',message:{role:'user',content:text}});
 const filter=vi.spyOn(getAgent(kind).history.file!,'relevant');
 const gap=JSON.stringify({type:'ignored',text:'x'.repeat(512*1024)});
 try{
  const write=(count:number)=>writeFileSync(filePath,[user('older'),gap,...Array.from({length:count},(_,i)=>user('recent'+i))].join('\n'));
  write(33);
  const result=await decodeHistoryTail({kind,filePath});
  if(!('messages' in result))throw Error();
  expect(result.messages.map(row=>row.text)).toEqual(Array.from({length:30},(_,i)=>'recent'+(i+3)));
  expect(filter.mock.calls.some(([line])=>line.includes('older'))).toBe(false);
  write(1);
  expect(await decodeHistoryTail({kind,filePath})).toMatchObject({messages:[{text:'older'},{text:'recent0'}]});
 }finally{filter.mockRestore();rmSync(dir,{recursive:true,force:true});}
});
