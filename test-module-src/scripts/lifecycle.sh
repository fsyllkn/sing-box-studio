#!/system/bin/sh
MOD=/data/adb/modules/A_sh_singbox_copy_test
BASE=/data/adb/sh_singbox_test
ORIGINAL=/data/adb/modules/A_sh_singbox
CG=/sys/fs/cgroup/sing-box
R=$BASE/runtime
umask 077
allowed() {
    [ -d "$MOD" ] && [ ! -e "$MOD/disable" ] && [ ! -e "$MOD/remove" ] &&
    [ ! -e "$BASE.install-lock" ] && [ ! -e "$MOD/.hot-install-ready" ] &&
    { [ ! -f "$ORIGINAL/module.prop" ] || [ -e "$ORIGINAL/disable" ]; }
}
clock() {
    read -r uptime _ < /proc/uptime || exit 1
    frac=${uptime#*.}
    now=$((${uptime%%.*} * 10 + ${frac%"${frac#?}"}))
}
publish() {
    printf '%s\n' "$2" > "$1.new.$$" && mv -f "$1.new.$$" "$1"
}
alive() {
    case "$1" in ''|0|1|*[!0-9]*) return 1 ;; esac
    kill -0 "$1" 2>/dev/null && read -r _ _ state _ 2>/dev/null < "/proc/$1/stat" && [ "$state" != Z ]
}
lock_action() {
    [ -d "$BASE" ] && [ -d "$R" ] && [ ! -L "$BASE" ] && [ ! -L "$R" ] &&
        [ ! -L "$R/action.lock" ] && [ ! -L "$R/watcher.guard" ] || exit 1
    exec 9>>"$R/action.lock"
    /system/bin/flock -n 0 <&9 || { echo '已有服务操作正在执行。'; exit 1; }
    # Shared with the builder, exclusive against installation/config writes.
    exec 7<"$BASE"
    /system/bin/flock -n -s 0 <&7 || { echo '配置或安装操作正在执行。'; exit 1; }
    allowed || { echo '请先完成安装、启用 Test 并停用原模块。'; exit 1; }
}
guard_free() (
    [ -e "$R/watcher.guard" ] || exit 0
    exec 8<"$R/watcher.guard"
    /system/bin/flock -n 0 <&8
)
ksu_config() {
    KSU_MODULE=A_sh_singbox_copy_test /system/bin/timeout 2 /data/adb/ksu/bin/ksud module config "$@" 2>/dev/null
}
# A temporary override and files in runtime can outlive each other. Check the
# manager itself, then serialize any correction with Action and installation.
sync_stopped() (
    [ -x /data/adb/ksu/bin/ksud ] || exit 0
    service_state
    [ "$service" = off ] || exit 0
    [ "$(ksu_config get override.description)" != '🛑Stopped' ] || exit 0
    lock_action
    [ -z "${1:-}" ] || [ "$(cat "$R/install.id")" = "$1" ] || exit 0
    service_state
    [ "$service" = off ] && guard_free || exit 0
    ksu_config set --temp override.description '🛑Stopped'
)
# Advisory only; never inspect node files or contact a provider on a healthy start.
fallback_unset() (
    . "${0%/*}/subscription-sources.sh"
    cfg=$BASE/defaults/config
    [ -d "$cfg" ] && [ ! -L "$BASE/defaults" ] && [ ! -L "$cfg" ] &&
        [ ! -L "$cfg/subscriptions" ] && manifest_empty "$cfg/providers.json" &&
        manifest_empty "$cfg/subscriptions/index.json"
)
# A status file alone can survive a crashed process. Only the supervisor may
# stop its own children; client requests never signal a PID read from disk.
service_state() {
    service=unknown supervisor= core= status=
    if ! allowed; then service=blocked; return; fi
    for file in watcher.lock watcher.lock/pid core.pid status watcher.version; do
        [ ! -L "$R/$file" ] || return
    done
    [ ! -s "$R/watcher.lock/pid" ] || read -r supervisor < "$R/watcher.lock/pid"
    [ ! -s "$R/core.pid" ] || read -r core < "$R/core.pid"
    [ ! -s "$R/status" ] || read -r status < "$R/status"
    if ! alive "$supervisor"; then
        if ! alive "$core"; then service=off; fi
        return
    fi
    [ "$(tr '\000' ' ' < "/proc/$supervisor/cmdline" 2>/dev/null)" = "/system/bin/sh $MOD/scripts/watcher.sh " ] &&
        [ "$(cat "$R/watcher.version" 2>/dev/null)" = scripts-v5 ] || return
    if [ -e "$R/stop.$supervisor" ]; then service=stopping; return; fi
    if ! alive "$core"; then service=recovering; return; fi
    [ "$(readlink "/proc/$core/exe" 2>/dev/null)" = "$(readlink -f "$BASE/bin/sing-box")" ] &&
        [ "$(awk '{print $4}' "/proc/$core/stat" 2>/dev/null)" = "$supervisor" ] || return
    case "$status" in
        running|running_default_providers|fallback|default|setup) service=on ;;
        *) service=recovering ;;
    esac
}
