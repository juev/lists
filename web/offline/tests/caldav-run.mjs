// Real-browser checks for W6 manual CalDAV list sync orchestration.
// Actual app version-2 IndexedDB in Chromium, synthetic loopback DAV server,
// plus an optional real Radicale 3.9.4 run when RADICALE_PYTHON/RADICALE_BIN is set.
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { MAX_WRITES_PER_PASS } from "../caldav-run.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright-core");
const chromiumPath = [
  process.env.CHROMIUM,
  "/opt/hermes/tools/chromium-1254/chrome-linux64/chrome",
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
].filter(Boolean).find((candidate) => {
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
});
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");

const USER = "probe";
const PASSWORD = "run-secret-521"; // synthetic loopback credential, test-only
const AUTH_VALUE = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}`;
const XML_TYPE = "application/xml; charset=utf-8";
const pageErrors = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  throw new Error("Timed out waiting for condition");
}

const escXml = (text) => String(text)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");
const unescXml = (text) => text
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function todoIcs({
  uid = "task-1", title = "Task", notes = "", start = null, due = null,
  completed = null, extra = [],
} = {}) {
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VTODO",
    `UID:${uid}`, "DTSTAMP:20260101T000000Z", `SUMMARY:${title}`];
  if (notes) lines.push(`DESCRIPTION:${notes.replace(/\n/g, "\\n")}`);
  if (start) lines.push(start.length === 10
    ? `DTSTART;VALUE=DATE:${start.replaceAll("-", "")}`
    : `DTSTART:${start.replaceAll("-", "").replace(":", "")}00`);
  if (due) lines.push(due.length === 10
    ? `DUE;VALUE=DATE:${due.replaceAll("-", "")}`
    : `DUE:${due.replaceAll("-", "").replace(":", "")}00`);
  if (completed) lines.push("STATUS:COMPLETED", `COMPLETED:${completed}`, "PERCENT-COMPLETE:100");
  else lines.push("STATUS:NEEDS-ACTION");
  lines.push(...extra);
  lines.push("END:VTODO", "END:VCALENDAR", "");
  return lines.join("\r\n");
}

const eventIcs = [
  "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN",
  "BEGIN:VEVENT", "UID:event-only", "DTSTAMP:20260101T000000Z", "SUMMARY:Event",
  "END:VEVENT", "END:VCALENDAR", "",
].join("\r\n");

async function startAppServer() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push(pathname);
    if (pathname === "/blank") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><title>blank</title>");
      return;
    }
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const target = path.resolve(APP_ROOT, relative);
    if (!target.startsWith(APP_ROOT + path.sep)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("forbidden");
      return;
    }
    try {
      const body = await fsp.readFile(target);
      const type = target.endsWith(".html") ? "text/html; charset=utf-8"
        : target.endsWith(".css") ? "text/css; charset=utf-8"
          : /\.m?js$/.test(target) ? "text/javascript; charset=utf-8"
            : target.endsWith(".webmanifest") ? "application/manifest+json; charset=utf-8"
              : "application/octet-stream";
      res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, requests, port: server.address().port };
}

function createDavServer(appOrigin) {
  const resources = new Map();
  const log = [];
  let etagSeq = 0;
  let loseNextPut = false;
  let failVerifyAfterLost = false;
  let failNextReports = 0;
  let failReportsAfterPut = 0;
  let delayNextReportMs = 0;
  let raceNextPut = null;
  let putDelayMs = 0;
  let delayNextPut = false;
  const nextEtag = () => `"e${++etagSeq}"`;

  const corsHeaders = (extra = {}) => ({
    "Access-Control-Allow-Origin": appOrigin,
    "Access-Control-Allow-Methods": "OPTIONS, PROPFIND, REPORT, PUT, GET, DELETE, MKCALENDAR",
    "Access-Control-Allow-Headers": "Authorization, Depth, Content-Type, If-Match, If-None-Match",
    "Access-Control-Expose-Headers": "DAV, ETag, WWW-Authenticate",
    "Cache-Control": "no-store",
    ...extra,
  });
  const send = (res, status, type, body, extra = {}) => {
    res.writeHead(status, corsHeaders({ "Content-Type": type, ...extra }));
    res.end(body);
  };
  const reportXml = (collectionPath) => {
    const rows = [];
    for (const [pathname, resource] of resources) {
      if (!pathname.startsWith(collectionPath) || pathname === collectionPath) continue;
      if (pathname.slice(collectionPath.length).includes("/")) continue;
      rows.push(`<D:response><D:href>${escXml(pathname)}</D:href>`
        + `<D:propstat><D:prop><D:getetag>${escXml(resource.etag)}</D:getetag>`
        + `<C:calendar-data>${escXml(resource.data)}</C:calendar-data></D:prop>`
        + `<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`);
    }
    return `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${rows.join("")}</D:multistatus>`;
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;
    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders());
      res.end();
      return;
    }
    if (req.headers.authorization !== AUTH_VALUE) {
      send(res, 401, "text/plain", "unauthorized", { "WWW-Authenticate": 'Basic realm="test"' });
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk.toString("utf8");
    log.push({
      method: req.method, path: pathname,
      headers: { ...req.headers }, body,
    });
    if (req.method === "REPORT") {
      if (delayNextReportMs > 0) {
        const wait = delayNextReportMs;
        delayNextReportMs = 0;
        await sleep(wait);
      }
      if (failNextReports > 0) {
        failNextReports -= 1;
        send(res, 500, "text/plain", "temporary report failure");
        return;
      }
      send(res, 207, XML_TYPE, reportXml(pathname));
      return;
    }
    if (req.method === "PUT") {
      if (failReportsAfterPut > 0) {
        failNextReports += failReportsAfterPut;
        failReportsAfterPut = 0;
      }
      if (delayNextPut) {
        delayNextPut = false;
        await sleep(putDelayMs);
      }
      if (raceNextPut) {
        const race = raceNextPut;
        raceNextPut = null;
        const current = resources.get(pathname);
        if (current) resources.set(pathname, { data: race.data, etag: nextEtag() });
      }
      const current = resources.get(pathname);
      const reject = () => send(res, 412, "text/plain", "precondition failed");
      if (req.headers["if-none-match"] === "*") {
        if (current) { reject(); return; }
        const etag = nextEtag();
        resources.set(pathname, { data: body, etag });
        if (loseNextPut) {
          loseNextPut = false;
          if (failVerifyAfterLost) { failVerifyAfterLost = false; failNextReports = 1; }
          send(res, 500, "text/plain", "lost acknowledgement after commit");
          return;
        }
        send(res, 201, "text/plain", "", { ETag: etag });
        return;
      }
      if (req.headers["if-match"]) {
        if (!current || current.etag !== req.headers["if-match"]) { reject(); return; }
        const etag = nextEtag();
        resources.set(pathname, { data: body, etag });
        if (loseNextPut) {
          loseNextPut = false;
          if (failVerifyAfterLost) { failVerifyAfterLost = false; failNextReports = 1; }
          send(res, 500, "text/plain", "lost acknowledgement after commit");
          return;
        }
        send(res, 200, "text/plain", "", { ETag: etag });
        return;
      }
      send(res, 400, "text/plain", "conditional headers required");
      return;
    }
    send(res, 405, "text/plain", "method not allowed");
  });

  async function start() {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    return `http://127.0.0.1:${server.address().port}`;
  }
  return {
    server,
    log,
    start,
    nextEtag,
    seed(pathname, data, etag = nextEtag()) {
      resources.set(pathname, { data, etag });
      return etag;
    },
    update(pathname, data, etag = nextEtag()) {
      resources.set(pathname, { data, etag });
      return etag;
    },
    remove(pathname) { resources.delete(pathname); },
    get(pathname) { return resources.get(pathname); },
    paths() { return [...resources.keys()].sort(); },
    armLost(value = true) { loseNextPut = value; },
    armFailVerifyAfterLost(value = true) { failVerifyAfterLost = value; },
    armFailReports(count = 1) { failNextReports = count; },
    armFailReportAfterPut(count = 1) { failReportsAfterPut = count; },
    armDelayNextReport(ms = 100) { delayNextReportMs = ms; },
    armRace(data) { raceNextPut = { data }; },
    armPutDelay(ms) { putDelayMs = ms; delayNextPut = true; },
    reset() {
      resources.clear();
      log.length = 0;
      etagSeq = 0;
      loseNextPut = false;
      failVerifyAfterLost = false;
      failNextReports = 0;
      failReportsAfterPut = 0;
      delayNextReportMs = 0;
      raceNextPut = null;
      putDelayMs = 0;
      delayNextPut = false;
    },
  };
}

async function installHelpers(page) {
  await page.evaluate(async () => {
    const run = await import("/caldav-run.mjs");
    const store = await import("/caldav-store.mjs");
    const req = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("request failed"));
    });
    const txDone = (tx) => new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("tx failed"));
      tx.onabort = () => reject(tx.error || new Error("tx aborted"));
    });
    const openDb = () => new Promise((resolve, reject) => {
      const open = indexedDB.open("lists-offline");
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error || new Error("open failed"));
      open.onblocked = () => reject(new Error("open blocked"));
    });
    const all = async (db, name) => {
      const tx = db.transaction(name, "readonly");
      const done = txDone(tx);
      const values = await req(tx.objectStore(name).getAll());
      await done;
      return values;
    };
    const read = async (db, name, key) => {
      const tx = db.transaction(name, "readonly");
      const done = txDone(tx);
      const value = await req(tx.objectStore(name).get(key));
      await done;
      return value;
    };
    let orderCounter = 1;
    const addLocalTask = async (db, listId, title) => {
      const task = {
        id: crypto.randomUUID(), list: listId, parent: null, title, notes: "",
        start: null, due: null, remind: null, priority: "none", tags: [],
        repeat: null, done: null, wontDo: false, project: false, attachments: [],
      };
      const tx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
      const done = txDone(tx);
      try {
        tx.objectStore("tasks").put(task);
        tx.objectStore("order").put({
          key: `task:${task.id}`, value: Date.now() * 1000000 + (orderCounter++ % 1000000),
        });
        const sidecar = await store.recordCaldavEdit(tx, null, task);
        await done;
        return { task, sidecar };
      } catch (error) {
        try { tx.abort(); } catch {}
        await done.catch(() => {});
        throw error;
      }
    };
    const editTask = async (db, id, patch) => {
      const tx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
      const done = txDone(tx);
      try {
        const current = await req(tx.objectStore("tasks").get(id));
        if (!current) throw new Error("task missing");
        const next = { ...current, ...patch };
        tx.objectStore("tasks").put(next);
        const sidecar = await store.recordCaldavEdit(tx, current, next);
        await done;
        return { task: next, sidecar };
      } catch (error) {
        try { tx.abort(); } catch {}
        await done.catch(() => {});
        throw error;
      }
    };
    const readStores = async () => {
      const db = await openDb();
      try {
        const names = ["lists", "tasks", "order", "settings", "caldavBindings", "caldavTasks"];
        const tx = db.transaction(names, "readonly");
        const done = txDone(tx);
        const values = await Promise.all(names.map((name) => req(tx.objectStore(name).getAll())));
        await done;
        return Object.fromEntries(names.map((name, index) => [name, values[index]]));
      } finally { db.close(); }
    };
    const sync = async (selection) => {
      const db = await openDb();
      try { return await run.syncCaldavList(db, selection); } finally { db.close(); }
    };
    const startSync = (selection) => {
      window.__runSync = (async () => {
        const db = await openDb();
        try { return await run.syncCaldavList(db, selection); } finally { db.close(); }
      })();
    };
    window.__cr = {
      run, store, req, txDone, openDb, all, read, addLocalTask, editTask, readStores, sync, startSync,
      MAX_WRITES: undefined,
    };
  });
}

async function openAppPage(context, origin) {
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/`, { waitUntil: "load" });
  await page.waitForFunction(() => document.documentElement.dataset.ready === "1", null, { timeout: 15000 });
  await installHelpers(page);
  return page;
}

async function readStores(page) {
  return page.evaluate(() => window.__cr.readStores());
}
const taskFor = (stores, id) => stores.tasks.find((row) => row.id === id);
const sidecarFor = (stores, taskId) => stores.caldavTasks.find((row) => row.taskId === taskId);
const bindingFor = (stores, listId) => stores.caldavBindings.find((row) => row.listId === listId);
const orderForTask = (stores, taskId) => stores.order.find((row) => row.key === `task:${taskId}`);

function assertNoSecret(stores, label) {
  const text = JSON.stringify(stores);
  assert.equal(text.includes(PASSWORD), false, `${label}: password leaked into storage`);
  assert.equal(text.includes(AUTH_VALUE.slice(6)), false, `${label}: auth header leaked into storage`);
  for (const sidecar of stores.caldavTasks) {
    assert.equal(/password|authorization|credential/i.test(JSON.stringify(sidecar)), false,
      `${label}: credential field leaked into sidecar`);
  }
  for (const binding of stores.caldavBindings) {
    assert.equal(/password|authorization|credential/i.test(JSON.stringify(binding)), false,
      `${label}: credential field leaked into binding`);
  }
}

function makeSelection(origin, collection, extra = {}) {
  return {
    endpoint: `${origin}/dav/`,
    collection,
    name: "Cal Tasks",
    principal: "/principals/probe/",
    username: USER,
    password: PASSWORD,
    ...extra,
  };
}

async function freshScenario(browser, appOrigin) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  const page = await openAppPage(context, appOrigin);
  return { context, page };
}

async function testImportAndActualAppStorage(browser, appOrigin, dav) {
  console.log("== import supported unseen into actual app v2 storage; skip unsupported untouched");
  dav.reset();
  const collection = `${davOrigin}/dav/cal/`;
  const wirePath = "/dav/cal/imported-wire-name.ics";
  const secondPath = "/dav/cal/second-uid.ics";
  const eventPath = "/dav/cal/event.ics";
  const statePath = "/dav/cal/native-state.ics";
  const repeatPath = "/dav/cal/recurrence.ics";
  const firstEtag = dav.seed(wirePath, todoIcs({
    uid: "remote-uid-1", title: "Remote one", notes: "Line 1\nLine 2",
    start: "2026-02-01", due: "2026-02-02",
    extra: ["PRIORITY:1", "CATEGORIES:home,work"],
  }));
  const secondEtag = dav.seed(secondPath, todoIcs({
    uid: "remote-uid-2", title: "Remote done", completed: "20260102T030405Z",
  }));
  const eventData = eventIcs;
  dav.seed(eventPath, eventData);
  const stateData = todoIcs({
    uid: "native-uid", title: "Native state", extra: ["X-LISTS-STATE:opaque"],
  });
  dav.seed(statePath, stateData);
  const repeatData = todoIcs({
    uid: "repeat-uid", title: "Repeater", extra: ["RRULE:FREQ=DAILY"],
  });
  dav.seed(repeatPath, repeatData);

  const { context, page } = await freshScenario(browser, appOrigin);
  const result = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(result.createdList, true);
  assert.equal(result.collection, collection);
  assert.equal(result.reports, 1, "the strict initial REPORT is shared by the whole read-only import pass");
  assert.equal(result.writes, 0);
  assert.deepEqual(result.counts, {
    completed: 2, partial: 0, conflict: 0, skip: 3, pending: 0, error: 0,
  });
  assert.equal(result.imported.length, 2);
  const reports = dav.log.filter((item) => item.method === "REPORT");
  const puts = dav.log.filter((item) => item.method === "PUT");
  assert.equal(reports.length, 1);
  assert.equal(puts.length, 0);

  let stores = await readStores(page);
  assert.equal(stores.caldavBindings.length, 1);
  const binding = bindingFor(stores, result.listId);
  assert.deepEqual(binding, {
    listId: result.listId, collection,
    principal: "/principals/probe/", username: USER,
  });
  const list = stores.lists.find((row) => row.id === result.listId);
  assert.deepEqual(list, {
    id: result.listId, name: "Cal Tasks", color: "", icon: "", archived: false,
    sort: "due", showDone: false, defaultPriority: "none", defaultDueToday: false,
  });
  assert.equal(stores.tasks.length, 2);
  const first = taskFor(stores, "remote-uid-1");
  assert.deepEqual(first, {
    id: "remote-uid-1", list: result.listId, parent: null, title: "Remote one",
    notes: "Line 1\nLine 2", start: "2026-02-01", due: "2026-02-02", remind: null,
    priority: "high", tags: ["home", "work"], repeat: null, done: null,
    wontDo: false, project: false, attachments: [],
  });
  const second = taskFor(stores, "remote-uid-2");
  assert.equal(second.done !== null, true, "completed remote task is closed locally");
  assert.match(second.done, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.equal(second.wontDo, false);
  const firstSidecar = sidecarFor(stores, "remote-uid-1");
  assert.deepEqual(firstSidecar, {
    taskId: "remote-uid-1", listId: result.listId, uid: "remote-uid-1",
    href: `${davOrigin}${wirePath}`, baseETag: firstEtag,
    baseFields: {
      title: "Remote one", notes: "Line 1\nLine 2",
      start: "2026-02-01", due: "2026-02-02", completion: null,
    },
    revision: 1, dirty: false, completion: null, attempt: null, conflict: null,
  }, "import keeps exact non-UID wire target and existing sidecar shape");
  const secondSidecar = sidecarFor(stores, "remote-uid-2");
  assert.equal(secondSidecar.href, `${davOrigin}${secondPath}`);
  assert.equal(secondSidecar.baseETag, secondEtag);
  assert.deepEqual(secondSidecar.baseFields, {
    title: "Remote done", notes: "", start: null, due: null, completion: "2026-01-02T03:04:05Z",
  });
  assert.equal(secondSidecar.completion, "2026-01-02T03:04:05Z");
  assert.ok(orderForTask(stores, "remote-uid-1"));
  assert.ok(orderForTask(stores, "remote-uid-2"));
  assert.equal(taskFor(stores, "native-uid"), undefined);
  assert.equal(taskFor(stores, "repeat-uid"), undefined);
  assert.equal(taskFor(stores, "event-only"), undefined);
  assertNoSecret(stores, "after import");
  assert.equal(dav.get(statePath).data, stateData, "unsupported native state object untouched");
  assert.equal(dav.get(repeatPath).data, repeatData, "unsupported recurrence object untouched");
  assert.equal(dav.get(eventPath).data, eventData, "foreign event untouched");

  // The actual app renders the imported list from the same v2 database.
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => document.documentElement.dataset.ready === "1", null, { timeout: 15000 });
  await installHelpers(page);
  assert.equal(await page.locator(`[data-view="list:${result.listId}"]`).count(), 1);

  // A second pass shares one strict REPORT, writes nothing and imports nothing.
  dav.log.length = 0;
  const again = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(again.createdList, false);
  assert.equal(again.reports, 1);
  assert.equal(again.writes, 0);
  assert.equal(again.counts.completed, 2);
  assert.equal(again.counts.skip, 3);
  assert.equal(again.counts.pending, 0);
  assert.equal(dav.log.filter((item) => item.method === "REPORT").length, 1);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 0);
  assert.deepEqual(await readStores(page), stores, "a no-edit pass mutates no local row");
  await context.close();
  console.log("PASS actual app v2 import, strict shared first REPORT, exact wire href, unsupported untouched, stable ids");
}

async function testActualAppCreateAndRemotePull(browser, appOrigin, dav) {
  console.log("== actual app creates bound task; runner sends conditional create and pulls remote-only edit");
  dav.reset();
  const collection = `${davOrigin}/dav/cal/`;
  const pathname = "/dav/cal/fixture.ics";
  const etag1 = dav.seed(pathname, todoIcs({ uid: "pull-uid", title: "Before remote change" }));
  const { context, page } = await freshScenario(browser, appOrigin);
  const initial = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(initial.createdList, true);
  assert.equal(initial.counts.completed, 1);

  // Reload so the real app sees the imported bound list, then add a task via UI.
  await page.reload({ waitUntil: "load" });
  await page.waitForFunction(() => document.documentElement.dataset.ready === "1", null, { timeout: 15000 });
  await installHelpers(page);
  await page.locator(`[data-view="list:${initial.listId}"]`).click();
  await page.waitForFunction((id) => document.querySelector("#view-title")?.textContent === "Cal Tasks", initial.listId);
  await page.locator("#new-task").fill("Created in app UI");
  await page.locator("#add-button").click();
  await page.waitForFunction(() => document.querySelector("#toast")?.textContent === "Task added", null, { timeout: 8000 });
  let stores = await readStores(page);
  const created = stores.tasks.find((row) => row.title === "Created in app UI");
  assert.ok(created);
  const createdSidecar = sidecarFor(stores, created.id);
  assert.equal(createdSidecar.dirty, true);
  assert.equal(createdSidecar.baseETag, null);
  assert.equal(createdSidecar.revision, 1);

  dav.log.length = 0;
  const synced = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(synced.writes, 1);
  assert.equal(synced.counts.pending, 0);
  assert.equal(synced.reports, 2, "post-write verification REPORT refreshes the shared report");
  const puts = dav.log.filter((item) => item.method === "PUT");
  assert.equal(puts.length, 1);
  const putPath = `/dav/cal/${encodeURIComponent(createdSidecar.uid)}.ics`;
  assert.equal(puts[0].path, putPath);
  assert.equal(puts[0].headers["if-none-match"], "*");
  assert.match(puts[0].body, /SUMMARY:Created in app UI/);
  assert.match(puts[0].body, new RegExp(`UID:${createdSidecar.uid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  stores = await readStores(page);
  const createdAfter = sidecarFor(stores, created.id);
  assert.equal(createdAfter.dirty, false);
  assert.equal(createdAfter.attempt, null);
  assert.equal(createdAfter.baseETag, dav.get(putPath).etag);
  assert.deepEqual(createdAfter.baseFields, {
    title: "Created in app UI", notes: "", start: null, due: null, completion: null,
  });
  assertNoSecret(stores, "after local create");

  // Remote-only change: one REPORT, no PUT, local task and base advance.
  const etag2 = dav.update(pathname, todoIcs({
    uid: "pull-uid", title: "Pulled from server", notes: "server note",
    start: "2026-03-01", due: "2026-03-02",
  }));
  dav.log.length = 0;
  const pulled = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(pulled.writes, 0);
  assert.equal(pulled.counts.pending, 0);
  assert.equal(pulled.counts.error, 0);
  assert.equal(dav.log.filter((item) => item.method === "REPORT").length, 1);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 0);
  stores = await readStores(page);
  const pulledTask = taskFor(stores, "pull-uid");
  assert.equal(pulledTask.title, "Pulled from server");
  assert.equal(pulledTask.notes, "server note");
  assert.equal(pulledTask.start, "2026-03-01");
  assert.equal(pulledTask.due, "2026-03-02");
  const pulledSidecar = sidecarFor(stores, "pull-uid");
  assert.equal(pulledSidecar.dirty, false);
  assert.equal(pulledSidecar.baseETag, etag2);
  assert.deepEqual(pulledSidecar.baseFields, {
    title: "Pulled from server", notes: "server note",
    start: "2026-03-01", due: "2026-03-02", completion: null,
  });
  assert.equal(dav.get(pathname).etag, etag2);
  assert.equal(etag1 === etag2, false);
  await context.close();
  console.log("PASS app UI local task conditional create + read-only pull updates local rows with one REPORT");
}

async function testMissingAndUnsupportedKnown(browser, appOrigin, dav) {
  console.log("== known missing and newly unsupported objects stay local/remote untouched");
  dav.reset();
  const collection = `${davOrigin}/dav/cal/`;
  const path1 = "/dav/cal/one.ics";
  const path2 = "/dav/cal/two.ics";
  const data1 = todoIcs({ uid: "known-1", title: "Known one" });
  const data2 = todoIcs({ uid: "known-2", title: "Known two" });
  dav.seed(path1, data1);
  dav.seed(path2, data2);
  const { context, page } = await freshScenario(browser, appOrigin);
  const initial = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(initial.counts.completed, 2);

  // Local edit, then remote disappears: no PUT/recreate/delete, dirty stays.
  await page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "known-1", { title: "Local edit while missing" }); }
    finally { db.close(); }
  });
  dav.remove(path1);
  dav.log.length = 0;
  const missing = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(missing.writes, 0);
  assert.equal(missing.counts.pending, 1);
  assert.equal(missing.counts.skip >= 1, true);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 0);
  assert.equal(dav.get(path1), undefined, "missing remote object is not recreated");
  let stores = await readStores(page);
  assert.equal(taskFor(stores, "known-1").title, "Local edit while missing");
  const missingSidecar = sidecarFor(stores, "known-1");
  assert.equal(missingSidecar.dirty, true);
  assert.equal(missingSidecar.attempt, null);

  // Known object becomes unsupported: no overwrite, local edit preserved.
  await page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "known-2", { title: "Local edit on unsupported" }); }
    finally { db.close(); }
  });
  const unsupportedData = todoIcs({
    uid: "known-2", title: "Remote unsupported", extra: ["X-LISTS-STATE:opaque"],
  });
  dav.update(path2, unsupportedData);
  dav.log.length = 0;
  const unsupported = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(unsupported.writes, 0);
  assert.equal(unsupported.counts.error, 0);
  assert.equal(unsupported.counts.skip >= 2, true);
  assert.equal(unsupported.counts.pending, 2);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 0);
  assert.equal(dav.get(path2).data, unsupportedData);
  stores = await readStores(page);
  assert.equal(taskFor(stores, "known-2").title, "Local edit on unsupported");
  const unsupportedSidecar = sidecarFor(stores, "known-2");
  assert.equal(unsupportedSidecar.dirty, true);
  assert.equal(unsupportedSidecar.attempt, null);
  await context.close();
  console.log("PASS known missing/unsupported: no delete, recreate, overwrite or attempt");
}

async function testLostAckAndUncertainNoRetry(browser, appOrigin, dav) {
  console.log("== lost ack recovery and unverified persisted attempt without retry");
  dav.reset();
  const collection = `${davOrigin}/dav/cal/`;
  const pathname = "/dav/cal/lost.ics";
  dav.seed(pathname, todoIcs({ uid: "lost-uid", title: "Base" }));
  const { context, page } = await freshScenario(browser, appOrigin);
  await page.evaluate((selection) => window.__cr.sync(selection), makeSelection(davOrigin, collection));
  await page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "lost-uid", { title: "Lost ack edit" }); }
    finally { db.close(); }
  });

  // Server applies the write, then drops the response. Runner verifies with REPORT.
  dav.log.length = 0;
  dav.armLost(true);
  const recovered = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(recovered.writes, 1);
  assert.equal(recovered.counts.error, 0);
  assert.equal(recovered.counts.pending, 0);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 1, "lost response is never retried");
  assert.equal(dav.log.filter((item) => item.method === "REPORT").length, 2);
  assert.match(dav.get(pathname).data, /SUMMARY:Lost ack edit/);
  let stores = await readStores(page);
  let sidecar = sidecarFor(stores, "lost-uid");
  assert.equal(sidecar.attempt, null, "verified fresh read acknowledges the persisted attempt");
  assert.equal(sidecar.dirty, false);
  assert.equal(sidecar.baseETag, dav.get(pathname).etag);
  assert.equal(sidecar.baseFields.title, "Lost ack edit");

  // Now lose the response AND fail the verification REPORT: uncertain, no retry.
  await page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "lost-uid", { title: "Uncertain edit" }); }
    finally { db.close(); }
  });
  dav.log.length = 0;
  dav.armLost(true);
  dav.armFailVerifyAfterLost(true);
  const uncertain = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(uncertain.writes, 1);
  assert.equal(uncertain.counts.error, 1);
  assert.equal(uncertain.counts.pending, 1);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 1);
  stores = await readStores(page);
  sidecar = sidecarFor(stores, "lost-uid");
  assert.ok(sidecar.attempt && typeof sidecar.attempt === "object", "persisted attempt remains");
  assert.equal(sidecar.attempt.baseETag, sidecar.baseETag);
  assert.match(sidecar.attempt.body, /SUMMARY:Uncertain edit/);
  assert.deepEqual(sidecar.attempt.fields, {
    title: "Uncertain edit", notes: "", start: null, due: null, completion: null,
  });
  assert.equal(sidecar.dirty, true);
  assert.match(dav.get(pathname).data, /SUMMARY:Uncertain edit/);

  // Next explicit pass only reads REPORT to recover the exact attempt; no PUT.
  dav.log.length = 0;
  const recoverNext = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(recoverNext.writes, 0);
  assert.equal(recoverNext.counts.error, 0);
  assert.equal(recoverNext.counts.pending, 0);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 0,
    "uncertain attempt is recovered by read, never blindly resent");
  stores = await readStores(page);
  sidecar = sidecarFor(stores, "lost-uid");
  assert.equal(sidecar.attempt, null);
  assert.equal(sidecar.dirty, false);
  assert.equal(sidecar.baseETag, dav.get(pathname).etag);
  await context.close();
  console.log("PASS lost ack verifies with fresh REPORT; unverified attempt persists and recovers without retry");
}

async function testPrecondition412ReleaseAndNewerAck(browser, appOrigin, dav) {
  console.log("== 412 safe release keeps dirty; verified ack preserves newer local edit");
  dav.reset();
  const collection = `${davOrigin}/dav/cal/`;
  const pathname = "/dav/cal/race.ics";
  dav.seed(pathname, todoIcs({ uid: "race-uid", title: "Base" }));
  const { context, page } = await freshScenario(browser, appOrigin);
  await page.evaluate((selection) => window.__cr.sync(selection), makeSelection(davOrigin, collection));
  await page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "race-uid", { title: "Mine" }); }
    finally { db.close(); }
  });
  dav.log.length = 0;
  dav.armRace(todoIcs({ uid: "race-uid", title: "Other device" }));
  const conflict = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(conflict.writes, 1);
  assert.equal(conflict.counts.conflict, 1);
  assert.equal(conflict.counts.pending, 1);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 1, "412 never blindly retried");
  assert.match(dav.get(pathname).data, /SUMMARY:Other device/);
  let stores = await readStores(page);
  const sidecar = sidecarFor(stores, "race-uid");
  assert.equal(sidecar.attempt, null, "definitely rejected attempt released by exact id");
  assert.equal(sidecar.dirty, true, "local edit stays dirty");
  assert.equal(taskFor(stores, "race-uid").title, "Mine");
  assert.equal(sidecar.baseFields.title, "Base");
  await context.close();

  // A newer local edit during an in-flight PUT: ack advances only baseline.
  dav.reset();
  const collection2 = `${davOrigin}/dav/cal/`;
  dav.seed(pathname, todoIcs({ uid: "newer-uid", title: "Base newer" }));
  const second = await freshScenario(browser, appOrigin);
  await second.page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection2));
  await second.page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "newer-uid", { title: "First edit" }); }
    finally { db.close(); }
  });
  dav.log.length = 0;
  dav.armPutDelay(350);
  await second.page.evaluate((selection) => window.__cr.startSync(selection),
    makeSelection(davOrigin, collection2));
  await waitFor(() => dav.log.some((item) => item.method === "PUT"));
  // While the first PUT is in flight, make a newer local edit.
  await second.page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "newer-uid", { title: "Second edit" }); }
    finally { db.close(); }
  });
  const acked = await second.page.evaluate(() => window.__runSync);
  assert.equal(acked.writes, 1);
  assert.equal(acked.counts.partial, 1);
  assert.equal(acked.counts.pending, 1);
  stores = await readStores(second.page);
  let newerSidecar = sidecarFor(stores, "newer-uid");
  assert.equal(newerSidecar.dirty, true, "newer local edit stays pending");
  assert.equal(newerSidecar.attempt, null, "verified ack cleared old attempt");
  assert.equal(newerSidecar.baseFields.title, "First edit", "verified baseline advanced");
  assert.equal(newerSidecar.baseETag, dav.get(pathname).etag);
  assert.equal(taskFor(stores, "newer-uid").title, "Second edit", "newer local task preserved");
  assert.equal(newerSidecar.revision, 3);

  dav.log.length = 0;
  const next = await second.page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection2));
  assert.equal(next.writes, 1);
  assert.equal(next.counts.pending, 0);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 1);
  assert.equal(dav.log.find((item) => item.method === "PUT").headers["if-match"], newerSidecar.baseETag);
  assert.match(dav.get(pathname).data, /SUMMARY:Second edit/);
  stores = await readStores(second.page);
  newerSidecar = sidecarFor(stores, "newer-uid");
  assert.equal(newerSidecar.dirty, false);
  assert.equal(newerSidecar.attempt, null);
  assert.equal(newerSidecar.baseFields.title, "Second edit");
  await second.context.close();
  console.log("PASS 412 releases exact attempt keep dirty; ack advances baseline and preserves newer local revision");
}

async function testWriteCapPending(browser, appOrigin, dav) {
  console.log("== write cap bounds a pass and reports remaining pending tasks");
  dav.reset();
  const collection = `${davOrigin}/dav/cal/`;
  const { context, page } = await freshScenario(browser, appOrigin);
  const initial = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(initial.createdList, true);
  const total = MAX_WRITES_PER_PASS + 2;
  const created = await page.evaluate(async ({ listId, total }) => {
    const db = await window.__cr.openDb();
    const result = [];
    try {
      for (let index = 0; index < total; index += 1) {
        result.push(await window.__cr.addLocalTask(db, listId, `Capped task ${index}`));
      }
    } finally { db.close(); }
    return result.map((item) => ({ taskId: item.task.id, uid: item.sidecar.uid }));
  }, { listId: initial.listId, total });
  assert.equal(created.length, total);

  dav.log.length = 0;
  const first = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(first.writes, MAX_WRITES_PER_PASS);
  assert.equal(first.counts.completed, MAX_WRITES_PER_PASS);
  assert.equal(first.counts.pending, 2);
  assert.equal(first.counts.error, 0);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, MAX_WRITES_PER_PASS);
  let stores = await readStores(page);
  const dirtyIds = new Set(stores.caldavTasks.filter((row) => row.dirty).map((row) => row.taskId));
  assert.equal(dirtyIds.size, 2);
  for (const row of stores.caldavTasks.filter((entry) => entry.dirty)) {
    assert.equal(row.attempt, null);
  }
  const writtenCount = stores.caldavTasks.filter((row) => !row.dirty
    && dav.get(`/dav/cal/${encodeURIComponent(row.uid)}.ics`)).length;
  assert.equal(writtenCount, MAX_WRITES_PER_PASS);

  dav.log.length = 0;
  const second = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(second.writes, 2);
  assert.equal(second.counts.pending, 0);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 2);

  dav.log.length = 0;
  const third = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(third.writes, 0);
  assert.equal(third.reports, 1);
  assert.equal(third.counts.pending, 0);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 0);
  assert.equal(dav.log.filter((item) => item.method === "REPORT").length, 1);
  stores = await readStores(page);
  assert.equal(stores.caldavTasks.filter((row) => row.dirty).length, 0);
  await context.close();
  console.log(`PASS write cap=${MAX_WRITES_PER_PASS}: pending reported, next pass drains, clean pass writes nothing`);
}

async function testLocksAndTwoPages(browser, appOrigin, dav) {
  console.log("== Web Locks fail closed; two same-context pages serialize one collection");
  dav.reset();
  const collection = `${davOrigin}/dav/cal/`;
  dav.seed("/dav/cal/lock-a.ics", todoIcs({ uid: "lock-a", title: "Lock A" }));
  dav.seed("/dav/cal/lock-b.ics", todoIcs({ uid: "lock-b", title: "Lock B" }));

  // Fail closed when navigator.locks is unavailable: no REPORT, no local writes.
  const lockedContext = await browser.newContext({ serviceWorkers: "block" });
  const lockedPage = await openAppPage(lockedContext, appOrigin);
  const unavailable = await lockedPage.evaluate(async (selection) => {
    const descriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "locks");
    let patched = false;
    try {
      Object.defineProperty(Navigator.prototype, "locks", { configurable: true, value: undefined });
      patched = navigator.locks === undefined;
      const db = await window.__cr.openDb();
      try {
        await window.__cr.run.syncCaldavList(db, selection);
        return { patched, threw: false };
      } catch (error) {
        return { patched, threw: true, code: error?.code ?? null, name: error?.name ?? null };
      } finally { db.close(); }
    } finally {
      if (descriptor) Object.defineProperty(Navigator.prototype, "locks", descriptor);
      else delete Navigator.prototype.locks;
    }
  }, makeSelection(davOrigin, collection));
  assert.equal(unavailable.patched, true, "test can simulate missing navigator.locks");
  assert.equal(unavailable.threw, true);
  assert.equal(unavailable.code, "locks-unavailable");
  assert.equal(dav.log.length, 0, "missing lock fails before any network request");
  let stores = await readStores(lockedPage);
  assert.equal(stores.caldavBindings.length, 0);
  assert.equal(stores.tasks.length, 0);
  await lockedContext.close();

  // Two pages in the same browser context share IndexedDB and the Web Lock.
  const context = await browser.newContext({ serviceWorkers: "block" });
  const pageA = await openAppPage(context, appOrigin);
  const pageB = await openAppPage(context, appOrigin);
  dav.log.length = 0;
  const [resultA, resultB] = await Promise.all([
    pageA.evaluate(async (selection) => {
      const db = await window.__cr.openDb();
      try { return await window.__cr.run.syncCaldavList(db, selection); }
      finally { db.close(); }
    }, makeSelection(davOrigin, collection)),
    pageB.evaluate(async (selection) => {
      const db = await window.__cr.openDb();
      try { return await window.__cr.run.syncCaldavList(db, selection); }
      finally { db.close(); }
    }, makeSelection(davOrigin, collection)),
  ]);
  assert.equal([resultA.createdList, resultB.createdList].filter(Boolean).length, 1,
    "one page creates the binding, the second reuses it");
  assert.equal(resultA.counts.error + resultB.counts.error, 0);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 0);
  stores = await readStores(pageA);
  assert.equal(stores.caldavBindings.length, 1);
  assert.equal(stores.tasks.length, 2);
  assert.equal(stores.caldavTasks.length, 2);
  assert.equal(stores.lists.filter((row) => row.id !== "inbox").length, 1);
  assert.equal(dav.log.filter((item) => item.method === "REPORT").length, 2,
    "each serialized pass has its own shared first REPORT");
  await context.close();
  console.log("PASS missing Web Locks fails closed; two pages serialize and import once");
}

async function testTwoContextSameFieldClash(browser, appOrigin, dav) {
  console.log("== two browser contexts edit same field; second reports conflict without overwrite");
  dav.reset();
  const collection = `${davOrigin}/dav/cal/`;
  const pathname = "/dav/cal/clash.ics";
  dav.seed(pathname, todoIcs({ uid: "clash-uid", title: "Shared base" }));
  const a = await freshScenario(browser, appOrigin);
  const b = await freshScenario(browser, appOrigin);
  const selection = makeSelection(davOrigin, collection);
  const initA = await a.page.evaluate((value) => window.__cr.sync(value), selection);
  const initB = await b.page.evaluate((value) => window.__cr.sync(value), selection);
  assert.equal(initA.createdList, true);
  assert.equal(initB.createdList, true);
  assert.equal(initA.listId === initB.listId, false, "two contexts keep independent bound lists");
  await a.page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "clash-uid", { title: "Edited on A" }); }
    finally { db.close(); }
  });
  await b.page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "clash-uid", { title: "Edited on B" }); }
    finally { db.close(); }
  });
  dav.log.length = 0;
  const wroteA = await a.page.evaluate((value) => window.__cr.sync(value), selection);
  assert.equal(wroteA.writes, 1);
  assert.equal(wroteA.counts.completed, 1);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 1);
  assert.match(dav.get(pathname).data, /SUMMARY:Edited on A/);

  dav.log.length = 0;
  const conflictedB = await b.page.evaluate((value) => window.__cr.sync(value), selection);
  assert.equal(conflictedB.writes, 0, "same-field conflict performs no write");
  assert.equal(conflictedB.counts.conflict, 1);
  assert.equal(conflictedB.counts.pending, 1);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 0);
  assert.match(dav.get(pathname).data, /SUMMARY:Edited on A/, "A's winning value stays on server");
  const storesB = await readStores(b.page);
  assert.equal(taskFor(storesB, "clash-uid").title, "Edited on B", "B's local value is preserved");
  const sidecarB = sidecarFor(storesB, "clash-uid");
  assert.equal(sidecarB.dirty, true);
  assert.equal(sidecarB.attempt, null);
  assert.equal(sidecarB.baseFields.title, "Shared base");
  await a.context.close();
  await b.context.close();
  console.log("PASS two-context same-field clash reports conflict and overwrites neither side");
}

async function testCollectionAliasRejected(browser, appOrigin, dav) {
  console.log("== bound collection alias rejected before REPORT/PUT; exact canonical still syncs");
  dav.reset();
  const canonical = `${davOrigin}/dav/cal:1/`;
  const alias = `${davOrigin}/dav/cal%3A1/`;
  const pathname = "/dav/cal:1/alias.ics";
  const seededData = todoIcs({ uid: "alias-uid", title: "Alias base" });
  dav.seed(pathname, seededData);
  const { context, page } = await freshScenario(browser, appOrigin);
  const initial = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, canonical));
  assert.equal(initial.createdList, true);
  assert.equal(initial.collection, canonical);
  assert.equal(initial.counts.completed, 1);

  await page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "alias-uid", { title: "Local edit" }); }
    finally { db.close(); }
  });
  const before = await readStores(page);
  dav.log.length = 0;
  const rejected = await page.evaluate(async (selection) => {
    try { return { ok: true, value: await window.__cr.sync(selection) }; }
    catch (error) { return { ok: false, name: error?.name ?? null, code: error?.code ?? null, message: error?.message ?? null }; }
  }, makeSelection(davOrigin, alias));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, "collection-mismatch");
  assert.equal(dav.log.length, 0, "collection alias must not issue REPORT or PUT to either URL");
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 0);
  assert.deepEqual(await readStores(page), before, "alias rejection mutates no local row");
  assert.equal(dav.get(pathname).data, seededData, "alias rejection leaves remote object untouched");

  dav.log.length = 0;
  const exact = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, canonical));
  assert.equal(exact.createdList, false);
  assert.equal(exact.collection, canonical);
  assert.equal(exact.writes, 1);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 1);
  assert.equal(dav.log.find((item) => item.method === "PUT").path, pathname);
  assert.match(dav.get(pathname).data, /SUMMARY:Local edit/);
  await context.close();
  console.log("PASS decoded-identity alias is rejected conservatively; exact canonical wire URL still writes");
}

async function testRevertedEditClearsOnlyConverged(browser, appOrigin, dav) {
  console.log("== reverted edit clears pending on converged CAS; concurrent newer edit stays pending");
  dav.reset();
  const collection = `${davOrigin}/dav/cal/`;
  const pathname = "/dav/cal/revert.ics";
  const baseData = todoIcs({ uid: "revert-uid", title: "Base" });
  const baseEtag = dav.seed(pathname, baseData);
  const first = await freshScenario(browser, appOrigin);
  await first.page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  await first.page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try {
      await window.__cr.editTask(db, "revert-uid", { title: "Changed" });
      await window.__cr.editTask(db, "revert-uid", { title: "Base" });
    } finally { db.close(); }
  });
  let stores = await readStores(first.page);
  assert.equal(sidecarFor(stores, "revert-uid").dirty, true);
  assert.equal(sidecarFor(stores, "revert-uid").revision, 3);

  dav.log.length = 0;
  const reverted = await first.page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(reverted.writes, 0, "reverted edit needs no PUT");
  assert.equal(reverted.counts.completed, 1);
  assert.equal(reverted.counts.partial, 0);
  assert.equal(reverted.counts.pending, 0);
  assert.equal(reverted.counts.error, 0);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 0);
  assert.equal(dav.log.filter((item) => item.method === "REPORT").length, 1);
  stores = await readStores(first.page);
  const cleanSidecar = sidecarFor(stores, "revert-uid");
  assert.equal(cleanSidecar.dirty, false, "converged reverted edit is no longer pending");
  assert.equal(cleanSidecar.revision, 3);
  assert.equal(cleanSidecar.attempt, null);
  assert.equal(cleanSidecar.baseETag, baseEtag);
  assert.deepEqual(cleanSidecar.baseFields, {
    title: "Base", notes: "", start: null, due: null, completion: null,
  });
  assert.equal(taskFor(stores, "revert-uid").title, "Base");
  assert.equal(dav.get(pathname).data, baseData);
  await first.context.close();

  // Concurrent newer edit during the pass: the stale snapshot must not clear it.
  dav.reset();
  const collection2 = `${davOrigin}/dav/cal/`;
  dav.seed("/dav/cal/a-write.ics", todoIcs({ uid: "a-write", title: "Base A" }));
  dav.seed("/dav/cal/z-revert.ics", todoIcs({ uid: "z-revert", title: "Base Z" }));
  const second = await freshScenario(browser, appOrigin);
  const initial = await second.page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection2));
  assert.equal(initial.counts.completed, 2);
  await second.page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try {
      await window.__cr.editTask(db, "a-write", { title: "Changed A" });
      await window.__cr.editTask(db, "z-revert", { title: "Tmp" });
      await window.__cr.editTask(db, "z-revert", { title: "Base Z" });
    } finally { db.close(); }
  });
  dav.log.length = 0;
  dav.armPutDelay(350);
  await second.page.evaluate((selection) => window.__cr.startSync(selection),
    makeSelection(davOrigin, collection2));
  await waitFor(() => dav.log.some((item) => item.method === "PUT"));
  await second.page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "z-revert", { title: "Newer Z" }); }
    finally { db.close(); }
  });
  const raced = await second.page.evaluate(() => window.__runSync);
  assert.equal(raced.writes, 1);
  assert.equal(raced.counts.partial, 1);
  assert.equal(raced.counts.pending, 1);
  assert.equal(raced.counts.error, 0);
  stores = await readStores(second.page);
  const racedSidecar = sidecarFor(stores, "z-revert");
  assert.equal(racedSidecar.dirty, true, "newer revision is not cleared by stale convergence CAS");
  assert.equal(racedSidecar.revision, 4);
  assert.equal(taskFor(stores, "z-revert").title, "Newer Z");
  assert.equal(racedSidecar.baseFields.title, "Base Z");
  assert.ok(!racedSidecar.dirty || racedSidecar.attempt === null);

  dav.log.length = 0;
  const next = await second.page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection2));
  assert.equal(next.writes, 1);
  assert.equal(next.counts.pending, 0);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 1);
  stores = await readStores(second.page);
  assert.equal(sidecarFor(stores, "z-revert").dirty, false);
  assert.match(dav.get("/dav/cal/z-revert.ics").data, /SUMMARY:Newer Z/);
  await second.context.close();
  console.log("PASS reverted dirty clears only when local/remote/base converge under exact CAS without a write");
}

async function testPrincipalQueryRejected(browser, appOrigin, dav) {
  console.log("== discovered principal with query/fragment is rejected before network or binding persistence");
  dav.reset();
  const collection = `${davOrigin}/dav/cal/`;
  dav.seed("/dav/cal/principal.ics", todoIcs({ uid: "principal-uid", title: "Principal" }));
  const { context, page } = await freshScenario(browser, appOrigin);
  const badPrincipals = [
    `/principals/probe/?token=${PASSWORD}`,
    "/principals/probe/?auth=Bearer%20secret",
    "/principals/probe/#fragment",
  ];
  for (const principal of badPrincipals) {
    const rejected = await page.evaluate(async (selection) => {
      try { return { ok: true, value: await window.__cr.sync(selection) }; }
      catch (error) { return { ok: false, name: error?.name ?? null, message: error?.message ?? null }; }
    }, makeSelection(davOrigin, collection, { principal }));
    assert.equal(rejected.ok, false, `principal ${principal} must be rejected`);
    assert.equal(rejected.name, "TypeError");
    assert.match(rejected.message, /principal/i);
    assert.equal(dav.log.length, 0, "rejected principal performs no network request");
  }
  const stores = await readStores(page);
  assert.equal(stores.caldavBindings.length, 0);
  assert.equal(stores.tasks.length, 0);
  const serialized = JSON.stringify(stores);
  assert.equal(serialized.includes(PASSWORD), false, "no credential-bearing query persisted");
  assert.equal(serialized.includes("token="), false);
  assert.equal(serialized.includes("auth="), false);
  await context.close();
  console.log("PASS discovered principal query/fragment rejected at runner boundary; nothing persisted");
}

async function testPersistedPutResultAnd412FailedReport(browser, appOrigin, dav) {
  console.log("== put result persists before failed verification; 412 releases once and stays conflict");
  dav.reset();
  const collection = `${davOrigin}/dav/cal/`;
  const pathname = "/dav/cal/result.ics";
  const etag1 = dav.seed(pathname, todoIcs({ uid: "result-uid", title: "Base" }));
  const { context, page } = await freshScenario(browser, appOrigin);
  await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  await page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "result-uid", { title: "Sent title" }); }
    finally { db.close(); }
  });
  dav.log.length = 0;
  dav.armFailReportAfterPut(1);
  const unverified = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(unverified.writes, 1);
  assert.equal(unverified.counts.error, 1);
  assert.equal(unverified.counts.pending, 1);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 1);
  const etag2 = dav.get(pathname).etag;
  assert.notEqual(etag2, etag1);
  assert.match(dav.get(pathname).data, /SUMMARY:Sent title/);
  let stores = await readStores(page);
  let sidecar = sidecarFor(stores, "result-uid");
  assert.equal(sidecar.dirty, true);
  assert.equal(sidecar.attempt.resultEtag, etag2,
    "strong response ETag is committed to the exact attempt before verification");
  assert.equal(sidecar.attempt.baseETag, etag1);
  assert.equal(sidecar.baseETag, etag1);

  const etag3 = dav.update(pathname, dav.get(pathname).data);
  assert.notEqual(etag3, etag2);
  dav.log.length = 0;
  const later = await page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(later.writes, 0);
  assert.equal(later.counts.conflict, 1, "known response ETag does not acknowledge a later ETag");
  assert.equal(later.counts.pending, 1);
  assert.equal(later.counts.error, 0);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 0);
  stores = await readStores(page);
  sidecar = sidecarFor(stores, "result-uid");
  assert.equal(sidecar.dirty, true);
  assert.equal(sidecar.attempt.resultEtag, etag2);
  assert.equal(taskFor(stores, "result-uid").title, "Sent title");
  await context.close();

  // 412 with failed verification REPORT: attempt was already released once
  // before the read; final conflict path tolerates that and still counts conflict.
  dav.reset();
  const fourPath = "/dav/cal/four.ics";
  dav.seed(fourPath, todoIcs({ uid: "four-uid", title: "Base four" }));
  const second = await freshScenario(browser, appOrigin);
  await second.page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  await second.page.evaluate(async () => {
    const db = await window.__cr.openDb();
    try { await window.__cr.editTask(db, "four-uid", { title: "Mine four" }); }
    finally { db.close(); }
  });
  dav.log.length = 0;
  dav.armRace(todoIcs({ uid: "four-uid", title: "Other four" }));
  dav.armFailReportAfterPut(1);
  const conflicted = await second.page.evaluate((selection) => window.__cr.sync(selection),
    makeSelection(davOrigin, collection));
  assert.equal(conflicted.writes, 1);
  assert.equal(conflicted.counts.conflict, 1, "definite 412 remains a conflict even if verification fails");
  assert.equal(conflicted.counts.error, 0);
  assert.equal(conflicted.counts.pending, 1);
  assert.equal(conflicted.counts.completed, 0);
  assert.equal(dav.log.filter((item) => item.method === "PUT").length, 1);
  assert.match(dav.get(fourPath).data, /SUMMARY:Other four/);
  stores = await readStores(second.page);
  sidecar = sidecarFor(stores, "four-uid");
  assert.equal(sidecar.attempt, null, "exact 412 attempt released before failed verification");
  assert.equal(sidecar.dirty, true);
  assert.equal(taskFor(stores, "four-uid").title, "Mine four");
  assert.equal(sidecar.baseFields.title, "Base four");
  const conflictDetail = conflicted.details.find((item) => item.taskId === "four-uid");
  assert.equal(conflictDetail.released, true, "already released attempt is tolerated without false error");
  await second.context.close();
  console.log("PASS response result persists exactly; 412 released once before failed read still counts conflict");
}

// --- Optional real Radicale 3.9.4 -------------------------------------------

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function waitPort(port, child, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("Radicale exited during startup");
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      const done = (value) => { socket.destroy(); resolve(value); };
      socket.setTimeout(200, () => done(false));
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
    });
    if (connected) return;
    await sleep(50);
  }
  throw new Error("Radicale did not start");
}
async function startRadicale({ dir, appOrigin }) {
  const port = await freePort();
  const storage = path.join(dir, "storage");
  const users = path.join(dir, "users");
  fs.mkdirSync(storage, { recursive: true });
  fs.writeFileSync(users, `${USER}:${PASSWORD}\n`);
  const headers = `[headers]\nAccess-Control-Allow-Origin = ${appOrigin}\n`
    + "Access-Control-Allow-Methods = OPTIONS, PROPFIND, REPORT, PUT, GET, DELETE, MKCALENDAR\n"
    + "Access-Control-Allow-Headers = Authorization, Depth, Content-Type, If-Match, If-None-Match\n"
    + "Access-Control-Expose-Headers = DAV, ETag, Location, WWW-Authenticate\n\n";
  const config = path.join(dir, "config");
  fs.writeFileSync(config, `[server]\nhosts = 127.0.0.1:${port}\n\n`
    + `[storage]\nfilesystem_folder = ${storage}\n\n`
    + `[auth]\ntype = htpasswd\nhtpasswd_filename = ${users}\nhtpasswd_encryption = plain\ndelay = 0\n\n`
    + `${headers}[logging]\nlevel = info\n`);
  const command = process.env.RADICALE_PYTHON || process.env.RADICALE_BIN || "radicale";
  const prefix = process.env.RADICALE_PYTHON ? ["-m", "radicale"] : [];
  const child = spawn(command, [...prefix, "--config", config], {
    cwd: dir, env: { ...process.env, PYTHONUNBUFFERED: "1" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk.toString(); });
  child.stderr.on("data", (chunk) => { log += chunk.toString(); });
  await waitPort(port, child);
  return {
    origin: `http://localhost:${port}`,
    seedOrigin: `http://127.0.0.1:${port}`,
    log: () => log,
    async kill() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      await Promise.race([exited, sleep(2000)]);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await Promise.race([exited, sleep(1000)]);
      }
    },
  };
}
const mkcalendar = (name, comp) => `<?xml version="1.0"?><C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><D:displayname>${escXml(name)}</D:displayname><C:supported-calendar-component-set><C:comp name="${comp}"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>`;
async function seedDav(url, method, body, headers = {}) {
  const response = await fetch(url, {
    method,
    headers: { Authorization: AUTH_VALUE, ...headers },
    body,
  });
  return { status: response.status, etag: response.headers.get("etag"), text: await response.text() };
}

async function testRealRadicale(browser, appOrigin) {
  const available = Boolean(process.env.RADICALE_PYTHON || process.env.RADICALE_BIN) || (() => {
    try {
      const result = spawn("radicale", ["--version"], { stdio: "ignore" });
      result.on("error", () => {});
      return false;
    } catch { return false; }
  })();
  if (!available) {
    console.log("SKIP real Radicale: set RADICALE_PYTHON or RADICALE_BIN");
    return;
  }
  console.log("== real Radicale 3.9.4 loopback import, local edit conditional PUT and verify");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "caldav-run-radicale-"));
  let radicale = null;
  let context = null;
  try {
    radicale = await startRadicale({ dir: tempDir, appOrigin });
    const collection = `${radicale.seedOrigin}/probe/tasks/`;
    const calendar = await seedDav(collection, "MKCALENDAR", mkcalendar("Radicale Tasks", "VTODO"),
      { "Content-Type": XML_TYPE });
    assert.equal(calendar.status, 201, `MKCALENDAR failed: ${calendar.status}`);
    const fixtureData = todoIcs({ uid: "radicale-uid", title: "From Radicale", notes: "fixture" });
    const seeded = await seedDav(`${collection}fixture-name.ics`, "PUT", fixtureData, {
      "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*",
    });
    assert.equal(seeded.status, 201);
    assert.ok(seeded.etag);

    context = await browser.newContext({ serviceWorkers: "block" });
    const page = await openAppPage(context, appOrigin);
    const selection = {
      endpoint: `${radicale.origin}/`,
      collection: `${radicale.origin}/probe/tasks/`,
      name: "Radicale Tasks",
      principal: "/probe/",
      username: USER,
      password: PASSWORD,
    };
    const panel = page.locator("#caldav-panel");
    await panel.locator(".caldav-summary").click();
    await panel.locator(".caldav-endpoint").fill(selection.endpoint);
    await panel.locator(".caldav-username").fill(selection.username);
    await panel.locator(".caldav-password").fill(selection.password);
    await panel.locator(".caldav-discover").click();
    await panel.locator(".caldav-calendar").selectOption({ label: "Radicale Tasks" });
    await panel.locator(".caldav-preview").click();
    await page.locator(".caldav-sync-confirm").click();
    const completed = "completed 1; partial 0; conflict 0; skip 0; pending 0; error 0.";
    await page.getByText(completed, { exact: true }).waitFor();
    let stores = await readStores(page);
    const task = taskFor(stores, "radicale-uid");
    assert.equal(task.title, "From Radicale");
    assert.equal(sidecarFor(stores, "radicale-uid").href, `${radicale.origin}/probe/tasks/fixture-name.ics`);
    assert.equal(sidecarFor(stores, "radicale-uid").baseETag, seeded.etag);

    await page.evaluate(async () => {
      const db = await window.__cr.openDb();
      try { await window.__cr.editTask(db, "radicale-uid", { title: "Edited locally" }); }
      finally { db.close(); }
    });
    const logBeforeSync = radicale.log().length;
    await page.locator(".caldav-sync-confirm").click();
    await page.getByText(completed, { exact: true }).waitFor();
    stores = await readStores(page);
    const sidecar = sidecarFor(stores, "radicale-uid");
    assert.equal(sidecar.dirty, false);
    assert.equal(sidecar.attempt, null);
    assert.ok(sidecar.baseETag);

    const remote = await fetch(`${collection}fixture-name.ics`, {
      headers: { Authorization: AUTH_VALUE },
    });
    assert.equal(remote.status, 200);
    const remoteText = await remote.text();
    assert.match(remoteText, /SUMMARY:Edited locally/);
    assert.equal(remote.headers.get("etag"), sidecar.baseETag);
    const syncLog = radicale.log().slice(logBeforeSync);
    assert.match(syncLog, /PUT request for '\/probe\/tasks\/fixture-name\.ics'/);
    assert.equal(/DELETE request|MKCALENDAR request/.test(syncLog), false);
    console.log("PASS real Chromium -> Radicale 3.9.4 import and conditional write");
  } finally {
    if (context) await context.close();
    if (radicale) await radicale.kill();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

let davOrigin = "";

async function main() {
  const app = await startAppServer();
  const appOrigin = `http://localhost:${app.port}`;
  const dav = createDavServer(appOrigin);
  davOrigin = await dav.start();
  console.log(`App=${appOrigin} DAV=${davOrigin}`);
  const browser = await chromium.launch({
    executablePath: chromiumPath, headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--host-resolver-rules=MAP localhost 127.0.0.1"],
  });
  try {
    await testImportAndActualAppStorage(browser, appOrigin, dav);
    await testActualAppCreateAndRemotePull(browser, appOrigin, dav);
    await testMissingAndUnsupportedKnown(browser, appOrigin, dav);
    await testLostAckAndUncertainNoRetry(browser, appOrigin, dav);
    await testPrecondition412ReleaseAndNewerAck(browser, appOrigin, dav);
    await testWriteCapPending(browser, appOrigin, dav);
    await testLocksAndTwoPages(browser, appOrigin, dav);
    await testTwoContextSameFieldClash(browser, appOrigin, dav);
    await testCollectionAliasRejected(browser, appOrigin, dav);
    await testRevertedEditClearsOnlyConverged(browser, appOrigin, dav);
    await testPrincipalQueryRejected(browser, appOrigin, dav);
    await testPersistedPutResultAnd412FailedReport(browser, appOrigin, dav);
    await testRealRadicale(browser, appOrigin);
    assert.deepEqual(pageErrors, []);
    console.log("ALL CHECKS PASSED");
  } finally {
    await browser.close();
    await new Promise((resolve) => dav.server.close(resolve));
    await new Promise((resolve) => app.server.close(resolve));
  }
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
