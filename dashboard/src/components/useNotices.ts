import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AuthStatus, ScheduledTask, ScheduleNotice } from '../lib/api';
import { platformAiApi, type ProjectNotificationSettings as Settings } from '../lib/platform-ai';

export const noticesKey = ['platform-ai-project-notifications'];
export function useNotices(enabled = true) {
  const user = useQueryClient().getQueryData<AuthStatus>(['auth-status'])?.user?.id;
  return useQuery({
    queryKey: [...noticesKey, user],
    queryFn: platformAiApi.projectNotifications,
    enabled,
    retry: false,
    staleTime: 15000,
  });
}
export function effectiveTargets(data: Settings | undefined, project: string, agent?: string, completion = false) {
  const pref = data?.agents?.find((a) => a.id === agent && a.project_id === project);
  const rules =
    pref?.mode === 'custom'
      ? [...(data?.rules ?? []), ...(data?.custom_rules ?? [])].filter((r) =>
          pref.recipient_ids.includes(r.recipient_id),
        )
      : pref?.mode === 'off'
        ? []
        : (data?.rules ?? []);
  return rules
    .filter((r) => r.project_id === project && r.enabled && (!completion || r.on_complete))
    .flatMap((r) => {
      const target = data?.recipients.find((c) => c.id === r.recipient_id);
      return target ? [target] : [];
    });
}

export function initialNotice(source?: ScheduledTask): ScheduleNotice {
  const program = source?.program;
  return (
    source?.notification ?? {
      site: program?.notify ?? 'never',
      channel: program?.channel_notify && program.notify ? program.notify : 'never',
      content: 'result',
    }
  );
}
