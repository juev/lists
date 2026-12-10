# Swift R165: statically linked ICU4C probe (#508)

**Verdict: prepared; native comparison not run.** Verification only: no app,
CI, release, or R165 contract change. The preceding Foundation probe on 36
strings/630 pairs disagreed with Rust for `ß` vs `ss`; this probe does not
special-case that pair or substitute a different comparison on failure.

## Inputs and controls

- **Oracle:** commit `914d9c32b9b0dd8451279b7dd87bec03b03e7056`, tree
  `5f956f7e2773727b49cd3352789bdfbbbbde824e`. Build the unchanged
  `core/examples/list-title-oracle.rs` with `core/Cargo.lock`, Rust `1.100.0`
  and `--locked`. It reads the real `Store.tasks` manual/title sorts (SQLite
  `lists_title`, default locale, ICU4X `Secondary`); the lock has
  `icu_collator 2.4.1`, `icu_collator_data 2.4.0` and `icu_normalizer{,_data} 2.4.0`.
- **Data choice:** the ICU4X baked-data generator at
  `031d9e89f6a3fd26a14491e090729d46094328fd` uses `SourceDataProvider::new`,
  which selects ICU export `release-79.1rc`; its collator reads the default
  `implicithan` tree.[1][2][3] The probe uses ICU4C source release `release-79.1rc`
  (`c4eb46bbb0da3b06ed1f6975babddd593ce4514e`), not an OS ICU or the final ICU 79.1
  release. This RC is a research input, not a production dependency.[6]
- **Packaged bytes:** verify the pinned SHA-256 of `icu4c-79.1rc-sources.tgz`
  before any extraction. Stock `icudt79l.dat` contains Unihan, not implicit Han.
  Use the same release's `icupkg` to replace only `coll/ucadata.icu` with
  `ucadata-implicithan.icu` (SHA-256
  `082f25266fefed50faa661bd1875eb5f5fc5b00b99a968efed24cbfe57adbf75`),
  **not** `ucadata-implicithan-icu4x.icu`. Check the payload bytes and exact
  `0xaa` padding separately for each extracted item. `icupkg` extracts the
  full stored span: round the input length up to a multiple of 16, yielding
  four padding bytes for the 601,740-byte Unihan item and none for the
  already aligned 202,576-byte implicit-Han item. The offline `--self-test`
  covers both layouts and rejects wrong payload, padding and length.
  `genccode` packages the audited `.dat` as a separately named
  Mach-O data object. Require the entire `.dat` byte-for-byte in both that
  object and the final executable.[15][21][18]
- **Isolation:** ICU C API and C++ namespace use `_79_r165probe`;[17] the
  linked data symbol is `icudt_r165probe79_dat`. Link the two named static ICU
  code archives and only the verified data object, not the build tools' data
  stub. Inspect architecture, deployment target, Mach-O symbols and direct
  dylib dependencies. Omit the code archives and the data object in separate
  negative links; each must fail on its named unresolved ICU symbol. Foundation
  is used for JSON and I/O; any system ICU Foundation uses internally is not
  the comparator. `UDATA_NO_FILES` alone still leaves a common-package
  extension path on a missing item, so the libraries build with
  `UCONFIG_NO_FILE_IO=1`.[22][23] The shim also sets `UDATA_NO_FILES` before
  initialization and clears the ICU data directory.[19] Two separate controls
  link the same empty data stub and request the same `coll/ucadata.icu` item
  as the root collator's loader, without linking i18n. Both explicitly set the
  same absolute data directory containing only the valid stock `.dat` and
  request `UDATA_NO_FILES`. The otherwise equivalent `common` build with
  `UCONFIG_NO_FILE_IO=0` must load the item through package extension; the
  comparator's `common` archive (`UCONFIG_NO_FILE_IO=1`) must return
  `U_FILE_ACCESS_ERROR` from the lookup. Wrong status or setup failure means
  no comparison result.[22][24] Log the effective
  locale/options and ICU library, data, Unicode, collation and UCA versions to
  stderr.[10]
- **Corpus:** keep the preceding 36 inputs verbatim and append 44 (80 titles,
  3,160 unordered pairs). Cover basic/extension/compatibility Han, non-FCD
  combining sequences, Hangul/Jamo, ligatures, punctuation and digits, emoji
  variation selectors/skin tones/ZWJ/flags. The stock-data control requires
  `中 > 㐀` with Unihan radical/stroke order and `中 < 㐀` with the candidate's
  implicit-Han order; it is not a second R165 candidate.[20] Separately test
  the Swift/C CLI's explicit UTF-8 lengths with embedded NUL, empty input title
  and malformed row handling without relying on SQLite text storage for NUL.
- **Comparison:** reuse the [preceding checker's](../swift/check.py) exact row
  membership/raw-title and pair-relation checks. Read every title twice with
  exact forward/reverse fixture positions; require Rust manual reads to
  reproduce both layouts and compare both complete sorted ID orders. A tie
  must follow the input layout; a strict pair must not. The Swift CLI uses
  ICU4C `ucol_strcollUTF8` at root/secondary with normalization on, plus
  the explicit attributes reported by the shim; only input position breaks
  `UCOL_EQUAL`.[10]

## Reproduce after separate gate review

Use an arm64 GitHub-hosted macOS runner (for example, `macos-15`), native
Xcode/SDK, Python 3 and `rustup`; not an emulator or an Intel/Rosetta job.[11]
Check out the exact reviewed candidate commit and fetch its pinned base
(e.g. checkout depth 0). Set `REVIEWED_TREE_OID` **from the reviewed freeze
record**, not by reading `HEAD` in the job. Then run:

```bash
bash docs/research/platform-native/collation/swift-icu/run.sh "$REVIEWED_TREE_OID"
```

The script uses `arm64-apple-macosx14.0` and Swift language mode 5, builds
in a fresh directory under `RUNNER_TEMP` and prints its path. Preserve the
job's checkout/run identity, runner/Xcode/SDK/compiler inventory, all control
results and both ID orders. The script exits `2` for a build, configuration,
data/control, or oracle/protocol error (no comparison result); `1` for a
comparison mismatch after the controls pass; `0` for a finite corpus match
only. Same release/tag and data lineage are not proof of matching behavior:
ICU4C and ICU4X have different code and binary data formats. An exit `0` does
not establish full Unicode or R165 parity and does not authorize adoption.

Local checks in this stage are limited to source/package inspection, syntax
and synthetic controls; the real tool build, repack/link, data-selection
control and comparison belong to the separate hosted validation.

## Sources

[1] https://github.com/unicode-org/icu4x/blob/031d9e89f6a3fd26a14491e090729d46094328fd/tools/make/bakeddata/src/main.rs
[2] https://github.com/unicode-org/icu4x/blob/031d9e89f6a3fd26a14491e090729d46094328fd/provider/source/src/lib.rs
[3] https://github.com/unicode-org/icu4x/blob/031d9e89f6a3fd26a14491e090729d46094328fd/provider/source/src/collator/mod.rs
[6] https://github.com/unicode-org/icu/releases/tag/release-79.1rc
[10] https://github.com/unicode-org/icu/blob/c4eb46bbb0da3b06ed1f6975babddd593ce4514e/icu4c/source/i18n/unicode/ucol.h
[11] https://docs.github.com/en/actions/reference/runners/github-hosted-runners
[15] https://github.com/unicode-org/icu/blob/c4eb46bbb0da3b06ed1f6975babddd593ce4514e/icu4c/source/tools/icupkg/icupkg.cpp
[17] https://github.com/unicode-org/icu/blob/c4eb46bbb0da3b06ed1f6975babddd593ce4514e/icu4c/source/configure.ac
[18] https://github.com/unicode-org/icu/blob/c4eb46bbb0da3b06ed1f6975babddd593ce4514e/icu4c/source/tools/toolutil/pkg_genc.cpp
[19] https://github.com/unicode-org/icu/blob/c4eb46bbb0da3b06ed1f6975babddd593ce4514e/icu4c/source/common/unicode/udata.h
[20] https://github.com/unicode-org/icu/blob/c4eb46bbb0da3b06ed1f6975babddd593ce4514e/icu4c/source/data/unidata/FractionalUCA.txt
[21] https://github.com/unicode-org/icu/blob/c4eb46bbb0da3b06ed1f6975babddd593ce4514e/icu4c/source/tools/toolutil/package.cpp
[22] https://github.com/unicode-org/icu/blob/c4eb46bbb0da3b06ed1f6975babddd593ce4514e/icu4c/source/common/udata.cpp
[23] https://github.com/unicode-org/icu/blob/c4eb46bbb0da3b06ed1f6975babddd593ce4514e/icu4c/source/common/unicode/uconfig.h
[24] https://github.com/unicode-org/icu/blob/c4eb46bbb0da3b06ed1f6975babddd593ce4514e/icu4c/source/i18n/collationroot.cpp
