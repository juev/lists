# Local-first Lists in a browser (#521)

## Baseline and decision

At `9f88ece1f3ba64debe9d02090d9993478e75dda3`, `web/src/index.html` writes through `/api/call` and reads through `/api/overview`, `/api/tasks` and `/api/task`. `web/src/sw.js` caches the app shell but excludes `/api/`, deliberately implementing the hosted contract R149. The candidate is separate: neither that contract nor the native apps change. The hosted Go work in #508/#509 is not a prerequisite.

Use HTML/CSS and browser JavaScript for the first narrow slice; it needs no build step or third-party runtime. Prefer TypeScript for the growing task model, storage boundaries, and the sync engine; its types are checked before runtime and do not validate imported data. Start without a UI framework; Svelte + Vite is a reasonable static-build option if reusable views and reactive state justify those tools. Go or Rust in WebAssembly can reuse portable code but adds a build and browser bindings and still uses browser storage and HTTP rules. It does not make an arbitrary DAV endpoint reachable. Sources: [TypeScript Handbook](https://www.typescriptlang.org/docs/handbook/intro), [Svelte TypeScript](https://svelte.dev/docs/svelte/typescript), [Vite](https://vite.dev/guide/), [Go WebAssembly](https://go.dev/wiki/WebAssembly).

Use IndexedDB for task data and settings; commit data and, once present, an outbox entry together. Cache versioned app assets with a service worker, not task data or DAV credentials. Serve the static bundle from a dedicated stable HTTPS origin on first access (`localhost` for development); no Lists process, proxy, or backend database. After the worker installs, core functionality must work offline. Request persistent storage when appropriate but offer export: changing origin, clearing site data, or browser storage eviction can otherwise lose unsynced changes. References: [IndexedDB](https://www.w3.org/TR/IndexedDB/), [Service Workers](https://w3c.github.io/ServiceWorker/), [Storage](https://storage.spec.whatwg.org/).

## Candidate contract (not shipping)

- W1. Open and reopen offline after initial install. Browse tasks, add one, edit its title, mark it complete or reopen it, and retain data and settings across reload. No runtime request to a Lists API. Announce a write as successful only after its local transaction completes.
- W2. Start from a version-1 Lists JSON export into an empty candidate, without altering the old app or replacing the candidate's existing tasks. Reject invalid or unsupported input without writes; no silent removal of fields or attachment metadata. Explicitly explain that a Lists JSON export does not contain attachment bytes or trash. This is an initial migration path, not full I11 re-import behavior or R155 parity.
- W3. Mobile first: tasks and quick entry are available immediately, and lists, appearance, and import are reachable through a disclosure. At 320 CSS px and common phone widths, essential controls and long titles do not cause horizontal scroll. Primary touch targets are at least 44 × 44 CSS px. The disclosure works with touch and keyboard, and desktop keeps the sidebar. Verify the phone-width offline flow without treating emulation as a physical-device result.
- W4. Download a version-1 Lists JSON copy from the browser, including when offline. Read the latest committed tasks, lists and filters, retain attachment metadata, and show that no attachment bytes are included. A fresh candidate must import the copy without losing supported data. This is a portable data export, not a full device backup.
- W5. The CalDAV preview in the sidebar discovers task calendars and reads selected VTODOs on explicit requests. It never writes to the server, imports tasks, or persists credentials. The form remains available offline, but previewing remote data needs a reachable server. Closing it or the mobile menu clears the password and hides stale results.

### Try the candidate locally

From the repository root, run `python3 -m http.server 8765 --bind 127.0.0.1 --directory web/offline` and open `http://localhost:8765/`. Python serves files for the initial load only; it is not an application backend. Wait for the offline-ready indicator before stopping it. Keep the same scheme, host and port when reopening: that origin owns the local data. Use disposable data for this candidate; do not rely on browser storage as the only copy.

The candidate does not read or convert the hosted server database: start with a JSON export from the old client. Do not remove the old database or attachments. No production route, native app, release build, or service is switched by this work.

### Reproduce W1–W4 checks

Use Node 26 and an installed Chrome/Chromium. Playwright is a test dependency only:

```sh
npm install --prefix "$TEST_DIR" --no-audit --no-fund playwright-core@1.65.0
PLAYWRIGHT_PATH="$TEST_DIR/node_modules/playwright-core" CHROMIUM="$CHROME_PATH" \
  node web/offline/tests/browser-test.mjs
```

Set `TEST_DIR` to a disposable directory and `CHROME_PATH` to the browser executable. In Chromium 158 the test exercised root and subpath launches, unrelated-cache isolation, offline reload and new-tab reopen with zero server hits, persisted appearance and task changes, and concurrent edits without discarding another field or the open draft. It also rejected 13 malformed or unsupported inputs without writes, preserved version-1 export fields and attachment metadata, and refused to import into a non-empty candidate. The positive migration input is a synthetic fixture shaped from the Rust exporter contract, not a user database or an attachment-byte migration.

In Chromium touch emulation, the baseline failed because the sidebar occupied the first view at 320 CSS px. The mobile-first candidate passed at 320 and 390 CSS px with long task titles and imported list names, verified 44 × 44 primary hit areas and keyboard disclosure and focus return, and added, edited and completed tasks after an offline reopen without hitting the server. Tabbing through 40 task controls confirmed that quick entry no longer covers the focused control. The desktop sidebar remained available. No physical phone or mobile Safari result is claimed.

The offline export then reimported into a fresh browser context with no HTTP requests, preserving the latest records and attachment metadata and excluding device settings. The suite exercises a 10,000-task parent chain without recursive overflow and ignores an unsupported imported default priority when creating a new task. Copies over the browser importer's 5 MB limit are downloaded in full with a warning.

## DAV feasibility and cutover gates

Browser `fetch` can perform DAV without a Lists proxy if the endpoint is same-origin or permits the web origin through [CORS](https://fetch.spec.whatwg.org/#http-cors-protocol). For cross-origin requests, confirm preflight and actual responses (including errors), the exact methods and headers required by the adapter (`Authorization`, `Depth`, conditional headers, XML content type), and exposed response headers such as `ETag`. DAV redirects, credentials and real provider behavior require their own tests. Without server consent the browser cannot make this a working cross-origin DAV client; no client-side framework or WASM changes that. On failure, keep edits locally and show sync failure without pretending they were sent.

[Browser experiment](probe-dav.md): Chromium 158 passed 11 fixture checks. With CORS, `PROPFIND` and `REPORT` returned readable `207` responses, and `PUT` exposed its `ETag`. The fixture rejected a stale write with `412` and preserved the previous content. Without CORS, preflight stopped `PROPFIND` before it reached the endpoint; a simple `GET` reached the endpoint but JavaScript could not read its response. This proves the transport boundary, not live-provider interoperability.

[Radicale experiment](probe-real-caldav.md): Chromium 158 passed seven controls with disposable Radicale 3.9.4 and no proxy. Exact-origin CORS allowed VTODO discovery, reading and conditional writes. A stale edit returned readable `412` without the current `ETag`; the next step is a fresh read, not blind replay. Without CORS, the authenticated DAV request did not reach Radicale. This is a real server transport check, not product sync or a hosted-account test.

The product adapter is exercised by `web/offline/tests/caldav-read.mjs` using the Radicale recipe above with `PLAYWRIGHT_PATH`, `CHROMIUM` and `RADICALE_PYTHON`. The mobile preview and ephemeral credentials are checked by `web/offline/tests/caldav-panel.mjs` with browser fixtures and by the offline reload suite. Only discovery and preview are connected to the user interface. The conditional write function has no UI caller; local outbox, merge and retry are still separate.

[CalDAV](https://datatracker.ietf.org/doc/html/rfc4791) requires VTODO-capable calendars, discovery and iCalendar interoperability. `ETag`/`If-Match` prevents blind overwrites; `412` is a signal to re-read and reconcile, not to replay an unconditional write. [Collection sync](https://www.rfc-editor.org/rfc/rfc6578) may be used where supported. Existing Lists [WebDAV](../../specs/sync.md) uses a journal, snapshots and attachment blobs; WebDAV file transfer alone proves none of that compatibility. Both modes need disposable two-client tests for retry, merge and deletes, plus real-provider checks. Keep existing protection requirements; refuse unsupported encrypted stores rather than downgrade them. Do not store DAV credentials in localStorage or cache; the production credential-lifetime and authentication policy is still open.

Local CRUD/asset caching: low complexity. Safe migration and current UI parity: medium to high. Full bidirectional DAV with conflicts, retries, recurrence and attachments: high. Before cutover compare existing behavior, preserve an export/rollback path, and explicitly account for hosted-only OIDC, API tokens and Web Push; closed-app reminders are not promised by this candidate. Android/macOS packaging and first launch directly from local files (`file://`, no web origin) are separate investigations. Neither the static install nor its offline reopen proves those delivery paths.
