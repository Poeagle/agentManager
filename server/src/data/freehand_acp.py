"""Freehand 0.2.1 entry point. Managed by the platform on Linux and macOS."""
import asyncio
from contextvars import ContextVar
from email.utils import parsedate_to_datetime
import errno
import math
from functools import partial
import http.client
import io
import json
import os
import re
import socket
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request


class BridgeConnection(http.client.HTTPConnection):
    """A local HTTP request over the current runtime's private Unix socket."""

    def connect(self):
        if (self.host, self.port) != ("127.0.0.1", 8123):
            raise OSError("Unknown Freehand endpoint")
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(os.path.join(bridge_dir(), "api.sock"))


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
    transport = httpx2.HTTPTransport(uds=os.path.join(bridge_dir(), "api.sock"))
    client = httpx2.Client(transport=transport, trust_env=False, follow_redirects=False, timeout=timeout)
    return anthropic.Anthropic(api_key=api_key, base_url=base_url, max_retries=0,
                               timeout=timeout, http_client=client)


def connection_reason(error):
    if isinstance(error, urllib.error.URLError):
        error = error.reason
    if isinstance(error, socket.gaierror):
        return "dns"
    if isinstance(error, ssl.SSLCertVerificationError):
        return "certificate"
    if isinstance(error, (http.client.RemoteDisconnected, http.client.IncompleteRead, ssl.SSLEOFError, BrokenPipeError)):
        return "closed"
    if isinstance(error, ssl.SSLError):
        return "tls"
    if isinstance(error, TimeoutError):
        return "timeout"
    if isinstance(error, ConnectionRefusedError):
        return "refused"
    if isinstance(error, (ConnectionResetError, ConnectionAbortedError)):
        return "reset"
    if isinstance(error, OSError) and error.errno in (errno.ENETUNREACH, errno.EHOSTUNREACH):
        return "unreachable"
    if isinstance(error, OSError) and re.match(r"Tunnel connection failed: (502|503|504)\b", str(error)):
        return "proxy_unavailable"
    return "unknown"


CONNECT_BACKOFF = (0.5, 1, 2, 4, 8)


def wait_for_reconnect(delay, check_cancel):
    if not check_cancel:
        time.sleep(delay)
        return
    # There is no live socket to interrupt while waiting.
    while delay > 0:
        check_cancel()
        step = min(delay, 0.25)
        time.sleep(step)
        delay -= step


OVERLOAD_BACKOFF = (5, 10, 20)
# One budget per native POST, isolated across concurrent sessions and tool continuations.
overload_attempt = ContextVar("overload_attempt", default=None)


class RetryOverload(Exception):
    pass


def install_overload_retry(providers):
    # Repeat only the exact model POST. Each attempt gets a fresh socket tracker,
    # stream parser, cancellation hook and platform receipt. Never resubmit a turn.
    post = providers._post

    def send(agent, *args, **kwargs):
        for attempt in range(len(OVERLOAD_BACKOFF) + 1):
            agent._check_cancel()
            token = overload_attempt.set(attempt)
            try:
                return post(agent, *args, **kwargs)
            except RetryOverload as retry:
                wait_for_reconnect(retry.args[0], agent._check_cancel)
            finally:
                overload_attempt.reset(token)

    providers._post = send


def overloaded(error):
    if not isinstance(error, dict):
        return False
    code = error.get("code") or error.get("type")
    if code in ("server_overloaded", "server_is_overloaded", "overloaded_error", "policy_capacity_unavailable"):
        return True
    message = error.get("message")
    return (code in (None, "server_error", "service_unavailable_error", "error") and isinstance(message, str)
            and re.search(r"\b(?:servers?|model) (?:is |are )?(?:currently |temporarily )?(?:overloaded|at capacity)\b",
                          message[:512], re.I) is not None)


def overload_delay(headers, attempt):
    delay = OVERLOAD_BACKOFF[attempt]
    raw = headers.get("Retry-After") if headers else None
    if raw is None:
        return delay
    try:
        seconds = float(raw)
    except ValueError:
        try:
            seconds = parsedate_to_datetime(raw).timestamp() - time.time()
        except (ValueError, TypeError, OverflowError):
            return delay
    return max(delay, math.ceil(seconds)) if math.isfinite(seconds) else delay


def direct_open(do_open, check_cancel, connection, req, **kwargs):
    """Keep Freehand's socket tracking, TLS settings and urllib proxy handling."""
    receipt = req.model_receipt

    class Connection(connection):
        def _tunnel(self):
            receipt.phase = "proxy"
            super()._tunnel()
            receipt.phase = "tls"

        def request(self, *args, **kwargs):
            # Connect explicitly before http.client can write any part of the POST.
            timeout = self.timeout
            self.timeout = min(timeout, 10) if timeout is not None else 10
            for attempt in range(len(CONNECT_BACKOFF) + 1):
                if check_cancel:
                    check_cancel()
                if attempt:
                    receipt.transport["connectRetries"] = attempt
                receipt.phase = "connect"
                try:
                    self.connect()
                    break
                except OSError as exc:
                    if isinstance(exc, ssl.SSLError) or (self.sock is not None and receipt.phase == "connect"):
                        receipt.phase = "tls"
                    self.close()
                    reason = connection_reason(exc)
                    transient = reason in ("timeout", "refused", "reset", "closed", "unreachable", "proxy_unavailable")
                    if isinstance(exc, socket.gaierror):
                        transient = exc.errno == socket.EAI_AGAIN
                    if not transient or attempt == len(CONNECT_BACKOFF):
                        raise
                    wait_for_reconnect(CONNECT_BACKOFF[attempt], check_cancel)
                    receipt.transport.update(retryReason=reason, retryPhase=receipt.phase)
            self.timeout = timeout
            self.sock.settimeout(timeout)
            if check_cancel:
                check_cancel()
            receipt.phase = "upload"
            super().request(*args, **kwargs)
            receipt.phase = "headers"

    return do_open(Connection, req, **kwargs)


# Freehand may roll back a pending transcript edit on ANY HTTP 400. Only
# forward confirmed pairing errors, without upstream headers, IDs or text.
def tool_pair_error(raw):
    try:
        if len(raw) > 65536:
            return None
        body = json.loads(raw)
    except (ValueError, RecursionError, OSError, http.client.HTTPException):
        return None
    error = body.get("error") if isinstance(body, dict) else None
    message = error.get("message") if isinstance(error, dict) else None
    if not isinstance(message, str):
        return None
    message = message.lower()
    for reason in ("No tool call found for function call output", "No tool output found for function call",
                   "must be followed by tool messages responding to each"):
        if reason.lower() in message:
            safe = json.dumps({"error": {"type": "invalid_request_error", "message": reason}}).encode()
            return urllib.error.HTTPError("", 400, "Bad Request", {}, io.BytesIO(safe))
    return None


class DirectChannel:
    """Private engine descriptor. Never put upstream credentials in ACP, config or env."""

    def __init__(self):
        fd = int(os.environ.pop("OCTO_MODEL_FD", "3"))
        os.set_inheritable(fd, False)
        self.sock = socket.socket(fileno=fd)
        self.sock.settimeout(15)
        self.reader = self.sock.makefile("rb")
        self.lock = threading.Lock()
        self.serial = 0
        self.launch = json.loads(self.reader.readline(65536))

    def send(self, frame, reply=False):
        with self.lock:
            self.sock.sendall(json.dumps(frame, ensure_ascii=False).encode() + b"\n")
            if reply:
                return json.loads(self.reader.readline(65536))

    def start(self, url, raw):
        body = json.loads(raw)
        with self.lock:
            self.serial += 1
            rid = self.serial
        tools = body.get("tools") or []
        names = [(tool.get("function") or tool).get("name", "")[:128] for tool in tools[:512]]
        info = dict(model=body.get("model"), url=url, stream=bool(body.get("stream")), bytes=len(raw), tools=names)
        if rid == 1:
            system = body.get("system", body.get("instructions", ""))
            if isinstance(system, list):
                system = "\n\n".join(block.get("text", "") for block in system if isinstance(block, dict))
            if url.endswith("/chat/completions"):
                system = "\n\n".join(m["content"] for m in body["messages"][:32]
                                    if m.get("role") in ("system", "developer") and isinstance(m.get("content"), str))
            if isinstance(system, str) and len(system) <= 65536:
                info["instructions"] = system
        changed = False
        if url.endswith("/messages"):
            if url == "https://xindu.xyz/v1/messages" and "cache_control" not in body and body.get("messages"):
                parts = [body.get("system"), tools] + [msg.get("content") for msg in body["messages"]]
                if not any(isinstance(b, dict) and b.get("cache_control") is not None
                           for blocks in parts if isinstance(blocks, list) for b in blocks):
                    body["cache_control"] = {"type": "ephemeral"}
                    changed = True
        else:
            if url.endswith("/chat/completions") and info["stream"]:
                body.setdefault("stream_options", {})["include_usage"] = True
                changed = True
            for entry in tools:
                tool = entry.get("function") or entry
                deps = tool.get("parameters", {}).get("dependencies", {})
                if (tool.get("name", "").startswith(("mcp__agent_manager__", "agent_manager_"))
                        and isinstance(deps.get("action"), dict) and isinstance(deps["action"].get("oneOf"), list)):
                    del deps["action"]
                    if not deps:
                        del tool["parameters"]["dependencies"]
                    changed = True
        grant = self.launch
        if url != grant["url"] or info["model"] != grant["model"] or not 0 < len(raw) <= 64 * 1024 * 1024:
            raise OSError("Model binding changed")
        self.send(dict(id=rid, start=info))
        headers = grant["headers"].copy()
        if url.endswith("/messages"):
            headers["x-api-key"] = grant["key"]
        else:
            headers["Authorization"] = "Bearer " + grant["key"]
            if url == "https://xindu.xyz/v1/responses":
                body["prompt_cache_key"] = headers["session_id"]
                changed = True
            if grant.get("effort"):
                body.setdefault("reasoning", {})["effort"] = grant["effort"]
                changed = True
        return DirectReceipt(self, rid), headers, json.dumps(body).encode() if changed else raw

    def opener(self, native, check_cancel=None):
        channel = self
        for handler in native.handlers:
            if isinstance(handler, urllib.request.AbstractHTTPHandler):
                handler.do_open = partial(direct_open, handler.do_open, check_cancel)

        class Client:
            def open(self, req, timeout):
                if req.get_method() != "POST":
                    raise OSError("Invalid model request")
                receipt, headers, req.data = channel.start(req.full_url, req.data)
                req.model_receipt = receipt
                for name, value in headers.items():
                    req.add_unredirected_header(name, value)
                try:
                    response = native.open(req, timeout=timeout)
                except urllib.error.HTTPError as exc:
                    try:
                        receipt.headers = exc.headers
                        try:
                            raw = exc.read(65537)
                        except (OSError, http.client.HTTPException):
                            raw = b""
                        if len(raw) <= 65536:
                            receipt.observe(raw, http_error=exc.code)
                            if exc.code == 400:
                                rejection = tool_pair_error(raw)
                                if rejection:
                                    raise rejection from None
                    finally:
                        exc.close()
                        receipt.close(exc.code, False)
                    raise OSError("Model HTTP " + str(exc.code)) from None
                except Exception as exc:
                    receipt.transport.update(failurePhase=receipt.phase, failureReason=connection_reason(exc))
                    receipt.close(None, False)
                    raise OSError("Model connection failed") from None
                finally:
                    del req.model_receipt
                    req.remove_header("Authorization")
                return DirectResponse(response, receipt)
        return Client()

    def messages_client(self, api_key, base_url, max_retries=0, timeout=300, google=False):
        import anthropic
        import httpx2
        channel = self

        class Transport(httpx2.HTTPTransport):
            def handle_request(self, request):
                if request.method != "POST" or request.url.query not in (b"", b"beta=true"):
                    raise OSError("Invalid model request")
                receipt, headers, raw = channel.start(str(request.url).split("?")[0], request.content)
                values = request.headers.copy()
                values.update(headers)
                values["accept-encoding"] = "identity"
                values["content-length"] = str(len(raw))
                wire = httpx2.Request("POST", request.url, headers=values, content=raw, extensions=request.extensions)
                try:
                    result = super().handle_request(wire)
                except Exception:
                    receipt.close(None, False)
                    raise OSError("Model connection failed") from None
                finally:
                    del wire.headers["x-api-key"]
                receipt.headers = result.headers
                if not result.is_success:
                    result.close()
                    receipt.close(result.status_code, False)
                    return httpx2.Response(result.status_code, json={"error": {"message": "Model HTTP error"}})
                source = result.stream

                class Stream(httpx2.SyncByteStream):
                    def __iter__(self):
                        for chunk in source:
                            receipt.feed(chunk)
                            yield chunk
                        receipt.close(result.status_code, True)

                    def close(self):
                        source.close()
                        receipt.close(result.status_code, receipt.finished)
                result.stream = Stream()
                return result

        client = httpx2.Client(transport=Transport(trust_env=False), trust_env=False,
                               follow_redirects=False, timeout=timeout)
        return anthropic.Anthropic(api_key=api_key, base_url=base_url, max_retries=0,
                                   timeout=timeout, http_client=client)


class DirectReceipt:
    def __init__(self, channel, rid):
        self.channel, self.rid = channel, rid
        self.phase = "setup"
        self.transport = {}
        if overload_attempt.get():
            self.transport["overloadRetries"] = overload_attempt.get()
        self.pending = b""
        self.failed = self.closed = self.finished = False
        self.headers = None
        self.before_output = True

    def feed(self, chunk):
        lines = (self.pending + chunk).split(b"\n")
        self.pending = lines.pop()
        if len(self.pending) > 2097152:
            self.pending = b""
        for line in lines:
            if line.startswith(b"data:"):
                self.observe(line[5:])

    def report_failure(self, response, error, usage, attempt, http_error):
        # Never pass provider error text through the diagnostics pipe.
        busy = attempt is not None and overloaded(error)
        if http_error and not busy and not isinstance(usage, dict):
            return
        self.failed = True
        code = error.get("code") if isinstance(error, dict) else None
        safe = code if code in ("invalid_json_schema", "upstream_error") else "provider_error"
        failure = dict(type="response.failed", response=dict(error=dict(code=safe)))
        if isinstance(usage, dict):
            # Per-item attribution can dwarf the actual counters.
            counts = {k: v for k, v in usage.items() if k != "attribution"}
            if len(json.dumps(counts)) <= 131072:
                failure["response"].update(usage=counts, id=response.get("id"))
        self.channel.send(dict(id=self.rid, event=failure, overload=busy, httpError=bool(http_error)))
        if not busy:
            return
        self.transport["overloadRetries"] = attempt
        if not self.before_output:
            self.transport["overload"] = "partial"
        elif attempt >= len(OVERLOAD_BACKOFF):
            self.transport["overload"] = "exhausted"
        else:
            delay = overload_delay(self.headers, attempt)
            if delay > 60:
                self.transport["overload"] = "later"
                return
            self.transport.update(overload="retry", retryDelay=delay)
            raise RetryOverload(delay)

    def observe(self, raw, http_error=None, event_type=None):
        if len(raw) > 2097152:
            self.before_output = False
            return
        try:
            event = json.loads(raw)
        except (ValueError, RecursionError):
            self.before_output = False
            return
        if not isinstance(event, dict):
            self.before_output = False
            return
        kind = event.get("type") or event_type
        attempt = overload_attempt.get()
        if http_error and http_error not in (503, 529):
            attempt = None
        if attempt is not None or http_error:
            response = event.get("response")
            response = response if isinstance(response, dict) else event
            error = response.get("error") or (event if kind == "error" else None)
            usage = response.get("usage") or event.get("usage")
            if response.get("output") or event.get("choices") or event.get("delta") or (
                    usage and (not isinstance(usage, dict) or usage.get("output_tokens") or usage.get("completion_tokens"))):
                self.before_output = False
            if kind in ("response.failed", "error") or (not kind and error) or (http_error and usage):
                return self.report_failure(response, error, usage, attempt, http_error)
            if http_error:
                return
            # Unknown frames may contain output or tool effects. Fail closed.
            if kind not in ("response.created", "response.in_progress", "ping", "keepalive"):
                self.before_output = False
        if kind in ("message_stop", "response.completed", "response.incomplete") or event.get("usage"):
            self.finished = True
        # ACP carries assistant text. Only report accounting and progress events.
        delta = event.get("delta")
        if kind == "response.output_text.delta" or (isinstance(delta, dict) and delta.get("type") == "text_delta"):
            return
        if kind in ("response.completed", "response.incomplete"):
            response = event.get("response") or {}
            event = dict(type=kind, response=dict(id=response.get("id"), usage=response.get("usage")))
            output = response.get("output")
            if kind == "response.completed" and response.get("status") != "incomplete" and isinstance(output, list) and len(output) <= 4096 and all(
                    isinstance(item, dict) and isinstance(item.get("type"), str) for item in output):
                # Keep only opaque identities for deduplication; never send tool arguments or text.
                event["response"]["output"] = [dict(type=item["type"], call_id=item.get("call_id") or item.get("id"))
                                               for item in output if item["type"] in ("function_call", "custom_tool_call")]
        elif kind in ("message", "message_start"):
            msg = event.get("message", event)
            record = dict(id=msg.get("id"), usage=msg.get("usage"))
            event = dict(type=kind, message=record) if kind == "message_start" else dict(type=kind, **record)
        elif event.get("choices") and len(event["choices"]) == 1 and event["choices"][0].get("finish_reason"):
            choice = event["choices"][0]
            calls = (choice.get("message") or {}).get("tool_calls")
            reduced = dict(finish_reason=choice.get("finish_reason"))
            delta_calls = (choice.get("delta") or {}).get("tool_calls")
            if isinstance(delta_calls, list) and len(delta_calls) <= 4096:
                reduced["delta"] = dict(tool_calls=[dict(index=c.get("index")) for c in delta_calls if isinstance(c, dict)])
            if isinstance(calls, list) and len(calls) <= 4096:
                reduced["message"] = dict(tool_calls=[{} for _ in calls])
            event = dict(id=event.get("id"), usage=event.get("usage"), choices=[reduced])
        elif event.get("choices") and not event.get("usage"):
            delta = event["choices"][0].get("delta") or {}
            if not delta.get("tool_calls") and not delta.get("reasoning_content"):
                return
        elif not kind and event.get("usage"):
            event = dict(id=event.get("id"), usage=event["usage"])
        elif kind not in ("content_block_start", "content_block_delta", "message_delta", "message_stop",
                          "ping", "error", "response.output_item.added", "response.function_call_arguments.delta",
                          "response.custom_tool_call_input.delta", "response.reasoning_summary_text.delta"):
            return
        if len(json.dumps(event)) <= 262144:
            self.channel.send(dict(id=self.rid, event=event))

    def close(self, status, complete):
        if not self.closed:
            self.closed = True
            if self.headers:
                request_id = self.headers.get("request-id") or self.headers.get("x-request-id")
                if request_id and re.fullmatch(r"req[_-][a-zA-Z0-9_-]{6,96}|[a-f\d-]{24,48}", request_id, re.ASCII):
                    self.transport["upstreamRequestId"] = request_id
            self.channel.send(dict(id=self.rid, end=True, status=status, complete=complete and not self.failed, **self.transport), True)


class DirectResponse:
    def __init__(self, response, receipt):
        self.response, self.receipt = response, receipt
        self.headers = receipt.headers = response.headers

    def __enter__(self):
        return self

    def __exit__(self, exc, error, traceback):
        if isinstance(error, (OSError, http.client.HTTPException)):
            self.receipt.transport.update(failurePhase="stream", failureReason=connection_reason(error))
        self.response.close()
        self.receipt.close(self.response.status, exc is None)

    def close(self):
        self.response.close()

    def __iter__(self):
        event = None
        for line in self.response:
            if line.startswith(b"data:"):
                self.receipt.observe(line[5:], event_type=event)
            elif line.startswith(b"event:"):
                event = line[6:134].strip().decode("utf-8", "replace")
            elif not line.strip():
                event = None
            yield line

    def read(self):
        raw = self.response.read()
        self.receipt.observe(raw)
        return raw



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
    if "OCTO_MODEL_FD" in os.environ:
        channel = DirectChannel()
        install_overload_retry(providers)
        native = auth.api_opener
        providers.anthropic_client = channel.messages_client
        auth.api_opener = lambda **kw: channel.opener(native(**kw), kw.get("check_cancel"))
    else:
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


CONTEXT_GUIDANCE = (
    "Shorter contexts reduce recurring input costs and help you stay focused. "
    "Progress updates and final answers often capture the key findings from large, reproducible tool outputs in far fewer tokens. "
    "When editing transcript.json, keep or remove each tool call and its result together. "
    "Match them by call_id, since an unpaired item can invalidate the entire request. "
    "Prompt caching rewards unchanged prefixes. "
    "In one Astra test, trimming the last six characters from a previous 72K-token input "
    "before appending new content reduced cached tokens from 64K to 34K. "
    "In transcript.json, [harness] turn N follows model call N and its tool results. "
    "Its context count is for the input to call N, usually through the previous status line plus any intervening messages."
)


def install_managed_agent(control):
    class Agent(control.Agent):
        streamed = False

        def load_prompt(self):
            # Freehand rebuilds the prompt on startup, resume and provider changes.
            super().load_prompt()
            self.prompt += "\n\n" + CONTEXT_GUIDANCE

        # ACP 0.2.1 forwards deltas only. Some compatible APIs answer a stream
        # request with JSON instead. Use the accepted final reply once in that case.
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


# A worker shares imports, never the current session's environment or ACP ids.
# Each logical connection has its own native Server, controller and broker.
current_client = ContextVar('freehand_client')


def bridge_dir():
    client = current_client.get(None)
    return client.directory if client else os.environ['AGENT_BRIDGE']


def bind_client_threads(*modules):
    from contextvars import copy_context

    # Python 3.11 threads do not inherit ContextVars. Scope the change to the
    # native modules creating turn, snapshot, MCP and cache-refresh threads.
    class Threads:
        def __getattr__(self, name):
            return getattr(threading, name)

        class Thread(threading.Thread):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self._client_context = copy_context()

            def run(self):
                self._client_context.run(super().run)

    for module in modules:
        module.threading = Threads()


def install_shared_context(acp, control, session):
    from types import SimpleNamespace
    import subprocess
    import tempfile
    from freehand import acp_mcp, hooks, snapshots
    from freehand.runtime import agent, auth, providers, pylaunch, shellenv

    bind_client_threads(acp, control, session, agent, providers, acp_mcp, hooks, snapshots)

    def environment():
        client = current_client.get()
        return dict(FREEHAND_HOME=str(client.home), TMPDIR=client.directory, AGENT_BRIDGE=client.directory)

    # Never mutate process-global os.environ between turns. Even a late child
    # of a closing session must keep its original directories and approvals.
    auth.home = lambda: current_client.get().home
    filter_env = shellenv.filter_env
    shellenv.filter_env = lambda env, policy=None: filter_env({**env, **environment()}, policy)
    acp_mcp.tempfile = SimpleNamespace(
        mkdtemp=lambda prefix, dir: tempfile.mkdtemp(prefix=prefix, dir=bridge_dir())
    )
    acp_mcp.pylaunch = SimpleNamespace(
        child_env=lambda: pylaunch.child_env({**os.environ, **environment()}),
        module_command=lambda *_: [sys.executable, '-I', '-B', os.path.join(bridge_dir(), 'agent.py'), 'mcp'],
    )

    class HookProcesses:
        def __getattr__(self, name):
            return getattr(subprocess, name)

        def run(self, *args, **kwargs):
            kwargs['env'] = {**os.environ, **environment()}
            return subprocess.run(*args, **kwargs)

    hooks.subprocess = HookProcesses()
    native = auth.api_opener

    def opener(**kwargs):
        client = current_client.get()
        if client.direct:
            return client.opener(native(**kwargs), kwargs.get('check_cancel'))
        return bridge_opener(**kwargs)

    def messages(*args, **kwargs):
        client = current_client.get()
        call = client.messages_client if client.direct else socket_messages_client
        return call(*args, **kwargs)

    install_overload_retry(providers)
    providers.anthropic_client = messages
    auth.api_opener = opener


def run_shared(acp, control, session):
    import queue
    from pathlib import Path

    # Descriptor 3 is inherited by the trusted interpreter only. Frames are
    # <connection>:<kind><JSON>\n. Credentials never enter the ACP parser.
    os.set_inheritable(3, False)
    pipe = socket.socket(fileno=3)
    write_lock = threading.Lock()
    clients = {}

    class Client(DirectChannel):
        def __init__(self, identity, settings):
            self.identity = identity
            self.home = Path(settings['home'])
            self.directory = settings['dir']
            self.direct = settings['direct']
            self.serial = 0
            self.lock = threading.Lock()
            self.inputs = queue.Queue(maxsize=18)
            self.replies = queue.Queue(maxsize=1)
            self.closed = threading.Event()

        def write(self, kind, frame):
            payload = json.dumps(frame, ensure_ascii=False).encode()
            with write_lock:
                pipe.sendall(self.identity + b':' + kind + payload + b'\n')

        def send(self, frame, reply=False):
            with self.lock:
                if self.closed.is_set():
                    raise OSError('Freehand connection closed')
                self.write(b'D', frame)
                if reply:
                    return self.replies.get(timeout=15)

        def run(self, settings):
            current_client.set(self)
            server = None
            try:
                if self.direct:
                    self.launch = self.replies.get(timeout=15)
                    if not self.launch or self.closed.is_set():
                        return
                options = settings['options']
                prepare_resume(settings.get('remote'), options, session, control)
                server = acp.Server(partial(self.write, b'A'), options)
                while not self.closed.is_set():
                    raw = self.inputs.get()
                    if raw is None or self.closed.is_set():
                        break
                    server.receive(raw)
            finally:
                self.closed.set()
                try:
                    if server:
                        server.close()
                finally:
                    self.launch = None
                    clients.pop(self.identity, None)
                    self.write(b'X', {})

        def stop(self):
            self.closed.set()
            if self.inputs.empty():
                self.inputs.put_nowait(None)
            if self.direct and self.replies.empty():
                self.replies.put_nowait(None)

    limit = 16 * 1024 * 1024 + 128
    try:
        with pipe.makefile('rb') as reader:
            while line := reader.readline(limit):
                if not line.endswith(b'\n'):
                    raise ValueError('Freehand frame too large')
                identity, body = line.split(b':', 1)
                kind, data = body[:1], body[1:]
                client = clients.get(identity)
                if kind == b'O':
                    if client or len(clients) >= 64:
                        raise ValueError('Invalid Freehand connection')
                    settings = json.loads(data)
                    client = clients[identity] = Client(identity, settings)
                    client.thread = threading.Thread(target=client.run, args=(settings,), daemon=True)
                    client.thread.start()
                elif client:
                    try:
                        if kind == b'D':
                            client.replies.put_nowait(json.loads(data))
                        elif kind == b'A':
                            client.inputs.put_nowait(data)
                        else:
                            client.stop()
                    except queue.Full:
                        client.stop()
    finally:
        # EOF may also mean the runner exited unexpectedly. Cancel tools and
        # close native brokers before the interpreter exits.
        remaining = list(clients.values())
        for client in remaining:
            client.stop()
        deadline = time.monotonic() + 3
        for client in remaining:
            client.thread.join(max(0, deadline - time.monotonic()))
        pipe.close()
    return 0


def prepare_resume(remote, options, session, control):
    # ACP load ignores launch overrides.
    if remote:
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", remote):
            sys.exit(1)
        directory = session.sessions_dir() / remote
        if directory.is_symlink() or (directory / "config.json").is_symlink():
            sys.exit(1)
        resume_provider(session, control, directory, options)


def run():
    from freehand import acp, control, session

    install_managed_agent(control)
    install_steering(acp, control)

    if sys.argv[1:] == ['shared']:
        os.environ['FREEHAND_LOCAL_KEY'] = 'local-transport'
        install_shared_context(acp, control, session)
        return run_shared(acp, control, session)

    remote, options = sys.argv[1], json.loads(sys.argv[2])
    if options.get("provider") == "anthropic":
        # The SDK requires a token. The private bridge discards all client credentials.
        os.environ["FREEHAND_LOCAL_KEY"] = "local-transport"
    prepare_resume(remote, options, session, control)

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
