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
  await assertTouchTargets(reopened, [".caldav-summary", ".caldav-endpoint", ".caldav-password", ".caldav-discover"]);
  await reopened.locator(".caldav-password").fill("fixture-only");
  await reopened.locator("#menu-button").tap();
  assert.equal(await reopened.locator(".caldav-panel").getAttribute("open"), null);
  await reopened.waitForFunction(() => document.querySelector(".caldav-password").value === "");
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
    await testMobileFirst(browser, origin, started.requests);
    await testMobileLongListAndFocus(browser, origin);
    await testDesktopTouch(browser, origin);
    await testExport(browser, origin, started.requests);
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
