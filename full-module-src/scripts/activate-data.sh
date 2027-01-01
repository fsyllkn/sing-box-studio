#!/system/bin/sh
# Shared commit/rollback for native and legacy KernelSU hot activation.
set -eu
umask 077
[ "$#" -eq 4 ] || exit 2
op=$1 live=$2 base=$3 token=$4
j=$base.install-lock
case "$token" in ''|*[!0-9a-f-]*) exit 2 ;; esac
[ -d "$j" ] && [ ! -L "$j" ] && [ ! -L "$base" ] && [ ! -L "$live" ] || exit 1
[ ! -L "$j/guard" ] || exit 1
if [ -e "$j/guard" ]; then [ -f "$j/guard" ] || exit 1; fi
exec 7>>"$j/guard"
/system/bin/flock -n 0 <&7 || exit 1
exact_line() {
    [ -f "$1" ] && [ ! -L "$1" ] && printf '%s\n' "$2" | /system/bin/cmp -s - "$1"
}
exact_line "$j/token" "$token" || exit 1
saved=$base.backup.full.$token
mods=$base.module-backups
[ ! -L "$mods" ] || exit 1
old=$mods/module.$token
ours() { [ "$(cat "$live/.hot-install-ready" 2>/dev/null)" = "$token" ]; }
newdata() { [ "$(cat "$base/runtime/install.id" 2>/dev/null)" = "$token" ]; }
state() { printf '%s\n' "$1" > "$j/next" && mv -f "$j/next" "$j/state"; }
rollback() {
    # Only known pre-commit states may recover, including from a trap.
    # Missing, linked or malformed evidence must never undo activated data.
    exact_line "$j/state" staged || exact_line "$j/state" switching || exact_line "$j/state" restoring || exit 1
    state restoring
    if newdata; then
        [ ! -e "$j/data" ] && [ ! -e "$base/runtime/core.pid" ] || exit 1
        mv "$base" "$j/data"
    fi
    if [ -d "$saved" ]; then
        [ ! -e "$base" ] || exit 1
        mv "$saved" "$base"
    fi
    if ours; then
        [ ! -e "$j/failed-module" ] || exit 1
        mv "$live" "$j/failed-module"
    fi
    if [ ! -e "$live" ]; then
        if [ -d "$old" ]; then mv "$old" "$live"
        elif [ -d "$j/module" ]; then mv "$j/module" "$live"
        elif [ -f "$j/old.prop" ]; then echo 'Old module requires recovery' >&2; exit 1; fi
    fi
    if [ -f "$j/old.prop" ]; then
        cmp -s "$live/module.prop" "$j/old.prop" || exit 1
        rm -f "$live/update"
    fi
    if [ -d "$base/runtime" ]; then printf 'failed: previous version restored\n' > "$base/runtime/hot-install.status"; fi
    state rolled-back
    mv "$j" "$base.failed.$token"
    echo "Activation cancelled. See $base.failed.$token" >&2
}
if [ "$op" = rollback ]; then rollback; exit 0; fi
[ ! -e "$base.transaction.$token" ] && [ ! -L "$base.transaction.$token" ] || exit 1
if exact_line "$j/state" committed; then
    # Explicit same-token commit resume: validate evidence under the guard,
    # then enter only the shared post-commit housekeeping below. Never swap.
    [ "$op" = commit ] || exit 1
    exact_line "$j/token" "$token" && exact_line "$j/state" committed || exit 1
    [ ! -L "$saved" ] && [ ! -L "$old" ] || exit 1
    if [ -e "$saved" ]; then [ -d "$saved" ] || exit 1; fi
    [ -d "$live" ] && [ ! -L "$live" ] && [ -f "$live/module.prop" ] && [ ! -L "$live/module.prop" ] &&
        [ -f "$j/new.prop" ] && [ ! -L "$j/new.prop" ] && cmp -s "$live/module.prop" "$j/new.prop" || exit 1
    [ -d "$base" ] && [ ! -L "$base" ] && [ -d "$base/runtime" ] && [ ! -L "$base/runtime" ] || exit 1
    exact_line "$base/runtime/install.id" "$token" &&
        exact_line "$base/runtime/hot-install.status" 'ready: no reboot required; core not started' || exit 1
    if [ -e "$live/.hot-install-ready" ] || [ -L "$live/.hot-install-ready" ]; then
        exact_line "$live/.hot-install-ready" "$token" || exit 1
    fi
    for item in "$live/remove" "$j/data" "$j/module"; do
        [ ! -e "$item" ] && [ ! -L "$item" ] || exit 1
    done
    if [ -e "$j/old.prop" ] || [ -L "$j/old.prop" ]; then
        [ -f "$j/old.prop" ] && [ ! -L "$j/old.prop" ] && [ -d "$old" ] && [ ! -L "$old" ] &&
            [ -f "$old/module.prop" ] && [ ! -L "$old/module.prop" ] && cmp -s "$j/old.prop" "$old/module.prop" || exit 1
    fi
else
[ "$op" = commit ] && exact_line "$j/state" staged || exit 1
trap 'rc=$?; trap - EXIT; rollback; exit "$rc"' EXIT
trap 'exit 1' INT TERM HUP
ours || exit 1
cmp -s "$live/module.prop" "$j/new.prop" || exit 1
[ "$(cat "$j/data/runtime/install.id")" = "$token" ] || exit 1
[ ! -e "$live/remove" ] && [ ! -e "$saved" ] || exit 1
if [ -e "$j/disabled" ]; then touch "$live/disable"; fi
if [ -d "$j/module" ]; then
    mkdir -p "$mods"
    [ ! -e "$old" ] || exit 1
    mv "$j/module" "$old"
fi
state switching
if [ -d "$base" ]; then mv "$base" "$saved"; fi
mv "$j/data" "$base"
newdata || exit 1
printf 'ready: no reboot required; core not started\n' > "$base/runtime/hot-install.status"
state committed
trap - EXIT INT TERM HUP
fi
# Retire the persistent label from older releases before allowing manual starts.
# Only the real activated module may update KernelSU, never an isolated staging copy.
label_reset=ok
if [ "$live" = /data/adb/modules/A_sh_singbox_copy_test ] && [ "$base" = /data/adb/sh_singbox_test ] && [ -x /data/adb/ksu/bin/ksud ]; then
    export KSU_MODULE=A_sh_singbox_copy_test
    /system/bin/timeout 2 /data/adb/ksu/bin/ksud module config delete override.description >/dev/null 2>&1 || :
    if ! /system/bin/timeout 2 /data/adb/ksu/bin/ksud module config set --temp override.description '🛑Stopped' >/dev/null 2>&1; then
        label_reset=blocked
    fi
fi
rm -f "$live/.hot-install-ready" "$live/.preserve-disabled"
mv "$j" "$base.transaction.$token"
if [ -d "$saved" ]; then
    du -sk "$saved" > "$base/runtime/backup-size-kib" || :
    /system/bin/sh "$live/scripts/retain-backups.sh" "$base" "$token" || echo 'Backup retention incomplete' >&2
fi
if [ "$label_reset" = blocked ]; then
    # The manager may be busy during commit. Never hold the journal guard
    # across retries or write Stopped over a subsequent manual start.
    /system/bin/setsid /system/bin/sh -c '
        . "$1/scripts/lifecycle.sh"
        for delay in 1 3 6; do
            /system/bin/sleep "$delay"
            [ "$(cat "$R/install.id")" = "$2" ] || exit 0
            sync_stopped "$2" && exit 0
        done' sh "$live" "$token" 7>&- >/dev/null 2>&1 </dev/null &
fi
