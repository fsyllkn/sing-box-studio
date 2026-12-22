#!/system/bin/sh
# Hotspot / USB tethering proxy toggle RPC. Rewrites only the shared block of
# the template base.json ebpf inbound. No runtime writes, no restart, no node
# data in replies.
set -eu
umask 077
BASE=/data/adb/sh_singbox_test
YQ="$BASE/bin/yq"
case "${2:-}" in custom) config="$BASE/config" ;; defaults) config="$BASE/defaults/config" ;; *) exit 2 ;; esac
case "${1:-}" in read|save) op=$1 ;; *) exit 2 ;; esac
die() { echo "$*" >&2; exit 1; }
. "${0%/*}/subscription-sources.sh"
ensure_builtin "$config" || exit 1
if [ "$op" = save ]; then
    exec 7<"$BASE"
    /system/bin/flock -n 0 <&7 || die 'Configuration or service operation in progress; retry'
fi
config=$(profile_config "$config") || exit 1
file="$config/base.json"
[ -d "$BASE" ] && [ ! -L "$BASE" ] && [ ! -L "$BASE/defaults" ] && [ -d "$config" ] && [ ! -L "$config" ] &&
    [ -f "$file" ] && [ ! -L "$file" ] || die 'Missing or unsafe base template'
[ ! -e "$BASE.install-lock" ] || die 'Installation in progress'
# A selected complete custom config bypasses template fragments entirely.
[ "$2" != custom ] || [ ! -e "$BASE/config/config.json" ] || die '已选择完整配置，请先在订阅页切回散装配置。'
"$YQ" -p=json -o=json -e 'kind == "map" and ([.inbounds[]] | length == 1) and
  .inbounds[0].type == "ebpf" and (.inbounds[0].local | kind == "map") and (.inbounds[0].shared | kind == "map")
' "$file" >/dev/null 2>&1 || die 'Unsupported base template'
lock="$config/.shared-settings-lock"
mkdir "$lock" 2>/dev/null || die 'Another template settings operation is active'
cleanup() { rm -f "$lock/current.json" "$lock/request.json" "$lock/next.json" "$lock/report"; rmdir "$lock" 2>/dev/null || :; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
digest() { sha256sum "$1" | cut -d ' ' -f 1; }
cp "$file" "$lock/current.json"
revision=$(digest "$lock/current.json")
if [ "$op" = read ]; then
    [ "$#" -eq 2 ] || exit 2
    REVISION="$revision" "$YQ" -p=json -o=json '
      {"revision":strenv(REVISION), "enabled": (.inbounds[0].shared.enabled == true)}
    ' "$lock/current.json"
    exit 0
fi
[ "$#" -eq 3 ] && [ "${#3}" -le 120000 ] || die 'Invalid request length'
case "$3" in ''|*[!A-Za-z0-9+/=]*) die 'Invalid base64 request' ;; esac
printf %s "$3" | /system/bin/toybox base64 -d > "$lock/request.json" || die 'Invalid base64'
"$YQ" eval-all -p=json -o=json -e '[.] | length == 1' "$lock/request.json" >/dev/null 2>&1 || die 'Expected one JSON document'
"$YQ" -p=json -o=json -e '
  kind == "map" and length == 2 and has("revision") and has("enabled") and
  ((keys | length) == (keys | unique | length)) and
  ((.revision | type) == "!!str") and (.revision | test("^[0-9a-f]{64}$")) and ((.enabled | type) == "!!bool")
' "$lock/request.json" >/dev/null 2>&1 || die 'Invalid request shape'
[ "$("$YQ" -p=json -o=json -r '.revision' "$lock/request.json")" = "$revision" ] || die 'Base template changed; reload first'
[ ! -e "$BASE.install-lock" ] || die 'Installation in progress'
# The preset is only for a stock template without custom shared options.
case "$("$YQ" -p=json -o=json -r '.enabled' "$lock/request.json")" in
    true) SHARED='{"enabled":true,"interface":["wlan1","wlan2","ap0","swlan0","rndis0","usb0"],"data_plane":"packet_rewrite","dns_mode":"hijack","ipv6":true,"bypass_private_address":true}' ;;
    false) SHARED='{"enabled":false}' ;;
    *) die 'Invalid request shape' ;;
esac
# Preserve custom interface lists and access restrictions across off/on.
SHARED="$SHARED" "$YQ" -p=json -o=json '
  (strenv(SHARED) | from_json) as $preset |
  (.inbounds[0].shared | select((keys | map(select(. != "enabled")) | length) == 0)) = $preset |
  .inbounds[0].shared.enabled = $preset.enabled
' "$lock/current.json" > "$lock/next.json"
# The candidate template must still produce a valid core configuration.
arg=
[ "$2" = custom ] || arg=--default
SH_SINGBOX_BASE="$BASE" SH_FRAGMENT_FILE=base.json SH_FRAGMENT_PATH="$lock/next.json" SH_BUILD_DRY_RUN=1 SH_POLICY_LOCKED=1 \
    /system/bin/timeout -s KILL 25 /system/bin/sh "$BASE/scripts/build-yq.sh" $arg > "$lock/report" 2>&1 ||
    die '候选模板检查失败，未保存。'
[ ! -e "$BASE.install-lock" ] && [ ! -L "$file" ] && [ "$(digest "$file")" = "$revision" ] || die 'Template changed; reload'
backups="$BASE/shared-settings-backups"
[ ! -L "$backups" ] || die 'Unsafe backup directory'
mkdir -p "$backups"; chmod 700 "$backups"
backup="$backups/$2.$(date '+%Y%m%d-%H%M%S').$$.json"
[ ! -e "$backup" ] || die 'Backup collision'
cp "$lock/current.json" "$backup"; chmod 600 "$backup" "$lock/next.json"
chown 0:0 "$lock/next.json" "$backup"
context=$(/system/bin/stat -c %C "$file")
case "$context" in u:object_r:*:*) /system/bin/chcon "$context" "$lock/next.json" ;; *) die 'Invalid SELinux context' ;; esac
[ ! -e "$BASE.install-lock" ] && [ ! -L "$file" ] && [ "$(digest "$file")" = "$revision" ] || die 'Template changed before commit; reload'
mv -f "$lock/next.json" "$file"
REVISION="$(digest "$file")" "$YQ" -p=json -o=json '
  {"revision":strenv(REVISION), "enabled": (.inbounds[0].shared.enabled == true)}
' "$file"
