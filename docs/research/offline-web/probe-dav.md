# Direct DAV/CORS browser probe

`probe-dav.mjs` is a standalone Chrome DevTools Protocol harness with no npm
dependencies. It starts two loopback origins on different ports, serves the app
page from one and in-memory DAV fixtures from the other, launches real Chromium,
and evaluates `fetch()` in the app-origin page.

Fixture endpoints only: no product code, no real provider, no real credentials
(the auth fixture checks a fixed `fixture:fixture` header).

## Reproduce

```sh
CHROME_PATH=/path/to/chrome \
  node docs/research/offline-web/probe-dav.mjs
```

`CHROME_PATH` selects the browser binary; alternatively set
`PLAYWRIGHT_BROWSERS_PATH` to a Playwright browser cache. Add `--json` for
machine-readable output (server request log and browser logs included). The
script requires Node >= 22 for built-in `WebSocket` and removes its temporary
browser profile after the run.

Recorded run: Node `v26.12.0`, browser `Chrome/158.0.8127.88`, **11/11 tests
passed**.

## What the fixture exercises

| Test | Observed result |
| --- | --- |
| `positive-propfind` | Preflight `OPTIONS` 204 requested `PROPFIND` with `depth`; actual `PROPFIND` 207; readable `DAV: 1, calendar-access`; multistatus listed seeded task with ETag `"fixture-1"`. |
| `positive-report` | Preflight `OPTIONS` 204 requested `REPORT` with `content-type,depth`; actual `REPORT` 207 with request body; readable sync token and seeded ETag. |
| `positive-put-create` | `PUT` with `If-None-Match: *` returned 201 and readable exposed ETag `"fixture-2"`; follow-up simple `GET` 200 matched body and ETag. |
| `positive-put-update` | `PUT` with `If-Match: "fixture-1"` returned 204 and new ETag `"fixture-3"`; `GET` showed the updated body and same ETag. |
| `negative-put-stale` | `PUT` with stale `If-Match: "fixture-1"` returned 412 with readable current ETag `"fixture-3"`; follow-up `GET` still returned the previous update, not the stale body. |
| `negative-put-create-existing` | `PUT` with `If-None-Match: *` on an existing object returned 412 and preserved content/ETag. |
| `negative-missing-cors-propfind` | Preflight `OPTIONS` 204 had no `Access-Control-Allow-Origin`; the browser rejected with `TypeError: Failed to fetch` and the fixture log had no `PROPFIND`. Captured browser log: CORS policy blocked the preflight because no allow-origin header was present. |
| `negative-missing-cors-get` | Simple `GET` reached the fixture (200, no allow-origin) but the browser rejected it with `TypeError: Failed to fetch`; the response was not readable by the page. |
| `auth-401-visible-with-cors` | Unauthenticated `PROPFIND` returned readable 401 and exposed `WWW-Authenticate: Basic ...` when CORS was present. |
| `auth-authorized-207` | Preflight included `Authorization` in the requested headers and the fixture allowed it; authenticated `PROPFIND` returned 207 and readable multistatus. |
| `auth-401-hidden-without-cors` | Simple `GET` reached a 401 fixture without CORS headers, but the browser rejected it with `TypeError: Failed to fetch`; the page could not read the 401 status or challenge. |

In every positive case the fixture's preflight response allowed the exact app
origin (not `*`) and exposed `ETag`, `DAV`, `Location` and `WWW-Authenticate`.

## Not proved by this experiment

This fixture only proves browser fetch/CORS mechanics against local HTTP
fixtures in this Chromium build. It does not prove behavior of Nextcloud,
Radicale, Baikal, Fastmail or other live WebDAV/CalDAV providers; their actual
CORS headers, allowed methods/headers, redirects, principal/calendar discovery,
ETag formats/quotes, sync-token semantics, error responses, rate limits, or
authentication flows (Basic, Digest, OAuth, cookies, redirects to login) may
differ. It does not test HTTPS/mixed content, third-party cookie or storage
partitioning, real credential storage, browser permission prompts, other
browsers/OSes, WebDAV `MKCOL`/`MOVE`/`DELETE`, large bodies, retry after network
loss, iCalendar `calendar-data` interoperability, multi-client conflict
reconciliation, or offline/service-worker storage and migration. The auth
fixture is a fixed dummy header over plain HTTP, not a secure authentication
implementation.
