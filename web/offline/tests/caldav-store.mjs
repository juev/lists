// Real-browser checks for W6 CalDAV IndexedDB bookkeeping (no network, no credentials).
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
  "/opt/hermes/tools/chromium-1254/chrome-linux64/chrome",
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
].filter(Boolean).find((candidate) => {
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
});
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");
const pageErrors = [];

async function startServer() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push(pathname);
    if (pathname === "/blank") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      return res.end("<!doctype html><title>blank</title>");
    }
    const target = path.resolve(APP_ROOT, pathname.replace(/^\/+/, ""));
    if (!target.startsWith(APP_ROOT + path.sep)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      return res.end("forbidden");
    }
    try {
      const body = await fsp.readFile(target);
      res.writeHead(200, {
        "Content-Type": target.endsWith(".mjs") || target.endsWith(".js")
          ? "text/javascript; charset=utf-8" : "application/octet-stream",
        "Cache-Control": "no-store",
      });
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

async function setupPage(context, origin) {
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/blank`, { waitUntil: "load" });
  await page.evaluate(async () => {
    const caldav = await import("/caldav-store.mjs");
    const req = (request) => new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("request failed"));
    });
    const txDone = (tx) => new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("tx failed"));
      tx.onabort = () => reject(tx.error || new Error("tx aborted"));
    });
    const openRaw = (name, version, upgrade) => new Promise((resolve, reject) => {
      const request = indexedDB.open(name, version);
      if (upgrade) request.onupgradeneeded = () => upgrade(request.result, request.transaction);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("open failed"));
      request.onblocked = () => reject(new Error("open blocked"));
    });
    const openV2 = (name) => openRaw(name, 2, (db) => {
      const stores = { lists: "id", tasks: "id", filters: "id", settings: "key", imports: "id", order: "key" };
      for (const [store, keyPath] of Object.entries(stores)) {
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath });
      }
      caldav.createCaldavStores(db);
      caldav.createCaldavStores(db);
    });
    const read = async (db, store, key) => {
      const tx = db.transaction(store, "readonly");
      const done = txDone(tx);
      const value = await req(tx.objectStore(store).get(key));
      await done;
      return value;
    };
    const all = async (db, store) => {
      const tx = db.transaction(store, "readonly");
      const done = txDone(tx);
      const value = await req(tx.objectStore(store).getAll());
      await done;
      return value;
    };
    const put = async (db, store, value) => {
      const tx = db.transaction(store, "readwrite");
      const done = txDone(tx);
      tx.objectStore(store).put(value);
      await done;
    };
    const seedBinding = (db, listId, collection) => put(db, "caldavBindings", { listId, collection });
    window.__cw = { caldav, req, txDone, openRaw, openV2, read, all, put, seedBinding };
  });
  return page;
}

const STORES = ["tasks", "order", "caldavBindings", "caldavTasks"];
const openEdit = async (db, previous, next) => {
  const { caldav, txDone, put } = window.__cw;
  const tx = db.transaction(STORES, "readwrite");
  const done = txDone(tx);
  tx.objectStore("tasks").put(next);
  tx.objectStore("order").put({ key: `task:${next.id}`, value: Date.now() });
  const sidecar = await caldav.recordCaldavEdit(tx, previous, next);
  await done;
  return sidecar;
};

async function testMigration(browser, origin) {
  const context = await browser.newContext();
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const oldStores = { lists: "id", tasks: "id", filters: "id", settings: "key", imports: "id", order: "key" };
    const db1 = await new Promise((resolve, reject) => {
      const request = indexedDB.open("migration-db", 1);
      request.onupgradeneeded = () => {
        const tx = request.transaction;
        for (const [name, keyPath] of Object.entries(oldStores)) {
          request.result.createObjectStore(name, { keyPath });
        }
        tx.objectStore("lists").put({ id: "inbox", name: "", archived: false });
        tx.objectStore("tasks").put({ id: "v1-task", list: "inbox", title: "Before migration", done: null });
        tx.objectStore("order").put({ key: "task:v1-task", value: 7 });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db1.close();
    const db2 = await new Promise((resolve, reject) => {
      const request = indexedDB.open("migration-db", 2);
      request.onupgradeneeded = () => {
        window.__cw.caldav.createCaldavStores(request.result);
        window.__cw.caldav.createCaldavStores(request.result);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const names = Array.from(db2.objectStoreNames).sort();
    const v1Task = await window.__cw.read(db2, "tasks", "v1-task");
    const v1List = await window.__cw.read(db2, "lists", "inbox");
    const v1Order = await window.__cw.read(db2, "order", "task:v1-task");
    const bindings = await window.__cw.all(db2, "caldavBindings");
    const sidecars = await window.__cw.all(db2, "caldavTasks");
    const bindStore = db2.transaction("caldavBindings", "readonly").objectStore("caldavBindings");
    const sideStore = db2.transaction("caldavTasks", "readonly").objectStore("caldavTasks");
    const meta = {
      bindingsKeyPath: bindStore.keyPath,
      bindingsIndexes: Object.fromEntries(Array.from(bindStore.indexNames).map(n => [n, bindStore.index(n).unique])),
      sidecarsKeyPath: sideStore.keyPath,
      sidecarsIndexes: Object.fromEntries(Array.from(sideStore.indexNames).map(n => [n, sideStore.index(n).unique])),
    };
    let idempotent = true;
    try { window.__cw.caldav.createCaldavStores(db2); } catch (error) { idempotent = `${error.name}:${error.message}`; }
    db2.close();
    return { names, v1Task, v1List, v1Order, bindings, sidecars, meta, idempotent };
  });
  assert.deepEqual(result.names, ["caldavBindings", "caldavTasks", "filters", "imports", "lists", "order", "settings", "tasks"]);
  assert.deepEqual(result.v1Task, { id: "v1-task", list: "inbox", title: "Before migration", done: null });
  assert.deepEqual(result.v1List, { id: "inbox", name: "", archived: false });
  assert.deepEqual(result.v1Order, { key: "task:v1-task", value: 7 });
  assert.deepEqual(result.bindings, []);
  assert.deepEqual(result.sidecars, []);
  assert.deepEqual(result.meta, {
    bindingsKeyPath: "listId",
    bindingsIndexes: { collection: true },
    sidecarsKeyPath: "taskId",
    sidecarsIndexes: { href: true, listId: false, listUid: true },
  });
  assert.equal(result.idempotent, true);
  await context.close();
  console.log("PASS migration from v1 preserves old stores/rows and creates idempotent v2 bookkeeping stores");
}

async function testNewBoundTask(browser, origin) {
  const context = await browser.newContext();
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const { caldav, openV2, read, req, seedBinding, txDone } = window.__cw;
    const db = await openV2("new-task-db");
    await seedBinding(db, "cal-list", "https://dav.example/cal/tasks");
    const task = { id: crypto.randomUUID(), list: "cal-list", title: "Bound task", notes: "", done: null };
    const tx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
    const done = txDone(tx);
    tx.objectStore("tasks").put(task);
    tx.objectStore("order").put({ key: `task:${task.id}`, value: 42 });
    const sidecar = await caldav.recordCaldavEdit(tx, null, task);
    await done;
    const storedTask = await read(db, "tasks", task.id);
    const storedSidecar = await read(db, "caldavTasks", task.id);
    const dupBinding = await new Promise((resolve) => {
      const t = db.transaction("caldavBindings", "readwrite");
      const request = t.objectStore("caldavBindings").put({ listId: "other-list", collection: "https://dav.example/cal/tasks" });
      request.onerror = () => {};
      t.oncomplete = () => resolve(null);
      t.onabort = () => resolve(t.error?.name || "aborted");
    });
    const dupHref = await new Promise((resolve) => {
      const t = db.transaction("caldavTasks", "readwrite");
      const request = t.objectStore("caldavTasks").put({ ...storedSidecar, taskId: "another-task" });
      request.onerror = () => {};
      t.oncomplete = () => resolve(null);
      t.onabort = () => resolve(t.error?.name || "aborted");
    });
    const next = { ...storedTask, title: "Bound task edited" };
    const editTx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
    const editDone = txDone(editTx);
    editTx.objectStore("tasks").put(next);
    const editedSidecar = await caldav.recordCaldavEdit(editTx, storedTask, next);
    await editDone;
    db.close();
    return { task, sidecar, storedTask, storedSidecar, editedSidecar, dupBinding, dupHref };
  });
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  assert.match(result.storedSidecar.uid, uuid);
  assert.equal(result.storedSidecar.href, `https://dav.example/cal/tasks/${encodeURIComponent(result.storedSidecar.uid)}.ics`);
  assert.deepEqual(Object.keys(result.storedSidecar).sort(), [
    "attempt", "baseETag", "baseFields", "completion", "conflict", "dirty", "href", "listId", "revision", "taskId", "uid",
  ]);
  assert.deepEqual(result.storedTask, result.task);
  assert.deepEqual(result.storedSidecar, {
    taskId: result.task.id, listId: "cal-list", uid: result.storedSidecar.uid,
    href: result.storedSidecar.href, baseETag: null, baseFields: null, revision: 1,
    dirty: true, completion: null, attempt: null, conflict: null,
  });
  assert.equal(result.dupBinding, "ConstraintError");
  assert.equal(result.dupHref, "ConstraintError");
  assert.equal(result.editedSidecar.uid, result.storedSidecar.uid);
  assert.equal(result.editedSidecar.href, result.storedSidecar.href);
  assert.equal(result.editedSidecar.revision, 2);
  assert.equal(result.editedSidecar.dirty, true);
  assert.ok(!/password|username|authorization|token|secret|credential/i.test(JSON.stringify(result.storedSidecar)));
  await context.close();
  console.log("PASS new bound task gets stable UUID/URL, exact sidecar shape, unique identity constraints");
}

async function testCompletionAndPendingState(browser, origin) {
  const context = await browser.newContext();
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const { caldav, openV2, read, seedBinding, txDone, put } = window.__cw;
    const db = await openV2("completion-db");
    await seedBinding(db, "cal-list", "https://dav.example/cal/tasks/");
    const task = { id: "completion-task", list: "cal-list", title: "Task", notes: "", done: null };
    const edit = async (previous, patch) => {
      const next = { ...(previous ?? task), ...patch };
      const tx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
      const done = txDone(tx);
      tx.objectStore("tasks").put(next);
      const sidecar = await caldav.recordCaldavEdit(tx, previous, next);
      await done;
      return { next, sidecar };
    };
    const created = await edit(null, {});
    const attempt = {
      uid: created.sidecar.uid, href: created.sidecar.href,
      fields: { title: "Remote base", notes: "", start: null, due: null, completion: null },
      baseEtag: "\"etag-7\"", resultEtag: null,
    };
    const conflict = { fields: ["title"], reason: "same-field conflict" };
    const baseFields = { title: "Remote base", notes: "", start: null, due: null, completion: null };
    const seeded = {
      ...created.sidecar, baseETag: "\"etag-7\"", baseFields, attempt, conflict,
    };
    await put(db, "caldavTasks", seeded);
    const titleEdit = await edit(created.next, { title: "Task edited while open" });
    const completed = await edit(titleEdit.next, { done: "2026-12-24T15:30" });
    const storedLegacyCompletion = "2026-12-24T15:30:07.123Z";
    const storedBaseCompletion = "2026-12-24T15:28:07.123Z";
    await put(db, "caldavTasks", {
      ...completed.sidecar,
      completion: storedLegacyCompletion,
      baseFields: { ...baseFields, completion: storedBaseCompletion },
    });
    const unrelated = await edit(completed.next, { notes: "Another field changed" });
    const reopened = await edit(unrelated.next, { done: null });
    const completedAgain = await edit(reopened.next, { done: "2026-12-24T15:31" });
    const localUtc = (done) => {
      const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(done);
      const date = new Date(0);
      date.setFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
      date.setHours(Number(match[4]), Number(match[5]), 0, 0);
      return `${date.toISOString().slice(0, 19)}Z`;
    };
    const expected = {
      first: localUtc("2026-12-24T15:30"),
      second: localUtc("2026-12-24T15:31"),
    };
    db.close();
    return {
      seeded, titleEdit, completed, unrelated, reopened, completedAgain,
      storedLegacyCompletion, storedBaseCompletion, expected,
    };
  });
  assert.deepEqual(result.titleEdit.sidecar.attempt, result.seeded.attempt);
  assert.deepEqual(result.titleEdit.sidecar.baseFields, result.seeded.baseFields);
  assert.equal(result.titleEdit.sidecar.baseETag, "\"etag-7\"");
  assert.deepEqual(result.titleEdit.sidecar.conflict, result.seeded.conflict);
  assert.equal(result.titleEdit.sidecar.revision, 2);
  assert.equal(result.titleEdit.sidecar.dirty, true);
  assert.equal(result.titleEdit.sidecar.completion, null);

  assert.match(result.completed.sidecar.completion, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(result.completed.sidecar.completion, result.expected.first);
  assert.match(result.completed.sidecar.completion.replace(/[-:]/g, ""), /^\d{8}T\d{6}Z$/);
  assert.deepEqual(result.completed.sidecar.attempt, result.seeded.attempt);
  assert.equal(result.completed.sidecar.revision, 3);
  assert.equal(result.unrelated.sidecar.completion, result.storedLegacyCompletion);
  assert.deepEqual(result.unrelated.sidecar.baseFields,
    { ...result.seeded.baseFields, completion: result.storedBaseCompletion });
  assert.equal(result.unrelated.sidecar.revision, 4);
  assert.equal(result.unrelated.sidecar.dirty, true);
  assert.deepEqual(result.unrelated.sidecar.attempt, result.seeded.attempt);

  assert.equal(result.reopened.sidecar.completion, null);
  assert.equal(result.reopened.sidecar.revision, 5);
  assert.deepEqual(result.reopened.sidecar.attempt, result.seeded.attempt);
  assert.match(result.completedAgain.sidecar.completion, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(result.completedAgain.sidecar.completion, result.expected.second);
  assert.notEqual(result.completedAgain.sidecar.completion, result.storedLegacyCompletion);
  assert.notEqual(result.completedAgain.sidecar.completion, result.expected.first);
  assert.deepEqual(result.completedAgain.sidecar.attempt, result.seeded.attempt);
  await context.close();
  console.log("PASS completion records exact local completion as UTC whole seconds; unrelated edits preserve stored timestamp verbatim");
}

async function testAbortAtomicity(browser, origin) {
  const context = await browser.newContext();
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const { caldav, openV2, read, seedBinding, txDone } = window.__cw;
    const db = await openV2("abort-db");
    await seedBinding(db, "cal-list", "https://dav.example/cal/tasks/");
    const task = { id: "abort-task", list: "cal-list", title: "Before", notes: "", done: null };
    const createTx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
    const createDone = txDone(createTx);
    createTx.objectStore("tasks").put(task);
    createTx.objectStore("order").put({ key: "task:abort-task", value: 5 });
    await caldav.recordCaldavEdit(createTx, null, task);
    await createDone;
    await window.__cw.put(db, "caldavTasks", { ...(await read(db, "caldavTasks", task.id)), revision: 4, dirty: false });
    const before = {
      task: await read(db, "tasks", task.id),
      order: await read(db, "order", "task:abort-task"),
      sidecar: await read(db, "caldavTasks", task.id),
    };
    const next = { ...before.task, title: "Aborted title", done: "2026-12-24T18:00" };
    const tx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
    const abortResult = new Promise((resolve) => {
      tx.oncomplete = () => resolve("completed");
      tx.onabort = () => resolve("aborted");
    });
    tx.objectStore("tasks").put(next);
    tx.objectStore("order").put({ key: "task:abort-task", value: 999 });
    await caldav.recordCaldavEdit(tx, before.task, next);
    tx.abort();
    const outcome = await abortResult;
    const after = {
      task: await read(db, "tasks", task.id),
      order: await read(db, "order", "task:abort-task"),
      sidecar: await read(db, "caldavTasks", task.id),
    };
    const newTask = { id: "aborted-new-task", list: "cal-list", title: "Never committed", notes: "", done: null };
    const newTx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
    const newAbort = new Promise((resolve) => {
      newTx.oncomplete = () => resolve("completed");
      newTx.onabort = () => resolve("aborted");
    });
    newTx.objectStore("tasks").put(newTask);
    newTx.objectStore("order").put({ key: "task:aborted-new-task", value: 1000 });
    await caldav.recordCaldavEdit(newTx, null, newTask);
    newTx.abort();
    const newOutcome = await newAbort;
    const newAfter = {
      task: await read(db, "tasks", newTask.id),
      order: await read(db, "order", "task:aborted-new-task"),
      sidecar: await read(db, "caldavTasks", newTask.id),
    };
    db.close();
    return { before, after, outcome, newAfter, newOutcome };
  });
  assert.equal(result.outcome, "aborted");
  assert.deepEqual(result.after, result.before);
  assert.equal(result.newOutcome, "aborted");
  assert.deepEqual(result.newAfter, { task: undefined, order: undefined, sidecar: undefined });
  await context.close();
  console.log("PASS aborting task transaction leaves existing task/sidecar/order unchanged and drops new sidecar");
}

async function testOrdinaryTasks(browser, origin) {
  const context = await browser.newContext();
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const { caldav, openV2, read, all, seedBinding, txDone } = window.__cw;
    const db = await openV2("ordinary-db");
    await seedBinding(db, "cal-list", "https://dav.example/cal/tasks/");
    const task = { id: "ordinary-task", list: "inbox", title: "Ordinary", notes: "", done: null };
    const tx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
    const done = txDone(tx);
    tx.objectStore("tasks").put(task);
    tx.objectStore("order").put({ key: "task:ordinary-task", value: 8 });
    const createdSidecar = await caldav.recordCaldavEdit(tx, null, task);
    await done;
    const next = { ...task, title: "Ordinary edited" };
    const editTx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
    const editDone = txDone(editTx);
    editTx.objectStore("tasks").put(next);
    const editedSidecar = await caldav.recordCaldavEdit(editTx, task, next);
    await editDone;
    const result = {
      createdSidecar, editedSidecar,
      task: await read(db, "tasks", "ordinary-task"),
      order: await read(db, "order", "task:ordinary-task"),
      sidecars: await all(db, "caldavTasks"),
      bindings: await all(db, "caldavBindings"),
    };
    db.close();
    return result;
  });
  assert.equal(result.createdSidecar, null);
  assert.equal(result.editedSidecar, null);
  assert.deepEqual(result.task, { id: "ordinary-task", list: "inbox", title: "Ordinary edited", notes: "", done: null });
  assert.deepEqual(result.order, { key: "task:ordinary-task", value: 8 });
  assert.deepEqual(result.sidecars, []);
  assert.deepEqual(result.bindings, [{ listId: "cal-list", collection: "https://dav.example/cal/tasks/" }]);
  await context.close();
  console.log("PASS ordinary unbound tasks write normally with no sidecar and no binding mutation");
}

async function testCrossTab(browser, origin) {
  const context = await browser.newContext();
  const pageA = await setupPage(context, origin);
  const pageB = await setupPage(context, origin);
  const seeded = await pageA.evaluate(async () => {
    const { caldav, openV2, read, seedBinding, txDone, put } = window.__cw;
    const db = await openV2("cross-tab-db");
    window.__db = db;
    await seedBinding(db, "cal-list", "https://dav.example/cal/tasks/");
    const edit = async (previous, patch) => {
      const next = { ...previous, ...patch };
      const tx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
      const done = txDone(tx);
      tx.objectStore("tasks").put(next);
      const sidecar = await caldav.recordCaldavEdit(tx, previous, next);
      await done;
      return { next, sidecar };
    };
    const task = { id: "cross-task", list: "cal-list", title: "Original", notes: "Initial", done: null };
    const created = await edit(null, task);
    const completed = await edit(created.next, { done: "2026-12-24T13:00" });
    const attempt = {
      uid: completed.sidecar.uid, href: completed.sidecar.href,
      fields: { title: "Original", notes: "Initial", start: null, due: null, completion: completed.sidecar.completion },
      baseEtag: "\"etag-cross\"", resultEtag: null,
    };
    const baseFields = { title: "Original", notes: "Initial", start: null, due: null, completion: completed.sidecar.completion };
    const seededSidecar = { ...completed.sidecar, baseETag: "\"etag-cross\"", baseFields, attempt };
    await put(db, "caldavTasks", seededSidecar);
    return { seededSidecar, stored: await read(db, "caldavTasks", "cross-task") };
  });
  await pageB.evaluate(async () => {
    window.__db = await window.__cw.openV2("cross-tab-db");
  });
  const fromA = await pageA.evaluate(async () => {
    const { caldav, read, txDone } = window.__cw;
    const previous = await read(window.__db, "tasks", "cross-task");
    const next = { ...previous, title: "From tab A" };
    const tx = window.__db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
    const done = txDone(tx);
    tx.objectStore("tasks").put(next);
    const sidecar = await caldav.recordCaldavEdit(tx, previous, next);
    await done;
    return { sidecar };
  });
  const fromB = await pageB.evaluate(async () => {
    const { caldav, read, txDone } = window.__cw;
    const previous = await read(window.__db, "tasks", "cross-task");
    const next = { ...previous, notes: "From tab B" };
    const tx = window.__db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
    const done = txDone(tx);
    tx.objectStore("tasks").put(next);
    const sidecar = await caldav.recordCaldavEdit(tx, previous, next);
    await done;
    return { previous, next, sidecar };
  });
  const final = await pageA.evaluate(async () => {
    const { read } = window.__cw;
    const task = await read(window.__db, "tasks", "cross-task");
    const sidecar = await read(window.__db, "caldavTasks", "cross-task");
    window.__db.close();
    return { task, sidecar };
  });
  await pageB.evaluate(() => window.__db.close());

  const expectedRevision = seeded.seededSidecar.revision;
  assert.equal(fromA.sidecar.revision, expectedRevision + 1);
  assert.equal(fromA.sidecar.dirty, true);
  assert.equal(fromB.sidecar.revision, expectedRevision + 2);
  assert.equal(fromB.sidecar.dirty, true);
  assert.equal(fromB.previous.title, "From tab A");
  assert.equal(fromB.previous.notes, "Initial");
  assert.equal(fromB.next.notes, "From tab B");
  assert.deepEqual(final.task, { id: "cross-task", list: "cal-list", title: "From tab A", notes: "From tab B", done: "2026-12-24T13:00" });
  for (const sidecar of [fromA.sidecar, fromB.sidecar, final.sidecar]) {
    assert.deepEqual(sidecar.attempt, seeded.seededSidecar.attempt);
    assert.equal(sidecar.completion, seeded.seededSidecar.completion);
    assert.equal(sidecar.uid, seeded.seededSidecar.uid);
    assert.equal(sidecar.href, seeded.seededSidecar.href);
    assert.deepEqual(sidecar.baseFields, seeded.seededSidecar.baseFields);
    assert.equal(sidecar.baseETag, "\"etag-cross\"");
  }
  await context.close();
  console.log("PASS cross-tab successive transactions preserve newest dirty edits, exact attempt and exact UTC");
}

async function testCanonicalHelpers(browser, origin) {
  const context = await browser.newContext();
  const page = await setupPage(context, origin);
  const result = await page.evaluate(() => {
    const { caldav } = window.__cw;
    const good = {
      noSlash: caldav.canonicalCollectionUrl("https://dav.example/cal/tasks"),
      slash: caldav.canonicalCollectionUrl("https://dav.example/cal/tasks/"),
      upperHost: caldav.canonicalCollectionUrl("https://DAV.Example/cal/tasks"),
      defaultPort: caldav.canonicalCollectionUrl("https://dav.example:443/cal/tasks"),
      root: caldav.canonicalCollectionUrl("https://dav.example"),
      localhost: caldav.canonicalCollectionUrl("http://localhost:8765/cal/tasks"),
      ipv4: caldav.canonicalCollectionUrl("http://127.0.0.1:8765/cal/tasks"),
      ipv6: caldav.canonicalCollectionUrl("http://[::1]:8765/cal/tasks"),
      dotPath: caldav.canonicalCollectionUrl("https://dav.example/cal/./tasks"),
      parentPath: caldav.canonicalCollectionUrl("https://dav.example/cal/old/../tasks/"),
      encodedParent: caldav.canonicalCollectionUrl("https://dav.example/cal/%2e%2e/tasks/"),
    };
    const badCollections = {
      empty: "",
      whitespace: " https://dav.example/cal/tasks/ ",
      nonString: 42,
      relative: "/cal/tasks/",
      remoteHttp: "http://dav.example/cal/tasks/",
      ftp: "ftp://dav.example/cal/tasks/",
      credentials: "https://user:pass@dav.example/cal/tasks/",
      userOnly: "https://user@dav.example/cal/tasks/",
      query: "https://dav.example/cal/tasks/?x=1",
      hash: "https://dav.example/cal/tasks/#x",
      trailingDoubleSlash: "https://dav.example/cal/tasks//",
      innerDoubleSlash: "https://dav.example/cal//tasks/",
      backslash: "https://dav.example/cal\\tasks/",
      control: "https://dav.example/cal/\u0000tasks/",
      malformedPercent: "https://dav.example/cal/%zz/",
      encodedSlash: "https://dav.example/cal%2Ftasks/",
    };
    const collectionRejections = {};
    for (const [name, value] of Object.entries(badCollections)) {
      try {
        caldav.canonicalCollectionUrl(value);
        collectionRejections[name] = "accepted";
      } catch (error) {
        collectionRejections[name] = error instanceof TypeError ? "TypeError" : error.name;
      }
    }
    const resources = {
      canonical: caldav.canonicalResourceHref("https://dav.example/cal/tasks/", "uid-1"),
      noSlash: caldav.canonicalResourceHref("https://dav.example/cal/tasks", "uid-1"),
      otherHost: caldav.canonicalResourceHref("https://other.example/cal/tasks/", "uid-1"),
      encoded: caldav.canonicalResourceHref("https://dav.example/cal/tasks/", "a b?%#"),
    };
    const badUids = {
      empty: "",
      dot: ".",
      dotDot: "..",
      slash: "a/b",
      backslash: "a\\b",
      leadingSpace: " uid",
      trailingSpace: "uid ",
      control: "a\u0000b",
      newline: "a\nb",
      nonString: null,
      loneSurrogate: "\ud800",
    };
    const uidRejections = {};
    for (const [name, uid] of Object.entries(badUids)) {
      try {
        caldav.canonicalResourceHref("https://dav.example/cal/tasks/", uid);
        uidRejections[name] = "accepted";
      } catch (error) {
        uidRejections[name] = error instanceof TypeError ? "TypeError" : error.name;
      }
    }
    let malformedCollectionForResource = null;
    try {
      caldav.canonicalResourceHref("http://dav.example/cal/tasks/", "uid-1");
    } catch (error) {
      malformedCollectionForResource = error instanceof TypeError ? "TypeError" : error.name;
    }
    return { good, collectionRejections, resources, uidRejections, malformedCollectionForResource };
  });
  assert.deepEqual(result.good, {
    noSlash: "https://dav.example/cal/tasks/",
    slash: "https://dav.example/cal/tasks/",
    upperHost: "https://dav.example/cal/tasks/",
    defaultPort: "https://dav.example/cal/tasks/",
    root: "https://dav.example/",
    localhost: "http://localhost:8765/cal/tasks/",
    ipv4: "http://127.0.0.1:8765/cal/tasks/",
    ipv6: "http://[::1]:8765/cal/tasks/",
    dotPath: "https://dav.example/cal/tasks/",
    parentPath: "https://dav.example/cal/tasks/",
    encodedParent: "https://dav.example/tasks/",
  });
  assert.deepEqual(result.collectionRejections,
    Object.fromEntries(Object.keys(result.collectionRejections).map((name) => [name, "TypeError"])));
  assert.equal(result.resources.canonical, "https://dav.example/cal/tasks/uid-1.ics");
  assert.equal(result.resources.noSlash, result.resources.canonical);
  assert.equal(result.resources.otherHost, "https://other.example/cal/tasks/uid-1.ics");
  assert.notEqual(result.resources.otherHost, result.resources.canonical);
  assert.equal(result.resources.encoded, "https://dav.example/cal/tasks/a%20b%3F%25%23.ics");
  assert.deepEqual(result.uidRejections,
    Object.fromEntries(Object.keys(result.uidRejections).map((name) => [name, "TypeError"])));
  assert.equal(result.malformedCollectionForResource, "TypeError");
  await context.close();
  console.log("PASS canonical URL helpers collapse aliases, require trusted origins, and reject unsafe resources");
}

async function testRejectNoncanonicalBindings(browser, origin) {
  const context = await browser.newContext();
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const { caldav, openV2, read, put, txDone } = window.__cw;
    const db = await openV2("binding-reject-db");
    let sequence = 0;
    const attemptEdit = async (collection, { previousBuilder = null, seedSidecarBuilder = null, taskPatch = {} } = {}) => {
      sequence += 1;
      const listId = `list-${sequence}`;
      const taskId = `task-${sequence}`;
      const task = { id: taskId, list: listId, title: "Task", notes: "", done: null };
      await put(db, "caldavBindings", { listId, collection });
      const previous = previousBuilder ? previousBuilder(listId, taskId) : null;
      if (previous) {
        await put(db, "tasks", previous);
        if (seedSidecarBuilder) await put(db, "caldavTasks", seedSidecarBuilder(listId, taskId));
      }
      const next = { ...(previous ?? task), ...taskPatch };
      const tx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
      const done = txDone(tx);
      let error = null;
      let sidecar = null;
      try {
        if (!previous) tx.objectStore("tasks").put(task);
        tx.objectStore("tasks").put(next);
        tx.objectStore("order").put({ key: `task:${taskId}`, value: sequence });
        sidecar = await caldav.recordCaldavEdit(tx, previous, next);
        await done;
      } catch (caught) {
        error = { name: caught?.name, message: caught?.message };
        try { tx.abort(); } catch { /* already settled */ }
        await done.catch(() => {});
      }
      return {
        error,
        sidecar,
        task: await read(db, "tasks", taskId),
        storedSidecar: await read(db, "caldavTasks", taskId),
        binding: await read(db, "caldavBindings", listId),
      };
    };

    const badCollections = {
      empty: "",
      relative: "/cal/tasks/",
      remoteHttp: "http://dav.example/cal/tasks/",
      credentials: "https://user:pass@dav.example/cal/tasks/",
      query: "https://dav.example/cal/tasks/?x=1",
      hash: "https://dav.example/cal/tasks/#x",
      trailingDoubleSlash: "https://dav.example/cal/tasks//",
      whitespace: "https://dav.example/cal/tasks/ ",
      uppercaseHost: "https://DAV.EXAMPLE/cal/tasks/",
      dotPath: "https://dav.example/cal/./tasks/",
      encodedParent: "https://dav.example/cal/%2e%2e/tasks/",
    };
    const rejected = {};
    for (const [name, collection] of Object.entries(badCollections)) {
      rejected[name] = await attemptEdit(collection, { taskPatch: { title: "Rejected edit" } });
    }
    const legacy = await attemptEdit("https://dav.example/cal/tasks", { taskPatch: { title: "Legacy fixture" } });
    const canonical = await attemptEdit("https://dav.example/cal/extra/", { taskPatch: { title: "Canonical" } });

    const seededTask = (listId, taskId) => ({
      id: taskId, list: listId, title: "Original", notes: "", done: null,
    });
    const badHrefs = [
      ["crossHost", "https://other.example/cal/crossHost/uid-1.ics", "uid-1"],
      ["doubleSlash", "https://dav.example/cal/doubleSlash//uid-1.ics", "uid-1"],
      ["otherCollection", "https://dav.example/cal/other-path/uid-1.ics", "uid-1"],
      ["uidMismatch", "https://dav.example/cal/uid-mismatch/uid-2.ics", "uid-1"],
      ["relative", "/cal/relative-path/uid-1.ics", "uid-1"],
    ];
    const badStoredHrefs = {};
    for (const [name, href, uid] of badHrefs) {
      badStoredHrefs[name] = await attemptEdit(`https://dav.example/cal/${name}/`, {
        previousBuilder: seededTask,
        seedSidecarBuilder: (listId, taskId) => ({
          taskId, listId, uid, href, baseETag: null, baseFields: null,
          revision: 1, dirty: false, completion: null, attempt: null, conflict: null,
        }),
        taskPatch: { title: "Should reject stored href" },
      });
    }
    const wireHref = "https://dav.example/cal/imported/server-42%2Eics";
    const imported = await attemptEdit("https://dav.example/cal/imported/", {
      previousBuilder: seededTask,
      seedSidecarBuilder: (listId, taskId) => ({
        taskId, listId, uid: "uid-1", href: wireHref, baseETag: '"remote"', baseFields: {},
        revision: 1, dirty: false, completion: null, attempt: null, conflict: null,
      }),
      taskPatch: { title: "Keep the server filename" },
    });
    db.close();
    return { rejected, legacy, canonical, badStoredHrefs, imported, wireHref };
  });

  for (const [name, outcome] of Object.entries(result.rejected)) {
    assert.ok(outcome.error, `${name}: noncanonical binding was accepted`);
    assert.equal(outcome.error.name, "TypeError", name);
    assert.equal(outcome.error.message,
      name === "empty" ? "CalDAV binding collection is required."
        : "CalDAV binding collection must be a canonical HTTPS or loopback HTTP collection URL.", name);
    assert.equal(outcome.sidecar, null, name);
    assert.equal(outcome.task, undefined, name);
    assert.equal(outcome.storedSidecar, undefined, name);
    assert.ok(outcome.binding, `${name}: seeded binding should still exist`);
  }
  assert.equal(result.legacy.error, null);
  assert.match(result.legacy.sidecar.href,
    /^https:\/\/dav\.example\/cal\/tasks\/[0-9a-f-]+\.ics$/i);
  assert.equal(result.legacy.binding.collection, "https://dav.example/cal/tasks");
  assert.equal(result.legacy.binding.listId, result.legacy.task.list);
  assert.equal(result.legacy.task.title, "Legacy fixture");
  assert.equal(result.legacy.storedSidecar.href, result.legacy.sidecar.href);
  assert.equal(result.canonical.error, null);
  assert.equal(result.canonical.sidecar.href, result.canonical.storedSidecar.href);
  assert.equal(result.imported.error, null);
  assert.equal(result.imported.sidecar.href, result.wireHref);
  assert.equal(result.imported.sidecar.uid, "uid-1");

  for (const [name, outcome] of Object.entries(result.badStoredHrefs)) {
    assert.ok(outcome.error, `${name}: noncanonical stored href was accepted`);
    assert.equal(outcome.error.name, "TypeError", name);
    assert.equal(outcome.error.message,
      "Stored CalDAV resource href is not canonical for its binding collection.", name);
    assert.equal(outcome.sidecar, null, name);
    assert.equal(outcome.storedSidecar.revision, 1, name);
    assert.equal(outcome.task.title, "Original", name);
  }
  await context.close();
  console.log("PASS edit boundary rejects noncanonical bindings/stored hrefs, accepts legacy fixture with canonical resource URL");
}

async function testCompletionValidation(browser, origin) {
  const context = await browser.newContext();
  const page = await setupPage(context, origin);
  const result = await page.evaluate(async () => {
    const { caldav, openV2, read, seedBinding, txDone, put } = window.__cw;
    const db = await openV2("completion-validation-db");
    await seedBinding(db, "cal-list", "https://dav.example/cal/tasks/");
    const localUtc = (done) => {
      const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(done);
      const date = new Date(0);
      date.setFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
      date.setHours(Number(match[4] ?? 0), Number(match[5] ?? 0), Number(match[6] ?? 0), 0);
      return `${date.toISOString().slice(0, 19)}Z`;
    };
    const edit = async (previous, next) => {
      const tx = db.transaction(["tasks", "order", "caldavBindings", "caldavTasks"], "readwrite");
      const done = txDone(tx);
      let error = null;
      let sidecar = null;
      try {
        tx.objectStore("tasks").put(next);
        sidecar = await caldav.recordCaldavEdit(tx, previous, next);
        await done;
      } catch (caught) {
        error = { name: caught?.name, message: caught?.message };
        try { tx.abort(); } catch { /* already settled */ }
        await done.catch(() => {});
      }
      return { error, sidecar };
    };
    const baseTask = { id: "done-task", list: "cal-list", title: "Task", notes: "", done: null };
    const open = await edit(null, baseTask);
    const beforeInvalid = await read(db, "tasks", "done-task");
    const invalid = await edit(open.sidecar ? baseTask : null, {
      ...baseTask, done: "2026-02-30T12:00",
    });
    const afterInvalid = await read(db, "tasks", "done-task");
    const invalidDateOnly = await edit(baseTask, { ...baseTask, done: "2026-12-24" });
    const invalidSeconds = await edit(baseTask, { ...baseTask, done: "2026-12-24T15:30:45" });
    db.close();
    return {
      open, beforeInvalid, invalid, afterInvalid, invalidDateOnly, invalidSeconds,
      expectedDateOnly: localUtc("2026-12-24"),
      expectedSeconds: localUtc("2026-12-24T15:30:45"),
    };
  });
  assert.equal(result.open.error, null);
  assert.equal(result.invalid.error?.name, "TypeError");
  assert.equal(result.invalid.error?.message, "CalDAV local completion must be a real local date and time.");
  assert.equal(result.invalid.sidecar, null);
  assert.deepEqual(result.afterInvalid, result.beforeInvalid);
  assert.equal(result.invalidDateOnly.error, null);
  assert.equal(result.invalidDateOnly.sidecar.completion, result.expectedDateOnly);
  assert.match(result.invalidDateOnly.sidecar.completion, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  assert.equal(result.invalidSeconds.error, null);
  assert.equal(result.invalidSeconds.sidecar.completion, result.expectedSeconds);
  assert.match(result.invalidSeconds.sidecar.completion, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  await context.close();
  console.log("PASS local completion validates real local dates, accepts date/minute/seconds, rejects impossible date atomically");
}

async function main() {
  const started = await startServer();
  const origin = `http://localhost:${started.port}`;
  const browser = await chromium.launch({
    executablePath: chromiumPath, headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--host-resolver-rules=MAP localhost 127.0.0.1"],
  });
  try {
    await testMigration(browser, origin);
    await testNewBoundTask(browser, origin);
    await testCompletionAndPendingState(browser, origin);
    await testAbortAtomicity(browser, origin);
    await testOrdinaryTasks(browser, origin);
    await testCrossTab(browser, origin);
    await testCanonicalHelpers(browser, origin);
    await testRejectNoncanonicalBindings(browser, origin);
    await testCompletionValidation(browser, origin);
    assert.deepEqual(pageErrors, []);
    const unexpected = started.requests.filter((pathname) =>
      pathname !== "/blank" && pathname !== "/caldav-store.mjs" && pathname !== "/favicon.ico");
    assert.deepEqual(unexpected, []);
    console.log(`ALL CHECKS PASSED (static requests=${started.requests.length})`);
  } finally {
    await browser.close();
    await new Promise((resolve) => started.server.close(resolve));
  }
}
main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
