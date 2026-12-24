# Real Chromium ↔ WsgiDAV ↔ original Rust WebDAV product acceptance

Test-only harness for the manual WebDAV write slice (`WW1–WW4`). It runs against
the actual `web/offline` app and the real product modules; it does not patch or
enable any test-only mode in the product.

## Current readiness

- **Prerequisites: PASS.** It verifies the pinned checked-in fixture (manifest,
  format-2 vault header, 159-row oracle), the pinned original Rust `lists`
  v0.8.10 binary (size + SHA-256), runs the existing unchanged
  `docs/research/offline-web/webdav-append/probe.py`, and exercises real
  Chromium → harness proxy → real WsgiDAV network-failure injection: a PUT
  commits exact bytes, the harness truncates/aborts the response, the browser
  sees a network error, the conditional retry gets `412`, and a fresh `GET`
  readback returns the exact bytes under exact-origin CORS.
- **Product phase: GREEN on the wired worktree.** Against the actual app panel
  and `webdav-run.mjs` coordinator, the full suite passes lost-response recovery,
  reload/revisit of the same IndexedDB, ordinary delivered `201`, equal-length
  mismatch without overwrite, two same-context pages with serialized sync, and
  the original Rust pull/push round trip. It takes about 20 seconds on the
  development host, so a 90–120 second bounded deadline is ample. If the panel
  wiring is absent, the harness still verifies prerequisites and fails with
  `PRODUCT RED [ui-not-wired]` plus DOM evidence rather than pretending green.

## Run

Use Node 26, Chromium, a test-only WsgiDAV/cheroot Python environment, and
test-only `playwright-core`. Use a short disposable `TMPDIR` so Chromium's
socket path stays short.

```sh
SCRATCH=/short/disposable/scratch
python3 -m venv "$SCRATCH/wsgidav-venv"
"$SCRATCH/wsgidav-venv/bin/pip" install 'wsgidav==4.4.1' 'cheroot==11.1.2'
npm install --prefix "$SCRATCH/pw" --no-audit --no-fund playwright-core@1.65.0

CHROMIUM=/path/to/chrome \
PLAYWRIGHT_PATH="$SCRATCH/pw/node_modules/playwright-core" \
WSGIDAV_PYTHON="$SCRATCH/wsgidav-venv/bin/python" \
NODE=/path/to/node \
LISTS_NATIVE_BIN=/path/to/lists-web \
TMPDIR="$SCRATCH" \
  node web/offline/tests/webdav-product/run.mjs --prereqs-only
```

Drop `--prereqs-only` for the full product acceptance run. On the wired worktree
the full run passes in about 20 seconds; a bounded `timeout 90`–`120` is enough.
Without panel wiring it exits `1` with `PRODUCT RED [ui-not-wired]` and DOM
evidence after the prerequisites pass.

Environment:

- `LISTS_NATIVE_BIN` required: Linux amd64 Lists v0.8.10 `lists-web` binary
  pinned by `binarySha256`/`binarySize` in `run.mjs` (same pin as the fixture
  manifest and existing probe).
- `WSGIDAV_PYTHON` required to import `wsgidav==4.4.1` and `cheroot==11.1.2`;
  `PYTHON` (default `python3`) starts the unchanged append probe and is
  re-executed under `WSGIDAV_PYTHON`.
- `CHROMIUM`, `PLAYWRIGHT_PATH`, `NODE` select the browser, Playwright and Node
  executable. Defaults try the usual system names/PATH.
- The fixture is fixed to `web/offline/tests/fixtures/webdav/` and verified
  before and after every run; no remote endpoint or fixture override exists.
  All WsgiDAV/app/native state lives in disposable loopback temp directories
  and is removed at the end.

## Product controls (run after the panel/coordinator is wired)

The product phase expects the actual app to expose `details.webdav-panel`
from `web/offline/webdav-panel.mjs` (mounted in the app; current selectors:
`.webdav-endpoint`, `.webdav-username`, `.webdav-password`,
`button.webdav-inspect`, `select.webdav-list`, `button.webdav-confirm`) and a
coordinator that:

1. On inspection reads the vault and offers the native list id Home
   (`01a2a4ce-fe89-7480-b50d-ce2b59ab569a`).
2. On first confirmation binds that list to a fresh local list, imports its
   eligible tasks and leaves no pending batch.
3. Records local title/notes edits in the same task transaction as the
   immutable `webdavOutbox` batch and advances the binding clock/sequence.
4. On manual confirmation appends the oldest pending batch with the product
   `webdav-append.mjs` path, acknowledges only after exact fresh readback and
   keeps failures/losses pending. Reload clears the panel credential inputs,
   so the harness re-opens the panel and re-enters the synthetic credentials
   before the next manual pass.

Scenarios:

- **Lost response after exact commit** (`/loss/`): edit title+notes; verify
  exact IndexedDB outbox bytes, reload and close/reopen the same context with
  the same IndexedDB; arm a harness proxy drop so WsgiDAV commits `201` then the
  response is lost; verify pending and remote exact bytes; retry gets `412` +
  fresh exact `GET` readback + second pinned-vault check; repeat manual sync is
  a no-op (`GET/PROPFIND/OPTIONS` only, no `PUT`, no extra files).
- **Ordinary delivered condition** (`/ordinary/`): same edit path with a
  delivered `201`, exact readback, acknowledgement, reload persistence and
  repeat no-op.
- **Equal-length byte mismatch** (`/mismatch/`): seed a same-length different
  byte object at the pending path; the coordinator refuses the foreign
  collision (or, if an append is attempted, it gets `412` plus a differing
  readback), the batch stays pending and the remote bytes are never
  overwritten.
- **Two same-context pages** (`/tabs/`): shared IndexedDB across two pages,
  title edit in tab A and notes edit in tab B produce distinct sequential
  batches with one device; while tab A's first PUT response is held after
  upstream commit, tab B must refuse immediately as busy rather than queue a
  second sync or issue a duplicate PUT. The two batches are acknowledged
  exactly once.
- **Original Rust round trip** (`/loss/`): fresh native v0.8.10 state pulls the
  browser journal, verifies the target title/notes and that the other 157
  registers equal the oracle unchanged; native sets title+notes, pushes one
  journal, repeat sync is a `0/0` no-op; a fresh browser context binds/imports
  the list through the real panel, sees the native reply and its production
  reader matches all 159 native SQLite registers.
- **No extra writes/credentials**: every browser `PUT` is conditional
  (`If-None-Match: *`), exact-origin, correct content type, exact pending body
  hash and under `lists/log/<device>-<seq>.jsonl`; remote tree diffs contain
  only the expected immutable log additions; repeat syncs issue no `PUT`;
  passwords are absent from IndexedDB, local/session storage, cookies and Cache
  Storage.

## Limits

- This harness does not modify runtime code or add a product test mode. If the
  app panel/coordinator is removed, it fails RED by design rather than faking a
  coordinator.
- Only loopback WsgiDAV 4.4.1 / cheroot 11.1.2 is exercised; hosted providers,
  concurrent administrative vault transitions, auth challenges, redirects and
  physical devices remain outside this harness.
- Native writes (sequence-zero snapshot/marker, backup and its own journal) are
  expected after the browser phase and are compared separately; the browser
  phase itself is append-only.

## Cutover/rollback lane

`--cutover` runs a test-only isolated static cutover rehearsal with the pinned
original Rust v0.8.10 client and Chromium. Rust pulls the fixture into a
disposable WsgiDAV vault, attaches a synthetic 4096-byte blob to attached task
B (`Renew car insurance`), and keeps its server/DB running. The actual
`web/offline` app on its own static origin binds Home, skips B with reason
`attachments`, downloads/verifies B's blob through the real attachment panel,
reopens offline with zero app/DAV requests and hashes the stored and saved
bytes, then edits distinct eligible task A (the original task ID) and appends
one conditional journal. The same Rust process pulls the journal, compares all
untouched registers (including the old attachment metadata and Trash task),
and the old web UI served by that binary shows task A, B's attachment bytes and
the Trash task. A separate format-4 encrypted vault copy is refused without
writes. No product route, backend or stylesheet is changed.

```sh
CHROMIUM=/path/to/chrome \
PLAYWRIGHT_PATH="$SCRATCH/pw/node_modules/playwright-core" \
WSGIDAV_PYTHON="$SCRATCH/wsgidav-venv/bin/python" \
NODE=/path/to/node \
LISTS_NATIVE_BIN=/path/to/lists-web \
TMPDIR="$SCRATCH/short-tmp" \
  timeout 180 node web/offline/tests/webdav-product/run.mjs --cutover
```

Measured on Node v26.12.0 / Chromium 1254 with the pinned binary: 159 oracle
rows, Rust upload adds 5 attachment rows (164 rows total), 23 native tasks and
2 attachment records. Candidate projection: 4 eligible tasks, 9 skipped
(task B reason `attachments`), 4 imported sidecars, 1 outbox record, 1 ack,
1 conditional `PUT` (368 bytes). Attachment blob 4096 bytes SHA-256
`4e441a3533bb2c10cd5649981d395744213e09a336746b5a3458fee4057205ec` matched
before offline, in IndexedDB offline, in the offline saved download, in the
old Rust DB and through the old web UI; offline reopen made 0 DAV/app requests.
Native consume pulled 2 / pushed 0; 162 untouched rows matched. Encrypted
format-4 inspection without a vault passphrase failed closed after `vault.json`,
with 0 writes and an unchanged tree.

## Browser return lane (WW6–WW7)

Use the same command below with `--return-sealed` for WW8. That lane starts
from a disposable copy of the pinned Rust-generated format-4 fixture. The
pinned Rust binary opens them, writes encrypted changes and attachment bytes,
exports the baseline, and consumes the journal written from the Chromium UI.
The test drops the reply after the browser's LSE1 journal PUT commits,
reloads, and verifies the retained journal through the resume button without
another PUT. It authenticates and parses the journal, verifies that only
selected registers landed, and compares the native conflict, original and
browser-generated IDs, untouched registers, Trash, and original encrypted
blob. Repeat and stale previews issue zero PUTs. Chromium also downloads the
native attachment and uploads a new multi-chunk attachment, then a fresh Rust
client downloads its exact bytes. See the migration lane for rotation and
backup restoration.

## Format-4 migration and rotation lane (WW9)

Use the same loopback dependencies and binary pin as above. Build the restore
peer from the repository's original Rust core, then run the separate lane:

```sh
cargo build --locked --manifest-path core/Cargo.toml --example webdav_backup_restore
LISTS_BACKUP_RESTORE_BIN="$PWD/core/target/debug/examples/webdav_backup_restore" \
  node web/offline/tests/webdav-product/run.mjs --migration
```

Rust adds a 70,000-byte attachment and generates a plaintext storage backup.
After Rust stops, Chromium binds a browser list and uses the administration
panel to preview without writes and start migration. It reloads first with a
sealed snapshot staged under the format-2 header, then again with the format-4
header already committed but its PUT reply withheld. Ordinary sync is blocked
while recovery is pending. The panel resumes with the same IndexedDB, removes
the verified clear originals and re-pins the same bound list. It then rotates
the passphrase with a dropped reply. The old phrase is rejected, the browser
verifies its binding with the new phrase, and the entire remote file tree
except `vault.json` is byte-identical across rotation.
A fresh Rust client reads the same registers (including Trash) and saves the
exact attachment bytes; the restore peer opens the new native encrypted
storage backup and compares its restored registers. Old plaintext backups are
removed per S61, not converted. The lane uses disposable data only and does
not exercise concurrent native writers or hosted WebDAV implementations.

## Plaintext browser return lane (continued)

`--return` drives the manual return of selected browser trial changes into an
existing plaintext format-2 WebDAV vault. It uses the same pinned fixture,
WsgiDAV/cheroot, real Chromium and original Rust v0.8.10 binary, with
disposable loopback state only. No runtime product code is patched.

```sh
CHROMIUM=/path/to/chrome \
PLAYWRIGHT_PATH="$SCRATCH/pw/node_modules/playwright-core" \
WSGIDAV_PYTHON="$SCRATCH/wsgidav-venv/bin/python" \
NODE=/path/to/node \
LISTS_NATIVE_BIN=/path/to/lists-web \
TMPDIR="$SCRATCH/short-tmp" \
  timeout 180 node web/offline/tests/webdav-product/run.mjs --return
```

Flow and assertions:

1. **Native baseline export.** Rust pulls the fixture, uploads a synthetic
   4096-byte attachment to task B (`Renew car insurance`), pushes one journal
   and exports version-1 JSON from the same disposable vault. Trash is absent
   from the export; attachment metadata is present. Chromium imports that exact
   export into a fresh offline candidate and saves it as `returnBase`.
2. **Offline browser edits.** With the context offline, the real UI edits
   title+notes on simple eligible task A (`Call electrician about outlets`),
   notes on simple eligible task D (`Pay electricity bill`, later left
   deselected), title on attached task B (must be skipped), and creates a
   browser-only UUIDv4 task in list Home. Offline edits make 0 DAV/app requests
   and do not touch the vault.
3. **Concurrent Rust conflict before preview.** The running Rust server makes a
   divergent `setTitle` on task A's title and syncs. Preview reads the current
   vault without writes and shows: `conflict` for A/title (no checkbox),
   `update` for A/notes and D/notes (checkboxes), `create` for the browser
   UUID, and `skipped` for attached B (`ineligible:attachments`, no checkbox).
   Preview makes 0 local IDB writes, 0 DAV PUTs and stores no password.
4. **Selected conditional return.** Only A/notes and the browser-created task
   are selected; D stays unchecked. Apply appends one conditional
   `lists/log/<device>-0000000001.jsonl` (`If-None-Match: *`, exact bytes,
   fresh GET readback) containing only the selected task registers; no list,
   filter, attachment, Trash, deletion or unselected/conflicting change is
   written. The original Rust process consumes the journal: the native
   concurrent title survives, the selected notes change lands under the
   original task ID, the browser UUID exists in native SQLite as a simple task
   in Home, and all other registers (attachment metadata including five rows
   for the Rust upload, Trash, deselected D and skipped B) compare exact to the
   baseline. The blob bytes/SHA-256 stay unchanged. The old Rust web UI shows
   the original task ID with its conflicting title and returned notes, the
   browser-created task under its browser UUID, B's attachment marker and the
   Trash task.
5. **Repeat and stale preview.** A repeat preview offers no update/create for
   already-returned rows, issues 0 PUTs, and a repeat native sync pulls/pushes
   0 without duplicating the created task. A preview left open while Rust
   changes D's notes is rejected as stale with 0 PUTs; a fresh preview then
   shows D/notes as a non-selectable conflict.

The injected lost-response PUT path is covered separately by the low-level
`web/offline/tests/browser-return-run.mjs` checks, so this lane keeps one
disposable Chromium/Rust world.

Measured on Node v26.12.0 / Chromium 1254 with the pinned binary: baseline
164 native rows (159 oracle + 5 attachment rows); preview 5 rows (conflict,
update, skipped, update, create) with 0 local/DAV writes; selected apply wrote
one 616-byte journal SHA-256 recorded in `RETURN SUMMARY`, 1 conditional PUT;
native consumed to 167 rows (164 + 3 created-task registers), 162 untouched
rows compared exact, created ID is a real UUIDv4, blob SHA-256
`4e441a3533bb2c10cd5649981d395744213e09a336746b5a3458fee4057205ec` unchanged;
repeat preview 0 PUTs and 0/0 sync; stale apply rejected with 0 PUTs.
The Rust server has its own two-second background sync thread, so the explicit
post-return `sync` call may report `pulled: 0` after that thread has already
consumed the journal; the harness verifies the resulting SQLite rows either
way. The harness keeps `RETURN SUMMARY` JSON (and a final `PASS return
acceptance` line) for exact hashes/IDs of each run.

Limits: only disposable loopback WsgiDAV 4.4.1/cheroot 11.1.2 and the pinned
Rust v0.8.10 binary are exercised; hosted providers, concurrent administrative
vault transitions, unsynced peers, encryption/migration, mobile/native browser
variants and real-device offline behavior remain outside this lane. The low-level
return runner test injects one dropped response; other uncertain-response cases
(timeout, 412 after partial write, repeated failures) are not separately injected.
