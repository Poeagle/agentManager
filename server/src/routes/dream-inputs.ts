import { z } from 'zod';

const run = z.string().uuid();
const index = z.number().int().min(0).max(99);
export const dreamCommand = z.discriminatedUnion('action', [
  z.strictObject({action:z.literal('settings'),settings:z.strictObject({
    time:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),enabled:z.boolean(),
    model:z.strictObject({agentId:z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/),modelId:z.string().trim().min(1).max(160)}).optional(),
    mode:z.enum(['suggest','smart','auto']),ai:z.boolean(),onChanges:z.boolean(),
  })}),
  z.strictObject({action:z.literal('run'),pendingOnly:z.boolean().optional(),
    items:z.array(z.strictObject({id:z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),revision:z.number().int().positive()})).min(1).max(8).optional()}),
  z.strictObject({action:z.literal('undo'),run,index:index.optional()}),
]);
