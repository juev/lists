# API 26 Activity probe (verification only)

A separate app that compiles the candidate's `NativeStore.kt` and `LogicalClock.kt` and
calls the unchanged `NativeStore.rename(id, title, now)` on an API 26 emulator, in GitHub
Actions. Nothing here is part of the shipping app:

- it lives outside `android/` and `core/`, so no Android Gradle build, `make android-lint`
  and no release path can discover it;
- the fixture writer is `api26_fixtures.rs` in this directory, not a `core/examples` file:
  an ordinary checkout never compiles it, and the run materialises it as
  `core/examples/api26_fixtures.rs` only for the one `cargo run` and removes it in the same
  step, even on failure;
- `android/settings.gradle.kts`, the release workflow and every artifact path are
  untouched. A change to `android/` still triggers the existing Android CI job exactly as
  before; this workflow adds a second, opt-in job and changes no trigger of the first.

It runs from `.github/workflows/android-api26-probe.yml`:

- only on draft pull request **#509** of this repository, only for this repository's
  branches;
- only on the `labeled` event, and only when the added label is `api26-probe`; there is no
  `synchronize` and no `reopened` trigger, so a push or an unrelated label cannot spend a
  runner or re-measure a moved head;
- only while the pull request head and base are exactly the two commits pinned in the
  repository variables `API26_PROBE_HEAD` and `API26_PROBE_BASE` (full 40-character commit
  SHAs, not secrets). An unset variable compares unequal, so an unreviewed revision is
  skipped instead of measured;
- from the pull request **head**. `workflow_dispatch` is not used: GitHub offers it only
  for a workflow on the default branch, which a draft pull request does not have.

Limits of that opt-in: the two variables are repository configuration, settable by anyone
who can change this workflow's settings, so the binding is an operational guard against an
accidental re-run, not a cryptographic proof of review. A `pull_request` event cannot name
an arbitrary reviewed commit and `workflow_dispatch` is not available on a draft branch;
the variables are how the reviewed commit is supplied without a secret and without
evaluating input as code. Removing the label after a run starts does not cancel that run;
keep the run short and treat the pinned variables as the reviewed marker.

## What a run does

1. `scripts/provenance.sh` checks out under test and records `checkout`, `pr_head`,
   `pr_base` and the synthetic `merge_candidate` (the commit GitHub would otherwise check
   out). It refuses a checkout that is not the head, a head equal to the base, or a
   checkout equal to the merge commit. It copies `NativeStore.kt` and `LogicalClock.kt`
   into the probe module and records, for each file, the head hash, the copy hash (the
   bytes Gradle compiles), the base hash, the git blob and the size; the copy must equal
   the head. The base tree is fetched when the base branch moved after the branch was cut.
   `git ls-tree` decides whether the pinned base tracks a file at all: #509 introduces the
   two Kotlin sources, so a base without them is attested as `base_absent=1
   base_commit=<pr_base>` instead of a hash of an empty file or of the head, while a base
   that does track a file must yield its exact non-empty bytes (whose git blob id is the
   tree entry's). A failed lookup, an unreadable object or a non-regular entry is an error,
   never an absence. `core/src/db.rs` predates the branch, so its base version is always
   required.
2. `cargo run --example api26_fixtures` writes the fixtures with the core's own store code:
   A (checkpointed WAL store, header 2/2), B (A's main file plus a committed
   uncheckpointed WAL, no `-shm`), C (the same rows in a rollback journal, header 1/1) and
   D (exact B bytes). `scripts/make-manifest.py` first validates the complete source tree
   (exactly the four cases and their contract files, all regular), then creates an absent
   or empty assets path; it refuses a non-empty output instead of deleting or reusing it,
   and opens SQLite only on throwaway copies of already-validated files. It proves B is A
   plus exactly one task whose only copy is the WAL, that C keeps A's tasks and D is
   byte-identical to B, copies the files into the APK assets and records every length,
   sha256 and header byte plus the logical facts before the rename.
3. The probe APK is built (`cd android && ./gradlew -p ../tools/api26-probe :app:assembleDebug`),
   checked (`scripts/check-apk.sh`: package, the real `aapt2` SDK tags `minSdkVersion:'26'`
   and `targetSdkVersion:'36'`, no permissions, no instrumentation, assets exactly equal to
   the generated manifest), installed, started with `am start` carrying a unique per-launch
   id, and polled for the `API26ACT_ACTIVITY DONE` marker tagged with that id (`run.sh`).
   API 26 refuses `logcat -c` (`failed to clear the 'main' log`), so the script does not
   clear the global log. It takes a scoped tag snapshot before the start, refuses a launch
   id already present in it, and accepts exactly one DONE carrying this launch's id whose
   `ok=true` and whose `sha256` equals the pulled results file. A DONE left by an earlier
   launch is ignored, never accepted. `run.sh` refuses a guest whose SDK is not 26
   or whose ABI is not x86_64; records the guest's SDK, release, build id, fingerprint,
   product, ABI and the SQLite version the Activity measured; asserts the `adb install`
   exit status and the `Success` line (the output is redirected, so a pipeline cannot mask
   it); resolves `pm path`; and pulls the installed `base.apk` to hash it. The check-apk
   receipt, the built file and the installed-on-guest file must all hash the same **before**
   `am start`, so the Activity only starts from the APK that `check-apk.sh` checked; a changed
   file or an install of other bytes exits 6 and never launches it.

   Before anything is installed, `run.sh` runs a fail-closed shell-protocol preflight on the
   same serial and the same `adb`, because the results read below depends on it. The whole
   phase — the initial `wait-for-device`, `adb features` and `adb shell -T` — shares **one**
   monotonic `DIAG_TIMEOUT` budget: each call receives that one absolute deadline (so it
   gets only the time that is left), and the budget covers the command, the drain of both
   channels and the capture-file closes. Acceptance checks that monotonic clock again
   **after** the byte and status comparisons, so a late comparison cannot reuse an earlier
   "in time" flag and slow readiness cannot buy another full timeout.
   `DIAG_TIMEOUT` (like `READ_TIMEOUT`) is validated as digits and read explicitly in base
   10 before any arithmetic: `08` and `010` are decimal eight and ten, not an invalid octal
   and an octal eight. `features` must list the negotiated feature `shell_v2`; the remote
   command must return the fixed non-zero guest exit 42 with the stdout sentinel on stdout
   alone and the stderr sentinel on stderr alone. Every channel of every preflight call
   (readiness, feature list and both sentinel streams) is stored at most `PREFLIGHT_CAP+1`
   bytes: the extra byte is the overflow witness, so a channel that returns even one byte
   over `PREFLIGHT_CAP` is refused and is never read as a truncated capture. A missing
   feature, a merged or swapped stream, a wrong exit status, capture failure (including
   overflow or a failed close), or expiry exits 11 before install and leaves no status.
   On capture refusal the helper signals only the adb group it started, even after both
   pipes reached EOF; the leader stays unreaped through that decision. File I/O runs in a
   separate worker that does not hold the runner's output pipes. At expiry the helper
   signals the group and worker without waiting for the kernel to finish uninterruptible
   I/O. The runner requires a successful helper exit and exactly one LF-terminated record
   with the status and two bounded byte counts, checked against both stored file sizes on
   every call. The sentinel files must also match their exact expected bytes. The raw
   channels stay in `runtime/` and a compact line (`feature`, guest exit, both byte counts)
   records what the image negotiated. The exit trap's diagnostic
   reads are separate from this budget and never write evidence. Nothing local substitutes
   for it: a mock can only reproduce a mock's channel and status behaviour.

   The launch is decided in this order, and every exit is terminal. The wait is real
   monotonic elapsed time (`/proc/uptime`), each poll is bounded by the budget that is
   left and reads at most `cap+1` bytes before it searches for a DONE, and a successful
   poll that returns at or after the deadline (including exactly on it) is late.
   `DEADLINE_DONE` is normalised before any arithmetic on it: digits only, at most six of
   them, then the value is read explicitly in base 10 and required to be at least one
   second. A leading zero is decimal there, not octal, so `08` is the eight-second deadline
   instead of a rejected octal number, and a zero or an over-long value is refused with
   exit 2 before `adb` runs, so `DEADLINE_DONE * 100` cannot wrap into a deadline that has
   already passed. The order is:

   - deadline expiry (exit 8), including a DONE that arrived after the real deadline, or a
     rejected marker (exit 3) stops the run; nothing read afterwards can complete it;
   - the authoritative marker log and the results file are then read **once** each through
     `cap+1` bytes. The results read is `adb shell -T` (no pty, shell protocol v2) so the
     remote `run-as ... cat` exit status is the read's status; whether the API 26 image
     actually negotiates shell v2 is a property of the guest that only the hosted run can
     confirm, not a mock, and the preflight above is the measurement it takes. An over-bound
     file is terminal (exit 10) and
     its partial bytes are removed; a non-zero `adb` exit or an empty file is terminal
     (exit 9), even when the bytes before the failure are complete. A failed read leaves no
     status behind, so it can never be accepted as a completion;
   - only after that accepted snapshot does the script write `runtime/runner-status.txt`
     (`status=complete`, the launch id, `polled_seconds`, and the byte length plus sha256 of
     both files). That file is the only thing that tells the collector the launch finished.

   The EXIT trap is best effort and bounded: it writes diagnostics only — the full
   threadtime log, the Activity state and the process list — and never the marker log, the
   results file or the status, so it cannot change the runner's exit or the accepted bytes.
   The Activity itself refuses a missing or invalid launch id in `onCreate`, before it logs a
   scoped line, starts the worker or creates the results file, and `onStart` repeats that gate.

## One input, one committed validator

`scripts/report.py` is the collector, not a second validator. It turns the run into **one**
bounded document, `receipts/replay-input.json` (deterministic JSON, hard cap 1 MiB), and
then invokes the committed `scripts/check-results.py` on that document. The gate reads
nothing else: no checkout, no `runtime/` tree, no environment variable. The hosted run and
a reviewer's downloaded artifact therefore use the same bytes and the same executable.

The 1 MiB cap is sized from the exact hosted inputs, not guessed: the fixtures are four
90,112-byte main files and two 16,512-byte WALs (393,472 bytes), the attested sources are
115,758 bytes, base64 expands those to 524,640 and 154,360 bytes, and the generated
manifest, the A–D result file, the bounded install log and the complete tag-scoped marker
log (at most 64 KiB, one line per Activity event) stay well inside the remaining room. The
serialized document is therefore under 800 KiB; 1 MiB carries every byte and leaves room
for a grown fixture. A larger document is refused, never truncated. The marker log is read
whole and refused when it exceeds its bound; it is never scanned as a prefix, because a
prefix could hold one DONE while the tail holds a second.

The document carries only the facts a decision needs:

- `identity` — the seven values measured on the guest; the SQLite version is the one the
  Activity logged **in this launch**, not a second, unscoped pass over the buffer;
- `expected` — optional pins (`api`, `abi`, `fingerprint`, `sqlite`, `head`, `base`,
  `pr_number`), copied from the workflow's configuration; a pin is enforced only when it is
  a non-empty string, and unset pins assert nothing;
- `apk` — the checked, built and installed-on-guest digests, which must agree;
- `install`, `package` — the bounded install log and the observed `pm path`/`versionName`;
- `provenance` + `source_bytes` — the attestation and the exact source bytes it names, so
  every declared head/copy/base digest is recomputed inside the gate. A Kotlin row with no
  base version states the absence with the base commit it was read from at collection and
  carries no base digest and no base bytes; the collector accepts that absence only for a
  path with no entry at all, so an existing (even empty), non-regular or unreadable entry
  refuses the package instead of becoming a note that vanishes on replay. The gate enforces
  the row's consistency, but it holds no Git objects, so the tree lookup itself can only be
  trusted as a statement about the pinned commit made by `provenance.sh` in that checkout;
- `manifest` + `fixtures` — the generated fixture manifest and the fixture bytes, so the
  manifest is checked against the actual bytes, not against a hash written into it;
- `launch` + `runner` + `runner_status` + `marker_log` — the per-launch id, the runner's
  own `status=complete` record as its exact bounded bytes (`runner_status`), the parsed
  copy (`runner`), and the exact marker bytes that record attests, by length and sha256.
  The gate parses `runner_status` with the same `markers.parse_status` the collector used
  and refuses a status over 4096 bytes. The status is accepted only in the exact serialization
  `run.sh` writes: the nine fields in their fixed order, one `key=value` per line separated
  by LF, a trailing LF, and no empty line or other separator. A document without a complete
  status, or with a status that does not describe the collected bytes, is a failure;
- `markers` — `onCreate`/`onStart`, `android_sdk_int`, `build_fingerprint`, `files_dir`
  and `sqlite_version` as structured fields, all parsed from launch-tagged lines only. For
  format 3 the gate recomputes them and the DONE from the exact `marker_log` bytes (refusing
  more than 64 KiB) and only cross-checks this projection, so a structured copy cannot
  supply a field the bytes do not contain;
- `results` + `done` — the exact A-D result bytes and one DONE fact. For format 3 the bytes
  are bounded at 64 KiB, the same limit the runner and collector enforce; the legacy v2
  format is not re-bounded by that new limit (only by the shared 1 MiB input cap) so its
  published failure keeps its original reasons. There is one DONE interpretation: the
  row is taken from the exact marker bytes, an absent or duplicated DONE line leaves the
  row missing, and the declared digest must equal the digest of the result bytes. A missing
  DONE can never be read as a pass.

The input format is `api26-probe-replay/3`. The previous `api26-probe-replay/2` is still
read so an already published artifact replays to the same verdict bytes, but it carries no
launch identity and no runner status, so it is never accepted as `PASS`: an unscoped
document can only reproduce the failure it already records.

A line is this launch's only when it carries the logcat delimiter exactly once and the text
after it matches one known message completely (`onCreate`, `onStart`, `DONE`, and the four
identity lines). A second delimiter, extra text before or after the message, a longer id
that merely starts with this one, or an untagged DONE is not this launch's evidence. The
runner's acceptance (`scripts/markers.py --accept`), the collector and the gate use the same
module, so there is one framing, not three.

The gate verifies the guest identity (API 26 and x86_64, plus `fingerprint`/`sqlite` only
when pinned), the three APK digests, the install result and the observed package version,
the provenance and the recomputed source digests, the fixture manifest against the fixture
bytes, the launch id and the runner status against the exact marker and results bytes, the
Activity markers, the DONE digest, the A/B/C accepted and D refused outcomes,
the exact task lists, the permission modes, the per-checkpoint snapshots and the title
register. A malformed manifest entry or RESULT record is one bounded failure; the other
cases are still judged. A malformed *document* is `INPUT_INVALID`, a parsed document with
wrong facts is `FAIL`, and neither is a traceback.

`receipts/verdict.json` (machine) and `receipts/verdict.txt` (human) are the only verdict.
`diag-logcat.txt`, `diag-activity-state.txt` and `diag-processes.txt` are bounded
diagnostic tails, labeled as such: the gate never reads them, so truncating one cannot
change a verdict.

## Artifact integrity and upload

`report.py` publishes a fresh `receipts/` directory only: it refuses an existing receipt
tree instead of deleting or overwriting it. It opens that directory once, before the gate
runs, starts the gate in it, and reads every result and the verdict back through the held
descriptor, so the process exit and the packaged verdict belong to one invocation; a
pathname replaced afterwards is not what is read. Only after every published byte is final
does it compute `REPORT-MANIFEST.sha256` over the
exact inventory. It then re-lists the directory through the same descriptor, re-reads every
file, and checks the exact allowlist, every per-file cap and the 2 MiB total.
`integrity: COMPLETE` and exit 0 mean those checks passed, **even when the probe verdict is
FAIL** — a bounded, labeled failure is worth uploading. An over-cap replay input, an
existing output, a failed write or a stale index prints `integrity: INCOMPLETE`, exits 1,
and the workflow's upload step is skipped.

The fixed identity of that bounded package is `sha256(REPORT-MANIFEST.sha256)`, printed and
recorded as the `package-sha256` step output by the packaging step. `report.py --replay`
requires it before the artifact-alone replay (a fresh directory, the committed
`check-results.py`, matching exit status and byte-identical verdicts). The workflow uploads
the eight explicit names as one artifact, then the pinned `download-artifact` step reads
that same artifact back into a fresh directory, and `report.py --final` requires the same
identity and decides the job from the downloaded bytes. This distinguishes the pre-upload
replay from the after-download identity; it does not claim one atomic operation across
upload and download. Upload is allowed only when the packaging step and the replay
succeeded; `if-no-files-found: error` and the explicit eight-file path list keep the
artifact bounded, and the probe verdict fails the job after the artifact has been kept.

## Identity of the measured build

The API level and ABI are pinned from the image package this job installs,
`system-images;android-26;default;x86_64`; `run.sh` refuses any other SDK or ABI. The build
id, fingerprint, product, release and SQLite version are recorded from the running guest and
written to the receipt. The gate asserts only what that package establishes (API 26,
x86_64) and compares the fingerprint and SQLite only when the pins are set. Pin those two
repository variables only after a run has measured them; an empty value records the
observation without asserting an unverified build. The earlier manual measurement recorded
fingerprint
`Android/sdk_phone_x86_64/generic_x86_64:8.0.0/OSR1.180418.004/4931640:userdebug/test-keys`
and SQLite `3.18.2`; set those two variables only if a hosted run reproduces them. They are
not a claim that every API 26 image (for example a `google_apis` image) ships SQLite 3.18.2.

## Contract of the run

- No shipping file, release workflow or artifact path changes here; there are no secrets,
  signing keys, installations outside the ephemeral emulator, or publications. The receipts
  contain only build identity, package identity, source hashes and file metadata.
- The emulator is API 26 `default`/`x86_64`; `run.sh` refuses any serial that is not
  `emulator-`.
- A green run is not a claim about the shipping app: it is a claim about
  `NativeStore.rename` and `LogicalClock` in this head on the measured API 26 build, and it
  says so with the source hashes of that head, its copies and its base.
