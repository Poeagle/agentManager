#!/usr/bin/env python3
"""Call the platform API supplied to an Agent Manager tab."""
import argparse
import json
import os
import shutil
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

MAX_INPUT_BYTES = 256 * 1024
MAX_RESPONSE_BYTES = 1024 * 1024
MAX_SKILL_FILE_BYTES = 16 * 1024 * 1024
MAX_SKILL_BYTES = 64 * 1024 * 1024

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("capabilities")
    commands.add_parser("list-skills", help="List the platform Skill catalog for this tab's account")
    for action in ("skill-files", "read-skill", "copy-skill"):
        skill = commands.add_parser(action)
        skill.add_argument("source", choices=("builtin", "personal"))
        skill.add_argument("id")
        if action == "read-skill":
            skill.add_argument("--file", default="SKILL.md")
        if action == "copy-skill":
            skill.add_argument("output", type=Path, help="New directory for this tab's local copy")
    tabs = commands.add_parser("list-tabs")
    tabs.add_argument("--cursor")
    tabs.add_argument("--include-ended", action="store_true")
    tabs.add_argument("--children", action="store_true")
    read = commands.add_parser("read-tab")
    read.add_argument("tab_id")
    controls = commands.add_parser("tab-controls", help="Read the target's current settings and available models")
    controls.add_argument("tab_id")
    edit = commands.add_parser("update-tab-controls", help="Change an existing child tab's settings")
    edit.add_argument("tab_id")
    edit.add_argument("--request-id", required=True)
    edit.add_argument("--model-id")
    edit.add_argument("--reasoning-effort")
    edit.add_argument("--service-tier")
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
    elif command == "list-skills":
        route = "/skills"
    elif command in ("skill-files", "read-skill", "copy-skill"):
        if not args.id or args.id.startswith("."):
            raise ValueError("需要目录返回的有效 Skill ID")
        route = "/skills/" + args.source + "/" + quote(args.id, safe="")
        if command == "read-skill":
            query["file"] = args.file
    elif command in ("list-tabs", "inbox"):
        route = "/tabs" if command == "list-tabs" else "/inbox"
        if args.cursor:
            query["cursor"] = args.cursor
        if command == "list-tabs":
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
    elif command in ("read-tab", "delete-tab", "tab-controls", "update-tab-controls", "stop-child-turn"):
        if not args.tab_id or args.tab_id in (".", ".."):
            raise ValueError("需要有效的 tab_id")
        route = "/tabs/" + quote(args.tab_id, safe="")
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
        if not isinstance(value, dict) or not isinstance(value.get("request_id"), str) or not value["request_id"].strip():
            raise ValueError("请求正文必须包含 request_id")
        return {"create-tab": "/tabs", "send-message": "/messages", "open-batch": "/batches"}[command], "", body
    return route, urlencode(query), None


def json_response(response, token):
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
    return value


def print_response(response, token):
    print(json.dumps(json_response(response, token), ensure_ascii=False))


def copy_skill(open_request, route, output, token):
    with open_request(route) as response:
        files = json_response(response, token).get("files")
    if not isinstance(files, list) or "SKILL.md" not in files or len(files) > 1000:
        raise ValueError("Skill 文件目录无效")
    if any(not isinstance(file, str) or any(char in file for char in "\\:\x00")
           or any(part in ("", ".", "..") or part.lower() == ".git" for part in file.split("/")) for file in files):
        raise ValueError("Skill 文件目录包含无效路径")
    if output.exists() or output.is_symlink():
        raise ValueError("Skill 输出目录已存在，请使用新目录")
    output.mkdir(mode=0o700)
    try:
        total = 0
        for file in files:
            query = urlencode({"file": file, "download": "1"})
            with open_request(route, query) as response:
                data = response.read(MAX_SKILL_FILE_BYTES + 1)
            total += len(data)
            if len(data) > MAX_SKILL_FILE_BYTES or total > MAX_SKILL_BYTES:
                raise ValueError("Skill 文件超过下载大小上限")
            destination = output.joinpath(*file.split("/"))
            destination.parent.mkdir(parents=True, exist_ok=True)
            with destination.open("xb") as stream:
                stream.write(data)
    except BaseException:
        shutil.rmtree(output)
        raise
    print(json.dumps({"path": str(output.resolve())}, ensure_ascii=False))


def main():
    args = parse_args()
    try:
        base, token = platform_connection()
        route, query, body = make_request(args)
        opener = build_opener(ProxyHandler({}), NoRedirect())

        def open_request(path, params="", data=None):
            url = urlunsplit((base.scheme, base.netloc, base.path.rstrip("/") + path, params, ""))
            headers = {"Authorization": "Bearer " + token}
            if data is not None:
                headers["Content-Type"] = "application/json"
            return opener.open(Request(url, data=data, headers=headers), timeout=30)

        if args.command == "copy-skill":
            copy_skill(open_request, route, args.output, token)
            return 0
        with open_request(route, query, body) as response:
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
        print("协作 API 连接未确认。提交操作请用原 request_id 查询状态。", file=sys.stderr)
    except ValueError as error:
        print(str(error), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
