#!/system/bin/sh
# WebUI start and restart share the locked build and launch path.
. "${0%/*}/lifecycle.sh"
[ "$#" = 1 ] || exit 2
# Raw read-only log tail for debugging: only the fixed log names of the runtime
# directory, byte-capped, never a symlink or directory. The byte cap can cut the
# first line in half, so that one line is dropped instead of shown truncated;
# control characters are stripped so they cannot corrupt the raw view. Empty or
# missing files are skipped quietly.
raw_tail() { # $1 = fixed log name, $2 = content byte cap
    path=$R/$1.log
    [ -f "$path" ] && [ ! -L "$path" ] || return 0
    [ -s "$path" ] || return 0
    printf '=== %s.log ===\n' "$1"
    cap_cut=0
    [ "$(wc -c < "$path")" -gt "$2" ] && cap_cut=1
    # awk print appends a newline when the tail ends mid-line, so one byte of
    # the cap is reserved for it by the callers to keep totals exact.
    tail -c "$2" "$path" | /system/bin/awk -v skip="$cap_cut" '
      NR == 1 && skip { next }
      { gsub(/[[:cntrl:]]/, ""); print }'
}
case "$1" in
    logs)
        [ -d "$R" ] && [ ! -L "$R" ] || exit 1
        # Keep only recognized diagnostic text; never pass arbitrary log arguments to the UI.
        for name in watcher build fallback-build default-build rule-prepare error core; do
            path=$R/$name.log
            [ -f "$path" ] && [ ! -L "$path" ] && [ -s "$path" ] || continue
            tail -c 65536 "$path" | /system/bin/awk -v src="$name" '
              BEGIN {
                reason["missing"]="文件缺失或路径不安全"; reason["provider"]="来源校验失败，请检查类型、路径、地址、启用状态及节点文件"
                reason["duplicate"]="重复的 JSON 键"; reason["colon"]="键名后缺少冒号"; reason["comma"]="缺少逗号或结束括号"
                reason["trailing"]="结束括号前多了逗号"; reason["bracket"]="括号不匹配"; reason["key"]="键名必须使用双引号"
                reason["quote"]="字符串缺少结束引号"; reason["escape"]="非法转义"; reason["control"]="字符串含未转义控制字符"
                reason["value"]="缺少值或值格式错误"; reason["extra"]="根元素后存在多余内容"; reason["eof"]="文件为空或内容未结束"
                reason["array"]="根元素必须是数组"; reason["object"]="根元素必须是对象"; reason["depth"]="嵌套过深"
                reason["type"]="字段类型错误"; reason["unknown"]="核心不支持该字段"; reason["tag"]="标签重复或为空"
                # Fixed diagnostic event codes from subscriptions.sh; the only
                # free field is a numeric HTTP status. No tags, URLs or secrets.
                ulabel["connect refused"]="控制器拒绝连接"; ulabel["timeout"]="等待控制器响应超时"
                ulabel["not found"]="控制器地址无法解析"; ulabel["auth rejected"]="控制器鉴权失败"
                ulabel["not loaded"]="核心没有该订阅"; ulabel["connect error"]="无法连接控制器"
                ulabel["bad controller"]="运行配置缺少有效的控制器地址"; ulabel["bad secret"]="控制器密钥配置无效"
                uhint["connect refused"]="核心可能未在运行，请到总览启动或重启核心。"
                uhint["timeout"]="请稍后重试；持续失败请检查节点网络。"
                uhint["not found"]="运行配置缺少控制器地址，请在总览重启核心。"
                uhint["auth rejected"]="配置中的 Clash API 密钥与核心不一致，请重新保存配置。"
                uhint["not loaded"]="请核对模板与运行配置，并在总览重启核心。"
                uhint["connect error"]="控制器未在本机监听，请在总览重启核心。"
                uhint["bad controller"]="运行配置缺少本机控制器地址或端口无效，请在总览重启核心。"
                uhint["bad secret"]="配置中的 Clash API 密钥含非法字符，请重新保存配置。"
                uhint["http"]="核心拒绝本次更新，请结合下方内核日志定位。"
              }
              src=="error" && /^provider update failed: [a-z]+( [a-z]+| [0-9][0-9][0-9])?$/ {
                code=$0; sub(/^provider update failed: /,"",code)
                if (code in ulabel) { print src ".log · ERROR · 订阅更新失败 · " ulabel[code] "  ↳ 解释：" uhint[code]; next }
                if (code ~ /^http [0-9][0-9][0-9]$/) { print src ".log · ERROR · 订阅更新失败 · 核心返回 HTTP " substr(code,6) "  ↳ 解释：" uhint["http"]; next }
                next
              }
              $1=="CONFIG_DIAG" && src ~ /build$/ && NF==4 && $2 ~ /^((defaults\/)?config\/(subscriptions\/template\/)?(config|base|route|dns|groups|providers|home-network|policy|include-packages)\.json|generated\.json)$/ && $3 ~ /^[0-9]+:[0-9]+$/ && ($4 in reason) {
                if (!printed[$0]++) {
                    split($3,loc,":"); print ($2=="generated.json" ? "生成配置（非原文件）" : $2) (loc[1]>0 ? " 第" loc[1] "行第" loc[2] "列" : "") " · " reason[$4]
                }
                next
              }
              src=="watcher" {
                if (NF==3 && $1 ~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/ && $2 ~ /^[0-9][0-9]:[0-9][0-9]:[0-9][0-9]$/ &&
                    $3 ~ /^(try_(user|fallback|default)|build_failed_(user|fallback|default)|nodes_(user|default|setup)|building|starting|preparing|running|running_default_providers|fallback|default|setup|error|exited|stopped|readiness_timeout|cgroup_error|supervisor_cgroup_failed|invalid_primary|blocked|launch_failed|repair_failed)$/) print $1,$2,$3
                next
              }
              src=="core" {
                # Match the severity field only. DEBUG DNS replies contain NOERROR.
                level=$1
                stamp=""
                if ($1 ~ /^[+-][0-9]+$/ && $2 ~ /^[0-9]+-[0-9]+-[0-9]+$/ && $3 ~ /^[0-9]+:[0-9]+:[0-9.]+$/) { level=$4; stamp=$2 " " $3 " " }
                if (level !~ /^(ERROR|WARN|FATAL|PANIC)(\[[^]]*\])?$/) next
              }
              { line=tolower($0); msg=""; detail=""
                severity=(src=="core" ? level : (line ~ /warn/ ? "WARN" : "ERROR"))
                sub(/\[.*/,"",severity)
                if (src=="core" && line ~ /inbound\/ebpf/ && match(line,/android packages \[[^]]+\] share uid [0-9]+; ebpf uid policy applies to all of them/)) {
                  packages=substr(line,RSTART,RLENGTH)
                  uid=packages; sub(/^.*\] share uid /,"",uid); sub(/;.*/,"",uid)
                  sub(/^android packages \[/,"",packages); sub(/\].*/,"",packages)
                  n=split(packages,parts,/[, ]+/)
                  if (!(uid in groups)) groups[uid]=++groupCount
                  detail="inbound/ebpf: Android packages [" n " 个包] share UID [组 " groups[uid] "]; eBPF UID policy applies to all of them"
                  msg="同组应用共享 UID，eBPF 无法单独区分。选择其中一个应用时，策略也会作用于同组其他应用。"
                }
                else if (match(line,/yq default output is now .auto. \(based on the filename extension\)/)) {
                  msg="yq 提示输出格式改为自动选择，当前沿用兼容格式；这条提示本身不代表构建失败。"
                }
                else if (match(line,/missing or empty local provider/)) msg="本地来源文件缺失或为空，请重新导入。"
                else if (match(line,/duplicate provider tag/)) msg="来源重名，构建时已临时改名，请检查来源标签。"
                else if (match(line,/user providers invalid; using independent default providers/)) msg="用户来源无效，已回退到独立默认来源。"
                else if (match(line,/setup mode; configure fallback nodes first/)) msg="尚未配置可用来源，请先添加节点。"
                else if (match(line,/unmatched template group blocked|empty default group blocked/)) msg="分组没有可用来源，已阻断该组流量，请检查绑定和筛选。"
                else if (match(line,/connection reset by peer/)) msg="对端重置了连接，频繁出现时请检查节点及网络。"
                else if (match(line,/network is unreachable|no route to host/)) msg="目标网络不可达，请检查网络连接和路由。"
                else if (match(line,/context canceled/)) msg="请求被取消，切换网络或关闭连接时可能出现。"
                else if (match(line,/i\/o timeout|context deadline exceeded/)) msg="等待响应超时，请检查网络或上游服务。"
                else if (match(line,/deprecated/)) msg="配置使用了即将弃用的功能，请检查核心版本的迁移说明。"
                else if (src=="core" && line ~ /inbound\/ebpf/ && match(line,/package.*not found/)) { detail="inbound/ebpf: package not found"; msg="eBPF 未找到配置中的应用，安装后请重启核心" }
                else if (match(line,/address already in use/)) msg="端口已被占用"
                else if (match(line,/permission denied|operation not permitted/)) msg="权限不足"
                else if (match(line,/complete config validation failed/)) msg="完整配置校验失败，尝试散装配置与订阅来源"
                else if (match(line,/invalid subscription inventory/)) msg="订阅清单格式异常"
                else if (match(line,/missing imported node file/)) msg="缺少本地节点文件"
                else if (match(line,/missing or unsafe/)) msg="模板文件缺失或路径异常"
                else if (match(line,/invalid json|duplicate json/)) msg="JSON 格式或重复键错误"
                else if (match(line,/invalid template/)) msg="模板结构、标签或应用包名异常"
                else if (match(line,/no usable fallback|invalid default providers/)) msg="无可用默认节点"
                else if (match(line,/detour to an empty direct outbound/)) msg="规则集或订阅下载经空直连出站（旧模板残留），重新保存配置即按直连下载。"
                else if (match(line,/certificate|tls handshake/)) msg="TLS 证书或握手异常"
                else if (match(line,/no such host|dns lookup/)) msg="域名解析失败"
                else if (match(line,/timeout|timed out/)) msg="操作超时"
                else if (match(line,/connection refused/)) msg="连接被拒绝"
                else if (match(line,/unexpected status: 404/)) msg="下载返回 404，规则集或订阅地址可能已失效"
                else if (line ~ /error|fail|fatal|invalid|warn/ && match(line,/rule-set|rule set/)) msg="规则集异常"
                else if (src=="core" && level ~ /^(WARN|ERROR)/ && match(line,/zero chunk has trailing data/)) msg="下载连接关闭：结束分块后仍有数据"
                else if (src=="core" && level ~ /^(WARN|ERROR)/ && match(line,/software caused connection abort/)) msg="连接中断，可能与网络切换有关"
                else if (src=="core" || line ~ /warn|fatal|panic|error|failed|invalid/) {
                  # Unknown messages: retain diagnostic vocabulary, not names, tokens or addresses.
                  for (i=1;i<=NF && length(detail)<150;i++) {
                    word=tolower($i); sub(/:$/,"",word)
                    if (word ~ /^(dns|router|network|connection|outbound|inbound|provider|proxy|tcp|udp|tls|quic|http|https|dial|read|write|listen|lookup|exchange|download|upload|start|load|parse|connect|failed|failure|invalid|closed|unexpected|unknown|unsupported|eof|broken|pipe|not|found|available|empty|missing|file|config|configuration|cache|update|server|client|response|request|handshake|authentication|rejected|blocked|fallback|limit|reached|exceeded|buffer|size|version|format|protocol|mismatch|unavailable|expired|refused|canceled|reset|retry|retrying)$/) detail=detail (detail=="" ? "" : " ") word
                  }
                  if (detail=="") detail="[未识别的日志内容已隐藏]"
                  msg=(severity=="WARN" ? "未识别的警告，不一定影响运行；请结合启动状态判断。" : "未识别的错误，请结合相邻事件和启动状态定位。")
                }
                if (msg!="") {
                  if (detail=="") detail=substr($0,RSTART,RLENGTH)
                  key=severity " · " detail "  ↳ 解释：" msg
                  counts[key]++; last[key]=NR; latest[key]=stamp; entries[NR]=key
                }
              }
              END {for (i=1;i<=NR;i++) if (i in entries) {
                k=entries[i]; if (last[k]==i) print src ".log · " latest[k] k (counts[k]>1 ? " ×" counts[k] : "")
              }}' | tail -100
        done
        exit 0 ;;
    logs-raw-core)
        [ -d "$R" ] && [ ! -L "$R" ] || exit 1
        raw_tail core 65518  # 64 KiB total: 17-byte header, 1 byte for a final newline
        exit 0 ;;
    logs-raw-module)
        [ -d "$R" ] && [ ! -L "$R" ] || exit 1
        # The six service logs the sanitized view reads, each capped at 10 KiB
        # of content (plus its header, plus the final newline): all six together
        # stay well under the 64 KiB total.
        for name in watcher build fallback-build default-build rule-prepare error; do
            raw_tail "$name" 10239
        done
        exit 0 ;;
    state|snapshot)
        # snapshot keeps the Go protocol unchanged and is a pure read. Only state
        # repairs the stopped marker and adds the overview-only policy hint.
        service_state
        if [ "$1" = state ] && [ "$service" = off ]; then
            sync_stopped >/dev/null 2>&1 || :
            service_state
        fi
        printf '%s ' "$service"
        summary=$(/system/bin/sh "$MOD/scripts/app-whitelist.sh" status) || exit 1
        printf '%s' "$summary"
        if [ -e "$BASE/config/config.json" ] || [ -L "$BASE/config/config.json" ]; then printf ' selected=complete'; fi
        if [ "$service" = on ]; then
            case "$status" in running|fallback) if fallback_unset; then printf ' fallback=empty'; fi ;; esac
            if [ -f "$R/config.json" ] && [ ! -L "$R/config.json" ]; then
                api=$("$BASE/bin/yq" -p=json -r '.experimental.clash_api.external_controller // ""' "$R/config.json" 2>/dev/null)
                source_info=$("$BASE/bin/yq" -p=json -r '[.providers[]?] | select(length > 0) |
                  [(map(.path | contains("/subscriptions/")) | all), length] | join(":")' "$R/config.json" 2>/dev/null)
                if [ -f "$R/.complete-mode" ]; then printf ' source=complete'; else
                case "$source_info" in true:*) printf ' source=web:%s' "${source_info#*:}" ;; false:*) printf ' source=primary:%s' "${source_info#*:}" ;; esac
                case "$1:$status" in state:running|state:running_default_providers)
                    if [ -f "$R/.policy-origin" ] && [ ! -L "$R/.policy-origin" ]; then
                        if digest=$(sha256sum 2>/dev/null < "$R/config.json"); then
                            digest=${digest%% *}
                            case "$digest" in ''|*[!0-9a-f]*) ;; *)
                                if [ "${#digest}" = 64 ]; then
                                    if printf 'builtin %s\n' "$digest" | /system/bin/cmp -s - "$R/.policy-origin" 2>/dev/null; then
                                        printf ' policy=builtin'
                                    elif printf 'user %s\n' "$digest" | /system/bin/cmp -s - "$R/.policy-origin" 2>/dev/null; then
                                        printf ' policy=user'
                                    fi
                                fi ;;
                            esac
                        fi
                    fi ;;
                esac
                fi
                case "${api%:*}" in
                    localhost|127.0.0.1|0.0.0.0|'[::]'|'[::1]'|'')
                        port=${api##*:}
                        case "$port" in ''|*[!0-9]*|??????*) ;; *) printf ' panel=%s' "$port" ;; esac ;;
                esac
            fi
        fi
        echo; exit 0 ;;
    start) exec /system/bin/sh "$MOD/scripts/action.sh" --start-only ;;
    restart) exec /system/bin/sh "$MOD/scripts/action.sh" --restart-only ;;
    stop) ;;
    *) exit 2 ;;
esac
lock_action
service_state
case "$service" in
    off) guard_free && exit 0; echo '守护进程正在切换，请稍后刷新。'; exit 1 ;;
    on|recovering|stopping) ;;
    *) echo '无法确认 Test 进程身份，请刷新状态。'; exit 1 ;;
esac
# Address only this watcher. Its normal EXIT trap reaps the core and log reader.
publish "$R/stop.$supervisor" stop || exit 1
clock; end=$((now+100))
while :; do
    if ! alive "$supervisor" && ! alive "$core" && guard_free; then
        if [ ! -e "$R/core.pid" ] && [ ! -e "$R/watcher.lock/pid" ] && [ "$(cat "$R/status")" = stopped ]; then
            rm -f "$R/stop.$supervisor"
            echo 'Test 已停止。'; exit 0
        fi
        break
    fi
    clock; [ "$now" -lt "$end" ] || break
    /system/bin/sleep 0.1
done
echo '未确认守护进程与核心已退出，请刷新状态。'; exit 1
