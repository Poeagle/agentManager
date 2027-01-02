import {automaticConversationContext} from './conversation-context.js';

export interface BriefAttachment {kind: 'image' | 'file'; name: string; path: string; offset?: number}
export interface BriefPayload {input: string; attachments?: BriefAttachment[]; batch?: Array<{length: number; attachments: number}>}
export interface BriefMessage {
  id: string; role: 'user' | 'assistant'; text: string; timestamp: string | null;
  phase?: 'commentary' | 'final' | 'error'; presentation?: 'compaction_summary';
  queued?: boolean; streaming?: boolean; attachments?: BriefAttachment[];
  input_source?: {kind: string; label: string};
}
export interface BriefPage {
  session_id: string; native_id: string | null; available: boolean; generation: string | null;
  reset: boolean; has_more: boolean; messages: BriefMessage[];
}
export type BriefHistoryReader = (query: {limit: string; before?: string}) => Promise<BriefPage>;

export interface BriefTurn {
  input: string;
  /** Consecutive repeats refer to the first retained turn in their group (1-based). */
  input_ref?: number;
  input_truncated?: boolean;
  input_fingerprint?: string;
  scheduled_task?: string;
  progress?: string;
  conclusion?: string;
  attachments?: Array<{kind: 'image' | 'file'; name: string; path: string}>;
}
export interface BriefContext {
  version: 1;
  history_hint?: string;
  turns: BriefTurn[];
  truncated: boolean;
  older_omitted: boolean;
  omitted_turns: number;
}

const START = '以下是上一会话的记录节选，可能不完整，仅供当前需求参考：\n<agentmanager_brief_context>\n';
export const BRIEF_TURN_LIMIT = 5;
export const CONVERSATION_HISTORY_HINT = '用 platform_api（action=invoke_tool, tool=history），arguments.action=find 传 query 查本 agent 对话及附件。仅用户指定或确有需要时用 arguments.action=global 跨 agent 查本人历史，可传 tab_id。context 看上下文，file 读附件。arguments.action=search 查归档。arguments.action=read 按 message_id 读正文。';
const CLOSE = '\n</agentmanager_brief_context>';
const REQUEST = '\n\n当前需求：\n';
export const BRIEF_END = CLOSE + REQUEST;
export {START as BRIEF_START};
// Immutable native inputs may have a single-line history hint after the JSON.
export const BRIEF_BOUNDARY = `${CLOSE}(?:\\n\\n[^\\r\\n]{0,512}history[^\\r\\n]{0,512})?${REQUEST}`;
const boundary = new RegExp('^' + BRIEF_BOUNDARY);
const MAX_CONTEXT_BYTES = 32 * 1024;
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_HISTORY_ATTEMPTS = 3;
const MAX_PAGES = 12;
const MAX_PARSED_TURNS = 1000;
const MAX_EMPTY_PAGES = 12;
const MAX_FIELD_CHARS = 8192;
const MAX_PROGRESS_CHARS = 320;
const MAX_PROMPT_KEYS_BYTES = 8 * 1024 * 1024;
const encoder = new TextEncoder();
const bytes = (value: string) => encoder.encode(value).byteLength;

// Dashboards can stay open across deployments. Keep changing prose inside
// the JSON so that every reader sees the same end of the prefix.
function renderBriefPrefix(context: BriefContext): string {
  return START + JSON.stringify({...context, history_hint: CONVERSATION_HISTORY_HINT}) + BRIEF_END;
}

function excerpt(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const chars = Array.from(value);
  if (chars.length <= limit) return value;
  const head = Math.ceil(limit * 0.7), tail = limit - head;
  return chars.slice(0, head).join('') + '\n…[已截取]…\n' + (tail ? chars.slice(-tail).join('') : '');
}

/** The JSON wrapper is part of the native user message; this only changes its presentation. */
export function parseBriefContext(text: string): {context: BriefContext; input: string; prefixLength: number} | null {
  if (!text.startsWith(START)) return null;
  const end = text.indexOf(CLOSE, START.length);
  if (end < 0 || bytes(text.slice(0, end)) > MAX_CONTEXT_BYTES) return null;
  const ending = boundary.exec(text.slice(end, end + 1200))?.[0];
  if (!ending) return null;
  try {
    const value: unknown = JSON.parse(text.slice(START.length, end));
    if (!value || typeof value !== 'object') return null;
    const context = value as BriefContext;
    if (context.version !== 1 || !Array.isArray(context.turns) || context.turns.length > MAX_PARSED_TURNS ||
        (context.history_hint !== undefined && typeof context.history_hint !== 'string') ||
        typeof context.truncated !== 'boolean' || typeof context.older_omitted !== 'boolean' ||
        !Number.isSafeInteger(context.omitted_turns) || context.omitted_turns < 0 ||
        context.turns.some((turn, index) => !turn || typeof turn.input !== 'string' ||
          (turn.scheduled_task !== undefined && (typeof turn.scheduled_task !== 'string' || !turn.scheduled_task || turn.scheduled_task.length > 120)) ||
          (turn.input_truncated !== undefined && typeof turn.input_truncated !== 'boolean') ||
          (turn.input_fingerprint !== undefined && (turn.input_truncated !== true || turn.input_ref !== undefined ||
            typeof turn.input_fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(turn.input_fingerprint))) ||
          (turn.input_ref !== undefined && (!Number.isSafeInteger(turn.input_ref) || turn.input_ref < 1 || turn.input_ref > index ||
            context.turns[turn.input_ref - 1]?.scheduled_task !== turn.scheduled_task ||
            !context.turns[turn.input_ref - 1]?.input || context.turns[turn.input_ref - 1]?.input_ref !== undefined ||
            (turn.input !== '' && (!turn.scheduled_task || turn.input !== `同第 ${turn.input_ref} 轮定时任务提示词`)))) ||
          (turn.progress !== undefined && typeof turn.progress !== 'string') ||
          (turn.conclusion !== undefined && typeof turn.conclusion !== 'string') ||
          (turn.attachments !== undefined && (!Array.isArray(turn.attachments) || turn.attachments.length > 8 ||
            turn.attachments.some(a => !a || !['image','file'].includes(a.kind) || typeof a.name !== 'string' || typeof a.path !== 'string'))))) return null;
    const prefixLength = end + ending.length;
    return {context, input: text.slice(prefixLength), prefixLength};
  } catch { return null; }
}

// Only remove a completed prefix. Keeping a contiguous suffix preserves chronology,
// references and unfinished work. Uncertain continuations use the original bytes.
const dependsOnHistory = /上(?:次|一|面|述|文)|刚才|之前|原来|前面|继续|接着|照旧|同样|沿用|按照|你的|该(?:方案|问题)|那(?:个|些|么)|这(?:个|些|份|次)|\b(?:previous|above|earlier|again|that|same|continue|those|it)\b/i;
const openWork = /待(?:处理|确认|办|验收|授权|解决)|尚未|未(?:完成|通过|解决|部署|验收|修复)|仍(?:需|有)|等待|失败|阻塞|请确认|是否|需要你|[?？]\s*$|\b(?:pending|blocked|awaiting|incomplete|unresolved|failed|unfinished)\b/i;

function topicTerms(input: string) {
  // Match concrete identifiers and Han trigrams, ignoring routine request verbs.
  const words = new Set<string>();
  for (const [part] of input.toLowerCase().matchAll(/[a-z0-9][a-z0-9_-]{3,}|\p{Script=Han}{3,}/gu)) {
    if (/^[a-z0-9]/.test(part)) {
      if (!/^(please|could|would|what|with|from|about|this|have|help|check|investigate)$/.test(part)) words.add(part);
    } else {
      for (let i = 0; i <= part.length - 3; i++) words.add(part.slice(i, i+3));
    }
  }
  return words;
}

function selectBrief(payload: BriefPayload, context: BriefContext, original: string) {
  const {turns} = context;
  const query = payload.input.trim();
  if (!query || query.length > 1024 || context.truncated || turns.length > BRIEF_TURN_LIMIT ||
    turns.some(t => t.scheduled_task || t.input_ref || t.input_truncated) || (payload.batch?.length ?? 0) > 1) return original;

  const separate = /^(?:新话题|换个?话题|另一个问题|独立任务|new (?:topic|task)\b|unrelated question\b)/i.test(query);
  const imageTask = !!payload.attachments?.length && /^(?:请|帮我|这个|这张图|你|看看|分析|调研|研究|解读|一下|下|[，。？！\s?])*(?:调研|分析|解读|研究)(?:一下|下)?[。？！\s?]*$/.test(query);
  if (!imageTask && dependsOnHistory.test(query)) return original;
  const terms = topicTerms(query);
  const match = (turn: BriefTurn) => {
    const text = [turn.input, turn.conclusion, ...(turn.attachments ?? []).map(a=>a.name)].join(' ').toLowerCase();
    return [...terms].some(term => text.includes(term));
  };
  let start = turns.findIndex(t => !t.conclusion || openWork.test(t.conclusion) || match(t));
  if (start < 0) {
    if (separate) start = turns.length;
    else if (imageTask && original.length > 1600) start = turns.length - 1;
    else if (query.length >= 12 && /^(?:请|帮我|麻烦)?(?:调研|分析|设计|编写|撰写|实现|制作|生成|研究|比较|解释|调查|research |write |design |implement |compare )/i.test(query)) {
      // A self-contained request with no lexical overlap may still be related.
      // Keep the questions and result excerpts as cues for archive lookups.
      const compact = turns.map(turn => ({...turn, conclusion:excerpt(turn.conclusion!, 240)}));
      if (!compact.some((t,i)=>t.conclusion !== turns[i].conclusion)) return original;
      const preview = renderBriefPrefix({...context,turns:compact,truncated:true});
      return bytes(preview) < bytes(original) ? preview : original;
    } else return original;
  }
  while (start > 0 && start < turns.length && dependsOnHistory.test(turns[start].input)) start--;
  if (start <= 0 && !imageTask) return original;
  const kept = turns.slice(start);
  let clipped = false;
  if (imageTask && kept.length === 1 && kept[0].conclusion && !openWork.test(kept[0].conclusion) && !match(kept[0])) {
    const conclusion = excerpt(kept[0].conclusion, 320);
    clipped = conclusion !== kept[0].conclusion;
    kept[0] = {...kept[0], conclusion};
  }
  const result: BriefContext = {...context, turns: kept, omitted_turns: context.omitted_turns + start, truncated: clipped};
  const selected = renderBriefPrefix(result);
  return bytes(selected) < bytes(original) ? selected : original;
}

export function prependBriefPayload(payload: BriefPayload, prefix: string): BriefPayload {
  const parsed = parseBriefContext(prefix);
  if (!parsed || parsed.input || parsed.prefixLength !== prefix.length) throw Error('保存的简要历史无法读取，请检查原会话。');
  prefix = selectBrief(payload, parsed.context, prefix);
  if (bytes(prefix + payload.input) > MAX_INPUT_BYTES) throw Error('当前草稿过长，无法携带简要历史；请缩短草稿后重试。');
  return {
    input: prefix + payload.input,
    ...(payload.attachments ? {attachments: payload.attachments.map(item => ({...item, ...(item.offset === undefined ? {} : {offset: item.offset + prefix.length})}))} : {}),
    ...(payload.batch ? {batch: payload.batch.map((part, index) => index ? part : {...part, length: part.length + prefix.length})} : {}),
  };
}

type CollectedMessage = BriefMessage & {promptKey?: number; inputClipped?: boolean; inputFingerprint?: string};
type CollectedTurn = BriefTurn & {promptKey?: number};
type PromptKey = (label: string, input: string, fingerprint?: string) => number | undefined;

async function inputFingerprint(input: string): Promise<string | undefined> {
  if (input.length > 100_000 || !globalThis.crypto?.subtle) return;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(input));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

async function historyTurns(messages: CollectedMessage[], promptKey: PromptKey, freshKey: () => number) {
  const turns: CollectedTurn[] = [];
  let current: CollectedTurn | undefined, truncated = false, olderOmitted = false;
  for (const message of messages) {
    if (message.queued || message.streaming || message.phase === 'error') continue;
    if (message.role === 'user') {
      const prior = parseBriefContext(message.text);
      if (prior) {
        const previous: CollectedTurn[] = [];
        for (const turn of prior.context.turns) {
          const original = turn.input_ref ? previous[turn.input_ref - 1] : undefined;
          const input = original?.input ?? turn.input;
          const inputTruncated = original?.input_truncated || turn.input_truncated;
          const fingerprint = original?.input_fingerprint ?? turn.input_fingerprint ??
            (!inputTruncated && input.trim() ? await inputFingerprint(input) : undefined);
          const key = original?.promptKey ?? (input.trim()
            ? inputTruncated && !fingerprint ? freshKey() : promptKey(turn.scheduled_task ?? '', input, fingerprint)
            : undefined);
          previous.push({input, ...(turn.scheduled_task ? {scheduled_task: turn.scheduled_task} : {}),
            ...(inputTruncated ? {input_truncated: true} : {}), ...(key === undefined ? {} : {promptKey: key}),
            ...(fingerprint ? {input_fingerprint: fingerprint} : {}),
            ...(turn.progress ? {progress: turn.progress} : {}), ...(turn.conclusion ? {conclusion: turn.conclusion} : {}),
            ...(turn.attachments?.length ? {attachments: turn.attachments} : {})});
        }
        turns.push(...previous);
        truncated ||= prior.context.truncated;
        olderOmitted ||= prior.context.older_omitted || prior.context.omitted_turns > 0;
      }
      const input = prior ? prior.input : message.text;
      const attachments = message.attachments?.slice(0, 8).map(({kind,name,path}) => ({
        kind, name: excerpt(name, 255), path: excerpt(path, 1024),
      }));
      if (!input.trim() && !attachments?.length) continue;
      const clipped = excerpt(input, MAX_FIELD_CHARS);
      truncated ||= clipped !== input;
      const label = message.input_source?.kind === 'scheduled' && message.input_source.label && message.input_source.label.length <= 120
        ? message.input_source.label : undefined;
      current = {input: clipped, ...(label ? {scheduled_task: label} : {}),
        ...(message.inputClipped || clipped !== input ? {input_truncated: true} : {}),
        ...(message.promptKey === undefined ? {} : {promptKey: message.promptKey}),
        ...(message.inputFingerprint ? {input_fingerprint: message.inputFingerprint} : {}),
        ...(attachments?.length ? {attachments} : {})};
      turns.push(current);
    } else if (current && message.text.trim()) {
      if (message.phase !== 'final') {
        // Keep one short, visible progress message; tool output and thinking are not copied.
        current.progress = excerpt(message.text, MAX_PROGRESS_CHARS);
        truncated ||= current.progress !== message.text;
      } else {
        const clipped = excerpt(message.text, MAX_FIELD_CHARS);
        truncated ||= clipped !== message.text;
        current.conclusion = clipped;
      }
    }
  }
  return {turns, truncated, olderOmitted};
}

function makePrefix(turns: CollectedTurn[], inheritedTruncation: boolean, olderOmitted: boolean, draftBytes: number): string {
  const budget = Math.min(MAX_CONTEXT_BYTES, MAX_INPUT_BYTES - draftBytes);
  if (budget < 512) throw Error('当前草稿过长，无法携带简要历史；请缩短草稿后重试。');
  let omitted = Math.max(0, turns.length - BRIEF_TURN_LIMIT);
  const render = (limit: number) => {
    let truncated = inheritedTruncation;
    let precedingKey:number|undefined,groupStart=0;
    const selected = turns.slice(omitted).map((turn, index) => {
      const input = excerpt(turn.input, limit), conclusion = turn.conclusion === undefined ? undefined : excerpt(turn.conclusion, limit);
      const progress = turn.progress === undefined ? undefined : excerpt(turn.progress, Math.min(limit, MAX_PROGRESS_CHARS));
      truncated ||= input !== turn.input || conclusion !== turn.conclusion || progress !== turn.progress;
      const attachments = turn.attachments?.map(item => {
        const name = excerpt(item.name, Math.max(32, limit)), path = excerpt(item.path, Math.max(64, limit * 2));
        truncated ||= name !== item.name || path !== item.path;
        return {...item,name,path};
      });
      const inputRef = turn.promptKey!==undefined&&turn.promptKey===precedingKey ? groupStart : undefined;
      const inputTruncated = inputRef === undefined && (turn.input_truncated || input !== turn.input);
      if(inputRef===undefined)groupStart=index+1;
      precedingKey=turn.promptKey;
      return {input: inputRef === undefined ? input : '',
        ...(inputRef === undefined ? {} : {input_ref: inputRef}),
        ...(turn.scheduled_task ? {scheduled_task:turn.scheduled_task} : {}),
        ...(inputTruncated ? {input_truncated: true, ...(turn.input_fingerprint ? {input_fingerprint:turn.input_fingerprint} : {})} : {}),
        ...(progress ? {progress} : {}), ...(conclusion ? {conclusion} : {}), ...(attachments?.length ? {attachments} : {})};
    });
    const context: BriefContext = {version: 1, turns: selected, truncated, older_omitted: olderOmitted, omitted_turns: omitted};
    return renderBriefPrefix(context);
  };
  const full = render(MAX_FIELD_CHARS);
  if (bytes(full) <= budget) return full;
  if (bytes(render(32)) > budget) {
    let first = omitted, last = turns.length;
    while (first < last) {
      const middle = Math.floor((first + last) / 2);
      omitted = middle;
      if (bytes(render(32)) <= budget) last = middle;
      else first = middle + 1;
    }
    omitted = first;
  }
  if (omitted === turns.length) throw Error('当前草稿过长，无法携带简要历史；请缩短草稿后重试。');
  let low = 32, high = MAX_FIELD_CHARS;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (bytes(render(middle)) <= budget) low = middle;
    else high = middle - 1;
  }
  return render(low);
}

/** Read existing paginated history only. Never start an Agent turn to summarize. */
export async function prepareBriefSend(sessionId: string, nativeId: string, payload: BriefPayload, readPage: BriefHistoryReader, options?: {allowEmpty?: boolean}): Promise<BriefPayload> {
  const prefix = await prepareBriefPrefix(sessionId, nativeId, bytes(payload.input), readPage, options);
  return prefix ? prependBriefPayload(payload, prefix) : payload;
}

export async function prepareBriefPrefix(sessionId: string, nativeId: string, draftBytes: number, readPage: BriefHistoryReader, options?: {allowEmpty?: boolean}): Promise<string> {
  for (let attempt = 0; attempt < MAX_HISTORY_ATTEMPTS; attempt++) {
    const prefix = await prepareBriefFromHistory(sessionId, nativeId, draftBytes, readPage, options?.allowEmpty);
    if (prefix !== null) return prefix;
  }
  throw Error('会话历史持续变化，暂时无法完成简要压缩，消息尚未发送。');
}

async function prepareBriefFromHistory(sessionId: string, nativeId: string, draftBytes: number, readPage: BriefHistoryReader, allowEmpty?: boolean): Promise<string | null> {
  let before: string | undefined, generation: string | null | undefined, olderOmitted = false, collectedTruncation = false;
  let visibleTurns = 0;
  const pages: CollectedMessage[][] = [], cursors = new Set<string>();
  // Compare original text before clipping. Persist the fingerprint of excerpts
  // so a later compression can recognize the same full prompt.
  // When it fills, keep remaining prompts independently rather than guessing.
  const promptKeys = new Map<string, number>();
  let nextKey = 0, promptKeysBytes = 0;
  const freshKey = () => ++nextKey;
  const promptKey: PromptKey = (label, input, fingerprint) => {
    // Keep exact comparison bounded even if a native input exceeds platform limits.
    if (input.length > 100_000) return undefined;
    const key = JSON.stringify(fingerprint ? [label, fingerprint, 'sha256'] : [label, input]);
    const known = promptKeys.get(key);
    if (known !== undefined) return known;
    const size = bytes(key);
    if (promptKeysBytes + size > MAX_PROMPT_KEYS_BYTES) return undefined;
    const id = freshKey();
    promptKeys.set(key, id); promptKeysBytes += size;
    return id;
  };
  for (let pageNumber = 0, emptyPages = 0; pageNumber < MAX_PAGES;) {
    const page = await readPage({limit: '80', ...(before ? {before} : {})});
    if (!page.available || page.native_id !== nativeId || page.session_id !== sessionId)
      throw Error('无法读取原会话历史，简要压缩未执行，草稿已保留。');
    // The earlier pages belong to a stale snapshot. Discard them before restarting from the latest page.
    if (generation !== undefined && (page.reset || page.generation !== generation)) return null;
    generation = page.generation;
    if (!page.messages.length) {
      if (!page.has_more) break;
      // The file reader scans a bounded slice per read. Tool-only slices can
      // advance that scan without yielding a message to use as a new cursor.
      if (++emptyPages > MAX_EMPTY_PAGES) throw Error('会话历史分页不完整，简要压缩未执行。');
      continue;
    }
    const next = page.messages[0].id;
    if (!next || cursors.has(next)) throw Error('会话历史分页不完整，简要压缩未执行。');
    pageNumber++;
    // Recognize complete startup wrappers before clips can remove their closing tags.
    const conversationMessages = page.messages.filter(message =>
      message.presentation !== 'compaction_summary' &&
      (message.role !== 'user' || !automaticConversationContext(message.text)));
    // Keep bounded excerpts in memory even when individual native messages are large.
    pages.push(await Promise.all(conversationMessages.map(async message => {
      const prior = parseBriefContext(message.text);
      const text = prior ? message.text : excerpt(message.text, MAX_FIELD_CHARS * 2);
      if (text !== message.text && (message.role === 'user' || message.phase !== 'commentary')) collectedTruncation = true;
      const attachments = message.attachments?.slice(0, 8).map(({kind,name,path}) => {
        const shortName=excerpt(name,255),shortPath=excerpt(path,1024);
        collectedTruncation ||= shortName!==name||shortPath!==path;
        return {kind,name:shortName,path:shortPath};
      });
      const label = message.role === 'user' && message.input_source?.kind === 'scheduled' &&
        message.input_source.label && message.input_source.label.length <= 120 ? message.input_source.label : undefined;
      const input = prior?.input ?? message.text;
      if (message.role === 'user' && !message.queued && !message.streaming && message.phase !== 'error') {
        visibleTurns += (prior?.context.turns.length ?? 0) + Number(!!(input.trim() || attachments?.length));
      }
      const fingerprint = message.role === 'user' && input.trim() ? await inputFingerprint(input) : undefined;
      const key=message.role==='user'&&input.trim()?promptKey(label??'',input,fingerprint):undefined;
      return {id:message.id,role:message.role,timestamp:message.timestamp,text,phase:message.phase,
        presentation:message.presentation,queued:message.queued,streaming:message.streaming,attachments,
        ...(label ? {input_source:{kind:'scheduled',label}} : {}),
        ...(message.role==='user'&&!prior&&text!==message.text ? {inputClipped:true} : {}),
        ...(fingerprint ? {inputFingerprint: fingerprint} : {}),
        ...(key === undefined ? {} : {promptKey:key})};
    })));
    if (!page.has_more) break;
    if (visibleTurns >= BRIEF_TURN_LIMIT || pageNumber === MAX_PAGES) {
      olderOmitted = true;
      break;
    }
    cursors.add(next);
    before = next;
  }
  const history = await historyTurns(pages.reverse().flat(), promptKey, freshKey);
  if (!history.turns.length) {
    if (allowEmpty && !olderOmitted) return '';
    throw Error('没有可用的对话记录，简要压缩未执行。');
  }
  return makePrefix(history.turns, history.truncated || collectedTruncation, olderOmitted || history.olderOmitted, draftBytes);
}
