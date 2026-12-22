#!/system/bin/sh
# Manual-only: boot and re-enable do not leave an idle watcher behind.
. "${0%/*}/lifecycle.sh"
allowed && [ -s "$R/restart" ] || exit 0
read -r req owner limit < "$R/restart" || exit 1
[ -f "$R/pending.$req" ] && alive "$owner" || exit 0
if [ -s "$R/watcher.lock/pid" ]; then
    read -r prior < "$R/watcher.lock/pid"
    if alive "$prior"; then
        cmd=$(tr '\000' ' ' < "/proc/$prior/cmdline")
        case "$cmd" in *"$MOD/scripts/watcher.sh"*) ;; *) echo 'Watcher 身份无法确认'; exit 1 ;; esac
        [ "$(cat "$R/watcher.version")" = scripts-v5 ] || { echo '请先禁用旧版并等待其停止'; exit 1; }
        [ ! -e "$R/stop.$prior" ] || { echo '守护进程正在停止，请稍后再试。'; exit 1; }
        exit 0
    fi
fi
if [ -s "$R/watcher.log" ] && [ "$(wc -c < "$R/watcher.log")" -gt 524288 ]; then mv -f "$R/watcher.log" "$R/watcher.log.1"; fi
/system/bin/setsid /system/bin/sh "$MOD/scripts/watcher.sh" >> "$R/watcher.log" 2>&1 </dev/null &
