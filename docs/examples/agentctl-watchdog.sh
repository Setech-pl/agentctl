#!/bin/sh
# Reference external watchdog for `agentctl watch` (WATCHDOG0328). Run it periodically (launchd StartInterval / cron, e.g. every 120 s).
#
# Rules it follows (README "External watchdog"):
#   - judge only the verdict of `agentctl watch --health` (exit 0 ok, 1 degraded, 2 unknown, 3 stale, 4 dead);
#     never the age of the snapshot's data, never the file's mtime;
#   - never restart a degraded watch: it is alive, sheds work under load and tells the owner itself;
#   - restart only on dead, then leave it alone for a grace period, and back off (doubling) when it keeps dying;
#   - if the health check itself cannot answer (the host is overloaded), do nothing.
#
# Settings (environment): AGENTCTL (command, default agentctl), AGENTCTL_HOME (instance, passed through),
# WATCHDOG_STATE (state/log directory, default ~/.agentctl-watchdog), WATCHDOG_GRACE_S (default 600),
# WATCHDOG_BACKOFF_MAX_S (default 7200), WATCHDOG_CHECK_TIMEOUT_S (default 60).
set -u

AGENTCTL=${AGENTCTL:-agentctl}
STATE=${WATCHDOG_STATE:-"$HOME/.agentctl-watchdog"}
GRACE=${WATCHDOG_GRACE_S:-600}
BACKOFF_MAX=${WATCHDOG_BACKOFF_MAX_S:-7200}
CHECK_TIMEOUT=${WATCHDOG_CHECK_TIMEOUT_S:-60}
NOW=${AGENTCTL_WATCHDOG_NOW:-$(date +%s)}

mkdir -p "$STATE"
LOG="$STATE/watchdog.log"
STATE_FILE="$STATE/state"
log() { printf '%s  %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >>"$LOG"; }

last_restart=0
restarts=0
# shellcheck disable=SC1090
[ -f "$STATE_FILE" ] && . "$STATE_FILE"
save() { printf 'last_restart=%s\nrestarts=%s\n' "$last_restart" "$restarts" >"$STATE_FILE"; }

if command -v timeout >/dev/null 2>&1; then
  detail=$(timeout "$CHECK_TIMEOUT" "$AGENTCTL" watch --health 2>&1)
  code=$?
else
  detail=$("$AGENTCTL" watch --health 2>&1)
  code=$?
fi
detail=$(printf '%s' "$detail" | tr '\n' ' ')

case $code in
  0)
    [ "$restarts" -ne 0 ] && log "ok after $restarts restart(s): $detail"
    restarts=0; save; exit 0 ;;
  1) log "degraded (alive, not restarted): $detail"; exit 0 ;;
  2) exit 0 ;;
  3) log "stale (waiting): $detail"; exit 0 ;;
  4) ;;
  *) log "health check did not answer (exit $code; host overloaded?): $detail"; exit 0 ;;
esac

# Dead. Wait out the grace period after our last restart, doubled for every restart that did not bring it back.
wait_s=$GRACE
i=1
while [ "$i" -lt "$restarts" ]; do
  wait_s=$((wait_s * 2))
  [ "$wait_s" -ge "$BACKOFF_MAX" ] && { wait_s=$BACKOFF_MAX; break; }
  i=$((i + 1))
done
since=$((NOW - last_restart))
if [ "$since" -lt "$wait_s" ]; then
  log "dead, restart held back ($since s since the last restart < $wait_s s): $detail"
  exit 0
fi
log "dead, restarting (restart $((restarts + 1))): $detail"
"$AGENTCTL" watch --tmux --restart >>"$LOG" 2>&1
log "restart exit $?"
last_restart=$NOW
restarts=$((restarts + 1))
save
