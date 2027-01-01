#!/system/bin/sh
# KernelSU boot hook: never replay a request left on disk across a reboot.
# Only reconcile the list description. A late hook must not overwrite a start.
dir=${0%/*}
[ "$dir" != "$0" ] || dir=.
. "$dir/scripts/lifecycle.sh"
sync_stopped >/dev/null 2>&1 || :
# Studio boot preference: read the fixed CLI once while allowed, gate that
# single JSON document through a strictly typed yq check, then re-check allowed
# and issue one best-effort start. No retry, no toggle/restart, no replayed
# disk request; all output discarded and the hook always exits 0.
if allowed && [ -x "$MOD/scripts/studio" ] &&
    studio_status=$("$MOD/scripts/studio" autostart status 2>/dev/null) &&
    printf '%s\n' "$studio_status" | "$BASE/bin/yq" eval-all -p=json -e '
      [.] | ((length == 1) and
        (.[0].schema | ((type == "!!int") and (. == 1))) and
        (.[0].ok | ((type == "!!bool") and (. == true))) and
        (.[0].code | ((type == "!!str") and (. == "autostart.status"))) and
        (.[0].data.enabled | ((type == "!!bool") and (. == true))))
    ' >/dev/null 2>&1 && allowed; then
    /system/bin/sh "$MOD/scripts/service-control.sh" start >/dev/null 2>&1 || :
fi
exit 0
