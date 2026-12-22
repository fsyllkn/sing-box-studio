#!/system/bin/sh
set -eu
umask 077
mod=/data/adb/modules/A_sh_singbox_copy_test
base=/data/adb/sh_singbox_test
token=$(cat "$mod/.hot-install-ready")
exec /system/bin/sh "$base.install-lock/recover.sh" commit "$mod" "$base" "$token"
