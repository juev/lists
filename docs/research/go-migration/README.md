# cgo-free Go migration experiment

Tracker: [#505](https://github.com/juev/lists/issues/505). This is an experimental branch, not a merge recommendation. The frozen Rust baseline is `02c173cb7172b8305df801be4561aaf04470176b` (0.8.10). Build and compare equivalent functionality before deciding whether to adopt Go.

## Current findings

- **Clock port:** `core/internal/hlc` implements the Rust hybrid logical clock and its canonical string validation. The Go tests cover exact stamps, time moving backward, observing another device, the counter carry, and rejecting noncanonical wire values. The original four Rust clock tests also passed. Nothing calls the Go clock from a shipped client yet.
- **Manual sorting:** `core/internal/ordering` generates the legacy fractional keys. Tests cover known exact keys and 1,000 repeated insertions in each direction. A malformed upper bound is treated as unbounded; this does not change valid keys. The original Rust ordering tests also passed.
- **Register persistence:** `core/internal/registers` shares the wire `Change` type and uses a conditional SQLite UPSERT under the caller's transaction. The `CGO_ENABLED=0` test verifies older and duplicate stamps are ignored, newer remote writes clear the local dirty bit, JSON null survives, and invalid stamps are rejected. `core/internal/store` also renames one task directly via Go SQLite, with no WASM or JS on that path. `TestRenameTaskRoundTripWithRust` verifies rollback after a projection failure and complete Rust task-list readback after commit. Full task materialization and Undo are not ported.
- **SQLite on Linux amd64:** the test with `github.com/ncruces/go-sqlite3 v0.38.2` ran under Go 1.27.0 with `CGO_ENABLED=0`. It opens a disposable copy of the real Rust demo database, checks schema and integrity, writes one probe key, verifies visibility and writer contention across two WAL connections, and reopens the database with the original Rust `lists list`. The task list is unchanged. This proves file-level interoperability for that write, not application-level task mutations, mixed-process locks, attachments or Android/macOS driver support.
- **Android binding:** Go 1.27.0 rejects `GOOS=android GOARCH=arm64 CGO_ENABLED=0 go build -buildmode=c-shared` and rejects a native `android/amd64` executable for lack of external cgo linking. The default `android/arm64` executable probe failed in the linker, while an explicit `-buildmode=pie` produced an AArch64 PIE with `CGO_ENABLED=0` in its build info. A PIE is not a JNI shared library, and device execution/packaging was not tested. The macOS executable cross-links; `-buildmode=c-archive` emitted an archive with a missing `runtime/cgo` diagnostic, not a verified Swift-callable library. Do not infer a working app bridge from any of these linker probes.

## Executed WASM probe

Go 1.27.0 (`CGO_ENABLED=0`, `wasip1/wasm`) in Node.js 26.12.0 on Linux amd64:

| Guest build | Raw bytes | Result on a copy of the Rust fixture |
| --- | ---: | --- |
| SQLite in guest (`-tags direct`) | 15,371,759 | WASI reads the SQLite header, but direct SQLite fails with `SQLITE_IOERR_LOCK` when reading the WAL mode. The host control succeeds. |
| SQLite in host (default) | 2,623,586 | Go/WASM validates a title and issues a stamp with the ported Go clock. Host SQLite updates the task register and projected title in one transaction, retaining WAL. |

The Rust CLI observed exactly one renamed task in each copy; the other task-list rows were unchanged. Both builds reject an empty title. With a trigger that prevents the projection update, the host rolls back the already attempted register update. A committed title has `dirty=1`, a stamp newer than the previous maximum, and passes `PRAGMA integrity_check`.

The direct guest uses the default VFS of `ncruces/go-sqlite3 v0.38.2`; its `vfs/lock_other.go` does not implement locking for `wasip1` under the tested build tags. Do not use `nolock=1` to make this test pass. Node's SQLite is only a test host. One title-only write does not cover Undo, reconciliation, actual sync, concurrent processes, or a shipping ABI. The raw module sizes exclude the host and its SQLite and cannot be compared directly with an APK or DMG. Keep native Go for the web server; test filesystem/SQLite and network operations mediated by each app host before committing to a WASM ABI. [Go's WASI notes](https://go.dev/blog/wasi) also document the lack of a full socket API in WASI Preview 1.

### Folder sync readback

On Linux, two Rust `lists` clients converged on the Rust demo database using a temporary shared folder. The Go/WASM host renamed the existing task in device A offline. Device B's view was still unchanged before syncing. The Rust clients then pushed and pulled exactly one change, and their complete task-list projections matched the expected rename with all other rows unchanged. This is an interoperability check for the Go-produced register, not evidence of a Go sync transport, encryption, or CalDAV.

The independent `core/internal/syncwire` port reads plaintext v1/v2 JSONL and gzip snapshots, and encodes plaintext JSONL. `TestRustFolderWire` uses Go's folder transport to read the actual Rust-generated export, publish a one-change v2 log under a separate device identity, and verify a Rust peer displays only the new title. Tests reject truncated gzip, missing newlines, unmatched counts, bad JSON and unknown versions. The transport confines paths with `os.Root`, writes alongside the target, and publishes immutable logs with a no-replace hard link: exact retries are accepted, different bytes are not. It is only tested on a local filesystem with hard links.

`lists-go folder-init PATH` creates a plaintext v2 vault with the format-3 moved marker for older clients. It refuses any existing `lists/` directory, including incomplete setups. `TestCLIInitializesFolderForRustWithoutReplacingVault` verifies a Rust client joins the new Go storage and reads a Go-created task, and both metadata files stay byte-identical after a second initialization attempt.

`lists-go DATA_DIR folder-exchange PATH` runs one register pass against an existing plaintext v2 vault. It applies Rust's snapshot and peer registers, advances peer cursors with the transaction, then freezes and publishes dirty Go registers. `TestCLIFolderExchangesRegistersWithRustAndRetriesFrozenLog` starts with a fresh Go store, reads a Rust-created task, sends a Go rename to Rust, and forces an outbox delete failure after publication. The retry does not change the file or add another log. The plaintext command refuses an encrypted vault and offline restore refuses a bound store. There is no storage switching or scheduler on this path yet. Use a separate disposable Go data directory, not the same SQLite file being synced by Rust.

`folder-compact PATH` and `webdav-compact URL [USER]` publish and read back the bound Go client's gzip snapshot and marker before removing its covered logs. They require a clean outbox and no dirty registers. The folder and loopback WebDAV tests preserve both original logs when marker publication fails, retry with identical snapshot bytes, and let a fresh Rust client recover the task after the logs are removed. The WebDAV test also covers a server returning success without storing the marker. Automatic thresholds and recovery after a server loses acknowledged data are not covered.

`folder-attachments PATH` is a separate streaming pass against the bound vault. `TestCLIFolderAttachmentsExchangeWithRust` reads Rust attachment metadata before receiving its content, rejects altered bytes without creating the local blob, retries successfully when the correct bytes are available, and verifies that Rust receives the Go attachment metadata and exact bytes. A second content pass on Go does no work. This does not implement the legacy content path, background or on-demand fetch, blob cleanup, encryption, or WebDAV.

`webdav-exchange URL [USER]` runs the same register pass against an existing plaintext v2 WebDAV vault. The Linux test uses the Rust peer and a loopback WebDAV server, checks authentication refusal, reads a Rust snapshot and verifies that Rust reads back the Go edit. The transport stages a log then uses `MOVE` with `Overwrite: F`; a transport test confirms identical retries and refusal to overwrite with different bytes. The password comes from `LISTS_PASSWORD`. Go refuses redirects and requires HTTPS for credentials outside loopback. Buffered WebDAV objects and inflated batches are limited to 64 MiB.

`webdav-attachments URL [USER]` streams content after the register pass, within the configured file limit and a 512 MiB WebDAV ceiling. Downloads are checked by digest before local publication. Uploads are staged and read back for validation before a no-overwrite `MOVE`, which uses an extra download per upload. The Rust/Go fixture passes bytes both ways and tests a missing object, a corrupt download, a remote collision, cleanup and retry. Other WebDAV implementations, large files near the ceiling, encryption, legacy migration and recovery are not covered.

`sealed-folder-exchange PATH` and `sealed-webdav-exchange URL [USER]` run the register pass on an existing format-4 vault. They read the passphrase from `LISTS_SYNC_PASSPHRASE`; the Go store binds sealed and plaintext vaults separately. `TestCLISealedExchangeWithRust` uses the Rust debug CLI to encrypt each disposable vault, tests a wrong passphrase, sends a multi-chunk log Go → Rust, and verifies that a truncated log does not consume the frozen outbox and an exact retry preserves the ciphertext. `TestSealedRegistersAuthenticateChunksAndPath` covers authenticated path and chunk boundaries. This does not convert an existing Go store to encryption.

`sealed-folder-attachments PATH` and `sealed-webdav-attachments URL [USER]` stream authenticated content after the sealed register pass. They use Rust-compatible HMAC names and bind chunks to the logical path, enforce the plaintext file limit (including encryption overhead for the WebDAV wire ceiling), and verify the digest before admitting a local file or publishing the staged remote object. `TestCLISealedAttachmentsWithRust` checks multi-chunk content both ways, a truncated download, the file limit, and a retry that preserves the ciphertext. The WebDAV fixture is loopback, not a hosted server; files near the WebDAV ceiling were not exercised.

`sealed-folder-compact PATH` and `sealed-webdav-compact URL [USER]` use the same clean-outbox gate as plaintext compaction. They read back the authenticated snapshot and the clear, empty marker before removing covered logs. `TestCLISealedCompactionRecoversInFreshRust` blocks the marker and checks that both original logs survive, then retries without rewriting the snapshot and opens the compacted vault with a fresh Rust store.

`sealed-folder-change-passphrase PATH` and `sealed-webdav-change-passphrase URL [USER]` rewrap only the key envelope for a bound format-4 vault. The current phrase comes from `LISTS_SYNC_PASSPHRASE`, and the replacement from `LISTS_SYNC_NEW_PASSPHRASE`. The commands check the old envelope before replacing it and read back the new one. `TestCLISealedPassphraseRotationPreservesCiphertext` covers refusals, hashes every other remote object before and after rotation, and checks a Go write with the new phrase in Rust. Do not run two rotations on the same vault concurrently; the transports do not provide a common atomic compare-and-swap.

Run after building the Rust examples as shown below:

```sh
bash docs/research/go-migration/sync-readback.sh \
    "$CARGO_TARGET_DIR/debug/examples/lists" "$CARGO_TARGET_DIR/debug/examples/demo"
CGO_ENABLED=0 LISTS_RUST_READER="$CARGO_TARGET_DIR/debug/examples/lists" \
  LISTS_RUST_DEMO="$CARGO_TARGET_DIR/debug/examples/demo" \
  go test -count=1 -v ./core/internal/syncwire ./core/internal/store ./core/cmd/lists-go
```

### System WebViews

The branch-only workflow builds `core/cmd/wasm-probe` for `js/wasm` and embeds it in an offline page. The page calls the Go clock and tests a Unicode title, counter carry, invalid input and an empty title. It works in Node as a local control. macOS WKWebView passed in the [first](https://github.com/juev/lists/actions/runs/47814138556) and [second](https://github.com/juev/lists/actions/runs/47814403049) runs. The first Android run failed before checkout because of an invalid action SHA; the second installed the APK but did not launch instrumentation because the shell interpreted a `$` in its class name. A separate APK and macOS window intentionally exercise the runtime only: neither verifies an actual Lists build, native database access, UI actions or the macOS App Group. The raw JS/WASM module measured 2,480,377 bytes on Linux with Go 1.27.0, excluding its loader and OS runtime.

The [third run](https://github.com/juev/lists/actions/runs/47815113896) emitted the Android in-app PASS, but the outer script could not verify the result code because it did not request raw instrumentation output. The [fourth run](https://github.com/juev/lists/actions/runs/47815943544), commit `a570f1006d69fd23d5d9dad4b81d85e35810b67e`, passed on Android API 36 x86_64 and macOS, plus the Linux Go↔Rust check. The Android log contains both `INSTRUMENTATION_RESULT: stream=PASS` and `INSTRUMENTATION_CODE: -1`.

[Platform SQLite run](https://github.com/juev/lists/actions/runs/47826062781) (`6be36aa`) went beyond runtime initialization. The tested hosts used the original Rust demo database, computed the edit and clock stamp in Go/WASM, committed it via the system SQLite library in a WAL database, and passed independent Rust CLI readback. Android ran on API 36 x86_64, and macOS used the GitHub arm64 runner. The checker rejects an unchanged fixture, requires the new synced register and dirty bit, checks the WAL mode and integrity, and compares the complete Rust CLI task-list projection. The probes still run outside the product app processes and do not exercise Android arm64 or the macOS App Group. The Android probe APK was 971,301 bytes on that run (including the compressed offline page and demo fixture). This is not an estimate for the Lists APK.

### Debug application builds

The [Android Lists debug job](https://github.com/juev/lists/actions/runs/47852710754/job/146745345248), commit `9c427a5`, assembled the actual Lists debug APK with a CI-only instrumentation activity and a local Go/WASM page. The emulator was seeded with the closed Rust database before app startup. The probe ran inside the Lists process: OS SQLite wrote the change, the existing Lists `Store` read the new title, and the original Rust CLI observed exactly one changed task after export. The emulator was x86_64. The instrumented debug APK was 30,189,776 bytes; because it retains the Rust core and uses debug packaging, it is not comparable with the baseline release APK. The Android x86_64 and ad-hoc-signed macOS Lists.app debug probes passed together on [`92c7239`](https://github.com/juev/lists/actions/runs/47853096030). The macOS log confirms the in-process `Store` saw the edited title and independent Rust CLI readback saw exactly one change. The signed App Group, helper and share extension are outside that probe's scope.

### Native Go CLI

`CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o "$scratch/lists-go" ./core/cmd/lists-go` builds an independent CLI. `lists-go DATA_DIR list` opens a Rust SQLite database read-only, does not create a missing database, and matches the Rust CLI's TSV order on the demo. `list-json` matches the live Rust `/api/tasks?scope=all` response for all 23 fields and 11 rows with the completed-task window disabled, including non-empty notes, recurrence rules, tags, and subtask and attachment counts. Separate tests cover archived lists, completed tasks with disabled/second/legacy minute settings, and the local end-of-day boundary on a DST transition. Other scopes, project-inherited dates, and the Go HTTP task API are not covered by this result. The earlier read-only Linux amd64 CLI was 8,224,928 bytes stripped, including the cgo-free SQLite driver; that is not a release-size comparison.

`list-json completed` reads the Completed view. `web-parity.py` compares the ordered 23-field rows with the live Rust API after Rust produces an ordinary completion, a declined task, and a completed recurrence whose undo marker is still active. This checks readback of the marker, not execution of undo by Go.

The same live comparison covers `list-json wontdo`, `trash`, `upcoming`, and `project:ID`. It exercises real Rust mutations on a disposable database: declined tasks, title ordering in Trash, dates inherited from a project in Upcoming, and visibility of a completed recurrence in Project with and without the keep-completed window. The oracle and Go CLI both use UTC because completion date values are local civil time. This does not expose these scopes over Go HTTP or move the mutations to Go.

`lists-go DATA_DIR rename ID TITLE` and `note ID TEXT` update the corresponding sync register, task row, tags and effective tree in one transaction. The Rust CLI reads back changes, including multiline notes and clearing notes. Tests verify subtask note rejection, rollback on projection failure, restoration of stale derived rows, and agreement with Rust for cyclic/missing/self parents, deleted lists and inherited deletion. The Go writer rejects unsupported database schema versions. Use the experiment only on disposable data: general editing and undo are not covered.

`lists-go DATA_DIR add LIST_ID TITLE` appends a top-level task to an explicit list, with a UUIDv7 ID, shared fractional order, and the list's default priority and due date. The start preset is applied without exceeding the due date. Tests require Rust readback and no partial row or registers if projection fails.

`quick-add TEXT [LIST_ID]` uses that same transactional creation path for a single line with tags, list name, priority, local civil date and time. The Linux test matches the source Rust parser's stored task fields for Russian text, a numeric date with a two-digit year, a duplicate tag, an unknown list, and extra/malformed date tokens. Rust separately opens the Go store. Fixed-clock tests cover relative dates, the next same weekday, time without a date, year rollover and rejected dates. The CLI appends at the end of a top-level list; native quick-entry UI, alternate placement, settings-driven default list selection and special-case Unicode folding are not verified.

`complete ID` and `wont-do ID` close tasks and their open descendants atomically when no next occurrence exists. The live Rust API reads back both outcomes; already-closed descendants and stamps on repeated ordinary completion stay unchanged. When a recurrence advances, Go updates the active task and writes the occurrence's deterministic UUIDv5 record and undo data in the same transaction. Either Rust or Go (`undo-close ID`) can undo the other implementation's counted daily completion, restoring the due date, remaining count and a previously declined subtask. The Go command also undoes ordinary completion without reopening an independently closed subtask, and does not overwrite a changed due date when asked to undo a stale occurrence. Go calendar tests cover day/week/month/year schedules, completion anchors, count and until limits, leap days, missing fifth weekdays and date overflow. This does not implement the general in-session action history.

`delete ID` and `restore ID` toggle the task's synced deletion mark and rebuild effective visibility without purging data. `start ID DATE`, `due ID DATE`, and `priority ID N` write dates and priority; empty date arguments clear the field. The integration driver reads the changes through Rust, including rejection of invalid calendar values and out-of-range priority without changing the task.

A mixed-client test also creates and annotates a task through Go, uses the original Rust folder transport to deliver it exactly once to a second database, and reads the second Rust device's reply in Go. This proves register and materialization compatibility through Rust sync, not a Go sync engine.

`files-json TASK_ID` reads attachment metadata, including presence and type inference for extensionless files, and `file TASK_ID ATTACHMENT_ID` streams blob bytes from the local data directory. Tests use an original Rust attachment and a Rust-imported extensionless JPEG signature, and reject a mismatched task, invalid digest and symlink outside the blob tree.

`attach TASK_ID PATH` streams the input to a private staging file, checks file and task quotas, records dirty attachment registers, and links content by digest without replacing a blob. Rust reads the resulting name and path. The interop test exercises deduplication, both quotas, a missing task, a title-only subtask, projection rollback and a same-size corrupt blob. Blob publication requires a filesystem with hard links; a failure after the link and before SQLite commit can leave unreferenced content rather than a broken attachment. This does not fetch missing content.

`backup PATH` writes a v1 `.listsbackup` using a SQLite register snapshot (including committed WAL changes) and the locally present content. The archive excludes device metadata and cannot overwrite an existing file. The original Rust restore path reopened an independent Go archive and recovered the same task list and attachment bytes.

`restore-backup PATH` restores a Rust v1 archive into an existing offline v2 store. It takes a safety backup under the destination writer lock, replaces the registers transactionally, rotates the device identity, marks restored registers dirty and verifies the digest of incoming blobs. The test compares five derived tables before Rust opens the restored database, then independently reads tasks with Rust and restores the safety archive. Malformed ZIP and configured sync are refused. Automatic scheduling, retention, storage backups and synced restore still need porting.

`export-json [LIST_ID]` and `export-markdown [LIST_ID]` emit the Lists v1 JSON interchange and human-readable Markdown formats. The Rust oracle compares all values, JSON types and array order (full store and Inbox) and Markdown body bytes (full store, Inbox and an absent list). Only the generation minute/date is normalized. This does not render/edit Markdown notes.

`import-json PATH` reads Lists v1 exports and Trello board JSON. For Lists v1, the tests compare the complete exported projections, including deterministic UUIDs, parent and list mappings, repeats and filters; re-import does not duplicate records, and a forced projection failure rolls back the preceding list writes. JSON carries no attachment bytes and the CLI reports the omission.

The Trello test compares independently imported stores with the same `TZ=UTC`: deterministic IDs, open list and card, description, timestamp offsets, label normalization, closed-card reporting, and ordered checklist subtasks with completion state. Re-import preserves the task IDs and does not add duplicate task rows. An active card without an ID is rejected before any writes. As in Rust, comments, members, attachment content and custom fields are not imported.

`import-json PATH` also reads Microsoft To Do lists as a Graph array or a `value` envelope. The Rust comparison checks Inbox mapping, dates, completion, labels, priority, checklist items and recurrence; re-import through the other envelope preserves the rows. Relative recurrences produce a warning, and attached or linked resources are not imported.

`import-csv PATH` reads Todoist, OmniFocus and TickTick exports. The Todoist Rust oracle checks deterministic IDs with blank rows, parent and list mapping, priority, labels, quoted fields and CRLF inside a note. An unrecognized date phrase remains in the notes. A malformed quoted field is rejected before any writes. The OmniFocus Rust oracle compares the 64 imported tasks in the repository fixture and a synthetic export with newer columns: projects and nested actions, order, notes, timestamps, Inbox, dropped status, flags and tags. The TickTick Rust oracle compares 7 lists and 22 tasks from the repository backup, plus an older-style fixture, covering all-day and timed reminders, checklists, explicit parents, order, and recurrence. Unsupported repeat text stays in the notes. Re-import preserves the task projections.

Import and offline restore normalize legacy subtasks with stamped writes (R112): nested lines move after their former parent, then title-only subtasks lose extras without changing full project tasks. The import fixture agrees with Rust on the ordering of a three-deep chain; a separate restore fixture confirms removal of a legacy note and a live attachment via dirty registers. Import leaves a sync-held tree alone. Online sync normalization remains to be wired.

`import-things PATH` reads a Things 3 SQLite file or a directory containing `main.sqlite`. The importer opens a private database/WAL copy, refuses detectable source changes during the copy and checks SQLite integrity before writing to Lists. The Rust oracle matches 27 tasks across 3 lists from the repository fixture with a task committed only in WAL and a trashed project; re-import preserves the projection and neither importer changes the original database or WAL bytes. A non-Things SQLite source is rejected. This fixture does not exercise a writer changing the source during the copy; use a backup if the live copy does not stabilize.

`import-2do PATH` reads a `.2dodb` ZIP's SQLite database and referenced attachments without extracting archive paths. It caps each database or attachment entry at 512 MiB. The Rust oracle compares the report, task projections, recurrence, attachment ID, name, MIME and bytes on a synthetic backup; re-import does not duplicate the attachment. An existing blob with the wrong bytes is rejected without changing task or attachment registers or leaving a partial file. A real 2Do archive has not been tested with Go.

`lists-go DATA_DIR migrate` upgrades an existing older Lists store. It takes the SQLite writer lock, publishes an ordinary register-based backup before editing the database, and rebuilds legacy projections and adds missing CalDAV columns in one transaction. The Linux fixture removes the old projections, blocks the backup once, verifies no schema change, then retries, checks unchanged task registers and device ID, and restores the safety archive with Rust. A second run creates no new backup. Separate tests cover backup rotation, a missing version marker, an empty legacy store and a later schema. App startup does not yet invoke this migration.

`list-add NAME`, `list-set ID FIELD VALUE`, `list-move ID [AFTER_ID]` and `list-delete ID` exercise list writes through the shared Go register writer. Editable fields are `name`, `color`, `icon`, `sort` (`manual`, `due`, `priority`, `title`, `start`), `archived`, `show_done`, `default_due` (booleans), and `default_priority` (0–3). Go and Rust exports agree on list creation, metadata, order and removal. Deletion tombstones the list and its top-level tasks in the same transaction; descendants inherit trash state. The test injects a failed list tombstone and checks that no task tombstone survives the rollback. These commands are not wired into the apps.

`move-task ID list:ID|parent:ID [AFTER_ID]` reorders tasks and moves them between lists and projects. `list:` uses the current effective list. The Go and Rust exports agree for project entry, reordering, and exit; the fixture also rejects subtask detachment, nesting a task with children, and invalid destinations without changing the tree. A separate test checks that a local move does not reactivate a stored parent edge previously suppressed to break a cycle. The application call sites are still Rust-only.

`repeat ID JSON`, `remind ID DATE`, `tag-add ID TAG` and `tag-remove ID TAG` edit task fields. An empty repeat or reminder argument clears the register. Fixtures confirm monthly day anchoring and a minimum interval of one, valid local reminder dates, Unicode tag casing shared with saved filters, and the 196-byte name limit. Go and Rust read back the same task fields. Reminder delivery and action-history undo are not exercised by these commands.

`add-project LIST_ID TITLE`, `add-child PARENT_ID TITLE` and `project ID true|false` create and convert projects and add children. Rust readback confirms list and parent inheritance, literal subtask titles, and project creation without task presets. Converting a project with children, including children in Trash, is rejected without stripping child fields. Quick Add under a project is not exercised.

A Go store can opt into in-memory action history by applying `History.ForActor` to a write context. Task mutations and attachment additions record old values and their new stamps only after a successful transaction. `Undo` restores eligible steps as new writes, skipping steps overwritten since recording; it does not delete attachment bytes or undo cycle repairs. Fixtures cover actor isolation, move and date readback by Rust, coalesced title edits, grouped stale writes and rollback, repeat occurrence identity, and attachment bytes. The native and web clients do not yet use this Go history; the fixture does not run an undo across synced devices.

`list-json filter:ID` reads the saved specification and matches the Rust HTTP task projection for open and completed results, tag and list constraints, priority and Cyrillic terms split between title and notes. `filter-add`, `filter-edit` and `filter-delete` write the matching registers and projection. The live oracle reads Go-created and Go-deleted filters through Rust and checks that a no-op edit leaves the stamp unchanged. Unicode special-case folding beyond the fixture has not been compared.

`init` creates an empty private store, Inbox and device identity with WAL enabled, without a Rust helper or overwriting an existing database. Both implementations use the shared SQL definitions. The initializer's Linux test compares 84 SQLite column/index declarations before Rust opens the database and verifies that Rust can read the Go-created task and keeps the device ID. This is fresh-store initialization, not a schema migration for older databases.

### Markdown editing ranges

Go's `core.MarkdownNewline` returns a replacement range and caret position in UTF-16. It continues lists, checkboxes and quotes; removes the marker from an empty item; and leaves ordinary text, code and thematic breaks to the editor. A Rust example feeds the same notes and offsets to `markdown_newline`; the Go test checks the full edit, including surrogate-pair rejection, Cyrillic, emoji and the single-dash Setext exception.

`core.MarkdownTables` returns browser-compatible UTF-16 bounds, alignment and cell ranges, without emitting HTML. The same Rust oracle verifies six tables across five notes, including nested lists and quotes, escaped pipes, CRLF, emoji, padded and truncated rows, and non-tables in a fenced code block. `core.LayoutMarkdown` adds styling spans, editing blocks and the table-to-block mapping. The Rust oracle compares all these ranges on fixtures for inline styles, links, block styles and escapes. A Go fuzz test checks character boundaries and block ownership without claiming exact parity on arbitrary input. The native and web editors are not wired to this API.

This checkpoint builds the root Go module with Go 1.27.4. `govulncheck -test ./...` reported standard-library advisories on Go 1.27.0 and no vulnerabilities on Go 1.27.4. Earlier measurements retain their original toolchains.

```sh
cargo build --locked --manifest-path core/Cargo.toml --example markdown_newline
CGO_ENABLED=0 LISTS_RUST_MARKDOWN="$PWD/core/target/debug/examples/markdown_newline" \
  go test -count=1 -run '^TestMarkdown' -v ./core
```

## Rust CalDAV oracle

Run the existing ignored integration tests on disposable Radicale collections (tested with Radicale 3.9.3 and Rust 1.100.0):

```sh
scratch=$(mktemp -d "${TMPDIR:-/tmp}/lists-caldav-tools.XXXXXXXX")
uv venv "$scratch/venv"
uv pip install --python "$scratch/venv/bin/python" 'radicale==3.9.3'
python3 docs/research/go-migration/caldav-oracle.py "$scratch/venv/bin/radicale"
```

Both Rust checks passed against the authenticated loopback server: a 26-task round trip with rename, deletion and idle convergence; and preservation of a deleted list's calendar while another client's event remains, then deletion after the event is removed. The latter test initially sent the event to `/<list-id>/meeting.ics` and got HTTP 403. It now uses the server-discovered calendar href instead of assuming calendars live at the root. Neither check exercises a Go CalDAV client or a hosted service.

## Go CalDAV discovery

With the same Radicale virtual environment, run:

```sh
CGO_ENABLED=0 go test -count=1 -v ./core/internal/caldav
python3 docs/research/go-migration/caldav-oracle.py "$scratch/venv/bin/radicale" --go-discovery
```

The read-only discovery code accepts an empty home, then finds the VTODO calendar but not the VEVENT-only calendar on a disposable authenticated Radicale 3.9.3 instance. A wrong password is reported as HTTP 401 without the credential. The normal Go test suite also covers principal indirection, successful versus forbidden property sets, a Unicode display name and calendar colour, and refusal to follow cross-origin links or redirects. This is the discovery part of C1/C26, not an implementation of task exchange, cached C18 discovery or a web settings route.

The same Radicale fixture also checks the object read path. A depth-one `PROPFIND` lists object paths with ETags; `GET` returns the corresponding ETag and UTF-8 iCalendar body. The fixture reads and parses both VTODO and VEVENT, preserves an escaped object name and distinguishes HTTP 404 from an empty body. The unit suite rejects an incomplete listing instead of silently treating a refused entry as deleted, and checks the 32 MiB object limit and invalid UTF-8. Parsing retains unknown properties, raw parameter values and nested components, and rejects mismatched ends, over 32 nested components, or over 65,536 lines plus parameters.

Go and Rust also assert the same [`standard.json`](../../../core/internal/caldav/testdata/standard.json) VTODO projections. The fixture covers floating and TZID wall clocks, UTC conversion across Berlin's DST boundary, date-only and invalid dates, completion, cancellation, priority, escaped notes, normalized Unicode categories and parent relations. The [`recurrence.json`](../../../core/internal/caldav/testdata/recurrence.json) fixture checks canonical weekly and monthly rules and distinguishes absent rules from unrepresentable ones, which must not replace local recurrence. The Go reader shares the parser used by TickTick import. Run `go test ./core/internal/caldav -run '^TestReadTask'` and `cargo test --locked --manifest-path core/Cargo.toml --lib caldav::map::tests::go_`. The [`state.json`](../../../core/internal/caldav/testdata/state.json) fixture checks nine `X-LISTS-STATE` payloads in both languages, including null register values, invalid keys or stamps, malformed tuples and duplicate envelope fields. Decoding does not write registers or download attachment bytes.

For the store and conditional-write check, run `python3 docs/research/go-migration/caldav-oracle.py "$scratch/venv/bin/radicale" --go-pull`. Rust publishes two VTODOs to that disposable server. Go checks their ETags, materializes the UID, title, due time and private reminder in a fresh SQLite database, and reads the other task's attachment metadata and bytes. Go then renames the first task locally while a peer adds a note on the server. Radicale rejects the stale `If-Match` with HTTP 412; Go reads and merges the peer's revision, then retries once and stores the successful response ETag with the sent body. An idle pass an hour later does not change the ETag. Go also creates a VTODO with an attachment using `If-None-Match: *`. A fresh Rust device reads both edits, the unchanged due time and reminder, and the new Go attachment bytes. The serializer separately round-trips raw third-party properties and nested alarms and folds UTF-8 at 75 octets without splitting code points. `PutObject` refuses a weak or wildcard ETag for replacement.

Store tests also exercise newer local stamps, idempotent private-register replay, edits relative to the embedded state, and rollback when materialization fails. The foreign-edit cases cover a canonically equivalent or unsupported RRULE leaving the repeat alone, a changed rule retaining `from_done`, cancellation advancing a recurring task, and a change of outcome or reopening without confusing legacy `COMPLETED` with a real edit. The object body and response ETag are recorded in the same transaction as incoming task edits; a cache write failure rolls back the edits, and revalidating the same content does not complete another occurrence, even when ordering, write timestamps or ETags change. Go checks the decoded SHA-256 before publishing an inline blob. A rewrite can reuse verified server bytes when the local copy is missing; an attachment tombstone removes its inline data without dropping unrelated URI attachments. C5 limits on newly inlined bytes are 5 MiB per file and 20 MiB per task in digest order. This exercises object exchange explicitly, not collection reconciliation or a sync worker.

Go also imports collection settings during `--go-pull`: it keeps the Rust list ID, standard colour and private due-date ordering from the collection's state property. A store test checks that a foreign calendar gets the UUID v5 of its href, that replay keeps one list, and that a failed cache write leaves no list registers. In the other direction, Go creates a VTODO calendar using its local list ID, with an XML-escaped display name, colour and private priority ordering. Go edits the name and colour, then skips an unchanged update; a fresh Rust client reads the new properties and the unchanged ordering. The loopback HTTP tests distinguish rejection of optional state from a rejected standard property inside a `207 Multi-Status` response. Moving and deleting existing collections are not covered by these checks.

The Go fixture pulls the complete Inbox listing twice: the first pass applies both Rust tasks; the second applies neither. `TestCalDAVPullCachesAndRecoversUnreadableObjects` separately counts GETs across three passes: a valid task, foreign event and malformed object are fetched once, unchanged ETags suppress the second fetch, and repairing the malformed object with a new ETag imports it and clears its recorded error. The fixture also checks that Radicale refuses a stale `DELETE`, that the listed ETag permits removal, and that reconciliation places the missing task in the local Trash without losing a local rename. The store regression checks rollback on cache failure, a task still present at another href, and no action on unchecked collections.

`TestExchangeCalDAVFromRadicale` exercises the assembled Go pass, not just individual object operations. A fresh Go store reads Rust tasks and attachment bytes, publishes a Go list and a task with its attachment, runs an idle pass with no remote writes, and rejects a different stored transport binding. The fresh Rust reader verifies the task in the new list and its attachment bytes. The pass binds a fresh sync state to its CalDAV endpoint and shares the binding slot used by the existing Go transports to avoid silently switching stores. Task moves between calendars and configuration switching are not covered by this check.

The same exchange test deletes a list with both a task and a foreign event. Only the task is removed initially; after the peer removes the event, Go deletes the empty calendar with `If-Match` using the version from the empty listing. The loopback transport test checks that a `412` leaves the calendar alone. A previously known calendar's absence is acted on only after a separate `404` probe; the store test verifies that a new address with the same list ID keeps the list and its settings while a confirmed removal hides the list locally. Servers that do not return a strong collection ETag keep empty deleted-list calendars rather than getting an unguarded `DELETE`.

Set `LISTS_SYNC=caldav`, `LISTS_SYNC_URL`, `LISTS_SYNC_USER` and `LISTS_SYNC_PASSWORD` in the authenticated writable loopback Go preview. CalDAV does not use the folder/WebDAV vault passphrase. The worker runs on startup and every minute after a pass; the authenticated HTTP `sync` action uses the same serialized pass. `python3 docs/research/go-migration/caldav-oracle.py "$scratch/venv/bin/radicale" --go-web` verifies a redacted failure with wrong remote credentials, recovery on restart with valid credentials, a Rust task visible after the automatic pass, and a Go task and attachment read by fresh Rust after a manual pass. A second manual call makes no changes on the server. The Go worker still requires a fresh sync state or its own existing binding; it is not a way to switch a configured Rust store in place.

## Rust artifact baseline

APK and DMG are the actual files downloaded from the [non-publishing release rehearsal](https://github.com/juev/lists/actions/runs/47796655512) on the frozen SHA, not the sizes of GitHub's artifact ZIPs.

| Artifact | Bytes |
| --- | ---: |
| Android arm64 release APK | 9,380,674 |
| Android arm64 `liblists_core.so` inside APK (stored) | 6,966,824 |
| macOS arm64 DMG | 13,872,732 |
| Linux amd64 `lists-web`, local glibc release build (not Docker) | 7,685,736 |

No equivalent Go artifacts yet. Measure the native binary members separately from compressed packages. For Linux compare matching architecture, release/strip flags and runtime packaging; do not compare a host-glibc build with an image's static musl binary as if they were the same baseline. Capture build timings with matched runners and cold/warm caches; the existing GitHub CI timings describe historical runs, not a controlled comparison.

### Go web precursor (not feature-equivalent)

`web/src` serves the embedded browser assets and `/healthz`, with a standalone `healthcheck` command. On Linux amd64, `web-parity.py` compared the live Rust and Go binaries: all 11 public routes matched status, selected caching/security/content headers, and body bytes, except for the expected HTML version string. The health command succeeded only while the server answered.

With `LISTS_GO_PREVIEW_DATA` set to a disposable store, the server also exposes read-only `GET /api/tasks` on loopback. The same script compares the status, selected headers and ordered 23-field JSON rows from both live HTTP servers and the Go CLI across `all`, `completed`, `wontdo`, `trash`, `upcoming`, `project:<id>` and `filter:<id>`. `GET` and `HEAD /api/file` stream local attachment bytes from the store, with matching status, headers and content on the tested Rust range, download and preview cases. Inline previews require a supported MIME and keep the sandbox policy; HTML is a download. The endpoints reject non-loopback Host headers, do not accept writes, and are off by default. This is a local preview, not a complete API: do not expose it through a reverse proxy or point it at production data. `GET /api/task` reads a consistent database snapshot for the task, its ordered children and attachment metadata; it returns Markdown spans and tables in UTF-16. The live Rust comparison covers a populated card, completed and open children, a trashed task and a missing ID. `GET /api/overview` is also available in the preview. The live offline Rust fixture compares lists, tags, projects, saved filters, sidebar counts and sort/retention settings, and checks the countdown of a retained completion. The same fixture restarts Rust with an isolated sync folder and checks that Go reports the worker's pending changes, waiting attachments and error on an unsupported vault, then successful recovery after it is repaired. This reads Rust status from the shared store; Go does not run a worker in this preview. The preview remains loopback-only. With `LISTS_WEB_PASSWORD`, the live comparison covers browser login, cookie flags, logout, the body cap and throttling. On-demand remote attachment fetching, background services and the container are not verified.

The HTTP differential also covers Inbox, list and tag scopes, search with matching children, and Today sections with a saved manual order. Go uses the existing `x/text` root collation for case-insensitive titles; the multilingual fixture passes, but that does not establish identical Unicode weights across all inputs and the Rust ICU4X data.

On a disposable store only, `LISTS_GO_PREVIEW_WRITE=1` enables selected `POST /api/call` mutations: title, notes, dates, priority, tags, repeat rules, completion, decline, undo, undo-close, soft delete/restore, `addSubtask` and `quickAdd`. It requires `LISTS_WEB_PASSWORD`, a valid session and the `X-Lists` header. Rust reads back edits, ordinary and recurring completion, undo and trash transitions; Go also restores an occurrence closed by Rust. The creation fixtures verify sibling order, task fields and undo, and compare list and project quick-entry replies with Rust. Session undo cannot undo another session's edits. Default read-only mode, unauthenticated calls, missing headers and the tested invalid inputs leave the data unchanged. Other mutations are not enabled.

`moveToList` and `moveToProject` append to the destination. The HTTP fixture checks both positions, rejection of a non-project destination and Rust readback after undo. Moving a task to its existing project does not create an undo entry. The same fixture verifies `createList`, `renameList`, `setListColor` and `setListSort` against the Rust overview, including default fields and append order. As in Rust, these list mutations are not part of session undo.

The `reopen` fixture checks that reopening an ordinary parent leaves its children closed, while reopening a completed recurrence record restores the source task. This is distinct from `undoClose` and session `undo`. `deleteList` refuses Inbox; in matching disposable lists both servers trash the root task and preserve its child data without purging either task.

On the disposable fixture, `emptyTrash` purges exactly the entries in the Rust trash view. `clearCompleted` shares the Completed query's selection, purges rather than moving to trash, and leaves completions on the cutoff day intact. Go rejects malformed cutoffs, including non-string JSON values, rather than widening the purge. Neither purge is a session-undo action.

`createFilter`, `updateFilter` and `deleteFilter` use the Go saved-filter writer. Rust verifies the matching task set, an empty result after a valid edit, unchanged results after a refused edit, and a 404 after deletion. `setTodaySort` and `setKeepDone` write the same registers Rust reads; both overviews report the same values after seconds, minutes, the one-day cap and end-of-day retention, and refused inputs leave valid values in place.

`POST /api/upload` is enabled only in the password-protected write preview and requires `X-Lists`. It streams straight to the same private blob staging path as the CLI. The fixture verifies Rust metadata and byte readback, filename separator replacement, session undo, and rejection of over-limit fixed-length and chunked bodies without leaving staging files. `removeAttachment` writes only the deletion register; both servers refuse the download while the blob remains intact. Session undo restores the metadata and serves the original bytes through both servers.

`POST /api/import` uses the same protected write preview. It caps the request at 64 MiB, dispatches by content to the existing JSON, CSV, Things and 2Do importers, and keeps uploaded filenames out of filesystem paths. The live comparison checks the Trello report and Rust readback, no duplicate tasks on retry, CSV naming, Things SQLite import and temporary-file cleanup, and denial for read-only, unauthenticated, invalid or oversized requests. Imports do not join session undo. Successful 2Do attachments are covered by the CLI interop test; the HTTP comparison exercises ZIP rejection and cleanup, not successful 2Do upload.

`GET /api/export` is also available without write opt-in. The live comparison checks full and Inbox-only JSON values (apart from the generation minute), Markdown bytes, download names and cache headers. It verifies authentication and the existing missing-list distinction: JSON returns 404, Markdown returns an export with no lists.

In the password-protected write preview, browser sessions can create, list and revoke API tokens. The one-time secret is not kept: the owner-only `api-tokens.json` uses the Rust format (including creation and last-use minutes). The live test verifies restart, Rust reading the file and authenticating the same token, read/write scopes, separate undo, denial on browser-only routes, immediate revocation and both rate limits. Use one server at a time for a given token file: its in-memory state is not coordinated between processes.

OIDC uses the existing `LISTS_OIDC_*` and `LISTS_WEB_URL` environment variables. The Go preview verifies the ID token signature with provider keys, issuer, audience, expiry and nonce. Email allowlist entries require an explicit verified claim; subject IDs match exactly. The authorization code uses PKCE and the callback also requires the initiating browser's short-lived state cookie. The loopback fixture serves discovery, token exchange and real RSA signing keys; it checks sign-in, replay denial and refusal of bad signatures/claims or a callback from another browser. No hosted identity provider or real browser was tested.

The authenticated write preview can manage Web Push subscriptions and send an on-demand test notification. Rust and Go read the same `web-push.json` and VAPID key across restarts; the live comparison checks validation, unsubscribing and retention of settings when an endpoint changes. A local HTTPS receiver independently decrypts the test payload, verifies the VAPID signature and returns 410 to check durable removal. Runtime delivery refuses redirects and local/private addresses; the receiver test injects its own HTTPS client only after checking that the normal client refuses that listener.

The writable Go server checks for due notifications every 30 seconds. The Rust `due-notifications` example and Go return the same ordered window, including explicit reminder precedence, timed and all-day due dates, duplicate leads, archive exclusion, summary count, and the exact start/end boundaries. A separate fixture drives the Go worker at fixed instants after Berlin's clock change: it uses the current IANA offset instead of the saved summer offset, sends the task at its due minute once, and does not send a task already due before the first tick. Delivery to a real browser push service remains unverified.

Before listening, the authenticated writable preview initializes an empty private data directory or runs the same migration as `lists-go migrate` on an existing database. The live fixture starts on an empty volume, checks WAL and Inbox with Rust, and upgrades a legacy fixture with missing projections. When backing up the old schema is blocked, startup fails before serving and leaves the old schema intact. A repeated startup creates no new backup, and Rust reads the same task projection from the migrated database and the restored archive. The read-only preview does not initialize or migrate.

Set `LISTS_SYNC=folder` and `LISTS_SYNC_PATH` to an existing vault to enable a background register and attachment pass in the authenticated writable preview. The test uses separate databases for a live Rust peer and Go: edits reach both peers, Rust downloads the Go blob, and vault metadata corruption and repair update the Go overview without republishing logs. The authenticated `sync` call runs the same pass serially with the worker, returns Rust-shaped counts (zero when off), and reports a failure without leaking the local vault path. The preview scans every two seconds, refuses externally configured local sync state, and does not select/create a vault, switch vaults or compact automatically.

The same worker can use an existing WebDAV vault with `LISTS_SYNC=webdav`, `LISTS_SYNC_URL`, `LISTS_SYNC_USER` and `LISTS_SYNC_PASSWORD`. It starts a pass at startup and waits one minute between background passes. Basic credentials require HTTPS except on loopback, and the WebDAV transport does not follow redirects. `TestWebDAVSync` starts the actual Go HTTP entry point and an authenticated loopback WebDAV server: the worker pulls a Rust task and attachment bytes, manual sync reports a redacted failure when the remote returns 401, and a retry after access returns publishes the Go rename and attachment that Rust reads.

With `LISTS_SYNC_PASSPHRASE` set, both transports use the format-4 implementation rather than falling back to plaintext. The sealed test cases seed each vault in Rust, exercise startup pull, interrupted manual sync and retry, and verify Rust readback of the edit and attachment bytes plus the `LSE1` framing of published logs. These checks use local folder and loopback WebDAV; they do not exercise a hosted WebDAV service or background passphrase rotation.

The sizes below are for the **earlier asset-only build**, without SQLite or the task route. The arm64 target was cross-built, not run. These are not a Rust/Go comparison.

| Go Linux target | Raw preview binary bytes |
| --- | ---: |
| amd64 | 6,529,184 |
| arm64 | 6,095,008 |

```sh
scratch=$(mktemp -d "${TMPDIR:-/tmp}/lists-web.XXXXXXXX")
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags='-s -w' -o "$scratch/lists-web-preview" ./web/src
LISTS_WEB_LISTEN=127.0.0.1:8080 "$scratch/lists-web-preview"
# In another shell:
LISTS_WEB_LISTEN=127.0.0.1:8080 "$scratch/lists-web-preview" healthcheck
# With the frozen Rust release binary and demo fixture:
CGO_ENABLED=0 go build -o "$scratch/lists-go" ./core/cmd/lists-go
python3 docs/research/go-migration/web-parity.py /path/to/rust/lists-web "$scratch/lists-web-preview" /path/to/demo-data "$scratch/lists-go"
```

To build and smoke-test the Linux Go artifact without publishing it, run `bash docs/research/go-migration/check-go-image.sh "$scratch/lists-web-preview"` on a Docker host of the matching architecture. It starts a nonroot scratch image with a read-only root, creates a fresh volume, uploads an attachment after password login, and checks the task and bytes after replacing the container with a new one on the same volume. It uses Docker's init and host networking with the existing loopback listener; this is not a replacement for the Rust Compose deployment, and the root `Dockerfile` remains unchanged. The migration workflow runs this check without a registry push.

The [Linux CI smoke at `1e12a38`](https://github.com/juev/lists/actions/runs/48072672946/job/147499372224) passed with `linux/amd64`, UID/GID `10001:10001`, and reported `17,580,712` bytes from `docker image inspect .Size`. This is neither a compressed registry transfer size nor a comparison with a feature-equivalent Rust image.

Chromium controlled the Go preview at `7040fe5` with `/sw.js`. To repeat the browser check, initialize a disposable store with `lists-go init`, add a task named `Browser cache sentinel` with `lists-go quick-add`, and start the read-only Go preview on loopback with `LISTS_GO_PREVIEW_DATA` pointing to that store. In a fresh browser context, wait for `navigator.serviceWorker.controller` and fetch `/api/tasks?scope=inbox`: the response must contain the task. Check that Cache Storage contains the shell, manifest and icons, but no API URLs. Switch the browser network to Offline and reload normally: the Lists page and manifest must still load, while `fetch('/api/tasks?scope=inbox')` rejects and the task does not appear. This verifies shell caching, not installation on a device, offline task editing, or delivery by a real push service.

## Reproduce the first checkpoint

From the experiment checkout while it still has the Rust baseline files, with Go 1.27.0 and the pinned Rust toolchain available:

```sh
set -eu
scratch=$(mktemp -d "${TMPDIR:-/tmp}/lists-go.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
mkdir "$scratch/data"
export CARGO_TARGET_DIR="$scratch/target"
cargo build --locked --manifest-path core/Cargo.toml --examples
"$CARGO_TARGET_DIR/debug/examples/demo" "$scratch/data"
CGO_ENABLED=0 go test -count=1 ./...
CGO_ENABLED=0 LISTS_RUST_FIXTURE="$scratch/data/lists.sqlite" \
  LISTS_RUST_READER="$CARGO_TARGET_DIR/debug/examples/lists" \
  go -C docs/research/go-migration/sqlite test -count=1 -v ./...
```

Execute both reactor variants with Node 26.12.0. `host.mjs` modifies the given database, so pass only the fresh copies made below:

```sh
for mode in direct bridge; do
    tags=''
    if [ "$mode" = direct ]; then tags=direct; fi
    mkdir "$scratch/$mode"
    cp "$scratch/data/lists.sqlite" "$scratch/$mode/"
    CGO_ENABLED=0 GOOS=wasip1 GOARCH=wasm go -C docs/research/go-migration/sqlite build \
        -tags "$tags" -trimpath -ldflags='-s -w' -buildmode=c-shared \
        -o "$scratch/$mode.wasm" ./wasm
    node docs/research/go-migration/sqlite/wasm/host.mjs "$scratch/$mode.wasm" "$scratch/$mode" "$mode"
    wc -c "$scratch/$mode.wasm"
    "$CARGO_TARGET_DIR/debug/examples/lists" "$scratch/$mode" list | grep -F 'Квартальный отчёт — WASM'
done
```

Linker probes (Go 1.27.0; `cmd/buildid` is a toolchain fixture, not the Lists binary):

```sh
CGO_ENABLED=0 GOOS=android GOARCH=amd64 go build -o "$scratch/android-x86_64" cmd/buildid
CGO_ENABLED=0 GOOS=android GOARCH=arm64 go build -buildmode=exe -o "$scratch/android-default" cmd/buildid
CGO_ENABLED=0 GOOS=android GOARCH=arm64 go build -buildmode=c-shared -o "$scratch/android.so" cmd/buildid
CGO_ENABLED=0 GOOS=android GOARCH=arm64 go build -buildmode=pie -o "$scratch/android-pie" cmd/buildid
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -buildmode=c-archive -o "$scratch/macos.a" cmd/buildid
CGO_ENABLED=0 GOOS=wasip1 GOARCH=wasm go build -buildmode=c-shared -o "$scratch/probe.wasm" cmd/buildid
```

Run the linker commands independently: the first three intentionally fail. Go's source includes an [Android amd64 regression](https://go.dev/src/cmd/go/testdata/script/test_android_issue62123.txt?m=text) for the cgo-disabled linking diagnostic.

To download and measure the same APK and DMG, with `gh` and Python 3:

```sh
gh run download 47796655512 -R juev/lists -n asset-macos -n asset-android -D "$scratch/baseline"
python3 - "$scratch/baseline" <<'PY'
from pathlib import Path
from sys import argv
from zipfile import ZipFile

for artifact in sorted(Path(argv[1]).glob('*/*')):
    if artifact.suffix not in {'.apk', '.dmg'}:
        continue
    print(artifact.name, artifact.stat().st_size)
    if artifact.suffix == '.apk':
        with ZipFile(artifact) as apk:
            core = apk.getinfo('lib/arm64-v8a/liblists_core.so')
            print(core.filename, core.file_size, core.compress_size)
PY
```

## Migration map

| Existing contract | Current Go evidence | Remaining acceptance |
| --- | --- | --- |
| SQLite schema, WAL, app-group access, backup before migration (`core/src/db.rs`, `docs/architecture.md`) | Shared fresh schema, Linux WAL and lock checks, explicit CLI legacy-schema migration with pre-migration backup and rotation, interoperable offline ZIP backup/restore | Run migration when native apps open; concurrent Rust/Go processes, signed App Group and synced restore |
| Field clocks and conflict merge (`docs/specs/sync.md`) | Clock, stamp validation, transactional last-writer-wins UPSERT, fractional keys and a mixed Rust/Go register pass | Broader mixed-client fixtures for concurrent edits, tombstones, and recovery |
| Tasks, filters, quick entry, subtasks, repeat/DST, Markdown, attachments, imports and exports (`docs/specs/product.md`, `docs/specs/import.md`) | Task and list mutations, Quick Add parser, saved filters, close/recurrence undo and in-memory history in Go, local attachments, fixture coverage of all eight CLI import formats, Lists JSON and Markdown export, UTF-16 Return and styling/layout fixtures | Remaining mutations, native quick entry and application integration, including action history |
| Directory/WebDAV, encryption, compaction, CalDAV (`docs/specs/sync.md`, `docs/specs/caldav.md`) | Plaintext vault setup, plaintext and format-4 register and attachment exchange and explicit compaction with Rust over folder and WebDAV; workers and manual HTTP sync; two-way CalDAV task and attachment exchange through Radicale | Vault switching, on-demand and legacy blobs, automatic compaction, vault conversion, CalDAV moves and broader mixed-client recovery |
| Native apps and self-hosted web (`apple/`, `android/`, `web/`, `docs/api.md`) | In-process debug app WAL edit with Rust-backed readback; live Go/Rust HTTP comparison, local OIDC and push fixtures, authenticated Go store startup and a Linux/amd64 OCI smoke | Remove Rust from both apps; verify real Android arm64, signed Apple sharing, live browser push and PWA, and a production-equivalent container |

The debug app probes still retain Rust. Do not sacrifice an ABI, native app behaviour, or support for existing data to obtain a candidate that looks smaller.
