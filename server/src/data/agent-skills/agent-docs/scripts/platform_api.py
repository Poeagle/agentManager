#!/usr/bin/env python3
"""Use AgentManager workflows from a managed tab."""
import argparse
import json
import os
import sys
import time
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
    search = commands.add_parser("search-api", help="Find documented APIs by keyword")
    search.add_argument("query")
    search.add_argument("--method", type=str.upper, choices=["GET", "POST", "PUT", "PATCH", "DELETE", "WS"])
    search.add_argument("--limit", type=int, choices=range(1, 11), default=5)
    describe = commands.add_parser("describe-api", help="Read one API definition by endpoint ID")
    describe.add_argument("endpoint_id")
    for command in ("list-projects", "list-scheduled-tasks"):
        listing = commands.add_parser(command)
        listing.add_argument("--query", help="Filter by name")
        listing.add_argument("--limit", type=int)
        listing.add_argument("--offset", type=int)
        if command == "list-scheduled-tasks":
            listing.add_argument("--project-id")
    project = commands.add_parser("read-project")
    project.add_argument("project_id")
    for command in ("read-scheduled-task", "scheduled-task-runs"):
        tasks = commands.add_parser(command)
        tasks.add_argument("task_id")
    commands.add_parser("write-scheduled-task", help="Read a create, update or run request as JSON from stdin")
    memory = commands.add_parser("read-tab-memory", help="Read archived public dialogue from the current tab")
    search_pattern = memory.add_mutually_exclusive_group()
    search_pattern.add_argument("--query")
    search_pattern.add_argument("--regex")
    memory.add_argument("--from", dest="from_date")
    memory.add_argument("--to", dest="to_date")
    memory.add_argument("--from-entry", type=int)
    memory.add_argument("--to-entry", type=int)
    memory.add_argument("--before")
    memory.add_argument("--limit", type=int, choices=range(1, 21))
    memory.add_argument("--message")
    memory.add_argument("--offset", type=int)
    commands.add_parser("call-api", help="Call a published API marked invoke=true with JSON arguments from stdin")
    knowledge = commands.add_parser("find-knowledge", help="Search published project and platform memory and Skills")
    knowledge.add_argument("query", nargs="?")
    knowledge.add_argument("--scope", choices=["project", "platform"])
    knowledge.add_argument("--project-id", help="Read an accessible project")
    knowledge.add_argument("--kind", choices=["memory", "skill"])
    knowledge.add_argument("--limit", type=int, choices=range(1, 51))
    read_knowledge = commands.add_parser("read-knowledge", help="Read one published shared item")
    read_knowledge.add_argument("scope", choices=["project", "platform"])
    read_knowledge.add_argument("kind", choices=["memory", "skill"])
    read_knowledge.add_argument("item_id")
    read_knowledge.add_argument("--project-id", help="Read an accessible project")
    read_knowledge.add_argument("--history", action="store_true", help="Include current metadata and archived entries")
    read_knowledge.add_argument("--revision", type=int, help="Read only if this is the current change number")
    write = commands.add_parser("write-knowledge", help="Apply a shared knowledge change from JSON stdin")
    write.add_argument("--scope", choices=["project", "platform"], default="project")
    tabs = commands.add_parser("list-tabs")
    tabs.add_argument("--cursor")
    tabs.add_argument("--project-id")
    tabs.add_argument("--include-ended", action="store_true")
    tabs.add_argument("--children", action="store_true")
    read = commands.add_parser("read-tab")
    read.add_argument("tab_id")
    controls = commands.add_parser("tab-controls", help="Read the target's current settings and available models")
    controls.add_argument("tab_id")
    edit = commands.add_parser("update-tab-controls", help="Change an owned tab's settings")
    edit.add_argument("tab_id")
    edit.add_argument("--request-id", required=True)
    edit.add_argument("--model-id")
    edit.add_argument("--reasoning-effort")
    edit.add_argument("--service-tier")
    environments = commands.add_parser("tab-environments", help="List usable Codex environments and optionally read the target model choices")
    environments.add_argument("tab_id")
    environments.add_argument("--environment-id")
    switch = commands.add_parser("switch-tab-environment", help="Move an idle Codex tab to another authorized environment with its history")
    switch.add_argument("tab_id")
    switch.add_argument("--request-id", required=True)
    switch.add_argument("--environment-id", required=True)
    switch.add_argument("--expected-native-id", required=True)
    switch.add_argument("--model", required=True)
    switch.add_argument("--effort", required=True)
    switch.add_argument("--provider")
    inbox = commands.add_parser("inbox")
    inbox.add_argument("--cursor")
    incoming = commands.add_parser("read-message")
    incoming.add_argument("message_id")
    commands.add_parser("open-batch", help="Read the batch request JSON from stdin")
    batch = commands.add_parser("read-batch")
    batch.add_argument("batch_id")
    seal = commands.add_parser("seal-batch")
    seal.add_argument("batch_id")
    seal.add_argument("--request-id", required=True)
    options = commands.add_parser("execution-options")
    options.add_argument("--agent-id")
    options.add_argument("--include-quota", action="store_true")
    commands.add_parser("create-tab", help="Read the creation request JSON from stdin")
    removal = commands.add_parser("delete-tab", help="Close a tab and optionally delete its history")
    removal.add_argument("tab_id")
    removal.add_argument("--request-id", required=True)
    removal_mode = removal.add_mutually_exclusive_group()
    removal_mode.add_argument("--delete-history", action="store_true")
    removal_mode.add_argument("--reviewed-result-id", help="Close an idle direct child using its accepted result ID")
    stop = commands.add_parser("stop-child-turn", help="Stop a confirmed turn in a direct child tab")
    stop.add_argument("tab_id")
    stop.add_argument("--request-id", required=True)
    stop.add_argument("--native-id", required=True)
    stop.add_argument("--turn-id", required=True)
    commands.add_parser("send-message", help="Read the delivery request JSON from stdin")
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
    if command == "capabilities":
        route = "/capabilities"
    elif command == "search-api":
        route = "/apis"
        query = {"q": args.query, "limit": args.limit}
        if args.method:
            query["method"] = args.method
    elif command == "describe-api":
        route = "/apis"
        query = {"endpoint_id": args.endpoint_id}
    elif command in ("list-projects", "list-scheduled-tasks"):
        route = "/projects" if command == "list-projects" else "/scheduled-tasks"
        query = {key: value for key, value in {"q": args.query, "limit": args.limit, "offset": args.offset,
                 "project_id": getattr(args, "project_id", None)}.items() if value is not None}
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
    elif command == "find-knowledge":
        route = "/knowledge"
        query = {key: value for key, value in {"q": args.query, "scope": args.scope, "kind": args.kind, "limit": args.limit,
                 "project_id": args.project_id}.items() if value is not None}
    elif command == "read-knowledge":
        if not args.item_id or args.item_id in (".", ".."):
            raise ValueError("需要有效的知识条目标识")
        route = f"/knowledge/{args.scope}/{args.kind}/" + quote(args.item_id, safe="")
        if args.project_id:
            query["project_id"] = args.project_id
        if args.history:
            query["history"] = "1"
        if args.revision is not None:
            query["revision"] = args.revision
    elif command in ("list-tabs", "inbox"):
        route = "/tabs" if command == "list-tabs" else "/inbox"
        if args.cursor:
            query["cursor"] = args.cursor
        if command == "list-tabs":
            if args.project_id:
                query["project_id"] = args.project_id
            if args.include_ended:
                query["include_ended"] = "true"
            if args.children:
                query["children"] = "true"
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
            return route + "/seal", "", json.dumps({"request_id": args.request_id}).encode()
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
        if command == "call-api":
            if not isinstance(value, dict) or not isinstance(value.get("endpoint_id"), str):
                raise ValueError("请求正文必须包含 endpoint_id")
            return "/invoke", "", body
        if not isinstance(value, dict) or not isinstance(value.get("request_id"), str) or not value["request_id"].strip():
            raise ValueError("请求正文必须包含 request_id")
        if command == "write-knowledge":
            return f"/knowledge/{args.scope}/revisions", "", body
        return {"create-tab": "/tabs", "send-message": "/messages", "open-batch": "/batches",
                "write-scheduled-task": "/scheduled-tasks"}[command], "", body
    return route, urlencode(query), None


def print_response(response, token):
    data = response.read(MAX_RESPONSE_BYTES + 1)
    if len(data) > MAX_RESPONSE_BYTES:
        raise ValueError("协作 API 响应过大")
    try:
        value = json.loads(data)
        if not isinstance(value, dict):
            raise ValueError()
        result = json.dumps(value, ensure_ascii=False)
        if token in result:
            raise ValueError()
    except (ValueError, RecursionError):
        raise ValueError("协作 API 未返回可读取的 JSON 对象") from None
    print(result)


def open_request(opener, request):
    # The listener can briefly disappear during a local platform reload.
    if request.get_method() != "GET" or urlsplit(request.full_url).hostname not in ("127.0.0.1", "::1"):
        return opener.open(request, timeout=30)

    deadline = time.monotonic() + READ_STARTUP_WAIT_SECONDS
    while True:
        try:
            return opener.open(request, timeout=min(30, max(0.1, deadline - time.monotonic())))
        except URLError as error:
            remaining = deadline - time.monotonic()
            if not isinstance(error.reason, ConnectionRefusedError) or remaining <= 0:
                raise
            time.sleep(min(1, remaining))


def main():
    args = parse_args()
    body = None
    try:
        base, token = platform_connection()
        route, query, body = make_request(args)
        url = urlunsplit((base.scheme, base.netloc, base.path.rstrip("/") + route, query, ""))
        headers = {"Authorization": "Bearer " + token, "Accept": "application/json"}
        if body is not None:
            headers["Content-Type"] = "application/json"
        request = Request(url, data=body, headers=headers)
        opener = build_opener(ProxyHandler({}), NoRedirect())
        with open_request(opener, request) as response:
            print_response(response, token)
        return 0
    except HTTPError as error:
        try:
            print_response(error, token)
        except (ValueError, OSError):
            pass
        finally:
            error.close()
        print(f"协作 API 返回 HTTP {error.code}", file=sys.stderr)
    except (URLError, OSError, TimeoutError):
        if body is None:
            print("平台 API 暂时无法连接，查询未完成。", file=sys.stderr)
        else:
            print("协作 API 连接未确认。提交操作请用原 request_id 查询状态。", file=sys.stderr)
    except ValueError as error:
        print(str(error), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
