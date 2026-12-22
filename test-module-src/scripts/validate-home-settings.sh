#!/system/bin/sh
# Validate control-plane v2 profiles; never changes an input or runs the core.
set -eu
[ "$#" -eq 2 ] || exit 2
file=$1 yq=$2
"$yq" eval-all -p=json -o=json -e '[.] | length == 1' "$file" >/dev/null
"$yq" -p=json -o=json -e '
  kind == "map" and .version == 2 and (.enabled | type == "!!bool") and
  ((keys | sort | to_json) == (["enabled", "routes", "version"] | to_json)) and
  ([(.. | select(kind == "map")) | ((keys | length) == (keys | unique | length))] | all) and
  (.routes | kind == "seq") and (.routes | length <= 32) and
  (.routes | map(
    kind == "map" and
    ((keys | sort | to_json) == (["direct_wifi_ssid", "enabled", "ip_cidr", "name", "outbound"] | to_json) or
      (keys | sort | to_json) == (["direct_wifi_ssid", "enabled", "ip_cidr", "name", "node_include", "outbound", "sources"] | to_json)) and
    (.enabled | type == "!!bool") and
    (.name | type == "!!str") and (.name | length > 0 and length <= 80) and
    (.outbound | type == "!!str") and (.outbound | length > 0 and length <= 160) and
    ([.name, .outbound] | map(test("[\x00-\x1f\x7f]") | not) | all) and
    (.ip_cidr | kind == "seq") and ((.enabled | not) or (.ip_cidr | length > 0)) and (.ip_cidr | length <= 64) and
    (.ip_cidr | length == (unique | length)) and
    (.ip_cidr | map(type == "!!str" and test("^((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])/(3[0-2]|[12]?[0-9])$")) | all) and
    (.direct_wifi_ssid | kind == "seq") and (.direct_wifi_ssid | length <= 32) and
    (.direct_wifi_ssid | length == (unique | length)) and
    (.direct_wifi_ssid | map(type == "!!str" and length > 0 and length <= 32 and (test("[\x00-\x1f\x7f]") | not)) | all) and
    ((has("sources") | not) or (
      (.sources | kind == "seq") and (.sources | length > 0) and
      (.sources | length == (unique | length)) and
      (.sources | map(type == "!!str" and length > 0 and (test("[\x00-\x1f\x7f]") | not)) | all) and
      (.node_include | type == "!!str") and (.node_include | length > 0) and
      (.outbound | test("^home-network(-[0-9]+)?$"))
    ))
  ) | all) and
  ([.routes[] | select(.enabled) | .ip_cidr[]] | length == (unique | length))
' "$file" >/dev/null
# yq counts Unicode codepoints; Android SSIDs are limited by UTF-8 bytes.
rows=$("$yq" -p=json -o=json -r '
  ([.routes[].direct_wifi_ssid[] | "S" + .] +
   [.routes[] | select(.enabled) | .ip_cidr[] | "N" + .])[]' "$file")
printf '%s\n' "$rows" | LC_ALL=C /system/bin/awk '
  /^S/ && length($0)>33 { print "SSID exceeds 32 UTF-8 bytes"; exit 1 }
  /^N/ {
    split(substr($0,2), a, /[.\/]/)
    ip=((a[1]*256+a[2])*256+a[3])*256+a[4]
    k=a[5] ":" int(ip/(2^(32-a[5])))
    if (seen[k]++) { print "Duplicate IPv4 network"; exit 1 }
  }' >&2
