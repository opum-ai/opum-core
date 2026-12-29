"""Runs a command on a new terminal. Each "expect=reply" argument before "--" waits for the text, then types."""
import os, pty, select, sys, time

split = sys.argv.index("--")
steps = [argument.split("=", 1) for argument in sys.argv[1:split]]
pid, terminal = pty.fork()
if pid == 0:
    os.execv(sys.argv[split + 1], sys.argv[split + 1:])
seen, deadline = b"", time.time() + 30
while time.time() < deadline:
    if steps and steps[0][0].encode() in seen:
        time.sleep(0.2)
        os.write(terminal, steps.pop(0)[1].encode().decode("unicode_escape").encode())
    if not select.select([terminal], [], [], 0.2)[0]:
        continue
    try:
        data = os.read(terminal, 4096)
    except OSError:
        break
    if not data:
        break
    seen += data
else:
    os.kill(pid, 9)
sys.stdout.buffer.write(seen)
sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
