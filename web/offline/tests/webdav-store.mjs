// Real Chromium checks for transactional IndexedDB WebDAV binding/outbox/HLC.
// No network requests except the local static test server; no credentials stored.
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

const HOME = "01a2a4ce-fe89-7480-b50d-ce2b59ab569a";
const TARGET = "01a2a4ce-fe9d-75ab-998b-984baf5a2764";
const FIXED_NOW = 0x01b000000000;

async function startServer() {
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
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
      const type = target.endsWith(".html") ? "text/html; charset=utf-8"
        : target.endsWith(".json") ? "application/json; charset=utf-8"
          : target.endsWith(".mjs") || target.endsWith(".js") ? "text/javascript; charset=utf-8"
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
  return { server, port: server.address().port };
}

async function attachHelpers(page) {
  await page.evaluate(async ({ HOME_ID, TARGET_ID }) => {
    const store = await import("/webdav-store.mjs");
    const map = await import("/webdav-map.mjs");
    const caldav = await import("/caldav-store.mjs");
    const rows = await fetch("/tests/fixtures/webdav/oracle-fields.json").then((response) => response.json());
    const vaultText = await fetch("/tests/fixtures/webdav/vault/lists/vault.json").then((response) => response.text());

    const request = (req) => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("request failed"));
    });
    const txDone = (tx) => new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("tx failed"));
      tx.onabort = () => reject(tx.error || new Error("tx aborted"));
    });
    const openRaw = (name, version, upgrade) => new Promise((resolve, reject) => {
      const req = indexedDB.open(name, version);
      if (upgrade) req.onupgradeneeded = () => upgrade(req.result, req.transaction);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("open failed"));
      req.onblocked = () => reject(new Error("open blocked"));
    });
    const openV3 = (name) => openRaw(name, 3, (db) => {
      const base = { lists: "id", tasks: "id", filters: "id", settings: "key", imports: "id", order: "key" };
      for (const [storeName, keyPath] of Object.entries(base)) {
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName, { keyPath });
      }
      caldav.createCaldavStores(db);
      store.createWebdavStores(db);
      store.createWebdavStores(db);
    });
    const read = async (db, storeName, key) => {
      const tx = db.transaction(storeName, "readonly");
      const done = txDone(tx);
      const value = await request(tx.objectStore(storeName).get(key));
      await done;
      return value;
    };
    const all = async (db, storeName) => {
      const tx = db.transaction(storeName, "readonly");
      const done = txDone(tx);
      const value = await request(tx.objectStore(storeName).getAll());
      await done;
      return value;
    };
    const put = async (db, storeName, value) => {
      const tx = db.transaction(storeName, "readwrite");
      const done = txDone(tx);
      tx.objectStore(storeName).put(value);
      await done;
    };
    const projectionFor = (listId) => {
      const registers = new Map(rows.map(([kind, id, field, value, stamp]) => [
        `${kind}\u0000${id}\u0000${field}`,
        { kind, id, field, value, stamp },
      ]));
      return map.projectWebdavList(registers, { listId });
    };
    const bindingView = (binding) => binding === null ? null : {
      ...binding,
      vaultHeader: Array.from(binding.vaultHeader),
    };
    const recordView = (record) => record === null ? null : {
      ...record,
      bytes: Array.from(record.bytes),
    };
    const STORES = ["tasks", "order", ...store.WEBDAV_STORES];
    async function editTask(db, taskId, patch, options) {
      const tx = db.transaction(STORES, "readwrite");
      const done = txDone(tx);
      try {
        const previous = await request(tx.objectStore("tasks").get(taskId));
        const next = { ...previous, ...patch };
        tx.objectStore("tasks").put(next);
        const record = await store.recordWebdavEdit(tx, previous, next, options);
        await done;
        return { record: recordView(record), previous, next };
      } catch (error) {
        try { tx.abort(); } catch { /* settled */ }
        await done.catch(() => {});
        throw error;
      }
    }
    window.__ws = {
      store, map, caldav, rows, vaultText, request, txDone, openRaw, openV3,
      read, all, put, projectionFor, bindingView, recordView, editTask,
      HOME: HOME_ID, TARGET: TARGET_ID, STORES,
    };
  }, { HOME_ID: HOME, TARGET_ID: TARGET });
}

async function setupPage(page, origin) {
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/blank`, { waitUntil: "load" });
  await attachHelpers(page);
}

function expectedBatch(device, seq, changes) {
  const lines = [JSON.stringify({ v: 2, device, seq, count: changes.length })];
  for (const change of changes) {
    lines.push(JSON.stringify({
      k: "task", i: change.id, f: change.field, v: change.value, t: change.stamp,
    }));
  }
  return `${lines.join("\n")}\n`;
}

async function testMigrationV2(browser, origin) {
  console.log("== migration from populated version 2 to version 3");
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, origin);
  const result = await page.evaluate(async () => {
    const { caldav, store } = window.__ws;
    const v2Stores = {
      lists: "id", tasks: "id", filters: "id", settings: "key", imports: "id", order: "key",
    };
    const seeded = {
      lists: [
        { id: "inbox", name: "", color: "", icon: "", archived: false, sort: "due", showDone: false, defaultPriority: "none", defaultDueToday: false },
        { id: "home", name: "Local Home", color: "#112233", archived: false },
      ],
      tasks: [
        { id: "v2-task", list: "home", parent: null, title: "V2 task", notes: "line1\r\nline2", done: null },
      ],
      filters: [{ id: "f1", name: "Today", spec: { due: { kind: "today" } } }],
      settings: [
        { key: "appearance", value: "dark" },
        { key: "davCredentials", value: { username: "u", password: "v2-secret" } },
      ],
      imports: [{ id: "latest", sourceName: "old.json", importedAt: "2026-10-01T10:00:00.000Z" }],
      order: [{ key: "list:home", value: 3 }, { key: "task:v2-task", value: 9 }],
    };
    const caldavBinding = { listId: "cal-list", collection: "https://dav.example/cal/" };
    const caldavTask = {
      taskId: "cal-task", listId: "cal-list", uid: "uid-1", href: "https://dav.example/cal/uid-1.ics",
      baseETag: "\"e1\"", baseFields: null, revision: 2, dirty: true,
      completion: null, attempt: null, conflict: null,
    };
    await new Promise((resolve, reject) => {
      const req = indexedDB.open("webdav-migration", 2);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const [name, keyPath] of Object.entries(v2Stores)) {
          if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath });
        }
        caldav.createCaldavStores(db);
        const tx = req.transaction;
        for (const [name, rows] of Object.entries(seeded)) {
          for (const row of rows) tx.objectStore(name).put(row);
        }
        tx.objectStore("caldavBindings").put(caldavBinding);
        tx.objectStore("caldavTasks").put(caldavTask);
      };
      req.onsuccess = () => { req.result.close(); resolve(); };
      req.onerror = () => reject(req.error);
    });
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("webdav-migration", 3);
      req.onupgradeneeded = () => {
        store.createWebdavStores(req.result);
        store.createWebdavStores(req.result);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("blocked"));
    });
    const names = Array.from(db.objectStoreNames).sort();
    const preserved = {};
    for (const name of Object.keys(seeded)) {
      preserved[name] = await window.__ws.all(db, name);
    }
    preserved.caldavBindings = await window.__ws.all(db, "caldavBindings");
    preserved.caldavTasks = await window.__ws.all(db, "caldavTasks");
    const empty = {};
    for (const name of store.WEBDAV_STORES) empty[name] = await window.__ws.all(db, name);
    const meta = {};
    for (const name of store.WEBDAV_STORES) {
      const tx = db.transaction(name, "readonly");
      const objectStore = tx.objectStore(name);
      meta[name] = {
        keyPath: objectStore.keyPath,
        indexes: Object.fromEntries(Array.from(objectStore.indexNames).map((index) => [index, objectStore.index(index).unique])),
      };
    }
    let idempotent = true;
    try { store.createWebdavStores(db); } catch (error) { idempotent = `${error.name}:${error.message}`; }
    db.close();
    return { names, preserved, empty, meta, idempotent, seeded, caldavBinding, caldavTask };
  });
  assert.deepEqual(result.names, [
    "caldavBindings", "caldavTasks", "filters", "imports", "lists", "order", "settings", "tasks",
    "webdavAcks", "webdavBindings", "webdavOutbox", "webdavTasks",
  ]);
  const byKey = (rows) => rows.slice().sort((a, b) =>
    String(a.id ?? a.key).localeCompare(String(b.id ?? b.key)));
  for (const name of ["lists", "tasks", "filters", "settings", "imports", "order"]) {
    assert.deepEqual(byKey(result.preserved[name]), byKey(result.seeded[name]), name);
  }
  assert.deepEqual(result.preserved.caldavBindings, [result.caldavBinding]);
  assert.deepEqual(result.preserved.caldavTasks, [result.caldavTask]);
  for (const name of ["webdavAcks", "webdavBindings", "webdavOutbox", "webdavTasks"]) {
    assert.deepEqual(result.empty[name], [], name);
  }
  assert.deepEqual(result.meta, {
    webdavBindings: { keyPath: "listId", indexes: { vaultList: true } },
    webdavTasks: { keyPath: "taskId", indexes: { listId: false, listRemote: true } },
    webdavOutbox: { keyPath: "path", indexes: { listId: false } },
    webdavAcks: { keyPath: "path", indexes: { listId: false } },
  });
  assert.equal(result.idempotent, true);
  await context.close();
  console.log("PASS v2 rows and CalDAV stores preserved; idempotent v3 stores/indexes created");
}

async function testBindingEditReloadAck(browser, origin) {
  console.log("== explicit binding, exact JSONL append, reload, exact acknowledgement");
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, origin);
  const created = await page.evaluate(async () => {
    const { store, txDone, openV3, put, projectionFor, bindingView, read, all, HOME, TARGET, vaultText } = window.__ws;
    const db = await openV3("webdav-main");
    const unrelated = { id: "local-task", list: "inbox", title: "Unrelated local task", notes: "keep" };
    await put(db, "lists", { id: "inbox", name: "", archived: false });
    await put(db, "tasks", unrelated);
    await put(db, "order", { key: "task:local-task", value: 1 });
    const home = projectionFor(HOME);
    const vaultBytes = Array.from(new TextEncoder().encode(vaultText));
    const result = await store.createWebdavBinding(db, {
      projection: home,
      endpoint: "https://dav.example/dav",
      vaultHeader: vaultText,
    });
    const binding = await read(db, "webdavBindings", result.list.id);
    const snapshot = await store.loadWebdavSnapshot(db, result.list.id);
    const errors = {};
    const capture = async (name, options) => {
      try { await store.createWebdavBinding(db, options); errors[name] = null; }
      catch (error) { errors[name] = error.code || error.name; }
    };
    await capture("duplicate", { projection: home, endpoint: "https://dav.example/dav/", vaultHeader: vaultText });
    await capture("credentialsOption", {
      projection: home, endpoint: "https://dav.example/other/", vaultHeader: vaultText,
      username: "u", password: "p",
    });
    await capture("encrypted", {
      projection: projectionFor("01a2a4ce-fe8a-74da-be1f-7e4503d6f7d1"),
      endpoint: "https://dav.example/other/",
      vaultHeader: JSON.stringify({ format: 4, vault: JSON.parse(vaultText).vault }),
    });
    await capture("endpointCreds", {
      projection: home, endpoint: "https://u:p@dav.example/dav/", vaultHeader: vaultText,
    });
    const targetSidecar = result.sidecars.find((item) => item.remoteId === TARGET);
    const targetTask = result.tasks.find((item) => item.id === targetSidecar.taskId);
    const bindingOut = bindingView(binding);
    db.close();
    return {
      list: result.list,
      binding: bindingOut,
      vaultBytes,
      sidecars: snapshot.sidecars,
      tasks: snapshot.tasks,
      targetTask,
      targetSidecar,
      unrelatedBefore: unrelated,
      unrelatedAfter: await Promise.resolve(unrelated),
      errors,
      projectionTaskIds: home.tasks.map((task) => task.remoteId).sort(),
      projectionMaxStamp: home.maxStamp,
      vaultId: JSON.parse(vaultText).vault,
    };
  });
  assert.match(created.binding.device, /^[0-9a-f]{12}$/);
  assert.notEqual(created.binding.device, "1472e9d06223");
  assert.equal(created.binding.seq, 0);
  assert.equal(created.binding.endpoint, "https://dav.example/dav/");
  assert.equal(created.binding.vaultId, created.vaultId);
  assert.equal(created.binding.remoteListId, HOME);
  assert.equal(created.binding.maxStamp, created.projectionMaxStamp);
  assert.deepEqual(created.binding.vaultHeader, created.vaultBytes);
  assert.equal(created.binding.hlc.ms, Number.parseInt(created.projectionMaxStamp.slice(0, 12), 16));
  assert.equal(created.binding.hlc.counter, Number.parseInt(created.projectionMaxStamp.slice(13, 17), 16));
  assert.equal(created.list.id, created.binding.listId);
  assert.notEqual(created.list.id, "inbox");
  assert.equal(created.sidecars.length, 5);
  assert.deepEqual(created.sidecars.map((item) => item.remoteId).sort(), created.projectionTaskIds);
  assert.equal(created.tasks.length, 5);
  assert.equal(created.targetTask.list, created.list.id);
  assert.equal(created.targetTask.title, "Call electrician about outlets");
  assert.equal(created.targetTask.notes, "Ask about the kitchen outlets and the new circuit.");
  assert.equal(created.targetTask.done, null);
  assert.equal(created.targetSidecar.remoteTask.eligible, true);
  assert.deepEqual(created.targetSidecar.remoteTask.reasons, []);
  assert.ok(!/password|authorization|credential|secret/i.test(JSON.stringify(created.binding)));
  assert.ok(!/password|authorization|credential|secret/i.test(JSON.stringify(created.sidecars)));
  assert.deepEqual(created.errors, {
    duplicate: "duplicate-binding",
    credentialsOption: "unsupported-option",
    encrypted: "encrypted-vault",
    endpointCreds: "invalid-endpoint",
  });

  const edited = await page.evaluate(async ({ listId, targetTaskId, now }) => {
    const { store, openV3, bindingView, recordView, editTask, HOME } = window.__ws;
    const db = await openV3("webdav-main");
    const result = await editTask(db, targetTaskId, {
      title: "Browser «521» — Ω",
      notes: "line1\r\nline2",
    }, { now });
    const binding = bindingView(await window.__ws.read(db, "webdavBindings", listId));
    const pending = (await store.listPendingWebdavBatches(db, listId)).map(recordView);
    const outbox = (await window.__ws.all(db, "webdavOutbox")).map(recordView);
    const tasks = await window.__ws.all(db, "tasks");
    const list = await window.__ws.read(db, "lists", listId);
    db.close();
    return { result, binding, pending, outbox, tasks, list, HOME };
  }, { listId: created.binding.listId, targetTaskId: created.targetTask.id, now: FIXED_NOW });
  const device = created.binding.device;
  const stamp1 = `${FIXED_NOW.toString(16).padStart(12, "0")}-0000-${device}`;
  const stamp2 = `${FIXED_NOW.toString(16).padStart(12, "0")}-0001-${device}`;
  const firstText = Buffer.from(edited.result.record.bytes).toString("utf8");
  assert.equal(firstText, expectedBatch(device, 1, [
    { id: TARGET, field: "title", value: "Browser «521» — Ω", stamp: stamp1 },
    { id: TARGET, field: "notes", value: "line1\nline2", stamp: stamp2 },
  ]));
  assert.equal(firstText.endsWith("\n"), true);
  assert.equal(edited.result.record.path, `lists/log/${device}-0000000001.jsonl`);
  assert.equal(edited.result.record.seq, 1);
  assert.equal(edited.result.record.count, 2);
  assert.equal(edited.binding.seq, 1);
  assert.deepEqual(edited.binding.hlc, { ms: FIXED_NOW, counter: 1 });
  assert.equal(edited.pending.length, 1);
  assert.equal(edited.pending[0].path, edited.result.record.path);
  assert.deepEqual(edited.pending[0].bytes, edited.result.record.bytes);
  assert.deepEqual(edited.outbox, edited.pending);
  assert.equal(edited.tasks.find((task) => task.id === "local-task").title, "Unrelated local task");
  assert.equal(edited.tasks.some((task) => task.list === edited.HOME), false);
  assert.equal(edited.list.id, created.binding.listId);

  // Reload the page: path and immutable UTF-8 bytes must remain identical.
  await page.reload({ waitUntil: "load" });
  await attachHelpers(page);
  const reloaded = await page.evaluate(async ({ listId, targetTaskId, now, path, bytes }) => {
    const { store, openV3, bindingView, recordView, editTask, read, all, TARGET } = window.__ws;
    const db = await openV3("webdav-main");
    const binding = bindingView(await read(db, "webdavBindings", listId));
    const pendingBefore = (await store.listPendingWebdavBatches(db, listId)).map(recordView);
    const oldest = recordView(await store.getOldestPendingWebdavBatch(db, listId));
    const wrongBytes = newest => {
      const copy = new Uint8Array(newest);
      copy[copy.length - 1] ^= 0x01;
      return copy;
    };
    const wrong = await store.acknowledgeWebdavBatch(db, {
      listId, path, device: oldest.device, seq: oldest.seq, bytes: wrongBytes(oldest.bytes),
    });
    const wrongPath = await store.acknowledgeWebdavBatch(db, {
      listId, path: path.replace("0000000001", "0000000002"),
      device: oldest.device, seq: oldest.seq, bytes: new Uint8Array(oldest.bytes),
    });
    const acksAfterWrong = await all(db, "webdavAcks");
    const ack = await store.acknowledgeWebdavBatch(db, {
      listId, path, device: oldest.device, seq: oldest.seq, bytes: new Uint8Array(oldest.bytes),
    });
    const pendingAfterAck = await store.listPendingWebdavBatches(db, listId);
    const outboxStill = await all(db, "webdavOutbox");
    const acks = await all(db, "webdavAcks");
    const repeatAck = await store.acknowledgeWebdavBatch(db, {
      listId, path, device: oldest.device, seq: oldest.seq, bytes: new Uint8Array(oldest.bytes),
    });
    const second = await editTask(db, targetTaskId, { notes: "second note" }, { now });
    const pendingAfterSecond = (await store.listPendingWebdavBatches(db, listId)).map(recordView);
    const bindingAfterSecond = bindingView(await read(db, "webdavBindings", listId));
    db.close();
    return {
      binding, pendingBefore, oldest, wrong, wrongPath, acksAfterWrong, ack,
      pendingAfterAck, outboxCount: outboxStill.length, acks, repeatAck, second,
      pendingAfterSecond, bindingAfterSecond, target: TARGET,
    };
  }, {
    listId: created.binding.listId,
    targetTaskId: created.targetTask.id,
    now: FIXED_NOW + 1,
    path: edited.result.record.path,
    bytes: edited.result.record.bytes,
  });
  assert.equal(reloaded.binding.seq, 1);
  assert.deepEqual(reloaded.binding.hlc, { ms: FIXED_NOW, counter: 1 });
  assert.equal(reloaded.pendingBefore.length, 1);
  assert.equal(reloaded.oldest.path, edited.result.record.path);
  assert.deepEqual(reloaded.oldest.bytes, edited.result.record.bytes);
  assert.equal(Buffer.from(reloaded.oldest.bytes).toString("utf8"), firstText);
  assert.deepEqual(reloaded.wrong, { acknowledged: false, reason: "identity-mismatch", path: edited.result.record.path });
  assert.deepEqual(reloaded.wrongPath, {
    acknowledged: false, reason: "identity-mismatch",
    path: edited.result.record.path.replace("0000000001", "0000000002"),
  });
  assert.deepEqual(reloaded.acksAfterWrong, []);
  assert.deepEqual(reloaded.ack, { acknowledged: true, newlyAcked: true, path: edited.result.record.path });
  assert.deepEqual(reloaded.pendingAfterAck, []);
  assert.equal(reloaded.outboxCount, 1, "ack keeps immutable outbox record");
  assert.equal(reloaded.acks.length, 1);
  assert.deepEqual(reloaded.acks[0], {
    path: edited.result.record.path, listId: created.binding.listId,
    device, seq: 1, byteLength: edited.result.record.bytes.length,
  });
  assert.deepEqual(reloaded.repeatAck, { acknowledged: true, newlyAcked: false, path: edited.result.record.path });
  assert.equal(reloaded.second.record.seq, 2);
  assert.equal(reloaded.second.record.path, `lists/log/${device}-0000000002.jsonl`);
  assert.equal(reloaded.second.record.count, 1, "only changed notes field appended");
  const secondText = Buffer.from(reloaded.second.record.bytes).toString("utf8");
  const secondStamp = `${(FIXED_NOW + 1).toString(16).padStart(12, "0")}-0000-${device}`;
  assert.equal(secondText, expectedBatch(device, 2, [
    { id: TARGET, field: "notes", value: "second note", stamp: secondStamp },
  ]));
  assert.equal(reloaded.pendingAfterSecond.length, 1, "acknowledging seq 1 never clears newer seq 2");
  assert.equal(reloaded.pendingAfterSecond[0].seq, 2);
  assert.equal(reloaded.bindingAfterSecond.seq, 2);
  await context.close();
  console.log("PASS bind creates dedicated list/sidecars; exact JSONL bytes/path survive reload; ack identity-only and newer pending preserved");
}

async function testAtomicAbort(browser, origin) {
  console.log("== atomic abort rolls back task, clock, seq and outbox without gaps");
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, origin);
  const result = await page.evaluate(async () => {
    const { store, openV3, read, all, txDone, request, projectionFor: project,
      bindingView, recordView, HOME, TARGET, STORES } = window.__ws;
    const db = await openV3("webdav-abort");
    const created = await store.createWebdavBinding(db, {
      projection: project(HOME),
      endpoint: "https://dav.example/dav/",
      vaultHeader: window.__ws.vaultText,
    });
    const snapshot = await store.loadWebdavSnapshot(db, created.list.id);
    const sidecar = snapshot.sidecars.find((item) => item.remoteId === TARGET);
    const before = {
      binding: bindingView(snapshot.binding),
      tasks: await all(db, "tasks"),
      sidecars: await all(db, "webdavTasks"),
      outbox: await all(db, "webdavOutbox"),
      acks: await all(db, "webdavAcks"),
      order: await all(db, "order"),
    };
    const now = 0x01b000000200;
    let abortedRecord;
    let abortError;
    {
      const tx = db.transaction(STORES, "readwrite");
      const done = txDone(tx);
      const previous = await request(tx.objectStore("tasks").get(sidecar.taskId));
      const next = { ...previous, title: "Aborted title", notes: "Aborted note" };
      tx.objectStore("tasks").put(next);
      try {
        abortedRecord = recordView(await store.recordWebdavEdit(tx, previous, next, { now }));
        throw new Error("forced-abort");
      } catch (error) {
        if (error.message !== "forced-abort") throw error;
        tx.abort();
        try { await done; } catch (abort) { abortError = abort?.name || "aborted"; }
      }
    }
    const afterAbort = {
      binding: bindingView(await read(db, "webdavBindings", created.list.id)),
      tasks: await all(db, "tasks"),
      sidecars: await all(db, "webdavTasks"),
      outbox: await all(db, "webdavOutbox"),
      acks: await all(db, "webdavAcks"),
      order: await all(db, "order"),
    };
    const success = await window.__ws.editTask(db, sidecar.taskId, {
      title: "Aborted title", notes: "Aborted note",
    }, { now });
    const afterSuccessBinding = bindingView(await read(db, "webdavBindings", created.list.id));
    const afterSuccessOutbox = (await all(db, "webdavOutbox")).map(recordView);
    let invalidCode = null;
    try {
      await window.__ws.editTask(db, sidecar.taskId, { title: "   " }, { now: now + 1 });
    } catch (error) {
      invalidCode = error.code || error.name;
    }
    const afterInvalid = {
      binding: bindingView(await read(db, "webdavBindings", created.list.id)),
      tasks: await all(db, "tasks"),
      outbox: (await all(db, "webdavOutbox")).map(recordView),
    };
    db.close();
    return {
      listId: created.list.id, device: created.binding.device, sidecar,
      before, afterAbort, abortedRecord, abortError, success, afterSuccessBinding,
      afterSuccessOutbox, invalidCode, afterInvalid,
    };
  });
  assert.ok(result.abortError, "the forced transaction abort was observed");
  assert.deepEqual(result.afterAbort, result.before, "abort leaves binding clock/seq, task, sidecars, order and outbox untouched");
  assert.equal(result.before.binding.seq, 0);
  assert.equal(result.before.outbox.length, 0);
  assert.equal(result.afterAbort.binding.seq, 0);
  assert.equal(result.success.record.seq, 1);
  assert.equal(result.success.record.path, result.abortedRecord.path, "abort does not consume sequence 1");
  assert.deepEqual(result.success.record.bytes, result.abortedRecord.bytes, "abort does not consume HLC stamps");
  assert.equal(result.afterSuccessBinding.seq, 1);
  assert.equal(result.afterSuccessOutbox.length, 1);
  assert.equal(result.afterInvalid.binding.seq, 1, "failed edit does not consume next sequence");
  assert.equal(result.afterInvalid.outbox.length, 1);
  assert.equal(result.afterInvalid.tasks.find((task) => task.id === result.sidecar.taskId).title, "Aborted title");
  assert.equal(result.invalidCode, "invalid-title");
  await context.close();
  console.log("PASS aborted transaction rolls back task/clock/seq/outbox; retry reuses seq 1 and same stamps; invalid edit leaves no gap");
}

async function testHlcObserveAndRollover(browser, origin) {
  console.log("== native HLC observed future and 0xffff counter rollover");
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, origin);
  const result = await page.evaluate(async () => {
    const { store, openV3, put, read, projectionFor, bindingView, recordView, editTask, TARGET } = window.__ws;
    const db = await openV3("webdav-clock");
    const created = await store.createWebdavBinding(db, {
      projection: projectionFor(window.__ws.HOME),
      endpoint: "https://dav.example/dav/",
      vaultHeader: window.__ws.vaultText,
    });
    const snapshot = await store.loadWebdavSnapshot(db, created.list.id);
    const sidecar = snapshot.sidecars.find((item) => item.remoteId === TARGET);
    const observedMs = Number.parseInt(snapshot.binding.maxStamp.slice(0, 12), 16);
    const observedCounter = Number.parseInt(snapshot.binding.maxStamp.slice(13, 17), 16);
    // Put the stored local clock at the observed max with a saturated counter.
    await put(db, "webdavBindings", {
      ...snapshot.binding,
      hlc: { ms: observedMs, counter: 0xffff },
    });
    const rollover = await editTask(db, sidecar.taskId, { title: "Rollover" }, { now: 1000 });
    const afterRollover = bindingView(await read(db, "webdavBindings", created.list.id));
    const futureObserved = "200000000000-0000-bbbbbbbbbbbb";
    const future = await editTask(db, sidecar.taskId, { notes: "After future" }, {
      now: 1000, observedStamp: futureObserved,
    });
    const afterFuture = bindingView(await read(db, "webdavBindings", created.list.id));
    db.close();
    return {
      device: created.binding.device, observedMs, observedCounter,
      rollover: recordView(rollover.record), afterRollover,
      future: recordView(future.record), afterFuture, futureObserved, TARGET,
    };
  });
  const rolloverStamp = `${(result.observedMs + 1).toString(16).padStart(12, "0")}-0000-${result.device}`;
  assert.equal(result.observedCounter, 5);
  assert.equal(result.rollover.seq, 1);
  assert.equal(Buffer.from(result.rollover.bytes).toString("utf8"), expectedBatch(result.device, 1, [
    { id: TARGET, field: "title", value: "Rollover", stamp: rolloverStamp },
  ]));
  assert.deepEqual(result.afterRollover.hlc, { ms: result.observedMs + 1, counter: 0 });
  assert.ok(rolloverStamp > `01a2a4cefee8-0005-1472e9d06223`);
  const futureStamp = `200000000000-0001-${result.device}`;
  assert.equal(result.future.seq, 2);
  assert.equal(Buffer.from(result.future.bytes).toString("utf8"), expectedBatch(result.device, 2, [
    { id: TARGET, field: "notes", value: "After future", stamp: futureStamp },
  ]));
  assert.deepEqual(result.afterFuture.hlc, { ms: 0x200000000000, counter: 1 });
  assert.ok(futureStamp > result.futureObserved);
  assert.match(rolloverStamp, /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  await context.close();
  console.log("PASS observed maximum raises HLC and 0xffff counter rolls into next millisecond");
}

async function testTwoTabs(browser, origin) {
  console.log("== two tabs serialize sequence allocation and HLC batches");
  const context = await browser.newContext();
  const pageA = await context.newPage();
  const pageB = await context.newPage();
  await setupPage(pageA, origin);
  await setupPage(pageB, origin);
  const created = await pageA.evaluate(async () => {
    const { store, openV3, projectionFor, HOME, TARGET } = window.__ws;
    const db = await openV3("webdav-tabs");
    const result = await store.createWebdavBinding(db, {
      projection: projectionFor(HOME),
      endpoint: "https://dav.example/dav/",
      vaultHeader: window.__ws.vaultText,
    });
    const snapshot = await store.loadWebdavSnapshot(db, result.list.id);
    const sidecar = snapshot.sidecars.find((item) => item.remoteId === TARGET);
    db.close();
    return { listId: result.list.id, taskId: sidecar.taskId, device: result.binding.device };
  });
  const now = 0x01b000000300;
  const runEdit = (page, title) => page.evaluate(async ({ listId, taskId, title, now }) => {
    const { store, openV3, editTask, read, all, bindingView, recordView, TARGET } = window.__ws;
    const db = await openV3("webdav-tabs");
    const edit = await editTask(db, taskId, { title }, { now });
    const binding = bindingView(await read(db, "webdavBindings", listId));
    const pending = (await store.listPendingWebdavBatches(db, listId)).map(recordView);
    const outbox = (await all(db, "webdavOutbox")).map(recordView);
    const tasks = await all(db, "tasks");
    db.close();
    return { record: edit.record, binding, pending, outbox, tasks, TARGET };
  }, { listId: created.listId, taskId: created.taskId, title, now });
  const [a, b] = await Promise.all([
    runEdit(pageA, "Title from tab A"),
    runEdit(pageB, "Title from tab B"),
  ]);
  assert.equal(a.binding.seq, 2);
  assert.equal(b.binding.seq, 2);
  assert.deepEqual(a.binding.hlc, { ms: now, counter: 1 });
  assert.deepEqual(b.binding.hlc, { ms: now, counter: 1 });
  const records = await pageA.evaluate(async (listId) => {
    const { store, openV3, recordView, all } = window.__ws;
    const db = await openV3("webdav-tabs");
    const pending = (await store.listPendingWebdavBatches(db, listId)).map(recordView);
    const outbox = (await all(db, "webdavOutbox")).map(recordView);
    const binding = await store.loadWebdavBinding(db, listId);
    db.close();
    return { pending, outbox, binding };
  }, created.listId);
  assert.equal(records.outbox.length, 2);
  assert.deepEqual(records.outbox.map((record) => record.seq).sort(), [1, 2]);
  assert.equal(records.pending.length, 2);
  assert.deepEqual(records.pending.map((record) => record.seq), [1, 2]);
  assert.equal(records.pending[0].path, `lists/log/${created.device}-0000000001.jsonl`);
  assert.equal(records.pending[1].path, `lists/log/${created.device}-0000000002.jsonl`);
  assert.equal(records.binding.seq, 2);
  assert.deepEqual(records.binding.hlc, { ms: now, counter: 1 });
  const decoded = records.pending.map((record) => Buffer.from(record.bytes).toString("utf8"));
  const titles = new Set();
  for (let index = 0; index < decoded.length; index += 1) {
    const lines = decoded[index].trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(Object.keys(lines[0]), ["v", "device", "seq", "count"]);
    assert.equal(lines[0].v, 2);
    assert.equal(lines[0].device, created.device);
    assert.equal(lines[0].seq, index + 1);
    assert.equal(lines[0].count, 1);
    assert.deepEqual(Object.keys(lines[1]), ["k", "i", "f", "v", "t"]);
    assert.equal(lines[1].k, "task");
    assert.equal(lines[1].i, TARGET);
    assert.equal(lines[1].f, "title");
    assert.equal(lines[1].t, `${now.toString(16).padStart(12, "0")}-000${index}-${created.device}`);
    titles.add(lines[1].v);
  }
  assert.deepEqual([...titles].sort(), ["Title from tab A", "Title from tab B"]);
  const finalTitles = [a, b].map((result) => result.tasks.find((task) => task.id === created.taskId).title);
  assert.ok(finalTitles.every((title) => ["Title from tab A", "Title from tab B"].includes(title)));
  await context.close();
  console.log("PASS concurrent tabs serialize seq 1/2 and HLC counters with distinct immutable paths");
}

async function testOversizedBatchRejected(browser, origin) {
  console.log("== unsendable batch rejected atomically before clock/seq/outbox; exact 1 MiB transport cap");
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, origin);
  const result = await page.evaluate(async () => {
    const { store, openV3, read, all, txDone, request, projectionFor, bindingView,
      HOME, TARGET, STORES } = window.__ws;
    const db = await openV3("webdav-oversize");
    const created = await store.createWebdavBinding(db, {
      projection: projectionFor(HOME),
      endpoint: "https://dav.example/dav/",
      vaultHeader: window.__ws.vaultText,
    });
    const snapshot = await store.loadWebdavSnapshot(db, created.list.id);
    const sidecar = snapshot.sidecars.find((item) => item.remoteId === TARGET);
    const listId = created.list.id;
    const device = created.binding.device;
    const taskView = (task) => ({
      id: task.id, list: task.list, title: task.title, done: task.done ?? null,
      notesLength: typeof task.notes === "string" ? task.notes.length : null,
      notesHead: typeof task.notes === "string" ? task.notes.slice(0, 8) : null,
      notesTail: typeof task.notes === "string" ? task.notes.slice(-8) : null,
    });
    const recordMeta = (record) => ({
      path: record.path, listId: record.listId, device: record.device,
      seq: record.seq, count: record.count, byteLength: record.bytes.byteLength,
      head: Array.from(record.bytes.slice(0, 16)),
      tail: Array.from(record.bytes.slice(-16)),
    });
    const state = async () => ({
      binding: bindingView(await read(db, "webdavBindings", listId)),
      tasks: (await all(db, "tasks")).map(taskView),
      sidecars: (await all(db, "webdavTasks")).map((item) => ({
        taskId: item.taskId, listId: item.listId, remoteId: item.remoteId,
      })),
      outbox: (await all(db, "webdavOutbox")).map(recordMeta),
      acks: await all(db, "webdavAcks"),
      order: await all(db, "order"),
    });
    async function rawEdit(taskId, patch, options) {
      const tx = db.transaction(STORES, "readwrite");
      const done = txDone(tx);
      try {
        const previous = await request(tx.objectStore("tasks").get(taskId));
        const next = { ...previous, ...patch };
        tx.objectStore("tasks").put(next);
        const record = await store.recordWebdavEdit(tx, previous, next, options);
        await done;
        return record;
      } catch (error) {
        try { tx.abort(); } catch { /* settled */ }
        await done.catch(() => {});
        throw error;
      }
    }
    const captureError = async (fn) => {
      try { await fn(); return null; }
      catch (error) {
        return { code: error.code || error.name, details: error.details || null };
      }
    };

    const before = await state();
    const now = 0x01b000000400;
    const huge = "a".repeat(1024 * 1024);
    const oversize = await captureError(() => rawEdit(sidecar.taskId, { notes: huge }, { now }));
    const afterOversize = await state();

    // The packed overhead is fixed, so derive an ASCII notes value whose batch is
    // exactly MAX_WEBDAV_BATCH_BYTES bytes and prove the boundary is still accepted.
    const limit = store.MAX_WEBDAV_BATCH_BYTES;
    const stamp = `${now.toString(16).padStart(12, "0")}-0000-${device}`;
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const baseBytes = encoder.encode(
      `${JSON.stringify({ v: 2, device, seq: 1, count: 1 })}\n`
      + `${JSON.stringify({ k: "task", i: TARGET, f: "notes", v: "", t: stamp })}\n`,
    ).byteLength;
    const boundaryLength = limit - baseBytes;
    const boundary = await rawEdit(sidecar.taskId, { notes: "a".repeat(boundaryLength) }, { now });
    const newline = boundary.bytes.indexOf(0x0a);
    const boundaryRecord = {
      path: boundary.path, seq: boundary.seq, count: boundary.count,
      byteLength: boundary.bytes.byteLength,
      header: JSON.parse(decoder.decode(boundary.bytes.slice(0, newline))),
      endsWithLf: boundary.bytes[boundary.bytes.byteLength - 1] === 0x0a,
      valueLength: JSON.parse(decoder.decode(boundary.bytes.slice(newline + 1, boundary.bytes.byteLength - 1))).v.length,
    };
    const afterBoundary = await state();
    const oversizeAtSeq2 = await captureError(() => rawEdit(sidecar.taskId, { notes: huge }, { now: now + 1 }));
    const afterOversizeAtSeq2 = await state();
    const small = await rawEdit(sidecar.taskId, { notes: "small after reject" }, { now: now + 2 });
    const smallRecord = {
      path: small.path, seq: small.seq, count: small.count,
      byteLength: small.bytes.byteLength,
      text: decoder.decode(small.bytes),
    };
    const afterSmall = await state();
    const pendingAfterSmall = (await store.listPendingWebdavBatches(db, listId)).map((record) => ({
      path: record.path, seq: record.seq,
    }));

    // The append transport itself must agree on the same total-byte cap: exactly
    // the limit proceeds to the vault fetch, limit + 1 is rejected before any fetch.
    const append = await import("/webdav-append.mjs");
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    let appendAtLimit = null;
    let appendOverLimit = null;
    let callsAtLimit = null;
    let callsOverLimit = null;
    globalThis.fetch = async () => { fetchCalls += 1; throw new Error("stub-fetch"); };
    try {
      const appendOptions = (bytes) => ({
        endpoint: "https://dav.example/dav/",
        vaultHeader: window.__ws.vaultText,
        path: `lists/log/${device}-0000000001.jsonl`,
        bytes,
      });
      appendAtLimit = await append.appendWebdavBatch(appendOptions(new Uint8Array(limit)));
      callsAtLimit = fetchCalls;
      fetchCalls = 0;
      appendOverLimit = await append.appendWebdavBatch(appendOptions(new Uint8Array(limit + 1)));
      callsOverLimit = fetchCalls;
    } finally {
      globalThis.fetch = originalFetch;
    }

    db.close();
    return {
      listId, device, now, limit, baseBytes, boundaryLength, sidecarTaskId: sidecar.taskId,
      before, oversize, afterOversize, boundaryRecord, afterBoundary, oversizeAtSeq2,
      afterOversizeAtSeq2, smallRecord, afterSmall, pendingAfterSmall,
      appendAtLimit, callsAtLimit, appendOverLimit, callsOverLimit,
    };
  });
  assert.equal(result.limit, 1024 * 1024, "store exports the 1 MiB transport limit");
  assert.equal(result.baseBytes, 162, "packed batch overhead for a notes-only seq 1 change");
  assert.ok(result.oversize, "a 1 MiB notes edit must be rejected before it enters the outbox");
  assert.equal(result.oversize.code, "batch-too-large");
  assert.equal(result.oversize.details.byteLength, result.baseBytes + 1024 * 1024);
  assert.equal(result.oversize.details.byteLength, 1_048_738, "1 MiB notes edit encodes to 1,048,738 bytes");
  assert.equal(result.oversize.details.limit, result.limit);
  assert.deepEqual(result.afterOversize, result.before,
    "rejected oversized edit writes no task, clock, seq, outbox, ack or order row");
  assert.equal(result.boundaryRecord.byteLength, result.limit, "a batch exactly at the cap is accepted");
  assert.equal(result.boundaryRecord.valueLength, result.boundaryLength);
  assert.equal(result.boundaryRecord.seq, 1);
  assert.equal(result.boundaryRecord.count, 1);
  assert.equal(result.boundaryRecord.endsWithLf, true);
  assert.deepEqual(result.boundaryRecord.header, {
    v: 2, device: result.device, seq: 1, count: 1,
  });
  assert.equal(result.afterBoundary.binding.seq, 1);
  assert.deepEqual(result.afterBoundary.binding.hlc, { ms: result.now, counter: 0 });
  assert.equal(result.afterBoundary.outbox.length, 1);
  assert.equal(result.afterBoundary.outbox[0].byteLength, result.limit);
  assert.equal(result.afterBoundary.tasks.find((task) => task.id === result.sidecarTaskId).notesLength,
    result.boundaryLength);
  assert.equal(result.oversizeAtSeq2.code, "batch-too-large");
  assert.deepEqual(result.afterOversizeAtSeq2, result.afterBoundary,
    "rejected seq 2 oversize edit keeps task, seq 1, HLC, outbox and order intact");
  assert.equal(result.smallRecord.seq, 2, "no sequence gap after rejected oversize edit");
  assert.equal(result.smallRecord.path, `lists/log/${result.device}-0000000002.jsonl`);
  const smallStamp = `${(result.now + 2).toString(16).padStart(12, "0")}-0000-${result.device}`;
  assert.equal(result.smallRecord.text, expectedBatch(result.device, 2, [
    { id: TARGET, field: "notes", value: "small after reject", stamp: smallStamp },
  ]), "rejected edit consumes no HLC tick");
  assert.equal(result.afterSmall.binding.seq, 2);
  assert.deepEqual(result.afterSmall.binding.hlc, { ms: result.now + 2, counter: 0 });
  assert.deepEqual(result.pendingAfterSmall.map((record) => record.seq), [1, 2]);
  assert.notEqual(result.appendAtLimit.reason, "request-too-large",
    "append transport accepts a batch exactly at the shared cap");
  assert.equal(result.callsAtLimit, 1);
  assert.equal(result.appendOverLimit.reason, "request-too-large");
  assert.equal(result.appendOverLimit.state, "failed");
  assert.equal(result.appendOverLimit.wrote, false);
  assert.equal(result.appendOverLimit.httpStatus, null);
  assert.equal(result.callsOverLimit, 0, "oversized batch never reaches fetch");
  await context.close();
  console.log("PASS oversized batches rejected atomically before clock/seq/outbox; exact 1 MiB cap matches append transport; no gap");
}

async function testAckSnapshotsBytes(browser, origin) {
  console.log("== ack snapshots caller bytes before IDB awaits; mutation cannot forge or break a match");
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, origin);
  const result = await page.evaluate(async () => {
    const { store, openV3, all, projectionFor, recordView, editTask, HOME, TARGET } = window.__ws;
    const db = await openV3("webdav-ack-snapshot");
    const created = await store.createWebdavBinding(db, {
      projection: projectionFor(HOME),
      endpoint: "https://dav.example/dav/",
      vaultHeader: window.__ws.vaultText,
    });
    const snapshot = await store.loadWebdavSnapshot(db, created.list.id);
    const sidecar = snapshot.sidecars.find((item) => item.remoteId === TARGET);
    const listId = created.list.id;
    const device = created.binding.device;
    const now = 0x01b000000500;
    const first = await editTask(db, sidecar.taskId, { notes: "first pending" }, { now });
    const second = await editTask(db, sidecar.taskId, { title: "Second pending" }, { now: now + 1 });

    // Correct bytes mutated by the caller immediately after the call returns:
    // the synchronous snapshot must still authorize the acknowledgement.
    const mutableGood = new Uint8Array(first.record.bytes);
    const goodPromise = store.acknowledgeWebdavBatch(db, {
      listId, path: first.record.path, device, seq: first.record.seq, bytes: mutableGood,
    });
    mutableGood.fill(0);
    const goodAck = await goodPromise;
    const afterGoodAck = {
      acks: await all(db, "webdavAcks"),
      pending: (await store.listPendingWebdavBatches(db, listId)).map(recordView),
      outboxCount: (await all(db, "webdavOutbox")).length,
      mutated: mutableGood.every((byte) => byte === 0),
    };

    // Mismatched bytes repaired by the caller after the call returns: the
    // mutated buffer must not turn a wrong receipt into an acknowledgement.
    const wrong = new Uint8Array(second.record.bytes);
    const lastIndex = wrong.length - 1;
    const correctLast = wrong[lastIndex];
    wrong[lastIndex] = correctLast ^ 0x01;
    const forgedPromise = store.acknowledgeWebdavBatch(db, {
      listId, path: second.record.path, device, seq: second.record.seq, bytes: wrong,
    });
    wrong[lastIndex] = correctLast;
    const forgedAck = await forgedPromise;
    const afterForged = {
      acks: await all(db, "webdavAcks"),
      pending: (await store.listPendingWebdavBatches(db, listId)).map(recordView),
      outboxCount: (await all(db, "webdavOutbox")).length,
    };

    // An honest call afterwards still acks the preserved newer pending batch.
    const honestAck = await store.acknowledgeWebdavBatch(db, {
      listId, path: second.record.path, device, seq: second.record.seq,
      bytes: new Uint8Array(second.record.bytes),
    });
    const afterHonest = {
      acks: await all(db, "webdavAcks"),
      pending: await store.listPendingWebdavBatches(db, listId),
      outboxCount: (await all(db, "webdavOutbox")).length,
    };
    db.close();
    return {
      listId, device,
      first: { record: first.record, byteLength: first.record.bytes.length },
      second: { record: second.record, byteLength: second.record.bytes.length },
      goodAck, afterGoodAck, forgedAck, afterForged, honestAck, afterHonest,
    };
  });
  assert.equal(result.first.record.seq, 1);
  assert.equal(result.second.record.seq, 2);
  assert.deepEqual(result.goodAck, {
    acknowledged: true, newlyAcked: true, path: result.first.record.path,
  }, "snapshot authorizes the exact bytes supplied at call time");
  assert.equal(result.afterGoodAck.mutated, true, "caller mutation happened right after the call");
  assert.deepEqual(result.afterGoodAck.acks, [{
    path: result.first.record.path, listId: result.listId, device: result.device,
    seq: 1, byteLength: result.first.byteLength,
  }]);
  assert.equal(result.afterGoodAck.pending.length, 1, "acking seq 1 preserves newer pending seq 2");
  assert.equal(result.afterGoodAck.pending[0].seq, 2);
  assert.equal(result.afterGoodAck.pending[0].path, result.second.record.path);
  assert.deepEqual(result.afterGoodAck.pending[0].bytes, result.second.record.bytes);
  assert.equal(result.afterGoodAck.outboxCount, 2, "outbox keeps immutable records after ack");

  assert.deepEqual(result.forgedAck, {
    acknowledged: false, reason: "identity-mismatch", path: result.second.record.path,
  }, "bytes mismatched at call time stay rejected even if mutated to match later");
  assert.equal(result.afterForged.acks.length, 1, "rejected ack writes no ack record");
  assert.equal(result.afterForged.acks[0].seq, 1);
  assert.equal(result.afterForged.pending.length, 1, "newer pending batch survives rejected ack");
  assert.equal(result.afterForged.pending[0].seq, 2);
  assert.equal(result.afterForged.outboxCount, 2);

  assert.deepEqual(result.honestAck, {
    acknowledged: true, newlyAcked: true, path: result.second.record.path,
  });
  assert.deepEqual(result.afterHonest.acks.map((ack) => ack.seq).sort(), [1, 2]);
  assert.equal(result.afterHonest.acks.find((ack) => ack.seq === 2).byteLength, result.second.byteLength);
  assert.deepEqual(result.afterHonest.pending, []);
  assert.equal(result.afterHonest.outboxCount, 2);
  await context.close();
  console.log("PASS ack uses a pre-await byte snapshot; late mutation neither breaks a valid ack nor forges a mismatch");
}

async function testInactiveSidecarAbortsEdit(browser, origin) {
  console.log("== inactive bound sidecar aborts edit before task/seq/outbox writes; reactivation reuses seq 1");
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, origin);
  const result = await page.evaluate(async () => {
    const { store, openV3, read, all, put, txDone, request, projectionFor, bindingView,
      HOME, TARGET, STORES } = window.__ws;
    const db = await openV3("webdav-inactive");
    const created = await store.createWebdavBinding(db, {
      projection: projectionFor(HOME),
      endpoint: "https://dav.example/dav/",
      vaultHeader: window.__ws.vaultText,
    });
    const listId = created.list.id;
    const sidecar = (await all(db, "webdavTasks")).find((item) => item.remoteId === TARGET);
    // Runner marks moved/purged/missing sidecars inactive while keeping the
    // last valid eligible remoteTask baseline.
    const inactiveSidecar = { ...sidecar, inactive: true };
    await put(db, "webdavTasks", inactiveSidecar);
    const taskView = (task) => ({
      id: task.id, list: task.list, title: task.title,
      notes: typeof task.notes === "string" ? task.notes : null,
    });
    const state = async () => ({
      binding: bindingView(await read(db, "webdavBindings", listId)),
      tasks: (await all(db, "tasks")).map(taskView),
      sidecars: await all(db, "webdavTasks"),
      outbox: (await all(db, "webdavOutbox")).map((record) => ({
        path: record.path, seq: record.seq, count: record.count, byteLength: record.bytes.byteLength,
      })),
      acks: await all(db, "webdavAcks"),
      order: await all(db, "order"),
    });
    async function rawEdit(taskId, patch, options) {
      const tx = db.transaction(STORES, "readwrite");
      const done = txDone(tx);
      try {
        const previous = await request(tx.objectStore("tasks").get(taskId));
        const next = { ...previous, ...patch };
        tx.objectStore("tasks").put(next);
        const record = await store.recordWebdavEdit(tx, previous, next, options);
        await done;
        return record;
      } catch (error) {
        try { tx.abort(); } catch { /* settled */ }
        await done.catch(() => {});
        throw error;
      }
    }
    const now = 0x01b000000600;
    const before = await state();
    let inactiveError = null;
    try {
      await rawEdit(sidecar.taskId, { title: "Inactive title", notes: "Inactive note" }, { now });
    } catch (error) {
      inactiveError = { code: error.code || error.name };
    }
    const afterInactive = await state();
    const baselineEligible = afterInactive.sidecars.find((item) => item.taskId === sidecar.taskId)?.remoteTask?.eligible;

    // Reactivated sidecar may edit again and still allocates seq 1 with no HLC tick consumed.
    const reactivated = { ...inactiveSidecar, inactive: false };
    await put(db, "webdavTasks", reactivated);
    const record = await rawEdit(sidecar.taskId, { title: "Active again" }, { now });
    const afterActive = await state();
    db.close();
    return {
      listId, device: created.binding.device, taskId: sidecar.taskId, now,
      before, inactiveError, afterInactive, baselineEligible,
      record: {
        path: record.path, seq: record.seq, count: record.count,
        bytes: Array.from(record.bytes),
      },
      afterActive,
    };
  });
  assert.equal(result.before.sidecars.find((item) => item.taskId === result.taskId).inactive, true);
  assert.equal(result.before.sidecars.find((item) => item.taskId === result.taskId).remoteTask.eligible, true);
  assert.ok(result.inactiveError, "inactive sidecar edit must be rejected");
  assert.equal(result.inactiveError.code, "inactive-task");
  assert.deepEqual(result.afterInactive, result.before,
    "inactive edit rolls back task, clock, seq, outbox, ack, sidecar and order rows");
  assert.equal(result.baselineEligible, true, "inactive sidecar keeps its last valid baseline");
  assert.equal(result.record.seq, 1, "rejected inactive edit consumes no sequence");
  assert.equal(result.record.path, `lists/log/${result.device}-0000000001.jsonl`);
  const stamp = `${result.now.toString(16).padStart(12, "0")}-0000-${result.device}`;
  assert.equal(result.record.count, 1);
  assert.equal(Buffer.from(result.record.bytes).toString("utf8"), expectedBatch(result.device, 1, [
    { id: TARGET, field: "title", value: "Active again", stamp },
  ]), "reactivated edit reuses seq 1 and the unconsumed HLC tick");
  assert.equal(result.afterActive.binding.seq, 1);
  assert.deepEqual(result.afterActive.binding.hlc, { ms: result.now, counter: 0 });
  assert.equal(result.afterActive.outbox.length, 1);
  assert.equal(result.afterActive.outbox[0].path, result.record.path);
  assert.equal(result.afterActive.tasks.find((task) => task.id === result.taskId).title, "Active again");
  await context.close();
  console.log("PASS inactive sidecar aborts atomically before task/seq/outbox writes; reactivation reuses seq 1");
}

async function testAccountIdentityAtomic(browser, origin) {
  console.log("== account identity persists atomically with list/sidecars; invalid options leave no partial rows");
  const ACCOUNT = "Probe.User+tag@example.com";
  const SECRET = "webdav-account-secret-411";
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, origin);
  const created = await page.evaluate(async ({ ACCOUNT, SECRET }) => {
    const { store, openV3, read, all, projectionFor, bindingView, HOME, TARGET } = window.__ws;
    const db = await openV3("webdav-account");
    const emptyState = async () => ({
      bindings: await all(db, "webdavBindings"),
      lists: await all(db, "lists"),
      tasks: await all(db, "tasks"),
      sidecars: await all(db, "webdavTasks"),
      outbox: await all(db, "webdavOutbox"),
      acks: await all(db, "webdavAcks"),
      order: await all(db, "order"),
    });
    const beforeInvalid = await emptyState();
    const invalidErrors = {};
    const attempt = async (label, extra) => {
      try {
        await store.createWebdavBinding(db, {
          projection: projectionFor(HOME),
          endpoint: "https://dav.example/dav/",
          vaultHeader: window.__ws.vaultText,
          ...extra,
        });
        invalidErrors[label] = null;
      } catch (error) {
        invalidErrors[label] = error.code || error.name;
      }
    };
    await attempt("number", { account: 123 });
    await attempt("null", { account: null });
    await attempt("spaces", { account: " probe " });
    await attempt("control", { account: "pro\nbe" });
    await attempt("colonCredential", { account: "probe:secret" });
    await attempt("passwordOption", { account: "probe", password: SECRET });
    const afterInvalid = await emptyState();

    const result = await store.createWebdavBinding(db, {
      projection: projectionFor(HOME),
      endpoint: "https://dav.example/dav/",
      vaultHeader: window.__ws.vaultText,
      account: ACCOUNT,
    });
    const binding = bindingView(result.binding);
    const rows = {
      lists: await all(db, "lists"),
      tasks: await all(db, "tasks"),
      sidecars: await all(db, "webdavTasks"),
      outbox: await all(db, "webdavOutbox"),
      order: await all(db, "order"),
    };
    const beforeDuplicate = {
      bindings: (await all(db, "webdavBindings")).map(bindingView),
      lists: await all(db, "lists"),
      tasks: await all(db, "tasks"),
      sidecars: await all(db, "webdavTasks"),
      order: await all(db, "order"),
    };
    let duplicateError = null;
    try {
      await store.createWebdavBinding(db, {
        projection: projectionFor(HOME),
        endpoint: "https://dav.example/dav/",
        vaultHeader: window.__ws.vaultText,
        account: "other-account",
      });
    } catch (error) {
      duplicateError = error.code || error.name;
    }
    const afterDuplicate = {
      bindings: (await all(db, "webdavBindings")).map(bindingView),
      lists: await all(db, "lists"),
      tasks: await all(db, "tasks"),
      sidecars: await all(db, "webdavTasks"),
      order: await all(db, "order"),
    };

    const emptyDb = await openV3("webdav-account-empty");
    const emptyResult = await store.createWebdavBinding(emptyDb, {
      projection: projectionFor(HOME),
      endpoint: "https://dav.example/dav/",
      vaultHeader: window.__ws.vaultText,
      account: "",
    });
    const emptyBinding = bindingView(emptyResult.binding);
    emptyDb.close();
    db.close();
    return {
      beforeInvalid, afterInvalid, invalidErrors,
      listId: result.list.id, account: result.binding.account,
      binding, bindingKeys: Object.keys(result.binding).sort(),
      tasks: result.tasks.length, sidecars: result.sidecars.length,
      counts: {
        lists: rows.lists.length, tasks: rows.tasks.length, sidecars: rows.sidecars.length,
        outbox: rows.outbox.length, order: rows.order.length,
      },
      listIds: rows.lists.map((row) => row.id),
      taskListIds: rows.tasks.map((row) => row.list),
      sidecarListIds: rows.sidecars.map((row) => row.listId),
      taskIds: rows.tasks.map((row) => row.id).sort(),
      sidecarTaskIds: rows.sidecars.map((row) => row.taskId).sort(),
      secretInBinding: JSON.stringify(binding).includes(SECRET),
      secretInRows: JSON.stringify({ lists: rows.lists, tasks: rows.tasks, sidecars: rows.sidecars }).includes(SECRET),
      duplicateError, beforeDuplicate, afterDuplicate,
      emptyBindingAccount: emptyResult.binding.account,
      emptyHasAccount: Object.prototype.hasOwnProperty.call(emptyResult.binding, "account"),
      emptyBindingKeys: Object.keys(emptyResult.binding).sort(),
      emptyBinding,
      HOME, TARGET, SECRET,
    };
  }, { ACCOUNT, SECRET });

  assert.deepEqual(created.invalidErrors, {
    number: "invalid-account",
    null: "invalid-account",
    spaces: "invalid-account",
    control: "invalid-account",
    colonCredential: "invalid-account",
    passwordOption: "unsupported-option",
  });
  assert.deepEqual(created.afterInvalid, created.beforeInvalid,
    "invalid account or password options create no binding/list/task/sidecar/order rows");
  assert.equal(created.account, ACCOUNT, "account identity is persisted exactly");
  assert.ok(created.bindingKeys.includes("account"));
  assert.ok(!created.bindingKeys.includes("password"));
  assert.ok(!created.bindingKeys.some((key) => /pass|secret|token|credential/i.test(key)));
  assert.equal(created.secretInBinding, false);
  assert.equal(created.secretInRows, false);
  assert.equal(created.tasks, 5);
  assert.equal(created.sidecars, 5);
  assert.deepEqual(created.counts, { lists: 1, tasks: 5, sidecars: 5, outbox: 0, order: 6 });
  assert.deepEqual(created.listIds, [created.listId]);
  assert.ok(created.taskListIds.every((id) => id === created.listId));
  assert.ok(created.sidecarListIds.every((id) => id === created.listId));
  assert.deepEqual(created.taskIds, created.sidecarTaskIds, "list, tasks and sidecars are created in one tx");
  assert.equal(created.duplicateError, "duplicate-binding");
  assert.deepEqual(created.afterDuplicate, created.beforeDuplicate,
    "duplicate binding attempt leaves existing list/tasks/sidecars/order/binding unchanged");
  assert.equal(created.emptyBindingAccount, "");
  assert.equal(created.emptyHasAccount, true, "empty account string is persisted for no credentials");
  assert.ok(created.emptyBindingKeys.includes("account"));
  assert.equal(Object.prototype.hasOwnProperty.call(created.emptyBinding, "password"), false);

  // Restart the page: identity and all rows must read back exactly from IndexedDB.
  await page.reload({ waitUntil: "load" });
  await attachHelpers(page);
  const reloaded = await page.evaluate(async ({ listId, HOME }) => {
    const { store, openV3, read, all } = window.__ws;
    const db = await openV3("webdav-account");
    const binding = await read(db, "webdavBindings", listId);
    const snapshot = await store.loadWebdavSnapshot(db, listId);
    const rows = {
      lists: await all(db, "lists"),
      tasks: await all(db, "tasks"),
      sidecars: await all(db, "webdavTasks"),
      outbox: await all(db, "webdavOutbox"),
    };
    db.close();
    const emptyDb = await openV3("webdav-account-empty");
    const emptyBindings = await all(emptyDb, "webdavBindings");
    emptyDb.close();
    const emptyBinding = emptyBindings[0];
    return {
      binding,
      account: binding?.account,
      hasAccount: Object.prototype.hasOwnProperty.call(binding ?? {}, "account"),
      bindingKeys: Object.keys(binding ?? {}).sort(),
      listIds: rows.lists.map((row) => row.id),
      taskListIds: rows.tasks.map((row) => row.list),
      sidecarListIds: rows.sidecars.map((row) => row.listId),
      taskIds: rows.tasks.map((row) => row.id).sort(),
      sidecarTaskIds: rows.sidecars.map((row) => row.taskId).sort(),
      snapshot: snapshot === null ? null : {
        listId: snapshot.list?.id,
        taskCount: snapshot.tasks.length,
        sidecarCount: snapshot.sidecars.length,
        remoteListId: snapshot.binding.remoteListId,
      },
      outboxCount: rows.outbox.length,
      secret: JSON.stringify({ binding, rows }).includes("webdav-account-secret-411"),
      emptyAccount: emptyBinding?.account,
      emptyHasAccount: Object.prototype.hasOwnProperty.call(emptyBinding ?? {}, "account"),
      emptyBindingKeys: Object.keys(emptyBinding ?? {}).sort(),
      HOME,
    };
  }, { listId: created.listId, HOME: created.HOME });
  assert.equal(reloaded.account, ACCOUNT, "restart reads the exact normalized account identity");
  assert.equal(reloaded.hasAccount, true);
  assert.ok(reloaded.bindingKeys.includes("account"));
  assert.ok(!reloaded.bindingKeys.some((key) => /pass|secret|token|credential/i.test(key)));
  assert.deepEqual(reloaded.listIds, [created.listId]);
  assert.ok(reloaded.taskListIds.every((id) => id === created.listId));
  assert.ok(reloaded.sidecarListIds.every((id) => id === created.listId));
  assert.deepEqual(reloaded.taskIds, created.taskIds);
  assert.deepEqual(reloaded.sidecarTaskIds, created.sidecarTaskIds);
  assert.deepEqual(reloaded.snapshot, {
    listId: created.listId, taskCount: 5, sidecarCount: 5, remoteListId: created.HOME,
  });
  assert.equal(reloaded.outboxCount, 0);
  assert.equal(reloaded.secret, false);
  assert.equal(reloaded.emptyAccount, "", "restart reads empty account for no credentials");
  assert.equal(reloaded.emptyHasAccount, true);
  assert.ok(reloaded.emptyBindingKeys.includes("account"));
  await context.close();
  console.log("PASS account identity persists exactly and atomically with list/sidecars; invalid attempts leave no partial rows");
}

async function testObservedInitializationAtomic(browser, origin) {
  console.log("== initial observed witness persists atomically; cloned before awaits; malformed leaves no rows");
  const SECRET = "webdav-observed-secret-532";
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, origin);
  const created = await page.evaluate(async ({ SECRET }) => {
    const { store, openV3, all, projectionFor, bindingView, HOME, TARGET } = window.__ws;
    const db = await openV3("webdav-observed");
    const observed = {
      version: 1,
      cursors: { "1472e9d06223": 2 },
      registers: {
        [`list\u0000${HOME}\u0000name`]: {
          stamp: "01a2a4cefe89-0000-1472e9d06223", value: JSON.stringify("Home"),
        },
        [`task\u0000${TARGET}\u0000title`]: {
          stamp: "01a2a4cefee3-0000-1472e9d06223",
          value: JSON.stringify("Call electrician about outlets"),
        },
      },
      eligibility: {
        [TARGET]: { eligible: true, reasons: [] },
        "01a2a4ce-fe8e-7236-b4cd-abd1e0feb25b": {
          eligible: false, reasons: ["missing"], missing: true,
        },
      },
    };
    const cloneObserved = () => JSON.parse(JSON.stringify(observed));
    const variant = (change) => {
      const copy = cloneObserved();
      change(copy);
      return copy;
    };
    const state = async () => ({
      bindings: (await all(db, "webdavBindings")).map(bindingView),
      lists: await all(db, "lists"),
      tasks: await all(db, "tasks"),
      sidecars: await all(db, "webdavTasks"),
      outbox: await all(db, "webdavOutbox"),
      acks: await all(db, "webdavAcks"),
      order: await all(db, "order"),
    });
    const emptyBefore = await state();
    const invalidErrors = {};
    const attempt = async (label, observedInput) => {
      try {
        await store.createWebdavBinding(db, {
          projection: projectionFor(HOME),
          endpoint: "https://dav.example/dav/",
          vaultHeader: window.__ws.vaultText,
          account: "probe",
          observed: observedInput,
        });
        invalidErrors[label] = null;
      } catch (error) {
        invalidErrors[label] = error.code || error.name;
      }
    };
    await attempt("null", null);
    await attempt("emptyObject", {});
    const missingCursors = cloneObserved();
    delete missingCursors.cursors;
    await attempt("missingCursors", missingCursors);
    const missingRegisters = cloneObserved();
    delete missingRegisters.registers;
    await attempt("missingRegisters", missingRegisters);
    const missingEligibility = cloneObserved();
    delete missingEligibility.eligibility;
    await attempt("missingEligibility", missingEligibility);
    await attempt("badVersion", variant((copy) => { copy.version = 2; }));
    await attempt("secretInUnknownTopField", variant((copy) => { copy.password = SECRET; }));
    await attempt("badCursorNegative", variant((copy) => { copy.cursors = { "1472e9d06223": -1 }; }));
    await attempt("emptyCursorDevice", variant((copy) => { copy.cursors = { "": 2 }; }));
    await attempt("badRegisterStamp", variant((copy) => {
      copy.registers[`task\u0000${TARGET}\u0000title`].stamp = "not-a-stamp";
    }));
    await attempt("badRegisterValue", variant((copy) => {
      copy.registers[`task\u0000${TARGET}\u0000title`].value = "{broken";
    }));
    await attempt("secretInUnknownRegisterField", variant((copy) => {
      copy.registers[`task\u0000${TARGET}\u0000title`].password = SECRET;
    }));
    await attempt("badEligibility", variant((copy) => {
      copy.eligibility[TARGET] = { eligible: "yes", reasons: [] };
    }));
    await attempt("badEligibilityReason", variant((copy) => {
      copy.eligibility[TARGET] = { eligible: false, reasons: [12] };
    }));
    await attempt("badEligibilityMissing", variant((copy) => {
      copy.eligibility[TARGET] = { eligible: false, reasons: ["missing"], missing: "yes" };
    }));
    await attempt("secretInUnknownEligibilityField", variant((copy) => {
      copy.eligibility[TARGET] = { eligible: true, reasons: [], token: SECRET };
    }));
    const afterInvalid = await state();

    // Mutate the caller's nested witness immediately after the call returns:
    // the binding must hold the synchronous pre-await snapshot.
    const mutable = cloneObserved();
    const createPromise = store.createWebdavBinding(db, {
      projection: projectionFor(HOME),
      endpoint: "https://dav.example/dav/",
      vaultHeader: window.__ws.vaultText,
      account: "probe",
      observed: mutable,
    });
    mutable.cursors["1472e9d06223"] = 99;
    mutable.registers[`task\u0000${TARGET}\u0000title`].stamp = "ffffffffffff-ffff-ffffffffffff";
    mutable.registers[`task\u0000${TARGET}\u0000title`].value = JSON.stringify("Mutated");
    mutable.eligibility[TARGET].eligible = false;
    mutable.eligibility[TARGET].reasons.push("mutated");
    const result = await createPromise;
    const binding = bindingView(result.binding);
    const afterCreate = await state();
    const beforeDuplicate = await state();
    let duplicateError = null;
    try {
      await store.createWebdavBinding(db, {
        projection: projectionFor(HOME),
        endpoint: "https://dav.example/dav/",
        vaultHeader: window.__ws.vaultText,
        account: "probe",
        observed: cloneObserved(),
      });
    } catch (error) {
      duplicateError = error.code || error.name;
    }
    const afterDuplicate = await state();

    // Optional fixture callers that omit observed keep a binding without an
    // observed field, so existing create behavior stays compatible.
    const optionalDb = await openV3("webdav-observed-optional");
    const optional = await store.createWebdavBinding(optionalDb, {
      projection: projectionFor(HOME),
      endpoint: "https://dav.example/dav/",
      vaultHeader: window.__ws.vaultText,
    });
    const optionalBinding = bindingView(optional.binding);
    optionalDb.close();
    db.close();
    return {
      witness: observed, emptyBefore, afterInvalid, invalidErrors,
      listId: result.list.id, account: result.binding.account, binding,
      bindingKeys: Object.keys(result.binding).sort(),
      afterCreate, duplicateError, beforeDuplicate, afterDuplicate,
      optionalKeys: Object.keys(optionalBinding).sort(),
    };
  }, { SECRET });

  const expectedErrors = {};
  for (const label of [
    "null", "emptyObject", "missingCursors", "missingRegisters", "missingEligibility",
    "badVersion", "secretInUnknownTopField", "badCursorNegative", "emptyCursorDevice",
    "badRegisterStamp", "badRegisterValue", "secretInUnknownRegisterField",
    "badEligibility", "badEligibilityReason", "badEligibilityMissing",
    "secretInUnknownEligibilityField",
  ]) expectedErrors[label] = "invalid-observation";
  assert.deepEqual(created.invalidErrors, expectedErrors);
  assert.deepEqual(created.afterInvalid, created.emptyBefore,
    "malformed observed options create no binding/list/task/sidecar/order rows");
  assert.equal(created.account, "probe");
  assert.ok(created.bindingKeys.includes("observed"));
  assert.deepEqual(created.binding.observed, created.witness,
    "binding stores the synchronous pre-await snapshot of the complete witness");
  assert.deepEqual(created.binding.observed.cursors, { "1472e9d06223": 2 });
  assert.deepEqual(created.binding.observed.eligibility[TARGET], { eligible: true, reasons: [] });
  assert.equal(created.binding.observed.registers[`task\u0000${TARGET}\u0000title`].value,
    JSON.stringify("Call electrician about outlets"));
  assert.equal(JSON.stringify(created.binding).includes(SECRET), false);
  assert.deepEqual(created.afterCreate.lists.map((row) => row.id), [created.listId]);
  assert.equal(created.afterCreate.tasks.length, 5);
  assert.equal(created.afterCreate.sidecars.length, 5);
  assert.equal(created.afterCreate.outbox.length, 0);
  assert.equal(created.afterCreate.order.length, 6);
  assert.equal(created.duplicateError, "duplicate-binding");
  assert.deepEqual(created.afterDuplicate, created.beforeDuplicate,
    "failed duplicate creation leaves binding and witness unchanged");
  assert.equal(created.optionalKeys.includes("observed"), false,
    "fixture callers that omit observed keep the previous binding shape");

  await page.reload({ waitUntil: "load" });
  await attachHelpers(page);
  const reloaded = await page.evaluate(async ({ listId, SECRET }) => {
    const { store, openV3, read, all } = window.__ws;
    const db = await openV3("webdav-observed");
    const binding = await read(db, "webdavBindings", listId);
    const snapshot = await store.loadWebdavSnapshot(db, listId);
    const rows = {
      lists: await all(db, "lists"),
      tasks: await all(db, "tasks"),
      sidecars: await all(db, "webdavTasks"),
      outbox: await all(db, "webdavOutbox"),
    };
    db.close();
    const optionalDb = await openV3("webdav-observed-optional");
    const optionalBindings = await all(optionalDb, "webdavBindings");
    optionalDb.close();
    return {
      observed: binding?.observed,
      account: binding?.account,
      bindingKeys: Object.keys(binding ?? {}).sort(),
      snapshotObserved: snapshot?.binding?.observed,
      listIds: rows.lists.map((row) => row.id),
      taskCount: rows.tasks.length,
      sidecarCount: rows.sidecars.length,
      outboxCount: rows.outbox.length,
      secret: JSON.stringify({ binding, rows }).includes(SECRET),
      optionalKeys: Object.keys(optionalBindings[0] ?? {}).sort(),
    };
  }, { listId: created.listId, SECRET });
  assert.deepEqual(reloaded.observed, created.witness, "restart reads the complete initial witness exactly");
  assert.deepEqual(reloaded.snapshotObserved, created.witness);
  assert.equal(reloaded.account, "probe");
  assert.ok(reloaded.bindingKeys.includes("observed"));
  assert.deepEqual(reloaded.listIds, [created.listId]);
  assert.equal(reloaded.taskCount, 5);
  assert.equal(reloaded.sidecarCount, 5);
  assert.equal(reloaded.outboxCount, 0);
  assert.equal(reloaded.secret, false);
  assert.equal(reloaded.optionalKeys.includes("observed"), false);
  await context.close();
  console.log("PASS initial observed witness stored atomically with binding/list/tasks/sidecars; synchronous clone and malformed rollback verified");
}

async function main() {
  const started = await startServer();
  const origin = `http://127.0.0.1:${started.port}`;
  console.log(`Static server: ${origin}`);
  const browser = await chromium.launch({
    executablePath: chromiumPath, headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    await testMigrationV2(browser, origin);
    await testBindingEditReloadAck(browser, origin);
    await testAtomicAbort(browser, origin);
    await testHlcObserveAndRollover(browser, origin);
    await testOversizedBatchRejected(browser, origin);
    await testAckSnapshotsBytes(browser, origin);
    await testInactiveSidecarAbortsEdit(browser, origin);
    await testAccountIdentityAtomic(browser, origin);
    await testObservedInitializationAtomic(browser, origin);
    await testTwoTabs(browser, origin);
    assert.deepEqual(pageErrors, []);
    console.log("ALL WEBDAV STORE CHECKS PASSED");
  } finally {
    await browser.close();
    await new Promise((resolve) => started.server.close(resolve));
  }
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
