import { z } from 'zod';
import { agentDocsBatchLimits } from '../services/agent-docs-batches.js';
import { executionSettingsPatch } from '../services/agents/model-preferences.js';
import { sharedKnowledgeMaxBodyBytes } from '../services/shared-knowledge.js';
import { tabMemoryLimits } from '../services/tab-conversation-memory.js';

export const LIMITS = { page_size: 50, targets: 8, pending_submissions: 20, message_bytes: 48 * 1024,
  operation_retention_seconds: 7 * 24 * 60 * 60, retained_children: 500, ...agentDocsBatchLimits };
export const tabId = z.string().regex(/^[\w-]{1,100}$/);
const retainedChildren = z.array(tabId).max(LIMITS.retained_children).optional();
const message = z.string().trim().min(1).max(LIMITS.message_bytes).refine(text => Buffer.byteLength(text) <= LIMITS.message_bytes);
const create = z.object({
  request_id: tabId,
  name: z.string().trim().min(1).max(120),
  execution: z.object({
    agent_id: tabId.optional(),
    environment_id: z.string().min(1).max(160).optional(),
    model_id: z.string().min(1).max(160).optional(),
    reasoning_effort: z.string().max(50).optional(),
    service_tier: z.string().max(50).optional(),
  }).strict().optional(),
  initial_message: message.optional(),
  retain_child_tab_ids: retainedChildren,
  batch_id: tabId.optional(),
}).strict().refine(input => !input.batch_id || !!input.initial_message);
const updateTabControls = z.object({
  request_id: tabId,
  execution: executionSettingsPatch,
}).strict();
const deleteTab = z.object({
  request_id: tabId,
  delete_history: z.boolean().default(false),
  reviewed_result_id: tabId.optional(),
}).strict().refine(input => !input.reviewed_result_id || !input.delete_history);
const stopChildTurn = z.object({
  request_id: tabId,
  native_id: z.string().min(1).max(2048),
  turn_id: z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/),
}).strict();
const send = z.object({
  request_id: tabId,
  target_tab_ids: z.array(tabId).min(1).max(LIMITS.targets).refine(items => new Set(items).size === items.length).optional(),
  reply_to: tabId.optional(),
  intent: z.enum(['task', 'progress', 'result', 'note', 'blocker']).optional(),
  batch_id: tabId.optional(),
  text: message,
  after_current_turn: z.boolean().optional(),
  retain_child_tab_ids: retainedChildren,
}).strict().refine(input => (!input.after_current_turn || !!input.target_tab_ids) && !!input.target_tab_ids !== !!input.reply_to &&
  (!input.batch_id || (!!input.target_tab_ids && input.intent === 'task')) &&
  (input.intent !== 'blocker' || !!input.reply_to));
const batchTimeout = z.number().int().min(1).max(LIMITS.batch_timeout_max);
const openBatch = z.object({
  request_id: tabId,
  timeout_seconds: batchTimeout.default(LIMITS.batch_timeout_default),
}).strict();
const sealBatch = z.object({ request_id: tabId }).strict();

export const collaborationInputs = { create, updateTabControls, deleteTab, stopChildTurn, send, openBatch, sealBatch, batchTimeout };

export const searchTextOrEmpty = z.string().trim().max(160);
export const searchText = searchTextOrEmpty.min(1);
export const memoryId = z.string().regex(/^[1-9]\d{0,9}-[a-f0-9]{32}$/);
export const positiveDecimal = /^[1-9]\d{0,8}$/;
export const positiveRevision = z.number().int().min(1).max(999999999);
export const archiveEntryNumber = z.number().int().min(1).max(999999999);
export const archivePageSize = z.number().int().min(1).max(tabMemoryLimits.page_size);
export const archiveOffset = z.number().int().min(0).max(999999999);
const archiveDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
export const archiveSearchFields = {
  before: memoryId.optional(),
  q: searchTextOrEmpty.optional(),
  regex: z.string().min(1).max(160).optional(),
  from: archiveDate.optional(),
  to: archiveDate.optional(),
  from_entry: archiveEntryNumber.optional(),
  to_entry: archiveEntryNumber.optional(),
  limit: archivePageSize.optional(),
};

export const knowledgeScope = z.enum(['platform', 'project']);
export const knowledgeKind = z.enum(['memory', 'skill']);
export const knowledgePageSize = z.number().int().min(1).max(50);
export const knowledgeChangeFields = {
  item_id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  base_revision: z.number().int().min(0).max(999999999),
  request_id: tabId,
  reason: z.string().trim().min(1).max(600),
  message_id: memoryId.optional(),
};
export const knowledgeWriteFields = {
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(300),
  keywords: z.array(z.string().trim().min(1).max(80)).max(12),
  startup: z.boolean(),
  content: z.string().trim().min(1).max(sharedKnowledgeMaxBodyBytes),
};
