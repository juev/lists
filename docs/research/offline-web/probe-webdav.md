# Real Chromium-to-WsgiDAV read-only Lists vault preview

`web/offline/webdav-read.mjs` is a bounded, read-only browser module for an
existing unencrypted Lists **format-2** vault. The experiment runs Chromium
directly against a disposable **WsgiDAV 4.4.1** server on loopback with
WsgiDAV's own `Cors` middleware configured for the exact app origin. There is
no Lists backend or proxy in the request path. A test-only WSGI recorder wraps
the WsgiDAV app to capture each request method, path, origin and response CORS
headers; it does not terminate, rewrite or forward requests.

Test inputs come from the checked-in audited fixture subset under
`web/offline/tests/fixtures/webdav/`; the default test needs no scratch fixture,
SQLite file, binary or credentials. The optional `WEBDAV_NATIVE_FIXTURE` check
cross-checks the original scratch artifacts when available. All inputs are
hashed and never modified; negative controls run on disposable copies served
read-only by WsgiDAV. WsgiDAV, cheroot and Playwright are test-only,
loopback-only dependencies; the credentials (`probe` / synthetic password) are
ephemeral and never stored.

## Reproduce

```sh
SCRATCH=/path/to/disposable-scratch
python3 -m venv "$SCRATCH/wsgidav-venv"
"$SCRATCH/wsgidav-venv/bin/pip" install 'wsgidav==4.4.1' 'cheroot==11.1.2'
npm install --prefix "$SCRATCH/pw" --no-audit --no-fund playwright-core@1.65.0

PLAYWRIGHT_PATH="$SCRATCH/pw/node_modules/playwright-core" \
CHROMIUM=/path/to/chrome \
WSGIDAV_PYTHON="$SCRATCH/wsgidav-venv/bin/python" \
  node web/offline/tests/webdav-read.mjs
```

`CHROMIUM` selects the browser binary; otherwise the test checks the usual
system names (`/usr/bin/chromium`, `/usr/bin/chromium-browser`,
`/usr/bin/google-chrome`). `PLAYWRIGHT_PATH` may be omitted when
`playwright-core` resolves from the current Node installation.
`WSGIDAV_PYTHON` defaults to `python3`; it must be able to import `wsgidav`
and `cheroot`. `WEBDAV_FIXTURE` can point at another copy of the checked-in
fixture layout (defaults to `web/offline/tests/fixtures/webdav/`).

Optional native-original verification uses the existing scratch fixture:

```sh
WEBDAV_NATIVE_FIXTURE=/path/to/scratch/webdav-native-fixture/fixture \
PLAYWRIGHT_PATH="$SCRATCH/pw/node_modules/playwright-core" \
CHROMIUM=/path/to/chrome \
WSGIDAV_PYTHON="$SCRATCH/wsgidav-venv/bin/python" \
  node web/offline/tests/webdav-read.mjs
```

The test binds only loopback, creates its own app and WsgiDAV ports, cleans
temporary directories in `finally`, and checks the fixture manifest before and
after.

Recorded run: Node `v26.12.0`, Chromium `158.0.8127.88`, Python `3.14.9`,
WsgiDAV `4.4.1`, cheroot `11.1.2`. Both the default self-contained run and the
run with `WEBDAV_NATIVE_FIXTURE` passed.

## Checked-in fixture and provenance

`web/offline/tests/fixtures/webdav/` contains only the audited small
Rust-generated journal payload and its projected oracle:

| Path | Bytes | Role |
| --- | ---: | --- |
| `vault/lists/vault.json` | 59 | native format-2 vault header |
| `vault/lists/snap/1472e9d06223-0000000001.jsonl` | 2722 | native gzip snapshot `#1` (148 changes, `covers` seq 1) |
| `vault/lists/log/1472e9d06223-0000000001.snap` | 0 | native snapshot marker |
| `vault/lists/log/1472e9d06223-0000000002.jsonl` | 2014 | native uncompressed tail log `#2` (15 changes) |
| `oracle-fields.json` | 17395 | compact canonical JSON rows `[kind,id,field,value,stamp]`, 159 rows sorted by key, values parsed from the pinned SQLite `fields` table |
| `manifest.json` | — | file sizes/SHA-256 and provenance digests |

`manifest.json` also records the native source provenance from the scratch
fixture: Lists `0.8.10` / `ghcr.io/juev/lists`, tag commit, manifest digest,
binary hash/size, generation time, initial/tail sync push counts, vault id,
snapshot/tail sizes, `oracle-lists.sqlite` SHA-256, and the SHA-256 digests of
the native `vault-tree.json` and `provenance.json`. No SQLite database, app
state, blobs, backups, encryption key, binaries or credentials are checked in.

Transparent recipe from the pinned native fixture (paths supplied by the
operator; no default machine path):

```sh
NATIVE=/path/to/webdav-native-fixture/fixture
FIX=web/offline/tests/fixtures/webdav
mkdir -p "$FIX/vault/lists/snap" "$FIX/vault/lists/log"
cp "$NATIVE/vault/lists/vault.json" "$FIX/vault/lists/vault.json"
cp "$NATIVE/vault/lists/snap/1472e9d06223-0000000001.jsonl" \
   "$FIX/vault/lists/snap/1472e9d06223-0000000001.jsonl"
cp "$NATIVE/vault/lists/log/1472e9d06223-0000000001.snap" \
   "$FIX/vault/lists/log/1472e9d06223-0000000001.snap"
cp "$NATIVE/vault/lists/log/1472e9d06223-0000000002.jsonl" \
   "$FIX/vault/lists/log/1472e9d06223-0000000002.jsonl"
python3 - "$NATIVE/oracle-lists.sqlite" "$FIX/oracle-fields.json" <<'PY'
import json, sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
rows = [[k, i, f, json.loads(v), t] for k, i, f, v, t in db.execute(
    "SELECT kind,id,field,value,stamp FROM fields")]
rows.sort(key=lambda r: (r[0], r[1], r[2]))
with open(sys.argv[2], "w", encoding="utf-8", newline="\n") as out:
    out.write(json.dumps(rows, ensure_ascii=False, separators=(",", ":")) + "\n")
PY
sha256sum "$NATIVE/oracle-lists.sqlite" "$NATIVE/vault-tree.json" "$NATIVE/provenance.json"
```

The last hashes must match `manifest.json` provenance fields; `manifest.json`
file entries are the size/SHA-256 of the copied payload and oracle. The test
verifies every manifest file, the exact `vault/` tree, and the canonical oracle
format. With `WEBDAV_NATIVE_FIXTURE`, it additionally verifies the native
`vault-tree.json`, `provenance.json` and `oracle-lists.sqlite` digests, compares
the retained native journal files byte-for-byte with the checked-in payload,
and re-projects the SQLite `fields` table in read-only mode to equal the
checked-in oracle.

## Supported vault-reading contract

- **Scope: current unencrypted format-2 vault only.** The module reads
  `lists/vault.json`, requires `format === 2` and a non-empty identifier, and
  returns the raw register `Map` plus applied-file/cursor metadata. Format `4`
  fails with `encrypted-vault`; format `1`, `3` or any other format fails with
  `unsupported-vault`. In both cases only `vault.json` was read (plus its CORS
  preflight) — no log/snap listing or file read.
- **Listings are read-only and path-confined.** Depth-1 `PROPFIND` is issued
  for `lists/log/`, `lists/snap/`, `lists/v1/log/` and `lists/v1/snap/`.
  Missing directories (`404`) are treated as empty. Every `207` response must
  contain a successful collection response for the requested href with a
  `DAV:collection` resourcetype; a missing response, empty/incompatible
  resourcetype, or collection-level `401`/`403` fails (`invalid-listing`,
  `unauthorized` or `forbidden`). Listing hrefs must remain on the endpoint
  origin, inside the requested collection, as direct children with no
  traversal/control characters. All derived URLs stay under the user-chosen
  endpoint path prefix. Redirects are blocked with `redirect: "error"`.
- **Legacy journals fail closed.** If `lists/v1/log/` or `lists/v1/snap/`
  contains any recognized journal entry (`<device>-<10 digits>.jsonl` or
  `.snap`), the module fails with `migration-needed` without fetching legacy
  bytes, skipping the files or merging stale legacy state. A legacy collection
  listing that answers `207` with a collection-level `403` also fails instead of
  looking empty. The current vault is never read from `lists/v1/`.
- **Snapshot and tail merge.** For each device, the latest snapshot is fetched
  and decoded, then contiguous log files from the resulting cursor are fetched
  in increasing sequence order. Missing intermediate files fail with `gap`;
  registers merge by maximum canonical HLC stamp per `(kind, id, field)`. A
  snapshot's own `covers[device]` entry cannot advance its cursor past its
  filename/header `seq`: the reader ignores that self entry and sets the cursor
  from `seq`, matching Rust pull. A plain (uncompressed) snapshot is accepted
  only when its header is `v=1` (S46 format-1 snapshot remaining in a format-2
  vault); a plain `v=2` snapshot fails `corrupt-batch`, while gzip snapshots
  still require a complete valid gzip stream. Batch headers must have `v` in
  `1..2` (matching Rust `core/src/sync/mod.rs::decode`, which accepts
  `v <= FORMAT = 2`), matching `device`/`seq`, exact `count`, strict LF lines,
  valid UTF-8, canonical HLC stamps and valid register keys; failures are
  `corrupt-batch` or `unsupported-batch`. JSON headers/change lines are parsed
  with a token scan that rejects duplicate keys before `JSON.parse` validates the document,
  so conflicting duplicate `count` (or any other duplicate key) never advances
  state. Rust serde rejects duplicate fields on struct headers/changes; for
  nested `v` objects `serde_json::Value` can accept last-wins duplicates, so
  this preview explicitly adds fail-closed rejection of duplicate keys
  everywhere in batch JSON. A partial merge is never returned as complete.
  Batch `v=1` decoding compatibility is kept only because that Rust `decode`
  accepts it; there is no format-1 vault support claim.
- **No writes.** The module sends only `GET`, `PROPFIND` (with `Depth: 1` and a
  fixed XML body) and browser-generated `OPTIONS` preflights. It never sends
  `PUT`, `MKCOL`, `MOVE`, `DELETE`, `PROPPATCH` or `LOCK`, and uses no storage,
  service worker, backend or proxy.

## WsgiDAV configuration used in the test

WsgiDAV's stable configuration page lists the built-in `Cors` middleware
(`https://wsgidav.readthedocs.io/en/stable/user_guide_configure.html`). The
test harness configures it for one exact app origin:

```python
config = {
    "host": "127.0.0.1",
    "port": port,
    "provider_mapping": {"/": FilesystemProvider(root, readonly=True)},
    "http_authenticator": {
        "accept_basic": True, "accept_digest": False, "default_to_digest": False,
    },
    "simple_dc": {"user_mapping": {"*": {"probe": {"password": "dummy-secret-521"}}}},
    "cors": {
        "allow_origin": app_origin,  # exact http://localhost:<app-port>, not "*"
        "allow_methods": ["GET", "PROPFIND", "OPTIONS"],
        "allow_headers": ["Depth", "Content-Type", "Authorization"],
        "expose_headers": ["DAV", "ETag"],
        "max_age": 0,
    },
    "dir_browser": {"enable": False},
}
```

Only `OPTIONS` preflights, `PROPFIND` listings and `GET` reads are allowed by
the client and observed from Chromium.

## Observed results

| Check | Observed in Chromium against WsgiDAV 4.4.1 |
| --- | --- |
| `positive` transport and CORS | All requests carried the exact app `Origin`; every preflight `OPTIONS` was `204` with exact `Access-Control-Allow-Origin: http://localhost:<app-port>`, allowing `GET`, `PROPFIND` and `Authorization`; every actual request had the same exact origin header. No method other than `OPTIONS`, `GET`, `PROPFIND` reached the server. |
| Read order and confinement | Server log for the positive run: `GET /positive/lists/vault.json`, then `PROPFIND` of `/positive/lists/log/`, `/positive/lists/snap/`, `/positive/lists/v1/log/` (404 = empty), `/positive/lists/v1/snap/` (404 = empty), then `GET` snapshot `#1` before `GET` tail log `#2`. No other file was read. |
| Snapshot + tail merge vs Rust oracle | `applied` was exactly snapshot `#1` 148 changes followed by log `#2` 15 changes. The resulting 159 registers matched every row of the checked-in canonical oracle projected from the native `oracle-lists.sqlite` `fields` table (159 rows), including HLC max-per-field overwrites. |
| Tail and tombstone | Register assertions confirmed tail title `Call electrician about outlets`, tail tag `task/.../tag:urgent=true`, list `Home`, and tombstone `task/.../deleted=true` for `Temporary task to delete`. |
| Manifest and unchanged inputs | Manifest sizes/SHA-256 and exact vault tree verified before and after; native digests verified when `WEBDAV_NATIVE_FIXTURE` was supplied; every disposable scenario tree stayed byte-identical. |
| Credentials | Ephemeral Basic credentials succeeded; omission got `unauthorized` (401) with no local persistence or storage API used. |
| Encrypted / unsupported vaults | Format `4` failed with `encrypted-vault`; formats `3` and `1` failed with `unsupported-vault`. Server logs contained only `GET /<case>/lists/vault.json` (plus its preflight `OPTIONS`) and zero `PROPFIND` or log/snap reads: no reads past the vault. |
| Legacy nonempty journals | Hosted fixture cases with a native tail copied under `lists/v1/log/` or a native snapshot copied under `lists/v1/snap/` failed with `migration-needed`; no `GET` under `/v1/` occurred and no partial state was returned. |
| Snapshot self-cover clamp | A disposable gzip snapshot copy with `covers[device]` changed from `1` to `2` still read tail `#2` and matched all 159 oracle registers. |
| Plain v1 snapshot compatibility | A disposable decompression of snapshot `#1` with header changed to `v=1` (same bytes as the Rust S46 conversion, vault still format 2) succeeded and matched all 159 oracle registers. A plain snapshot leaving `v=2` failed `corrupt-batch`. |
| Duplicate JSON keys vs string content | A tail header with conflicting duplicate `"count":14,"count":15` failed `corrupt-batch`; a valid change value containing the escaped string `Look "count":14,"count":15 ok` was accepted and preserved. |
| Malformed 207 listing controls | A separate test-only local HTTP fixture (same vault payload, exact-origin CORS) returned `207` listings with (a) empty resourcetype on `lists/log/`, (b) no collection response on `lists/v1/log/`, and (c) collection-level `403` on `lists/v1/snap/`; each failed (`invalid-listing` or `forbidden`) after only the `vault.json` GET, with no journal file read. WsgiDAV happy path still passed. |
| Gap | Renaming tail `#2` to `#3` (with matching header seq) failed with `gap`; no partial result was returned. |
| Corrupt/unsupported batches | Corrupt snapshot gzip, plain v2 snapshot, duplicate header count, wrong header count, missing final LF, invalid UTF-8, non-canonical HLC, header version `3`, device mismatch and seq mismatch all failed closed (`corrupt-batch` or `unsupported-batch`) without returning partial registers. |

## Limits of this experiment

- Only loopback WsgiDAV 4.4.1 was tested, not Nextcloud, ownCloud, SFTPGo,
  Apache, nginx or other WebDAV servers; their CORS implementations, redirects,
  auth challenges, PROPFIND XML shapes, ETag/status behavior and rate limits may
  differ. No hosted account or provider was contacted.
- The native fixture has one device (`1472...`) and one snapshot, so
  multi-device snapshot `covers` interaction is implemented by the merge rules
  but not exercised by this fixture. Legacy nonempty logs/snapshots are covered
  by negative fixture cases, but a completed legacy migration itself is outside
  this read-only preview.
- Path confinement is enforced for listing hrefs (same origin, same collection,
  direct child, no traversal/control characters) and redirects use
  `redirect: "error"`, but the WsgiDAV test server did not emit a malicious href
  or redirect to adversarially exercise those branches. Malformed `207` listing
  responses are exercised by the separate small Node HTTP fixture control, not
  by WsgiDAV itself; the WsgiDAV happy path remains the real-server verdict.
- Duplicate JSON key rejection is intentionally stricter than Rust
  `serde_json::Value` for nested change values (Rust can accept last-wins there);
  the preview fails closed on every duplicate key in batch JSON. Rust struct
  deserialization already rejects duplicate header/change fields.
- The module returns the raw register `Map` plus applied-file/cursor metadata;
  it does not implement a UI, edits, uploads, attachment content download,
  CalDAV, service-worker persistence, encryption/decryption, key derivation or
  multi-writer conflict resolution. Encrypted storage is refused before any
  file past `vault.json` is read.
- This is a preview/read-only slice only. It does not prove write
  interoperability, retry after lost connectivity, large-file streaming or
  provider-specific behavior.
