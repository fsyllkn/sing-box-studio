#!/system/bin/sh
# Resolve policy targets before inserting routes into a private build candidate.
set -eu
umask 077
[ "$#" = 3 ] || exit 2
candidate=$1 dir=$2 yq=$3
CONFIG="$dir" "$yq" -p=json -o=json '
  [load(strenv(CONFIG) + "/groups.json")[].tag] as $builtins |
  [load(strenv(CONFIG) + "/route.json").rule_set[]?.tag] as $sets |
  [.apps[].package] as $remove |
  [.groups[] | select(.enabled)] as $custom |
  [.rules[] | select(.enabled)] as $rules |
  ([.apps[] | select(.mode == "override") | {"type":"package_name", "values":[.package], "target":.target, "priority":"app"}]) as $apps |
  ($rules + $apps) |
  ([.[] | select(.type == "rule_set") | .values[]] | map(. as $v | $sets | flatten | map([.,$v] | unique | length == 1) | any) | all) as $validSets |
  ([.[] | select(.target.kind == "builtin") | .target.tag] | map(. as $v | $builtins | map([.,$v] | unique | length == 1) | any) | all) as $validTargets |
  (select($validSets and $validTargets) // error("Unknown policy rule set or built-in outbound")) |
  (.[] | select(.target.kind == "custom") | .target) |= (.id as $id | .tag = ([$custom[] | select(.id == $id) | .name] | .[0])) |
  map({"priority":.priority, "reject":(.target.kind == "reject"), "rule":({(.type):.values} + {"action":"route", "outbound":.target.tag})}) |
  (.[] | select(.reject) | .rule.action) = "reject" |
  del(.[] | select(.reject) | .rule.outbound) |
  (select([.[] | select(.reject == false) | .rule.outbound] | map(type == "!!str") | all) // error("Inactive policy group")) |
  {"entries":.,"remove":$remove}
' "$dir/policy.json" > "$dir/compiled.json"

# The 0.7.1 pass already orders pure app rules within each business segment.
# Insert once after all leading guards. Refuse ambiguous interleaving instead
# of hoisting a policy over a later package-specific exception.
CONFIG="$dir" "$yq" -p=json -o=json -i '
  load(strenv(CONFIG) + "/compiled.json") as $result |
  $result.entries as $compiled | $result.remove as $remove |
  [$compiled[] | select(.priority == "high") | .rule] as $high |
  [$compiled[] | select(.priority == "app") | .rule] as $apps |
  [$compiled[] | select(.priority == "normal") | .rule] as $normal |
  (.route.rules // []) as $old |
  ($old | map(. as $r | {"r":$r,"pure":((.action // "route") == "route" and has("package_name") and has("outbound") and
    (keys | map(select(. != "action" and . != "package_name" and . != "outbound")) | length == 0))})) as $rows |
  ([$rows | to_entries[] | select(.value.pure or (.value.r | ((.action // "route") == "route" and
    ((has("ip_is_private") or has("clash_mode") or has("wifi_ssid") or has("package_name") or has("package_name_regex")) | not)))) | .key] | .[0] // ($old | length)) as $start |
  ($rows | .[$start:]) as $tail |
  (select([$tail[] | select(.pure == false) | .r | .. | select(kind == "map") | select(has("package_name") or has("package_name_regex"))] | length == 0) // error("Ambiguous conditional app rule after business routes")) |
  ([$tail | to_entries[] | select(.value.pure == false) | .key] | .[0] // ($tail | length)) as $appEnd |
  (select([$tail | .[$appEnd:] | .[] | select(.pure)] | length == 0) // error("App routes split across guarded segments")) |
  ([$tail | .[:$appEnd] | .[].r] | map(.package_name |= ([.] | flatten | map(select(. as $pkg | $remove | map(. == $pkg) | any | not)))) |
    map(select(.package_name | length > 0))) as $kept |
  .route.rules = (($old | .[:$start]) + $high + $apps + $kept + $normal + [$tail | .[$appEnd:] | .[].r])
' "$candidate"
