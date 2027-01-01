import {readActivityCommand} from '../src/services/conversation-activity.js';
import {afterEach,describe,expect,it,vi} from 'vitest';
import {AGENT_FEEDBACK_PROMPT} from '../src/services/agent-feedback.js';

const sdk=vi.hoisted(()=>({persistent:false,messages:[] as any[],queries:[] as any[],interrupts:0,launchError:undefined as Error|undefined}));
vi.mock('@anthropic-ai/claude-agent-sdk',()=>({
  listSubagents:vi.fn(async()=>['agent-a']),
  getSubagentMessages:vi.fn(async()=>[
    {type:'user',message:{content:'hidden'}},
    {type:'assistant',message:{content:[{type:'thinking',thinking:'private'},{type:'text',text:'answer'}]}},
  ]),
  query:(request:any)=>{
    if(sdk.launchError)throw sdk.launchError;
    const handle={
      ...request,
      interrupt:async()=>{sdk.interrupts++;},
      close:()=>{handle.closed=true;},
    };
    sdk.queries.push(handle);
    return {
    async *[Symbol.asyncIterator](){
      if (sdk.persistent) {
        for await (const input of request.prompt) {
          yield input;
          yield { type:'result', subtype:'success', session_id:input.session_id, is_error:false };
        }
        return;
      }
      for(const message of sdk.messages){await Promise.resolve();yield message;}
    },
    setModel:async(model:string)=>{if(handle.rejectModel)throw Error('model rejected');handle.setModel=model;},
    interrupt:handle.interrupt,
    close:handle.close,
  };},
}));

import {claudeRuntime,ensureClaudeRuntime,notifyClaudeKnowledge,releaseClaudeRuntime} from '../src/services/agents/claude/sdk-runtime.js';
import {conversationMessageId} from '../src/services/conversation-reader.js';
import {parseClaudeMessage} from '../src/services/agents/claude/history.js';

const session='019ff001-1212-7212-8212-121212121212';
const assistant='019ff001-1212-7212-8212-121212121213';
let uuid=0;
const stream=(event:any)=>({type:'stream_event',uuid:`019ff001-1212-7212-8212-${String(++uuid).padStart(12,'0')}`,session_id:session,parent_tool_use_id:null,event});

afterEach(()=>{releaseClaudeRuntime(session);sdk.queries=[];sdk.messages=[];sdk.persistent=false;sdk.interrupts=0;sdk.launchError=undefined;uuid=0;vi.unstubAllEnvs();});

describe('Claude Agent SDK runtime',()=>{
  const success={type:'result',subtype:'success',uuid:'result',is_error:false,session_id:session};
  const done=()=>new Promise(resolve=>setImmediate(resolve));
  it('adds imported history to the first user request only and restores the original text from its echo',async()=>{
    sdk.messages=[success];
    const runtime=ensureClaudeRuntime(session,'/fixture',undefined,undefined,false,null,undefined,undefined,undefined,undefined,'Earlier task');
    expect(sdk.queries).toHaveLength(0);
    await runtime.submit('Continue');await done();
    const first=(await sdk.queries[0].prompt[Symbol.asyncIterator]().next()).value;
    expect(first.message.content).toEqual([{type:'text',text:expect.stringContaining('Earlier task')},{type:'text',text:'Continue'}]);
    expect(parseClaudeMessage(Buffer.from(JSON.stringify({...first,uuid:assistant})))?.message.text).toBe('Continue');
    await runtime.submit('Next');await done();
    expect((await sdk.queries[1].prompt[Symbol.asyncIterator]().next()).value.message.content).toBe('Next');
  });
  it('settles an unconfirmed follow-up after the previous result without resubmitting', async()=>{
    vi.useFakeTimers({toFake:['setTimeout','clearTimeout']});
    try {
      let finish!:(value:unknown)=>void;
      sdk.messages=[new Promise(resolve=>{finish=resolve;}),new Promise(()=>{})];
      const runtime=ensureClaudeRuntime(session,'/fixture');
      await runtime.submit('initial');await done();
      await runtime.submit('follow-up');finish(success);await done();
      await vi.advanceTimersByTimeAsync(60_001);
      expect(runtime.runtime().state).toBe('idle');
      expect(runtime.snapshot().messages.at(-1)?.error?.code).toBe('submission_unknown');
      expect(sdk.queries).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
  it('restores the Skill catalog on a legacy thread and after native compaction', async()=>{
    const old='<octoally_tab_identity>\nOriginal\n</octoally_tab_identity>';
    const catalog='<octoally_platform_skills>\n## Available platform skills\n- agent-docs\n</octoally_platform_skills>';
    const runtime=ensureClaudeRuntime(session,'/fixture',undefined,undefined,true,null,undefined,[],catalog+'\n\n'+old,old);
    sdk.messages=[success];await runtime.submit('continue');await done();
    sdk.messages=[{type:'system',subtype:'compact_boundary',uuid:'boundary',compact_metadata:{trigger:'manual'}},success];
    await runtime.compact();await done();
    sdk.messages=[success];await runtime.submit('after');await done();
    for (const [index,query] of sdk.queries.entries()) {
      expect(query.options.systemPrompt.append).toBe(old);
      const input=(await query.prompt[Symbol.asyncIterator]().next()).value;
      if (index===1) expect(input.message.content).toBe('/compact');
      else expect(input.message.content[1].text).toContain(catalog);
    }
  });
  it('notifies the sidebar on start, final answer and stop without file changes or cross-session events', async () => {
    const {claudeAdapter}=await import('../src/services/agents/claude/adapter.js');
    const context={session:{id:'tab',cli_type:'claude'},nativeId:session,projectPath:'/fixture'};
    const states:string[]=[];
    const stop=claudeAdapter.runtime.subscribe(context,()=>states.push(claudeRuntime(session)!.runtime().state));
    const other=vi.fn();
    const stopOther=claudeAdapter.runtime.subscribe({...context,nativeId:assistant},other);
    try {
      const runtime=ensureClaudeRuntime(session,'/fixture');
      sdk.messages=[stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'working'}}),success];
      await runtime.submit('finish');await done();
      expect(states).toEqual(['running','idle']);
      await runtime.submit('stop');await runtime.interrupt();await done();
      expect(states).toEqual(['running','idle','running','idle']);
      stop();await runtime.submit('unwatched');await done();
      expect(states).toHaveLength(4);
      expect(other).not.toHaveBeenCalled();
    } finally { stop();stopOther(); }
  });
  it('scopes child excerpts to the SDK parent directory and verified child',async()=>{
    const {claudeAdapter}=await import('../src/services/agents/claude/adapter.js');
    const port=claudeAdapter.nativeChildren!;
    const context={session:{id:'parent',cli_type:'claude'},nativeId:session,projectPath:'/fixture'};
    const sdkModule=await import('@anthropic-ai/claude-agent-sdk');
    expect(await port.list(context)).toMatchObject([{id:'agent-a',status:'unknown'}]);
    expect(sdkModule.listSubagents).toHaveBeenCalledWith(session,{dir:'/fixture'});
    expect(await port.recentReplies(context,'unrelated')).toBeNull();
    expect(sdkModule.getSubagentMessages).not.toHaveBeenCalled();
    expect(await port.recentReplies(context,'agent-a')).toEqual(['answer']);
    vi.mocked(sdkModule.getSubagentMessages).mockResolvedValueOnce(Array(4097).fill({type:'assistant',message:{content:'old'}}));
    await expect(port.recentReplies(context,'agent-a')).rejects.toThrow('超出预览上限');
  });
  it('keeps an SDK question across reconnect, validates answers and resolves it once',async()=>{
    let complete!:(event:unknown)=>void;sdk.messages=[new Promise(r=>{complete=r;})];
    const runtime=ensureClaudeRuntime(session,'/tmp');await runtime.submit('ask');await done();
    const registration=sdk.queries[0].options.hooks.PreToolUse[0];
    expect(registration.matcher).toBe('AskUserQuestion');
    const ask=(name:string, input:unknown, {toolUseID,signal}:{toolUseID:string;signal:AbortSignal})=>
      registration.hooks[0]({hook_event_name:'PreToolUse',tool_name:name,tool_input:input,tool_use_id:toolUseID},toolUseID,{signal});
    const input={questions:[{question:'Which?',header:'Pick',options:[{label:'A',description:'first'}]}]};
    const controller=new AbortController();
    const result=ask('AskUserQuestion',input,{toolUseID:'q',signal:controller.signal});
    expect(runtime.runtime().state).toBe('waiting_for_input');
    const connection=runtime.observe(()=>{});const card=runtime.snapshot().interactions[0];
    expect(()=>connection.respond(card.id,{answers:{}})).toThrow();
    const answer={answers:{[card.questions![0].id]:{answers:['A']}}};
    connection.respond(card.id,answer);
    await expect(result).resolves.toMatchObject({hookSpecificOutput:{permissionDecision:'allow',updatedInput:{answers:{'Which?':'A'}}}});
    expect(()=>connection.respond(card.id,answer)).toThrow();
    const interrupted=ask('AskUserQuestion',input,{toolUseID:'q2',signal:controller.signal});
    controller.abort();await expect(interrupted).resolves.toMatchObject({hookSpecificOutput:{permissionDecision:'deny'}});
    expect(runtime.snapshot().interactions).toEqual([]);connection();complete(success);await done();
  });
  it('reports a result-only API error and never promotes preceding progress',async()=>{
    sdk.messages=[stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Working'}}),
      {...success,is_error:true,api_error_status:429,result:'Quota exceeded'}];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('test');await done();
    expect(runtime.snapshot().messages.filter(m=>m.phase==='error')).toMatchObject([{text:'Quota exceeded',error:{code:'rate_limit',will_retry:false}}]);
    expect(runtime.snapshot().messages.some(m=>m.phase==='final')).toBe(false);
  });
  it('drains queued input on manual compact completion',async()=>{
    let complete!:(event:unknown)=>void;
    sdk.messages=[new Promise(resolve=>{complete=resolve;}),success];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.compact();await done();
    expect(await runtime.submit('next','queue',[],undefined,true)).toBe('queued');
    complete({type:'system',subtype:'compact_boundary',uuid:'compact',compact_metadata:{trigger:'manual'}});
    await done();
    expect(sdk.queries).toHaveLength(2);
    expect(runtime.hasQueuedFollowUp()).toBe(false);
  });
  it('settles failed compaction without a boundary',async()=>{
    sdk.messages=[{...success,subtype:'error_during_execution',is_error:true,errors:['service unavailable']}];
    const runtime=ensureClaudeRuntime(session,'/tmp');await runtime.compact();await done();
    expect(runtime.snapshot().compaction?.status).toBe('failed');
  });
  it('keeps a late follow-up echo and answer after the first user result',async()=>{
    let firstEcho!:(value:unknown)=>void,finish!:(value:unknown)=>void,lateEcho!:(value:unknown)=>void;
    sdk.messages=[new Promise(r=>{firstEcho=r;}),new Promise(r=>{finish=r;}),new Promise(r=>{lateEcho=r;}),
      {type:'assistant',parent_tool_use_id:null,message:{id:'answer',stop_reason:'end_turn',content:[{type:'text',text:'continued'}]}}];
    const runtime=ensureClaudeRuntime(session,'/tmp');await runtime.submit('first');await done();
    const inputs=sdk.queries[0].prompt[Symbol.asyncIterator]();const first=(await inputs.next()).value;
    firstEcho(first);await done();expect(await runtime.submit('follow-up')).toBe(true);
    const second=(await inputs.next()).value;finish({...success,user_message_uuid:first.uuid});await done();
    const busy=runtime.snapshot().busy;lateEcho(second);await done();
    expect(busy).toBe(true);
    expect(runtime.snapshot().messages.at(-1)).toMatchObject({phase:'final',text:'continued',turn_id:second.uuid});
  });
  it('keeps the current model when an active SDK switch rejects',async()=>{
    let complete!:(event:unknown)=>void;sdk.messages=[new Promise(r=>{complete=r;})];
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,{model:'opus',effort:''});
    await runtime.submit('test');await done();sdk.queries[0].rejectModel=true;
    try{
      await expect(runtime.setModel({model:'sonnet',effort:''})).rejects.toThrow('model rejected');
      expect(runtime.selectedModel()).toBe('opus');
    }finally{complete(success);await done();}
  });
  it('binds platform MCP to the managed SDK session without adding credentials to its prompt',async()=>{
    const runtime=ensureClaudeRuntime(session,'/tmp','Discover agent-docs on demand',undefined,false,null,{
      AGENT_MANAGER_COLLABORATION_URL:'http://127.0.0.1:1/api/agent-docs',
      AGENT_MANAGER_COLLABORATION_SESSION:'private-fixture',
      AGENT_MANAGER_MCP_URL:'http://127.0.0.1:1/api/agent-docs/mcp',
    });
    await runtime.submit('normal task');
    await vi.waitFor(()=>expect(sdk.queries).toHaveLength(1));
    expect(sdk.queries[0].options.env.AGENT_MANAGER_COLLABORATION_SESSION).toBe('private-fixture');
    expect(sdk.queries[0].options.mcpServers).toEqual({ agent_manager: {
      type:'http', url:'http://127.0.0.1:1/api/agent-docs/mcp', headers:{Authorization:'Bearer private-fixture'}, alwaysLoad:true,
    } });
    expect(JSON.stringify(sdk.queries[0].options.systemPrompt)).not.toContain('private-fixture');
    expect(sdk.queries[0].options.systemPrompt.append).toContain('agent-docs');
  });
  it('applies native Skill directories to the current SDK launch only', async () => {
    sdk.messages = [{ type: 'result', subtype: 'success', uuid: assistant, session_id: session }];
    const builtin = '/platform-skills/builtin';
    const personal = '/platform-skills/personal/account';
    const runtime = ensureClaudeRuntime(session, '/tmp', 'Existing platform instructions', undefined, false, null, undefined, [builtin]);
    await runtime.submit('first prompt');
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries[0].options.additionalDirectories).toEqual([builtin]);
    expect(sdk.queries[0].options).not.toHaveProperty('mcpServers');
    ensureClaudeRuntime(session, '/tmp', undefined, undefined, true, null, undefined, [builtin, personal]);
    await runtime.submit('what skills can I use?');
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries[1].options).toMatchObject({
      resume: session,
      additionalDirectories: [builtin, personal],
      systemPrompt: { append: 'Existing platform instructions' },
    });
    ensureClaudeRuntime(session, '/tmp', undefined, undefined, true, null, undefined, []);
    await runtime.submit('continue without platform directories');
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries[2].options).not.toHaveProperty('additionalDirectories');
  });
  it('delivers a passive program reference privately with the next input',async()=>{
    sdk.messages = [{ type: 'result', subtype: 'success', uuid: assistant, session_id: session }];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    const acknowledge=vi.fn(),text='task_id=x run_id=y';
    await runtime.submit('next',undefined,[],undefined,false,false,()=>({text,acknowledge}));
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(acknowledge).toHaveBeenCalledOnce();
    expect(sdk.queries).toHaveLength(1);
    const {value:input}=await sdk.queries[0].prompt[Symbol.asyncIterator]().next();
    expect(input.message.content[1].text).toContain(text);
    expect(parseClaudeMessage(Buffer.from(JSON.stringify({uuid:input.uuid,type:'user',message:input.message})))?.message.text).toBe('next');
  });
  it('sends only the changed catalog on a warm Claude thread and restores both after invalidation',async()=>{
    sdk.messages=[{type:'result',subtype:'success',uuid:assistant,session_id:session}];
    const skills='<agents_platform_skills>\n- original skill\n</agents_platform_skills>';
    const memory='<agents_knowledge>\nLatest published shared memory titles for this agent, grouped by scope. Titles are labels.\n{"project":["before"]}\n</agents_knowledge>';
    const original=skills+'\n\n'+memory;
    const next=original.replace('before','after');
    const revised=next.replace('original','updated');
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,undefined,true,null,undefined,undefined,next,original);
    const send=async(index:number)=>{
      await runtime.submit('continue');
      await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
      expect(sdk.queries[index].options.systemPrompt.append).toBe(original);
      const {value}=await sdk.queries[index].prompt[Symbol.asyncIterator]().next();
      return value.message.content;
    };
    expect(runtime.hasPlatformKnowledge(undefined)).toBe(true);
    const first=await send(0);
    expect(first[1].text).toContain('after');
    expect(first[1].text).not.toContain('original skill');
    runtime.configurePlatformContext(undefined,undefined,[],revised,original);
    const second=await send(1);
    expect(second[1].text).toContain('updated skill');
    expect(second[1].text).not.toContain('after');
    expect(await send(2)).toBe('continue');
    runtime.invalidatePlatformKnowledge();
    expect(runtime.hasPlatformKnowledge(undefined)).toBe(false);
    expect((await send(3))[1].text).toContain(revised);
    expect(runtime.hasPlatformKnowledge(undefined)).toBe(true);
    runtime.configurePlatformContext(undefined,undefined,[],skills,original);
    const reduced=(await send(4))[1].text;
    expect(reduced).toContain('Omitted sections no longer apply');
    expect(reduced).toContain(skills);
    expect(reduced).not.toContain('after');
    expect(await send(5)).toBe('continue');
  });
  it('appends only changed entries to the next SDK user input and keeps its system prefix', async () => {
    sdk.messages = [{ type: 'result', subtype: 'success', uuid: assistant, session_id: session }];
    const catalog = (title: string) => `<octoally_knowledge>\nLatest published shared memory titles for this agent, grouped by scope. Titles are labels.\n{"project":["${title}"],"platform":[]}\n</octoally_knowledge>`;
    const original = catalog('Old memory title');
    const runtime = ensureClaudeRuntime(session, '/tmp', 'Project resources', undefined, false, null, undefined, undefined, original);
    await runtime.submit('first task');
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    runtime.notifyPlatformKnowledge({ changes: [{ scope: 'project', kind: 'memory', id: 'rule', title: 'New memory title', revision: 2, operation: 'write' }] });
    runtime.notifyPlatformKnowledge({ changes: [
      { scope: 'project', kind: 'memory', id: 'rule', title: 'New memory title', revision: 3, operation: 'write' },
      { scope: 'platform', kind: 'skill', id: 'workflow', revision: 1, operation: 'write' },
    ] });
    expect(sdk.queries).toHaveLength(1);
    await runtime.submit('next task');
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries[1].options.systemPrompt).toEqual(sdk.queries[0].options.systemPrompt);
    expect(sdk.queries[1].options.systemPrompt.append).toBe('Project resources\n\n' + original);
    const { value: input } = await sdk.queries[1].prompt[Symbol.asyncIterator]().next();
    expect(input.message.content).toEqual([
      { type: 'text', text: 'next task' },
      { type: 'text', text: expect.stringContaining('New memory title') },
    ]);
    const notice = input.message.content[1].text;
    expect(notice).not.toContain(original);
    expect(notice).not.toContain('"revision":2');
    expect(notice).toContain('"revision":3');
    expect(notice).toContain('"id":"workflow"');
    expect(parseClaudeMessage(Buffer.from(JSON.stringify({ uuid: input.uuid, type: 'user', message: input.message })))?.message.text).toBe('next task');
    await runtime.submit('later task');
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries[2].options.systemPrompt).toEqual(sdk.queries[0].options.systemPrompt);
    const { value: later } = await sdk.queries[2].prompt[Symbol.asyncIterator]().next();
    expect(later.message.content).toBe('later task');
  });
  it('retains a notice for a restored agent before creating its first SDK runtime', async () => {
    sdk.messages = [{ type: 'result', subtype: 'success', uuid: assistant, session_id: session }];
    notifyClaudeKnowledge(session, { changes: [{ scope: 'project', kind: 'memory', id: 'changed-offline', operation: 'write', revision: 4 }] });
    expect(claudeRuntime(session)).toBeUndefined();
    expect(sdk.queries).toHaveLength(0);
    const runtime = ensureClaudeRuntime(session, '/tmp', undefined, undefined, true);
    await runtime.submit('continue');
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    const { value } = await sdk.queries[0].prompt[Symbol.asyncIterator]().next();
    expect(value.message.content).toEqual([{ type: 'text', text: 'continue' },
      { type: 'text', text: expect.stringContaining('"id":"changed-offline","operation":"write","revision":4') }]);
  });
  it.each(['feedback', 'record'])('adds %s guidance to the next turn of an older thread and preserves its system prefix', async kind => {
    sdk.messages = [{ type: 'result', subtype: 'success', uuid: assistant, session_id: session }];
    const original = '<octoally_tab_identity>\nPlatform agent identity: {}\n</octoally_tab_identity>';
    const body = kind === 'record' ? '## 重要记录\n- **记忆** 主动记录长期偏好。\n' + AGENT_FEEDBACK_PROMPT : AGENT_FEEDBACK_PROMPT;
    const guidance = `<octoally_${kind}_guidance>\n${body}\n</octoally_${kind}_guidance>`;
    const current = original.replace('</octoally_tab_identity>', guidance + '\n</octoally_tab_identity>');
    const runtime = ensureClaudeRuntime(session, '/tmp', undefined, undefined, true, null, undefined, undefined, current, original);
    await runtime.submit('continue work');
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries[0].options.systemPrompt.append).toBe(original);
    const { value: input } = await sdk.queries[0].prompt[Symbol.asyncIterator]().next();
    expect(input.message.content).toEqual([
      { type: 'text', text: 'continue work' },
      { type: 'text', text: expect.stringContaining(guidance) },
    ]);
    await runtime.submit('next task');
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    const { value: next } = await sdk.queries[1].prompt[Symbol.asyncIterator]().next();
    expect(next.message.content).toBe('next task');
  });
  it('replaces project work instructions and stale superAgent preferences on resume', async () => {
    sdk.messages = [{ type: 'result', subtype: 'success', uuid: assistant, session_id: session }];
    const prefix = '<octoally_tab_identity>\nPlatform agent identity: {}\n';
    const role = (name:string) => '</octoally_tab_identity>\n\n<octoally_channel_role>\n'+name+'\n</octoally_channel_role>';
    const oldPrompt = prefix + '明确任务直接做\n' + role('old');
    const current = prefix + role('new');
    const runtime = ensureClaudeRuntime(session, '/tmp', undefined, undefined, true, null, undefined, undefined, current, oldPrompt);
    await runtime.submit('continue work');
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries[0].options.systemPrompt.append).toBe(current);
  });
  it('replaces obsolete feedback rules in the actual system prompt of a resumed session', async () => {
    sdk.messages = [{ type: 'result', subtype: 'success', uuid: assistant, session_id: session }];
    const prefix = '<octoally_tab_identity>\nPlatform agent identity: {}\n<octoally_record_guidance>\n';
    const suffix = '\n</octoally_record_guidance>\n</octoally_tab_identity>';
    const oldPrompt = prefix + '已补回归和仅补交的情况都可提交。' + suffix;
    const currentPrompt = prefix + AGENT_FEEDBACK_PROMPT + suffix;
    const runtime = ensureClaudeRuntime(session, '/tmp', undefined, undefined, true, null, undefined, undefined, oldPrompt, oldPrompt);
    const currentGuidance = '<octoally_record_guidance>\n' + AGENT_FEEDBACK_PROMPT + '\n</octoally_record_guidance>';
    expect(runtime.hasPlatformKnowledge(currentGuidance)).toBe(false);
    runtime.configurePlatformContext(undefined, undefined, [], currentPrompt, oldPrompt);
    expect(runtime.hasPlatformKnowledge(currentGuidance)).toBe(true);
    await runtime.submit('continue work');
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries[0].options.systemPrompt.append).toBe(currentPrompt);
  });
  it('classifies insufficient balance and unavailable models as terminal errors',async()=>{
    sdk.messages=[
      {type:'result',subtype:'error_during_execution',uuid:assistant,session_id:session,errors:['API Error: 402 {"error":{"message":"insufficient balance","type":"insufficient_balance"}}']},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('balance check');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(runtime.snapshot().messages.find(message=>message.phase==='error')).toMatchObject({
      error:{code:'insufficient_balance',will_retry:false},
    });
    sdk.messages=[
      {type:'result',subtype:'error_during_execution',uuid:assistant,session_id:session,errors:["There's an issue with the selected model (grok-4.5). It may not exist or you may not have access to it."]},
    ];
    await runtime.submit('model check');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(runtime.snapshot().messages.filter(message=>message.phase==='error').at(-1)).toMatchObject({
      error:{code:'model_unavailable',will_retry:false},
    });
  });
  it('keeps an upstream 503 as an error card instead of final prose',async()=>{
    sdk.messages=[
      {type:'result',subtype:'error_during_execution',uuid:assistant,session_id:session,errors:['API Error: 503 {"error":{"message":"No available accounts: no available accounts","type":"api_error"},"type":"error"}']},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('介绍你自己');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    const error=runtime.snapshot().messages.find(message=>message.role==='assistant');
    expect(error).toMatchObject({
      phase:'error',
      text:expect.stringContaining('No available accounts'),
      error:{code:'provider_unavailable',will_retry:false},
    });
  });
  it('keeps the same 429 error identity in the SDK stream and on history reload',async()=>{
    const text='API Error: Request rejected (429) · Daily usage quota exhausted for this platform.';
    const message={id:'synthetic-rate-limit',model:'<synthetic>',role:'assistant',stop_reason:'stop_sequence',content:[{type:'text',text}]};
    sdk.messages=[
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,error:'rate_limit',message},
      {type:'result',subtype:'error_during_execution',uuid:'result',errors:[text]},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Send a message');
    await vi.waitFor(()=>expect(runtime.snapshot().busy).toBe(false));
    const persisted=parseClaudeMessage(Buffer.from(JSON.stringify({
      type:'assistant',uuid:assistant,isApiErrorMessage:true,error:'rate_limit',message,
    })));
    expect(runtime.snapshot().messages.filter(item=>item.role==='assistant')).toEqual([
      expect.objectContaining({id:persisted?.failure?.id,text,phase:'error',error:{code:'rate_limit',will_retry:false}}),
    ]);
  });
  it.each(['success','error_during_execution'])('reports native API retries while waiting and settles on %s',async(subtype)=>{
    let finish!:(value:unknown)=>void;
    sdk.messages=[
      {type:'system',subtype:'api_retry',uuid:'retry-dns',session_id:session,attempt:1,max_retries:3,error_status:null,error:'unknown'},
      {type:'system',subtype:'api_retry',uuid:'retry-again',session_id:session,attempt:2,max_retries:3,error_status:null,error:'unknown'},
      new Promise(resolve=>{finish=resolve;}),
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Send once');
    await vi.waitFor(()=>expect(runtime.snapshot().messages.filter(item=>item.phase==='error')).toEqual([
      expect.objectContaining({turn_id:runtime.snapshot().turn_id,text:expect.stringContaining('2/3'),error:{code:'provider_connection_failed',will_retry:true}}),
    ]));
    expect(runtime.snapshot().busy).toBe(true);
    finish(subtype==='success'
      ? {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'answer',stop_reason:'end_turn',content:[{type:'text',text:'Recovered'}]}}
      : {type:'result',subtype,uuid:assistant,session_id:session,errors:["Can't reach the API server (ENOTFOUND)"]});
    await vi.waitFor(()=>expect(runtime.snapshot().busy).toBe(false));
    expect(runtime.snapshot().messages.at(-1)).toMatchObject(subtype==='success'
      ? {phase:'final',text:'Recovered'}
      : {phase:'error',text:expect.stringContaining('ENOTFOUND'),error:{code:'provider_connection_failed',will_retry:false}});
    expect(sdk.queries).toHaveLength(1);
  });
  it('surfaces a synchronous SDK launch failure and releases the runtime',async()=>{
    sdk.launchError=Error('SDK launch failed');
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('First request');
    await vi.waitFor(()=>expect(runtime.snapshot().busy).toBe(false));
    expect(runtime.snapshot().messages.at(-1)).toMatchObject({phase:'error',text:'SDK launch failed'});
    sdk.launchError=undefined;
    sdk.messages=[{type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'answer',stop_reason:'end_turn',content:[{type:'text',text:'Recovered'}]}}];
    await runtime.submit('Next request');
    await vi.waitFor(()=>expect(runtime.snapshot().messages.at(-1)).toMatchObject({phase:'final',text:'Recovered'}));
    expect(sdk.queries[0].options.sessionId).toBe(session);
  });
  it('continues an already submitted follow-up after a tool interruption diagnostic',async()=>{
    let deliverInitial!:(value:unknown)=>void;
    let deliverDiagnostic!:(value:unknown)=>void;
    let deliverFollowup!:(value:unknown)=>void;
    sdk.messages=[
      new Promise(resolve=>{deliverInitial=resolve;}),
      new Promise(resolve=>{deliverDiagnostic=resolve;}),
      new Promise(resolve=>{deliverFollowup=resolve;}),
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'followup-answer',stop_reason:'end_turn',content:[{type:'text',text:'Follow-up complete'}]}},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Use a tool','initial');
    await vi.waitFor(()=>expect(sdk.queries).toHaveLength(1));
    const input=sdk.queries[0].prompt[Symbol.asyncIterator]();
    deliverInitial((await input.next()).value);
    await runtime.submit('Continue','followup');
    const followup=(await input.next()).value;
    deliverDiagnostic({type:'result',subtype:'error_during_execution',uuid:'diagnostic',errors:[
      '[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use',
    ]});
    deliverFollowup(followup);
    await vi.waitFor(()=>expect(runtime.snapshot().busy).toBe(false));
    expect(runtime.snapshot().messages.filter(item=>item.role==='assistant')).toEqual([
      expect.objectContaining({phase:'final',text:'Follow-up complete'}),
    ]);
    expect(sdk.queries).toHaveLength(1);
  });
  it('retains the deployment command path and proxies alongside the bound Provider credentials and model',async()=>{
    vi.stubEnv('PATH','/opt/tools/bin:/usr/bin:/bin');
    vi.stubEnv('USER','fixture-user');
    vi.stubEnv('HOME','/tmp/fixture-home');
    vi.stubEnv('HTTPS_PROXY','http://127.0.0.1:4567');
    vi.stubEnv('http_proxy','http://127.0.0.1:4568');
    vi.stubEnv('NO_PROXY','localhost');
    vi.stubEnv('ANTHROPIC_BASE_URL','https://other.example');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN','other-token');
    vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS','X-Other-Token: other-token');
    sdk.messages=[{type:'result',subtype:'success',uuid:assistant,session_id:session}];
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,{model:'claude-a',effort:''},false,{
      id:'gateway',name:'Gateway',baseUrl:'https://gateway.example',authToken:'private-token',
      models:['claude-a','claude-b'],defaultModel:'claude-a',haikuModel:null,subagentModel:null,effort:null,autoCompactWindow:null,adaptiveThinking:true,contextWindow:200000,maxOutputTokens:64000,
    });
    await runtime.submit('provider-bound');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries).toHaveLength(1);
    expect(sdk.queries[0].options).toMatchObject({
      model:'claude-a',
      thinking:{type:'adaptive'},
      env:{
        PATH:'/opt/tools/bin:/usr/bin:/bin',
        USER:'fixture-user',
        HOME:'/tmp/fixture-home',
        ENABLE_TOOL_SEARCH:'false',
        HTTPS_PROXY:'http://127.0.0.1:4567',
        http_proxy:'http://127.0.0.1:4568',
        NO_PROXY:'localhost',
        ANTHROPIC_BASE_URL:'https://gateway.example',
        ANTHROPIC_AUTH_TOKEN:'private-token',
        ANTHROPIC_API_KEY:'',
        ANTHROPIC_MODEL:'claude-a',
        ANTHROPIC_DEFAULT_OPUS_MODEL:'claude-a',
        ANTHROPIC_DEFAULT_SONNET_MODEL:'claude-a',
        ANTHROPIC_DEFAULT_HAIKU_MODEL:'claude-a',
        CLAUDE_CODE_SUBAGENT_MODEL:'claude-a',
        CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL:'claude-a',
        ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES:'adaptive_thinking',
        ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES:'adaptive_thinking',
        ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES:'adaptive_thinking',
        CLAUDE_CODE_MAX_CONTEXT_TOKENS:'200000',
        CLAUDE_CODE_MAX_OUTPUT_TOKENS:'64000',
      },
    });
    expect(sdk.queries[0].options.env).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS');
    expect(runtime.selectedModel()).toBe('claude-a');
  });
  it('reports observer setup failure without rejecting outside the conversation',async()=>{
    const {createTestDatabase}=await import('./helpers/database.js');
    const database=createTestDatabase();
    const {getAgent,agentContext}=await import('../src/services/agents/index.js');
    const context=agentContext({claude_session_id:session,agent_environment_id:'claude-provider:missing'},
      {projectPath:database.dir});
    const emit=vi.fn();
    const stop=getAgent('claude').stream.observe(context,emit);
    try{
      await vi.waitFor(()=>expect(emit).toHaveBeenCalledWith(expect.objectContaining({type:'unavailable'})));
      expect(sdk.queries).toHaveLength(0);
    }finally{stop();database.cleanup();}
  });
  it('uses an updated Provider key on the next request in the same session',async()=>{
    vi.stubEnv('PATH','/opt/tools/bin:/usr/bin:/bin');
    const {createTestDatabase}=await import('./helpers/database.js');
    const database=createTestDatabase();
    try{
      const {agentContext,getAgent}=await import('../src/services/agents/index.js');
      const {createClaudeProvider,updateClaudeProvider}=await import('../src/services/agents/claude/providers.js');
      createClaudeProvider({id:'gateway',apiKey:'fixture-old-key',fields:{
        baseUrl:'https://gateway.example',models:['claude-a'],defaultModel:'claude-a',
      }});
      const context=agentContext({claude_session_id:session,agent_environment_id:'claude-provider:gateway'},
        {projectPath:database.dir});
      const input=getAgent('claude').input;
      sdk.messages=[{type:'result',subtype:'success',uuid:assistant,session_id:session}];
      expect(await input.submit(context,'First request')).toBe(true);
      await vi.waitFor(()=>expect(claudeRuntime(session)?.runtime().state).toBe('idle'));
      expect(sdk.queries[0].options.env.ANTHROPIC_AUTH_TOKEN).toBe('fixture-old-key');

      updateClaudeProvider('gateway',{apiKey:'fixture-new-key',fields:{}});
      expect(await input.submit(context,'Next request')).toBe(true);
      await vi.waitFor(()=>expect(sdk.queries).toHaveLength(2));
      await vi.waitFor(()=>expect(claudeRuntime(session)?.runtime().state).toBe('idle'));
      expect(sdk.queries[1].options).toMatchObject({
        resume:session,
        env:{ANTHROPIC_AUTH_TOKEN:'fixture-new-key',PATH:'/opt/tools/bin:/usr/bin:/bin',ENABLE_TOOL_SEARCH:'false'},
      });
    }finally{
      vi.useRealTimers();
      releaseClaudeRuntime(session);
      database.cleanup();
    }
  });
  it('uses adaptive thinking for claude-sonnet-5-5 provider requests',async()=>{
    sdk.messages=[{type:'result',subtype:'success',uuid:assistant,session_id:session}];
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,{model:'claude-sonnet-5-5',effort:''},false,{
      id:'anthropic',name:'Anthropic',baseUrl:'https://xindu.xyz',authToken:'private-token',
      models:['claude-sonnet-5-5'],defaultModel:'claude-sonnet-5-5',haikuModel:null,subagentModel:null,effort:null,autoCompactWindow:null,adaptiveThinking:true,
      contextWindow:1000000,maxOutputTokens:null,
    });
    await runtime.submit('介绍你自己');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries.at(-1)?.options).toMatchObject({
      model:'claude-sonnet-5-5',
      thinking:{type:'adaptive'},
    });
  });
  it('attaches the account Key and releases the Messages runtime header after a shared Claude turn',async()=>{
    sdk.messages=[{type:'result',subtype:'success',uuid:assistant,session_id:session}];
    const close=vi.fn(async()=>{});
    const published = vi.fn();
    const timing = {firstText:new Map([['title',vi.fn()],['reply',published]])};
    sdk.messages.unshift(stream({type:'message_start',message:{id:'reply'}}),
      stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'ok'}}),
      stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'!'}}));
    const bindMessages=vi.fn(()=>({token:'fixture',url:'http://127.0.0.1',headers:{'x-octo-runtime':'fixture-runtime'},close,timing,suspend:()=>false,resume:()=>false}));
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,{model:'demo',effort:''},false,{
      id:'_codex_demo',name:'Shared',baseUrl:'http://127.0.0.1',authToken:'fixture',bindMessages,
      models:['demo'],defaultModel:'demo',haikuModel:null,subagentModel:null,effort:null,autoCompactWindow:null,
      adaptiveThinking:false,contextWindow:null,maxOutputTokens:null,
    });
    await runtime.submit('hello');
    await vi.waitFor(()=>expect(close).toHaveBeenCalledTimes(1));
    expect(bindMessages).toHaveBeenCalledWith('demo');
    expect(published).toHaveBeenCalledTimes(1);
    expect(timing).toMatchObject({ runAt: expect.any(Number), queryAt: expect.any(Number) });
    expect(sdk.queries.at(-1)?.options.env).toMatchObject({
      ANTHROPIC_CUSTOM_HEADERS:'x-octo-runtime: fixture-runtime',ANTHROPIC_API_KEY:'fixture',ANTHROPIC_AUTH_TOKEN:'',
    });
  });
  it('signals tool argument generation during a live turn and clears concurrent hints independently', async () => {
    const timing: { toolGeneration?: (active: boolean) => void } = {};
    const bindMessages = () => ({token:'fixture', url:'http://127.0.0.1', headers:{'x-octo-runtime':'fixture'},
      close:async()=>{}, timing, suspend:()=>false, resume:()=>false});
    const runtime = ensureClaudeRuntime(session, '/tmp', undefined, {model:'demo', effort:''}, false, {
      id:'_codex_demo', name:'Shared', baseUrl:'http://127.0.0.1', authToken:'fixture', bindMessages,
      models:['demo'], defaultModel:'demo', haikuModel:null, subagentModel:null, effort:null, autoCompactWindow:null,
      adaptiveThinking:false, contextWindow:null, maxOutputTokens:null,
    });
    let finish!: (result: unknown) => void;
    sdk.messages = [new Promise(resolve => { finish = resolve; })];
    const frames: any[] = [];
    const stop = runtime.observe(frame => frames.push(frame));
    try {
      await runtime.submit('create a file');
      await vi.waitFor(() => expect(timing.toolGeneration).toBeTypeOf('function'));
      timing.toolGeneration!(true);
      timing.toolGeneration!(true);
      timing.toolGeneration!(false);
      expect(frames.at(-1)).toMatchObject({progress_label:'正在生成工具参数', activities:[], stage:'answering'});
      timing.toolGeneration!(false);
      expect(frames.at(-1).progress_label).toBeUndefined();
    } finally {
      finish(success);
      await runtime.waitForIdle();
      stop();
    }
    expect(timing.toolGeneration).toBeUndefined();
  });
  it('first publishes an immediate input together with its running turn', async () => {
    sdk.messages = [success];
    const runtime = ensureClaudeRuntime(session, '/tmp');
    const frames: any[] = [];
    const stop = runtime.observe(frame => frames.push(frame));
    try {
      await runtime.submit('hello', 'one');
      await runtime.waitForIdle();
      const first = frames.find(frame => frame.messages?.some((m:any) => m.client_id === 'one'));
      expect(first.turn_id).toBeTruthy();
      expect(first.messages).toHaveLength(1);
    } finally { stop(); }
  });
  it('publishes the first visible text without sending empty SDK envelopes to subscribers', async () => {
    const runtime = ensureClaudeRuntime(session, '/fixture');
    const frames: any[] = [];
    const stop = runtime.observe(frame => frames.push(frame));
    sdk.messages = [
      stream({type:'message_start', message:{id:'reply'}}),
      stream({type:'content_block_start', index:0, content_block:{type:'text', text:''}}),
      stream({type:'content_block_delta', index:0, delta:{type:'text_delta', text:'first'}}),
      success,
    ];
    try {
      await runtime.submit('hello');
      await runtime.waitForIdle();
      const updates = frames.filter(frame => frame.busy);
      expect(updates[0].messages.at(-1).text).toBe('hello');
      expect(updates[1].messages.at(-1).text).toBe('first');
    } finally { stop(); }
  });
  it.runIf(['linux', 'darwin'].includes(process.platform))('starts a native Messages client once per key and retires it on rotation', async () => {
    const { once } = await import('node:events');
    const { environmentAccessChanged } = await import('../src/services/agents/environment-access.js');
    const { createTestDatabase } = await import('./helpers/database.js');
    const db = createTestDatabase();
    let key = crypto.randomUUID();
    sdk.persistent = true;
    const provider = {
      id:'_codex_native', name:'Shared', baseUrl:'http://127.0.0.1', authToken:'', runtimeScope:'scope',
      models:['demo'], defaultModel:'demo', haikuModel:null, subagentModel:null, effort:null,
      autoCompactWindow:null, adaptiveThinking:false, contextWindow:null, maxOutputTokens:null,
      direct: () => ({baseUrl:'https://example.invalid',key,headers:{}}), bindMessages:vi.fn(),
    };
    const runtime = ensureClaudeRuntime(session, db.dir, undefined, {model:'demo',effort:''}, true, provider);
    try {
      await runtime.prewarm();
      const { options } = sdk.queries[0];
      expect(options.env.ANTHROPIC_BASE_URL).toBe('https://example.invalid');
      expect(JSON.stringify(options).includes(key)).toBe(false);
      const child = options.spawnClaudeCodeProcess({
        command:process.execPath, env:options.env, cwd:db.dir, args:['-e',`
          const fs=require('node:fs');
          const value=fs.readFileSync(3,'utf8');
          const clean=value.length===36 && !Object.values(process.env).includes(value);
          const result=require('node:child_process').spawnSync(process.execPath,['-e',
            'process.exit(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? 1 : 0)']);
          process.exit(clean && result.status===0 ? 0 : 1);
        `],
      });
      const exited = once(child,'close');
      try { expect((await exited)[0]).toBe(0); } finally { child.kill(); await exited; }
      await runtime.submit('first');
      await runtime.waitForIdle();
      expect(sdk.queries).toHaveLength(1);
      key = crypto.randomUUID();
      environmentAccessChanged();
      expect(sdk.queries[0].closed).toBe(true);
      await runtime.submit('continue');
      await runtime.waitForIdle();
      expect(sdk.queries).toHaveLength(2);
      expect(sdk.queries[1].options.resume).toBe(session);
      expect(provider.bindMessages).not.toHaveBeenCalled();
    } finally {
      releaseClaudeRuntime(session);
      db.cleanup();
    }
  });
  it('warms a restored conversation once without sending input or retaining idle gateway access', async () => {
    const { bindModelGateway, runtimeBinding } = await import('../src/services/agents/model-gateway.js');
    const { createTestDatabase } = await import('./helpers/database.js');
    const database = createTestDatabase();
    sdk.persistent = true;
    const bindMessages = vi.fn((model: string) => bindModelGateway('fixture', 'messages', {
      id:'tab', agent_id:'claude', created_by_user_id:'owner',
    }, model));
    const provider = { id:'_codex_native', name:'Shared', baseUrl:'http://127.0.0.1', authToken:'fixture', bindMessages,
      runtimeScope:'scope', models:['demo'], defaultModel:'demo', haikuModel:null, subagentModel:null,
      effort:null, autoCompactWindow:null, adaptiveThinking:false, contextWindow:null, maxOutputTokens:null };
    const runtime = ensureClaudeRuntime(session, database.dir, undefined, { model:'demo', effort:'' }, true, provider);
    try {
      await runtime.prewarm(() => false);
      expect(sdk.queries).toHaveLength(0);
      await Promise.all([runtime.prewarm(), runtime.prewarm()]);
      expect(sdk.queries).toHaveLength(1);
      expect(sdk.queries[0].options.resume).toBe(session);
      expect(sdk.queries[0].options).not.toHaveProperty('title');
      expect(runtime.snapshot().messages).toEqual([]);
      const grant = bindMessages.mock.results[0].value;
      expect(runtimeBinding(grant.token, grant.headers['x-octo-runtime'])).toBeUndefined();
      await runtime.submit('continue');
      await runtime.waitForIdle();
      expect(sdk.queries).toHaveLength(1);
      expect(runtime.snapshot().messages.map(message => message.text)).toEqual(['continue']);
      expect(runtimeBinding(grant.token, grant.headers['x-octo-runtime'])).toBeUndefined();
    } finally {
      releaseClaudeRuntime(session);
      database.cleanup();
    }
  });
  it('reuses a shared SDK only for compatible turns and revokes the gateway while idle', async () => {
    const { bindModelGateway, runtimeBinding } = await import('../src/services/agents/model-gateway.js');
    const { createTestDatabase } = await import('./helpers/database.js');
    const database = createTestDatabase();
    sdk.persistent = true;
    const bindMessages = vi.fn((model:string) => bindModelGateway('fixture', 'messages', {
      id: 'tab', agent_id: 'claude', created_by_user_id: 'owner',
    } as any, model));
    const provider = { id:'_codex_example', name:'Shared', baseUrl:'http://127.0.0.1', authToken:'fixture', bindMessages,
      runtimeScope:'scope', models:['demo', 'other'], defaultModel:'demo', haikuModel:null, subagentModel:null,
      effort:null, autoCompactWindow:null, adaptiveThinking:false, contextWindow:null, maxOutputTokens:null };
    const runtime = ensureClaudeRuntime(session, database.dir, undefined, { model:'demo', effort:'' }, false, provider);
    try {
      await runtime.prewarm();
      expect(sdk.queries).toHaveLength(1);
      expect(sdk.queries[0].options.title).toBe('AgentManager ' + session.slice(0, 8));
      expect(runtime.executionState()).toBe('idle');
      expect(runtime.snapshot().messages).toHaveLength(0);
      await runtime.submit('first');
      await runtime.waitForIdle();
      const grant = bindMessages.mock.results[0].value;
      expect(runtimeBinding(grant.token, grant.headers['x-octo-runtime'])).toBeUndefined();
      await runtime.submit('second');
      await runtime.waitForIdle();
      expect(sdk.queries).toHaveLength(1);
      expect(sdk.queries[0].closed).toBeFalsy();
      expect(runtime.snapshot().messages.filter(m=>m.role==='user').map(m=>m.text)).toEqual(['first', 'second']);
      expect(runtimeBinding(grant.token, grant.headers['x-octo-runtime'])).toBeUndefined();
      runtime.setModel({model:'other',effort:''});
      await runtime.submit('changed model');
      await runtime.waitForIdle();
      expect(sdk.queries).toHaveLength(2);
      expect(sdk.queries[0].closed).toBe(true);
      expect(sdk.queries[1].options.resume).toBe(session);
      expect(sdk.queries[1].options).not.toHaveProperty('title');
      runtime.configure({...provider, runtimeScope:'new-account'});
      await runtime.submit('changed binding');
      await runtime.waitForIdle();
      expect(sdk.queries).toHaveLength(3);
      expect(sdk.queries[1].closed).toBe(true);
      vi.useFakeTimers();
      await runtime.submit('last warm turn');
      await runtime.waitForIdle();
      await vi.advanceTimersByTimeAsync(240_000);
      expect(runtime.needsPrewarm()).toBe(false);
      await vi.advanceTimersByTimeAsync(60_001);
      expect(sdk.queries[2].closed).toBeFalsy();
      await vi.advanceTimersByTimeAsync(240_000);
      expect(sdk.queries[2].closed).toBe(true);
      vi.useRealTimers();
      await runtime.submit('after expiry');
      await runtime.waitForIdle();
      expect(sdk.queries[3].options.resume).toBe(session);
      releaseClaudeRuntime(session);
      expect(sdk.queries[3].closed).toBe(true);
    } finally {
      vi.useRealTimers();
      releaseClaudeRuntime(session);
      database.cleanup();
    }
  });
  it('keeps simultaneously active Claude providers isolated by session runtime',async()=>{
    sdk.messages=[{type:'result',subtype:'success',uuid:assistant,session_id:session}];
    const other='019ff001-1212-7212-8212-121212121299';
    const first=ensureClaudeRuntime(session,'/tmp',undefined,{model:'provider-a-model',effort:''},false,{
      id:'provider-a',name:'Provider A',baseUrl:'https://a.example',authToken:'token-a',
      models:['provider-a-model'],defaultModel:'provider-a-model',haikuModel:null,subagentModel:null,effort:null,autoCompactWindow:null,adaptiveThinking:false,contextWindow:null,maxOutputTokens:null,
    });
    const second=ensureClaudeRuntime(other,'/tmp',undefined,{model:'provider-b-model',effort:''},false,{
      id:'provider-b',name:'Provider B',baseUrl:'https://b.example',authToken:'token-b',
      models:['provider-b-model'],defaultModel:'provider-b-model',haikuModel:null,subagentModel:null,effort:null,autoCompactWindow:null,adaptiveThinking:false,contextWindow:null,maxOutputTokens:null,
    });
    await Promise.all([first.submit('A'),second.submit('B')]);
    await vi.waitFor(()=>expect(sdk.queries).toHaveLength(2));
    expect(sdk.queries.map(query=>query.options)).toEqual(expect.arrayContaining([
      expect.objectContaining({model:'provider-a-model',env:expect.objectContaining({ANTHROPIC_BASE_URL:'https://a.example',ANTHROPIC_AUTH_TOKEN:'token-a',ANTHROPIC_MODEL:'provider-a-model'})}),
      expect.objectContaining({model:'provider-b-model',env:expect.objectContaining({ANTHROPIC_BASE_URL:'https://b.example',ANTHROPIC_AUTH_TOKEN:'token-b',ANTHROPIC_MODEL:'provider-b-model'})}),
    ]));
    expect(()=>first.configure({id:'provider-b',name:'Provider B',baseUrl:'https://b.example',authToken:'token-b',models:['provider-b-model'],defaultModel:'provider-b-model',haikuModel:null,subagentModel:null,effort:null,autoCompactWindow:null,adaptiveThinking:false,contextWindow:null,maxOutputTokens:null})).toThrow('另一个 Provider');
    releaseClaudeRuntime(other);
  });
  it('maps every Claude model alias to the concrete model selected for this request',async()=>{
    sdk.messages=[{type:'result',subtype:'success',uuid:assistant,session_id:session}];
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,{model:'claude-fable-5',effort:''},false,{
      id:'anthropic',name:'Anthropic',baseUrl:'https://xindu.xyz',authToken:'private-token',
      models:['claude-fable-5','opus','sonnet','haiku'],defaultModel:'claude-fable-5',haikuModel:null,subagentModel:null,effort:null,autoCompactWindow:null,contextWindow:null,maxOutputTokens:null,
    });
    await runtime.submit('reply ok');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries.at(-1)?.options).toMatchObject({
      model:'claude-fable-5',
      env:{ANTHROPIC_MODEL:'claude-fable-5',ANTHROPIC_DEFAULT_OPUS_MODEL:'claude-fable-5',ANTHROPIC_DEFAULT_SONNET_MODEL:'claude-fable-5',ANTHROPIC_DEFAULT_HAIKU_MODEL:'claude-fable-5'},
    });
  });
  it('rejects an explicit model that is not part of the selected provider catalog',async()=>{
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,{model:'catalog-model',effort:''},false,{
      id:'provider',name:'Provider',baseUrl:'https://provider.example',authToken:'token',
      models:['catalog-model'],defaultModel:'catalog-model',haikuModel:null,subagentModel:null,effort:null,autoCompactWindow:null,contextWindow:null,maxOutputTokens:null,
    });
    expect(()=>runtime.setModel({model:'other-model',effort:''})).toThrow('不属于当前 Provider');
    releaseClaudeRuntime(session);
  });
  it('restores a legacy Claude preference without silently switching models',async()=>{
    sdk.messages=[{type:'result',subtype:'success',uuid:assistant,session_id:session}];
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,{model:'claude-legacy',effort:''},true,{
      id:'provider',name:'Provider',baseUrl:'https://provider.example',authToken:'token',
      models:['claude-current'],defaultModel:'claude-current',haikuModel:null,subagentModel:null,effort:null,autoCompactWindow:null,contextWindow:null,maxOutputTokens:null,
    });
    await runtime.submit('Restore legacy');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries.at(-1)?.options).toMatchObject({model:'claude-legacy'});
  });
  it('reports when the upstream returns a different model than the selected one',async()=>{
    sdk.messages=[
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'wrong-model',model:'grok-4.6',content:[{type:'text',text:'Wrong model response.'}]}},
      {type:'result',subtype:'success',uuid:assistant,session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,{model:'claude-opus-4-8',effort:''},false,{
      id:'anthropic',name:'Anthropic',baseUrl:'https://xindu.xyz',authToken:'private-token',
      models:['claude-opus-4-8'],defaultModel:'claude-opus-4-8',haikuModel:null,subagentModel:null,effort:null,autoCompactWindow:null,contextWindow:null,maxOutputTokens:null,
    });
    await runtime.submit('Use the selected model');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(runtime.snapshot().messages.find(message=>message.error?.code==='model_mismatch')).toMatchObject({
      text:expect.stringContaining('grok-4.6'),
      error:{code:'model_mismatch',will_retry:false},
    });
  });
  it('accepts a declared Haiku model as the same Provider routing choice',async()=>{
    sdk.messages=[
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'deepseek-normal',model:'deepseek-flash',content:[{type:'text',text:'OK.'}]}},
      {type:'result',subtype:'success',uuid:assistant,session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,{model:'deepseek-flash[1m]',effort:''},false,{
      id:'deepseek',name:'DeepSeek',baseUrl:'https://api.deepseek.com/anthropic',authToken:'token',
      models:['deepseek-flash[1m]','deepseek-flash'],defaultModel:'deepseek-flash[1m]',
      haikuModel:'deepseek-flash',subagentModel:'deepseek-flash',effort:'max',autoCompactWindow:786432,adaptiveThinking:false,contextWindow:null,maxOutputTokens:null,
    });
    await runtime.submit('Use identity');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(runtime.snapshot().messages.some(message=>message.error?.code==='model_mismatch')).toBe(false);
  });
  it('runs manual compaction as a dedicated Claude SDK query and maps native status',async()=>{
    sdk.messages=[
      {type:'system',subtype:'status',status:'compacting',uuid:'status-1',session_id:session},
      {type:'system',subtype:'compact_boundary',uuid:'compact-1',session_id:session,compact_metadata:{trigger:'manual',pre_tokens:1000,post_tokens:200,duration_ms:3000}},
      {type:'result',subtype:'success',uuid:assistant,session_id:session},
    ];
    const identity = 'Platform agent identity: {"source_tab_id":"agent","project_id":"project"}';
    const runtime=ensureClaudeRuntime(session,'/tmp',identity);
    await runtime.compact();
    await vi.waitFor(()=>expect(sdk.queries).toHaveLength(1));
    expect((await sdk.queries[0].prompt[Symbol.asyncIterator]().next()).value).toMatchObject({message:{content:'/compact'}});
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries[0].options.systemPrompt.append).toBe(identity);
    expect(runtime.snapshot().compaction).toMatchObject({id:'compact-1',status:'completed',duration_ms:3000});
    expect(runtime.snapshot().messages.find(message=>message.presentation==='compaction_summary')).toMatchObject({
      role:'assistant',phase:'commentary',compaction:{before_tokens:1000,after_tokens:200,duration_ms:3000},
    });
    await runtime.submit('Operate on this agent');
    await vi.waitFor(()=>expect(sdk.queries).toHaveLength(2));
    expect(sdk.queries[1].options.systemPrompt.append).toBe(identity);
  });
  it('launches idle until the first manually supplied message',async()=>{
    const {createTestDatabase}=await import('./helpers/database.js');const database=createTestDatabase();
    let nativeId:string|undefined;
    try{
      const {claudeAdapter}=await import('../src/services/agents/claude/adapter.js');
      const launch=await claudeAdapter.launch.prepare({session:{id:'empty'},projectPath:database.dir} as any,'');nativeId=launch.nativeId;
      expect(sdk.queries).toEqual([]);expect(launch.initialMessageId).toBeUndefined();
      await ensureClaudeRuntime(nativeId!,database.dir).submit('manual input');
      await vi.waitFor(()=>expect(sdk.queries).toHaveLength(1));
    }finally{if(nativeId)releaseClaudeRuntime(nativeId);database.cleanup();}
  });
  it('preserves the supplied native user identity for live messages and persisted history',async()=>{
    const userId='d3587c44-6f5d-4d52-9a6c-484eac61880f';
    const runtime=ensureClaudeRuntime(session,'/tmp');await runtime.submit('scheduled','client-id',[],userId);
    const live=runtime.snapshot().messages.find(message=>message.role==='user')!;
    expect(live).toMatchObject({id:conversationMessageId('','user',userId),client_id:'client-id',text:'scheduled'});
    await vi.waitFor(()=>expect(sdk.queries).toHaveLength(1));
    const native=await sdk.queries[0].prompt[Symbol.asyncIterator]().next();expect(native.value.uuid).toBe(userId);
    const history=parseClaudeMessage(Buffer.from(JSON.stringify({type:'user',uuid:userId,message:{role:'user',content:'scheduled'},timestamp:'2026-11-01T00:00:00Z'})));
    expect(history?.itemId).toBe(userId);expect(conversationMessageId('',history!.message.role,history!.itemId)).toBe(live.id);
  });
  it('settles one brief submission when the native UUID echo has a different browser identity',async()=>{
    const clientId='5d8a188787520799de08474941aeee20';
    let deliverEcho!: (message: unknown) => void;
    sdk.messages=[
      new Promise(resolve=>{deliverEcho=resolve;}),
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'assistant-brief',role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'brief answer'}]}},
      {type:'result',subtype:'success',uuid:assistant,session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('brief input',clientId);
    await vi.waitFor(()=>expect(sdk.queries).toHaveLength(1));
    const nativeInput=await sdk.queries[0].prompt[Symbol.asyncIterator]().next();
    const nativeUser=nativeInput.value.uuid!;
    const frames:any[]=[];runtime.observe(frame=>frames.push(frame));
    expect(frames[0].messages.filter((message:any)=>message.role==='user')).toMatchObject([
      {id:conversationMessageId('','user',nativeUser),client_id:clientId,native_client_id:clientId},
    ]);
    deliverEcho({type:'user',uuid:nativeUser,session_id:session,parent_tool_use_id:null,message:{role:'user',content:'brief input'}});
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    for(const frame of frames.slice(-1)){
      const users=frame.messages.filter((message:any)=>message.role==='user');
      expect(users).toHaveLength(1);
      expect(users[0]).toMatchObject({
        id:conversationMessageId('','user',nativeUser),
        client_id:clientId,
        native_client_id:clientId,
        text:'brief input',
      });
    }
  });
  it('uses one user identity for the first Claude Code input from launch through durable history',async()=>{
    const {createTestDatabase}=await import('./helpers/database.js');const database=createTestDatabase();
    let nativeId:string|undefined;
    let deliverEcho!: (message: unknown) => void;
    sdk.messages=[new Promise(resolve=>{deliverEcho=resolve;})];
    try{
      const {claudeAdapter}=await import('../src/services/agents/claude/adapter.js');
      const launch=await claudeAdapter.launch.prepare({session:{id:'first-claude'},projectPath:database.dir} as any,'你好，介绍你自己',false,'browser-first');
      nativeId=launch.nativeId;
      const live=await vi.waitFor(()=>{const message=claudeRuntime(nativeId!)?.snapshot().messages.find(item=>item.role==='user');expect(message).toBeTruthy();return message!;});
      expect(live.client_id).toBe('browser-first');expect(launch.initialMessageId).toBe(live.id);
      deliverEcho({type:'user',uuid:'019ff001-1212-7212-8212-121212121250',session_id:nativeId,parent_tool_use_id:null,message:{role:'user',content:'你好，介绍你自己'}});
      await vi.waitFor(()=>expect(claudeRuntime(nativeId!)?.snapshot().messages.find(item=>item.role==='user')).toMatchObject({
        id:conversationMessageId('','user','019ff001-1212-7212-8212-121212121250'),
        client_id:'browser-first',native_client_id:'browser-first',
      }));
    }finally{
      deliverEcho({type:'result',subtype:'success',session_id:nativeId});
      if(nativeId)releaseClaudeRuntime(nativeId);
      database.cleanup();
    }
  });
  it('stops only the matching active turn',async()=>{
    let resolve!:(value:any)=>void;sdk.messages=[new Promise(done=>{resolve=done;})];
    const runtime=ensureClaudeRuntime(session,'/tmp');expect(await runtime.submit('Work')).toBe(true);
    const turn=runtime.snapshot().turn_id!;expect(await runtime.stopTurn('old-turn')).toBe(false);expect(sdk.interrupts).toBe(0);
    expect(await runtime.stopTurn(turn)).toBe(true);expect(sdk.interrupts).toBe(1);
    expect(runtime.runtime()).toMatchObject({state:'idle',completed_turn_id:expect.any(String)});
    resolve({type:'result',subtype:'success',uuid:assistant,session_id:session});await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));expect(await runtime.stopTurn(turn)).toBe(false);
  });
  it('publishes idle immediately when the SDK interrupt RPC never settles',async()=>{
    let resolve!:(value:any)=>void;sdk.messages=[new Promise(done=>{resolve=done;})];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    expect(await runtime.submit('Work')).toBe(true);
    const turn=runtime.snapshot().turn_id!;
    vi.spyOn(sdk.queries.at(-1),'interrupt').mockImplementation(()=>new Promise(()=>{}));
    const started=Date.now();
    expect(await runtime.stopTurn(turn)).toBe(true);
    expect(Date.now()-started).toBeLessThan(100);
    expect(runtime.runtime().state).toBe('idle');
    expect(runtime.snapshot().busy).toBe(false);
    await done();
    sdk.messages=[success];
    expect(await runtime.submit('Continue after stop')).toBe(true);
    await done();
    expect(sdk.queries).toHaveLength(2);
    resolve({type:'result',subtype:'success',uuid:assistant,session_id:session});
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
  });
  it('finishes the turn when result arrives before the streaming input closes',async()=>{
    sdk.messages=[
      stream({type:'message_start',message:{id:'result-first'}}),
      stream({type:'content_block_start',index:0,content_block:{type:'text',text:'Complete.'}}),
      {type:'result',subtype:'success',uuid:assistant,session_id:session},
      new Promise(()=>{}),
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Complete');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'),{timeout:1000});
    expect(runtime.snapshot().busy).toBe(false);
    expect(runtime.snapshot().stage).toBe('idle');
    expect(runtime.runtime().state).toBe('idle');
    expect(runtime.runtime().completed_turn_id).toBeTruthy();
    expect(sdk.queries.at(-1)?.closed).toBe(true);
    expect(runtime.snapshot().messages.find(message=>message.text==='Complete.')).toMatchObject({
      phase:'final',
      streaming:false,
    });
  });
  it('finishes the turn from a native end_turn when the SDK result never arrives',async()=>{
    sdk.messages=[
      stream({type:'message_start',message:{id:'end-turn-first'}}),
      stream({type:'content_block_start',index:0,content_block:{type:'text',text:'Already complete.'}}),
      {
        type:'assistant',
        uuid:assistant,
        session_id:session,
        parent_tool_use_id:null,
        message:{
          id:'end-turn-first',
          role:'assistant',
          stop_reason:'end_turn',
          content:[{type:'text',text:'Already complete.'}],
        },
      },
      new Promise(()=>{}),
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Complete without result');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'),{timeout:1000});
    expect(runtime.snapshot().busy).toBe(false);
    expect(runtime.snapshot().stage).toBe('idle');
    expect(sdk.queries.at(-1)?.closed).toBe(true);
    expect(runtime.snapshot().messages.find(message=>message.text==='Already complete.')).toMatchObject({
      phase:'final',
      streaming:false,
    });
  });
  it('keeps the turn active when an end_turn thinking block precedes the final text',async()=>{
    let publishFinal!:(value:unknown)=>void;
    const completed={type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null};
    const message={id:'split-final',role:'assistant',stop_reason:'end_turn'};
    sdk.messages=[
      {...completed,message:{...message,content:[{type:'thinking',thinking:'Checking'}]}},
      new Promise(resolve=>{publishFinal=resolve;}),
      new Promise(()=>{}),
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Complete split response');
    await vi.waitFor(()=>expect(runtime.snapshot().messages.some(item=>item.content_blocks?.some(block=>block.type==='thinking'))).toBe(true));
    expect(runtime.snapshot().busy).toBe(true);
    expect(runtime.snapshot().messages.some(item=>item.phase==='final')).toBe(false);
    publishFinal({...completed,message:{...message,content:[{type:'text',text:'Split reply complete.'}]}});
    await vi.waitFor(()=>expect(runtime.snapshot()).toMatchObject({busy:false,stage:'idle'}));
    expect(runtime.snapshot().messages.filter(item=>item.phase==='final')).toMatchObject([{
      text:'Split reply complete.',streaming:false,
      content_blocks:[{type:'thinking',text:'Checking'},{type:'text',text:'Split reply complete.'}],
    }]);
  });
  it('settles a thinking-only response at the SDK result without promoting earlier progress to Final',async()=>{
    const reply=(id:string,content:unknown[],stop_reason:string)=>({
      type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,
      message:{id,role:'assistant',content,stop_reason},
    });
    sdk.messages=[
      reply('progress',[{type:'text',text:'Checking files.'},{type:'tool_use',id:'read',name:'Read',input:{}}],'tool_use'),
      reply('thinking',[{type:'thinking',thinking:'Checking the result'}],'end_turn'),
      {type:'result',subtype:'success',uuid:assistant,session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Complete without a visible reply');
    await vi.waitFor(()=>expect(runtime.snapshot()).toMatchObject({busy:false,stage:'idle'}));
    expect(runtime.snapshot().messages.find(item=>item.text==='Checking files.')?.phase).toBe('commentary');
    expect(runtime.snapshot().messages.some(item=>item.phase==='final')).toBe(false);
  });
  it('matches a follow-up echo arriving before the first user echo even when both inputs repeat the same text',async()=>{
    let echoFollowup!:(message:unknown)=>void;
    let echoFirst!:(message:unknown)=>void;
    sdk.messages=[new Promise(resolve=>{echoFollowup=resolve;}),new Promise(resolve=>{echoFirst=resolve;})];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Continue','browser-first');
    await vi.waitFor(()=>expect(sdk.queries).toHaveLength(1));
    const input=sdk.queries[0].prompt[Symbol.asyncIterator]();
    const first=(await input.next()).value;
    await runtime.submit('Continue','browser-followup');
    const followup=(await input.next()).value;
    echoFollowup(followup);
    await vi.waitFor(()=>expect(runtime.snapshot().messages.filter(item=>item.role==='user')).toMatchObject([
      {id:conversationMessageId('','user',first.uuid),client_id:'browser-first'},
      {id:conversationMessageId('','user',followup.uuid),client_id:'browser-followup',turn_id:followup.uuid},
    ]));
    echoFirst(first);
    await vi.waitFor(()=>expect(runtime.snapshot().busy).toBe(false));
    expect(runtime.snapshot().messages.filter(item=>item.role==='user').map(item=>item.id)).toEqual([
      conversationMessageId('','user',first.uuid),conversationMessageId('','user',followup.uuid),
    ]);
  });
  it('inserts a running follow-up into the current query and continues after interrupt',async()=>{
    let release!:(value:any)=>void;sdk.messages=[new Promise(done=>{release=done;})];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    expect(await runtime.submit('Start work','client-start')).toBe(true);
    const input=sdk.queries[0].prompt[Symbol.asyncIterator]();
    const first=await input.next();expect(first.value).toMatchObject({
      message:{role:'user',content:'Start work'},
    });
    runtime.notifyPlatformKnowledge({ changes: [{ scope: 'project', kind: 'skill', id: 'updated-skill', operation: 'write', revision: 2 }] });
    expect(await runtime.submit('Insert this guidance','client-steer')).toBe(true);
    expect(runtime.snapshot().messages.find(message=>message.client_id==='client-steer')).toMatchObject({queued:false});
    expect(sdk.interrupts).toBe(1);
    expect((await input.next()).value).toMatchObject({message:{content:[
      {type:'text',text:'Insert this guidance'},
      {type:'text',text:expect.stringContaining('updated-skill')},
    ]}});
    expect(sdk.queries).toHaveLength(1);
    expect(runtime.snapshot().messages.filter(message=>message.role==='user').map(message=>message.client_id))
      .toEqual(['client-start','client-steer']);
    const emitted=[{type:'result',subtype:'success',uuid:assistant,session_id:session}];
    sdk.messages.push(...emitted);release(emitted);
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(runtime.snapshot().messages.filter(message=>message.role==='user')).toHaveLength(2);
    expect(runtime.snapshot().messages).toEqual(expect.arrayContaining([
      expect.objectContaining({role:'user',text:'Insert this guidance',client_id:'client-steer',queued:false}),
    ]));
  });
  it('rekeys the initial live user message to its native receipt before history can load',async()=>{
    const nativeUser='d3587c44-6f5d-4d52-9a6c-484eac61880f';
    sdk.messages=[
      {type:'user',uuid:nativeUser,session_id:session,parent_tool_use_id:null,message:{role:'user',content:'Initial task'}},
      {type:'result',subtype:'success',uuid:assistant,session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Initial task','client-initial');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    const users=runtime.snapshot().messages.filter(message=>message.role==='user');
    expect(users).toEqual([
      expect.objectContaining({
        id:conversationMessageId('','user',nativeUser),
        turn_id:nativeUser,
        client_id:'client-initial',
      }),
    ]);
  });

  it('runs a queued scheduled follow-up after the current query completes without interruption', async () => {
    let release!: (value: any) => void;
    sdk.messages = [new Promise(done => { release = done; })];
    const runtime = ensureClaudeRuntime(session, '/tmp');
    expect(await runtime.submit('Start work', 'current')).toBe(true);
    expect(await runtime.submit('Scheduled follow-up', 'scheduled', [], undefined, true)).toBe('queued');
    await expect(runtime.submit('Second follow-up', 'duplicate', [], undefined, true))
      .rejects.toMatchObject({submission:'rejected',message:'目标 agent 已有排队消息，跳过本次发送'});
    expect(runtime.snapshot().messages.filter(message => message.queued).map(message => message.client_id))
      .toEqual(['scheduled']);
    expect(runtime.snapshot().messages.find(message => message.client_id === 'scheduled')).toMatchObject({queued:true});
    expect(sdk.queries).toHaveLength(1);
    expect(sdk.interrupts).toBe(0);

    const result = {type:'result',subtype:'success',uuid:assistant,session_id:session};
    sdk.messages = [result];
    release([result]);
    await vi.waitFor(() => expect(sdk.queries).toHaveLength(2));
    const next = await sdk.queries[1].prompt[Symbol.asyncIterator]().next();
    expect(next.value).toMatchObject({session_id:session,message:{content:'Scheduled follow-up'}});
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.interrupts).toBe(0);
    expect(await runtime.submit('Next scheduled follow-up', 'next', [], undefined, true)).toBe(true);
    await vi.waitFor(() => expect(runtime.runtime().state).toBe('idle'));
  });
  it('removes only a matching queued Claude message',async()=>{
    let release!:(value:any)=>void;sdk.messages=[new Promise(done=>{release=done;})];
    const runtime=ensureClaudeRuntime(session,'/tmp'),internal:any=runtime;
    (runtime as any).busy=true;
    const originalInput=internal.input;
    internal.input=null;
    await runtime.submit('Keep this','client-keep');
    await runtime.submit('Cancel this','client-cancel');
    await runtime.cancelQueued('client-cancel');
    expect(runtime.snapshot().messages.filter(message=>message.role==='user').map(message=>message.client_id))
      .toEqual(['client-keep']);
    await expect(runtime.cancelQueued('client-cancel')).rejects.toThrow('等待队列');
    internal.input=originalInput;
  });
  it('rejects an immediate message when a busy Claude session has no active input stream', async () => {
    const runtime = ensureClaudeRuntime(session, '/tmp');
    (runtime as any).busy = true;
    await expect(runtime.submit('Urgent handoff', 'handoff-now', [], undefined, false, true))
      .rejects.toMatchObject({ submission: 'rejected' });
    expect(runtime.snapshot().messages).toHaveLength(0);
    expect(runtime.hasQueuedFollowUp()).toBe(false);
  });
  it('exposes the completed native turn so the dashboard can clear its busy state',async()=>{
    sdk.messages=[
      {type:'result',subtype:'success',uuid:assistant,session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Finish this turn','client-turn');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(runtime.runtime()).toMatchObject({
      state:'idle',completed_turn_id:expect.any(String),last_turn_ended_at:expect.any(String),
    });
  });
  it('uses protocol envelopes instead of per-chunk UUIDs and preserves text around tools',async()=>{
    sdk.messages=[
      stream({type:'message_start',message:{id:'api-message-one'}}),
      stream({type:'content_block_start',index:0,content_block:{type:'text',text:'我先'}}),
      stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'读取。'}}),
      stream({type:'content_block_stop',index:0}),
      stream({type:'content_block_start',index:1,content_block:{type:'tool_use',id:'tool-1',name:'Read',input:{file_path:'/tmp/demo.ts'}}}),
      stream({type:'content_block_stop',index:1}),
      stream({type:'message_stop'}),
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'api-message-one',content:[{type:'text',text:'我先读取。'},{type:'tool_use',id:'tool-1',name:'Read',input:{file_path:'/tmp/demo.ts'}}]}},
      {type:'user',uuid:'019ff001-1212-7212-8212-121212121214',session_id:session,parent_tool_use_id:'tool-1',message:{content:[{type:'tool_result',tool_use_id:'tool-1',content:'ok'}]}},
      stream({type:'message_start',message:{id:'api-message-two'}}),
      stream({type:'content_block_start',index:0,content_block:{type:'text',text:''}}),
      stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'读取'}}),
      stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'完成。'}}),
      stream({type:'content_block_stop',index:0}),
      stream({type:'message_stop'}),
      {type:'assistant',uuid:'019ff001-1212-7212-8212-121212121216',session_id:session,parent_tool_use_id:null,message:{id:'api-message-two',content:[{type:'text',text:'读取完成。'}]}},
      {type:'result',subtype:'success',uuid:'019ff001-1212-7212-8212-121212121215',session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    const frames:any[]=[];const stop=runtime.observe(frame=>frames.push(frame));
    expect(await runtime.submit('开始','client-one')).toBe(true);
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    stop();
    const final=frames.at(-1);
    expect(final.messages.filter((message:any)=>message.role==='user')).toHaveLength(1);
    const assistants=final.messages.filter((message:any)=>message.role==='assistant');
    expect(assistants).toHaveLength(2);
    expect(assistants.map((message:any)=>message.text)).toEqual(['我先读取。','读取完成。']);
    expect(assistants.map((message:any)=>message.id)).toEqual([
      conversationMessageId('','assistant','api-message-one'),
      conversationMessageId('','assistant','api-message-two'),
    ]);
    const historyRecord=parseClaudeMessage(Buffer.from(JSON.stringify({
      type:'assistant',
      uuid:assistant,
      parentUuid:'user-turn',
      timestamp:'2026-11-08T10:00:00Z',
      message:{id:'api-message-one',role:'assistant',stop_reason:'end_turn',content:[{type:'text',text:'我先读取。'}]},
    })));
    expect(assistants[0].id).toBe(conversationMessageId('',historyRecord!.message.role,historyRecord!.itemId));
    const user=final.messages.find((message:any)=>message.role==='user');
    expect(user.id).toBe(conversationMessageId('',user.role,user.turn_id));
    expect(new Set(assistants.map((message:any)=>message.id)).size).toBe(2);
    expect(assistants.map(message=>({phase:message.phase,streaming:message.streaming}))).toEqual([
      {phase:'commentary',streaming:false},
      {phase:'final',streaming:false},
    ]);
    expect(final.activities).toEqual([expect.objectContaining({id:'tool-1',label:'读取文件 · /tmp/demo.ts',status:'completed'})]);
    expect(assistants[0].content_blocks).toEqual([
      {type:'text',index:0,text:'我先读取。'},
    ]);
  });
  it('keeps Claude thinking blocks separate from answer text while streaming',async()=>{
    sdk.messages=[
      stream({type:'message_start',message:{id:'thinking-message'}}),
      stream({type:'content_block_start',index:0,content_block:{type:'thinking',thinking:''}}),
      stream({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:'Checking the'}}),
      stream({type:'content_block_delta',index:0,delta:{type:'thinking_delta',thinking:' request.'}}),
      stream({type:'content_block_stop',index:0}),
      stream({type:'content_block_start',index:1,content_block:{type:'text',text:''}}),
      stream({type:'content_block_delta',index:1,delta:{type:'text_delta',text:'Done.'}}),
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'thinking-message',content:[{type:'thinking',thinking:'Checking the request.'},{type:'text',text:'Done.'}]}},
      {type:'result',subtype:'success',uuid:assistant,session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Check');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    const message=runtime.snapshot().messages.find(item=>item.role==='assistant')!;
    expect(message.text).toBe('Done.');
    expect(message.content_blocks).toEqual([
      {type:'thinking',index:0,text:'Checking the request.'},
      {type:'text',index:1,text:'Done.'},
    ]);
  });
  it('rekeys streamed content to the late native ID and merges tool snapshots by tool ID',async()=>{
    sdk.messages=[
      stream({type:'message_start',message:{id:'late-native-message'}}),
      stream({type:'content_block_start',index:0,content_block:{type:'text',text:'检查中'}}),
      stream({type:'content_block_start',index:1,content_block:{type:'tool_use',id:'tool-late',name:'Bash',input:{}}}),
      stream({type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json:'{"command":"pwd"}'}}),
      stream({type:'message_stop'}),
      {type:'user',uuid:'019ff001-1212-7212-8212-121212121214',session_id:session,parent_tool_use_id:'tool-late',message:{content:[{type:'tool_result',tool_use_id:'tool-late',content:'/tmp/demo'}]}},
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'late-native-message',content:[{type:'text',text:'检查中'},{type:'tool_use',id:'tool-late',name:'Bash',input:{command:'pwd'}}]}},
      {type:'result',subtype:'success',uuid:'019ff001-1212-7212-8212-121212121215',session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    const frames:any[]=[];const stop=runtime.observe(frame=>frames.push(frame));
    await runtime.submit('检查');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    stop();
    const assistants=frames.at(-1).messages.filter((message:any)=>message.role==='assistant');
    expect(assistants).toHaveLength(1);
    const firstResult=frames.findIndex(frame=>frame.activities.some((activity:any)=>activity.id==='tool-late'&&activity.status==='completed'));
    expect(firstResult).toBeGreaterThan(0);
    expect(frames.slice(0,firstResult).some(frame=>frame.activities.some((activity:any)=>activity.id==='tool-late'&&activity.status==='running'&&activity.input_preview==='pwd'))).toBe(true);
    expect(frames.slice(firstResult).every(frame=>frame.activities.find((activity:any)=>activity.id==='tool-late')?.status==='completed')).toBe(true);
    expect(assistants[0]).toMatchObject({
      id:conversationMessageId('','assistant','late-native-message'),
      text:'检查中',
      content_blocks:[{type:'text',index:0,text:'检查中'}],
    });
    expect(frames.some(frame=>frame.activities.some((activity:any)=>activity.id==='tool-late'&&activity.status==='running'&&activity.after_message_id===conversationMessageId('','assistant','late-native-message')))).toBe(true);
    expect(frames.at(-1)?.activities).toEqual([
      expect.objectContaining({
        id:'tool-late',
        tool_name:'Bash',
        arguments_preview:JSON.stringify({command:'pwd'},null,2),
        status:'completed',
        result_preview:'/tmp/demo',
        after_message_id:conversationMessageId('','assistant','late-native-message'),
      }),
    ]);
  });
  it('exposes a redacted Bash command on demand without putting it in public history',async()=>{
    const command='echo first\\n'+'a'.repeat(2500)+' token=fixture-secret echo middle '+'b'.repeat(2500)+' echo last';
    sdk.messages=[
      stream({type:'message_start',message:{id:'long-bash'}}),
      stream({type:'content_block_start',index:0,content_block:{type:'tool_use',id:'first',name:'Bash',input:{command}}}),
      {type:'result',subtype:'success',uuid:'019ff001-1212-7212-8212-121212121215',session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Inspect');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    const snapshot=runtime.snapshot();
    const preview=snapshot.activities[0].command_preview;
    expect(preview).toMatchObject({head:expect.stringContaining('first'),tail:expect.stringContaining('last'),ref:expect.any(String)});
    expect(readActivityCommand(preview)).toBe(command.replace('fixture-secret','[隐藏]'));
    expect(JSON.stringify(snapshot)).not.toMatch(/fixture-secret|echo middle/);
  });
  it('keeps all tool activities in one progress slot for the current input',async()=>{
    sdk.messages=[
      stream({type:'message_start',message:{id:'tools-round'}}),
      stream({type:'content_block_start',index:0,content_block:{type:'tool_use',id:'first',name:'Bash',input:{command:'pwd'}}}),
      {type:'user',uuid:'019ff001-1212-7212-8212-121212121214',session_id:session,parent_tool_use_id:'first',message:{content:[{type:'tool_result',tool_use_id:'first',content:'/tmp'}]}},
      stream({type:'content_block_start',index:0,content_block:{type:'tool_use',id:'second',name:'Bash',input:{command:'git status'}}}),
      {type:'result',subtype:'success',uuid:'019ff001-1212-7212-8212-121212121215',session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    const frames:any[]=[];const stop=runtime.observe(frame=>frames.push(frame));
    await runtime.submit('Inspect');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    stop();
    const activities=runtime.snapshot().activities;
    expect(activities).toHaveLength(2);
    expect(new Set(activities.map(activity=>activity.after_message_id)).size).toBe(1);
    const started=frames.find(frame=>frame.activities.some((activity:any)=>activity.id==='first'&&activity.status==='running'));
    expect(started).toBeDefined();
    expect(started.messages.some((message:any)=>message.id===started.activities[0].after_message_id)).toBe(false);
    expect(runtime.snapshot().messages.filter(message=>message.role==='assistant'&&message.content_blocks?.some(block=>block.type==='tool_use'))).toEqual([]);
  });
  it('settles successive commentary blocks and moves the answer to Final before the result',async()=>{
    const message=(id:string,text:string,stop_reason:string)=>({type:'assistant',uuid:assistant,session_id:session,
      parent_tool_use_id:null,message:{id,stop_reason,content:[{type:'text',text}]}});
    const result=(id:string)=>({type:'user',uuid:assistant,session_id:session,parent_tool_use_id:id,
      message:{content:[{type:'tool_result',tool_use_id:id,content:'Found'}]}});
    const start=(id:string)=>stream({type:'message_start',message:{id}});
    const text=(value:string)=>stream({type:'content_block_start',index:0,content_block:{type:'text',text:value}});
    const tool=(index:number,id:string)=>stream({type:'content_block_start',index,
      content_block:{type:'tool_use',id,name:'WebSearch',input:{query:id}}});
    sdk.messages=[start('first-request'),text('First progress'),stream({type:'content_block_stop',index:0}),
      tool(1,'first-search'),message('first-request','First progress','tool_use'),result('first-search'),
      start('second-request'),text('Second progress'),tool(1,'search-a'),result('search-a'),tool(2,'search-b'),
      message('second-request','Second progress','tool_use'),
      start('answer'),text('Final answer'),stream({type:'message_delta',delta:{stop_reason:'end_turn'}}),
      stream({type:'message_stop'}),{type:'result',subtype:'success',uuid:assistant,session_id:session}];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    const frames:ReturnType<typeof runtime.snapshot>[]=[];
    const stop=runtime.observe(frame=>frames.push(frame));
    await runtime.submit('Check sources');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    stop();
    const second=frames.find(frame=>frame.activities.some(activity=>activity.id==='search-b'))!;
    expect(second.messages.filter(item=>item.role==='assistant')).toMatchObject([
      {text:'First progress',phase:'commentary',streaming:false},
      {text:'Second progress',phase:'commentary',streaming:false},
    ]);
    const secondId=conversationMessageId('','assistant','second-request');
    expect(second.activities.slice(-2)).toMatchObject([
      {id:'search-a',status:'completed',after_message_id:secondId,request_message_id:secondId},
      {id:'search-b',status:'running',after_message_id:secondId,request_message_id:secondId},
    ]);
    expect(frames.find(frame=>frame.busy&&frame.messages.some(item=>item.phase==='final'))?.messages.at(-1))
      .toMatchObject({text:'Final answer',phase:'final',streaming:false});
  });
  it('uses the completed assistant event when no partial text was emitted',async()=>{
    sdk.messages=[
      stream({type:'message_start',message:{id:'api-message-one'}}),
      stream({type:'message_stop'}),
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{content:[{type:'text',text:'完整回复'}]}},
      {type:'result',subtype:'success',uuid:'019ff001-1212-7212-8212-121212121215',session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    const frames:any[]=[];const stop=runtime.observe(frame=>frames.push(frame));
    expect(await runtime.submit('开始')).toBe(true);
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    stop();
    expect(frames.at(-1).messages.filter((message:any)=>message.role==='assistant')).toEqual([
      expect.objectContaining({text:'完整回复',phase:'final',streaming:false}),
    ]);
  });
  it('keeps tool rounds in progress and finalizes only the conclusion',async()=>{
    sdk.messages=[
      stream({type:'message_start',message:{id:'tool-round'}}),
      stream({type:'content_block_start',index:0,content_block:{type:'tool_use',id:'read-one',name:'Read',input:{file_path:'/p/README.md'}}}),
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'tool-round',content:[{type:'tool_use',id:'read-one',name:'Read',input:{file_path:'/p/README.md'}}]}},
      {type:'user',uuid:'019ff001-1212-7212-8212-121212121214',session_id:session,parent_tool_use_id:'read-one',message:{content:[{type:'tool_result',tool_use_id:'read-one',content:'README'}]}},
      stream({type:'message_start',message:{id:'answer-round'}}),
      stream({type:'content_block_start',index:0,content_block:{type:'text',text:'Project summary'}}),
      {type:'assistant',uuid:'019ff001-1212-7212-8212-121212121215',session_id:session,parent_tool_use_id:null,message:{id:'answer-round',content:[{type:'text',text:'Project summary'}]}},
      {type:'result',subtype:'success',uuid:'019ff001-1212-7212-8212-121212121216',session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    await runtime.submit('Inspect');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    const assistants=runtime.snapshot().messages.filter(message=>message.role==='assistant');
    expect(assistants.map(message=>({id:message.id,phase:message.phase,tools:message.content_blocks?.filter(block=>block.type==='tool_use').map(block=>block.name)}))).toEqual([
      {id:conversationMessageId('','assistant','answer-round'),phase:'final',tools:[]},
    ]);
  });
  it('merges thinking-only and text completions from the same API message into one final message',async()=>{
    sdk.messages=[
      stream({type:'message_start',message:{id:'same-api-message'}}),
      stream({type:'content_block_start',index:0,content_block:{type:'thinking'}}),
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'same-api-message',content:[{type:'thinking',thinking:''}]}},
      stream({type:'content_block_stop',index:0}),
      stream({type:'content_block_start',index:1,content_block:{type:'text',text:''}}),
      stream({type:'content_block_delta',index:1,delta:{type:'text_delta',text:'What would you like me to do?'}}),
      {type:'assistant',uuid:'019ff001-1212-7212-8212-121212121214',session_id:session,parent_tool_use_id:null,message:{id:'same-api-message',content:[{type:'text',text:'What would you like me to do?'}]}},
      stream({type:'content_block_stop',index:1}),
      stream({type:'message_stop'}),
      {type:'result',subtype:'success',uuid:'019ff001-1212-7212-8212-121212121215',session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');const frames:any[]=[];const stop=runtime.observe(frame=>frames.push(frame));
    await runtime.submit('介绍你自己');await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));stop();
    const assistants=frames.at(-1).messages.filter((message:any)=>message.role==='assistant');
    expect(assistants).toHaveLength(1);
    expect(assistants[0]).toMatchObject({
      id:conversationMessageId('','assistant','same-api-message'),
      text:'What would you like me to do?',
      phase:'final',
      content_blocks:[{type:'text',index:1,text:'What would you like me to do?'}],
    });
  });
  it('uses the completed message identity when the SDK omits partial stream events',async()=>{
    sdk.messages=[
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'api-message-recovered',content:[{type:'text',text:'恢复后的完整回复'}]}},
      {type:'result',subtype:'success',uuid:'019ff001-1212-7212-8212-121212121215',session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    const frames:any[]=[];const stop=runtime.observe(frame=>frames.push(frame));
    expect(await runtime.submit('继续')).toBe(true);
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    stop();
    const messages=frames.at(-1).messages.filter((message:any)=>message.role==='assistant');
    expect(messages).toEqual([
      expect.objectContaining({
        id:conversationMessageId('','assistant','api-message-recovered'),
        text:'恢复后的完整回复',
        phase:'final',
        streaming:false,
      }),
    ]);
  });
  it('does not project subagent assistant text into the main conversation',async()=>{
    sdk.messages=[
      {type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:'task-1',message:{id:'subagent-message',content:[{type:'text',text:'子代理内部进度'}]}},
      stream({type:'message_start',message:{id:'main-message'}}),
      stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'主回答'}}),
      stream({type:'message_stop'}),
      {type:'assistant',uuid:'019ff001-1212-7212-8212-121212121216',session_id:session,parent_tool_use_id:null,message:{id:'main-message',content:[{type:'text',text:'主回答'}]}},
      {type:'result',subtype:'success',uuid:'019ff001-1212-7212-8212-121212121215',session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    const frames:any[]=[];const stop=runtime.observe(frame=>frames.push(frame));
    expect(await runtime.submit('继续')).toBe(true);
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    stop();
    expect(frames.at(-1).messages.filter((message:any)=>message.role==='assistant')).toEqual([
      expect.objectContaining({
        id:conversationMessageId('','assistant','main-message'),
        text:'主回答',
        phase:'final',
        streaming:false,
      }),
    ]);
  });
  it('resumes an existing SDK session after process recovery',async()=>{
    sdk.messages=[{type:'result',subtype:'success',uuid:assistant,session_id:session}];
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,undefined,true);
    expect(await runtime.submit('继续')).toBe(true);
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries).toHaveLength(1);
    expect(sdk.queries[0].options).toMatchObject({resume:session});
    expect(sdk.queries[0].options).not.toHaveProperty('sessionId');
  });
  it('applies the selected model to the next SDK query',async()=>{
    const runtime=ensureClaudeRuntime(session,'/tmp');
    runtime.setModel({model:'opus',effort:''});
    await runtime.submit('使用选定模型');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(sdk.queries[0].options.model).toBe('opus');
  });
  it('applies a model change to an active SDK query without waiting for a new turn',async()=>{
    sdk.messages=[
      stream({type:'message_start',message:{id:'active-message'}}),
      stream({type:'content_block_delta',index:0,delta:{type:'text_delta',text:'进行中'}}),
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    const promise=runtime.submit('继续');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('running'));
    runtime.setModel({model:'haiku',effort:''});
    await promise;
    expect(sdk.queries[0].setModel).toBe('haiku');
  });
  it('keeps the active query model when saving a child setting for the next query',async()=>{
    let finish!:(value:unknown)=>void;
    sdk.messages=[
      new Promise(resolve=>{finish=resolve;}),
      {type:'result',subtype:'success',uuid:'result',session_id:session},
    ];
    const runtime=ensureClaudeRuntime(session,'/tmp',undefined,{model:'opus',effort:''});
    await runtime.submit('当前任务');
    await vi.waitFor(()=>expect(sdk.queries).toHaveLength(1));
    runtime.setModel({model:'haiku',effort:''},true);
    finish({type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,
      message:{id:'active-answer',model:'opus',content:[{type:'text',text:'完成'}]}});
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    expect(runtime.snapshot().messages.some(message=>message.error?.code==='model_mismatch')).toBe(false);
    expect(sdk.queries[0].setModel).toBeUndefined();
    expect(sdk.interrupts).toBe(0);
    sdk.messages=[{type:'result',subtype:'success',uuid:'next',session_id:session}];
    await runtime.submit('继续');
    await vi.waitFor(()=>expect(sdk.queries).toHaveLength(2));
    expect(sdk.queries[1].options).toMatchObject({model:'haiku',resume:session});
  });
  it('ignores a repeated completed SDK message with the same native ID',async()=>{
    const completed={type:'assistant',uuid:assistant,session_id:session,parent_tool_use_id:null,message:{id:'same-completion',content:[{type:'text',text:'只显示一次'}]}};
    sdk.messages=[completed,completed,{type:'result',subtype:'success',uuid:'019ff001-1212-7212-8212-121212121215',session_id:session}];
    const runtime=ensureClaudeRuntime(session,'/tmp');
    const frames:any[]=[];const stop=runtime.observe(frame=>frames.push(frame));
    await runtime.submit('继续');
    await vi.waitFor(()=>expect(runtime.runtime().state).toBe('idle'));
    stop();
    const messages=frames.at(-1).messages.filter((message:any)=>message.role==='assistant');
    expect(messages).toHaveLength(1);
    expect(messages[0].text).toBe('只显示一次');
  });
});
