#!/system/bin/sh
# Studio runtime proxy API bridge, used only when the running config sets a
# Clash API secret: the WebUI cannot attach the Authorization header itself,
# so this root script copies it from config.json into a private temp file.
# Strict contract: an allowlisted action, exactly one base64(UTF-8 JSON)
# argument with an exact key set, fixed API paths and the fixed https delay
# URL - no arbitrary URL is ever accepted, the secret never leaves the
# runtime dir, and every output is validated before it is returned.
set -eu
umask 077
base=${SH_SINGBOX_BASE:-/data/adb/sh_singbox_studio}
cd "$base/runtime"
yq=$base/bin/yq
case "${1:-}" in read|select|delay|batch) op=$1 ;; *) exit 2 ;; esac
[ ! -f .complete-mode ] || exit 1
{
/system/bin/flock -n 9 || exit 1
tmp=$(mktemp -d .ai-proxies.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
# Percent-encode every byte of a tag: the controller decodes %XX itself, so
# emoji, spaces, quotes and slashes all travel as one safe path segment.
enc() { printf '%s' "$1" | od -An -v -tx1 | tr -d ' \n' | sed 's/../%&/g'; }
str='select(tag == "!!str" and (. != "." and . != "..") and length > 0 and length <= 2048 and (test("[\x00-\x1f\x7f]") | not))'
if [ "$op" = read ]; then
    [ "$#" -eq 1 ] || exit 2
else
    [ "$#" -eq 2 ] || exit 2
    case "$2" in ''|*[!A-Za-z0-9+/=]*) exit 2 ;; esac
    [ "${#2}" -le 5500 ] || exit 2
    printf '%s' "$2" | base64 -d > "$tmp/arg" 2>/dev/null || exit 2
    [ -s "$tmp/arg" ] || exit 2
fi
case "$op" in
select)
    "$yq" -p=json -o=json -e 'select((keys | sort | join(",")) == "group,name")' "$tmp/arg" >/dev/null || exit 2
    group=$("$yq" -p=json -o=json -r -e ".group | $str" "$tmp/arg") || exit 2
    name=$("$yq" -p=json -o=json -r -e ".name | $str" "$tmp/arg") || exit 2
    ;;
delay)
    "$yq" -p=json -o=json -e 'select((keys | sort | join(",")) == "name")' "$tmp/arg" >/dev/null || exit 2
    name=$("$yq" -p=json -o=json -r -e ".name | $str" "$tmp/arg") || exit 2
    ;;
batch)
    "$yq" -p=json -o=json -e 'select((keys | sort | join(",")) == "group")' "$tmp/arg" >/dev/null || exit 2
    group=$("$yq" -p=json -o=json -r -e ".group | $str" "$tmp/arg") || exit 2
    ;;
esac
controller=$("$yq" -p=json -o=json -r -e '.experimental.clash_api.external_controller | select(test("^127[.]0[.]0[.]1:[0-9]{1,5}$"))' config.json)
"$yq" -p=json -o=json -r -e '(.experimental.clash_api.secret // "") | select(test("[\x00-\x1f\x7f]") | not) | "Authorization: Bearer " + .' config.json > "$tmp/auth"
api() { /system/bin/curl -q -fs --noproxy '*' --max-time 8 -H "@$tmp/auth" "$@"; }
query='url=https%3A%2F%2Fwww.gstatic.com%2Fgenerate_204&timeout=5000'
case "$op" in
read)
    api "http://$controller/proxies" > "$tmp/out" || exit 1
    "$yq" -p=json -o=json -e 'select((.proxies | tag) == "!!map")' "$tmp/out"
    ;;
select)
    NAME="$name" "$yq" -o=json -n '{"name": strenv(NAME)}' > "$tmp/body" || exit 1
    api -X PUT -H 'Content-Type: application/json' --data-binary "@$tmp/body" \
        "http://$controller/proxies/$(enc "$group")" >/dev/null || exit 1
    api "http://$controller/proxies" > "$tmp/out" || exit 1
    "$yq" -p=json -o=json -e 'select((.proxies | tag) == "!!map")' "$tmp/out"
    ;;
delay)
    api "http://$controller/proxies/$(enc "$name")/delay?$query" > "$tmp/out" || exit 1
    delay=$("$yq" -p=json -o=json -e '.delay | select(tostring | test("^[1-9][0-9]*$"))' "$tmp/out") || exit 1
    case "$delay" in ''|*[!0-9]*) exit 1 ;; esac
    [ "$delay" -gt 0 ] || exit 1
    printf '{"delay":%s}\n' "$delay"
    ;;
batch)
    api "http://$controller/group/$(enc "$group")/delay?$query" > "$tmp/out" || exit 1
    "$yq" -p=json -o=json -e 'select((tag == "!!map") and ([.[] | tostring | test("^[1-9][0-9]*$")] | all))' "$tmp/out"
    ;;
esac
} 9>.ai-proxies.lock
