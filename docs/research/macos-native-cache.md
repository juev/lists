# macOS CI native artifact cache

Second experiment in #522. Cache `apple/Generated`: the Rust static library, Swift bindings, C header and module map. The exact key covers tracked native inputs and the effective Rust/Xcode/SDK/clang toolchain. A miss or incomplete restore runs the normal native build once before Xcode. The app build, Swift tests, launch and card-dismissal checks still run. Local and signed release builds do not opt in.

## Hosted measurements

The [profiling run](https://github.com/juev/lists/actions/runs/51452521655/job/158997292329) had a partial Cargo cache hit. The first native build took 242 s (96 s release, 57 s debug, 89 s binding generation), SwiftPM resolution 16 s and Xcode build 118 s. The second native invocation took 8 s, SwiftPM resolution 3 s and Xcode tests 75 s. Job total: 9:18. We did not add a SwiftPM or DerivedData cache: initial package resolution was small relative to native compilation and Xcode work.

The comparison below used the same `macos-latest` image (`20261215.0569.1`); the matched controls used commit `f86c457`. Times include cache overhead, not the runner queue.

| Control | macOS job | Total | Native build or restore | SwiftPM resolve + Xcode build |
| --- | --- | ---: | ---: | ---: |
| New cache disabled | [159005537061](https://github.com/juev/lists/actions/runs/51454955347/job/159005537061) | 4:48 | 70 s build | 16 + 108 s |
| Cold | [159009434536](https://github.com/juev/lists/actions/runs/51456102644/job/159009434536) | 3:31 | 44 s build; saved 22,621,691 bytes in about 1.4 s | 14 + 85 s |
| Warm, same sources | [159017580138](https://github.com/juev/lists/actions/runs/51458503107/job/159017580138) | 2:25 | Exact hit; about 0.9 s; no native build | 11 + 66 s |
| Warm, Swift-only comment (`66342db`) | [159022484111](https://github.com/juev/lists/actions/runs/51459953205/job/159022484111) | 4:17 | Same key; about 1.9 s; no native build | 19 + 124 s |

The Swift-only run was 31 s faster than the no-cache control end to end. The unchanged warm run was 143 s faster, but Xcode and runner times also varied; the whole-job deltas are not entirely attributable to this cache. All measured jobs passed the Swift tests and both smoke checks.

The workflow fixture verified that Rust source and toolchain changes change the key and that missing/empty outputs trigger a rebuild. The hosted Rust-source control ([run 51461061788](https://github.com/juev/lists/actions/runs/51461061788)) did not get a macOS runner in either attempt; it is not a hosted invalidation measurement. All timing probes and temporary source edits were removed from the production change, so removing the instrumentation in the tracked build script also creates a new cache key.
