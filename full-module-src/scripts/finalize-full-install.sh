#!/system/bin/sh
# Older ksud finishes writing its update markers after customize.sh exits.
set -eu
umask 077
[ "$#" -eq 6 ] || exit 2
stage=$1 live=$2 base=$3 owner=$4 stamp=$5 token=$6
id=A_sh_singbox_copy_test
j=$base.install-lock
[ "$(cat "$j/token")" = "$token" ] || exit 1
fail() { echo "$*" >&2; exit 1; }
trap '/system/bin/sh "$j/recover.sh" rollback "$live" "$base" "$token"' EXIT
trap 'exit 1' INT HUP TERM
case "$owner:$stamp" in *[!0-9:]*|0:*|:*|*:) fail 'invalid installer identity' ;; esac
i=0
while [ -r "/proc/$owner/stat" ]; do
    current=$(sed 's/^.*) //' "/proc/$owner/stat" 2>/dev/null | awk '{print $20}')
    [ "$current" = "$stamp" ] || break
    [ "$i" -lt 600 ] || fail 'installer did not exit within 120 seconds; staging retained'
    sleep 0.2
    i=$((i+1))
done
[ "$stage" != "$live" ] && [ -d "$stage" ] && [ ! -L "$stage" ] && [ ! -L "$live" ] || fail 'unexpected staging path'
[ "$(cat "$stage/.hot-install-ready" 2>/dev/null)" = "$token" ] || exit 1
[ "$(sed -n 's/^id=//p' "$stage/module.prop")" = "$id" ] || fail 'wrong staged module ID'
[ -z "$(find "$stage" -type l -print)" ] || fail 'symlink found in staging'
for forbidden in system vendor product system_ext odm initrc preinit sepolicy.rule system.prop post-fs-data.sh post-mount.sh; do
    [ ! -e "$stage/$forbidden" ] || fail 'staging has boot-only content'
done
[ -f "$live/module.prop" ] && [ "$(sed -n 's/^id=//p' "$live/module.prop")" = "$id" ] && \
    [ -e "$live/update" ] && [ ! -e "$live/remove" ] || fail 'KernelSU did not register this update'
backups="$base.module-backups"
[ ! -L "$backups" ] || fail 'unsafe module backup path'
mkdir -p "$backups"
chmod 700 "$backups"
[ "$(cat "$stage/.hot-install-ready" 2>/dev/null)" = "$token" ] || exit 1
if [ -e "$stage/.preserve-disabled" ] || [ -e "$live/disable" ]; then touch "$stage/disable"; fi
rm -f "$stage/.preserve-disabled" "$stage/update"
saved="$backups/module.$token"
[ ! -e "$saved" ] || fail 'module backup collision'
mv "$live" "$saved"
mv "$stage" "$live" || fail 'cannot promote verified staged module; restoring previous directory'
trap - EXIT INT HUP TERM
exec /system/bin/sh "$j/recover.sh" commit "$live" "$base" "$token"
