#!/system/bin/sh
# Only run on a private packaging copy or the install transaction staging tree.
# Pin both 0.7 fragments separately: never merge into a customized app list.
set -eu
umask 077
[ "$#" -eq 3 ] || exit 2
cfg=$1 yq=$2 profile=$3
case "$profile" in
    user) expected=d195658cff2340b4c9d5cc4727be1b206002b1f4684581012a6d8f079fa64d44 ;;
    default) expected=ac8b2c525ddbabf4983f6eddc0bb4d7366810f1908f83c0f0aea46dfbc44440d ;;
    *) exit 2 ;;
esac
matches() {
    [ -f "$1" ] || return 1
    digest=$(/system/bin/sha256sum "$1") || exit 1
    [ "${digest%% *}" = "$2" ]
}
matches "$cfg/route.json" "$expected" || exit 0
export WHISK=com.google.android.apps.labs.whisk
"$yq" -p=json -o=json -i '
  (.rules[] | select(has("package_name")) |
    select(.package_name | contains(["com.anthropic.claude"])) |
    select((.action == "route" and .outbound == "🤖AI") or
           (.action == "reject" and .protocol == "quic")) | .package_name) += [strenv(WHISK)]
' "$cfg/route.json"
if [ "$profile" = default ] && matches "$cfg/include-packages.json" 57398c6f4d85d33249a47c792069d67d06af479076f2a1ce7688f7900c3393df; then
    "$yq" -p=json -o=json -i '. += [strenv(WHISK)]' "$cfg/include-packages.json"
fi
