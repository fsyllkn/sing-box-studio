#!/system/bin/sh
# Fixed-target home control-plane RPC. No route.json/runtime writes or restart.
set -eu
umask 077
BASE=/data/adb/sh_singbox_test
YQ="$BASE/bin/yq"
case "${2:-}" in custom) config="$BASE/config" ;; defaults) config="$BASE/defaults/config" ;; *) exit 2 ;; esac
. "${0%/*}/subscription-sources.sh"
source_cfg=$config
ensure_builtin "$config" || exit 1
config=$(profile_config "$config") || exit 1
file="$config/home-network.json"
die() { echo "$*" >&2; exit 1; }
case "${1:-}" in read|check|save) op=$1 ;; *) exit 2 ;; esac
[ -d "$BASE" ] && [ ! -L "$BASE" ] && [ ! -L "$BASE/defaults" ] && [ -d "$config" ] && [ ! -L "$config" ] &&
    [ -f "$file" ] && [ ! -L "$file" ] || die 'Missing or unsafe home settings'
[ ! -e "$BASE.install-lock" ] || die 'Installation in progress'
if [ "$op" = save ]; then
    exec 7<"$BASE"
    /system/bin/flock -n 0 <&7 || die 'Configuration or service operation in progress; retry'
    [ ! -e "$BASE.install-lock" ] || die 'Installation in progress'
fi
lock="$config/.home-settings-lock"
mkdir "$lock" 2>/dev/null || die 'Another home settings operation is active'
cleanup() { rm -f "$lock/current.json" "$lock/request.json" "$lock/next.json" "$lock/report" "$lock/web.json" "$lock/groups.json" "$lock/custom.json"; rmdir "$lock" 2>/dev/null || :; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
digest() { sha256sum "$1" | cut -d ' ' -f 1; }
cp "$file" "$lock/current.json"
/system/bin/sh "$BASE/scripts/validate-home-settings.sh" "$lock/current.json" "$YQ" || die 'Invalid home settings; inspect before editing'
revision=$(digest "$lock/current.json")
[ -f "$config/groups.json" ] && [ ! -L "$config/groups.json" ] || die 'Unsafe groups file'
group_file=$config/groups.json
provider_file=$source_cfg/providers.json
if [ -e "$source_cfg/subscriptions/index.json" ]; then
    if manifest_empty "$provider_file"; then
        provider_file=$lock/web.json
        web_sources "$source_cfg" "$provider_file" "$YQ" || die 'Invalid subscription inventory'
        web_groups "$provider_file" "$group_file" "$YQ" > "$lock/groups.json"
        group_file=$lock/groups.json
    fi
fi
# Enabled custom policy groups are selectable home outbounds too.
custom=$lock/custom.json
echo '[]' > "$custom"
if [ -f "$config/policy.json" ] && [ ! -L "$config/policy.json" ] && ! blank_fragment "$config/policy.json"; then
    "$YQ" -p=json -o=json '[select(.enabled == true) | .groups[] | select(.enabled == true) | {"tag":.name, "sources":.sources}]' \
        "$config/policy.json" > "$custom" || die 'Invalid policy data'
    if command -v studio_defaults >/dev/null; then
        POLICY="$config/policy.json" "$YQ" -p=json -o=json '
          (load(strenv(POLICY)).builtins // []) as $edits |
          map(.tag as $tag | .sources = (([$edits[] | select([.tag, $tag] | unique | length == 1) | .sources] | .[0]) // .sources // .providers // []))
        ' "$group_file" > "$lock/sources.tmp" || { rm -f "$lock/sources.tmp"; die 'Invalid built-in sources'; }
        mv "$lock/sources.tmp" "$lock/groups.json"
        group_file=$lock/groups.json
    fi
fi
reply() {
    REVISION="$1" "$YQ" -p=json -o=json '{"revision":strenv(REVISION), "settings":.}' "$2"
}
if [ "$op" = read ]; then
    [ "$#" -eq 2 ] || exit 2
    # Only expose group tags and source tags, never full provider configurations.
    GROUPS_FILE="$group_file" CUSTOM="$custom" REVISION="$revision" "$YQ" -p=json -o=json '
      load(strenv(GROUPS_FILE)) as $groups | load(strenv(CUSTOM)) as $custom |
      {"revision":strenv(REVISION), "settings":.,
       "outbounds":(($groups | map(.tag)) + ($custom | map(.tag))),
       "groupSources":($groups | map({"tag":.tag, "sources":(.sources // .providers // [])}) + $custom)}
    ' "$lock/current.json"
    exit 0
fi
[ "$#" -eq 3 ] && [ "${#3}" -le 120000 ] || die 'Invalid request length'
case "$3" in ''|*[!A-Za-z0-9+/=]*) die 'Invalid base64 request' ;; esac
printf %s "$3" | /system/bin/toybox base64 -d > "$lock/request.json" || die 'Invalid base64'
"$YQ" eval-all -p=json -o=json -e '[.] | length == 1' "$lock/request.json" >/dev/null 2>&1 || die 'Expected one JSON document'
"$YQ" -p=json -o=json -e '
  kind == "map" and length == 2 and has("revision") and has("settings") and
  ((keys | length) == (keys | unique | length)) and
  (.revision | type == "!!str") and (.revision | test("^[0-9a-f]{64}$"))
' "$lock/request.json" >/dev/null 2>&1 || die 'Invalid request shape'
[ "$("$YQ" -p=json -o=json -r '.revision' "$lock/request.json")" = "$revision" ] || die 'Home settings changed; reload first'
"$YQ" -p=json -o=json '.settings' "$lock/request.json" > "$lock/next.json"
/system/bin/sh "$BASE/scripts/validate-home-settings.sh" "$lock/next.json" "$YQ" || die 'Invalid home profiles (IPv4 CIDRs, SSIDs or fields)'
GROUPS_FILE="$group_file" CUSTOM="$custom" "$YQ" -p=json -o=json -e '
  ((load(strenv(GROUPS_FILE)) | map(.tag)) + (load(strenv(CUSTOM)) | map(.tag))) as $known |
  ((.enabled | not) or ([.routes[] | select(.enabled and (has("sources") | not)) | .outbound] |
    map(. as $tag | $known | map([.,$tag] | unique | length == 1) | any) | all))
' "$lock/next.json" >/dev/null || die 'Selected outbound is missing from the selected Test template'
if "$YQ" -p=json -o=json -e '.enabled and ([.routes[] | select(.enabled and has("sources"))] | length > 0)' "$lock/next.json" >/dev/null 2>&1; then
    [ -f "$provider_file" ] && [ ! -L "$provider_file" ] || die 'Missing Test provider manifest'
    PROVIDER_FILE="$provider_file" GROUPS_FILE="$group_file" CUSTOM="$custom" "$YQ" -p=json -o=json -e '
      (load(strenv(PROVIDER_FILE)) | map(.tag)) as $providers |
      (load(strenv(GROUPS_FILE)) | map(.tag)) as $groups |
      load(strenv(CUSTOM)) as $custom |
      [.routes[] | select(.enabled and has("sources"))] as $generated |
      ([$generated[].sources[]] | map(. as $tag | $providers | map([.,$tag] | unique | length == 1) | any) | all) and
      (($custom | map(.tag)) + $groups + [$generated[].outbound] | length == (unique | length))
    ' "$lock/next.json" >/dev/null || die 'Missing Test provider or conflicting Home selector'
fi
if [ "$op" = check ]; then
    arg=
    [ "$2" = custom ] || arg=--default
    SH_SINGBOX_BASE="$BASE" SH_HOME_DRAFT="$lock/next.json" SH_BUILD_DRY_RUN=1 /system/bin/timeout -s KILL 25 \
        /system/bin/sh "$BASE/scripts/build-yq.sh" $arg > "$lock/report" 2>&1 || die '回家路由检查失败，请核对模板、网段和出站。'
    [ ! -e "$BASE.install-lock" ] && [ ! -L "$file" ] && [ "$(digest "$file")" = "$revision" ] || die 'Home settings changed; reload first'
    if grep -q '^WARNING:' "$lock/report"; then echo '{"warning":true}'; else echo '{"warning":false}'; fi
    exit 0
fi
[ ! -e "$BASE.install-lock" ] && [ ! -L "$file" ] && [ "$(digest "$file")" = "$revision" ] || die 'Settings changed before backup; reload'
backups="$BASE/home-settings-backups"
[ ! -L "$backups" ] || die 'Unsafe backup directory'
mkdir -p "$backups"; chmod 700 "$backups"
backup="$backups/$2.$(date '+%Y%m%d-%H%M%S').$$.json"
[ ! -e "$backup" ] || die 'Backup collision'
cp "$lock/current.json" "$backup"; chmod 600 "$backup" "$lock/next.json"
chown 0:0 "$lock/next.json" "$backup"
context=$(/system/bin/stat -c %C "$file")
case "$context" in u:object_r:*:*) /system/bin/chcon "$context" "$lock/next.json" ;; *) die 'Invalid SELinux context' ;; esac
[ ! -e "$BASE.install-lock" ] && [ ! -L "$file" ] && [ "$(digest "$file")" = "$revision" ] || die 'Settings changed before commit; reload'
mv -f "$lock/next.json" "$file"
reply "$(digest "$file")" "$file"
