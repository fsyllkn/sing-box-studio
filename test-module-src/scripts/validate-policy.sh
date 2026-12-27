#!/system/bin/sh
# Validate v1 storage only. Provider, routing and core checks belong to the builder.
set -eu
[ "$#" -eq 2 ] || exit 2
file=$1 yq=$2
invalid() { echo 'Invalid policy data' >&2; exit 1; }
[ -f "$file" ] && [ ! -L "$file" ] || invalid
version=$("$yq" ea -p=json -o=json -e '
  select(([.] | length == 1) and (kind == "map") and (.version | type == "!!int") and
    ([(.. | select(kind == "map")) | (keys | length == (unique | length))] | all)) | .version
' "$file" 2>/dev/null) || invalid
case "$version" in
    1) ;;
    ''|*[!0-9]*) invalid ;;
    *) echo "Unsupported policy version: $version" >&2; exit 3 ;;
esac
"$yq" -p=json -o=json -e '
  (kind == "map") and ((keys | sort | join(",")) | (. == "apps,enabled,groups,network,rules,version" or . == "apps,enabled,groups,rules,version")) and
  ((length == 5 and (has("network") | not)) or (length == 6 and has("network"))) and
  ((has("network") | not) or (.network | (kind == "map" and
    (((keys | sort | join(",")) == "ip_strategy") or ((keys | sort | join(",")) == "lan_packages") or
      ((keys | sort | join(",")) == "ip_strategy,lan_packages")) and
    ((has("ip_strategy") | not) or ((.ip_strategy == "ipv4_only") or (.ip_strategy == "prefer_ipv4") or (.ip_strategy == "prefer_ipv6"))) and
    ((has("lan_packages") | not) or (.lan_packages | (kind == "seq" and length <= 10000 and
      (map((type == "!!str") and test("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$")) | all) and
      ((length == (unique | length))))))))) and
  (.version | type == "!!int") and .version == 1 and (.enabled | type == "!!bool") and
  (.groups | (kind == "seq" and length <= 128)) and
  (.rules | (kind == "seq" and length <= 1000)) and
  (.apps | (kind == "seq" and length <= 10000)) and
  ([.groups[].id, .rules[].id] | length == (unique | length)) and
  ((.groups + .rules) | map(kind == "map" and (.id | (type == "!!str" and test("^[a-zA-Z][a-zA-Z0-9_-]{0,63}$"))) and
      (.enabled | type == "!!bool") and (.name | (type == "!!str" and length <= 100 and test("\\S") and
        (test("[\x00-\x1f\x7f]") | not)))) | all) and
  ([.groups[].name] | length == (unique | length)) and
  (.groups | map(length == 7 and (keys | sort | join(",") == "enabled,filter,id,interrupt_exist_connections,name,sources,type") and
      .type == "selector" and (.interrupt_exist_connections | type == "!!bool") and
      (.sources | kind == "seq") and (.enabled == false or (.sources | length > 0)) and
      (.filter | (kind == "map" and length == 5 and
        (keys | sort | join(",") == "exclude,ignore_case,include,match,mode") and
        (.mode == "keyword" or .mode == "regex") and (.match == "any" or .match == "all") and
        (.ignore_case | type == "!!bool") and (.include | (kind == "seq" and length > 0)) and
        (.exclude | kind == "seq")))) | all) and
  ([.groups[].filter | select(.mode == "regex") | (.include + .exclude)[]] |
    map(. as $re | (("" | test($re)) | type == "!!bool")) | all) and
  (.rules | map(length == 7 and (keys | sort | join(",") == "enabled,id,name,priority,target,type,values") and
    (.priority == "normal" or .priority == "high") and
    (.type | (type == "!!str" and test("^(domain|domain_suffix|domain_keyword|domain_regex|ip_cidr|rule_set|package_name)$"))) and
    (.type != "package_name" or .priority == "high") and
    (.values | (kind == "seq" and length > 0))) | all) and
  ([.groups[].sources, .groups[].filter.include, .groups[].filter.exclude, .rules[].values] |
    map((length == (unique | length)) and (map(type == "!!str" and length <= 512 and test("\\S") and
      (test("[\x00-\x1f\x7f]") | not)) | all)) | all) and
  ([.apps[].package] | length == (unique | length)) and
  ([.rules[] | select(.type == "package_name") | .values[]] |
    map(test("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$")) | all) and
  ([.rules[] | select(.type == "domain_regex") | .values[]] | map(. as $re | (("" | test($re)) | type == "!!bool")) | all) and
  ([.rules[] | select(.type == "domain" or .type == "domain_suffix") | .values[]] |
    map(test("^[.]?[^.\\s/:*?#]+([.][^.\\s/:*?#]+)*$")) | all) and
  ([.rules[] | select(.type == "ip_cidr") | .values[]] | map(test("^[0-9A-Fa-f:.]+/[0-9]{1,3}$")) | all) and
  ([.apps[]] | map((kind == "map") and
    (.package | (type == "!!str" and test("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$"))) and
    (((.mode == "follow") or (.mode == "override")))) | all) and
  ([.apps[] | select(.mode == "follow") |
     ((keys | map(select(. != "package" and . != "mode" and . != "lan")) | length == 0) and
      ((has("lan") | not) or (.lan | type == "!!bool")))] | all) and
  ([.apps[] | select((.mode == "override") and (.lan == true))] |
    map((.target.kind != "reject") and ((.target.kind != "builtin") or (.target.tag != "direct"))) | all) and
  ([.apps[] | select(.mode == "override")] |
    map(has("target") and
      ((keys | map(select(. != "package" and . != "mode" and . != "target" and . != "lan")) | length == 0)) and
      ((has("lan") | not) or (.lan | type == "!!bool"))) | all) and
  ([.groups[].id] as $ids |
    [.rules[].target, (.apps[] | select(.mode == "override") | .target)] | map(kind == "map" and (
      (.kind == "reject" and length == 1) or
      (.kind == "builtin" and length == 2 and (.tag | (type == "!!str" and test("\\S") and (test("[\x00-\x1f\x7f]") | not)))) or
      (.kind == "custom" and length == 2 and (.id | (type == "!!str" and test("^[a-zA-Z][a-zA-Z0-9_-]{0,63}$"))) and
        (.id as $id | $ids | map(. == $id) | any))
    )) | all)
' "$file" >/dev/null 2>&1 || invalid
