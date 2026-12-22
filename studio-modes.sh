# Insert after policy and Home assembly, only in generated Studio configs.
# Never expand the eBPF interception scope or override custom mode rules.
if [ "$setup" = 0 ]; then
    "$YQ" -p=json -o=json -i '
      (select(
        .experimental.clash_api.default_mode == "rule" and
        .route.rules[0].action == "sniff" and .route.rules[1].action == "hijack-dns" and
        ([.. | select(kind == "map" and has("clash_mode"))] | length == 0) and
        ([.outbounds[] | select(.tag == "🚀proxy" and .type == "selector")] | length == 1) and
        ([.outbounds[] | select(.tag == "direct" and .type == "direct")] | length == 1) and
        ([.dns.servers[] | select(.tag == "dns-direct" or .tag == "dns-proxy")] | length == 2)
      ) |
        .route.rules |= (.[0:2] + [
          {"clash_mode":"direct", "action":"route", "outbound":"direct"},
          {"clash_mode":"global", "ip_is_private":true, "action":"route", "outbound":"direct"},
          {"clash_mode":"global", "action":"route", "outbound":"🚀proxy"}
        ] + .[2:]) |
        .dns.rules = ([
          {"clash_mode":"direct", "server":"dns-direct"},
          {"clash_mode":"global", "server":"dns-proxy"}
        ] + (.dns.rules // []))
      ) // .
    ' "$candidate"
fi
