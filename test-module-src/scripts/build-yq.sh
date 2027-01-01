#!/system/bin/sh
# Build a candidate from fragmented JSON, retaining an independent fallback.
set -eu
umask 077

BASE=${SH_SINGBOX_BASE:-/data/adb/sh_singbox_test}
YQ=${SH_SINGBOX_YQ:-"$BASE/bin/yq"}
SB=${SH_SINGBOX_BIN:-"$BASE/bin/sing-box"}
SCRIPT_DIR=${0%/*}
[ "$SCRIPT_DIR" != "$0" ] || SCRIPT_DIR=.
. "$SCRIPT_DIR/subscription-sources.sh"
case "${1:-}" in
    '') CONFIG="$BASE/config"; PROVIDERS="$BASE/providers"; default_mode=0; provider_source=user ;;
    --default-with-providers) CONFIG="$BASE/defaults/config"; PROVIDERS="$BASE/providers"; default_mode=0; provider_source=user ;;
    --default) CONFIG="$BASE/defaults/config"; PROVIDERS="$BASE/defaults/providers"; default_mode=1; provider_source=default ;;
    *) echo 'usage: build-yq.sh [--default-with-providers|--default]' >&2; exit 2 ;;
esac
case "${SH_BUILD_DRY_RUN:-0}" in 0|1) ;; *) echo 'SH_BUILD_DRY_RUN must be 0 or 1' >&2; exit 2 ;; esac
SH_BUILD_DRY_RUN=${SH_BUILD_DRY_RUN:-0}
[ -x "$YQ" ] || { echo "Missing executable yq: $YQ" >&2; exit 1; }
[ -x "$SB" ] || { echo "Missing executable sing-box: $SB" >&2; exit 1; }
case "$("$YQ" --version 2>/dev/null)" in
    *'github.com/mikefarah/yq/'*'version v4.'*) ;;
    *) echo 'Requires mikefarah/yq v4' >&2; exit 1 ;;
esac
for dir in "$BASE" "$BASE/runtime" "$BASE/config" "$BASE/defaults" "$BASE/defaults/config"; do
    [ ! -L "$dir" ] || { echo 'Unsafe template directory' >&2; exit 1; }
done
[ -d "$BASE/runtime" ] || { echo 'Runtime directory missing' >&2; exit 1; }
[ -d "$BASE/defaults/config" ] || { echo 'Missing independent default config' >&2; exit 1; }

# Missing user fragments inherit defaults. A present but broken non-provider
# fragment fails the user build; watcher retries all default non-provider
# fragments with the validated user providers before a full default fallback.
input=$(mktemp -d "$BASE/runtime/.yq-input.XXXXXXXX") || exit 1
cleanup() { rm -f "$candidate" "$groups" "$providers_tmp" "$providers_original" "$aliases"; [ -z "$input" ] || rm -rf "$input"; }
candidate= groups= providers_tmp= providers_original= aliases=
diagnose() {
    [ -f "$SCRIPT_DIR/json-location.awk" ] || return 0
    for original in "$@"; do
        [ -f "$original" ] && [ ! -L "$original" ] || continue
        LC_ALL=C /system/bin/awk -v check="${check_report:-}" -v file="${original#"$BASE"/}" -f "$SCRIPT_DIR/json-location.awk" "$original" >&2 || :
    done
}
trap 'rc=$?; if [ "$rc" != 0 ] && [ -f "$input/origins" ]; then while IFS= read -r original; do diagnose "$original"; done < "$input/origins"; fi; cleanup' EXIT
trap 'exit 1' HUP INT TERM
# Snapshot only committed package/policy pairs, including inherited inputs.
if [ "${SH_POLICY_LOCKED:-0}" = 1 ]; then
    [ "$SH_BUILD_DRY_RUN" = 1 ] || exit 1
else
    exec 7<"$BASE"
    /system/bin/flock -s 0 <&7 || exit 1
fi
full_failed=0
full=$BASE/config/config.json
if [ -e "$full" ] || [ -L "$full" ]; then
    if [ "${1:-}" = --default-with-providers ]; then
        if check_complete "$full"; then echo 'Standalone config: skip mixed recovery' >&2; exit 1; fi
    elif [ -z "${1:-}" ]; then
        [ -z "${SH_POLICY_DRAFT:-}${SH_HOME_DRAFT:-}${SH_FRAGMENT_FILE:-}" ] || { echo '完整配置模式下请先切回散装配置。' >&2; exit 1; }
        snapshot=$input/config.json
        if [ -f "$full" ] && [ ! -L "$full" ] && [ "$(stat -c %s "$full")" -le 4194304 ] &&
           cp "$full" "$snapshot" && check_complete "$snapshot"; then
            if [ "$SH_BUILD_DRY_RUN" = 1 ]; then
                echo 'Candidate checked; dry run, runtime/config.json unchanged; provider source: user'
            else
                chmod 600 "$snapshot"
                rm -f "$BASE/runtime/.policy-origin" 2>/dev/null || :
                mv -f "$snapshot" "$BASE/runtime/config.json"
                touch "$input/mode"
                mv -f "$input/mode" "$BASE/runtime/.complete-mode"
                echo 'Configuration validated and installed; provider source: user'
            fi
            exit 0
        fi
        if [ -f "$snapshot" ]; then diagnose "$full"; fi
        echo 'Complete config validation failed; trying fragments and subscriptions' >&2
        full_failed=1
        SH_REQUIRE_NODES=1
        rm -f "$snapshot"
    fi
fi
CONFIG=$(profile_config "$CONFIG") || exit 1
if [ -z "${1:-}" ] && [ -d "$BASE/builtin" ]; then
    [ ! -L "$BASE/builtin" ] || exit 1
    # A build can run before WebUI initialization. Never write to the original.
    user_template=0
    for name in base dns route groups home-network include-packages policy; do
        if [ -e "$CONFIG/$name.json" ] || [ -L "$CONFIG/$name.json" ]; then user_template=1; break; fi
    done
    if [ "$user_template" = 0 ]; then CONFIG=$BASE/builtin; fi
fi
default_config=$(profile_config "$BASE/defaults/config") || exit 1
[ ! -e "$CONFIG/.policy-pending" ] || { echo 'Interrupted policy save; reopen Policy Studio' >&2; exit 1; }
build_mode=${1:-user}
web=0 setup=0 user_empty=0
# Each template has its own primary and secondary inventory. Resolve both
# before switching templates; never mix them or substitute for a bad index.
inventory() {
    source_cfg=$1/config
    PROVIDERS=$1/providers
    file=$source_cfg/providers.json
    if [ "${SH_FRAGMENT_FILE:-}" = providers.json ] && [ "$source_cfg" = "$BASE/config" ]; then
        [ "$SH_BUILD_DRY_RUN" = 1 ] && [ "${SH_POLICY_LOCKED:-0}" = 1 ] || exit 1
        file=$SH_FRAGMENT_PATH
    fi
    [ ! -L "$file" ] && { [ ! -e "$source_cfg" ] || [ -d "$source_cfg" ]; } || exit 1
    setup=0
    if ! manifest_empty "$file"; then
        [ -f "$file" ] || exit 1
        primary_origin=$file
        echo "$file" >> "$input/origins"
        cp "$file" "$input/providers.json"
        return
    fi
    web_sources "$source_cfg" "$input/providers.json" "$YQ" || { echo 'Invalid subscription inventory' >&2; exit 1; }
    if manifest_empty "$input/providers.json"; then setup=1; return; fi
    web=1
    PROVIDERS=$webdir
    "$YQ" -p=json -o=json -r '.[].path' "$input/providers.json" > "$input/web-paths"
    while IFS= read -r path; do
        [ ! -L "$path" ] && { [ ! -e "$path" ] || [ -f "$path" ]; } || exit 1
        case "$path" in *.cache) ;; *) [ -s "$path" ] || { echo 'Missing imported node file' >&2; exit 1; } ;; esac
    done < "$input/web-paths"
}
inventory "${PROVIDERS%/providers}"
if [ "$provider_source" = user ] && [ "$setup" = 1 ]; then
    if [ "$full_failed" = 1 ] && [ "$CONFIG" = "$BASE/builtin" ]; then exit 1; fi
    if [ "$full_failed" = 1 ] && [ "$CONFIG" = "$BASE/config" ]; then
        found=0
        for name in base dns route groups include-packages policy home-network; do
            if ! blank_fragment "$CONFIG/$name.json"; then found=1; break; fi
        done
        [ "$found" = 1 ] || { echo 'No user template or sources; use independent fallback' >&2; exit 1; }
    fi
    user_empty=1
    provider_source=default
    inventory "$BASE/defaults"
fi
for name in base dns route groups home-network include-packages; do
    file="$CONFIG/$name.json"
    if [ "${SH_RESTORE_BUILTIN:-0}" = 1 ]; then
        [ "$SH_BUILD_DRY_RUN" = 1 ] && [ "${SH_POLICY_LOCKED:-0}" = 1 ] || exit 1
        case "$name" in base|dns|route|groups) file=$BASE/builtin/$name.json ;; esac
    fi
    [ ! -L "$file" ] || { echo "Unsafe $name.json" >&2; exit 1; }
    if [ ! -e "$file" ] || { [ "$web$user_empty" != 00 ] && blank_fragment "$file"; }; then
        file="$default_config/$name.json"
        if [ "$name" = include-packages ] && [ -e "$default_config/.policy-pending" ]; then
            echo 'Uncommitted inherited whitelist' >&2; exit 1
        fi
    fi
    [ -f "$file" ] && [ ! -L "$file" ] || { echo "CONFIG_DIAG ${file#"$BASE"/} 0:0 missing" >&2; exit 1; }
    echo "$file" >> "$input/origins"
    cp "$file" "$input/$name.json"
done
if [ "$web$user_empty" != 00 ] && blank_fragment "$CONFIG/policy.json"; then :
elif [ -e "$CONFIG/policy.json" ] || [ -L "$CONFIG/policy.json" ]; then
    [ -f "$CONFIG/policy.json" ] && [ ! -L "$CONFIG/policy.json" ] || exit 1
    echo "$CONFIG/policy.json" >> "$input/origins"
    cp "$CONFIG/policy.json" "$input/policy.json"
fi
if [ -n "${SH_HOME_DRAFT:-}" ]; then
    [ "$SH_BUILD_DRY_RUN" = 1 ] && [ -z "${SH_POLICY_DRAFT:-}" ] || exit 1
    [ "$SH_HOME_DRAFT" = "$CONFIG/.home-settings-lock/next.json" ] && [ -f "$SH_HOME_DRAFT" ] && [ ! -L "$SH_HOME_DRAFT" ] || exit 1
    cp "$SH_HOME_DRAFT" "$input/home-network.json"
fi
if [ -n "${SH_FRAGMENT_FILE:-}" ] && [ "$SH_FRAGMENT_FILE" != providers.json ]; then
    [ "$SH_BUILD_DRY_RUN" = 1 ] && [ "${SH_POLICY_LOCKED:-0}" = 1 ] || exit 1
    case "$SH_FRAGMENT_FILE" in base.json|route.json|dns.json|groups.json|include-packages.json|policy.json|home-network.json) ;; *) exit 1 ;; esac
    cp "$SH_FRAGMENT_PATH" "$input/$SH_FRAGMENT_FILE"
fi
profile_dir=$CONFIG
mirror_dir=$CONFIG
if [ "${SH_RESTORE_BUILTIN:-0}" = 1 ]; then profile_dir=$BASE/builtin; fi
CONFIG="$input"
if [ -n "${SH_POLICY_DRAFT:-}" ]; then
    [ "$SH_BUILD_DRY_RUN" = 1 ] || exit 1
    for f in policy include-packages; do
        [ -f "$SH_POLICY_DRAFT/$f.json" ] && [ ! -L "$SH_POLICY_DRAFT/$f.json" ] || exit 1
        cp "$SH_POLICY_DRAFT/$f.json" "$input/$f.json"
    done
fi
selectors=
routes=0
if [ -f "$CONFIG/policy.json" ]; then
    /system/bin/sh "$SCRIPT_DIR/validate-policy.sh" "$CONFIG/policy.json" "$YQ" || exit 1
    flags=$("$YQ" -p=json -o=json -r '[(.enabled and ([.groups[] | select(.enabled)] | length > 0)),
      (.enabled and (([.rules[] | select(.enabled)] + .apps) | length > 0))] | join(":")' "$CONFIG/policy.json")
    case "$flags" in true:true|false:true) routes=1 ;; false:false|true:false) ;; *) exit 1 ;; esac
    if [ "${flags%:*}" = true ]; then
        selectors=$input/selectors.json
        /system/bin/sh "$SCRIPT_DIR/policy-groups.sh" "$CONFIG/policy.json" "$YQ" "$selectors"
    fi
fi

provider_valid() {
    manifest=$1
    inventory_empty=0 unsafe=0
    [ -d "$PROVIDERS" ] && [ ! -L "$PROVIDERS" ] || return 1
    [ "$provider_source" != default ] || [ ! -L "$BASE/defaults" ] || return 1
    "$YQ" ea -p=json -o=json -e '
      ([.] | length == 1) and (kind == "seq") and length > 0 and
      ([(.. | select(kind == "map")) | ((keys | length) == (keys | unique | length))] | all) and
      (map((.tag | type == "!!str") and (.tag | length > 0) and (.tag | test("[\x00-\x1f\x7f]") | not) and
       ((has("enabled") | not) or (.enabled | type == "!!bool")) and
       (.type == "local" or (.type == "remote" and (.url | type == "!!str") and ((.url // "") | test("^https?://")))) and
       (.path | type == "!!str") and (.path | test("^/data/adb/sh_singbox(_test(/defaults)?)?/providers/[A-Za-z0-9_.-]+\\.(json|txt|ya?ml)$"))) | all)
    ' "$manifest" >/dev/null 2>&1 || return 1
    "$YQ" -p=json -o=json -r 'to_entries[] | select(.value.enabled != false) |
      [.key, .value.type, (.value.path | split("/") | .[-1])] | join(" ")' "$manifest" > "$input/paths" || return 1
    skip= bootstrap= usable=0
    while read -r index kind filename; do
        path="$PROVIDERS/$filename"
        if [ -L "$path" ] || { [ -e "$path" ] && [ ! -f "$path" ]; }; then
            echo "Unsafe provider file: $filename" >&2
            unsafe=1
            [ "$default_mode" = 1 ] || return 1
            skip="$skip$index,"; continue
        fi
        if [ "$kind" = remote ]; then
            # A missing cache is not a missing subscription. The core owns fetching.
            [ -s "$path" ] || bootstrap="$bootstrap$index,"
        else
            empty=0
            if [ ! -f "$path" ]; then empty=1; unsafe=1
            elif [ ! -s "$path" ]; then empty=1
            elif [ "$(wc -c < "$path")" -le 4096 ]; then
                case "$filename" in
                    *.txt) grep -qE '^[[:space:]]*[^#[:space:]]' "$path" || empty=1 ;;
                    *) "$YQ" ea -e '([.] | length == 1) and kind == "map" and
                        (keys | length == (unique | length)) and
                        (has("outbounds") or has("proxies")) and
                        ([to_entries[] | select(.key == "outbounds" or .key == "proxies") | .value |
                          (kind == "seq" and length == 0)] | all)' "$path" >/dev/null 2>&1 && empty=1 ;;
                esac
            fi
            if [ "$empty" = 1 ]; then
                echo "WARNING: missing or empty local provider: $filename" >&2
                skip="$skip$index,"; continue
            fi
        fi
        usable=$((usable+1))
    done < "$input/paths"
    if [ "$usable" = 0 ]; then
        [ "$unsafe" = 0 ] || return 1
        inventory_empty=1
        return 0
    fi
    [ "$provider_source" = default ] || [ -z "$skip" ] || return 1
    # Preserve all original tags until strict source validation has completed.
    SKIP=",$skip" BOOT=",$bootstrap" "$YQ" -p=json -o=json -i '
      map(del(.__skip) | del(.__boot)) |
      (.[] | select(.enabled == false) | .__skip) = true |
      (to_entries | map(.key as $k | .value |
        (select(strenv(SKIP) | contains("," + ($k | tostring) + ",")) | .__skip = true) // .)) |
      (to_entries | map(.key as $k | .value |
        (select(strenv(BOOT) | contains("," + ($k | tostring) + ",")) | .__boot = true) // .)) |
      map(del(.enabled))
    ' "$manifest" || return 1
}

# yq parses duplicate JSON keys without rejecting them. Fail closed at every
# depth before interpreting values or flattening mappings.
"$YQ" ea -p=json -o=json -e '
  ([.] | length == 6) and ([fileIndex] | unique | length == 6) and
    ([(.. | select(kind == "map") | ((keys | length) == (keys | unique | length)))] | all)
' "$CONFIG/base.json" "$CONFIG/dns.json" "$CONFIG/route.json" "$CONFIG/groups.json" "$CONFIG/home-network.json" "$CONFIG/include-packages.json" >/dev/null || {
    echo 'Invalid JSON, multiple documents or duplicate JSON keys' >&2; exit 1;
}
if [ "$web$setup" = 00 ]; then
    fallback_needed=0
    if ! provider_valid "$CONFIG/providers.json"; then
        diagnose "$primary_origin"
        echo "CONFIG_DIAG ${primary_origin#"$BASE"/} 0:0 provider" >&2
        [ "$provider_source" = user ] || { echo 'Invalid default providers' >&2; exit 1; }
        echo 'WARNING: user providers invalid; using independent default providers' >&2
        fallback_needed=1
    elif [ "$inventory_empty" = 1 ]; then
        if [ "$provider_source" = user ]; then user_empty=1; fallback_needed=1; else setup=1; fi
    fi
    if [ "$fallback_needed" = 1 ]; then
        provider_source=default
        inventory "$BASE/defaults"
        if [ "$web$setup" = 00 ]; then
            provider_valid "$CONFIG/providers.json" || { diagnose "$primary_origin"; echo "CONFIG_DIAG ${primary_origin#"$BASE"/} 0:0 provider" >&2; echo 'Invalid default providers' >&2; exit 1; }
            setup=$inventory_empty
        fi
    fi
fi
if [ "$setup" = 1 ]; then
    # The watcher may only enter setup from a successful user build. A failed
    # user build or a failed subscription is not evidence of an empty profile.
    [ "$user_empty" = 1 ] || [ "$build_mode" = --default ] || { echo 'Invalid user providers and no fallback' >&2; exit 1; }
    [ "${SH_REQUIRE_NODES:-0}" != 1 ] || { echo 'No usable fallback after a failed build or launch' >&2; exit 1; }
    provider_source=setup
    echo 'WARNING: setup mode; configure fallback nodes first' >&2
    echo '[]' > "$CONFIG/providers.json"
elif [ "$web" = 1 ]; then
    web_groups "$CONFIG/providers.json" "$CONFIG/groups.json" "$YQ" "$profile_dir" > "$input/web-groups.json"
    mv "$input/web-groups.json" "$CONFIG/groups.json"
    # Retain disabled tags through reference validation, never pass enabled to the core.
    "$YQ" -p=json -o=json -i '(.[] | select(.enabled == false) | .__skip) = true | map(del(.enabled))' "$CONFIG/providers.json"
fi

if [ "$setup" = 0 ] && command -v studio_selectors >/dev/null; then
    studio_selectors "$CONFIG/groups.json" "$CONFIG/policy.json" "$YQ" "$input" > "$input/edited.json"
    mv "$input/edited.json" "$CONFIG/groups.json"
fi
# Validate before any auto-renaming. A second identical provider tag is kept,
# but gets a unique suffix in the generated configuration and a visible warning.
providers_tmp=$(mktemp "$BASE/runtime/.yq-providers.XXXXXXXX") || exit 1
providers_original=$(mktemp "$BASE/runtime/.yq-original-providers.XXXXXXXX") || exit 1
aliases=$(mktemp "$BASE/runtime/.yq-aliases.XXXXXXXX") || exit 1
printf '[]\n' > "$aliases"
cp "$CONFIG/providers.json" "$providers_tmp"
cp "$CONFIG/providers.json" "$providers_original"
count=$("$YQ" -p=json -o=json -r '([.[].tag] | select(length != (unique | length)) | length) // 0' "$providers_tmp") || exit 1
case "$count" in ''|*[!0-9]*) echo 'providers.json must be an array' >&2; exit 1 ;; esac
i=0
while [ "$i" -lt "$count" ]; do
    tag=$(INDEX="$i" "$YQ" -p=json -o=json -r '.[env(INDEX) | tonumber].tag' "$providers_original") || exit 1
    [ -n "$tag" ] && [ "$tag" != null ] || { echo 'Empty provider tag' >&2; exit 1; }
    # Avoid newline-delimited shell data and yq expression injection.
    case "$tag" in *'
'*) echo 'Newline in provider tag' >&2; exit 1 ;; esac
    seen=$(TAG="$tag" INDEX="$i" "$YQ" -p=json -o=json -r '[.[:env(INDEX) | tonumber][] | select([.tag, strenv(TAG)] | unique | length == 1)] | length' "$providers_original") || exit 1
    if [ "$seen" -gt 0 ]; then
        n=2
        while :; do
            proposed="$tag-$n"
            used=$(TAG="$proposed" "$YQ" -p=json -o=json -r '[.[] | select([.tag, strenv(TAG)] | unique | length == 1)] | length' "$providers_tmp") || exit 1
            reserved=$(TAG="$proposed" "$YQ" -p=json -o=json -r '[.[] | select([.tag, strenv(TAG)] | unique | length == 1)] | length' "$providers_original") || exit 1
            [ "$used" -eq 0 ] && [ "$reserved" -eq 0 ] && break
            n=$((n + 1))
        done
        echo "WARNING: duplicate provider tag '$tag' renamed '$proposed'; update config/providers.json" >&2
        INDEX="$i" TAG="$proposed" "$YQ" -p=json -o=json -i '.[env(INDEX) | tonumber].tag = strenv(TAG)' "$providers_tmp" || exit 1
        ORIGINAL="$tag" NEW="$proposed" "$YQ" -p=json -o=json -i '. += [{"original": strenv(ORIGINAL), "new": strenv(NEW)}]' "$aliases" || exit 1
    fi
    i=$((i + 1))
done
cp "$providers_tmp" "$CONFIG/providers.json"

CONFIG="$CONFIG" SETUP="$setup" "$YQ" -p=json -o=json -e -n '
  load(strenv(CONFIG) + "/providers.json") as $providers |
  load(strenv(CONFIG) + "/groups.json") as $groups |
  load(strenv(CONFIG) + "/include-packages.json") as $packages |
  load(strenv(CONFIG) + "/route.json") as $route |
  load(strenv(CONFIG) + "/base.json") as $base |
  (
    ($providers | kind == "seq") and (strenv(SETUP) == "1" or ($providers | length > 0)) and
    ($providers | map(.tag) | (length == (unique | length))) and
    ($providers | map(.tag | type == "!!str" and length > 0) | all) and
    ($providers | map(.path | type == "!!str") | all) and
    ($groups | kind == "seq") and ($groups | length > 0) and
    ($groups | map(.tag) | (length == (unique | length))) and
    ($groups | map(.tag | type == "!!str" and length > 0) | all) and
    ($groups | map((has("sources") and has("providers")) | not) | all) and
    ($groups | map(select(has("sources")) | .sources) | map(. == "all" or (kind == "seq" and (length == (unique | length)))) | all) and
    ([$groups[] | select(has("sources")) | .sources | select(kind == "seq") | .[]] as $names |
      ($providers | map(.tag)) as $known |
      (strenv(SETUP) == "1" or ($names | map(. as $name | ($known | map([., $name] | unique | length == 1) | any)) | all))) and
    ($packages | kind == "seq") and
    ($packages | length == (unique | length)) and
    ($packages | map(type == "!!str" and test("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+$")) | all) and
    ($base | kind == "map") and
    ($route | kind == "map")
  )
' >/dev/null || { echo 'Invalid template shape, duplicate labels, or invalid package names' >&2; exit 1; }

candidate=$(mktemp "$BASE/runtime/.yq-candidate.XXXXXXXX") || exit 1
groups=$(mktemp "$BASE/runtime/.yq-groups.XXXXXXXX") || { rm -f "$candidate"; exit 1; }
chmod 600 "$candidate"
chmod 600 "$groups"

# Separate invocation: this version of yq aliases loaded values in expressions;
# reloading the transformed file avoids silently dropping generated providers.
CONFIG="$CONFIG" "$YQ" -p=json -o=json '
  map((select(has("sources")) | .providers = .sources | del(.sources)) // .) |
  map((select(.providers == "all") |
    .providers = (load(strenv(CONFIG) + "/providers.json") | map(.tag))) // .)
' "$CONFIG/groups.json" > "$groups"

# Explicit group sources naming the original provider also include every
# renamed duplicate. "all" groups already contain every resulting tag.
alias_count=$("$YQ" -p=json -o=json -r 'length' "$aliases") || exit 1
i=0
while [ "$i" -lt "$alias_count" ]; do
    original=$(INDEX="$i" "$YQ" -p=json -o=json -r '.[env(INDEX) | tonumber].original' "$aliases") || exit 1
    renamed=$(INDEX="$i" "$YQ" -p=json -o=json -r '.[env(INDEX) | tonumber].new' "$aliases") || exit 1
    ORIGINAL="$original" NEW="$renamed" "$YQ" -p=json -o=json -i '
      (.[] | select((.providers | map([., strenv(ORIGINAL)] | unique | length == 1) | any) and (.providers | map([., strenv(NEW)] | unique | length == 1) | any | not)) | .providers) += [strenv(NEW)]
    ' "$groups" || exit 1
    i=$((i + 1))
done

CONFIG="$CONFIG" PROVIDERS="$PROVIDERS" GROUPS="$groups" "$YQ" -p=json -o=json -n '
  load(strenv(CONFIG) + "/base.json") as $base |
  load(strenv(CONFIG) + "/dns.json") as $dns |
  load(strenv(CONFIG) + "/route.json") as $route |
  load(strenv(CONFIG) + "/providers.json") as $providers |
  load(strenv(GROUPS)) as $groups |
  load(strenv(CONFIG) + "/include-packages.json") as $packages |
  (
    select($base | (has("dns") or has("route") or has("providers") or has("outbounds")) | not) |
    select($providers | kind == "seq") |
    select($groups | kind == "seq" and length > 0) |
    select($packages | kind == "seq") |
    select($base.inbounds[0].type == "ebpf" and ($base.inbounds[0].local | has("include_package") | not)) |
    $base |
    .dns = $dns |
    .route = $route |
    .providers = ($providers | map(.path = (strenv(PROVIDERS) + "/" + (.path | split("/") | .[-1])))) |
    .outbounds = $groups |
    .inbounds[0].local.include_package = $packages |
    # Keep dormant options in the editable template only; the core rejects them.
    (.inbounds[0] | select(.shared.enabled == false) | .shared) = {"enabled":false} |
    .inbounds[0].local.enabled = (($base.inbounds[0].local.enabled == true) and (($packages | length) > 0)) |
    .inbounds = (.inbounds | map(select(.type != "ebpf" or .local.enabled == true or .shared.enabled == true))) |
    .experimental.cache_file.cache_id = "sh-singbox-copy-test"
  ) // error("Template structure not supported by yq prototype")
' > "$candidate"
[ -s "$candidate" ] || { echo 'Empty generated config' >&2; exit 1; }

# Resolve only known, explicitly inactive sources after validating references.
# Never expand an empty group to all nodes or an implicit direct outbound.
# Before Home injection, promote unconditional package routes within each run
# of business routes. Flush both ordered lists at every guard (including QUIC
# rejects and mixed package conditions); never sort by tag or absolute index.
"$YQ" -p=json -o=json -i '
  (select(.route | has("rules")) | .route.rules | select(kind == "seq")) |= (
    (.[] as $r ireduce ({"done":[], "apps":[], "other":[]};
      ($r | (has("package_name") and has("outbound") and
        (keys | map(select(. != "package_name" and . != "action" and . != "outbound")) | length == 0))) as $app |
      ($r | ((.action // "route") != "route" or has("ip_is_private") or has("clash_mode") or
        has("wifi_ssid") or has("package_name_regex") or (has("package_name") and ($app | not)))) as $guard |
      (select($guard) | .done += (.apps + .other + [$r]) | .apps = [] | .other = []) //
      (select($app) | .apps += [$r]) // (.other += [$r])
    )) | (.done + .apps + .other)
  ) |
  [.providers[] | select(.__skip) | .tag] as $skip |
  .providers |= map(select(.__skip != true)) |
  (.outbounds[] | select(has("providers")) | .providers) |= map(select(. as $v | ($skip | map([., $v] | unique | length == 1) | any | not))) |
  [.outbounds[] | select(.type == "direct" and length == 2) | .tag] as $plain |
  [.outbounds[] | select((.providers | length) > 0 and ((.outbounds // []) | length) == 0) | .tag] as $via |
  (.providers[] | select(.type == "remote" and .__boot == true) |
    .http_client.detour as $d | select(($plain | map([., $d] | unique | length == 1) | any) or
      ((.url | test("^https?://(127\\.0\\.0\\.1|localhost)(:|/|$)")) and ($via | map([., $d] | unique | length == 1) | any))) | .http_client) |= del(.detour) |
  # Old templates detoured the shared top-level http client to the built-in
  # empty direct outbound; the core rejects that dialer for every remote
  # rule-set download. Strip only detours naming a plain direct outbound;
  # custom direct options, proxy detours and headers stay untouched.
  (select(has("http_clients")) | .http_clients[]? | select(has("detour")) | .detour as $d |
    select($plain | map([., $d] | unique | length == 1) | any)) |= del(.detour) |
  (.providers[] | select(.type == "remote" and (((.http_client // {}) | length) == 0)) | .http_client) = {"headers":{"User-Agent":"sing-box"}} |
  .providers |= map(del(.__boot) | del(.__skip))
' "$candidate"
empty_groups=$("$YQ" -p=json -o=json -r '[.outbounds[] | select(has("providers") and (.providers | length == 0) and ((.outbounds // []) | length == 0))] | length' "$candidate")
if [ "$setup" = 0 ] && [ "$empty_groups" != 0 ]; then
    [ "$build_mode" = --default ] || [ "$web" = 1 ] || [ "$profile_dir" = "$BASE/builtin" ] || [ -f "$profile_dir/.builtin-v1" ] || { echo 'No usable provider for a selected group' >&2; exit 1; }
    if [ "$profile_dir" = "$BASE/builtin" ] || [ -f "$profile_dir/.builtin-v1" ]; then echo 'Unbound built-in groups blocked' >&2
    elif [ "$web" = 1 ]; then echo 'WARNING: unmatched template group blocked; select a matching source' >&2
    else echo 'WARNING: empty default group blocked; configure fallback nodes before use' >&2; fi
    "$YQ" -p=json -o=json -i '
      (select([.outbounds[].tag] | map([., "请配置兜底配置"] | unique | length == 1) | any | not) // error("Reserved block tag conflict")) |
      (.outbounds[] | select(has("providers") and (.providers | length == 0) and ((.outbounds // []) | length == 0))) |=
        {"type":"selector","tag":.tag,"outbounds":["请配置兜底配置"]} |
      .outbounds += [{"tag":"请配置兜底配置","type":"block"}]' "$candidate"
fi

if [ "$routes" = 1 ]; then
    /system/bin/sh "$SCRIPT_DIR/policy-routes.sh" "$candidate" "$CONFIG" "$YQ"
fi
if [ "$setup" = 1 ] && [ -n "$selectors" ]; then
    SELECTORS="$selectors" "$YQ" -p=json -o=json -i '.outbounds += load(strenv(SELECTORS)) |
      (select([.outbounds[].tag] | length == (unique | length)) // error("Policy selector name collision"))' "$candidate"
elif [ -n "$selectors" ]; then
    # Check exact source names against declared and active inventories. Never
    # bind user choices to generated aliases, skipped or ambiguous providers.
    SELECTORS="$selectors" ORIGINAL="$providers_original" "$YQ" -p=json -o=json -i '
      load(strenv(SELECTORS)) as $groups |
      [load(strenv(ORIGINAL))[].tag] as $declared | [.providers[].tag] as $active |
      ([$groups[].providers[]] | unique | map(. as $s |
        (([$declared[] | select([.,$s] | unique | length == 1)] | length == 1) and
        ([$active[] | select([.,$s] | unique | length == 1)] | length == 1))) | all) as $valid |
      (select($valid) // error("Missing, inactive or ambiguous policy provider")) |
      .outbounds += $groups |
      (select([.outbounds[].tag] | length == (unique | length)) // error("Policy selector name collision"))
    ' "$candidate"
fi
SH_SETUP="$setup" /system/bin/sh "$SCRIPT_DIR/apply-home-network.sh" "$candidate" "$CONFIG/home-network.json" "$YQ" || exit 1
if [ "$setup" = 1 ]; then
    # Replace complete selectors, including static alternatives, defaults and
    # filters. No Compatible, stale cached choice or direct member can win.
    "$YQ" -p=json -o=json -i '
      (select([.outbounds[] | select(.type == "selector" or .type == "urltest")] | length > 0) // error("No setup selector")) |
      (select(.outbounds | map(.type == "selector" or .type == "urltest" or .type == "direct" or .type == "block") | all) // error("Unexpected static node")) |
      (.outbounds[] | select(.type == "selector" or .type == "urltest")) |=
        {"type":"selector","tag":.tag,"outbounds":["请配置兜底配置"]} |
      .outbounds += [{"type":"block","tag":"请配置兜底配置"}] |
      .experimental.cache_file.cache_id = "sh-singbox-copy-test-setup"' "$candidate"
fi
# Home and all policy selectors now rely on the core Compatible fallback
# when they match no node. Keep the guard completion below only as a safety
# net: it defines the block outbound if the tag still appears anywhere.
if [ "$setup" = 0 ]; then
    guard_used=$("$YQ" -p=json -o=json -r '[.outbounds[] |
      select(((.outbounds // [])[0]) == "Policy Studio · 阻断")] | length' "$candidate") || exit 1
    if [ "$guard_used" != 0 ]; then
        "$YQ" -p=json -o=json -i '
          "Policy Studio · 阻断" as $guard |
          select([.outbounds[].tag] | map([., $guard] | unique | length == 1) | any | not) |
          .outbounds += [{"type":"block","tag":$guard}]
        ' "$candidate" || exit 1
    fi
fi
mirror=$(rule_mirror "$mirror_dir/rule-mirror.json" "$YQ") || { echo 'Invalid rule mirror' >&2; exit 1; }
if [ -n "$mirror" ]; then
    # Rewrite only public GitHub SRS URLs in the candidate. Keep cache paths and original fragments.
    MIRROR=$mirror "$YQ" -p=json -o=json -i '
      (.route.rule_set[]? | select(.type == "remote" and .format == "binary") |
       select(.url | test("^https://(github[.]com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/(releases/download|releases/latest/download|raw)|raw[.]githubusercontent[.]com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)/[A-Za-z0-9_./{}-]+[.]srs$")) | .url) |= (strenv(MIRROR) + .)
    ' "$candidate"
fi
"$SCRIPT_DIR/validate-yq.sh" "$candidate" "$YQ" || exit 1

(cd "$BASE" && /system/bin/timeout -s KILL 5 "$SB" check -c "$candidate") > "$input/check.log" 2>&1 || {
    cat "$input/check.log" >&2
    check_report=$input/check.log
    /system/bin/awk '/unknown field|cannot unmarshal/ {
        code=($0 ~ /unknown field/ ? "unknown" : "type"); loc="0:0"
        if (match($0,/line [0-9]+,? column [0-9]+/)) {
            loc=substr($0,RSTART,RLENGTH); sub(/^line /,"",loc); sub(/,? column /,":",loc)
        }
        print "CONFIG_DIAG generated.json",loc,code
    }' "$input/check.log" >&2
    echo 'sing-box check failed; previous runtime config retained' >&2
    exit 1
}
if [ "$SH_BUILD_DRY_RUN" = 1 ]; then
    echo "Candidate checked; dry run, runtime/config.json unchanged; provider source: $provider_source"
else
    chmod 600 "$candidate"
    # Descriptive metadata only: unknown/failed classification leaves no marker.
    origin_ready=0
    if (
        origin=builtin
        if [ "$build_mode" = user ] && [ "$setup" = 0 ] && [ -f "$CONFIG/policy.json" ]; then
            active=$("$YQ" -p=json -o=json -r '
              [(.enabled == true),
               ([(.groups + .rules)[] | select(.enabled == true)] | length > 0)] | all
            ' "$CONFIG/policy.json") || exit 1
            case "$active" in true) origin=user ;; false) ;; *) exit 1 ;; esac
        fi
        digest=$(sha256sum < "$candidate") || exit 1
        digest=${digest%% *}
        [ "${#digest}" = 64 ] || exit 1
        case "$digest" in *[!0-9a-f]*) exit 1 ;; esac
        printf '%s %s\n' "$origin" "$digest" || exit 1
    ) 2>/dev/null > "$input/policy-origin"; then origin_ready=1; fi
    rm -f "$BASE/runtime/.policy-origin" 2>/dev/null || :
    mv -f "$candidate" "$BASE/runtime/config.json"
    candidate=
    if [ "$origin_ready" = 1 ]; then
        # -T never treats a directory (including a directory symlink) as a target.
        ( [ ! -L "$BASE/runtime/.policy-origin" ] &&
          [ ! -d "$BASE/runtime/.policy-origin" ] &&
          mv -fT "$input/policy-origin" "$BASE/runtime/.policy-origin" ) 2>/dev/null || :
    fi
    rm -f "$BASE/runtime/.complete-mode"
    echo "Configuration validated and installed; provider source: $provider_source"
fi
