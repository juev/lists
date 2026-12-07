#!/usr/bin/env bash
set -euo pipefail
out=${1:?usage: build-lists-android.sh OUT_DIR}
p=$(cd "$(dirname "$0")" && pwd)
# Only the ephemeral CI checkout gets an instrumentation entry in the debug APK.
debug=android/app/src/debug
mkdir "$debug"
mkdir "$debug/java" "$debug/assets"
cp "$p/ListsDebugManifest.xml" "$debug/AndroidManifest.xml"
cp "$p/Probe.java" "$p/Runner.java" "$p/ListsReadback.kt" "$debug/java/"
cp "$out/probe.html" "$debug/assets/"
LISTS_ANDROID_ABIS=x86_64 bash scripts/build-android.sh
(cd android && ./gradlew --no-daemon --quiet assembleDebug)
cp android/app/build/outputs/apk/debug/app-debug.apk "$out/lists-debug.apk"
