#!/system/bin/sh
# Validate only during import, not on Action. Keep Clash YAML (including comments)
# byte-for-byte; normalize bare JSON nodes and YAML lists of links for the core.
set -eu
umask 077
src=$1 ext=$2 yq=$3 output=$4
links() {
    /system/bin/awk '
      {sub(/\r$/, "")}
      /^[[:space:]]*(#|$)/ {next}
      /^vmess:\/\/[A-Za-z0-9+_\/-]{24,}={0,2}(#.*)?$/ {count++; next}
      /^(vless|trojan|hysteria|hysteria2|hy2|tuic|socks|socks5|anytls):\/\/[^[:space:]]+@[^[:space:]\/?#]+:[0-9]+([\/?#].*)?$/ {count++; next}
      /^(ss|ssr|wireguard):\/\/[^[:space:]]{8,}/ {count++; next}
      {bad=1}
      END {exit(bad || !count)}' "$1"
}
case "$ext" in
    txt) links "$src"; cp "$src" "$output" ;;
    yaml|yml)
        if "$yq" ea -p=yaml -e '([.] | length == 1) and (.proxies | (kind == "seq" and length > 0)) and
          (.proxies | map(kind == "map" and ([.type,.name,.server] | map(type == "!!str" and length > 0) | all) and has("port")) | all)' "$src" >/dev/null 2>&1; then
            cp "$src" "$output"
        elif links "$src"; then cp "$src" "$output"
        else
            "$yq" ea -p=yaml -r -e 'select([.] | length == 1) | (select(kind == "seq") // .proxies) | select(kind == "seq" and (map(type == "!!str") | all)) | .[]' "$src" > "$output"
            links "$output"
        fi ;;
    json)
        "$yq" ea -p=json -o=json -e '
          select(([.] | length == 1) and ([(.. | select(kind == "map")) | (keys | length == (unique | length))] | all)) |
          (select(kind == "seq") // (select(has("outbounds")) | .outbounds) // [.]) |
          select(kind == "seq" and length > 0 and (map(kind == "map" and
             ([.type,.tag,.server] | map(type == "!!str" and length > 0) | all) and
             (.server_port | (type == "!!int" and . > 0 and . < 65536))) | all)) |
          {"outbounds":.}' "$src" > "$output" ;;
    *) exit 1 ;;
esac
[ -s "$output" ]
