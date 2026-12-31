"""Exercise the sandbox entry point without installing or launching an engine."""
import runpy
import threading
from types import SimpleNamespace

bridge = runpy.run_path("src/data/freehand_acp.py")
replies = []
sent = []


class Agent:
    def run_turn(self, interactive):
        self.meta["turn"] += 1
        if self.meta["turn"] == 1:
            assert self.cfg["max_turns"] == 3
            steer(21, "queued")
        else:
            assert self.cfg["max_turns"] == 2
            assert self._inbox == ["follow"]
            self._inbox.clear()
        return "replied", "answer"


class Conversation:
    def replay(self):
        raise AssertionError("ACP would retransmit old messages and images during session/load")

    def prompt(self, rid, blocks, finish):
        self.active = True


class Server:
    def finish(self, rid, reply):
        replies.append((rid, reply))


def content(blocks):
    if blocks == []:
        raise ValueError()
    return blocks[0]["text"], [("image", b"png")] if len(blocks) > 1 else []


def send(text, images, mode):
    assert ctl.lock._is_owned() and conv.lock._is_owned()
    assert ctl.busy and mode == "steer"
    if text == "decline":
        raise ValueError()
    sent.append((text, images))
    if text == "failure":
        raise OSError()
    agent._inbox.append(text)
    return "queued"


control = SimpleNamespace(Agent=Agent, ControlError=ValueError)
acp = SimpleNamespace(Server=Server, Conversation=Conversation, content=content, RpcError=ValueError)
bridge["install_steering"](acp, control)
server = acp.Server()
agent = control.Agent()
agent.cfg = {"max_turns": 3}
agent.meta = {"turn": 0}
agent._inbox_lock, agent._inbox = threading.Lock(), []
ctl = SimpleNamespace(agent=agent, lock=threading.RLock(), busy=True, closed=False, stopping=False, send=send)
conv = acp.Conversation()
conv.replay()
conv.ctl, conv.lock, conv.active, conv.cancelled = ctl, threading.RLock(), False, False
server.initialized, server.sessions = True, {"one": conv}
conv.prompt(10, [], server.finish)


def steer(rid, expected, **overrides):
    params = {"sessionId": "one", "promptId": 10, "prompt": [{"type": "text", "text": "follow"}], **overrides}
    result = server.dispatch("_octoally/steer", params, rid)
    server.finish(rid, {"result": result})
    assert replies.pop() == (rid, {"result": {"disposition": expected}})
    assert not replies


steer(11, "rejected", sessionId="other")
steer(12, "rejected", promptId=9)
steer(13, "rejected", prompt=[])
steer(14, "rejected", prompt=[{"type": "resource_link"}])
for obj, flag in [(conv, "active"), (ctl, "busy"), (conv, "cancelled"), (ctl, "closed"), (ctl, "stopping")]:
    setattr(obj, flag, not getattr(obj, flag))
    steer(15, "rejected")
    setattr(obj, flag, not getattr(obj, flag))
steer(18, "rejected", prompt=[{"type": "text", "text": "decline"}])
assert not sent
steer(16, "queued", prompt=[{"type": "text", "text": "look"}, {"type": "image"}])
assert sent.pop() == ("look", [("image", b"png")])
agent._inbox.clear()
steer(17, "unknown", prompt=[{"type": "text", "text": "failure"}])
assert sent.pop() == ("failure", [])
assert agent.run_turn(interactive=True) == ("replied", "answer")
assert agent.meta["turn"] == 2 and agent.cfg["max_turns"] == 3
assert not agent._inbox
# The controller can remain busy after the last model call, while saving history.
steer(22, "rejected")
assert sent == [("follow", [])]
