// Focused real-Chromium checks for the WebDAV attachment local-copy store.
// Covers abort during rehash and during an active IndexedDB transaction,
// bounded verified listing (corrupted/missing bytes omitted), inert reopening,
// and the documented 32 MiB browser attachment cap. Local static server only;
// no remote vault, credentials or production endpoint is used.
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

const EXPECTED_CAP = 32 * 1024 * 1024;
const VAULT_ID = "01a2a4ce-fed9-731a-bbfb-ffffffffffff";
const LIST_ID = "01a2a4ce-fe89-7480-b50d-ce2b59ab569a";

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
      const type = target.endsWith(".mjs") || target.endsWith(".js")
        ? "text/javascript; charset=utf-8"
        : target.endsWith(".json") ? "application/json; charset=utf-8" : "application/octet-stream";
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
  return { server, origin: `http://127.0.0.1:${server.address().port}` };
}

async function attachHelpers(page) {
  await page.evaluate(async ({ EXPECTED_CAP_VALUE, VAULT_ID_VALUE, LIST_ID_VALUE }) => {
    const store = await import("/webdav-attachment-store.mjs");
    const transport = await import("/webdav-attachment.mjs");
    const vaultHeader = await fetch("/tests/fixtures/webdav/vault/lists/vault.json").then((response) => response.text());
    const vaultId = JSON.parse(vaultHeader).vault;
    const encoder = new TextEncoder();

    const request = (req) => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("request failed"));
    });
    const txDone = (tx) => new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("tx failed"));
      tx.onabort = () => reject(tx.error || new Error("tx aborted"));
    });
    const open = (name, version, upgrade) => new Promise((resolve, reject) => {
      const req = indexedDB.open(name, version);
      if (upgrade) req.onupgradeneeded = () => upgrade(req.result, req.transaction);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("open failed"));
      req.onblocked = () => reject(new Error("open blocked"));
    });
    const openStore = (name) => open(name, 4, (db) => {
      const base = { lists: "id", tasks: "id", filters: "id", settings: "key", imports: "id", order: "key" };
      for (const [storeName, keyPath] of Object.entries(base)) {
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName, { keyPath });
      }
      store.createWebdavAttachmentStores(db);
      store.createWebdavAttachmentStores(db);
    });
    const all = async (db, storeName) => {
      const tx = db.transaction(storeName, "readonly");
      const done = txDone(tx);
      const value = await allRequest(tx.objectStore(storeName).getAll());
      await done;
      return value;
    };
    const allRequest = (req) => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("request failed"));
    });
    const rawPut = async (db, storeName, value) => {
      const tx = db.transaction(storeName, "readwrite");
      const done = txDone(tx);
      tx.objectStore(storeName).put(value);
      await done;
    };
    async function sha256Hex(bytes) {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
    const bytesFor = (seed) => {
      const bytes = new Uint8Array(4096);
      for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 31 + seed) & 0xff;
      return bytes;
    };
    async function makeCase(id, seed = 17) {
      const bytes = bytesFor(seed);
      const sha256 = await sha256Hex(bytes);
      const result = {
        state: "downloaded", reason: null, httpStatus: 200,
        path: `lists/blobs/${sha256.slice(0, 2)}/${sha256}`, vaultId,
        sha256, verifiedBytes: bytes.byteLength, bytes,
        blob: new Blob([bytes], { type: "application/octet-stream" }),
      };
      return {
        id,
        attachment: {
          id, taskId: "task-1", taskTitle: "Task", name: `${id}.html`,
          mime: "text/html", size: bytes.byteLength, sha256,
        },
        result,
        bytes,
      };
    }
    const commitOptions = (entry, extra = {}) => ({
      vaultId,
      vaultHeader,
      listRemoteId: LIST_ID_VALUE,
      attachment: entry.attachment,
      result: entry.result,
      ...extra,
    });
    const captureError = async (fn) => {
      try { await fn(); return null; }
      catch (error) { return { code: error.code || error.name, message: error.message }; }
    };
    window.__att = {
      store, transport, vaultHeader, vaultId, request, txDone, open, openStore, all, rawPut,
      sha256Hex, makeCase, commitOptions, captureError, encoder,
      EXPECTED_CAP: EXPECTED_CAP_VALUE,
      VAULT_ID: vaultId,
      LIST_ID: LIST_ID_VALUE,
    };
  }, {
    EXPECTED_CAP_VALUE: EXPECTED_CAP,
    VAULT_ID_VALUE: VAULT_ID,
    LIST_ID_VALUE: LIST_ID,
  });
}

async function setupPage(page, origin) {
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/blank`, { waitUntil: "load" });
  await attachHelpers(page);
  return pageErrors;
}

async function testCommitVerifyAndCap(browser, origin) {
  console.log("== schema, verified commit/load and documented browser cap");
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = await setupPage(page, origin);
  const result = await page.evaluate(async () => {
    const {
      store, transport, openStore, all, makeCase, commitOptions, captureError, rawPut,
      EXPECTED_CAP, VAULT_ID, LIST_ID,
    } = window.__att;
    const db = await openStore("attach-basic");
    const names = [...db.objectStoreNames].sort();
    const tx = db.transaction(store.WEBDAV_ATTACHMENT_STORES[0], "readonly");
    const meta = tx.objectStore(store.WEBDAV_ATTACHMENT_STORES[0]);
    const shape = {
      keyPath: meta.keyPath,
      indexes: [...meta.indexNames].sort(),
    };

    const entry = await makeCase("att-one", 17);
    const stored = await store.commitWebdavAttachment(db, commitOptions(entry));
    const listed = await store.listWebdavAttachments(db, {
      vaultId: VAULT_ID, vaultHeader: window.__att.vaultHeader, listRemoteId: LIST_ID,
    });
    const loaded = await store.loadWebdavAttachment(db, stored.key);
    const rows = await all(db, store.WEBDAV_ATTACHMENT_STORES[0]);

    const unverified = await captureError(() => store.commitWebdavAttachment(db, {
      ...commitOptions(entry),
      result: { ...entry.result, verifiedBytes: entry.attachment.size - 1 },
    }));
    const tamperedBytes = new Uint8Array(entry.result.bytes);
    tamperedBytes[0] ^= 0x20;
    const mismatched = await captureError(() => store.commitWebdavAttachment(db, {
      ...commitOptions(entry),
      result: { ...entry.result, bytes: tamperedBytes },
    }));
    const overCapEntry = await makeCase("att-big", 19);
    overCapEntry.attachment.size = EXPECTED_CAP + 1;
    overCapEntry.attachment.sha256 = "a".repeat(64);
    const overCap = await captureError(() => store.commitWebdavAttachment(db, commitOptions(overCapEntry)));
    const rowCountAfterRejections = (await all(db, store.WEBDAV_ATTACHMENT_STORES[0])).length;

    const preseeded = await openStore("attach-upgrade");
    const preserved = {
      store: [...preseeded.objectStoreNames].sort(),
    };
    db.close();
    preseeded.close();
    return {
      names, shape, stored, listed, loaded: {
        ...loaded, bytes: Array.from(loaded.bytes),
      }, rows: rows.map((row) => ({
        key: row.key, mime: row.mime, size: row.size, sha256: row.sha256,
        hasBytes: row.bytes instanceof Uint8Array,
      })),
      unverified, mismatched, overCap,
      rowCountAfterRejections,
      cap: { store: store.MAX_ATTACHMENT_BYTES, transport: transport.MAX_ATTACHMENT_BYTES },
      preserved,
      inputBytes: Array.from(entry.bytes),
    };
  });
  assert.equal(result.cap.store, EXPECTED_CAP, "store exports the 32 MiB browser cap");
  assert.equal(result.cap.transport, EXPECTED_CAP, "transport exports the same 32 MiB browser cap");
  assert.deepEqual(result.names, [
    "filters", "imports", "lists", "order", "settings", "tasks", "webdavAttachments",
  ]);
  assert.equal(result.shape.keyPath, "key");
  assert.deepEqual(result.shape.indexes, ["vaultList"]);
  assert.equal(result.stored.mime, "application/octet-stream");
  assert.equal(result.listed.length, 1);
  assert.equal("bytes" in result.listed[0], false, "list returns summaries without blobs");
  assert.equal(result.listed[0].key, result.stored.key);
  assert.equal(result.loaded.mime, "application/octet-stream");
  assert.deepEqual(result.loaded.bytes, result.inputBytes, "verified local copy reopens intact");
  assert.deepEqual(result.rows, [{
    key: result.stored.key, mime: "application/octet-stream",
    size: result.inputBytes.length, sha256: result.stored.sha256, hasBytes: true,
  }]);
  assert.equal(result.unverified.code, "unverified-download");
  assert.equal(result.mismatched.code, "hash-mismatch");
  assert.equal(result.overCap.code, "invalid-attachment");
  assert.equal(result.rowCountAfterRejections, 1, "rejected commits write no attachment row");
  assert.ok(result.preserved.store.includes("webdavAttachments"));
  await context.close();
  assert.deepEqual(errors, []);
  console.log("PASS commit/load validation, inert MIME and 32 MiB cap");
}

async function testFormat4Header(browser, origin) {
  console.log("== format-4 header local copy partition, no key material persisted");
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = await setupPage(page, origin);
  const result = await page.evaluate(async () => {
    const {
      store, openStore, all, makeCase, commitOptions, captureError,
    } = window.__att;
    const format4Header = await fetch("/tests/fixtures/webdav-encrypted/vault/lists/vault.json")
      .then((response) => response.text());
    const format4 = JSON.parse(format4Header);
    const manifest = await fetch("/tests/fixtures/webdav-encrypted/manifest.json")
      .then((response) => response.json());
    const db = await openStore("attach-format4");
    const entry = await makeCase("att-format4", 41);
    const stored = await store.commitWebdavAttachment(db, commitOptions(entry, {
      vaultId: format4.vault, vaultHeader: format4Header,
    }));
    const listed = await store.listWebdavAttachments(db, {
      vaultId: format4.vault, vaultHeader: format4Header, listRemoteId: window.__att.LIST_ID,
    });
    const loaded = await store.loadWebdavAttachment(db, stored.key);
    const rows = await all(db, store.WEBDAV_ATTACHMENT_STORES[0]);
    const headerSha256 = await window.__att.sha256Hex(new TextEncoder().encode(format4Header));
    const malformed = await captureError(() => store.commitWebdavAttachment(db, commitOptions(entry, {
      vaultId: format4.vault,
      vaultHeader: JSON.stringify({ format: 4, vault: format4.vault, salt: format4.salt, nonce: format4.nonce }),
    })));
    const future = await captureError(() => store.commitWebdavAttachment(db, commitOptions(entry, {
      vaultId: format4.vault,
      vaultHeader: JSON.stringify({ format: 5, vault: format4.vault }),
    })));
    db.close();
    return {
      stored, listed: listed.map((item) => item.key), loaded: {
        mime: loaded.mime, bytes: Array.from(loaded.bytes), sha256: loaded.sha256,
      },
      inputBytes: Array.from(entry.bytes),
      rowsText: JSON.stringify(rows),
      headerSha256,
      rowVaultHeaderSha256: rows[0]?.vaultHeaderSha256,
      malformed, future,
      forbidden: [format4.salt, format4.nonce, format4.key, manifest.passphrase],
    };
  });
  assert.equal(result.stored.vaultHeaderSha256, result.headerSha256);
  assert.deepEqual(result.listed, [result.stored.key]);
  assert.equal(result.loaded.mime, "application/octet-stream");
  assert.deepEqual(result.loaded.bytes, result.inputBytes, "format-4 verified local copy reopens intact");
  assert.equal(result.rowVaultHeaderSha256, result.headerSha256);
  for (const secret of result.forbidden) {
    assert.equal(result.rowsText.includes(secret), false,
      "local attachment record must not persist wrapped key fields or passphrase");
  }
  assert.equal(result.malformed?.code, "malformed-vault");
  assert.equal(result.future?.code, "unsupported-vault");
  await context.close();
  assert.deepEqual(errors, []);
  console.log("PASS format-4 header accepted, partitioned by exact header digest, no key material persisted");
}

async function testAbortDuringRehash(browser, origin) {
  console.log("== abort during commit rehash writes no local copy");
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = await setupPage(page, origin);
  const result = await page.evaluate(async () => {
    const { store, openStore, all, makeCase, commitOptions, captureError } = window.__att;
    const db = await openStore("attach-abort-rehash");
    const entry = await makeCase("att-rehash", 21);
    const controller = new AbortController();
    const originalDigest = SubtleCrypto.prototype.digest;
    let digestCalls = 0;
    SubtleCrypto.prototype.digest = async function patchedDigest(...args) {
      const digest = await originalDigest.apply(this, args);
      digestCalls += 1;
      if (digestCalls === 1) controller.abort();
      return digest;
    };
    let error;
    try {
      error = await captureError(() => store.commitWebdavAttachment(db, commitOptions(entry, {
        signal: controller.signal,
      })));
    } finally {
      SubtleCrypto.prototype.digest = originalDigest;
    }
    const rows = await all(db, store.WEBDAV_ATTACHMENT_STORES[0]);
    db.close();
    return { error, digestCalls, aborted: controller.signal.aborted, rows };
  });
  assert.ok(result.digestCalls >= 1, "commit rehash actually started");
  assert.equal(result.aborted, true);
  assert.equal(result.error?.code, "aborted", `error=${result.error?.code} rows=${result.rows.length}`);
  assert.equal(result.rows.length, 0, "aborted rehash must not PUT a local copy");
  await context.close();
  assert.deepEqual(errors, []);
  console.log("PASS abort during rehash leaves no local record");
}

async function testAbortActiveTransaction(browser, origin) {
  console.log("== abort during active readwrite transaction rolls back put");
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = await setupPage(page, origin);
  const result = await page.evaluate(async () => {
    const { store, openStore, all, makeCase, commitOptions, captureError } = window.__att;
    const db = await openStore("attach-abort-tx");
    const entry = await makeCase("att-tx", 23);
    const controller = new AbortController();
    const originalPut = IDBObjectStore.prototype.put;
    let armed = true;
    IDBObjectStore.prototype.put = function patchedPut(...args) {
      if (armed) {
        armed = false;
        controller.abort();
      }
      return originalPut.apply(this, args);
    };
    let error;
    try {
      error = await captureError(() => store.commitWebdavAttachment(db, commitOptions(entry, {
        signal: controller.signal,
      })));
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }
    const rows = await all(db, store.WEBDAV_ATTACHMENT_STORES[0]);
    db.close();
    return { error, aborted: controller.signal.aborted, armed, rows };
  });
  assert.equal(result.aborted, true);
  assert.equal(result.armed, false, "put path was reached before abort");
  assert.equal(result.error?.code, "aborted", `error=${result.error?.code} rows=${result.rows.length}`);
  assert.equal(result.rows.length, 0, "aborted active transaction must roll back the put");
  await context.close();
  assert.deepEqual(errors, []);
  console.log("PASS abort active IDB transaction before commit");
}

async function testListingValidation(browser, origin) {
  console.log("== listing verifies one-at-a-time and omits corrupted/missing copies");
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = await setupPage(page, origin);
  const result = await page.evaluate(async () => {
    const {
      store, vaultHeader, openStore, all, rawPut, sha256Hex, makeCase,
      commitOptions, captureError, VAULT_ID, LIST_ID,
    } = window.__att;
    const db = await openStore("attach-list");
    const good = await makeCase("att-good", 31);
    const bad = await makeCase("att-bad", 37);
    const storedGood = await store.commitWebdavAttachment(db, commitOptions(good));
    const storedBad = await store.commitWebdavAttachment(db, commitOptions(bad));
    const rows = await all(db, store.WEBDAV_ATTACHMENT_STORES[0]);

    // Corrupt one stored row's bytes without changing its metadata/length.
    const badRow = rows.find((row) => row.attachmentId === "att-bad");
    const corrupted = new Uint8Array(badRow.bytes);
    corrupted[0] ^= 0x20;
    await rawPut(db, store.WEBDAV_ATTACHMENT_STORES[0], { ...badRow, bytes: corrupted });

    // Add metadata for a third attachment without any stored bytes (missing).
    const headerSha256 = await sha256Hex(new TextEncoder().encode(vaultHeader));
    const missingId = "att-missing";
    const missingSha = "b".repeat(64);
    const missingRecord = {
      key: `${VAULT_ID}\u0000${headerSha256}\u0000${missingId}\u0000${missingSha}\u00003`,
      vaultId: VAULT_ID,
      vaultHeaderSha256: headerSha256,
      listRemoteId: LIST_ID,
      attachmentId: missingId,
      taskId: "task-1",
      taskTitle: "Task",
      name: "att-missing.txt",
      mime: "application/octet-stream",
      size: 3,
      sha256: missingSha,
    };
    await rawPut(db, store.WEBDAV_ATTACHMENT_STORES[0], missingRecord);

    // Listing must not use getAll (which would load every stored blob at once).
    const originalGetAll = IDBObjectStore.prototype.getAll;
    let getAllCalls = 0;
    IDBObjectStore.prototype.getAll = function patchedGetAll(...args) {
      getAllCalls += 1;
      return originalGetAll.apply(this, args);
    };
    let listed;
    let listedFiltered;
    try {
      listed = await store.listWebdavAttachments(db);
      listedFiltered = await store.listWebdavAttachments(db, {
        vaultId: VAULT_ID, vaultHeader, listRemoteId: LIST_ID,
      });
    } finally {
      IDBObjectStore.prototype.getAll = originalGetAll;
    }

    const loadGood = await store.loadWebdavAttachment(db, storedGood.key);
    const loadBad = await captureError(() => store.loadWebdavAttachment(db, storedBad.key));
    const loadMissing = await captureError(() => store.loadWebdavAttachment(db, missingRecord.key));

    // Aborting the bounded verification pass is reported, not treated as ready.
    const controller = new AbortController();
    controller.abort();
    const abortedList = await captureError(() => store.listWebdavAttachments(db, {}, {
      signal: controller.signal,
    }));

    const rowCount = (await all(db, store.WEBDAV_ATTACHMENT_STORES[0])).length;
    db.close();
    return {
      listed: listed.map((item) => item.attachmentId),
      listedFiltered: listedFiltered.map((item) => item.attachmentId),
      keys: listed.map((item) => item.key),
      goodKey: storedGood.key,
      badKey: storedBad.key,
      loadGood: { mime: loadGood.mime, bytes: Array.from(loadGood.bytes), sha256: loadGood.sha256 },
      inputGood: Array.from(good.bytes),
      loadBad,
      loadMissing,
      abortedList,
      getAllCalls,
      rowCount,
    };
  });
  assert.equal(result.rowCount, 3, "all three raw rows are present");
  assert.deepEqual(result.listed, ["att-good"], "only re-verified copy is listed");
  assert.deepEqual(result.listedFiltered, ["att-good"]);
  assert.deepEqual(result.keys, [result.goodKey]);
  assert.equal(result.getAllCalls, 0, "listing must use cursor/single-record reads, not getAll");
  assert.equal(result.loadGood.mime, "application/octet-stream");
  assert.deepEqual(result.loadGood.bytes, result.inputGood, "verified copy remains usable inert");
  assert.equal(result.loadBad?.code, "corrupt-local");
  assert.equal(result.loadMissing?.code, "invalid-record");
  assert.equal(result.abortedList?.code, "aborted");
  await context.close();
  assert.deepEqual(errors, []);
  console.log("PASS bounded verified listing omits corrupted/missing; verified copy stays inert");
}

async function main() {
  const { server, origin } = await startServer();
  const browser = await chromium.launch({
    executablePath: chromiumPath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    await testCommitVerifyAndCap(browser, origin);
    await testFormat4Header(browser, origin);
    await testAbortDuringRehash(browser, origin);
    await testAbortActiveTransaction(browser, origin);
    await testListingValidation(browser, origin);
    console.log("PASS WebDAV attachment store: abort/rehash, active-tx rollback, bounded verified listing, 32 MiB cap");
  } finally {
    await browser.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
