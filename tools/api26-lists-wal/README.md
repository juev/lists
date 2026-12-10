# API 26: one `NativeStore.lists()` WAL read (#508)

Verification only. Kotlin and Rust are taken from published source
`1bf8c20074520c6ed5504f5b599859153ef08c01` (tree
`c0af3189b525b5c1e6f80deb83233627379b5bb3`). This does not run the migration,
rename, malformed-row, or SDK-36 Robolectric scenarios. No result from any of
them is evidence for this call.

The standalone Activity starts with a checkpointed Rust `lists-probe fixture`
(derived 2/5). It holds the Android writer open, disables autocheckpoint on its
write connection, commits one Inbox name update and reads `typeof(name)` and
`hex(name)` through that writer. The same main hash and nonempty WAL must be
present during exactly one call to the unchanged Kotlin projection. There is no
candidate checkpoint, retry, writable fallback or diagnostic SQLite open.
Guest main/WAL snapshots stay in the launch directory; writer close after the
measurements can do ordinary SQLite housekeeping on the live file. `-shm`
length is diagnostic only. The Rust `lists` command runs on a separate host
copy with the same update already checkpointed. Its input and final state are
both retained, and it never opens the Android fixture.

The replay compares the baseline main with the embedded seed, reads the raw
WAL on an isolated disposable copy, and checks the complete typed SQL state
against the independent Rust reference and against a sole Inbox name change
from the seed. The guest must attest identical main hashes and WAL bytes on
both sides of the call with the writer still open. On success, the ordered
projection must be type-exact (including embedded NUL, Unicode, booleans versus
numbers) and one live read-only handle must actually close. A wrapped Android
SQLite open failure, corroborated by its cause stack and no close callback, is
`READ_ONLY_OPEN_REFUSED`; other call failures are `LISTS_FAILED`. Neither is a
pass. `CAPTURE_FAILED` is a guest setup/snapshot/cleanup failure, not a semantic
refusal. The raw receipt keeps the call and the snapshots already captured.

## Hosted wiring handoff (not installed by this patch)

Use a fresh `ubuntu-24.04` GitHub-hosted runner, JDK 21, SDK platform 36 and
build-tools 36.0.0; run only on a reviewed opt-in exact harness head/base and
`system-images;android-26;default;x86_64`. The preparation and run sequence from
that harness checkout is below (`SERIAL` is the owned emulator's serial).

```bash
set -euo pipefail
export OUT="$RUNNER_TEMP/api26-lists-wal" PROBE="$RUNNER_TEMP/api26-lists-wal/project"
export API26_IMAGE='system-images;android-26;default;x86_64'
gate=tools/api26-lists-wal/gate.py
python3 -B "$gate" prepare "$OUT"
(
  cd "$OUT/rust-src/core"
  rustup toolchain install
  cargo build --locked --target-dir "$OUT/rust-target" --lib --example lists-probe
  cargo run --locked --target-dir "$OUT/rust-target" --features cli --bin uniffi-bindgen -- \
    generate --library "$OUT/rust-target/debug/liblists_core.so" --language kotlin --no-format \
    --out-dir "$PROBE/app/src/main/java"
)
python3 -B "$gate" reference "$OUT"
python3 -B "$gate" check-project "$OUT"
(cd android && ./gradlew -p "$PROBE" :app:assembleDebug --no-daemon --console=plain --max-workers=2)
python3 -B "$gate" check-project "$OUT"
bash tools/api26-probe/scripts/check-apk.sh
# Inside the pinned emulator runner step, using the same OUT/PROBE and checked digest:
SERIAL=emulator-5554 APK="$PROBE/app/build/outputs/apk/debug/app-debug.apk" \
  OUT="$OUT/runtime" bash tools/api26-probe/run.sh
python3 -B "$gate" collect "$OUT" "$OUT/replay-input.json"
# Upload bounded replay-input.json before enforcing replay exit status.
```

No Android Rust JNI library is built or opened by the probe; the Kotlin record
and enums come from the real UniFFI generator, with the app's JNA dependency in
the temporary project. Preserve failed setup logs and raw run inputs as separate
bounded diagnostics; only a complete transport gets a semantic receipt. The
reused runner compares the checked/built/actually installed APK before launch,
and the collector re-hashes the pulled APK. The receipt includes launch-scoped
SDK, ABI, fingerprint/build ID, SQLite, and host image/run/attempt records.

From the reviewed harness checkout, download the JSON from that precise run and
attempt, verify its SHA-256 against `collect`'s seal and then run:

```bash
env -i PATH="$PATH" python3 -B tools/api26-lists-wal/gate.py replay /path/to/replay-input.json
```

Only exit 0 with `checks:["lists-wal-only"]` is green. Replay (Python stdlib,
modern SQLite with read-only WAL support) uses no Git, Android, Rust or prior
verdict. It validates recorded identities and raw bytes; it does not attest
GitHub origin, a runner-supplied image label, the build command, or APK-to-source
provenance without the trusted hosted job. The first hosted run still needs to
confirm binding materialization/compilation, the guest's actual writer and
SQLite behavior, the capture path, and upload/download/replay of either outcome.
