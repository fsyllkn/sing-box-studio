# studio-core-service.sh - internal core-switch service-state library.
#
# This file is a function library to be SOURCED; it has no direct
# execution entry; it is sourced by studio-core.sh alone.
# Caller contract: the caller already holds the action lock and has
# already sourced the lifecycle.sh it runs next to, which provides
# the BASE/R/MOD paths and the service_state and guard_free functions.
# This library takes no lock of its own. The snapshot, scan, match
# and confirm gates only READ the runtime state; the switch then
# stops the confirmed supervisor and core by the service-control
# protocol, and the restore starts the fixed action entry alone
# to bring the original on back - an original off stays off.
#
# A switch may only begin from a state that a later restart reproduces:
#   - service=on with status=running, active.mode=user, and the saved
#     complete config present exactly when the complete-mode flag is
#     (a plain, non-linked file whenever present), or
#   - service=off with the watcher guard free.
# Everything else - the fallback, setup, default and
# running_default_providers recovery statuses, recovering, stopping,
# unknown and blocked, a held guard, and any link or special file
# where a plain one is required - is refused. Foreign sing-box process
# exclusion is a separate later step and is intentionally not done
# here.
#
#   core_switch_snapshot   read-only pre-flight gate; on success sets
#                          core_switch_was to 'on' or 'off'
#   core_switch_match_pids pure validation of the foreign-process scan
#                          for the switch: on accepts only the core's
#                          own PID, off only an empty list; everything
#                          else - extra entries, duplicates, non
#                          -numbers, zero, an unknown state - is refused
#                          with a non-zero status. No lookup, no
#                          signalling, no file access: the caller owns
#                          the scan, this only judges its result.
#   core_switch_scan_pids  run the fixed system listing and collect
#                          every sing-box PID - by name or by the last
#                          path segment - into svc_scan_pids; a failed
#                          command, a missing or wrong header, a
#                          listing that cannot even show the shell
#                          reading it, or a line that cannot be parsed
#                          is refused. An error is never swallowed
#                          into an empty list.
#   core_switch_preflight  run the three gates in their fixed order -
#                          snapshot, scan, match; the first failure
#                          stops the check. Adds no entry point and
#                          takes no locks: the recorded original state
#                          and the lifecycle-confirmed core PID stay
#                          with the caller.
#   core_switch_confirm_stopped  the last read-only confirmation after
#                          a waited-out stop, with the action lock
#                          held by the caller: both previously
#                          confirmed PIDs must be gone (the lifecycle's
#                          own alive is the judge), the runtime pid
#                          records and the whole watcher lock path must
#                          be gone too - any leftover of it, in any
#                          form, breaks the later restart - the status
#                          file must say
#                          stopped, the watcher guard must be safe and
#                          free, and the fixed scan must come back
#                          empty under the off match; the recorded
#                          switch state stays untouched.
#   core_switch_request_stop  the stop request itself, under the
#                          action lock the caller already holds and
#                          after a passed on pre-flight: two different
#                          confirmed PIDs, the pre-flight re-run before
#                          anything is written (still on, both PIDs
#                          unchanged), then the one-word marker for
#                          this supervisor alone, exactly by the
#                          service-control protocol; no waiting, no
#                          signals, no restart. The one internal
#                          three-word form - the two PIDs plus
#                          failed_start - swaps that pre-flight for the
#                          failed-start gate over the same shell's
#                          captured restart receipt: the pair must be
#                          the receipt pair, the state on in one of
#                          the four statuses a failed start itself
#                          leaves, read both before and after the one
#                          scan, and both readings must confirm the
#                          same supervisor and core; a running service
#                          is not a failed start and keeps the
#                          two-word form.
#   core_switch_wait_stopped  the bounded wait for the requested
#                          stop, under the action lock the caller
#                          holds: the lifecycle clock paces a ten
#                          second ceiling in tenths of a second, both
#                          confirmed PIDs must exit on their own,
#                          then the marker must be gone and the
#                          read-only confirmation runs once; a
#                          timeout or a failed confirmation refuses -
#                          nothing is force-stopped, deleted or
#                          re-requested.
#   core_switch_restore_plan  the read-only decision for the restore
#                          after the core swap: the argument is the
#                          recorded original state, the pre-flight
#                          runs once more in a sub-shell - the current
#                          state must be off with a clean listing, and
#                          none of the sub-shell's variables reach
#                          the caller - and no leftover lock path or
#                          pid record may remain; only then the
#                          restore action is decided: start when the
#                          original state was on, keep_stopped when it
#                          was off. Decision only - nothing is
#                          started, stopped or written.
#   core_switch_run_restore  the restore execution: keep_stopped
#                          succeeds at once and calls nothing; start
#                          hands the restart to the fixed action entry
#                          after checking the real, non-link module
#                          paths - the plain start closes the
#                          inherited lock descriptors for the child
#                          and discards its raw output, while the
#                          one two-word form, start locked, is the
#                          switch handover: the caller's own held
#                          action lock (fd 8) and BASE lock (fd 7) are
#                          handed to the entry as fd 9 and fd 7, and
#                          the one fd 6 receipt line is captured - the
#                          two reported PIDs are recorded as
#                          svc_run_sup_pid and svc_run_core_pid, and
#                          a missing or malformed receipt is refused
#                          like a failed start; every refusal - a bad
#                          action, a missing or unsafe path, a failed
#                          start, a failed handover or a bad receipt -
#                          is spoken and returned, never an exit, so
#                          the caller can fall back - the function
#                          takes no lock of its own, no production
#                          wiring, and a zero status is not health.
#   core_switch_restore_checked  the checked restore in one sub-shell:
#                          the body itself is the sub-shell, so every
#                          refusal - its own and every one spoken by
#                          the steps it calls - is that sub-shell
#                          exiting, which the caller catches in a
#                          plain if as a non-zero status, while not
#                          one intermediate variable reaches it. $1 is
#                          the original state recorded before the
#                          switch, and the plan decides on it first:
#                          an original off is confirmed stopped by
#                          the plan alone and nothing is ever started
#                          for it; an original on gets exactly one
#                          locked start, and only once that command
#                          has reported success does the whole
#                          pre-flight run once more over the
#                          restarted service - it must be on again,
#                          running the saved user configuration with
#                          its own core PID the only sing-box in the
#                          listing, and the supervisor and core the
#                          lifecycle confirms must be exactly the two
#                          PIDs the entry reported - or the restore
#                          refuses; a refused identity is only
#                          refused, nothing is stopped or rolled back
#                          for it. No
#                          polling, no retry, no second start, no new
#                          entry point and no transaction.

case "${0##*/}" in studio-core-service.sh)
    echo 'studio-core-service: this library is sourced, not executed.' >&2
    exit 1 ;;
esac

svc_fail() { echo "studio-core-service: $*" >&2; exit 1; }

# Real directories only: a read through a link would follow it outside.
svc_guard() {
    [ -n "${BASE:-}" ] && [ -n "${R:-}" ] || svc_fail 'Missing base paths.'
    [ -d "$BASE" ] && [ ! -L "$BASE" ] || svc_fail 'Unsafe base directory.'
    [ -d "$R" ] && [ ! -L "$R" ] || svc_fail 'Unsafe runtime directory.'
}

core_switch_snapshot() {
    svc_guard
    # service_state reports through its variables; its return status
    # carries no meaning and must not kill a set -e caller.
    service_state || :
    case "$service" in
        on)
            # Only a healthy user run may be interrupted: the recovery
            # and setup statuses must never be cut short by a switch.
            case "$status" in
                running) ;;
                fallback|setup|default|running_default_providers)
                    svc_fail 'Service is not running the saved user configuration.' ;;
                *) svc_fail 'Unexpected service status.' ;;
            esac
            # The mode of the running core: a plain file only, and the
            # content decides - never a link or a special file.
            svc_mode=$R/active.mode
            if [ -e "$svc_mode" ] || [ -L "$svc_mode" ]; then
                [ -f "$svc_mode" ] && [ ! -L "$svc_mode" ] \
                    || svc_fail 'Unsafe active mode file.'
            else
                svc_fail 'Missing active mode.'
            fi
            [ "$(/system/bin/cat "$svc_mode" 2>/dev/null)" = user ] \
                || svc_fail 'Service is not running in user mode.'
            # A restart must rebuild the very same configuration: the
            # saved complete config and the complete-mode flag stand
            # and fall together, and both are plain files when present.
            svc_full=$BASE/config/config.json
            svc_flag=$R/.complete-mode
            svc_has_full=0 svc_has_flag=0
            if [ -e "$svc_full" ] || [ -L "$svc_full" ]; then
                [ -f "$svc_full" ] && [ ! -L "$svc_full" ] \
                    || svc_fail 'Unsafe complete config.'
                svc_has_full=1
            fi
            if [ -e "$svc_flag" ] || [ -L "$svc_flag" ]; then
                [ -f "$svc_flag" ] && [ ! -L "$svc_flag" ] \
                    || svc_fail 'Unsafe complete-mode flag.'
                svc_has_flag=1
            fi
            [ "$svc_has_full" = "$svc_has_flag" ] \
                || svc_fail 'Inconsistent complete-mode state.'
            core_switch_was=on
            ;;
        off)
            # A stopped service must be at rest. A guard that exists at
            # all must be a plain file - opening a FIFO or a directory,
            # or following a link outside, must never happen - and the
            # guard must not be held.
            svc_guard_file=$R/watcher.guard
            if [ -e "$svc_guard_file" ] || [ -L "$svc_guard_file" ]; then
                [ -f "$svc_guard_file" ] && [ ! -L "$svc_guard_file" ] \
                    || svc_fail 'Unsafe watcher guard path.'
            fi
            guard_free || svc_fail 'The watcher guard is held.'
            core_switch_was=off
            ;;
        recovering) svc_fail 'Service is recovering.' ;;
        stopping) svc_fail 'Service is stopping.' ;;
        unknown) svc_fail 'Service state is unknown.' ;;
        blocked) svc_fail 'Service state is blocked.' ;;
        *) svc_fail 'Service state is unknown.' ;;
    esac
}

# Pure validation of the foreign-process scan for the switch: $1 is the
# recorded on/off snapshot, $2 the core PID the lifecycle confirmed
# (ignored when off - a leftover record means nothing is running), and
# $3 the raw list string a successful scan produced. On: exactly one
# valid PID, and it is the core itself. Off: no PID at all. Anything
# else - extra entries, duplicates, non-numbers, zero, an unknown
# state - is refused with a non-zero status. The scan itself belongs
# to the caller: nothing is looked up, nothing is signalled, no file
# is touched, and no command is ever re-assembled from the input.
core_switch_match_pids() {
    [ "$#" -eq 3 ] || svc_fail 'Bad arguments.'
    svc_pids_state=$1
    svc_pids_core=$2
    svc_pids_raw=$3
    case "$svc_pids_state" in
        on|off) ;;
        *) svc_fail 'Unknown switch state.' ;;
    esac
    # The raw list is split inside a command substitution, on
    # whitespace only and with pathname expansion switched off: the
    # caller's positional parameters stay untouched, and a word that
    # looks like a pattern stays the literal word it is.
    svc_pids_list=$(set -f; set -- $svc_pids_raw; /system/bin/printf '%s %s' "$#" "${1:-}")
    svc_pids_count=${svc_pids_list%% *}
    svc_pids_word=${svc_pids_list#* }
    if [ "$svc_pids_state" = off ]; then
        # Off ignores the recorded core PID: whatever the scan found
        # is a foreign process. A blank or empty list is the only pass.
        [ "$svc_pids_count" = 0 ] || svc_fail 'Foreign sing-box processes.'
        return 0
    fi
    # On: exactly one PID, and it is the core itself. Zero, a leading
    # zero or any non-digit is not a PID.
    [ "$svc_pids_count" = 1 ] || svc_fail 'Foreign sing-box processes.'
    case "$svc_pids_word" in
        ''|*[!0-9]*|0*) svc_fail 'Invalid sing-box PID.' ;;
    esac
    [ "$svc_pids_word" = "$svc_pids_core" ] || svc_fail 'Foreign sing-box processes.'
    return 0
}

# Run the fixed system listing - the ps command on its fixed absolute
# path, with -A -o PID,NAME, never anything from the environment - and
# collect the PID of every process whose name is sing-box or whose
# name's last path segment is sing-box.
# Sets svc_scan_pids to the space-separated PID list, empty when
# nothing matches. The listing must succeed, carry the PID NAME header,
# and show the very shell running this check: a listing that cannot
# even see its own reader is not trusted, and neither is a line that
# cannot be parsed. A failure is refused; it is never swallowed into
# an empty list. Nothing is signalled and no other process is looked
# at beyond this one listing.
core_switch_scan_pids() {
    svc_scan_pids=
    svc_scan_out=$(/system/bin/ps -A -o PID,NAME) \
        || svc_fail 'The process listing failed.'
    svc_scan_rc=0
    svc_scan_pids=$(/system/bin/printf '%s\n' "$svc_scan_out" | /system/bin/awk -v self="$$" '
        NR == 1 {
            if (NF != 2 || $1 != "PID" || $2 != "NAME") bad = 1
            next
        }
        NF == 0 { next }
        # A data row carries a PID and a name; a name may continue in
        # further columns, but a row without both parts cannot be
        # parsed.
        NF < 2 { bad = 1; next }
        $1 !~ /^[1-9][0-9]*$/ { bad = 1; next }
        $1 == self { seen = 1 }
        $2 == "sing-box" || $2 ~ /\/sing-box$/ { pids = pids " " $1 }
        END {
            if (bad) exit 3
            if (!seen) exit 5
            printf "%s", substr(pids, 2)
        }
    ') || svc_scan_rc=$?
    case "$svc_scan_rc" in
        0) ;;
        3) svc_fail 'The process listing cannot be parsed.' ;;
        5) svc_fail 'The process listing is incomplete.' ;;
        *) svc_fail 'The process listing cannot be parsed.' ;;
    esac
    return 0
}

# The switch pre-flight, in its fixed order: the read-only state
# snapshot, then the fixed process listing, then the match of the
# listing against the snapshot - the core PID is the one the lifecycle
# confirmed, and a leftover record is ignored when off. The first gate
# that fails stops the whole check; nothing has been started, stopped
# or written by then. This only chains the three gates - it adds no
# entry point and takes no locks - and the recorded original state and
# the confirmed core PID stay with the caller.
core_switch_preflight() {
    core_switch_snapshot
    core_switch_scan_pids
    core_switch_match_pids "$core_switch_was" "${core:-}" "$svc_scan_pids"
    return 0
}

# The last, read-only confirmation after a stop has been waited out:
# the caller already holds the action lock, and this only judges the
# result. $1 and $2 are the supervisor and core PIDs confirmed earlier
# - both must be valid PIDs greater than 1 - and neither may still be
# alive, by the lifecycle's own alive. R/watcher.lock must be gone
# completely - the watcher cannot restart later otherwise - and the
# parent is judged before any child under it is ever looked at: a
# directory, a plain file, a FIFO, a link, even a dangling one, all
# count as a leftover. R/core.pid may not remain either, in any form.
# R/status must be a plain file saying stopped.
# The watcher guard must be safe and free, and the fixed scan must
# come back empty under the off match; the leftover confirmed core PID
# is ignored there. A failure refuses, and the recorded switch state
# (core_switch_was) is never touched. Nothing is waited for, stopped,
# signalled or locked here, and this adds no execution entry.
core_switch_confirm_stopped() {
    [ "$#" -eq 2 ] || svc_fail 'Bad arguments.'
    svc_stop_sup=$1
    svc_stop_core=$2
    for svc_stop_pid in "$svc_stop_sup" "$svc_stop_core"; do
        case "$svc_stop_pid" in
            ''|*[!0-9]*|0*) svc_fail 'Invalid process ID.' ;;
        esac
        [ "$svc_stop_pid" -gt 1 ] || svc_fail 'Invalid process ID.'
    done
    # Both must be gone; the lifecycle's own liveness check decides.
    alive "$svc_stop_sup" && svc_fail 'The supervisor is still running.'
    alive "$svc_stop_core" && svc_fail 'The core is still running.'
    # The watcher lock path must be gone completely - the watcher cannot
    # take it back over a leftover - and the parent is judged before any
    # child under it is ever looked at: a directory, a plain file, a
    # FIFO, a link, even a dangling one, all count as a leftover.
    if [ -e "$R/watcher.lock" ] || [ -L "$R/watcher.lock" ]; then
        svc_fail 'The watcher lock is still present.'
    fi
    # The core pid record may not remain either, in any form: a
    # dangling link counts as remaining.
    if [ -e "$R/core.pid" ] || [ -L "$R/core.pid" ]; then
        svc_fail 'The runtime still records a process.'
    fi
    # The status file: a plain file, and it says stopped.
    svc_stop_status=$R/status
    [ -f "$svc_stop_status" ] && [ ! -L "$svc_stop_status" ] \
        || svc_fail 'Unsafe status file.'
    [ "$(/system/bin/cat "$svc_stop_status" 2>/dev/null)" = stopped ] \
        || svc_fail 'The service did not stop.'
    # The watcher guard: safe to open, and free.
    svc_stop_guard=$R/watcher.guard
    if [ -e "$svc_stop_guard" ] || [ -L "$svc_stop_guard" ]; then
        [ -f "$svc_stop_guard" ] && [ ! -L "$svc_stop_guard" ] \
            || svc_fail 'Unsafe watcher guard path.'
    fi
    guard_free || svc_fail 'The watcher guard is held.'
    # The fixed listing must be empty of sing-box, judged by the off
    # match; the leftover confirmed core PID is ignored there.
    core_switch_scan_pids
    core_switch_match_pids off '' "$svc_scan_pids"
    return 0
}

# The stop request itself, under the action lock the caller already
# holds, after a passed on pre-flight. $1 and $2 are the supervisor
# and core PIDs confirmed earlier - two different valid PIDs, each
# greater than 1. Before anything is written the whole pre-flight
# runs again: the service must still be on, the listing still clean,
# and both confirmed PIDs unchanged - a stale pair is never addressed.
# Then the one-word stop marker for this supervisor alone goes out,
# exactly by the service-control protocol, one call, one target. The
# marker and its staging path must not exist beforehand, in any form:
# a dangling link counts as existing, and a leftover staging path
# means someone is mid-publish. A failed write is refused, and the
# marker is never overwritten. Nothing is waited for and no signal is
# ever sent: the watcher sees the marker and reaps its children
# itself. This adds no execution entry and starts or stops nothing
# on its own.
#
# The one three-word form - supervisor, core, failed_start - is the
# internal stop of a restart whose start command already reported
# success but whose service never reached the saved user run. It
# replaces the plain pre-flight, and only in the same shell that
# captured the restart receipt: the two arguments must be exactly
# the recorded receipt pair - a start that proved no receipt is never
# stopped by name - and the state must be on in one of the four
# statuses a failed start itself leaves. That state is read both
# before and after the one scan, the scan matched against the
# confirmed core so no foreign process is addressed, and both
# readings must show the same supervisor and core as the given pair.
# A running service is not a failed start: it keeps the two-word
# form and its stricter gate. Any other third word, and any other
# argument count, is refused; the marker write itself is the very
# same single protocol call.
core_switch_request_stop() {
    svc_req_failed=
    if [ "$#" -eq 3 ]; then
        [ "$3" = failed_start ] || svc_fail 'Bad arguments.'
        svc_req_failed=1
    else
        [ "$#" -eq 2 ] || svc_fail 'Bad arguments.'
    fi
    svc_req_sup=$1
    svc_req_core=$2
    for svc_req_pid in "$svc_req_sup" "$svc_req_core"; do
        case "$svc_req_pid" in
            ''|*[!0-9]*|0*) svc_fail 'Invalid process ID.' ;;
        esac
        [ "$svc_req_pid" -gt 1 ] || svc_fail 'Invalid process ID.'
    done
    [ "$svc_req_sup" != "$svc_req_core" ] || svc_fail 'Invalid process ID.'
    if [ -n "$svc_req_failed" ]; then
        # Only the restarted pair itself is addressed, and only by the
        # receipt that proved it: a pair that differs in either word
        # - or a start that proved no receipt at all - is refused.
        [ "$svc_req_sup" = "${svc_run_sup_pid:-}" ] \
            && [ "$svc_req_core" = "${svc_run_core_pid:-}" ] \
            || svc_fail 'The restart receipt does not match.'
        # The failed-start state, read the first time: on, in one of
        # the four statuses a failed start itself leaves, with the
        # same pair the receipt reported.
        svc_guard
        service_state || :
        [ "$service" = on ] || svc_fail 'The service is not on.'
        case "$status" in
            fallback|default|setup|running_default_providers) ;;
            *) svc_fail 'The service is not in a failed start.' ;;
        esac
        [ "$supervisor" = "$svc_req_sup" ] && [ "$core" = "$svc_req_core" ] \
            || svc_fail 'The confirmed process identity changed.'
        core_switch_scan_pids
        core_switch_match_pids on "$core" "$svc_scan_pids"
        # And read again after the scan: a state that changed in
        # between, or a pair that was replaced in between, is never
        # addressed by the stale receipt.
        service_state || :
        [ "$service" = on ] || svc_fail 'The service is not on.'
        case "$status" in
            fallback|default|setup|running_default_providers) ;;
            *) svc_fail 'The service is not in a failed start.' ;;
        esac
        [ "$supervisor" = "$svc_req_sup" ] && [ "$core" = "$svc_req_core" ] \
            || svc_fail 'The confirmed process identity changed.'
    else
        # The whole pre-flight again, under the lock the caller holds:
        # still on, and the scan still clean.
        core_switch_preflight
        [ "$core_switch_was" = on ] || svc_fail 'The service is not on.'
        [ "$supervisor" = "$svc_req_sup" ] && [ "$core" = "$svc_req_core" ] \
            || svc_fail 'The confirmed process identity changed.'
    fi
    # The single marker, for this supervisor only: neither the marker
    # nor its staging path may exist, in any form.
    svc_req_target=$R/stop.$svc_req_sup
    for svc_req_path in "$svc_req_target" "$svc_req_target.new.$$"; do
        [ ! -e "$svc_req_path" ] && [ ! -L "$svc_req_path" ] \
            || svc_fail 'A stop marker is already present.'
    done
    publish "$svc_req_target" stop || svc_fail 'The stop request failed.'
    return 0
}

# The bounded wait after a successful stop request, under the action
# lock the caller already holds. $1 and $2 are the supervisor and
# core PIDs confirmed earlier - two different valid PIDs, each
# greater than 1. The lifecycle clock paces the wait in tenths of a
# second, with the fixed tenth-of-a-second sleep between checks, for
# at most ten seconds; both processes must exit on their own - no
# signal is ever sent, and the stop request is never repeated. Once
# both are gone the stop marker must be gone too, in any form, and
# the read-only confirmation runs once over the whole result. A
# timeout, a leftover marker or a failed confirmation refuses. This
# adds no execution entry and deletes nothing.
core_switch_wait_stopped() {
    [ "$#" -eq 2 ] || svc_fail 'Bad arguments.'
    svc_wait_sup=$1
    svc_wait_core=$2
    for svc_wait_pid in "$svc_wait_sup" "$svc_wait_core"; do
        case "$svc_wait_pid" in
            ''|*[!0-9]*|0*) svc_fail 'Invalid process ID.' ;;
        esac
        [ "$svc_wait_pid" -gt 1 ] || svc_fail 'Invalid process ID.'
    done
    [ "$svc_wait_sup" != "$svc_wait_core" ] || svc_fail 'Invalid process ID.'
    clock
    svc_wait_end=$((now + 100))
    while :; do
        if ! alive "$svc_wait_sup" && ! alive "$svc_wait_core"; then
            break
        fi
        clock
        [ "$now" -lt "$svc_wait_end" ] \
            || svc_fail 'The service did not stop in time.'
        /system/bin/sleep 0.1
    done
    # Both exited on their own: the marker they answered to must be
    # gone too - in any form, a dangling link counts as present. It
    # is never removed here.
    svc_wait_marker=$R/stop.$svc_wait_sup
    [ ! -e "$svc_wait_marker" ] && [ ! -L "$svc_wait_marker" ] \
        || svc_fail 'The stop marker is still present.'
    # The one full read-only confirmation over the whole result.
    core_switch_confirm_stopped "$svc_wait_sup" "$svc_wait_core"
    return 0
}

# The read-only decision for the restore after the core swap. $1 is
# the original state recorded before the switch - on or off. The
# whole pre-flight runs once more, but in a sub-shell: only its
# verdict crosses back, so the caller's recorded state and its
# confirmed PIDs stay exactly as they were. The current state must
# be off with a clean listing - a service that is on again, or still
# conflicted, refuses - and no leftover lock path or pid record may
# remain, in any form. Only then is the action decided: start when
# the original state was on, keep_stopped when it was off. This only
# decides - nothing is started, stopped, written or signalled, and
# this adds no execution entry.
core_switch_restore_plan() {
    [ "$#" -eq 1 ] || svc_fail 'Bad arguments.'
    svc_plan_was=$1
    case "$svc_plan_was" in
        on|off) ;;
        *) svc_fail 'Bad arguments.' ;;
    esac
    # The whole pre-flight in a sub-shell: the current state must be
    # off with a clean listing, and none of its variables survive
    # into the caller's.
    ( core_switch_preflight && [ "$core_switch_was" = off ] ) \
        || svc_fail 'The service is not at rest.'
    # No leftover of the stopped runtime may remain, in any form: a
    # dangling link counts as remaining.
    if [ -e "$R/watcher.lock" ] || [ -L "$R/watcher.lock" ]; then
        svc_fail 'The watcher lock is still present.'
    fi
    if [ -e "$R/core.pid" ] || [ -L "$R/core.pid" ]; then
        svc_fail 'The runtime still records a process.'
    fi
    # The decision, from the original state only.
    case "$svc_plan_was" in
        on) svc_restore_action=start ;;
        off) svc_restore_action=keep_stopped ;;
    esac
    return 0
}

# The restore execution, the only step that ever runs anything. $1
# is the action the restore plan decided; the only optional $2 is
# the single word locked, honoured with the start action alone.
# keep_stopped needs nothing and calls nothing: it succeeds at
# once. start hands the restart to the fixed action entry: MOD and
# its scripts directory must be real directories - not links - and
# the action entry itself a plain file, before the fixed
# interpreter runs it. The plain start runs it with the one fixed
# argument, discards the child's raw output and closes the
# inherited lock descriptors 7, 8 and 9 for it, so the start never
# speaks through this shell's channels. start locked is the switch
# handover: the caller itself holds the action lock exclusive on
# fd 8 and the BASE lock shared on fd 7, and the fixed locked
# command hands exactly those over to the entry as fd 9 and fd 7 -
# only a duplicated descriptor survives the exec, since the
# shell's freshly opened ones are close-on-exec - and the entry
# verifies the files and re-takes the locks itself, so a caller
# that does not actually hold them starts nothing. The child's
# every channel but fd 6 is discarded: the one receipt line the
# started entry reports there is captured into svc_run_receipt
# and recorded as the two PIDs svc_run_sup_pid and
# svc_run_core_pid - exactly two different valid decimal PIDs
# greater than 1, no leading zero, one single space and nothing
# else - and a missing or malformed receipt is refused exactly
# like a failed start, never spoken back.
#
# The plain start's caller must already have released the parent
# action lock and the shared BASE lock that the start would
# conflict with: closing inherited descriptors is not releasing the
# parent's locks. This function never takes or releases any lock
# itself - the locked start only dups the caller's own held
# descriptors across - and a failed handover, like a failed start,
# is returned, never an exit. A zero status from the start command
# is not proof of a healthy service - the caller confirms health
# through the lifecycle, never through this. Every refusal - a bad
# action, a missing or unsafe path, a failed start - is spoken on
# the standard channel and returned as a non-zero status, never an
# exit: the caller is mid-restore and must stay alive to fall back
# on its own terms. This adds no production wiring.
core_switch_run_restore() {
    # The local reporter: the same channel, prefix and message as
    # the library-wide one, but it returns instead of exiting - only
    # this step reports by return, so the caller survives to fall
    # back.
    svc_run_refuse() { echo "studio-core-service: $*" >&2; }
    svc_run_locked=
    if [ "$#" -eq 2 ]; then
        # One pair only: the locked start. Any other second word is
        # refused exactly like a bad action.
        [ "$1" = start ] && [ "$2" = locked ] \
            || { svc_run_refuse 'Bad arguments.'; return 1; }
        svc_run_locked=1
    else
        [ "$#" -eq 1 ] || { svc_run_refuse 'Bad arguments.'; return 1; }
    fi
    svc_run_action=$1
    case "$svc_run_action" in
        keep_stopped) return 0 ;;
        start) ;;
        *) svc_run_refuse 'Bad arguments.'; return 1 ;;
    esac
    [ -n "${MOD:-}" ] || { svc_run_refuse 'Missing module path.'; return 1; }
    [ -d "$MOD" ] && [ ! -L "$MOD" ] \
        || { svc_run_refuse 'Unsafe module path.'; return 1; }
    [ -d "$MOD/scripts" ] && [ ! -L "$MOD/scripts" ] \
        || { svc_run_refuse 'Unsafe module scripts path.'; return 1; }
    [ -f "$MOD/scripts/action.sh" ] && [ ! -L "$MOD/scripts/action.sh" ] \
        || { svc_run_refuse 'Unsafe action entry.'; return 1; }
    if [ -n "$svc_run_locked" ]; then
        # The switch handover: only the caller's own held locks
        # travel, as duplicated descriptors, and only fd 6 - the one
        # receipt line the started entry reports - is captured,
        # while every other channel of the child is discarded. A
        # redirection failure here fails the command itself, so it
        # is returned, never an exit. The old receipt values are
        # cleared first: a failed or refused capture never leaves a
        # stale pair behind.
        svc_run_receipt= svc_run_sup_pid= svc_run_core_pid=
        svc_run_receipt=$(
            /system/bin/sh "$MOD/scripts/action.sh" --start-only \
            --core-switch-locked 6>&1 >/dev/null 2>&1 9>&8 8>&- 7>&7
        ) || return 1
        # The receipt is exactly two different valid decimal PIDs
        # greater than 1: no leading zero, one single space and
        # nothing else. Each word is judged digit by digit - so no
        # word ever reaches an arithmetic comparison in any other
        # shape - the receipt is then rebuilt from the two words and
        # must match itself exactly, and the digit bound keeps the
        # comparisons inside the shell's arithmetic. Only a fully
        # valid receipt is recorded in the two PID variables, and
        # the receipt itself is never spoken back - only refused.
        svc_run_sup_word=${svc_run_receipt%% *}
        svc_run_core_word=${svc_run_receipt#* }
        for svc_run_pid in "$svc_run_sup_word" "$svc_run_core_word"; do
            case "$svc_run_pid" in
                ''|*[!0-9]*|0*)
                    svc_run_refuse 'The restart receipt is invalid.'
                    return 1 ;;
            esac
        done
        [ "$svc_run_receipt" = "$svc_run_sup_word $svc_run_core_word" ] \
            || { svc_run_refuse 'The restart receipt is invalid.'
                 return 1; }
        [ "${#svc_run_sup_word}" -le 9 ] \
            && [ "${#svc_run_core_word}" -le 9 ] \
            || { svc_run_refuse 'The restart receipt is invalid.'
                 return 1; }
        [ "$svc_run_sup_word" -gt 1 ] && [ "$svc_run_core_word" -gt 1 ] \
            || { svc_run_refuse 'The restart receipt is invalid.'
                 return 1; }
        [ "$svc_run_sup_word" != "$svc_run_core_word" ] \
            || { svc_run_refuse 'The restart receipt is invalid.'
                 return 1; }
        svc_run_sup_pid=$svc_run_sup_word
        svc_run_core_pid=$svc_run_core_word
    else
        /system/bin/sh "$MOD/scripts/action.sh" --start-only \
            >/dev/null 2>&1 7>&- 8>&- 9>&- || return 1
    fi
    return 0
}

# The checked restore, one sub-shell from the decision to the proof.
# The body itself is the sub-shell, so every refusal below - its own
# and every one spoken by the plan, the start or the pre-flight - is
# that sub-shell exiting: the caller catches it in a plain if as a
# non-zero status, the parent shell stays alive, and not one of the
# intermediate variables - the plan's action, the re-read switch
# state, the scan result - ever reaches it. $1 is the original state
# recorded before the switch, and the plan decides on it alone: an
# original off is confirmed stopped and at rest right there - that
# is the whole success, and nothing is ever started - while an
# original on gets exactly one locked start, and only once that
# command has reported success does the whole pre-flight run once
# more over the restarted service: it must be on again - running
# the saved user configuration, its own core PID the only sing-box
# in the listing - and the supervisor and core the lifecycle then
# confirms must be exactly the two PIDs the entry's receipt
# reported, or the restore refuses - a mismatch is only refused,
# nothing is stopped or rolled back for it. Every step is judged
# explicitly and nothing leans on set -e: each failure path either
# speaks and exits this sub-shell itself or is caught by an explicit
# 'or'. No polling, no retry, no second start, no new entry point
# and no transaction: a caller that needs more builds it around
# this.
#
# The one two-word form, on candidate, is the candidate restart: it
# runs the same plan, the same single locked start and - over a
# healthy, identical restart - the same proof, word for word. But
# once this run's valid receipt stands, a service that came back on
# in one of the four statuses a failed start itself leaves is
# stopped: the existing stop request under the failed-start flag
# with the receipt's own two PIDs, then the existing bounded wait
# over the same pair. Any failure of either refuses, and so does
# the success of both - the refusal alone tells the caller the
# failed start was stopped, and the caller goes on to its own
# stopped-state re-check and rollback. Nothing but that one
# two-word form ever stops anything: a start that proved no
# receipt, the plain one-word restores and the old-core restarts
# never reach the stop.
core_switch_restore_checked() (
    # The argument gate: the original one-word shape - on or off -
    # runs exactly as before, and the one two-word shape, on
    # candidate, is the candidate restart: the only call that may
    # ever stop the service it just restarted, and then only over
    # this run's own valid receipt. Any other argument count or
    # wording is refused before anything runs.
    svc_checked_candidate=
    if [ "$#" -eq 2 ]; then
        [ "$1" = on ] && [ "$2" = candidate ] \
            || svc_fail 'Bad arguments.'
        svc_checked_candidate=1
    else
        [ "$#" -eq 1 ] || svc_fail 'Bad arguments.'
    fi
    core_switch_restore_plan "$1"
    # An original off was just confirmed stopped and at rest by the
    # plan: the restore is done, and nothing was started.
    [ "$svc_restore_action" = keep_stopped ] && exit 0
    # The one locked start for an original on. A failed start has
    # already spoken through its own return; this refusal only adds
    # the missing word, and the child's raw output never leaked
    # through it either way.
    core_switch_run_restore start locked || svc_fail 'The restart failed.'
    if [ -n "$svc_checked_candidate" ]; then
        # Only the candidate form, and only here - past the locked
        # start, with this run's valid receipt already recorded -
        # is the restarted state read once more: a service that came
        # back on in one of the four statuses a failed start itself
        # leaves is stopped through the existing protocol, and
        # every other outcome falls through to the plain proof
        # below, unchanged.
        svc_guard
        service_state || :
        if [ "$service" = on ]; then
            case "$status" in
                fallback|default|setup|running_default_providers)
                    core_switch_request_stop "$svc_run_sup_pid" \
                        "$svc_run_core_pid" failed_start \
                        || svc_fail 'The restarted service could not be stopped.'
                    core_switch_wait_stopped "$svc_run_sup_pid" \
                        "$svc_run_core_pid" \
                        || svc_fail 'The restarted service did not stop.'
                    svc_fail 'The restarted service is not running the saved user configuration; it was stopped.'
                    ;;
            esac
        fi
    fi
    # The proof of the restart: the service must be on again,
    # exactly as the pre-flight defines on - the running/user and
    # complete-config markers plus the one own core PID - and the
    # supervisor and core the lifecycle now confirms must be
    # exactly the two PIDs of the entry's receipt: a restart that
    # cannot prove its own identity is refused. Judged only - no
    # stop, no rollback, no second start follows a refusal.
    core_switch_preflight
    [ "$core_switch_was" = on ] || svc_fail 'The service did not restart.'
    [ "$supervisor" = "$svc_run_sup_pid" ] \
        && [ "$core" = "$svc_run_core_pid" ] \
        || svc_fail 'The restart identity does not match.'
    exit 0
)

# Apply a prepared core transaction while the caller holds its locks.
# The caller has already completed candidate preflight and sourced the
# transaction library. A failed swap is rolled back only after a
# successful stopped-state check; every failure remains a failure.
core_switch_apply_stopped() (
    [ "$#" -eq 1 ] || svc_fail 'Bad arguments.'
    svc_apply_was=$1
    [ "$svc_apply_was" = off ] || svc_fail 'Bad arguments.'
    core_switch_restore_checked off || svc_fail 'The service is not stopped.'
    ( txn_prepare ) || svc_fail 'Cannot prepare core transaction; recovery material retained.'
    if ! ( txn_swap ); then
        if core_switch_restore_checked off; then
            ( txn_rollback ) || svc_fail 'Core transaction rollback failed; recovery material retained.'
            svc_fail 'Core transaction swap failed and was rolled back.'
        fi
        svc_fail 'Core transaction swap failed; recovery material retained.'
    fi
    core_switch_restore_checked off \
        || svc_fail 'Stopped-state verification failed; recovery material retained.'
    ( txn_commit ) || svc_fail 'Core transaction commit failed; recovery material retained.'
    return 0
)

# Full running-service handoff. The caller owns all three locks and has
# already preflighted the candidate; no lock or service operation escapes
# this orchestration. Failures never erase transaction material unless
# stop has been explicitly confirmed before rollback. Before anything
# is asked to stop, a read-only transaction pre-check runs in a
# sub-shell over the already-sourced transaction library: the fixed
# transaction paths must be clear - TXN, TXN_STAGE and TXN_CLEAN, each
# in any form, a broken link included, is refused - the current core
# and the candidate must both be recognized by the pins with different
# versions, and the builtin baseline must be a plain, non-linked file
# whose hash matches its pin. A present previous core or cache file -
# a broken link included - must be a plain, non-linked file, exactly
# as txn_prepare later requires; only their types are checked, and the
# running cache is never opened. Any refusal there happens while the
# service is still running, and none of the sub-shell's variables
# reaches the caller; the later txn_prepare keeps its own full
# re-verification unchanged. The pre-check's only output is the
# verified current core's hash, captured by command substitution -
# nothing else it might print ever reaches the caller. When the
# prepare fails after the confirmed stop, the stopped state is
# confirmed once more, the current core re-checked against that hash
# through the same guard and identify, and only what this prepare
# could have left - a clean state, a lone plain staging directory, or
# a lone formal record still in its prepared state - is handed to
# txn_recover; a cleanup leftover, a mixture, an illegal path or a
# record in any other state is kept exactly as it stands. A failed
# recovery never starts anything and keeps every material; a
# successful one gets exactly one checked restart of the original-on
# service, and the switch still fails either way - the error alone
# says whether the previous service came back.
core_switch_apply_running() (
    [ "$#" -eq 0 ] || svc_fail 'Bad arguments.'
    core_switch_preflight
    [ "$core_switch_was" = on ] || svc_fail 'The service is not on.'
    svc_run_sup=$supervisor
    svc_run_core=$core
    # The read-only transaction pre-check, in a sub-shell: everything
    # the switch needs from the transaction side is proven up front,
    # so any failure refuses before a stop is ever requested - and
    # txn_prepare re-verifies it all again after the stop. The single
    # word that crosses back is the hash of the verified current core,
    # captured by command substitution: it is the original identity
    # the later prepare-failure recovery compares against, and no
    # other output of the sub-shell ever reaches the caller.
    svc_run_old_hash=$(
        txn_guard
        if [ -e "$TXN" ] || [ -L "$TXN" ] \
            || [ -e "$TXN_STAGE" ] || [ -L "$TXN_STAGE" ] \
            || [ -e "$TXN_CLEAN" ] || [ -L "$TXN_CLEAN" ]; then
            txn_fail 'A transaction record exists; run recover first.'
        fi
        svc_run_current=$BASE/bin/sing-box
        [ -e "$svc_run_current" ] || [ -L "$svc_run_current" ] \
            || txn_fail 'No current core.'
        txn_identify "$svc_run_current"
        svc_run_old_version=$txn_version
        svc_run_precheck_hash=$txn_hash
        svc_run_candidate=$BASE/bin/.studio-candidate
        [ -e "$svc_run_candidate" ] || [ -L "$svc_run_candidate" ] \
            || txn_fail 'No staged core candidate.'
        txn_identify "$svc_run_candidate"
        [ "$txn_version" != "$svc_run_old_version" ] \
            || txn_fail 'Same core version.'
        svc_run_builtin=$BASE/bin/.studio-builtin
        [ -e "$svc_run_builtin" ] || [ -L "$svc_run_builtin" ] \
            || txn_fail 'No builtin baseline.'
        [ -f "$svc_run_builtin" ] && [ ! -L "$svc_run_builtin" ] \
            || txn_fail 'Unsafe builtin baseline.'
        [ "$(txn_sha "$svc_run_builtin")" = "$BUILTIN_SHA256" ] \
            || txn_fail 'Untrusted builtin baseline.'
        svc_run_previous=$BASE/bin/.studio-previous
        if [ -e "$svc_run_previous" ] || [ -L "$svc_run_previous" ]; then
            [ -f "$svc_run_previous" ] && [ ! -L "$svc_run_previous" ] \
                || txn_fail 'Unsafe previous core.'
        fi
        # The only cache file handled, and only its type is checked
        # here; the running cache is never read or written.
        svc_run_cache=$BASE/cache.db
        if [ -e "$svc_run_cache" ] || [ -L "$svc_run_cache" ]; then
            [ -f "$svc_run_cache" ] && [ ! -L "$svc_run_cache" ] \
                || txn_fail 'Unsafe cache file.'
        fi
        /system/bin/printf '%s' "$svc_run_precheck_hash"
    ) || svc_fail 'The core transaction pre-check failed; no stop was requested.'
    # Exactly the verified hash may cross: one 64-character hex word,
    # and nothing else.
    case "$svc_run_old_hash" in
        *[!0-9a-f]*|'') svc_fail 'The core transaction pre-check failed; no stop was requested.' ;;
        ????????????????????????????????????????????????????????????????) ;;
        *) svc_fail 'The core transaction pre-check failed; no stop was requested.' ;;
    esac
    core_switch_request_stop "$svc_run_sup" "$svc_run_core" \
        || svc_fail 'The stop request failed.'
    core_switch_wait_stopped "$svc_run_sup" "$svc_run_core" \
        || svc_fail 'The service did not stop.'
    core_switch_restore_checked off \
        || svc_fail 'The service is not stopped.'
    if ! ( txn_prepare ); then
        # A failed prepare after the confirmed stop must not simply
        # leave the original-on service stopped. The stopped state is
        # confirmed once more first, then the current core is checked
        # against the pre-check hash through the same guard and
        # identify: only an unchanged original core is recovered here.
        core_switch_restore_checked off || svc_fail \
            'Cannot prepare core transaction; the service is not confirmed stopped and recovery material retained.'
        ( txn_guard
          txn_identify "$BASE/bin/sing-box"
          [ "$txn_hash" = "$svc_run_old_hash" ] ) || svc_fail \
            'Cannot prepare core transaction; the current core changed and recovery material retained.'
        # Only what this prepare could have left is recoverable here:
        # a clean state, a lone plain staging directory, or a lone
        # formal record still in its prepared state. A cleanup
        # leftover, a mixture, an illegal path, or a record in any
        # other state - swapped, committed, corrupt or missing its
        # state word - was not left by this prepare and is kept
        # exactly as it stands.
        if [ -e "$TXN_CLEAN" ] || [ -L "$TXN_CLEAN" ]; then
            svc_fail 'Cannot prepare core transaction; unexpected recovery material retained.'
        fi
        if [ -e "$TXN" ] || [ -L "$TXN" ]; then
            if [ -e "$TXN_STAGE" ] || [ -L "$TXN_STAGE" ]; then
                svc_fail 'Cannot prepare core transaction; unexpected recovery material retained.'
            fi
            [ -d "$TXN" ] && [ ! -L "$TXN" ] \
                || svc_fail 'Cannot prepare core transaction; unexpected recovery material retained.'
            ( txn_word "$TXN_STATE"
              [ "$txn_word_value" = prepared ] ) || svc_fail \
                'Cannot prepare core transaction; unexpected recovery material retained.'
        elif [ -e "$TXN_STAGE" ] || [ -L "$TXN_STAGE" ]; then
            [ -d "$TXN_STAGE" ] && [ ! -L "$TXN_STAGE" ] \
                || svc_fail 'Cannot prepare core transaction; unexpected recovery material retained.'
        fi
        # The recover entry alone restores the cache and cleans the
        # record; its failure never starts anything and keeps every
        # material for inspection.
        ( txn_recover ) || svc_fail \
            'Cannot prepare core transaction; recovery failed and recovery material retained.'
        # The one checked restart for the original-on service; the
        # switch has failed either way, and the error alone says
        # whether the previous service came back.
        if core_switch_restore_checked on; then
            svc_fail 'Core transaction prepare failed; previous service restored.'
        fi
        svc_fail 'Core transaction prepare failed; previous service recovery failed.'
    fi
    if ! ( txn_swap ); then
        if core_switch_restore_checked off; then
            if ( txn_rollback ) && core_switch_restore_checked on; then
                svc_fail 'Core transaction swap failed; previous service restored.'
            fi
            svc_fail 'Core transaction swap failed; previous service recovery failed.'
        fi
        svc_fail 'Core transaction swap failed; service state is not stopped and recovery material retained.'
    fi
    if core_switch_restore_checked on candidate; then
        ( txn_commit ) || svc_fail 'Core transaction commit failed; recovery material retained.'
        return 0
    fi
    if core_switch_restore_checked off; then
        if ( txn_rollback ) && core_switch_restore_checked on; then
            svc_fail 'New service start failed; previous service restored.'
        fi
        svc_fail 'New service start failed; previous service recovery failed.'
    fi
    svc_fail 'New service start failed; service is not confirmed stopped and recovery material retained.'
)
