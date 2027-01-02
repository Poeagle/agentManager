"""Exercise the managed transport without launching a real Agent or contacting a model."""
import json
import os
import runpy
import sys
from types import SimpleNamespace


class Server:
    def __init__(self, write, options):
        self.write = write
        self.waiting = None

    def receive(self, raw):
        frame = json.loads(raw)
        method, rid = frame['method'], frame.get('id')
        if method == 'session/cancel':
            self.write(dict(jsonrpc='2.0', id=self.waiting, result=dict(stopReason='cancelled')))
            return
        if method == 'session/prompt' and frame['params'].get('wait'):
            self.waiting = rid
            return
        if method == '_octoally/steer':
            ok = frame['params']['promptId'] == self.waiting and frame['params']['sessionId'] == bridge['current_client'].get().home.name
            self.write(dict(jsonrpc='2.0', id=rid, result=dict(disposition='queued' if ok else 'rejected')))
            return
        if method == 'crash':
            os._exit(1)
        if method == 'initialize':
            self.write(dict(jsonrpc='2.0', id=rid, result=dict(pid=os.getpid())))
            return

        def turn():
            channel = bridge['current_client'].get()
            label = channel.launch['label']
            channel.send(dict(label=label), True)
            self.write(dict(jsonrpc='2.0', method='session/update', params=dict(sessionId=label)))
            self.write(dict(jsonrpc='2.0', id=rid, result=dict(home=channel.home.name, label=label)))

        control.threading.Thread(target=turn).start()

    def close(self):
        pass


if sys.argv[-1] != 'shared':
    for line in sys.stdin:
        print(json.dumps(dict(jsonrpc='2.0', id=json.loads(line)['id'], result=dict(pid=os.getpid()))), flush=True)
else:
    bridge = runpy.run_path(sys.argv[-2])
    control = SimpleNamespace()
    bridge['bind_client_threads'](control)
    bridge['run_shared'](SimpleNamespace(Server=Server), control, SimpleNamespace())
