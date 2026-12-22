#!/system/bin/sh
# Studio 0.8.2: retire the built-in home groups from upgraded user templates.
# Runs on installer staging copies and on the live data root alike. A per-profile
# stamp makes the rewrite idempotent so later re-runs never touch user data.
set -eu
umask 077
[ "$#" -eq 1 ] || exit 2
root=$1
yq=$root/bin/yq
[ -f "$yq" ] && [ ! -L "$yq" ] && [ -x "$yq" ] || exit 1
[ -d "$root/config" ] && [ ! -L "$root/config" ] || exit 0
YQ=$yq SB=$root/bin/sing-box BASE=$root
. "$root/scripts/subscription-sources.sh" 2>/dev/null || . "${0%/*}/subscription-sources.sh"
stamp=.studio-home-retired
for cfgroot in "$root/config" "$root/defaults/config"; do
    [ -d "$cfgroot" ] && [ ! -L "$cfgroot" ] || continue
    cfg=$(profile_config "$cfgroot" 2>/dev/null) || continue
    [ -n "$cfg" ] && [ -d "$cfg" ] && [ ! -L "$cfg" ] || continue
    # Independent of the older Home migration. Only upgrade a seeded, byte-identical
    # Studio DNS fragment with its original rule catalogue, never an imported profile.
    if [ "$cfg" = "$root/config/subscriptions/template" ] && [ -f "$cfg/.builtin-v1" ] &&
       [ ! -e "$cfgroot/config.json" ] && [ ! -L "$cfgroot/config.json" ] &&
       [ -f "$cfg/dns.json" ] && [ ! -L "$cfg/dns.json" ] &&
       [ -f "$cfg/route.json" ] && [ ! -L "$cfg/route.json" ] &&
       [ -f "$root/builtin/dns.json" ] && [ ! -L "$root/builtin/dns.json" ] &&
       cmp -s "$cfg/route.json" "$root/builtin/route.json" &&
       [ "$(sha256sum "$cfg/dns.json" | cut -d ' ' -f1)" = 8902e88d2ae021dcfb52f767930901f53b2831435e3b5f3c260b18d4a486b762 ]; then
        tmp=$(mktemp "$cfg/.dns.XXXXXXXX")
        cp "$root/builtin/dns.json" "$tmp"
        mv -f "$tmp" "$cfg/dns.json"
    fi
    [ ! -e "$cfg/$stamp" ] || continue
    [ -f "$cfg/groups.json" ] && [ ! -L "$cfg/groups.json" ] || continue
    # Retire only untouched 0.8.1 placeholders. A name alone cannot identify
    # a built-in group: imports and custom groups may reuse either tag.
    RETIRED=$("$yq" -p=json -o=json -I=0 '[.[] | select(
      (.tag == "🇨🇦cahome" or .tag == "🏠home-lan") and .type == "selector" and
      .interrupt_exist_connections == true and length == 5 and
      (.sources | kind == "seq") and (.sources | length == 0) and
      (.outbounds | kind == "seq") and (.outbounds | length == 0)) | .tag]' "$cfg/groups.json")
    export RETIRED
    for fragment in web-groups route dns policy; do
        file=$cfg/$fragment.json
        [ ! -L "$file" ] || exit 1
        [ -s "$file" ] && [ "$RETIRED" != '[]' ] || continue
        RETIRED=$("$yq" -p=json -o=json -I=0 '
          ([(.. | select(kind == "scalar"))] + [to_entries[] | select((.value | length) > 0) | .key]) as $used |
          (strenv(RETIRED) | from_json | map(. as $tag | select(($used | map([.,$tag] | unique | length == 1) | any) | not)))
        ' "$file")
    done
    if [ "$RETIRED" != '[]' ]; then
        "$yq" -p=json -o=json -i '
          (strenv(RETIRED) | from_json) as $r |
          map(. as $g | select(($r | map([., $g.tag] | unique | length == 1) | any) | not)) |
          map((select(has("outbounds")) | .outbounds |= (map(. as $o |
            select(($r | map([., $o] | unique | length == 1) | any) | not)))) // .)
        ' "$cfg/groups.json"
    fi
    [ ! -L "$cfg/web-groups.json" ] || continue
    if [ "$RETIRED" != '[]' ] && [ -f "$cfg/web-groups.json" ]; then
        "$yq" -p=json -o=json -i '
          (strenv(RETIRED) | from_json) as $r |
          with_entries(. as $e | select(($r | map([., $e.key] | unique | length == 1) | any) | not))
        ' "$cfg/web-groups.json"
    fi
    [ ! -L "$cfg/home-network.json" ] || continue
    if [ "$RETIRED" != '[]' ] && [ -f "$cfg/home-network.json" ]; then
        "$yq" -p=json -o=json -i '
          (strenv(RETIRED) | from_json) as $r |
          (select(has("routes") and (.routes | kind == "seq")) |
            .routes |= (map(. as $route |
              (select((.enabled // false) and (has("sources") | not) and
                ($r | map([., $route.outbound] | unique | length == 1) | any)) |
                .enabled = false) // .))) // .
        ' "$cfg/home-network.json"
    fi
    printf '%s\n' studio-082 > "$cfg/$stamp"
    chmod 600 "$cfg/$stamp"
done
exit 0
