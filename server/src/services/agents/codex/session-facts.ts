import { importedHistoryLookup } from './usage-provenance.js';
import { repairApiReceipts } from './api-usage-report.js';
import { sub2ApiOrigin } from '../provider-pricing.js';
import {receiptLookup} from './usage-partitions.js';
import {perSource,writeStatisticsRows} from '../../../db/statistics-database.js';
import { getDb } from '../../../db/index.js';
import { tokenColumns } from '../../../db/statistics-storage.js';
import { usageRequestKey } from './usage-storage.js';
import { createHash } from 'node:crypto';
import { readFilePrefix } from '../file-prefix.js';
import { statisticsFiles } from '../statistics-inventory.js';
import { basename, join } from 'node:path';
import { realpath } from 'node:fs/promises';
import type { AgentSessionFactsPort, NativeFactLocation, NativeRequestFact, NativeSessionFact, RequestDimensions } from '../session-facts.js';
import { consistentUsage, factId, factString, factTime, nativeItemId, parsedUsage, recordType, priceRepairBatchSize, priceRepairBatches, yieldPriceRepair } from '../session-fact-values.js';
import { recordedPricingSettings } from './statistics-settings.js';
import { codexMessagePhase, codexUserText } from './text.js';
import { codexCompactionSummaryBody, inheritedContext } from './compaction.js';
import { cacheInputPricing } from '../cache-read-pricing.js';
import { pricingSnapshot } from '../model-pricing.js';
import { estimateUsageUsdBreakdown, flatUsdEstimate } from './usage-credits.js';
import { conversationImagePaths } from '../../conversation-attachments.js';
import { receiptCost } from '../usage-tariffs.js';
import { codexApiEstimate, codexApiPricing, costSnapshot, emptyCostTotals, recordCost } from './statistics-cost.js';
import { cachedEngineBalance } from './engine-balance.js';

interface Input {
  id: string;
  digest: string | null;
  imageDigest?: string;
  turn: string;
  at: string | null;
  source: 'response_item' | 'item_completed' | 'user_message';
  clientId?: string;
}
interface CodexFactsState {
  dimensions: RequestDimensions;
  provider?: string|null;
  turn: string | null;
  started: boolean;
  inherited: boolean;
  childBoundary?: number;
  forkAfter: string | null;
  forkOrdinal: number | null;
  previousTotal: ReturnType<typeof parsedUsage>;
  primarySinceCount: boolean;
  recentReceipts: string[];
  requestContexts: Array<{turn: string; dimensions: RequestDimensions; provider?:string|null}>;
  lastInput?: Input;
  pendingInput?: Input;
  pendingFinal?: {
    item: Extract<NativeSessionFact, {kind: 'item'}>;
    receipt?: Extract<NativeSessionFact, {kind: 'request'}>;
  };
}

const tools = new Set(['function_call', 'custom_tool_call', 'tool_search_call', 'web_search_call', 'local_shell_call']);
const textDigest = (value: unknown) => typeof value === 'string' && value.trim() ? factId(value.trim()) : null;
const itemText = (content: unknown, types: string[]) => Array.isArray(content)
  ? content.filter(block => types.includes(block?.type) && typeof block.text === 'string')
    .map(block => block.text.trim()).filter(Boolean).join('\n')
  : '';

export const codexSessionFacts: AgentSessionFactsPort = {
  revision: 8,
  inputAttribution:true,
  canReuseCheckpoint(previousRevision,path) {
    if (previousRevision !== 7) return false;
    // v8 changes only the interpretation of a native spawn at byte zero.
    // Avoid projecting every ordinary conversation again on large installations.
    const header = readFilePrefix(path,64*1024).split('\n',1)[0];
    try {
      const row = JSON.parse(header);
      return row?.type === 'session_meta' && !row.payload?.source?.subagent;
    } catch { return false; }
  },
  repairPrices: repairCodexPrices,
  async *discover() {
    const { allCodexEnvironments } = await import('./environments.js');
    const { localHome } = await import('./account-files.js');
    // Archive moves generated ancestors out of .agentmanager-imports. Check
    // each candidate against live registrations, even during a long sweep.
    const imported=importedHistoryLookup();
    const environments = allCodexEnvironments().filter(environment => environment.enabled && environment.kind !== 'account');
    const homes = await Promise.all(environments.map(async environment => ({
      environment, root: await realpath(localHome(environment)).catch(() => null),
    })));
    for (const {environment, root} of homes) {
      if (!root || homes.filter(candidate => candidate.root === root).length !== 1) continue;
      for (const directory of ['sessions','archived_sessions']) {
        for await (const path of statisticsFiles(join(root,directory), 5)) {
          if (!path) { yield null; continue; }
          const id = /^rollout-.*?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i.exec(basename(path))?.[1];
          if (!id || imported(environment.id,id)) continue;
          yield {path, context: {session: {agent_id:'codex', agent_environment_id:environment.id}, nativeId:id, projectPath:null}};
        }
      }
    }
  },
  // A paged fork is projected from its authorized flattened mirror.
  acceptInventoryFile: path => !readFilePrefix(path,4096).split('\n',1)[0].includes('"history_base"'),
  async preserveAccountUsage(context) {
    if (!context.nativeId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(context.nativeId)) return;
    const { runUsageJob } = await import('./usage-collection-jobs.js');
    await runUsageJob({ kind: 'collect', account: context.session.agent_environment_id || 'native', options: {nativeId: context.nativeId} });
  },
  recordLimit: header => {
    const kind = recordType(header);
    const prefix = header.toString();
    return kind === 'session_meta' || kind === 'turn_context' || kind === 'compacted' ||
      (kind === 'response_item' && /"role"\s*:\s*"user"/.test(prefix)) ||
      (kind === 'event_msg' && /"(?:UserMessage|user_message)"/.test(prefix))
      ? 16 * 1024 * 1024 : 512 * 1024;
  },
  oversized: (header, context) => {
    const kind = recordType(header);
    if (kind === 'compacted') return [{kind: 'lifecycle', event: {action: 'compact', state: 'completed', at: recordTimestamp(header)}}];
    if (kind === 'response_item' && /"(?:function_call_output|custom_tool_call_output|reasoning)"/.test(header.toString())) return [];
    return [{kind: 'gap', reason: 'unreadable_record', affectsUsage: !!context.nativeId}];
  },
  decode(record, location, previous) {
    const { at, offset, context } = location;
    const payload = record.payload;
    const kind = record.type;
    const type = kind === 'event_msg' ? payload?.type : null;
    const environment = context.session.agent_environment_id || 'native';
    const state = previous as CodexFactsState | null ?? {
      dimensions: {model: null, speed: 'default', environment, account: null},
      turn: null, started: false, inherited: false, forkAfter: null, forkOrdinal: null,
      previousTotal: null, primarySinceCount: false, recentReceipts: [], requestContexts: [],
    };
    const facts: NativeSessionFact[] = [];
    let usageParentId: string | undefined;
    const result = () => ({state, facts, usageParentId});
    if (inheritedContext(record)) return result();
    if ((kind === 'event_msg' || kind === 'response_item' || kind === 'token_usage_record' ||
      kind === 'session_meta' || kind === 'turn_context') && (!payload || typeof payload !== 'object')) {
      facts.push({kind: 'gap', reason: 'unreadable_record'});
      return result();
    }
    // These releases serialize both a real Final and a context rewrite as a
    // final response item, followed by its receipt and a token-count echo.
    // The next lifecycle record determines which kind of output was written.
    const pending = state.pendingFinal;
    const compactionId = kind === 'compacted' ? factString(payload?.compaction_response_id) : null;
    const summary = compactionId ? codexCompactionSummaryBody(payload) : undefined;
    const internalReceipt = pending?.receipt && pending.receipt.request.id === compactionId && summary &&
      textDigest(summary) === pending.item.digest ? pending.receipt : undefined;
    if (pending && type !== 'token_count' && (kind !== 'token_usage_record' || pending.receipt)) {
      if (!internalReceipt) {
        facts.push(pending.item);
        if (pending.receipt) facts.push(pending.receipt);
      }
      delete state.pendingFinal;
    }
    const declaredTurn = factString(payload?.turn_id);
    const responseTurn = factString(payload?.internal_chat_message_metadata_passthrough?.turn_id);
    // A response echo can carry a model-side ID while the lifecycle and usage
    // records still identify the same active app-server turn.
    const turn = (declaredTurn === context.nativeId ? null : declaredTurn) ??
      (kind === 'response_item' && state.started ? state.turn : null) ??
      (responseTurn === context.nativeId ? null : responseTurn) ?? state.turn;
    if (kind === 'session_meta') {
      const id = factString(payload.id);
      // A native child's own header is followed by a replay of its ancestors'
      // headers. Only the first header can establish the spawn and boundary.
      if (state.childBoundary !== undefined) return result();
      const parent = factString(payload.source?.subagent?.thread_spawn?.parent_thread_id);
      const boundary = payload.subagent_history_start_ordinal;
      if (offset === 0 && id && id === context.nativeId && parent && parent !== id &&
          (payload.parent_thread_id == null || payload.parent_thread_id === parent) &&
          (payload.forked_from_id == null || payload.forked_from_id === parent)) {
        if (Number.isSafeInteger(boundary) && boundary >= 0) {
          state.childBoundary = boundary;
          usageParentId = parent;
        } else if (boundary == null && !payload.forked_from_id) {
          // A fresh spawn with no copied prefix.
          usageParentId = parent;
        }
      }
      const inherited = !!id && !!context.nativeId && id !== context.nativeId;
      state.inherited = inherited;
      state.forkAfter = payload.forked_from_id ? factTime(payload.timestamp) ?? at : null;
      state.forkOrdinal = Number.isSafeInteger(payload.forked_from_ordinal_exclusive) ? payload.forked_from_ordinal_exclusive : null;
      const nextDimensions = {
        model: null, speed: 'default', environment: inherited ? null : environment,
        account: factString(payload.creator_account_id) ? 'acct-' + factId(payload.creator_account_id).slice(0, 10) : null,
      };
      if (state.dimensions.account && nextDimensions.account && state.dimensions.account !== nextDimensions.account)
        facts.push({kind: 'lifecycle', event: {action: 'account', state: 'completed', at, dimensions: nextDimensions}});
      state.dimensions = nextDimensions;
      state.provider = null;
      if (!inherited) facts.push({kind: 'lifecycle', id: factId('create', id), event: {
        action: 'create', state: 'completed', at: factTime(payload.timestamp) ?? at,
        related_native_id: factString(payload.history_base?.thread_id ?? payload.forked_from_id) ?? undefined,
      }});
    }
    const settings = recordedPricingSettings(record);
    if (settings) {
      if (Object.hasOwn(settings,'model_provider')) state.provider=factString(settings.model_provider,120);
      const next = {...state.dimensions};
      if (Object.hasOwn(settings, 'model')) next.model = factString(settings.model, 120);
      if (Object.hasOwn(settings, 'service_tier')) next.speed = factString(settings.service_tier, 120) ?? 'default';
      for (const [dimension, action] of [['model', 'model'], ['speed', 'speed']] as const) {
        if (state.dimensions[dimension] !== null && next[dimension] !== null && next[dimension] !== state.dimensions[dimension])
          facts.push({kind: 'lifecycle', event: {action, state: 'completed', at, turn_id: turn, dimensions: next}});
      }
      state.dimensions = next;
    }

    if (type === 'task_started' && turn) {
      flushInput(state, facts);
      state.turn = turn;
      state.started = true;
      state.lastInput = undefined;
      facts.push({kind: 'start', turn_id: turn, at});
      return result();
    }
    if (kind === 'turn_context' && turn && turn !== state.turn) {
      state.turn = turn;
      state.started = false;
      state.lastInput = undefined;
    }

    const item = type === 'item_completed' ? payload.item : kind === 'response_item' ? payload : null;
    if (turn && type === 'item_started' && payload.item?.type === 'AgentMessage') {
      const id = factString(payload.item.id);
      if (id) facts.push({kind: 'item_start', id: nativeItemId('assistant', id), turn_id: turn});
      return result();
    }
    const userItem = item?.type === 'UserMessage' || item?.type === 'message' && item?.role === 'user';
    if (turn && (type === 'user_message' || userItem && (state.started || type === 'item_completed'))) {
      const source = userItem ? kind === 'response_item' ? 'response_item' : 'item_completed' : 'user_message';
      const native = factString(userItem ? item.id : payload.item_id);
      const content = item?.content;
      const imagePaths = conversationImagePaths(source === 'item_completed' && Array.isArray(content)
        ? content.map(part => part?.type === 'local_image' ? {...part, type: 'localImage'} : part) : content);
      const input: Input = {
        id: native ? nativeItemId('user', native) : createHash('sha256').update(offset+':user').digest('hex').slice(0,32),
        digest: textDigest(source === 'response_item' ? codexUserText(content) :
          userItem ? itemText(content, ['text', 'Text', 'input_text']) : payload.message),
        ...(imagePaths.length ? {imageDigest: factId(imagePaths)} : {}),
        turn, at, source,
        clientId: factString(item?.client_id ?? item?.clientId ?? payload.client_id) ?? undefined,
      };
      const other = state.pendingInput ?? state.lastInput;
      const matchingImages = !other?.imageDigest || !input.imageDigest || other.imageDigest === input.imageDigest;
      const echo = other?.turn === turn && (other.id === input.id || other.source !== input.source && matchingImages &&
        other.digest === input.digest && (input.digest !== null || !!input.imageDigest && input.imageDigest === other.imageDigest));
      if (echo && state.pendingInput && native) {
        state.pendingInput = undefined;
        pushInput(state, facts, input);
      } else if (!echo) {
        flushInput(state, facts);
        if (source === 'user_message' && !native) state.pendingInput = input;
        else pushInput(state, facts, input);
      } else if (echo && input.clientId && other && !other.clientId) {
        other.clientId = input.clientId;
        facts.push({kind: 'lifecycle', id: factId('input-proof', other.id), event: {
          action: 'input', state: 'accepted', message_id: other.id, client_id: input.clientId, at: other.at, turn_id: turn,
        }});
      }
      return result();
    }
    const assistant = item?.type === 'AgentMessage' || item?.type === 'message' && item?.role === 'assistant';
    if (turn && assistant) {
      flushInput(state, facts);
      captureRequestContext(state, turn);
      const native = factString(item.id);
      const digest = textDigest(itemText(item.content, ['text', 'Text', 'output_text']).replace(/\r\n/g, '\n'));
      const phase = codexMessagePhase(item.phase, item.delivery);
      const final = phase === 'final' && !item.questions?.length && !!digest;
      if (digest || native) {
        const fact: Extract<NativeSessionFact, {kind: 'item'}> = {
          kind: 'item', id: native ? nativeItemId('assistant', native) : factId('item', context.nativeId, offset),
          turn_id: turn, at, phase: final ? 'final' : phase === 'commentary' || (item.phase && item.phase !== 'unknown') ? 'progress' : 'unknown',
          ...(digest ? {digest} : {}),
        };
        if (final && kind === 'response_item' && Array.isArray(item.internal_chat_message_metadata_passthrough?.content_item_kinds))
          state.pendingFinal = {item: {...fact, source_offset: offset}};
        else facts.push(fact);
      }
      return result();
    }
    if (turn && kind === 'response_item' && tools.has(payload.type)) {
      flushInput(state, facts);
      captureRequestContext(state, turn);
      facts.push({kind: 'tool', id: factString(payload.call_id ?? payload.id) ?? factId('tool', offset), turn_id: turn});
      return result();
    }
    if (turn && kind === 'response_item' && typeof payload.type === 'string' && payload.type.endsWith('_call_output')) {
      const id = factString(payload.call_id);
      if (id) facts.push({kind: 'tool_end', id, turn_id: turn});
      return result();
    }

    if (kind === 'token_usage_record') {
      flushInput(state, facts);
      const id = factString(payload.response_id);
      if (!id) facts.push({kind: 'gap', reason: 'missing_usage'});
      else {
        if (state.recentReceipts.includes(id)) return result();
        state.recentReceipts.push(id);
        if (state.recentReceipts.length>64)state.recentReceipts.shift();
        state.primarySinceCount = true;
        const tokens = parsedUsage(payload.usage);
        const fact: Extract<NativeSessionFact, {kind: 'request'}> = {
          kind: 'request', request: receipt(id, tokens, 'request', turn, location, state, record.ordinal, payload),
        };
        if (state.pendingFinal && state.pendingFinal.item.turn_id === turn)
          state.pendingFinal.receipt = {...fact, source_offset: offset};
        else {
          if (state.pendingFinal) facts.push(state.pendingFinal.item);
          delete state.pendingFinal;
          facts.push(fact);
        }
      }
    }
    if (type === 'token_count' && payload.info) {
      flushInput(state, facts);
      const total = parsedUsage(payload.info.total_token_usage);
      const previous = state.previousTotal;
      const echo = state.primarySinceCount;
      state.previousTotal = total ?? previous;
      state.primarySinceCount = false;
      if (echo || total && JSON.stringify(total) === JSON.stringify(previous)) return result();
      const last = parsedUsage(payload.info.last_token_usage);
      if (!total || !last) facts.push({kind: 'gap', reason: 'missing_usage'});
      else if (last.input_tokens === 0 && last.cached_input_tokens === 0 && last.output_tokens === 0 &&
          last.reasoning_output_tokens === 0 && (last.total_tokens ?? 0) > 0) {
        // Preserve the new cumulative baseline without creating a phantom request.
        facts.push({kind: 'gap', reason: 'counter_mismatch'});
      } else {
        const mismatch = previous && Object.keys(total).some(key => {
          const field = key as keyof typeof total;
          return total[field] !== null && previous[field] !== null && last[field] !== null &&
            total[field]! - previous[field]! !== last[field];
        });
        // A cumulative jump does not prove how many requests are missing.
        if (mismatch) facts.push({kind: 'gap', reason: 'counter_mismatch'});
        facts.push({kind: 'request', request: receipt(
          factId('legacy', turn ?? at ?? offset, total), last, 'legacy', turn, location, state, record.ordinal, payload,
        )});
      }
    }
    if (kind === 'compacted' || type === 'context_compacted') {
      const action = kind === 'compacted' ? 'completed' : 'accepted';
      const compactionRequest = kind === 'compacted' ? factString(payload?.compaction_response_id) : null;
      facts.push({kind: 'lifecycle', id: compactionRequest ?? factString(payload?.window_id) ?? undefined,
        ...(compactionRequest ? {related_request_id: compactionRequest} : {}),
        event: {action: 'compact', state: action, at, turn_id: turn}});
      if (internalReceipt) facts.push(internalReceipt);
    }
    if (turn && (type === 'task_complete' || type === 'turn_aborted')) {
      flushInput(state, facts);
      const outcome = type === 'turn_aborted' ? 'interrupted' : payload.error ? 'unknown' : 'completed';
      const digest = textDigest(payload.last_agent_message);
      facts.push({kind: 'end', turn_id: turn, at, outcome, ...(digest ? {final_digest: digest} : {})});
      state.started = false;
      state.turn = null;
      state.lastInput = undefined;
    }
    return result();
  },
};

// Keep the cursor on the receipt primary key. Starting from the agent
// index would rescan and sort the remaining history on every batch.
export const priceRepairBatch = (schema:string) => `SELECT r.source,r.request_id,r.fact,s.environment,s.native_id
    FROM ${schema}.statistics_request_details r CROSS JOIN ${schema}.session_statistics_sources s USING(source)
    WHERE r.inherited IS NOT 1 AND s.agent='codex' AND (
      (r.amount IS NULL AND r.basis='api' AND r.complete=0 AND s.environment GLOB 'provider:*')
      OR (r.basis='api' AND r.unit='CNY' AND r.complete=1 AND s.environment GLOB 'provider:*')
      OR (r.input_tokens>=? AND r.basis='public_usd_reference' AND r.unit='USD' AND r.complete=1))
      AND (r.source,r.request_id)>(?,?) ORDER BY r.source,r.request_id LIMIT ${priceRepairBatchSize}`;

// Retained rollouts may be gone. A request ID alone cannot prove the provider or usage.
async function repairCodexPrices(signal: AbortSignal) {
  const db = getDb();
  // Limit retained-price correction to receipts that could cross an actual
  // context threshold. Never infer a request size from a session total.
  const tiers=Object.values(pricingSnapshot('openai')?.data.models??{})
    .flatMap(model=>[...model.bands,...(model.fast_bands??[])])
    .map(band=>band.min_input_tokens??0).filter(value=>value>0);
  const minLong=tiers.length?Math.min(...tiers):Number.MAX_SAFE_INTEGER;
  const ledger = db.prepare(`SELECT 1 FROM ${receiptLookup(db,'@environment','unhex(@key)','@at')} WHERE account=@environment
    AND event_id=unhex(@key) AND day IS NOT NULL AND json_extract(metadata,'$._session')=@nativeId
    AND provider=@provider AND model=@model AND coalesce(tier,'default')=@tier
    AND julianday(at)=julianday(@at) AND ${tokenColumns.map(k=>`${k} IS @${k}`).join(' AND ')}`);
  const save=perSource(db,schema=>db.prepare(`UPDATE ${schema}.session_statistics_requests SET fact=?
    WHERE source=? AND request_id=? AND fact=? RETURNING request_id`));
  type Candidate = {source:string; request_id:string; fact:string; environment:string; native_id:string};
  let changed = await repairApiReceipts(signal);
  for (const rows of priceRepairBatches<Candidate>(db,priceRepairBatch,signal,minLong)) {
    const updates: Array<Candidate & {updatedFact:string}> = [];
    const prices=new Map<string,ReturnType<typeof codexApiPricing>>();
    for (const row of rows) {
      const request=row.request_id;
      const fact = JSON.parse(row.fact) as NativeRequestFact;
      const {environment, model, speed} = fact.dimensions;
      const {tokens, at} = fact;
      if (fact.cost?.basis==='public_usd_reference' && tokens && consistentUsage(tokens)) {
        // Correct only the previously stored flat reference, never an API
        // invoice, a custom price, or an already corrected historical rate.
        const old=flatUsdEstimate(model,speed,tokens);
        if(old===null||fact.cost.amount==null||Math.abs(old-fact.cost.amount)>1e-10)continue;
        const total=emptyCostTotals();
        recordCost(total,model,speed,tokens);
        const cost=costSnapshot(total);
        if(!cost.complete||cost.amount==null||Math.abs(cost.amount-old)<1e-10)continue;
        Object.assign(fact,receiptCost(cost));
        fact.cache_input_pricing=cacheInputPricing(tokens,usage=>estimateUsageUsdBreakdown(model,speed,usage));
        updates.push({...row,updatedFact:JSON.stringify(fact)});
        continue;
      }
      if (environment !== row.environment || fact.evidence !== 'request' || !tokens || !consistentUsage(tokens)) continue;
      if (environment.startsWith('provider:_claude_') && !fact.cache_write_tokens) continue;
      if (!prices.has(environment)) prices.set(environment, codexApiPricing(environment));
      const pricing = prices.get(environment);
      const gatewayDeepseek = !!pricing && !!sub2ApiOrigin(pricing.fields.baseUrl) && String(model ?? '').startsWith('deepseek-');
      if (!pricing || !gatewayDeepseek && fact.cost?.amount != null) continue;
      if (!ledger.get({
        environment, key:usageRequestKey(request), nativeId:row.native_id, provider:pricing.provider,
        model, tier:speed ?? 'default', at, ...tokens,
      })) continue;
      const cost = codexApiEstimate(pricing, pricing.provider, model, speed, at, tokens);
      if (!cost.complete || cost.unit !== pricing.unit) continue;
      if (fact.cost?.amount != null && Math.abs(fact.cost.amount - (cost.amount ?? NaN)) <= 1e-12) continue;
      Object.assign(fact,receiptCost(cost));
      fact.cache_input_pricing = cacheInputPricing(tokens, usage =>
        codexApiEstimate(pricing, pricing.provider, model, speed, at, usage).breakdown);
      updates.push({...row,updatedFact:JSON.stringify(fact)});
    }
    const before=changed;
    writeStatisticsRows(db,updates,group=>{
      for (const row of group) {
        if (save(row.source).get(row.updatedFact,row.source,row.request_id,row.fact)) {
          changed++;
        }
      }
    });
    await yieldPriceRepair(changed!==before);
  }
  return changed;
}

function receipt(
  id: string, tokens: NativeRequestFact['tokens'], evidence: NativeRequestFact['evidence'],
  turn: string | null, {at, context}: NativeFactLocation, state: CodexFactsState, ordinal: unknown, payload: Record<string, unknown>,
): NativeRequestFact {
  const inherited = state.inherited ||
    (state.childBoundary !== undefined && (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < state.childBoundary)) ||
    !!(at && state.forkAfter && at <= state.forkAfter) ||
    !!(state.forkOrdinal !== null && typeof ordinal === 'number' && ordinal < state.forkOrdinal);
  const requestContext = state.requestContexts.find(candidate=>candidate.turn===turn);
  const dimensions = {...(requestContext?.dimensions ?? state.dimensions)};
  if (requestContext) state.requestContexts = state.requestContexts.filter(candidate=>candidate!==requestContext);
  else if (turn && state.turn && turn!==state.turn) {
    dimensions.model = null;
    dimensions.speed = null;
  }
  if (inherited) dimensions.environment = null;
  if (Object.hasOwn(payload, 'model')) dimensions.model = factString(payload.model,120);
  if (Object.hasOwn(payload, 'service_tier')) dimensions.speed = factString(payload.service_tier,120) ?? 'default';
  const total = emptyCostTotals();
  const environment = context.session.agent_environment_id;
  const nativeAuth = environment === 'native' ? cachedEngineBalance('native').auth_mode : null;
  const apiMode = environment?.startsWith('provider:') || nativeAuth === 'api';
  const credits = !apiMode;
  const nativeUsage = evidence === 'request' ? payload.usage : (payload.info as {last_token_usage?: unknown})?.last_token_usage;
  const hasWrites = !!(nativeUsage as {cache_write_input_tokens?: number})?.cache_write_input_tokens;
  const unknownWriteRate = hasWrites && environment?.startsWith('provider:_claude_');
  const pricedTokens=tokens&&consistentUsage(tokens)&&!unknownWriteRate?tokens:null;
  if (credits && pricedTokens) recordCost(total, dimensions.model, dimensions.speed, pricedTokens);
  const pricing=!credits&&!inherited?codexApiPricing(environment,nativeAuth):null;
  const provider=Object.hasOwn(payload,'model_provider')?factString(payload.model_provider,120):requestContext?requestContext.provider??null:state.provider??null;
  const cost=pricing?codexApiEstimate(pricing,provider,dimensions.model,dimensions.speed,at,pricedTokens):credits?costSnapshot(total):null;
  const inputPricing=cost?.complete ? cacheInputPricing(pricedTokens,usage=>pricing
    ? codexApiEstimate(pricing,provider,dimensions.model,dimensions.speed,at,usage).breakdown
    : credits ? estimateUsageUsdBreakdown(dimensions.model,dimensions.speed,usage) : null) : undefined;
  return {id, turn_id: turn, at, tokens, evidence, dimensions, ...(inherited ? {inherited} : {}), ...receiptCost(cost),
    cache_write_tokens:hasWrites ? undefined : [0,0], ...(inputPricing ? {cache_input_pricing:inputPricing} : {})};
}

function captureRequestContext(state: CodexFactsState, turn: string) {
  if(state.requestContexts.some(candidate=>candidate.turn===turn))return;
  state.requestContexts.push({turn,dimensions:{...state.dimensions},provider:state.provider});
  if(state.requestContexts.length>8)state.requestContexts.shift();
}

function pushInput(state: CodexFactsState, facts: NativeSessionFact[], input: Input) {
  state.lastInput = input;
  facts.push({kind: 'input', id: input.id, turn_id: input.turn, at: input.at, client_id: input.clientId});
}
function flushInput(state: CodexFactsState, facts: NativeSessionFact[]) {
  if (state.pendingInput) pushInput(state, facts, state.pendingInput);
  state.pendingInput = undefined;
}
function recordTimestamp(header: Buffer) {
  return factTime(/"timestamp"\s*:\s*"([^"]+)"/.exec(header.toString())?.[1]);
}
