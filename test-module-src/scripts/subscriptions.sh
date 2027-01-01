#!/system/bin/sh
# Fixed target RPC. Inventory replies are redacted; only an explicit view
# request may return a bounded local node file to the private WebUI.
set -eu
. "${0%/*}/lifecycle.sh"
. "${0%/*}/subscription-sources.sh"
die() { echo "$*" >&2; exit 1; }
case "${1:-}:$#" in restore-builtin:3|fragment:3|complete:2|install-full:5|toggle-full:3|mirror:2|set-mirror:3|read:2|view:3|begin:2|chunk:5|cancel:3|add:3|edit:3|bind:3|delete:3|update:3) op=$1 ;; *) exit 2 ;; esac
case "$2" in custom) cfg=$BASE/config ;; defaults) cfg=$BASE/defaults/config ;; *) exit 2 ;; esac
YQ=$BASE/bin/yq
store=$cfg/subscriptions
main=$cfg/providers.json
idx=$store/index.json
for dir in "$BASE" "$BASE/defaults" "$R"; do [ -d "$dir" ] && [ ! -L "$dir" ] || exit 1; done
[ ! -L "$cfg" ] && { [ -d "$cfg" ] || { [ "$2" = custom ] && [ ! -e "$cfg" ]; }; } || exit 1
exec 7<"$BASE"
/system/bin/flock -n 0 <&7 || die '操作忙，请稍后重试。'
[ ! -e "$BASE.install-lock" ] && [ ! -e "$cfg/.policy-pending" ] || die '安装或保存中。'
upload() {
    case "$1" in ''|*[!0-9a-f]*) exit 2 ;; esac
    [ "${#1}" = 32 ] || exit 2
    part=$R/.upload-$2-$1
    [ -f "$part" ] && [ ! -L "$part" ] || die '上传已失效，请重试。'
}
uuid() { tr -d '-' < /proc/sys/kernel/random/uuid; }
decode() {
    case "$1" in ''|*[!A-Za-z0-9+/=]*) exit 2 ;; esac
    [ "${#1}" -le 100000 ] || exit 2
    printf %s "$1" | /system/bin/toybox base64 -d
}
case "$op" in
    begin)
        /system/bin/find "$R" -maxdepth 1 -type f -name '.upload-*' -mtime +60m -delete
        token=$(uuid); (set -C; : > "$R/.upload-$2-$token")
        echo "$token"; exit 0 ;;
    cancel) upload "$3" "$2"; rm -f "$part"; exit 0 ;;
    chunk)
        upload "$3" "$2"
        [ "$(stat -c %s "$part")" = "$4" ] || die '上传顺序错误。'
        decode "$5" >> "$part" || exit 1
        [ "$(stat -c %s "$part")" -le 4194304 ] || { rm -f "$part"; die '单个文件最多 4 MiB。'; }
        exit 0 ;;
esac
if [ "$2" = custom ]; then
    full=$cfg/config.json
    parked=$cfg/config.json.disabled
    for f in "$full" "$parked"; do
        [ ! -L "$f" ] && { [ ! -e "$f" ] || [ -f "$f" ]; } || die '完整配置路径异常。'
    done
    SB=$BASE/bin/sing-box
    full_state() {
        full_status=none
        if [ -f "$full" ]; then full_status=active; elif [ -f "$parked" ]; then full_status=paused; fi
        rev=$({ echo "$full_status"; for f in "$full" "$parked"; do if [ -f "$f" ]; then sha256sum < "$f"; fi; done; } | sha256sum | cut -d' ' -f1)
    }
    case "$op" in
        complete|install-full|toggle-full)
            full_state
            if [ "$op" != complete ]; then
                [ "$rev" = "$3" ] || die '完整配置已变更，请重读。'
                if [ "$op" = install-full ]; then
                    upload "$4" "$2"
                    [ "$(stat -c %s "$part")" = "$5" ] || die '上传不完整。'
                    check_complete "$part" || die '完整配置校验失败，请检查 JSON、入站、出站及核心兼容性。'
                    mkdir -p "$cfg"
                    chmod 600 "$part"
                    mv -f "$part" "$full"
                    rm -f "$parked"
                elif [ "$full_status" = active ]; then
                    [ ! -e "$parked" ] || die '停用文件已存在，请先检查。'
                    mv "$full" "$parked"
                elif [ "$full_status" = paused ]; then
                    check_complete "$parked" || die '完整配置校验失败。'
                    mv "$parked" "$full"
                else exit 1; fi
                full_state
            fi
            printf '{"status":"%s","revision":"%s"}\n' "$full_status" "$rev"
            exit 0 ;;
    esac
    full_state
    if [ "$op" = read ]; then
        if [ "$full_status" = active ]; then
            printf '{"complete":{"status":"active","revision":"%s"}}\n' "$rev"
            exit 0
        fi
    fi
    if [ -f "$full" ]; then die '完整配置优先，请先切回散装配置。'; fi
else
    case "$op" in complete|install-full|toggle-full) exit 2 ;; esac
fi
seed_builtin "$cfg" || die '内置模板初始化失败。'
fragments=$(profile_config "$cfg") || exit 1
[ ! -e "$fragments/.policy-pending" ] || die '策略保存中。'
[ ! -L "$store" ] && { [ ! -e "$store" ] || [ -d "$store" ]; } || die '订阅目录异常。'
for path in "$idx" "$main" "$R/config.json"; do
    [ ! -L "$path" ] && { [ ! -e "$path" ] || [ -f "$path" ]; } || die '路径异常。'
done
work=$(mktemp -d "$R/.subscriptions.XXXXXXXX")
trap 'rm -rf "$work"' EXIT
trap 'exit 1' HUP INT TERM
if [ "$op" = mirror ] || [ "$op" = set-mirror ]; then
    mirror=$fragments/rule-mirror.json
    [ ! -L "$mirror" ] && { [ ! -e "$mirror" ] || [ -f "$mirror" ]; } || die '代理配置路径异常。'
    mirror_rev() { { echo "$fragments"; if [ -f "$mirror" ]; then sha256sum < "$mirror"; fi; } | sha256sum | cut -d' ' -f1; }
    if [ "$op" = set-mirror ]; then
        decode "$3" > "$work/request.json"
        REV=$(mirror_rev) "$YQ" ea -p=json -o=json -e 'select(([.] | length == 1) and .revision == strenv(REV) and (.prefix | type == "!!str")) | .prefix' "$work/request.json" > "$work/mirror.json" || die '请重新读取设置。'
        if [ "$(cat "$work/mirror.json")" = '""' ]; then
            rm -f "$mirror"
        else
            rule_mirror "$work/mirror.json" "$YQ" >/dev/null || die '请填写 HTTPS 加速站根地址。'
            mkdir -p "$fragments"
            mv -f "$work/mirror.json" "$mirror"
        fi
    fi
    value=$(rule_mirror "$mirror" "$YQ") || die '规则集代理配置格式错误。'
    printf '{"revision":"%s","prefix":"%s"}\n' "$(mirror_rev)" "$value"
    exit 0
fi
current=$work/current.json
if [ -f "$idx" ]; then cp "$idx" "$current"; else echo '[]' > "$current"; fi
valid_index "$current" "$YQ" || die '订阅清单异常，请检查 index.json。'
mode=primary
if manifest_empty "$main"; then mode=web; fi
bindings=$fragments/web-groups.json
groups=$fragments/groups.json
for f in "$bindings" "$groups"; do
    [ ! -L "$f" ] && { [ ! -e "$f" ] || [ -f "$f" ]; } || die '分组路径异常。'
done
digest() {
    { echo "$2"; sha256sum < "$1"; for f in "$main" "$groups" "$bindings"; do if [ -f "$f" ]; then sha256sum < "$f"; fi; done; } | sha256sum | cut -d ' ' -f 1
}
fragment_digest() {
    {
        echo "$2"; sha256sum < "$1"
        for f in "$main" "$groups" "$bindings" "$fragments/base.json" "$fragments/route.json" \
                 "$fragments/dns.json" "$fragments/home-network.json" "$fragments/include-packages.json" "$fragments/policy.json"; do
            echo "$f"
            if [ -f "$f" ] && [ ! -L "$f" ]; then sha256sum < "$f"; fi
        done
    } | sha256sum | cut -d ' ' -f 1
}
revision=$(digest "$current" "$2")
primary=$work/primary.json
echo '[]' > "$primary"
if [ "$mode" = primary ]; then
    if "$YQ" ea -p=json -o=json -e '([.] | length == 1) and kind == "seq" and length > 0 and
        (map((.tag | type == "!!str") and (.type == "local" or .type == "remote") and
          (.path | test("^/data/adb/sh_singbox(_test(/defaults)?)?/providers/[A-Za-z0-9_.-]+\\.(json|txt|ya?ml)$"))) | all)' "$main" >/dev/null 2>&1; then
        DIR=${cfg%/config}/providers "$YQ" -p=json -o=json 'map(.path = (strenv(DIR) + "/" + (.path | split("/") | .[-1])))' "$main" > "$primary"
    else mode=invalid; fi
fi
reply() {
    catalog=$work/groups.json
    echo '[]' > "$catalog"
    if [ "$mode" = web ] && [ -s "$groups" ]; then
        web_groups "$current" "$groups" "$YQ" > "$catalog" || die '读取分组失败。'
    fi
    running=$work/running.json
    echo '[]' > "$running"
    service_state
    if [ "$service" = on ] && [ -s "$R/config.json" ]; then
        "$YQ" -p=json -o=json '.providers // []' "$R/config.json" > "$running" || exit 1
    fi
    fragment_dir=config/
    if [ "$fragments" = "$store/template" ]; then fragment_dir=config/subscriptions/template/; fi
    template_type=custom
    if [ "$2" = custom ] && [ -d "$BASE/builtin" ]; then
        template_type=modified
        if cmp -s "$fragments/base.json" "$BASE/builtin/base.json" && cmp -s "$fragments/dns.json" "$BASE/builtin/dns.json" &&
           cmp -s "$fragments/route.json" "$BASE/builtin/route.json" && cmp -s "$fragments/groups.json" "$BASE/builtin/groups.json"; then template_type=builtin; fi
    fi
    TEMPLATE_TYPE=$template_type FRAGMENT_DIR=$fragment_dir FRAGMENT_REV=$(fragment_digest "$current" "$2") FULL_STATUS=${full_status:-none} FULL_REV=${rev:-} REV=$(digest "$current" "$2") MODE=$mode MAIN=$primary CAT=$catalog RUN=$running STORE=$store "$YQ" -p=json -o=json -I=0 '
      load(strenv(RUN)) as $run |
      {"templateType":strenv(TEMPLATE_TYPE),"fragmentDir":strenv(FRAGMENT_DIR),"fragmentRevision":strenv(FRAGMENT_REV),"revision":strenv(REV),"mode":strenv(MODE),"complete":{"status":strenv(FULL_STATUS),"revision":strenv(FULL_REV)},
       "groups":(load(strenv(CAT)) | map(select(has("sources")) | {"tag":.tag,"sources":.sources,"include":(.include // ""),"exclude":(.exclude // "")})),
       "items":map(. as $item | .loaded = ([$run[] | select(
         ([.tag, $item.tag] | unique | length == 1) and .path == (strenv(STORE) + "/" + $item.file) and
         ((.type == "local" and ($item | has("url") | not)) or
          (.type == "remote" and ($item | has("url")) and has("url") and ([.url, $item.url] | unique | length == 1))))] | length > 0) |
         .enabled = (.options.enabled != false) | del(.url) | del(.options)),
       "primary":(load(strenv(MAIN)) | map({"tag":.tag,"type":.type,"enabled":(.enabled != false),"interval":(.update_interval // "")}))}' "$current"
}
if [ "$op" = read ]; then reply "$@"; exit 0; fi
request=$work/request.json
decode "$3" > "$work/raw.json"
"$YQ" -p=json -o=json '.' "$work/raw.json" > "$request"
REV=$revision "$YQ" ea -p=json -e '([.] | length == 1) and kind == "map" and (keys | length == (unique | length)) and .revision == strenv(REV)' "$request" >/dev/null 2>&1 || die '配置有变，请重新读取订阅。'
get() { "$YQ" -p=json -r -o=y "$1" "$request" 2>/dev/null; }
next=$work/next.json
if [ "$op" = restore-builtin ]; then
    [ "$2" = custom ] && [ -d "$BASE/builtin" ] && [ ! -L "$BASE/builtin" ] || exit 2
    [ "$(get '.fragmentRevision')" = "$(fragment_digest "$current" "$2")" ] || die '模板已变化，请重读配置。'
    [ ! -e "$fragments/.home-settings-lock" ] && [ ! -e "$fragments/.app-whitelist-lock" ] || die '正在编辑模板。'
    for n in base dns route groups; do
        [ -f "$BASE/builtin/$n.json" ] && [ ! -L "$BASE/builtin/$n.json" ] || exit 1
        [ -f "$fragments/$n.json" ] && [ ! -L "$fragments/$n.json" ] || die '当前模板不完整，无法安全备份。'
        cp "$BASE/builtin/$n.json" "$work/$n.json"
    done
    SH_SINGBOX_BASE="$BASE" SH_RESTORE_BUILTIN=1 SH_POLICY_LOCKED=1 SH_BUILD_DRY_RUN=1 /system/bin/timeout -s KILL 25 /system/bin/sh "$MOD/scripts/build-yq.sh" > "$work/check" 2>&1 || die '内置模板与当前配置不兼容，未替换。'
    [ ! -L "$BASE/template-backups" ] || exit 1
    mkdir -p "$BASE/template-backups"
    backup=$(mktemp -d "$BASE/template-backups/template.XXXXXXXX")
    for n in base dns route groups; do cp "$fragments/$n.json" "$backup/$n.json"; done
    if [ -f "$bindings" ]; then cp "$bindings" "$backup/web-groups.json"; fi
    rollback() {
        for n in base dns route groups web-groups; do
            if [ -f "$backup/$n.json" ]; then cp "$backup/$n.json" "$fragments/$n.json"; fi
        done
    }
    trap 'rollback; rm -rf "$work"' EXIT
    for n in base dns route groups; do mv -f "$work/$n.json" "$fragments/$n.json"; done
    rm -f "$bindings"
    [ ! -L "$fragments/.builtin-v1" ] || exit 1
    touch "$fragments/.builtin-v1"
    trap 'rm -rf "$work"' EXIT
    echo '{"saved":true}'; exit 0
fi
if [ "$op" = fragment ]; then
    [ "$2" = custom ] || exit 2
    [ "$(get '.fragmentRevision')" = "$(fragment_digest "$current" "$2")" ] || die '模板已变更，请重读配置。'
    name=$(get '.name')
    case "$name" in providers.json|base.json|route.json|dns.json|groups.json|include-packages.json|policy.json|home-network.json) ;; *) die '不支持的散装文件名。' ;; esac
    upload "$(get '.token')" "$2"
    [ "$(stat -c %s "$part")" = "$(get '.size')" ] || die '上传不完整。'
    dst=$fragments/$name
    if [ "$name" = providers.json ]; then dst=$main; fi
    [ ! -L "$dst" ] && { [ ! -e "$dst" ] || [ -f "$dst" ]; } || exit 1
    "$YQ" ea -p=json -o=json -e '([.] | length == 1) and (kind == "seq" or kind == "map")' "$part" >/dev/null 2>&1 || die '散装 JSON 格式错误。'
    SH_SINGBOX_BASE="$BASE" SH_FRAGMENT_FILE="$name" SH_FRAGMENT_PATH="$part" SH_POLICY_LOCKED=1 SH_BUILD_DRY_RUN=1 /system/bin/timeout -s KILL 25 /system/bin/sh "$MOD/scripts/build-yq.sh" > "$work/check" 2>&1 || die '散装配置与当前模板或来源校验失败，原文件未变。'
    if grep -Fxq 'WARNING: setup mode; configure fallback nodes first' "$work/check" &&
       grep -Fxq 'Candidate checked; dry run, runtime/config.json unchanged; provider source: setup' "$work/check"; then
        die '当前没有可用节点来源，请先添加订阅或导入本地节点，再导入散件。原文件未变。'
    fi
    if grep -q '^WARNING:' "$work/check"; then die '构建需要回退或存在警告，未覆盖散装文件。'; fi
    mkdir -p "${dst%/*}"
    chmod 600 "$part"
    mv -f "$part" "$dst"
    echo '{"saved":true}'; exit 0
fi
if [ "$op" = view ]; then
    # Resolve only entries in this template's inventory, never a client path.
    if [ "$(get '.primary')" = true ]; then
        [ "$mode" = primary ] || die '自定义配置不可用，请重新读取。'
        file=$(TAG=$(get '.tag') "$YQ" -p=json -r -e '
          [.[] | select(([.tag, strenv(TAG)] | unique | length == 1) and .type == "local")] |
          select(length == 1) | .[0].path' "$primary") || die '本地配置不存在。'
        dir=${cfg%/config}/providers
    else
        name=$(FILE=$(get '.file') "$YQ" -p=json -r -e '
          [.[] | select(.file == strenv(FILE) and (has("url") | not))] |
          select(length == 1) | .[0].file' "$current") || die '本地配置不存在。'
        dir=$store
        file=$dir/$name
    fi
    [ ! -L "$dir" ] && [ -d "$dir" ] && [ ! -L "$file" ] && [ -f "$file" ] || die '配置文件缺失或路径异常。'
    [ "$(stat -c %s "$file")" -le 4194304 ] || die '文件超过 4 MiB，无法在此查看。'
    # Base64 keeps node text out of shell syntax, logs and JSON interpolation.
    printf '{"content":"'
    /system/bin/toybox base64 < "$file" | tr -d '\r\n'
    printf '"}\n'
    exit 0
fi
if [ "$op" = update ]; then
    service_state
    [ "$service" = on ] && [ -f "$R/config.json" ] && [ -s "$R/config.json" ] || die '请先启动 Test 并应用配置。'
    if [ "$mode" = web ]; then
        web_sources "$cfg" "$primary" "$YQ" || exit 1
    fi
    runtime=$R/config.json
    # Fixed diagnostic codes for the log page; never URLs, secrets or raw stderr.
    # Refuse symlinks and non-regular files before appending; logging is best-effort.
    log_error() {
        if [ ! -L "$R/error.log" ] && { [ ! -e "$R/error.log" ] || [ -f "$R/error.log" ]; }; then
            printf 'provider update failed: %s\n' "$1" >> "$R/error.log" 2>/dev/null || :
        fi
    }
    # Match all of tag, URL and resolved cache path, even in mixed fallback mode.
    tag=$(TAG=$(get '.tag') RUNTIME=$runtime "$YQ" -p=json -r -e -o=y '
      [ .[] | select(.type == "remote" and .enabled != false and ([.tag, strenv(TAG)] | unique | length == 1)) ] |
      select(length == 1) | .[0] as $p |
      load(strenv(RUNTIME)).providers[] | select(.type == "remote" and ([.tag, $p.tag] | unique | length == 1) and ([.url, $p.url] | unique | length == 1) and .path == $p.path) |
      .tag | select(. != "." and . != ".." and (test("[/\x00-\x1f\x7f]") | not)) | @uri | sub("[+]","%20")' "$primary" 2>/dev/null) || { log_error 'not loaded'; die '该订阅未加载，请核对模板并在总览重启核心。'; }
    controller=$("$YQ" -p=json -r -e -o=y '.experimental.clash_api.external_controller | select(type == "!!str")' "$runtime" 2>/dev/null) || { log_error 'bad controller'; die '控制器未在本机监听。'; }
    case "${controller%:*}" in 127.0.0.1|0.0.0.0|localhost|'') host=127.0.0.1 ;; '[::]'|'[::1]') host='[::1]' ;; *) log_error 'bad controller'; die '控制器未在本机监听。' ;; esac
    port=${controller##*:}
    { [ "$port" -gt 0 ] && [ "$port" -le 65535 ]; } 2>/dev/null || { log_error 'bad controller'; die '控制器地址无效，请在总览重启核心。'; }
    # The total window stays below the WebUI bridge timeout; connect attempts on
    # the loopback controller are either refused at once or never needed.
    total=20
    if ! "$YQ" -p=json -r -e -o=y '(.experimental.clash_api.secret // "") | select(test("[\x00-\x1f\x7f]") | not) | "Authorization: Bearer " + .' "$runtime" > "$work/auth" 2>/dev/null; then
        log_error 'bad secret'
        die '更新失败：控制器密钥配置无效。'
    fi
    rc=0
    code=$(/system/bin/curl -q -gs --noproxy '*' --connect-timeout 2 --max-time "$total" -o /dev/null -w '%{http_code}' -H "@$work/auth" -X PUT "http://$host:$port/providers/proxies/$tag" 2>/dev/null) || rc=$?
    if [ "$rc" != 0 ]; then
        case "$rc" in
            7) log_error 'connect refused'; die '更新失败：控制器拒绝连接，核心可能未在运行。' ;;
            28) log_error 'timeout'; die "更新失败：等待控制器响应超时（${total}s）。" ;;
            6) log_error 'not found'; die '更新失败：控制器地址无法解析。' ;;
            *) log_error 'connect error'; die '更新失败：无法连接控制器。' ;;
        esac
    fi
    case "$code" in
        200|204) echo '{}' ;;
        401|403) log_error 'auth rejected'; die '更新失败：控制器鉴权失败。' ;;
        404) log_error 'not loaded'; die '核心没有该订阅（HTTP 404），请核对模板并在总览重启核心。' ;;
        *) log_error "http $code"; die "核心更新失败（HTTP $code）。" ;;
    esac
    exit 0
fi
if [ "$op" = bind ]; then
    [ "$mode" = web ] && [ -s "$groups" ] || die '请先启用订阅页模板。'
    TAG=$(get '.tag') "$YQ" -p=json -o=json -e '[.[] | select(([.tag, strenv(TAG)] | unique | length == 1) and (has("providers") or has("sources")))] | length == 1' "$groups" >/dev/null || die '分组不存在。'
    IDX=$current "$YQ" -p=json -o=json -e '
      [load(strenv(IDX))[].tag] as $tags |
      .sources | select(. == "all" or kind == "seq") | select(length > 0) |
      select(. == "all") // (select(kind == "seq") | select(length == (unique | length)) |
        map(. as $v | ([$tags[] | select([., $v] | unique | length == 1)] | length == 1)) | all)' "$request" >/dev/null || die '请选择有效的来源。'
    if [ -f "$bindings" ]; then cp "$bindings" "$next"; else echo '{}' > "$next"; fi
    case "$(get '.tag')" in
        🇨🇦cahome|🏠home-lan)
            "$YQ" -p=json -o=json -e '
              (.sources | kind == "seq") and (.include | type == "!!str" and length > 0) and
              ([.include,.exclude] | map(type == "!!str" and length <= 512 and (test("[\x00-\x1f]") | not)) | all) and
              ([.include,.exclude] | map(. as $re | (("" | test($re)) | type == "!!bool")) | all)
            ' "$request" >/dev/null 2>&1 || die '请选择可信来源，填写有效的包含和排除正则（最多 512 字符）。'
            REQ=$request "$YQ" -p=json -o=json -i 'load(strenv(REQ)) as $r | .[$r.tag] = {"sources":$r.sources,"include":$r.include,"exclude":$r.exclude}' "$next" ;;
        *) REQ=$request "$YQ" -p=json -o=json -i 'load(strenv(REQ)) as $r | .[$r.tag] = $r.sources' "$next" ;;
    esac
    cp "$next" "$work/web-groups.json"
    web_groups "$current" "$groups" "$YQ" "$work" > /dev/null || die '分组来源无效。'
    mv -f "$next" "$bindings"
    reply "$@"; exit 0
fi
if [ "$op" = delete ] || [ "$op" = edit ]; then
    file=$(get '.file')
    tag=$(FILE=$file "$YQ" -p=json -r -e '.[] | select(.file == strenv(FILE)) | .tag' "$current") || die '来源不存在。'
    if [ "$op" = edit ]; then
        "$YQ" -p=json -o=json -e '(.enabled | type == "!!bool") and (.url | type == "!!str")' "$request" >/dev/null || die '来源设置无效。'
        NEWFILE=$(uuid).cache REQ=$request "$YQ" -p=json -o=json '
          load(strenv(REQ)) as $r | map((select(.file == $r.file) |
            .options.enabled = $r.enabled |
            (select(has("url")) | .update_interval = $r.interval |
              (select($r.url != "" and ([$r.url, .url] | unique | length == 2)) | .url = $r.url | .file = strenv(NEWFILE)) // .) // .) // .)' "$current" > "$next"
        valid_index "$next" "$YQ" || die '请检查网址、更新周期及启用状态。'
        if [ "$(get '.enabled')" = true ]; then
            mv -f "$next" "$idx"; current=$idx; reply "$@"; exit 0
        fi
    else
        FILE=$file "$YQ" -p=json -o=json -e 'select(map(.file == strenv(FILE)) | any) | map(select(.file != strenv(FILE)))' "$current" > "$next" 2>/dev/null || die '来源已不存在。'
    fi
    if [ "$mode" = web ]; then
        for check in policy home-network; do
            src=$fragments/$check.json
            blank_fragment "$src" && continue
            [ -f "$src" ] && [ ! -L "$src" ] && TAG=$tag "$YQ" -p=json -e '[(.groups[]?,.routes[]?,.builtins[]?) | .sources | select(kind == "seq") | .[] | select([., strenv(TAG)] | unique | length == 1)] | length == 0' "$src" >/dev/null 2>&1 || die '请先解除分组或回家路由引用。'
        done
    fi
else
    ext=$(get '.format')
    case "$ext" in cache|txt|json|yaml|yml) ;; *) die '格式不支持。' ;; esac
    file=$(uuid).$ext
    FILE=$file REQ=$request "$YQ" -p=json -o=json 'load(strenv(REQ)) as $r |
      . += [($r | (select(.format == "cache") | {"tag":.tag,"file":strenv(FILE),"url":.url,"update_interval":.interval}) //
        {"tag":.tag,"file":strenv(FILE)})]' "$current" > "$next"
    valid_index "$next" "$YQ" || die '请检查来源名、重复项、订阅 URL 和更新周期（最多 128 个来源）。'
    if [ "$ext" != cache ]; then
        upload "$(get '.token')" "$2"
        [ "$(stat -c %s "$part")" = "$(get '.size')" ] && [ -s "$part" ] || die '文件不完整。'
        /system/bin/timeout -s KILL 12 /system/bin/sh "${0%/*}/import-nodes.sh" "$part" "$ext" "$YQ" "$work/nodes" 2>/dev/null || die '节点格式无效，请检查 YAML proxies、JSON outbounds 或逐行分享链接。'
    fi
fi
[ ! -e "$BASE.install-lock" ] || exit 1
mkdir -p "$store"; chmod 700 "$store"
if [ "$op" = add ] && [ "$ext" != cache ]; then
    [ ! -e "$store/$file" ] && [ ! -L "$store/$file" ] || exit 1
    mv "$work/nodes" "$store/$file"
    rm -f "$part"
fi
mv -f "$next" "$idx"
if [ "$op" = delete ]; then rm -f "$store/$file"; fi
current=$idx
reply "$@"
