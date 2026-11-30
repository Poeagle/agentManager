import { queryOptions } from '@tanstack/react-query';
import { api } from './api';

export function environmentModelsQuery(sessionId: string, environmentId: string) {
  return queryOptions({
    queryKey: ['session-environment-models', sessionId, environmentId],
    queryFn: ({ signal }: { signal: AbortSignal }) => api.codexEnvironments.sessionModels(sessionId, environmentId, signal),
    staleTime: query => query.state.data?.models.length ? 30_000 : 0,
    retry: false,
  });
}
