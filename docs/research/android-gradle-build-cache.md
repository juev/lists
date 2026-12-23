# Android CI Gradle task cache

First experiment in #522. Enable the Gradle task cache for Android CI's debug build and reuse the local cache via the existing `setup-gradle` action. Disable both Gradle task-output caching and up-to-date skipping for `Test` tasks in CI. Keep the release APK smoke build, emulator check, signed release workflow and failure screenshot upload unchanged. The temporary branch write override and extra test logging were only used for this experiment.

## Hosted experiment

December 23, 2026; `ubuntu-24.04` runner image `20261129.29.1`. Compare workflow dispatches on the same branch; the first three used commit `274632f`, and the final run changed only a Kotlin source comment (`1d63b40`). Every run reused the native Rust artifact cache. Job times include restore, upload, setup, release APK build and emulator smoke, but not runner wait.

| Control | Android job | Total | Debug APK + tests | Gradle task cache |
| --- | --- | ---: | ---: | --- |
| Disabled | [158953280322](https://github.com/juev/lists/actions/runs/51439621905/job/158953280322) | 7:02 | 1:35 | Off |
| Cold | [158958454830](https://github.com/juev/lists/actions/runs/51441126357/job/158958454830) | 8:17 | 1:59 | Saved 22,126,623 bytes in 2.9 s; one task hit |
| Warm, same sources | [158964439432](https://github.com/juev/lists/actions/runs/51442847084/job/158964439432) | 6:07 | 0:32 | Restored in 1.8 s; resources, compilation, manifest and dex task hits |
| Warm, Kotlin-only change | [158969589931](https://github.com/juev/lists/actions/runs/51444264345/job/158969589931) | 6:06 | 1:02 | Restored in 2.2 s, saved 22,241,599 bytes in 2.3 s; 20 task hits; `compileDebugKotlin` reran |

All four ran `testDebugUnitTest` without an up-to-date or cache hit, logged 215 passing tests (including 10 screenshot tests) and passed release APK smoke. End-to-end warm timings were 55–56 s faster than the no-cache control. The debug build with tests alone was 63 s faster on unchanged sources and 33 s faster after the Kotlin input changed. The release build did not use the Gradle task cache and varied between runs, so the whole-job delta is an observation, not a guaranteed saving. Keep the debug task cache, with the default `setup-gradle` write policy, and do not cache test results or the release build.
