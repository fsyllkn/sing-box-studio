#!/system/bin/sh
[ "${KSU:-false}" = true ] && [ "${APATCH:-false}" != true ] || abort 'Use KernelSU Manager.'
[ "${BOOTMODE:-false}" = true ] && [ "${ARCH:-}" = arm64 ] || abort 'Requires booted Android arm64.'

TEST_ID=A_sh_singbox_copy_test
TEST_LIVE=/data/adb/modules/$TEST_ID
TEST_DATA=/data/adb/sh_singbox_test
TEST_MODE=native
if [ "${KSU_HAS_HOT_INSTALL:-false}" != true ]; then
    TEST_MODE=legacy
    [ "$MODPATH" = /data/adb/modules_update/$TEST_ID ] || abort 'Unexpected KernelSU staging path.'
    command -v setsid >/dev/null 2>&1 || abort 'KernelSU hot activation requires setsid.'
    TEST_OWNER=$(/system/bin/sh "$MODPATH/scripts/find-install-owner.sh" "$PPID" /data/adb/ksud /data/adb/ksu/bin/ksud) || \
        abort 'Cannot verify KernelSU installer. No reboot-only fallback was attempted.'
fi
(cd "$MODPATH" && sha256sum -c FILES.sha256 >/dev/null 2>&1) || abort 'Package checksum verification failed.'
[ ! -L "$TEST_LIVE" ] && [ ! -e "$TEST_LIVE/remove" ] || abort 'Remove flag or unsafe module path.'
if [ -f "$TEST_LIVE/module.prop" ]; then
    grep -qx "id=$TEST_ID" "$TEST_LIVE/module.prop" || abort 'Unexpected live module ID.'
    if [ -e "$TEST_LIVE/disable" ]; then touch "$MODPATH/.preserve-disabled" || abort 'Cannot record module state.'; fi
    ui_print '- Checking Copy Test. A running Test proxy will stop for this upgrade.'
fi
set_perm_recursive "$MODPATH" 0 0 0755 0644
# The manager owns the staging directory, but do not leave the private payload readable there.
set_perm_recursive "$MODPATH/payload" 0 0 0700 0600
for TEST_FILE in "$MODPATH/"*.sh "$MODPATH/scripts/"*.sh; do set_perm "$TEST_FILE" 0 0 0755; done
TEST_TOKEN=$(cat /proc/sys/kernel/random/uuid) || abort 'Cannot generate an activation token.'
printf '%s\n' "$TEST_TOKEN" > "$MODPATH/.hot-install-ready" || abort 'Cannot record activation token.'
# KernelSU may hide child stderr. Forward only explicit, non-private diagnostics.
if ! TEST_REPORT=$(/system/bin/sh "$MODPATH/scripts/install-full-data.sh" "$MODPATH" "$TEST_DATA" "$TEST_LIVE" "$TEST_TOKEN" "$TEST_MODE" 2>&1); then
    TEST_REASON=$(printf '%s\n' "$TEST_REPORT" | grep '^Copy Test error: ' | tail -1)
    abort "${TEST_REASON:-Copy Test staging failed during file preparation or validation.}"
fi
rm -rf "$MODPATH/payload" || {
    /system/bin/sh "$TEST_DATA.install-lock/recover.sh" rollback "$TEST_LIVE" "$TEST_DATA" "$TEST_TOKEN"
    abort 'Cannot remove private staged payload.'
}
if [ "$TEST_MODE" = native ]; then
    export MODULE_HOT_INSTALL_REQUEST=true
    export MODULE_HOT_RUN_SCRIPT=hotinstall.sh
    ui_print '- Native hot installation requested; no reboot required.'
else
    setsid /system/bin/sh "$MODPATH/scripts/finalize-full-install.sh" \
        "$MODPATH" "$TEST_LIVE" "$TEST_DATA" "${TEST_OWNER%% *}" "${TEST_OWNER#* }" "$TEST_TOKEN" \
        >> "$TEST_DATA.install-lock/data/runtime/hot-install.log" 2>&1 </dev/null &
    ui_print '- Hot activation will finalize after KernelSU exits; refresh the module list.'
fi
ui_print '- Private Copy Test package. Start manually via WebUI.'
