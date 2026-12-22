#!/system/bin/sh
# Print PID and starttime only for a root-owned, byte-verified ksud performing
# `module install`. Manager uses libksud.so; do not trust its filename.
set -eu
[ "$#" -ge 2 ] || exit 2
pid=$1
shift
case "$pid" in ''|*[!0-9]*) exit 1 ;; esac
trusted=
for executable in "$@"; do
    [ -f "$executable" ] && [ -x "$executable" ] || continue
    sum=$(sha256sum "$executable" 2>/dev/null) || continue
    trusted="$trusted ${sum%% *}"
done
[ -n "$trusted" ] || { echo 'No trusted installed ksud binary available' >&2; exit 1; }
depth=0
while [ "$pid" -gt 1 ] && [ "$depth" -lt 32 ]; do
    # /proc comm can contain spaces and ')'. Strip through its final ') '.
    record=$(sed 's/^.*) //' "/proc/$pid/stat" 2>/dev/null) || break
    parent=$(printf '%s\n' "$record" | awk '{print $2}')
    stamp=$(printf '%s\n' "$record" | awk '{print $20}')
    case "$parent:$stamp" in *[!0-9:]*|:*|*:) break ;; esac
    uid=$(awk '/^Uid:/ {print $2 ":" $3 ":" $4 ":" $5}' "/proc/$pid/status" 2>/dev/null) || break
    if [ "$uid" = 0:0:0:0 ]; then
        # /proc/PID/exe resolves the real executable for both ksud and the
        # manager's libksud.so, including a binary replaced while running.
        sum=$(sha256sum "/proc/$pid/exe" 2>/dev/null) || sum=
        sum=${sum%% *}
        case " $trusted " in
            *" $sum "*)
                [ -n "$sum" ] || exit 1
                # Require the actual install subcommand, not a long-lived
                # daemon or an unrelated ksud invocation.
                args=$(tr '\000' ' ' < "/proc/$pid/cmdline" 2>/dev/null) || exit 1
                case " $args " in
                    *' module install '*)
                        current=$(sed 's/^.*) //' "/proc/$pid/stat" 2>/dev/null | awk '{print $20}')
                        [ "$current" = "$stamp" ] || exit 1
                        printf '%s %s\n' "$pid" "$stamp"
                        exit 0 ;;
                esac ;;
        esac
    fi
    [ "$parent" != "$pid" ] || break
    pid=$parent
    depth=$((depth + 1))
done
echo 'No verified ksud module-install ancestor found' >&2
exit 1
