#!/system/bin/sh
# Called after startup, only for our guarded selectors on the local controller.
set -eu
umask 077
base=$1
cfg=$base/runtime/config.json
yq=$base/bin/yq
[ ! -f "$base/runtime/.complete-mode" ] || exit 0
grep -q 'Policy Studio · 阻断' "$cfg" || exit 0
controller=$("$yq" -p=json -r '.experimental.clash_api.external_controller' "$cfg")
case "$controller" in 127.0.0.1:*) ;; *) exit 0 ;; esac
case "${controller##*:}" in ''|*[!0-9]*) exit 1 ;; esac
tmp=$(mktemp -d "$base/runtime/.select.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
"$yq" -p=json -r -e '(.experimental.clash_api.secret // "") | select(test("[\x00-\x1f\x7f]") | not) | "Authorization: Bearer " + .' "$cfg" > "$tmp/auth"
api() { /system/bin/curl -q -fs --noproxy '*' --max-time 2 -H "@$tmp/auth" "$@"; }
state=
attempt=0
while [ "$attempt" -lt 5 ]; do
    if api "http://$controller/proxies" > "$tmp/state.json"; then state=1; break; fi
    attempt=$((attempt+1)); /system/bin/sleep 0.3
done
[ -n "$state" ] || exit 1
CFG=$cfg "$yq" -p=json -r '
  .proxies as $p | "Policy Studio · 阻断" as $guard |
  load(strenv(CFG)).outbounds[] | select(.type == "selector" and .outbounds[0] == $guard) |
  .tag as $tag | $p[$tag] |
  select(.now == $guard and (.all | map([., $guard] | unique | length == 1) | any)) |
  (.all | map(select(. != "Compatible" and . != $guard))) as $matches | select($matches | length > 0) |
  [($tag | @uri | sub("[+]","%20")), ({"name":$matches[0]} | @json | @base64)] | join(" ")
' "$tmp/state.json" > "$tmp/picks"
while read -r tag choice; do
    case "$tag" in ''|.|..) continue ;; esac
    printf '%s' "$choice" | /system/bin/toybox base64 -d > "$tmp/body"
    api -X PUT -H 'Content-Type: application/json' --data-binary "@$tmp/body" "http://$controller/proxies/$tag" >/dev/null
done < "$tmp/picks"
