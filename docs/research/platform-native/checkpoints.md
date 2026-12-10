# Migration checkpoints

The issue [#508](https://github.com/juev/lists/issues/508) owns acceptance; this
ledger records evidence, not completion of the issue. The replacement remains
in [draft #509](https://github.com/juev/lists/pull/509). Neither the shipping
builds nor the default branch should switch to the replacement before parity.

## Swift title collation and Go sign-in

- [macOS arm64 run 48560155558](https://github.com/juev/lists/actions/runs/48560155558/job/149200002288)
  rebuilt the ICU4C title probe from tree `e89c34c1f85ad523bdc46882025ad8ca2912a518`
  on draft `55765de`. Both ID orders and all 3,160 pair signs matched the
  locked Rust oracle on 80 titles. The static link, package, no-file fallback,
  Han ordering and UTF-8 length controls passed. The probe embedded 33,156,544
  bytes of ICU data. This run covers the test corpus on macOS 15; it did not
  run on macOS 14 or measure a shipping app with reduced collation data.
- Go `7297145` honors `LISTS_TRUST_PROXY=1` for the shared password and bearer
  failure counter. Real Go and Rust processes passed the same cases for the
  last forwarded address, disabled trust, and absent or empty forwarded
  addresses.
- The Go candidate reuses the OIDC provider and token verification work from
  `eede43c` (#505). `TestStandaloneOIDCSignIn` uses a local signed provider
  and the compiled Go server. Unlike the Rust server, Go requires a signed
  ID token, explicit verification for email allowlist entries, and exact
  case for a subject allowlist entry. Use the provider's exact subject if it
  does not send an `email_verified` claim. No hosted provider or reverse
  proxy was exercised.
- Go `4b85e0e` created a SQLite 2/5 store in an empty data directory. After
  Go restarted, Rust read the task from that store and kept the device ID.
  The new schema matched Rust's column and index declarations before Rust
  opened it. Tests also cover canceled initialization, retry and refusal to
  replace an existing database.
- [Linux amd64 run 48566291259](https://github.com/juev/lists/actions/runs/48566291259/job/149221845287)
  built the Go OCI candidate from draft `b47e4e6`, tree `92b47f5`. The static
  Go image ran as `10001:10001` with a read-only root and no capabilities.
  Health, login, attachment upload, graceful shutdown and readback after
  restart on the same volume passed.
- `TestStandaloneWebPushRegistryHandoff` keeps the VAPID public key and
  existing browser settings across Rust → Go → Rust on one disposable
  volume. It checks endpoint replacement and confirms that invalid settings
  leave the stored registry unchanged. This check covers subscription
  storage; it does not send notifications.
- `TestWebPushTestRouteSignsEncryptsAndRetiresGoneSubscription` verifies the
  Go test-notification route. A local TLS receiver checks the VAPID signature,
  audience and contact, then decrypts the message. A `410` removes the
  subscription on disk.
- `TestScheduledWebPushWindowMatchesRust` checks a scheduled window against
  the Rust planner: all-day and timed tasks, explicit reminder precedence, a
  summary, deduplicated leads and the exclusive start. A controlled worker
  tick uses Santiago's IANA offset instead of a stale browser offset and
  sends the same reminder once across adjacent windows. No hosted push
  provider or browser received that message.

## Folder sync: wire format and interrupted uploads

- `TestRustFolderSnapshotAndGoLog` reads a compressed Rust snapshot in Go.
  The Rust receiver refuses an unfinished Go log, then applies its title
  and explicit `null` notes once when the full file arrives (S8, S46).
- `TestGoOutboxResumesAnUnfinishedRustUpload` opens a database with log 2
  still in the Rust outbox after a failed folder write. Go publishes the
  identical bytes on retry, assigns its own edit log 3, and keeps both
  entries when SQLite refuses to record a publication. The Rust receiver
  reads both edits.
- `TestMergeRustFolderFiles` applies a Rust snapshot and log to a Go
  database. A truncated log and a rejected cursor write leave the old
  register, projection and cursor in place. A retry applies the update
  once, and Rust reads it back from the same database (S8, S9).
- `TestMergeSyncSnapshotCoversGapsAndProjectsRegisters` checks that
  snapshot coverage advances peer cursors across gaps without moving
  them backward. The merge preserves newer local registers and unknown
  entities, resolves a cycle in the view, and leaves subtask fields
  intact while the exchange is incomplete (S2, S5, S11, S42).
- `TestExchangePlainFolderContinuesRustOutbox` runs the plaintext field
  pass in an initialized Rust vault. Go rejects a different directory
  or a missing local checkpoint, retries an incomplete incoming file,
  and publishes the queued Rust log byte for byte. After a failed
  acknowledgement, Go retries without replacing the file. Compaction
  keeps the log until its marker is published; a fresh Rust device
  reads the Go gzip snapshot after the log is gone (S8–S11, S45, S46).
- `TestExchangePlainFolderBlobsWithRust` transfers attachments in both
  directions, rejects a bad hash and an over-limit download, and retries
  the download when the correct bytes arrive. An incomplete field pass
  keeps unneeded content. After a complete pass, Go deletes it and
  retries the `gone` register write if interrupted (S13, S34, S47, S48).
- The server still disables sync. The folder pass does not yet create
  or switch vaults, move legacy storage, fetch on demand, or support
  encrypted data.

## WebDAV: plaintext registers and attachments

- `TestExchangePlainWebDAVRegistersWithRust` uses the Rust WebDAV example
  and two Rust CLI stores. Go reads a Rust edit and publishes its own.
  An HTTP 503 leaves the frozen log queued. When a later `MOVE` succeeds
  but its reply is lost, the retry acknowledges the existing bytes
  without another write or sequence number. After compaction, a fresh
  Rust client reads the Go snapshot (S8–S11).
- `TestPutRecoversOnlyWhenCollectionIsMissing` checks S43 for a 409 and
  a dropped connection. It also checks that a connection failure into
  an existing collection is not retried. The transport tests reject a
  redirect and use a conditional PUT when the server does not allow MOVE.
- `TestExchangePlainWebDAVBlobsWithRust` transfers attachments in both
  directions. Go rejects corrupt bytes before saving a download or
  publishing a staged upload. After a successful attachment `MOVE`
  with a lost reply, Go verifies the existing file and records it
  without another upload. After a complete pull, Go removes unneeded
  content on WebDAV and queues the `gone` register (S13, S34, S47, S48).
- These tests use an existing plaintext WebDAV vault.

## Encrypted folder and WebDAV exchange

- `TestEncryptedSyncWithRust` takes over a database already synced by
  Rust to a format-4 vault. On folder and WebDAV, Go reads Rust changes
  and attachments. Rust reads the Go journal and attachment, and a fresh
  Rust device reads the Go snapshot after compaction (S54, S55).
- On both transports a wrong passphrase leaves the sync binding and log
  sequence unchanged. A truncated register file leaves the peer cursor
  in place. A file copied to a different path fails authentication, and
  an attachment truncated after a complete chunk is not published
  locally. The next pass reads the restored bytes (S57, S58).
- This covers exchange in an existing encrypted vault. The Go server
  still disables sync. Turning encryption on, changing the passphrase,
  joining a vault from a previously unencrypted Go store, and fetch on
  demand remain open.

## CalDAV: VTODO exchange

- `TestCalDAVExchangeWithRust` takes over a CalDAV store initialized by
  Rust and uses the Rust test server. Both clients read edits and new
  VTODOs from each other, with inline attachments. A conditional PUT
  gets HTTP 412; Go rereads the object, keeps the newer foreign note,
  its own title, and the unknown property, then retries (C2–C5, C7,
  C8, C13).
- The server request log shows no writes in the next run of either
  client. Removing a VTODO on the server sends the local task to the
  Trash and keeps its title (C14, C16).
- `TestCalDAVCreateCalendarAndMoveWithRust` creates Inbox and a named
  VTODO calendar from Go. A lost `MKCALENDAR` reply does not cause a
  second creation. Go confirms the destination before deleting the
  source by ETag. Retries after lost `PUT` and `DELETE` replies leave
  one object under the new calendar, with the original UID, attachment,
  foreign property, and a late edit to the source. Rust reads the moved
  task, and the server request log shows no further writes (C1, C2,
  C5, C7, C13, C16).
- If an unrecognized property changes on the source after the destination
  already exists, Go reports the difference and keeps both copies. The
  test confirms that the move resumes when the copies agree.
- `TestCalDAVForeignRepeatCompletionWithRust` checks that `COMPLETED`
  and `CANCELLED` advance a repeating task once and keep one occurrence
  record with the right outcome. It covers an exhausted rule, reopening
  the last occurrence during a conditional write, and a completion
  already recorded locally. A rejected SQLite write leaves both the
  schedule and history intact. Rust reads the Go result, and the HTTP
  log confirms that neither client rewrites it (C11, C13, C16, C27).
- `TestCalDAVCollectionRelocationWithRust` moves the calendar home.
  Go and Rust keep the same list, its settings and its task without
  writing to the server. Go declines the new home while the old one
  still exists. `TestCalDAVMissingCollectionDoesNotComeBack` checks
  that a confirmed disappearance hides the list and sends its task to
  the Trash without recreating either object (C24).
- `TestCalDAVDeletedCollectionKeepsForeignEventWithRust` checks that
  Rust reads the list deletion from Go and leaves a foreign `VEVENT`
  intact. Go also leaves a later foreign `VTODO` in place. Once both
  objects are gone, Go removes the empty collection using `If-Match`.
  A task restored after the deletion moves to Inbox even if a peer
  reads the list deletion first. A foreign object that reuses its old
  address is left alone (C15).
- On Radicale 3.8.2, a listing can return an ETag for a newer version
  than the membership it lists. The disposable Radicale run inserted
  a `VEVENT` during that gap. Go checks the collection export against
  the listing ETag and kept the event. It removed a confirmed empty
  collection, and the next depth-zero probe returned `404`. The old
  Rust client still deletes an empty collection without `If-Match`;
  the read/write race remains when that client sends the deletion.
- `TestCalDAVReportChangeStampsWithRust`, `TestCalDAVReportDeltaWithRust`
  and `TestCalDAVReportMultigetWithRust` verify that a settled pass uses
  one request, a changed calendar uses `sync-collection`, and changed
  objects are grouped in `calendar-multiget` batches of 20. Refused or
  incomplete deltas fall back to a full listing. An omitted object in
  a batch is fetched by `GET` (C19–C21).
- `TestDiscoverRadicale` also reads the change stamp and token from
  Radicale 3.8.2, receives additions and a deletion through
  `sync-collection`, and reads the new VTODOs with `calendar-multiget`.
- `TestCalDAVCheckpointCommitsWithRemoteDeletion` rejects the checkpoint
  write in SQLite. The failed pass leaves the task, object cache and
  token as they were. A retry uses the previous token and applies the
  deletion. Go also invalidates the checkpoint before any object
  write, so a task created and then removed between reads still goes
  to the Trash (C14, C19–C20).
- Go rechecks the full collection if a fetched ETag differs from the
  reported one, or if the local object cache no longer matches the
  saved checkpoint. `TestCalDAVCheckpointRejectsCacheDeduplicatedByRust`
  checks the latter case: Rust can keep one href for a UID even when
  more than one server copy exists.
- `TestCalDAVRetargetsPendingMoveWithRust` covers A → B → C after a lost
  reply from B. If A has a foreign property absent from B, both copies stay,
  an unrelated task syncs, and the status identifies the pending move. Once
  both copies agree, Go finishes the move with conditional deletes and Rust
  reads the task in C. Relocating a calendar involved in a pending task move
  remains open.

## Go server: sync on a Rust data directory

- `TestStandaloneSyncInterop` starts the Go binary on a stopped Rust store.
  A Rust peer sends changes over a folder, WebDAV, and CalDAV. Go picks them
  up on startup and in a manual pass, and the peer receives a Go edit
  without a manual pass on Go. The folder case checks changes to the journal
  after startup. The WebDAV and CalDAV cases use the Rust fixture server.
- A separate run used Radicale 3.8.2 with HTTP authentication. The Go
  server received a task from Rust, reported a successful pass through
  `/api/overview`, and sent a task back that the Rust peer could read.
- The encrypted folder case rejects a wrong passphrase without losing the
  queued edit or leaking the passphrase. After restarting Go with the
  correct passphrase, Rust receives the edit and Go downloads the exact
  bytes of an attachment from Rust.
- The periodic retry runs without a request or edit. Two stalled-storage
  tests check that a vault read and a compaction listing allow local SQLite
  writes to complete. A stalled WebDAV DELETE allows a concurrent attachment
  upload. The local bytes stay readable and a later pass uploads them again.
- `TestStandaloneFetchesAttachmentAheadOfWebDAVWorker` holds a background
  download while Go serves a different file published by Rust. GET returns
  the original bytes, HEAD caches another file without a response body,
  and a cached file still serves byte ranges after its remote copy is
  removed. Parallel requests for the same file use one WebDAV GET.
  Missing and corrupt files return 502 and stay pending. After the task
  is purged, Go returns 404 without requesting its content (S35).
- `TestStandaloneNudgesInterop` uses Go and Rust web processes with an
  authenticated ntfy fixture over WebDAV and CalDAV. The devices converge
  on the same topic and receive each other's edit before either periodic
  pass. The fixture checks the bearer token, sender ID and self-message
  suppression. Separate WebDAV and CalDAV runs used ntfy 2.38.4 with
  anonymous access disabled and confirmed delivery in both directions.
- A stalled WebDAV push-address listing leaves field sync available.
  If a WebDAV server stores a registration but loses its reply, a Go
  restart with ntfy disabled still removes the registration. Cleanup
  also catches a cancelled write that takes effect after deletion
  or changes the address back to the previous ntfy server.
- `TestStandaloneFileSyncFirstJoinInterop` starts Go with no local sync
  configuration. It creates a format 2 vault in a folder and in a missing
  WebDAV collection, then exchanges edits with Rust. It also joins
  Rust-created vaults over both transports, preserving their headers and
  merging tasks made offline. The exchange continues after restarting Go.
- A failed first write of the legacy marker leaves the initial vault ID
  available for retry. A competing WebDAV creation returns 412 and Go binds
  to the existing ID without changing either header. A separate run against
  `golang.org/x/net/webdav` v0.62.0 used conditional MOVE for both headers
  and confirmed Go–Rust exchange. If neither precondition works, or `lists/v1`
  is a file, Go writes no header.
- Each local data directory has one server owner. Vault transitions remain
  open, and the release image still builds Rust.
- The S46 cases in `TestStandaloneFileSyncFirstJoinInterop` upgrade a format 1
  header in `lists/` over folder and WebDAV. Go preserves the vault ID and the
  old log and snapshot bytes, writes a format 2 log, and produces a compressed
  snapshot that Rust reads after the Go restart. The move from `lists/v1/`
  remains open.

## Reconciled checkpoint: `e6b669059166767794a9b37418f4e9189dcd8070`

- The draft head, remote source ref and local source commit all matched. The
  review found no whitespace errors in the draft diff; the release workflow,
  shipping Dockerfile and Makefile were unchanged.
- [CI 48130253253, attempt 1](https://github.com/juev/lists/actions/runs/48130253253):
  Core/web, Android and Docker succeeded. Checkout logs identify the same
  synthetic merge `4410b9872ba74114d387fb497d4bb5fed565f0b4`, with the source
  tree `4c51220b9f267027fad3f23132f6bcd473635464`. The core job ran the Go suite
  with both Rust oracles; Android assembled and launched the Rust-backed APK.
  Docker ran the existing Rust-backed image, not a Go migration image.
- The macOS job was cancelled without acquiring a runner and executed no
  steps. This is missing coverage, not a known macOS test failure.
- The compatibility checks above do not prove native-app upgrades, companion
  process contention, real mixed-client sync, or Rust-free shipping builds.
- Next independently testable slice: streamed Go attachment upload using
  the current raw-body endpoint, including limits and Rust readback. Native
  storage is the prerequisite for the later native behavior and sync stages.
  See the [plan in #508](https://github.com/juev/lists/issues/508#issuecomment-7562407911).

## Go upload review: candidate `0400de1c3974207aeb15075c74b52898a23bbfa3` (not accepted)

- The initial test-first slice adds the raw-body route on source commit
  `e6b669059166767794a9b37418f4e9189dcd8070`. The parent verified the candidate
  tree and replayed all 106 Go test cases/subtests with both locally built Rust
  oracles (zero skips), as well as Go vet and the Go build. The upload cases
  covered HTTP/metadata parity, streamed limits, Rust readback and a rollback
  where no earlier attachment referred to the blob.
- Additional test `TestFailedUploadPreservesBlobReferencedByAnotherAttachment`
  failed on the candidate. After restoring a missing blob in a synthetic store,
  a deliberately aborted upload deleted the restored bytes even though an
  earlier attachment referred to the digest. The Rust oracle retained the
  bytes with the same injected failure. The candidate was not published.
- Next: retain referenced blobs and serialize publication/rollback with Go
  writers, then replay the regression and complete a fresh review. Independently,
  verify Swift store contention using separate processes against a Rust fixture;
  an isolated Linux run does not satisfy the macOS App Group gate.

## Follow-up review: Go `2c43c01da2d94356a51d6acc7c04a8cc7ca1c652`, Swift `dec136de5af6a07ba626de0c98cf76bad85cbfc6`

- Go: the parent verified the component tree and independently ran the 108
  tests/subtests (zero skips), vet and build; the referenced-blob rollback
  regression and the concurrent-Go-writer case passed. Review still blocks
  publication: `database/sql` can release the transaction's writer lock on
  request cancellation before the cleanup code runs. The no-hardlink fallback
  can also expose an incompletely written blob under its final digest. Next:
  exercise cancellation and keep cleanup under explicit transaction ownership;
  publish only complete blobs or fail closed.
- Swift: the parent rebuilt the helper with Swift 6.3 in Swift 5 language mode
  on Linux and reproduced two successful writes, Rust readback with the new
  titles, WAL/integrity checks and the held-lock failure control (5.019 s).
  `entered` is emitted before the mutator runs, so the success run alone does
  not prove both processes reached SQLite's busy wait. The probe also needs a
  complete-line deadline. Next: qualify or prove the overlap, then rerun the
  fixture; actual macOS App Group and Keychain remain unverified.

## Swift local WAL probe accepted: `3f101a3db17cd073912631bcc8c5a9ef1ee93ac6`

- The parent reviewed both probe files, rebuilt the unchanged Swift mutator
  with Swift 6.3 (`-swift-version 5 -warnings-as-errors`) and ran the probe
  against the pinned Rust CLI on Linux. Two separate writer processes
  announced their start before the holder's release; both writes and Rust
  readback succeeded. WAL, integrity, unrelated rows and preservation of the
  Rust-written note were verified. A separate busy-timeout control failed
  without writing after 5.015 s and recovered after release. An incomplete
  frame timed out in the reader self-check.
- Reproduce on Linux using the same SQLite flags as for the rename check in
  the README: replace `check-store-swift.swift` with
  `contention-writer-swift.swift` in that compile command, then run
  `python3 docs/research/platform-native/check-swift-contention.py <rust-cli> <writer>`.
- This proves neither the exact overlap of their SQLite busy waits nor the
  actual macOS app/helper/extension, App Group, Keychain, or upgrade flows.
  Next native slice: establish the Android storage/upgrade baseline on the
  Kotlin mutator and distinguish fixture results from on-device evidence.

## Go follow-up: `79e96fd2dd1e4bd5afaef74d9a871937e8f772ab` (not published)

- The parent independently replayed 111 Go cases/subtests with both Rust
  oracles and no skips, plus vet and build. The follow-up removes the partial
  copy fallback and tests request cancellation and commit refusal.
- A SQLite statement can also abort the entire transaction independently of
  the request context. The draft still publishes the digest before the SQL
  mutations. Next: verify a statement-level rollback control and move atomic
  blob publication after the SQL mutations, just before the commit. Retain
  complete bytes on an uncertain commit and keep Rust-writer interoperability
  and actual container-volume filesystem checks separate.

## Independent review at base `82feb4e4a4fb2987998d2d0cf55d1344e1eed16b`

- Go candidate `326e9c78ec0ab90d87c40a7dd2c3e320d85d9f08`: parent replayed
  112 test cases/subtests with both Rust oracles, no skips; vet and build passed.
  Review confirmed the statement-rollback ordering, but rejected the candidate:
  a linked `blobs/` directory escapes storage; response readback after commit
  can report a false 404 after concurrent purge. Web parity also requires
  upload Undo, configured limits, the real server's bounded streaming contract
  and write-token authorization. Next: repair the two storage issues and
  re-review before sequencing the remaining web contract work.
- Android candidate `c0124e36429005bde3cc7535089d83670be1d7cb`: reviewer verified
  two executed Robolectric tests from prepared-environment reports; rejected
  the script as evidence on a clean checkout (undeclared generated bindings,
  host-specific prerequisites, stale/unchecked reports and unbound input
  provenance). Next: use the repository's build preparation, exercise fresh
  reports with fail-closed validation, and independently reproduce a synthetic
  legacy-store upgrade control. This is still separate from app update and
  Android Keystore testing on a device.
- [CI 48387611480](https://github.com/juev/lists/actions/runs/48387611480)
  on `82feb4e`: Android, Core/web and Docker passed. macOS was cancelled without
  acquiring a runner and executed no steps. No release path changed.

## Repair candidates under independent review

- Go `1ce6742c5ebb71953732635ebae6ce719ab1e217`: the parent verified the exact
  scoped tree and replayed 114 tests/subtests with both Rust oracles, without
  test skips. All previous cases remain, plus confinement and the
  successful-response-after-purge checks. Vet and Go build passed. The pending
  detailed review and the remaining HTTP parity criteria still gate publication.
- Android `002d9abbb8464b8bae4f4ff295ce6f7004e12da7`: replaces the rejected,
  unpublished runner with a reproduction using the existing build preparation
  and fresh test reports. The parent started a clean-source acceptance run;
  no old-store migration, device, or Keystore result is claimed.

### Independent repair review (scope only; no publication)

- Go `1ce6742c5ebb71953732635ebae6ce719ab1e217`: the post-commit response fix
  and retention of all earlier test cases were confirmed. Review rejected
  changing `blobs/` path resolution across operations and reusing a corrupt
  existing digest file. Next: pin the directory and require a byte-identical
  digest target or refuse safely, with focused checks before re-review.
- Android `002d9abbb8464b8bae4f4ff295ce6f7004e12da7`: review found the commands
  could continue past a failed build/test, and the XML validator could accept
  malformed or contradictory reports. It also found two overstatements about
  generated files and the schema-999 control. Next: make the commands and
  expected-report check fail closed; retain the clean-source run separately.

### Parent acceptance runs; review pending

- Go `6dca49d3a2bdc071a242ea2ff7607d6ccde48d6d`: 117 cases/subtests passed
  with both Rust oracles, zero skips; vet and build passed. No previous tests
  disappeared. The candidate is local; scoped storage review is pending.
- Android `5fe57468641b0092801289bdc491ed91f46c97e8`: from isolated extracted
  source with unchanged executable inputs, the parent generated bindings and
  native libraries and observed Gradle execute both focused tests. The revised
  README validator accepted both fresh reports, with no skips, failures or
  errors. Initial preparation failed before Gradle because an overridden
  `CARGO_TARGET_DIR` conflicts with `build-android.sh`'s literal lookup;
  the retry used the default target directory. This is host/Robolectric
  evidence, not legacy-schema migration or on-device acceptance.

### Scoped re-review: both candidates held

- Go `6dca49d3a2bdc071a242ea2ff7607d6ccde48d6d`: the independent reviewer
  confirmed the prior rollback and successful-response fixes, but found that
  a replaced blob directory can leave committed content unreachable, a digest
  symlink can be accepted, a FIFO can block verification, and cancellation
  during verification can still commit. Next: close these storage cases and
  rerun the existing gate. The signed candidate is local only.
- Android `5fe57468641b0092801289bdc491ed91f46c97e8`: the clean-source test
  results stand (two executed tests, zero skips/errors), but the documentation
  must reject reports without a direct expected testcase and distinguish
  binding compilation, packaged native libraries and Gradle prerequisites.
  Next: verify the narrow documentation repair against the actual reports
  and malformed fixtures, then continue to the legacy-store upgrade gate.

### Re-review of the storage and Android verification candidates

- Go `28215ee1f4c518038f966dd027201646f490542e`, based on `6dca49d`: the
  parent ran 123 cases/subtests with both Rust oracles, no skips and no lost
  cases; vet and build passed. Review still requires a final directory check
  on the referenced-digest path, cleanup when cancellation is known to have
  preceded `COMMIT`, and build constraints for the FIFO-specific tests.
- Android `029fda816f0a5ca24f22145ab48d74ef048238fc`, based on `82feb4e`: the
  parent and reviewer accepted two actual fresh reports and rejected nested
  controls. Remaining README changes concern the exported Android SDK path,
  Gradle versus native build prerequisites and effective Cargo output config.
- Next: close the bounded repairs independently. Separately reproduce
  the legacy Rust/Kotlin schema behavior; the device, Keystore, mixed-client
  and artifact gates remain open.

### Kotlin legacy-store baseline reproduced at `82feb4e4a4fb2987998d2d0cf55d1344e1eed16b`

Synthetic stores created by Lists v0.2.0 (schema/derived `1/4`) and v0.4.0
(`2/4`) were copied for each subject. Current Rust updated both to `2/5`;
only `1/4` created a backup before migration. Backup restoration was not
exercised. The parent reran the four focused Robolectric cases: four passed,
zero skips/errors. Kotlin refused the two legacy versions but both output
copies contained a new `android_metadata` table. The flag controls left that
table absent; the current-schema rename control passed.

Next: make unsupported-store refusal non-mutating, before implementing a
migration. This is a host/Robolectric result, not the APK upgrade, Android
Keystore or on-device SQLite gate.

### Go attachment storage sub-gate accepted; HTTP parity pending

- Base `6dca49d3a2bdc071a242ea2ff7607d6ccde48d6d`; independently reviewed
  tree `c796105cd4c2436edd1ce865d4dc271ba10be838`; signed local commit
  `4269660b1c8cef8a2ee533568e9bdb73e307b2a6`. The parent ran 126 Go cases and
  subtests with both Rust oracles, with no skips or lost cases, plus vet and
  build. The review found no storage-sub-gate blockers. This does not cover
  concurrent Rust writes, production volume support or a real ambiguous I/O
  failure. No Go upload implementation has been pushed to the draft yet.
- Next Go slice: configured file and task limits on a standalone server, then
  Undo, HTTP streaming and write-token authorization. Do not count storage
  acceptance as endpoint parity.
- Android README `74fc1837a35f13ba2eee16c57dab2e85976e86f3`: executable blocks
  are unchanged and both fresh reports passed. The remaining review is
  wording only (JDK discovery and effective Cargo artifact paths). The
  Kotlin non-mutating refusal slice continues independently.

### Android reproduction accepted; Go limit repair held

- Android reproduction tree `0603f63dc095e80ff291751413a23ab83e6049ae`,
  base `82feb4e4a4fb2987998d2d0cf55d1344e1eed16b`: read-only review passed.
  The parent verified byte-identical command/validator blocks and reran the
  validator on both fresh reports from the isolated build (two executed tests,
  no skips or failures). File: [Android storage reproduction](android-baseline/README.md).
  This documents the baseline, not legacy upgrade, device or Keystore parity.
- Go limits `47a6bf9c80f75d9503a9ba34bd2bbd866870a8c5`, base `4269660`: the
  parent ran 136 Go cases/subtests with both Rust oracles, no skips or lost
  cases; vet and build passed. Independent review found two blockers:
  upload limits can be altered by another process after startup, and starting
  on an unsupported schema can write limit metadata before refusing it.
  Next: pin process limits and verify schema/atomicity before configuration
  writes; exercise both with real processes before another review.
- Kotlin refusal candidate `dd95d8dc8cce7aa586fac317d3353e82fc93a9ef` is on
  separate review and its six-case acceptance run is in progress.
