import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright-core");
const chromiumPath = [
  process.env.CHROMIUM,
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
].filter(Boolean).find(candidate => {
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
});
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");
const mime = file => file.endsWith(".html") ? "text/html; charset=utf-8"
  : file.endsWith(".css") ? "text/css; charset=utf-8"
    : /\.m?js$/.test(file) ? "text/javascript; charset=utf-8"
      : file.endsWith(".webmanifest") ? "application/manifest+json; charset=utf-8" : "application/octet-stream";

async function startServer() {
  const requests = [];
  const send = (res, status, type, body) => {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(body);
  };
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push(pathname);
    if (req.method !== "GET") return send(res, 405, "text/plain", "method not allowed");
    if (pathname === "/blank") return send(res, 200, "text/html", "<!doctype html><title>blank</title>");
    if (pathname === "/offline") {
      res.writeHead(301, { Location: "/offline/" });
      return res.end();
    }
    const relative = pathname.startsWith("/offline/") ? pathname.slice("/offline".length) : pathname;
    if (relative === "/not-shell.txt") return send(res, 200, "text/plain", "network-foreign");
    const target = path.resolve(APP_ROOT, relative === "/" ? "index.html" : relative.replace(/^\/+/, ""));
    if (!target.startsWith(APP_ROOT + path.sep)) return send(res, 403, "text/plain", "forbidden");
    try { send(res, 200, mime(target), await fsp.readFile(target)); }
    catch { send(res, 404, "text/plain", "not found"); }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return { server, requests, port: server.address().port };
}

const pageErrors = [];
const READY = `document.documentElement.dataset.ready === "1" && !!navigator.serviceWorker?.controller &&
  document.querySelector("#offline-status")?.textContent.includes("Ready offline")`;
const waitReady = page => page.waitForFunction(READY, null, { timeout: 15000 });
const waitToast = (page, text) =>
  page.waitForFunction(t => document.querySelector("#toast")?.textContent === t, text, { timeout: 8000 });
const waitToastContains = (page, text) =>
  page.waitForFunction(t => (document.querySelector("#toast")?.textContent || "").includes(t), text, { timeout: 8000 });

async function openPage(context, origin, base = "/offline/") {
  const page = await context.newPage();
  page.on("pageerror", err => pageErrors.push(err.message));
  await page.goto(origin + base, { waitUntil: "load" });
  await waitReady(page);
  return page;
}

async function readDB(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-offline");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const names = ["lists", "tasks", "filters", "settings", "imports", "order"];
    const tx = db.transaction(names, "readonly");
    const values = await Promise.all(names.map(name => new Promise((resolve, reject) => {
      const request = tx.objectStore(name).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    })));
    db.close();
    return Object.fromEntries(names.map((name, index) => [name, values[index]]));
  });
}

async function clickView(page, view) {
  await page.locator(`#views button[data-view="${view}"]`).click();
  await page.waitForFunction(v => document.querySelector("#view-title")?.textContent === v,
    { inbox: "Inbox", all: "All", completed: "Completed", home: "Home" }[view]);
}

async function findTask(page, title, selector) {
  await page.evaluate(({ title, selector }) => {
    const article = [...document.querySelectorAll("#tasks .task")]
      .find(row => row.querySelector(".title-text")?.textContent === title);
    if (!article) throw new Error(`Task not found: ${title}`);
    article.querySelector(selector).click();
  }, { title, selector });
}

async function addTask(page, title) {
  await page.locator("#new-task").fill(title);
  await page.locator("#add-button").click();
  await waitToast(page, "Task added");
  await page.waitForFunction(t => [...document.querySelectorAll("#tasks .title-text")].some(el => el.textContent === t), title);
}
async function openEdit(page, title) {
  await findTask(page, title, ".edit-btn");
  await page.locator('.edit-form input[name="title"]').waitFor();
}
async function submitEdit(page) {
  await page.locator(".edit-form").evaluate(form => form.requestSubmit());
  await waitToast(page, "Task saved");
}
async function submitEditExpectError(page, pattern) {
  await page.locator(".edit-form").evaluate(form => form.requestSubmit());
  await page.waitForFunction(() => (document.querySelector(".form-error")?.textContent || "").trim().length > 0);
  const message = await page.locator(".form-error").textContent();
  if (pattern) assert.match(message, pattern);
  return message;
}
async function broadcastChanged(page) {
  await page.evaluate(() => {
    const changeChannel = new BroadcastChannel("lists-offline");
    changeChannel.postMessage({ type: "changed" });
    changeChannel.close();
  });
}
const toggleTask = (page, title) => findTask(page, title, ".check");
const checkLabel = (page, title) => page.evaluate(t => {
  const article = [...document.querySelectorAll("#tasks .task")]
    .find(row => row.querySelector(".title-text")?.textContent === t);
  return article?.querySelector(".check")?.getAttribute("aria-label");
}, title);

async function upload(page, name, content, expectedStatus) {
  await page.locator("#import-file").setInputFiles({
    name, mimeType: "application/json",
    buffer: Buffer.isBuffer(content) ? content : Buffer.from(content),
  });
  await page.waitForFunction(sub => (document.querySelector("#import-status")?.textContent || "").includes(sub), expectedStatus, { timeout: 8000 });
}

const task = (id, extra = {}) => ({
  id, list: "inbox", parent: null, title: `Task ${id}`, notes: "", start: null, due: null,
  remind: null, priority: "none", tags: [], repeat: null, done: null, wontDo: false,
  project: false, attachments: [], ...extra,
});
const list = (id, extra = {}) => ({
  id, name: id === "inbox" ? "" : id, color: "", icon: "", archived: false, sort: "due",
  showDone: false, defaultPriority: "none", defaultDueToday: false, ...extra,
});
const baseExport = () => ({
  format: "lists", version: 1, exported: "2026-10-17T20:15", lists: [list("inbox")], tasks: [], filters: [],
});

function validExport() {
  const data = baseExport();
  data.lists.push(
    list("home", { name: "Home", color: "#379417", icon: "house", sort: "start", showDone: true, defaultPriority: "high", defaultDueToday: true }),
    list("archive", { name: "Old", color: "#ffcc00", archived: true })
  );
  data.tasks = [
    task("t-inbox", { title: "Buy milk" }),
    task("t-home", {
      list: "home", title: "Buy paint", notes: "white\r\ntwo cans", start: "2026-10-06",
      due: "2026-10-07T18:30", remind: "2026-10-07T18:00", priority: "high", tags: ["home"],
      repeat: { freq: "weekly", interval: 2, weekdays: [1, 4], from_done: false, count: 5, until: "2026-12-01", extra_rule: "kept" },
      project: true,
      attachments: [{ name: "photo.jpg", mime: "image/jpeg", size: 48213, sha256: "a".repeat(64), extra: "kept" }],
    }),
    task("t-sub", { list: "home", parent: "t-home", title: "Choose colour", done: "2026-10-08T12:00" }),
  ];
  data.filters = [
    { id: "f-today", name: "Today", spec: { due: { kind: "today" }, list_ids: ["home", "deleted-list"] } },
    { id: "f-overdue", name: "Overdue", spec: { due: { kind: "overdue" } } },
    { id: "f-nodate", name: "No date", spec: { due: { kind: "nodate" }, status: "open" } },
  ];
  return data;
}

async function testWorkerAndOffline(browser, origin, requests) {
  console.log("== W1: nested launch, scoped cache, offline lifecycle ==");
  const context = await browser.newContext();
  const boot = await context.newPage();
  await boot.goto(origin + "/blank");
  await boot.evaluate(async () => {
    const sentinel = await caches.open("unrelated-app-sentinel");
    await sentinel.put("/sentinel", new Response("keep"));
    await sentinel.put(location.origin + "/offline/index.html", new Response("poison-index"));
  });
  const page = await openPage(context, origin);
  assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.ready).scope), origin + "/offline/");
  const worker = await page.evaluate(async () => {
    const names = await caches.keys();
    const sentinel = await caches.open("unrelated-app-sentinel");
    const keep = await (await sentinel.match("/sentinel")).text();
    const ownName = names.find(name => name.startsWith("lists-offline:"));
    const own = await caches.open(ownName);
    const ownPaths = (await own.keys()).map(req => new URL(req.url).pathname);
    await own.put(location.origin + "/offline/not-shell.txt", new Response("poison-own"));
    const foreign = await fetch("/offline/not-shell.txt").then(response => response.text());
    return { names, keep, ownName, ownPaths, foreign };
  });
  assert.ok(worker.names.includes("unrelated-app-sentinel"));
  assert.equal(worker.keep, "keep");
  assert.ok(worker.ownName.startsWith(`lists-offline:${origin}/offline/:`));
  assert.ok(worker.ownPaths.includes("/offline/index.html") && !worker.ownPaths.includes("/index.html"));
  assert.equal(worker.foreign, "network-foreign");
  assert.equal(requests.filter(pathname => pathname.startsWith("/api/")).length, 0);
  for (const id of ["appearance", "import-file", "new-task"]) {
    assert.equal(await page.locator(`label[for="${id}"]`).count(), 1, `accessible label ${id}`);
  }
  console.log("PASS nested launch, scoped cache, sentinel survived, non-shell URL bypassed own cache");

  await page.locator("#appearance").selectOption("dark");
  await waitToast(page, "Settings saved");
  const beforeOffline = requests.length;
  await context.setOffline(true);
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);
  assert.equal(await page.locator("#appearance").inputValue(), "dark");
  assert.equal(await page.locator("#tasks .empty").textContent(), "No tasks");
  assert.deepEqual(await page.evaluate(() =>
    performance.getEntriesByType("resource").map(e => new URL(e.name).pathname).filter(p => p.startsWith("/api/"))), []);
  console.log("PASS offline reload from scoped cache; setting retained; 0 server hits");

  await addTask(page, "Offline task");
  await openEdit(page, "Offline task");
  await page.locator('.edit-form input[name="title"]').fill("Edited offline title");
  await page.locator('.edit-form textarea[name="notes"]').fill("white\ntwo cans");
  await submitEdit(page);
  let db = await readDB(page);
  assert.deepEqual([db.tasks.length, db.tasks[0].title, db.tasks[0].notes],
    [1, "Edited offline title", "white\ntwo cans"]);
  await clickView(page, "all");
  await toggleTask(page, "Edited offline title");
  await waitToast(page, "Task completed");
  db = await readDB(page);
  assert.match(db.tasks[0].done, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.equal(await checkLabel(page, "Edited offline title"), "Reopen Edited offline title");
  await toggleTask(page, "Edited offline title");
  await waitToast(page, "Task reopened");
  assert.equal((await readDB(page)).tasks[0].done, null);
  await toggleTask(page, "Edited offline title");
  await waitToast(page, "Task completed");
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);
  await clickView(page, "completed");
  const reopened = await openPage(context, origin);
  await clickView(reopened, "completed");
  assert.equal(await reopened.locator('.task[data-done="true"] .title-text').textContent(), "Edited offline title");
  await reopened.close();
  console.log("PASS offline add/edit/complete/reopen/reload and new-tab reopen; 0 server hits");
  await context.setOffline(false);
  await context.close();
}

async function testConcurrentEdits(browser, origin) {
  console.log("== W1 regressions: drafts, modified fields, stale Complete ==");
  const context = await browser.newContext();
  const a = await openPage(context, origin);
  await addTask(a, "Shared task");
  await openEdit(a, "Shared task");
  await a.locator('.edit-form textarea[name="notes"]').fill("old");
  await submitEdit(a);

  await openEdit(a, "Shared task");
  await a.locator('.edit-form textarea[name="notes"]').fill("Draft notes from A");
  const b = await openPage(context, origin);
  await openEdit(b, "Shared task");
  await b.locator('.edit-form input[name="title"]').fill("Title from B");
  await submitEdit(b);
  await a.waitForTimeout(300);
  assert.deepEqual([
    await a.locator('.edit-form input[name="title"]').inputValue(),
    await a.locator('.edit-form textarea[name="notes"]').inputValue(),
  ], ["Shared task", "Draft notes from A"]);
  await submitEdit(a);
  let db = await readDB(a);
  assert.deepEqual([db.tasks[0].title, db.tasks[0].notes], ["Title from B", "Draft notes from A"]);
  console.log("PASS concurrent title/notes: draft kept on receive; only modified field saved against latest");

  await openEdit(a, "Title from B");
  await a.locator('.edit-form textarea[name="notes"]').fill("Second draft");
  await a.locator("#new-task").fill("Added during edit");
  await a.locator("#add-button").click();
  await waitToast(a, "Task added");
  assert.equal(await a.locator('.edit-form textarea[name="notes"]').inputValue(), "Second draft");
  await submitEdit(a);
  db = await readDB(a);
  assert.equal(db.tasks.find(row => row.title === "Title from B").notes, "Second draft");
  console.log("PASS adding a task keeps the open editor draft");

  const c = await context.newPage();
  await c.addInitScript(() => { window.BroadcastChannel = undefined; });
  c.on("pageerror", err => pageErrors.push(err.message));
  await c.goto(origin + "/offline/", { waitUntil: "load" });
  await waitReady(c);
  await clickView(a, "all");
  await clickView(c, "all");
  await toggleTask(a, "Title from B");
  await waitToast(a, "Task completed");
  assert.equal(await checkLabel(c, "Title from B"), "Complete Title from B");
  await toggleTask(c, "Title from B");
  await waitToast(c, "Task completed");
  db = await readDB(a);
  assert.match(db.tasks.find(row => row.title === "Title from B").done, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  console.log("PASS stale Complete sets done explicitly instead of reopening latest");
  await context.close();
}

async function testStaleEditorConflicts(browser, origin) {
  console.log("== W6 regressions: stale editor refuses same-field overwrite, converges equal value, keeps drafts ==");
  const context = await browser.newContext();
  const a = await openPage(context, origin);
  await addTask(a, "Stale title task");
  const b = await openPage(context, origin);

  await openEdit(a, "Stale title task");
  await a.locator('.edit-form input[name="title"]').fill("Draft title from A");
  await openEdit(b, "Stale title task");
  await b.locator('.edit-form input[name="title"]').fill("Remote title from B");
  await submitEdit(b);
  await a.waitForTimeout(300);
  assert.equal(await a.locator('.edit-form input[name="title"]').inputValue(), "Draft title from A");
  const beforeTitleConflict = await readAllDB(a);
  const titleMessage = await submitEditExpectError(a, /Title changed in another tab or sync/);
  assert.match(titleMessage, /draft/i);
  assert.match(titleMessage, /Cancel|match|review/i);
  assert.equal(await a.locator('.edit-form input[name="title"]').inputValue(), "Draft title from A");
  const afterTitleConflict = await readAllDB(a);
  assert.deepEqual(afterTitleConflict, beforeTitleConflict, "title conflict writes nothing atomically");
  assert.equal(afterTitleConflict.tasks.find(row => row.title === "Remote title from B").title, "Remote title from B");
  await a.locator(".edit-form .link", { hasText: "Cancel" }).click();
  console.log("PASS real second tab same-title edit refuses stale overwrite, keeps draft/editor, writes nothing");

  await addTask(a, "Converge task");
  await b.waitForFunction(t => [...document.querySelectorAll("#tasks .title-text")].some(el => el.textContent === t), "Converge task");
  await openEdit(a, "Converge task");
  await a.locator('.edit-form input[name="title"]').fill("Same new title");
  await openEdit(b, "Converge task");
  await b.locator('.edit-form input[name="title"]').fill("Same new title");
  await submitEdit(b);
  await a.waitForTimeout(300);
  assert.equal(await a.locator('.edit-form input[name="title"]').inputValue(), "Same new title");
  await submitEdit(a);
  let db = await readAllDB(a);
  assert.deepEqual(db.tasks.filter(row => row.title === "Same new title").map(row => row.title), ["Same new title"]);
  assert.equal(db.tasks.some(row => row.title === "Converge task"), false);
  console.log("PASS stale draft matching the remote value converges and saves without conflict");

  await addTask(a, "Stale notes task");
  await b.waitForFunction(t => [...document.querySelectorAll("#tasks .title-text")].some(el => el.textContent === t), "Stale notes task");
  await openEdit(a, "Stale notes task");
  await a.locator('.edit-form textarea[name="notes"]').fill("Draft notes from A");
  const notesRow = (await readAllDB(a)).tasks.find(row => row.title === "Stale notes task");
  await putRecord(b, "tasks", { ...notesRow, notes: "Remote notes from B" });
  await broadcastChanged(b);
  await a.waitForTimeout(300);
  assert.equal(await a.locator('.edit-form textarea[name="notes"]').inputValue(), "Draft notes from A");
  const beforeNotesConflict = await readAllDB(a);
  const notesMessage = await submitEditExpectError(a, /Notes changed in another tab or sync/);
  assert.match(notesMessage, /draft/i);
  assert.equal(await a.locator('.edit-form textarea[name="notes"]').inputValue(), "Draft notes from A");
  const afterNotesConflict = await readAllDB(a);
  assert.deepEqual(afterNotesConflict, beforeNotesConflict, "notes conflict writes nothing atomically");
  assert.equal(afterNotesConflict.tasks.find(row => row.title === "Stale notes task").notes, "Remote notes from B");
  await a.locator(".edit-form .link", { hasText: "Cancel" }).click();
  console.log("PASS remote IndexedDB note write + broadcast conflicts, retains note draft, writes nothing");

  await putRecord(b, "tasks", task("crlf-task", { title: "CRLF task", notes: "line1\r\nline2" }));
  await broadcastChanged(b);
  await a.waitForFunction(() => [...document.querySelectorAll("#tasks .title-text")].some(el => el.textContent === "CRLF task"));
  await openEdit(a, "CRLF task");
  assert.equal(await a.locator('.edit-form textarea[name="notes"]').inputValue(), "line1\nline2");
  await a.locator('.edit-form textarea[name="notes"]').fill("line1\nline2 changed");
  await submitEdit(a);
  db = await readAllDB(a);
  assert.equal(db.tasks.find(row => row.id === "crlf-task").notes, "line1\nline2 changed");
  console.log("PASS editing notes from a CRLF record saves without a false conflict");
  await context.close();
}

async function testImport(browser, origin, requests) {
  console.log("== W2: v1 import validation, opaque metadata, CRLF, offline ==");
  const context = await browser.newContext();
  const page = await openPage(context, origin);
  let db = await readDB(page);
  assert.deepEqual([db.tasks.length, db.lists.length, db.imports.length], [0, 1, 0]);
  const beforeImport = db;

  const invalid = [
    ["broken.json", '{"format":"lists",', "invalid JSON"],
    ["version2.json", JSON.stringify({ ...baseExport(), version: 2 }), "version 2"],
    ["bad-shape.json", JSON.stringify({ ...baseExport(), tasks: [task("a", { attachments: "photo.jpg" })] }), "attachments must be an array"],
    ["priority-object.json", JSON.stringify({ ...baseExport(), tasks: [task("a", { priority: { toString: 123 } })] }), "priority"],
    ["bad-date.json", JSON.stringify({ ...baseExport(), tasks: [task("a", { done: "not-a-date" })] }), "invalid date field"],
    ["impossible-date.json", JSON.stringify({ ...baseExport(), tasks: [task("a", { due: "2026-02-30T12:00" })] }), "invalid date field"],
    ["missing-attachment-metadata.json", JSON.stringify({ ...baseExport(), tasks: [task("a", { attachments: [{ size: 42 }] })] }), "attachment metadata"],
    ["space-title.json", JSON.stringify({ ...baseExport(), tasks: [task("a", { title: "   " })] }), "nonempty title"],
    ["cycle.json", JSON.stringify({ ...baseExport(), tasks: [task("a", { parent: "b" }), task("b", { parent: "a" })] }), "cycle"],
    ["wontdo.json", JSON.stringify({ ...baseExport(), tasks: [task("a", { wontDo: true })] }), "wontDo requires"],
    ["bad-utf8.json", Buffer.from([0x7b, 0xff, 0x7d]), "not valid UTF-8"],
    ["huge.json", Buffer.alloc(5 * 1024 * 1024 + 1, 0x20), "too large"],
    ["unsafe-size.json", JSON.stringify({ ...baseExport(), tasks: [task("a", { attachments: [{ name: "x", mime: "image/jpeg", size: 9007199254740993, sha256: "a".repeat(64) }] })] }), "positive safe integer"],
  ];
  for (const [name, content, expected] of invalid) {
    await upload(page, name, content, expected);
    assert.equal(await page.locator("#import-status").evaluate(el => el.classList.contains("error")), true, name);
    db = await readDB(page);
    assert.deepEqual(db, beforeImport, name);
  }
  console.log(`PASS ${invalid.length} malformed/unsupported inputs rejected atomically with 0 writes`);

  const fixture = validExport();
  await upload(page, "valid-lists.json", JSON.stringify(fixture), "Imported from valid-lists.json");
  db = await readDB(page);
  for (const item of fixture.lists) assert.deepEqual(db.lists.find(row => row.id === item.id), item);
  for (const item of fixture.tasks) assert.deepEqual(db.tasks.find(row => row.id === item.id), item);
  for (const item of fixture.filters) assert.deepEqual(db.filters.find(row => row.id === item.id), item);
  assert.equal(db.lists.find(row => row.id === "home").sort, "start");
  assert.deepEqual(db.filters.find(row => row.id === "f-today").spec.list_ids, ["home", "deleted-list"]);
  const meta = db.imports.find(row => row.id === "latest");
  assert.equal(meta.sourceName, "valid-lists.json");
  assert.equal(meta.exported, "2026-10-17T20:15");
  assert.match(meta.importedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual(meta.counts, { lists: 2, inboxTasks: 1, tasks: 3, filters: 3, attachments: 1 });
  assert.deepEqual(await page.locator("#lists .nav").allTextContents(), ["Home"]);
  await clickView(page, "all");
  assert.deepEqual(await page.locator("#tasks .title-text").allTextContents(), ["Buy milk", "Buy paint", "Choose colour"]);
  const boardText = await page.locator("#tasks").textContent();
  assert.ok(boardText.includes("Attachments: 1 (metadata only)"));
  assert.ok(boardText.includes("Parent: Buy paint") && boardText.includes("Priority: high"));
  console.log("PASS valid v1 import preserves sort:start, opaque filter due/list refs, attachment/repeat metadata");

  await openEdit(page, "Buy paint");
  assert.equal(await page.locator('.edit-form textarea[name="notes"]').inputValue(), "white\ntwo cans");
  await page.locator('.edit-form input[name="title"]').fill("Buy paint later");
  await submitEdit(page);
  db = await readDB(page);
  const edited = db.tasks.find(row => row.id === "t-home");
  assert.deepEqual([edited.title, edited.notes, edited.repeat.extra_rule],
    ["Buy paint later", "white\r\ntwo cans", "kept"]);
  console.log("PASS title-only save preserves untouched CRLF notes and opaque repeat metadata");

  const importedAt = meta.importedAt;
  const beforeOffline = requests.length;
  await context.setOffline(true);
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);
  db = await readDB(page);
  assert.equal(db.imports.find(row => row.id === "latest").importedAt, importedAt);
  await clickView(page, "all");
  assert.ok((await page.locator("#tasks .title-text").allTextContents()).includes("Buy paint later"));
  assert.ok((await page.locator("#import-meta").textContent()).includes("Imported from valid-lists.json"));
  console.log("PASS offline reload after import keeps tasks, opaque filters and import metadata; 0 server hits");

  const second = baseExport();
  second.lists.push(list("work"));
  second.tasks = [task("t-new", { list: "work", title: "Second import task" })];
  await upload(page, "second.json", JSON.stringify(second), "requires an empty candidate");
  db = await readDB(page);
  assert.deepEqual([db.tasks.length, db.lists.length, db.filters.length], [3, 3, 3]);
  assert.equal(db.tasks.some(row => row.id === "t-new") || db.lists.some(row => row.id === "work"), false);
  const retained = db.imports.find(row => row.id === "latest");
  assert.deepEqual([retained.sourceName, retained.importedAt], ["valid-lists.json", importedAt]);
  console.log("PASS nonempty import rejected; existing data and import metadata unchanged");
  await context.close();
}

async function assertNoHorizontalOverflow(page, label) {
  const widths = await page.evaluate(() => ({
    doc: [document.documentElement.scrollWidth, document.documentElement.clientWidth],
    body: [document.body.scrollWidth, document.body.clientWidth],
  }));
  assert.ok(widths.doc[0] <= widths.doc[1], `${label}: document overflows ${widths.doc[0]} > ${widths.doc[1]}`);
  assert.ok(widths.body[0] <= widths.body[1], `${label}: body overflows ${widths.body[0]} > ${widths.body[1]}`);
}

async function assertTouchTargets(page, selectors) {
  for (const selector of selectors) {
    const boxes = await page.evaluate(sel => [...document.querySelectorAll(sel)]
      .filter(el => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
      })
      .map(el => {
        const rect = el.getBoundingClientRect();
        return { width: rect.width, height: rect.height };
      }), selector);
    assert.ok(boxes.length > 0, `${selector}: no visible touch targets`);
    for (const box of boxes) {
      assert.ok(box.width >= 44 && box.height >= 44,
        `${selector}: touch target ${box.width.toFixed(1)}x${box.height.toFixed(1)} is smaller than 44x44`);
    }
  }
}

async function openSidebar(page) {
  await page.locator("#menu-button").click();
  await page.waitForFunction(() => document.querySelector("#menu-button")?.getAttribute("aria-expanded") === "true");
  await page.locator("#sidebar").waitFor({ state: "visible" });
}

async function testMobileFirst(browser, origin, requests) {
  console.log("== W3: mobile-first disclosure, touch targets, narrow layout, offline flow ==");
  const context = await browser.newContext({
    viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  });
  const page = await openPage(context, origin);
  await assertNoHorizontalOverflow(page, "320 initial");
  assert.equal(await page.locator("#new-task").isVisible(), true);
  assert.equal(await page.locator("#add-button").isVisible(), true);
  assert.equal(await page.locator("#tasks").isVisible(), true);
  assert.equal(await page.locator("#sidebar").isVisible(), false);
  assert.deepEqual(await page.locator("#menu-button").evaluate(el => ({
    expanded: el.getAttribute("aria-expanded"),
    controls: el.getAttribute("aria-controls"),
  })), { expanded: "false", controls: "sidebar" });
  await assertTouchTargets(page, ["#menu-button", "#new-task", "#add-button"]);
  console.log("PASS 320px: tasks/quick entry immediate, sidebar behind collapsed accessible disclosure; 44px targets");

  await page.locator("#menu-button").focus();
  await page.keyboard.press("Enter");
  await page.locator("#sidebar").waitFor({ state: "visible" });
  assert.equal(await page.locator("#menu-button").getAttribute("aria-expanded"), "true");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "menu-button");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.getElementById("sidebar").contains(document.activeElement)), true);
  await assertTouchTargets(page, ["#sidebar .nav", "#appearance", "#import-file"]);
  assert.equal(await page.locator("#views").isVisible(), true);
  assert.equal(await page.locator("#appearance").isVisible(), true);
  assert.equal(await page.locator("#import-file").isVisible(), true);
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelector("#menu-button")?.getAttribute("aria-expanded") === "false");
  assert.equal(await page.locator("#sidebar").isVisible(), false);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "menu-button");
  console.log("PASS disclosure keyboard: Enter opens, Tab enters sidebar, Escape closes and restores toggle focus");

  const longTitle = `${"W".repeat(120)} long-title ${"Z".repeat(80)}`;
  await addTask(page, longTitle);
  await assertNoHorizontalOverflow(page, "320 long title");
  await page.setViewportSize({ width: 390, height: 844 });
  await assertNoHorizontalOverflow(page, "390 long title");
  await assertTouchTargets(page, ["#menu-button", ".task .check", ".task .edit-btn", "#new-task", "#add-button"]);
  await page.setViewportSize({ width: 320, height: 640 });
  await openSidebar(page);
  await page.locator('#views button[data-view="all"]').click();
  await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "All");
  assert.equal(await page.locator(".task .check").getAttribute("aria-pressed"), "false");
  await page.locator(".task .check").focus();
  await page.keyboard.press("Space");
  await waitToast(page, "Task completed");
  assert.equal(await page.locator(".task .check").getAttribute("aria-pressed"), "true");
  await page.locator(".task .check").focus();
  await page.keyboard.press("Space");
  await waitToast(page, "Task reopened");
  assert.equal(await page.locator(".task .check").getAttribute("aria-pressed"), "false");
  await openEdit(page, longTitle);
  await assertTouchTargets(page, ['.edit-form input[name="title"]', '.edit-form textarea[name="notes"]', ".edit-form .link"]);
  await page.locator(".edit-form .link", { hasText: "Cancel" }).click();
  console.log("PASS long titles wrap at 320/390; checkbox pressed state toggles by keyboard; edit controls 44px");

  const beforeOffline = requests.length;
  await context.setOffline(true);
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);
  assert.equal(await page.locator("#sidebar").isVisible(), false);
  await assertNoHorizontalOverflow(page, "320 offline");
  await addTask(page, "Offline mobile task");
  await openEdit(page, "Offline mobile task");
  await page.locator('.edit-form input[name="title"]').fill("Offline mobile edited");
  await submitEdit(page);
  await toggleTask(page, "Offline mobile edited");
  await waitToast(page, "Task completed");
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  await openSidebar(page);
  await page.locator('#views button[data-view="completed"]').click();
  await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "Completed");
  assert.equal(await page.locator(".task .title-text").textContent(), "Offline mobile edited");
  assert.equal(await page.locator("#sidebar").isVisible(), false);
  const reopened = await openPage(context, origin);
  await openSidebar(reopened);
  await reopened.locator('#views button[data-view="completed"]').click();
  await reopened.waitForFunction(() => document.querySelector("#view-title")?.textContent === "Completed");
  assert.equal(await reopened.locator(".task .title-text").textContent(), "Offline mobile edited");
  await openSidebar(reopened);
  await reopened.getByText("CalDAV preview", { exact: true }).tap();
  await assertTouchTargets(reopened, [".caldav-summary", ".caldav-endpoint", ".caldav-password", ".caldav-discover"].map(selector => `#caldav-panel ${selector}`));
  await reopened.locator("#caldav-panel .caldav-password").fill("fixture-only");
  await reopened.getByText("WebDAV manual write", { exact: true }).tap();
  await assertTouchTargets(reopened, [".webdav-summary", ".webdav-endpoint", ".webdav-password", ".webdav-inspect"]);
  await reopened.locator(".webdav-password").fill("fixture-only");
  await reopened.locator("#menu-button").tap();
  assert.equal(await reopened.locator("#caldav-panel details").getAttribute("open"), null);
  assert.equal(await reopened.locator("#webdav-panel details").getAttribute("open"), null);
  await reopened.waitForFunction(() => [...document.querySelectorAll(".caldav-password")].every(field => field.value === ""));
  await reopened.close();
  assert.equal(requests.length, beforeOffline);
  await context.setOffline(false);
  await context.close();
  console.log("PASS offline mobile reload/add/edit/complete/new-tab reopen with 0 server hits; navigation closes disclosure");
}

async function testMobileLongListAndFocus(browser, origin) {
  const context = await browser.newContext({ viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true });
  const page = await openPage(context, origin);
  await openSidebar(page);
  const fixture = baseExport();
  fixture.lists.push(list("long", { name: "W".repeat(48) }));
  fixture.tasks = Array.from({ length: 20 }, (_, i) => task(`focus-${i}`));
  await upload(page, "mobile.json", JSON.stringify(fixture), "Imported from mobile.json");
  const overflow = [];
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 640 });
    try { await assertNoHorizontalOverflow(page, `${width} open menu with long list name`); }
    catch (error) { overflow.push(error.message); }
  }
  await page.setViewportSize({ width: 320, height: 640 });
  await page.keyboard.press("Escape");
  const hidden = [];
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press("Tab");
    const blocked = await page.evaluate(() => {
      const button = document.activeElement;
      if (!button.matches(".task .check, .task .edit-btn")) return `unexpected focus: ${button.outerHTML}`;
      const { x, y, width, height } = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(x + width / 2, y + height / 2)) ? null : button.getAttribute("aria-label");
    });
    if (blocked) hidden.push(blocked);
  }
  assert.deepEqual({ overflow, hidden }, { overflow: [], hidden: [] });
  await context.close();
  console.log("PASS long list name wraps at 320/390 and all 40 tab-focused task controls remain unobscured");
}

async function testDesktopTouch(browser, origin) {
  console.log("== W3: desktop keeps sidebar (Chromium touch emulation) ==");
  const context = await browser.newContext({
    viewport: { width: 1024, height: 768 }, hasTouch: true,
  });
  const page = await openPage(context, origin);
  assert.equal(await page.locator("#sidebar").isVisible(), true);
  assert.equal(await page.locator("#menu-button").isVisible(), false);
  assert.equal(await page.locator("#new-task").isVisible(), true);
  await assertTouchTargets(page, ["#sidebar .nav", "#appearance", "#import-file", "#new-task", "#add-button"]);
  await addTask(page, "Desktop touch task");
  await assertTouchTargets(page, [".task .check", ".task .edit-btn"]);
  await toggleTask(page, "Desktop touch task");
  await waitToast(page, "Task completed");
  await context.close();
  console.log("PASS desktop sidebar visible without disclosure; touch targets 44px; add/complete works");
}

async function putRecord(page, storeName, record) {
  await page.evaluate(async ({ storeName, record }) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-offline");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      tx.objectStore(storeName).put(record);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error || new Error("put failed"));
      tx.onabort = () => reject(tx.error || new Error("put aborted"));
    });
  }, { storeName, record });
}

async function putRecords(page, recordsByStore) {
  await page.evaluate(async stores => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-offline");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const names = Object.keys(stores);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(names, "readwrite");
      for (const [name, rows] of Object.entries(stores)) {
        const store = tx.objectStore(name);
        for (let row of rows) {
          if (name === "webdavBindings" && Array.isArray(row.vaultHeader)) {
            row = { ...row, vaultHeader: new Uint8Array(row.vaultHeader) };
          }
          if (name === "webdavOutbox" && Array.isArray(row.bytes)) {
            row = { ...row, bytes: new Uint8Array(row.bytes) };
          }
          store.put(row);
        }
      }
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => reject(tx.error || new Error("put failed"));
      tx.onabort = () => reject(tx.error || new Error("put aborted"));
    });
  }, recordsByStore);
}

const DB_STORES = [
  "lists", "tasks", "filters", "settings", "imports", "order",
  "caldavBindings", "caldavTasks", "webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks",
];
const EXPECTED_STORES = [...DB_STORES, "webdavAttachments"].sort();
const TASK_FIELDS = [
  "attachments", "done", "due", "id", "list", "notes", "parent", "priority",
  "project", "remind", "repeat", "start", "tags", "title", "wontDo",
];
async function readAllDB(page) {
  return page.evaluate(async names => {
    const plain = value => {
      if (value instanceof Uint8Array) return Array.from(value);
      if (Array.isArray(value)) return value.map(plain);
      if (value && typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
      }
      return value;
    };
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-offline");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const stores = Array.from(db.objectStoreNames).sort();
    const tx = db.transaction(names, "readonly");
    const values = await Promise.all(names.map(name => new Promise((resolve, reject) => {
      const request = tx.objectStore(name).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    })));
    db.close();
    return { stores, ...Object.fromEntries(names.map((name, index) => [name, values[index].map(plain)])) };
  }, DB_STORES);
}

async function createV1Database(page, seed) {
  await page.evaluate(async seedData => {
    const request = indexedDB.open("lists-offline", 1);
    request.onupgradeneeded = () => {
      const tx = request.transaction;
      for (const [name, keyPath] of Object.entries({
        lists: "id", tasks: "id", filters: "id", settings: "key", imports: "id", order: "key",
      })) {
        request.result.createObjectStore(name, { keyPath });
      }
      for (const [name, rows] of Object.entries(seedData)) {
        for (const row of rows) tx.objectStore(name).put(row);
      }
    };
    await new Promise((resolve, reject) => {
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error || new Error("could not seed v1 database"));
    });
  }, seed);
}

async function createV2Database(page, seed) {
  await page.evaluate(async seedData => {
    const caldav = await import("/offline/caldav-store.mjs");
    const request = indexedDB.open("lists-offline", 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      const tx = request.transaction;
      for (const [name, keyPath] of Object.entries({
        lists: "id", tasks: "id", filters: "id", settings: "key", imports: "id", order: "key",
      })) {
        db.createObjectStore(name, { keyPath });
      }
      caldav.createCaldavStores(db);
      for (const [name, rows] of Object.entries(seedData)) {
        for (const row of rows) tx.objectStore(name).put(row);
      }
    };
    await new Promise((resolve, reject) => {
      request.onsuccess = () => { request.result.close(); resolve(); };
      request.onerror = () => reject(request.error || new Error("could not seed v2 database"));
    });
  }, seed);
}

function webdavBinding(options) {
  const {
    listId, device = "abcdef123456", vaultId = "vault-synthetic",
    remoteListId = "remote-list-1", seq = 0, hlc = { ms: 0, counter: 0 },
  } = options;
  return {
    listId,
    endpoint: "https://dav.example/plain/",
    vaultId,
    vaultHeader: Array.from(new TextEncoder().encode(JSON.stringify({ format: 2, vault: vaultId }))),
    remoteListId,
    remoteList: { remoteId: remoteListId, name: "Remote list", registers: {} },
    maxStamp: "000000000001-0000-abcdef123456",
    device,
    seq,
    hlc,
  };
}
function webdavSidecar(options) {
  const {
    taskId, listId, remoteId, remoteListId = "remote-list-1", title, notes = "",
    eligible = true, reasons = [],
  } = options;
  return {
    taskId,
    listId,
    remoteId,
    remoteTask: {
      remoteId, listRemoteId: remoteListId, title, notes, eligible, reasons, registers: {},
    },
  };
}
function decodeOutboxBatch(bytes) {
  return Buffer.from(bytes).toString("utf8").trim().split("\n").map(line => JSON.parse(line));
}

const orderedById = rows => rows.slice().sort((a, b) =>
  String(a.id ?? a.key ?? a.listId ?? a.taskId).localeCompare(String(b.id ?? b.key ?? b.listId ?? b.taskId)));

async function testExport(browser, origin, requests) {
  console.log("== W4: portable v1 export offline, fresh import, oversize warning ==");
  const context = await browser.newContext({
    viewport: { width: 320, height: 640 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  });
  const page = await openPage(context, origin);
  const fixture = validExport();
  fixture.lists.find(item => item.id === "home").opaqueList = { kept: true };
  fixture.lists.find(item => item.id === "home").defaultPriority = "future-priority";
  fixture.filters[0].opaqueFilter = "kept";
  fixture.tasks = [fixture.tasks[2], fixture.tasks[0], fixture.tasks[1]];
  await openSidebar(page);
  await upload(page, "w4-source.json", JSON.stringify(fixture), "Imported from w4-source.json");
  assert.equal(await page.locator("#export-button").isVisible(), true);
  assert.equal(await page.locator("#export-button").isDisabled(), false);
  await assertTouchTargets(page, ["#export-button"]);
  const help = await page.locator("#export-help").textContent();
  assert.ok(help.includes("attachment bytes"), "export help mentions attachment bytes");
  assert.ok(help.includes("not a full device backup"), "export help distinguishes backup");
  const deepExport = await page.evaluate(() => {
    const count = 10000;
    const tasks = Array.from({ length: count }, (_, i) => ({
      id: String(i), parent: i ? String(i - 1) : null, title: "Task", list: "inbox",
    })).reverse();
    return buildExport({ tasks, lists: [], filters: [], order: [] }).tasks.map(row => row.id);
  });
  assert.deepEqual(deepExport, Array.from({ length: 10000 }, (_, i) => String(i)));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.querySelector("#menu-button")?.getAttribute("aria-expanded") === "false");

  await putRecord(page, "settings", { key: "davCredentials", value: { password: "secret-dav-token" } });
  const beforeOffline = requests.length;
  await context.setOffline(true);
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);

  await openSidebar(page);
  await page.locator('#views button[data-view="all"]').click();
  await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "All");
  await openEdit(page, "Buy paint");
  await page.locator('.edit-form input[name="title"]').fill("Buy paint later");
  await submitEdit(page);
  await toggleTask(page, "Buy milk");
  await waitToast(page, "Task completed");
  const directSub = { ...fixture.tasks[0], title: "Choose final colour" };
  await putRecord(page, "tasks", directSub);

  await openSidebar(page);
  await page.locator('[data-view="list:home"]').click();
  await addTask(page, "Task with unsupported imported default");
  await openSidebar(page);
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 10000 }),
    page.locator("#export-button").click(),
  ]);
  await page.waitForFunction(() => (document.querySelector("#export-status")?.textContent || "").includes("Downloaded"));
  assert.equal(requests.length, beforeOffline);
  assert.match(download.suggestedFilename(), /^lists-export-\d{4}-\d{2}-\d{2}\.json$/);
  const exportedText = await fsp.readFile(await download.path(), "utf8");
  const exported = JSON.parse(exportedText);
  assert.deepEqual(Object.keys(exported), ["format", "version", "exported", "lists", "tasks", "filters"]);
  assert.equal(exported.format, "lists");
  assert.equal(exported.version, 1);
  assert.match(exported.exported, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.deepEqual(exported.lists, fixture.lists);
  assert.deepEqual(exported.filters, fixture.filters);
  assert.deepEqual(exported.tasks.slice(0, 3).map(item => item.id), ["t-inbox", "t-home", "t-sub"]);
  assert.deepEqual(exported.tasks.slice(3).map(({ title, priority }) => [title, priority]),
    [["Task with unsupported imported default", "none"]]);
  const inboxTask = exported.tasks.find(item => item.id === "t-inbox");
  assert.match(inboxTask.done, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.equal(inboxTask.wontDo, false);
  const fixtureHome = fixture.tasks.find(item => item.id === "t-home");
  const homeTask = exported.tasks.find(item => item.id === "t-home");
  assert.deepEqual([homeTask.title, homeTask.notes, homeTask.repeat, homeTask.attachments],
    ["Buy paint later", "white\r\ntwo cans", fixtureHome.repeat, fixtureHome.attachments]);
  assert.deepEqual(Object.keys(homeTask.attachments[0]).sort(), ["extra", "mime", "name", "sha256", "size"]);
  assert.equal(exported.tasks.find(item => item.id === "t-sub").title, "Choose final colour");
  assert.equal(exportedText.includes("secret-dav-token"), false);
  assert.equal(/"appearance"|"davCredentials"/.test(exportedText), false);
  const exportStatus = await page.locator("#export-status").textContent();
  assert.ok(exportStatus.includes("attachment bytes") && exportStatus.includes("not included"));
  await context.close();
  console.log("PASS mobile offline download reads latest IDB transaction, preserves records/order/metadata, omits credentials/settings, 0 server hits");

  const freshContext = await browser.newContext();
  const fresh = await openPage(freshContext, origin);
  const beforeImport = requests.length;
  await freshContext.setOffline(true);
  await upload(fresh, "lists-export.json", exportedText, "Imported from lists-export.json");
  assert.equal(requests.length, beforeImport);
  const freshDb = await readDB(fresh);
  assert.equal(freshDb.lists.length, exported.lists.length);
  assert.equal(freshDb.tasks.length, exported.tasks.length);
  assert.equal(freshDb.filters.length, exported.filters.length);
  for (const item of exported.lists) assert.deepEqual(freshDb.lists.find(row => row.id === item.id), item);
  for (const item of exported.tasks) assert.deepEqual(freshDb.tasks.find(row => row.id === item.id), item);
  for (const item of exported.filters) assert.deepEqual(freshDb.filters.find(row => row.id === item.id), item);
  await clickView(fresh, "all");
  assert.deepEqual(await fresh.locator("#tasks .title-text").allTextContents(),
    ["Buy milk", "Buy paint later", "Choose final colour", "Task with unsupported imported default"]);
  assert.ok((await fresh.locator("#tasks").textContent()).includes("Attachments: 1 (metadata only)"));
  await freshContext.close();
  console.log("PASS exported copy imports into fresh offline context: modified task and original records/metadata intact, 0 server hits");

  const bigContext = await browser.newContext();
  const bigPage = await openPage(bigContext, origin);
  const noteLength = 5 * 1024 * 1024;
  const bigTask = task("t-big", { title: "Big note", notes: "x".repeat(noteLength) });
  await putRecord(bigPage, "tasks", bigTask);
  const [bigDownload] = await Promise.all([
    bigPage.waitForEvent("download", { timeout: 10000 }),
    bigPage.locator("#export-button").click(),
  ]);
  await bigPage.waitForFunction(() => (document.querySelector("#export-status")?.textContent || "").includes("5 MB"));
  const bigBuffer = await fsp.readFile(await bigDownload.path());
  assert.ok(bigBuffer.byteLength > 5 * 1024 * 1024);
  const bigParsed = JSON.parse(bigBuffer.toString("utf8"));
  assert.equal(bigParsed.tasks.find(item => item.id === "t-big").notes.length, noteLength);
  const bigStatus = await bigPage.locator("#export-status").textContent();
  assert.ok(bigStatus.includes("too large") && bigStatus.includes("cannot import"));
  assert.equal(await bigPage.locator("#export-button").isDisabled(), false);
  await bigContext.close();
  console.log("PASS oversize copy downloads complete without truncation and warns it is too large for the 5 MB browser importer");
}

async function testAppMigrationV1ToV3(browser, origin, requests) {
  console.log("== W6: actual app migration from populated v1 to v3, seeding only on a new DB ==");
  const seeded = {
    lists: [
      list("inbox", {
        name: "Old inbox", color: "#112233", sort: "start", showDone: true,
        defaultPriority: "high", defaultDueToday: true, custom: "kept",
      }),
      list("home", { name: "Home", color: "#445566" }),
    ],
    tasks: [
      task("v1-inbox", { title: "V1 inbox task" }),
      task("v1-home", {
        list: "home", title: "V1 home task", notes: "line1\r\nline2", done: "2026-10-08T12:00",
        priority: "high", tags: ["old"],
        attachments: [{ name: "a.jpg", mime: "image/jpeg", size: 12, sha256: "b".repeat(64) }],
      }),
    ],
    filters: [{ id: "f-old", name: "Old filter", spec: { due: { kind: "today" }, list_ids: ["home"] } }],
    settings: [
      { key: "appearance", value: "dark" },
      { key: "davCredentials", value: { username: "old-user", password: "v1-secret" } },
    ],
    imports: [{
      id: "latest", sourceName: "v1.json", importedAt: "2026-10-01T10:00:00.000Z",
      exported: "2026-10-01T09:00", format: "lists", version: 1,
      counts: { lists: 1, inboxTasks: 1, tasks: 2, filters: 1, attachments: 1 },
    }],
    order: [
      { key: "list:inbox", value: 5 },
      { key: "list:home", value: 2 },
      { key: "task:v1-home", value: 7 },
      { key: "task:v1-inbox", value: 3 },
      { key: "filter:f-old", value: 4 },
    ],
  };
  const context = await browser.newContext();
  const seedPage = await context.newPage();
  await seedPage.goto(origin + "/blank", { waitUntil: "load" });
  await createV1Database(seedPage, seeded);
  await seedPage.close();
  const page = await openPage(context, origin);
  let db = await readAllDB(page);
  assert.deepEqual(db.stores, EXPECTED_STORES);
  for (const name of Object.keys(seeded)) {
    assert.deepEqual(orderedById(db[name]), orderedById(seeded[name]), `preserved ${name}`);
  }
  assert.deepEqual(db.caldavBindings, []);
  assert.deepEqual(db.caldavTasks, []);
  for (const name of ["webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks"]) {
    assert.deepEqual(db[name], [], `empty ${name}`);
  }
  assert.equal(await page.locator("#appearance").inputValue(), "dark");
  await clickView(page, "all");
  assert.deepEqual(await page.locator("#tasks .title-text").allTextContents(), ["V1 inbox task", "V1 home task"]);

  const beforeOffline = requests.length;
  await context.setOffline(true);
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);
  await clickView(page, "all");
  assert.deepEqual(await page.locator("#tasks .title-text").allTextContents(), ["V1 inbox task", "V1 home task"]);
  await openEdit(page, "V1 home task");
  await page.locator('.edit-form input[name="title"]').fill("V1 home task edited");
  await submitEdit(page);
  db = await readAllDB(page);
  const edited = db.tasks.find(row => row.id === "v1-home");
  assert.deepEqual([edited.title, edited.notes, edited.done, edited.tags],
    ["V1 home task edited", "line1\r\nline2", "2026-10-08T12:00", ["old"]]);
  assert.deepEqual(db.caldavTasks, []);
  assert.deepEqual(db.caldavBindings, []);
  for (const name of ["webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks"]) {
    assert.deepEqual(db[name], [], `unbound edit leaves ${name} empty`);
  }
  assert.deepEqual(orderedById(db.order), orderedById(seeded.order));
  await context.setOffline(false);
  await context.close();
  console.log("PASS populated v1 migrates to v3: rows/order/settings preserved, inbox not reseeded, offline edit stays unbound");

  const emptyContext = await browser.newContext();
  const emptySeed = await emptyContext.newPage();
  await emptySeed.goto(origin + "/blank", { waitUntil: "load" });
  await createV1Database(emptySeed, { lists: [], tasks: [], filters: [], settings: [], imports: [], order: [] });
  await emptySeed.close();
  const upgradedEmpty = await openPage(emptyContext, origin);
  const emptyDB = await readAllDB(upgradedEmpty);
  assert.deepEqual(emptyDB.stores, EXPECTED_STORES);
  assert.deepEqual([emptyDB.lists, emptyDB.tasks, emptyDB.order, emptyDB.caldavBindings, emptyDB.caldavTasks], [[], [], [], [], []]);
  for (const name of ["webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks"]) {
    assert.deepEqual(emptyDB[name], [], `empty upgrade ${name}`);
  }
  await emptyContext.close();

  const freshContext = await browser.newContext();
  const freshPage = await openPage(freshContext, origin);
  const freshDB = await readAllDB(freshPage);
  assert.deepEqual(freshDB.stores, EXPECTED_STORES);
  assert.deepEqual(freshDB.lists, [list("inbox")]);
  assert.deepEqual(freshDB.order, [{ key: "list:inbox", value: 0 }]);
  assert.deepEqual([freshDB.caldavBindings, freshDB.caldavTasks], [[], []]);
  for (const name of ["webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks"]) {
    assert.deepEqual(freshDB[name], [], `fresh ${name}`);
  }
  await freshContext.close();
  console.log("PASS v1 upgrade without inbox is not seeded; fresh database seeds default inbox/order once");
}

async function testCaldavAppOffline(browser, origin, requests) {
  console.log("== W6: actual app offline bound-task sidecars, completion, export ==");
  const context = await browser.newContext();
  const page = await openPage(context, origin);
  await putRecord(page, "lists", list("cal-list", { name: "Cal Tasks" }));
  await putRecord(page, "order", { key: "list:cal-list", value: 1 });
  await putRecord(page, "settings", { key: "davCredentials", value: { username: "u", password: "bound-secret" } });
  await putRecord(page, "caldavBindings", { listId: "cal-list", collection: "https://dav.example/cal/tasks" });
  const beforeOffline = requests.length;
  await context.setOffline(true);
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);

  await page.locator('[data-view="list:cal-list"]').click();
  await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "Cal Tasks");
  await addTask(page, "Bound offline task");
  let db = await readAllDB(page);
  let bound = db.tasks.find(row => row.title === "Bound offline task");
  let sidecar = db.caldavTasks.find(row => row.taskId === bound.id);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  assert.ok(bound && sidecar, "bound task and sidecar were committed together");
  assert.deepEqual(Object.keys(sidecar).sort(), [
    "attempt", "baseETag", "baseFields", "completion", "conflict", "dirty", "href", "listId", "revision", "taskId", "uid",
  ]);
  assert.match(sidecar.uid, uuid);
  assert.equal(sidecar.listId, "cal-list");
  assert.equal(sidecar.href, `https://dav.example/cal/tasks/${encodeURIComponent(sidecar.uid)}.ics`);
  assert.deepEqual(sidecar, {
    taskId: bound.id, listId: "cal-list", uid: sidecar.uid, href: sidecar.href,
    baseETag: null, baseFields: null, revision: 1, dirty: true,
    completion: null, attempt: null, conflict: null,
  });
  assert.ok(!/password|username|authorization|token|secret|credential/i.test(JSON.stringify(sidecar)));
  assert.ok(db.order.some(row => row.key === `task:${bound.id}`));

  const seededSidecar = {
    ...sidecar, baseETag: "\"etag-7\"",
    baseFields: { title: bound.title, notes: "", start: null, due: null, completion: null },
    attempt: {
      uid: sidecar.uid, href: sidecar.href,
      fields: { title: bound.title, notes: "", start: null, due: null, completion: null },
      baseEtag: "\"etag-7\"", resultEtag: null,
    },
    conflict: { fields: ["title"], reason: "same-field conflict" },
  };
  await putRecord(page, "caldavTasks", seededSidecar);

  await clickView(page, "all");
  await openEdit(page, "Bound offline task");
  await page.locator('.edit-form input[name="title"]').fill("Bound offline edited");
  await submitEdit(page);
  db = await readAllDB(page);
  bound = db.tasks.find(row => row.id === bound.id);
  sidecar = db.caldavTasks.find(row => row.taskId === bound.id);
  assert.equal(bound.title, "Bound offline edited");
  assert.equal(sidecar.revision, 2);
  assert.equal(sidecar.dirty, true);
  assert.equal(sidecar.uid, seededSidecar.uid);
  assert.equal(sidecar.href, seededSidecar.href);
  assert.equal(sidecar.baseETag, seededSidecar.baseETag);
  assert.deepEqual(sidecar.baseFields, seededSidecar.baseFields);
  assert.deepEqual(sidecar.attempt, seededSidecar.attempt);
  assert.deepEqual(sidecar.conflict, seededSidecar.conflict);
  assert.equal(sidecar.completion, null);

  await page.clock.setFixedTime(new Date("2026-01-15T12:00:00Z"));
  await toggleTask(page, "Bound offline edited");
  await waitToast(page, "Task completed");
  db = await readAllDB(page);
  bound = db.tasks.find(row => row.id === bound.id);
  sidecar = db.caldavTasks.find(row => row.taskId === bound.id);
  assert.match(bound.done, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.equal(sidecar.completion, "2026-01-15T12:00:00Z");
  assert.equal(sidecar.revision, 3);
  assert.equal(sidecar.dirty, true);
  assert.deepEqual(sidecar.attempt, seededSidecar.attempt);
  assert.equal(sidecar.baseETag, seededSidecar.baseETag);
  const firstCompletion = sidecar.completion;

  await openEdit(page, "Bound offline edited");
  await page.locator('.edit-form textarea[name="notes"]').fill("Completed note");
  await submitEdit(page);
  db = await readAllDB(page);
  bound = db.tasks.find(row => row.id === bound.id);
  sidecar = db.caldavTasks.find(row => row.taskId === bound.id);
  assert.equal(bound.notes, "Completed note");
  assert.equal(sidecar.completion, firstCompletion);
  assert.equal(sidecar.revision, 4);
  assert.deepEqual(sidecar.attempt, seededSidecar.attempt);
  assert.deepEqual(sidecar.baseFields, seededSidecar.baseFields);

  await toggleTask(page, "Bound offline edited");
  await waitToast(page, "Task reopened");
  db = await readAllDB(page);
  bound = db.tasks.find(row => row.id === bound.id);
  sidecar = db.caldavTasks.find(row => row.taskId === bound.id);
  assert.equal(bound.done, null);
  assert.equal(sidecar.completion, null);
  assert.equal(sidecar.revision, 5);
  assert.deepEqual(sidecar.attempt, seededSidecar.attempt);
  assert.equal(sidecar.baseETag, seededSidecar.baseETag);
  assert.deepEqual(sidecar.baseFields, seededSidecar.baseFields);

  await page.clock.setFixedTime(new Date("2026-01-15T12:01:00Z"));
  await toggleTask(page, "Bound offline edited");
  await waitToast(page, "Task completed");
  db = await readAllDB(page);
  sidecar = db.caldavTasks.find(row => row.taskId === bound.id);
  assert.equal(sidecar.completion, "2026-01-15T12:01:00Z");
  assert.notEqual(sidecar.completion, firstCompletion);
  assert.equal(sidecar.revision, 6);
  const finalSidecar = sidecar;

  await addTask(page, "Unbound offline task");
  await openEdit(page, "Unbound offline task");
  await page.locator('.edit-form input[name="title"]').fill("Unbound offline edited");
  await submitEdit(page);
  await toggleTask(page, "Unbound offline edited");
  await waitToast(page, "Task completed");
  await toggleTask(page, "Unbound offline edited");
  await waitToast(page, "Task reopened");
  db = await readAllDB(page);
  const unbound = db.tasks.find(row => row.title === "Unbound offline edited");
  assert.ok(unbound && unbound.list === "inbox");
  assert.equal(unbound.done, null);
  assert.equal(db.caldavTasks.length, 1);
  assert.equal(db.caldavTasks.some(row => row.taskId === unbound.id), false);
  assert.deepEqual(db.caldavBindings, [{ listId: "cal-list", collection: "https://dav.example/cal/tasks" }]);

  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);
  db = await readAllDB(page);
  assert.equal(db.caldavTasks.length, 1);
  assert.equal(db.caldavTasks[0].completion, finalSidecar.completion);
  assert.ok(db.tasks.some(row => row.title === "Bound offline edited" && row.done));

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 10000 }),
    page.locator("#export-button").click(),
  ]);
  await page.waitForFunction(() => (document.querySelector("#export-status")?.textContent || "").includes("Downloaded"));
  const exportedText = await fsp.readFile(await download.path(), "utf8");
  const exported = JSON.parse(exportedText);
  assert.deepEqual(Object.keys(exported), ["format", "version", "exported", "lists", "tasks", "filters"]);
  for (const row of exported.tasks) {
    for (const key of ["uid", "href", "baseETag", "baseFields", "revision", "dirty", "attempt", "conflict", "completion", "taskId", "listId"]) {
      assert.equal(key in row, false, `exported task ${row.id} leaks ${key}`);
    }
  }
  for (const token of ["caldavBindings", "caldavTasks", "baseETag", "baseFields", "dav.example/cal/tasks",
    "bound-secret", finalSidecar.uid, finalSidecar.href]) {
    assert.equal(exportedText.includes(token), false, `export leaks ${token}`);
  }
  assert.ok(exported.tasks.some(row => row.title === "Bound offline edited"));
  assert.ok(exported.tasks.some(row => row.title === "Unbound offline edited"));
  assert.equal(requests.length, beforeOffline);
  await context.setOffline(false);
  await context.close();
  console.log("PASS actual app offline commits bound sidecars on add/edit/complete/reopen, preserves base/attempt, leaves unbound clean, export has no sidecar/credentials");
}

async function testCaldavImportRejectionAndRollback(browser, origin, requests) {
  console.log("== W6: import refuses bound candidate; failed bound writes roll back atomically ==");
  const rejectContext = await browser.newContext();
  const rejectPage = await openPage(rejectContext, origin);
  await putRecord(rejectPage, "caldavBindings", { listId: "inbox", collection: "https://dav.example/cal/tasks" });
  const beforeReject = await readAllDB(rejectPage);
  const fixture = baseExport();
  fixture.lists.push(list("new-list"));
  fixture.tasks = [task("new-task", { list: "new-list", title: "Should not import" })];
  await upload(rejectPage, "with-binding.json", JSON.stringify(fixture), "requires an empty candidate");
  assert.equal(await rejectPage.locator("#import-status").evaluate(el => el.classList.contains("error")), true);
  const afterReject = await readAllDB(rejectPage);
  assert.deepEqual(afterReject, beforeReject);
  assert.equal(afterReject.tasks.length, 0);
  assert.equal(afterReject.imports.length, 0);
  assert.deepEqual(afterReject.caldavBindings, [{ listId: "inbox", collection: "https://dav.example/cal/tasks" }]);
  assert.deepEqual(afterReject.caldavTasks, []);
  await rejectContext.close();
  console.log("PASS valid import rejected with 0 writes when a CalDAV binding exists");

  const rollbackContext = await browser.newContext();
  const page = await openPage(rollbackContext, origin);
  await putRecord(page, "lists", list("bad-list", { name: "Bad list" }));
  await putRecord(page, "order", { key: "list:bad-list", value: 1 });
  await putRecord(page, "tasks", task("bad-task", { list: "bad-list", title: "Before bad edit" }));
  await putRecord(page, "order", { key: "task:bad-task", value: 1 });
  await putRecord(page, "caldavBindings", { listId: "bad-list", collection: "" });
  const beforeOffline = requests.length;
  await rollbackContext.setOffline(true);
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);
  await page.locator('[data-view="list:bad-list"]').click();
  await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "Bad list");
  const before = await readAllDB(page);

  await page.locator("#new-task").fill("Should not persist");
  await page.locator("#add-button").click();
  await waitToast(page, "CalDAV binding collection is required.");
  assert.deepEqual(await readAllDB(page), before);

  await openEdit(page, "Before bad edit");
  await page.locator('.edit-form input[name="title"]').fill("Should not save");
  await page.locator(".edit-form").evaluate(form => form.requestSubmit());
  await page.waitForFunction(() => (document.querySelector(".form-error")?.textContent || "").includes("CalDAV binding collection is required."));
  assert.deepEqual(await readAllDB(page), before);
  await page.locator(".edit-form .link", { hasText: "Cancel" }).click();

  await toggleTask(page, "Before bad edit");
  await page.waitForFunction(() => {
    const check = document.querySelector("#tasks .task .check");
    return check && check.disabled === false;
  });
  assert.equal(await page.locator("#toast").textContent(), "CalDAV binding collection is required.");
  const after = await readAllDB(page);
  assert.deepEqual(after, before);
  assert.equal(after.tasks.find(row => row.id === "bad-task").title, "Before bad edit");
  assert.equal(after.tasks.find(row => row.id === "bad-task").done, null);
  assert.deepEqual(after.caldavTasks, []);
  assert.equal(requests.length, beforeOffline);
  await rollbackContext.setOffline(false);
  await rollbackContext.close();
  console.log("PASS bound add/edit/complete failures abort task/order/sidecar atomically and show the error");
}

async function testAppMigrationV2ToV3(browser, origin, requests) {
  console.log("== WebDAV: actual app migration from populated v2 to v3, no reseed/loss ==");
  const seeded = {
    lists: [
      list("inbox", {
        name: "V2 inbox", color: "#112233", sort: "start", showDone: true,
        defaultPriority: "high", defaultDueToday: true, custom: "kept",
      }),
      list("home", { name: "V2 home", color: "#445566" }),
    ],
    tasks: [
      task("v2-inbox", { title: "V2 inbox task" }),
      task("v2-home", {
        list: "home", title: "V2 home task", notes: "line1\r\nline2",
        done: "2026-10-08T12:00", priority: "high", tags: ["old"],
      }),
    ],
    filters: [{ id: "f-v2", name: "V2 filter", spec: { due: { kind: "today" }, list_ids: ["home"] } }],
    settings: [
      { key: "appearance", value: "dark" },
      { key: "davCredentials", value: { username: "v2-user", password: "v2-secret" } },
    ],
    imports: [{
      id: "latest", sourceName: "v2.json", importedAt: "2026-10-02T10:00:00.000Z",
      exported: "2026-10-02T09:00", format: "lists", version: 1,
      counts: { lists: 1, inboxTasks: 1, tasks: 2, filters: 1, attachments: 0 },
    }],
    caldavBindings: [{ listId: "cal-v2", collection: "https://dav.example/cal/" }],
    caldavTasks: [{
      taskId: "cal-v2-task", listId: "cal-v2", uid: "uid-v2",
      href: "https://dav.example/cal/uid-v2.ics", baseETag: "\"etag-v2\"",
      baseFields: null, revision: 2, dirty: true, completion: null, attempt: null, conflict: null,
    }],
    order: [
      { key: "list:inbox", value: 5 },
      { key: "list:home", value: 2 },
      { key: "task:v2-home", value: 7 },
      { key: "task:v2-inbox", value: 3 },
      { key: "filter:f-v2", value: 4 },
    ],
  };
  const context = await browser.newContext();
  const seedPage = await context.newPage();
  await seedPage.goto(origin + "/blank", { waitUntil: "load" });
  await createV2Database(seedPage, seeded);
  await seedPage.close();
  const page = await openPage(context, origin);
  let db = await readAllDB(page);
  assert.deepEqual(db.stores, EXPECTED_STORES);
  for (const name of Object.keys(seeded)) {
    assert.deepEqual(orderedById(db[name]), orderedById(seeded[name]), `preserved ${name}`);
  }
  for (const name of ["webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks"]) {
    assert.deepEqual(db[name], [], `empty ${name}`);
  }
  const meta = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-offline");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const result = {};
    for (const name of ["webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks"]) {
      const store = db.transaction(name, "readonly").objectStore(name);
      result[name] = {
        keyPath: store.keyPath,
        indexes: Object.fromEntries(Array.from(store.indexNames)
          .map(index => [index, store.index(index).unique])),
      };
    }
    db.close();
    return result;
  });
  assert.deepEqual(meta, {
    webdavBindings: { keyPath: "listId", indexes: { vaultList: true } },
    webdavTasks: { keyPath: "taskId", indexes: { listId: false, listRemote: true } },
    webdavOutbox: { keyPath: "path", indexes: { listId: false } },
    webdavAcks: { keyPath: "path", indexes: { listId: false } },
  });
  assert.equal(await page.locator("#appearance").inputValue(), "dark");
  await clickView(page, "all");
  assert.deepEqual(await page.locator("#tasks .title-text").allTextContents(), ["V2 inbox task", "V2 home task"]);

  const beforeOffline = requests.length;
  await context.setOffline(true);
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);
  db = await readAllDB(page);
  assert.deepEqual(db.stores, EXPECTED_STORES);
  for (const name of ["lists", "tasks", "filters", "settings", "imports", "order", "caldavBindings", "caldavTasks"]) {
    assert.deepEqual(orderedById(db[name]), orderedById(seeded[name]), `offline preserved ${name}`);
  }
  await clickView(page, "all");
  await openEdit(page, "V2 home task");
  await page.locator('.edit-form input[name="title"]').fill("V2 home task edited");
  await submitEdit(page);
  db = await readAllDB(page);
  const edited = db.tasks.find(row => row.id === "v2-home");
  assert.deepEqual([edited.title, edited.notes, edited.done, edited.tags],
    ["V2 home task edited", "line1\r\nline2", "2026-10-08T12:00", ["old"]]);
  assert.deepEqual(db.caldavBindings, seeded.caldavBindings);
  assert.deepEqual(db.caldavTasks, seeded.caldavTasks);
  for (const name of ["webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks"]) {
    assert.deepEqual(db[name], [], `unbound edit leaves ${name} empty`);
  }
  assert.deepEqual(orderedById(db.order), orderedById(seeded.order));
  await context.setOffline(false);
  await context.close();
  console.log("PASS populated v2 migrates to v3: rows/caldav/order preserved, inbox not reseeded, v3 stores/indexes created, offline edit stays unbound");
}

async function testWebdavAppOffline(browser, origin, requests) {
  console.log("== WebDAV: actual app offline edits/outbox, boundaries, no extra fields, export ==");
  const context = await browser.newContext();
  const page = await openPage(context, origin);
  const boundList = list("w-list", { name: "Remote List", showDone: true });
  const boundTask = task("w-task", { list: "w-list", title: "Remote task", notes: "remote note" });
  const doneTask = task("w-done", { list: "w-list", title: "Done remote", done: "2026-10-08T12:00" });
  const strayTask = task("w-stray", { list: "w-list", title: "Stray task", notes: "local stray" });
  const bindingSeed = webdavBinding({ listId: "w-list", device: "abcdef123456", remoteListId: "remote-list-1" });
  await putRecords(page, {
    lists: [boundList],
    tasks: [boundTask, doneTask, strayTask],
    order: [
      { key: "list:w-list", value: 1 },
      { key: "task:w-task", value: 1 },
      { key: "task:w-done", value: 2 },
      { key: "task:w-stray", value: 3 },
    ],
    settings: [
      { key: "appearance", value: "light" },
      { key: "davCredentials", value: { username: "webdav-user", password: "webdav-secret" } },
    ],
    webdavBindings: [bindingSeed],
    webdavTasks: [
      webdavSidecar({
        taskId: "w-task", listId: "w-list", remoteId: "remote-task-1",
        title: "Remote task", notes: "remote note",
      }),
      webdavSidecar({
        taskId: "w-done", listId: "w-list", remoteId: "remote-task-2",
        title: "Done remote",
      }),
    ],
  });
  const beforeOffline = requests.length;
  await context.setOffline(true);
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);

  await page.locator('[data-view="list:w-list"]').click();
  await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "Remote List");
  assert.deepEqual(await page.locator("#tasks .title-text").allTextContents(),
    ["Remote task", "Done remote", "Stray task"]);

  await openEdit(page, "Remote task");
  await page.locator('.edit-form input[name="title"]').fill("Edited remote title");
  await page.locator('.edit-form textarea[name="notes"]').fill("white\ntwo cans");
  await submitEdit(page);
  let db = await readAllDB(page);
  const editedTask = db.tasks.find(row => row.id === "w-task");
  assert.deepEqual([editedTask.title, editedTask.notes], ["Edited remote title", "white\ntwo cans"]);
  assert.deepEqual(Object.keys(editedTask).sort(), TASK_FIELDS, "bound edit adds no task fields");
  let binding = db.webdavBindings.find(row => row.listId === "w-list");
  assert.equal(binding.seq, 1);
  assert.equal(binding.device, "abcdef123456");
  assert.equal(binding.endpoint, "https://dav.example/plain/");
  assert.equal(binding.vaultId, "vault-synthetic");
  assert.deepEqual(binding.vaultHeader, bindingSeed.vaultHeader);
  assert.equal(binding.remoteListId, "remote-list-1");
  assert.equal(binding.hlc.counter, 1);
  assert.ok(Number.isInteger(binding.hlc.ms) && binding.hlc.ms > 1);
  assert.equal(db.webdavOutbox.length, 1);
  const record = db.webdavOutbox[0];
  assert.deepEqual(Object.keys(record).sort(), ["bytes", "count", "device", "listId", "path", "seq"]);
  assert.equal(record.path, "lists/log/abcdef123456-0000000001.jsonl");
  assert.equal(record.listId, "w-list");
  assert.equal(record.device, "abcdef123456");
  assert.equal(record.seq, 1);
  assert.equal(record.count, 2);
  const lines = decodeOutboxBatch(record.bytes);
  assert.deepEqual(Object.keys(lines[0]), ["v", "device", "seq", "count"]);
  assert.deepEqual(lines[0], { v: 2, device: "abcdef123456", seq: 1, count: 2 });
  assert.deepEqual(lines.slice(1).map(({ k, i, f, v }) => ({ k, i, f, v })), [
    { k: "task", i: "remote-task-1", f: "title", v: "Edited remote title" },
    { k: "task", i: "remote-task-1", f: "notes", v: "white\ntwo cans" },
  ]);
  assert.match(lines[1].t, /^[0-9a-f]{12}-0000-abcdef123456$/);
  assert.match(lines[2].t, /^[0-9a-f]{12}-0001-abcdef123456$/);
  assert.deepEqual(db.webdavAcks, []);
  assert.deepEqual(db.webdavTasks.find(row => row.taskId === "w-task"),
    webdavSidecar({
      taskId: "w-task", listId: "w-list", remoteId: "remote-task-1",
      title: "Remote task", notes: "remote note",
    }));

  const persisted = {
    task: editedTask, binding, outbox: db.webdavOutbox, sidecars: db.webdavTasks, acks: db.webdavAcks,
  };
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  assert.equal(requests.length, beforeOffline);
  db = await readAllDB(page);
  assert.deepEqual(db.tasks.find(row => row.id === "w-task"), persisted.task);
  assert.deepEqual(db.webdavBindings.find(row => row.listId === "w-list"), persisted.binding);
  assert.deepEqual(db.webdavOutbox, persisted.outbox);
  assert.deepEqual(db.webdavTasks, persisted.sidecars);
  assert.deepEqual(db.webdavAcks, persisted.acks);

  await page.locator('[data-view="list:w-list"]').click();
  await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "Remote List");
  let beforeRefusal = await readAllDB(page);
  await page.locator("#new-task").fill("Should not add");
  await page.locator("#add-button").click();
  await waitToastContains(page, "Tasks cannot be added to a WebDAV-bound list.");
  assert.deepEqual(await readAllDB(page), beforeRefusal, "bound add writes nothing");

  await toggleTask(page, "Edited remote title");
  await waitToastContains(page, "WebDAV-bound tasks cannot be completed or reopened.");
  assert.deepEqual(await readAllDB(page), beforeRefusal, "bound complete writes nothing");
  await page.waitForFunction(() => document.querySelector("#tasks .task .check")?.disabled === false);

  await toggleTask(page, "Done remote");
  await waitToastContains(page, "WebDAV-bound tasks cannot be completed or reopened.");
  assert.deepEqual(await readAllDB(page), beforeRefusal, "bound reopen writes nothing");
  assert.equal((await readAllDB(page)).tasks.find(row => row.id === "w-done").done, "2026-10-08T12:00");

  await openEdit(page, "Stray task");
  await page.locator('.edit-form input[name="title"]').fill("Stray edited");
  const strayMessage = await submitEditExpectError(page, /not an eligible WebDAV task/);
  assert.match(strayMessage, /eligible/i);
  assert.deepEqual(await readAllDB(page), beforeRefusal, "stray task without sidecar writes nothing");
  await page.locator(".edit-form .link", { hasText: "Cancel" }).click();

  await clickView(page, "inbox");
  await addTask(page, "Local task");
  await openEdit(page, "Local task");
  await page.locator('.edit-form input[name="title"]').fill("Local edited");
  await submitEdit(page);
  await clickView(page, "all");
  await toggleTask(page, "Local edited");
  await waitToast(page, "Task completed");
  await toggleTask(page, "Local edited");
  await waitToast(page, "Task reopened");
  db = await readAllDB(page);
  const local = db.tasks.find(row => row.title === "Local edited");
  assert.ok(local && local.list === "inbox" && local.done === null);
  assert.deepEqual(Object.keys(local).sort(), TASK_FIELDS, "unbound task keeps baseline fields");
  assert.deepEqual(db.webdavBindings.find(row => row.listId === "w-list"), persisted.binding);
  assert.deepEqual(db.webdavOutbox, persisted.outbox);
  assert.equal(db.webdavTasks.length, 2);
  assert.deepEqual(db.webdavAcks, []);

  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 10000 }),
    page.locator("#export-button").click(),
  ]);
  await page.waitForFunction(() => (document.querySelector("#export-status")?.textContent || "").includes("Downloaded"));
  const exportedText = await fsp.readFile(await download.path(), "utf8");
  const exported = JSON.parse(exportedText);
  assert.deepEqual(Object.keys(exported), ["format", "version", "exported", "lists", "tasks", "filters"]);
  for (const row of exported.tasks) {
    assert.deepEqual(Object.keys(row).sort(), TASK_FIELDS, `exported task ${row.id} leaks fields`);
  }
  for (const token of [
    "webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks",
    "webdav-secret", "vault-synthetic", "abcdef123456", "https://dav.example/plain/",
    "remote-task-1", "remote-list-1", "lists/log/", "vaultHeader", "maxStamp",
  ]) {
    assert.equal(exportedText.includes(token), false, `export leaks ${token}`);
  }
  assert.equal(requests.length, beforeOffline);
  await context.setOffline(false);
  await context.close();
  console.log("PASS offline WebDAV edit commits task/binding/outbox atomically, boundary refusals write nothing, unbound path and export stay clean");
}

async function testWebdavStaleUiAndRollback(browser, origin, requests) {
  console.log("== WebDAV: stale UI boundaries and atomic task/binding/outbox rollback ==");
  const context = await browser.newContext();
  const page = await openPage(context, origin);
  await putRecords(page, {
    lists: [list("stale-list", { name: "Stale List" })],
    tasks: [task("stale-task", { list: "stale-list", title: "Stale task", notes: "stale notes" })],
    order: [
      { key: "list:stale-list", value: 1 },
      { key: "task:stale-task", value: 1 },
    ],
  });
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  await page.locator('[data-view="list:stale-list"]').click();
  await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "Stale List");
  await putRecords(page, {
    webdavBindings: [webdavBinding({ listId: "stale-list", device: "dddddddddddd", remoteListId: "remote-stale" })],
    webdavTasks: [webdavSidecar({
      taskId: "stale-task", listId: "stale-list", remoteId: "remote-stale-task",
      remoteListId: "remote-stale", title: "Stale task", notes: "stale notes",
    })],
  });
  const before = await readAllDB(page);
  await page.locator("#new-task").fill("Should not add");
  await page.locator("#add-button").click();
  await waitToastContains(page, "Tasks cannot be added to a WebDAV-bound list.");
  assert.deepEqual(await readAllDB(page), before, "stale UI add is blocked inside the transaction");
  await toggleTask(page, "Stale task");
  await waitToastContains(page, "WebDAV-bound tasks cannot be completed or reopened.");
  assert.deepEqual(await readAllDB(page), before, "stale UI complete is blocked inside the transaction");

  await openEdit(page, "Stale task");
  await page.locator('.edit-form input[name="title"]').fill("Stale edited");
  await submitEdit(page);
  const staleDb = await readAllDB(page);
  const staleTask = staleDb.tasks.find(row => row.id === "stale-task");
  assert.equal(staleTask.title, "Stale edited");
  assert.deepEqual(Object.keys(staleTask).sort(), TASK_FIELDS);
  assert.equal(staleDb.webdavBindings.find(row => row.listId === "stale-list").seq, 1);
  assert.equal(staleDb.webdavOutbox.length, 1);
  assert.equal(staleDb.webdavOutbox[0].path, "lists/log/" + "d".repeat(12) + "-0000000001.jsonl");
  const staleLines = decodeOutboxBatch(staleDb.webdavOutbox[0].bytes);
  assert.deepEqual([staleLines[1].f, staleLines[1].v], ["title", "Stale edited"]);
  await context.close();

  const rollbackContext = await browser.newContext();
  const rb = await openPage(rollbackContext, origin);
  const existingOutbox = {
    path: "lists/log/111122223333-0000000001.jsonl",
    listId: "rb-list",
    device: "111122223333",
    seq: 1,
    count: 0,
    bytes: Array.from(new TextEncoder().encode('{"v":2,"device":"111122223333","seq":1,"count":0}\n')),
  };
  await putRecords(rb, {
    lists: [list("rb-list", { name: "RB List", showDone: true })],
    tasks: [
      task("rb-task", { list: "rb-list", title: "Before rollback", notes: "" }),
      task("rb-ineligible", { list: "rb-list", title: "Ineligible task", notes: "" }),
    ],
    order: [
      { key: "list:rb-list", value: 1 },
      { key: "task:rb-task", value: 1 },
      { key: "task:rb-ineligible", value: 2 },
    ],
    webdavBindings: [webdavBinding({
      listId: "rb-list", device: "111122223333", remoteListId: "remote-rb",
    })],
    webdavTasks: [
      webdavSidecar({
        taskId: "rb-task", listId: "rb-list", remoteId: "remote-rb-task",
        remoteListId: "remote-rb", title: "Before rollback", notes: "",
      }),
      webdavSidecar({
        taskId: "rb-ineligible", listId: "rb-list", remoteId: "remote-rb-bad",
        remoteListId: "remote-rb", title: "Ineligible task", notes: "",
        eligible: false, reasons: ["project"],
      }),
    ],
    webdavOutbox: [existingOutbox],
  });
  const beforeOffline = requests.length;
  await rollbackContext.setOffline(true);
  await rb.reload({ waitUntil: "load" });
  await waitReady(rb);
  assert.equal(requests.length, beforeOffline);
  await rb.locator('[data-view="list:rb-list"]').click();
  await rb.waitForFunction(() => document.querySelector("#view-title")?.textContent === "RB List");
  const beforeEdit = await readAllDB(rb);

  await openEdit(rb, "Before rollback");
  await rb.locator('.edit-form input[name="title"]').fill("Should rollback");
  const outboxError = await submitEditExpectError(rb, /outbox path already exists|refusing overwrite/i);
  assert.match(outboxError, /outbox/i);
  assert.deepEqual(await readAllDB(rb), beforeEdit, "failed outbox add rolls back task and binding seq/clock");
  assert.equal((await readAllDB(rb)).tasks.find(row => row.id === "rb-task").title, "Before rollback");
  assert.equal((await readAllDB(rb)).webdavBindings.find(row => row.listId === "rb-list").seq, 0);
  assert.equal((await readAllDB(rb)).webdavOutbox.length, 1);
  await rb.locator(".edit-form .link", { hasText: "Cancel" }).click();

  await openEdit(rb, "Ineligible task");
  await rb.locator('.edit-form input[name="title"]').fill("Should not save");
  const ineligibleError = await submitEditExpectError(rb, /not eligible/i);
  assert.match(ineligibleError, /not eligible/i);
  assert.deepEqual(await readAllDB(rb), beforeEdit, "ineligible sidecar refuses edit with 0 writes");
  await rb.locator(".edit-form .link", { hasText: "Cancel" }).click();
  await rollbackContext.setOffline(false);
  await rollbackContext.close();
  console.log("PASS stale UI boundaries checked in IDB; outbox collision and ineligible sidecar abort task/binding/outbox atomically");
}

async function testWebdavConcurrentTabs(browser, origin) {
  console.log("== WebDAV: actual app concurrent tabs serialize seq/paths and keep both edits ==");
  const context = await browser.newContext();
  const a = await openPage(context, origin);
  await putRecords(a, {
    lists: [list("tab-list", { name: "Tab List", showDone: true })],
    tasks: [task("tab-task", { list: "tab-list", title: "Tab task", notes: "start" })],
    order: [
      { key: "list:tab-list", value: 1 },
      { key: "task:tab-task", value: 1 },
    ],
    webdavBindings: [webdavBinding({
      listId: "tab-list", device: "aaaabbbbcccc", remoteListId: "remote-tab",
    })],
    webdavTasks: [webdavSidecar({
      taskId: "tab-task", listId: "tab-list", remoteId: "remote-tab-task",
      remoteListId: "remote-tab", title: "Tab task", notes: "start",
    })],
  });
  await a.reload({ waitUntil: "load" });
  await waitReady(a);
  const b = await openPage(context, origin);
  await context.setOffline(true);
  for (const page of [a, b]) {
    await page.locator('[data-view="list:tab-list"]').click();
    await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "Tab List");
  }
  await openEdit(a, "Tab task");
  await a.locator('.edit-form input[name="title"]').fill("Title from tab A");
  await openEdit(b, "Tab task");
  await b.locator('.edit-form textarea[name="notes"]').fill("Notes from tab B");
  const submit = page => page.locator(".edit-form").evaluate(form => form.requestSubmit());
  await Promise.all([submit(a), submit(b)]);
  await Promise.all([waitToast(a, "Task saved"), waitToast(b, "Task saved")]);

  let db = await readAllDB(a);
  const savedTask = db.tasks.find(row => row.id === "tab-task");
  assert.deepEqual([savedTask.title, savedTask.notes], ["Title from tab A", "Notes from tab B"]);
  assert.deepEqual(Object.keys(savedTask).sort(), TASK_FIELDS);
  const binding = db.webdavBindings.find(row => row.listId === "tab-list");
  assert.equal(binding.seq, 2);
  assert.equal(db.webdavOutbox.length, 2);
  const records = db.webdavOutbox.slice().sort((left, right) => left.seq - right.seq);
  assert.deepEqual(records.map(record => record.seq), [1, 2]);
  assert.deepEqual(records.map(record => record.path), [
    "lists/log/aaaabbbbcccc-0000000001.jsonl",
    "lists/log/aaaabbbbcccc-0000000002.jsonl",
  ]);
  const batches = records.map(record => decodeOutboxBatch(record.bytes));
  for (let index = 0; index < batches.length; index += 1) {
    const [header, change] = batches[index];
    assert.deepEqual(header, { v: 2, device: "aaaabbbbcccc", seq: index + 1, count: 1 });
    assert.equal(change.k, "task");
    assert.equal(change.i, "remote-tab-task");
    assert.match(change.t, /^[0-9a-f]{12}-[0-9a-f]{4}-aaaabbbbcccc$/);
  }
  assert.notEqual(batches[0][1].t, batches[1][1].t, "HLC preserves two distinct stamps");
  const changed = Object.fromEntries(batches.map(batch => [batch[1].f, batch[1].v]));
  assert.deepEqual(changed, { title: "Title from tab A", notes: "Notes from tab B" });
  assert.deepEqual(db.webdavAcks, []);
  assert.equal(db.webdavTasks.length, 1);
  await a.reload({ waitUntil: "load" });
  await waitReady(a);
  db = await readAllDB(a);
  assert.equal(db.webdavBindings.find(row => row.listId === "tab-list").seq, 2);
  assert.equal(db.webdavOutbox.length, 2);
  await context.setOffline(false);
  await context.close();
  console.log("PASS two tabs serialize seq 1/2 with distinct HLC stamps and preserve both title and notes edits");
}

async function testWebdavImportRejection(browser, origin) {
  console.log("== WebDAV: import refuses a candidate with a WebDAV binding ==");
  const context = await browser.newContext();
  const page = await openPage(context, origin);
  await putRecords(page, {
    webdavBindings: [webdavBinding({ listId: "w-import-bound", device: "eeeeeeeeeeee" })],
  });
  const beforeReject = await readAllDB(page);
  const fixture = baseExport();
  fixture.lists.push(list("new-list"));
  fixture.tasks = [task("new-task", { list: "new-list", title: "Should not import" })];
  await upload(page, "with-webdav-binding.json", JSON.stringify(fixture), "requires an empty candidate");
  assert.equal(await page.locator("#import-status").evaluate(el => el.classList.contains("error")), true);
  const afterReject = await readAllDB(page);
  assert.deepEqual(afterReject, beforeReject);
  assert.equal(afterReject.tasks.length, 0);
  assert.equal(afterReject.imports.length, 0);
  assert.equal(afterReject.webdavBindings.length, 1);
  assert.equal(afterReject.webdavBindings[0].listId, "w-import-bound");
  await context.close();
  console.log("PASS valid import rejected with 0 writes when a WebDAV binding exists");
}

async function main() {
  const started = await startServer();
  const origin = `http://localhost:${started.port}`;
  console.log(`Static server: ${origin} (app also mounted at /offline/)`);
  const browser = await chromium.launch({
    executablePath: chromiumPath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    await testWorkerAndOffline(browser, origin, started.requests);
    await testConcurrentEdits(browser, origin);
    await testStaleEditorConflicts(browser, origin);
    await testImport(browser, origin, started.requests);
    await testMobileFirst(browser, origin, started.requests);
    await testMobileLongListAndFocus(browser, origin);
    await testDesktopTouch(browser, origin);
    await testExport(browser, origin, started.requests);
    await testAppMigrationV1ToV3(browser, origin, started.requests);
    await testAppMigrationV2ToV3(browser, origin, started.requests);
    await testCaldavAppOffline(browser, origin, started.requests);
    await testCaldavImportRejectionAndRollback(browser, origin, started.requests);
    await testWebdavAppOffline(browser, origin, started.requests);
    await testWebdavStaleUiAndRollback(browser, origin, started.requests);
    await testWebdavConcurrentTabs(browser, origin);
    await testWebdavImportRejection(browser, origin, started.requests);
    const rootContext = await browser.newContext();
    const rootPage = await openPage(rootContext, origin, "/");
    assert.equal(await rootPage.evaluate(async () => (await navigator.serviceWorker.ready).scope), origin + "/");
    await rootContext.close();
    console.log("PASS root-path launch smoke");
    assert.deepEqual(pageErrors, []);
    console.log(`ALL CHECKS PASSED (server requests=${started.requests.length})`);
  } finally {
    await browser.close();
    await new Promise(resolve => started.server.close(resolve));
  }
}

main().catch(err => {
  console.error("TEST FAILED:", err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
