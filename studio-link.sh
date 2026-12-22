#!/system/bin/sh
set -eu
umask 077
base=${SH_SINGBOX_BASE:-/data/adb/sh_singbox_studio}
cd "$base/runtime"
yq=$base/bin/yq
case "${1:-}" in read|sync|restore) op=$1 ;; *) exit 2 ;; esac
[ ! -f .complete-mode ] || exit 1
{
/system/bin/flock -n 9 || exit 1
tmp=$(mktemp -d .ai-link.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
controller=$("$yq" -p=json -o=json -r -e '.experimental.clash_api.external_controller | select(test("^127[.]0[.]0[.]1:[0-9]{1,5}$"))' config.json)
"$yq" -p=json -o=json -r -e '(.experimental.clash_api.secret // "") | select(test("[\x00-\x1f\x7f]") | not) | "Authorization: Bearer " + .' config.json > "$tmp/auth"
api() { /system/bin/curl -q -fs --noproxy '*' --max-time 4 -H "@$tmp/auth" "$@"; }
read_state() {
    api "http://$controller/proxies" > "$tmp/groups"
    if [ -f .ai-link.json ]; then cp .ai-link.json "$tmp/saved"; else echo '{}' > "$tmp/saved"; fi
    SAVED="$tmp/saved" "$yq" -p=json -o=json -e '
      .proxies as $p | $p["🚀proxy"] as $m | $p["🤖AI"] as $a |
      select($m.type == "Selector" and $a.type == "Selector") |
      load(strenv(SAVED)) as $old |
      (([$m.now,$old.target] | unique | length == 1) and $old.previous != null) as $linked |
      ((select($linked) | $old.previous) // $m.now) as $previous |
      {"main":$m.now,"ai":$a.now,"previous":$previous,"linked":$linked,
       "canSync":(([$m.now,$a.now] | unique | length == 2) and ($m.all | map([.,$a.now] | unique | length == 1) | any) and
          ($p[$a.now].type // "" | downcase | test("^(|direct|block|reject|rejectdrop|compatible|selector|urltest|fallback|loadbalance|pass)$") | not) and
          ($p[$a.now] | has("all") | not)),
       "canRestore":($linked and ($m.all | map([.,$previous] | unique | length == 1) | any))}
    ' "$tmp/groups" > "$tmp/state"
}
read_state
if [ "$op" != read ]; then
    [ "$(sha256sum "$tmp/state" | cut -d ' ' -f1)" = "${2:-}" ] || exit 1
    if [ "$op" = sync ]; then
        "$yq" -p=json -o=json -e 'select(.canSync) | {"previous":.previous,"target":.ai}' "$tmp/state" > "$tmp/next"
        "$yq" -p=json -o=json '{"name":.target}' "$tmp/next" > "$tmp/body"
    else
        "$yq" -p=json -o=json -e 'select(.canRestore) | {"name":.previous}' "$tmp/state" > "$tmp/body"
    fi
    api -X PUT -H 'Content-Type: application/json' --data-binary "@$tmp/body" "http://$controller/proxies/%F0%9F%9A%80proxy" >/dev/null
    if [ "$op" = sync ]; then mv "$tmp/next" .ai-link.json; else rm -f .ai-link.json; fi
    read_state
    BODY="$tmp/body" "$yq" -p=json -o=json -e '[.main,load(strenv(BODY)).name] | unique | length == 1' "$tmp/state" >/dev/null
fi
REV=$(sha256sum "$tmp/state" | cut -d ' ' -f1) "$yq" -p=json -o=json '.revision = strenv(REV)' "$tmp/state"
} 9>.ai-link.lock
