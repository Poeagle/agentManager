#!/usr/bin/env python3
"""Read the Skills available to this platform agent."""
import argparse
import json
import os
import shutil
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

MAX_RESPONSE_BYTES = 1024 * 1024
MAX_SKILL_FILE_BYTES = 16 * 1024 * 1024
MAX_SKILL_BYTES = 64 * 1024 * 1024

class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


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


def copy_skill(open_request, route, output, token, selection):
    with open_request(route, urlencode(selection)) as response:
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
            query = urlencode({**selection, "file": file, "download": "1"})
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
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list")
    for command in ("files", "read", "copy"):
        skill = commands.add_parser(command)
        skill.add_argument("source", choices=("builtin", "personal", "platform", "project", "private-platform", "private-project"))
        skill.add_argument("id")
        skill.add_argument("--project-id", help="Read a Skill from an accessible project")
        skill.add_argument("--owner-id", metavar="VALUE", help="Use --owner-id=VALUE for IDs beginning with a hyphen. Owner ID of a Skill granted to you")
        if command == "read":
            skill.add_argument("--file", default="SKILL.md")
        if command == "copy":
            skill.add_argument("output", type=Path, help="New directory for the local copy")
    args = parser.parse_args()
    try:
        configured = os.environ.get("AGENT_MANAGER_SKILLS_URL", "")
        if not configured:
            old_url = os.environ.get("AGENT_MANAGER_COLLABORATION_URL", "").rstrip("/")
            if old_url.endswith("/api/agent-docs"):
                configured = old_url.removesuffix("/api/agent-docs") + "/api/skills/tab"
        token = os.environ.get("AGENT_MANAGER_COLLABORATION_SESSION", "")
        base = urlsplit(configured)
        local = base.scheme == "http" and base.hostname in ("127.0.0.1", "::1")
        if (not token or any(ord(char) < 33 or ord(char) > 126 for char in token)
                or not (local or base.scheme == "https") or not base.hostname
                or base.username is not None or base.password is not None or base.query or base.fragment
                or base.path.rstrip("/") != "/api/skills/tab"):
            raise ValueError("当前运行时未提供有效的平台 Skills 连接")
        opener = build_opener(ProxyHandler({}), NoRedirect())

        def open_request(path, params=""):
            url = urlunsplit((base.scheme, base.netloc, base.path.rstrip("/") + path, params, ""))
            return opener.open(Request(url, headers={"Authorization": "Bearer " + token}), timeout=30)

        route = "" if args.command == "list" else "/" + args.source + "/" + quote(args.id, safe="")
        query = {key: value for key in ("project_id", "owner_id") if (value := getattr(args, key, None))}
        if args.command == "copy":
            copy_skill(open_request, route, args.output, token, query)
        else:
            if args.command == "read":
                query["file"] = args.file
            with open_request(route, urlencode(query)) as response:
                print(json.dumps(json_response(response, token), ensure_ascii=False))
        return 0
    except HTTPError as error:
        error.close()
        print(f"平台 Skills API 返回 HTTP {error.code}", file=sys.stderr)
    except (URLError, OSError, TimeoutError):
        print("无法读取平台 Skills", file=sys.stderr)
    except ValueError as error:
        print(str(error), file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
