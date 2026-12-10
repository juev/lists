#!/usr/bin/env bash
# Installs the probe APK on an emulator, starts the Activity and waits for its DONE marker.
# It refuses anything that is not an emulator serial: this job never touches a physical device.
# It also refuses a guest that is not API 26 / x86_64, and records the guest build identity and
# the SQLite version the Activity reported, so the gate measures the same build it names.
# The install exit status is asserted, and the checked receipt, the built file and the
# installed base.apk are hashed and compared before `am start`, so the Activity can only
# start from the APK that was checked. Every artifact is written on every exit path,
# including an early failure, so a missing marker still has a bounded receipt.
#
#   SERIAL=emulator-5554 APK=<path> OUT=<dir> ./tools/api26-probe/run.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SERIAL="${SERIAL:-emulator-5554}"
APK="${APK:-$HERE/app/build/outputs/apk/debug/app-debug.apk}"
OUT="${OUT:-$HERE/runtime}"
DEADLINE_DONE="${DEADLINE_DONE:-300}"
PKG=org.evsyukov.lists.probe
COMPONENT="$PKG/org.evsyukov.lists.ProbeActivity"
adb=(adb -s "$SERIAL")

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
# the full A-D results file and its per-case snapshots when the Activity produced them, the
# logcat tail, the Activity state and the process list. Nothing here prints a secret: only
# build identity, package identity and file metadata. The trap keeps the original status.
capture() {
    "${adb[@]}" logcat -d -v threadtime > "$OUT/logcat.txt" 2>/dev/null || true
    "${adb[@]}" shell dumpsys activity activities > "$OUT/dumpsys-activities.txt" 2>/dev/null || true
    "${adb[@]}" shell ps -A > "$OUT/ps.txt" 2>/dev/null || true
    "${adb[@]}" exec-out run-as "$PKG" cat files/probe-act-results.txt > "$OUT/probe-act-results.txt" 2>/dev/null || true
    "${adb[@]}" exec-out run-as "$PKG" sh -c 'cd files && tar -cf - probe-act-*' > "$OUT/stores.tar" 2>/dev/null || true
    sed -n 's/.*sqlite_version=\([0-9][0-9.]*\).*/\1/p' "$OUT/logcat.txt" 2>/dev/null | tail -1 > "$OUT/sqlite-version.txt" || true
    "${adb[@]}" shell am force-stop "$PKG" 2>/dev/null || true
}
trap capture EXIT

sha256sum "$APK" > "$OUT/apk.sha256"
"${adb[@]}" wait-for-device

# API level and ABI come from the installed image package; build id and fingerprint are the
# exact guest build. The SQLite version the Activity logs is added by the trap.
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

"${adb[@]}" logcat -c
"${adb[@]}" shell am start -n "$COMPONENT" > "$OUT/am-start.txt"

i=0
while [ "$i" -lt "$DEADLINE_DONE" ]; do
    if "${adb[@]}" logcat -d -s API26ACT_ACTIVITY:I 2>/dev/null | grep -q 'API26ACT_ACTIVITY DONE'; then
        break
    fi
    i=$((i + 1))
    sleep 1
done
echo "run: polled_seconds=$i" > "$OUT/polled.txt"

# The trap writes the remaining artifacts on exit, including the results file it pulls.
"${adb[@]}" logcat -d -v threadtime > "$OUT/logcat.txt" 2>/dev/null || true

if ! grep -q 'API26ACT_ACTIVITY DONE' "$OUT/logcat.txt"; then
    echo "run: no DONE marker; see $OUT/logcat.txt, $OUT/dumpsys-activities.txt, $OUT/ps.txt" >&2
    exit 3
fi
echo "run: done; artifacts in $OUT"
