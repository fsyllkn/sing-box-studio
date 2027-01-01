#!/system/bin/sh
# Studio core catalog (backend): hash-identify the installed core and stage
# pinned reF1nd downloads for the WebUI core page. Paths come from the
# neighbouring lifecycle.sh (BASE/R/MOD); downloads are manual-only and
# never stop, replace or start the running core - a verified download is
# only staged as $BASE/bin/.studio-candidate; trusted saved snapshots
# (the built-in core or the saved previous core) are staged the same
# way, fully offline. The strict apply entry switches exactly such a
# fully checked candidate: it re-runs the whole check in its own shell
# - keeping that check's locks - and hands over to the two neighbouring
# internal switch libraries, which restore the recorded on/off service
# state. Environment variables never override the paths,
# pins or tools used here.
set -eu
umask 077
. "${0%/*}/lifecycle.sh"

# Manually verified reF1nd cores (github.com/reF1nd/sing-box-releases).
# The built-in hash and size are the release binary pinned in studio-assets.json.
BUILTIN_VERSION=1.15.0-alpha.11-reF1nd
BUILTIN_SHA256=8b8224a6aea207aa9d55da244d25ddd079c0f54efc38c05252d859bd12a13a10
BUILTIN_BIN_SIZE=97266864
BETA_VERSION=1.15.0-beta.6-reF1nd.1
BETA_TAR_SIZE=29314583
BETA_TAR_SHA256=b96f7686f41877cc407f6aa807b18d1c0b3d764c80d0cbd3dcee10614588f6c6
BETA_BIN_SIZE=85322568
BETA_BIN_SHA256=938c7f11113103f0c4bf87f8e87b8005e06ee2ee28fd7485ad4fef809c0ddea3
STABLE_VERSION=1.14.11-reF1nd
STABLE_TAR_SIZE=32034832
STABLE_TAR_SHA256=fe6e4378346bf6bffe04d02b9c31ea54b735db6b3f764dc36dc8943d421f711c
STABLE_BIN_SIZE=95819408
STABLE_BIN_SHA256=3d08a67c78df6391eb9d6a76b45bf43ad5b3fc852391a991747224d9ab4b3f95
ORIGIN=https://github.com/reF1nd/sing-box-releases/releases/download

sha256() { /system/bin/sha256sum "$1" | /system/bin/cut -d ' ' -f1; }
fail() { echo "studio-core: $*" >&2; exit 1; }

# Full identity verification of a staged core file against its channel pins:
# regular file, exact size and hash, then - and only then - its own version,
# platform and tag report. Nothing unverified is ever executed.
verify_core() {  # $1 file, $2 version, $3 size, $4 sha256
    [ -f "$1" ] && [ ! -L "$1" ] || fail 'Core is not a regular file.'
    [ "$(/system/bin/wc -c < "$1" | /system/bin/tr -d ' ')" -eq "$3" ] || fail 'Unexpected core size.'
    [ "$(sha256 "$1")" = "$4" ] || fail 'Core hash mismatch.'
    /system/bin/chmod 700 "$1"
    # The identity report also runs in a clean, fixed environment.
    report=$(/system/bin/env -i PATH=/system/bin /system/bin/timeout -s KILL 10 "$1" version) || fail 'Core failed to report its version.'
    /system/bin/printf '%s\n' "$report" | /system/bin/grep -Fx "sing-box version $2" >/dev/null || fail 'Unexpected core version.'
    environment=$(/system/bin/printf '%s\n' "$report" | /system/bin/grep -x 'Environment: .*' | /system/bin/head -n 1 || :)
    case "$environment" in 'Environment: '*' android/arm64') ;; *) fail 'Unexpected core platform.' ;; esac
    tags=$(/system/bin/printf '%s\n' "$report" | /system/bin/grep -x 'Tags: .*' | /system/bin/head -n 1 || :)
    case "$tags" in 'Tags: '*) ;; *) fail 'Missing core tags.' ;; esac
    /system/bin/printf '%s\n' "${tags#Tags: }" | /system/bin/tr ',' '\n' | /system/bin/tr -d ' ' | /system/bin/grep -Fx with_ebpf >/dev/null || fail 'Core lacks with_ebpf.'
    /system/bin/printf '%s\n' "${tags#Tags: }" | /system/bin/tr ',' '\n' | /system/bin/tr -d ' ' | /system/bin/grep -Fx with_clash_api >/dev/null || fail 'Core lacks with_clash_api.'
}

# Map a trusted local core hash to its channel identity pins, setting
# channel, ver, bsize and bsha for verify_core. An unrecognized hash is
# refused with the caller's message. Nothing is ever executed here.
core_pins() {  # $1 sha256, $2 refusal message
    case "$1" in
        "$BUILTIN_SHA256") channel=builtin; ver=$BUILTIN_VERSION; bsize=$BUILTIN_BIN_SIZE; bsha=$BUILTIN_SHA256 ;;
        "$BETA_BIN_SHA256") channel=beta; ver=$BETA_VERSION; bsize=$BETA_BIN_SIZE; bsha=$BETA_BIN_SHA256 ;;
        "$STABLE_BIN_SHA256") channel=stable; ver=$STABLE_VERSION; bsize=$STABLE_BIN_SIZE; bsha=$STABLE_BIN_SHA256 ;;
        *) fail "$2" ;;
    esac
}

# Safety state shared by status and download: real directories only, and
# no installation or activation may be anywhere near the data root.
# A dangling link counts as present for both markers. An existing
# core-update lock must be a plain file: a directory or a FIFO there is
# refused outright, so opening it can never block.
guarded() {
    [ -d "$BASE" ] && [ -d "$R" ] && [ -d "$BASE/bin" ] || fail 'Studio data is missing.'
    [ ! -L "$BASE" ] && [ ! -L "$R" ] && [ ! -L "$BASE/bin" ] || fail 'Unsafe Studio path.'
    [ ! -e "$BASE.install-lock" ] && [ ! -L "$BASE.install-lock" ] || fail 'An installation is in progress.'
    [ ! -e "$MOD/.hot-install-ready" ] && [ ! -L "$MOD/.hot-install-ready" ] || fail 'Module activation is in progress.'
    p=$R/.core-update.lock
    if [ -e "$p" ] || [ -L "$p" ]; then
        [ -f "$p" ] && [ ! -L "$p" ] || fail 'Unsafe core-update lock path.'
    fi
}

# A leftover core-switch transaction may still need the staged candidate
# for its recovery, so no new candidate may be staged while any of its
# record paths is present. A dangling link counts as present.
txn_free() {
    for t in "$R/.core-txn" "$R/.core-txn-staging" "$R/.core-txn-cleanup"; do
        [ ! -e "$t" ] && [ ! -L "$t" ] || fail 'An unfinished core switch is present.'
    done
}

# Identify a saved core file by its trusted local hash. Sets `state` to the
# JSON object (or null when absent) and `channel` to the identified
# channel ('' when absent, unknown otherwise). Nothing is ever executed.
# An existing entry must be a plain, non-linked file: links, directories
# and dangling links are refused outright.
identify() {
    state=null channel=
    if [ -e "$1" ] || [ -L "$1" ]; then
        [ -f "$1" ] && [ ! -L "$1" ] || fail 'Unsafe core file.'
        h=$(sha256 "$1")
        case "$h" in
            "$BUILTIN_SHA256") channel=builtin; state=$(/system/bin/printf '{"channel":"builtin","version":"%s","sha256":"%s"}' "$BUILTIN_VERSION" "$h") ;;
            "$BETA_BIN_SHA256") channel=beta; state=$(/system/bin/printf '{"channel":"beta","version":"%s","sha256":"%s"}' "$BETA_VERSION" "$h") ;;
            "$STABLE_BIN_SHA256") channel=stable; state=$(/system/bin/printf '{"channel":"stable","version":"%s","sha256":"%s"}' "$STABLE_VERSION" "$h") ;;
            *) channel=unknown; state=$(/system/bin/printf '{"channel":"unknown","version":null,"sha256":"%s"}' "$h") ;;
        esac
    fi
}

# Relation of a known channel to the current one, by the fixed pinned order
# stable 1.14.11 < builtin 1.15.0-alpha.11 < beta 1.15.0-beta.6. Unknown or
# missing identities are never guessed into an order.
relation() {
    r=0 c=0
    case "$1" in stable) r=1 ;; builtin) r=2 ;; beta) r=3 ;; esac
    case "$2" in stable) c=1 ;; builtin) c=2 ;; beta) c=3 ;; esac
    if [ "$r" -eq 0 ] || [ "$c" -eq 0 ]; then /system/bin/printf 'unknown'
    elif [ "$r" -gt "$c" ]; then /system/bin/printf 'upgrade'
    elif [ "$r" -eq "$c" ]; then /system/bin/printf 'same'
    else /system/bin/printf 'downgrade'; fi
}

# An available download entry, positioned relative to the current core.
available_entry() {
    case $1 in
        beta) v=$BETA_VERSION; s=$BETA_TAR_SIZE ;;
        stable) v=$STABLE_VERSION; s=$STABLE_TAR_SIZE ;;
    esac
    /system/bin/printf '{"channel":"%s","version":"%s","tarSize":%s,"relation":"%s"}' \
        "$1" "$v" "$s" "$(relation "$1" "$current_channel")"
}

# Offline status report for the core page. The catalog is a fixed, pinned
# list - never an online "latest" - and no recoverability is claimed:
# current, the staged candidate, the saved previous core and the saved
# built-in snapshot are identified by local hash only, and unknown or
# missing entries stay unknown. No core is ever executed.
status() {
    guarded
    identify "$BASE/bin/sing-box"; current=$state; current_channel=$channel
    identify "$BASE/bin/.studio-candidate"; candidate=$state
    if [ "$candidate" != null ]; then
        candidate="${candidate%?},\"relation\":\"$(relation "$channel" "$current_channel")\"}"
    fi
    identify "$BASE/bin/.studio-previous"; previous=$state
    identify "$BASE/bin/.studio-builtin"; saved=$state
    /system/bin/printf '{"module":"%s","catalog":{"fixed":true,"online":false,"order":["stable","builtin","beta"]},"current":%s,"candidate":%s,"previous":%s,"builtin":{"catalog":{"channel":"builtin","version":"%s","sha256":"%s"},"saved":%s},"available":[%s]}\n' \
        "$MOD" "$current" "$candidate" "$previous" \
        "$BUILTIN_VERSION" "$BUILTIN_SHA256" "$saved" \
        "$(available_entry beta),$(available_entry stable)"
}

# Download a pinned release and stage it as an unactivated candidate. Any
# rejection leaves the previous candidate completely untouched.
download() {
    case $1 in
        beta) ver=$BETA_VERSION; tsize=$BETA_TAR_SIZE; tsha=$BETA_TAR_SHA256; bsize=$BETA_BIN_SIZE; bsha=$BETA_BIN_SHA256 ;;
        stable) ver=$STABLE_VERSION; tsize=$STABLE_TAR_SIZE; tsha=$STABLE_TAR_SHA256; bsize=$STABLE_BIN_SIZE; bsha=$STABLE_BIN_SHA256 ;;
        *) exit 2 ;;
    esac
    url=$ORIGIN/v$ver/sing-box-$ver-android-arm64.tar.gz
    guarded
    # An unsafe candidate is refused before any lock or download attempt.
    p=$BASE/bin/.studio-candidate
    if [ -e "$p" ] || [ -L "$p" ]; then
        [ -f "$p" ] && [ ! -L "$p" ] || fail 'Unsafe core candidate.'
    fi
    # Serialize downloads, and stay shared against installation/config writes.
    # guarded() above already accepted the existing lock as a plain file.
    exec 9>>"$R/.core-update.lock"
    /system/bin/flock -n 0 <&9 || fail 'A core download is already in progress.'
    exec 7<"$BASE"
    /system/bin/flock -n -s 0 <&7 || fail 'An installation or configuration change is in progress.'
    guarded
    # A leftover switch transaction may still need the staged candidate
    # for its recovery, so overwriting it with a download is refused too.
    txn_free
    tmp=$(/system/bin/mktemp -d "$R/.core.XXXXXXXX")
    trap '/system/bin/rm -rf "$tmp"' EXIT
    /system/bin/curl -q -fsSL --proto '=https' --proto-redir '=https' \
        --connect-timeout 15 --max-time 300 --max-filesize "$tsize" \
        -o "$tmp/core.tar.gz" "$url" || fail 'Download failed.'
    [ "$(/system/bin/wc -c < "$tmp/core.tar.gz" | /system/bin/tr -d ' ')" -eq "$tsize" ] || fail 'Unexpected tarball size.'
    [ "$(sha256 "$tmp/core.tar.gz")" = "$tsha" ] || fail 'Tarball hash mismatch.'
    /system/bin/tar -xzOf "$tmp/core.tar.gz" "sing-box-$ver-android-arm64/sing-box" > "$tmp/sing-box" || fail 'Unexpected archive layout.'
    verify_core "$tmp/sing-box" "$ver" "$bsize" "$bsha"
    # Final re-check right before the atomic move.
    guarded
    p=$BASE/bin/.studio-candidate
    if [ -e "$p" ] || [ -L "$p" ]; then [ -f "$p" ] && [ ! -L "$p" ] || fail 'Unsafe core candidate.'; fi
    /system/bin/mv -f "$tmp/sing-box" "$p"
    echo "Staged $1 core candidate: $ver"
}

# Stage a trusted saved core - the installer's built-in snapshot or the
# saved previous core - as the candidate. The source is hash-matched to
# the fixed pins first (the built-in slot accepts only the built-in
# core), and only a fully re-verified private copy is renamed into
# place: any refusal leaves the existing candidate and the source
# untouched. Like a download this never stops, replaces or starts the
# running core, and it never touches the network.
stage() {
    case $1 in
        builtin) src=$BASE/bin/.studio-builtin ;;
        previous) src=$BASE/bin/.studio-previous ;;
        *) exit 2 ;;
    esac
    guarded
    if [ ! -e "$src" ] && [ ! -L "$src" ]; then fail 'Missing core source.'; fi
    [ -f "$src" ] && [ ! -L "$src" ] || fail 'Unsafe core source.'
    core_pins "$(sha256 "$src")" 'Unknown core source.'
    [ "$1" != builtin ] || [ "$channel" = builtin ] || fail 'Built-in core hash mismatch.'
    # Serialize against downloads and stay shared against installation
    # and configuration writes, exactly like a download. guarded() above
    # already accepted the existing lock as a plain file.
    exec 9>>"$R/.core-update.lock"
    /system/bin/flock -n 0 <&9 || fail 'A core download is already in progress.'
    exec 7<"$BASE"
    /system/bin/flock -n -s 0 <&7 || fail 'An installation or configuration change is in progress.'
    guarded
    # A leftover switch transaction may still need the staged candidate
    # for its recovery, so staging must refuse rather than overwrite it.
    txn_free
    [ -f "$src" ] && [ ! -L "$src" ] || fail 'Unsafe core source.'
    dst=$BASE/bin/.studio-candidate
    if [ -e "$dst" ] || [ -L "$dst" ]; then
        [ -f "$dst" ] && [ ! -L "$dst" ] || fail 'Unsafe core candidate.'
    fi
    # The private copy is created inside bin itself, so the final move
    # onto the candidate slot is a same-filesystem atomic rename. Only
    # this re-verified copy is ever executed; on any failure the trap
    # removes it and the previous candidate is untouched.
    tmp=$(/system/bin/mktemp "$BASE/bin/.studio-candidate.XXXXXXXX")
    trap '/system/bin/rm -f "$tmp"' EXIT
    /system/bin/cp "$src" "$tmp"
    verify_core "$tmp" "$ver" "$bsize" "$bsha"
    # Final re-check right before the atomic move.
    guarded
    txn_free
    if [ -e "$dst" ] || [ -L "$dst" ]; then [ -f "$dst" ] && [ ! -L "$dst" ] || fail 'Unsafe core candidate.'; fi
    /system/bin/mv -f "$tmp" "$dst"
    echo "Staged $1 core candidate: $ver"
}

# Strict offline compatibility check of the staged candidate against the
# current saved user configuration. Never starts or stops anything and
# never rewrites a configuration: only the candidate binary's own `check`
# runs. The complete saved config must pass as a whole - a failure never
# falls back to fragments - and without one the saved fragments are built
# in dry-run mode. Only a re-verified private copy of the candidate is
# executed, in a clean environment with fixed tool paths.
check() {
    guarded
    p=$BASE/bin/.studio-candidate
    if [ ! -e "$p" ] && [ ! -L "$p" ]; then fail 'No staged core candidate.'; fi
    [ -f "$p" ] && [ ! -L "$p" ] || fail 'Unsafe core candidate.'
    core_pins "$(sha256 "$p")" 'Unknown core candidate.'
    # An internal caller may pin the exact expected identity: the
    # identified pin must equal that hash or the check stops right
    # here, before any lock is taken. The command line never passes an
    # argument, so a plain check is unaffected.
    [ -z "${1:-}" ] || [ "$bsha" = "$1" ] || fail 'Unexpected core candidate.'
    [ -f "$BASE/bin/yq" ] && [ ! -L "$BASE/bin/yq" ] || fail 'Missing trusted yq.'
    # Serialize against service actions, downloads and installations. All
    # lock acquisitions are non-blocking; an existing lock file must be a
    # plain file, so opening it can never block.
    p=$R/action.lock
    if [ -e "$p" ] || [ -L "$p" ]; then
        [ -f "$p" ] && [ ! -L "$p" ] || fail 'Unsafe action lock path.'
    fi
    exec 8>>"$R/action.lock"
    /system/bin/flock -n 0 <&8 || fail 'A service action is in progress.'
    exec 9>>"$R/.core-update.lock"
    /system/bin/flock -n 0 <&9 || fail 'A core download is already in progress.'
    exec 7<"$BASE"
    /system/bin/flock -n -s 0 <&7 || fail 'An installation or configuration change is in progress.'
    guarded
    # Re-checked under the locks: the candidate must still be a plain
    # file, and only the module's own real script and config directories
    # may be used - a linked or missing config directory must not bypass
    # the checks of the complete branch by leaving config.json absent.
    p=$BASE/bin/.studio-candidate
    [ -f "$p" ] && [ ! -L "$p" ] || fail 'Unsafe core candidate.'
    [ -d "$BASE/scripts" ] && [ ! -L "$BASE/scripts" ] || fail 'Unsafe scripts directory.'
    [ -d "$BASE/config" ] && [ ! -L "$BASE/config" ] || fail 'Unsafe config directory.'
    tmp=$(/system/bin/mktemp -d "$R/.core.XXXXXXXX")
    trap '/system/bin/rm -rf "$tmp"' EXIT
    # The re-verified private copy is the only binary this command executes.
    /system/bin/cp "$BASE/bin/.studio-candidate" "$tmp/sing-box"
    verify_core "$tmp/sing-box" "$ver" "$bsize" "$bsha"
    mode=built
    full=$BASE/config/config.json
    if [ -e "$full" ] || [ -L "$full" ]; then
        # A complete saved config is checked as a whole on a private
        # snapshot, through the shared repo checker with the trusted yq
        # and the verified candidate copy, all in a clean fixed
        # environment. Failure is final: no fragment fallback, and no
        # fragment build is ever attempted.
        mode=complete
        [ -f "$full" ] && [ ! -L "$full" ] || fail 'Unsafe complete config.'
        [ "$(/system/bin/stat -c %s "$full")" -le 4194304 ] || fail 'Complete config too large.'
        s=$BASE/scripts/subscription-sources.sh
        [ -f "$s" ] && [ ! -L "$s" ] || fail 'Missing shared scripts.'
        /system/bin/cp "$full" "$tmp/config.json"
        # The shared checker relies on yq's loose `and` precedence, which
        # lets an empty inbound list slip through; the same snapshot is
        # therefore pre-checked with the trusted yq in a clean fixed
        # environment, before the candidate runs at all. Output discarded.
        /system/bin/env -i PATH=/system/bin "$BASE/bin/yq" -e \
            '((.inbounds | kind) == "seq") and ((.inbounds | length) > 0)' \
            "$tmp/config.json" >/dev/null 2>&1 \
            || fail 'Complete config incompatible with the candidate core.'
        /system/bin/env -i PATH=/system/bin YQ="$BASE/bin/yq" SB="$tmp/sing-box" BASE="$BASE" \
            /system/bin/sh -c '. "$1" || exit 1
                command -v check_complete >/dev/null 2>&1 || exit 1
                check_complete "$2" || exit 1' sh "$s" "$tmp/config.json" \
            || fail 'Complete config incompatible with the candidate core.'
    else
        # No complete config: rebuild the saved fragments in dry-run mode.
        # The candidate must actually run its own check - a build that
        # exits zero without it is refused as unconfirmed.
        s=$BASE/scripts/build-yq.sh
        [ -f "$s" ] && [ ! -L "$s" ] || fail 'Missing build script.'
        out=$(/system/bin/env -i PATH=/system/bin \
            SH_SINGBOX_BASE="$BASE" SH_SINGBOX_YQ="$BASE/bin/yq" \
            SH_SINGBOX_BIN="$tmp/sing-box" SH_BUILD_DRY_RUN=1 \
            /system/bin/sh "$s" 7>&- 8>&- 9>&- 2>&1) || fail 'Template build or candidate check failed.'
        /system/bin/printf '%s\n' "$out" | /system/bin/grep -q 'Candidate checked; dry run' || fail 'Candidate check not confirmed.'
    fi
    # The private copy and its EXIT trap are cleaned here, before the
    # result line: a same-shell internal caller (apply) re-uses this
    # check and must inherit neither the temp path nor the armed trap.
    /system/bin/rm -rf "$tmp"
    trap - EXIT
    /system/bin/printf '{"check":"ok","mode":"%s","channel":"%s","version":"%s"}\n' "$mode" "$channel" "$ver"
}

# Apply the fully checked candidate as the new core. The one and only
# argument is the exact expected sha256 of the staged candidate. The
# whole strict check above runs first - directly in this very shell,
# never through a pipe, a command substitution or a sub-shell - so the
# action, core-update and data locks it takes stay held here for the
# switch itself, and with the expected hash supplied it refuses any
# candidate that is not exactly that verified core. Under those same
# locks the candidate is re-verified one last time, the two
# neighbouring internal switch libraries (plain, non-linked files
# only) are sourced, and their preflight decides the recorded original
# on/off state; the matching running or stopped switch then runs
# unchanged, and its internal output is discarded. The only success
# output is the one result line with the confirmed hash and the
# original state - a failed switch never prints it.
apply() {
    case "$1" in
        *[!0-9a-f]*|'') exit 2 ;;
        ????????????????????????????????????????????????????????????????) ;;
        *) exit 2 ;;
    esac
    allowed || fail 'The module is not enabled for a core switch.'
    guarded
    # A leftover switch transaction may still need the staged candidate
    # for its recovery, so a switch may not begin over one.
    txn_free
    # The strict candidate check, in this same shell: it takes the
    # locks itself and its result line is discarded - a failure stops
    # this command with nothing changed.
    check "$1" >/dev/null
    # Under the locks: the candidate must still be the exact expected
    # plain file, and no transaction record may have appeared.
    cand=$BASE/bin/.studio-candidate
    [ -f "$cand" ] && [ ! -L "$cand" ] || fail 'Unsafe core candidate.'
    [ "$(sha256 "$cand")" = "$1" ] || fail 'Core candidate changed.'
    txn_free
    # The internal switch libraries, from fixed neighbouring paths
    # only, and only as plain, non-linked files.
    txnlib=${0%/*}/studio-core-transaction.sh
    svclib=${0%/*}/studio-core-service.sh
    if [ ! -e "$txnlib" ] && [ ! -L "$txnlib" ]; then fail 'Missing core transaction library.'; fi
    [ -f "$txnlib" ] && [ ! -L "$txnlib" ] || fail 'Unsafe core transaction library.'
    if [ ! -e "$svclib" ] && [ ! -L "$svclib" ]; then fail 'Missing core service library.'; fi
    [ -f "$svclib" ] && [ ! -L "$svclib" ] || fail 'Unsafe core service library.'
    . "$txnlib"
    . "$svclib"
    core_switch_preflight
    apply_was=$core_switch_was
    case "$apply_was" in
        on) core_switch_apply_running >/dev/null ;;
        off) core_switch_apply_stopped off >/dev/null ;;
        *) fail 'Unexpected switch state.' ;;
    esac
    /system/bin/printf '{"apply":"ok","sha256":"%s","was":"%s"}\n' "$1" "$apply_was"
}

case "${1:-}" in
    status) [ "$#" -eq 1 ] || exit 2; status ;;
    download) [ "$#" -eq 2 ] || exit 2; download "$2" ;;
    stage) [ "$#" -eq 2 ] || exit 2; stage "$2" ;;
    check) [ "$#" -eq 1 ] || exit 2; check ;;
    apply) [ "$#" -eq 2 ] || exit 2; apply "$2" ;;
    *) exit 2 ;;
esac
