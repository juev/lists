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
    : file.endsWith(".js") ? "text/javascript; charset=utf-8"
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
    await testImport(browser, origin, started.requests);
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
