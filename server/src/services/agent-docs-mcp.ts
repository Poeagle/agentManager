export const agentDocsApiPath = '/api/agent-docs';
export const agentDocsMcpPath = `${agentDocsApiPath}/mcp`;
export const agentDocsBatchPath = `${agentDocsApiPath}/invoke-batch`;
export const agentDocsInvokePath = `${agentDocsApiPath}/invoke`;

export function agentDocsMcpConnection(environment?: Record<string, string>) {
  const url = environment?.AGENT_MANAGER_MCP_URL;
  const token = environment?.AGENT_MANAGER_COLLABORATION_SESSION;
  if (url && token) return { url, headers: { Authorization: `Bearer ${token}` } };
}
