# Studio network policy: an app overridden onto a live selector group is
# automatically forced onto FakeIP for A/AAAA (A only under ipv4_only) with
# every other query type resolved through a DoH server detoured by that same
# group, while its HTTPS/SVCB queries keep the stock empty answer instead of
# being swallowed by that DoH rule.
# Selector-app DNS and explicit package routes outrank all three modes;
# scoped ads rejects and the LAN/v6 route guards still outrank those apps.
# Ordinary apps keep the original mode/rule order and selector defaults.
# Under ipv4_only the eBPF inbound keeps taking IPv6 over, dns.strategy plus
# a global AAAA empty answer (which
# outranks every mode, FakeIP and DoH rule, never relying on strategy alone)
# stop v6 resolution, and one route-level ip_version:6 reject placed right
# after the DNS-hijack guard and ahead of every mode/home rule drops every
# managed package's IPv6 literals -- NAT64, link-local and stale FakeIP
# included, with no CIDR enumeration left to miss a range -- so plain
# whitelist and no-override policies are covered too. That reject only
# governs the traffic the core takes over: nothing is promised about other
# apps, the remote egress or the system layer. include-packages.json is the
# eBPF inbound's include_package, i.e. the only traffic this core ever
# takes over, so both the forcing and the independent lan:true restriction
# (override or follow apps alike) apply only to that intersection; anything
# else is skipped with a warning. LAN rejects cover the IPv4 private ranges
# plus all of ULA except the FakeIP pool and sit after the DNS hijack guard
# but ahead of every clash-mode rule and the private-direct guard. The plan
# travels through a temp file: Android environment variables cannot carry
# large application lists. Assembled into build-yq.sh after the modes/trial
# layers and before config validation. Only a user-profile build on the
# stock DNS/route templates stacks this; when a template is customized an
# explicit ipv4_only, lan:true or selector-app DNS forcing cannot be enforced
# safely, so the build is refused instead of silently half-applying it. DNS
# refusals exit 78 to prevent fallback from bypassing the protection, while
# fallback, mixed recovery, complete and setup builds never stack this and
# policies without forced apps or network settings retain the previous
# configurations byte-for-byte. Overrides onto direct or reject targets stay plain
# whitelist entries: no forcing, no warning. No block outbound is ever
# generated; LAN and ipv4_only limits use route rejects only, and the
# Guard/Compatible/zero-match handling is untouched.
nx_plan=
nx_die() { [ -z "$nx_plan" ] || rm -f "$nx_plan"; exit 1; }
nx_dns_die() { [ -z "$nx_plan" ] || rm -f "$nx_plan"; exit 78; }
if [ "$setup" = 0 ] && [ "$build_mode" = user ] && [ -f "$CONFIG/policy.json" ]; then
    nx_plan=$(mktemp "$BASE/runtime/.nx-plan.XXXXXX") || exit 1
    CONFIG="$CONFIG" "$YQ" -p=json -o=json '
      load(strenv(CONFIG) + "/policy.json") as $p |
      load(strenv(CONFIG) + "/include-packages.json") as $managed |
      ("," + ($managed | join(",")) + ",") as $set |
      ([.outbounds[]? | select(.type == "selector") | .tag]) as $selectors |
      ([$p.groups[]? | select(.enabled == true)]) as $groups |
      ($p.apps // []) as $apps |
      # The forcing group follows the final route order, never the policy
      # draft: for each managed package the first unconditional package rule
      # (single value or array, route or reject) wins -- unique_by keeps
      # that first hit -- so an earlier direct or reject rule preempts a
      # later selector override and the package never falls through to
      # that group. Only after the first hit is the effective outbound
      # checked against the live selectors: high-priority rules, old
      # overrides and template entries all count, while follow apps own no
      # rule of their own (the router strips their packages from the
      # template too), so they keep following the general routing. Every
      # filter is construct-then-select on a plain field: a select sharing
      # a pipeline with an as-binding silently drops or leaks entries in
      # this yq, and a pipe inside select() shifts the field context.
      ([ ((.route.rules // [])[]) | select(
          has("package_name") and
          (((.action == "reject") and (has("outbound") | not)) or
            (((.action // "route") == "route") and has("outbound"))) and
          ((keys | map(select(. != "action" and . != "package_name" and . != "outbound")) | length) == 0)) ]) as $pure |
      ([ $pure[] | ([.package_name] | flatten)[] as $pkg |
         {"package": $pkg, "out": (.outbound // null)} ]) as $hits |
      ([ $hits[] | .package as $pk |
         {"package": $pk, "out": .out, "managed": ($set | contains("," + $pk + ","))} ]) as $marked |
      ([ $marked[] | select(.managed == true) | {"package": .package, "out": .out} ] | unique_by(.package)) as $first |
      ([ $first[] | .out as $o |
         {"package": .package, "group": $o, "sel": (($selectors | map(. == $o)) | any)} ]) as $tagged |
      ([ $tagged[] | select(.sel == true) | {"package": .package, "group": .group} ]) as $forced |
      ([ $apps[] | select(.mode == "override") ] | map(. as $a |
        ((($a.target | select(.kind == "builtin") | .tag) // ([$groups[] | select(.id == $a.target.id) | .name] | .[0]))) as $g |
        {"package": $a.package, "lan": ($a.lan == true),
         "live": (($g != null) and (($selectors | map(. == $g)) | any)),
         "taken": ($set | contains("," + $a.package + ","))})) as $ov |
      ([ $apps[] | select((.mode == "follow") and (.lan == true)) ] | map(. as $a |
        {"package": $a.package, "taken": ($set | contains("," + $a.package + ","))})) as $fw |
      # Independent LAN storage: network.lan_packages intersects the
      # managed list only -- it never creates policy app records, changes
      # no outbound and reorders nothing -- and merges with the per-app
      # lan flags above (follow and override alike) before the shared
      # unique, so one package listed both ways still yields one reject.
      ([ ($p.network.lan_packages // [])[] | . as $pkg |
         {"package": $pkg, "managed": ($set | contains("," + $pkg + ","))} ]) as $lp |
      ([ $lp[] | select(.managed == true) | .package ]) as $lanpkgs |
      (([$ov[] | select((.live == true) and (.lan == true) and (.taken == true)) | .package]) +
        ([$fw[] | select(.taken == true) | .package]) + $lanpkgs | unique) as $lan |
      (([$ov[] | select((.lan == true) and (.live == false))] |
          map({"package": .package, "reason": "the target is not an active selector group"})) +
        ([$ov[] | select((.live == true) and (.taken == false))] |
          map({"package": .package, "reason": "the package is not in the managed application list"})) +
        ([$fw[] | select(.taken == false)] |
          map({"package": .package, "reason": "the package is not in the managed application list"}))) as $skipped |
      {"enabled": ($p.enabled == true), "strategy": ($p.network.ip_strategy // null),
       "ipv4": (($p.network.ip_strategy // "") == "ipv4_only"),
       "apps": $forced, "lan": $lan, "skipped": $skipped}
    ' "$candidate" > "$nx_plan" || nx_die
    if [ "$("$YQ" -p=json -o=json -r '.enabled' "$nx_plan")" = true ]; then
        "$YQ" -p=json -o=json -r '.skipped[] | (.package + "; " + .reason)' "$nx_plan" |
        while IFS= read -r nx_line; do
            echo "WARNING: network policy skipped for ${nx_line%%;*}; ${nx_line#*; }" >&2
        done
        nx_strategy=$("$YQ" -p=json -o=json -r '.strategy // ""' "$nx_plan") || nx_die
        case "$nx_strategy" in
            ipv4_only|prefer_ipv4|prefer_ipv6)
                STRATEGY="$nx_strategy" "$YQ" -p=json -o=json -i '.dns.strategy = strenv(STRATEGY)' "$candidate" || nx_die ;;
            '') ;;
            *) echo 'Invalid network strategy in policy' >&2; nx_die ;;
        esac
        # LAN restriction (override or follow apps with lan:true) and, under
        # ipv4_only, every managed package's IPv6 traffic: route-level rejects
        # placed after the sniff/DNS-hijack guards but ahead of the clash-mode,
        # home and private-direct rules. The v6 half is a single ip_version:6
        # reject -- no CIDR enumeration that could miss NAT64 (64:ff9b::/96),
        # link-local or stale v6 FakeIP literals -- and DNS to LAN servers
        # still hits the hijack guard first. An explicit ipv4_only or lan:true
        # must never half-apply on a customized route template, so the build
        # is refused with an explanation instead of quietly skipping the
        # rule. This governs only core-managed traffic (the eBPF inbound
        # keeps taking IPv6 over): no promise about other apps, the remote
        # egress or the system layer.
        nx_lan=$("$YQ" -p=json -o=json -r '(.lan | length)' "$nx_plan") || nx_die
        nx_ipv4=$("$YQ" -p=json -o=json -r '.ipv4' "$nx_plan") || nx_die
        if [ "$nx_lan" != 0 ] || [ "$nx_ipv4" = true ]; then
            if [ "$(sha256sum "$CONFIG/route.json" | cut -d' ' -f1)" = '@ROUTE_HASH@' ]; then
                PLAN="$nx_plan" "$YQ" -p=json -o=json -i '
                  load(strenv(PLAN)) as $p |
                  (["fc00:4000::/18","fc00:8000::/17","fc01::/16","fc02::/15","fc04::/14",
                    "fc08::/13","fc10::/12","fc20::/11","fc40::/10","fc80::/9","fd00::/8"]) as $ula |
                  ([{"package_name": $p.lan, "ip_cidr": (["10.0.0.0/8","172.16.0.0/12","192.168.0.0/16"] + $ula), "action": "reject"}] |
                    map(select((.package_name | length) > 0))) as $lanRules |
                  ([{"ip_version": 6, "action": "reject"}] |
                    map(select($p.ipv4 == true))) as $v6Rules |
                  (.route.rules // []) as $rules |
                  (([$rules | to_entries[] |
                    select(((.value.action == "sniff") or (.value.action == "hijack-dns")) | not) | .key] | .[0])
                    // ($rules | length)) as $at |
                  .route.rules = (($rules | .[:$at]) + $lanRules + $v6Rules + ($rules | .[$at:]))
                ' "$candidate" || nx_die
            elif [ "$nx_ipv4" = true ]; then
                echo 'ERROR: network policy ipv4_only refused; the route template is customized, restore the stock route template or clear network.ip_strategy' >&2
                nx_die
            else
                echo 'ERROR: network policy lan:true refused; the route template is customized, restore the stock route template or clear lan on every app or network.lan_packages' >&2
                nx_die
            fi
        fi
        # Under ipv4_only a global AAAA empty answer goes in front of every
        # DNS rule, mode rules included: v6 resolution never happens, and the
        # per-app forcing below then only takes over A queries. An explicit
        # ipv4_only cannot ride on strategy alone, so a customized dns
        # template (where the AAAA rule cannot be inserted) refuses the build
        # instead of half-applying it. Selector-app forcing also refuses a
        # customized DNS template; both refusals block automatic fallback.
        nx_fake=$("$YQ" -p=json -o=json -r '(.apps | length)' "$nx_plan") || nx_die
        if [ "$nx_ipv4" = true ] && [ "$(sha256sum "$CONFIG/dns.json" | cut -d' ' -f1)" != '@DNS_HASH@' ]; then
            echo 'ERROR: network policy ipv4_only refused; the dns template is customized, restore the stock dns template or clear network.ip_strategy' >&2
            nx_dns_die
        fi
        if { [ "$nx_fake" != 0 ] || [ "$nx_ipv4" = true ]; } && [ "$(sha256sum "$CONFIG/dns.json" | cut -d' ' -f1)" = '@DNS_HASH@' ]; then
            if [ "$nx_ipv4" = true ]; then
                "$YQ" -p=json -o=json -i '
                  .dns.rules = ([{"query_type": ["AAAA"], "action": "predefined", "rcode": "NOERROR"}] + (.dns.rules // []))
                ' "$candidate" || {
                    echo 'ERROR: network policy DNS forcing refused; DNS insertion failed' >&2
                    nx_dns_die
                }
            fi
            # Per managed package: A/AAAA rank above the cn/private direct
            # rules, every other query type (including HTTPS/SVCB's empty
            # answer, which must not be swallowed) goes to a DoH server
            # detoured through the app's own group and reusing the dns-proxy
            # upstream. Scoped ads rejects lead the forced rules, ahead of
            # every mode; ordinary apps retain all original rules in order.
            if [ "$nx_fake" != 0 ]; then
                # Validate the actual candidate, not just the stock input
                # hash: earlier layers may remove upstreams or occupy tags.
                # Every target must be safe; unrelated dns-app tags do not
                # compensate for a missing or conflicting target server.
                nx_dns_ready=$(PLAN="$nx_plan" "$YQ" -p=json -o=json -r '
                  load(strenv(PLAN)) as $p |
                  ([.dns.servers[]? | select(.tag == "dns-proxy")]) as $proxy |
                  ([.dns.servers[]? | select(.tag == "dns-fakeip")]) as $fake |
                  ([.dns.servers[]? | .tag]) as $tags |
                  ([$p.apps[] | .group] | unique) as $groups |
                  ([ $groups[] as $g |
                    {"conflict": (($tags | map(. == ("dns-app-" + $g))) | any)} ] |
                    map(.conflict) | any) as $conflict |
                  [ (($proxy | length) == 1),
                    (($proxy[0].server | tag) == "!!str"),
                    (($proxy[0].server | length) > 0),
                    (($fake | length) == 1), ($fake[0].type == "fakeip"),
                    ($conflict == false) ] | all
                ' "$candidate") || nx_dns_ready=false
                if [ "$nx_dns_ready" != true ]; then
                    echo 'ERROR: network policy DNS forcing refused; invalid dns-proxy upstream, dns-fakeip server or dns-app tag conflict' >&2
                    nx_dns_die
                fi
                PLAN="$nx_plan" "$YQ" -p=json -o=json -i '
                  load(strenv(PLAN)) as $p |
                  ([.dns.servers[]? | .tag]) as $tags |
                  ((.dns.servers[]? | select(.tag == "dns-proxy") | .server) // null) as $upstream |
                  ([ $p.apps[] | .group ] | unique) as $groups |
                  ([ $groups[] as $g |
                     {"group": $g, "packages": [ $p.apps[] | select(.group == $g) | .package ]} ]) as $per |
                  ([ $per[] | . as $e |
                     {"group": $e.group, "packages": $e.packages,
                      "doh": (($upstream != null) and (($tags | map(. == ("dns-app-" + $e.group)) | any) | not))} ]) as $per2 |
                  ([ $per2[] | {"package_name": .packages,
                     "query_type": (["A","AAAA"] | map(select(($p.ipv4 == false) or (. == "A")))),
                     "server": "dns-fakeip", "rewrite_ttl": 0} ]) as $fakeipRules |
                  ([ $per2[] | select(.doh == true) ] |
                    map({"package_name": .packages,
                         "query_type": ["HTTPS","SVCB"], "action": "predefined", "rcode": "NOERROR"})) as $emptyRules |
                  ([ $per2[] | select(.doh == true) ] |
                    map({"package_name": .packages, "server": ("dns-app-" + .group)})) as $dohRules |
                  (.dns.rules // []) as $rules |
                  ([ $per2[].packages[] ] | unique) as $packages |
                  ([ $rules[] | select((.action == "reject") and
                      ((.rule_set // []) | map(. == "ads") | any)) ] |
                      map({"action":"reject","rule_set":["ads"],"package_name":$packages})) as $adsRules |
                  ([1] | map(select($p.ipv4 == true)) | .[0] // 0) as $at |
                  (.route.rules // []) as $routes |
                  (([$routes | to_entries[] |
                      select((.value.clash_mode != null) or
                        ((.value.ip_is_private == true) and (.value.outbound == "direct"))) |
                      .key] | .[0]) // ($routes | length)) as $routeAt |
                  ([ $per2[] | {"package_name": .packages,
                      "action": "route", "outbound": .group} ]) as $appRoutes |
                  .dns.servers += ([ $per2[] | select(.doh == true) ] |
                    map({"type": "https", "tag": ("dns-app-" + .group), "server": $upstream, "detour": .group})) |
                  .dns.rules = (($rules | .[:$at]) + $adsRules + $fakeipRules + $emptyRules + $dohRules + ($rules | .[$at:])) |
                  # Keep every original package rule, including mixed-package
                  # entries; only the planned forced intersection gets priority.
                  # The stock sniff/hijack and newly added LAN/v6 rejects are
                  # before the first mode/private-direct rule and stay ahead.
                  .route.rules = (($routes | .[:$routeAt]) + $appRoutes + ($routes | .[$routeAt:]))
                ' "$candidate" || {
                    echo 'ERROR: network policy DNS forcing refused; DNS insertion failed' >&2
                    nx_dns_die
                }
            fi
        elif [ "$nx_fake" != 0 ] || [ "$nx_ipv4" = true ]; then
            echo 'ERROR: network policy DNS forcing refused; the dns template is customized' >&2
            nx_dns_die
        fi
    fi
fi
[ -z "$nx_plan" ] || rm -f "$nx_plan"
