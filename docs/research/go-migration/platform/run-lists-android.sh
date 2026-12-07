#!/usr/bin/env bash
set -euo pipefail
out=${1:?usage: run-lists-android.sh OUT_DIR}
pkg=org.evsyukov.lists
adb=(adb -s emulator-5554)
"${adb[@]}" install "$out/lists-debug.apk"
# Refuse to replace an existing Lists database even on the emulator.
"${adb[@]}" shell run-as "$pkg" mkdir -p files
"${adb[@]}" shell run-as "$pkg" mkdir files/lists
"${adb[@]}" shell -T "run-as $pkg sh -c 'cat > files/lists/lists.sqlite'" < "$out/before/lists.sqlite"
"${adb[@]}" shell am instrument -w -r "$pkg/org.evsyukov.lists.wasmprobe.ListsRunner" | tee "$out/lists-runner.log"
grep -F 'PASS: Go/WASM rename preparation in Android WebView' "$out/lists-runner.log"
grep -E '^INSTRUMENTATION_CODE: -1[[:space:]]*$' "$out/lists-runner.log"
"${adb[@]}" shell am force-stop "$pkg"
for file in lists.sqlite lists.sqlite-wal; do
    if "${adb[@]}" shell run-as "$pkg" test -s "files/lists/$file"; then
        "${adb[@]}" exec-out run-as "$pkg" cat "files/lists/$file" > "$out/after/$file"
    fi
done
python3 "$(dirname "$0")/check-rename.py" "$out/before" "$out/after" "$out/rust/debug/examples/lists"
