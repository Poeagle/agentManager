#!/usr/bin/env python3
"""Use Agents workflows from a managed tab."""
import argparse
import json
import os
import re
import stat
import subprocess
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

MAX_INPUT_BYTES = 384 * 1024
MAX_RESPONSE_BYTES = 1024 * 1024
READ_STARTUP_WAIT_SECONDS = 45

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("capabilities")
    discover = commands.add_parser("discover-api", help="Browse resources or select an exact operation")
    discover.add_argument("resource", nargs="?")
    discover.add_argument("operation", nargs="?")
    discover.add_argument("--offset", type=int)
    discover.add_argument("--limit", type=int, choices=range(1, 11))
    discover.add_argument("--method", type=str.upper, choices=["GET", "POST", "PUT", "PATCH", "DELETE", "WS"])
    search = commands.add_parser("search-api", help="Find APIs by keyword (defaults to GET)")
    search.add_argument("query")
    search.add_argument("--method", type=str.upper, choices=["GET", "POST", "PUT", "PATCH", "DELETE", "WS"])
    search.add_argument("--limit", type=int, choices=range(1, 11), default=5)
    describe = commands.add_parser("describe-api", help="Read one API definition by endpoint ID")
    describe.add_argument("endpoint_id")
    tool = commands.add_parser("describe-tool", help="Read the full MCP tool schema or a single action with its example")
    tool.add_argument("tool")
    tool.add_argument("tool_action", nargs="?")
    for command in ("list-projects", "list-scheduled-tasks"):
        listing = commands.add_parser(command)
        listing.add_argument("--query", help="Filter by name")
        listing.add_argument("--limit", type=int)
        listing.add_argument("--offset", type=int)
        if command == "list-scheduled-tasks":
            listing.add_argument("--project-id")
    running = commands.add_parser("running-projects", help="Check running agents across all accessible projects")
    running.add_argument("--project-id")
    running.add_argument("--cursor")
    project = commands.add_parser("read-project")
    project.add_argument("project_id")
    for command in ("read-scheduled-task", "scheduled-task-runs"):
        tasks = commands.add_parser(command, description=(
            'Use --view summary --limit 5 -- "$task_id" for status. For failed execution check error for account handoff issues. Continue with --before="$cursor". '
            'For detail use --run-id="$run_id" -- "$task_id" without list options. '
            'IDs may start with a hyphen. Use result.run.id from run or runs[].id from the list.'
            if command == "scheduled-task-runs" else 'Pass -- "$task_id" for IDs that may start with a hyphen.'))
        tasks.add_argument("task_id")
        if command == "scheduled-task-runs":
            choice = tasks.add_mutually_exclusive_group()
            choice.add_argument("--run-id")
            choice.add_argument("--before")
            tasks.add_argument("--view", choices=["summary", "full"], help="summary for status, full for receipts")
            tasks.add_argument("--limit", type=int, help="1–50 per list page")
    schedule_help = (
        "Read a create (prompt or program), follow_up, update or run JSON request from stdin. For follow_up use after_minutes instead of task schedule fields. "
        "Scheduled prompts use the owner's current permissions, including delegation. Result notices grant none. "
        "Omit target to use the sender. Set program.execution_project_id for Channels programs. "
        "Use POST /api/scheduled-tasks/check via call-api for a draft. Once: YYYY-MM-DDTHH:mm in task timezone. missed_policy: latest or skip. For trusted code only, use platform_api=read for reports or set platform_api=true per program or program step to use JSON APIs as the task owner. "
        "For workflow create/update, omit program.timeout and set program.steps[].timeout per step. "
        "Daily schedule_value: 09:00,13:30,17:00. Weekly: 1,3@09:00,13:30"
    )
    commands.add_parser("write-scheduled-task", help=schedule_help, description=schedule_help)
    memory = commands.add_parser("read-tab-memory", help="Read public dialogue in an owned agent archive")
    memory.add_argument("--tab-id")
    local = commands.add_parser("find-history", help="Search current and past conversations of this agent")
    local.add_argument("--query", required=True)
    local.add_argument("--category", choices=["dialogue", "attachments", "artifacts", "all"])
    local.add_argument("--cursor")
    linked = commands.add_parser("read-history-file", help="Read a file linked to a history hit")
    linked.add_argument("--hit", required=True)
    linked.add_argument("--index", type=int, choices=range(8))
    linked.add_argument("--encoding", choices=["utf8", "base64"])
    linked.add_argument("--offset", type=int)
    lookup = commands.add_parser("global-search", help="Search owned agents, conversation history, memory and artifacts")
    lookup.add_argument("--query", required=True)
    lookup.add_argument("--category", choices=["agents", "dialogue", "memory", "attachments", "artifacts", "all"])
    lookup.add_argument("--project-id")
    lookup.add_argument("--tab-id")
    lookup.add_argument("--cursor")
    context = commands.add_parser("read-context")
    context.add_argument("--hit", required=True)
    context.add_argument("--query")
    for name in ("list-artifacts", "read-artifact"):
        artifact = commands.add_parser(name)
        artifact.add_argument("--tab-id", required=True)
        artifact.add_argument("--offset", type=int)
        if name == "list-artifacts":
            artifact.add_argument("--directory")
        else:
            artifact.add_argument("--path", required=True)
            artifact.add_argument("--encoding", choices=["utf8", "base64"])
    commands.add_parser("meter")
    commands.add_parser("read-working").add_argument("--tab-id")
    commands.add_parser("replace-working", help="Read request_id, base_revision and notes as JSON on stdin")
    mode = memory.add_mutually_exclusive_group()
    mode.add_argument("--fulltext", action="store_true")
    mode.add_argument("--literal", action="store_true")
    search_pattern = memory.add_mutually_exclusive_group()
    search_pattern.add_argument("--query")
    search_pattern.add_argument("--regex")
    memory.add_argument("--from", dest="from_date")
    memory.add_argument("--to", dest="to_date")
    memory.add_argument("--from-entry", type=int)
    memory.add_argument("--to-entry", type=int)
    memory.add_argument("--before")
    memory.add_argument("--limit", type=int, choices=range(1, 21), help="HTTP default 12. Use 3 for a short first page.")
    memory.add_argument("--message")
    memory.add_argument("--offset", type=int)
    commands.add_parser("record-feedback", help="Submit a clue, full entry or review with record_id and base_revision from JSON stdin")
    feedback = commands.add_parser("list-feedback", help="List feedback for a user-directed or scheduled review")
    feedback.add_argument("--scope", choices=["mine", "platform"])
    feedback.add_argument("--state", choices=["open", "resolved"])
    feedback.add_argument("--time-field", choices=["created_at", "updated_at"], help="Apply from/to to creation (default) or last change")
    for name in ("project-id", "user-id", "tab-id", "from", "to"):
        feedback.add_argument("--" + name)
    feedback.add_argument("--before", type=int)
    feedback.add_argument("--limit", type=int, choices=range(1, 21), help="Records per page, 1–20. Defaults to 12.")
    feedback = commands.add_parser("read-feedback", help="Read one failure record selected for review")
    feedback.add_argument("record_id")
    feedback.add_argument("--scope", choices=["mine", "platform"])
    feedback = commands.add_parser("delete-feedback", help="Permanently delete an owned record on explicit user request")
    feedback.add_argument("record_id")
    feedback.add_argument("--base-revision", required=True)
    commands.add_parser("call-batch", help='Run Agent Docs calls from a JSON object with a "calls" array on stdin')
    api_help = ("Call an invoke=true API with JSON from stdin. Supply resource and operation or endpoint_id. Omit action. For GET, select up to 16 data paths, e.g. [\"tasks.id\"]. Writes require request_id. For GET /api/tasks pass data.next_before "
                "as query.before. GET /api/scheduled-tasks defaults to summary. Use view=full with limit "
                "for settings. Continue with data.next_offset as query.offset until null. "
                "For session.launch_models supply query.project_id, agent_id and environment_id. Scheduled creation uses the same account and model choices. "
                "For customer_key.update use forwarding=direct or sdk on eligible subscriptions. Internal IDs require concurrency, instances and idle_seconds too. Optional prewarm=true keeps one instance ready for active SDK keys. "
                "For customer_key.calls select calls.id and calls.client_agent to identify clients. "
                "For customer_key.call_content use path_params.id (manual key ID) and path_params.call (call ID as a string). Select incoming and request for the original, forwarded for the last outbound attempt.")
    commands.add_parser("call-api", help=api_help, description=api_help)
    transfer = commands.add_parser("call-transport", help="Stream an HTTP operation (including a diagram png or svg descriptor) to a new private output file")
    upload = transfer.add_mutually_exclusive_group()
    upload.add_argument("--upload", type=Path)
    upload.add_argument("--json", type=Path, help="Stream JSON from a local file")
    transfer.add_argument("--output", type=Path, required=True)
    transfer.add_argument("--lines", type=int, help="Stop after collecting this many lines from an event stream")
    transfer.add_argument("--timeout", type=int, default=30)
    commands.add_parser("call-socket", help="Run a bounded managed WebSocket operation")
    dream = commands.add_parser("dream", help="Read dream settings, availableModels for settings.model, inventory, related memories and results, or send version and command (settings, run, undo) from JSON stdin with --write")
    dream.add_argument("scope", choices=["project", "platform", "private-project", "private-platform"])
    dream.add_argument("--project-id")
    dream.add_argument("--write", action="store_true")
    knowledge = commands.add_parser("find-knowledge", help="Search shared or personal memory and Skills")
    knowledge.add_argument("query", nargs="?")
    knowledge.add_argument("--scope", choices=["project", "platform", "private-project", "private-platform"])
    knowledge.add_argument("--project-id", help="Read an accessible project")
    knowledge.add_argument("--kind", choices=["memory", "skill"])
    knowledge.add_argument("--read-match", action="store_true", help="Return content for a unique scoped memory title")
    knowledge.add_argument("--limit", type=int, choices=range(1, 51), help="HTTP default 5. Use 3 for a short first page.")
    knowledge.add_argument("--offset", type=int, help="Pass next_offset with the same search filters")
    read_knowledge = commands.add_parser("read-knowledge", help="Read one visible knowledge item")
    read_knowledge.add_argument("scope", choices=["project", "platform", "private-project", "private-platform"])
    read_knowledge.add_argument("kind", choices=["memory", "skill"])
    read_knowledge.add_argument("item_id")
    read_knowledge.add_argument("--project-id", help="Read an accessible project")
    read_knowledge.add_argument("--owner-id", metavar="VALUE", help="Use --owner-id=VALUE for IDs beginning with a hyphen. Owner ID of an item granted to you")
    read_knowledge.add_argument("--history", action="store_true", help="Include current metadata and any retained edit or pre-merge memory revision")
    read_knowledge.add_argument("--revision", type=int, help="Current change number or retained edit or pre-merge memory revision with --history")
    write = commands.add_parser("write-knowledge", description="Up to 12 keywords, 1-80 characters each. Omit keywords to keep existing tags, pass [] to clear or a list to replace.", help="Write, use memory or skill, observe, archive, restore, merge, purge or defer from JSON stdin. Private memory writes accept preference_signal (support, conflict, explicit, clear)")
    write.add_argument("--project-id")
    write.add_argument("--scope", choices=["project", "platform", "private-project", "private-platform"], default="project")
    for command in ("list-knowledge-access", "set-knowledge-access"):
        access = commands.add_parser(command, help="Manage read access to a personal item you own")
        access.add_argument("scope", choices=["personal", "private-project", "private-platform"])
        access.add_argument("kind", choices=["skill", "memory"])
        access.add_argument("item_id")
        access.add_argument("--project-id")
        if command == "set-knowledge-access":
            access.add_argument("user_id", help="Recipient ID from list-knowledge-access")
            access.add_argument("--revoke", action="store_true")
    tabs = commands.add_parser("list-tabs")
    tabs.add_argument("--cursor")
    tabs.add_argument("--project-id")
    tabs.add_argument("--project-name")
    tabs.add_argument("--include-latest", action="store_true")
    tabs.add_argument("--include-ended", action="store_true")
    tabs.add_argument("--children", action="store_true")
    commands.add_parser("channel-targets", help="List authorized QQ and WeCom chats")
    commands.add_parser("channel-send", help="Send {request_id,conversation_id,text} from stdin to an authorized chat")
    commands.add_parser("channel-notices", help="Read the current QQ or WeCom message ID and relevant delivered notices")
    commands.add_parser("channel-update", help="Read {request_id,message_id,text} from stdin to update the current QQ or WeCom chat")
    continuation = commands.add_parser("continue-channel-notice", help="Continue the selected delivered notice using the current WeCom input")
    continuation.add_argument("--message-id", required=True)
    continuation.add_argument("--route-id", required=True)
    read = commands.add_parser("read-tab")
    read.add_argument("tab_id")
    controls = commands.add_parser("tab-controls", help="Read the target's current settings and available models")
    controls.add_argument("tab_id")
    edit = commands.add_parser("update-tab-controls", help="Change an owned agent's settings")
    edit.add_argument("tab_id")
    edit.add_argument("--request-id", required=True)
    edit.add_argument("--model-id")
    edit.add_argument("--reasoning-effort")
    edit.add_argument("--service-tier")
    environments = commands.add_parser("tab-environments", help="List usable agent environments and optionally read the target model snapshot")
    environments.add_argument("tab_id")
    environments.add_argument("--environment-id")
    switch = commands.add_parser("switch-tab-environment", help="Switch an idle agent to an authorized environment. Supply model and effort unless preserve_settings is true.")
    switch.add_argument("tab_id")
    switch.add_argument("--request-id", required=True, help="Unique ID for this write. Reuse it with identical retry arguments.")
    switch.add_argument("--environment-id", required=True, help="Authorized target ID returned by tab-environments")
    switch.add_argument("--expected-native-id", required=True, help="Source native_id returned by tab-environments")
    switch.add_argument("--model", help="Override the source model. Supply with --effort.")
    switch.add_argument("--effort", help="Override the source reasoning effort. Supply with --model.")
    switch.add_argument("--provider", help="Optional Provider for an explicit model and effort")
    remote = commands.add_parser("remote-list")
    remote.add_argument("--link-id")
    remote.add_argument("--message-id")
    commands.add_parser("remote-send", help="Paired agent delivery JSON via stdin")
    inbox = commands.add_parser("inbox")
    inbox.add_argument("--cursor")
    incoming = commands.add_parser("read-message")
    incoming.add_argument("message_id")
    commands.add_parser("open-batch", help="Read the batch request JSON from stdin")
    batch = commands.add_parser("read-batch", help="Check stored results and wake_error separately")
    batch.add_argument("batch_id")
    seal = commands.add_parser("seal-batch")
    seal.add_argument("batch_id")
    seal.add_argument("--request-id", required=True)
    seal.add_argument("--wake-when", type=json.loads)
    commands.add_parser("review-batch", help="Read result review JSON on stdin").add_argument("batch_id")
    options = commands.add_parser("execution-options", help="Discover the bound account’s launch options and default_model_id when available")
    options.add_argument("--agent-id")
    options.add_argument("--include-quota", action="store_true")
    commands.add_parser("create-tab", help="Read JSON from stdin. Omit execution for launch defaults or set reasoning_effort alone on a supported default model")
    removal = commands.add_parser("delete-tab", help="Close an agent and optionally delete its history")
    removal.add_argument("tab_id")
    removal.add_argument("--request-id", required=True)
    removal_mode = removal.add_mutually_exclusive_group()
    removal_mode.add_argument("--delete-history", action="store_true")
    removal_mode.add_argument("--reviewed-result-id", help="Close an idle child or authorized Channel-created agent using its reviewed result ID")
    stop = commands.add_parser("stop-child-turn", help="Stop a confirmed turn in a direct child agent")
    stop.add_argument("tab_id")
    stop.add_argument("--request-id", required=True)
    stop.add_argument("--native-id", required=True)
    stop.add_argument("--turn-id", required=True)
    commands.add_parser("send-message", help="Read delivery JSON from stdin. Direct handoffs attempt immediate delivery. Busy agents without steering store task replies without waking. Check inbox. Only a Channel result with reply_to may set cleanup_completed=true. For a pending assignment, reply to the target note with reply_to and intent=note.")
    operation = commands.add_parser("operation")
    operation.add_argument("request_id")
    return parser.parse_args()


def platform_connection():
    url = os.environ.get("AGENT_MANAGER_COLLABORATION_URL", "")
    token = os.environ.get("AGENT_MANAGER_COLLABORATION_SESSION", "")
    if not url or not token:
        raise ValueError("当前运行时未提供 Agent Manager 协作连接")
    if any(char.isspace() for char in url) or any(ord(char) < 33 or ord(char) > 126 for char in token):
        raise ValueError("协作连接配置无效")
    base = urlsplit(url)
    secure = base.scheme == "https" or base.scheme == "http" and base.hostname in ("127.0.0.1", "::1")
    if (not secure or not base.hostname or base.username is not None
            or base.password is not None or base.query or base.fragment or not base.path.startswith("/")):
        raise ValueError("协作连接需要 HTTPS 或本机回环地址")
    return base, token


def make_request(args):
    command = args.command
    query = {}
    if command in ("dream", "write-knowledge") and args.project_id is not None:
        query["project_id"] = args.project_id
    if command == "capabilities":
        route = "/capabilities"
    elif command == "discover-api":
        route = "/apis"
        query = {key: getattr(args, key) for key in ("resource", "operation", "method", "limit", "offset")
                 if getattr(args, key) is not None}
    elif command == "search-api":
        route = "/apis"
        query = {"q": args.query, "limit": args.limit}
        if args.method:
            query["method"] = args.method
    elif command == "describe-tool":
        arguments = {"action": "describe_tool", "tool": args.tool}
        if args.tool_action is not None:
            arguments["tool_action"] = args.tool_action
        payload = {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                   "params": {"name": "platform_api", "arguments": arguments}}
        return "/mcp", "", json.dumps(payload).encode()
    elif command == "describe-api":
        route = "/apis"
        query = {"endpoint_id": args.endpoint_id}
    elif command in ("list-projects", "list-scheduled-tasks"):
        route = "/projects" if command == "list-projects" else "/scheduled-tasks"
        query = {key: value for key, value in {"q": args.query, "limit": args.limit, "offset": args.offset,
                 "project_id": getattr(args, "project_id", None)}.items() if value is not None}
    elif command == "running-projects":
        route = "/tabs"
        query = {"view": "running", **{key: getattr(args, key) for key in ("project_id", "cursor") if getattr(args, key) is not None}}
    elif command == "read-project":
        if not args.project_id or args.project_id in (".", ".."):
            raise ValueError("需要有效的 project_id")
        route = "/projects/" + quote(args.project_id, safe="")
    elif command in ("read-scheduled-task", "scheduled-task-runs"):
        if not args.task_id or args.task_id in (".", ".."):
            raise ValueError("需要有效的 task_id")
        route = "/scheduled-tasks/" + quote(args.task_id, safe="")
        if command == "scheduled-task-runs":
            route += "/runs"
            if args.run_id:
                query = {"run_id": args.run_id}
                if args.view or args.limit is not None:
                    raise ValueError("--run-id 只用于详情，不能与 --view 或 --limit 合用")
            else:
                query = {k: v for k, v in {"before": args.before, "view": args.view, "limit": args.limit}.items() if v is not None}
    elif command in ("find-history", "read-history-file", "global-search", "read-context", "list-artifacts", "read-artifact", "read-working", "meter"):
        route = {"find-history": "/memory/find", "read-history-file": "/memory/file",
                 "global-search": "/memory/global", "read-context": "/memory/context", "list-artifacts": "/memory/artifacts",
                 "read-artifact": "/memory/artifact", "read-working": "/knowledge/working", "meter": "/meter"}[command]
        for key in ("query", "category", "project_id", "tab_id", "cursor", "hit", "index", "path", "directory", "offset", "encoding"):
            value = getattr(args, key, None)
            if value is not None:
                query["q" if key == "query" else key] = value
    elif command == "read-tab-memory":
        route = "/memory"
        filters = {"q": args.query, "regex": args.regex, "from": args.from_date, "to": args.to_date,
                   "from_entry": args.from_entry, "to_entry": args.to_entry, "before": args.before, "limit": args.limit}
        query = {key: value for key, value in filters.items() if value is not None}
        if args.message:
            if args.message in (".", "..") or query:
                raise ValueError("读取单条消息时只能同时使用 --offset")
            route += "/" + quote(args.message, safe="")
            if args.offset is not None:
                query["offset"] = args.offset
        elif args.offset is not None:
            raise ValueError("--offset 需要与 --message 一起使用")
        if args.fulltext or args.literal:
            if not args.query:
                raise ValueError("--fulltext 或 --literal 需要与 --query 一起使用")
            query["mode"] = "literal" if args.literal else "fulltext"
        if args.tab_id:
            query["tab_id"] = args.tab_id
    elif command in ("list-feedback", "read-feedback"):
        route = "/feedback"
        if args.scope:
            query["scope"] = args.scope
        if command == "read-feedback":
            route += "/" + quote(args.record_id, safe="")
        else:
            for key in ("project_id", "user_id", "tab_id", "state", "time_field", "from", "to", "before", "limit"):
                value = getattr(args, key)
                if value is not None:
                    query[key] = value
    elif command == "delete-feedback":
        route = "/feedback/" + quote(args.record_id, safe="") + "/delete"
        return route, "", json.dumps({"base_revision": args.base_revision}).encode()
    elif command == "dream" and not args.write:
        route = "/knowledge/dreams"
        query["scope"] = args.scope
    elif command == "find-knowledge":
        route = "/knowledge"
        query = {key: value for key, value in {"read_match": 1 if args.read_match else None, "q": args.query, "scope": args.scope, "kind": args.kind, "limit": args.limit,
                 "project_id": args.project_id, "offset": args.offset}.items() if value is not None}
    elif command == "read-knowledge":
        if not args.item_id or args.item_id in (".", ".."):
            raise ValueError("需要有效的知识条目标识")
        route = f"/knowledge/{args.scope}/{args.kind}/" + quote(args.item_id, safe="")
        if args.project_id:
            query["project_id"] = args.project_id
        if args.owner_id:
            query["owner_id"] = args.owner_id
        if args.history:
            query["history"] = "1"
        if args.revision is not None:
            query["revision"] = args.revision
    elif command in ("list-knowledge-access", "set-knowledge-access"):
        route = "/knowledge/access"
        query = {"scope": args.scope, "kind": args.kind, "item_id": args.item_id}
        if args.project_id:
            query["project_id"] = args.project_id
        if command == "set-knowledge-access":
            return route, urlencode(query), json.dumps({"user_id": args.user_id, "allowed": not args.revoke}).encode()
    elif command == "remote-list":
        route = "/remote"
        if args.link_id:
            query["link_id"] = args.link_id
        if args.message_id:
            query["message_id"] = args.message_id
    elif command in ("list-tabs", "inbox"):
        route = "/tabs" if command == "list-tabs" else "/inbox"
        if args.cursor:
            query["cursor"] = args.cursor
        if command == "list-tabs":
            if args.project_id:
                query["project_id"] = args.project_id
            if args.project_name:
                query["project_name"] = args.project_name
            if args.include_latest:
                query["include_latest"] = "true"
            if args.include_ended:
                query["include_ended"] = "true"
            if args.children:
                query["children"] = "true"
    elif command == "channel-targets":
        route = "/channel-targets"
    elif command == "channel-notices":
        route = "/channel-notices"
    elif command == "continue-channel-notice":
        body = {"message_id": args.message_id, "route_id": args.route_id}
        return "/channel-notices/continue", "", json.dumps(body).encode()
    elif command == "execution-options":
        route = "/execution-options"
        if args.agent_id:
            query["agent_id"] = args.agent_id
        if args.include_quota:
            query["include_quota"] = "true"
    elif command in ("read-tab", "delete-tab", "tab-controls", "update-tab-controls", "tab-environments", "switch-tab-environment", "stop-child-turn"):
        if not args.tab_id or args.tab_id in (".", ".."):
            raise ValueError("需要有效的 tab_id")
        route = "/tabs/" + quote(args.tab_id, safe="")
        if command == "tab-environments":
            if args.environment_id:
                query["environment_id"] = args.environment_id
            route += "/environments"
        if command == "switch-tab-environment":
            if (args.model is None) != (args.effort is None) or (args.provider is not None and args.model is None):
                raise ValueError("切换账号时可省略模型设置。显式覆盖需要同时提供 --model 和 --effort")
            body = {key: getattr(args, key) for key in
                    ("request_id", "environment_id", "expected_native_id", "model", "effort", "provider")
                    if getattr(args, key) is not None}
            return route + "/environments", "", json.dumps(body).encode()
        if command == "delete-tab":
            body = {"request_id": args.request_id, "delete_history": args.delete_history}
            if args.reviewed_result_id:
                body["reviewed_result_id"] = args.reviewed_result_id
            return route + "/delete", "", json.dumps(body).encode()
        if command == "stop-child-turn":
            body = {"request_id": args.request_id, "native_id": args.native_id, "turn_id": args.turn_id}
            return route + "/stop", "", json.dumps(body).encode()
        if command in ("tab-controls", "update-tab-controls"):
            route += "/controls"
        if command == "update-tab-controls":
            execution = {key: value for key, value in (
                ("model_id", args.model_id), ("reasoning_effort", args.reasoning_effort), ("service_tier", args.service_tier)
            ) if value is not None}
            if not execution:
                raise ValueError("至少指定一个要修改的模型参数")
            return route, "", json.dumps({"request_id": args.request_id, "execution": execution}).encode()
    elif command == "read-message":
        if not args.message_id or args.message_id in (".", ".."):
            raise ValueError("需要有效的 message_id")
        route = "/inbox/" + quote(args.message_id, safe="")
    elif command in ("read-batch", "seal-batch"):
        if not args.batch_id or args.batch_id in (".", ".."):
            raise ValueError("需要有效的 batch_id")
        route = "/batches/" + quote(args.batch_id, safe="")
        if command == "seal-batch":
            payload = {"request_id": args.request_id}
            if args.wake_when is not None:
                payload["wake_when"] = args.wake_when
            return route + "/seal", "", json.dumps(payload).encode()
    elif command == "operation":
        if not args.request_id or args.request_id in (".", ".."):
            raise ValueError("需要有效的 request_id")
        route = "/operations/" + quote(args.request_id, safe="")
    else:
        body = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
        if len(body) > MAX_INPUT_BYTES:
            raise ValueError("请求正文过大")
        try:
            value = json.loads(body)
        except (ValueError, RecursionError):
            raise ValueError("请求正文必须是 JSON 对象") from None
        if command == "dream":
            return "/knowledge/dreams", urlencode({**query, "scope": args.scope}), body
        if command == "call-batch":
            if not isinstance(value, dict) or not isinstance(value.get("calls"), list):
                raise ValueError("请求正文必须包含 calls 数组")
            return "/invoke-batch", "", body
        if command == "call-api":
            if not isinstance(value, dict) or not ("endpoint_id" in value or {"resource", "operation"} <= value.keys()):
                raise ValueError("需要 resource 和 operation 或 endpoint_id")
            return "/invoke", "", body
        if command == "record-feedback":
            if not isinstance(value, dict):
                raise ValueError("请求正文必须是 JSON 对象")
            return "/feedback", "", body
        if not isinstance(value, dict) or not isinstance(value.get("request_id"), str) or not value["request_id"].strip():
            raise ValueError("请求正文必须包含 request_id")
        if command == "review-batch":
            if not args.batch_id or args.batch_id in (".", ".."):
                raise ValueError("需要有效的 batch_id")
            return "/batches/" + quote(args.batch_id, safe="") + "/review", "", body
        if command == "replace-working":
            return "/knowledge/working", "", body
        if command == "write-knowledge":
            return f"/knowledge/{args.scope}/revisions", urlencode(query), body
        return {"remote-send": "/remote", "channel-send": "/channel-send", "create-tab": "/tabs", "send-message": "/messages", "channel-update": "/channel-update", "open-batch": "/batches",
                "write-scheduled-task": "/scheduled-tasks"}[command], "", body
    return route, urlencode(query), None


def print_response(response, token, *, tool_help=False):
    data = response.read(MAX_RESPONSE_BYTES + 1)
    if len(data) > MAX_RESPONSE_BYTES:
        raise ValueError("协作 API 响应过大")
    try:
        value = json.loads(data)
        if not isinstance(value, dict):
            raise ValueError()
        if tool_help:
            value = value["result"]["structuredContent"]
        result = json.dumps(value, ensure_ascii=False)
        if token in result:
            raise ValueError()
    except (ValueError, RecursionError, KeyError, TypeError):
        raise ValueError("协作 API 未返回可读取的 JSON 对象") from None
    print(result)
    if tool_help and "inputSchema" not in value:
        raise ValueError("请核对工具名和动作名")


def open_request(opener, request):
    # The listener can briefly disappear during a local platform reload.
    if request.get_method() != "GET" or urlsplit(request.full_url).hostname not in ("127.0.0.1", "::1"):
        # Dream runs have a bounded 15-minute model budget. Never replay a write.
        dream = request.get_method() == "POST" and urlsplit(request.full_url).path.endswith("/knowledge/dreams")
        return opener.open(request, timeout=930 if dream else 30)

    deadline = time.monotonic() + READ_STARTUP_WAIT_SECONDS
    while True:
        try:
            return opener.open(request, timeout=min(30, max(0.1, deadline - time.monotonic())))
        except URLError as error:
            remaining = deadline - time.monotonic()
            if not isinstance(error.reason, ConnectionRefusedError) or remaining <= 0:
                raise
            time.sleep(min(1, remaining))


def transport_request(base, value):
    if not isinstance(value, dict):
        raise ValueError("请求正文必须是 JSON 对象")
    endpoint = value.get("endpoint_id", "")
    match = re.fullmatch(r"(GET|WS|POST|PUT|PATCH|DELETE) (/api/[A-Za-z0-9_:/.-]+)", endpoint) if isinstance(endpoint, str) else None
    if not match:
        raise ValueError("需要目录中的接口 ID")
    method, template = match.groups()
    params = value.get("path_params", {})
    names = re.findall(r":([A-Za-z_][A-Za-z_0-9]*)", template)
    if not isinstance(params, dict) or set(params) != set(names):
        raise ValueError("缺少或无效的接口路径参数")
    for param in params.values():
        if not isinstance(param, str) or not param or len(param) > 512 or param in (".", "..") or re.search(r"[/\\\x00-\x1f\x7f]", param):
            raise ValueError("无效的接口路径参数")
    path = re.sub(r":([A-Za-z_][A-Za-z_0-9]*)", lambda match: quote(params[match[1]], safe=""), template)
    query = value.get("query", {})
    if not isinstance(query, dict) or not all(isinstance(v, str) for v in query.values()):
        raise ValueError("查询参数值必须是字符串")
    query = urlencode(query)
    if len(query) > 16384:
        raise ValueError("接口查询参数过长")
    return method, endpoint, urlunsplit((base.scheme, base.netloc, path, query, ""))


def call_transport(args, base, token):
    raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if len(raw) > MAX_INPUT_BYTES:
        raise ValueError("请求正文过大")
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError):
        raise ValueError("请求正文必须是 JSON 对象") from None
    method, endpoint, url = transport_request(base, value)
    if args.command == "call-socket":
        if method not in ("GET", "WS") or set(value) - {"endpoint_id", "path_params", "query", "frames", "max_messages", "timeout_ms", "until_type"}:
            raise ValueError("无效的 WebSocket 请求")
        socket = Path(__file__).with_name("platform_socket.mjs")
        return subprocess.run(["node", str(socket)], input=json.dumps({**value, "url": url}),
                              text=True, timeout=70, check=False).returncode
    allowed = {"endpoint_id", "path_params", "query", "body"}
    source_path = args.upload or args.json
    if method == "WS" or set(value) - allowed or (source_path and "body" in value):
        raise ValueError("无效的 HTTP 传输请求")
    if not 1 <= args.timeout <= 600 or args.lines is not None and not 1 <= args.lines <= 100000:
        raise ValueError("无效的传输时间或行数上限")
    if method == "GET" and (source_path or "body" in value):
        raise ValueError("GET 请求不可带正文")
    headers = {"Authorization": "Bearer " + token, "X-Agent-Docs-Endpoint": endpoint}
    data = None
    if "body" in value:
        data = json.dumps(value["body"]).encode()
        headers["Content-Type"] = "application/json"
    opener = build_opener(ProxyHandler({}), NoRedirect())
    # Reserve the output before dispatch so an existing file never causes an
    # otherwise successful mutation to lose its authoritative response.
    fd = os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as output:
            if source_path:
                if not source_path.is_file():
                    raise ValueError("上传来源必须是普通文件")
                with source_path.open("rb") as source:
                    info = os.fstat(source.fileno())
                    if not stat.S_ISREG(info.st_mode):
                        raise ValueError("上传来源必须是普通文件")
                    headers.update({"Content-Type": "application/json" if args.json else "application/octet-stream",
                                    "Content-Length": str(info.st_size)})
                    request = Request(url, method=method, headers=headers, data=source)
                    with opener.open(request, timeout=args.timeout) as response:
                        copy_transport_response(response, output, args.lines)
            else:
                request = Request(url, method=method, headers=headers, data=data)
                with opener.open(request, timeout=args.timeout) as response:
                    copy_transport_response(response, output, args.lines)
        print(json.dumps({"output": str(args.output)}))
        return 0
    except BaseException:
        args.output.unlink(missing_ok=True)
        raise


def copy_transport_response(response, output, lines):
    remaining = 512 * 1024 * 1024
    if lines is not None:
        for _ in range(lines):
            line = response.readline(MAX_RESPONSE_BYTES + 1)
            if not line:
                return
            remaining -= len(line)
            if remaining < 0 or len(line) > MAX_RESPONSE_BYTES:
                raise ValueError("事件流超过大小上限")
            output.write(line)
        return
    while chunk := response.read(min(remaining + 1, 65536)):
        remaining -= len(chunk)
        if remaining < 0:
            raise ValueError("接口响应超过 512 MiB")
        output.write(chunk)


def report_unconfirmed(command, body):
    if command in ("call-transport", "call-socket"):
        message = "传输结果待确认。请按接口说明核对目标状态。"
    elif body is None or command == "describe-tool":
        message = "平台 API 暂时无法连接，查询未完成。"
    elif command == "record-feedback":
        message = "提交结果待确认。请沿用同一来源和原参数重试。"
    elif command == "dream":
        message = "请读取梦境版本和记录，核实执行结果。"
    elif command == "write-knowledge":
        message = "提交结果待确认。请用原 request_id 和相同参数重试。"
    elif command == "delete-feedback":
        message = "删除结果待确认。请用原记录 ID 和版本重试删除，再核对列表。"
    elif command == "set-knowledge-access":
        message = "授权结果待确认。请用 list-knowledge-access 查看当前名单。"
    elif command == "continue-channel-notice":
        message = "续接结果待确认。请用 channel-notices 核对原消息和通知路由。"
    elif command == "call-batch":
        message = "批量结果待确认。请逐项核对原请求的回执或目标状态。"
    elif command == "call-api" and "request_id" not in json.loads(body):
        message = "平台读取未完成，请重试读取。"
    elif command == "call-api" and os.environ.get("AGENT_MANAGER_COLLABORATION_SESSION", "").startswith("sp1."):
        request_id = json.loads(body).get("request_id", "")
        if not isinstance(request_id, str) or not re.fullmatch(r"[\w-]{1,100}", request_id):
            request_id = "请核对原请求编号"
        message = f"提交结果待确认。请由原目标 agent 核对回执及业务结果，request_id={request_id}。不要自动重发。"
    else:
        message = "提交结果待确认。请用 operation 和原 request_id 查询回执。"
    print(message, file=sys.stderr)


def main():
    args = parse_args()
    body = None
    try:
        base, token = platform_connection()
        if token.startswith("sp1.") and args.command not in ("discover-api", "search-api", "describe-api", "call-api"):
            raise ValueError("定时程序只支持 discover-api、search-api、describe-api 和 call-api")
        if args.command in ("call-transport", "call-socket"):
            return call_transport(args, base, token)
        route, query, body = make_request(args)
        url = urlunsplit((base.scheme, base.netloc, base.path.rstrip("/") + route, query, ""))
        headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        if args.command == "describe-tool":
            headers["Accept"] = "application/json, text/event-stream"
        request = Request(url, data=body, headers=headers, method="PUT" if args.command == "set-knowledge-access" else None)
        opener = build_opener(ProxyHandler({}), NoRedirect())
        with open_request(opener, request) as response:
            print_response(response, token, tool_help=args.command == "describe-tool")
        return 0
    except HTTPError as error:
        try:
            if args.command != "call-transport":
                print_response(error, token)
        except (ValueError, OSError):
            pass
        finally:
            error.close()
        print(f"协作 API 返回 HTTP {error.code}", file=sys.stderr)
        if error.code >= 500:
            report_unconfirmed(args.command, body)
    except (URLError, OSError, TimeoutError, subprocess.TimeoutExpired):
        report_unconfirmed(args.command, body)
    except ValueError as error:
        print(str(error), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
