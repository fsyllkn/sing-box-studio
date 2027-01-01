#!/system/bin/sh
. "${0%/*}/lifecycle.sh"
cd "$BASE" || exit 1
exec 8>>"$R/watcher.guard"
/system/bin/flock -n 0 <&8 || exit 0
mkdir -p "$R/watcher.lock" || exit 1
rm -f "$R/stop.$$"
# The manager app's death reaps every process left in its per-app cgroup;
# setsid alone cannot escape that. Before anything is published or started,
# take a fixed supervisor group that is a sibling of the core group and
# confirm the move through /proc. awk children inherit it, while the core
# keeps joining the original group at launch. Failing closed here is safer
# than running a supervisor that the manager can still kill.
SUP="$CG-supervisor"
if ! mkdir -p "$SUP" 2>/dev/null ||
   ! echo "$$" > "$SUP/cgroup.procs" 2>/dev/null ||
   [ "$(grep '^0::' /proc/$$/cgroup 2>/dev/null)" != "0::/${CG##*/}-supervisor" ]; then
    echo "$(date '+%F %T') supervisor_cgroup_failed" >&2
    echo "Cannot join supervisor cgroup $SUP" >> "$R/error.log" || :
    # Answer the live pending request now so action.sh does not wait out its
    # deadline. The request files themselves are left for their owner; a newer
    # request is never deleted or consumed here.
    if [ -s "$R/restart" ]; then
        read -r req owner limit < "$R/restart" || req=
        case "$req:$owner:$limit" in
            *[!0-9:-]*|::*|*:) ;;
            *) [ -e "$R/pending.$req" ] && alive "$owner" && publish "$R/result.$req" "error 0 0 0 0" || : ;;
        esac
    fi
    exit 1
fi
publish "$R/watcher.version" scripts-v5
publish "$R/watcher.lock/pid" "$$" || exit 1
pid= reader= job= id= work= last= listed= crashes=0
err=$R/error.log
event() { echo "$(date '+%F %T') $1"; }
sync_label() {
    [ "$listed" != "$label" ] && [ -x /data/adb/ksu/bin/ksud ] || return 0
    if ksu_config set --temp override.description "$label" >/dev/null; then
        listed=$label
    else
        listed=
        echo 'Cannot update KernelSU description' >&2
    fi
}
set_status() {
    [ "$last" != "$1" ] || return 0
    publish "$R/status" "$1" || return 1
    last=$1
    event "$1"
    # The list reflects the template, independent of the provider source.
    case "$1" in
        running|running_default_providers|setup) label='🚀Running user_configuration' ;;
        fallback|default) label='🚀Running default_configuration' ;;
        *) label='🛑Stopped' ;;
    esac
    sync_label
}
watching() { allowed && [ ! -e "$R/stop.$$" ]; }
valid() {
    clock
    watching && [ "$now" -lt "$deadline" ] || return 1
    if [ -n "$id" ]; then [ -e "$R/pending.$id" ] && alive "$owner"
    else [ ! -s "$R/restart" ]; fi
}
stop_job() {
    [ -n "$job" ] || return 0
    if alive "$job"; then
        /system/bin/kill -TERM -- "-$job" 2>/dev/null || kill -TERM "$job" 2>/dev/null
        /system/bin/sleep 0.15
        /system/bin/kill -KILL -- "-$job" 2>/dev/null || :
    fi
    wait "$job" 2>/dev/null; job=
}
run_job() {
    valid || return 1
    end=$((now+$1)); shift
    /system/bin/setsid /system/bin/sh "$@" 8>&- </dev/null &
    job=$!
    while alive "$job"; do
        if ! valid || [ "$now" -ge "$end" ]; then
            stop_job; echo 'Task interrupted or timed out' >&2; return 1
        fi
        /system/bin/sleep 0.1
    done
    wait "$job"; rc=$?; job=; return "$rc"
}
stop_core() {
    if [ -n "$pid" ]; then
        if alive "$pid"; then
            kill -TERM "$pid" 2>/dev/null
            i=0
            while alive "$pid" && [ "$i" -lt 15 ]; do /system/bin/sleep 0.1; i=$((i+1)); done
            if alive "$pid"; then kill -KILL "$pid" 2>/dev/null; fi
        fi
        wait "$pid" 2>/dev/null; pid=
    fi
    if [ -n "$reader" ]; then
        if alive "$reader"; then /system/bin/sleep 0.1; fi
        if alive "$reader"; then kill "$reader" 2>/dev/null; fi
        wait "$reader" 2>/dev/null; reader=
    fi
    rm -f "$R/core.pid" "$R/active.mode"
}
discard() { [ -z "$work" ] || rm -rf "$work"; work=; }
cleanup() {
    stop_job; stop_core; discard
    if [ "$last" != error ] || ! watching; then set_status stopped; fi
    # A disable operation may still be completing when the final write fails.
    # Retry while we still own watcher.guard, before a new start is possible.
    if [ -z "$listed" ] && [ -x /data/adb/ksu/bin/ksud ] && [ ! -e "$BASE.install-lock" ]; then
        /system/bin/sleep 0.3
        sync_label
    fi
    rm -f "$R/stop.$$"
    rm -f "$R/watcher.lock/pid"; rmdir "$R/watcher.lock" 2>/dev/null || :
}
trap cleanup EXIT
trap 'exit 0' HUP TERM INT
rotate() {
    [ -f "$1" ] && [ ! -L "$1" ] || return 0
    bytes=$(stat -c %s "$1") || return 1
    [ "$bytes" -gt 4194304 ] || return 0
    # Read the retention preference only at rotation, never on the idle path.
    policy=$BASE/config/log-tail-kib
    kib=1024
    if [ -f "$policy" ] && [ ! -L "$policy" ]; then
        value=$(cat "$policy")
        case "$value" in
            ''|0*|*[!0-9]*|?????*) ;;
            *) [ "$value" -gt 4096 ] || kib=$value ;;
        esac
    fi
    tail -c "$((kib*1024))" "$1" > "$1.next" && mv -f "$1.next" "$1.1" && : > "$1" || return 1
    publish "$R/core-log-rotation.bytes" "$bytes $((kib*1024))"
}
launch() {
    valid || return 2
    if [ -n "$(pidof sing-box 2>/dev/null)" ]; then echo 'Another sing-box is active' >> "$err"; return 2; fi
    mkdir -p "$CG" || { echo 'Cannot create cgroup' >> "$err"; return 2; }
    discard; work=$(mktemp -d "$R/.launch.XXXXXXXX") || return 2
    mkfifo "$work/stream" || return 2
    # The supervised copy only changes logging. Keep runtime/config.json intact.
    file=$R/config.json
    "$BASE/bin/yq" -p=json -o=json -r '[.log.level // "info", .log.disabled // false, .log.output // ""][]' "$file" > "$work/options" || return 2
    { read -r level; read -r off; IFS= read -r sink; } < "$work/options"
    [ "$off" != true ] || level=off
    case "$sink" in ''|stdout|stderr) sink=$R/core.log ;; esac
    case "$level" in trace|debug|info) internal=$level ;; *) internal=info ;; esac
    if [ "$internal" != "$level" ] || [ -n "$(sed -n '3p' "$work/options")" ] || [ "$off" = true ]; then
        LEVEL=$internal "$BASE/bin/yq" -p=json -o=json '.log.disabled=false | .log.level=strenv(LEVEL) | del(.log.output)' "$file" > "$work/run.json" || return 2
        file=$work/run.json
    fi
    [ "$sink" != "$R/core.log" ] || rotate "$sink"
    valid || return 2
    LOG_LEVEL=$level LOG_DEST=$sink SIGNAL_DIR=$work /system/bin/awk -f "$MOD/scripts/watch-log.awk" 8>&- < "$work/stream" &
    reader=$!
    /system/bin/setsid /system/bin/sh -c '
        echo $$ > "$1/cgroup.procs" || { touch "$4/cgroup-error"; exit 1; }
        exec "$2" --disable-color run -c "$3"' sh "$CG" "$BASE/bin/sing-box" "$file" "$work" 8>&- > "$work/stream" 2>&1 </dev/null &
    pid=$!
    publish "$R/core.pid" "$pid" || return 2
    until_tick=$((now+200))
    while valid && alive "$pid" && alive "$reader" && [ ! -e "$work/fatal" ]; do
        if [ -s "$work/ready" ]; then
            /system/bin/sleep 0.25
            valid && alive "$pid" && alive "$reader" && [ ! -e "$work/fatal" ] && return 0
            break
        fi
        if [ "$now" -ge "$until_tick" ]; then
            event readiness_timeout
            echo 'Core alive but readiness not confirmed within 20 seconds' >> "$err"; return 2
        fi
        /system/bin/sleep 0.1
    done
    if [ -e "$work/cgroup-error" ]; then event cgroup_error; echo 'Cannot join cgroup' >> "$err"; return 2; fi
    echo "$mode: core exited before confirmation; check core log" >> "$err"
    return 1
}
attempt() {
    repaired=0
    for mode in user fallback default; do
        valid || return 1
        case "$mode" in
            user) arg=; output=$R/build.log ;;
            fallback) arg=--default-with-providers; output=$R/fallback-build.log ;;
            default) arg=--default; output=$R/default-build.log ;;
        esac
        event "try_$mode"
        set_status building
        # A later fallback is a recovery attempt, not first-time setup.
        if [ "$mode" = user ]; then export SH_REQUIRE_NODES=0; else export SH_REQUIRE_NODES=1; fi
        clock; mark=$now
        run_job 300 "$BASE/scripts/build-yq.sh" $arg > "$output" 2>&1; build_rc=$?
        clock; build_ticks=$((build_ticks+now-mark))
        if grep -q '^WARNING: user providers invalid' "$output"; then event invalid_primary; fi
        if [ "$build_rc" != 0 ]; then
            event "build_failed_$mode"
            echo "$mode build failed: $output" >> "$err"
            if [ "$build_rc" = 78 ]; then
                echo 'Unsafe DNS configuration; start refused without fallback' >> "$err"
                return 1
            fi
            continue
        fi
        source=$(sed -n 's/^Configuration validated and installed; provider source: //p' "$output" | tail -1)
        case "$mode:$source" in
            user:user) result=running ;; user:default) result=running_default_providers ;; user:setup) result=setup ;;
            fallback:user) result=fallback ;; fallback:default) continue ;; default:default) result=default ;;
            *) echo 'Missing provider result' >> "$err"; return 1 ;;
        esac
        event "nodes_$source"
        if grep -q '^WARNING: empty default group blocked' "$output"; then
            event blocked
            echo 'Default group has no usable nodes; start refused' >> "$err"; return 1
        fi
        while valid; do
            set_status starting
            clock; mark=$now
            launch; code=$?
            clock; launch_ticks=$((launch_ticks+now-mark))
            if [ "$code" = 0 ]; then
                publish "$R/active.mode" "$mode" || return 1
                set_status "$result" || return 1
                [ "$result" = setup ] || /system/bin/timeout 8 /system/bin/sh "$MOD/scripts/select-matched.sh" "$BASE" >/dev/null 2>&1 || :
                valid && alive "$pid" && return 0
                return 1
            fi
            event launch_failed
            stop_core
            [ "$code" != 2 ] || return 1
            [ "$repaired" = 0 ] && [ -s "$work/rule-error" ] || break
            repaired=1; set_status preparing
            clock; mark=$now
            run_job 450 "$BASE/scripts/prepare-rules.sh" "$work/rule-error" > "$R/rule-prepare.log" 2>&1; repair_rc=$?
            clock; repair_ticks=$((repair_ticks+now-mark))
            [ "$repair_rc" = 0 ] || { event repair_failed; break; }
        done
    done
    return 1
}
while watching; do
    if [ -s "$R/restart" ]; then
        read -r new who limit < "$R/restart" || exit 1
        rm -f "$R/restart"
        case "$new:$who:$limit" in *[!0-9:-]*|::*|*:) continue ;; esac
        id=$new; owner=$who; deadline=$limit
        if ! valid; then id=; continue; fi
        stop_core; discard; crashes=0; : > "$err"
    elif [ -n "$pid" ]; then
        if alive "$pid" && alive "$reader"; then
            clock
            if [ "$now" -ge "$rotate_at" ]; then rotate "$R/core.log"; rotate_at=$((now+300)); sync_label; fi
            /system/bin/sleep 0.5; continue
        fi
        stop_core; discard; set_status exited; clock
        [ $((now-since)) -lt 600 ] || crashes=0
        crashes=$((crashes+1))
        echo "Unexpected exit $crashes" >> "$err"
        if [ "$crashes" -gt 3 ]; then set_status error; exit 1; fi
        deadline=$((now+1800)); retry=$((now+10*(1<<crashes)))
        while valid && [ "$now" -lt "$retry" ]; do /system/bin/sleep 0.3; done
        valid || continue
    else
        exit 0
    fi
    build_ticks=0; launch_ticks=0; repair_ticks=0
    if attempt && valid; then
        since=$now; rotate_at=$((now+300))
        if [ -n "$id" ]; then publish "$R/result.$id" "$result $pid $build_ticks $launch_ticks $repair_ticks" || exit 1; fi
        id=
    else
        stop_core; discard
        if ! watching; then exit 0; fi
        if [ -s "$R/restart" ]; then continue; fi
        set_status error
        if [ -n "$id" ] && [ -e "$R/pending.$id" ]; then publish "$R/result.$id" "error 0 $build_ticks $launch_ticks $repair_ticks"; fi
        exit 1
    fi
done
