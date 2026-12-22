#!/system/bin/sh
# Operates on installer-owned staging only. Recognize exact old Test shapes,
# never delete broad private-IP/user rules. Full old tree is installer-backed up.
set -eu
[ "$#" -eq 2 ] || [ "$#" -eq 3 ] || exit 2
base=$1 yq=$2
validator=${3:-"$base/scripts/validate-home-settings.sh"}
config="$base/config"
[ -f "$config/.home-profiles-v2" ] && exit 0
# Old test templates kept an empty Wi-Fi condition and filled it by position.
# Resolve only the exact legacy home condition in this private staging tree.
if [ -f "$config/home-wifi.json" ]; then
    WIFI_FILE="$config/home-wifi.json" "$yq" -p=json -o=json '
      .rules |= map((select(
        .type == "logical" and .mode == "and" and .action == "route" and .outbound == "direct" and
        ((keys | sort | to_json) == (["action", "mode", "outbound", "rules", "type"] | to_json)) and
        (.rules | length == 2) and (.rules[0] | kind == "map") and (.rules[0] | length == 0) and
        (.rules[1] | to_json) == ({"ip_cidr":["192.168.68.0/24"]} | to_json)
      ) | .rules[0].wifi_ssid = load(strenv(WIFI_FILE))) // .)
    ' "$config/route.json" > "$config/route.json.wifi-stage"
    mv "$config/route.json.wifi-stage" "$config/route.json"
fi
[ -f "$config/home-network.json" ] || printf '{"enabled":false,"sources":[],"node_include":"","ip_cidr":[],"direct_wifi_ssid":[]}' > "$config/home-network.json"
version=$("$yq" -p=json -o=json -r '.version // 1' "$config/home-network.json")
if [ "$version" = 2 ]; then
    /system/bin/sh "$validator" "$config/home-network.json" "$yq"
    printf '2\n' > "$config/.home-profiles-v2"
    exit 0
fi
[ "$version" = 1 ] || { echo 'Unknown home schema; refusing migration' >&2; exit 1; }
"$yq" -p=json -o=json -e 'kind == "map" and (.enabled | type == "!!bool")' "$config/home-network.json" >/dev/null
CONFIG="$config" "$yq" -n -p=json -o=json '
  load(strenv(CONFIG) + "/route.json") as $route |
  load(strenv(CONFIG) + "/home-network.json") as $old |
  [$route.rules[] | select(
    .action == "route" and (.outbound == "🏠home-lan" or .outbound == "🇨🇦cahome") and
    ((keys | sort | to_json) == (["action", "ip_cidr", "outbound"] | to_json)) and (.ip_cidr | kind == "seq")
  )] as $static |
  {"version":2, "enabled":(($static | length > 0) or $old.enabled), "routes":
    ([$static[] | . as $r | {"name":$r.outbound, "enabled":true, "outbound":$r.outbound, "ip_cidr":$r.ip_cidr,
      "direct_wifi_ssid":([$route.rules[] | select(
        .type == "logical" and .mode == "and" and .action == "route" and .outbound == "direct" and
        ((keys | sort | to_json) == (["action", "mode", "outbound", "rules", "type"] | to_json)) and
        (.rules | length == 2) and (.rules[0] | keys | to_json) == (["wifi_ssid"] | to_json) and
        (.rules[1] | keys | to_json) == (["ip_cidr"] | to_json) and (.rules[1].ip_cidr | to_json) == ($r.ip_cidr | to_json)
      ) | .rules[0].wifi_ssid[]] | unique)
    }]) +
    ([{"name":"原 home 开关", "enabled":true, "outbound":"home-network", "sources":$old.sources,
      "node_include":$old.node_include, "ip_cidr":$old.ip_cidr, "direct_wifi_ssid":$old.direct_wifi_ssid}] |
      map(select($old.enabled == true)))
  }
' > "$config/home-network.json.v2"
/system/bin/sh "$validator" "$config/home-network.json.v2" "$yq" || {
    echo 'Home migration requires inspection (overlapping or invalid old settings); original data retained' >&2; exit 1;
}
HOME_CONFIG="$config/home-network.json.v2" "$yq" -p=json -o=json '
  load(strenv(HOME_CONFIG)).routes as $profiles |
  .rules |= map(select((
    (. as $r | [$profiles[] | select(
      $r.action == "route" and $r.outbound == .outbound and ($r.ip_cidr | to_json) == (.ip_cidr | to_json) and
      (($r | keys | sort | to_json) == (["action", "ip_cidr", "outbound"] | to_json))
    )] | length > 0) or
    (. as $r | [$profiles[] | select(
      $r.type == "logical" and $r.mode == "and" and $r.action == "route" and $r.outbound == "direct" and
      (($r | keys | sort | to_json) == (["action", "mode", "outbound", "rules", "type"] | to_json)) and
      ($r.rules | length == 2) and ($r.rules[0] | keys | to_json) == (["wifi_ssid"] | to_json) and
      ($r.rules[1] | keys | to_json) == (["ip_cidr"] | to_json) and ($r.rules[1].ip_cidr | to_json) == (.ip_cidr | to_json) and
      ($r.rules[0].wifi_ssid | sort | to_json) == (.direct_wifi_ssid | sort | to_json)
    )] | length > 0)
  ) | not))
' "$config/route.json" > "$config/route.json.v2"
mv "$config/route.json.v2" "$config/route.json"
mv "$config/home-network.json.v2" "$config/home-network.json"
printf '2\n' > "$config/.home-profiles-v2"
echo 'Migrated exact legacy home routes to switch-controlled runtime profiles; active behavior retained.'
