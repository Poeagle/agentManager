import { z } from 'zod';

const run = z.string().uuid();
const index = z.number().int().min(0).max(99);
export const dreamCommand = z.discriminatedUnion('action', [
  z.strictObject({action:z.literal('settings'),settings:z.strictObject({
    time:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),enabled:z.boolean(),
    mode:z.enum(['suggest','smart','auto']),ai:z.boolean(),onChanges:z.boolean(),
  })}),
  z.strictObject({action:z.literal('run')}),
  z.strictObject({action:z.literal('apply'),run,index,verification:z.string().trim().min(1).max(300).optional(),
    retain:z.string().trim().min(1).max(2400).optional(),content:z.string().trim().min(1).max(48000).optional()}),
  z.strictObject({action:z.literal('dismiss'),run,index}),
  z.strictObject({action:z.literal('undo'),run,index:index.optional()}),
]);
