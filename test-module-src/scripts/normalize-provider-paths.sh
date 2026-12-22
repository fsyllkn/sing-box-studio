#!/system/bin/sh
# Only run on an installer staging copy or a private build copy.
set -eu
[ "$#" -eq 3 ] || exit 2
file=$1 destination=$2 yq=$3
case "$destination" in
    /data/adb/sh_singbox_test/providers|/data/adb/sh_singbox_test/defaults/providers) ;;
    *) exit 2 ;;
esac
[ -f "$file" ] && [ ! -L "$file" ] || exit 1
"$yq" eval-all -p=json -o=json -e '[.] | length == 1' "$file" >/dev/null
"$yq" -p=json -o=json -e '
  kind == "seq" and length > 0 and
  ([(.. | select(kind == "map")) | ((keys | length) == (keys | unique | length))] | all) and
  (map((.path | type == "!!str") and (.path | test("^/data/adb/sh_singbox(_test(/defaults)?)?/providers/[A-Za-z0-9_.-]+\\.(json|txt|ya?ml)$"))) | all)
' "$file" >/dev/null || { echo 'Invalid Test provider manifest' >&2; exit 1; }
DESTINATION="$destination" "$yq" -p=json -o=json -i '
  map(.path = (strenv(DESTINATION) + "/" + (.path | split("/") | .[-1])))
' "$file"
