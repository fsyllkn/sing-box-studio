#!/system/bin/sh
# First install uses the private snapshot. Upgrades preserve existing user and default inputs.
set -eu
umask 077
[ "$#" -eq 5 ] || exit 2
mod=$1 base=$2 payload="$1/payload"
live=$3 token=$4 mode=$5 journal=$base.install-lock
case "$token" in ''|*[!0-9a-f-]*) exit 2 ;; esac
case "$mode" in native|legacy) ;; *) exit 2 ;; esac
fail() { echo "Copy Test error: $*" >&2; exit 1; }
[ ! -L "$base" ] && [ ! -L "$live" ] && [ ! -e "$live/remove" ] || fail 'Unsafe upgrade path or pending removal.'
if [ -f "$live/module.prop" ]; then
    grep -qx 'id=A_sh_singbox_copy_test' "$live/module.prop" || fail 'Unexpected live module ID.'
fi
# Creating the journal is itself a stop request for v4 and v5 watchers.
# Check ownership and acquire the same locks as Action BEFORE creating it.
. "$mod/scripts/upgrade-service.sh"
upgrade_preflight
mkdir -m 700 "$base.install-lock" || fail 'Another installation holds the data lock.'
stage=$journal/data
prepared=0
cleanup() {
    [ "$prepared" = 1 ] || rm -rf "$journal"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
wait_for_test_exit
mkdir "$stage"
cp "$mod/scripts/activate-data.sh" "$journal/recover.sh"
printf '%s\n' "$token" > "$journal/token"
printf '%s\n' "$mode" > "$journal/mode"
printf 'preparing\n' > "$journal/state"
cp "$mod/module.prop" "$journal/new.prop"
if [ -f "$live/module.prop" ]; then
    if [ -e "$live/disable" ] || [ -e "$mod/.preserve-disabled" ]; then touch "$journal/disabled"; fi
    cp "$live/module.prop" "$journal/old.prop"
    if [ "$mode" = native ]; then cp -a "$live" "$journal/module"; fi
fi
if [ -e "$base" ]; then
    # A reboot can leave a watcher's FIFO behind. Only permit that exact type
    # and layout after stopping Test. runtime is backed up, never copied in.
    [ -d "$base" ] || fail 'Missing Test data directory.'
    char='[A-Za-z0-9]'
    stream="$base/runtime/.launch.$char$char$char$char$char$char$char$char/stream"
    unsafe=$(/system/bin/find "$base" ! -type f ! -type d ! \( -type p -path "$stream" \) -print) || fail 'Unable to inspect Test data.'
    [ -z "$unsafe" ] || fail 'Unexpected link or special file in Test data.'
    for lock in "$base/runtime/core.pid" "$base/runtime/watcher.lock/pid"; do
        [ -f "$lock" ] || continue
        pid=$(cat "$lock")
        case "$pid" in ''|0|*[!0-9]*) fail 'Invalid existing runtime PID.' ;; esac
        ! kill -0 "$pid" 2>/dev/null || fail 'A test process is still active.'
    done
    check_edits
    for dir in bin board config defaults geo providers migration-backups app-whitelist-backups home-settings-backups shared-settings-backups policy-backups template-backups; do
        [ ! -d "$base/$dir" ] || cp -a "$base/$dir" "$stage/"
    done
    exec 7<&-
    # Never mix a newer private provider inventory with unrelated snapshot files.
    # Only seed whole missing input trees; existing fragments retain normal runtime fallback.
    for dir in bin board defaults geo; do
        [ -d "$stage/$dir" ] || cp -a "$payload/$dir" "$stage/"
    done
    if [ ! -d "$stage/providers" ] && [ -d "$payload/providers" ]; then cp -a "$payload/providers" "$stage/"; fi
    for name in sing-box yq; do
        [ -s "$stage/bin/$name" ] || cp "$payload/bin/$name" "$stage/bin/$name"
    done
    if [ -s "$base/cache.db" ]; then
        if cmp -s "$base/bin/sing-box" "$stage/bin/sing-box"; then cp -p "$base/cache.db" "$stage/"
        else echo 'Core changed; cache.db retained only in backup.'; fi
    fi
else
    cp -a "$payload/." "$stage/"
fi
mkdir -p "$stage/config"
cp -a "$mod/builtin" "$stage/builtin"
mkdir -p "$stage/providers" "$stage/defaults/providers"
mkdir "$stage/runtime" "$stage/scripts"
for name in build-yq subscription-sources validate-yq prepare-rules apply-home-network validate-home-settings validate-policy policy-groups policy-routes; do
    cp "$mod/scripts/$name.sh" "$stage/scripts/$name.sh"
done
chown -R 0:0 "$stage"
find "$stage" -type d -exec chmod 700 {} +
find "$stage" -type f -exec chmod 600 {} +
cp "$mod/scripts/json-location.awk" "$stage/scripts/json-location.awk"
chmod 700 "$stage/bin/sing-box" "$stage/bin/yq" "$stage/scripts/"*.sh
. "$stage/scripts/subscription-sources.sh"
BASE="$stage" seed_builtin "$stage/config" || fail 'Cannot initialize user template.'
for root in "$stage" "$stage/defaults"; do
    if [ "$root" = "$stage" ] && [ -f "$root/config/config.json" ]; then continue; fi
    active_config=$(profile_config "$root/config") || fail 'Unsafe migrated profile.'
    if [ "$active_config" != "$root/config" ]; then
        # A migrated profile is already in the current format. Do not recreate
        # loose files that would unexpectedly override the secondary template.
        /system/bin/sh "$stage/scripts/validate-home-settings.sh" "$active_config/home-network.json" "$stage/bin/yq"
        continue
    fi
    profile=user
    [ "$root" = "$stage" ] || profile=default
    if [ "$profile" = user ] && manifest_empty "$root/config/providers.json" && blank_fragment "$root/config/home-network.json"; then
        # Empty user templates inherit missing fragments at build time. There is
        # no legacy Home profile to migrate if route.json is absent too.
        if blank_fragment "$root/config/route.json"; then continue; fi
    fi
    /system/bin/sh "$mod/scripts/migrate-whisk.sh" "$root/config" "$stage/bin/yq" "$profile"
    /system/bin/sh "$mod/scripts/migrate-final.sh" "$root/config" "$stage/bin/yq"
    destination=/data/adb/sh_singbox_test/providers
    [ "$root" = "$stage" ] || destination=/data/adb/sh_singbox_test/defaults/providers
    if ! manifest_empty "$root/config/providers.json"; then
        /system/bin/sh "$mod/scripts/normalize-provider-paths.sh" \
            "$root/config/providers.json" "$destination" "$stage/bin/yq"
    fi
    /system/bin/sh "$mod/scripts/migrate-home.sh" "$root" "$stage/bin/yq" "$stage/scripts/validate-home-settings.sh"
    /system/bin/sh "$stage/scripts/validate-home-settings.sh" "$root/config/home-network.json" "$stage/bin/yq"
done
for profile in default default-with-providers user; do
    if [ "$profile" = default-with-providers ] && [ -f "$stage/config/config.json" ]; then continue; fi
    arg=--$profile; [ "$profile" != user ] || arg=
    report=$stage/runtime/install-$profile.log
    rc=0
    SH_SINGBOX_BASE="$stage" SH_BUILD_DRY_RUN=1 /system/bin/timeout -s KILL 30 /system/bin/sh "$stage/scripts/build-yq.sh" $arg > "$report" 2>&1 || rc=$?
    [ "$rc" != 78 ] || fail '离线校验触发安全拒绝，升级已取消，保留原安装。'
    if [ "$profile" = user ]; then
        [ "$rc" = 0 ] || fail '用户配置离线校验失败，升级已取消，保留原安装。'
        if grep -Eq '^(WARNING: empty default group blocked|WARNING: user providers invalid)' "$report"; then
            fail '用户配置需要回退，升级已取消，保留原安装。'
        fi
        if grep -Fxq 'Complete config validation failed; trying fragments and subscriptions' "$report"; then
            fail '用户配置需要回退，升级已取消，保留原安装。'
        fi
        receipt_count=$(grep -c '^Candidate checked' "$report" || :)
        [ "$receipt_count" = 1 ] && grep -Eqx 'Candidate checked; dry run, runtime/config[.]json unchanged; provider source: (user|default|setup)' "$report" || fail '用户配置校验回执无效，升级已取消，保留原安装。'
        if [ -f "$stage/config/config.json" ]; then
            grep -Fxq 'Candidate checked; dry run, runtime/config.json unchanged; provider source: user' "$report" || fail '用户配置校验回执无效，升级已取消，保留原安装。'
        fi
    fi
    if [ "$rc" != 0 ] || grep -q '^WARNING: empty default group blocked' "$report"; then
        [ "$profile" != default ] || fail 'Independent defaults failed core or group validation; old installation retained.'
        echo "WARNING: $profile requires fallback. See runtime/install-$profile.log after activation."
    elif grep -q '^Candidate checked; .*provider source: setup$' "$report"; then
        if [ "$profile" = default ]; then echo '⚠️ 请先在 WebUI → 默认模板 → 订阅 中配置兜底节点。'; fi
        if [ "$profile" = user ]; then echo '暂无可用节点，手动启动后将进入初始化模式。'; fi
    elif grep -q '^WARNING:' "$report"; then echo "WARNING: inspect runtime/install-$profile.log after activation."; fi
done
printf 'stopped\n' > "$stage/runtime/status"
printf 'pending: awaiting module activation\n' > "$stage/runtime/hot-install.status"
printf '%s\n' "$token" > "$stage/runtime/install.id"
printf 'staged\n' > "$journal/state"
prepared=1
echo 'Offline validation completed. Data will switch only after module activation.'
