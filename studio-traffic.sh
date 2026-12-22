#!/system/bin/sh
# Studio overview probe: one snapshot of the local Clash API's aggregate
# connection counters. The secret stays in a private header file; connection
# details pass through a pipe and never reach disk or the WebUI output.
set -eu
umask 077
base=${SH_SINGBOX_BASE:-/data/adb/sh_singbox_studio}
cd "$base/runtime"
yq=$base/bin/yq
{
/system/bin/flock -n 9 || exit 1
tmp=$(mktemp -d .ai-traffic.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
controller=$("$yq" -p=json -o=json -r -e '.experimental.clash_api.external_controller | select(test("^127[.]0[.]0[.]1:[0-9]{1,5}$"))' config.json)
"$yq" -p=json -o=json -r -e '(.experimental.clash_api.secret // "") | select(test("[\x00-\x1f\x7f]") | not) | "Authorization: Bearer " + .' config.json > "$tmp/auth"
# Fail closed: a curl error leaves invalid JSON for yq, and yq -e rejects it.
/system/bin/curl -q -fs --noproxy '*' --max-time 3 -H "@$tmp/auth" "http://$controller/connections" \
  | "$yq" -p=json -o=json -e '{"uploadTotal": .uploadTotal, "downloadTotal": .downloadTotal}' > "$tmp/totals" || exit 1
[ -s "$tmp/totals" ] || exit 1
up=$("$yq" -p=json -o=json -e '.uploadTotal' "$tmp/totals")
down=$("$yq" -p=json -o=json -e '.downloadTotal' "$tmp/totals")
for n in "$up" "$down"; do case $n in ''|*[!0-9]*) exit 1 ;; esac; done
printf '{"uploadTotal":%s,"downloadTotal":%s}\n' "$up" "$down"
} 9>.ai-traffic.lock
