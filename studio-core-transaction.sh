# studio-core-transaction.sh - internal core-swap transaction library.
#
# This file is a function library to be SOURCED; it has no direct
# execution entry and is packed into the module by build-studio.py.
# Caller contract: the core is already stopped and the caller already
# holds the action, core-update and BASE locks. This library takes no
# locks, starts nothing and never executes a core: identities are
# proven by hash against the same manually verified pins as
# studio-core.sh, and only file tools run, on fixed absolute paths.
#
#   txn_prepare   record the transaction, keep an independently
#                 verified copy of the old core, isolate the old cache
#   txn_swap      re-verify both cores, then atomically overwrite
#                 bin/sing-box with the re-verified new copy (the
#                 original is never moved away first)
#   txn_commit    publish the old core as .studio-previous, drop the
#                 old cache, clean the record
#   txn_rollback  restore the old core and the original cache, keep
#                 .studio-previous untouched, clean the record
#   txn_recover   re-enter after an interruption: finish the cleanup
#                 of a committed transaction, roll an uncommitted
#                 one back; safe to run again afterwards
#
# The fixed-path record under $R/.core-txn distinguishes the two: only
# a committed record is cleaned up, every other record - missing or
# corrupt state included - is rolled back automatically. Record files
# are data only: never executed, never sourced, never used as paths,
# every recorded word is validated against a fixed shape, and every
# record word is written atomically (staged file plus rename), so a
# half-written record never replaces a whole one. The record itself is
# built complete in a staging directory and then published by one
# atomic rename, and it is renamed into a dedicated cleanup directory
# before it is deleted, so an interrupted process never leaves a
# half-written or half-deleted record that could not be recovered;
# txn_recover safely discards a half-prepared staging directory and
# finishes cleaning a half-cleaned one. Official data is only touched
# once the record is complete. Links and special files (FIFOs,
# directories, dangling links) are refused everywhere - at the
# transaction record and its temp targets as well as at the official
# paths - so no tool ever blocks on one or follows a link outside. A
# trusted .studio-builtin baseline is required on every switch; an
# existing previous core never exempts it. No power-loss durability is
# claimed; an interrupted process is recovered by running txn_recover
# again in a later one.

case "${0##*/}" in studio-core-transaction.sh)
    echo 'studio-core-transaction: this library is sourced, not executed.' >&2
    exit 1 ;;
esac

# Manually verified reF1nd cores, as in studio-core.sh.
BUILTIN_VERSION=1.15.0-alpha.11-reF1nd
BUILTIN_SHA256=8b8224a6aea207aa9d55da244d25ddd079c0f54efc38c05252d859bd12a13a10
BETA_VERSION=1.15.0-beta.6-reF1nd.1
BETA_BIN_SHA256=938c7f11113103f0c4bf87f8e87b8005e06ee2ee28fd7485ad4fef809c0ddea3
STABLE_VERSION=1.14.11-reF1nd
STABLE_BIN_SHA256=3d08a67c78df6391eb9d6a76b45bf43ad5b3fc852391a991747224d9ab4b3f95

# Fixed-path transaction record (all names are constants; nothing is
# ever read from the record to build a path).
TXN=$R/.core-txn
TXN_OLD=$TXN/sing-box.old
TXN_NEW=$TXN/sing-box.new
TXN_RST=$TXN/sing-box.rst
TXN_CACHE=$TXN/cache.db
TXN_STATE=$TXN/state
TXN_OLD_HASH=$TXN/old.hash
TXN_NEW_HASH=$TXN/new.hash
TXN_HAD=$TXN/cache.had
TXN_CACHE_HASH=$TXN/cache.hash
# The staging directory the record is built in before it is published
# by one atomic rename, and the dedicated cleanup directory it is
# renamed into before it is deleted. Both live next to the record, on
# the same filesystem, under fixed names.
TXN_STAGE=$R/.core-txn-staging
TXN_CLEAN=$R/.core-txn-cleanup
STAGE_OLD=$TXN_STAGE/sing-box.old
STAGE_OLD_HASH=$TXN_STAGE/old.hash
STAGE_NEW_HASH=$TXN_STAGE/new.hash
STAGE_HAD=$TXN_STAGE/cache.had
STAGE_CACHE_HASH=$TXN_STAGE/cache.hash
STAGE_STATE=$TXN_STAGE/state

txn_fail() { echo "studio-core-transaction: $*" >&2; exit 1; }

# Hash only a regular, non-linked file: a FIFO or a device must never
# make a tool block, and a link must never be followed elsewhere.
# NOTE: when called inside $( ) the check only fails the subshell, so
# every caller verifies plainness in the outer shell first.
txn_plain() {  # $1 = file, $2 = failure message
    [ -f "$1" ] && [ ! -L "$1" ] || txn_fail "${2:-Unsafe file.}"
}

txn_sha() {
    [ -f "$1" ] && [ ! -L "$1" ] || txn_fail 'Unsafe file.'
    /system/bin/sha256sum "$1" | /system/bin/cut -d ' ' -f1
}

# Caller paths only: plain directories, never links.
txn_guard() {
    [ -n "${BASE:-}" ] && [ -n "${R:-}" ] || txn_fail 'Missing base paths.'
    [ -d "$BASE" ] && [ ! -L "$BASE" ] || txn_fail 'Unsafe base directory.'
    [ -d "$R" ] && [ ! -L "$R" ] || txn_fail 'Unsafe runtime directory.'
    [ -d "$BASE/bin" ] && [ ! -L "$BASE/bin" ] || txn_fail 'Unsafe core directory.'
}

# The record itself must be a real directory, and a temp target of the
# record must not exist at all before it is written.
txn_record() {
    if [ ! -e "$TXN" ] && [ ! -L "$TXN" ]; then
        txn_fail 'No transaction record.'
    fi
    [ -d "$TXN" ] && [ ! -L "$TXN" ] || txn_fail 'Unsafe transaction record.'
}

txn_fresh() {  # $1 = temp target that must not pre-exist in any form
    [ ! -e "$1" ] && [ ! -L "$1" ] || txn_fail 'Unsafe transaction record.'
}

# Atomic single-word record write: staged next to the target, then
# renamed, so a partial write never reaches the recorded name. The
# staged name must not pre-exist in any form - a redirection follows
# links and would write outside the record - and an existing target
# must be a plain file, or the rename would move INTO a directory.
txn_put() {  # $1 = record file, $2 = word
    txn_fresh "$1.txn-new"
    if [ -e "$1" ] || [ -L "$1" ]; then
        [ -f "$1" ] && [ ! -L "$1" ] || txn_fail 'Unsafe transaction record.'
    fi
    /system/bin/printf '%s\n' "$2" > "$1.txn-new" \
        || txn_fail 'Cannot write the transaction record.'
    /system/bin/mv -f "$1.txn-new" "$1" \
        || txn_fail 'Cannot write the transaction record.'
}

# A recorded word: read only from a plain file, never evaluated.
txn_word() {  # $1 = record file
    [ -f "$1" ] && [ ! -L "$1" ] || txn_fail 'Unsafe transaction record.'
    word=$(/system/bin/cat "$1" 2>/dev/null) || txn_fail 'Cannot read the transaction record.'
    [ -n "$word" ] || txn_fail 'Corrupt transaction record.'
    txn_word_value=$word
}

# The recorded state word: validated against a fixed list; anything
# else - missing, corrupt, or a special file - counts as uncommitted.
txn_state() {
    txn_state_word=prepared
    [ -f "$TXN_STATE" ] && [ ! -L "$TXN_STATE" ] || return 0
    txn_word "$TXN_STATE"
    case "$txn_word_value" in
        prepared|swapped|committed) txn_state_word=$txn_word_value ;;
        *) txn_state_word=prepared ;;
    esac
}

# A recorded hash: a fixed 64-character shape, data only.
txn_hash() {  # $1 = record file
    txn_word "$1"
    case "$txn_word_value" in
        *[!0-9a-f]*|'') txn_fail 'Corrupt transaction record.' ;;
        ????????????????????????????????????????????????????????????????) txn_hash_word=$txn_word_value ;;
        *) txn_fail 'Corrupt transaction record.' ;;
    esac
}

# The persisted cache record: whether an original cache existed and,
# if so, its hash. The marker is a mandatory part of every official
# transaction record: a missing one is inconsistent, so recovery is
# stopped and the record kept for inspection instead of guessed at.
# Sets txn_had_word, txn_cache_hash and txn_cache_exists.
txn_cache_record() {
    txn_had_word= txn_cache_hash= txn_cache_exists=0
    if [ -e "$TXN_CACHE" ] || [ -L "$TXN_CACHE" ]; then
        [ -f "$TXN_CACHE" ] && [ ! -L "$TXN_CACHE" ] \
            || txn_fail 'Unsafe transaction record.'
        txn_cache_exists=1
    fi
    if [ ! -e "$TXN_HAD" ] && [ ! -L "$TXN_HAD" ]; then
        txn_fail 'Corrupt transaction record. 缓存状态记录缺失、已停止恢复。'
    fi
    [ -f "$TXN_HAD" ] && [ ! -L "$TXN_HAD" ] || txn_fail 'Unsafe transaction record.'
    txn_word "$TXN_HAD"
    case "$txn_word_value" in
        0) [ "$txn_cache_exists" = 0 ] || txn_fail 'Corrupt transaction record.'
           [ ! -e "$TXN_CACHE_HASH" ] && [ ! -L "$TXN_CACHE_HASH" ] \
               || txn_fail 'Corrupt transaction record.'
           txn_had_word=0 ;;
        1) txn_hash "$TXN_CACHE_HASH"; txn_cache_hash=$txn_hash_word
           txn_had_word=1 ;;
        *) txn_fail 'Corrupt transaction record.' ;;
    esac
}

# The cache record re-read before any write in swap, commit and the
# committed recovery: had=1 requires the intact isolated cache with a
# matching hash, and had=0 forbids any cache-related leftover in the
# record. The rollback alone keeps its already-restored re-entry.
txn_cache_verify() {
    txn_cache_record
    if [ "$txn_had_word" = 1 ]; then
        [ "$txn_cache_exists" = 1 ] || txn_fail 'Corrupt transaction record.'
        [ "$(txn_sha "$TXN_CACHE")" = "$txn_cache_hash" ] \
            || txn_fail 'Old cache copy mismatch.'
    else
        [ "$txn_cache_exists" = 0 ] || txn_fail 'Corrupt transaction record.'
    fi
}

# Hash identity against the fixed pins - a 64-character shape alone
# is never enough. Sets txn_channel, txn_version and txn_hash.
txn_identify() {
    [ -f "$1" ] && [ ! -L "$1" ] || txn_fail 'Unsafe core file.'
    h=$(txn_sha "$1")
    case "$h" in
        "$BUILTIN_SHA256") txn_channel=builtin txn_version=$BUILTIN_VERSION ;;
        "$BETA_BIN_SHA256") txn_channel=beta txn_version=$BETA_VERSION ;;
        "$STABLE_BIN_SHA256") txn_channel=stable txn_version=$STABLE_VERSION ;;
        *) txn_fail 'Unknown core file.' ;;
    esac
    txn_hash=$h
}

txn_prepare() {
    txn_guard
    if [ -e "$TXN" ] || [ -L "$TXN" ] \
        || [ -e "$TXN_STAGE" ] || [ -L "$TXN_STAGE" ] \
        || [ -e "$TXN_CLEAN" ] || [ -L "$TXN_CLEAN" ]; then
        txn_fail 'A transaction record exists; run recover first.'
    fi
    current=$BASE/bin/sing-box
    [ -e "$current" ] || [ -L "$current" ] || txn_fail 'No current core.'
    txn_identify "$current"
    old_hash=$txn_hash old_version=$txn_version
    candidate=$BASE/bin/.studio-candidate
    [ -e "$candidate" ] || [ -L "$candidate" ] || txn_fail 'No staged core candidate.'
    txn_identify "$candidate"
    new_hash=$txn_hash new_version=$txn_version
    [ "$new_version" != "$old_version" ] || txn_fail 'Same core version.'
    prev=$BASE/bin/.studio-previous
    if [ -e "$prev" ] || [ -L "$prev" ]; then
        [ -f "$prev" ] && [ ! -L "$prev" ] || txn_fail 'Unsafe previous core.'
    fi
    # A trusted builtin baseline is required on every switch - an
    # existing previous core never exempts it.
    builtin=$BASE/bin/.studio-builtin
    [ -e "$builtin" ] || [ -L "$builtin" ] || txn_fail 'No builtin baseline.'
    [ -f "$builtin" ] && [ ! -L "$builtin" ] || txn_fail 'Unsafe builtin baseline.'
    [ "$(txn_sha "$builtin")" = "$BUILTIN_SHA256" ] || txn_fail 'Untrusted builtin baseline.'
    # The only cache file handled, and only as a plain file.
    cache=$BASE/cache.db
    cache_hash=
    if [ -e "$cache" ] || [ -L "$cache" ]; then
        [ -f "$cache" ] && [ ! -L "$cache" ] || txn_fail 'Unsafe cache file.'
        had=1 cache_hash=$(txn_sha "$cache")
    else
        had=0
    fi
    # The record is built complete in the staging directory and then
    # published by one atomic rename; a crash before the rename
    # leaves only the staging directory, and official data untouched.
    /system/bin/mkdir -m 700 "$TXN_STAGE" || txn_fail 'Cannot create the transaction record.'
    [ -d "$TXN_STAGE" ] && [ ! -L "$TXN_STAGE" ] || txn_fail 'Unsafe transaction record.'
    txn_put "$STAGE_OLD_HASH" "$old_hash"
    txn_put "$STAGE_NEW_HASH" "$new_hash"
    txn_put "$STAGE_HAD" "$had"
    [ "$had" = 0 ] || txn_put "$STAGE_CACHE_HASH" "$cache_hash"
    # An independently verified copy of the old core comes first; the
    # pins must recognize it, not just its recorded shape.
    txn_fresh "$STAGE_OLD"
    /system/bin/cp "$current" "$STAGE_OLD" || txn_fail 'Cannot copy the current core.'
    txn_identify "$STAGE_OLD"
    [ "$txn_hash" = "$old_hash" ] || txn_fail 'Old core copy mismatch.'
    txn_put "$STAGE_STATE" prepared
    # Publish: one rename within the same parent directory.
    /system/bin/mv -f "$TXN_STAGE" "$TXN" || txn_fail 'Cannot create the transaction record.'
    # Only now, with the record complete and published, is official
    # data touched: the old cache is isolated (the only cache handled).
    if [ "$had" = 1 ]; then
        /system/bin/mv -f "$cache" "$TXN_CACHE" || txn_fail 'Cannot isolate the old cache.'
        txn_plain "$TXN_CACHE" 'Unsafe transaction record.'
        [ "$(txn_sha "$TXN_CACHE")" = "$cache_hash" ] || txn_fail 'Old cache isolation mismatch.'
    fi
}

txn_swap() {
    txn_guard
    txn_record
    txn_state
    [ "$txn_state_word" = prepared ] || txn_fail 'Transaction not prepared.'
    txn_hash "$TXN_OLD_HASH"; old_hash=$txn_hash_word
    txn_hash "$TXN_NEW_HASH"; new_hash=$txn_hash_word
    txn_cache_verify
    current=$BASE/bin/sing-box
    candidate=$BASE/bin/.studio-candidate
    # Re-verified under the record: the old core, its copy, the candidate.
    txn_plain "$current" 'Unsafe core file.'
    [ "$(txn_sha "$current")" = "$old_hash" ] || txn_fail 'Current core changed.'
    txn_plain "$TXN_OLD" 'Unsafe transaction record.'
    [ "$(txn_sha "$TXN_OLD")" = "$old_hash" ] || txn_fail 'Old core copy mismatch.'
    txn_identify "$TXN_OLD"
    txn_plain "$candidate" 'Unsafe core file.'
    [ "$(txn_sha "$candidate")" = "$new_hash" ] || txn_fail 'Candidate changed.'
    txn_identify "$candidate"
    # The new copy is re-verified on the same filesystem as the target.
    [ "$(/system/bin/stat -c %d "$TXN")" = "$(/system/bin/stat -c %d "$BASE/bin")" ] \
        || txn_fail 'Cross-filesystem transaction.'
    txn_fresh "$TXN_NEW"
    /system/bin/cp "$candidate" "$TXN_NEW" || txn_fail 'Cannot copy the candidate.'
    [ "$(txn_sha "$TXN_NEW")" = "$new_hash" ] || txn_fail 'New core copy mismatch.'
    /system/bin/chmod 700 "$TXN_NEW"
    # Atomic overwrite of the running path: the original is never
    # moved away first, so bin/sing-box never goes missing.
    /system/bin/mv -f "$TXN_NEW" "$current" || txn_fail 'Cannot install the new core.'
    /system/bin/chmod 700 "$current"
    [ "$(txn_sha "$current")" = "$new_hash" ] || txn_fail 'New core install mismatch.'
    txn_put "$TXN_STATE" swapped
}

txn_commit() {
    txn_guard
    txn_record
    txn_state
    [ "$txn_state_word" = swapped ] || txn_fail 'Transaction not swapped.'
    txn_hash "$TXN_OLD_HASH"; old_hash=$txn_hash_word
    txn_hash "$TXN_NEW_HASH"; new_hash=$txn_hash_word
    txn_cache_verify
    current=$BASE/bin/sing-box
    candidate=$BASE/bin/.studio-candidate
    # Everything is re-verified against the record and the fixed pins
    # before the commit point: the installed core, the candidate, and
    # the old copy that is about to become the previous core.
    txn_plain "$current" 'Unsafe core file.'
    [ "$(txn_sha "$current")" = "$new_hash" ] || txn_fail 'Installed core changed.'
    txn_identify "$current"
    txn_plain "$candidate" 'Unsafe core file.'
    [ "$(txn_sha "$candidate")" = "$new_hash" ] || txn_fail 'Candidate changed.'
    txn_identify "$candidate"
    txn_plain "$TXN_OLD" 'Unsafe transaction record.'
    [ "$(txn_sha "$TXN_OLD")" = "$old_hash" ] || txn_fail 'Old core copy mismatch.'
    txn_identify "$TXN_OLD"
    prev=$BASE/bin/.studio-previous
    if [ -e "$prev" ] || [ -L "$prev" ]; then
        [ -f "$prev" ] && [ ! -L "$prev" ] || txn_fail 'Unsafe previous core.'
    fi
    # The commit point: after this word, recover finishes the cleanup
    # instead of rolling back.
    txn_put "$TXN_STATE" committed
    # The old core becomes the previous one; only now may an existing
    # .studio-previous be replaced.
    /system/bin/mv -f "$TXN_OLD" "$prev" || txn_fail 'Cannot publish the previous core.'
    /system/bin/rm -f "$candidate" || txn_fail 'Cannot consume the candidate.'
    # The record - and with it the isolated old cache - is discarded:
    # a successful switch does not reuse the old cache. It is renamed
    # into the dedicated cleanup directory first, so an interruption
    # never leaves a half-deleted record that could not be recovered.
    txn_fresh "$TXN_CLEAN"
    /system/bin/mv -f "$TXN" "$TXN_CLEAN" || txn_fail 'Cannot clean the transaction record.'
    /system/bin/rm -rf "$TXN_CLEAN" || txn_fail 'Cannot clean the transaction record.'
    /system/bin/printf 'Committed core transaction.\n'
}

txn_rollback() {
    txn_guard
    txn_record
    txn_state
    [ "$txn_state_word" != committed ] || txn_fail 'Transaction already committed.'
    txn_hash "$TXN_OLD_HASH"; old_hash=$txn_hash_word
    # The cache record is read before anything is moved, and the
    # restore target is checked up front: a directory or link at the
    # cache path would swallow the isolated cache (mv moves INTO a
    # directory) or follow a link outside, and a lost marker with an
    # isolated cache present is kept for inspection instead of
    # silently deleted.
    txn_cache_record
    cache=$BASE/cache.db
    if [ "$txn_had_word" = 1 ]; then
        if [ "$txn_cache_exists" = 1 ]; then
            if [ -e "$cache" ] || [ -L "$cache" ]; then
                txn_plain "$cache" 'Unsafe cache file.'
            fi
        elif [ -e "$cache" ] || [ -L "$cache" ]; then
            txn_plain "$cache" 'Unsafe cache file.'
        else
            # The isolated cache is gone and was never restored.
            txn_fail 'Original cache changed.'
        fi
    elif [ -e "$cache" ] || [ -L "$cache" ]; then
        txn_plain "$cache" 'Unsafe cache file.'
    fi
    current=$BASE/bin/sing-box
    [ -f "$current" ] && [ ! -L "$current" ] || txn_fail 'Unsafe current core.'
    if [ -f "$TXN_OLD" ] && [ ! -L "$TXN_OLD" ]; then
        if [ "$(txn_sha "$TXN_OLD")" = "$old_hash" ]; then
            # The pins must recognize the old copy as well.
            txn_identify "$TXN_OLD"
            # Restore from a copy of the copy: the record stays usable
            # if this, too, is interrupted. A partial stage left behind
            # is redone; a complete one is resumed.
            if [ -e "$TXN_RST" ] || [ -L "$TXN_RST" ]; then
                [ -f "$TXN_RST" ] && [ ! -L "$TXN_RST" ] \
                    || txn_fail 'Unsafe transaction record.'
                if [ "$(txn_sha "$TXN_RST")" != "$old_hash" ]; then
                    /system/bin/rm -f "$TXN_RST" \
                        || txn_fail 'Cannot clean the staging copy.'
                fi
            fi
            if [ ! -e "$TXN_RST" ] && [ ! -L "$TXN_RST" ]; then
                /system/bin/cp "$TXN_OLD" "$TXN_RST" || txn_fail 'Cannot stage the old core.'
                [ "$(txn_sha "$TXN_RST")" = "$old_hash" ] || txn_fail 'Old core restore mismatch.'
            fi
            /system/bin/chmod 700 "$TXN_RST"
            /system/bin/mv -f "$TXN_RST" "$current" || txn_fail 'Cannot restore the old core.'
            /system/bin/chmod 700 "$current"
            [ "$(txn_sha "$current")" = "$old_hash" ] || txn_fail 'Old core restore mismatch.'
        elif [ "$(txn_sha "$current")" = "$old_hash" ]; then
            # A half-copied old record, but the swap never happened:
            # the running core was never replaced.
            :
        else
            txn_fail 'Old core copy mismatch.'
        fi
    else
        [ ! -e "$TXN_OLD" ] && [ ! -L "$TXN_OLD" ] || txn_fail 'Unsafe transaction record.'
        [ "$(txn_sha "$current")" = "$old_hash" ] || txn_fail 'Current core changed.'
    fi
    # The cache returns exactly as it was. An isolated original is
    # moved back; one that was never isolated is still the original
    # and must be left alone - above all on a re-entry after it has
    # already been restored, it is never mistaken for a new cache.
    # A cache that only appeared during the transaction is removed,
    # and an originally absent cache stays absent.
    if [ "$txn_had_word" = 1 ]; then
        if [ "$txn_cache_exists" = 1 ]; then
            [ "$(txn_sha "$TXN_CACHE")" = "$txn_cache_hash" ] \
                || txn_fail 'Old cache copy mismatch.'
            /system/bin/mv -f "$TXN_CACHE" "$cache" \
                || txn_fail 'Cannot restore the old cache.'
        else
            [ "$(txn_sha "$cache")" = "$txn_cache_hash" ] \
                || txn_fail 'Original cache changed.'
        fi
    elif [ "$txn_had_word" = 0 ]; then
        if [ -e "$cache" ] || [ -L "$cache" ]; then
            /system/bin/rm -f "$cache" || txn_fail 'Cannot remove the new cache.'
        fi
    fi
    # Renamed into the dedicated cleanup directory before it is
    # deleted, so an interruption never leaves a half-deleted record
    # that could not be recovered.
    txn_fresh "$TXN_CLEAN"
    /system/bin/mv -f "$TXN" "$TXN_CLEAN" || txn_fail 'Cannot clean the transaction record.'
    /system/bin/rm -rf "$TXN_CLEAN" || txn_fail 'Cannot clean the transaction record.'
    /system/bin/printf 'Rolled back core transaction.\n'
}

# Re-enterable recovery after an interruption: a committed record is
# finished, everything else is rolled back automatically. A leftover
# staging directory was never published - official data is untouched,
# so it is safely discarded; a leftover cleanup directory means the
# transaction was already fully applied and only the deletion was
# interrupted, so it is finished. Both are safe to run again after.
txn_recover() {
    txn_guard
    if [ ! -e "$TXN" ] && [ ! -L "$TXN" ]; then
        if [ -e "$TXN_STAGE" ] || [ -L "$TXN_STAGE" ]; then
            [ -d "$TXN_STAGE" ] && [ ! -L "$TXN_STAGE" ] \
                || txn_fail 'Unsafe transaction record.'
            /system/bin/rm -rf "$TXN_STAGE" \
                || txn_fail 'Cannot clean the transaction record.'
            /system/bin/printf 'Discarded an unfinished core transaction.\n'
            return 0
        fi
        if [ -e "$TXN_CLEAN" ] || [ -L "$TXN_CLEAN" ]; then
            [ -d "$TXN_CLEAN" ] && [ ! -L "$TXN_CLEAN" ] \
                || txn_fail 'Unsafe transaction record.'
            /system/bin/rm -rf "$TXN_CLEAN" \
                || txn_fail 'Cannot clean the transaction record.'
            /system/bin/printf 'Finished cleaning a core transaction.\n'
            return 0
        fi
        /system/bin/printf 'No core transaction to recover.\n'
        return 0
    fi
    [ -d "$TXN" ] && [ ! -L "$TXN" ] || txn_fail 'Unsafe transaction record.'
    txn_state
    if [ "$txn_state_word" = committed ]; then
        # Finish the committed cleanup. Everything already done is
        # verified against the record and the pins before it is
        # trusted again.
        txn_hash "$TXN_NEW_HASH"; new_hash=$txn_hash_word
        txn_hash "$TXN_OLD_HASH"; old_hash=$txn_hash_word
        txn_cache_verify
        current=$BASE/bin/sing-box
        txn_plain "$current" 'Unsafe core file.'
        [ "$(txn_sha "$current")" = "$new_hash" ] || txn_fail 'Installed core changed.'
        txn_identify "$current"
        prev=$BASE/bin/.studio-previous
        if [ -f "$TXN_OLD" ] && [ ! -L "$TXN_OLD" ]; then
            [ "$(txn_sha "$TXN_OLD")" = "$old_hash" ] || txn_fail 'Old core copy mismatch.'
            txn_identify "$TXN_OLD"
            if [ -e "$prev" ] || [ -L "$prev" ]; then
                [ -f "$prev" ] && [ ! -L "$prev" ] || txn_fail 'Unsafe previous core.'
            fi
            /system/bin/mv -f "$TXN_OLD" "$prev" \
                || txn_fail 'Cannot publish the previous core.'
        else
            [ ! -e "$TXN_OLD" ] && [ ! -L "$TXN_OLD" ] || txn_fail 'Unsafe transaction record.'
            # Already published: the previous core is verified against
            # the record and the pins before the cleanup continues.
            txn_plain "$prev" 'Unsafe previous core.'
            [ "$(txn_sha "$prev")" = "$old_hash" ] || txn_fail 'Previous core mismatch.'
            txn_identify "$prev"
        fi
        # Only the recorded candidate is consumed; a different one
        # staged after the interruption - or an unsafe path - is left
        # alone.
        candidate=$BASE/bin/.studio-candidate
        if [ -f "$candidate" ] && [ ! -L "$candidate" ] \
            && [ "$(txn_sha "$candidate")" = "$new_hash" ]; then
            /system/bin/rm -f "$candidate" || txn_fail 'Cannot consume the candidate.'
        fi
        txn_fresh "$TXN_CLEAN"
        /system/bin/mv -f "$TXN" "$TXN_CLEAN" \
            || txn_fail 'Cannot clean the transaction record.'
        /system/bin/rm -rf "$TXN_CLEAN" \
            || txn_fail 'Cannot clean the transaction record.'
        /system/bin/printf 'Finished committed core transaction.\n'
    else
        txn_rollback
    fi
}
