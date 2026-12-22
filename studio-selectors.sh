# Studio-only helpers, appended to subscription-sources.sh at package time.
# Resolve editable defaults *after* any legacy subscription source bindings.
studio_defaults() (
    "$2" -p=json -o=json '
      [.[] | select(.type == "selector" and (.tag == "🚀proxy" or .tag == "🤖AI") and
        (has("sources") or has("providers")) and (((.outbounds // []) | length == 0) or
        (.tag == "🤖AI" and (.outbounds | length == 1) and .outbounds[0] == "🚀proxy"))) |
        {"tag":.tag,"sources":(.sources // .providers),"interrupt_exist_connections":.interrupt_exist_connections,
         "mode":"keyword","include":[.include | select(. != null and . != "")],
         "exclude":[.exclude | select(. != null and . != "")],"ignore_case":true}] |
      (.[] | select(((.include + .exclude) | length) > 0)) |= (.mode = "regex" | .ignore_case = false) |
      (.[] | select(.mode == "keyword" and .tag == "🤖AI") | .exclude) = ["香港","HK","Hong Kong","HongKong","🇭🇰"]
    ' "$1" > "$3"
)

# Compile only into disposable snapshots, never into the original template.
studio_selectors() (
    groups=$1 policy=$2 yq=$3 work=$4
    studio_defaults "$groups" "$yq" "$work/selector-defaults.json" || exit 1
    echo '[]' > "$work/overrides.json"
    if [ -s "$policy" ]; then
        [ ! -L "$policy" ] || exit 1
        "$yq" -p=json -o=json '.builtins // []' "$policy" > "$work/overrides.json" || exit 1
    fi
    OVERRIDES="$work/overrides.json" "$yq" -p=json -o=json '
      load(strenv(OVERRIDES)) as $overrides |
      map(.tag as $tag | (([$overrides[] | select([.tag, $tag] | unique | length == 1)] | .[0]) // .)) |
      map(. as $f |
        ([.include,.exclude] | map(
          map((select($f.mode == "keyword") | sub("([\\x5c.^$|?*+()\\[\\]{}])", "\\${1}")) // .) |
          map("(?:" + . + ")") | join("|") |
          (select(length > 0) |
            ((select($f.ignore_case) | "(?i:" + . + ")") // .) |
            ((select($f.mode == "keyword") | "^[^/]+/.*(?:" + . + ")") // .)) // .
        )) as $patterns |
        .include = $patterns[0] | .exclude = $patterns[1] | del(.mode,.ignore_case))
    ' "$work/selector-defaults.json" > "$work/compiled.json" || exit 1
    COMPILED="$work/compiled.json" "$yq" -p=json -o=json '
      load(strenv(COMPILED)) as $compiled |
      map(.tag as $tag | ([$compiled[] | select([.tag, $tag] | unique | length == 1)] | .[0]) as $edit |
        (select($edit != null) | del(.providers,.include,.exclude) | . * $edit |
          del(.include | select(. == "")) | del(.exclude | select(. == "")) |
          del(.interrupt_exist_connections | select(. == null)) |
          # v0.11.14: drop the guard and any legacy static member (e.g. the old
          # AI -> proxy bypass) so the group is purely provider-filtered; with
          # no matching node the core falls back to Compatible direct.
          (select(.tag == "🤖AI" or has("include") or has("exclude") or .sources != "all") |
            del(.default) | del(.outbounds)) // .) // .)
    ' "$groups"
)
