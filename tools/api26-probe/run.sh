#!/usr/bin/env bash
# Installs the probe APK on an emulator, starts the Activity and waits for its DONE marker.
# It refuses anything that is not an emulator serial: this job never touches a physical device.
# It also refuses a guest that is not API 26 / x86_64, and records the guest build identity
# and the SQLite version the Activity reported, so the gate measures the same build it names.
# The install exit status is asserted, and the checked receipt, the built file and the
# installed base.apk are hashed and compared before `am start`, so the Activity can only
# start from the APK that was checked.
#
# The exit status is this script's verdict on the launch. Only after an accepted, complete and
# bounded read of the tag-scoped log and the results file does it write `runner-status.txt`,
# the one file that tells the collector the launch completed. Every other exit leaves no
# status, so a timeout, a failed read or a rejected marker cannot be collected as a finished
# launch. The EXIT trap writes diagnostics only and never rewrites the accepted snapshot: a
# DONE that arrives late stays in the diagnostic tail and cannot become a success.
#
#   SERIAL=emulator-5554 APK=<path> OUT=<dir> ./tools/api26-probe/run.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SERIAL="${SERIAL:-emulator-5554}"
APK="${APK:-$HERE/app/build/outputs/apk/debug/app-debug.apk}"
OUT="${OUT:-$HERE/runtime}"
DEADLINE_DONE="${DEADLINE_DONE:-300}"
# The deadline is normalised to base 10 explicitly, after a short lexical bound. Bash's own
# arithmetic reads a leading zero as octal, so `08` would be refused as an invalid octal
# number although it is the positive decimal eight; and a value with no length bound can wrap
# in `DEADLINE_DONE * 100` below, turning a long wait into a deadline that is already past.
# Digits only, at most six of them, then the value is read in base 10 and must be at least one
# second. Zero and oversized values are refused here, before adb runs or any deadline
# arithmetic happens.
case "$DEADLINE_DONE" in
    ''|*[!0-9]*) echo "run: DEADLINE_DONE must be a positive integer" >&2; exit 2 ;;
esac
[ "${#DEADLINE_DONE}" -le 6 ] ||
    { echo "run: DEADLINE_DONE is too large to be a bounded deadline" >&2; exit 2; }
DEADLINE_DONE=$((10#$DEADLINE_DONE))
[ "$DEADLINE_DONE" -ge 1 ] || { echo "run: DEADLINE_DONE must be at least one second" >&2; exit 2; }
# Every diagnostic and authoritative read is bounded by a fixed read timeout; the polling
# loop additionally bounds each adb invocation by the deadline budget that is still left.
READ_TIMEOUT="${READ_TIMEOUT:-60}"
DIAG_TIMEOUT="${DIAG_TIMEOUT:-10}"
# Both timeouts are finite and strictly positive. `timeout 0s` and `timeout inf` would
# remove the bound (0 means "no limit" to timeout(1)), so a zero, a sign, a fraction, an
# exponent or any non-digit is refused here, before the diagnostics trap is installed.
# The value is a plain integer number of seconds; an absurdly long value is refused too,
# so the arithmetic below cannot overflow. After validation it is read explicitly in base
# 10 and written back: `08` and `010` are decimal eight and ten, not an invalid octal and
# an octal eight, before either is used in any arithmetic below.
for timeout_name in READ_TIMEOUT DIAG_TIMEOUT; do
    timeout_value="${!timeout_name}"
    case "$timeout_value" in
        ''|*[!0-9]*) echo "run: $timeout_name must be a finite positive integer of seconds" >&2; exit 2 ;;
    esac
    [ "${#timeout_value}" -le 6 ] ||
        { echo "run: $timeout_name is too large to be a bounded timeout" >&2; exit 2; }
    timeout_value=$((10#$timeout_value))
    [ "$timeout_value" -ge 1 ] ||
        { echo "run: $timeout_name must be at least one second" >&2; exit 2; }
    printf -v "$timeout_name" '%s' "$timeout_value"
done
unset timeout_name timeout_value
PKG=org.evsyukov.lists.probe
COMPONENT="$PKG/org.evsyukov.lists.ProbeActivity"
# A per-launch identity instead of a global log clear: API 26 refuses `logcat -c`.
# It is echoed by the Activity on the log only, so stale output can never satisfy the
# DONE check; the result-file format the gate parses stays unchanged.
LAUNCH_ID="${LAUNCH_ID:-$(od -An -N16 -tx1 /dev/urandom | tr -d ' \r\n')}"
case "$LAUNCH_ID" in
    ''|*[!A-Za-z0-9._-]*) echo "run: refusing an invalid launch id" >&2; exit 2 ;;
esac
[ "${#LAUNCH_ID}" -le 64 ] || { echo "run: launch id is too long" >&2; exit 2; }
adb=(adb -s "$SERIAL")

# One source of truth for every bound: the same module the accept step and the collector
# and the gate use. Fetch the numbers instead of repeating them here.
MARKER_CAP="$(python3 "$HERE/scripts/markers.py" --cap)"
RESULTS_CAP="$(python3 "$HERE/scripts/markers.py" --results-cap)"
STATUS_CAP="$(python3 "$HERE/scripts/markers.py" --status-cap)"

# Monotonic centiseconds from /proc/uptime. A wall clock that steps must not extend or
# shorten the deadline, and a successful poll that returns after the real deadline is late
# even though adb exited zero.
mono_cs() {
    local up whole frac
    read -r up _ < /proc/uptime
    whole=${up%%.*}
    frac=${up#*.}
    frac="${frac}00"
    printf '%s\n' "$((10#$whole * 100 + 10#${frac:0:2}))"
}

# The preflight budget reads the same monotonic source directly, so its window is independent
# of the DONE poll and a wall clock that steps cannot extend or shorten it.
budget_cs() {
    local up whole frac
    up="$(cat /proc/uptime)"
    up=${up%% *}
    whole=${up%%.*}
    frac=${up#*.}
    frac="${frac}00"
    printf '%s\n' "$((10#$whole * 100 + 10#${frac:0:2}))"
}

# Run one command under a hard timeout. Used for both the deadline-bounded poll and the
# best-effort diagnostics; a timeout is a failed read, never a silent success.
bounded() {
    local limit="$1"
    shift
    timeout --signal=KILL "${limit}s" "$@"
}

# The authoritative snapshot and the status that attests it. The trap writes neither.
MARKERS="$OUT/markers.log"
RESULTS="$OUT/probe-act-results.txt"
STATUS="$OUT/runner-status.txt"

case "$SERIAL" in
    emulator-*) ;;
    *) echo "run: refusing non-emulator serial: $SERIAL" >&2; exit 2 ;;
esac
[ -f "$APK" ] || { echo "run: missing APK: $APK" >&2; exit 2; }

# A fresh output only: reusing an existing directory could publish a stale results file
# or logcat from an earlier run. Nothing is deleted; an existing path is a refusal.
if [ -e "$OUT" ] || [ -L "$OUT" ]; then
    echo "run: refusing existing output $OUT; this run needs a fresh directory" >&2
    exit 2
fi
mkdir -p "$OUT"

# On any exit, leave the bounded diagnosis: the getprops already written, the install log,
# the full threadtime log, the Activity state and the process list. These names are never
# read as evidence. The marker log and the results file are written once, by the acceptance
# path below, and the trap does not touch them, so a DONE that arrives after the deadline
# (or after the accepted read) lands in `logcat-full.txt`: visible, and unable to change a
# verdict. Nothing here prints a secret: only build identity, package identity and file
# metadata. The trap keeps the original status.
diagnose() {
    bounded "$DIAG_TIMEOUT" "${adb[@]}" logcat -d -v threadtime \
        > "$OUT/logcat-full.txt" 2>/dev/null || true
    bounded "$DIAG_TIMEOUT" "${adb[@]}" shell dumpsys activity activities \
        > "$OUT/dumpsys-activities.txt" 2>/dev/null || true
    bounded "$DIAG_TIMEOUT" "${adb[@]}" shell ps -A > "$OUT/ps.txt" 2>/dev/null || true
    bounded "$DIAG_TIMEOUT" "${adb[@]}" shell am force-stop "$PKG" 2>/dev/null || true
    return 0
}
trap 'diagnose || true' EXIT

sha256sum "$APK" > "$OUT/apk.sha256"

# A fail-closed preflight of the shell protocol the authoritative results read depends on.
# That read below uses `adb shell -T`, which returns the remote command's own exit status only
# when this adb and this guest have negotiated shell protocol v2. Whether they have is a
# property of the selected image, not of a mock, so it is measured here on the same serial and
# the same adb, before anything is installed: readiness, `adb features` and a harmless
# `shell -T` command must all finish inside one monotonic DIAG_TIMEOUT budget. The feature
# list must name the negotiated `shell_v2`; the remote command must exit with the fixed
# non-zero guest status while the two fixed sentinels arrive on their own channels -- stdout
# on stdout only and stderr on stderr only. A missing feature, a merged or swapped stream, any
# other exit status, a channel over its stored bound, a capture that failed to read or write,
# a reader that outlives the command, or a phase that outlives the budget is a refusal
# (exit 11) and leaves no status. The raw channels stay bounded in $OUT and one compact line
# is printed, so a hosted run records what it negotiated instead of assuming it.
SHELL_V2_OUT='API26PREFLIGHT-STDOUT-5c1d9e'
SHELL_V2_ERR='API26PREFLIGHT-STDERR-a7e4b2'
SHELL_V2_EXIT=42
SHELL_V2_CMD="printf '%s\n' $SHELL_V2_OUT; printf '%s\n' $SHELL_V2_ERR >&2; exit $SHELL_V2_EXIT"

# Every preflight channel is stored at most PREFLIGHT_CAP+1 bytes. The extra byte is the
# overflow witness: a channel that returns even one byte past PREFLIGHT_CAP is refused, so
# a stored file is never a truncated prefix that could be accepted as an exact capture.
PREFLIGHT_CAP=4096

# One budget for the whole preflight: it starts just before readiness and covers `features`,
# the sentinel call, the complete capture of both channels and the acceptance of their exact
# bytes and status. Each call gets only what is left, so two individually short calls cannot
# add up to three full timeouts.
preflight_at=$(( $(budget_cs) + DIAG_TIMEOUT * 100 ))
preflight_left() {
    local left=$(( preflight_at - $(budget_cs) ))
    [ "$left" -gt 0 ] || return 1
    printf '%d.%02d' $(( left / 100 )) $(( left % 100 ))
}
preflight_refuse() { echo "run: shell v2 preflight failed: $1" >&2; exit 11; }

# Read the private success record before command substitution can strip LFs or NULs.
# A valid frame has at most 14 bytes, including its one mandatory final LF.
preflight_frame() {
    local LC_ALL=C frame n='(0|[1-9][0-9]{0,3})' wire
    wire="^${n} ${n} ${n}"$'\n$'
    if IFS= read -r -d '' -n 15 frame || [[ ! $frame =~ $wire ]]; then
        return 1
    fi
    printf '%s' "${frame%$'\n'}"
}

# A helper refusal emits no success frame. Even a valid-looking frame is refused
# if the helper exits nonzero. Check both file sizes for every completed command.
preflight_capture() {
    local label="$1" out="$2" err="$3" meta sizes
    shift 3
    preflight_left > /dev/null ||
        preflight_refuse "$label did not start inside the ${DIAG_TIMEOUT}s budget"
    if meta="$(
        python3 "$HERE/scripts/preflight_capture.py" \
            --label "$label" --out "$out" --err "$err" --cap "$PREFLIGHT_CAP" \
            --deadline "$preflight_at" -- "$@" | preflight_frame
        rc=("${PIPESTATUS[@]}")
        if [ "${rc[0]}" -ne 0 ]; then exit "${rc[0]}"; fi
        exit "${rc[1]}"
    )"; then
        IFS=' ' read -r PREFLIGHT_STATUS PREFLIGHT_OUT_BYTES PREFLIGHT_ERR_BYTES <<< "$meta"
    else
        case "$label:$?" in
            wait-for-device:124) preflight_refuse 'the device did not become ready (status 137)' ;;
            features:124) preflight_refuse "the selected adb did not answer 'features' (status 137)" ;;
            *:124) preflight_refuse "$label did not exit inside the ${DIAG_TIMEOUT}s budget" ;;
            *:123) preflight_refuse "$label output did not close inside the ${DIAG_TIMEOUT}s budget" ;;
            *) preflight_refuse "$label capture result refused" ;;
        esac
    fi
    [ "$PREFLIGHT_STATUS" -le 255 ] && [ "$PREFLIGHT_OUT_BYTES" -le "$PREFLIGHT_CAP" ] &&
        [ "$PREFLIGHT_ERR_BYTES" -le "$PREFLIGHT_CAP" ] ||
        preflight_refuse "$label capture result is outside its bounds"
    sizes="$(stat -c '%s' -- "$out" "$err")" &&
        [ "$sizes" = "$PREFLIGHT_OUT_BYTES"$'\n'"$PREFLIGHT_ERR_BYTES" ] ||
        preflight_refuse "$label capture counts do not match the stored files"
}

# The acceptance check reads the monotonic clock again, after the final byte and status
# comparisons below, so a comparison that crosses the deadline cannot leave a stale "in
# time" flag behind and turn a late preflight into a success.
preflight_accept() {
    preflight_left > /dev/null ||
        preflight_refuse "$1 finished at or after the ${DIAG_TIMEOUT}s budget"
}

preflight_capture "wait-for-device" "$OUT/wait-for-device.out" "$OUT/wait-for-device.err" \
    "${adb[@]}" wait-for-device
[ "$PREFLIGHT_STATUS" -eq 0 ] ||
    preflight_refuse "the device did not become ready (status $PREFLIGHT_STATUS)"
preflight_accept "wait-for-device"

printf '%s\n' "$SHELL_V2_OUT" > "$OUT/shell-v2-expected.stdout"
printf '%s\n' "$SHELL_V2_ERR" > "$OUT/shell-v2-expected.stderr"
preflight_capture "features" "$OUT/adb-features.txt" "$OUT/adb-features.err" \
    "${adb[@]}" features
[ "$PREFLIGHT_STATUS" -eq 0 ] ||
    preflight_refuse "the selected adb did not answer 'features' (status $PREFLIGHT_STATUS)"
grep -qx 'shell_v2' "$OUT/adb-features.txt" ||
    preflight_refuse "the selected adb does not list the negotiated feature shell_v2; recorded list: $OUT/adb-features.txt"
preflight_accept "features"

preflight_capture "shell -T" "$OUT/shell-v2-preflight.out" "$OUT/shell-v2-preflight.err" \
    "${adb[@]}" shell -T "$SHELL_V2_CMD"
[ "$PREFLIGHT_STATUS" -eq "$SHELL_V2_EXIT" ] ||
    preflight_refuse "the guest exit was $PREFLIGHT_STATUS, not the fixed $SHELL_V2_EXIT"
cmp -s "$OUT/shell-v2-expected.stdout" "$OUT/shell-v2-preflight.out" ||
    preflight_refuse "stdout is not exactly the stdout sentinel"
cmp -s "$OUT/shell-v2-expected.stderr" "$OUT/shell-v2-preflight.err" ||
    preflight_refuse "stderr is not exactly the stderr sentinel"
preflight_accept "shell -T"
printf 'run: shell v2 preflight ok: feature=shell_v2 guest_exit=%s stdout_bytes=%s stderr_bytes=%s\n' \
    "$PREFLIGHT_STATUS" "$PREFLIGHT_OUT_BYTES" "$PREFLIGHT_ERR_BYTES"

# API level and ABI come from the installed image package; build id and fingerprint are the
# exact guest build. The SQLite version is taken from the Activity's own launch-scoped log
# line, not from a second, unscoped pass over the buffer.
for prop in ro.build.version.sdk ro.build.version.release ro.build.id ro.build.fingerprint \
            ro.product.name ro.product.cpu.abi; do
    "${adb[@]}" shell getprop "$prop" | tr -d '\r' > "$OUT/$(basename "$prop").txt"
done
[ -s "$OUT/ro.build.version.sdk.txt" ] || { echo "run: the guest did not report its SDK" >&2; exit 4; }
sdk="$(cat "$OUT/ro.build.version.sdk.txt")"
[ "$sdk" = "26" ] || { echo "run: the guest is API $sdk, not 26" >&2; exit 4; }
abi="$(cat "$OUT/ro.product.cpu.abi.txt")"
[ "$abi" = "x86_64" ] || { echo "run: the guest ABI is $abi, not x86_64" >&2; exit 4; }
[ -s "$OUT/ro.build.fingerprint.txt" ] || { echo "run: the guest did not report a fingerprint" >&2; exit 4; }
[ -s "$OUT/ro.build.id.txt" ] || { echo "run: the guest did not report a build id" >&2; exit 4; }

# The install exit status is authoritative. The output is redirected, not piped, so `tee`
# cannot mask a non-zero `adb install`; a missing `Success` is a failure too.
if ! "${adb[@]}" install -r "$APK" > "$OUT/install.txt" 2>&1; then
    echo "run: adb install failed with a non-zero exit; see $OUT/install.txt" >&2
    exit 5
fi
grep -qx 'Success' "$OUT/install.txt" || { echo "run: adb install did not report Success" >&2; exit 5; }

"${adb[@]}" shell pm path "$PKG" | tr -d '\r' > "$OUT/package-path.txt"
grep -q '^package:' "$OUT/package-path.txt" || { echo "run: the probe package is not installed" >&2; exit 5; }
installed_apk="$(sed -n 's/^package://p' "$OUT/package-path.txt" | head -1)"
[ -n "$installed_apk" ] || { echo "run: pm path returned no APK path" >&2; exit 5; }

# Identity and installed bytes: the package name/version come from the guest's package
# manager, and the base.apk the guest will load is pulled and hashed. The emulator is a
# userdebug build, so `adb root` is the fallback when the shell user cannot read /data/app.
"${adb[@]}" shell dumpsys package "$PKG" | tr -d '\r' > "$OUT/dumpsys-package.txt"
grep -q 'versionName=api26-activity' "$OUT/dumpsys-package.txt" ||
    { echo "run: the installed package identity is not the probe" >&2; exit 5; }
if ! "${adb[@]}" pull "$installed_apk" "$OUT/installed.apk" >> "$OUT/install.txt" 2>&1; then
    "${adb[@]}" root >> "$OUT/install.txt" 2>&1 || true
    "${adb[@]}" wait-for-device
    "${adb[@]}" pull "$installed_apk" "$OUT/installed.apk" >> "$OUT/install.txt" 2>&1 ||
        { echo "run: could not read the installed APK at $installed_apk" >&2; exit 5; }
fi
sha256sum "$OUT/installed.apk" > "$OUT/installed-apk.sha256"

# The Activity may start only from the bytes that were checked, built and installed. The
# check-apk receipt is the hash of the made-and-checked file; this run hashes the file it was
# handed and the base.apk the package manager will load here. All three must agree **before**
# `am start`: a file that changed between check-apk and this point, or an install that put
# other bytes on the guest, must not reach the probe. The gate checks the same equality
# again later, but a mismatch must not get as far as running anything.
CHECKED_SHA_FILE="${CHECKED_SHA_FILE:-$(dirname "$OUT")/apk.sha256}"
checked_sha="$(cut -d' ' -f1 "$CHECKED_SHA_FILE" 2>/dev/null | head -1 || true)"
built_sha="$(cut -d' ' -f1 "$OUT/apk.sha256")"
installed_sha="$(cut -d' ' -f1 "$OUT/installed-apk.sha256")"
if [ -z "$checked_sha" ] || [ -z "$built_sha" ] || [ -z "$installed_sha" ]; then
    echo "run: missing checked ($checked_sha), built ($built_sha) or installed ($installed_sha) APK hash; refusing to start" >&2
    exit 6
fi
if [ "$checked_sha" != "$built_sha" ] || [ "$checked_sha" != "$installed_sha" ]; then
    echo "run: checked $checked_sha, built $built_sha, installed-on-guest $installed_sha are not the same APK; refusing to start" >&2
    exit 6
fi

# A scoped clean tag snapshot is the per-launch boundary. The global log is not cleared:
# API 26's `logcat -c` exits 1 (`failed to clear the 'main' log`), and nothing here needs
# it. The snapshot proves this launch id is not already in the buffer; the Activity echoes
# the id on every log line, so a DONE from an earlier launch (which carries no id or a
# different one) is never this run's DONE. The job's fresh emulator is the outer bound;
# this snapshot is the explicit proof inside it.
if ! bounded "$READ_TIMEOUT" "${adb[@]}" logcat -d -s API26ACT_ACTIVITY:I > "$OUT/logcat-before.txt" 2>"$OUT/logcat-before.err"; then
    echo "run: cannot read the tag log before the launch; refusing to start" >&2
    exit 7
fi
if grep -qF "launch=$LAUNCH_ID " "$OUT/logcat-before.txt"; then
    echo "run: launch id $LAUNCH_ID already appears in the tag log; refusing to start" >&2
    exit 7
fi
# Recorded only after the id is proven absent and immediately before the launch. An early
# exit therefore leaves no id for the collector to match against older lines.
printf '%s\n' "$LAUNCH_ID" > "$OUT/launch-id.txt"
"${adb[@]}" shell am start -n "$COMPONENT" --es API26ACT_LAUNCH_ID "$LAUNCH_ID" > "$OUT/am-start.txt"

start_cs="$(mono_cs)"
deadline_at=$((start_cs + DEADLINE_DONE * 100))
found=0
late=0
while :; do
    # The deadline is real elapsed time, not a count of sleeps. Each poll gets exactly the
    # budget that is left, so a stalled adb cannot stretch the wait; a poll that returns
    # zero after the deadline is still late and is rejected below.
    now_cs="$(mono_cs)"
    remaining=$((deadline_at - now_cs))
    [ "$remaining" -gt 0 ] || break
    budget="$(printf '%d.%02d' $((remaining / 100)) $((remaining % 100)))"
    # A file, not a pipe into `grep -q`: with `pipefail`, an early grep exit can SIGPIPE
    # adb and make the pipeline look like a miss even when the DONE line is present. This
    # check is only a poll hint -- any DONE for this launch ends the wait, and the strict
    # parser below decides whether it is acceptable -- so a missing line, not a rejected
    # one, is what the deadline covers.
    # The poll reads at most cap+1 bytes as well: a runaway tag buffer must not be copied
    # whole to the host just to look for one DONE, so the search never sees bytes past the
    # same bound the authoritative read enforces. A poll that hits the bound without a DONE
    # is a miss; the deadline still decides, and the authoritative read is the one that
    # reports an over-bound log (exit 10).
    if bounded "$budget" "${adb[@]}" logcat -d -s API26ACT_ACTIVITY:I 2>/dev/null \
            | head -c "$((MARKER_CAP + 1))" > "$OUT/logcat-poll.txt" &&
        grep -qF "API26ACT_ACTIVITY: launch=$LAUNCH_ID API26ACT_ACTIVITY DONE ok=" \
            "$OUT/logcat-poll.txt"; then
        after_cs="$(mono_cs)"
        # A poll that finishes exactly at the deadline is late, not a success: the deadline
        # instant itself is outside the window.
        if [ "$after_cs" -ge "$deadline_at" ]; then
            late=1
        else
            found=1
        fi
        break
    fi
    after_cs="$(mono_cs)"
    remaining=$((deadline_at - after_cs))
    [ "$remaining" -gt 0 ] || break
    if [ "$remaining" -lt 100 ]; then
        sleep "$(printf '0.%02d' "$remaining")"
    else
        sleep 1
    fi
done
elapsed_cs=$(( $(mono_cs) - start_cs ))
polled_seconds=$(( (elapsed_cs + 99) / 100 ))
echo "run: polled_seconds=$polled_seconds" > "$OUT/polled.txt"

# Deadline expiry is terminal, and a successful poll that finished after the real deadline
# is treated as expiry too. Nothing read after this point may complete the launch: the trap
# writes diagnostics only, and the status below is written only after an accepted read.
if [ "$found" != 1 ]; then
    if [ "$late" = 1 ]; then
        echo "run: a DONE arrived after the ${DEADLINE_DONE}s deadline; rejecting it" >&2
    else
        echo "run: the ${DEADLINE_DONE}s deadline expired without one DONE for launch $LAUNCH_ID" >&2
    fi
    exit 8
fi

# Authoritative reads: complete, bounded, and checked by exit status. The marker log is the
# whole tag-scoped buffer, read once through `head -c cap+1`; a read that produced even one
# byte over the bound is refused, never accepted as a prefix. The results file is pulled
# by the same rule with the collector's own limit. A failed read leaves no status behind.
set +e
bounded "$READ_TIMEOUT" "${adb[@]}" logcat -d -s API26ACT_ACTIVITY:I \
    2>"$OUT/markers-read.err" | head -c "$((MARKER_CAP + 1))" > "$MARKERS"
pipeline_rc=("${PIPESTATUS[@]}")
read_rc=${pipeline_rc[0]}
head_rc=${pipeline_rc[1]}
set -e
markers_bytes=$(wc -c < "$MARKERS" | tr -d ' ')
if [ "$markers_bytes" -gt "$MARKER_CAP" ]; then
    rm -f "$MARKERS"
    echo "run: the marker log is over the ${MARKER_CAP}-byte bound; refusing a prefix" >&2
    exit 10
fi
if [ "$read_rc" -ne 0 ] || [ "$head_rc" -ne 0 ]; then
    echo "run: the authoritative marker read failed; no accepted snapshot" >&2
    exit 9
fi
[ -s "$MARKERS" ] || { echo "run: the authoritative marker log is empty" >&2; exit 9; }
if ! accepted="$(python3 "$HERE/scripts/markers.py" --accept "$MARKERS" "$LAUNCH_ID")"; then
    echo "run: the marker log does not carry one accepted DONE for launch $LAUNCH_ID" >&2
    exit 3
fi
set +e
# `shell -T` (no pty) uses the device's shell protocol v2, which carries the remote
# command's exit status back as adb's own status, so a `run-as ... cat` that failed after
# emitting the same bytes is still a failed read. `exec-out` is a raw byte pipe and is not
# the place to rely on a remote status. Whether this API 26 image actually negotiates shell
# v2 is a property of the guest that a mock cannot show: the hosted run has to confirm it.
bounded "$READ_TIMEOUT" "${adb[@]}" shell -T run-as "$PKG" cat files/probe-act-results.txt \
    2>"$OUT/results-read.err" | head -c "$((RESULTS_CAP + 1))" > "$RESULTS"
pipeline_rc=("${PIPESTATUS[@]}")
read_rc=${pipeline_rc[0]}
head_rc=${pipeline_rc[1]}
set -e
results_bytes=$(wc -c < "$RESULTS" | tr -d ' ')
if [ "$results_bytes" -gt "$RESULTS_CAP" ]; then
    rm -f "$RESULTS"
    echo "run: the results file is over the ${RESULTS_CAP}-byte bound; refusing a truncated snapshot" >&2
    exit 10
fi
if [ "$read_rc" -ne 0 ] || [ "$head_rc" -ne 0 ]; then
    echo "run: the results read failed; no accepted snapshot" >&2
    exit 9
fi
[ -s "$RESULTS" ] || { echo "run: the probe results file is missing or empty" >&2; exit 9; }

done_sha="$(printf '%s\n' "$accepted" | sed -n 's/^done_sha256=//p')"
done_results="$(printf '%s\n' "$accepted" | sed -n 's/^done_results=//p')"
[ -n "$done_sha" ] || { echo "run: the accepted DONE carries no sha256" >&2; exit 3; }
# The DONE must name the file this script just pulled, so the digest is of the app-private
# results file the Activity wrote and not of some other path.
case "$done_results" in
    */org.evsyukov.lists.probe/files/probe-act-results.txt) ;;
    *) echo "run: the accepted DONE names $done_results, not the probe results file" >&2; exit 3 ;;
esac
results_sha="$(sha256sum "$RESULTS" | cut -d' ' -f1)"
if [ "$results_sha" != "$done_sha" ]; then
    echo "run: results sha256 $results_sha is not the DONE sha256 $done_sha" >&2
    exit 3
fi

# The accepted snapshot is exactly these two files, identified by byte length and digest.
# The status is written last and only on this path, so any earlier exit leaves nothing for
# the collector to accept. The collector re-reads the same two files and refuses a status
# that does not describe them.
markers_sha="$(sha256sum "$MARKERS" | cut -d' ' -f1)"
{
    printf 'status=complete\n'
    printf 'launch=%s\n' "$LAUNCH_ID"
    printf 'polled_seconds=%s\n' "$polled_seconds"
    printf 'markers_bytes=%s\n' "$markers_bytes"
    printf 'markers_sha256=%s\n' "$markers_sha"
    printf 'results_bytes=%s\n' "$results_bytes"
    printf 'results_sha256=%s\n' "$results_sha"
    printf 'done_sha256=%s\n' "$done_sha"
    printf 'exit=0\n'
} > "$STATUS"
status_bytes=$(wc -c < "$STATUS" | tr -d ' ')
if [ "$status_bytes" -gt "$STATUS_CAP" ]; then
    rm -f "$STATUS"
    echo "run: the runner status is over the ${STATUS_CAP}-byte bound; refusing it" >&2
    exit 10
fi
echo "run: done; artifacts in $OUT"