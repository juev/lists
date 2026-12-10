#!/usr/bin/env bash
# Checks the built APK before anything is installed: the probe package, the real aapt2 SDK
# tags, no permissions, no instrumentation, and assets byte-identical to the fixtures the
# manifest describes. Prints every receipt so a failed run still has its evidence.
set -euo pipefail

PROBE="${PROBE:-tools/api26-probe}"
OUT="${OUT:?OUT must be set}"
ANDROID_HOME="${ANDROID_HOME:?ANDROID_HOME must be set}"
apk="$PROBE/app/build/outputs/apk/debug/app-debug.apk"
mkdir -p "$OUT"

# The same build-tools the SDK step installs. The version is part of the receipt: the SDK tag
# lines below are what this aapt2 emits, not a hand-written expectation.
aapt2="$ANDROID_HOME/build-tools/36.0.0/aapt2"
[ -x "$aapt2" ] || { echo "apk: $aapt2 is missing" >&2; exit 1; }
"$aapt2" version > "$OUT/aapt2-version.txt"
cat "$OUT/aapt2-version.txt"

[ -f "$apk" ] || { echo "apk: $apk is missing" >&2; exit 1; }
sha256sum "$apk" | tee "$OUT/apk.sha256"
wc -c < "$apk" > "$OUT/apk.bytes"

"$aapt2" dump badging "$apk" > "$OUT/apk-badging.txt"
grep -q "^package: name='org\.evsyukov\.lists\.probe'" "$OUT/apk-badging.txt" ||
    { echo "apk: not the probe package" >&2; exit 1; }
# aapt2 2.20 emits `minSdkVersion:'26'`; the platform build tag is on the package line.
grep -q "^minSdkVersion:'26'$" "$OUT/apk-badging.txt" ||
    { echo "apk: minSdkVersion is not 26" >&2; exit 1; }
grep -q "^targetSdkVersion:'36'$" "$OUT/apk-badging.txt" ||
    { echo "apk: targetSdkVersion is not 36" >&2; exit 1; }
grep -q "compileSdkVersion='36'" "$OUT/apk-badging.txt" ||
    { echo "apk: compileSdkVersion is not 36" >&2; exit 1; }
if grep -qE "^uses-permission" "$OUT/apk-badging.txt"; then
    echo "apk: the probe must declare no permissions" >&2
    exit 1
fi

"$aapt2" dump xmltree "$apk" --file AndroidManifest.xml > "$OUT/apk-manifest.txt"
if grep -qE "^ *E: (instrumentation|uses-permission)" "$OUT/apk-manifest.txt"; then
    echo "apk: no instrumentation and no permissions, by contract" >&2
    exit 1
fi
grep -q "org\.evsyukov\.lists\.ProbeActivity" "$OUT/apk-manifest.txt" ||
    { echo "apk: the probe Activity is missing" >&2; exit 1; }

python3 - "$apk" "$PROBE/app/src/main/assets/fixtures/manifest.json" <<'PY'
import hashlib, json, sys, zipfile

apk, manifest_path = sys.argv[1], sys.argv[2]
manifest = json.load(open(manifest_path))
expected = {f"assets/fixtures/{case}/{name}" for case, spec in manifest["cases"].items()
            for name in spec["files"]}
with zipfile.ZipFile(apk) as archive:
    embedded = set(name for name in archive.namelist()
                   if name.startswith("assets/fixtures/") and name != "assets/fixtures/manifest.json")
    if embedded != expected:
        raise SystemExit(f"apk: fixture assets {sorted(embedded)} are not exactly {sorted(expected)}")
    for case, spec in sorted(manifest["cases"].items()):
        for name, entry in sorted(spec["files"].items()):
            data = archive.read(f"assets/fixtures/{case}/{name}")
            got = hashlib.sha256(data).hexdigest()
            if got != entry["sha256"] or len(data) != entry["len"]:
                raise SystemExit(f"apk asset {case}/{name} differs from the fixture")
    embedded_manifest = hashlib.sha256(archive.read("assets/fixtures/manifest.json")).hexdigest()
want = hashlib.sha256(open(manifest_path, "rb").read()).hexdigest()
if embedded_manifest != want:
    raise SystemExit("apk: the embedded manifest differs from the generated one")
print(f"apk: assets match the fixtures; manifest sha256={want}")
PY
