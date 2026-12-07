#!/usr/bin/env bash
set -euo pipefail
out=${1:?usage: run-android.sh OUT_DIR}
adb install "$out/probe.apk"
adb shell 'am instrument -w "org.evsyukov.lists.wasmprobe/.Probe$Runner"' | tee "$out/runner.log"
grep -F 'PASS: Go/WASM rename preparation in Android WebView' "$out/runner.log"
grep -E '^INSTRUMENTATION_CODE: -1[[:space:]]*$' "$out/runner.log"
