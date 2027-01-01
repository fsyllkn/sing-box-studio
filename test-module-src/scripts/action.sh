#!/system/bin/sh
. "${0%/*}/lifecycle.sh"
# 内部锁定启动标记：脚本自身在此先清空，只有下方继承锁验证全部
# 通过后才置位；环境变量传进来的任何值都到不了这里之后。
core_switch_locked=
allowed || { echo '请先完成安装、启用 Test 并停用原模块。'; exit 1; }
clock; start=$now; deadline=$((start+1800))
if [ "$#" -eq 2 ] && [ "$1" = --start-only ] && [ "$2" = --core-switch-locked ]; then
    # Locked start handed over by the core switch: it keeps the action
    # lock (exclusive) and the BASE lock (shared) and passes them over
    # as fd 9 and fd 7. Verify the inherited descriptors stand on the
    # real files and still hold their locks; never take them again.
    [ -d "$BASE" ] && [ -d "$R" ] && [ ! -L "$BASE" ] && [ ! -L "$R" ] || exit 1
    [ -f "$R/action.lock" ] && [ ! -L "$R/action.lock" ] || exit 1
    [ ! -L "$R/watcher.guard" ] || exit 1
    [ /proc/self/fd/9 -ef "$R/action.lock" ] || exit 1
    [ /proc/self/fd/7 -ef "$BASE" ] || exit 1
    /system/bin/flock -n 0 <&9 || exit 1
    /system/bin/flock -n -s 0 <&7 || exit 1
    allowed || exit 1
    # 仅在继承锁确实取到之后，内部模式才生效。
    core_switch_locked=1
else
    lock_action
fi
service_state
if [ "${1:-}" = --restart-only ] && [ "$service" != on ]; then
    echo '核心未处于运行状态，请刷新总览。'; exit 1
fi
case "$service" in
    off) guard_free || { echo '守护锁尚未释放，请稍后再试。'; exit 1; } ;;
    on|recovering) ;;
    *) echo '服务正在切换或身份未确认，请刷新状态。'; exit 1 ;;
esac
if [ "${1:-}" = --start-only ]; then
    case "$service" in
        on) if [ -n "$core_switch_locked" ]; then
                # 交接的前提是服务已确认停止；仍为 on 意味着有别的
                # 启动抢占了，绝不能冒认成本次启动。
                echo '服务意外仍在运行，锁定启动拒绝冒认本次启动。'; exit 1
            fi
            echo 'Test 已在运行。'; exit 0 ;;
        recovering) echo '守护进程正在恢复服务，请稍后刷新。'; exit 1 ;;
    esac
    [ -z "$(pidof sing-box 2>/dev/null)" ] || { echo '已有其他 sing-box 实例，请先停止。'; exit 1; }
fi
id=$$-$start
build= launch= repair=
finish() {
    rm -f "$R/pending.$id" "$R/result.$id"
    clock; cost=$((now-start))
    publish "$R/action.elapsed" "$cost"
    if [ -n "$repair" ]; then
        publish "$R/action.times" "$cost $build $launch $repair"
        printf '构建与检查 %d.%d 秒 · 启动 %d.%d 秒 · 规则修复 %d.%d 秒\n' "$((build/10))" "$((build%10))" "$((launch/10))" "$((launch%10))" "$((repair/10))" "$((repair%10))"
    else
        rm -f "$R/action.times"
    fi
    printf '本次操作耗时：%d.%d 秒\n' "$((cost/10))" "$((cost%10))"
}
trap finish EXIT
trap 'exit 1' INT HUP TERM
allowed || exit 1
touch "$R/pending.$id" || exit 1
publish "$R/restart" "$id $$ $deadline" || exit 1
/system/bin/sh "$MOD/scripts/service.sh" 6>&- 7>&- 9>&- || exit 1
prev=
while allowed; do
    clock
    if [ -s "$R/result.$id" ]; then
        read -r result pid build launch repair < "$R/result.$id" || exit 1
        case "$result" in
            running) label='用户配置' ;;
            setup) label='初始化模式 · 代理分组已阻断' ;;
            running_default_providers) label='用户配置 + 默认节点（请检查 build.log）' ;;
            fallback) label='默认配置 + 用户节点（请检查 error.log）' ;;
            default) label='完整默认配置（请检查 error.log）' ;;
            *) echo "启动失败：$result，见 $R/error.log"; exit 1 ;;
        esac
        alive "$pid" || { echo '核心启动后已退出。'; exit 1; }
        /system/bin/timeout 6 /system/bin/sh "$MOD/scripts/select-matched.sh" "$BASE" >/dev/null 2>&1 || echo '请在核心面板确认筛选组选择。'
        if [ -n "$core_switch_locked" ]; then
            # 核心切换交接专用：仅锁定模式，在启动成功后用 service_state
            # 复核已启动的身份，只向调用方的专用 fd 6 说一行
            # “supervisor core”。复核不通过或输出失败都退出 1。
            service_state
            [ "$service" = on ] || { echo '启动结果身份不符，锁定启动已拒绝。'; exit 1; }
            [ "$core" = "$pid" ] || { echo '启动结果身份不符，锁定启动已拒绝。'; exit 1; }
            for svc_pid in "$supervisor" "$core"; do
                case "$svc_pid" in ''|*[!0-9]*|0*) echo '启动结果身份不符，锁定启动已拒绝。'; exit 1 ;; esac
                [ "$svc_pid" -gt 1 ] || { echo '启动结果身份不符，锁定启动已拒绝。'; exit 1; }
            done
            [ "$supervisor" != "$core" ] || { echo '启动结果身份不符，锁定启动已拒绝。'; exit 1; }
            printf '%s %s\n' "$supervisor" "$core" >&6 || { echo '启动结果输出失败。'; exit 1; }
        fi
        echo "Sing-box 已启动：$label。PID=$pid"
        if [ "$result" = setup ]; then
            echo '⚠️ 暂无可用节点。请先配置兜底节点，确认可用后再调整用户配置。'
            echo '打开 WebUI → 默认模板 → 订阅，添加节点或订阅后在总览重启核心。'
            echo '如 providers.json 已声明来源，请先补全对应节点，或将清单改为 [] 后使用 WebUI 来源。'
        elif { [ "$result" = running ] || [ "$result" = fallback ]; } && fallback_unset; then
            echo '⚠️ 尚未配置兜底节点。建议在 WebUI → 默认模板 → 订阅 中添加来源。'
        fi
        exit 0
    fi
    [ "$now" -lt "$deadline" ] || { echo '服务操作超时，已取消启动请求。'; exit 1; }
    if [ -s "$R/status" ] && read -r stage < "$R/status" && [ "$stage" != "$prev" ]; then
        [ "$stage" != preparing ] || echo '正在修复故障规则缓存……'
        prev=$stage
    fi
    /system/bin/sleep 0.1
done
echo '模块状态已改变，启动取消。'
exit 1
