#!/system/bin/sh
# Only edit the assembled candidate. DNS policy belongs to the template.
set -eu
umask 077
[ "$#" -eq 3 ] || exit 2
candidate=$1 home=$2 yq=$3
version=$("$yq" -p=json -o=json -r '.version // 1' "$home")
case "$version" in
    1)
        enabled=$("$yq" -p=json -o=json -r '.enabled | select(type == "!!bool")' "$home")
        case "$enabled" in false) exit 0 ;; true) ;; *) exit 1 ;; esac
        old=$home
        home=$(mktemp "$candidate.home.XXXXXXXX")
        trap 'rm -f "$home"' EXIT
        "$yq" -p=json -o=json '{"version":2,"enabled":true,"routes":[{
          "enabled":true,"name":"Home","outbound":"home-network","sources":.sources,
          "node_include":.node_include,"ip_cidr":.ip_cidr,"direct_wifi_ssid":.direct_wifi_ssid}]}' "$old" > "$home" ;;
    2) ;;
    *) echo 'Unknown home settings version' >&2; exit 1 ;;
esac
/system/bin/sh "${0%/*}/validate-home-settings.sh" "$home" "$yq"
count=$("$yq" -p=json -o=json -r '[select(.enabled) | .routes[] | select(.enabled)] | length' "$home")
[ "$count" != 0 ] || exit 0
HOME_CONFIG="$home" "$yq" -p=json -o=json -i '
  (load(strenv(HOME_CONFIG)).routes | map(select(.enabled))) as $active |
  ($active | map(select(has("sources")))) as $generated |
  [.outbounds[].tag] as $known | [.providers[]?.tag] as $sources |
  (($known + [$generated[].outbound]) | length == (unique | length)) as $distinct |
  ([$generated[].sources[]] | map(. as $v | $sources | map([., $v] | unique | length == 1) | any) | all) as $valid |
  ([$active[] | select(has("sources") | not) | .outbound] | map(. as $v | $known | map([., $v] | unique | length == 1) | any) | all) as $targets |
  (select(($valid or strenv(SH_SETUP) == "1") and $distinct and $targets) // error("Missing Test source/outbound or duplicate Home selector")) |
  (.route.rules // []) as $rules |
  ([$rules[] | select(.action == "sniff" or .action == "hijack-dns")] | length) as $n |
  ($rules | .[:$n]) as $prefix |
  (select($prefix | map(.action == "sniff" or .action == "hijack-dns") | all) // error("Ambiguous Home placement: put sniff and DNS at the front of route.rules")) |
  .outbounds += ($generated | map({"type":"selector", "tag":.outbound, "providers":.sources,
      "include":.node_include, "interrupt_exist_connections":true})) |
  .route.rules = ($prefix + ([$active[] |
    ([{"type":"logical", "mode":"and", "rules":[{"wifi_ssid":.direct_wifi_ssid}, {"ip_cidr":.ip_cidr}],
      "action":"route", "outbound":"direct"}] | map(select((.rules[0].wifi_ssid | length) > 0))) +
    [{"ip_cidr":.ip_cidr, "action":"route", "outbound":.outbound}]
  ] | flatten) + ($rules | .[$n:]))
' "$candidate"
