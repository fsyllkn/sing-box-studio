#!/system/bin/sh
# KernelSU boot hook: never replay a request left on disk across a reboot.
# Only reconcile the list description. A late hook must not overwrite a start.
dir=${0%/*}
[ "$dir" != "$0" ] || dir=.
. "$dir/scripts/lifecycle.sh"
sync_stopped >/dev/null 2>&1 || :
exit 0
