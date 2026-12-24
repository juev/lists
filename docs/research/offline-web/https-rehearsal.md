# Offline Lists: disposable HTTPS cutover rehearsal (#521)

The candidate is the static `web/offline/` app. The existing Lists client and any working vault stay unchanged. Rehearse with separate origins and throwaway data; a local HTTPS run does not accept a public host, a hosted DAV provider, or a physical device.

**Decision:** the disposable Chromium and Firefox HTTPS rehearsal passed. Do not switch the existing web client: the intended host, provider and target devices still need acceptance. WebKit did not launch on the test host because its GTK/GStreamer/ICU dependencies were missing; Safari was not tested.

## Reproduce

Use the [WebDAV product harness prerequisites](../../../web/offline/tests/webdav-product/README.md), including the SHA-256-pinned Rust Lists v0.8.10 binary and the native restore example. The HTTPS mode needs Linux Chromium or Playwright Firefox, OpenSSL and NSS `certutil` (`libnss3-tools` on Debian); set `OPENSSL` or `CERTUTIL` to an executable path if it is not on `PATH`. A Debian package can be fetched and extracted into scratch without installing it: `apt-get download libnss3-tools` followed by `dpkg-deb -x libnss3-tools_*.deb ./nss-tools`, then export `CERTUTIL="$PWD/nss-tools/usr/bin/certutil"` from that scratch directory.

From the repo root, with the harness prerequisites exported:

```sh
node web/offline/tests/webdav-product/run.mjs --https --prereqs-only
node web/offline/tests/webdav-product/run.mjs --https --return-sealed
node web/offline/tests/webdav-product/run.mjs --https --migration
node web/offline/tests/webdav-product/run.mjs --https --firefox --return-sealed
node web/offline/tests/webdav-product/run.mjs --https --firefox --migration
node web/offline/tests/webdav-product/run.mjs --cutover
node web/offline/tests/cutover-portable.mjs
```

Use the Firefox binary installed by the same Playwright version that runs the harness. On the minimal Debian host, the missing Firefox libraries came from `libcairo-gobject2`, `libgdk-pixbuf-2.0-0`, `libgtk-3-0t64`, `libgtk-3-common`, `libpangocairo-1.0-0` and `libxcursor1`. They were downloaded and extracted into scratch and made available to the test process via `LD_LIBRARY_PATH`, without changing system packages.

The `--https` lanes serve the static app and DAV fault proxy on separate loopback HTTPS origins. The temporary CA is imported only into a disposable NSS profile; certificate errors are not ignored. The original Rust peer and restore helper access the same disposable vault over loopback HTTP, as does the proxy upstream. The fault proxy is test-only, not a deployment requirement. The last two commands are the existing HTTP rollback controls.

## Observed results

Chrome for Testing 158.0.8127.88, Playwright Firefox 159.0, Playwright 1.65.0, WsgiDAV 4.4.1, cheroot 11.1.2 and the original Rust peer v0.8.10:

| Lane | Evidence |
| --- | --- |
| TLS / DAV | Both browsers opened both loopback aliases with the test CA. Chromium rejected a separate certificate with `ERR_CERT_AUTHORITY_INVALID`. Firefox rejected the same HTTPS server before the test CA was added and opened it after adding only that CA to the same disposable profile. The exact app origin could authenticate and read the strong ETag. Bad credentials returned `401`, conditional creation at an existing path returned `412`, and WsgiDAV completed the other origin's preflight with `204` without granting access. The browser sent no PUT. |
| Offline / encrypted return | Offline editing and reload used no DAV requests or network assets; the edit and new UUID survived reload. Firefox can check `/sw.js` outside offline emulation, so the server served no files during this phase and any update check received `503`. Preview made zero local or DAV writes. The browser applied four selected registers in one 655-byte sealed journal even with the response dropped. Rust kept the native conflict, original task ID, browser-created UUID, Trash and all unrelated registers (166 or 172 in the observed runs). Repeat and stale confirmation sent zero PUTs. |
| Attachments | Chromium read the existing 4,096-byte Rust attachment. Rust read the exact 65,791-byte browser upload; reload after the dropped metadata response did not create another journal. |
| Migration / restore | Reloads interrupted the migration before and after the header commit. The same browser binding resumed. Rotation changed only `vault.json`, the old phrase failed, and the native driver restored every original register from an encrypted backup (164 or 170 in the observed runs). Rust also downloaded the 70,000-byte migrated attachment. |
| HTTP control | The original cutover fixture still returned edits under the original IDs and verified the attachment offline. The browser imported 4 eligible tasks and skipped 9 in that fixture. |

## Return and rollback contract

| Data or state | Rehearsal route | Do not assume |
| --- | --- | --- |
| Title and notes on eligible existing tasks; simple browser-created tasks | Sync and pause the Rust writers. Keep the browser origin and profile. Preview against the original format-4 vault, confirm only selected rows, then have original Rust sync and check both original IDs and browser UUIDs. | A conflict is not a failed transfer of unrelated fields. Do not overwrite it or treat a skipped row as transferred. |
| Pending bound edits or a staged return/upload | Retain IndexedDB and the original origin; verify or retry the exact retained operation before abandoning the browser. | Changing the URL, installing the app elsewhere or restoring a native backup does not carry the pending queue. Do not clear the profile after an uncertain reply. |
| Existing attachments and Trash | Leave the original storage intact. Verify the native download bytes and saved registers, and prove restore into a fresh Rust directory. Downloaded browser copies and portable JSON are not a full storage backup. | Attachment upload to a task with an active browser edit binding or pending bound edits is refused. Portable return does not carry attachment edits, deletes, list changes or Trash. |
| Skipped or noneditable tasks; unsupported edits | Keep these in native Lists. Inventory skipped rows before the pilot and record how affected work is handled. | The experimental browser is not a substitute for every workflow of the shipping client. |
| Portable JSON | Keep as a separate artifact when useful. A restored native snapshot brings back the original state, not browser-only edits. | Native import of the browser export creates copies with derived IDs, trims outer note whitespace and drops attachment metadata; it is not an in-place rollback. |

The real Chromium/Rust v0.8.10 `cutover-portable.mjs` lane reconfirmed that restoring the untouched native state preserved the original IDs, Trash and attachment bytes but did not include browser-only edits. Native import created remapped copies alongside the originals; importing the same file a second time did not remove those copies. See [the JSON rehearsal](cutover-portable-rollback.md) for the original procedure.

## Gate before a pilot

On the intended separate HTTPS origin and DAV endpoint, repeat the same checks with the actual authentication and exact allowed origin. Verify TLS trust, CORS `Authorization`/`Depth`/conditional headers and exposed strong ETags, browser reload offline, lost-response recovery, Rust return without duplicate records, and tested restore of a separate backup. Check the actual target browsers and relevant devices rather than inferring their behavior from Chromium, loopback or browser emulation. Keep existing routes and vaults untouched during that evaluation.
