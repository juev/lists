# WebDAV append and lost-response interoperability (test-only)

**Verdict: PASS for one existing title and one browser journal log against a disposable WsgiDAV copy and the pinned native Rust Lists v0.8.10 binary. This is an experiment, not a product WebDAV writer, a migration path, or a cutover.**

The three source files in this directory are a bounded reproduction of an
isolated scratch check:

| File | Role |
| --- | --- |
| `probe.py` | Loopback orchestrator: copies only the audited fixture vault files, starts WsgiDAV + cheroot and a blank app origin, launches `test.cjs` through Node, then runs the native Rust peer. |
| `candidate.js` | Test-only browser append/recovery experiment evaluated inside Chromium. It reads the repository's production `web/offline/webdav-read.mjs` and performs one conditional PUT through the test fixture. |
| `test.cjs` | Headless Chromium driver. Loads `candidate.js`, checks disk bytes, reloads before retry, opens a fresh browser for reverse verification, and exercises the ordinary delivered `201` control. |

The probe prints its request summary and exits; it does not write trace files
or other artifacts into the repository. Temporary fixture copies and native
state live in a temporary directory removed at the end.

## Reproduce

Use Node 26 and an installed Chrome/Chromium. WsgiDAV, cheroot and Playwright
are test-only dependencies. Use a short disposable `TMPDIR` so Chromium's
`SingletonSocket` path stays under the Unix socket path limit.

```sh
SCRATCH=/path/to/short-disposable-scratch
python3 -m venv "$SCRATCH/wsgidav-venv"
"$SCRATCH/wsgidav-venv/bin/pip" install 'wsgidav==4.4.1' 'cheroot==11.1.2'
npm install --prefix "$SCRATCH/pw" --no-audit --no-fund playwright-core@1.65.0

CHROMIUM=/path/to/chrome \
PLAYWRIGHT_PATH="$SCRATCH/pw/node_modules/playwright-core" \
WSGIDAV_PYTHON="$SCRATCH/wsgidav-venv/bin/python" \
NODE=/path/to/node \
LISTS_NATIVE_BIN=/path/to/lists-web \
TMPDIR="$SCRATCH" \
  python3 docs/research/offline-web/webdav-append/probe.py
```

Flags and defaults:

- `LISTS_NATIVE_BIN` is required and must be the Linux amd64 Lists v0.8.10
  binary pinned below. The probe verifies its size and SHA-256 before starting
  and again before exiting.
- `CHROMIUM` selects the browser; if unset, the usual system names are tried.
- `PLAYWRIGHT_PATH` defaults to resolving `playwright-core` from Node.
- `WSGIDAV_PYTHON` defaults to the current Python. When supplied, the probe
  re-executes itself under that interpreter before importing `wsgidav` and
  `cheroot`.
- `NODE` defaults to `node` on `PATH`.
- Fixture and reader paths are fixed relative to the repository:
  `web/offline/tests/fixtures/webdav/` and `web/offline/webdav-read.mjs`.
  There is no remote target or endpoint parameter. All servers bind
  `127.0.0.1` on ephemeral ports; only disposable copies are writable.
- Credentials, ports, device IDs, timestamps and body hashes are ephemeral and
  vary per run. The deliberate aborted response can produce a cheroot socket
  finalizer warning (`EBADF`) after the assertions on Linux; it does not change
  the result.

## Pinned inputs and provenance

Native fixture provenance comes from
`web/offline/tests/fixtures/webdav/manifest.json` and is checked before and
after the run:

- Source: `ghcr.io/juev/lists:0.8.10`, release
  `https://github.com/juev/lists/releases/tag/v0.8.10`, commit
  `02c173cb7172b8305df801be4561aaf04470176b`, manifest digest
  `sha256:ba9d0e904b54ad2fc87db0f9505fce5c518d0d6ae8636074f1490bef7bc916d7`.
- Native binary: `bin/lists-web`, size `7825200` bytes, SHA-256
  `b5ea5fb08361462905bc01581bf84c917548848da8a1e89b196fafcdf2147876`.
- Fixture payload: the checked-in audited format-2 vault header, gzip snapshot
  `#1`, snapshot marker, uncompressed tail log `#2`, and canonical 159-row
  fields oracle. The probe verifies every manifest size/SHA-256, the exact
  format-2 vault header and vault ID, and the canonical oracle bytes. No
  binary, database, blobs, backups or credentials are checked in.

The probe never calls fixture generation or modifies the checked-in fixture.
It copies only the fixture's `vault/` files into fresh directories, mutating
only the negative-control vault headers on those copies.

## Checks exercised

1. **Existing-title append with a real committed response and lost reply.**
   The browser first reads the complete 159-register fixture through the
   production reader, then freezes one pending record: a fresh 12-hex device,
   an HLC newer than the fixture maximum, path
   `lists/log/<device>-0000000001.jsonl`, and canonical compact UTF-8 v2
   header + one title change for the existing
   `task/01a2a4ce-fe9d-75ab-998b-984baf5a2764/title` set to
   `Browser «521» — Ω`. It sends `PUT If-None-Match: *` with redirects blocked.
   WsgiDAV returns `201` and stores the exact 184-byte body; the test-only
   recorder verifies the on-disk bytes before Chromium aborts the response.
   After reload, the identical body and path are retried: WsgiDAV returns a
   real `412`, the browser performs a fresh `GET` and accepts only exact
   bytes, then acknowledges and is idle on the next retry. No bare `412`,
   partial body or blind replay is acknowledged.
2. **Byte-different collision.** A separate fixture copy is preoccupied with
   the same JSON reordered by header keys (`count` before `seq`): same length
   and JSON meaning, different bytes. The conditional PUT gets `412`, the
   following `GET` differs, and the browser keeps the record pending with
   `byte-conflict` without overwriting the file. The Python side independently
   rebuilds and hashes all original files and browser writes.
3. **Ordinary delivered `201` control.** A second isolated fixture copy
   (`/created/`) gets its own fresh pending record. The browser receives the
   real `201` response normally (no abort), reads the body back with a fresh
   `GET`, acknowledges it, and after reload reports idle with no further
   `PUT`. The probe verifies the exact on-disk log bytes and that `/created/`
   saw exactly one conditional `PUT` (`201`) and no `412`.
4. **Encrypted/unsupported vaults fail closed.** Synthetic copies with format
   `4` (encrypted), `5` (future), `1` (old), format `2` with a different vault
   ID, and malformed JSON are refused with `encrypted-vault`,
   `unsupported-vault`, `unsupported-vault`, `wrong-vault` and
   `malformed-vault`. For each case the observed non-preflight requests are
   only `GET /<case>/lists/vault.json`: no listing or journal read, no
   initialization, downgrade, legacy fallback or encryption bypass.
5. **Native Rust both directions and no-op.** After browser assertions, a
   separate native v0.8.10 instance starts with fresh state and explicit
   environment only (no push configuration or copied database) against the
   loopback `/round/` vault. It pulls the browser log (`pulled: 164`), reads
   the browser title through HTTP and checks SQLite read-only (`peers.seq=1`,
   `tasks.title`, `fields` stamp and the other 158 registers unchanged). It
   then sets the title to `Native reply 521`, syncs one native journal log
   (`pushed: 1`), and verifies a second sync is a no-op (`pulled: 0`,
   `pushed: 0`). A new Chromium session reads the native log and all 159
   registers match the native SQLite projection. The native side also creates
   its own sequence-zero snapshot/marker, backup files and attempted missing
   blob recovery (`404`); these are native writes, not browser writes, and the
   probe accounts for them without expecting an append-only tree.
6. **Transport and mutation guards.** Every browser `PUT` carries the exact
   app `Origin`, `If-None-Match: *`, the fixed fixture path family and one
   unchanged body hash for the lost-response/collision sequence; response CORS
   allows that exact origin. Only `GET`, `PROPFIND`, `OPTIONS` and `PUT` reach
   the server. Manifest and binary hashes are verified before and after.

## Recorded run

Node `v26.12.0`, Chrome for Testing `158.0.8127.88`, Python `3.14.9`, WsgiDAV
`4.4.1`, cheroot `11.1.2`. The run passed all checks with:

- `lost: AbortError`, `retry: 412`, `conflict: byte-conflict`,
  `delivered: {status: 201, state: acked}`, `deliveredIdle: idle`.
- Verified browser log: `184` bytes, conditional PUT statuses
  `[201, 412, 412, 201]` across the round, conflict and created scenarios.
- Native pull `pulled: 164, pushed: 0`; set/sync `pulled: 0, pushed: 1`;
  repeat sync `pulled: 0, pushed: 0`; `159` registers matched in both
  directions.

## Limits and cutover gates

- **Test-only.** This does not add a product WebDAV writer, UI, IndexedDB
  outbox, persistence, background sync, CalDAV change or migration. Do not
  use it with a real store. Encrypted storage remains refused; no
  encryption/decryption support is claimed or bypassed.
- The browser experiment uses a single-record `localStorage` envelope to test
  reload and lost-response recovery, not product transactions. The vault
  recheck and PUT are not one atomic operation; concurrent writers and
  providers that ignore preconditions need separate disposable-server tests.
- Only loopback WsgiDAV 4.4.1 was exercised, not Nextcloud, ownCloud, Apache,
  nginx, SFTPGo or hosted providers. Sequential conditional semantics are
  tested, not atomicity under simultaneous requests. Redirects, auth
  challenges, provider CORS differences, rate limits and physical-device
  behavior remain untested.
- Rust's own WebDAV push is an ordinary unconditional PUT
  (`core/src/sync/webdav.rs`), whereas this browser experiment uses
  `If-None-Match: *`. The native fixture has one device and one snapshotted
  history; seq-zero recovery, full journal lifecycle, compaction, conflicts,
  multi-device covers, attachments and restore remain separate work.
- Cutover still requires product-grade persistent device/vault/endpoint/account
  binding with no downgrade after encryption, verified inventory and alias
  handling, atomic edit/clock/outbox transactions, serialized tabs, offline
  restart behavior, false-success prevention, CalDAV conflict recovery,
  data-loss-free migration including attachment bytes, UI parity, rollback and
  release checks. No full CI, make, build, deployment, pull request or
  production route is changed by this directory.
