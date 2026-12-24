# Android CI emulator snapshot trial

Fourth experiment in #522. **Do not enable the snapshot cache.** The snapshot booted correctly, but the 1.91 GB archive takes 17.8 s to unpack, puts substantial pressure on the repository cache, and leaves little time for network transfer. Keep the existing cold boot and smoke path. No Android or CI changes are introduced by this report.

## Hosted measurements

December 24, 2026 UTC; GitHub `ubuntu-24.04` image `20261129.29.1`, API 36 `google_apis` x86_64, the same pinned emulator action and `swiftshader_indirect` options. Identical benchmark commit `c05bdb9`; the snapshot was saved, archived and extracted on the **same** runner. No snapshot or SDK image was uploaded. Both jobs built and checked a release APK; the restored guest had no installed Lists package, user APKs or accounts before a fresh APK install and the existing smoke checks.

| Phase | No snapshot ([159121371911](https://github.com/juev/lists/actions/runs/51489445401/job/159121371911)) | Snapshot trial ([159121387914](https://github.com/juev/lists/actions/runs/51489449957/job/159121387914)) |
| --- | ---: | ---: |
| SDK install + create AVD | 44.8 s | 43.7 s at seed; repeated SDK check 5.9 s on same runner |
| Cold AVD start through the boot check | 55.5 s | 53.2 s at seed |
| Compress the clean, stopped AVD | — | 62.5 s; 1,911,938,729 bytes |
| Extract archive locally | — | 17.8 s |
| Start from snapshot through the boot check | — | 10.7 s; emulator log confirmed `default_boot` loaded in 3.0 s |
| APK install and existing smoke check | 26.6 s | 22.0 s after restore |
| Android job, including setup and builds, excluding queue | 6:50 | 8:38, including seed, pack, extract and restore |

The [first baseline](https://github.com/juev/lists/actions/runs/51488220872/job/159117230314) booted in 41.1 s. Its [paired seed](https://github.com/juev/lists/actions/runs/51488226352/job/159117249193) did save `default_boot` but was stopped by an overly strict guest public-key check before archival; it was not a restore test. The retry removed only the root guest public-key restriction, without packing host ADB files or uploading guest state.

The local warm path consumed 28.4 s for extraction and startup before any transfer. Against 41.1–55.5 s for a cold boot, that leaves roughly 13–27 s to download 1.91 GB just to match it (about 71–151 MB/s, before any additional overhead). SDK installation is separate and would still run on a fresh runner. The repository was already using about 9.85 GB of Actions cache after trial cleanup. We did not measure cross-runner transfer or compatibility, and chose not to upload this large archive or risk displacing the build caches for an unproven net saving.
