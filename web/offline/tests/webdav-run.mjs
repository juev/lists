// Focused real-Chrome loopback checks for the manual WebDAV coordinator.
// Serves production modules from this worktree and a local DAV PROPFIND/PUT
// fixture backed by the checked-in format-2 vault. No external network, no
// real credentials and no fixture mutation on disk.
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const FIXTURE_VAULT = path.join(__dirname, "fixtures", "webdav", "vault");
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

const HOME = "01a2a4ce-fe89-7480-b50d-ce2b59ab569a";
const TARGET = "01a2a4ce-fe9d-75ab-998b-984baf5a2764";
const CLEAN = "01a2a4ce-fee8-73f7-980c-9e00f60edfb0";
const USER = "probe";
const PASSWORD = "webdav-run-secret-724";
const FIXED_NOW = 0x01b000000000;
const pageErrors = [];

function loadVaultFiles() {
  const files = new Map();
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, nextRel);
      else files.set(nextRel, fs.readFileSync(full));
    }
  };
  walk(FIXTURE_VAULT, "");
  return files;
}

function xmlEscape(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function listingXml(collectionPath, names) {
  const entry = (href, collection) => `<D:response><D:href>${xmlEscape(href)}</D:href>`
    + "<D:propstat><D:prop><D:resourcetype>"
    + (collection ? "<D:collection/>" : "")
    + "</D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">`
    + entry(collectionPath, true)
    + names.map((name) => entry(`${collectionPath}${encodeURIComponent(name)}`, false)).join("")
    + "</D:multistatus>";
}

async function startServer() {
  const files = loadVaultFiles();
  const requests = [];
  const hooks = { lost: false };
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.byteLength;
        if (size > 2 * 1024 * 1024) { req.destroy(); return; }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;
      if (pathname === "/blank") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end("<!doctype html><title>webdav-run test</title>");
        return;
      }
      if (pathname.startsWith("/offline/") || pathname.startsWith("/tests/fixtures/")) {
        const relative = pathname.startsWith("/offline/")
          ? pathname.slice("/offline/".length)
          : pathname.slice(1);
        const target = path.resolve(APP_ROOT, relative);
        if (target.startsWith(APP_ROOT + path.sep)) {
          try {
            const payload = await fsp.readFile(target);
            const type = target.endsWith(".mjs") || target.endsWith(".js")
              ? "text/javascript; charset=utf-8"
              : target.endsWith(".json") ? "application/json; charset=utf-8"
                : "application/octet-stream";
            res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
            res.end(payload);
            return;
          } catch { /* fall through to 404 */ }
        }
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      if (pathname.startsWith("/dav/")) {
        const record = {
          method: req.method, path: pathname, url: req.url,
          headers: { ...req.headers }, body: Buffer.from(body),
        };
        requests.push(record);
        const rel = pathname.slice("/dav/".length);
        const send = (status, headers = {}, payload = Buffer.alloc(0)) => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(status, { Connection: "close", "Cache-Control": "no-store", ...headers });
          res.end(payload);
        };
        if (req.method === "GET") {
          if (!files.has(rel)) return send(404);
          return send(200, { "Content-Type": "application/octet-stream" }, files.get(rel));
        }
        if (req.method === "PROPFIND") {
          const match = /^(lists\/(?:log|snap)|lists\/v1\/(?:log|snap))\/$/.exec(rel);
          if (!match) return send(404);
          const collection = `${match[1]}/`;
          const names = [];
          for (const file of files.keys()) {
            if (!file.startsWith(collection)) continue;
            const rest = file.slice(collection.length);
            if (!rest || rest.includes("/")) continue;
            names.push(rest);
          }
          names.sort();
          if (!names.length && match[1].startsWith("lists/v1/")) return send(404);
          if (!names.length) return send(404);
          const xml = listingXml(`/dav/${collection}`, names);
          return send(207, { "Content-Type": "application/xml; charset=utf-8" }, Buffer.from(xml));
        }
        if (req.method === "PUT" && rel.startsWith("lists/log/")) {
          if (req.headers["if-none-match"] !== "*") return send(428);
          if (files.has(rel)) return send(412);
          files.set(rel, Buffer.from(body));
          if (hooks.lost) {
            hooks.lost = false;
            req.socket.destroy();
            return;
          }
          if (hooks.beforePut) await hooks.beforePut({ rel, body });
          return send(201);
        }
        return send(405);
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    } catch {
      if (!res.headersSent && !res.destroyed) {
        try { res.writeHead(500, { Connection: "close" }); res.end(); } catch { /* closed */ }
      }
    }
  });
  server.on("clientError", () => {});
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    origin: `http://127.0.0.1:${port}`,
    endpoint: `http://127.0.0.1:${port}/dav/`,
    files,
    requests,
    hooks,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function setupPage(page, origin) {
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/blank`, { waitUntil: "load" });
  await page.evaluate(async ({ HOME_ID, TARGET_ID, CLEAN_ID }) => {
    const run = await import("/offline/webdav-run.mjs");
    const store = await import("/offline/webdav-store.mjs");
    const request = (req) => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("request failed"));
    });
    const txDone = (tx) => new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("tx failed"));
      tx.onabort = () => reject(tx.error || new Error("tx aborted"));
    });
    async function openDb(name) {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(name, 3);
        req.onupgradeneeded = () => {
          const db = req.result;
          const base = { lists: "id", tasks: "id", filters: "id", settings: "key", imports: "id", order: "key" };
          for (const [storeName, keyPath] of Object.entries(base)) {
            if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName, { keyPath });
          }
          store.createWebdavStores(db);
          store.createWebdavStores(db);
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("open failed"));
        req.onblocked = () => reject(new Error("open blocked"));
      });
    }
    async function all(db, storeName) {
      const tx = db.transaction(storeName, "readonly");
      const done = txDone(tx);
      const rows = await request(tx.objectStore(storeName).getAll());
      await done;
      return rows;
    }
    async function snapshotRows(db) {
      const out = {};
      for (const name of ["lists", "tasks", "order", ...store.WEBDAV_STORES]) out[name] = await all(db, name);
      return out;
    }
    async function editTask(db, taskId, patch, now) {
      const stores = ["tasks", ...store.WEBDAV_STORES];
      const tx = db.transaction(stores, "readwrite");
      const done = txDone(tx);
      try {
        const previous = await request(tx.objectStore("tasks").get(taskId));
        const next = { ...previous, ...patch };
        tx.objectStore("tasks").put(next);
        const record = await store.recordWebdavEdit(tx, previous, next, { now });
        await done;
        return record;
      } catch (error) {
        try { tx.abort(); } catch { /* settled */ }
        await done.catch(() => {});
        throw error;
      }
    }
    async function stateFor(db, listId) {
      const bindings = await all(db, "webdavBindings");
      const binding = bindings.find((row) => row.listId === listId);
      const snapshot = await store.loadWebdavSnapshot(db, listId);
      const sidecars = await all(db, "webdavTasks");
      const targetSidecar = sidecars.find((row) => row.remoteId === TARGET_ID);
      const cleanSidecar = sidecars.find((row) => row.remoteId === CLEAN_ID);
      const targetTask = snapshot.tasks.find((row) => row.id === targetSidecar.taskId);
      const cleanTask = snapshot.tasks.find((row) => row.id === cleanSidecar.taskId);
      return {
        binding,
        listId,
        targetTask,
        cleanTask,
        targetSidecar,
        cleanSidecar,
        pending: await store.listPendingWebdavBatches(db, listId),
      };
    }
    window.__run = {
      run, store, request, txDone, openDb, all, snapshotRows, editTask, stateFor,
      HOME: HOME_ID, TARGET: TARGET_ID, CLEAN: CLEAN_ID,
      secretCheck: (rows) => JSON.stringify(rows).includes("webdav-run-secret-724"),
    };
  }, { HOME_ID: HOME, TARGET_ID: TARGET, CLEAN_ID: CLEAN });
}

async function scenarioMain(browser) {
  console.log("== inspect, bind, local edit upload, repeat no-op, account mismatch");
  const server = await startServer();
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, server.origin);
  try {
    const first = await page.evaluate(async ({ endpoint, username, password, HOME_ID, TARGET_ID }) => {
      const { run, store, openDb, all, editTask, stateFor, TARGET } = window.__run;
      const db = await openDb("run-main");
      const before = {
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
      };
      const inspected = await run.inspectWebdavVault({ endpoint, username, password });
      const afterInspect = {
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
        tasks: await all(db, "tasks"),
      };
      const firstSync = await run.syncWebdavList(db, {
        endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const bindings = await all(db, "webdavBindings");
      const binding = bindings.find((row) => row.remoteListId === HOME_ID);
      const state = await stateFor(db, binding.listId);
      const record = await editTask(db, state.targetTask.id, {
        title: "Browser local edit",
        notes: "Local note\r\nsecond line",
      }, 0x01b000000000);
      const pendingAfterEdit = (await store.listPendingWebdavBatches(db, binding.listId)).length;
      const pendingBefore = pendingAfterEdit;
      const outbox = await all(db, "webdavOutbox");
      return {
        inspected, before, afterInspect, firstSync,
        localListId: binding.listId,
        bindingAccount: binding.account,
        bindingObserved: binding.observed,
        bindingHasSecret: window.__run.secretCheck(await all(db, "webdavBindings")),
        targetTask: state.targetTask,
        targetSidecar: state.targetSidecar,
        pendingBefore,
        record,
        outboxCount: outbox.length,
        localTaskCount: (await all(db, "tasks")).filter((task) => task.list === binding.listId).length,
      };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, HOME_ID: HOME, TARGET_ID: TARGET });

    assert.equal(first.inspected.vaultId, "01a2a4ce-fed9-731a-bbfb-12f5700d4ca4");
    assert.deepEqual(first.inspected.lists, [
      { id: HOME, name: "Home", eligibleCount: 5 },
      { id: "01a2a4ce-fe8a-74da-be1f-7e4503d6f7d1", name: "Work", eligibleCount: 5 },
    ]);
    assert.deepEqual(first.before, { bindings: [], outbox: [] });
    assert.deepEqual(first.afterInspect, { bindings: [], outbox: [], tasks: [] });
    assert.equal(first.firstSync.imported, 5);
    assert.equal(first.firstSync.uploaded, 0);
    assert.equal(first.firstSync.pending, 0);
    assert.equal(first.firstSync.failed, 0);
    assert.equal(first.firstSync.status, "ok");
    assert.equal(first.bindingAccount, USER);
    assert.equal(first.bindingHasSecret, false);
    assert.equal(first.bindingObserved?.version, 1);
    assert.equal(first.bindingObserved?.cursors?.["1472e9d06223"], 2);
    assert.equal(first.bindingObserved?.eligibility?.[TARGET]?.eligible, true);
    assert.equal(first.localTaskCount, 5);
    assert.notEqual(first.localListId, "inbox");
    assert.equal(first.targetTask.title, "Call electrician about outlets");
    assert.equal(first.record.seq, 1);
    assert.match(first.record.path, /^lists\/log\/[0-9a-f]{12}-0000000001\.jsonl$/);
    assert.equal(first.pendingBefore, 1);
    assert.equal(first.outboxCount, 1);
    const noPutAfterInspect = server.requests.filter((request) => request.method === "PUT").length;
    assert.equal(noPutAfterInspect, 0, "inspect and bind must not write remote files");

    const upload = await page.evaluate(async ({ endpoint, username, password, vaultId, localListId }) => {
      const { run, store, openDb, all, snapshotRows, stateFor, secretCheck, HOME } = window.__run;
      const db = await openDb("run-main");
      const outbox = await all(db, "webdavOutbox");
      const record = outbox[0];
      const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      const state = await stateFor(db, localListId);
      const acks = await all(db, "webdavAcks");
      const rowsAfterFirst = await snapshotRows(db);
      const repeat = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      const rowsAfterRepeat = await snapshotRows(db);
      let mismatchCode = null;
      try {
        await run.syncWebdavList(db, { endpoint, username: "other", password, vaultId, listId: HOME });
      } catch (error) {
        mismatchCode = error.code || error.name;
      }
      const afterMismatch = await snapshotRows(db);
      return {
        sync,
        record: { path: record.path, bytes: Array.from(record.bytes) },
        state,
        acks,
        rowsAfterFirst,
        repeat,
        rowsAfterRepeat,
        mismatchCode,
        afterMismatch,
        secret: secretCheck(rowsAfterRepeat),
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      vaultId: first.inspected.vaultId, localListId: first.localListId,
    });
    assert.equal(upload.sync.uploaded, 1);
    assert.equal(upload.sync.pending, 0);
    assert.equal(upload.sync.failed, 0);
    assert.equal(upload.sync.status, "ok");
    assert.equal(upload.acks.length, 1);
    assert.equal(upload.acks[0].path, upload.record.path);
    assert.deepEqual(Buffer.from(server.files.get(upload.record.path)), Buffer.from(upload.record.bytes));
    assert.equal(upload.state.targetTask.title, "Browser local edit");
    assert.equal(upload.state.targetTask.notes, "Local note\nsecond line");
    assert.equal(upload.state.targetSidecar.remoteTask.title, "Browser local edit");
    assert.equal(upload.state.pending.length, 0);
    assert.equal(upload.repeat.uploaded, 0);
    assert.equal(upload.repeat.pending, 0);
    assert.equal(upload.repeat.status, "ok");
    assert.deepEqual(upload.rowsAfterRepeat, upload.rowsAfterFirst, "repeat no-op does not rewrite local state");
    assert.equal(upload.mismatchCode, "account-mismatch");
    assert.deepEqual(upload.afterMismatch, upload.rowsAfterRepeat);
    assert.equal(upload.secret, false);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1);
    assert.equal(server.requests.some((request) => request.headers.authorization?.includes(PASSWORD)), false);
  } finally {
    await context.close();
    await server.close();
  }
}

async function scenarioPullAndCrdt(browser) {
  console.log("== clean pull and remote-wins CRDT after upload acknowledgement");
  const server = await startServer();
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, server.origin);
  try {
    const setup = await page.evaluate(async ({ endpoint, username, password, HOME_ID }) => {
      const { run, openDb } = window.__run;
      const db = await openDb("run-pull");
      const inspected = await run.inspectWebdavVault({ endpoint, username, password });
      const sync = await run.syncWebdavList(db, {
        endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const state = await window.__run.stateFor(db, (await window.__run.all(db, "webdavBindings"))[0].listId);
      const record = await window.__run.editTask(db, state.targetTask.id, {
        title: "Pending local low stamp",
      }, 0x01b000000000);
      return { vaultId: inspected.vaultId, localListId: state.listId, sync, recordPath: record.path };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, HOME_ID: HOME });
    assert.equal(setup.sync.status, "ok");

    const remoteLog = `${JSON.stringify({ v: 2, device: "1472e9d06223", seq: 3, count: 3 })}\n`
      + `${JSON.stringify({ k: "task", i: TARGET, f: "title", v: "Remote higher stamp", t: "200000000000-0001-1472e9d06223" })}\n`
      + `${JSON.stringify({ k: "task", i: TARGET, f: "notes", v: "Remote notes", t: "200000000000-0002-1472e9d06223" })}\n`
      + `${JSON.stringify({ k: "task", i: CLEAN, f: "title", v: "Remote clean title", t: "200000000000-0003-1472e9d06223" })}\n`;
    server.files.set("lists/log/1472e9d06223-0000000003.jsonl", Buffer.from(remoteLog));

    const result = await page.evaluate(async ({ endpoint, username, password, vaultId, localListId }) => {
      const { run, openDb, all, stateFor, HOME } = window.__run;
      const db = await openDb("run-pull");
      const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      const state = await stateFor(db, localListId);
      return {
        sync,
        targetTask: state.targetTask,
        targetSidecar: state.targetSidecar,
        cleanTask: state.cleanTask,
        cleanSidecar: state.cleanSidecar,
        pending: state.pending.length,
        outbox: await all(db, "webdavOutbox"),
      };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, vaultId: setup.vaultId, localListId: setup.localListId });

    assert.equal(result.sync.imported, 0);
    assert.equal(result.sync.uploaded, 1);
    assert.equal(result.sync.pending, 0);
    assert.equal(result.sync.failed, 0);
    assert.equal(result.sync.status, "ok");
    assert.equal(result.targetTask.title, "Remote higher stamp", "remote CRDT winner is shown after ack");
    assert.equal(result.targetTask.notes, "Remote notes");
    assert.equal(result.cleanTask.title, "Remote clean title");
    assert.equal(result.cleanTask.notes, "");
    assert.equal(result.targetSidecar.remoteTask.registers.title.stamp, "200000000000-0001-1472e9d06223");
    assert.equal(result.targetSidecar.remoteTask.registers.notes.stamp, "200000000000-0002-1472e9d06223");
    assert.equal(result.cleanSidecar.remoteTask.registers.title.stamp, "200000000000-0003-1472e9d06223");
    assert.equal(result.pending, 0);
    const remoteBytes = server.files.get(setup.recordPath);
    assert.ok(remoteBytes, "the acknowledged local batch was appended");
    assert.ok(Buffer.from(remoteBytes).toString("utf8").includes("Pending local low stamp"));
  } finally {
    await context.close();
    await server.close();
  }
}

async function scenarioLostResponseRecovery(browser) {
  console.log("== lost PUT response stays pending, exact stored slot recovers");
  const server = await startServer();
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, server.origin);
  try {
    const setup = await page.evaluate(async ({ endpoint, username, password, HOME_ID }) => {
      const { run, openDb } = window.__run;
      const db = await openDb("run-recovery");
      const inspected = await run.inspectWebdavVault({ endpoint, username, password });
      await run.syncWebdavList(db, {
        endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const binding = (await window.__run.all(db, "webdavBindings"))[0];
      const state = await window.__run.stateFor(db, binding.listId);
      const record = await window.__run.editTask(db, state.targetTask.id, {
        title: "Recovered response",
      }, 0x01b000000000);
      return { vaultId: inspected.vaultId, localListId: binding.listId, recordPath: record.path, bytes: Array.from(record.bytes) };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, HOME_ID: HOME });
    server.hooks.lost = true;

    const lost = await page.evaluate(async ({ endpoint, username, password, vaultId, localListId }) => {
      const { run, openDb, stateFor, all, HOME } = window.__run;
      const db = await openDb("run-recovery");
      const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      const state = await stateFor(db, localListId);
      return { sync, pending: state.pending.length, acks: (await all(db, "webdavAcks")).length };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, vaultId: setup.vaultId, localListId: setup.localListId });
    assert.equal(lost.sync.uploaded, 0);
    assert.equal(lost.sync.pending, 1);
    assert.equal(lost.sync.failed, 0);
    assert.match(lost.sync.status, /^pending:lost-response$/);
    assert.equal(lost.pending, 1);
    assert.equal(lost.acks, 0);
    assert.deepEqual(Buffer.from(server.files.get(setup.recordPath)), Buffer.from(setup.bytes));

    const retry = await page.evaluate(async ({ endpoint, username, password, vaultId, localListId }) => {
      const { run, openDb, stateFor, all, HOME } = window.__run;
      const db = await openDb("run-recovery");
      const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      const state = await stateFor(db, localListId);
      return { sync, pending: state.pending.length, acks: (await all(db, "webdavAcks")).length };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, vaultId: setup.vaultId, localListId: setup.localListId });
    assert.equal(retry.sync.uploaded, 1);
    assert.equal(retry.sync.pending, 0);
    assert.equal(retry.sync.failed, 0);
    assert.equal(retry.sync.status, "ok");
    assert.equal(retry.pending, 0);
    assert.equal(retry.acks, 1);
  } finally {
    await context.close();
    await server.close();
  }
}

async function scenarioZeroCapacity(browser) {
  console.log("== zero fresh append capacity refuses new file, allows exact stored recovery");
  const zeroLog = (seq) => Buffer.from(
    `{"v":2,"device":"aaaaaaaaaaaa","seq":${seq},"count":0}\n`,
  );
  {
    const server = await startServer();
    const context = await browser.newContext();
    const page = await context.newPage();
    await setupPage(page, server.origin);
    try {
      const setup = await page.evaluate(async ({ endpoint, username, password, HOME_ID }) => {
        const { run, openDb } = window.__run;
        const db = await openDb("run-capacity-refuse");
        const inspected = await run.inspectWebdavVault({ endpoint, username, password });
        await run.syncWebdavList(db, {
          endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
        });
        const binding = (await window.__run.all(db, "webdavBindings"))[0];
        const state = await window.__run.stateFor(db, binding.listId);
        const record = await window.__run.editTask(db, state.targetTask.id, {
          title: "Capacity boundary",
        }, 0x01b000000000);
        return { vaultId: inspected.vaultId, localListId: binding.listId, recordPath: record.path };
      }, { endpoint: server.endpoint, username: USER, password: PASSWORD, HOME_ID: HOME });
      for (let seq = 1; seq <= 509; seq += 1) {
        server.files.set(`lists/log/aaaaaaaaaaaa-${String(seq).padStart(10, "0")}.jsonl`, zeroLog(seq));
      }
      const refused = await page.evaluate(async ({ endpoint, username, password, vaultId, localListId }) => {
        const { run, openDb, stateFor, all, HOME } = window.__run;
        const db = await openDb("run-capacity-refuse");
        const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
        const state = await stateFor(db, localListId);
        return { sync, pending: state.pending.length, acks: (await all(db, "webdavAcks")).length };
      }, { endpoint: server.endpoint, username: USER, password: PASSWORD, vaultId: setup.vaultId, localListId: setup.localListId });
      assert.equal(refused.sync.uploaded, 0);
      assert.equal(refused.sync.pending, 1);
      assert.equal(refused.sync.failed, 1);
      assert.equal(refused.sync.status, "refused:append-capacity");
      assert.equal(refused.pending, 1);
      assert.equal(refused.acks, 0);
      assert.equal(server.files.has(setup.recordPath), false);
      assert.equal(server.requests.filter((request) => request.method === "PUT").length, 0);
    } finally {
      await context.close();
      await server.close();
    }
  }
  {
    const server = await startServer();
    const context = await browser.newContext();
    const page = await context.newPage();
    await setupPage(page, server.origin);
    try {
      const setup = await page.evaluate(async ({ endpoint, username, password, HOME_ID }) => {
        const { run, openDb } = window.__run;
        const db = await openDb("run-capacity-recover");
        const inspected = await run.inspectWebdavVault({ endpoint, username, password });
        await run.syncWebdavList(db, {
          endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
        });
        const binding = (await window.__run.all(db, "webdavBindings"))[0];
        const state = await window.__run.stateFor(db, binding.listId);
        const record = await window.__run.editTask(db, state.targetTask.id, {
          title: "Capacity recovery",
        }, 0x01b000000000);
        return { vaultId: inspected.vaultId, localListId: binding.listId, recordPath: record.path, bytes: Array.from(record.bytes) };
      }, { endpoint: server.endpoint, username: USER, password: PASSWORD, HOME_ID: HOME });
      for (let seq = 1; seq <= 508; seq += 1) {
        server.files.set(`lists/log/aaaaaaaaaaaa-${String(seq).padStart(10, "0")}.jsonl`, zeroLog(seq));
      }
      server.files.set(setup.recordPath, Buffer.from(setup.bytes));
      const recovered = await page.evaluate(async ({ endpoint, username, password, vaultId, localListId }) => {
        const { run, openDb, stateFor, all, HOME } = window.__run;
        const db = await openDb("run-capacity-recover");
        const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
        const state = await stateFor(db, localListId);
        return { sync, pending: state.pending.length, acks: (await all(db, "webdavAcks")).length };
      }, { endpoint: server.endpoint, username: USER, password: PASSWORD, vaultId: setup.vaultId, localListId: setup.localListId });
      assert.equal(recovered.sync.uploaded, 1);
      assert.equal(recovered.sync.pending, 0);
      assert.equal(recovered.sync.failed, 0);
      assert.equal(recovered.sync.status, "ok");
      assert.equal(recovered.pending, 0);
      assert.equal(recovered.acks, 1);
    } finally {
      await context.close();
      await server.close();
    }
  }
}

async function scenarioRollback(browser) {
  console.log("== older remote inventory rollback rejected without reverting local or pending state");
  const server = await startServer();
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, server.origin);
  try {
    const setup = await page.evaluate(async ({ endpoint, username, password, HOME_ID }) => {
      const { run, openDb, stateFor, all } = window.__run;
      const db = await openDb("run-rollback");
      const inspected = await run.inspectWebdavVault({ endpoint, username, password });
      await run.syncWebdavList(db, {
        endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const binding = (await all(db, "webdavBindings"))[0];
      const state = await stateFor(db, binding.listId);
      return { vaultId: inspected.vaultId, localListId: binding.listId, taskId: state.targetTask.id };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, HOME_ID: HOME });
    const remoteLog = `${JSON.stringify({ v: 2, device: "1472e9d06223", seq: 3, count: 1 })}\n`
      + `${JSON.stringify({ k: "task", i: TARGET, f: "title", v: "Remote observed", t: "200000000000-0001-1472e9d06223" })}\n`;
    server.files.set("lists/log/1472e9d06223-0000000003.jsonl", Buffer.from(remoteLog));
    const pulled = await page.evaluate(async ({ endpoint, username, password, vaultId, localListId }) => {
      const { run, openDb, stateFor, HOME } = window.__run;
      const db = await openDb("run-rollback");
      const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      const state = await stateFor(db, localListId);
      return { sync, title: state.targetTask.title };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, vaultId: setup.vaultId, localListId: setup.localListId });
    assert.equal(pulled.sync.status, "ok");
    assert.equal(pulled.title, "Remote observed");

    const pending = await page.evaluate(async ({ taskId }) => {
      const { openDb, editTask, all } = window.__run;
      const db = await openDb("run-rollback");
      const record = await editTask(db, taskId, { title: "Pending kept" }, 0x01b000000000);
      const outbox = await all(db, "webdavOutbox");
      return { path: record.path, outbox: outbox.length };
    }, { taskId: setup.taskId });
    assert.equal(pending.outbox, 1);

    server.files.delete("lists/log/1472e9d06223-0000000003.jsonl");
    const result = await page.evaluate(async ({ endpoint, username, password, vaultId, localListId }) => {
      const { run, openDb, stateFor, all, HOME } = window.__run;
      const db = await openDb("run-rollback");
      let errorCode = null;
      try {
        await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      } catch (error) {
        errorCode = error.code || error.name;
      }
      const state = await stateFor(db, localListId);
      return {
        errorCode, title: state.targetTask.title, pending: state.pending.length,
        acks: (await all(db, "webdavAcks")).length,
      };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, vaultId: setup.vaultId, localListId: setup.localListId });
    assert.equal(result.errorCode, "rollback");
    assert.equal(result.title, "Pending kept");
    assert.equal(result.pending, 1);
    assert.equal(result.acks, 0);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 0);
  } finally {
    await context.close();
    await server.close();
  }
}

async function scenarioInactive(browser) {
  console.log("== missing/moved/purged sidecars become inactive while local tasks/data remain");
  const server = await startServer();
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, server.origin);
  try {
    const setup = await page.evaluate(async ({ endpoint, username, password, HOME_ID }) => {
      const { run, openDb, all } = window.__run;
      const db = await openDb("run-inactive");
      const inspected = await run.inspectWebdavVault({ endpoint, username, password });
      await run.syncWebdavList(db, {
        endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const binding = (await all(db, "webdavBindings"))[0];
      const state = await window.__run.stateFor(db, binding.listId);
      return {
        vaultId: inspected.vaultId, localListId: binding.listId,
        targetTaskId: state.targetTask.id, cleanTaskId: state.cleanTask.id,
        targetTitle: state.targetTask.title, cleanTitle: state.cleanTask.title,
        listId: binding.listId,
      };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, HOME_ID: HOME });
    const remoteLog = `${JSON.stringify({ v: 2, device: "1472e9d06223", seq: 3, count: 2 })}\n`
      + `${JSON.stringify({ k: "task", i: TARGET, f: "deleted", v: true, t: "200000000000-0001-1472e9d06223" })}\n`
      + `${JSON.stringify({ k: "task", i: CLEAN, f: "list", v: "inbox", t: "200000000000-0002-1472e9d06223" })}\n`;
    server.files.set("lists/log/1472e9d06223-0000000003.jsonl", Buffer.from(remoteLog));
    const result = await page.evaluate(async ({ endpoint, username, password, vaultId, localListId, targetTaskId, cleanTaskId }) => {
      const { run, store, openDb, stateFor, all, HOME } = window.__run;
      const db = await openDb("run-inactive");
      const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      const state = await stateFor(db, localListId);
      const errors = {};
      const tryEdit = async (name, taskId, title) => {
        try {
          await window.__run.editTask(db, taskId, { title }, 0x01b000000000);
          errors[name] = null;
        } catch (error) { errors[name] = error.code || error.name; }
      };
      await tryEdit("target", targetTaskId, "Blocked target");
      await tryEdit("clean", cleanTaskId, "Blocked clean");
      return {
        sync,
        targetInactive: state.targetSidecar.inactive === true,
        cleanInactive: state.cleanSidecar.inactive === true,
        targetTask: state.targetTask,
        cleanTask: state.cleanTask,
        errors,
        outbox: (await all(db, "webdavOutbox")).length,
        pending: state.pending.length,
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      vaultId: setup.vaultId, localListId: setup.localListId,
      targetTaskId: setup.targetTaskId, cleanTaskId: setup.cleanTaskId,
    });
    assert.equal(result.sync.status, "ok");
    assert.equal(result.targetInactive, true);
    assert.equal(result.cleanInactive, true);
    assert.equal(result.targetTask.id, setup.targetTaskId);
    assert.equal(result.targetTask.title, setup.targetTitle);
    assert.equal(result.cleanTask.id, setup.cleanTaskId);
    assert.equal(result.cleanTask.title, setup.cleanTitle);
    assert.deepEqual(result.errors, { target: "inactive-task", clean: "inactive-task" });
    assert.equal(result.outbox, 0);
    assert.equal(result.pending, 0);
  } finally {
    await context.close();
    await server.close();
  }
}

async function scenarioNewerRevision(browser) {
  console.log("== revisions queued after pass start stay pending");
  const server = await startServer();
  const context = await browser.newContext();
  const pageA = await context.newPage();
  const pageB = await context.newPage();
  await setupPage(pageA, server.origin);
  await setupPage(pageB, server.origin);
  try {
    const setup = await pageA.evaluate(async ({ endpoint, username, password, HOME_ID }) => {
      const { run, openDb, stateFor, all, editTask } = window.__run;
      const db = await openDb("run-newer");
      const inspected = await run.inspectWebdavVault({ endpoint, username, password });
      await run.syncWebdavList(db, {
        endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const binding = (await all(db, "webdavBindings"))[0];
      const state = await stateFor(db, binding.listId);
      const first = await editTask(db, state.targetTask.id, { title: "First revision" }, 0x01b000000000);
      return {
        vaultId: inspected.vaultId, localListId: binding.listId,
        taskId: state.targetTask.id, firstPath: first.path,
      };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, HOME_ID: HOME });
    let releasePut;
    const putSeen = new Promise((resolve) => {
      server.hooks.beforePut = async () => {
        resolve();
        await new Promise((done) => { releasePut = done; });
      };
    });
    const syncPromise = pageA.evaluate(async ({ endpoint, username, password, vaultId, localListId }) => {
      const { run, openDb, stateFor, HOME } = window.__run;
      const db = await openDb("run-newer");
      const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      const state = await stateFor(db, localListId);
      return {
        sync, pending: state.pending.length,
        pendingSeq: state.pending.map((record) => record.seq),
        title: state.targetTask.title,
      };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, vaultId: setup.vaultId, localListId: setup.localListId });
    await putSeen;
    const busy = await pageB.evaluate(async ({ endpoint, username, password, vaultId }) => {
      const { run, openDb, HOME } = window.__run;
      const db = await openDb("run-newer");
      try {
        await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
        return { code: null, message: null };
      } catch (error) {
        return { code: error.code || error.name, message: error.message };
      }
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, vaultId: setup.vaultId });
    assert.equal(busy.code, "locks-busy");
    assert.match(busy.message, /retry|confirm/i);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1);
    const second = await pageB.evaluate(async ({ taskId }) => {
      const { openDb, editTask, store } = window.__run;
      const db = await openDb("run-newer");
      const record = await editTask(db, taskId, { title: "Second revision" }, 0x01b000000001);
      const bindings = await window.__run.all(db, "webdavBindings");
      const pending = await store.listPendingWebdavBatches(db, bindings[0].listId);
      return { seq: record.seq, path: record.path, pending: pending.length };
    }, { taskId: setup.taskId });
    assert.equal(second.seq, 2);
    assert.equal(second.pending, 2);
    releasePut();
    const firstResult = await syncPromise;
    assert.equal(firstResult.sync.uploaded, 1);
    assert.equal(firstResult.sync.pending, 1);
    assert.equal(firstResult.sync.failed, 0);
    assert.equal(firstResult.sync.status, "newer-revision");
    assert.deepEqual(firstResult.pendingSeq, [2]);
    assert.equal(firstResult.title, "Second revision");
    assert.equal(server.files.has(setup.firstPath), true);
    assert.equal(server.files.has(second.path), false);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1);

    server.hooks.beforePut = null;
    const later = await pageA.evaluate(async ({ endpoint, username, password, vaultId, localListId }) => {
      const { run, openDb, stateFor, all, HOME } = window.__run;
      const db = await openDb("run-newer");
      const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      const state = await stateFor(db, localListId);
      return { sync, pending: state.pending.length, title: state.targetTask.title, acks: (await all(db, "webdavAcks")).length };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, vaultId: setup.vaultId, localListId: setup.localListId });
    assert.equal(later.sync.uploaded, 1);
    assert.equal(later.sync.pending, 0);
    assert.equal(later.sync.status, "ok");
    assert.equal(later.pending, 0);
    assert.equal(later.title, "Second revision");
    assert.equal(later.acks, 2);
  } finally {
    await context.close();
    await server.close();
  }
}

async function scenarioReplayAck(browser) {
  console.log("== acknowledged-but-unapplied local merge is replayed exactly on restart");
  const server = await startServer();
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, server.origin);
  try {
    const setup = await page.evaluate(async ({ endpoint, username, password, HOME_ID }) => {
      const { run, openDb, stateFor, all, editTask } = window.__run;
      const db = await openDb("run-replay");
      const inspected = await run.inspectWebdavVault({ endpoint, username, password });
      await run.syncWebdavList(db, {
        endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const binding = (await all(db, "webdavBindings"))[0];
      const state = await stateFor(db, binding.listId);
      const record = await editTask(db, state.targetTask.id, { title: "Stale local losing" }, 0x01b000000000);
      return {
        vaultId: inspected.vaultId, localListId: binding.listId, taskId: state.targetTask.id,
        path: record.path, device: record.device, seq: record.seq, bytes: Array.from(record.bytes),
      };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, HOME_ID: HOME });
    const remoteLog = `${JSON.stringify({ v: 2, device: "1472e9d06223", seq: 3, count: 1 })}\n`
      + `${JSON.stringify({ k: "task", i: TARGET, f: "title", v: "Remote winner after ack", t: "200000000000-0001-1472e9d06223" })}\n`;
    server.files.set("lists/log/1472e9d06223-0000000003.jsonl", Buffer.from(remoteLog));
    server.files.set(setup.path, Buffer.from(setup.bytes));
    const result = await page.evaluate(async ({ endpoint, username, password, vaultId, localListId, taskId, path, device, seq, bytes }) => {
      const { run, store, openDb, stateFor, all, HOME } = window.__run;
      const db = await openDb("run-replay");
      const ack = await store.acknowledgeWebdavBatch(db, {
        listId: localListId, path, device, seq, bytes: new Uint8Array(bytes),
      });
      const bindingBefore = (await all(db, "webdavBindings"))[0];
      const beforeTitle = (await all(db, "tasks")).find((task) => task.id === taskId).title;
      const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      const state = await stateFor(db, localListId);
      const bindingAfter = (await all(db, "webdavBindings"))[0];
      return {
        ack, bindingMergedBefore: bindingBefore.mergedSeq ?? null,
        bindingMergedAfter: bindingAfter.mergedSeq,
        beforeTitle, sync,
        title: state.targetTask.title,
        sidecarTitle: state.targetSidecar.remoteTask.title,
        sidecarStamp: state.targetSidecar.remoteTask.registers.title.stamp,
        pending: state.pending.length,
        acks: (await all(db, "webdavAcks")).length,
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      vaultId: setup.vaultId, localListId: setup.localListId, taskId: setup.taskId,
      path: setup.path, device: setup.device, seq: setup.seq, bytes: setup.bytes,
    });
    assert.equal(result.ack.acknowledged, true);
    assert.equal(result.bindingMergedBefore, null);
    assert.equal(result.beforeTitle, "Stale local losing");
    assert.equal(result.sync.uploaded, 0);
    assert.equal(result.sync.pending, 0);
    assert.equal(result.sync.failed, 0);
    assert.equal(result.sync.status, "ok");
    assert.equal(result.title, "Remote winner after ack");
    assert.equal(result.sidecarTitle, "Remote winner after ack");
    assert.equal(result.sidecarStamp, "200000000000-0001-1472e9d06223");
    assert.equal(result.bindingMergedAfter, 1);
    assert.equal(result.pending, 0);
    assert.equal(result.acks, 1);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 0);
  } finally {
    await context.close();
    await server.close();
  }
}

async function scenarioBetweenBatchPurge(browser) {
  console.log("== between-batch purge inactivates sidecars before the next queued batch");
  const server = await startServer();
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, server.origin);
  try {
    const setup = await page.evaluate(async ({ endpoint, username, password, HOME_ID }) => {
      const { run, openDb, stateFor, all, editTask } = window.__run;
      const db = await openDb("run-between");
      const inspected = await run.inspectWebdavVault({ endpoint, username, password });
      await run.syncWebdavList(db, {
        endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const binding = (await all(db, "webdavBindings"))[0];
      const state = await stateFor(db, binding.listId);
      const first = await editTask(db, state.targetTask.id, { title: "First batch" }, 0x01b000000000);
      const second = await editTask(db, state.cleanTask.id, { title: "Second batch" }, 0x01b000000001);
      return {
        vaultId: inspected.vaultId, localListId: binding.listId,
        targetTaskId: state.targetTask.id, cleanTaskId: state.cleanTask.id,
        firstPath: first.path, secondPath: second.path,
      };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, HOME_ID: HOME });
    let releasePut;
    const putSeen = new Promise((resolve) => {
      server.hooks.beforePut = async () => {
        resolve();
        await new Promise((done) => { releasePut = done; });
      };
    });
    const syncPromise = page.evaluate(async ({ endpoint, username, password, vaultId, localListId }) => {
      const { run, openDb, stateFor, all, HOME } = window.__run;
      const db = await openDb("run-between");
      const sync = await run.syncWebdavList(db, { endpoint, username, password, vaultId, listId: HOME });
      const state = await stateFor(db, localListId);
      return {
        sync,
        targetInactive: state.targetSidecar.inactive === true,
        cleanInactive: state.cleanSidecar.inactive === true,
        cleanTaskTitle: state.cleanTask.title,
        pending: state.pending.length,
        acks: (await all(db, "webdavAcks")).length,
      };
    }, { endpoint: server.endpoint, username: USER, password: PASSWORD, vaultId: setup.vaultId, localListId: setup.localListId });
    await putSeen;
    const remoteLog = `${JSON.stringify({ v: 2, device: "1472e9d06223", seq: 3, count: 1 })}\n`
      + `${JSON.stringify({ k: "task", i: CLEAN, f: "deleted", v: true, t: "200000000000-0001-1472e9d06223" })}\n`;
    server.files.set("lists/log/1472e9d06223-0000000003.jsonl", Buffer.from(remoteLog));
    releasePut();
    const firstResult = await syncPromise;
    assert.equal(firstResult.sync.uploaded, 1);
    assert.equal(firstResult.sync.pending, 1);
    assert.equal(firstResult.sync.failed, 1);
    assert.equal(firstResult.sync.status, "refused:eligibility-changed");
    assert.equal(firstResult.targetInactive, false);
    assert.equal(firstResult.cleanInactive, true);
    assert.equal(firstResult.cleanTaskTitle, "Second batch");
    assert.equal(firstResult.pending, 1);
    assert.equal(firstResult.acks, 1);
    assert.equal(server.files.has(setup.firstPath), true);
    assert.equal(server.files.has(setup.secondPath), false);

    const editAttempt = await page.evaluate(async ({ cleanTaskId }) => {
      const { openDb, editTask, all } = window.__run;
      const db = await openDb("run-between");
      let errorCode = null;
      try {
        await editTask(db, cleanTaskId, { title: "Should be blocked" }, 0x01b000000002);
      } catch (error) {
        errorCode = error.code || error.name;
      }
      return { errorCode, outbox: (await all(db, "webdavOutbox")).length };
    }, { cleanTaskId: setup.cleanTaskId });
    assert.equal(editAttempt.errorCode, "inactive-task");
    assert.equal(editAttempt.outbox, 2);
  } finally {
    await context.close();
    await server.close();
  }
}

async function main() {
  const browser = await chromium.launch({
    executablePath: chromiumPath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    await scenarioMain(browser);
    await scenarioPullAndCrdt(browser);
    await scenarioLostResponseRecovery(browser);
    await scenarioZeroCapacity(browser);
    await scenarioRollback(browser);
    await scenarioInactive(browser);
    await scenarioNewerRevision(browser);
    await scenarioReplayAck(browser);
    await scenarioBetweenBatchPurge(browser);
    assert.deepEqual(pageErrors, []);
    console.log("ALL WEBDAV RUN CHECKS PASSED");
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
