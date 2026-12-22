#!/system/bin/sh
# Transactional upgrade of an existing test data tree. No core/service calls.
set -eu
umask 077
[ "$#" -eq 2 ] || exit 2
scripts=$1 base=$2
die() { echo "$*" >&2; exit 1; }
[ -d "$base" ] && [ ! -L "$base" ] || die 'Existing test data directory required'
[ -z "$(find "$base" -type l -print)" ] || die 'Data contains symlinks; inspect first'
[ -x "$base/bin/yq" ] && [ -x "$base/bin/sing-box" ] || die 'Existing test binaries missing'
mkdir -m 700 "$base.install-lock" || die 'Installation lock already exists'
stage= backup=
cleanup() {
    if [ -n "$backup" ] && [ ! -e "$base" ]; then mv "$backup" "$base" || :; fi
    [ -z "$stage" ] || rm -rf "$stage"
    rmdir "$base.install-lock" 2>/dev/null || :
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
exec 7<"$base"
/system/bin/flock -n 0 <&7 || die 'Configuration busy'
for dir in config defaults/config; do
    [ ! -e "$base/$dir/.policy-pending" ] || die 'Recover interrupted policy save before upgrading'
    [ ! -e "$base/$dir/.home-settings-lock" ] && [ ! -e "$base/$dir/.app-whitelist-lock" ] || die 'Configuration busy'
done
for pidfile in "$base/runtime/core.pid" "$base/runtime/watcher.lock/pid"; do
    [ ! -f "$pidfile" ] || {
        pid=$(cat "$pidfile")
        case "$pid" in ''|*[!0-9]*) die 'Invalid runtime PID' ;; esac
        ! kill -0 "$pid" 2>/dev/null || die 'Test service still active; disable and wait before upgrading'
    }
done
stage=$(mktemp -d "$base.webui.XXXXXXXX")
cp -a "$base/." "$stage/"
rm -f "$stage/runtime/restart"
mkdir -p "$stage/scripts"
for name in build-yq subscription-sources validate-yq prepare-rules apply-home-network validate-home-settings validate-policy policy-groups policy-routes; do
    cp "$scripts/$name.sh" "$stage/scripts/$name.sh"
    chmod 755 "$stage/scripts/$name.sh"
done
for relative in config defaults/config; do
    [ -d "$stage/$relative" ] || die "Missing $relative"
    if [ -e "$stage/$relative/policy.json" ]; then
        /system/bin/sh "$stage/scripts/validate-policy.sh" "$stage/$relative/policy.json" "$stage/bin/yq"
    fi
    # migrate-home takes a root with config/, allowing both templates to remain independent.
    if [ "$relative" = config ]; then root=$stage; else root="$stage/defaults"; fi
    # The validator path is explicitly supplied, not copied into defaults.
    /system/bin/sh "$scripts/migrate-home.sh" "$root" "$stage/bin/yq" "$stage/scripts/validate-home-settings.sh"
done
chown -R 0:0 "$stage"
find "$stage" -type d -exec chmod 700 {} +
find "$stage" -type f -exec chmod 600 {} +
chmod 755 "$stage/bin/"* "$stage/scripts/"*.sh
backup="$base.backup.webui.$(date '+%Y%m%d-%H%M%S').$$"
[ ! -e "$backup" ] || die 'Backup collision'
mv "$base" "$backup"
mv "$stage" "$base" || die 'Cannot activate updated data'
stage=
echo "Test data upgraded; original retained: $backup"
