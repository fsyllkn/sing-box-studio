#!/system/bin/sh
# Called under the policy RPC lock. Only the preview path opens local caches.
set -eu
umask 077
case $# in 3|4) ;; *) exit 2 ;; esac
cfg=$1 work=$2 yq=$3
fail() { echo "$*" >&2; exit 1; }
. "${0%/*}/subscription-sources.sh"
source_cfg=$(source_config "$cfg")
root=${source_cfg%/config}
manifest=$source_cfg/providers.json
groups=$cfg/groups.json
directory=$root/providers
web=0
if manifest_empty "$manifest"; then
    manifest=$work/web.json
    web_sources "$source_cfg" "$manifest" "$yq" || fail 'Invalid subscription inventory'
    directory=$webdir; web=1
    if blank_fragment "$groups" && [ -f "$root/defaults/config/groups.json" ]; then groups=$root/defaults/config/groups.json; fi
fi
for name in providers groups; do
    path=$manifest; [ "$name" != groups ] || path=$groups
    [ -f "$path" ] && [ ! -L "$path" ] || fail 'Missing template catalog'
    "$yq" ea -p=json -o=json -e '([.] | length == 1) and kind == "seq" and
      (map(kind == "map" and (keys | length == (unique | length)) and
        (.tag | (type == "!!str" and length > 0 and (test("[\x00-\x1f\x7f]") | not)))) | all)' "$path" >/dev/null 2>&1 || fail 'Invalid catalog'
done
if [ "$web" = 1 ]; then
    web_groups "$manifest" "$groups" "$yq" > "$work/web-groups.json"
    groups=$work/web-groups.json
fi
sets=$work/sets.json
printf '[]\n' > "$sets"
if [ -f "$cfg/route.json" ] && [ ! -L "$cfg/route.json" ]; then
    "$yq" -p=json -o=json '[.rule_set[]?.tag] | flatten | map(select(type == "!!str"))' "$cfg/route.json" > "$sets" 2>/dev/null || fail 'Invalid rule sets'
fi
GROUP_FILE="$groups" SET_FILE="$sets" "$yq" -p=json -o=json '
  {"providers":map({"tag":.tag, "enabled":(.enabled != false)}),
   "ruleSets":load(strenv(SET_FILE)),
   "groups":(load(strenv(GROUP_FILE)) | map({"tag":.tag,"type":.type,"sources":(.sources // .providers // []),
     "members":(.outbounds // []),"default":(.default // ""),
     "include":(.include // ""),"exclude":(.exclude // "")}))}
' "$manifest" > "$work/catalog.json" 2>/dev/null || fail 'Cannot load catalog'
if [ $# = 3 ]; then
    if command -v studio_defaults >/dev/null; then
        studio_defaults "$groups" "$yq" "$work/defaults.json"
        DEFAULTS="$work/defaults.json" "$yq" -p=json -o=json '.builtins = load(strenv(DEFAULTS))' "$work/catalog.json"
    else cat "$work/catalog.json"; fi
    exit 0
fi
selectors=$4
SELECTORS="$selectors" "$yq" -p=json -o=json -e '
  load(strenv(SELECTORS)) as $groups | [.providers[].tag] as $known |
  [.providers[] | select(.enabled) | .tag] as $active |
  (([.groups[].tag, $groups[].tag, "Policy Studio · 阻断"] | length == (unique | length)) and
  ([$groups[].providers[]] | unique | map(. as $s |
    (([$known[] | select([.,$s] | unique | length == 1)] | length == 1) and
    ([$active[] | select([.,$s] | unique | length == 1)] | length == 1))) | all))
' "$work/catalog.json" >/dev/null 2>&1 || fail 'Conflicting group or unknown, disabled or ambiguous provider'
if command -v studio_selectors >/dev/null; then
    studio_selectors "$groups" "$work/new/policy.json" "$yq" "$work" > "$work/edited.json"
    CATALOG="$work/catalog.json" OVERRIDES="$work/overrides.json" EDITS="$work/compiled.json" "$yq" -p=json -o=json -i '
      load(strenv(CATALOG)).providers as $providers | load(strenv(EDITS)) as $edits |
      (select(load(strenv(OVERRIDES)) | map(.tag as $t | ([$edits[] | select([.tag, $t] | unique | length == 1)] | length == 1)) | all) // error("Unknown selector")) |
      . + ($edits | map(.sources as $src |
        (select($src == "all" or ([$src[]? | . as $s | ([$providers[] | select([.tag, $s] | unique | length == 1)] | length == 1)] | all)) // error("Unknown source")) |
        [$providers[] | select(.enabled) | .tag as $s | select($src == "all" or ([$src[]? | select([., $s] | unique | length == 1)] | length > 0)) | .tag] as $active |
        {"tag":.tag,"providers":$active,"include":.include,"exclude":.exclude} |
        del(.exclude | select(. == ""))))
    ' "$selectors"
fi
[ "${CHECK_ONLY:-0}" != 1 ] || exit 0
[ ! -L "$directory" ] || fail 'Unsafe provider directory'
WEB=$web SELECTORS="$selectors" "$yq" -p=json -o=json -r '
  [load(strenv(SELECTORS))[].providers[]] as $selected |
  to_entries[] | .value.tag as $tag | select($selected | map([.,$tag] | unique | length == 1) | any) |
  (select(strenv(WEB) == "1" or (.value.path | test("^/data/adb/sh_singbox(_test(/defaults)?)?/providers/[A-Za-z0-9_.-]+\\.(json|txt|ya?ml)$"))) // error("Bad path")) |
  (select(.value.type == "remote" or .value.type == "local") // error("Bad type")) |
  [.key,.value.type,(.value.path | split("/") | .[-1])] | join(" ")
' "$manifest" > "$work/paths" 2>/dev/null || fail 'Invalid provider metadata'
names() {
    format=$path
    case "$path" in *.cache|*.yaml|*.yml)
        if grep -qE '^[[:space:]]*\{' "$path"; then format=a.json
        elif grep -qE '^[a-zA-Z0-9+.-]+://' "$path"; then format=a.txt; fi ;;
    esac
    case "$format" in
        *.txt)
            "$yq" -p=props -n -o=json '
              load_str(strenv(NODE_FILE)) | split("\n") | map(trim | select(length > 0 and (test("^#") | not)) |
                (select(test("^[a-zA-Z0-9+.-]+://[^#]+#[^#]+$")) | split("#") | .[-1] | sub("[+]","%2B") | @urid) //
                (select(test("^vmess://")) | sub("^vmess://","") | @base64d | from_json | .ps) // error("Unsupported URI"))' ;;
        *.json)
            # Remote caches may start with a subscription metadata comment.
            sed '/^[[:space:]]*#/d' "$path" > "$work/nodes.json" || return 1
            "$yq" ea -p=json -o=json -e '(select(([.] | length == 1) and (.outbounds | kind == "seq")) // error("Invalid cache")) | [.outbounds[].tag]' "$work/nodes.json" ;;
        *) "$yq" ea -p=yaml -o=json -e '(select(([.] | length == 1) and (.proxies | kind == "seq")) // error("Invalid cache")) | [.proxies[].name]' "$path" ;;
    esac
}
printf '[]\n' > "$work/sources.json"
while read -r idx kind filename; do
    [ -n "$idx" ] || continue
    path=$directory/$filename
    [ ! -L "$path" ] && { [ ! -e "$path" ] || [ -f "$path" ]; } || fail 'Unsafe node cache'
    state=unreadable
    if [ ! -s "$path" ]; then
        if [ "$kind" = remote ]; then state=pending; else state=missing; fi
    elif [ "$(wc -c < "$path")" -le 8388608 ] && NODE_FILE="$path" names > "$work/names.json" 2>/dev/null &&
         "$yq" -p=json -e 'kind == "seq" and (map(type == "!!str" and length > 0 and length <= 512 and
            (test("[\x00-\x1f\x7f]|://") | not)) | all)' "$work/names.json" >/dev/null 2>&1; then state=ready; fi
    if [ "$state" != ready ]; then printf '[]\n' > "$work/names.json"; fi
    CATALOG="$work/catalog.json" INDEX="$idx" STATE="$state" NAMES="$work/names.json" "$yq" -p=json -o=json -i '
      . += [{"source":load(strenv(CATALOG)).providers[env(INDEX)].tag, "state":strenv(STATE), "names":load(strenv(NAMES))}]' "$work/sources.json"
done < "$work/paths"
SOURCES="$work/sources.json" "$yq" -p=json -o=json -I=0 '
  load(strenv(SOURCES)) as $sources | map(. as $group |
    {"tag":.tag, "sources":[$sources[] | .source as $s |
      select($group.providers | map([.,$s] | unique | length == 1) | any) |
      (.names | map(select(($s + "/" + .) | test($group.include // "")) |
        select(($s + "/" + .) | test($group.exclude // "a^") | not))) as $matches |
      {"source":$s,"state":.state,"count":($matches | length),"names":($matches | .[:100])}]})
' "$selectors" 2>/dev/null || fail 'Preview failed'
