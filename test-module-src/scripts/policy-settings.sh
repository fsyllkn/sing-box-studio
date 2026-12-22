#!/system/bin/sh
# WebUI RPC. A single revision covers both files of one template.
set -eu
umask 077
BASE=/data/adb/sh_singbox_test
YQ=$BASE/bin/yq
validator=${0%/*}/validate-policy.sh
die() { echo "$*" >&2; exit 1; }
case "${1:-}:$#" in read:2|history:2|catalog:2|preview:3|check:3|save:3|toggle:3|save-apps:3|restore:3) op=$1 ;; *) exit 2 ;; esac
case "$2" in custom) cfg=$BASE/config ;; defaults) cfg=$BASE/defaults/config ;; *) exit 2 ;; esac
. "${0%/*}/subscription-sources.sh"
ensure_builtin "$cfg" || exit 1
cfg=$(profile_config "$cfg") || exit 1
target=$2
for path in "$BASE" "$BASE/runtime" "$cfg"; do
    [ -d "$path" ] && [ ! -L "$path" ] || die 'Unsafe policy directory'
done
[ ! -L "$BASE/defaults" ] && [ ! -e "$BASE.install-lock" ] || die 'Template unavailable'
exec 7<"$BASE"
/system/bin/flock -n 0 <&7 || die 'Configuration is busy; retry'
pending=$cfg/.policy-pending
history=$BASE/policy-backups/$target
packages=include-packages.json
policy=policy.json
for path in "$pending" "$BASE/policy-backups" "$history" "$BASE/runtime/action.lock"; do
    [ ! -L "$path" ] || die 'Unsafe policy storage'
done
[ ! -e "$BASE.install-lock" ] && [ ! -e "$cfg/.app-whitelist-lock" ] || die 'Template busy'
if [ -e "$pending" ] || [ "$op" = save ] || [ "$op" = restore ] || [ "$op" = toggle ] || [ "$op" = save-apps ]; then
    exec 8>>"$BASE/runtime/action.lock"
    /system/bin/flock -n 0 <&8 || die 'Service operation in progress'
fi
work=$(mktemp -d "$BASE/runtime/.policy.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM

regular() { [ -f "$1" ] && [ ! -L "$1" ]; }
digest() {
    sum=$(sha256sum "$1") || exit 1
    printf '%s' "${sum%% *}"
}
revision() {
    regular "$1/$packages" || return 1
    a=$(digest "$1/$packages") || return 1
    b=absent
    [ ! -L "$1/$policy" ] || return 1
    if [ -e "$1/$policy" ]; then
        regular "$1/$policy" || return 1
        b=$(digest "$1/$policy") || return 1
    fi
    hash=$(printf '%s:%s:%s' "$target" "$a" "$b" | sha256sum) || return 1
    printf '%s' "${hash%% *}"
}
single() {
    "$YQ" ea -p=json -o=json -e '([.] | length == 1) and
      ([(.. | select(kind == "map")) | (keys | length == (unique | length))] | all)' "$1" >/dev/null 2>&1
}
validate() {
    single "$1/$packages" && "$YQ" -p=json -o=json -e '
      kind == "seq" and length <= 10000 and (length == (unique | length)) and
      (map(type == "!!str" and test("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$")) | all)
    ' "$1/$packages" >/dev/null 2>&1 || die 'Invalid application list'
    if [ -e "$1/$policy" ]; then
        /system/bin/sh "$validator" "$1/$policy" "$YQ" || exit $?
    fi
}
snapshot() {
    mkdir "$2"
    cp "$1/$packages" "$2/$packages"
    if [ -f "$1/$policy" ]; then cp "$1/$policy" "$2/$policy"; fi
}
replace_pair() {
    # Source stays intact so an interrupted rollback can itself be retried.
    label=$(/system/bin/stat -c %C "$cfg/$packages")
    case "$label" in u:object_r:*:*) ;; *) die 'Unknown configuration file label' ;; esac
    for name in "$policy" "$packages"; do
        [ "$name" != "${2:-}" ] || continue
        if [ ! -e "$1/$name" ]; then rm -f "$cfg/$name"; continue; fi
        cp "$1/$name" "$work/replace"
        chmod 600 "$work/replace"
        chown 0:0 "$work/replace"
        /system/bin/chcon "$label" "$work/replace"
        mv -f "$work/replace" "$cfg/$name"
    done
}
recover() {
    revision "$cfg" >/dev/null || die 'Unsafe recovery destination'
    [ -d "$pending" ] && regular "$pending/revision" || die 'Incomplete policy journal'
    before=$(revision "$pending") || die 'Invalid policy journal'
    [ "$(cat "$pending/revision")" = "$before" ] || die 'Policy journal checksum mismatch'
    replace_pair "$pending"
    [ "$(revision "$cfg")" = "$before" ] || die 'Policy rollback failed'
    mv "$pending" "$work/recovered"
}
if [ -e "$pending" ]; then recover; fi
if [ "$op" = catalog ]; then
    /system/bin/sh "${0%/*}/policy-preview.sh" "$cfg" "$work" "$YQ"
    exit 0
fi
valid_id() {
    case "$1" in ''|*[!0-9a-f-]*) return 1 ;; esac
    printf '%s\n' "$1" | grep -Eq '^[0-9]{8}-[0-9]{6}-[0-9]+-[0-9a-f]{64}$'
}
current=$(revision "$cfg") || die 'Missing whitelist or unsafe policy file'
if [ "$op" = history ]; then
    for path in "$history"/*; do
        [ -d "$path" ] && [ ! -L "$path" ] && valid_id "${path##*/}" || continue
        printf '%s\n' "${path##*/}"
    done | sort -r | /system/bin/awk -v rev="$current" '
      BEGIN {printf "{\"revision\":\"%s\",\"backups\":[", rev}
      {printf "%s\"%s\"", sep, $0; sep=","} END {print "]}"}'
    exit 0
fi
snapshot "$cfg" "$work/old"
[ "$(revision "$work/old")" = "$current" ] || die 'Configuration changed during read'
if [ "$op" != restore ]; then validate "$work/old"; fi
init_policy() {
    printf '%s\n' '{"version":1,"enabled":true,"groups":[],"rules":[],"apps":[]}' > "$1"
}
reply() {
    src=$1/$policy
    if [ ! -e "$src" ]; then
        src=$work/empty.json
        init_policy "$src"
    fi
    # Read policy as JSON, not through YAML load() (escaped surrogate pairs).
    REV="$2" PKGS="$1/$packages" "$YQ" -p=json -o=json -I=0 '
      {"revision":strenv(REV),"policy":.,"packages":load(strenv(PKGS))}' "$src"
}
if [ "$op" = read ]; then reply "$work/old" "$current"; exit 0; fi
[ "${#3}" -le 120000 ] || die 'Request too large'
case "$3" in ''|*[!A-Za-z0-9+/=]*) die 'Invalid request encoding' ;; esac
req=$work/request.json
printf '%s' "$3" | /system/bin/toybox base64 -d > "$req" || die 'Invalid base64'
single "$req" || die 'Expected one request without duplicate keys'
"$YQ" -p=json -o=json -e 'kind == "map" and (.revision | type == "!!str") and
    (.revision | test("^[a-f0-9]{64}$"))' "$req" >/dev/null || die 'Missing revision'
[ "$("$YQ" -p=json -o=json -r '.revision' "$req")" = "$current" ] || die 'Configuration changed; reload first'
next=$work/new
skip=
if [ "$op" = toggle ] || [ "$op" = save-apps ]; then
    # Merge only the requested fields into the locked snapshot. A selection-only
    # save must not create or rewrite policy.json, or depend on provider caches.
    snapshot "$work/old" "$next"
    fields=$("$YQ" -p=json -r -e 'keys | select(map(test("^(revision|packages|enabled)$")) | all) | sort | join(",")' "$req") || die 'Unknown field'
    case "$op:$fields" in
        toggle:enabled,revision)
            "$YQ" -p=json -e '.enabled | type == "!!bool"' "$req" >/dev/null || die 'Invalid switch'
            skip=$packages ;;
        save-apps:packages,revision) skip=$policy ;;
        *) die 'Unexpected fields for this page' ;;
    esac
    if [ "$skip" != "$packages" ]; then
        "$YQ" -p=json -o=json '.packages' "$req" > "$next/$packages"
    fi
    if [ "$skip" != "$policy" ]; then
        [ -f "$next/$policy" ] || init_policy "$next/$policy"
        "$YQ" ea -p=json -o=json 'select(fileIndex == 1) as $req | select(fileIndex == 0) |
            .enabled = $req.enabled' "$next/$policy" "$req" > "$work/merged.json"
        mv "$work/merged.json" "$next/$policy"
    fi
elif [ "$op" != restore ]; then
    "$YQ" -p=json -o=json -e 'has("policy") and (length == 2 or (length == 3 and has("packages")))' "$req" >/dev/null || die 'Invalid save request'
    mkdir "$next"
    "$YQ" -p=json -o=json '.policy' "$req" > "$next/$policy"
    if "$YQ" -p=json -e 'has("packages")' "$req" >/dev/null 2>&1; then
        "$YQ" -p=json -o=json '.packages' "$req" > "$next/$packages"
    else
        # Rule and group editors use the committed list without rewriting it.
        cp "$work/old/$packages" "$next/$packages"
        skip=$packages
    fi
else
    "$YQ" -p=json -o=json -e 'length == 2 and (.backup | type == "!!str") and
      (.backup | test("^[0-9a-f-]+$"))' "$req" >/dev/null || die 'Invalid restore request'
    id=$("$YQ" -p=json -o=json -r '.backup' "$req")
    valid_id "$id" && [ ! -L "$history/$id" ] || die 'Invalid backup ID'
    [ "$(revision "$history/$id")" = "${id##*-}" ] || die 'Backup missing or damaged'
    snapshot "$history/$id" "$next"
    [ "$(revision "$next")" = "${id##*-}" ] || die 'Backup changed during restore'
fi
validate "$next"
if [ "$op" = save ] || [ "$op" = toggle ] || [ "$op" = restore ]; then
    home=$cfg/home-network.json
    if [ -f "$home" ] && [ ! -L "$home" ] && ! blank_fragment "$home"; then
        names='[]'
        if [ -f "$next/$policy" ] && "$YQ" -p=json -o=json -e '.enabled' "$next/$policy" >/dev/null 2>&1; then
            names=$("$YQ" -p=json -o=json '[(.groups // [])[] | select(.enabled) | .name]' "$next/$policy") || die 'Invalid policy data'
        fi
        [ -f "$cfg/groups.json" ] && [ ! -L "$cfg/groups.json" ] || die 'Unsafe groups file'
        HOME_FILE="$home" GROUPS_FILE="$cfg/groups.json" NAMES="$names" "$YQ" -n -p=json -o=json -e '
          ((load(strenv(GROUPS_FILE)) | map(.tag)) + (strenv(NAMES) | from_json)) as $known |
          (load(strenv(HOME_FILE)) | (.enabled != true or (
            [.routes[]? | select(.enabled and (has("sources") | not)) | .outbound] |
            map(. as $tag | $known | map([.,$tag] | unique | length == 1) | any) | all)))
        ' >/dev/null || die '启用的回家路由仍指向将被移除的自定义分组，请先在回家路由页调整。'
    fi
fi
if [ "$op" = check ]; then
    arg=
    [ "$target" = custom ] || arg=--default
    SH_POLICY_DRAFT="$next" SH_BUILD_DRY_RUN=1 SH_POLICY_LOCKED=1 /system/bin/timeout -s KILL 25 \
        /system/bin/sh "$BASE/scripts/build-yq.sh" $arg > "$work/report" 2>&1 || die '候选配置检查失败，请核对出站、规则、来源及表达式。'
    if grep -q '^WARNING:' "$work/report"; then echo '{"warning":true}'; else echo '{"warning":false}'; fi
    exit 0
fi
if [ "$op" != toggle ] && [ "$op" != save-apps ] && [ -f "$next/$policy" ]; then
    /system/bin/sh "${0%/*}/policy-groups.sh" "$next/$policy" "$YQ" "$work/selectors.json"
    if [ "$op" = preview ]; then
        /system/bin/sh "${0%/*}/policy-preview.sh" "$cfg" "$work" "$YQ" "$work/selectors.json"
        exit 0
    fi
    if { [ "$op" = save ] && "$YQ" -p=json -o=json -e '.enabled and ([.groups[] | select(.enabled)] | length > 0)' "$next/$policy" >/dev/null 2>&1; } ||
       "$YQ" -p=json -o=json -e '(.builtins | length) > 0' "$next/$policy" >/dev/null 2>&1; then
        if ! "$YQ" -p=json -o=json -e '.enabled' "$next/$policy" >/dev/null 2>&1; then echo '[]' > "$work/selectors.json"; fi
        CHECK_ONLY=1 /system/bin/sh "${0%/*}/policy-preview.sh" "$cfg" "$work" "$YQ" "$work/selectors.json"
    fi
fi
after=$(revision "$next")
reply "$next" "$after" > "$work/result"
if [ "$current" = "$after" ]; then cat "$work/result"; exit 0; fi
mkdir -p "$history"
chmod 700 "$BASE/policy-backups" "$history"
backup=$history/$(date '+%Y%m%d-%H%M%S')-$$-$current
[ ! -e "$backup" ] && [ ! -L "$backup" ] || die 'Backup collision'
printf '%s\n' "$current" > "$work/old/revision"
[ ! -e "$BASE.install-lock" ] && [ "$(revision "$cfg")" = "$current" ] || die 'Template changed before commit'
# Publishing the before-image starts the transaction. Moving it into history
# commits both replacements. SIGKILL leaves a journal for the next RPC.
finish() {
    rc=$?
    trap - EXIT HUP INT TERM
    if [ -d "$pending" ]; then recover; fi
    rm -rf "$work"
    exit "$rc"
}
trap finish EXIT
mv "$work/old" "$pending"
replace_pair "$next" "$skip"
[ "$(revision "$cfg")" = "$after" ] || die 'Pair verification failed'
mv "$pending" "$backup"
cat "$work/result"
