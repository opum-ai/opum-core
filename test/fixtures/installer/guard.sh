# guard.sh <seconds> <command...>: every run of the tests goes through this. The caller makes
# it the leader of its own process group; the group ends when the command has ended, when
# the time is up, or when the caller is gone, also when the caller was killed and could not
# clean up. With GUARD_KEEP=1 the end of the command doesn't count, so that a test can see
# what the command left behind.
limit=$1
shift
kill -0 -$$ 2>/dev/null || { echo "guard.sh: not the leader of a process group" >&2; exit 125; }
caller=$PPID
(
  trap '' HUP INT TERM
  n=0
  while [ "$n" -lt "$limit" ] && kill -0 "$caller" 2>/dev/null && { [ -n "$GUARD_KEEP" ] || kill -0 $$ 2>/dev/null; }; do
    /bin/sleep 1
    n=$((n + 1))
  done
  kill -TERM 0
  /bin/sleep 1
  kill -KILL 0
) </dev/null >/dev/null 2>&1 &
exec "$@"
