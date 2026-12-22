# Studio experiment: derive policy only from the active, assembled whitelist.
if [ "$setup" = 0 ] && [ "$(sha256sum "$CONFIG/dns.json" | cut -d ' ' -f1)" = '@DNS_HASH@' ]; then
    "$YQ" -p=json -o=json -i '
      (select(
        (.inbounds | length == 1) and .inbounds[0].type == "ebpf" and
        .inbounds[0].local.enabled == true and .inbounds[0].local.data_plane == "cgroup" and
        .inbounds[0].local.dns_mode == "respect_policy" and
        (.inbounds[0].local.include_package | length > 0) and
        .dns.rules[0].clash_mode == "direct" and .dns.rules[1].clash_mode == "global" and
        .dns.rules[5].server == "dns-fakeip" and
        ([.route.rule_set[].tag] | flatten | map(select(. == "ai")) | length == 1) and
        ([.outbounds[] | select(.tag == "🤖AI" and .type == "selector")] | length == 1)
      ) |
        .inbounds[0].local.include_package as $apps |
        .inbounds[0].local.dns_mode = "hijack" |
        .route.find_process = true |
        .dns.servers += [(.dns.servers[1] | .tag = "dns-ai" | .detour = "🤖AI")] |
        .dns.rules[5].package_name = $apps |
        .dns.rules[5].rewrite_ttl = 0 |
        .dns.rules |= (.[0:3] + [
          {"rule_set":["private"],"server":"dns-direct"},
          (.[4] + {"rule_set":["ai"]}),
          (.[5] + {"rule_set":["ai"]}),
          {"rule_set":["ai"],"server":"dns-ai"}
        ] + .[3:])
      ) // .
    ' "$candidate" || exit 1
fi

# Only the stock routing catalogue has this exact terminal direct-rule pair.
if [ "$setup" = 0 ] && [ "$(sha256sum "$CONFIG/route.json" | cut -d ' ' -f1)" = '@ROUTE_HASH@' ]; then
    "$YQ" -p=json -o=json -i '
      (select(
        .route.rules[0].action == "sniff" and .route.rules[4].clash_mode == "global" and
        .route.rules[-2].rule_set[0] == "cn" and .route.rules[-2].outbound == "direct" and
        .route.rules[-1].rule_set[0] == "cnip" and .route.rules[-1].outbound == "direct"
      ) |
        .route.rules |= (.[0:-2] + [
          {"protocol":"stun","action":"route","outbound":"🚀proxy"}
        ] + .[-2:])
      ) // .
    ' "$candidate" || exit 1
fi
