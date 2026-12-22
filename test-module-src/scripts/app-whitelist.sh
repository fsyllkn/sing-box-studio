#!/system/bin/sh
# WebUI RPC. Fixed files only; no eval, arbitrary paths, or service operations.
set -eu
umask 077
BASE=/data/adb/sh_singbox_test
YQ="$BASE/bin/yq"
die() { echo "$*" >&2; exit 1; }
case "${1:-}" in
    status)
        [ "$#" -eq 1 ] || exit 2
        state=stopped elapsed=0
        [ ! -s "$BASE/runtime/status" ] || read -r state < "$BASE/runtime/status"
        [ ! -s "$BASE/runtime/action.elapsed" ] || read -r elapsed < "$BASE/runtime/action.elapsed"
        case "$state" in *[!a-z_]*) state=unknown ;; esac
        case "$elapsed" in ''|*[!0-9]*) elapsed=0 ;; esac
        if [ -s "$BASE/runtime/action.times" ] && read -r total build launch repair < "$BASE/runtime/action.times" && [ "$total" = "$elapsed" ]; then
            case "$build:$launch:$repair" in *[!0-9:]*|:*|*::*) ;; *) printf '%s %s %s %s %s\n' "$state" "$elapsed" "$build" "$launch" "$repair"; exit 0 ;; esac
        fi
        printf '%s %s\n' "$state" "$elapsed"
        exit 0 ;;
    list)
        [ "$#" -eq 1 ] || exit 2
        # Older managers/APatch may lack ksu.pm(). Names only in this fallback.
        packages=$(/system/bin/pm list packages --user 0) || die 'Cannot query Android package manager'
        printf '%s\n' "$packages" | /system/bin/sed -n 's/^package://p' |
            /system/bin/sort -u
        exit 0 ;;
    read|save) op=$1 ;;
    *) die 'usage: app-whitelist.sh read|save custom|defaults [base64 request] | list' ;;
esac
case "${2:-}" in
    custom) dir="$BASE/config" ;;
    defaults) dir="$BASE/defaults/config" ;;
    *) die 'Unknown whitelist target' ;;
esac
[ -d "$BASE" ] && [ ! -L "$BASE" ] && [ ! -L "$BASE/defaults" ] &&
    [ -d "$dir" ] && [ ! -L "$dir" ] || die 'Unsafe configuration directory'
[ -x "$YQ" ] || die 'Missing yq'
. "${0%/*}/subscription-sources.sh"
ensure_builtin "$dir" || exit 1
dir=$(profile_config "$dir") || exit 1
exec 7<"$BASE"
/system/bin/flock -n 0 <&7 || die 'Policy operation in progress'
[ ! -e "$dir/.policy-pending" ] || die 'Open Policy Studio to recover the interrupted save'
[ ! -e "$BASE.install-lock" ] || die 'Installation in progress; retry after it finishes'
file="$dir/include-packages.json"
[ -f "$file" ] && [ ! -L "$file" ] || die 'Whitelist missing or unsafe; inspect the file first'
validate() {
    "$YQ" eval-all -p=json -e '[.] | length == 1' "$1" >/dev/null 2>&1 || return 1
    "$YQ" -p=json -o=json -e '
      kind == "seq" and length <= 10000 and
      (length == (unique | length)) and
      (map(type == "!!str" and test("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$")) | all)
    ' "$1" >/dev/null 2>&1
}
digest() { sha256sum "$1" | cut -d ' ' -f 1; }
lock="$dir/.app-whitelist-lock"
mkdir "$lock" 2>/dev/null || die 'Another whitelist operation is active; retry or inspect the lock'
cleanup() {
    rm -f "$lock/current.json" "$lock/request.json" "$lock/next.json"
    rmdir "$lock" 2>/dev/null || :
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
cp "$file" "$lock/current.json" || die 'Cannot snapshot whitelist'
validate "$lock/current.json" || die 'Existing whitelist JSON is invalid; refusing to overwrite'
revision=$(digest "$lock/current.json")
if [ "$op" = read ]; then
    [ "$#" -eq 2 ] || exit 2
    REVISION="$revision" "$YQ" -p=json -o=json '{"revision": strenv(REVISION), "packages": .}' "$lock/current.json"
    exit 0
fi
[ "$#" -eq 3 ] || exit 2
[ "${#3}" -le 120000 ] || die 'Request too large'
case "$3" in ''|*[!A-Za-z0-9+/=]*) die 'Invalid request encoding' ;; esac
printf '%s' "$3" | /system/bin/toybox base64 -d > "$lock/request.json" || die 'Invalid base64'
"$YQ" eval-all -p=json -e '[.] | length == 1' "$lock/request.json" >/dev/null 2>&1 || die 'Expected one JSON request'
"$YQ" -p=json -o=json -e '
  kind == "map" and length == 2 and has("revision") and has("packages") and
  ((keys | length) == (keys | unique | length)) and
  (.revision | type == "!!str") and (.revision | test("^[0-9a-f]{64}$"))
' "$lock/request.json" >/dev/null 2>&1 || die 'Invalid save request'
expected=$("$YQ" -p=json -r '.revision' "$lock/request.json")
[ "$expected" = "$revision" ] || die 'Whitelist changed since loading; reload before saving'
"$YQ" -p=json -o=json '.packages' "$lock/request.json" > "$lock/next.json"
validate "$lock/next.json" || die 'Invalid package array, duplicate or malformed package name'
[ ! -e "$BASE.install-lock" ] && [ ! -L "$file" ] &&
    [ "$(digest "$file")" = "$revision" ] || die 'Configuration changed; reload before saving'
backup_dir="$BASE/app-whitelist-backups"
[ ! -L "$backup_dir" ] || die 'Unsafe backup directory'
mkdir -p "$backup_dir"
chmod 700 "$backup_dir"
backup="$backup_dir/$2.$(date '+%Y%m%d-%H%M%S').$$.json"
[ ! -e "$backup" ] || die 'Backup collision'
cp -p "$lock/current.json" "$backup" || die 'Cannot back up previous whitelist'
chmod 600 "$backup"
chmod 600 "$lock/next.json"
chown 0:0 "$lock/next.json" || die 'Cannot set private file ownership'
# Keep the installed file SELinux label for subsequent core/build access.
if [ -x /system/bin/chcon ]; then
    context=$(/system/bin/stat -c %C "$file") || die 'Cannot read whitelist SELinux context'
    case "$context" in
        u:object_r:*:*) /system/bin/chcon "$context" "$lock/next.json" || die 'Cannot preserve whitelist SELinux context' ;;
        *) die 'Invalid whitelist SELinux context' ;;
    esac
fi
[ ! -e "$BASE.install-lock" ] && [ ! -L "$file" ] &&
    [ "$(digest "$file")" = "$revision" ] || die 'Configuration changed before commit; reload'
mv -f "$lock/next.json" "$file" || die 'Cannot atomically save whitelist'
new_revision=$(digest "$file")
REVISION="$new_revision" "$YQ" -p=json -o=json '{"revision": strenv(REVISION), "packages": .}' "$file"
