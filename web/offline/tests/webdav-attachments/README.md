# Real Chromium <-> WsgiDAV <-> original Rust attachment acceptance (WW5)

Test-only harness for verified read-only WebDAV attachment download. It drives
the actual `web/offline` attachment panel and its IndexedDB local-copy cache;
no product runtime patch, test mode or remote account is used. The fixture,
pinned Rust binary, disposable loopback WsgiDAV server and loopback proxy are
all local and removed after the run.

## Prerequisites

Install the test-only tools in a short disposable `TMPDIR`:

```sh
SCRATCH=/short/disposable/scratch
python3 -m venv "$SCRATCH/wsgidav-venv"
"$SCRATCH/wsgidav-venv/bin/pip" install 'wsgidav==4.4.1' 'cheroot==11.1.2'
npm install --prefix "$SCRATCH/pw" --no-audit --no-fund playwright-core@1.65.0
```

Run from the repository root:

```sh
CHROMIUM=/path/to/chrome \
PLAYWRIGHT_PATH="$SCRATCH/pw/node_modules/playwright-core" \
WSGIDAV_PYTHON="$SCRATCH/wsgidav-venv/bin/python" \
NODE=/path/to/node \
LISTS_NATIVE_BIN=/path/to/lists-web \
TMPDIR="$SCRATCH" \
  timeout 120 node web/offline/tests/webdav-attachments/run.mjs
```

Add `--prereqs-only` to stop after the independent controls. `LISTS_NATIVE_BIN`
must be the Linux amd64 Lists v0.8.10 `lists-web` binary pinned by
`binarySha256`/`binarySize` in `run.mjs`. Defaults resolve the usual Chromium,
Node, Python and Playwright locations; explicit environment variables are
recommended. A run takes about 10–15 seconds.

## What it proves

### Prerequisites (no product UI)

- Verifies the checked-in fixture manifest, format-2 vault header and 159-row
  native oracle, plus the pinned Rust v0.8.10 binary size/SHA-256.
- Starts the pinned Rust client with fresh disposable state against a
  disposable loopback WsgiDAV root, pulls the fixture, uploads a deterministic
  4096-byte synthetic attachment to the Home task through the client's own
  `POST /api/upload`, and syncs it. Verifies the Rust-written SQLite attachment
  fields and journal reference the attachment, and that the server blob path
  `lists/blobs/<prefix>/<sha256>` contains the exact Rust bytes and hash.
- Copies that Rust-originated vault read-only into per-scenario roots.
- Runs real Chromium through the harness proxy to WsgiDAV and confirms the
  proxy delivers the exact Rust bytes, a 404 for a missing blob, equal-length
  corrupted bytes, and an interrupted partial body that rejects the fetch.
  The proxy records every browser request and never mutates the vault.

### Product phase (actual app UI)

- Opens `http://127.0.0.1:<app>/` in Chromium with the real service worker,
  opens `details.webdav-attachment-panel` ("WebDAV attachments"), inspects the
  disposable vault with synthetic credentials, selects Home, and confirms the
  one Rust-originated attachment is listed with its name, byte count, task
  title, SHA-256 and explicit Download control.
- **Verified**: clicks Download in the real UI; the browser GETs the blob from
  the proxy, the panel reports `Downloaded and verified …`, shows the
  `Verified local copy` badge and lists the local copy. The `webdavAttachments`
  IndexedDB record contains the exact Rust bytes (4096 bytes, expected SHA-256,
  native task/attachment metadata) and no credentials. Remote vault tree is
  byte-identical; all browser DAV methods are read-only (`GET`/`HEAD`/`OPTIONS`/
  `PROPFIND`), with no `PUT`/`DELETE`/`MOVE`/`POST`.
- **Offline after reload + restart**: sets the context offline and reloads the
  app with zero app or DAV requests, then closes the page and reopens the app
  offline in a new page. The panel lists the verified local copy with cleared
  credential inputs. `Open local copy` completes (`Opened local copy …` and a
  popup) and `Download local copy` produces the exact Rust bytes offline. The
  only permitted new-page app request is the browser's own `/sw.js` update
  check; no DAV request occurs and the remote tree is unchanged.
- **Missing / corrupted / interrupted**: for each, a fresh browser context
  inspects/selects the Rust vault, then the proxy injects the fault on the
  blob GET when Download is clicked. The real panel shows `Download failed: …`
  (missing blob, SHA-256 mismatch, network/CORS interruption), shows no verified
  badge, adds no local copy, leaves `webdavAttachments` empty, never marks the
  attachment available, and leaves the remote vault byte-identical. Proxy
  records confirm the injected fault and read-only browser methods.

## Limits

- Loopback WsgiDAV 4.4.1 / cheroot 11.1.2 only; hosted providers, redirects,
  authentication challenges, concurrent administrative vault transitions,
  oversized-file UI limits and physical devices are outside this harness.
- All attachment content is synthetic and generated locally; no remote user
  data, account or production endpoint is touched.
- This is a test-only harness (`web/offline/tests/webdav-attachments/`); it does
  not change product routing, native behavior or the existing web client.
