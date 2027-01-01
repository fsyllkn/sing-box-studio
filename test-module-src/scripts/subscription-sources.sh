#!/system/bin/sh
# Shared by the builder and the WebUI. Only read the secondary inventory if
# the primary is actually empty. Malformed JSON is NOT an empty manifest.
# Fragment storage is independent of the node inventory. A restored loose
# profile wins as a whole; never silently mix half of it with the migrated one.
# Complete profiles are standalone JSON, not provider lists or empty defaults.
check_complete() (
    [ -f "$1" ] && [ ! -L "$1" ] && [ -s "$1" ] && [ "$(stat -c %s "$1")" -le 4194304 ] || exit 1
    "$YQ" ea -p=json -o=json -e '[.] | length == 1' "$1" >/dev/null 2>&1 || exit 1
    "$YQ" ea -p=json -o=json -e '[([.] | length == 1), (kind == "map"),
      ([(.. | select(kind == "map")) | ((keys | length) == (keys | unique | length))] | all),
      (has("inbounds")), (.inbounds | kind == "seq"), (.inbounds | length > 0),
      ([.outbounds[]?, .endpoints[]?] | length > 0)] | all' "$1" >/dev/null 2>&1 || exit 1
    cd "$BASE" || exit 1
    /system/bin/timeout -s KILL 8 "$SB" check -c "$1" >/dev/null 2>&1
)
profile_config() (
    root=$1
    [ ! -L "$root" ] && [ ! -L "$root/subscriptions" ] || exit 1
    for name in base dns route groups home-network include-packages policy; do
        if [ -e "$root/$name.json" ] || [ -L "$root/$name.json" ]; then
            [ ! -L "$root/$name.json" ] || exit 1
            printf '%s\n' "$root"; exit 0
        fi
    done
    next=$root/subscriptions/template
    [ ! -L "$next" ] || exit 1
    if [ -e "$next" ]; then [ -d "$next" ] || exit 1; root=$next; fi
    printf '%s\n' "$root"
)
# Materialize a writable copy only when there is no user template. Callers
# hold the exclusive data lock, or operate on an isolated install stage.
seed_builtin() (
    root=$1
    [ "$root" = "$BASE/config" ] && [ -d "$BASE/builtin" ] || exit 0
    [ ! -L "$BASE/builtin" ] && [ ! -L "$BASE" ] || exit 1
    [ ! -e "$root/config.json" ] && [ ! -L "$root/config.json" ] || exit 0
    current=$(profile_config "$root") || exit 1
    for n in base dns route groups home-network include-packages policy; do
        [ ! -e "$current/$n.json" ] && [ ! -L "$current/$n.json" ] || exit 0
        [ -f "$BASE/builtin/$n.json" ] && [ ! -L "$BASE/builtin/$n.json" ] || exit 1
    done
    dir=$root/subscriptions/template
    mkdir -p "$root/subscriptions" || exit 1
    if [ -d "$dir" ]; then rmdir "$dir" || exit 1; fi
    tmp=$(mktemp -d "$root/subscriptions/.seed.XXXXXXXX") || exit 1
    trap 'rm -rf "$tmp"' EXIT
    for n in base dns route groups home-network include-packages policy; do
        cp "$BASE/builtin/$n.json" "$tmp/" || exit 1
    done
    touch "$tmp/.builtin-v1" || exit 1
    mv -T "$tmp" "$dir" || exit 1
)
ensure_builtin() (
    [ "$1" = "$BASE/config" ] && [ -d "$BASE/builtin" ] || exit 0
    [ ! -e "$BASE.install-lock" ] || exit 1
    current=$(profile_config "$1") || exit 1
    [ ! -f "$current/base.json" ] || exit 0
    exec 6<"$BASE"
    /system/bin/flock -n 0 <&6 || exit 1
    [ ! -e "$BASE.install-lock" ] && seed_builtin "$1"
)
source_config() {
    printf '%s\n' "${1%/subscriptions/template}"
}
# A public HTTPS prefix only. Never put credentials or query strings in a mirror.
rule_mirror() (
    [ ! -L "$1" ] || exit 1
    [ -e "$1" ] || exit 0
    [ -f "$1" ] && [ "$(wc -c < "$1")" -le 1024 ] || exit 1
    prefix=$("$2" ea -p=json -o=json -r -e '
      select(([.] | length == 1) and type == "!!str") |
      select(length <= 256 and test("^https://[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+(:[1-9][0-9]{0,4})?/$"))' "$1" 2>/dev/null) || exit 1
    host=${prefix#https://}; host=${host%/}
    case "$host" in *:*) [ "${host##*:}" -le 65535 ] || exit 1 ;; esac
    printf '%s\n' "$prefix"
)
manifest_empty() {
    [ ! -L "$1" ] || return 1
    [ -e "$1" ] || return 0
    [ -f "$1" ] && [ -r "$1" ] || return 1
    /system/bin/awk '{gsub(/[ \t\r]/, ""); s=s $0; if(length(s)>2) exit 1}
        END {if(s!="" && s!="[]" && s!="{}") exit 1}' "$1"
}
blank_fragment() {
    [ ! -L "$1" ] && { [ ! -e "$1" ] || { [ -f "$1" ] && [ -r "$1" ] && ! grep -q '[^[:space:]]' "$1"; }; }
}
valid_index() {
    "$2" ea -p=json -o=json -e '
      ([.] | length == 1) and kind == "seq" and length <= 128 and
      ([(.. | select(kind == "map")) | (keys | length == (unique | length))] | all) and
      ([.[].tag] | length == (unique | length)) and ([.[].file] | length == (unique | length)) and
      (map(kind == "map" and (keys | length == (unique | length)) and
        (.tag | (type == "!!str" and length <= 64 and test("\\S") and . == trim and . != "." and . != ".." and
          (test("[|/\x00-\x1f\x7f]") | not))) and (.file | type == "!!str") and
        ((has("options") | not) or (.options | (kind == "map" and
          (keys | map(test("^(health_check|http_client|enabled)$")) | all) and
          ((has("enabled") | not) or (.enabled | type == "!!bool")) and
          ((has("health_check") | not) or (.health_check | kind == "map")) and
          ((has("http_client") | not) or (.http_client | kind == "map"))))) and
        (((keys | map(select(. != "options")) | length == 2) and (.file | test("^[a-f0-9]{32}\\.(txt|json|ya?ml)$"))) or
          ((keys | map(select(. != "options")) | length == 4) and (.file | test("^[a-f0-9]{32}\\.cache$")) and
          (.url | (type == "!!str" and length <= 8192 and test("^https?://[^/?#\\s]+[^\\s]*$") and (test("[\x00-\x1f\x7f]") | not))) and
          (.update_interval | (type == "!!str" and test("^(1|3|6|12|24|48|72|168)h$")))))) | all)
    ' "$1" >/dev/null 2>&1
}
# Output paths are derived solely from the selected template and opaque IDs.
web_sources() {
    webdir=$1/subscriptions
    index=$webdir/index.json
    [ ! -L "$webdir" ] && [ ! -L "$index" ] && { [ ! -e "$webdir" ] || [ -d "$webdir" ]; } || return 1
    if [ ! -e "$index" ]; then echo '[]' > "$2"; return; fi
    [ -f "$index" ] && valid_index "$index" "$3" || return 1
    WEB="$webdir" "$3" -p=json -o=json '
      map(((.options // {}) * (del(.options))) |
        .path = (strenv(WEB) + "/" + .file) | del(.file) | .type = "local" |
        (select(has("url")) | .type = "remote" |
          .http_client = (.http_client // {"headers":{"User-Agent":"sing-box"}})) // .)
    ' "$index" > "$2"
}
# Rebind only stale built-in template references in the generated copy.
# Explicit, valid source lists stay intact. Never assign arbitrary new nodes to Home.
web_groups() (
    bindings=${4:-${2%/*}}/web-groups.json
    [ ! -L "$bindings" ] || return 1
    case "$bindings" in */subscriptions/template/web-groups.json) follow=1 ;; *) follow=0 ;; esac
    if [ -e "$bindings" ]; then
        [ -f "$bindings" ] && "$3" ea -p=json -o=json -e '
          ([.] | length == 1) and kind == "map" and (keys | length == (unique | length)) and
          ([.[] | select(kind == "map") | (has("sources") and has("include") and has("exclude"))] | all) and
          ([.[] | select(kind == "map") | .sources | (kind == "seq" and length > 0)] | all) and
          ([.[] | select(kind == "map") | .include | (type == "!!str" and length > 0 and length <= 512)] | all) and
          ([.[] | select(kind == "map") | .exclude | (type == "!!str" and length <= 512)] | all) and
          ([.[] | select(kind == "map") | [.include,.exclude] | map(. as $re | (("" | test($re)) | type == "!!bool")) | all] | all) and
          ([.[] | select(kind != "map") | (. == "all" or (kind == "seq" and length > 0))] | all)' "$bindings" >/dev/null 2>&1 || exit 1
    else bindings=; fi
    FOLLOW=$follow BINDINGS=$bindings INVENTORY="$1" "$3" -p=json -o=json '
      ((select(strenv(BINDINGS) != "") | load(strenv(BINDINGS))) // {}) as $bindings |
      [load(strenv(INVENTORY))[].tag] as $known |
      (select(map((has("sources") and has("providers")) | not) | all) // error("Ambiguous sources")) |
      map((select(has("sources") or has("providers")) |
        .sources = (.sources // .providers) | del(.providers) |
        .tag as $tag |
        (select($tag == "🇨🇦cahome") | .include = (.include // "(?i)^[^/]+/.*(ca[-_ ]?home|回家)")) //
        (select($tag == "🏠home-lan") | .include = (.include // "(?i)^[^/]+/.*(home[-_ ]?lan|内网|家庭)")) // . |
        (select(($bindings[$tag] | kind) == "map") | $bindings[$tag] as $b |
          .sources = $b.sources | .include = $b.include | .exclude = $b.exclude |
          del(.exclude | select(. == ""))) //
        (select($bindings | has($tag)) | .sources = $bindings[$tag]) //
        (select(strenv(FOLLOW) == "1" and (.tag == "🚀proxy" or .tag == "🤖AI")) | .sources = "all") // . |
        (select(.sources == "all") //
         (select(.sources | kind == "seq") |
          (.sources | length) as $before |
          .sources |= map(. as $s | select([$known[] | select([., $s] | unique | length == 1)] | length == 1)) |
          (select(($bindings | has($tag)) or $before == 0 or (.sources | length > 0)) //
           (select(.tag == "🚀proxy" or .tag == "proxy") | .sources = $known | del(.include) | del(.exclude) | del(.default) | .outbounds = []) //
           (select(.tag == "🤖AI") | .sources = $known) // .)) // error("Invalid sources"))) // .)
    ' "$2"
)
