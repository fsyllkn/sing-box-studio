#!/system/bin/sh
# Compile validated selector definitions. No node files, URLs or credentials needed.
set -eu
umask 077
[ "$#" -eq 3 ] || exit 2
policy=$1 yq=$2 output=$3
"$yq" -p=json -o=json '
  [.groups[] | select(.enabled) |
    .filter as $f |
    (select(($f.match == "any") or ($f.include | length == 1)) // error("Multiple ALL conditions require unsupported lookahead")) |
    (select(.sources | map(test("/") | not) | all) // error("Ambiguous provider name")) |
    (select(.name | test("[|]") | not) // error("Invalid selector name")) |
    (select(.name != "Compatible" and .name != "Policy Studio · 阻断") // error("Reserved selector name")) |
    ([(.filter.include), (.filter.exclude)] | map(
      map((select($f.mode == "keyword") | sub("([\\x5c.^$|?*+()\\[\\]{}])", "\\${1}")) // .) |
      map("(?:" + . + ")") | join("|") |
      (select(length > 0) |
        ((select($f.ignore_case) | "(?i:" + . + ")") // .) |
        ((select($f.mode == "keyword") | "^[^/]+/.*(?:" + . + ")") // .)) // .
    )) as $patterns |
    # v0.11.14: no guard injection. Providers filter normally; with no
    # matching node the core falls back to its built-in Compatible direct.
    {"type":"selector", "tag":.name, "providers":.sources,
     "interrupt_exist_connections":.interrupt_exist_connections, "include":$patterns[0], "exclude":$patterns[1]} |
    del(.exclude | select(. == ""))]
' "$policy" > "$output"
# Compile expressions even if the local cache contains no nodes. The core is
# authoritative at build time. Never silently turn a bad expression into .*.
"$yq" -p=json -o=json -e '
  [.[].include, (.[].exclude | select(. != null))] |
  map(. as $re | (("" | test($re)) | type == "!!bool")) | all
' "$output" >/dev/null 2>&1 || { echo 'Invalid selector expression' >&2; exit 1; }
