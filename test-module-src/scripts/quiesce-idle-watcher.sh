#!/system/bin/sh
# Never stop a core. Only retire this module's verified disabled, idle watcher.
set -eu
[ "$#" -eq 2 ] || exit 2
mod=$1 base=$2
for core in $(pidof sing-box 2>/dev/null); do
    exe=$(readlink "/proc/$core/exe" 2>/dev/null || :)
    case "$exe" in "$base/bin/sing-box"|"$base/bin/sing-box (deleted)") echo 'Clean core is active; stop it before upgrading.' >&2; exit 1 ;; esac
done
pidfile="$base/runtime/watcher.lock/pid"
[ -f "$pidfile" ] || exit 0
[ ! -L "$pidfile" ] || exit 1
pid=$(cat "$pidfile")
case "$pid" in ''|*[!0-9]*) echo 'Invalid watcher PID; inspect before upgrade' >&2; exit 1 ;; esac
kill -0 "$pid" 2>/dev/null || exit 0
[ -e "$mod/disable" ] && [ "$(cat "$base/runtime/status" 2>/dev/null)" = stopped ] || {
    echo 'Disable clean module and wait until stopped before upgrading' >&2; exit 1;
}
cmd=$(tr '\000' ' ' < "/proc/$pid/cmdline")
stamp=$(awk '{print $22}' "/proc/$pid/stat")
case "$cmd" in *"$mod/scripts/watcher.sh"*|*"$mod/watcher.sh"*) ;; *) echo 'Watcher owner does not match; no process stopped' >&2; exit 1 ;; esac
[ ! -f "$base/runtime/core.pid" ] || {
    core=$(cat "$base/runtime/core.pid")
    case "$core" in ''|*[!0-9]*) exit 1 ;; esac
    ! kill -0 "$core" 2>/dev/null || { echo 'Live core PID found; no process stopped' >&2; exit 1; }
}
[ "$(awk '{print $22}' "/proc/$pid/stat")" = "$stamp" ] &&
    [ "$(tr '\000' ' ' < "/proc/$pid/cmdline")" = "$cmd" ] || exit 1
kill -TERM "$pid"
i=0
while kill -0 "$pid" 2>/dev/null; do
    [ "$i" -lt 30 ] || { echo 'Idle watcher did not exit; upgrade refused' >&2; exit 1; }
    sleep 0.1
    i=$((i + 1))
done
echo 'Retired verified idle clean watcher; no proxy core stopped'
