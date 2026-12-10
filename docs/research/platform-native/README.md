# Platform-native Lists core: baseline and verification plan

Baseline: Lists 0.8.10 at `02c173cb7172b8305df801be4561aaf04470176b`.
This work is separate from the shared Go experiments (#505 and #506/PR #507).
See [migration checkpoints](checkpoints.md) for exact-source evidence and next steps.

This is a production replacement (R167), not a feasibility branch. The existing
Rust application is the compatibility oracle until the replacements pass.

| Consumer | Baseline dependency | Target |
| --- | --- | --- |
| macOS app, Share Extension, quick-entry helper | Generated Swift UniFFI bindings and `liblists_core` | One Swift implementation used by the existing macOS targets |
| Android app | Generated Kotlin UniFFI bindings and Rust libraries in `jniLibs` | Kotlin implementation called by the existing app |
| Self-hosted web | Rust server calls `lists-core` directly; browser UI is HTML/JS | Go server, reusing compatible parts of #505 |

The implementations should share the contracts in `docs/specs/` and their test
fixtures, not a runtime core. Keep application identities and data directories
unchanged. The database contains authoritative per-field registers (`fields`),
plus derived tables such as `tasks`. Preserving only the derived rows would
appear to work locally but would not preserve merge semantics.

## Go OCI candidate

The `go-oci` label on draft #509 runs the image probe on the exact draft head.
On an amd64 Linux host with Docker, run the same check from the repository root:

```sh
scratch=$(mktemp -d)
CGO_ENABLED=0 go build -mod=readonly -trimpath -o "$scratch/lists-web" ./web/src
bash docs/research/platform-native/check-go-image.sh "$scratch/lists-web"
```

The probe builds from the static binary and CA roots, then creates a fresh
volume and starts the server as an unprivileged user on a read-only root.
It checks health, password authentication, attachment upload, graceful
shutdown, and readback after restart. It does not publish an image.

## Baseline check: passed on Linux

With Rust 1.100.0 and Python SQLite 3.53.1, the pinned Rust CLI created a disposable
database and round-tripped a Unicode note. An independent, read-only SQLite
connection verified WAL, integrity, the exact task projection and a stamped,
dirty note register. This is not a native-client or sync test.

From the repository root, with Rust 1.100.0 selected:

```sh
scratch=$(mktemp -d)
CARGO_TARGET_DIR="$scratch/target" cargo build --locked --manifest-path core/Cargo.toml --example lists
TMPDIR="$scratch" python3 docs/research/platform-native/check-baseline.py "$scratch/target/debug/examples/lists"
```

## Proposed verification order

1. **One offline mutation.** In Swift and Kotlin, open separate copies of a
   Rust-created WAL database and rename one task. Verify that only the requested
   task changed, its authoritative register has an advanced dirty stamp, and the
   Rust CLI can read the result. Reject an unsupported schema without writing and
   force a projection error to prove rollback. Open the same database from the
   macOS app, helper and extension in separate processes; verify contention and
   readback without linking both SQLite implementations into one process.
2. **Protocol compatibility.** Verify mixed old/new-client sync, including
   conflicting edits, encrypted folder/WebDAV data and streamed attachments,
   compaction/recovery, and CalDAV exchange. A successful local write does not
   prove that clients converge. Use synthetic fixtures, not user stores.
3. **Behavior and packaging.** Cover offline task operations, undo, recurrence
   and time zones, ordering, quick entry, Markdown UTF-16 offsets, imports and
   backups against the same scenarios. Exercise the real platform apps and
   verify the delivered build path and package do not require Rust/UniFFI. If web
   is in scope, check its existing HTTP/auth, reminders, push, PWA and container
   behavior separately. Rust may still serve as the test oracle during research.

## First implementation checkpoint

- Rust, Swift, Kotlin and Go consume `test-fixtures/hlc.txt`. It distinguishes wire
  validation from clock observation, including the 16-bit rollover, a clock that
  moves backward and a non-ASCII digit accepted by Kotlin's numeric parser but
  refused by Rust.
- Swift, Kotlin and Go can rename one task in a disposable Rust-created database,
  leaving its neighbours alone. The original CLI reads the result. The
  authoritative register advances and stays dirty; a failed projection rolls
  back. All three checks exercise explicit refusal of an unsupported schema. The
  Android tests use Robolectric's native SQLite, not a launched APK; the debug
  APK still contains Rust. The Swift run on Linux linked system SQLite, not
  Rust and not the macOS app.
- The Go port covers the 11 public asset/health routes and a compiled
  `healthcheck`. The command was run against the Rust web server on loopback,
  including a wildcard listen setting. Go tests check headers and response bytes
  against the source assets, redirect/status refusal and the database operations.
  The shipping Dockerfile still builds Rust.
- The Go `All` query reuses the SQLite projection from the Go research branch
  (`aee6601fdffdb459ac131308639951d59e6ea276`). The ordered JSON rows match the
  live Rust `/api/tasks?scope=all` response on a three-task fixture with Unicode
  notes and a tag. The next test also exercises the Go `All` route after password
  login, including cookie attributes, logout, the `X-Lists` guard and refusal of
  an unknown bearer token. Oversized login bodies and excessive attempts are
  refused. The partial Go server starts only on loopback, with a password and an
  existing data directory; it refuses active sync, OIDC and trusted-proxy mode.
- Authenticated Go `completed`, `wontdo`, `trash` and `upcoming` responses
  match the live Rust API after Rust completes, declines, deletes and schedules
  fixture tasks. The test compares the full ordered JSON rows and verifies
  membership before comparing; it does not verify these mutations in Go.
- Inbox and named-list reads preserve list visibility and ordering. The parity
  fixture checks the manual Inbox and a due-sorted list with a dated and an
  undated task. Missing lists return 404. Title sorting is refused explicitly
  until the Rust ICU collation can be matched; it does not fall back to byte
  ordering. Start and priority ordering are implemented but not covered by this
  fixture. The [collation probe](collation/) compared 25 titles using the live
  Rust server and `golang.org/x/text/collate` v0.44.0 (`Und`, `IgnoreCase`). The
  orders differed: for example, Rust placed `🫩` before `😀` and the Go candidate
  placed it last. The candidate is not a production dependency. Reproduce with
  `(cd docs/research/platform-native/collation && CGO_ENABLED=0 go build -o "$scratch/compare-collation" .)`
  then `python3 docs/research/platform-native/collation/check.py "$scratch/target/debug/lists-web" "$scratch/compare-collation"`.
- Project reads match the Rust API on a task whose effective due date is
  inherited from its project while its own due date remains unset.
- Today with default due ordering matches Rust on the overdue/current split,
  including the inherited due date and a start-only task. The Go read path
  also implements start and priority ordering, not covered by this fixture.
  Saved manual order is read separately for each Today group; the fixture moves
  a task within the current group in Rust and verifies that Go reads that order.
  Go writes to the manual order are not part of this check. Title ordering
  still returns a deliberate refusal.
- Search (R22) matches the live Rust API on task titles, Unicode notes, blank
  input, exclusion of deleted tasks, and a Cyrillic subtask returned under its
  parent. It uses lowercase substring matching, not the unported title
  collation. The fixture includes Greek final sigma and dotted capital I.
- Tag reads match Rust on an uppercase Cyrillic tag with spaces and leading
  hashes, a dated project task, priority before date, and exclusion of
  completed and deleted tasks.
- Saved-filter reads match Rust on the intersection of overdue, list, tag and
  Unicode text, as well as the next-seven-days window, completed status and
  minimum priority. Missing filters return 404. This does not exercise editing
  saved filters or every combination of criteria.
- The authenticated Go overview matches the full Rust response on a local
  store: lists and their counts, tags, projects, filters, built-in task counts,
  and Today settings. The fixture disables completion retention and sync.
  Go explicitly refuses the overview on a store with configured sync.
- The authenticated task card matches Rust on a task with two subtasks, a local
  PDF, and a note with an emoji, bold text, a link and a table. The Go renderer
  reuses the earlier migration's Goldmark-based layout, emitting the existing
  UTF-16 ranges rather than HTML. Download matches Rust for a local PDF,
  sandboxed range preview, HEAD, and unsatisfiable ranges. Go upload and
  retrieval from sync storage are not ported here.
- The protected Go call endpoint can change a task's title or notes and undo
  those edits within the same session. The fixture checks persisted text using
  the Rust API: it preserves notes' whitespace, keeps the two fields' history
  separate, and refuses a stale undo. Consecutive edits only coalesce if no
  other writer changed the register between them, so a session's undo cannot
  swallow an intervening edit (R131). This is a persistence and conflict
  check, not a differential test of the Rust undo implementation.
- Priority edits persist as stamped integers, map out-of-range input to no
  priority, and are undone one at a time. The Rust API reads the result after
  each change and undo, including the return to the initial unset priority.
- Start, due and reminder edits preserve the submitted floating date or
  minute, including the unpadded fields accepted by Rust. The fixture checks
  a leap date, legacy minute forms, null clearing, undo, and rejection of an
  impossible date, hour 24, and a timezone suffix. This covers persistence,
  not firing reminder notifications. The [HTTP probe](compare-moments.py)
  matched 78 edit/readback pairs (26 values for each of the three operations)
  on the live Go and Rust binaries. Reproduce with
  `CGO_ENABLED=0 go build -o "$scratch/lists-web-go" ./web/src` and
  `python3 docs/research/platform-native/compare-moments.py "$scratch/target/debug/lists-web" "$scratch/lists-web-go" "$scratch/target/debug/examples/lists"`.
- Tag edits and undo update both the stamped boolean and the query index.
  Rust reads back independent Cyrillic and Greek tags, including final sigma;
  the fixture rejects multiword additions and names beyond the register's
  byte limit, and restores an individually removed tag.
- The Go call endpoint saves, clears and undoes recurrence rules. The Rust API
  reads back a monthly rule anchored on the original 31st, an interval raised
  from zero to one, and a weekly rule with weekdays and a remaining count.
  This does not exercise completing or advancing a recurring task in Go.
- Go soft deletion, restoration and undo update inherited visibility in the
  existing SQLite tree. On a Rust-created parent and subtasks, restoring the
  parent reveals an inherited-hidden subtask without restoring a subtask that
  was trashed independently. Permanent purge is not part of this check.
- Go can complete or decline a non-repeating task and its open subtasks in one
  transaction and undo them together. Reopening changes only the selected task.
  `undoClose` reopens the tasks closed together using their completion moment
  and the physical part of the register stamp. A newer completion-state write
  invalidates the entire group undo, and a subtask completed earlier retains
  its original moment.
- Go's recurrence calculation passes calendar cases based on
  `core/src/recur.rs`: missed occurrences, weekday schedules, month-end and
  leap-day clamping, and exhaustion. An HTTP fixture advances a daily task's
  dates and occurrence count, reopens a subtask, and uses session undo to
  restore it. Rust then completes the same date and reuses the record ID
  created by Go. Go reopens that Rust-written record and takes back a skipped
  occurrence via `undoClose` on the original task, without overwriting a due
  date that no longer matches the occurrence's saved next date.
- Go `addSubtask` appends a UUIDv7 child in the parent's list and rejects an
  empty title or a nested subtask. Rust reads the new child after the existing
  sibling, then sees only the existing child after Go's session undo.
- Go `quickAdd` matches the Rust response apart from the new ID in five
  HTTP cases: an explicit list, a named list, an unknown list name in a tag
  view, a project, and a literal subtask. The checks also cover first position
  in a list and session undo to Trash. Separate date vectors cover weekdays,
  relative dates, time-only text and numeric dates.
- Go `createProject` appends a top-level project in the selected list without
  applying the list's default priority or due date. Its HTTP response matches
  Rust apart from the new ID, and session undo puts the project in Trash.
- Go `setProject` turns a top-level task into a project that Rust can add
  full tasks to. The R32 guard refuses to turn it back while it has tasks,
  including trashed children, and applies to session undo as well. Undo
  restores the project mark when the project is empty.
- Go `moveToList` appends a task to the destination list and recomputes the
  effective list of its descendants in the same transaction. Rust reads both
  the moved subtree and the restored subtree after session undo. Undo can
  restore a former project parent but refuses if it is no longer a project,
  to avoid demoting the task to a title-only subtask.
- Go `moveToProject` appends to the project and keeps the task's due date,
  priority and tags, as Rust reads them. An already placed task stays put;
  a subtask, a task with children and a non-project destination are refused.
  Session undo restores the original list and parent.
- Go `moveTodayTasks` saves the order of one manually sorted Today group in
  the shared Inbox register. Rust reads the new order and the restored order
  after session undo. Cross-group destinations, duplicate task IDs and
  moves in date-sorted Today are refused.
- Go saves the Today sort setting for manual, due, start and priority modes;
  Rust reads each of them back. It refuses title sort without changing the
  stored setting until a compatible Unicode comparator is available.
- Go creates and renames lists using the same stamped name and position
  registers as Rust. Rust sees the appended list and the trimmed name;
  a failed position write rolls back both the new list and its registers.
  The Go API also writes list color, completed-task visibility and supported
  sort modes; Rust sees those settings, and an unsupported title sort leaves
  the previous list sort intact.
- Go deletes a list and trashes its task tree atomically without affecting
  other lists. Rust can restore a trashed task, with its children, into Inbox
  after the original list is gone. A failed task write leaves no tombstones.
- Go saves completed-task retention with the existing settings register:
  whole minutes as numbers, other durations as second strings, and `day`
  for end of day. Rust reads back each representation, including the cap
  at one day; invalid inputs leave the setting unchanged.
- Go creates, updates and deletes saved filters with stamped registers and
  transactional projections. Rust reads the generated filter and applies
  its conditions, sees updated name and date window, and no longer sees it
  after deletion. Invalid criteria are refused without changing the filter.
- Go empties Trash and clears Completed with durable purge registers in a
  single transaction. Rust sees both views cleared; a blocked write rolls
  back the entire purge. A Completed cutoff excludes tasks finished on that
  day, and an invalid cutoff never falls back to deleting everything.
- Go removes an attachment via a stamped deletion flag without removing its
  content. Rust refuses the download after deletion and serves the original
  bytes again after Go Undo.
- Go duplicates a task and its visible children and attachment metadata in
  one transaction. The Rust server reads the copy with the same manual
  position and task fields as a Rust-created copy. One Go Undo hides the
  new tree and its copied attachment without changing the original file.

From the repository root, after building the Rust example as above:

```sh
CARGO_TARGET_DIR="$scratch/target" cargo build --locked --manifest-path web/Cargo.toml
LISTS_RUST_READER="$scratch/target/debug/examples/lists" \
  LISTS_RUST_WEB="$scratch/target/debug/lists-web" CGO_ENABLED=0 go test -count=1 ./...
CGO_ENABLED=0 go vet ./...
rustc --edition 2021 --test docs/research/platform-native/check-hlc-rust.rs -o "$scratch/clock-rust"
"$scratch/clock-rust"
swiftc -swift-version 5 -o "$scratch/clock-swift" \
  apple/Shared/LogicalClock.swift docs/research/platform-native/check-hlc-swift.swift
"$scratch/clock-swift" test-fixtures/hlc.txt
swiftc -swift-version 5 -o "$scratch/store-swift" \
  apple/Shared/LogicalClock.swift apple/Shared/NativeStore.swift \
  docs/research/platform-native/check-store-swift.swift
TMPDIR="$scratch" python3 docs/research/platform-native/check-native-rename.py \
  "$scratch/target/debug/examples/lists" "$scratch/store-swift"
```

On Linux, pass `-I docs/research/platform-native/sqlite-module` to the second
`swiftc` command and provide the system SQLite development headers and library.
For Android, use the configured SDK/JDK and run the normal binding preparation
script for the existing app. Pass the Rust CLI as an absolute `LISTS_RUST_READER`
when running `./gradlew :app:testDebugUnitTest --tests '*LogicalClockTest' --tests
'*NativeStoreTest'` from `android/`.

**Status: incomplete.** These are isolated compatibility checks, not a product
cutover. The applications still call Rust. Actual app upgrades, mixed-client
sync, backup and attachment recovery, the rest of the web API and release
artifacts without Rust remain release gates.
