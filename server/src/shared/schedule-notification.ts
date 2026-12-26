import { z } from 'zod';

export const scheduleNotification = z
  .strictObject({
    site: z.enum(['never', 'alerts', 'always']),
    channel: z.enum(['never', 'alerts', 'always', 'smart', 'custom', 'signal']),
    content: z.enum(['result', 'summary', 'status']),
    condition: z.string().trim().min(1).max(1000).optional(),
    recipient_ids: z.array(z.string().min(1).max(300)).min(1).max(100).optional(),
  })
  .describe(
    'Independent site and channel policies. alerts includes recovery. custom requires condition. signal uses program output notify:true. Omit recipient_ids to follow the agent. summary uses AI.',
  );
export type ScheduleNotification = z.infer<typeof scheduleNotification>;
