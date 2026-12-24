# Offline browser: encrypted Lists WebDAV return interoperability

This is test evidence for the experimental static browser, not a production
deployment, a migration tool or an encryption change to IndexedDB. It covers
only the manual return of selected browser changes to an existing encrypted
format-4 vault (WW6–WW8 in
[specs/sync.md](../../specs/sync.md#offline-browser-candidate-manual-webdav-writes-521)).
Migration, passphrase rotation, browser attachment upload/download UI,
shipping-client changes and hosted-provider acceptance are separate work and are
not in this slice.

## Reproduce

Dependencies: Node 26, Chromium, test-only `playwright-core`, a test-only
WsgiDAV 4.4.1 + cheroot 11.1.2 Python environment, the SHA-256-pinned original
Rust Lists v0.8.10 `lists-web` binary and a short disposable `TMPDIR`.
`web/offline/tests/webdav-product/README.md` shows how the disposable scratch
environment is prepared. Run from the repository root.

Focused protocol checks (only the browser tests need `CHROMIUM` and
`PLAYWRIGHT_PATH`):

```sh
node web/offline/tests/webdav-seal.mjs
node web/offline/tests/browser-return.mjs
node web/offline/tests/webdav-append-encrypted.mjs
CHROMIUM=/path/to/chrome PLAYWRIGHT_PATH=/path/to/playwright-core \
  node web/offline/tests/webdav-read-encrypted.mjs
CHROMIUM=/path/to/chrome PLAYWRIGHT_PATH=/path/to/playwright-core \
  node web/offline/tests/browser-return-encrypted.mjs
CHROMIUM=/path/to/chrome PLAYWRIGHT_PATH=/path/to/playwright-core \
  node web/offline/tests/browser-return-run.mjs
CHROMIUM=/path/to/chrome PLAYWRIGHT_PATH=/path/to/playwright-core \
  WSGIDAV_PYTHON=/path/to/wsgidav-venv/bin/python \
  node web/offline/tests/webdav-read.mjs
```

Loopback product harness (add `NODE` if `node` is not on `PATH`; use a short
disposable `TMPDIR`):

```sh
CHROMIUM=/path/to/chrome \
PLAYWRIGHT_PATH=/path/to/playwright-core \
WSGIDAV_PYTHON=/path/to/wsgidav-venv/bin/python \
LISTS_NATIVE_BIN=/path/to/lists-web \
TMPDIR=/short/disposable/tmp \
  node web/offline/tests/webdav-product/run.mjs --return-sealed

CHROMIUM=/path/to/chrome \
PLAYWRIGHT_PATH=/path/to/playwright-core \
WSGIDAV_PYTHON=/path/to/wsgidav-venv/bin/python \
LISTS_NATIVE_BIN=/path/to/lists-web \
TMPDIR=/short/disposable/tmp \
  node web/offline/tests/webdav-product/run.mjs --return
```

| Command | Evidence |
|---|---|
| `node web/offline/tests/webdav-seal.mjs` | Pure Node codec vectors, original Rust wrapped-key/LSE1/blob-name fixtures, chunk-boundary SHA-256 pairs and pinned Noble vendor bundle. |
| `node web/offline/tests/webdav-read-encrypted.mjs` | Chromium strict and ordinary inventory of the native encrypted fixture; authentication/path fail-closed, raw-wire identity, no writes. |
| `node web/offline/tests/webdav-append-encrypted.mjs` | Loopback sealed append: LSE1 wire bytes, authenticated 412 readback/retry, plaintext/tampered/path collisions, wrong/missing passphrase and format-4 pin refusal. |
| `node web/offline/tests/browser-return-encrypted.mjs` | Real Chromium encrypted preview, fresh confirmation, one sealed conditional append, repeat no-op and S62 format-change refusal. |
| `node web/offline/tests/browser-return-run.mjs` | Real Chromium runner: staged receipt in IndexedDB, dropped reply before/after commit, delayed listing, 201 listing recovery, missing IndexedDB fail-closed, same-path resume and no second PUT. |
| `node web/offline/tests/browser-return.mjs` | Pure return preview/plan checks including identical format-4 preview and fail-closed unsupported formats. |
| `node web/offline/tests/webdav-read.mjs` | Existing Chromium WsgiDAV read regression with the strict source `path` inventory field. |
| `node web/offline/tests/webdav-product/run.mjs --return-sealed` | Native Chromium ↔ WsgiDAV ↔ original Rust product harness: encrypted selected return, dropped reply and resume, untouched blob/Trash oracle and original IDs. |
| `node web/offline/tests/webdav-product/run.mjs --return` | Plaintext format-2 return regression with the same modules. |

Exact local verification used
`CHROMIUM=/opt/hermes/tools/chromium-1254/chrome-linux64/chrome`, Playwright
core and WsgiDAV in the scratch `lists-offline-web` environment, the pinned
binary at `webdav-native-fixture/bin/lists-web`, and a short `TMPDIR` under
that scratch directory; substitute paths from your own disposable setup.

## Observed on disposable loopback data

- Codec and protocol: `webdav-seal.mjs` passed the Rust wrap/unlock, LSE1
  chunk-boundary and HMAC blob-name vectors. Focused encrypted read and append
  tests passed their wrong-passphrase, malformed-header, wrong logical path,
  tampered/cut ciphertext, plaintext collision and format-downgrade refusal
  cases with no fixture mutation.
- Encrypted return (WW8): the native format-4 fixture started at 163 native
  registers; the Rust peer added its synthetic 4096-byte attachment (5 rows) for
  a 168-row baseline, exported version-1 JSON, and later consumed the Chromium
  journal. Preview showed 5 rows (1 conflict on the concurrent title, 2 safe
  updates, 1 skipped attached task and 1 browser-created task) with 0 local IDB
  writes and 0 DAV PUTs. Selecting only the eligible update and creation wrote
  one 655-byte LSE1 journal (`PUT` 201, exact fresh readback, `If-None-Match:
  *`) with 4 task registers and no plaintext. The reply was dropped after the
  commit; after reload the browser verified the retained sealed journal through
  **Resume staged return** with 0 additional PUTs. Native consumption produced
  171 rows: the original task ID kept the native conflicting title and received
  the browser notes, the browser UUID became a simple task (3 new registers),
  and all 166 unrelated registers compared exact, including the native
  attachment rows, the original encrypted blob bytes (SHA-256
  `4e441a3533bb2c10cd5649981d395744213e09a336746b5a3458fee4057205ec`), and the
  non-purged Trash task. The old Rust UI showed the returned data, browser UUID,
  attachment marker and Trash. Repeat preview and sync issued 0 PUTs and a 0/0
  sync; a stale preview was rejected with 0 PUTs.
- Compatibility: the same harness passed `--return` (plaintext 616-byte
  journal, 167 rows from a 164-row baseline, 162 untouched rows matched) and
  `--cutover` (encrypted format-4 inspection without a passphrase failed closed
  after `vault.json` with no writes and an unchanged tree).

## Limits

- Only disposable loopback WsgiDAV 4.4.1 / cheroot 11.1.2 and the pinned
  original Rust v0.8.10 binary are exercised. A hosted WebDAV provider, exact
  reverse-proxy/CORS deployment, HTTPS exposure, concurrent or unsynced writers
  and an administrative vault transition during a write remain outside this
  harness.
- The browser local database is not encrypted. Passphrases and unwrapped keys
  stay ephemeral in memory and are not persisted; a profile that discarded its
  IndexedDB cannot recover a staged receipt.
- The return slice does not provide format-2→format-4 migration, passphrase
  rotation, attachment content upload/download UI, attachment transfer for
  browser-created tasks, or changes to the shipping web route/native apps.
  Native attachment bytes and Trash are verified as untouched oracles only.
- Preview/apply still rely on the WW7 operational rule: pause other writers from
  preview through apply. The conditional create protects the journal filename,
  not arbitrary concurrent task-field changes.
