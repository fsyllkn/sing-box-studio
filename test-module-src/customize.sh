#!/system/bin/sh
# Upgrade-only ZIP: never embeds or replaces a private core/provider snapshot.
[ "${KSU:-false}" = true ] || abort 'This test upgrade supports KernelSU Manager only.'
[ "${BOOTMODE:-false}" = true ] || abort 'Install from KernelSU Manager, not Recovery.'
[ "${ARCH:-}" = arm64 ] || abort 'Android arm64 required.'
LIVE_MODULE=/data/adb/modules/A_sh_singbox_copy_test
DATA_HOME=/data/adb/sh_singbox_test
[ -f "$LIVE_MODULE/module.prop" ] && [ -d "$DATA_HOME" ] || abort 'Existing Copy Test installation required; this ZIP is upgrade-only.'
grep -q '^id=A_sh_singbox_copy_test$' "$LIVE_MODULE/module.prop" || abort 'Unexpected target module.'
[ -e "$LIVE_MODULE/disable" ] || abort 'Disable Copy Test and wait for its core to stop before upgrading.'
(cd "$MODPATH" && sha256sum -c FILES.sha256 >/dev/null 2>&1) || abort 'Package checksums failed.'
set_perm_recursive "$MODPATH" 0 0 0755 0644
for file in "$MODPATH/"*.sh "$MODPATH/scripts/"*.sh; do set_perm "$file" 0 0 0755; done
/system/bin/sh "$MODPATH/scripts/quiesce-idle-watcher.sh" "$LIVE_MODULE" "$DATA_HOME" || abort 'Test service is active or unsafe to inspect.'
/system/bin/sh "$MODPATH/scripts/upgrade-data.sh" "$MODPATH/scripts" "$DATA_HOME" || abort 'Data upgrade refused; original data retained.'
touch "$MODPATH/disable"
ui_print '- Copy Test WebUI upgrade staged. Reboot required; no core started.'
ui_print '- After reboot, enable test, edit Apps/home settings in WebUI, then start from Overview.'
ui_print '- Other modules/configurations are untouched. Existing test core/providers preserved.'
