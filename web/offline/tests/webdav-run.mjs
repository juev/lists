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
import { unlockSealedVault, sealedLength, rewrapDataKey, wrapDataKey, generateDataKey } from "../webdav-seal.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const FIXTURE_VAULT = path.join(__dirname, "fixtures", "webdav", "vault");
const ENCRYPTED_VAULT = path.join(__dirname, "fixtures", "webdav-encrypted", "vault");
const FIXTURE_PASS = "browser-encrypted-fixture-passphrase";
const ENCRYPTED_PASS = `${FIXTURE_PASS} 🧪`;
const ENCRYPTED_ID = "01a2a4ce-fed9-731a-bbfb-12f5700d4ca4";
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

function loadVaultFiles(root = FIXTURE_VAULT) {
  const files = new Map();
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, nextRel);
      else files.set(nextRel, fs.readFileSync(full));
    }
  };
  walk(root, "");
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

async function startServer(fixtureRoot = FIXTURE_VAULT) {
  const files = loadVaultFiles(fixtureRoot);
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

async function scenarioEncryptedFailureRetry(browser) {
  console.log("== format-4 encrypted queue, exact wire persistence, failure/reload retry and fail-closed header/format changes");
  const server = await startServer(ENCRYPTED_VAULT);
  const fixtureHeader = JSON.parse(server.files.get("lists/vault.json"));
  const next = await (await unlockSealedVault(FIXTURE_PASS, fixtureHeader.vault, fixtureHeader)).rewrap(ENCRYPTED_PASS);
  server.files.set("lists/vault.json", Buffer.from(JSON.stringify({ ...fixtureHeader, ...next.wrapped })));
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, server.origin);
  try {
    const setup = await page.evaluate(async ({
      endpoint, username, password, passphrase, HOME_ID, ENCRYPTED_VAULT_ID,
    }) => {
      const { run, store, openDb, all, stateFor, editTask, TARGET } = window.__run;
      const db = await openDb("run-encrypted");
      const captures = async (fn) => {
        try { return { ok: await fn(), code: null }; }
        catch (error) { return { ok: null, code: error?.code || error?.name || "error" }; }
      };
      const noPass = await captures(() => run.inspectWebdavVault({
        endpoint, username, password,
      }));
      const wrongPass = await captures(() => run.inspectWebdavVault({
        endpoint, username, password, passphrase: "wrong fixture passphrase",
      }));
      const inspected = await run.inspectWebdavVault({
        endpoint, username, password, passphrase,
      });
      const mismatchInspect = await captures(() => run.inspectWebdavVault({
        endpoint, username, password, passphrase, vaultId: ENCRYPTED_VAULT_ID,
      }));
      const firstSync = await run.syncWebdavList(db, {
        endpoint, username, password, passphrase, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const binding = (await all(db, "webdavBindings"))[0];
      const state = await stateFor(db, binding.listId);
      const record = await editTask(db, state.targetTask.id, {
        title: "Encrypted queued edit",
        notes: "queued before unlock",
      }, 0x01b000000000);
      const pendingBefore = (await store.listPendingWebdavBatches(db, binding.listId)).length;
      const rowsBefore = await all(db, "webdavOutbox");
      const wrongSync = await captures(() => run.syncWebdavList(db, {
        endpoint, username, password, passphrase: "wrong fixture passphrase 🧪",
        vaultId: inspected.vaultId, listId: HOME_ID,
      }));
      const missingSync = await captures(() => run.syncWebdavList(db, {
        endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
      }));
      const pendingAfterFailures = (await store.listPendingWebdavBatches(db, binding.listId)).length;
      const outboxAfterFailures = await all(db, "webdavOutbox");
      return {
        noPassCode: noPass.code,
        wrongPassCode: wrongPass.code,
        inspected,
        mismatchInspectCode: mismatchInspect.code,
        firstSync,
        binding: {
          format: binding.format, headerFingerprint: binding.headerFingerprint,
          vaultId: binding.vaultId, account: binding.account,
          hasPassphrase: JSON.stringify(binding).includes(passphrase),
        },
        listId: binding.listId,
        targetTaskId: state.targetTask.id,
        record: {
          path: record.path, format: record.format, headerFingerprint: record.headerFingerprint,
          bytes: Array.from(record.bytes), hasWire: record.wireBytes !== undefined,
        },
        pendingBefore,
        rowsBeforeHasPassphrase: JSON.stringify(rowsBefore).includes(passphrase),
        wrongSync, missingSync, pendingAfterFailures,
        outboxAfterFailures: outboxAfterFailures.map((row) => ({
          wire: row.wireBytes !== undefined, format: row.format,
        })),
        TARGET,
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: ENCRYPTED_PASS, HOME_ID: HOME, ENCRYPTED_VAULT_ID: ENCRYPTED_ID,
    });
    assert.equal(setup.noPassCode, "encrypted-vault");
    assert.equal(setup.wrongPassCode, "wrong-passphrase");
    assert.equal(setup.inspected.vaultId, ENCRYPTED_ID);
    assert.equal(setup.inspected.format, 4);
    assert.equal(setup.inspected.lists.some((item) => item.id === HOME), true);
    assert.equal(setup.firstSync.imported, setup.inspected.lists.find((item) => item.id === HOME).eligibleCount);
    assert.equal(setup.firstSync.uploaded, 0);
    assert.equal(setup.firstSync.status, "ok");
    assert.equal(setup.binding.format, 4);
    assert.match(setup.binding.headerFingerprint, /^[0-9a-f]{64}$/);
    assert.equal(setup.binding.hasPassphrase, false);
    assert.equal(setup.record.format, 4);
    assert.equal(setup.record.headerFingerprint, setup.binding.headerFingerprint);
    assert.equal(setup.record.hasWire, false, "edit queues plaintext atomically before unlock");
    assert.equal(setup.pendingBefore, 1);
    assert.equal(setup.rowsBeforeHasPassphrase, false);
    assert.equal(setup.wrongSync.code, "wrong-passphrase");
    assert.equal(setup.missingSync.code, "encrypted-vault");
    assert.equal(setup.pendingAfterFailures, 1);
    assert.deepEqual(setup.outboxAfterFailures, [{ wire: false, format: 4 }]);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 0);

    // Lost PUT response: local exact wire is persisted before sending and the
    // pending batch survives without being acknowledged.
    server.hooks.lost = true;
    const lost = await page.evaluate(async ({ endpoint, username, password, passphrase, vaultId, listId, HOME_ID }) => {
      const { run, store, openDb, all, stateFor } = window.__run;
      const db = await openDb("run-encrypted");
      const sync = await run.syncWebdavList(db, {
        endpoint, username, password, passphrase, vaultId, listId: HOME_ID,
      });
      const state = await stateFor(db, listId);
      const outbox = await all(db, "webdavOutbox");
      const record = outbox.find((row) => row.seq === 1);
      const acks = await all(db, "webdavAcks");
      const snapshot = JSON.stringify({ outbox, bindings: await all(db, "webdavBindings") });
      return {
        sync, pending: state.pending.length, acks: acks.length,
        wire: Array.from(record.wireBytes ?? []),
        plain: Array.from(record.bytes),
        hasPassphrase: snapshot.includes(passphrase),
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: ENCRYPTED_PASS, vaultId: ENCRYPTED_ID,
      listId: setup.listId, HOME_ID: HOME,
    });
    assert.equal(lost.sync.uploaded, 0);
    assert.equal(lost.sync.pending, 1);
    assert.equal(lost.sync.failed, 0);
    assert.equal(lost.sync.status, "pending:lost-response");
    assert.equal(lost.pending, 1);
    assert.equal(lost.acks, 0);
    assert.equal(lost.hasPassphrase, false);
    assert.equal(lost.wire.length, sealedLength(lost.plain.length));
    const storedAfterLost = server.files.get(setup.record.path);
    assert.ok(storedAfterLost);
    assert.equal(storedAfterLost.subarray(0, 4).toString("latin1"), "LSE1");
    assert.deepEqual(Buffer.from(lost.wire), storedAfterLost);
    assert.equal(Buffer.from(storedAfterLost).toString("utf8").includes("Encrypted queued edit"), false);
    const fixtureHeader = JSON.parse(server.files.get("lists/vault.json").toString("utf8"));
    const sealContext = await unlockSealedVault(ENCRYPTED_PASS, ENCRYPTED_ID, fixtureHeader);
    assert.deepEqual(Buffer.from(sealContext.open(setup.record.path, new Uint8Array(storedAfterLost))),
      Buffer.from(lost.plain));
    assert.equal(sealContext.open("lists/log/other.jsonl", new Uint8Array(storedAfterLost)), null);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1);

    // Reload and retry: the exact persisted ciphertext is sent again, 412 is
    // accepted only after exact readback, and the pending batch acknowledges.
    await setupPage(page, server.origin);
    const retry = await page.evaluate(async ({ endpoint, username, password, passphrase, vaultId, listId, HOME_ID }) => {
      const { run, openDb, stateFor, all } = window.__run;
      const db = await openDb("run-encrypted");
      const sync = await run.syncWebdavList(db, {
        endpoint, username, password, passphrase, vaultId, listId: HOME_ID,
      });
      const state = await stateFor(db, listId);
      const outbox = await all(db, "webdavOutbox");
      const record = outbox.find((row) => row.seq === 1);
      const acks = await all(db, "webdavAcks");
      const snapshot = JSON.stringify({ outbox, acks, bindings: await all(db, "webdavBindings") });
      return {
        sync, pending: state.pending.length, acks: acks.length,
        title: state.targetTask.title, notes: state.targetTask.notes,
        sidecarTitle: state.targetSidecar.remoteTask.title,
        wire: Array.from(record.wireBytes ?? []),
        hasPassphrase: snapshot.includes(passphrase),
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: ENCRYPTED_PASS, vaultId: ENCRYPTED_ID,
      listId: setup.listId, HOME_ID: HOME,
    });
    assert.equal(retry.sync.uploaded, 1);
    assert.equal(retry.sync.pending, 0);
    assert.equal(retry.sync.failed, 0);
    assert.equal(retry.sync.status, "ok");
    assert.equal(retry.pending, 0);
    assert.equal(retry.acks, 1);
    assert.equal(retry.title, "Encrypted queued edit");
    assert.equal(retry.notes, "queued before unlock");
    assert.equal(retry.sidecarTitle, "Encrypted queued edit");
    assert.equal(retry.hasPassphrase, false);
    assert.deepEqual(Buffer.from(retry.wire), storedAfterLost);
    const puts = server.requests.filter((request) => request.method === "PUT");
    assert.equal(puts.length, 2);
    assert.deepEqual(puts[0].body, puts[1].body, "retry sends byte-identical persisted ciphertext");
    assert.deepEqual(puts[1].body, storedAfterLost);
    assert.deepEqual(server.files.get(setup.record.path), storedAfterLost, "412 never overwrites stored ciphertext");

    // Rewrapped header (new salt/nonce/key over the same passphrase/data key)
    // changes the fingerprint: stop before PUT and keep the new pending edit.
    const headerText = server.files.get("lists/vault.json").toString("utf8");
    const headerValue = JSON.parse(headerText);
    const rewrapped = await rewrapDataKey(ENCRYPTED_PASS, ENCRYPTED_PASS, ENCRYPTED_ID, {
      salt: headerValue.salt, nonce: headerValue.nonce, key: headerValue.key,
    });
    const queued = await page.evaluate(async ({ taskId }) => {
      const { openDb, editTask, stateFor, all, store } = window.__run;
      const db = await openDb("run-encrypted");
      const record = await editTask(db, taskId, { title: "Encrypted after rewrap" }, 0x01b000000001);
      const bindings = await all(db, "webdavBindings");
      const state = await stateFor(db, bindings[0].listId);
      return {
        path: record.path, seq: record.seq, hasWire: record.wireBytes !== undefined,
        pending: state.pending.length,
        stored: (await store.listPendingWebdavBatches(db, bindings[0].listId)).map((row) => row.seq),
      };
    }, { taskId: setup.targetTaskId });
    assert.equal(queued.seq, 2);
    assert.equal(queued.hasWire, false);
    assert.deepEqual(queued.stored, [2]);
    const plainHeader = Buffer.from(headerText);
    server.files.set("lists/vault.json", Buffer.from(JSON.stringify({
      format: 4, vault: ENCRYPTED_ID,
      salt: rewrapped.wrapped.salt, nonce: rewrapped.wrapped.nonce, key: rewrapped.wrapped.key,
    })));
    const changedHeader = await page.evaluate(async ({ endpoint, username, password, passphrase, vaultId, listId, HOME_ID }) => {
      const { run, openDb, stateFor } = window.__run;
      const db = await openDb("run-encrypted");
      let code = null;
      try {
        await run.syncWebdavList(db, {
          endpoint, username, password, passphrase, vaultId, listId: HOME_ID,
        });
      } catch (error) { code = error?.code || error?.name; }
      const state = await stateFor(db, listId);
      return { code, pending: state.pending.length, pendingSeqs: state.pending.map((row) => row.seq) };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: ENCRYPTED_PASS, vaultId: ENCRYPTED_ID,
      listId: setup.listId, HOME_ID: HOME,
    });
    assert.equal(changedHeader.code, "vault-changed");
    assert.equal(changedHeader.pending, 1);
    assert.deepEqual(changedHeader.pendingSeqs, [2]);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 2);

    // A plaintext downgrade header for the same vault id is refused, never
    // accepted as equivalent, and still leaves pending edits intact.
    server.files.set("lists/vault.json", Buffer.from(JSON.stringify({
      format: 2, vault: ENCRYPTED_ID,
    })));
    const downgraded = await page.evaluate(async ({ endpoint, username, password, passphrase, vaultId, listId, HOME_ID }) => {
      const { run, openDb, stateFor } = window.__run;
      const db = await openDb("run-encrypted");
      let code = null;
      try {
        await run.syncWebdavList(db, {
          endpoint, username, password, passphrase, vaultId, listId: HOME_ID,
        });
      } catch (error) { code = error?.code || error?.name; }
      const state = await stateFor(db, listId);
      return { code, pending: state.pending.length, pendingSeqs: state.pending.map((row) => row.seq) };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: ENCRYPTED_PASS, vaultId: ENCRYPTED_ID,
      listId: setup.listId, HOME_ID: HOME,
    });
    assert.ok(["vault-changed", "corrupt-batch"].includes(downgraded.code),
      `plaintext downgrade must fail closed, got ${downgraded.code}`);
    assert.equal(downgraded.pending, 1);
    assert.deepEqual(downgraded.pendingSeqs, [2]);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 2);

    // Restore the header; an outbox format/kind mismatch still fails closed
    // before sealing or sending, and restoring it lets the queued edit upload.
    server.files.set("lists/vault.json", plainHeader);
    const tampered = await page.evaluate(async ({ listId }) => {
      const { openDb, all, request, txDone } = window.__run;
      const db = await openDb("run-encrypted");
      const outbox = await all(db, "webdavOutbox");
      const record = outbox.find((row) => row.seq === 2);
      const tx = db.transaction("webdavOutbox", "readwrite");
      const done = txDone(tx);
      tx.objectStore("webdavOutbox").put({
        ...record,
        bytes: new TextEncoder().encode(new TextDecoder().decode(record.bytes).replace('"k":"task"', '"k":"list"')),
      });
      await done;
      return record.path;
    }, { listId: setup.listId });
    const refusedKind = await page.evaluate(async ({ endpoint, username, password, passphrase, vaultId, listId, HOME_ID }) => {
      const { run, openDb, stateFor } = window.__run;
      const db = await openDb("run-encrypted");
      let code = null;
      let sync = null;
      try {
        sync = await run.syncWebdavList(db, {
          endpoint, username, password, passphrase, vaultId, listId: HOME_ID,
        });
      } catch (error) { code = error?.code || error?.name; }
      const state = await stateFor(db, listId);
      return { code, sync, pending: state.pending.length };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: ENCRYPTED_PASS, vaultId: ENCRYPTED_ID,
      listId: setup.listId, HOME_ID: HOME,
    });
    assert.equal(refusedKind.code, "invalid-outbox");
    assert.equal(refusedKind.sync, null);
    assert.equal(refusedKind.pending, 1);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 2);
    void tampered;
    const restored = await page.evaluate(async ({ listId, taskId }) => {
      const { openDb, all, editTask, store } = window.__run;
      const db = await openDb("run-encrypted");
      const pending = await store.listPendingWebdavBatches(db, listId);
      const record = pending.find((row) => row.seq === 2);
      // Rebuild the exact legitimate pending bytes by editing notes again is
      // not needed: restore the tampered kind byte in place.
      const text = new TextDecoder().decode(record.bytes);
      const fixed = text.replace('"k":"list"', '"k":"task"');
      const tx = db.transaction("webdavOutbox", "readwrite");
      const done = new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      tx.objectStore("webdavOutbox").put({ ...record, bytes: new TextEncoder().encode(fixed) });
      await done;
      return fixed;
    }, { listId: setup.listId, taskId: setup.targetTaskId });
    assert.ok(restored.includes('"k":"task"'));
    const finalSync = await page.evaluate(async ({ endpoint, username, password, passphrase, vaultId, listId, HOME_ID }) => {
      const { run, openDb, stateFor, all } = window.__run;
      const db = await openDb("run-encrypted");
      const sync = await run.syncWebdavList(db, {
        endpoint, username, password, passphrase, vaultId, listId: HOME_ID,
      });
      const state = await stateFor(db, listId);
      const record = (await all(db, "webdavOutbox")).find((row) => row.seq === 2);
      return {
        sync, pending: state.pending.length, title: state.targetTask.title,
        wire: Array.from(record.wireBytes ?? []), plain: Array.from(record.bytes),
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: ENCRYPTED_PASS, vaultId: ENCRYPTED_ID,
      listId: setup.listId, HOME_ID: HOME,
    });
    assert.equal(finalSync.sync.uploaded, 1);
    assert.equal(finalSync.sync.pending, 0);
    assert.equal(finalSync.sync.failed, 0);
    assert.equal(finalSync.sync.status, "ok");
    assert.equal(finalSync.pending, 0);
    assert.equal(finalSync.title, "Encrypted after rewrap");
    const finalStored = server.files.get(queued.path);
    assert.ok(finalStored);
    assert.deepEqual(Buffer.from(finalSync.wire), finalStored);
    assert.deepEqual(Buffer.from(sealContext.open(queued.path, new Uint8Array(finalStored))),
      Buffer.from(finalSync.plain));
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 3);
  } finally {
    await context.close();
    await server.close();
  }
}

async function scenarioEncryptedRepin(browser) {
  console.log("== format-4 rotation re-pin: staged lost-response ciphertext, restart, unchanged bytes, bad key/downgrade and rollback");
  const server = await startServer(ENCRYPTED_VAULT);
  const fixtureHeader = JSON.parse(server.files.get("lists/vault.json"));
  const initial = await (await unlockSealedVault(FIXTURE_PASS, fixtureHeader.vault, fixtureHeader)).rewrap(ENCRYPTED_PASS);
  const initialHeader = { ...fixtureHeader, ...initial.wrapped };
  server.files.set("lists/vault.json", Buffer.from(JSON.stringify(initialHeader)));
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, server.origin);
  const NEW_PASS = "repin new passphrase 🧪";
  try {
    server.hooks.lost = true;
    const setup = await page.evaluate(async ({ endpoint, username, password, passphrase, HOME_ID }) => {
      const { run, openDb, all, stateFor, editTask } = window.__run;
      const db = await openDb("run-repin");
      const inspected = await run.inspectWebdavVault({ endpoint, username, password, passphrase });
      const bindSync = await run.syncWebdavList(db, {
        endpoint, username, password, passphrase, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const binding = (await all(db, "webdavBindings"))[0];
      const state = await stateFor(db, binding.listId);
      const first = await editTask(db, state.targetTask.id, { title: "Staged before rotation" }, 0x01b000000000);
      const second = await editTask(db, state.targetTask.id, { notes: "Queued after rotation" }, 0x01b000000001);
      const lostSync = await run.syncWebdavList(db, {
        endpoint, username, password, passphrase, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const after = await stateFor(db, binding.listId);
      const outbox = (await all(db, "webdavOutbox")).sort((left, right) => left.seq - right.seq);
      const acks = await all(db, "webdavAcks");
      const bindings = await all(db, "webdavBindings");
      return {
        vaultId: inspected.vaultId,
        listId: binding.listId,
        targetTaskId: state.targetTask.id,
        firstPath: first.path,
        secondPath: second.path,
        bindSync,
        lostSync,
        pending: after.pending.length,
        ackCount: acks.length,
        hasPassphrase: JSON.stringify({ bindings, outbox, acks }).includes(passphrase),
        binding: {
          format: binding.format,
          headerFingerprint: binding.headerFingerprint,
          vaultHeader: Array.from(binding.vaultHeader),
          observed: binding.observed,
          seq: binding.seq,
          hlc: binding.hlc,
          account: binding.account,
          endpoint: binding.endpoint,
        },
        outbox: outbox.map((row) => ({
          path: row.path,
          seq: row.seq,
          format: row.format,
          headerFingerprint: row.headerFingerprint,
          bytes: Array.from(row.bytes),
          hasWire: row.wireBytes !== undefined,
          wireBytes: row.wireBytes === undefined ? null : Array.from(row.wireBytes),
        })),
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: ENCRYPTED_PASS, HOME_ID: HOME,
    });
    assert.equal(setup.bindSync.status, "ok");
    assert.equal(setup.lostSync.uploaded, 0);
    assert.equal(setup.lostSync.pending, 2);
    assert.equal(setup.lostSync.failed, 0);
    assert.equal(setup.lostSync.status, "pending:lost-response");
    assert.equal(setup.pending, 2);
    assert.equal(setup.ackCount, 0);
    assert.equal(setup.hasPassphrase, false);
    assert.equal(setup.binding.format, 4);
    assert.match(setup.binding.headerFingerprint, /^[0-9a-f]{64}$/);
    assert.equal(setup.outbox.length, 2);
    assert.equal(setup.outbox[0].path, setup.firstPath);
    assert.equal(setup.outbox[1].path, setup.secondPath);
    assert.equal(setup.outbox[0].headerFingerprint, setup.binding.headerFingerprint);
    assert.equal(setup.outbox[1].headerFingerprint, setup.binding.headerFingerprint);
    assert.equal(setup.outbox[0].hasWire, true);
    assert.equal(setup.outbox[1].hasWire, false);
    assert.equal(setup.outbox[0].wireBytes.length, sealedLength(setup.outbox[0].bytes.length));
    const storedWire = server.files.get(setup.firstPath);
    assert.ok(storedWire);
    assert.deepEqual(Buffer.from(setup.outbox[0].wireBytes), storedWire);
    assert.deepEqual(
      Buffer.from(initial.open(setup.firstPath, new Uint8Array(storedWire))),
      Buffer.from(setup.outbox[0].bytes),
    );
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1);

    // Rotate only vault.json: same vault id, same data key, new salt/nonce/key.
    const rotated = await rewrapDataKey(ENCRYPTED_PASS, NEW_PASS, ENCRYPTED_ID, {
      salt: initialHeader.salt, nonce: initialHeader.nonce, key: initialHeader.key,
    });
    const newHeaderValue = {
      format: 4, vault: ENCRYPTED_ID,
      salt: rotated.wrapped.salt, nonce: rotated.wrapped.nonce, key: rotated.wrapped.key,
    };
    const newHeaderBytes = Buffer.from(JSON.stringify(newHeaderValue));
    const newContext = await unlockSealedVault(NEW_PASS, ENCRYPTED_ID, newHeaderValue);
    server.files.set("lists/vault.json", newHeaderBytes);

    const refused = await page.evaluate(async ({
      endpoint, username, password, oldPassphrase, newPassphrase, vaultId, listId,
    }) => {
      const { run, openDb, all } = window.__run;
      const db = await openDb("run-repin");
      const capture = async (fn) => {
        try { return { ok: await fn(), code: null }; }
        catch (error) { return { ok: null, code: error?.code || error?.name || "error" }; }
      };
      const snap = async () => {
        const bindings = await all(db, "webdavBindings");
        const outbox = (await all(db, "webdavOutbox")).sort((left, right) => left.seq - right.seq);
        const acks = await all(db, "webdavAcks");
        return {
          bindings: bindings.map((row) => ({
            headerFingerprint: row.headerFingerprint,
            vaultHeader: Array.from(row.vaultHeader),
            observed: row.observed, seq: row.seq, hlc: row.hlc,
          })),
          outbox: outbox.map((row) => ({
            path: row.path, seq: row.seq, headerFingerprint: row.headerFingerprint,
            bytes: Array.from(row.bytes),
            wireBytes: row.wireBytes === undefined ? null : Array.from(row.wireBytes),
          })),
          acks,
        };
      };
      const before = await snap();
      const directSync = await capture(() => run.syncWebdavList(db, {
        endpoint, username, password, passphrase: newPassphrase, vaultId, listId,
      }));
      const wrongPass = await capture(() => run.repinWebdavBinding(db, {
        endpoint, username, password, passphrase: oldPassphrase, vaultId, listId,
      }));
      const wrongAccount = await capture(() => run.repinWebdavBinding(db, {
        endpoint, username: "other", password, passphrase: newPassphrase, vaultId, listId,
      }));
      const wrongEndpoint = await capture(() => run.repinWebdavBinding(db, {
        endpoint: "https://other.example/dav/", username, password,
        passphrase: newPassphrase, vaultId, listId,
      }));
      const after = await snap();
      return { directSync, wrongPass, wrongAccount, wrongEndpoint, before, after };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      oldPassphrase: ENCRYPTED_PASS, newPassphrase: NEW_PASS,
      vaultId: setup.vaultId, listId: HOME,
    });
    assert.equal(refused.directSync.code, "vault-changed", "sync still fails closed until explicit re-pin");
    assert.equal(refused.wrongPass.code, "wrong-passphrase");
    assert.equal(refused.wrongAccount.code, "account-mismatch");
    assert.equal(refused.wrongEndpoint.code, "endpoint-mismatch");
    assert.deepEqual(refused.after, refused.before);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1);

    // Older remote inventory after rotation must be refused as rollback.
    const seq2Name = [...server.files.keys()]
      .find((name) => /^lists\/log\/[0-9a-f]{12}-0000000002\.jsonl$/.test(name));
    assert.ok(seq2Name, "encrypted fixture has a second log file for rollback coverage");
    const savedSeq2 = server.files.get(seq2Name);
    server.files.delete(seq2Name);
    const rollback = await page.evaluate(async ({
      endpoint, username, password, passphrase, vaultId, listId,
    }) => {
      const { run, openDb, all } = window.__run;
      const db = await openDb("run-repin");
      const before = JSON.stringify({
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
        acks: await all(db, "webdavAcks"),
      });
      let code = null;
      try {
        await run.repinWebdavBinding(db, { endpoint, username, password, passphrase, vaultId, listId });
      } catch (error) { code = error?.code || error?.name || "error"; }
      const after = JSON.stringify({
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
        acks: await all(db, "webdavAcks"),
      });
      return { code, unchanged: before === after };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: NEW_PASS, vaultId: setup.vaultId, listId: HOME,
    });
    server.files.set(seq2Name, savedSeq2);
    assert.equal(rollback.code, "rollback");
    assert.equal(rollback.unchanged, true);

    const repinned = await page.evaluate(async ({
      endpoint, username, password, passphrase, vaultId, listId,
    }) => {
      const { run, openDb, all } = window.__run;
      const db = await openDb("run-repin");
      const snap = async () => ({
        binding: (await all(db, "webdavBindings"))[0],
        outbox: (await all(db, "webdavOutbox")).sort((left, right) => left.seq - right.seq),
        acks: await all(db, "webdavAcks"),
      });
      const before = await snap();
      const result = await run.repinWebdavBinding(db, {
        endpoint, username, password, passphrase, vaultId, listId,
      });
      const after = await snap();
      return {
        result,
        before: {
          binding: {
            ...before.binding, vaultHeader: Array.from(before.binding.vaultHeader),
          },
          outbox: before.outbox.map((row) => ({
            ...row, bytes: Array.from(row.bytes),
            wireBytes: row.wireBytes === undefined ? undefined : Array.from(row.wireBytes),
          })),
          acks: before.acks,
        },
        after: {
          binding: {
            ...after.binding, vaultHeader: Array.from(after.binding.vaultHeader),
          },
          outbox: after.outbox.map((row) => ({
            ...row, bytes: Array.from(row.bytes),
            wireBytes: row.wireBytes === undefined ? undefined : Array.from(row.wireBytes),
          })),
          acks: after.acks,
        },
        hasPassphrase: JSON.stringify(after).includes(passphrase),
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: NEW_PASS, vaultId: setup.vaultId, listId: HOME,
    });
    assert.equal(repinned.result.repinned, true);
    assert.equal(repinned.result.unchanged, false);
    assert.equal(repinned.result.format, 4);
    assert.equal(repinned.result.listId, HOME);
    assert.equal(repinned.result.vaultId, setup.vaultId);
    assert.equal(repinned.result.fromFingerprint, setup.binding.headerFingerprint);
    assert.equal(repinned.result.toFingerprint, newContext.fingerprint);
    assert.equal(repinned.result.outboxUpdated, 2);
    assert.equal(repinned.result.acksUpdated, 0);
    assert.equal(repinned.result.wireVerified, 1);
    assert.equal(repinned.hasPassphrase, false);
    assert.deepEqual(repinned.after.binding.vaultHeader, Array.from(newHeaderBytes));
    assert.equal(repinned.after.binding.headerFingerprint, newContext.fingerprint);
    const stripHeader = (binding) => {
      const { vaultHeader, headerFingerprint, ...rest } = binding;
      return rest;
    };
    assert.deepEqual(stripHeader(repinned.after.binding), stripHeader(repinned.before.binding),
      "re-pin preserves observations, cursors, seq, HLC and identity");
    assert.equal(repinned.after.outbox.length, 2);
    for (const row of repinned.after.outbox) {
      const before = repinned.before.outbox.find((item) => item.path === row.path);
      assert.ok(before);
      assert.equal(row.headerFingerprint, newContext.fingerprint);
      assert.deepEqual(row.bytes, before.bytes);
      assert.deepEqual(row.wireBytes, before.wireBytes, "staged wire bytes stay byte-identical");
      const { headerFingerprint: _a, ...restAfter } = row;
      const { headerFingerprint: _b, ...restBefore } = before;
      assert.deepEqual(restAfter, restBefore);
    }
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1,
      "re-pin itself writes no remote file");

    // Restart the page (fresh modules/realm); re-pin is idempotent and sync
    // resumes with the exact staged ciphertext, never re-sealing it.
    await setupPage(page, server.origin);
    const restarted = await page.evaluate(async ({
      endpoint, username, password, passphrase, vaultId, listId, bindingListId, HOME_ID,
    }) => {
      const { run, openDb, all, stateFor } = window.__run;
      const db = await openDb("run-repin");
      const snap = async () => ({
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
        acks: await all(db, "webdavAcks"),
      });
      const before = await snap();
      const again = await run.repinWebdavBinding(db, {
        endpoint, username, password, passphrase, vaultId, listId,
      });
      const after = await snap();
      const sync = await run.syncWebdavList(db, {
        endpoint, username, password, passphrase, vaultId, listId: HOME_ID,
      });
      const state = await stateFor(db, bindingListId);
      const outbox = (await all(db, "webdavOutbox")).sort((left, right) => left.seq - right.seq);
      const acks = await all(db, "webdavAcks");
      const bindings = await all(db, "webdavBindings");
      return {
        again,
        unchanged: JSON.stringify(before) === JSON.stringify(after),
        sync,
        pending: state.pending.length,
        title: state.targetTask.title,
        notes: state.targetTask.notes,
        sidecarTitle: state.targetSidecar.remoteTask.title,
        outbox: outbox.map((row) => ({
          path: row.path, seq: row.seq, headerFingerprint: row.headerFingerprint,
          bytes: Array.from(row.bytes),
          wireBytes: row.wireBytes === undefined ? null : Array.from(row.wireBytes),
        })),
        acks: acks.map((row) => ({ path: row.path, seq: row.seq, byteLength: row.byteLength })),
        hasPassphrase: JSON.stringify({ bindings, outbox, acks }).includes(passphrase),
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: NEW_PASS, vaultId: setup.vaultId,
      listId: HOME, bindingListId: setup.listId, HOME_ID: HOME,
    });
    assert.deepEqual(restarted.again, {
      repinned: false,
      unchanged: true,
      listId: HOME,
      vaultId: setup.vaultId,
      format: 4,
      fromFingerprint: newContext.fingerprint,
      toFingerprint: newContext.fingerprint,
      outboxUpdated: 0,
      acksUpdated: 0,
      wireVerified: 1,
    });
    assert.equal(restarted.unchanged, true, "repeat re-pin after restart is a strict no-op");
    assert.equal(restarted.sync.uploaded, 2);
    assert.equal(restarted.sync.pending, 0);
    assert.equal(restarted.sync.failed, 0);
    assert.equal(restarted.sync.status, "ok");
    assert.equal(restarted.pending, 0);
    assert.equal(restarted.title, "Staged before rotation");
    assert.equal(restarted.notes, "Queued after rotation");
    assert.equal(restarted.sidecarTitle, "Staged before rotation");
    assert.equal(restarted.hasPassphrase, false);
    assert.equal(restarted.outbox.length, 2);
    assert.equal(restarted.outbox[0].headerFingerprint, newContext.fingerprint);
    assert.equal(restarted.outbox[1].headerFingerprint, newContext.fingerprint);
    assert.deepEqual(restarted.outbox[0].wireBytes, setup.outbox[0].wireBytes,
      "retried lost-response ciphertext stays byte-identical");
    assert.equal(restarted.acks.length, 2);
    const puts = server.requests.filter((request) => request.method === "PUT");
    assert.equal(puts.length, 3);
    assert.deepEqual(puts[0].body, storedWire);
    assert.deepEqual(puts[1].body, storedWire, "lost-response retry sends the exact staged ciphertext");
    assert.deepEqual(server.files.get(setup.firstPath), storedWire, "412 never overwrites stored ciphertext");
    const secondStored = server.files.get(setup.secondPath);
    assert.ok(secondStored);
    assert.deepEqual(puts[2].body, secondStored);
    assert.deepEqual(
      Buffer.from(newContext.open(setup.secondPath, new Uint8Array(secondStored))),
      Buffer.from(restarted.outbox[1].bytes),
    );

    // Same vault id / new passphrase but a different data key must fail closed.
    const badPass = "repin-bad-key-passphrase";
    const badWrapped = await wrapDataKey(badPass, ENCRYPTED_ID, generateDataKey());
    const validHeaderBytes = server.files.get("lists/vault.json");
    server.files.set("lists/vault.json", Buffer.from(JSON.stringify({
      format: 4, vault: ENCRYPTED_ID, ...badWrapped,
    })));
    const badKey = await page.evaluate(async ({
      endpoint, username, password, passphrase, vaultId, listId,
    }) => {
      const { run, openDb, all } = window.__run;
      const db = await openDb("run-repin");
      const before = JSON.stringify({
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
        acks: await all(db, "webdavAcks"),
      });
      let code = null;
      try {
        await run.repinWebdavBinding(db, { endpoint, username, password, passphrase, vaultId, listId });
      } catch (error) { code = error?.code || error?.name || "error"; }
      const after = JSON.stringify({
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
        acks: await all(db, "webdavAcks"),
      });
      return { code, unchanged: before === after };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: badPass, vaultId: setup.vaultId, listId: HOME,
    });
    assert.ok(["key-mismatch", "authentication-failed"].includes(badKey.code),
      `a different data key must fail closed, got ${badKey.code}`);
    assert.equal(badKey.unchanged, true);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 3);

    // A plaintext format-2 downgrade header is refused, with or without a passphrase.
    server.files.set("lists/vault.json", Buffer.from(JSON.stringify({
      format: 2, vault: ENCRYPTED_ID,
    })));
    const downgraded = await page.evaluate(async ({
      endpoint, username, password, passphrase, vaultId, listId,
    }) => {
      const { run, openDb, all } = window.__run;
      const db = await openDb("run-repin");
      const before = JSON.stringify({
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
        acks: await all(db, "webdavAcks"),
      });
      const capture = async (selection) => {
        try { await run.repinWebdavBinding(db, selection); return null; }
        catch (error) { return error?.code || error?.name || "error"; }
      };
      const withPass = await capture({ endpoint, username, password, passphrase, vaultId, listId });
      const withoutPass = await capture({ endpoint, username, password, vaultId, listId });
      const after = JSON.stringify({
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
        acks: await all(db, "webdavAcks"),
      });
      return { withPass, withoutPass, unchanged: before === after };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: NEW_PASS, vaultId: setup.vaultId, listId: HOME,
    });
    const downgradeCodes = ["vault-changed", "unsupported-vault", "corrupt-batch", "malformed-vault"];
    assert.ok(downgradeCodes.includes(downgraded.withPass),
      `plaintext downgrade must fail closed, got ${downgraded.withPass}`);
    assert.ok(downgradeCodes.includes(downgraded.withoutPass),
      `plaintext downgrade without passphrase must fail closed, got ${downgraded.withoutPass}`);
    assert.equal(downgraded.unchanged, true);
    server.files.set("lists/vault.json", validHeaderBytes);
  } finally {
    await context.close();
    await server.close();
  }
}

async function scenarioEncryptedRepinAfterMigrationHistory(browser) {
  console.log("== migrated format-2 history then rotation re-pin: history rows stay unchanged, active batches re-pin");
  const server = await startServer(ENCRYPTED_VAULT);
  const fixtureHeader = JSON.parse(server.files.get("lists/vault.json"));
  const initial = await (await unlockSealedVault(FIXTURE_PASS, fixtureHeader.vault, fixtureHeader)).rewrap(ENCRYPTED_PASS);
  const initialHeader = { ...fixtureHeader, ...initial.wrapped };
  const initialHeaderBytes = Buffer.from(JSON.stringify(initialHeader));
  server.files.set("lists/vault.json", initialHeaderBytes);
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, server.origin);
  const NEW_PASS = "migrated history passphrase 🧪";
  try {
    const migrated = await page.evaluate(async ({
      endpoint, username, password, passphrase, HOME_ID, TARGET_ID,
      targetHeader, targetFingerprint,
    }) => {
      const { run, store, openDb, all, stateFor, editTask, request, txDone } = window.__run;
      const migration = await import("/offline/webdav-migration-bindings.mjs");
      const sourceHeader = new Uint8Array(await fetch("/tests/fixtures/webdav/vault/lists/vault.json")
        .then((response) => response.arrayBuffer()));
      const db = await openDb("run-repin-migrated");
      const inspected = await run.inspectWebdavVault({ endpoint, username, password, passphrase });
      await run.syncWebdavList(db, {
        endpoint, username, password, passphrase, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const binding0 = (await all(db, "webdavBindings"))[0];
      const listId = binding0.listId;
      const device = "48d87291afd4";
      const historyRows = [1, 2].map((seq) => {
        const field = seq === 1 ? "title" : "notes";
        const value = seq === 1 ? "History migration one" : "History migration two";
        const bytes = store.encodeWebdavBatch(device, seq, [{
          id: TARGET_ID, field, value,
          stamp: `${(0x01b000000000 + seq).toString(16).padStart(12, "0")}-0000-${device}`,
        }]);
        return {
          path: `lists/log/${device}-${String(seq).padStart(10, "0")}.jsonl`,
          listId, device, seq, count: 1, bytes,
          ...(seq === 2 ? { format: 2 } : {}),
        };
      });
      const historyAcks = historyRows.map((record) => ({
        path: record.path, listId, device, seq: record.seq, byteLength: record.bytes.byteLength,
      }));
      const bindingV2 = {
        ...binding0, vaultHeader: sourceHeader, format: 2, device, seq: 2, mergedSeq: 2,
      };
      delete bindingV2.headerFingerprint;
      const setupTx = db.transaction(["webdavBindings", "webdavOutbox", "webdavAcks"], "readwrite");
      const setupDone = txDone(setupTx);
      setupTx.objectStore("webdavBindings").put(bindingV2);
      for (const row of historyRows) setupTx.objectStore("webdavOutbox").put(row);
      for (const ack of historyAcks) setupTx.objectStore("webdavAcks").put(ack);
      await setupDone;

      const canonicalJson = (value) => {
        if (value === null || typeof value !== "object") return JSON.stringify(value);
        if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
        const keys = Object.keys(value).sort();
        return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
      };
      const sha256Hex = async (bytes) => Array.from(
        new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
      ).map((byte) => byte.toString(16).padStart(2, "0")).join("");
      const migrationDevice = "dddddddddddd";
      const covers = { "1472e9d06223": 2, [migrationDevice]: 1 };
      const changes = [
        {
          kind: "list", id: HOME_ID, field: "name", value: "Home",
          stamp: "01a2a4cefe89-0000-1472e9d06223",
        },
        {
          kind: "task", id: TARGET_ID, field: "title", value: "History migration one",
          stamp: `01b000000001-0000-${device}`,
        },
      ];
      const sorted = changes.slice().sort((left, right) =>
        left.kind.localeCompare(right.kind)
        || left.id.localeCompare(right.id)
        || left.field.localeCompare(right.field));
      const normalized = sorted.map((item) => ({
        k: item.kind, i: item.id, f: item.field,
        v: JSON.parse(canonicalJson(item.value)), t: item.stamp,
      }));
      const stateSha = await sha256Hex(new TextEncoder().encode(canonicalJson({ covers, changes: normalized })));
      const targetBytes = new Uint8Array(targetHeader);
      const snapName = `${migrationDevice}-0000000001.jsonl`;
      const markName = `${migrationDevice}-0000000001.snap`;
      const registers = new Map(changes.map((item) => [
        `${item.kind}\u0000${item.id}\u0000${item.field}`, item,
      ]));
      const inventory = {
        endpoint,
        vault: { format: 4, id: inspected.vaultId, root: "lists" },
        vaultHeader: targetBytes,
        strict: true,
        complete: true,
        appendCapacity: 10,
        applied: [{ kind: "snapshot", device: migrationDevice, seq: 1, changes: changes.length, root: "lists" }],
        cursors: { ...covers },
        snapshotCovers: { [migrationDevice]: { ...covers } },
        registers,
        collections: {
          "lists/log": { present: true, status: 207, names: [markName] },
          "lists/snap": { present: true, status: 207, names: [snapName] },
          "lists/v1/log": { present: false, status: 404, names: [] },
          "lists/v1/snap": { present: false, status: 404, names: [] },
        },
        sources: [
          {
            kind: "vault", root: "lists", name: "vault.json", path: "lists/vault.json",
            size: targetBytes.byteLength, sha256: "a".repeat(64),
          },
          {
            kind: "snapshot", root: "lists", name: snapName, path: `lists/snap/${snapName}`,
            device: migrationDevice, seq: 1, size: 100, sha256: "b".repeat(64),
          },
        ],
        identity: "c".repeat(64),
        sourcePaths: ["lists/vault.json", `lists/snap/${snapName}`],
        listedPaths: [],
      };
      const snapshotIdentity = {
        device: migrationDevice, seq: 1, covers: { ...covers },
        registerCount: changes.length, snapshotStateSha: stateSha, identity: "d".repeat(64),
      };
      const pre = await migration.preflightWebdavMigrationBindings(db, {
        endpoint, account: username, sourceHeader,
      });
      const finalize = await migration.finalizeWebdavMigrationBindings(db, {
        endpoint, account: username, sourceHeader,
        targetHeader: targetBytes, targetHeaderFingerprint: targetFingerprint,
        snapshotIdentity, inventory,
      });
      const binding1 = (await all(db, "webdavBindings"))[0];
      const view = (value) => {
        if (value === null || value === undefined) return value;
        if (value instanceof Uint8Array) return Array.from(value);
        if (Array.isArray(value)) return value.map(view);
        if (typeof value === "object") {
          return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, view(item)]));
        }
        return value;
      };
      const migratedOutbox = (await all(db, "webdavOutbox")).sort((left, right) => left.seq - right.seq);
      const migratedAcks = (await all(db, "webdavAcks")).sort((left, right) => left.seq - right.seq);
      const state = await stateFor(db, listId);
      const edited = await editTask(db, state.targetTask.id, { title: "Post-migration staged edit" }, 0x01b000000010);
      return {
        listId, device, vaultId: inspected.vaultId, targetTaskId: state.targetTask.id,
        pre, finalize,
        binding: {
          format: binding1.format, headerFingerprint: binding1.headerFingerprint,
          vaultHeader: Array.from(binding1.vaultHeader), seq: binding1.seq,
          mergedSeq: binding1.mergedSeq, device: binding1.device,
          observed: binding1.observed, hlc: binding1.hlc,
        },
        historyOutbox: migratedOutbox.map(view),
        historyAcks: migratedAcks.map(view),
        edited: {
          path: edited.path, seq: edited.seq,
          format: edited.format, headerFingerprint: edited.headerFingerprint,
        },
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: ENCRYPTED_PASS, HOME_ID: HOME, TARGET_ID: TARGET,
      targetHeader: Array.from(initialHeaderBytes), targetFingerprint: initial.fingerprint,
    });
    assert.equal(migrated.pre.ok, true);
    assert.equal(migrated.finalize.ok, true);
    assert.equal(migrated.finalize.repinned, true);
    assert.equal(migrated.finalize.outboxUpdated, 0);
    assert.equal(migrated.finalize.acksUpdated, 0);
    assert.equal(migrated.binding.format, 4);
    assert.equal(migrated.binding.headerFingerprint, initial.fingerprint);
    assert.deepEqual(migrated.binding.vaultHeader, Array.from(initialHeaderBytes));
    assert.equal(migrated.binding.seq, 2);
    assert.equal(migrated.binding.mergedSeq, 2);
    assert.equal(migrated.device, "48d87291afd4");
    assert.equal(migrated.historyOutbox.length, 2);
    assert.equal(migrated.historyAcks.length, 2);
    for (const row of migrated.historyOutbox) {
      assert.notEqual(row.format, 4);
      assert.equal(row.headerFingerprint, undefined);
      assert.equal(row.wireBytes, undefined);
    }
    for (const ack of migrated.historyAcks) {
      assert.equal(ack.headerFingerprint, undefined);
    }
    assert.equal(migrated.edited.seq, 3);
    assert.equal(migrated.edited.format, 4);
    assert.equal(migrated.edited.headerFingerprint, initial.fingerprint);

    // Stage the active post-migration batch with a lost response before rotation.
    server.hooks.lost = true;
    const lost = await page.evaluate(async ({
      endpoint, username, password, passphrase, vaultId, listId, HOME_ID,
    }) => {
      const { run, store, openDb, all, stateFor } = window.__run;
      const db = await openDb("run-repin-migrated");
      const sync = await run.syncWebdavList(db, {
        endpoint, username, password, passphrase, vaultId, listId: HOME_ID,
      });
      const state = await stateFor(db, listId);
      const view = (value) => {
        if (value === null || value === undefined) return value;
        if (value instanceof Uint8Array) return Array.from(value);
        if (Array.isArray(value)) return value.map(view);
        if (typeof value === "object") {
          return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, view(item)]));
        }
        return value;
      };
      const outbox = (await all(db, "webdavOutbox")).sort((left, right) => left.seq - right.seq);
      const acks = (await all(db, "webdavAcks")).sort((left, right) => left.seq - right.seq);
      return {
        sync,
        pending: state.pending.length,
        outbox: outbox.map(view),
        acks: acks.map(view),
        pendingPaths: (await store.listPendingWebdavBatches(db, listId)).map((row) => row.path),
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: ENCRYPTED_PASS, vaultId: migrated.vaultId,
      listId: migrated.listId, HOME_ID: HOME,
    });
    assert.equal(lost.sync.uploaded, 0);
    assert.equal(lost.sync.pending, 1);
    assert.equal(lost.sync.failed, 0);
    assert.equal(lost.sync.status, "pending:lost-response");
    assert.equal(lost.pending, 1);
    assert.equal(lost.outbox.length, 3);
    assert.equal(lost.outbox[2].seq, 3);
    assert.equal(lost.outbox[2].format, 4);
    assert.equal(lost.outbox[2].headerFingerprint, initial.fingerprint);
    assert.equal(lost.outbox[2].wireBytes.length, sealedLength(lost.outbox[2].bytes.length));
    assert.deepEqual(lost.outbox.slice(0, 2), migrated.historyOutbox,
      "lost-response sync does not touch migrated history rows");
    assert.deepEqual(lost.acks, migrated.historyAcks);
    const storedWire = server.files.get(migrated.edited.path);
    assert.ok(storedWire);
    assert.deepEqual(Buffer.from(lost.outbox[2].wireBytes), storedWire);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1);

    // Rotate the vault header; old data key is preserved.
    const rotated = await rewrapDataKey(ENCRYPTED_PASS, NEW_PASS, ENCRYPTED_ID, {
      salt: initialHeader.salt, nonce: initialHeader.nonce, key: initialHeader.key,
    });
    const newHeaderValue = {
      format: 4, vault: ENCRYPTED_ID,
      salt: rotated.wrapped.salt, nonce: rotated.wrapped.nonce, key: rotated.wrapped.key,
    };
    const newHeaderBytes = Buffer.from(JSON.stringify(newHeaderValue));
    const newContext = await unlockSealedVault(NEW_PASS, ENCRYPTED_ID, newHeaderValue);
    server.files.set("lists/vault.json", newHeaderBytes);

    // Bad mixed-format rows must fail closed without writing anything.
    const badCases = await page.evaluate(async ({
      endpoint, username, password, passphrase, vaultId, listId, oldFp,
    }) => {
      const { run, openDb, all, request, txDone } = window.__run;
      const db = await openDb("run-repin-migrated");
      const view = (value) => {
        if (value === null || value === undefined) return value;
        if (value instanceof Uint8Array) return Array.from(value);
        if (Array.isArray(value)) return value.map(view);
        if (typeof value === "object") {
          return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, view(item)]));
        }
        return value;
      };
      const rawSnapshot = async () => ({
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
        acks: await all(db, "webdavAcks"),
      });
      const restore = async (snapshot) => {
        const tx = db.transaction(["webdavBindings", "webdavOutbox", "webdavAcks"], "readwrite");
        const done = txDone(tx);
        for (const name of ["webdavBindings", "webdavOutbox", "webdavAcks"]) {
          tx.objectStore(name).clear();
        }
        for (const row of snapshot.bindings) tx.objectStore("webdavBindings").put(row);
        for (const row of snapshot.outbox) tx.objectStore("webdavOutbox").put(row);
        for (const row of snapshot.acks) tx.objectStore("webdavAcks").put(row);
        await done;
      };
      const base = await rawSnapshot();
      const history = base.outbox.find((row) => row.seq === 1);
      const historyAck = base.acks.find((row) => row.seq === 1);
      const runBad = async (mutate) => {
        await restore(base);
        const tx = db.transaction(["webdavBindings", "webdavOutbox", "webdavAcks"], "readwrite");
        const done = txDone(tx);
        await mutate(tx);
        await done;
        const before = JSON.stringify(view(await rawSnapshot()));
        let code = null;
        try {
          await run.repinWebdavBinding(db, {
            endpoint, username, password, passphrase, vaultId, listId,
          });
        } catch (error) { code = error?.code || error?.name || "error"; }
        const after = JSON.stringify(view(await rawSnapshot()));
        return { code, unchanged: before === after };
      };
      const results = {};
      results.unacknowledged = await runBad(async (tx) => {
        tx.objectStore("webdavAcks").delete(historyAck.path);
      });
      results.unmerged = await runBad(async (tx) => {
        const binding = base.bindings[0];
        await request(tx.objectStore("webdavBindings").put({ ...binding, mergedSeq: 0 }));
      });
      results.formatClaim = await runBad(async (tx) => {
        await request(tx.objectStore("webdavOutbox").put({ ...history, headerFingerprint: oldFp }));
      });
      results.wireClaim = await runBad(async (tx) => {
        await request(tx.objectStore("webdavOutbox").put({ ...history, wireBytes: new Uint8Array(16) }));
      });
      results.ackClaim = await runBad(async (tx) => {
        await request(tx.objectStore("webdavAcks").put({ ...historyAck, headerFingerprint: oldFp }));
      });
      await restore(base);
      return results;
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: NEW_PASS, vaultId: migrated.vaultId, listId: HOME,
      oldFp: initial.fingerprint,
    });
    assert.deepEqual(badCases, {
      unacknowledged: { code: "ack-mismatch", unchanged: true },
      unmerged: { code: "invalid-outbox", unchanged: true },
      formatClaim: { code: "invalid-outbox", unchanged: true },
      wireClaim: { code: "invalid-outbox", unchanged: true },
      ackClaim: { code: "header-changed", unchanged: true },
    });
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1);

    const repinned = await page.evaluate(async ({
      endpoint, username, password, passphrase, vaultId, listId,
    }) => {
      const { run, openDb, all } = window.__run;
      const db = await openDb("run-repin-migrated");
      const view = (value) => {
        if (value === null || value === undefined) return value;
        if (value instanceof Uint8Array) return Array.from(value);
        if (Array.isArray(value)) return value.map(view);
        if (typeof value === "object") {
          return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, view(item)]));
        }
        return value;
      };
      const snap = async () => view({
        binding: (await all(db, "webdavBindings"))[0],
        outbox: (await all(db, "webdavOutbox")).sort((left, right) => left.seq - right.seq),
        acks: (await all(db, "webdavAcks")).sort((left, right) => left.seq - right.seq),
      });
      const before = await snap();
      const result = await run.repinWebdavBinding(db, {
        endpoint, username, password, passphrase, vaultId, listId,
      });
      const after = await snap();
      return { result, before, after, hasPassphrase: JSON.stringify(after).includes(passphrase) };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: NEW_PASS, vaultId: migrated.vaultId, listId: HOME,
    });
    assert.equal(repinned.result.repinned, true);
    assert.equal(repinned.result.unchanged, false);
    assert.equal(repinned.result.fromFingerprint, initial.fingerprint);
    assert.equal(repinned.result.toFingerprint, newContext.fingerprint);
    assert.equal(repinned.result.outboxUpdated, 1);
    assert.equal(repinned.result.acksUpdated, 0);
    assert.equal(repinned.result.wireVerified, 1);
    assert.equal(repinned.hasPassphrase, false);
    assert.deepEqual(repinned.after.binding.vaultHeader, Array.from(newHeaderBytes));
    assert.equal(repinned.after.binding.headerFingerprint, newContext.fingerprint);
    assert.equal(repinned.after.binding.mergedSeq, 2);
    assert.deepEqual(repinned.after.outbox.slice(0, 2), repinned.before.outbox.slice(0, 2),
      "historical format-2 outbox rows stay byte-for-byte unchanged across rotation re-pin");
    assert.deepEqual(repinned.after.acks, repinned.before.acks,
      "historical ACK receipts stay byte-for-byte unchanged across rotation re-pin");
    assert.equal(repinned.after.outbox[2].headerFingerprint, newContext.fingerprint);
    assert.deepEqual(repinned.after.outbox[2].bytes, repinned.before.outbox[2].bytes);
    assert.deepEqual(repinned.after.outbox[2].wireBytes, repinned.before.outbox[2].wireBytes);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1);

    // Restart and retry the exact staged active ciphertext; history rows remain untouched.
    await setupPage(page, server.origin);
    const restarted = await page.evaluate(async ({
      endpoint, username, password, passphrase, vaultId, listId, bindingListId, HOME_ID,
    }) => {
      const { run, store, openDb, all, stateFor } = window.__run;
      const db = await openDb("run-repin-migrated");
      const view = (value) => {
        if (value === null || value === undefined) return value;
        if (value instanceof Uint8Array) return Array.from(value);
        if (Array.isArray(value)) return value.map(view);
        if (typeof value === "object") {
          return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, view(item)]));
        }
        return value;
      };
      const snap = async () => view({
        binding: (await all(db, "webdavBindings"))[0],
        outbox: (await all(db, "webdavOutbox")).sort((left, right) => left.seq - right.seq),
        acks: (await all(db, "webdavAcks")).sort((left, right) => left.seq - right.seq),
      });
      const beforeRepin = await snap();
      const again = await run.repinWebdavBinding(db, {
        endpoint, username, password, passphrase, vaultId, listId,
      });
      const afterRepin = await snap();
      const sync = await run.syncWebdavList(db, {
        endpoint, username, password, passphrase, vaultId, listId: HOME_ID,
      });
      const state = await stateFor(db, bindingListId);
      const afterSync = await snap();
      const repeat = await run.syncWebdavList(db, {
        endpoint, username, password, passphrase, vaultId, listId: HOME_ID,
      });
      const afterRepeat = await snap();
      return {
        again,
        repinUnchanged: JSON.stringify(beforeRepin) === JSON.stringify(afterRepin),
        sync,
        repeat,
        pending: state.pending.length,
        title: state.targetTask.title,
        afterSync,
        repeatUnchanged: JSON.stringify(afterSync) === JSON.stringify(afterRepeat),
        pendingAfter: (await store.listPendingWebdavBatches(db, bindingListId)).length,
        hasPassphrase: JSON.stringify(afterRepeat).includes(passphrase),
      };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD,
      passphrase: NEW_PASS, vaultId: migrated.vaultId,
      listId: HOME, bindingListId: migrated.listId, HOME_ID: HOME,
    });
    assert.deepEqual(restarted.again, {
      repinned: false,
      unchanged: true,
      listId: HOME,
      vaultId: migrated.vaultId,
      format: 4,
      fromFingerprint: newContext.fingerprint,
      toFingerprint: newContext.fingerprint,
      outboxUpdated: 0,
      acksUpdated: 0,
      wireVerified: 1,
    });
    assert.equal(restarted.repinUnchanged, true);
    assert.equal(restarted.sync.uploaded, 1);
    assert.equal(restarted.sync.pending, 0);
    assert.equal(restarted.sync.failed, 0);
    assert.equal(restarted.sync.status, "ok");
    assert.equal(restarted.repeat.uploaded, 0);
    assert.equal(restarted.repeat.pending, 0);
    assert.equal(restarted.repeat.failed, 0);
    assert.equal(restarted.repeat.status, "ok");
    assert.equal(restarted.repeatUnchanged, true,
      "later replay/sync ignores merged historical format-2 rows without rewriting them");
    assert.equal(restarted.pending, 0);
    assert.equal(restarted.pendingAfter, 0);
    assert.equal(restarted.title, "Post-migration staged edit");
    assert.equal(restarted.hasPassphrase, false);
    assert.equal(restarted.afterSync.binding.headerFingerprint, newContext.fingerprint);
    assert.equal(restarted.afterSync.binding.mergedSeq, 3);
    assert.deepEqual(restarted.afterSync.outbox.slice(0, 2), repinned.after.outbox.slice(0, 2),
      "historical format-2 outbox rows stay unchanged after active sync");
    assert.deepEqual(restarted.afterSync.acks.slice(0, 2), repinned.after.acks,
      "historical ACK receipts stay unchanged after active sync");
    assert.equal(restarted.afterSync.outbox[2].headerFingerprint, newContext.fingerprint);
    assert.deepEqual(restarted.afterSync.outbox[2].wireBytes, lost.outbox[2].wireBytes);
    assert.equal(restarted.afterSync.acks.length, 3);
    const puts = server.requests.filter((request) => request.method === "PUT");
    assert.equal(puts.length, 2);
    assert.deepEqual(puts[0].body, storedWire);
    assert.deepEqual(puts[1].body, storedWire, "retry sends exact staged post-migration ciphertext");
    assert.deepEqual(server.files.get(migrated.edited.path), storedWire);
    assert.deepEqual(
      Buffer.from(newContext.open(migrated.edited.path, new Uint8Array(server.files.get(migrated.edited.path)))),
      Buffer.from(lost.outbox[2].bytes),
    );
  } finally {
    await context.close();
    await server.close();
  }
}

async function scenarioRepinPlaintextRefusal(browser) {
  console.log("== re-pin refuses a plaintext format-2 binding (no migration continuation)");
  const server = await startServer();
  const context = await browser.newContext();
  const page = await context.newPage();
  await setupPage(page, server.origin);
  try {
    const result = await page.evaluate(async ({ endpoint, username, password, HOME_ID }) => {
      const { run, openDb, all } = window.__run;
      const db = await openDb("run-repin-plain");
      const inspected = await run.inspectWebdavVault({ endpoint, username, password });
      await run.syncWebdavList(db, {
        endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
      });
      const binding = (await all(db, "webdavBindings"))[0];
      const before = JSON.stringify({
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
        acks: await all(db, "webdavAcks"),
      });
      let code = null;
      try {
        await run.repinWebdavBinding(db, {
          endpoint, username, password, vaultId: inspected.vaultId, listId: HOME_ID,
        });
      } catch (error) { code = error?.code || error?.name || "error"; }
      const after = JSON.stringify({
        bindings: await all(db, "webdavBindings"),
        outbox: await all(db, "webdavOutbox"),
        acks: await all(db, "webdavAcks"),
      });
      return { bindingFormat: binding.format, code, unchanged: before === after };
    }, {
      endpoint: server.endpoint, username: USER, password: PASSWORD, HOME_ID: HOME,
    });
    assert.equal(result.bindingFormat, 2);
    assert.equal(result.code, "unsupported-vault");
    assert.equal(result.unchanged, true);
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
    await scenarioEncryptedFailureRetry(browser);
    await scenarioEncryptedRepin(browser);
    await scenarioEncryptedRepinAfterMigrationHistory(browser);
    await scenarioRepinPlaintextRefusal(browser);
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
