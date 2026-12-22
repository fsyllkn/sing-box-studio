#!/system/bin/sh
# Read-only projection for the App picker. Never return the full runtime config.
set -eu
BASE=/data/adb/sh_singbox_test
[ "$#" = 1 ] || exit 2
case "$1" in custom) cfg=$BASE/config ;; defaults) cfg=$BASE/defaults/config ;; *) exit 2 ;; esac
. "${0%/*}/subscription-sources.sh"
ensure_builtin "$cfg" || exit 1
cfg=$(profile_config "$cfg") || exit 1
r=$BASE/runtime
for dir in "$BASE" "$cfg" "$BASE/defaults" "$r"; do
    [ -d "$dir" ] && [ ! -L "$dir" ] || exit 1
done
[ ! -e "$BASE.install-lock" ] || exit 1
regular() { [ -f "$1" ] && [ ! -L "$1" ]; }
project() {
    regular "$1" || return 1
    SOURCE=$2 "$BASE/bin/yq" -p=json -o=json -I=0 -e '
      . as $doc | (strenv(SOURCE) == "runtime") as $live |
      ((select($live) | .route) // (select($live | not))) as $route |
      ($route.rules // [] | select(kind == "seq") | map(
        select(has("package_name") and
          (keys | map(select(. != "package_name" and . != "action" and . != "outbound")) | length == 0)) |
        select(((.action // "route") == "route" and (.outbound | type == "!!str" and length > 0)) or
               (.action == "reject" and .outbound == null)) |
        {"packages":([.package_name] | flatten | map(select(type == "!!str"))), "outbound":(.outbound // null)}
      )) as $rows |
      {"rules":$rows, "included":[$doc.inbounds[]? | select($live and .type == "ebpf" and .local.enabled == true) |
        .local.include_package[]? | select(type == "!!str")]}
    ' "$1" 2>/dev/null
}
active() {
    for file in status active.mode core.pid config.json; do regular "$r/$file" || return 1; done
    pid=$(cat "$r/core.pid") || return 1
    case "$pid" in ''|0|*[!0-9]*) return 1 ;; esac
    [ "$(readlink "/proc/$pid/exe")" = "$BASE/bin/sing-box" ] || return 1
    case "$(cat "$r/status"):$(cat "$r/active.mode")" in
        running:user|running_default_providers:user|setup:user) profile=custom ;;
        fallback:fallback|default:default) profile=defaults ;;
        *) return 1 ;;
    esac
    printf '%s:%s' "$profile" "$pid"
}
template=$(project "$cfg/route.json" template) || exit 1
state=unavailable
runtime=null
if before=$(active); then
    if [ "${before%:*}" != "$1" ]; then state=other
    elif data=$(project "$r/config.json" runtime) && after=$(active) && [ "$before" = "$after" ]; then
        state=running
        runtime=$data
    fi
fi
printf '{"template":%s,"state":"%s","runtime":%s}\n' "$template" "$state" "$runtime"
