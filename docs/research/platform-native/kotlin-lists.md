# Android native list projection (verification only)

`NativeStore.lists()` reads the schema `2/5` projection on Android's read-only
SQLite connection. It does not call `upgradeDerived`, open writable, run the
Rust binding, or take over any app call site. The return value uses the existing
Kotlin `TaskList`, `SortMode`, and `Priority` types. As in `Store::lists`, Inbox
comes first, then `(pos, id)`; archived lists remain and deleted lists do not.
The count uses effective list, parent and deletion, and excludes completed
rows, repeat logs and projects. Unknown sort and priority fall back to manual
and none respectively. Booleans use all 64 bits; TEXT is decoded without
coercing other SQLite storage classes or dropping embedded NULs.

## Focused hosted check

Use a clean checkout of the candidate on a Linux runner with the project's
Rust toolchain, JDK 21, Android SDK platform 36 and build-tools 36.0.0. This
selection uses Robolectric's native SQLite and the host Rust executable. It
only needs the host-generated Kotlin bindings, not Android JNI libraries, an
emulator, or an APK build or launch.

```sh
set -eu
git log -1 --format='checkout=%H tree=%T'
root="$PWD"
cd "$root/core"
export CARGO_TARGET_DIR="$PWD/target"
host=$(rustc -vV | sed -n 's/^host: //p')
test -n "$host"
artifacts="$CARGO_TARGET_DIR/$host/debug"
cargo build --locked --target "$host" --lib --example lists-probe
cargo run --locked --target "$host" --features cli --bin uniffi-bindgen -- \
  generate --library "$artifacts/liblists_core.so" --language kotlin --no-format \
  --out-dir "$root/android/app/src/main/java"
export LISTS_RUST_LISTS_PROBE="$artifacts/examples/lists-probe"
test -x "$LISTS_RUST_LISTS_PROBE"
cd "$root/android"
cls=org.evsyukov.lists.NativeStoreListsTest
rm -f "app/build/test-results/testDebugUnitTest/TEST-$cls.xml"
./gradlew --console=plain --no-build-cache :app:testDebugUnitTest --rerun --tests "$cls"
```

Require all three methods of `NativeStoreListsTest` to execute with zero skips,
errors and failures in the fresh XML. The Rust comparator is **opt-in**: it
skips if `LISTS_RUST_LISTS_PROBE` is unset. The ordinary Android workflow builds
a different `lists` example. A green ordinary job does not prove this
comparison ran; this focused command needs a separate, authorized hosted run.

The comparator invokes the existing `lists-probe fixture` and
`lists-probe lists` (actual `Store::lists` JSON). It clones a *closed* seed
with no live WAL, then applies the same changes independently to both files.
It proves equality of their typed schema/`meta`/`fields`/`lists`/`tasks`
snapshots before calling Rust. Rust's ordinary `Store::open` is not read-only;
it can checkpoint its own copy. The test keeps a writer on the Kotlin copy
and observes a committed WAL-only name before calling Kotlin. It checks
main and WAL bytes and the sampled logical state, and observes one closed
read-only handle. SQL controls on the target runtime must distinguish the
sort/filter/count terms, including opposite id order when the tie-break is
omitted. The malformed-row controls require Rust to fail without emitting a
partial result and Kotlin to throw without changing its fixture. Separate
controls require missing/damaged paths, historical `2/4` and unsupported
`999/5` to refuse without creation or an upgrade. In the `999/5` control, only
`schema_version` changes from a readable `2/5` baseline, in the committed WAL.

The check does **not** attest `-shm` bytes or sidecar metadata, recovery of a
hot journal or crashed WAL, a genuinely read-only directory, SQLite
corruption beyond the file/header and projected rows exercised, or every
table's logical state. It uses one small stable fixture: the version checks
and cursor traversal do not claim one snapshot across concurrent writes or
CursorWindow refills. It does not test UTF-16 databases, oversized rows or
count overflow. This is an SDK-36 Robolectric check, not a device or API-26
lists result. Older platform SQLite (e.g. 3.18.2 on the measured API-26 image)
may refuse a read-only WAL open; there is no writable fallback. The accepted
API-26 migration run is separate evidence, not evidence for this projection.
