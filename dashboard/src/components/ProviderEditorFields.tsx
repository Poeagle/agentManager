import {useQueryClient} from "@tanstack/react-query";
import {Check, CircleAlert, Loader2} from "lucide-react";
import {api, type AgentManagementField, type AgentProviderState} from "../lib/api";

export const statusLabel: Record<string, string> = {
  ready: "正常",
  warning: "需注意",
  error: "异常",
  unavailable: "不可用",
  unknown: "待检测",
};
export const valueText = (value: AgentManagementField["value"]) =>
  Array.isArray(value) ? value.join("\n") : value == null ? "" : String(value);
export function statusTone(status: string) {
  return status === "ready"
    ? "ready"
    : status === "error"
      ? "error"
      : status === "warning"
        ? "warning"
        : "unknown";
}

export function OperationStatus({
  busy,
  message,
  successMessage = "操作已完成",
  progress,
  error,
  success,
}: {
  busy?: boolean;
  message: string;
  successMessage?: string;
  progress?: number;
  error?: unknown;
  success?: boolean;
}) {
  const failure =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (!busy && !failure && !success) return null;
  return (
    <div
      className={`agent-management-operation ${failure ? "error" : success ? "success" : "busy"}`}
      role={failure ? "alert" : "status"}
      aria-live="polite"
    >
      {failure ? (
        <CircleAlert size={13} />
      ) : busy ? (
        <Loader2 size={13} className="animate-spin" />
      ) : (
        <Check size={13} />
      )}
      <div className="agent-management-operation-copy">
        <span>{failure || (success && !busy ? successMessage : message)}</span>
        {busy && progress !== undefined && (
          <span
            className="agent-management-operation-progress"
            role="progressbar"
            aria-label="Engine 操作进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(progress)}
          >
            <span style={{ width: `${Math.max(0, Math.min(100, progress))}%` }} />
          </span>
        )}
      </div>
    </div>
  );
}

export function liveProviderQuery(agentId: string, provider: AgentProviderState) {
  return {
    queryKey: ['agent-provider', agentId, provider.id],
    queryFn: async () => (await api.agentManagement.provider(agentId, provider.id)).provider,
    initialData: provider,
    initialDataUpdatedAt: 0,
    staleTime: 5_000,
    refetchInterval: (query: {state: {data?: AgentProviderState}}) => query.state.data?.status === 'ready' ? false as const : 3_000,
    refetchIntervalInBackground: false,
  };
}

export function refreshProviderCatalog(client: ReturnType<typeof useQueryClient>, agentId: string) {
  void client.invalidateQueries({queryKey:[agentId + '-environments']});
  void client.invalidateQueries({queryKey:['agent-management-list']});
  void client.invalidateQueries({queryKey:['projects']});
}

export function refreshRateQueries(client:ReturnType<typeof useQueryClient>) {
  for(const key of ['agent-model-configs','agent-model-catalog','conversation-controls','conversation-usage-intervals','conversation-metadata-details'])
    void client.invalidateQueries({queryKey:[key]});
}

export function recognizedProtocol(protocol: 'responses' | 'chat_completions' | 'gemini' | 'anthropic_messages') {
  if (protocol === 'anthropic_messages') return 'Anthropic Messages';
  if (protocol === 'chat_completions') return 'OpenAI Chat Completions';
  if (protocol === 'gemini') return 'Gemini generateContent';
  return 'OpenAI Responses';
}
