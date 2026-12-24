# WebDAV attachment acceptance harness (WW5)

The reproducible harness lives in
[`web/offline/tests/webdav-attachments/`](../../../web/offline/tests/webdav-attachments/README.md)
with entrypoint `run.mjs`.

## Result

- **PASS on the wired worktree** in about 10–15 seconds (bounded `timeout 120`):
  the pinned Rust Lists v0.8.10 client uploads a 4096-byte synthetic attachment
  into a disposable loopback WsgiDAV vault; the actual `web/offline` attachment
  panel and IndexedDB cache then verify and download it in Chromium, reopen the
  verified local copy offline after reload/restart, and refuse missing,
  same-length corrupted and interrupted blobs without committing bytes or
  marking them available.
- The browser phase issues only read DAV methods and leaves every remote vault
  file byte-identical. No password appears in IndexedDB, localStorage,
  sessionStorage, cookies or Cache Storage; the reloaded offline panel clears
  its credential inputs.
- Exact command:

```sh
CHROMIUM=/path/to/chrome \
PLAYWRIGHT_PATH="$SCRATCH/pw/node_modules/playwright-core" \
WSGIDAV_PYTHON="$SCRATCH/wsgidav-venv/bin/python" \
NODE=/path/to/node \
LISTS_NATIVE_BIN=/path/to/lists-web \
TMPDIR="$SCRATCH" \
  timeout 120 node web/offline/tests/webdav-attachments/run.mjs
```

`--prereqs-only` runs the independent fixture, pinned-binary, Rust-upload and
Chromium proxy-injection controls without the product phase. If the attachment
panel/cache is absent, the product phase fails explicitly
`PRODUCT RED [attachment-ui-not-wired]` with DOM evidence.

## Scope and limits

- The Rust-originated blob is produced on a disposable loopback vault by the
  pinned original client; no user data, hosted account or production endpoint
  is used.
- Only WsgiDAV 4.4.1 / cheroot 11.1.2 loopback and synthetic bytes are covered.
  Hosted providers, authentication challenges, redirects, concurrent
  administrative vault transitions, oversized UI limits and physical devices
  remain outside this harness.
- The offline new-page restart may make the browser's internal `/sw.js` update
  check; zero DAV requests occur. The same-page offline reload asserts zero app
  and DAV requests. `Open local copy` completes and opens a popup; exact bytes
  are verified through the stored record and the offline local download.
- No runtime/product file, production route or native client was modified by
  this harness; only new files under `web/offline/tests/webdav-attachments/`
  and this note were added.
