# Real Chromium-to-Radicale CalDAV/CORS experiment

`probe-real-caldav.mjs` is a standalone Playwright harness that runs Chromium
directly against a real **Radicale 3.9.4** server on loopback. It uses the
existing test-only `playwright-core@1.65.0` installation; no new runtime
dependencies are added. There is no transport proxy between the browser and
either Radicale instance: the browser talks straight to Radicale, and a
separate `curl` process is used only as a second client for the stale-ETag
test.

All records and credentials are synthetic and loopback-only: dummy Basic
credentials `probe:probe`, plain-HTTP localhost, two synthetic VTODO fixtures,
and no hosted accounts or personal data. Radicale and Playwright are installed
as test-only dependencies in scratch; they are not added to the repository's
runtime dependencies.

## Reproduce

Node 26, a Chromium binary, `curl`, Python 3.9+ and a disposable scratch
directory are enough. Install Radicale and test-only Playwright into scratch:

```sh
SCRATCH=/path/to/disposable-scratch
mkdir -p "$SCRATCH"
python3 -m venv "$SCRATCH/radicale-venv"
"$SCRATCH/radicale-venv/bin/pip" install 'radicale==3.9.4'
npm install --prefix "$SCRATCH/pw" --no-audit --no-fund playwright-core@1.65.0
```

Then run the harness, reusing the existing scratch Playwright installation via
`PLAYWRIGHT_PATH`:

```sh
PLAYWRIGHT_PATH="$SCRATCH/pw/node_modules/playwright-core" \
CHROMIUM=/path/to/chrome \
RADICALE_PYTHON="$SCRATCH/radicale-venv/bin/python" \
  node docs/research/offline-web/probe-real-caldav.mjs
```

`RADICALE_BIN` can point at an executable Radicale instead of
`RADICALE_PYTHON`; `CHROMIUM` selects the browser binary. Add `--json` for
browser, server-log, Playwright network/response and assertion evidence. The
harness binds only `127.0.0.1`, generates its own ephemeral app and Radicale
ports, writes temporary Radicale configs/storage/users under `os.tmpdir()`,
and kills both Radicale processes, Chromium and its temporary directory in
`finally`. The only external writer command is `curl`; nothing is proxied
through an app backend.

Recorded run: Node `v26.12.0`, Chromium `Chrome/158.0.8127.88`, Radicale
`3.9.4`, **7/7 tests passed**.

## Server configuration compared

Radicale v3 documents `[headers]` as static extra headers sent to clients
(including its documented `Access-Control-Allow-Origin = *` example); this
version has no dynamic CORS middleware in the tested path. The exact-origin
instance therefore generates an origin-specific config after the app port is
known:

```ini
[server]
hosts = 127.0.0.1:<radicale-port>

[storage]
filesystem_folder = <temp-storage>

[auth]
type = htpasswd
htpasswd_filename = <temp-users>
htpasswd_encryption = plain
delay = 0

[headers]
Access-Control-Allow-Origin = http://localhost:<app-port>
Access-Control-Allow-Methods = OPTIONS, PROPFIND, REPORT, PUT, GET, DELETE, MKCALENDAR
Access-Control-Allow-Headers = Authorization, Depth, Content-Type, If-Match, If-None-Match
Access-Control-Expose-Headers = DAV, ETag, Location, WWW-Authenticate

[logging]
level = info
```

`delay = 0`, plain htpasswd and the fixed credentials are test-only choices
to keep the loopback run fast; they are not a production authentication
recommendation. The comparison instance is identical without the `[headers]`
section. Radicale applies extra headers to `OPTIONS`, normal responses and
error responses; its `OPTIONS` answer is `200 OK`, which the browser accepts as
a valid preflight.

## Observed results

| Test | Observed in Chromium against Radicale 3.9.4 |
| --- | --- |
| `cors-missing-blocked` | Authenticated `PROPFIND /` preflighted with `OPTIONS`; Radicale answered `200` with no `Access-Control-Allow-Origin`. Fetch rejected with `TypeError: Failed to fetch`; Radicale's log contained the `OPTIONS` but **no `PROPFIND`**. Browser log reported a CORS preflight block. |
| `cors-missing-simple-get` | Simple unauthenticated `GET /probe/` avoided preflight and reached Radicale, which logged `GET` and answered `401 Unauthorized`. Chromium rejected it with `TypeError`; the page could not read the status or `WWW-Authenticate`, and the browser log reported the missing CORS origin. |
| `cors-exact-discovery` | With exact-origin `[headers]` configured, Chromium's cross-origin reads succeeded. Root `PROPFIND /` returned readable `207` with `DAV: 1, 2, 3, calendar-access, …` and `current-user-principal: /probe/`. Principal `PROPFIND /probe/` returned readable `207` with `calendar-home-set: /probe/`. `ETag`/`DAV` were exposed on actual responses, and both authenticated `PROPFIND`s reached Radicale directly from Chromium. |
| `collection-vtodo` | Browser `MKCALENDAR /probe/tasks/` returned readable `201`. `PROPFIND /probe/tasks/` returned `207` with calendar `resourcetype`, `<C:comp name="VTODO"/>`, `calendar-query` and `sync-collection` in `supported-report-set`. Depth-1 `PROPFIND /probe/` listed `/probe/tasks/`. |
| `fixture-create-report-parse` | Two browser `PUT`s with `If-None-Match: *` returned `201` and readable quoted `ETag`s. `REPORT` `calendar-query` with `Depth: 1` returned readable `207`. In-page `DOMParser` found both responses and parsed `UID`, `SUMMARY`, `STATUS`, `DUE`, `DESCRIPTION` and `CATEGORIES` matching the synthetic VTODO fixtures; reported ETags matched the PUT ETags. |
| `conditional-edit` | Browser `PUT` with `If-Match` equal to the current seeded ETag returned readable `204` and a changed quoted `ETag`. Follow-up `GET` returned the edited summary/status and the new ETag. |
| `stale-etag-external-writer` | External `curl` writer updated task 1 with `If-Match` and got `204` plus a new quoted ETag. Chromium then sent a `PUT` with the stale `If-Match`: fetch resolved with readable `412 Precondition failed.`, the `412` carried the exact-origin CORS header, and Radicale logged both PUTs and the `412`. The response had **no `ETag`**. Follow-up browser `GET` showed the external writer's content and ETag; the stale body was not applied. |

`412` not carrying the current ETag is an observed Radicale 3.9.4 behavior even
though `ETag` is listed in `Access-Control-Expose-Headers`. The client must
re-read (`GET` or `REPORT`) and reconcile; it must not blindly replay an
unconditional write.

## Limits of this experiment

- **No hosted accounts or other providers.** Only Radicale 3.9.4 on loopback
  was tested, not Nextcloud, Fastmail, Baikal, mailbox.org or any hosted
  account. Provider CORS headers, redirects, auth flows, rate limits, ETag
  formats, sync-token behavior and errors may differ.
- **No product adapter, UI, offline store or sync engine.** This exercises
  browser primitives and a small in-page ICS parser only. It does not test a
  Lists CalDAV adapter, IndexedDB/outbox integration, service-worker offline
  behavior, merge/conflict policy, retry/backoff, recurrence, attachments,
  time zones or two-browser concurrency. The external writer is sequential
  `curl`, not a second concurrent browser client.
- **No general authentication conclusion.** Dummy Basic credentials were sent
  explicitly in an `Authorization` header over plain HTTP loopback with
  `credentials: 'omit'`. Browser password prompts, Digest, OAuth/OIDC, cookies,
  redirects to login, HTTPS/mixed content, proxy/path-prefix deployments and
  production credential lifetime/storage are untested. Do not store DAV
  credentials in `localStorage` or cache them; production credential policy is
  still open and must not be assumed from this fixture.
- **CORS is static server configuration.** Radicale's tested `[headers]`
  configuration cannot echo arbitrary `Origin` values or vary headers per
  request. An exact-origin deployment must update the configured origin if the
  app's scheme/host/port changes. Wildcard `*` was not tested; exact origin was
  used deliberately. Direct browser preflight is blocked when these headers
  are missing, and this experiment did not bypass that policy with a proxy or
  weakened browser flag.
- **Synthetic VTODO fixtures only.** Fixtures are plain iCalendar VTODOs with
  no attachments or personal data. The minimal parser checks the listed
  fields; it is not a full RFC 5545/4791 validator. HTTPS, other browsers/OSes
  and real user data remain unverified.

## Minimal next implementation decision

Proceed with a narrow browser CalDAV adapter only for endpoints whose operator
can configure explicit CORS headers for the exact app origin, permitting
`PROPFIND`, `REPORT`, `PUT`, `GET` (and any collection-creation method the
product needs) plus `Authorization`, `Depth`, `Content-Type`, `If-Match` and
`If-None-Match`, and exposing `DAV`/`ETag`/`WWW-Authenticate`. Implement the
discovery chain (`current-user-principal` → `calendar-home-set` → collection →
VTODO support), `REPORT` parsing, conditional create/edit (`If-None-Match` /
`If-Match`), and **on `412` re-read and reconcile without replaying blindly**;
keep changes local and show sync failure when preflight or CORS is missing.
Real-provider and product-adapter verification, including HTTPS and the
production authentication/credential policy, remain separate gates.

References: [Radicale v3](https://radicale.org/v3.html) (`[headers]` section),
[RFC 4791](https://datatracker.ietf.org/doc/html/rfc4791) (CalDAV).
