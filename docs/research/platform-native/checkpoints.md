# Migration checkpoints

The issue [#508](https://github.com/juev/lists/issues/508) owns acceptance; this
ledger records evidence, not completion of the issue. The replacement remains
in [draft #509](https://github.com/juev/lists/pull/509). Neither the shipping
builds nor the default branch should switch to the replacement before parity.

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
