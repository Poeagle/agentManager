import { z } from 'zod';

const run = z.string().uuid();
const index = z.number().int().min(0).max(99);
export const dreamCommand = z.discriminatedUnion('action', [
  z.strictObject({action:z.literal('settings'),settings:z.strictObject({
    time:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),enabled:z.boolean(),
    mode:z.enum(['suggest','smart','auto']),ai:z.boolean(),onChanges:z.boolean(),
  })}),
  z.strictObject({action:z.literal('run'),pendingOnly:z.boolean().optional()}),
  z.strictObject({action:z.literal('undo'),run,index:index.optional()}),
]);
