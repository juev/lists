# Android CI native artifact cache

Issue #518, PR #520. The Android CI cache holds only the two Rust JNI libraries and their Kotlin UniFFI bindings. The key uses the native source tree, build script, Rust toolchain, runner platform, NDK, `cargo-ndk` and ABI set. A missing key or incomplete restore runs the normal native build. The Gradle tests (including screenshot verification), APK assemblies and emulator smoke check still run under their original conditions. The signed release workflow does not use this cache.

## Hosted experiment

December 23, 2026, GitHub-hosted `ubuntu-24.04` image `20261129.29.1`. The uncached baseline ran on `main` at `e7fc5cf`; PR controls ran on synthetic merges with that base. Times are Android job start to finish, including setup, restore/save and the release APK smoke check, but not the runner queue. All four Android jobs passed.

| Control | PR head | Android job | Total | Native artifact cache |
| --- | --- | --- | ---: | --- |
| Baseline, no artifact cache | — | [158900216594](https://github.com/juev/lists/actions/runs/51424197764/job/158900216594) | 8:33 | Not configured |
| Empty artifact cache | `a0776ea` | [158905324180](https://github.com/juev/lists/actions/runs/51425696709/job/158905324180) | 9:34 | Miss; native build 185 s; saved 6,614,020 bytes |
| Kotlin-only change | `cdc1347` | [158912886622](https://github.com/juev/lists/actions/runs/51427893373/job/158912886622) | 6:02 | Exact hit; restored in under 1 s; skipped native build; no upload |
| Rust input change | `b0200b8` | [158917688422](https://github.com/juev/lists/actions/runs/51429287373/job/158917688422) | 8:32 | New key; native build 72 s; saved 6,614,013 bytes |

GitHub reported 1 s for the cache save step on each miss. The hit was 2:31 faster than the baseline end to end. This is one observation per condition, not a forecast or a measurement of Cargo alone: Gradle, the emulator and setup times also varied.

The empty-cache run also missed the existing Rust dependency cache: the trial introduced an environment variable starting with `CARGO_`, which the pinned Rust cache action includes in its own key. The final workflow uses `ANDROID_CARGO_NDK_VERSION` instead. That rename does not change the inputs or the key of the new artifact cache. Do not attribute the cold run's full slowdown to this cache.

The Kotlin and Rust source comments used as controls are not part of the final change.
