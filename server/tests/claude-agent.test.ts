import * as host from '../src/services/agents/host.js';
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest';
import {appendFileSync,mkdtempSync,rmSync,writeFileSync} from 'fs';
import {join} from 'path';
import {tmpdir} from 'os';
import * as manager from '../src/services/session-manager.js';
import {readClaudeControls,readClaudeRuntime,readClaudeTelemetry,validateClaudeControls,applyClaudeControls,compactClaudeConversation,confirmedClaudeControls,saveClaudeSessionModelPreference} from '../src/services/agents/claude/controls.js';
import {ensureClaudeRuntime,releaseClaudeRuntime} from '../src/services/agents/claude/sdk-runtime.js';
import {readConversation} from '../src/services/conversation-reader.js';
import type {AgentContext} from '../src/services/agents/types.js';
import {createTestDatabase} from './helpers/database.js';
import {initModelPricing,pricingSources,refreshModelPricing} from '../src/services/agents/model-pricing.js';
import {createClaudeProvider,updateClaudeProvider} from '../src/services/agents/claude/providers.js';
vi.mock('fs/promises', async importOriginal => {
 const fs = await importOriginal<typeof import('fs/promises')>();
 return {...fs, open:vi.fn(fs.open)};
});
const paths=vi.hoisted(()=>({directory:''}));
vi.mock('../src/services/agents/claude/archive.js',async()=>({...await vi.importActual('../src/services/agents/claude/archive.js'),resolveClaudeDir:()=>paths.directory}));
const native='019ff001-1212-7212-8212-121212121212';
let context:AgentContext,database:ReturnType<typeof createTestDatabase>|undefined;
beforeEach(()=>{paths.directory=mkdtempSync(join(tmpdir(),'claude-adapter-'));context={session:{id:'claude-fixture',cli_type:'claude'},nativeId:native,projectPath:'/fixture'};});
afterEach(()=>{releaseClaudeRuntime(native);database?.cleanup();database=undefined;vi.restoreAllMocks();rmSync(paths.directory,{recursive:true,force:true});});
const record=(value:unknown)=>JSON.stringify(value)+'\n';
describe('Claude feature implementation without starting a CLI',()=>{
 it('only reuses a settled execution checkpoint while the native file is unchanged',async()=>{
  database=createTestDatabase();
  const {getAgent}=await import('../src/services/agents/index.js');
  const {closeDb,initDb}=await import('../src/db/index.js');
  const session={...context.session,project_path:context.projectPath};
  const indexed=()=>getAgent('claude').runtime.indexedExecution!(session,native);
  const path=join(paths.directory,native+'.jsonl');
  writeFileSync(path,record({type:'system',subtype:'turn_duration'}));
  expect((await readClaudeRuntime(context)).state).toBe('idle');
  closeDb();await initDb();
  expect(await indexed()).toBe('idle');
  appendFileSync(path,record({type:'user',message:{content:'next'}}));
  expect(await indexed()).toBeUndefined();
  expect((await readClaudeRuntime(context)).state).toBe('running');
  closeDb();await initDb();
  expect(await indexed()).toBeUndefined();
 });
 it.each([['controls',readClaudeControls],['telemetry',readClaudeTelemetry]] as const)('resolves the selected model window for %s on restore and updates',async(_,read)=>{
  database=createTestDatabase();
  const model='claude-sonnet-5-5';
  context.session.agent_environment_id='claude-provider:fixture';
  createClaudeProvider({id:'fixture',apiKey:'fixture',fields:{baseUrl:'https://gateway.example',
   models:['custom',model,'unknown'],defaultModel:'custom',modelCapabilities:JSON.stringify({custom:{context_window:128000}})}});
  saveClaudeSessionModelPreference(context,{model,effort:''});
  const path=join(paths.directory,`${native}.jsonl`);
  writeFileSync(path,record({type:'assistant',message:{id:'first',model,usage:{input_tokens:43000,output_tokens:340}}}));
  expect((await read(context)).usage).toMatchObject({last:{total_tokens:43340},window:1000000});
  saveClaudeSessionModelPreference(context,{model:'custom',effort:''});
  expect((await read(context)).usage?.window).toBe(128000);
  appendFileSync(path,record({type:'assistant',message:{id:'next',model:'custom',usage:{input_tokens:50000,output_tokens:100}}}));
  expect((await read(context)).usage).toMatchObject({last:{total_tokens:50100},window:128000});
  saveClaudeSessionModelPreference(context,{model:'unknown',effort:''});
  expect((await read(context)).usage?.window).toBeNull();
  updateClaudeProvider('fixture',{fields:{contextWindow:'200000'}});
  saveClaudeSessionModelPreference(context,{model,effort:''});
  expect((await read(context)).usage?.window).toBe(200000);
 });
 it('does not warm a previously settled Claude thread with a pending multimodal input or partial record', async () => {
  database = createTestDatabase();
  const runtime = ensureClaudeRuntime(native, '/fixture', undefined, undefined, true);
  vi.spyOn(runtime, 'needsPrewarm').mockReturnValue(true);
  const warm = vi.spyOn(runtime, 'prewarm').mockResolvedValue(undefined);
  const path = join(paths.directory, native+'.jsonl');
  const finished = record({type:'assistant', timestamp:'2026-11-04T00:59:00Z',message:{stop_reason:'end_turn'}});
  const pending = record({type:'user',timestamp:'2026-11-04T01:00:00Z',message:{content:[{type:'text',text:'next'}]}});
  const {getAgent} = await import('../src/services/agents/index.js');
  const hint = () => getAgent('claude').lifecycle.warmInput!(context, () => true);
  await hint();
  writeFileSync(path, finished + pending.slice(0, 12));
  await hint();
  writeFileSync(path, finished + pending);
  await hint();
  writeFileSync(path, finished + '{bad record}\n');
  await hint();
  writeFileSync(path, finished + record({type:'user',message:{content:'x'.repeat(525000)}}));
  await hint();
  expect(warm).not.toHaveBeenCalled();
  writeFileSync(path, finished);
  await hint();
  expect(warm).toHaveBeenCalledTimes(1);
 });
 it('checks unchanged usage without reopening history and detects replacement and removal',async()=>{
  const {open}=await import('fs/promises');
  const {renameSync}=await import('fs');
  const path=join(paths.directory,native+'.jsonl');
  const row=(count:number)=>record({type:'assistant',message:{id:'same',usage:{input_tokens:count,output_tokens:5}}});
  writeFileSync(path,row(4));
  expect((await readClaudeTelemetry(context)).usage?.last.total_tokens).toBe(9);
  vi.mocked(open).mockClear();
  expect((await readClaudeTelemetry(context)).usage?.last.total_tokens).toBe(9);
  expect(open).not.toHaveBeenCalledWith(path,'r');
  writeFileSync(path+'.next',row(8));
  renameSync(path+'.next',path);
  expect((await readClaudeTelemetry(context)).usage?.last.total_tokens).toBe(13);
  rmSync(path);
  expect((await readClaudeTelemetry(context)).usage).toBeNull();
 });
 it('counts a split request once across incremental telemetry reads',async()=>{
  const path=join(paths.directory,`${native}.jsonl`);
  const row=(id:string,output:number)=>record({type:'assistant',message:{id,usage:{input_tokens:4,cache_read_input_tokens:100,output_tokens:output}}});
  writeFileSync(path,row('same',5));
  expect((await readClaudeTelemetry(context)).usage?.total.total_tokens).toBe(109);
  appendFileSync(path,row('same',10)+row('same',10));
  expect((await readClaudeTelemetry(context)).usage?.total.total_tokens).toBe(114);
  appendFileSync(path,row('other',10));
  expect((await readClaudeTelemetry(context)).usage?.total.total_tokens).toBe(228);
 });
 it.each([['https://api.anthropic.com',false],['https://gateway.example',true]])('exposes official model information for %s with the correct pricing scope',async(baseUrl,referenceOnly)=>{
  database=createTestDatabase();
  initModelPricing();
  const pricing='| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |\n| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok<sup>2</sup> | $10 / MTok |';
  await refreshModelPricing(vi.fn(async url=>String(url)===pricingSources.claude?new Response(pricing):new Response(null,{status:404})));
  createClaudeProvider({id:'fixture',apiKey:'fixture',fields:{baseUrl,models:['claude-sonnet-5-5[1m]','unlisted-model'],modelRateMultipliers:['claude-sonnet-5-5[1m]=1.2']}});
  const controls=await readClaudeControls({...context,session:{...context.session,agent_environment_id:'claude-provider:fixture'}});
  expect(controls.models[0]).toMatchObject({release_date:'2026-09-28',api_pricing:{reference_only:referenceOnly,currency:'USD',bands:[{rates:{input:2,cached:0.1,output:10,cache_write_5m:2.5,cache_write_1h:4}}]}});
  expect(controls.models[0].api_pricing?.provider_multiplier).toBe(referenceOnly?1.2:1);
  expect(controls.models[1].api_pricing).toBeUndefined();
 });
 it('reads real model and usage, handles partial records and native compaction completion without scanning processes for telemetry',async()=>{
  const live=vi.spyOn(host,'isManagedAgentActive').mockReturnValue(false);
  const path=join(paths.directory,`${native}.jsonl`),timestamp='2026-11-04T01:00:00Z';
  writeFileSync(path,record({type:'assistant',timestamp,message:{model:'claude-fixture',stop_reason:'end_turn',usage:{input_tokens:10,cache_read_input_tokens:20,cache_creation_input_tokens:5,output_tokens:3}}}));
  const usage=await readClaudeTelemetry(context);expect(usage.usage?.last.total_tokens).toBe(38);expect(usage.usage?.total.total_tokens).toBe(38);expect(live).not.toHaveBeenCalled();
  const controls=await readClaudeControls(context);expect(controls).toMatchObject({model:'claude-fixture',loaded:false});expect(confirmedClaudeControls(context,{model:'claude-fixture',effort:''},controls,'2026-11-04T00:59:00Z')).toBe(true);expect(confirmedClaudeControls(context,{model:'claude-fixture',effort:''},controls,'2026-11-04T01:01:00Z')).toBe(false);
  const compact=record({type:'system',subtype:'compact_boundary',uuid:'compact-fixture',timestamp,compactMetadata:{preTokens:100,postTokens:20,durationMs:5000}});
  appendFileSync(path,compact.slice(0,30));expect((await readClaudeRuntime(context)).compaction).toBeNull();
  appendFileSync(path,compact.slice(30));expect((await readClaudeRuntime(context)).compaction).toMatchObject({id:'compact-fixture',status:'completed',completed_at:timestamp});
  const projected=await readConversation({...context.session,project_path:context.projectPath,claude_session_id:native,cli_type:'claude'},{limit:10});
  const summary=projected.messages.find(message=>message.presentation==='compaction_summary');
  expect(summary).toMatchObject({role:'assistant',phase:'commentary',compaction:{before_tokens:100,after_tokens:20}});
  expect(summary?.compaction?.before_window).toBeUndefined();
  expect(summary?.compaction?.after_window).toBeUndefined();
 });
 it('verifies an open Claude turn against the managed host',async()=>{
  const live=vi.spyOn(host,'isManagedAgentActive').mockReturnValue(false);
  writeFileSync(join(paths.directory,`${native}.jsonl`),record({
    type:'user',timestamp:'2026-11-04T01:00:00Z',message:{content:'Inspect the fixture'},
  }));
  const verified={...context,verifyProcess:true};
  expect((await readClaudeRuntime(verified)).state).toBe('unknown');
  live.mockReturnValue(true);
  expect((await readClaudeRuntime(verified)).state).toBe('running');
 });
 it('accumulates provider-reported Claude usage while retaining the latest request for context occupancy',async()=>{
  const path=join(paths.directory,`${native}.jsonl`);
  const assistant=(input:number,read:number,write:number,output:number)=>record({type:'assistant',timestamp:'2026-11-04T01:00:00Z',message:{model:'claude-fixture',stop_reason:'end_turn',usage:{input_tokens:input,cache_read_input_tokens:read,cache_creation_input_tokens:write,output_tokens:output}}});
  writeFileSync(path,assistant(10,20,5,3)+assistant(4,6,2,8));
  const value=await readClaudeTelemetry(context);
  expect(value.usage).toMatchObject({
   last:{total_tokens:20,input_tokens:12,cached_input_tokens:6,output_tokens:8},
   total:{total_tokens:58,input_tokens:47,cached_input_tokens:26,output_tokens:11},
   window:null,
  });
 });
 it('projects native assistant usage into the public conversation message',async()=>{
  const path=join(paths.directory,`${native}.jsonl`);
  writeFileSync(path,record({type:'user',uuid:'user-usage',timestamp:'2026-11-04T00:59:00Z',message:{role:'user',content:'Run'}})+record({type:'assistant',uuid:'assistant-usage',parentUuid:'user-usage',timestamp:'2026-11-04T01:00:00Z',message:{id:'assistant-usage',role:'assistant',model:'claude-fixture',stop_reason:'end_turn',content:[{type:'text',text:'Done'}],usage:{input_tokens:12,cache_read_input_tokens:6,cache_creation_input_tokens:2,output_tokens:8}}}));
  const value=await readConversation({...context.session,project_path:context.projectPath,claude_session_id:native,cli_type:'claude'},{limit:10});
  expect(value.messages.find(message=>message.role==='assistant')?.usage).toMatchObject({
    input_tokens:20,cached_input_tokens:6,output_tokens:8,total_tokens:28,
  });
 });
 it('validates model aliases and updates the managed runtime without terminal input',async()=>{
  ensureClaudeRuntime(native,'/fixture');
  await expect(validateClaudeControls(context,{model:'sonnet; arbitrary command',effort:''})).rejects.toThrow('Claude 支持的模型');
  const settings=await validateClaudeControls(context,{model:'sonnet',effort:''});
  const changed=await applyClaudeControls(context,settings);
  expect(changed).toMatchObject({model:'sonnet',pending:false});
 });
 it('runs manual compaction through the managed SDK without sending terminal commands',async()=>{
  ensureClaudeRuntime(native,'/fixture');
  await compactClaudeConversation(context);
 releaseClaudeRuntime(native);
 });
 it('keeps each session model preference independently across runtime recovery',async()=>{
  database=createTestDatabase();
  const first={...context,session:{...context.session,id:'session-a'}};
  const second={...context,session:{...context.session,id:'session-b'}};
  const {saveClaudeSessionModelPreference,readClaudeSessionModelPreference}=await import('../src/services/agents/claude/controls.js');
  saveClaudeSessionModelPreference(first,{model:'model-a',effort:''});
  saveClaudeSessionModelPreference(second,{model:'model-b',effort:''});
  expect(readClaudeSessionModelPreference(first)?.model).toBe('model-a');
  expect(readClaudeSessionModelPreference(second)?.model).toBe('model-b');
  database.cleanup();
  database=undefined;
 });
 it('restores the prior model setting if preparing a fresh conversation fails',async()=>{
  database=createTestDatabase();
  const {captureClaudeFreshRollback,saveClaudeSessionModelPreference,readClaudeSessionModelPreference}=await import('../src/services/agents/claude/controls.js');
  saveClaudeSessionModelPreference(context,{model:'old-model',effort:''});
  const rollback=captureClaudeFreshRollback(context);
  saveClaudeSessionModelPreference(context,{model:'new-model',effort:''});rollback();
  expect(readClaudeSessionModelPreference(context)?.model).toBe('old-model');
 });
 it('prepares a fresh Claude session using the selected target provider and model',async()=>{
  database=createTestDatabase();
  const {createClaudeProvider}=await import('../src/services/agents/claude/providers.js');
  createClaudeProvider({id:'brief-target',name:'Brief target',kind:'anthropic-compatible',apiKey:'fixture-secret',fields:{baseUrl:'https://fixture.invalid',models:['model-a','model-b'],defaultModel:'model-a'}});
  const {getAgent}=await import('../src/services/agents/index.js');
  const lifecycle=getAgent('claude').lifecycle;
  await expect(lifecycle.prepareFreshInEnvironment!(context,'claude-provider:brief-target',{model:'missing',effort:''})).rejects.toThrow('目标账号不支持所选模型');
  const fresh=await lifecycle.prepareFreshInEnvironment!(context,'claude-provider:brief-target',{model:'model-b',effort:''});
  try{expect(fresh).not.toBe(native);expect((await import('../src/services/agents/claude/controls.js')).readClaudeSessionModelPreference(context)).toMatchObject({model:'model-b'});}
  finally{releaseClaudeRuntime(fresh);}
 });
});

it('uses the effective source catalog window on Claude launch, control reads, live updates and model switches', async () => {
  database = createTestDatabase();
  const {updateAgentManagement} = await import('../src/services/agents/management-store.js');
  const {claudeProviderEnvironment, claudeRuntimeProvider} = await import('../src/services/agents/claude/providers.js');
  const catalog = join(paths.directory, 'catalog.json');
  vi.stubEnv('CODEX_HOME', paths.directory);
  try {
    writeFileSync(join(paths.directory, 'config.toml'), `model_provider = "fixture"\nmodel_catalog_json = "${catalog}"\n[model_providers.fixture]\nbase_url = "https://example.test"\nenv_key = "FIXTURE"\n`);
    writeFileSync(catalog, JSON.stringify({models:[
      {slug:'model-a',context_window:250000,max_context_window:1050000,effective_context_window_percent:95},
      {slug:'model-b',context_window:128000,effective_context_window_percent:90},
    ]}));
    updateAgentManagement('codex', current => ({...current,providers:[{
      id:'native',name:'Fixture',kind:'native',enabled:true,fields:{baseUrl:'https://example.test',models:['model-a','model-b'],
        modelCapabilities:JSON.stringify({'model-a':{context_window:1050000}}),
        modelContextOverrides:JSON.stringify({'model-b':{context_window:100000}})},
    }]}));
    const {migrateApiWindows} = await import('../src/services/agents/codex/management.js');
    await migrateApiWindows();
    context.session.agent_environment_id='claude-provider:_codex_native';
    const provider=claudeRuntimeProvider(context.session);
    const file=join(paths.directory,`${native}.jsonl`);
    const usage={input_tokens:4425,cache_read_input_tokens:24000,output_tokens:643,output_tokens_details:{thinking_tokens:13}};
    writeFileSync(file,record({type:'assistant',message:{id:'first',model:'model-a',usage}}));
    for(const [model,window] of [['model-a',250000],['model-b',100000]] as const){
      saveClaudeSessionModelPreference(context,{model,effort:''});
      expect((await claudeProviderEnvironment(provider,model))?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe(String(window));
      const controls=await readClaudeControls(context);
      expect(controls.models.find(item=>item.model===model)?.context_window).toBe(window);
      expect(controls.usage).toMatchObject({window,last:{total_tokens:29068,reasoning_output_tokens:13}});
      expect((await readClaudeTelemetry(context)).usage).toEqual(controls.usage);
    }
    writeFileSync(join(paths.directory, 'config.toml'), `model_context_window = 200_000\nmodel_catalog_json = "${catalog}"\n`);
    await migrateApiWindows();
    expect((await claudeProviderEnvironment(provider,'model-a'))?.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('250000');
  } finally {vi.unstubAllEnvs();}
});
