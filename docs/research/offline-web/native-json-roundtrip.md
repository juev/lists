# Rust <-> offline browser Lists JSON round trip

Experiment for the replacement/migration acceptance in #521, not a cutover
claim. It runs the published Rust v0.8.10 `lists-web` binary and the offline
browser app against disposable loopback state, disposable vault directories,
ephemeral ports and synthetic data only. No live app, account, database,
attachment or hosted endpoint is touched, no backend or proxy is added, and no
product code is changed.

Harness: `web/offline/tests/native-json-roundtrip.mjs`.

## Provenance and reproduction

The native binary used for the measured run was the `/lists-web` member from
the official `ghcr.io/juev/lists:0.8.10` Linux/amd64 image (release `v0.8.10`,
tag commit `02c173cb7172b8305df801be4561aaf04470176b`), SHA-256:

```text
b5ea5fb08361462905bc01581bf84c917548848da8a1e89b196fafcdf2147876
```

The harness requires `LISTS_NATIVE_BIN`; it does not default to a machine path
and never runs the current source checkout's binary. Playwright and Chromium
are test dependencies only. Run from the repository root with a short
disposable `TMPDIR` (Chromium's profile socket path has a short OS limit):

```sh
TEST_DIR=$(mktemp -d)
DISPOSABLE_TMP=$(mktemp -d /tmp/lists-rt-XXXXXX)
npm install --prefix "$TEST_DIR" --no-audit --no-fund playwright-core@1.65.0

LISTS_NATIVE_BIN=/path/to/verified/lists-web \
PLAYWRIGHT_PATH="$TEST_DIR/node_modules/playwright-core" \
CHROMIUM=/path/to/chrome \
TMPDIR="$DISPOSABLE_TMP" \
  mise exec -- node web/offline/tests/native-json-roundtrip.mjs
```

Optional variables: `ROUNDTRIP_REPORT=/path/report.json` writes the full
measured exports, diff and order report; `ROUNDTRIP_KEEP=1` keeps the
disposable state/vault directories for inspection. Otherwise the harness
removes its temporary root. The harness starts two native servers with random
synthetic passwords and `LISTS_SYNC=folder` on separate temporary vaults, plus
one local static server for the browser app.

Measured run: Node `v26.12.0`, Playwright `1.65.0`, Chrome for Testing
`158.0.8127.88`, `mise exec --`. All checks passed.

## What the run does

1. **Rust generates a real version-1 export.** Through `/api/login`,
   `/api/call` and `/api/upload` it creates synthetic lists, a project and its
   children, an ordinary task with a subtask, notes (including CRLF and a
   deliberately surrounded-by-whitespace note), start/due/reminder dates,
   all priority values, several tags, weekly repeat rules, a completed task, a
   "won't do" task, saved filters and a deleted/trash task. It uploads one
   synthetic attachment, syncs to the folder store and checks that the
   attachment content blob exists. `GET /api/export` then produces the actual
   version-1 JSON. The trash task is absent from the export, and the export
   contains neither the attachment's plaintext nor its base64.
2. **Fresh offline browser imports, edits and exports.** Chromium opens the
   static app shell, waits for the service worker, goes offline and reloads
   from the cache. Through the real UI it imports that native export with the
   file input; IndexedDB is then compared field-for-field against the native
   export. Still offline, it edits a task's title and notes, completes one
   task and adds one new task, then downloads the portable version-1 JSON with
   the export button. The static server request count does not change after
   going offline, no `/api/` request is made, and the app never contacts the
   native server.
3. **Independent Rust accepts the browser export.** A second fresh v0.8.10
   server with its own disposable state/vault receives the downloaded browser
   bytes through `POST /api/import?name=...`. The harness records the import
   report, exports the accepted state with `GET /api/export`, derives the
   expected UUIDv5 ids from the browser JSON ids, and compares lists, tasks,
   filters, parent/list references, filter list references and per-container
   order. It also checks that the target has no attachment blob files.

The measured run had 3 lists, 12 exported tasks (including 3 inbox tasks,
1 project, 2 project children and 2 subtasks), 2 saved filters and 1 attachment
metadata entry. The browser import preserved all of them; browser edits/adding
produced 13 tasks; the independent Rust import reported `Lists`, 2 lists,
13 tasks, 0 attachments and the warnings:

```text
A JSON export holds no attachment content: 1 attachment was not imported.
2 saved filters imported.
```

## Measured coverage

| Area | Browser import -> offline edit -> browser export | Independent Rust import of that export |
| --- | --- | --- |
| Lists | Exact IDB and JSON equality: IDs, name, color, icon, archived, sort, showDone, defaultPriority, defaultDueToday, order. | Same semantic records after Rust's derived UUIDv5 IDs; color/sort/showDone non-defaults preserved; order preserved. |
| Tasks | Exact IDB/JSON equality for every untouched task and every field. Edited task changes only title and notes; completion changes only `done`; added task has the expected default shape. | Title, list, parent, start, due, remind, priority, tags (as a set), repeat rule, `done`, `wontDo` and `project` preserved; project/subtask hierarchy preserved. |
| Notes | Markdown, multiline text, internal CRLF, edited text and outer whitespace preserved verbatim. | Inner text and CRLF preserved, but leading/trailing whitespace is trimmed (see losses). |
| Completion and closure | Native completed task and native "won't do" task preserved; browser completion stored and exported. | `done` and `wontDo` preserved for both native and browser changes. |
| Filters | Both records, spec fields (`due`, `list_ids`, `tags`, `min_priority`, `status`, `text`), IDs and order preserved exactly. | Names, specs and order preserved; IDs are derived and `list_ids` are remapped to the target list IDs. |
| Order | Lists and filters preserve order; task order is preserved within every list and every parent. Browser export groups children after their parent, so the flat global task order differs from the native flat export. | Per-list, per-parent and filter/list order preserved. The flat global order also differs from the source native flat order because of the browser grouping and target re-import positions; this is an ordering presentation difference, not lost hierarchy or per-container order. |
| Attachment metadata | Metadata entries (`name`, `mime`, `size`, `sha256`) preserved exactly; export states bytes are not included. | **Lost:** import report counts 0 attachments and warns; target export has `attachments: []`. |
| Attachment bytes | Never present in either export; source blob exists, target vault has no attachment blob files. | Not imported by the JSON path. |

## Reproduced losses and blocked claims

- **Attachment bytes are not migratable through Lists JSON.** The format
  contains metadata only. The browser keeps metadata on import/export, but an
  independent Rust JSON import drops even that metadata and reports that
  `1 attachment was not imported`; no blob is created. This experiment does
  not verify attachment-content migration and should be treated as blocked
  for full backup/replacement.
- **Native Lists JSON import trims notes.** The task with synthetic leading
  spaces and trailing newlines kept them through the browser but came back
  from the independent Rust import as trimmed text. This is a real loss of
  outer whitespace in the native path. Outer title whitespace was not
  exercised because the native API trims titles when they are created.
- **Identifiers change on import.** Rust derives UUIDv5 IDs for lists, tasks
  and filters from the source IDs and remaps parent/list/filter references;
  the harness verified the derived IDs. The data is a copy, not in-place
  identity, and importing the same file twice was not tested here.
- **List fields exercised only at defaults.** `icon`, `archived`,
  `defaultPriority` and `defaultDueToday` were carried through all three JSON
  representations at their default values; non-default values for those four
  fields were not set by this native API fixture. List color, sort and
  showDone were non-default and preserved.
- **Not covered by this experiment:** attachment byte download/restore,
  non-default list icon/archive/default fields, non-weekly repeat variants,
  list deletion/trash handling beyond verifying the trash task is excluded,
  browser UI editing of dates/priorities/tags/repeats/lists/filters (the UI
  edits title/notes, add and completion in this run), duplicate imports,
  multi-tab conflicts, encrypted or syncing vaults, hosted accounts and
  physical devices.

## Verified claim

For this synthetic fixture against the published Rust v0.8.10 binary,
version-1 JSON export from Rust imports into a fresh offline browser without
field loss, supports offline UI edit/add/completion and offline JSON download
with no runtime Lists API or proxy, and is accepted by an independent Rust
v0.8.10 instance with semantic preservation of lists, tasks, hierarchy,
completion/won't-do, tags, repeat rules, filters and per-container order. The
portable JSON path is **not** a full backup: attachment bytes never transfer,
native re-import also drops attachment metadata, and native re-import trims
outer note whitespace. The browser UI remains narrower than the full native
client, so this is migration evidence for the covered data model, not a
replacement cutover sign-off.
