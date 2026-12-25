import { afterEach, describe, expect, it, vi } from "vitest";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { parseClaudeMessage } from "../src/services/agents/claude/history.js";
import { conversationMessageId } from "../src/services/conversation-reader.js";
import { readConversation } from "../src/services/conversation-reader.js";
import { projectAttachmentDirectory } from "../src/services/attachment-storage.js";
import { rememberConversationAttachments } from "../src/services/conversation-attachments.js";
import { prepareBriefSend, parseBriefContext } from "../src/shared/conversation-brief.js";
import { createTestDatabase } from "./helpers/database.js";
import { getDb } from "../src/db/index.js";

const paths = vi.hoisted(() => ({ directory: "" }));
vi.mock("../src/services/agents/claude/archive.js", async () => ({
  ...(await vi.importActual("../src/services/agents/claude/archive.js")),
  resolveClaudeDir: () => paths.directory,
}));
afterEach(() => {
  if (paths.directory)
    rmSync(paths.directory, { recursive: true, force: true });
  paths.directory = "";
});

const record = (uuid: string, messageId: string, text: string) =>
  Buffer.from(
    JSON.stringify({
      type: "assistant",
      uuid,
      parentUuid: "user-turn",
      timestamp: "2026-11-08T10:00:00Z",
      message: {
        id: messageId,
        role: "assistant",
        stop_reason: "end_turn",
        content: [{ type: "text", text }],
      },
    }) + "\n",
  );

describe("Claude history identity", () => {
  it('reports a synthetic missing response once on resume without treating it as an answer', async () => {
    paths.directory = mkdtempSync(join(tmpdir(), 'claude-no-response-'));
    const native = '019ff001-1212-7212-8212-121212121212';
    const file = join(paths.directory, `${native}.jsonl`);
    const session = {cli_type:'claude', claude_session_id:native, codex_session_id:null, project_path:'/fixture'};
    const user = (uuid:string, content:string) => JSON.stringify({type:'user',uuid,message:{role:'user',content}})+'\n';
    const text = 'No response requested.';
    const marker = JSON.parse(record('placeholder','synthetic-id',text).toString());
    Object.assign(marker.message,{model:'<synthetic>',stop_reason:'stop_sequence'});
    writeFileSync(file,user('user-turn','Question'));
    const first = await readConversation(session);
    appendFileSync(file,JSON.stringify(marker)+'\n'+user('next','What happened?'));
    const delta = await readConversation(session,{after:first.messages[0].id});
    expect(delta.messages).toMatchObject([
      {role:'assistant',phase:'error',turn_id:'user-turn',error:{will_retry:false,code:'submission_unknown'}},
      {role:'user',text:'What happened?'},
    ]);
    expect(delta.messages[0].text).toContain('未收到回复');
    expect((await readConversation(session)).messages.slice(1)).toEqual(delta.messages);
    expect(parseClaudeMessage(record('real','real-id',text))?.message.phase).toBe('final');
    marker.message.content[0].text='Other internal record';
    expect(parseClaudeMessage(Buffer.from(JSON.stringify(marker)))).toBeNull();
  });
  it('omits native interruption markers from incremental and restored Claude messages', async () => {
    paths.directory = mkdtempSync(join(tmpdir(), 'claude-interruption-'));
    const native = '019ff001-1212-7212-8212-121212121212';
    const file = join(paths.directory, `${native}.jsonl`);
    const session = {cli_type:'claude', claude_session_id:native, codex_session_id:null, project_path:'/fixture'};
    const user = (uuid:string, content:unknown) => JSON.stringify({type:'user',uuid,message:{role:'user',content}})+'\n';
    const marker = '[Request interrupted by user]';
    const question = `What does ${marker} mean?`;
    writeFileSync(file, user('first','Start'));
    const first = await readConversation(session);
    appendFileSync(file, user('stop',[{type:'text',text:marker}]) +
      user('stop-tool','[Request interrupted by user for tool use]') + user('next',question));
    const delta = await readConversation(session,{after:first.messages[0].id});
    expect(delta.messages.map(item=>item.text)).toEqual([question]);
    const restored = await readConversation(session);
    expect(restored.messages.map(item=>item.text)).toEqual(['Start',question]);
    expect(parseClaudeMessage(record('reply','response',marker))?.message.text).toBe(marker);
    const human = {...JSON.parse(user('literal',marker)),promptSource:'user'};
    expect(parseClaudeMessage(Buffer.from(JSON.stringify(human)))?.message.text).toBe(marker);
  });

  it('reads saved first-request prompts after the first user input once, outside the dialogue', async () => {
    paths.directory = mkdtempSync(join(tmpdir(), 'claude-startup-'));
    const native = '019ff001-1212-7212-8212-121212121212';
    const session = { cli_type:'claude' as const, claude_session_id:native, codex_session_id:null, project_path:'/fixture' };
    const file = join(paths.directory, `${native}.jsonl`);
    const platform = '<octoally_tab_identity>\n平台内容\n</octoally_tab_identity>';
    const attachment = (type:string, content:string, fields = {}) => ({
      type:'attachment', sessionId:native, attachment:{type,...fields}, rendered:[{content}],
    });
    const skills = attachment('skill_listing','<system-reminder>技能</system-reminder>',{isInitial:true});
    const rows = [
      {type:'user',uuid:'first',message:{role:'user',content:'开始'}},
      attachment('environment','启动环境'),
      attachment('agent_listing_delta','可用助手',{isInitial:true}), skills, skills,
      attachment('model','模型'), attachment('date','日期'),
      attachment('instructions','项目规则',{files:[{type:'Project',content:'项目规则'}]}),
      attachment('instructions','私人规则',{files:[{type:'User',content:'私人规则'}]}),
      attachment('session_context','工作区状态',{context:{gitStatus:'工作区状态'}}),
      attachment('session_context','未授权',{context:{private:'未授权'}}),
      attachment('tool_result','工具结果'), attachment('skill_listing','后续技能',{isInitial:false}),
      {...attachment('environment','其他会话'),sessionId:'other'},
      {...attachment('environment','子会话'),isSidechain:true},
      attachment('prompt_snapshot','快照元数据',{systemPrompt:['基础说明','第二段',platform]}),
      {type:'api-request-shape',shape:{system:[{type:'text',text:'请求内部字段'}],tools:['工具定义']}},
      attachment('environment','后续环境'), attachment('prompt_snapshot','',{systemPrompt:['后续指令']}),
    ];
    writeFileSync(file, rows.map(row=>JSON.stringify(row)).join('\n')+'\n'+record('reply','response','完成'));
    const page = await readConversation(session,{includeContext:true});
    expect(page.startup_context?.map(item=>[item.startup_kind,item.text])).toEqual([
      ['environment','启动环境'], ['agents','可用助手'], ['skills',skills.rendered[0].content], ['model','模型'],
      ['date','日期'], ['project_rules','项目规则'], ['workspace','工作区状态'], ['system','基础说明\n\n第二段'],
    ]);
    expect(page.messages.map(item=>item.text)).toEqual(['开始','完成']);
    expect((await readConversation(session,{includeContext:true})).startup_context).toEqual(page.startup_context);
    expect(await readConversation(session,{includeContext:true,after:page.messages[0].id})).not.toHaveProperty('startup_context');
    expect(await readConversation(session)).not.toHaveProperty('startup_context');
  });

  it.each(['assistant','user','api-request'])('stops incomplete launch records at the next %s',async type=>{
    paths.directory = mkdtempSync(join(tmpdir(), 'claude-legacy-'));
    const native = '019ff001-1212-7212-8212-121212121212';
    const rows = [
      {type:'user',uuid:'first',message:{role:'user',content:'启动'}},
      {type:'attachment',attachment:{type:'prompt_snapshot',systemPrompt:[null,42]}},
      {type:'attachment',attachment:{type:'environment'},rendered:[{content:'环境'}]},
      {type,uuid:'next',message:{role:type,content:'下一条'}},
      {type:'attachment',attachment:{type:'prompt_snapshot',systemPrompt:['第二轮']}},
    ];
    writeFileSync(join(paths.directory,`${native}.jsonl`),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
    const page = await readConversation({cli_type:'claude',claude_session_id:native,codex_session_id:null,project_path:'/fixture'}, {includeContext:true});
    expect(page.startup_context?.map(item=>item.text)).toEqual(['环境']);
  });

  it('separates injected knowledge updates from the original user text', async () => {
    paths.directory = mkdtempSync(join(tmpdir(), 'claude-injected-'));
    const native = '019ff001-1212-7212-8212-121212121212';
    const update = '<octoally_knowledge_update>\n更新目录\n</octoally_knowledge_update>';
    writeFileSync(join(paths.directory, `${native}.jsonl`), JSON.stringify({type:'user',uuid:'input',message:{
      role:'user',content:[{type:'text',text:'我的问题'},{type:'text',text:update}],
    }})+'\n');
    const page = await readConversation({cli_type:'claude',claude_session_id:native,codex_session_id:null,project_path:'/fixture'}, {includeContext:true});
    expect(page.messages.map(item => item.text)).toEqual(['我的问题']);
    expect(page.startup_context).toEqual([]);
    expect(page.messages[0].injected_context).toEqual(update);
  });
  it("uses the API message ID shared by multiple JSONL records", () => {
    const first = parseClaudeMessage(
      record("record-one", "api-message-one", "回复"),
    );
    const mirror = parseClaudeMessage(
      record("record-two", "api-message-one", "回复"),
    );
    expect(first?.itemId).toBe("api-message-one");
    expect(mirror?.itemId).toBe("api-message-one");
    expect(conversationMessageId("", first!.message.role, first!.itemId)).toBe(
      conversationMessageId("", mirror!.message.role, mirror!.itemId),
    );
  });
  it("projects ordered text and tool blocks from persisted assistant messages", () => {
    const parsed = parseClaudeMessage(
      Buffer.from(
        JSON.stringify({
          type: "assistant",
          uuid: "record-with-tool",
          parentUuid: "user-turn",
          timestamp: "2026-11-08T10:00:00Z",
          message: {
            id: "api-message-tool",
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              { type: "text", text: "先检查。" },
              {
                type: "tool_use",
                id: "tool-use-1",
                name: "Bash",
                input: { command: "pwd" },
              },
            ],
          },
        }),
      ),
    );
    expect(parsed?.contentBlocks).toEqual([
      { type: "text", index: 0, text: "先检查。" },
      {
        type: "tool_use",
        index: 1,
        id: "tool-use-1",
        name: "Bash",
        input: { command: "pwd" },
        status: "completed",
      },
    ]);
  });
});

describe("Claude durable conversation projection", () => {
  it('keeps split reasoning with the same answer across incremental reads and cold history', async () => {
    paths.directory = mkdtempSync(join(tmpdir(), 'claude-reasoning-'));
    const native = '019ff001-1212-7212-8212-121212121212';
    const binding = {cli_type:'claude' as const, claude_session_id:native, codex_session_id:null, project_path:'/fixture'};
    const log = join(paths.directory, `${native}.jsonl`);
    const coldNative = '019ff001-1212-7212-8212-121212121213';
    const coldLog = join(paths.directory, `${coldNative}.jsonl`);
    const thinking = JSON.stringify({type:'assistant',uuid:'thought-record',parentUuid:'user-turn',message:{
      role:'assistant',id:'same-answer',stop_reason:'end_turn',content:[
        {type:'thinking',thinking:'核对第一项。',signature:'private-signature'},
        {type:'redacted_thinking',data:'private-encrypted-content'},
      ],
    }})+'\n';
    const answer = record('text-record', 'same-answer', '已完成。');
    writeFileSync(log, thinking);
    const pending = (await readConversation(binding)).messages[0];
    expect(pending).toMatchObject({phase:'commentary',text:'',content_blocks:[{type:'thinking',text:'核对第一项。'}]});

    const textOnly = record('other-record','other-answer','只有正文。');
    appendFileSync(log, Buffer.concat([answer, Buffer.from(thinking), textOnly]));
    writeFileSync(coldLog, Buffer.concat([Buffer.from(thinking), answer, Buffer.from(thinking), textOnly]));
    for (const page of [await readConversation(binding), await readConversation({...binding,claude_session_id:coldNative})]) {
      expect(page.messages).toHaveLength(2);
      expect(page.messages[0]).toMatchObject({id:pending.id,phase:'final',text:'已完成。',content_blocks:[
        {type:'text',text:'已完成。'}, {type:'thinking',text:'核对第一项。'},
      ]});
      expect(page.messages[1].content_blocks).toEqual([{type:'text',index:0,text:'只有正文。'}]);
      expect(JSON.stringify(page)).not.toMatch(/private-signature|private-encrypted-content/);
    }
  });
  it('restores embedded screenshots into brief context without matching by repeated text alone', async () => {
    const fixture=createTestDatabase();
    try {
      paths.directory=join(fixture.dir,'transcripts');mkdirSync(paths.directory);
      const project=join(fixture.dir,'project');mkdirSync(project);
      const sessionId='brief-session',nativeId='019ff001-1212-7212-8212-121212121212';
      getDb().prepare("INSERT INTO projects(id,name,path) VALUES('p','P',?)").run(project);
      getDb().prepare("INSERT INTO sessions(id,project_id,task,status,claude_session_id) VALUES(?,'p','Test','running',?)").run(sessionId,nativeId);
      const directory=projectAttachmentDirectory(project,true);
      const bytes=Buffer.from('screenshot');
      const image={kind:'image' as const,name:'screen.png',path:join(directory,'screen.png')};
      const other={kind:'image' as const,name:'other.png',path:join(directory,'other.png')};
      writeFileSync(image.path,bytes);writeFileSync(other.path,'different screenshot');
      rememberConversationAttachments(sessionId,'browser-screen','看图',[image],true);
      rememberConversationAttachments(sessionId,'browser-other','看图',[other],true);
      const content=[{type:'image',source:{type:'base64',data:bytes.toString('base64')}},{type:'text',text:'看图'}];
      writeFileSync(join(paths.directory,`${nativeId}.jsonl`),[
        {type:'user',uuid:'text-only',message:{role:'user',content:'看图'}},
        {type:'user',uuid:'image-input',message:{role:'user',content}},
      ].map(value=>JSON.stringify(value)+'\n').join(''));
      const page=await readConversation({id:sessionId,cli_type:'claude',claude_session_id:nativeId,codex_session_id:null,project_path:project});
      expect(page.messages[0]).not.toHaveProperty('attachments');
      expect(page.messages[1].attachments).toEqual([image]);
      const result=await prepareBriefSend(sessionId,nativeId,{input:'继续'},async()=>({...page,session_id:sessionId,native_id:nativeId}));
      expect(parseBriefContext(result.input)?.context.turns[1].attachments).toEqual([image]);
      expect(result.attachments).toBeUndefined();
      expect(result.input).not.toContain(bytes.toString('base64'));
    } finally { fixture.cleanup(); }
  });
  it("uses the generic bounded index and folds tool results into tool cards", async () => {
    paths.directory = mkdtempSync(join(tmpdir(), "claude-history-"));
    const native = "019ff001-1212-7212-8212-121212121212";
    const file = join(paths.directory, `${native}.jsonl`);
    const user = {
      type: "user",
      uuid: "user-record",
      parentUuid: null,
      timestamp: "2026-11-08T10:00:00Z",
      message: { role: "user", content: "检查项目" },
    };
    const assistant = {
      type: "assistant",
      uuid: "assistant-record",
      parentUuid: "user-record",
      timestamp: "2026-11-08T10:00:01Z",
      message: {
        id: "assistant-message",
        role: "assistant",
        stop_reason: "tool_use",
        usage: {
          input_tokens: 10,
          cache_read_input_tokens: 20,
          output_tokens: 3,
        },
        content: [
          { type: "text", text: "开始检查。" },
          {
            type: "tool_use",
            id: "tool-1",
            name: "Bash",
            input: { command: "pwd" },
          },
        ],
      },
    };
    const result = {
      type: "user",
      uuid: "result-record",
      parentUuid: "assistant-record",
      timestamp: "2026-11-08T10:00:02Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tool-1", content: "/workspace" },
        ],
      },
    };
    writeFileSync(
      file,
      [user, assistant, result]
        .map((value) => JSON.stringify(value))
        .join("\n") + "\n",
    );
    const page = await readConversation({
      cli_type: "claude",
      claude_session_id: native,
      codex_session_id: null,
      project_path: "/fixture",
    });
    expect(page.available).toBe(true);
    expect(page.messages.map((message) => message.text)).toEqual([
      "检查项目",
      "开始检查。",
    ]);
    expect(page.messages[1].content_blocks).toEqual([
      { type: "text", index: 0, text: "开始检查。" },
    ]);
    expect(page.messages[1].id).toBe(
      conversationMessageId("", "assistant", "assistant-message"),
    );
    expect(page.statistics).toEqual([
      expect.objectContaining({
        message_id: page.messages[1].id,
        turn_id: "user-record",
        requests: 1,
        tool_calls: 1,
        tokens: {
          input_tokens: 30,
          cached_input_tokens: 20,
          output_tokens: 3,
          reasoning_output_tokens: null,
          total_tokens: 33,
        },
      }),
    ]);
    expect(page.messages[1].statistics).toEqual(page.statistics![0]);
    appendFileSync(
      file,
      JSON.stringify({
        type: "assistant",
        uuid: "final-record",
        parentUuid: "result-record",
        timestamp: "2026-11-08T10:00:03Z",
        message: {
          id: "final-message",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "检查完成。" }],
        },
      }) + "\n",
    );
    const next = await readConversation(
      {
        cli_type: "claude",
        claude_session_id: native,
        codex_session_id: null,
        project_path: "/fixture",
      },
      { after: page.messages.at(-1)!.id },
    );
    expect(next.messages.map((message) => message.text)).toEqual([
      "检查完成。",
    ]);
  });
});
