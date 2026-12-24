// Direct browser checks for the isolated format-2 -> format-4 migration
// binding continuation helper. No network, no Rust peer, no production data.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const FIXTURE_V2 = path.join(__dirname, "fixtures", "webdav", "vault", "lists", "vault.json");
const FIXTURE_V4 = path.join(__dirname, "fixtures", "webdav-encrypted", "vault", "lists", "vault.json");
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

const sourceHeader = fs.readFileSync(FIXTURE_V2);
const targetHeader = fs.readFileSync(FIXTURE_V4);
const vaultId = JSON.parse(targetHeader.toString("utf8")).vault;
assert.equal(JSON.parse(sourceHeader.toString("utf8")).vault, vaultId);
const targetFingerprint = crypto.createHash("sha256").update(targetHeader).digest("hex");
const endpoint = "https://dav.example/dav/";
const account = "probe";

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

async function setupPage(page, origin) {
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/blank`, { waitUntil: "load" });
  await page.evaluate(async (fx) => {
    const module = await import("/webdav-migration-bindings.mjs");
    const store = await import("/webdav-store.mjs");
    window.__mb = { module, store, fx };
  }, {
    sourceHeader: [...sourceHeader],
    targetHeader: [...targetHeader],
    vaultId,
    targetFingerprint,
    endpoint,
    account,
  });
  await page.evaluate(async () => {
    const { store, fx } = window.__mb;
    const request = (req) => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("request failed"));
    });
    const txDone = (tx) => new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("tx failed"));
      tx.onabort = () => reject(tx.error || new Error("tx aborted"));
    });
    const openDb = (name) => new Promise((resolve, reject) => {
      const req = indexedDB.open(name, 3);
      req.onupgradeneeded = () => {
        const db = req.result;
        for (const [storeName, keyPath] of Object.entries({
          lists: "id", tasks: "id", filters: "id", settings: "key", imports: "id", order: "key",
        })) {
          if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName, { keyPath });
        }
        store.createWebdavStores(db);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("open failed"));
      req.onblocked = () => reject(new Error("blocked"));
    });
    const all = async (db, storeName) => {
      const tx = db.transaction(storeName, "readonly");
      const done = txDone(tx);
      const rows = await request(tx.objectStore(storeName).getAll());
      await done;
      return rows;
    };
    const seed = async (name, { bindings = [], outbox = [], acks = [] }) => {
      const db = await openDb(name);
      const tx = db.transaction(["webdavBindings", "webdavOutbox", "webdavAcks"], "readwrite");
      const done = txDone(tx);
      for (const row of bindings) tx.objectStore("webdavBindings").put(row);
      for (const row of outbox) tx.objectStore("webdavOutbox").put(row);
      for (const row of acks) tx.objectStore("webdavAcks").put(row);
      await done;
      return db;
    };
    const view = (value) => {
      if (value === null || value === undefined) return value;
      if (value instanceof Uint8Array) return Array.from(value);
      if (Array.isArray(value)) return value.map(view);
      if (typeof value === "object") {
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, view(item)]));
      }
      return value;
    };
    const snapshotRows = async (db) => {
      const rows = await all(db, "webdavBindings");
      const outbox = await all(db, "webdavOutbox");
      const acks = await all(db, "webdavAcks");
      return {
        bindings: rows.sort((a, b) => a.listId.localeCompare(b.listId)).map(view),
        outbox: outbox.sort((a, b) => a.path.localeCompare(b.path)).map(view),
        acks: acks.sort((a, b) => a.path.localeCompare(b.path)).map(view),
      };
    };
    const stripPin = (binding) => {
      const { vaultHeader, format, headerFingerprint, ...rest } = binding;
      return rest;
    };
    const makeBinding = ({
      listId, vaultHeader, format, device, seq, mergedSeq, remoteListId,
      bindingEndpoint = fx.endpoint, bindingAccount = fx.account, overrides = {},
    }) => {
      const row = {
        listId,
        endpoint: bindingEndpoint,
        vaultId: fx.vaultId,
        vaultHeader: new Uint8Array(vaultHeader),
        remoteListId,
        remoteList: { remoteId: remoteListId, name: "Home", registers: {} },
        maxStamp: null,
        device,
        seq,
        hlc: { ms: 0x01b000000000 + seq, counter: seq },
        account: bindingAccount,
        observed: {
          version: 1,
          cursors: seq > 0 ? { [device]: seq } : {},
          registers: { [`task\u0000${remoteListId}\u0000title`]: { stamp: "01b000000001-0000-aaaaaaaaaaaa", value: "\"History\"" } },
          eligibility: { [remoteListId]: { eligible: true, reasons: [] } },
        },
        mergedSeq,
        ...overrides,
      };
      if (format !== undefined) row.format = format;
      else delete row.format;
      return row;
    };
    const outboxRow = (listId, device, seq, changes, extra = {}) => {
      const bytes = store.encodeWebdavBatch(device, seq, changes);
      return {
        path: `lists/log/${device}-${String(seq).padStart(10, "0")}.jsonl`,
        listId, device, seq, count: changes.length, bytes, ...extra,
      };
    };
    const ackFor = (record) => ({
      path: record.path, listId: record.listId, device: record.device,
      seq: record.seq, byteLength: record.bytes.byteLength,
    });
    const change = (id, field, value, device, seq) => ({
      id, field, value,
      stamp: `${(0x01b000000000 + seq).toString(16).padStart(12, "0")}-0000-${device}`,
    });
    const scenarioRows = () => {
      const deviceA = "aaaaaaaaaaaa", deviceB = "bbbbbbbbbbbb";
      const listA = "list-a", listB = "list-b";
      const outA1 = outboxRow(listA, deviceA, 1, [change("task-a", "title", "History A1", deviceA, 1)]);
      const outA2 = outboxRow(listA, deviceA, 2, [change("task-a", "notes", "History A2", deviceA, 2)]);
      const outB1 = outboxRow(listB, deviceB, 1, [change("task-b", "title", "History B1", deviceB, 1)]);
      const bindingA = makeBinding({
        listId: listA, vaultHeader: fx.sourceHeader, format: 2, device: deviceA, seq: 2,
        mergedSeq: 2, remoteListId: "01a2a4ce-fe89-7480-b50d-ce2b59ab569a",
      });
      const bindingB = makeBinding({
        listId: listB, vaultHeader: fx.sourceHeader, format: undefined, device: deviceB, seq: 1,
        mergedSeq: 1, remoteListId: "01a2a4ce-fe8a-74da-be1f-7e4503d6f7d1",
      });
      return {
        bindings: [bindingA, bindingB],
        outbox: [outA1, outA2, outB1],
        acks: [ackFor(outA1), ackFor(outA2), ackFor(outB1)],
        listA, listB, deviceA, deviceB, outA1, outA2, outB1,
      };
    };
    const canonicalJson = (value) => {
      if (value === null || typeof value !== "object") return JSON.stringify(value);
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
      const keys = Object.keys(value).sort();
      return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
    };
    const sha256Hex = async (bytes) => Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    ).map((byte) => byte.toString(16).padStart(2, "0")).join("");
    const stateShaFor = async (covers, changes) => {
      const sorted = changes.slice().sort((left, right) =>
        left.kind.localeCompare(right.kind)
        || left.id.localeCompare(right.id)
        || left.field.localeCompare(right.field));
      const normalized = sorted.map((item) => ({
        k: item.kind, i: item.id, f: item.field,
        v: JSON.parse(canonicalJson(item.value)), t: item.stamp,
      }));
      return sha256Hex(new TextEncoder().encode(canonicalJson({ covers, changes: normalized })));
    };
    const targetFixture = async () => {
      const migrationDevice = "dddddddddddd";
      const covers = {
        "1472e9d06223": 2,
        dddddddddddd: 1,
      };
      const changes = [
        { kind: "list", id: "01a2a4ce-fe89-7480-b50d-ce2b59ab569a", field: "name", value: "Home", stamp: "01a2a4cefe89-0000-1472e9d06223" },
        { kind: "task", id: "task-a", field: "notes", value: "History A2", stamp: "01b000000002-0000-aaaaaaaaaaaa" },
      ];
      const registers = new Map(changes.map((item) => [
        `${item.kind}\u0000${item.id}\u0000${item.field}`,
        { ...item },
      ]));
      const snapName = `${migrationDevice}-0000000001.jsonl`;
      const markName = `${migrationDevice}-0000000001.snap`;
      const targetBytes = new Uint8Array(fx.targetHeader);
      const stateSha = await stateShaFor(covers, changes);
      const inventory = {
        endpoint: fx.endpoint,
        vault: { format: 4, id: fx.vaultId, root: "lists" },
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
          { kind: "vault", root: "lists", name: "vault.json", path: "lists/vault.json", size: targetBytes.byteLength, sha256: "a".repeat(64) },
          { kind: "snapshot", root: "lists", name: snapName, path: `lists/snap/${snapName}`, device: migrationDevice, seq: 1, size: 100, sha256: "b".repeat(64) },
        ],
        identity: "c".repeat(64),
        sourcePaths: ["lists/vault.json", `lists/snap/${snapName}`],
        listedPaths: [],
      };
      return {
        migrationDevice, covers, registers, changes, stateSha, inventory,
        snapshotIdentity: {
          device: migrationDevice, seq: 1, covers: { ...covers },
          registerCount: changes.length, snapshotStateSha: stateSha,
          identity: "d".repeat(64),
        },
      };
    };
    const capture = async (fn) => {
      try { return { value: await fn(), code: null }; }
      catch (error) { return { value: null, code: error?.code || error?.name || "error" }; }
    };
    window.__t = {
      openDb, all, seed, view, snapshotRows, stripPin, makeBinding, outboxRow, ackFor,
      change, scenarioRows, targetFixture, capture, request, txDone, targetFingerprint: fx.targetFingerprint,
    };
  });
}

async function main() {
  const { server, port } = await startServer();
  const origin = `http://127.0.0.1:${port}`;
  const browser = await chromium.launch({
    executablePath: chromiumPath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await setupPage(page, origin);

    // Happy path: two format-2 bindings (one legacy without `format`), rich
    // metadata, drained ACKed history, unrelated binding, idempotent retry.
    const happy = await page.evaluate(async () => {
      const { module } = window.__mb;
      const { seed, snapshotRows, makeBinding, scenarioRows, targetFixture, ackFor, outboxRow, change } = window.__t;
      const store = window.__mb.store;
      const base = scenarioRows();
      const unrelated = makeBinding({
        listId: "list-unrelated", vaultHeader: window.__mb.fx.sourceHeader, format: 2,
        device: "eeeeeeeeeeee", seq: 1, mergedSeq: 1, remoteListId: "other-list",
        bindingEndpoint: "https://other.example/dav/", bindingAccount: "other",
      });
      const unrelatedOut = outboxRow("list-unrelated", "eeeeeeeeeeee", 1, [change("task-u", "title", "Other", "eeeeeeeeeeee", 1)]);
      const unrelatedAck = ackFor(unrelatedOut);
      const db = await seed("happy", {
        bindings: [...base.bindings, unrelated],
        outbox: [...base.outbox, unrelatedOut],
        acks: [...base.acks, unrelatedAck],
      });
      const target = await targetFixture();
      const before = await snapshotRows(db);
      const pre = await module.preflightWebdavMigrationBindings(db, {
        endpoint: window.__mb.fx.endpoint,
        account: window.__mb.fx.account,
        sourceHeader: new Uint8Array(window.__mb.fx.sourceHeader),
      });
      const afterPre = await snapshotRows(db);
      const finalize = () => module.finalizeWebdavMigrationBindings(db, {
        endpoint: window.__mb.fx.endpoint,
        account: window.__mb.fx.account,
        sourceHeader: new Uint8Array(window.__mb.fx.sourceHeader),
        targetHeader: new Uint8Array(window.__mb.fx.targetHeader),
        targetHeaderFingerprint: window.__mb.fx.targetFingerprint,
        snapshotIdentity: target.snapshotIdentity,
        inventory: target.inventory,
      });
      const first = await finalize();
      const after = await snapshotRows(db);
      const second = await finalize();
      const afterRetry = await snapshotRows(db);
      const pendingA = (await store.listPendingWebdavBatches(db, base.listA)).length;
      const pendingB = (await store.listPendingWebdavBatches(db, base.listB)).length;
      const pendingU = (await store.listPendingWebdavBatches(db, "list-unrelated")).length;
      return {
        pre, afterPre, before, after, afterRetry,
        first, second, pendingA, pendingB, pendingU,
      };
    });
    assert.equal(happy.pre.ok, true);
    assert.equal(happy.pre.bindingCount, 2);
    assert.equal(happy.pre.outboxCount, 4);
    assert.equal(happy.pre.ackCount, 4);
    assert.deepEqual(happy.afterPre, happy.before, "PRE writes nothing");
    assert.equal(happy.first.ok, true);
    assert.equal(happy.first.repinned, true);
    assert.equal(happy.first.unchanged, false);
    assert.equal(happy.first.bindingCount, 2);
    assert.equal(happy.first.outboxUpdated, 0);
    assert.equal(happy.first.acksUpdated, 0);
    assert.equal(happy.first.targetHeaderFingerprint, targetFingerprint);
    assert.equal(happy.first.format, 4);
    assert.equal(happy.second.repinned, false);
    assert.equal(happy.second.unchanged, true);
    assert.deepEqual(happy.afterRetry, happy.after, "retry is a strict no-op");
    const byId = (rows) => Object.fromEntries(rows.map((row) => [row.listId, row]));
    const stripBinding = (binding) => {
      const { vaultHeader, format, headerFingerprint, ...rest } = binding;
      return rest;
    };
    const beforeBindings = byId(happy.before.bindings);
    const afterBindings = byId(happy.after.bindings);
    for (const listId of ["list-a", "list-b"]) {
      const before = beforeBindings[listId];
      const after = afterBindings[listId];
      assert.equal(after.format, 4);
      assert.equal(after.headerFingerprint, targetFingerprint);
      assert.deepEqual(after.vaultHeader, [...targetHeader]);
      assert.deepEqual(stripBinding(after), stripBinding(before),
        "binding ids, clocks, metadata, observation and mergedSeq stay unchanged");
    }
    assert.deepEqual(afterBindings["list-unrelated"], beforeBindings["list-unrelated"],
      "unrelated binding is untouched");
    assert.deepEqual(happy.after.outbox, happy.before.outbox,
      "format-2 ACKed-but-merged outbox history stays byte-for-byte format 2");
    assert.deepEqual(happy.after.acks, happy.before.acks,
      "ACK receipts stay unchanged, no future encrypted fields added to history");
    assert.equal(happy.pendingA, 0);
    assert.equal(happy.pendingB, 0);
    assert.equal(happy.pendingU, 0);
    console.log("PASS PRE gate + atomic format-2 -> format-4 binding repin + idempotent retry preserves history");

    // PRE refusals. Each case seeds a fresh DB, calls PRE, and asserts no row changed.
    const preRefusals = await page.evaluate(async () => {
      const { module } = window.__mb;
      const { seed, snapshotRows, scenarioRows, makeBinding, outboxRow, ackFor, change, capture, targetFixture } = window.__t;
      const opts = () => ({
        endpoint: window.__mb.fx.endpoint,
        account: window.__mb.fx.account,
        sourceHeader: new Uint8Array(window.__mb.fx.sourceHeader),
      });
      const run = async (name, mutate) => {
        const rows = scenarioRows();
        mutate(rows);
        const db = await seed(name, rows);
        const before = await snapshotRows(db);
        const result = await capture(() => module.preflightWebdavMigrationBindings(db, opts()));
        const after = await snapshotRows(db);
        return { code: result.code, unchanged: JSON.stringify(before) === JSON.stringify(after) };
      };
      const results = {};
      results.pending = await run("pre-pending", (rows) => {
        rows.acks = rows.acks.filter((ack) => ack.path !== rows.outA2.path);
      });
      results.ackNotMerged = await run("pre-ack-unmerged", (rows) => {
        rows.bindings[0].mergedSeq = 1;
      });
      results.legacyAck = await run("pre-legacy-ack", (rows) => {
        delete rows.bindings[0].mergedSeq;
      });
      results.pendingUnrelated = await run("pre-pending-unrelated", (rows) => {
        const out = window.__t.outboxRow("list-other", "ffffffffffff", 1, [window.__t.change("task-o", "title", "Other", "ffffffffffff", 1)]);
        rows.bindings.push(makeBinding({
          listId: "list-other", vaultHeader: window.__mb.fx.sourceHeader, format: 2,
          device: "ffffffffffff", seq: 1, mergedSeq: 0, remoteListId: "other",
          bindingEndpoint: "https://other.example/dav/", bindingAccount: "other",
        }));
        rows.outbox.push(out);
      });
      results.headerMismatch = await run("pre-header", (rows) => {
        rows.bindings[0].vaultHeader = new TextEncoder().encode(
          `{"format": 2, "vault": "${window.__mb.fx.vaultId}"}`,
        );
      });
      results.accountMismatch = await run("pre-account", (rows) => {
        rows.bindings[0].account = "other";
      });
      results.formatMismatch = await run("pre-format", async (rows) => {
        rows.bindings[0].vaultHeader = new Uint8Array(window.__mb.fx.targetHeader);
        rows.bindings[0].format = 4;
        rows.bindings[0].headerFingerprint = window.__mb.fx.targetFingerprint;
      });
      results.ackMismatch = await run("pre-ack-mismatch", (rows) => {
        rows.acks[0].byteLength += 1;
      });
      results.orphanAck = await run("pre-orphan-ack", (rows) => {
        rows.acks.push({
          path: `lists/log/${rows.deviceA}-0000000003.jsonl`, listId: rows.listA,
          device: rows.deviceA, seq: 3, byteLength: 10,
        });
      });
      results.malformedOutbox = await run("pre-malformed-outbox", (rows) => {
        rows.outbox[0].bytes = new Uint8Array([0xff, 0xfe]);
      });
      results.wrongVaultOption = await (async () => {
        const rows = scenarioRows();
        const db = await seed("pre-vault-option", rows);
        const before = await snapshotRows(db);
        const result = await capture(() => module.preflightWebdavMigrationBindings(db, {
          ...opts(), vaultId: "other-vault",
        }));
        const after = await snapshotRows(db);
        return { code: result.code, unchanged: JSON.stringify(before) === JSON.stringify(after) };
      })();
      return results;
    });
    assert.deepEqual(preRefusals.pending, { code: "pending-edits", unchanged: true });
    assert.deepEqual(preRefusals.ackNotMerged, { code: "ack-not-merged", unchanged: true });
    assert.deepEqual(preRefusals.legacyAck, { code: "ack-not-merged", unchanged: true });
    assert.deepEqual(preRefusals.pendingUnrelated, { code: "pending-edits", unchanged: true });
    assert.deepEqual(preRefusals.headerMismatch, { code: "vault-changed", unchanged: true });
    assert.deepEqual(preRefusals.accountMismatch, { code: "account-mismatch", unchanged: true });
    assert.deepEqual(preRefusals.formatMismatch, { code: "vault-changed", unchanged: true });
    assert.deepEqual(preRefusals.ackMismatch, { code: "ack-mismatch", unchanged: true });
    assert.deepEqual(preRefusals.orphanAck, { code: "ack-without-outbox", unchanged: true });
    assert.deepEqual(preRefusals.malformedOutbox, { code: "invalid-outbox", unchanged: true });
    assert.deepEqual(preRefusals.wrongVaultOption, { code: "vault-changed", unchanged: true });
    console.log("PASS PRE fails closed on pending, ack-not-merged, mismatched scope/header and malformed evidence");

    // POST refusals and atomic concurrent-change guard. All leave rows unchanged.
    const postRefusals = await page.evaluate(async () => {
      const { module } = window.__mb;
      const { seed, snapshotRows, scenarioRows, targetFixture, capture, makeBinding } = window.__t;
      const target = await targetFixture();
      const baseOpts = () => ({
        endpoint: window.__mb.fx.endpoint,
        account: window.__mb.fx.account,
        sourceHeader: new Uint8Array(window.__mb.fx.sourceHeader),
        targetHeader: new Uint8Array(window.__mb.fx.targetHeader),
        targetHeaderFingerprint: window.__mb.fx.targetFingerprint,
        snapshotIdentity: target.snapshotIdentity,
        inventory: target.inventory,
      });
      const run = async (name, mutateRows, mutateOptions) => {
        const rows = scenarioRows();
        if (mutateRows) mutateRows(rows);
        const db = await seed(name, rows);
        const before = await snapshotRows(db);
        const opts = baseOpts();
        if (mutateOptions) mutateOptions(opts, target);
        const result = await capture(() => module.finalizeWebdavMigrationBindings(db, opts));
        const after = await snapshotRows(db);
        return { code: result.code, unchanged: JSON.stringify(before) === JSON.stringify(after) };
      };
      const results = {};
      results.sourceDowngrade = await run("post-source-f4", null, (opts) => {
        opts.sourceHeader = new Uint8Array(window.__mb.fx.targetHeader);
      });
      results.targetDowngrade = await run("post-target-f2", null, (opts) => {
        opts.targetHeader = new Uint8Array(window.__mb.fx.sourceHeader);
      });
      results.headerMismatch = await run("post-inv-header", null, (opts) => {
        opts.inventory = { ...target.inventory, vaultHeader: new Uint8Array(window.__mb.fx.sourceHeader) };
      });
      results.stateShaMismatch = await run("post-state-sha", null, (opts) => {
        opts.snapshotIdentity = { ...target.snapshotIdentity, snapshotStateSha: "e".repeat(64) };
      });
      results.snapshotCoversMismatch = await run("post-covers", null, (opts) => {
        opts.snapshotIdentity = { ...target.snapshotIdentity, covers: { ...target.covers, extra: 7 } };
      });
      results.inventoryRegisterMismatch = await run("post-register", null, (opts) => {
        const registers = new Map(opts.inventory.registers);
        const firstKey = [...registers.keys()][0];
        registers.set(firstKey, { ...registers.get(firstKey), value: "Tampered" });
        opts.inventory = { ...opts.inventory, registers };
      });
      results.inventoryEndpoint = await run("post-endpoint", null, (opts) => {
        opts.inventory = { ...opts.inventory, endpoint: "https://other.example/dav/" };
      });
      results.inventoryMissingMark = await run("post-mark", null, (opts) => {
        opts.inventory = {
          ...opts.inventory,
          collections: {
            ...opts.inventory.collections,
            "lists/log": { present: true, status: 207, names: [] },
          },
        };
      });
      results.inventoryExtraLog = await run("post-extra-log", null, (opts) => {
        opts.inventory = {
          ...opts.inventory,
          collections: {
            ...opts.inventory.collections,
            "lists/log": {
              present: true, status: 207,
              names: [...opts.inventory.collections["lists/log"].names, "dddddddddddd-0000000002.jsonl"],
            },
          },
          sources: [
            ...opts.inventory.sources,
            { kind: "log", root: "lists", name: "dddddddddddd-0000000002.jsonl", path: "lists/log/dddddddddddd-0000000002.jsonl", device: "dddddddddddd", seq: 2, size: 10, sha256: "f".repeat(64) },
          ],
        };
      });
      results.badFingerprint = await run("post-fp", null, (opts) => {
        opts.targetHeaderFingerprint = "not-a-fingerprint";
      });
      results.pendingLocal = await run("post-pending", (rows) => {
        rows.acks = rows.acks.filter((ack) => ack.path !== rows.outA1.path);
      });
      results.mixedBinding = await run("post-mixed", (rows) => {
        rows.bindings[0].vaultHeader = new Uint8Array(window.__mb.fx.targetHeader);
        rows.bindings[0].format = 4;
        rows.bindings[0].headerFingerprint = window.__mb.fx.targetFingerprint;
      });
      // Concurrent local change after the validation snapshot but before commit:
      // wrap db.transaction so the commit transaction is queued after a local edit.
      const concurrentRows = scenarioRows();
      const concurrentDb = await seed("post-concurrent", concurrentRows);
      const concurrentBefore = await snapshotRows(concurrentDb);
      const realTransaction = concurrentDb.transaction.bind(concurrentDb);
      let mutated = false;
      const wrappedDb = {
        transaction(stores, mode) {
          if (mode === "readwrite" && !mutated) {
            mutated = true;
            const mtx = realTransaction(["webdavBindings"], "readwrite");
            const request = mtx.objectStore("webdavBindings").get("list-a");
            request.onsuccess = () => {
              const row = request.result;
              row.hlc = { ...row.hlc, counter: row.hlc.counter + 77 };
              mtx.objectStore("webdavBindings").put(row);
            };
          }
          return realTransaction(stores, mode);
        },
      };
      const concurrent = await capture(() => module.finalizeWebdavMigrationBindings(wrappedDb, baseOpts()));
      const concurrentAfter = await snapshotRows(concurrentDb);
      const concurrentBinding = concurrentAfter.bindings.find((row) => row.listId === "list-a");
      results.concurrent = {
        code: concurrent.code,
        repinned: concurrentBinding.vaultHeader.every(
          (byte, index) => byte === window.__mb.fx.targetHeader[index],
        ),
        format: concurrentBinding.format,
        mutated: mutated,
        oldHeaderPreserved: JSON.stringify(concurrentBinding.vaultHeader)
          === JSON.stringify(window.__mb.fx.sourceHeader),
      };
      return results;
    });
    assert.deepEqual(postRefusals.sourceDowngrade, { code: "format-downgrade-refused", unchanged: true });
    assert.deepEqual(postRefusals.targetDowngrade, { code: "format-downgrade-refused", unchanged: true });
    assert.deepEqual(postRefusals.headerMismatch, { code: "invalid-inventory", unchanged: true });
    assert.deepEqual(postRefusals.stateShaMismatch, { code: "snapshot-mismatch", unchanged: true });
    assert.deepEqual(postRefusals.snapshotCoversMismatch, { code: "snapshot-mismatch", unchanged: true });
    assert.deepEqual(postRefusals.inventoryRegisterMismatch, { code: "snapshot-mismatch", unchanged: true });
    assert.deepEqual(postRefusals.inventoryEndpoint, { code: "endpoint-mismatch", unchanged: true });
    assert.deepEqual(postRefusals.inventoryMissingMark, { code: "invalid-inventory", unchanged: true });
    assert.deepEqual(postRefusals.inventoryExtraLog, { code: "invalid-inventory", unchanged: true });
    assert.deepEqual(postRefusals.badFingerprint, { code: "invalid-header-fingerprint", unchanged: true });
    assert.deepEqual(postRefusals.pendingLocal, { code: "pending-edits", unchanged: true });
    assert.deepEqual(postRefusals.mixedBinding, { code: "ambiguous-binding", unchanged: true });
    assert.equal(postRefusals.concurrent.code, "concurrent-change");
    assert.equal(postRefusals.concurrent.repinned, false);
    assert.equal(postRefusals.concurrent.format, 2);
    assert.equal(postRefusals.concurrent.mutated, true);
    assert.equal(postRefusals.concurrent.oldHeaderPreserved, true);
    console.log("PASS POST verifies headers/inventory/snapshot identity and refuses downgrade, tamper and concurrent change");

    assert.deepEqual(pageErrors, []);
    console.log("ALL WEBDAV MIGRATION BINDING CHECKS PASSED");
    await context.close();
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
