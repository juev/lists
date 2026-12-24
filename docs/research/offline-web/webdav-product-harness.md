# WebDAV product acceptance harness (WW1–WW4)

The integration harness lives in
[`web/offline/tests/webdav-product/`](../../../web/offline/tests/webdav-product/README.md)
with entrypoint `run.mjs`.

## Readiness

- **Isolated prerequisites PASS** and **full product acceptance GREEN** on the
  wired worktree (about 20 seconds; bounded `timeout 90`–`120` is enough):
  lost response after exact commit, reload/revisit of the same IndexedDB,
  ordinary delivered `201`, equal-length mismatch without overwrite, two
  same-context pages with serialized sync, original Rust pull/push round trip,
  preservation of the other 157 native registers, and no extra writes.
- Exact command:

```sh
CHROMIUM=/path/to/chrome \
PLAYWRIGHT_PATH="$SCRATCH/pw/node_modules/playwright-core" \
WSGIDAV_PYTHON="$SCRATCH/wsgidav-venv/bin/python" \
NODE=/path/to/node \
LISTS_NATIVE_BIN=/path/to/lists-web \
TMPDIR="$SCRATCH" \
  timeout 120 node web/offline/tests/webdav-product/run.mjs
```

If the app panel/coordinator is absent, prerequisites still pass and the
product phase fails explicitly `PRODUCT RED [ui-not-wired]` with DOM evidence.

No runtime/product file, production route, native client, existing probe or
fixture was modified by this harness; only new files under
`web/offline/tests/webdav-product/` and this note were added.
