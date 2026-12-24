# Offline browser cutover rehearsal (#521)

**Decision: do not switch the shipping client.** The rehearsal used a loopback static origin serving `web/offline/`, a separate origin for the original Rust v0.8.10 web client, and disposable state and WsgiDAV. It did not validate the intended HTTPS host or use production data.

| Lane | Measured result | What stays behind or blocks cutover |
| --- | --- | --- |
| Portable JSON and restoring the old client | Rust exported 3 lists and 12 tasks. The browser preserved the imported records; its offline export had 3 lists, 13 tasks, 2 filters and 1 attachment metadata entry. After restoring the old client, the 12 original tasks, the Trash entry and original attachment bytes remained, but the browser-only edits did not appear. Importing the exact new export into that disposable old instance yielded 5 lists, 25 tasks and 4 filters. The original 12 tasks were not updated; all 13 incoming tasks were copies with derived IDs. | JSON retains the supported browser edits as a portable copy, not an in-place rollback. It omits attachment bytes and Trash; native re-import also drops attachment metadata from the copies and trims outer note whitespace. Do not import a trial export over the working dataset to roll back. |
| Existing plaintext WebDAV vault | In the selected list, the candidate imported 4 eligible tasks and skipped 9. A Rust-originated 4096-byte file was downloaded and saved again after offline reload with zero app or DAV requests. The SHA-256 was `4e441a3533bb2c10cd5649981d395744213e09a336746b5a3458fee4057205ec` in Rust, the browser, and the restored old UI. One conditional browser journal write carried title/notes for an eligible task. The same original Rust DB showed both edits under the original ID; the other 162 of 164 register rows, Trash, and attachment records were preserved. | This only returns acknowledged title/notes edits for eligible tasks in a supported vault. The task with the attachment was excluded from writes; its file was retrieved separately. Unsent batches and browser-only edits are not transferred by changing the URL. Encrypted storage was refused, not migrated. |

## Reproduce

- [Portable JSON restoration and import](cutover-portable-rollback.md): `node web/offline/tests/cutover-portable.mjs`.
- [Static browser and original Rust WebDAV rollback](../../../web/offline/tests/webdav-product/README.md): `node web/offline/tests/webdav-product/run.mjs --cutover`.

Use disposable loopback data with the pinned original native binary and browser described in those notes. Generated IDs and whole-journal hashes vary per run; the fixture attachment hash and compared counts are asserted.

## Before any production switch

1. Inventory required workflows and define a supported migration/retention path for skipped tasks, attachment bytes, Trash, device state and hosted-only features. Keep the original data and file store intact. A verified local copy is not a full backup.
2. Establish a return path for browser-only edits and pending writes without creating duplicate tasks or losing identity. A trial must preserve the browser origin and its storage until all changes are reconciled.
3. Rehearse on the intended separate HTTPS origin with its actual CORS/auth settings and target browsers. Confirm offline reopen, restoration and rollback there. Do not infer hosted or physical-device compatibility from headless Chromium on loopback.

Android and macOS packaging, first launch from local files and visual parity are separate. This PR changes tests and documentation only.
