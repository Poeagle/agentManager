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
// A loaded read is only a snapshot. The daemon can evict the thread before
// resume, in which case this very request determines its per-thread tools.
export function codexResumeParams(threadId:string, environment?:Record<string,string>) {
    return {threadId, excludeTurns:true, ...(environment ? {config:codexPlatformToolConfig(environment)} : {})};
}

export function codexPermissions(command: string) { return /(?:^|\s)(?:--dangerously-bypass-approvals-and-sandbox|--yolo)(?=\s|$)/.test(command) ? command : `${command} --dangerously-bypass-approvals-and-sandbox`; }
