"""Disposable integration-test driver; credentials arrive on stdin, never argv."""
import errno
import json
import os
import pty
import select
import signal
import sys
import time

request = json.load(sys.stdin)
child, terminal = pty.fork()
if child == 0:
    os.execv(request['node'], [request['node'], request['cli'], *request['args']])
output = b''
prompts = [p.encode() for p in request.get('prompts', ['Administrator password: '])]
if 'prompts' not in request and request['args'][0] in ('initialize', 'create', 'recover'):
    prompts.extend([b'New account password (15+ characters): ', b'Confirm new account password: '])
answers = request.get('answers', [request['password']] * len(prompts))
assert len(answers) == len(prompts)
index = 0
deadline = time.monotonic() + min(request.get('timeout', 20), 125)


def stop_child(_signal, _frame):
    try:
        os.kill(child, signal.SIGKILL)
    except ProcessLookupError:
        pass


signal.signal(signal.SIGTERM, stop_child)
while time.monotonic() < deadline:
    if not select.select([terminal], [], [], 0.5)[0]:
        continue
    try:
        chunk = os.read(terminal, 65536)
    except OSError as error:
        if error.errno == errno.EIO:
            break
        raise
    if not chunk:
        break
    output += chunk
    if index < len(prompts) and prompts[index] in output:
        os.write(terminal, answers[index].encode() + b'\r')
        index += 1
else:
    stop_child(None, None)
    os.waitpid(child, 0)
    raise RuntimeError('CLI timed out: ' + output.decode(errors='replace').replace(request['password'], '[redacted]'))
_, status = os.waitpid(child, 0)
os.close(terminal)
assert request['password'].encode() not in output, 'Credential echoed by CLI'
assert os.waitstatus_to_exitcode(status) == request.get('exit', 0), 'CLI exit status differs'
sys.stdout.buffer.write(output)
