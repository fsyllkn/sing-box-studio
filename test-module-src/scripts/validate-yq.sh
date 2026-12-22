#!/system/bin/sh
# Validate cross-file references and group cycles on the assembled candidate.
set -eu
[ "$#" -eq 2 ] || exit 2
file=$1 yq=$2

"$yq" -p=json -o=json -e '
  . as $c |
  ($c.outbounds | map(.tag)) as $out |
  ($c.providers | map(.tag)) as $prov |
  ($c.dns.servers | map(.tag)) as $dns |
  ([$c.route.rule_set[] | .tag | (select(kind == "seq") | .[]) // .]) as $sets |
  (
    ($out | length == (unique | length)) and
    ($prov | length == (unique | length)) and
    ($dns | length == (unique | length)) and
    ($sets | length == (unique | length)) and
    ([$c.outbounds[] | .outbounds[]?] | map(. as $v | ($out | map([., $v] | unique | length == 1) | any)) | all) and
    ([$c.outbounds[] | .providers[]?] | map(. as $v | ($prov | map([., $v] | unique | length == 1) | any)) | all) and
    (([$c.providers[] | select(has("detour")) | .detour] + [$c.dns.servers[] | select(has("detour")) | .detour]) | map(. as $v | ($out | map([., $v] | unique | length == 1) | any)) | all) and
    ([$c.route.rules[] | .. | select(kind == "map" and has("outbound")) | .outbound] | map(. as $v | ($out | map([., $v] | unique | length == 1) | any)) | all) and
    ([$c.dns.rules[] | .. | select(kind == "map" and has("server")) | .server] | map(. as $v | ($dns | map([., $v] | unique | length == 1) | any)) | all) and
    (([$c.route.rules[] | .. | select(kind == "map" and has("rule_set")) | .rule_set] + [$c.dns.rules[] | .. | select(kind == "map" and has("rule_set")) | .rule_set]) | flatten | map(. as $v | ($sets | map([., $v] | unique | length == 1) | any)) | all) and
    (($c.route.default_domain_resolver | select(kind == "scalar" and type == "!!str")) as $resolver | ($dns | map([., $resolver] | unique | length == 1) | any)) and
    ($c.route.final | . as $v | ($out | map([., $v] | unique | length == 1) | any)) and
    ($c.dns.final | . as $v | ($dns | map([., $v] | unique | length == 1) | any))
  )
' "$file" >/dev/null || { echo 'Invalid or unknown configuration references' >&2; exit 1; }

# One adjacency list, one topological pass (also handles shared subgraphs).
edges=$("$yq" -p=json -o=json -r '
  (select([.outbounds[].tag, (.outbounds[] | .outbounds[]?)] |
      map(type == "!!str" and length > 0 and (test("[\x00-\x1f\x7f|]") | not)) | all) // error("Invalid outbound tag")) |
  .outbounds[] | ([.tag] + (.outbounds // [])) | join("|")' "$file")
printf '%s\n' "$edges" | /system/bin/awk -F '[|]' '
  { u="t" $1; node[u]=1; for(i=2;i<=NF;i++) { v="t" $i; child[u,++n[u]]=v; indegree[v]++ } }
  END {
    for(u in node) if (!indegree[u]) queue[++last]=u
    for(i=1;i<=last;i++) {
      u=queue[i]; for(j=1;j<=n[u];j++) { v=child[u,j]; if (--indegree[v]==0) queue[++last]=v }
    }
    if (last!=NR) {print "Cyclic outbound group"; exit 1}
  }' >&2
