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
candidate checkpoint, retry, writable fallback or diagnostic open of the
candidate. The SQLite version query opens only a separate in-memory database.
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

## Hosted opt-in

`.github/workflows/android-api26-lists-wal.yml` runs only on the `api26-lists-wal`
label event for open, same-repository draft #509. After review, independently
read back its actual full head and base commit SHAs and their trees. Set the
non-secret repository variables `API26_LISTS_WAL_HARNESS_HEAD` and
`API26_LISTS_WAL_HARNESS_BASE` to those **commit** SHAs, then apply the label.
The workflow checks out the pinned head, not the synthetic merge. The harness
head/base and trees are distinct from the immutable Kotlin/Rust pin above;
do not substitute that pin or a local preparation base for the PR commits.

The job uses GitHub-hosted `ubuntu-24.04`, JDK 21, SDK platform 36 and build-tools
36.0.0. It creates a fresh AVD for `system-images;android-26;default;x86_64`.

No Android Rust JNI library is built or opened by the probe; the Kotlin record
and enums come from the real UniFFI generator, with the app's JNA dependency in
the temporary project. The reused runner compares checked, built and actually
installed APK bytes before launch; the collector re-hashes the pulled APK. The
receipt includes guest SDK, ABI, build ID, launch-bound fingerprint and SQLite
version, as well as the hosted image and run/attempt. The job uploads bounded
`diagnostics.json` even on scoped failure when available, and includes
`replay-input.json` only for complete transport. Diagnostics are not semantic
evidence. No APK is uploaded. The verdict comes from the downloaded artifact,
with both member digests checked against the original seals.

From the reviewed harness checkout, download the exact run/attempt artifact into
a fresh directory. Use the reviewed commit/tree IDs independently resolved
from Git objects, and the member SHA-256 seals from that run's job summary,
**not** values taken from the artifact itself. Then run:

```bash
env -i PATH="$PATH" python3 -B tools/api26-lists-wal/gate.py replay "$ARTIFACT_DIR" \
  --head "$REVIEWED_HEAD" --base "$REVIEWED_BASE" \
  --tree "$REVIEWED_HEAD_TREE" --base-tree "$REVIEWED_BASE_TREE" \
  --replay-sha256 "$REPLAY_SHA256" --diagnostics-sha256 "$DIAGNOSTICS_SHA256"
```

For a diagnostics-only artifact, pass an empty `REPLAY_SHA256`: replay checks
the diagnostic receipt but returns `MISSING_REPLAY`, not a pass. Only exit 0
with `checks:["lists-wal-only"]` is green. Replay (Python stdlib,
modern SQLite with read-only WAL support) uses no Git, Android, Rust or prior
verdict. It validates recorded identities and raw bytes; it does not attest
GitHub origin, a runner-supplied image label, the build command, or APK-to-source
provenance without the trusted hosted job. The first hosted run still needs to
confirm binding materialization/compilation, the guest's actual writer and
SQLite behavior, the capture path, and upload/download/replay of either outcome.
