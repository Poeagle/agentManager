"""Freehand 0.2.1 entry point. Managed by the platform on Linux and macOS."""
import asyncio
import http.client
import json
import os
import re
import socket
import sys
import threading


class BridgeConnection(http.client.HTTPConnection):
    """A local HTTP request over the current runtime's private Unix socket."""

    def connect(self):
        if (self.host, self.port) != ("127.0.0.1", 8123):
            raise OSError("Unknown Freehand endpoint")
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(os.path.join(os.environ["AGENT_BRIDGE"], "api.sock"))


def bridge_opener(*, track=None, check_cancel=None):
    import urllib.request
    from freehand.runtime import auth

    class Connection(BridgeConnection):
        def connect(self):
            if check_cancel:
                check_cancel()
            super().connect()
            if track:
                track(self.sock)

    class Handler(urllib.request.HTTPHandler):
        def http_open(self, req):
            return self.do_open(Connection, req)

    return urllib.request.build_opener(urllib.request.ProxyHandler({}), auth._NoRedirect, Handler())


def socket_messages_client(api_key, base_url, max_retries=0, timeout=300, google=False):
    # Freehand's Messages provider uses the Anthropic SDK, not urllib.
    import anthropic
    import httpx2
    if base_url != "http://127.0.0.1:8123" or google:
        raise OSError("Unknown Freehand endpoint")
    transport = httpx2.HTTPTransport(uds=os.path.join(os.environ["AGENT_BRIDGE"], "api.sock"))
    client = httpx2.Client(transport=transport, trust_env=False, follow_redirects=False, timeout=timeout)
    return anthropic.Anthropic(api_key=api_key, base_url=base_url, max_retries=0,
                               timeout=timeout, http_client=client)


def socket_run(acp, options):
    import tempfile
    from types import SimpleNamespace
    from freehand import acp_mcp
    from freehand.runtime import auth, pylaunch

    # 0.2.1 hardcodes /tmp for the ACP broker and starts a fresh interpreter for
    # HTTP MCP. Keep both in the private runtime directory, including on session/load.
    acp_mcp.tempfile = SimpleNamespace(
        mkdtemp=lambda prefix, dir: tempfile.mkdtemp(prefix=prefix, dir=os.environ["TMPDIR"])
    )
    acp_mcp.pylaunch = SimpleNamespace(
        child_env=pylaunch.child_env,
        module_command=lambda module: [sys.executable, "-I", "-B", __file__, "mcp"],
    )
    from freehand.runtime import providers
    providers.anthropic_client = socket_messages_client
    auth.api_opener = bridge_opener
    return acp.run(options)


def approve():
    connection = BridgeConnection if "AGENT_BRIDGE" in os.environ else http.client.HTTPConnection
    client = connection("127.0.0.1", 8123, timeout=115)
    client.request("POST", "/approve", sys.stdin.buffer.read())
    status = client.getresponse().status
    if status != 204:
        reason = {
            400: "命令格式或长度不符合要求",
            403: "命令审批被拒绝",
            408: "命令审批超时（110 秒）",
            409: "命令审批已取消",
            410: "当前轮次已结束或已停止",
            413: "命令审批请求过大",
        }.get(status, "命令审批未通过")
        sys.exit(reason + "，命令未执行。")


async def copy(reader, writer):
    while data := await reader.read(65536):
        writer.write(data)
        await writer.drain()


async def relay(reader, writer):
    peer = None
    try:
        source, peer = await asyncio.open_unix_connection("/run/octo/api.sock")
        tasks = [asyncio.create_task(copy(reader, peer)), asyncio.create_task(copy(source, writer))]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    finally:
        writer.close()
        if peer:
            peer.close()


def install_reply_fallback(control):
    # ACP 0.2.1 forwards deltas only. Some compatible APIs answer a stream
    # request with JSON instead. Use the accepted final reply once in that case.
    class Agent(control.Agent):
        streamed = False

        def observe(self, kind, **data):
            if kind == "model_call":
                self.streamed = False
            elif kind == "stream" and data["event"] == "response.output_text.delta" and data["data"].get("delta"):
                self.streamed = True
            super().observe(kind, **data)

        def submit(self, *args, **kwargs):
            status, reply = super().submit(*args, **kwargs)
            if status == "replied" and reply and not self.streamed:
                self.observe("stream", event="response.output_text.delta", data={"delta": reply})
            return status, reply

    control.Agent = Agent


def install_steering(acp, control):
    sent = object()
    rejected = {"disposition": "rejected"}

    class Agent(control.Agent):
        acp_prompt = None

        def run_turn(self, interactive=False):
            # 0.2.1 would take leftover steers as separate Controller.turn calls.
            # Drain them inside the original submit, with the original loop budget.
            if self.acp_prompt is None:
                return super().run_turn(interactive=interactive)
            ctl, _ = self.acp_prompt
            limit = self.cfg.get("max_turns")
            start = self.meta["turn"]
            try:
                while True:
                    status, reply = super().run_turn(interactive=interactive)
                    with ctl.lock, self._inbox_lock:
                        if status not in ("replied", "done") or not self._inbox:
                            self.acp_prompt = None
                            return status, reply
                        if limit:
                            left = int(limit) - (self.meta["turn"] - start)
                            if left <= 0:
                                self.acp_prompt = None
                                return "stopped_max_turns", "Freehand turn limit reached"
                            self.cfg["max_turns"] = left
            finally:
                with ctl.lock:
                    self.acp_prompt = None
                    if limit:
                        self.cfg["max_turns"] = limit

    class Conversation(acp.Conversation):
        def replay(self):
            # The controller already loaded the native session. The platform reads
            # its own journal and discards historical ACP updates during startup.
            pass

        def prompt(self, rid, blocks, finish):
            with self.ctl.lock, self.lock:
                if self.active:
                    raise acp.RpcError(-32000, "A prompt is already running.")
                self.ctl.agent.acp_prompt = (self.ctl, rid)
                try:
                    super().prompt(rid, blocks, finish)
                except Exception:
                    self.ctl.agent.acp_prompt = None
                    raise

    class Server(acp.Server):
        def dispatch(self, method, params, rid):
            if method != "_octoally/steer":
                return super().dispatch(method, params, rid)
            sid, prompt_id, blocks = params.get("sessionId"), params.get("promptId"), params.get("prompt")
            conv = self.sessions.get(sid) if self.initialized and isinstance(sid, str) else None
            if conv is None or type(prompt_id) is not int or not isinstance(blocks, list):
                return rejected
            if any(not isinstance(b, dict) or b.get("type") not in ("text", "image") for b in blocks):
                return rejected
            try:
                text, images = acp.content(blocks)
            except acp.RpcError:
                return rejected
            ctl = conv.ctl
            # Controller.send starts a new worker when idle. Hold its RLock
            # through send and the acknowledgement, before any more ACP output.
            with ctl.lock, conv.lock:
                if (not conv.active or conv.cancelled or not ctl.busy or ctl.stopping or ctl.closed
                        or ctl.agent.acp_prompt != (ctl, prompt_id)):
                    return rejected
                try:
                    disposition = ctl.send(text, images, mode="steer")
                except control.ControlError:
                    return rejected
                except Exception:
                    # The queue may already have changed before an observer failed.
                    disposition = "unknown"
                result = {"disposition": "queued" if disposition == "queued" else "unknown"}
                super().finish(rid, {"result": result})
                return sent

        def finish(self, rid, reply):
            # Server.receive also finishes synchronous extension methods.
            if reply.get("result") is not sent:
                super().finish(rid, reply)

    control.Agent = Agent
    acp.Conversation = Conversation
    acp.Server = Server


def resume_provider(session, control, directory, options):
    # Providers store different transcript formats. Use the engine's own
    # conversion under its idle-session lock before ACP loads the new config.
    with session.locked(directory):
        config = directory / "config.json"
        saved = json.loads(config.read_text())
        if saved.get("provider", "openai-responses") != options["provider"]:
            agent = control.Agent(directory)
            agent.start()
            agent.switch_api(**options)
        session.apply_run_overrides(saved, options)
        session._atomic_write_json(config, saved)


def run():
    from freehand import acp, control, session

    install_reply_fallback(control)
    install_steering(acp, control)

    remote, options = sys.argv[1], json.loads(sys.argv[2])
    if options.get("provider") == "anthropic":
        # The SDK requires a token. The private bridge discards all client credentials.
        os.environ["FREEHAND_LOCAL_KEY"] = "local-transport"
    # ACP load ignores launch overrides.
    if remote:
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", remote):
            sys.exit(1)
        directory = session.sessions_dir() / remote
        if directory.is_symlink() or (directory / "config.json").is_symlink():
            sys.exit(1)
        resume_provider(session, control, directory, options)

    if "AGENT_BRIDGE" in os.environ:
        return socket_run(acp, options)

    loop = asyncio.new_event_loop()
    server = loop.run_until_complete(asyncio.start_server(relay, "127.0.0.1", 8123, backlog=16))
    threading.Thread(target=loop.run_forever, daemon=True).start()
    try:
        return acp.run(options)
    finally:
        loop.call_soon_threadsafe(server.close)
        loop.call_soon_threadsafe(loop.stop)


if __name__ == "__main__":
    if sys.argv[1:] == ["approve"]:
        sys.exit(approve())
    if sys.argv[1:] == ["mcp"]:
        from freehand import acp_mcp, mcp

        mcp._OPENER = bridge_opener()
        sys.exit(acp_mcp.main())
    sys.exit(run())
