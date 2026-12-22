#!/system/bin/sh
# Run on the private ZIP staging copy or inside the install transaction only.
set -eu
umask 077
[ "$#" = 2 ] || exit 2
cfg=$1 yq=$2
groups=$cfg/groups.json route=$cfg/route.json
[ -f "$groups" ] && [ -f "$route" ] || exit 0
tag='🐟漏网之鱼'
# Preserve explicit user overrides, including an existing selector on reinstall.
[ "$("$yq" -p=json -o=json -r '.final' "$route")" = '🚀proxy' ] || exit 0
if ! "$yq" -p=json -e '
    [.[] | .tag] as $tags |
    (["🚀proxy","direct","🤖AI","🇨🇦cahome"] | map(. as $v |
       [$tags[] | select([.,$v] | unique | length == 1)] | length == 1) | all) and
    ([$tags[] | select(. == "🐟漏网之鱼")] | length == 0)
' "$groups" >/dev/null 2>&1; then
    echo 'WARNING: nonstandard outbound groups; preserving original final.' >&2
    exit 0
fi
if [ -f "$cfg/policy.json" ] && ! "$yq" -p=json -e '[.groups[]? | select(.name == "🐟漏网之鱼")] | length == 0' "$cfg/policy.json" >/dev/null 2>&1; then
    echo 'WARNING: reserved final name already in policy; preserving original final.' >&2
    exit 0
fi
TAG="$tag" "$yq" -p=json -o=json -i '
    . += [{"type":"selector","tag":strenv(TAG),"outbounds":["🚀proxy","direct","🤖AI","🇨🇦cahome"],
           "default":"🚀proxy","interrupt_exist_connections":true}]
' "$groups"
TAG="$tag" "$yq" -p=json -o=json -i '.final = strenv(TAG)' "$route"
