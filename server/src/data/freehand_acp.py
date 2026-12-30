"""Freehand 0.2.1 entry point. Runs entirely inside a private Linux namespace."""
import asyncio
import http.client
import json
import os
import re
import sys
import threading


def approve():
    client = http.client.HTTPConnection("127.0.0.1", 8123, timeout=115)
    client.request("POST", "/approve", sys.stdin.buffer.read())
    if client.getresponse().status != 204:
        sys.exit("Command declined or approval expired.")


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


def run():
    from freehand import acp, session

    remote, options = sys.argv[1], json.loads(sys.argv[2])
    # ACP load ignores launch overrides. Refresh only the native model settings
    # inside the sandbox, before loading. Keep the transcript and public log separate.
    if remote:
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]*", remote):
            sys.exit(1)
        config = session.sessions_dir() / remote / "config.json"
        saved = json.loads(config.read_text())
        session.apply_run_overrides(saved, options)
        temp = config.with_suffix(".tmp")
        temp.write_text(json.dumps(saved))
        os.replace(temp, config)

    loop = asyncio.new_event_loop()
    server = loop.run_until_complete(asyncio.start_server(relay, "127.0.0.1", 8123, backlog=16))
    threading.Thread(target=loop.run_forever, daemon=True).start()
    try:
        return acp.run(options)
    finally:
        loop.call_soon_threadsafe(server.close)
        loop.call_soon_threadsafe(loop.stop)


if __name__ == "__main__":
    sys.exit(approve() if len(sys.argv) == 2 and sys.argv[1] == "approve" else run())
