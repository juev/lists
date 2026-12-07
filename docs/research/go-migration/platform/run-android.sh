#!/usr/bin/env bash
set -euo pipefail
out=${1:?usage: run-android.sh OUT_DIR}
adb -s emulator-5554 install "$out/probe.apk"
adb -s emulator-5554 shell am instrument -w -r org.evsyukov.lists.wasmprobe/.Runner | tee "$out/runner.log"
grep -F 'PASS: Go/WASM rename preparation in Android WebView' "$out/runner.log"
grep -E '^INSTRUMENTATION_CODE: -1[[:space:]]*$' "$out/runner.log"
adb -s emulator-5554 exec-out run-as org.evsyukov.lists.wasmprobe cat no_backup/lists.sqlite > "$out/after/lists.sqlite"
python3 "$(dirname "$0")/check-rename.py" "$out/before" "$out/after" "$out/rust/debug/examples/lists"
