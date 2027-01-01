#!/usr/bin/env python3
"""Answer bootstrapAdmin.mjs's terminal prompts through a pseudo-terminal (qualification only).
Usage: bootstrap-admin.py KUBECONFIG USERNAME PASSWORD"""
import os, pty, select, sys, time

cfg, username, password = sys.argv[1:4]
cmd = ["kubectl", "--kubeconfig", cfg, "-n", "openkubes", "exec", "-it", "deploy/ok-console-console", "--",
       "/nodejs/bin/node", "bff/cli/bootstrapAdmin.mjs", "--reason", "kind installer qualification"]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)

# Prompts in the order bootstrapAdmin.mjs asks them; each is searched only after the previous answer.
prompts = [("Administrator username", username), ("Administrator password", password),
           ("Confirm administrator password", password)]
output, start, deadline = "", 0, time.time() + 120
while time.time() < deadline:
    if not select.select([fd], [], [], 1)[0]:
        continue
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    output += chunk.decode(errors="replace")
    if prompts:
        at = output.find(prompts[0][0], start)
        if at >= 0:
            start = at + len(prompts[0][0])
            os.write(fd, (prompts.pop(0)[1] + "\r").encode())
_, status = os.waitpid(pid, 0)
print(output.replace(password, "***"))
sys.exit(os.waitstatus_to_exitcode(status))
