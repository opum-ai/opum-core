# Runs a command in its own terminal and answers it, for installer-check.yml on
# macOS and Linux.
#
#   python3 terminal.py '<steps as JSON>' command [args...]
#
# A step is [text to wait for, what to type, seconds to wait first]. Prints what
# the terminal showed and ends with the command's exit code as a shell tells it
# (128 and the signal for one that a signal ended), or 99 when a text never came
# or the command didn't end.
import json, os, pty, select, signal, sys, time

steps, command = json.loads(sys.argv[1]), sys.argv[2:]
pid, terminal = pty.fork()
if pid == 0:
    os.execvp(command[0], command)

shown, seen = b"", 0


def read(seconds):
    global shown
    if not select.select([terminal], [], [], seconds)[0]:
        return True
    try:
        more = os.read(terminal, 65536)
    except OSError:
        return False
    shown += more
    sys.stdout.buffer.write(more)
    sys.stdout.flush()
    return bool(more)


def end_like(status):
    code = os.waitstatus_to_exitcode(status)
    if code < 0:
        print("\nterminal.py: ended by signal %d" % -code)
        code = 128 - code
    sys.exit(code)


def give_up(why):
    print("\nterminal.py: " + why)
    os.killpg(pid, signal.SIGKILL)
    sys.exit(99)


# Ended from outside (the check's own handlers for INT, TERM and HUP): end the
# child too, as a whole, so nothing of the run stays behind.
def end_all(signum, _frame):
    os.killpg(pid, signal.SIGKILL)
    sys.exit(128 + signum)


for name in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(name, end_all)


for text, typed, pause in steps:
    last = time.time() + 600
    while text.encode() not in shown[seen:]:
        if time.time() > last or not read(1):
            give_up("never showed: " + text)
    seen = shown.index(text.encode(), seen) + len(text.encode())
    time.sleep(pause)
    os.write(terminal, typed.encode())

last = time.time() + 900
while read(1):
    if time.time() > last:
        give_up("did not end")
    done, status = os.waitpid(pid, os.WNOHANG)
    if done:
        while select.select([terminal], [], [], 0)[0] and read(0):
            pass
        end_like(status)
end_like(os.waitpid(pid, 0)[1])
