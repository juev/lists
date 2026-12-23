// Checks for the W6 single-task CalDAV sync runner and wire mapping.
// Node only, no dependencies: pure mapping plus a synthetic loopback DAV server.
import assert from "node:assert/strict";
import http from "node:http";
import { decodeVtodo } from "../caldav-simple.mjs";
import {
  completionFromWire,
  completionToWire,
  fieldsToVtodo,
  recordToFields,
  resolveInventoryTarget,
  syncVtodo,
} from "../caldav-sync.mjs";

const CRLF = "\r\n";
const XMLNS = 'xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"';
const escXml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const unescXml = (text) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

const fields = (overrides = {}) => ({
  title: "Buy milk",
  notes: "",
  start: null,
  due: null,
  completion: null,
  ...overrides,
});

function ics(lines) {
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN",
    "BEGIN:VTODO", ...lines, "END:VTODO", "END:VCALENDAR", "",
  ].join(CRLF);
}

function todoIcs({
  uid = "task-1", title = "Buy milk", notes = "", start = null, due = null,
  completed = null, extra = [],
} = {}) {
  const lines = ["UID:" + uid, "DTSTAMP:20260101T000000Z", "SUMMARY:" + title];
  if (notes) lines.push("DESCRIPTION:" + notes);
  if (start) lines.push(start.length === 10 ? `DTSTART;VALUE=DATE:${start.replaceAll("-", "")}` : `DTSTART:${start.replaceAll("-", "").replace(":", "")}00`);
  if (due) lines.push(due.length === 10 ? `DUE;VALUE=DATE:${due.replaceAll("-", "")}` : `DUE:${due.replaceAll("-", "").replace(":", "")}00`);
  if (completed) lines.push("STATUS:COMPLETED", `COMPLETED:${completed}`, "PERCENT-COMPLETE:100");
  else lines.push("STATUS:NEEDS-ACTION");
  lines.push(...extra);
  return ics(lines);
}

// --- Pure wire mapping ------------------------------------------------------

function testCompletionMapping() {
  assert.equal(completionFromWire(null), null);
  assert.equal(completionFromWire("20260102T030405Z"), "2026-01-02T03:04:05Z");
  assert.equal(completionToWire("2026-01-02T03:04:05Z"), "20260102T030405Z");
  assert.equal(completionToWire("2026-01-02T03:04:05.000Z"), "20260102T030405Z");
  assert.equal(completionToWire("2026-01-02T03:04Z"), "20260102T030400Z");
  assert.equal(completionToWire(completionFromWire("20260102T030405Z")), "20260102T030405Z");
  assert.equal(completionFromWire(completionToWire("2026-01-02T03:04:05Z")), "2026-01-02T03:04:05Z");
  for (const bad of ["20260230T030405Z", "20260102T030405", "20260102T250405Z", 42]) {
    assert.throws(() => completionFromWire(bad), /completed|UTC/);
  }
  for (const bad of [
    "2026-01-02T03:04:05.100Z", "2026-01-02T03:04:05+00:00",
    "2026-02-30T03:04:05Z", "2026-01-02 03:04:05Z", 42,
  ]) {
    assert.throws(() => completionToWire(bad), /completion|UTC|fractional/);
  }
  console.log("PASS explicit wire-basic <-> normalized ISO completion conversion");
}

function testMappingAndOptionalPreservation() {
  const source = todoIcs({
    uid: "stable-1", title: "Original", notes: "Line one\\nLine two",
    start: "2026-02-28", due: "2026-03-01",
    extra: [
      "PRIORITY:1", "CATEGORIES:home,work", "CREATED:20260101T000000Z",
      "LAST-MODIFIED:20260102T000000Z", "SEQUENCE:7", "RELATED-TO:parent",
    ],
  });
  // RELATED-TO is intentionally unsupported: the mapping must reject, not drop it.
  assert.throws(() => fieldsToVtodo({
    uid: "stable-1", fields: fields({ title: "New" }), source, dtstamp: "20260103T000000Z",
  }), /Unsupported property: RELATED-TO/);

  const supported = todoIcs({
    uid: "stable-1", title: "Original", notes: "Line one\\nLine two",
    start: "2026-02-28", due: "2026-03-01",
    extra: ["PRIORITY:1", "CATEGORIES:home,work", "CREATED:20260101T000000Z",
      "LAST-MODIFIED:20260102T000000Z", "SEQUENCE:7"],
  });
  const decoded = decodeVtodo(supported);
  assert.deepEqual(recordToFields(decoded), fields({
    title: "Original", notes: "Line one\nLine two", start: "2026-02-28", due: "2026-03-01",
  }));

  const updated = fieldsToVtodo({
    uid: "stable-1",
    fields: fields({ title: "Updated", notes: "Line one\nLine two", start: "2026-02-28", due: "2026-03-01" }),
    source: supported,
  });
  const after = decodeVtodo(updated);
  assert.equal(after.title, "Updated");
  assert.equal(after.priority, "high", "PRIORITY is preserved from source");
  assert.deepEqual(after.tags, ["home", "work"], "CATEGORIES is preserved from source");
  assert.equal(after.created, "20260101T000000Z");
  assert.equal(after.lastModified, "20260102T000000Z");
  assert.equal(after.sequence, 7);
  assert.equal(after.dtstamp, "20260101T000000Z", "DTSTAMP is preserved when not overridden");

  const completed = fieldsToVtodo({
    uid: "stable-1",
    fields: fields({ title: "Updated", start: "2026-02-28", due: "2026-03-01", completion: "2026-01-02T03:04:05Z" }),
    source: supported,
  });
  assert.deepEqual(recordToFields(decodeVtodo(completed)), fields({
    title: "Updated", start: "2026-02-28", due: "2026-03-01", completion: "2026-01-02T03:04:05Z",
  }));

  const created = fieldsToVtodo({
    uid: "new-1", fields: fields({ title: "New", due: "2026-12-31" }), dtstamp: "20260103T000000Z",
  });
  const createdRecord = decodeVtodo(created);
  assert.equal(createdRecord.uid, "new-1");
  assert.equal(createdRecord.dtstamp, "20260103T000000Z");
  assert.deepEqual(recordToFields(createdRecord), fields({ title: "New", due: "2026-12-31" }));

  assert.throws(() => fieldsToVtodo({ uid: "new-1", fields: fields() }), /dtstamp is required/);
  assert.throws(() => fieldsToVtodo({
    uid: "new-1", fields: fields({ title: "two\nlines" }), dtstamp: "20260103T000000Z",
  }), /Multiline title/);
  assert.throws(() => fieldsToVtodo({
    uid: "new-1", fields: fields({ start: "2026-12-31", due: "2026-12-31" }), dtstamp: "20260103T000000Z",
  }), /DUE must be later/);
  assert.throws(() => fieldsToVtodo({
    uid: "new-1", fields: fields({ completion: "2026-01-02T03:04:05.100Z" }), dtstamp: "20260103T000000Z",
  }), /fractional seconds/);
  assert.throws(() => recordToFields({ ...decoded, status: "COMPLETED" }), /missing COMPLETED/);
  assert.throws(() => recordToFields({ ...decoded, status: "NEEDS-ACTION", completed: "20260102T030405Z" }), /open VTODO/);
  console.log("PASS record/field mapping, optional source preservation and lossy rejection");
}

// --- Synthetic loopback DAV server -----------------------------------------

function createServer() {
  const resources = new Map();
  const log = { put: [], report: 0 };
  let etagCounter = 0;
  let loseNext = false;
  let raceNext = null;

  const nextEtag = () => `"e${++etagCounter}"`;

  const xmlReport = (origin, collectionPath) => {
    const rows = [];
    for (const [pathname, resource] of resources) {
      if (!pathname.startsWith(collectionPath) || pathname === collectionPath) continue;
      const uidMatch = /(?:^|\r\n)UID:([^\r\n]+)/.exec(resource.data);
      const uid = uidMatch ? uidMatch[1].trim() : null;
      rows.push(
        `<D:response><D:href>${escXml(pathname)}</D:href><D:propstat><D:prop>`
        + `<D:getetag>${escXml(resource.etag)}</D:getetag>`
        + `<C:calendar-data>${escXml(resource.data)}</C:calendar-data>`
        + `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
      );
    }
    return `<?xml version="1.0"?><D:multistatus ${XMLNS}>${rows.join("")}</D:multistatus>`;
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "REPORT") {
      log.report += 1;
      const body = xmlReport(url.origin, url.pathname);
      res.writeHead(207, { "Content-Type": "application/xml" });
      res.end(body);
      return;
    }
    if (req.method === "PUT") {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        log.put.push({ path: url.pathname, body, headers: req.headers });
        if (raceNext) {
          const currentPath = raceNext.path ?? url.pathname;
          const current = resources.get(currentPath);
          const data = raceNext.data ?? (current ? current.data : body);
          resources.set(currentPath, { data, etag: nextEtag() });
          raceNext = null;
        }
        const current = resources.get(url.pathname);
        const ifNone = req.headers["if-none-match"];
        const ifMatch = req.headers["if-match"];
        const reject = () => {
          res.writeHead(412);
          res.end();
        };
        if (ifNone === "*") {
          if (current) return reject();
          const etag = nextEtag();
          resources.set(url.pathname, { data: body, etag });
          if (loseNext) {
            loseNext = false;
            req.socket.destroy();
            return;
          }
          res.writeHead(201, { ETag: etag });
          res.end();
          return;
        }
        if (ifMatch) {
          if (!current || current.etag !== ifMatch) return reject();
          const etag = nextEtag();
          resources.set(url.pathname, { data: body, etag });
          if (loseNext) {
            loseNext = false;
            req.socket.destroy();
            return;
          }
          res.writeHead(200, { ETag: etag });
          res.end();
          return;
        }
        res.writeHead(400);
        res.end();
      });
      return;
    }
    res.writeHead(405);
    res.end();
  });

  async function start() {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    return `http://127.0.0.1:${port}`;
  }
  return {
    server,
    resources,
    log,
    start,
    nextEtag,
    armLost: (value = true) => { loseNext = value; },
    armRace: (next) => { raceNext = next; },
    reset() {
      resources.clear();
      log.put.length = 0;
      log.report = 0;
      loseNext = false;
      raceNext = null;
    },
  };
}

// Read inventory over loopback REPORT; minimal parser for the fixture XML.
function makeInventoryReader(origin) {
  return async ({ collection }) => {
    const response = await fetch(collection, {
      method: "REPORT",
      headers: { "Content-Type": "application/xml; charset=utf-8", Depth: "1" },
      body: `<?xml version="1.0"?><C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">`
        + `<D:prop><D:getetag/><C:calendar-data/></D:prop></C:calendar-query>`,
    });
    assert.equal(response.status, 207, "fixture REPORT must answer 207");
    const xml = await response.text();
    const items = [];
    const rows = /<D:response>([\s\S]*?)<\/D:response>/g;
    let row;
    while ((row = rows.exec(xml))) {
      const href = unescXml(/<D:href>([\s\S]*?)<\/D:href>/.exec(row[1])[1]);
      const etag = unescXml(/<D:getetag>([\s\S]*?)<\/D:getetag>/.exec(row[1])[1]);
      const calendarData = unescXml(/<C:calendar-data>([\s\S]*?)<\/C:calendar-data>/.exec(row[1])[1]);
      const uidMatch = /(?:^|\r\n)UID:([^\r\n]+)/.exec(calendarData);
      const uid = uidMatch ? uidMatch[1].trim() : null;
      const url = new URL(href, origin).href;
      items.push({
        href: new URL(url).pathname, url, status: 200, etag, calendarData,
        preview: uid ? { uid, summary: null, description: null, status: null } : null,
        skipped: uid ? null : "missing-uid", supported: Boolean(uid),
      });
    }
    const collectionUrl = new URL(collection);
    return {
      collection: { href: collectionUrl.pathname, url: collection },
      items,
      skippedCount: items.filter((item) => item.skipped !== null).length,
      strict: true,
      empty: items.length === 0,
    };
  };
}

function makeSidecar(origin, overrides = {}) {
  return {
    taskId: "local-task-1",
    listId: "cal-list",
    uid: "task-1",
    href: `${origin}/cal/tasks/task-1.ics`,
    baseETag: null,
    baseFields: null,
    revision: 1,
    dirty: true,
    completion: null,
    attempt: null,
    conflict: null,
    ...overrides,
  };
}

async function runLoopback(origin, server) {
  const collection = `${origin}/cal/tasks/`;
  const endpoint = origin;
  const reader = makeInventoryReader(origin);
  const baseOptions = {
    endpoint, collection, username: "probe", password: "dummy-secret-521",
    readInventory: reader, dtstamp: "20260103T000000Z",
  };
  const targetPath = "/cal/tasks/task-1.ics";

  // Create with verify.
  server.reset();
  let persisted = [];
  let result = await syncVtodo({
    ...baseOptions,
    sidecar: makeSidecar(origin),
    local: fields({ title: "Created" }),
    persistAttempt: (attempt) => {
      assert.equal(server.log.put.length, 0, "exact attempt is persisted before PUT");
      assert.deepEqual(JSON.parse(JSON.stringify(attempt)), {
        uid: "task-1", href: `${origin}${targetPath}`,
        body: fieldsToVtodo({ uid: "task-1", fields: fields({ title: "Created" }), dtstamp: baseOptions.dtstamp }),
        fields: fields({ title: "Created" }), baseETag: null, resultEtag: null,
      });
      assert.equal(JSON.stringify(attempt).includes("dummy-secret"), false);
      assert.ok(Object.isFrozen(attempt));
      persisted.push(attempt);
    },
  });
  assert.equal(result.status, "synced");
  assert.equal(result.action, "create");
  assert.equal(result.wrote, true);
  assert.equal(result.requests, 3);
  assert.equal(result.ack.ack, true);
  assert.equal(result.clearAttempt, true);
  assert.equal(result.attempt.baseETag, null);
  assert.equal(result.attempt.resultEtag, null);
  assert.equal(persisted.length, 1);
  assert.deepEqual(persisted[0], result.attempt);
  assert.equal(server.log.put.length, 1);
  assert.equal(server.log.report, 2);
  assert.equal(server.resources.get(targetPath).data.includes("SUMMARY:Created"), true);
  assert.equal(server.resources.get(targetPath).data, persisted[0].body);
  assert.equal(result.baseETag, server.resources.get(targetPath).etag);
  console.log("PASS loopback create: persist attempt, conditional PUT, verify ack");

  // Update an imported resource whose wire href is not UID + .ics.
  server.reset();
  const importedPath = "/cal/tasks/imported-wire-name.ics";
  const importedIcs = todoIcs({
    uid: "imported-uid", title: "Original", extra: ["PRIORITY:1", "CATEGORIES:home"],
  });
  let seedEtag = server.nextEtag();
  server.resources.set(importedPath, { data: importedIcs, etag: seedEtag });
  persisted = [];
  result = await syncVtodo({
    ...baseOptions,
    sidecar: makeSidecar(origin, {
      uid: "imported-uid",
      href: `${origin}${importedPath}`,
      baseETag: seedEtag,
      baseFields: fields({ title: "Original" }),
      revision: 2,
    }),
    local: fields({ title: "Edited" }),
    persistAttempt: (attempt) => {
      persisted.push(attempt);
      assert.equal(attempt.href, `${origin}${importedPath}`, "attempt keeps exact wire target");
      assert.equal(attempt.baseETag, seedEtag);
    },
  });
  assert.equal(result.status, "synced");
  assert.equal(result.action, "update");
  assert.equal(result.requests, 3);
  assert.equal(server.log.put.length, 1);
  assert.equal(server.log.put[0].path, importedPath, "PUT keeps the exact wire URL");
  assert.equal(server.log.put[0].headers["if-match"], seedEtag);
  assert.equal(server.resources.has("/cal/tasks/imported-uid.ics"), false, "no UID-derived URL written");
  assert.equal(server.resources.get(importedPath).data.includes("SUMMARY:Edited"), true);
  assert.equal(server.resources.get(importedPath).data.includes("PRIORITY:1"), true);
  assert.equal(server.resources.get(importedPath).data.includes("CATEGORIES:home"), true);
  console.log("PASS loopback update: imported non-UID href is retained, optional fields kept");

  // Lost response after the server applied the write.
  server.reset();
  seedEtag = server.nextEtag();
  server.resources.set(targetPath, { data: todoIcs({ title: "Before" }), etag: seedEtag });
  server.armLost();
  persisted = [];
  result = await syncVtodo({
    ...baseOptions,
    sidecar: makeSidecar(origin, {
      baseETag: seedEtag, baseFields: fields({ title: "Before" }), revision: 3,
    }),
    local: fields({ title: "Lost response edit" }),
    persistAttempt: (attempt) => { persisted.push(attempt); },
  });
  assert.equal(result.status, "synced");
  assert.equal(result.action, "update");
  assert.equal(result.wrote, true);
  assert.equal(result.ack.ack, true, "lost response is acknowledged only after a fresh read");
  assert.equal(result.requests, 3);
  assert.equal(server.log.put.length, 1, "no blind second PUT on a lost response");
  assert.equal(server.resources.get(targetPath).data.includes("SUMMARY:Lost response edit"), true);
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0].resultEtag, null);
  console.log("PASS loopback lost ack: re-read verifies sent semantics with no retry");

  // 412 with divergent remote and exact fresh read, no second write.
  server.reset();
  seedEtag = server.nextEtag();
  server.resources.set(targetPath, { data: todoIcs({ title: "Base" }), etag: seedEtag });
  server.armRace({ data: todoIcs({ title: "Other device" }) });
  persisted = [];
  result = await syncVtodo({
    ...baseOptions,
    sidecar: makeSidecar(origin, {
      baseETag: seedEtag, baseFields: fields({ title: "Base" }), revision: 3,
    }),
    local: fields({ title: "Mine" }),
    persistAttempt: (attempt) => { persisted.push(attempt); },
  });
  assert.equal(result.status, "conflict");
  assert.equal(result.reason, "precondition-failed");
  assert.equal(result.ack, null, "412 is never turned into an acknowledgement");
  assert.equal(result.clearAttempt, true);
  assert.equal(result.fields, null);
  assert.equal(result.applyLocal, false);
  assert.equal(result.fresh.fields.title, "Other device");
  assert.equal(result.requests, 3);
  assert.equal(server.log.put.length, 1, "no blind retry after 412");
  assert.equal(server.resources.get(targetPath).data.includes("SUMMARY:Other device"), true);
  assert.equal(persisted.length, 1);
  console.log("PASS loopback 412: no ack, no overwrite, no second write");

  // 412 whose fresh fields match the attempt: planAck alone would accept the lost
  // response, so the runner must explicitly refuse to acknowledge a 412.
  server.reset();
  seedEtag = server.nextEtag();
  server.resources.set(targetPath, { data: todoIcs({ title: "Base" }), etag: seedEtag });
  server.armRace({ data: todoIcs({ title: "Mine" }) });
  result = await syncVtodo({
    ...baseOptions,
    sidecar: makeSidecar(origin, {
      baseETag: seedEtag, baseFields: fields({ title: "Base" }), revision: 3,
    }),
    local: fields({ title: "Mine" }),
    persistAttempt: () => {},
  });
  assert.equal(result.status, "conflict");
  assert.equal(result.reason, "precondition-failed");
  assert.equal(result.ack, null);
  assert.equal(result.fresh.fields.title, "Mine");
  assert.equal(server.log.put.length, 1);
  assert.equal(server.resources.get(targetPath).data.includes("SUMMARY:Mine"), true);
  console.log("PASS loopback 412 same-fields race: conservative refusal to ack");

  for (const conflict of [false, true]) {
    server.reset();
    const base = server.nextEtag();
    server.resources.set(targetPath, { data: todoIcs({ title: "Base" }), etag: base });
    if (conflict) server.armRace({ data: todoIcs({ title: "Mine" }) });
    let response;
    let stored;
    let reads = 0;
    const sidecar = makeSidecar(origin, { baseETag: base, baseFields: fields({ title: "Base" }), revision: 3 });
    const first = await syncVtodo({
      ...baseOptions, sidecar, local: fields({ title: "Mine" }),
      persistAttempt: value => { stored = value; },
      persistPutResult: async value => {
        assert.equal(reads, 1, "result must be committed before verification");
        response = value;
        stored = conflict ? null : { ...stored, resultEtag: value.etag };
      },
      readInventory: args => {
        if (++reads === 1) return reader(args);
        throw new Error("lost verification response");
      },
    });
    assert.equal(response?.status, conflict ? "conflict" : "sent");
    assert.equal(first.clearAttempt, conflict);
    assert.equal(first.status, conflict ? "conflict" : "unverified");
    if (conflict) continue;
    assert.equal(stored.resultEtag, server.resources.get(targetPath).etag);
    server.resources.get(targetPath).etag = server.nextEtag();
    const recovered = await syncVtodo({ ...baseOptions, sidecar: { ...sidecar, attempt: stored } });
    assert.equal(recovered.ack?.ack, false, "same fields at a newer unknown ETag do not acknowledge a known response");
    assert.equal(recovered.reason, "newer-revision");
    assert.equal(server.log.put.length, 1);
  }
  console.log("PASS definitive PUT result persists before failed verification; rejected or superseded attempts are not acknowledged");

  // Existing known object missing on remote stays untouched.
  server.reset();
  persisted = [];
  result = await syncVtodo({
    ...baseOptions,
    sidecar: makeSidecar(origin, {
      baseETag: '"base-e1"', baseFields: fields({ title: "Known" }), revision: 4,
    }),
    local: fields({ title: "Known edited" }),
    persistAttempt: (attempt) => { persisted.push(attempt); },
  });
  assert.equal(result.status, "missing");
  assert.equal(result.missing, "remote");
  assert.equal(result.fields, null);
  assert.equal(result.applyLocal, false);
  assert.equal(result.writeRemote, null);
  assert.equal(result.requests, 1);
  assert.equal(server.log.put.length, 0, "known missing is not recreated");
  assert.equal(persisted.length, 0);
  console.log("PASS loopback existing missing: known object untouched, no create");

  // Pending attempt from an earlier lost response is verified, never resent.
  server.reset();
  const pendingEtag = server.nextEtag();
  server.resources.set(targetPath, { data: todoIcs({ title: "Recovered" }), etag: pendingEtag });
  result = await syncVtodo({
    ...baseOptions,
    sidecar: makeSidecar(origin, {
      baseETag: '"base-e1"',
      baseFields: fields({ title: "Before" }),
      attempt: {
        uid: "task-1", href: `${origin}${targetPath}`,
        fields: fields({ title: "Recovered" }),
        baseETag: '"base-e1"', resultEtag: null,
      },
      revision: 5,
    }),
    local: fields({ title: "Recovered newer local" }),
  });
  assert.equal(result.status, "synced");
  assert.equal(result.action, "recover");
  assert.equal(result.wrote, false);
  assert.equal(result.ack.ack, true);
  assert.equal(result.clearAttempt, true);
  assert.equal(result.requests, 1);
  assert.equal(server.log.put.length, 0, "pending attempt is never blindly resent");
  assert.equal(result.baseETag, pendingEtag);
  console.log("PASS pending attempt recovery: verified with one read, no resent PUT");

  // Unsupported remote object with X-LISTS-STATE stays untouched.
  server.reset();
  const unsupportedPath = "/cal/tasks/unsupported.ics";
  const unsupportedIcs = todoIcs({
    uid: "task-1", title: "Native", extra: ["X-LISTS-STATE:opaque"],
  });
  server.resources.set(unsupportedPath, { data: unsupportedIcs, etag: server.nextEtag() });
  result = await syncVtodo({
    ...baseOptions,
    sidecar: makeSidecar(origin, { href: `${origin}${unsupportedPath}` }),
    local: fields({ title: "Local change" }),
    persistAttempt: () => { throw new Error("must not persist an attempt for unsupported remote"); },
  });
  assert.equal(result.status, "unsupported");
  assert.match(result.reason, /X-LISTS-STATE/);
  assert.equal(result.fields, null);
  assert.equal(result.applyLocal, false);
  assert.equal(result.requests, 1);
  assert.equal(server.log.put.length, 0);
  assert.equal(server.resources.get(unsupportedPath).data, unsupportedIcs);
  console.log("PASS unsupported remote X-LISTS-STATE: untouched, no write");

  // Exact identity: noncanonical href aliases fail closed before any request.
  let reads = 0;
  const noRead = async () => { reads += 1; throw new Error("must not read"); };
  for (const badHref of [
    `${origin}/cal/tasks/../tasks/task-1.ics`,
    `${origin}/cal/tasks/%74ask-1.ics`,
    `${origin}/cal/other/task-1.ics`,
    `${origin}/cal/tasks/a/b.ics`,
    `${origin}/cal/tasks/task-1.ics?x=1`,
    "/cal/tasks/task-1.ics",
  ]) {
    result = await syncVtodo({
      ...baseOptions,
      readInventory: noRead,
      sidecar: makeSidecar(origin, { href: badHref }),
      local: fields(),
      persistAttempt: () => {},
    });
    assert.equal(result.requests, 0, `alias ${badHref} is rejected before network`);
    assert.equal(result.status, "error");
  }
  assert.equal(reads, 0);
  console.log("PASS strict href aliases fail closed before network");
}

function testPureInventoryChecks(origin) {
  const collection = `${origin}/cal/tasks/`;
  const href = `${origin}/cal/tasks/custom-name.ics`;
  const base = {
    collection: { href: "/cal/tasks/", url: collection },
    strict: true,
    items: [{
      href: "/cal/tasks/custom-name.ics", url: href,
      etag: '"e1"', calendarData: todoIcs({ uid: "task-1", title: "Remote" }),
      preview: { uid: "task-1" }, skipped: null, supported: true, status: 200,
    }],
  };
  const target = resolveInventoryTarget(base, { collection, uid: "task-1", href });
  assert.equal(target.kind, "present");
  assert.equal(target.href, href);

  assert.equal(resolveInventoryTarget({ ...base, strict: false }, { collection, uid: "task-1", href }).reason,
    "incomplete-inventory", "non-strict inventory is never proof");
  assert.equal(resolveInventoryTarget({
    ...base, items: [{ ...base.items[0], calendarData: todoIcs({ uid: "other" }), preview: { uid: "task-1" } }],
  }, { collection, uid: "task-1", href }).reason, "remote-uid-mismatch");
  assert.equal(resolveInventoryTarget({
    ...base, items: [{ ...base.items[0], preview: { uid: "task-1" } }],
  }, { collection, uid: "task-1", href: `${origin}/cal/tasks/other.ics` }).reason, "uid-at-other-href");
  assert.equal(resolveInventoryTarget({
    ...base, items: [{ ...base.items[0], preview: { uid: "task-1" } }],
  }, { collection, uid: "task-1", href: `${origin}/cal/tasks/%63ustom-name.ics` }).reason, "non-canonical-href");
  assert.equal(resolveInventoryTarget({
    ...base,
    items: [base.items[0], {
      ...base.items[0], href: "/cal/tasks/duplicate-uid.ics", url: `${origin}/cal/tasks/duplicate-uid.ics`,
    }],
  }, { collection, uid: "task-1", href }).reason, "uid-at-other-href");
  console.log("PASS inventory exact href/UID checks and incomplete-inventory refusal");
}

async function main() {
  testCompletionMapping();
  testMappingAndOptionalPreservation();
  const server = createServer();
  const origin = await server.start();
  try {
    testPureInventoryChecks(origin);
    await runLoopback(origin, server);
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
  console.log("ALL CHECKS PASSED");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
