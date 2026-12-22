#!/system/bin/sh
# Opt-in only. Count the just-committed pair first, even after a clock change.
set -eu
umask 077
base=$1 current=$2
policy=$base/config/backup-keep
[ -f "$policy" ] && [ ! -L "$policy" ] || exit 0
keep=$(cat "$policy")
case "$keep" in [1-9]|[1-9][0-9]) ;; *) exit 0 ;; esac
mods=$base.module-backups
active() {
    [ ! -L "$mods" ] && [ ! -e "$base.install-lock" ] &&
        [ "$(cat "$base/runtime/install.id" 2>/dev/null)" = "$current" ]
}
active || exit 0
paired() {
    case "$1" in ''|*[!a-f0-9-]*) return 1 ;; esac
    record=$base.transaction.$1
    data=$base.backup.full.$1
    module=$mods/module.$1
    [ ! -L "$record" ] && [ ! -L "$data" ] && [ ! -L "$module" ] &&
        [ -f "$record/state" ] && [ "$(cat "$record/state")" = committed ] &&
        [ "$(cat "$record/token")" = "$1" ] && [ -f "$data/config/base.json" ] &&
        [ -f "$module/module.prop" ] && cmp -s "$record/old.prop" "$module/module.prop"
}
paired "$current" || exit 0
list=$(mktemp "$base/runtime/.retention.XXXXXXXX")
trap 'rm -f "$list"' EXIT
for path in "$base".transaction.*; do
    token=${path#"$base".transaction.}
    [ "$token" != "$current" ] && paired "$token" || continue
    stamp=$(stat -c %Y "$path/state") || exit 1
    printf '%s %s\n' "$stamp" "$token" >> "$list"
done
sort -rn "$list" | while read -r stamp token; do
    if [ "$keep" -gt 1 ]; then keep=$((keep-1)); continue; fi
    active && paired "$current" && [ "$token" != "$current" ] && paired "$token" || exit 0
    rm -rf "$data" "$module"
    printf 'pruned\n' > "$record/state"
done
