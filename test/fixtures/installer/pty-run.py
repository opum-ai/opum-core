"""Runs a command on a new terminal. Each "expect=reply" argument before "--" waits for the text, then types.

The reply @close closes the terminal instead, waits for the processes of the command to end by
themselves, and says how long that took or which are left."""
import os, pty, select, signal, subprocess, sys, time

split = sys.argv.index("--")
steps = [argument.split("=", 1) for argument in sys.argv[1:split]]
pid, terminal = pty.fork()
if pid == 0:
    os.execv(sys.argv[split + 1], sys.argv[split + 1:])


def end_all(*_):
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def stopped(*_):
    end_all()
    sys.exit(1)


signal.signal(signal.SIGTERM, stopped)


def left():
    """The processes of the command's group, without the guard of the tests and its sleep."""
    table = subprocess.run(["/bin/ps", "-A", "-o", "pid=,ppid=,pgid=,stat=,command="], capture_output=True, text=True).stdout
    rows = [line.split(None, 4) for line in table.splitlines()]
    rows = [row for row in rows if len(row) == 5 and row[2] == str(pid) and not row[3].startswith("Z")]
    guards = {row[0] for row in rows if "guard.sh" in row[4]}
    return [row[4] for row in rows if row[0] not in guards and row[1] not in guards]


seen, deadline = b"", time.time() + 30
try:
    while time.time() < deadline:
        if steps and steps[0][0].encode() in seen:
            time.sleep(0.2)
            reply = steps.pop(0)[1]
            if reply == "@close":
                os.close(terminal)
                start = time.time()
                while time.time() - start < 10:
                    try:
                        os.waitpid(pid, os.WNOHANG)
                    except ChildProcessError:
                        pass
                    if not left():
                        break
                    time.sleep(0.1)
                sys.stdout.buffer.write(seen)
                print(f"\nleft: {left()} after {time.time() - start:.1f}s")
                sys.exit(0)
            os.write(terminal, reply.encode().decode("unicode_escape").encode())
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
        end_all()
    sys.stdout.buffer.write(seen)
    sys.exit(os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]))
finally:
    end_all()
