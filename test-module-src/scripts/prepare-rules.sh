#!/system/bin/sh
# Prepare only missing/invalid GitHub Release SRS caches. Original URLs remain.
set -eu
umask 077
[ "$#" -eq 1 ] && [ -s "$1" ] || { echo 'No rule initialization error supplied' >&2; exit 1; }
failure=$1
BASE=${SH_SINGBOX_BASE:-/data/adb/sh_singbox_test}
YQ=${SH_SINGBOX_YQ:-"$BASE/bin/yq"}
SB=${SH_SINGBOX_BIN:-"$BASE/bin/sing-box"}
CURL=${SH_SINGBOX_CURL:-/system/bin/curl}
for tool in "$YQ" "$SB" "$CURL"; do
    [ -x "$tool" ] || { echo "Missing executable: $tool" >&2; exit 1; }
done
# Standalone configurations own their download policy and cache locations.
[ ! -f "$BASE/runtime/.complete-mode" ] || exit 1
config="$BASE/runtime/config.json"
geo="$BASE/geo"
[ -f "$config" ] && [ -d "$geo" ] || { echo 'Missing runtime config or geo directory' >&2; exit 1; }
work=$(mktemp -d "$BASE/runtime/.rule-prep.XXXXXXXX") || exit 1
temp=
trap 'rm -rf "$work"; [ -z "$temp" ] || rm -f "$temp"' EXIT
trap 'exit 1' HUP INT TERM

prefixes='["https://ghfast.top/", "https://gh-proxy.com/"]'
. "${0%/*}/subscription-sources.sh"
profile=$(profile_config "$BASE/config") || exit 1
if [ -f "$profile/rule-proxies.json" ]; then
    prefixes=$("$YQ" -p=json -o=json '.' "$profile/rule-proxies.json") || exit 1
fi
printf '%s\n' "$prefixes" | "$YQ" -p=json -o=json -e '
  kind == "seq" and (map(type == "!!str" and test("^https://[A-Za-z0-9.-]+(:[0-9]+)?/$")) | all)
' - >/dev/null || { echo 'Invalid HTTPS proxy prefixes' >&2; exit 1; }
printf '%s\n' "$prefixes" | "$YQ" -p=json -o=json -r '.[]' - > "$work/prefixes"

"$YQ" -p=json -o=json -e '
  [.route.rule_set[] | select(.type == "remote" and .format == "binary") |
    (.url as $url | .path as $path | .tag | (select(kind == "seq") | .[]) // . |
      {"tag": ., "url": $url, "path": $path})]
' "$config" > "$work/rules.json" || exit 1
total=$("$YQ" -p=json -o=json -r 'length' "$work/rules.json") || exit 1
case "$total" in ''|*[!0-9]*) exit 1 ;; esac
failed=0
matched=0
i=0
while [ "$i" -lt "$total" ]; do
    tag=$(INDEX="$i" "$YQ" -p=json -o=json -r '.[env(INDEX) | tonumber].tag' "$work/rules.json") || exit 1
    url=$(INDEX="$i" "$YQ" -p=json -o=json -r '.[env(INDEX) | tonumber].url' "$work/rules.json") || exit 1
    rulepath=$(INDEX="$i" "$YQ" -p=json -o=json -r '.[env(INDEX) | tonumber].path' "$work/rules.json") || exit 1
    i=$((i + 1))
    case "$tag" in ''|*[!A-Za-z0-9_.-]*|.|..) echo 'Unsafe rule tag; left to core' >&2; continue ;; esac
    case "$rulepath" in geo/*) ;; *) echo "$tag: cache outside geo; left to core"; continue ;; esac
    if ! printf '%s\n' "$rulepath" | grep -Eq '^geo/[A-Za-z0-9_.{}-]+$'; then
        echo "$tag: unsafe cache path" >&2; continue
    fi
    case "$rulepath" in *'..'*|*'//'*) echo "$tag: unsafe cache path" >&2; continue ;; esac
    cache=$(printf '%s' "$rulepath" | sed "s/{tag}/$tag/g")
    # Match an exact tag/cache, not prefixes of another rule name.
    /system/bin/awk -v tag="$tag" -v path="$cache" '
      /initial(ize)? rule-set/ { n=split($0,a,/[^a-zA-Z0-9_.\/-]+/); for (i=1;i<=n;i++) if(a[i]==tag || a[i]==path) ok=1 }
      END {exit !ok}' "$failure" || continue
    [ ! -e "$work/seen.${cache#geo/}" ] || continue
    touch "$work/seen.${cache#geo/}"
    matched=1
    target="$BASE/$cache"
    [ ! -L "$target" ] || { echo "$tag: symlink cache refused" >&2; failed=1; continue; }
    check_srs() {
        [ -f "$1" ] && [ "$(wc -c < "$1")" -le 16777216 ] || return 1
        /system/bin/timeout -s KILL 5 "$SB" rule-set decompile "$1" -o "$work/check.json" >/dev/null 2>&1
    }
    if check_srs "$target"; then echo "$tag: cached rule valid"; continue; fi
    fullurl=$(printf '%s' "$url" | sed "s/{tag}/$tag/g")
    # Only simple GitHub Release paths; never fetch arbitrary URLs from config.
    if ! printf '%s\n' "$fullurl" | grep -Eq '^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/releases/download/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+\.srs$'; then
        echo "$tag: unsupported URL; left to core"
        continue
    fi
    targetdir=${target%/*}
    [ -d "$targetdir" ] || mkdir -p "$targetdir" || { failed=1; continue; }
    success=0
    while IFS= read -r prefix; do
        temp=$(mktemp "$targetdir/.rule-download.XXXXXXXX") || { failed=1; break; }
        echo "$tag: downloading via ${prefix#https://}"
        if /system/bin/timeout -s KILL 6 "$CURL" -q --noproxy '*' -fLsS --connect-timeout 3 --max-time 5 --max-filesize 16777216 -o "$temp" "$prefix$fullurl" && check_srs "$temp"; then
            chmod 600 "$temp"
            mv -f "$temp" "$target"
            echo "$tag: valid rule cached"
            success=1
            break
        fi
        rm -f "$temp"
        echo "$tag: download or validation failed" >&2
    done < "$work/prefixes"
    [ "$success" = 1 ] || failed=1
done
[ "$matched" = 1 ] || { echo 'Cannot identify a specific failed cache; no downloads attempted' >&2; exit 1; }
[ "$failed" = 0 ] || { echo 'Rules not prepared; core will try its configured download' >&2; exit 1; }
