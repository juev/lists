#!/usr/bin/env bash
set -euo pipefail
platform=$(cd "$(dirname "$0")" && pwd)
out=${1:?usage: build-android.sh OUT_DIR}
sdk=${ANDROID_HOME:?set ANDROID_HOME}
tools="$sdk/build-tools/36.0.0"
jar="$sdk/platforms/android-36/android.jar"
mkdir -p "$out"/assets "$out"/classes "$out"/dex
cp "$out/probe.html" "$out/assets/"
cp "$out/before/lists.sqlite" "$out/assets/"
"$tools/aapt2" link -I "$jar" --manifest "$platform/AndroidManifest.xml" -A "$out/assets" -o "$out/unsigned.apk"
javac -encoding UTF-8 --release 17 -classpath "$jar" -d "$out/classes" "$platform/Probe.java" "$platform/Runner.java"
"$tools/d8" --lib "$jar" --min-api 26 --output "$out/dex" "$out/classes"/org/evsyukov/lists/wasmprobe/*.class
(cd "$out/dex" && zip -q "$out/unsigned.apk" classes.dex)
"$tools/zipalign" -f 4 "$out/unsigned.apk" "$out/aligned.apk"
keytool -genkeypair -keystore "$out/probe.keystore" -storepass test-only -keypass test-only \
  -alias probe -dname CN=ListsProbe -keyalg RSA -validity 1
"$tools/apksigner" sign --ks "$out/probe.keystore" --ks-pass pass:test-only --out "$out/probe.apk" "$out/aligned.apk"
"$tools/apksigner" verify "$out/probe.apk"
