import { z } from 'zod';
import { tabId } from './agent-docs-inputs.js';

export function feedbackText(max: number) {
  return z.string().trim().min(1).max(max).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/);
}

export const feedbackRevision = z.string().regex(/^[a-f0-9]{64}$/);
export const feedbackId = z.uuid();
const feedbackBoundary = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);

export const feedbackReview = z.strictObject({
  change: feedbackText(500).describe('What changed, e.g. Skill ID and revision or fix commit. Do not include credentials.'),
  status: z.enum(['passed','recurred','pending']).describe('Outcome of checking the improvement, independent of the original task.'),
  evidence: feedbackText(1000).describe('Actual check and result, or what remains unverified and when to check.'),
});
export const feedbackWriteFields = {
  review: feedbackReview.optional(),
  request_id: tabId.optional().describe('New feedback or retry. Reuse the same request ID after an uncertain write. For an existing record, use record_id and base_revision.'),
  record_id: feedbackId.optional().describe('Existing feedback ID. Required for cross-task updates together with base_revision.'),
  base_revision: feedbackRevision.optional().describe('Saved revision for updates. Current revision for explicitly requested deletion.'),
  entry: z.strictObject({
    title: feedbackText(160).regex(/^[^\r\n]+$/),
    category: z.enum(['workflow', 'skill']).optional().describe('Required. Workflow covers rules, prompts, tools, platform and delivery.'),
    impact: feedbackText(1000).optional().describe('Required. Give material impact and evidence in observed.'),
    trigger: z.enum(['guidance_mismatch', 'recurring_blocker', 'verified_workaround'])
      .describe('Use guidance_mismatch for one evidenced deviation from guidance or execution, recurring_blocker for a repeating obstacle, or verified_workaround when another path met the stated acceptance condition.'),
    task: feedbackText(1600).describe('The original task and its agreed delivery endpoint.'),
    reference: feedbackText(1600).optional().describe('Relevant Skill, document or tool, with version, section or command.'),
    expected: feedbackText(1600).describe('The agreed acceptance condition for a first-pass delivery.'),
    observed: feedbackText(1600).describe('First-pass outcome, rework or blocking step and evidence.'),
    attempts: feedbackText(2400).describe('Material attempts and their results, in order.'),
    outcome: z.enum(['resolved', 'blocked', 'unverified']),
    verification: feedbackText(2000).describe('What was actually verified and what evidence or task input is still missing.'),
    improvement: feedbackText(1600).describe('Change to verify and acceptance check. Label unconfirmed causes as hypotheses.'),
    source_message_id: tabId.optional(),
  }).refine(entry => entry.trigger !== 'guidance_mismatch' || Boolean(entry.reference),
    { path: ['reference'], message: 'Identify the guidance that produced a different result.' })
    .refine(entry => entry.trigger !== 'verified_workaround' || entry.outcome === 'resolved',
      { path: ['outcome'], message: 'A verified workaround must have a resolved outcome.' })
    .refine(entry => Boolean(entry.category) === Boolean(entry.impact),
      { path: ['impact'], message: 'Supply both the improvement category and its material impact.' }),
};
export const feedbackClueFields = {
  happened: feedbackText(1600).describe('Observed recurrence, specific defect or verified reusable solution.'),
  impact: feedbackText(1000).describe('Observed consequence or benefit.'),
  evidence: feedbackText(1600).describe('Traceable evidence such as message IDs, commit, tests or output.'),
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
  state:z.enum(['open','resolved']).optional().describe('Use open for pending or recurring issues. Omit to include resolved history. Filtered pages may be empty; continue with next_before.'),
  time_field: z.enum(['created_at', 'updated_at']).optional().describe('Default created_at. Use updated_at to include edits.'),
  scope: z.enum(['mine', 'platform']).optional().describe('For list and read only. Default mine. Platform requires explicit request and settings write permission.'),
  project_id: tabId.optional().describe('Project ID or none for unassigned.'),
  user_id: tabId.optional(),
  tab_id: tabId.optional().describe('Agent ID or none for unassigned.'),
  from: feedbackBoundary.optional().describe('Inclusive UTC date or ISO timestamp with an offset.'),
  to: feedbackBoundary.optional().describe('Exclusive UTC date or ISO timestamp with an offset.'),
  before: z.number().int().positive().optional().describe('Use next_before to read the next page.'),
  limit: z.number().int().min(1).max(20).optional().describe('Records per page, 1–20. Defaults to 12.'),
};
