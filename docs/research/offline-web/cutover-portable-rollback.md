# Portable JSON rollback lane for the cutover rehearsal

**Verdict: NOT LOSSLESS for old-client rollback through portable Lists JSON.** The exact browser JSON copy preserves supported browser-only edits under their original IDs. Restoring the old Rust snapshot keeps the old data, attachment bytes and Trash but does not contain those browser edits. Importing the browser JSON into the old client leaves the originals untouched and creates derived-ID copies (duplicates); native JSON import also trims outer note whitespace and drops attachment metadata, while the format carries neither attachment bytes nor Trash.

This is an isolated loopback test with the published Lists v0.8.10 binary and real Chromium. It changes no production route, database, account or repository, and it starts from disposable synthetic state. The test file is `web/offline/tests/cutover-portable.mjs`; it reuses `web/offline/tests/native-json-roundtrip.mjs` unchanged for the Rust -> offline browser -> independent Rust round trip.

## What the lane does

1. Spawns the existing native JSON round-trip harness with `ROUNDTRIP_KEEP=1` and reads its measured report. That verifies the real Rust export, fresh offline Chromium import/offline edit/add/complete/export, and independent fresh-Rust re-import.
2. Reconstructs the exact browser download (`JSON.stringify(browserExport, null, 2) + "\n"`), confirms its byte length equals the round-trip's measured download size, and checks that the edits are preserved under the original task ID while Trash and attachment bytes are absent.
3. Hashes the untouched old Rust snapshot (`source/state` and `source/vault`) and copies it byte-for-byte into a separate restored rollback instance.
4. Starts the old shipping Rust web client from that restored snapshot and opens its real UI in Chromium. Before import it shows only the old snapshot: original IDs and values, the original attachment bytes through `/api/file`, and the original Trash task. Browser-only edits and the browser-added task are absent.
5. Imports the exact browser JSON through the old client UI file input. The old client keeps every original ID and value unchanged and creates 13 derived-UUID copies beside 12 originals. The browser edit appears on the derived copy, not under the original ID.
6. Imports the same JSON again: derived copies update idempotently, but the original records remain duplicated.
7. Verifies the kept old snapshot directory stayed byte-identical throughout.

## Reproduction

Use Node 26, a short disposable `TMPDIR`, Playwright, Chromium, and the pinned v0.8.10 `lists-web` binary:

```sh
CT_TMP=$(mktemp -d /tmp/lists-cut-XXXXXX)

LISTS_NATIVE_BIN=/opt/data/cache/scratch/lists-offline-web/webdav-native-fixture/bin/lists-web \
PLAYWRIGHT_PATH=/opt/data/cache/scratch/lists-offline-web/pw/node_modules/playwright-core \
CHROMIUM=/opt/hermes/tools/chromium-1254/chrome-linux64/chrome \
TMPDIR="$CT_TMP" \
CUTOVER_REPORT=/opt/data/cache/scratch/lists-offline-web/cutover-probe/cutover-report.json \
  node web/offline/tests/cutover-portable.mjs
```

Optional variables: `CUTOVER_REPORT` writes the JSON measurements, `CUTOVER_KEEP=1` keeps the disposable trees. The harness removes both its own tree and the reused round-trip tree by default. It requires `PLAYWRIGHT_PATH`, `CHROMIUM` and `LISTS_NATIVE_BIN` like the existing round-trip harness.

## Measured run

- Node `v26.12.0`, Playwright `1.65.0`, Chromium `158.0.8127.88`.
- Native binary: `lists-web` v0.8.10, size `7825200`, SHA-256 `b5ea5fb08361462905bc01581bf84c917548848da8a1e89b196fafcdf2147876`.
- Runtime: about 19 seconds. All assertions passed.
- Existing round-trip report SHA-256: `b150bd892805832be9b59e1e95e9941bf18e53d4d1018cb9ab7ce786d2a0cf11`.

| Measurement | Value |
| --- | --- |
| Old snapshot state/vault | 11 files, `1588090` bytes; state tree `df323e21…7dd990`, vault tree `a7ce7ab6…38e9fa`; 1 attachment blob |
| Old snapshot after restored-client import | still byte-identical; attachment bytes SHA-256 `43423d78…3cb7b3`; Trash count `1` |
| Browser JSON copy | `8646` bytes, SHA-256 `87d2a9d8635c45d0d3371283136c9c8431582c04e2a2edf58badb51276c097c9`; 3 lists, 13 tasks, 2 filters, 1 attachment metadata entry, 0 Trash entries, no attachment plaintext |
| Old client before import | 3 lists, 12 tasks, 2 filters, Trash `1`; UI shows `Plan meals`, not `Plan weekly meals` or `Offline added task` |
| Old client after import | 5 lists, 25 tasks, 4 filters, Trash `1`; 12 originals + 13 derived copies; 11 duplicated titles; attachment blob count `1`, bytes intact; derived attachment metadata `0` |
| Old client repeated import | same 5 lists, 25 tasks, 4 filters and same ID set; duplicated originals remain |

Key negative observations:

- **Original IDs stay old:** original task `01a2a5f1-b952-7634-9d77-52d92af05807` is still titled `Plan meals` with unchanged notes after import. The browser edit `Plan weekly meals` lives on derived copy `89415e28-2413-5768-9c46-d1d1ea574147`.
- **Duplicates:** old client export grows from 12 to 25 tasks; `Buy paint` and ten other original titles appear twice.
- **Browser-added task:** its browser ID `0e0c078d-5c61-4f51-9fe5-18e6ae1d7910` is not an old ID; only its derived copy appears.
- **Native import losses:** the copied `Buy birthday gift` notes lose outer whitespace; the copied `Buy paint` task loses its attachment metadata entry, while the old original attachment and blob remain.
- **Trash/attachment guard:** the portable JSON carries neither Trash nor attachment bytes; import leaves the old Trash task and blob unchanged and adds no derived Trash copy.
- **Repeat import:** idempotent on derived UUIDs only; it never collapses the copies back onto the originals.

## Scope limits

Only the synthetic round-trip fixture and its old snapshot are exercised. This does not test a production database, real user attachments, a hosted account, concurrent old-client edits during a trial, browser Trash operations (the format has no Trash), or reconciliation beyond the JSON artifact. It proves the rollback negative gate for the portable JSON lane, not a lossless cutover.
