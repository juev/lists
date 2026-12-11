# Native Go (cgo) migration experiment

Tracker: [#506](https://github.com/juev/lists/issues/506). This is an offline compatibility probe, not a production port. The experimental branch starts at the Rust baseline `02c173cb7172b8305df801be4561aaf04470176b`. The build script extracts `core/internal` byte-for-byte from the published Go port snapshot `3edae4ea40f5cf7f1395337da9ca9a2f59b01773` ([#505](https://github.com/juev/lists/issues/505)). It does not use the changing sibling worktree. A clean checkout needs access to the pinned Git object and the Go module proxy on its first build.

## What this checks

A real host calls `ListsGoRename` through the Go-generated C header. The Go bridge opens the existing SQLite database without creating it and calls the same Go `store.RenameTask` as the sibling experiment, with `mattn/go-sqlite3 v1.14.53` and its bundled native SQLite (no WebView or WASM in the data path).[4] The test starts with a WAL database created by the pinned Rust `demo` tool. It checks that a spaced Cyrillic title with a supplementary Unicode character is trimmed and stored uncorrupted; the register and task projection commit together. It rejects an absent database, a blank title and an unsupported schema. A SQLite trigger raises an error during projection; a before/after SQL dump checks that the preceding register write was rolled back. The original Rust `lists` CLI must read exactly one renamed row, and the new register must be dirty with a newer stamp. These are offline checks, not sync interoperability.

| Host | Build and call path | What a pass would prove |
| --- | --- | --- |
| Linux amd64 | C executable → Go `c-shared` `.so` | Generated C ABI and storage interop on a reference host |
| macOS | Swift command → Go `c-archive` `.a` | Swift can link and execute the mutation without a WebView |
| Android | ART `app_process` → JNI → Go `c-shared` `.so`, NDK API 26 | JNI calls the same Go core on the x86_64 emulator. The arm64-v8a build is a cross-build only. |

The hosts are deliberately not the Lists app processes. The Android probe runs from `adb shell`, not an APK. The macOS probe is a Swift executable, not a signed `.app`. There are no edits to the shipping UniFFI bindings, Swift/Kotlin clients, web server or release workflow. A production decision still needs real app/Store wiring, signing and Apple App Group/helper/share-extension checks, Android arm64 device execution, coexistence/locking, sync round trips, full parity, and matched signed APK/DMG/OCI sizes and cold/warm build times. Run the probe only on disposable data.

Do not point both bundled SQLite copies at the same file from one Lists process. The Rust core also uses bundled SQLite (`core/Cargo.toml`); upstream SQLite documents how independent linked libraries can break its POSIX lock bookkeeping and corrupt a shared database.[8] The sequential Rust readback avoids this. For in-app testing, use a separate database or replace the old database access path entirely; do not assume that an experimental runtime flag alone prevents overlap.

## Observed results

- Local Linux amd64, Go 1.27.0, GCC 14.2.0, Rust 1.100.0: C host verification passed, including all refusal and rollback assertions and independent Rust readback. The generated ELF shared library exported `ListsGoRename`; `go version -m` showed `c-shared`, `CGO_ENABLED=1` and the pinned SQLite driver. The stripped `.so` was **5,258,256 bytes**. This includes the Go runtime and bundled SQLite but not the host; it is not comparable to the WASM guest alone or a release package.
- The retained Rust code passes `make test` and `make lint` on Linux (499 passed, 2 ignored). `go vet` ran in the staged probe source; `shellcheck` and `actionlint` checked the script and branch workflow. A no-op response control forwarded the refusals to the real bridge but returned success without writing on the final edit; the register assertion detected it.
- Local Android cross-build: the same bridge sources built with NDK r28c (`28.2.13676358`, Clang 19.0.1) and API 26. `readelf` verified x86-64 and AArch64 ELF shared objects; `nm -D` showed both `Java_Probe_rename` and `ListsGoRename` in each. The stripped `.so` sizes were **5,391,448 bytes** (`x86_64`) and **5,080,080 bytes** (`arm64-v8a`). No APK/Dex packaging or Android runtime is implied by this check.
- The [first hosted run](https://github.com/juev/lists/actions/runs/47899523752) never started a job. GitHub reported an [Actions incident](https://stspg.io/cnznxb68y8n8); after recovery, the run still showed `queued`, and its cancel and rerun endpoints both refused it. The [replacement run](https://github.com/juev/lists/actions/runs/48015022163) at `b43a8f96f5f57394b11d20f3c4651dea4b6a7686` changes only workflow logging compared with the previous branch head.
- Hosted Linux x86_64 and macOS arm64 both passed the end-to-end fixture and original Rust readback, verified in the job logs. The Linux `.so` was 5,237,792 bytes. The macOS `c-archive` was 10,371,432 bytes; the linked Swift executable was 5,153,400 bytes. Report the archive and linked image separately: the archive is an input, not part of a shipped package.
- [Android API 36 x86_64](https://github.com/juev/lists/actions/runs/48015022163/job/147301870343) booted and ran the same fixture through ART/JNI. The job log confirms the new dirty stamp, WAL, rollback and independent Rust readback. The hosted `.so` sizes matched the local cross-builds: 5,391,448 bytes for x86_64 and 5,080,080 bytes for arm64-v8a. The arm64 library was not executed. The [three-job matrix](https://github.com/juev/lists/actions/runs/48015022163) passed at the logged checkout SHA; the subsequent report commit does not change its executable inputs.

**Recommendation.** Direct cgo is viable for this offline mutation on both app platforms. If cgo is acceptable, the next test worth running is the same operation in real debug clients with the old SQLite owner excluded, followed by mixed-client sync and equivalent packages. Do not choose between cgo, Go Mobile packaging and WASM based on these probe sizes: they measure different artifacts and do not establish release size or full feature parity.

## Reproduce

Use Go 1.27.0, the repository's pinned Rust toolchain, Python 3 and the target C toolchain. From the repository root:

```sh
p=docs/research/go-cgo
out=$(mktemp -d "${TMPDIR:-/tmp}/lists-go-cgo.XXXXXXXX")
export CARGO_TARGET_DIR="$out/rust"
cargo build --locked --manifest-path core/Cargo.toml --example demo --example lists
bash "$p/build.sh" linux "$out/linux"
python3 "$p/verify.py" "$out/rust/debug/examples" "$out/linux/rename"
```

On macOS with Xcode, substitute `macos` for `linux` in both commands. On Linux with JDK 21, Android SDK Build Tools 36.0.0 and NDK 28.2.13676358, set `ANDROID_HOME` and `ANDROID_NDK_HOME`, then:

```sh
bash "$p/build.sh" android "$out/android"
ANDROID_SERIAL=emulator-5554 python3 "$p/verify.py" "$out/rust/debug/examples" \
  python3 "$p/android.py" "$out/android"
```

Use only an emulator you started for this test. The runner uses a temporary device directory, pushes closed database copies and pulls them only after checking there is no WAL left. The branch-only workflow runs the same commands without publishing releases.

## Alternatives for Lists

- **Direct C ABI (this probe):** control over the contract, runtime packaging and SQLite choice; keep Swift/Kotlin and own the small shim. Go documents `c-shared` and `c-archive`; cgo needs a target C toolchain, and Android builds use the NDK.[1][2][5]
- **`gomobile bind`:** generates Java stubs and packages an AAR for Android; its Apple targets generate Objective-C bindings packaged as an XCFramework, callable from Swift. The supported Go type surface is restricted. The tool's source sets `CGO_ENABLED=1` and uses `c-shared`/`c-archive`, so this is a packaging option for the native approach, not a third runtime or a way around the toolchain.[3][6][7]
- **Embedded WebAssembly (#505):** the separate cgo-free experiment retains the app host and mediates storage. Its platform test demonstrated a host-backed SQLite path but not direct guest SQLite locking. Go's `wasip1` `c-shared` mode is a WASI reactor, not a native shared library.[1]
- **A separate Go process or service:** an IPC helper is a possible macOS architecture, not a drop-in replacement for in-process, offline mobile storage. A network service changes the offline product contract. Rewriting the UI in Go is also possible but is outside the native-client-preserving comparison.[6]

## Sources

[1] https://pkg.go.dev/cmd/go
[2] https://pkg.go.dev/cmd/cgo
[3] https://pkg.go.dev/golang.org/x/mobile/cmd/gomobile
[4] https://github.com/mattn/go-sqlite3
[5] https://developer.android.com/ndk/guides/other_build_systems
[6] https://go.dev/wiki/Mobile
[7] https://github.com/golang/mobile/tree/1141fba19917c1cb7abbe3fd785d0b301414fd4e/cmd/gomobile
[8] https://www.sqlite.org/howtocorrupt.html
