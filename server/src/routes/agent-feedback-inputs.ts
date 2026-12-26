import { z } from 'zod';
import { tabId } from './agent-docs-inputs.js';

export function feedbackText(max: number) {
  return z.string().trim().min(1).max(max).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/);
}

export const feedbackRevision = z.string().regex(/^[a-f0-9]{64}$/);
export const feedbackId = z.uuid();
const feedbackBoundary = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

export const feedbackWriteFields = {
  request_id: tabId.optional().describe('New feedback or retry. Reuse the same request ID after an uncertain write. For an existing record, use record_id and base_revision.'),
  record_id: feedbackId.optional().describe('Existing feedback ID. Required for cross-task updates together with base_revision.'),
  base_revision: feedbackRevision.optional().describe('Use the previous save receipt for an update, or the current record revision for an explicitly requested deletion.'),
  entry: z.strictObject({
    title: feedbackText(160).regex(/^[^\r\n]+$/),
    category: z.enum(['workflow', 'skill']).optional().describe('Required for new or changed feedback. Workflow includes project rules, prompts, tools, platform mechanisms and delivery gates.'),
    impact: feedbackText(1000).optional().describe('Required for new or changed feedback. Describe a material consequence and include specific evidence in observed.'),
    trigger: z.enum(['guidance_mismatch', 'recurring_blocker', 'verified_workaround'])
      .describe('Use guidance_mismatch for one evidenced deviation from guidance or execution, recurring_blocker for two reasonable attempts blocked at the same workflow step, or verified_workaround when another path met the stated acceptance condition.'),
    task: feedbackText(1600).describe('The original task and its agreed delivery endpoint.'),
    reference: feedbackText(1600).optional().describe('Relevant Skill, document or tool, with version, section or command.'),
    expected: feedbackText(1600).describe('The agreed acceptance condition for a first-pass delivery.'),
    observed: feedbackText(1600).describe('Whether acceptance was reached on the first pass, the step that caused rework or blocked delivery, and the observed evidence.'),
    attempts: feedbackText(2400).describe('Material attempts and their results, in order.'),
    outcome: z.enum(['resolved', 'blocked', 'unverified']),
    verification: feedbackText(2000).describe('What was actually verified and what evidence or task input is still missing.'),
    improvement: feedbackText(1600).describe('The workflow, standard, delivery gate, prompt or input to improve and the check that would verify the change. Mark unconfirmed causes as hypotheses.'),
    source_message_id: tabId.optional(),
  }).refine(entry => entry.trigger !== 'guidance_mismatch' || Boolean(entry.reference),
    { path: ['reference'], message: 'Identify the guidance that produced a different result.' })
    .refine(entry => entry.trigger !== 'verified_workaround' || entry.outcome === 'resolved',
      { path: ['outcome'], message: 'A verified workaround must have a resolved outcome.' })
    .refine(entry => Boolean(entry.category) === Boolean(entry.impact),
      { path: ['impact'], message: 'Supply both the improvement category and its material impact.' }),
};
export const feedbackClueFields = {
  happened: feedbackText(1600).describe('What happened. Describe the observed recurrence, specific defect or verified reusable solution.'),
  impact: feedbackText(1000).describe('What consequence or practical benefit was observed.'),
  evidence: feedbackText(1600).describe('Traceable evidence of the recurrence, defect or verified solution, such as message IDs, a commit, test results or observed output.'),
};
// Entry details are validated by feedbackWriteFields. Keep the mutually exclusive
// selectors small so MCP and channel clients only receive the full entry shape once.
const absent = z.never().optional();
const full = {entry:z.looseObject({}),happened:absent,impact:absent,evidence:absent};
export const feedbackSelection = z.union([
  z.looseObject({happened:z.string(),impact:z.string(),evidence:z.string(),entry:absent,record_id:absent,base_revision:absent}),
  z.looseObject({...full,request_id:z.string(),record_id:absent}),
  z.looseObject({...full,record_id:z.string(),base_revision:z.string(),request_id:absent}),
]);
export function feedbackSelectionErrors(input:Record<string,unknown>) {
  if (input.entry === undefined) return [
    ...Object.keys(feedbackClueFields).filter(key=>input[key] === undefined),
    ...['record_id','base_revision'].filter(key=>input[key] !== undefined),
  ];
  const fields = Object.keys(feedbackClueFields).filter(key=>input[key] !== undefined);
  if (input.record_id === undefined && input.request_id === undefined) fields.push('request_id');
  if (input.record_id !== undefined) {
    if (input.request_id !== undefined) fields.push('record_id');
    if (input.base_revision === undefined) fields.push('base_revision');
  }
  return fields;
}

export const feedbackFilters = {
  time_field: z.enum(['created_at', 'updated_at']).optional().describe('Time field for from and to. Defaults to created_at. Use updated_at to include new records and revisions of older records.'),
  scope: z.enum(['mine', 'platform']).optional().describe('For list and read only. Use mine for your own records (the default). Use platform only on explicit request with settings write permission.'),
  project_id: tabId.optional().describe('Filter by project ID. Use none for records without a project.'),
  user_id: tabId.optional(),
  tab_id: tabId.optional().describe('Filter by agent ID. Use none for records without an agent.'),
  from: feedbackBoundary.optional().describe('Inclusive UTC date or ISO timestamp with an offset.'),
  to: feedbackBoundary.optional().describe('Exclusive UTC date or ISO timestamp with an offset.'),
  before: z.number().int().positive().optional().describe('Use next_before to read the next page.'),
  limit: z.number().int().min(1).max(20).optional().describe('Records per page, 1–20. Defaults to 12.'),
};
