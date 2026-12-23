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
