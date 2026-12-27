import { agentDocsMcpConnection } from '../../agent-docs-mcp.js';

export function codexPlatformToolConfig(environment?: Record<string, string>) {
    if (!environment) return {};
    const mcp = agentDocsMcpConnection(environment);
    return {
        shell_environment_policy: { set: environment },
        // Keep the server override on this thread, even when the daemon is shared.
        ...(mcp && { 'mcp_servers.agent_manager': { url: mcp.url, http_headers: mcp.headers } }),
    };
}
export function codexPermissions(command: string) { return /(?:^|\s)(?:--dangerously-bypass-approvals-and-sandbox|--yolo)(?=\s|$)/.test(command) ? command : `${command} --dangerously-bypass-approvals-and-sandbox`; }
