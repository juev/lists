# Offline browser: encrypted Lists WebDAV interoperability

This is test evidence for the experimental static browser, not a production deployment or an encryption change to IndexedDB. The protocol requirements are [WW6–WW9](../../specs/sync.md#offline-browser-candidate-manual-webdav-writes-521).

## Reproduce

Use the [loopback WebDAV product harness](../../../web/offline/tests/webdav-product/README.md) with Chromium, WsgiDAV 4.4.1, cheroot 11.1.2, and the SHA-256-pinned original Lists v0.8.10 peer. Run from the repository root:

| Command | Evidence |
|---|---|
| `node web/offline/tests/webdav-product/run.mjs --return` | Format-2 return regression, selected changes, conflict and original IDs. |
| `node web/offline/tests/webdav-product/run.mjs --return-sealed` | Native-generated format-4 fixture; Chromium reads native snapshot and changes, returns one LSE1 journal, resumes from a lost reply without a second PUT, downloads a native attachment and uploads a new attachment; a fresh Rust peer reads the exact attachment. |
| `node web/offline/tests/webdav-product/run.mjs --migration` | Disposable format-2 migration with Chromium reload after header commit, lost rotation reply, untouched payloads across rotation, native attachment and backup restore. Build the test-only native restore driver as described in the harness. |

The focused `webdav-seal.mjs`, `webdav-read-encrypted.mjs`, `webdav-append-encrypted.mjs`, `browser-return-encrypted.mjs`, `webdav-attachment-create.mjs`, `webdav-run.mjs` and `webdav-migration.mjs` scripts in `web/offline/tests/` cover protocol vectors and adverse cases. The Node migration fault fixture is not a hosted WebDAV service; the WsgiDAV lane is a separate acceptance check.

## Observed on disposable loopback data

- Encrypted return: 168 initial native registers, 171 after a selected update and one creation. 166 unrelated registers matched exactly, including Trash. Preview, linked conflicts, repeat and stale apply wrote nothing. The original title, updated notes, original task ID and browser-created UUID were verified in Rust. One 655-byte sealed journal was committed even when its reply was lost. The browser resumed by verifying that path, without another PUT.
- Attachments: the browser downloaded the 4,096-byte Rust attachment from its hidden path. It submitted a new 65,791-byte attachment with a conditional blob PUT before a separate conditional metadata PUT. Both successful PUTs were LSE1. After a dropped metadata reply and reload, confirmation made no new PUT; Rust downloaded identical bytes.
- Migration/rotation: a header change after inspection stopped confirmation without a WebDAV write. Chromium resumed both after an encrypted snapshot was staged under the original format-2 header and after the format-4 header PUT committed but its reply was held during reload. Inspection made no writes and ordinary sync made no writes while recovery was pending. The old clear files were removed and the browser kept its existing list binding. Rotation changed only `vault.json`, rejected the previous phrase and let the browser verify the binding with the new phrase without a remote write. Rust pulled 170 identical registers and downloaded the 70,000-byte attachment. The native restore driver recovered the same 170 registers from a newly scheduled encrypted storage backup. The old plaintext backup was removed per S61, not converted.

## Limits

Use an exact-origin CORS configuration and a WebDAV service that honors conditional requests and exposes strong ETags for administration. Other writers must be stopped throughout administrative changes and paused from portable preview through apply. The test proxy and WsgiDAV are fixtures, not a runtime dependency. A browser profile that discarded its IndexedDB cannot recover a staged receipt from that database. This does not verify a live provider, unrestricted concurrent writers, CalDAV, HTTPS deployment, or encryption of local browser data.
