#!/system/bin/sh
# Sourced by install-full-data.sh. Never signal a PID or stop a foreign proxy.
check_edits() {
    for dir in config defaults/config config/subscriptions/template defaults/config/subscriptions/template; do
        [ ! -e "$base/$dir/.policy-pending" ] || fail 'Recover interrupted policy save before upgrading.'
        [ ! -e "$base/$dir/.home-settings-lock" ] && [ ! -e "$base/$dir/.shared-settings-lock" ] && [ ! -e "$base/$dir/.app-whitelist-lock" ] || fail 'An edit is in progress.'
    done
}
live_pid() {
    case "$1" in ''|0|1|*[!0-9]*) return 1 ;; esac
    kill -0 "$1" 2>/dev/null && [ "$(awk '{print $3}' "/proc/$1/stat" 2>/dev/null)" != Z ]
}
verify_cores() {
    for found in $(pidof sing-box 2>/dev/null || :); do
        case "$(readlink "/proc/$found/exe" 2>/dev/null || :)" in
            "$base/bin/sing-box"|"$base/bin/sing-box (deleted)")
                [ "$found" = "$1" ] || fail 'Unmanaged Test core; stop it before upgrading.' ;;
        esac
    done
}
upgrade_preflight() {
    rt=$base/runtime
    supervisor= core=
    [ ! -e "$journal" ] || fail 'Another installation holds the data lock.'
    [ -e "$base" ] || return 0
    for item in "$rt" "$rt/action.lock" "$rt/watcher.guard" "$rt/watcher.lock" "$rt/watcher.lock/pid" "$rt/core.pid" "$rt/watcher.version"; do
        [ ! -L "$item" ] || fail 'Unsafe runtime path.'
    done
    if [ -d "$rt" ]; then
        exec 9>>"$rt/action.lock"
        /system/bin/flock -n 0 <&9 || fail 'Action or service change in progress; retry later.'
    fi
    exec 7<"$base"
    /system/bin/flock -n 0 <&7 || fail 'A configuration edit is in progress.'
    # Refuse unfinished core switches while holding the base lock, before
    # creating the installation journal (the request to stop the service).
    for item in "$rt/.core-txn" "$rt/.core-txn-staging" "$rt/.core-txn-cleanup"; do
        [ ! -e "$item" ] && [ ! -L "$item" ] || fail 'Unfinished core switch; recover it before upgrading.'
    done
    check_edits
    for record in "$rt/watcher.lock/pid" "$rt/core.pid"; do
        [ -e "$record" ] || continue
        [ -f "$record" ] || fail 'Invalid PID record.'
        number=$(cat "$record")
        case "$number" in ''|0|1|*[!0-9]*) fail 'Invalid Test PID.' ;; esac
        if live_pid "$number"; then
            if [ "$record" = "$rt/core.pid" ]; then core=$number; else supervisor=$number; fi
        fi
    done
    verify_cores "$core"
    if [ -z "$supervisor" ]; then
        [ -z "$core" ] || fail 'Test core has no verified supervisor.'
        if [ -e "$rt/watcher.guard" ]; then
            /system/bin/flock -n 0 < "$rt/watcher.guard" || fail 'Test watcher is changing; retry later.'
        fi
        return 0
    fi
    [ -f "$live/module.prop" ] && [ -f "$rt/watcher.guard" ] &&
        [ "$(tr '\000' ' ' < "/proc/$supervisor/cmdline")" = "/system/bin/sh $live/scripts/watcher.sh " ] &&
        [ "$(readlink "/proc/$supervisor/fd/8")" = "$rt/watcher.guard" ] || fail 'Cannot verify Test watcher.'
    case "$(cat "$rt/watcher.version")" in scripts-v4|scripts-v5) ;; *) fail 'Stop this older watcher manually before upgrading.' ;; esac
    if [ -n "$core" ]; then
        [ "$(readlink "/proc/$core/exe")" = "$base/bin/sing-box" ] &&
            [ "$(awk '{print $4}' "/proc/$core/stat")" = "$supervisor" ] || fail 'Cannot verify Test core owner.'
    fi
    echo 'Verified Copy Test; stopping its watcher and core for upgrade.'
}
wait_for_test_exit() {
    if [ -n "$supervisor" ]; then
        attempts=0
        while live_pid "$supervisor" || live_pid "$core"; do
            [ "$attempts" -lt 100 ] || fail 'Test did not stop within 10 seconds; upgrade cancelled.'
            /system/bin/sleep 0.1
            attempts=$((attempts+1))
        done
        [ ! -e "$rt/watcher.lock/pid" ] && [ ! -e "$rt/core.pid" ] && [ "$(cat "$rt/status")" = stopped ] || fail 'Test shutdown not confirmed.'
        echo 'Copy Test stopped.'
    fi
    if [ -e "$rt/watcher.guard" ]; then
        exec 8<"$rt/watcher.guard"
        /system/bin/flock -n 0 <&8 || fail 'Test watcher lock is still held.'
    fi
    verify_cores ''
}
