# API 26 derived migration gate (#508)

This is an opt-in, standalone Activity, not an application change or a release
check. The only trigger is `api26-migration` being added to same-repository draft
PR #509. The parent sets `API26_MIGRATION_HARNESS_HEAD` and
`API26_MIGRATION_HARNESS_BASE` to the two reviewed full commit SHAs before adding
the label. An unset/stale pin, a different label, a push, a fork, or a non-draft
PR does not admit the job. The workflow checks out the pinned **PR head**, not
GitHub's synthetic merge. `prepare` also verifies the event and local Git objects;
an unavailable object or mismatched input stops the job. The pins are not secrets.

The fixed Kotlin candidate and Rust source are independently resolved from
`a35b55849af0fda0b21c65d1cef7cc16c5fde427` (tree
`61066aaa4a8f97aea9efd4a7e94db695960d9f05`). The receipt records the harness
head/tree and base/tree separately. It records each candidate Kotlin blob, its
SHA-256, and the SHA-256 of the materialized compiler input. The temporary Gradle
project uses the rename probe's SDK settings and manifest verbatim, but only this
Activity plus those two Kotlin files enter it. The workflow reads those copies
back before and after building. The unchanged `check-apk.sh` checks SDK/package,
manifest and the embedded asset bytes; the unchanged `run.sh`, `markers.py` and
`preflight_capture.py` check install identity, shell-v2/status, launch and bounded
capture on GitHub-hosted Ubuntu 24.04, default x86_64 API 26.

## Input and observations

The synthetic release fixture lives in `android/app/src/test/resources/derived-v4`.
The repository's annotated `refs/tags/v0.4.0` must be
`2d597d1cee11e322d0f1bb682d0a01ee72343662` and peel to
`1e881713bd21c03c8b4022ec50cea91309d8612a`. The fixture SHA-256 is
`633577d69bdcd9a14a4dbdd92614f59d0ace5a5fb4a1ead15e6485041bb85132`.
Before enrichment it must have integrity `ok`, versions `2/4`, 26 fields and
5 tasks. An owned copy is converted to clean DELETE journal format and seeded
with `tidy_hold`, a stale derived list, an authoritative filter absent from the
old projection, gone/retained uploaded-blob entries, a peer and a BLOB outbox
record. The APK asset and the independent host Rust input use identical bytes.
`cargo build --locked --manifest-path core/Cargo.toml --example lists` runs from
an extraction of the fixed commit and `lists <rust-copy> list` opens only the
Rust copy. The receipt identifies the lockfile, binary, exact input, output DB and
bounded stdout/stderr. No Rust process opens a guest database.

All four checks are required:

1. **upgrade:** unchanged `NativeStore.upgradeDerived()` must return a confirmed
   commit, with known journal mode and no close failure. The file must be `2/5`,
   pass integrity, and preserve registers/service/meta except `derived_version`.
   Rebuild sentinels must behave as expected, with no backup. All typed rows,
   table definitions and indexes must agree with the separate Rust migration.
2. **reopen:** immediately call the store again on the same, unedited file. It must
   return `null`; its only close callback must be read-only and actually close its
   handle. Logical state/main SHA-256 must agree before and after, without a
   persisted WAL commit.
3. **rollback:** replace the `attachments_task` index on a different seed copy by
   `attachments_task ON fields(stamp)`. A read-only then writable callback must
   each close cleanly, and the write must fail with the specific duplicate-index
   SQLite error. The post-injection `2/4` rows and schema must survive. Physical
   byte equality is deliberately not required after writable admission.
4. **unsupported:** set `derived_version` to `6` on another seed copy. Require
   the `2/6` unsupported-schema refusal, a single truly closed read-only handle,
   and unchanged full logical state/main SHA-256 without a persisted WAL commit.

Diagnostics never open the observed database: they hash the closed live main
file and open only byte-checked disposable copies. The scoped gate requires each
snapshot to be self-contained: missing or zero-length WAL/journal is allowed,
nonempty sidecars fail closed. Matching main SHA-256 values must describe the
same exact typed state, including across guest snapshots and host counterparts.
This compares resolved rows and schema, not relation dictionary indexes. A
writable diagnostic open on a **copy** can read an older SQLite WAL-format main;
it is not used to make a live read-only reopen succeed. A real API 26 inability
to reopen the just-migrated file read-only is a blocker, not permission to
checkpoint, reopen writable, or edit the live file.

## Replay and acceptance

`api26-migration-replay/1` is distinct from the rename protocol. The exact guest
result is limited to **64 KiB** by the existing transport constant, also passed
in the checked APK manifest. The complete replay JSON, including base64 raw
transport bytes and the three small host main files, is limited to **1 MiB**.
Oversized, incomplete or failed captures never yield a passing run. `DONE`
attests capture, not test success; its nonce, path and digest must match the raw
result, log, and completed runner status. SDK, ABI, build ID/fingerprint and guest
SQLite are observed, not assumed. The reused runner requires the actual shell-v2
exit sentinel and exact separate stdout/stderr before it can issue completion.

The guest emits raw rows, not a logical digest or pass booleans. Its dictionary
interns identical whole relation arrays to stay under the cap. Columns are in
schema order, rows are ordered by all columns, and cells are arrays: `['null']`,
`['int', decimal]`, `['real', 16 lowercase IEEE-754 hex digits]`, `['text', text]`,
`['blob', lowercase hex]`. The tiny fixture is UTF-8. Python reconstructs every
relation and independently reads the host DBs. It checks input enrichment and
mutations, version/integrity, pre/post logical contents, raw close/return/error
observations and rebuild results. Within one engine SQLite schema SQL is compared
exactly; for Kotlin/Rust parity it compares SQL tokens, ignoring only inter-token
spacing and whole-line DDL comments. Constraint, index keys/predicates, literals
and complete object inventory remain significant. Mismatches name the relation
and first differing row; the output is bounded. Commit uncertainty cannot pass.

For after-upload acceptance, the parent downloads the artifact from the exact
run and attempt, checks its replay SHA-256 against the **Seal bounded replay
input** step, verifies the harness/base trees from Git, and runs the following
from the reviewed harness checkout. Resolve both trees from the reviewed full
commit SHAs, not from the artifact. No SDK, cargo, emulator, GitHub, or stored
verdict is consulted by replay itself:

```sh
reviewed_head_tree=$(git rev-parse --verify --end-of-options "${reviewed_head}^{tree}") &&
reviewed_base_tree=$(git rev-parse --verify --end-of-options "${reviewed_base}^{tree}") &&
env -i PATH="$PATH" python3 -B tools/api26-migration/gate.py replay /path/to/replay-input.json \
  --head "$reviewed_head" --base "$reviewed_base" --tree "$reviewed_head_tree" \
  --base-tree "$reviewed_base_tree"
```

Require exit 0 and the exact four check identities in the JSON output. Offline
replay verifies the evidence and compares the raw observations; it is not a
substitute for verifying the trusted workflow/job and downloaded artifact
identity. An unavailable transport or API 26 SQLite operation is not a semantic
PASS or a reason to weaken the gate.
