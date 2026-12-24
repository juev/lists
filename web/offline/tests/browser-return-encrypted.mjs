// Real-Chromium encrypted (format-4) browser return checks: read-only preview,
// fresh confirmation, one sealed conditional append, authenticated retry/no-op
// and S62 format change refusal. Loopback native fixture only; no mutations.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { sealedLength, unlockSealedVault } from "../webdav-seal.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const FIXTURE = path.join(__dirname, "fixtures", "webdav-encrypted");
const PLAINTEXT_FIXTURE = path.join(__dirname, "fixtures", "webdav", "vault");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(FIXTURE, "manifest.json"), "utf8"));
const PASS = MANIFEST.passphrase;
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
const NEW_TASK = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const EXTRA_TASK = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OLD_TITLE = "Call electrician about outlets";
const OLD_NOTES = "Ask about the kitchen outlets and the new circuit.";
const NEW_TITLE = "Encrypted returned title";
const NEW_NOTES = "Encrypted returned notes";
const USER = "probe";
const PASSWORD = "encrypted-return-secret-809";

const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const canonicalJson = (value) => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
};
const stagedContentDigest = (record) => crypto.createHash("sha256").update(canonicalJson({
  version: record.version, scope: record.scope, endpoint: record.endpoint,
  account: record.account, listId: record.listId, vaultId: record.vaultId,
  format: record.format, path: record.path, device: record.device, seq: record.seq,
  changes: record.changes, vaultHeaderDigest: record.vaultHeaderDigest,
  inventoryIdentity: record.inventoryIdentity, sourceDigest: record.sourceDigest,
  previewDigest: record.previewDigest, selectedKeys: record.selectedKeys,
})).digest("hex");
function loadTree(root) {
  const map = new Map();
  const walk = (directory, relative) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else map.set(rel, fs.readFileSync(full));
    }
  };
  walk(root, "");
  return map;
}
const files = loadTree(path.join(FIXTURE, "vault"));
const original = new Map([...files].map(([key, value]) => [key, Buffer.from(value)]));
const plaintextFiles = loadTree(PLAINTEXT_FIXTURE);
const HEADER_RAW = files.get("lists/vault.json");
const HEADER = JSON.parse(HEADER_RAW.toString("utf8"));
assert.equal(HEADER.format, 4);
assert.equal(JSON.parse(plaintextFiles.get("lists/vault.json").toString("utf8")).vault, HEADER.vault);

function xmlEscape(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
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
  const state = {
    files: new Map(files), requests: [], onDav: null, hidden: new Set(), lost: false,
    vaultGets: 0, swapAtVaultGet: 0, swapFiles: null,
  };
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
        res.end("<!doctype html><title>encrypted return test</title>");
        return;
      }
      if (pathname.startsWith("/offline/")) {
        const target = path.resolve(APP_ROOT, pathname.slice("/offline/".length));
        if (target.startsWith(APP_ROOT + path.sep)) {
          try {
            const payload = fs.readFileSync(target);
            const type = target.endsWith(".mjs") || target.endsWith(".js")
              ? "text/javascript; charset=utf-8" : "application/octet-stream";
            res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
            res.end(payload);
            return;
          } catch { /* 404 */ }
        }
        res.writeHead(404).end();
        return;
      }
      if (pathname.startsWith("/dav/")) {
        const rel = pathname.slice("/dav/".length);
        state.requests.push({
          method: req.method, path: pathname, rel,
          headers: { ...req.headers }, body: Buffer.from(body),
        });
        if (state.onDav) {
          const hook = state.onDav;
          state.onDav = null;
          await hook(req.method, rel);
        }
        const send = (status, headers = {}, payload = Buffer.alloc(0)) => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(status, { Connection: "close", "Cache-Control": "no-store", ...headers });
          res.end(payload);
        };
        if (req.method === "GET") {
          if (rel === "lists/vault.json") {
            state.vaultGets += 1;
            if (state.swapAtVaultGet && state.vaultGets === state.swapAtVaultGet) {
              state.files = new Map(state.swapFiles);
              state.swapAtVaultGet = 0;
            }
          }
          if (state.hidden.has(rel) || !state.files.has(rel)) return send(404);
          return send(200, { "Content-Type": "application/octet-stream" }, state.files.get(rel));
        }
        if (req.method === "PROPFIND") {
          const match = /^(lists\/(?:log|snap)|lists\/v1\/(?:log|snap))\/$/.exec(rel);
          if (!match) return send(404);
          const collection = `${match[1]}/`;
          const names = [];
          for (const file of state.files.keys()) {
            if (state.hidden.has(file) || !file.startsWith(collection)) continue;
            const rest = file.slice(collection.length);
            if (!rest || rest.includes("/")) continue;
            names.push(rest);
          }
          names.sort();
          if (!names.length) return send(404);
          const xml = listingXml(`/dav/${collection}`, names);
          return send(207, { "Content-Type": "application/xml; charset=utf-8" }, Buffer.from(xml));
        }
        if (req.method === "PUT" && rel.startsWith("lists/log/")) {
          if (req.headers["if-none-match"] !== "*") return send(428);
          if (state.files.has(rel)) return send(412);
          state.files.set(rel, Buffer.from(body));
          if (state.lost) {
            state.lost = false;
            req.socket.destroy();
            return;
          }
          return send(201);
        }
        return send(405);
      }
      res.writeHead(404).end();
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
    state,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function setupPage(page, origin) {
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/blank`, { waitUntil: "load" });
  await page.evaluate(async ({ HOME_ID, TARGET_ID, NEW_ID, EXTRA_ID, USERNAME, SECRET, PASSPHRASE }) => {
    const run = await import("/offline/browser-return-run.mjs");
    const list = {
      id: HOME_ID, name: "Home", color: "", icon: "", archived: false, sort: "manual",
      showDone: false, defaultPriority: "none", defaultDueToday: false,
    };
    const inbox = { ...list, id: "inbox", name: "" };
    const task = (id, title, notes = "") => ({
      id, list: HOME_ID, parent: null, title, notes,
      start: null, due: null, remind: null, priority: "none", tags: [],
      repeat: null, done: null, wontDo: false, project: false, attachments: [],
    });
    let browserTitle = "Encrypted returned title";
    let browserNotes = "Encrypted returned notes";
    let baseTitle = "Call electrician about outlets";
    let baseNotes = "Ask about the kitchen outlets and the new circuit.";
    let extraTask = null;
    window.__returnTest = {
      run, HOME: HOME_ID, TARGET: TARGET_ID, NEW_ID, previews: [],
      options: { endpoint: "", username: USERNAME, password: SECRET, passphrase: PASSPHRASE, listId: HOME_ID },
      loadSource: async () => ({
        base: {
          format: "lists", version: 1, exported: "2026-01-01T10:00", lists: [inbox, list],
          tasks: [task(TARGET_ID, baseTitle, baseNotes)],
        },
        browser: {
          format: "lists", version: 1, exported: "2026-12-24T12:00", lists: [inbox, list],
          tasks: [
            task(TARGET_ID, browserTitle, browserNotes),
            task(NEW_ID, "  New encrypted task  ", ""),
            ...(extraTask ? [extraTask] : []),
          ],
        },
      }),
      setBrowserTitle: (title) => { browserTitle = title; },
      addExtraTask: () => { extraTask = task(EXTRA_ID, "Encrypted lost task", ""); },
    };
  }, { HOME_ID: HOME, TARGET_ID: TARGET, NEW_ID: NEW_TASK, EXTRA_ID: EXTRA_TASK,
    USERNAME: USER, SECRET: PASSWORD, PASSPHRASE: PASS });
  return pageErrors;
}

async function readStagedFromPage(page) {
  return page.evaluate(async () => {
    const databases = await indexedDB.databases();
    if (!databases.some((entry) => entry.name === "lists-browser-return-staged")) return [];
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-browser-return-staged");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("open failed"));
    });
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction("staged", "readonly");
      const request = tx.objectStore("staged").getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("read failed"));
    });
    db.close();
    return rows;
  });
}

async function writeStagedToPage(page, record) {
  await page.evaluate(async (next) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-browser-return-staged");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("open failed"));
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction("staged", "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error("write failed"));
      tx.onabort = () => reject(tx.error || new Error("write aborted"));
      const store = tx.objectStore("staged");
      store.clear();
      store.put(next);
    });
    db.close();
  }, record);
}

async function inspect(page, options) {
  return page.evaluate(async (opts) => {
    const t = window.__returnTest;
    try {
      const databasesBefore = (await indexedDB.databases()).length;
      const preview = await t.run.inspectReturn(opts, t.loadSource);
      const databasesAfter = (await indexedDB.databases()).length;
      const previewId = t.previews.push(preview) - 1;
      return { ok: true, databasesBefore, databasesAfter, preview, previewId, serialized: JSON.stringify(preview) };
    } catch (error) {
      return { ok: false, code: error?.code ?? error?.name, message: error?.message };
    }
  }, options);
}

async function apply(page, options, preview, keys) {
  return page.evaluate(async ({ opts, previewId, selected }) => {
    const t = window.__returnTest;
    try {
      const result = await t.run.applyReturn(opts, t.loadSource, t.previews[previewId], selected);
      return { ok: true, result, serialized: JSON.stringify(result) };
    } catch (error) {
      return { ok: false, code: error?.code ?? error?.name, message: error?.message };
    }
  }, { opts: options, previewId: preview.previewId ?? preview, selected: keys });
}

async function main() {
  const browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ["--no-sandbox"] });
  const server = await startServer();
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = await setupPage(page, server.origin);
  try {
    const options = {
      endpoint: server.endpoint, username: USER, password: PASSWORD, passphrase: PASS, listId: HOME,
    };

    // Preview is read-only, creates no storage and contains no passphrase.
    const first = await inspect(page, options);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.databasesBefore, 0);
    assert.equal(first.databasesAfter, 0);
    assert.equal(first.serialized.includes(PASS), false, "preview leaks no passphrase");
    const keys = first.preview.rows.map((row) => row.key);
    assert.ok(keys.includes(`update:${TARGET}:title`), keys.join(","));
    assert.ok(keys.includes(`update:${TARGET}:notes`), keys.join(","));
    assert.ok(keys.includes(`create:${NEW_TASK}`), keys.join(","));
    assert.equal(server.state.requests.some((item) => item.method === "PUT"), false, "preview must not write");
    assert.equal(server.state.files.size, original.size);

    // Missing/wrong passphrase fail closed with no write.
    for (const [passphrase, code] of [[undefined, "encrypted-vault"], ["wrong", "wrong-passphrase"]]) {
      const opts = { ...options };
      if (passphrase === undefined) delete opts.passphrase;
      else opts.passphrase = passphrase;
      const failed = await inspect(page, opts);
      assert.equal(failed.ok, false, code);
      assert.equal(failed.code, code);
    }
    assert.equal(server.state.requests.some((item) => item.method === "PUT"), false);

    // Fresh confirmation required: wrong passphrase during apply writes nothing.
    const wrongApply = await apply(page, { ...options, passphrase: "wrong" }, first.previewId,
      [`update:${TARGET}:title`, `create:${NEW_TASK}`]);
    assert.equal(wrongApply.ok, false);
    assert.equal(wrongApply.code, "wrong-passphrase");
    assert.equal(server.state.requests.some((item) => item.method === "PUT"), false);

    // Source change and remote vault change after preview make it stale without any write.
    const held = await inspect(page, options);
    await page.evaluate(() => window.__returnTest.setBrowserTitle("Changed after encrypted preview"));
    const staleSource = await apply(page, options, held.previewId, [`update:${TARGET}:title`]);
    assert.equal(staleSource.ok, false);
    assert.equal(staleSource.code, "stale-preview");
    await page.evaluate((title) => window.__returnTest.setBrowserTitle(title), NEW_TITLE);
    assert.equal(server.state.requests.some((item) => item.method === "PUT"), false);

    const heldVault = await inspect(page, options);
    const rewrapped = await (await unlockSealedVault(PASS, HEADER.vault, HEADER)).rewrap(PASS);
    const rewrappedHeader = Buffer.from(JSON.stringify({
      format: 4, vault: HEADER.vault, ...rewrapped.wrapped,
    }));
    server.state.files.set("lists/vault.json", rewrappedHeader);
    const staleHeader = await apply(page, options, heldVault.previewId, [`update:${TARGET}:title`]);
    assert.equal(staleHeader.ok, false);
    assert.equal(staleHeader.code, "stale-preview");
    assert.equal(server.state.requests.some((item) => item.method === "PUT"), false);
    server.state.files.set("lists/vault.json", HEADER_RAW);

    // S62: a format-4 preview cannot proceed after the storage is replaced by
    // plaintext format 2 with the same vault id.
    const heldFormat = await inspect(page, options);
    server.state.files = new Map(plaintextFiles);
    const staleFormat = await apply(page, options, heldFormat.previewId, [`update:${TARGET}:title`]);
    assert.equal(staleFormat.ok, false);
    assert.equal(staleFormat.code, "stale-preview");
    assert.equal(server.state.requests.some((item) => item.method === "PUT"), false);
    assert.deepEqual(server.state.files.get("lists/vault.json"),
      plaintextFiles.get("lists/vault.json"), "format-2 replacement must remain untouched");
    server.state.files = new Map(original);

    // Format-4 preflight must reject a stable plaintext format-2 replacement
    // with the same vault id, even when a passphrase was supplied; never send
    // a plaintext journal for a requested format-4 unlock.
    server.state.files = new Map(original);
    server.state.requests.length = 0;
    server.state.vaultGets = 0;
    server.state.swapAtVaultGet = 2;
    server.state.swapFiles = plaintextFiles;
    const downgraded = await page.evaluate(async ({ opts, selected }) => {
      const t = window.__returnTest;
      try {
        const preview = await t.run.inspectReturn(opts, t.loadSource);
        let apply = null;
        try {
          apply = await t.run.applyReturn(opts, t.loadSource, preview, selected);
        } catch (error) {
          apply = { ok: false, code: error?.code ?? error?.name, message: error?.message };
        }
        return { ok: true, rows: preview.rows.map((row) => row.key), apply };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, { opts: options, selected: [`update:${TARGET}:title`] });
    assert.equal(downgraded.ok, false,
      `format-4 preflight downgrade must fail closed: ${JSON.stringify(downgraded)}`);
    assert.equal(downgraded.code, "vault-changed");
    assert.equal(server.state.requests.some((item) => item.method === "PUT"), false,
      "format-4 downgrade must not send a plaintext journal");
    assert.deepEqual(server.state.files.get("lists/vault.json"), plaintextFiles.get("lists/vault.json"));
    assert.equal(server.state.files.size, plaintextFiles.size,
      "plaintext replacement tree must remain untouched");
    server.state.swapFiles = null;
    server.state.swapAtVaultGet = 0;
    server.state.files = new Map(original);

    // A format-4 unlock request (passphrase supplied) must never fall back to
    // reading or writing plaintext format 2.
    server.state.files = new Map(plaintextFiles);
    server.state.requests.length = 0;
    const plaintextWithPassphrase = await page.evaluate(async ({ opts, selected }) => {
      const t = window.__returnTest;
      try {
        const preview = await t.run.inspectReturn(opts, t.loadSource);
        let apply = null;
        try {
          apply = await t.run.applyReturn(opts, t.loadSource, preview, selected);
        } catch (error) {
          apply = { ok: false, code: error?.code ?? error?.name, message: error?.message };
        }
        return { ok: true, apply };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, { opts: options, selected: [`update:${TARGET}:title`] });
    assert.equal(plaintextWithPassphrase.ok, false, JSON.stringify(plaintextWithPassphrase));
    assert.equal(plaintextWithPassphrase.code, "vault-changed");
    assert.equal(server.state.requests.some((item) => item.method === "PUT"), false,
      "passphrase unlock must not send plaintext");
    assert.deepEqual(server.state.files.get("lists/vault.json"), plaintextFiles.get("lists/vault.json"));
    assert.equal(server.state.files.size, plaintextFiles.size);
    server.state.files = new Map(original);

    // Apply selected update + create: one conditional sealed batch and exact readback.
    const applied = await inspect(page, options);
    assert.equal(applied.ok, true);
    server.state.requests.length = 0;
    const result = await apply(page, options, applied.previewId, [
      `update:${TARGET}:title`, `update:${TARGET}:notes`, `create:${NEW_TASK}`,
    ]);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.result.status, "ok");
    assert.equal(result.result.applied, 5);
    assert.equal(result.result.written, true);
    assert.equal(result.serialized.includes(PASS), false, "result leaks no passphrase");
    const puts = server.state.requests.filter((item) => item.method === "PUT");
    assert.equal(puts.length, 1, "exactly one conditional sealed append");
    assert.equal(puts[0].headers["if-none-match"], "*");
    const putPath = puts[0].rel;
    assert.match(putPath, /^lists\/log\/[0-9a-f]{12}-0000000001\.jsonl$/);
    const wire = server.state.files.get(putPath);
    assert.deepEqual(wire, puts[0].body, "fresh readback equals conditional PUT body");
    assert.equal(wire.subarray(0, 4).toString("latin1"), "LSE1");
    assert.equal(wire.toString("utf8").includes(NEW_TITLE), false);
    assert.equal(wire.toString("utf8").includes(NEW_TASK), false);
    const device = putPath.slice("lists/log/".length, "lists/log/".length + 12);
    const codec = await unlockSealedVault(PASS, HEADER.vault, HEADER);
    const logicalPath = `lists/log/${device}-0000000001.jsonl`;
    const plain = codec.open(logicalPath, new Uint8Array(wire));
    assert.ok(plain, "sealed append opens under the vault key at its logical path");
    assert.equal(sealedLength(plain.length), wire.length);
    const lines = Buffer.from(plain).toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines[0].v, 2);
    assert.equal(lines[0].device, device);
    assert.equal(lines[0].seq, 1);
    assert.equal(lines[0].count, 5);
    assert.equal(lines.length, 6);
    assert.deepEqual(lines.slice(1).map((change) => `${change.i}:${change.f}`), [
      `${TARGET}:notes`, `${TARGET}:title`,
      `${NEW_TASK}:list`, `${NEW_TASK}:pos`, `${NEW_TASK}:title`,
    ]);
    for (const change of lines.slice(1)) {
      assert.equal(change.k, "task");
      assert.match(change.t, /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    }
    assert.equal(new Set(lines.slice(1).map((change) => change.t)).size, 5);
    assert.equal(Buffer.from(plain).toString("utf8").includes("deleted"), false);
    assert.equal(Buffer.from(plain).toString("utf8").includes("attachment"), false);
    for (const [key, value] of original) {
      if (key === "lists/vault.json") continue;
      assert.deepEqual(server.state.files.get(key), value, `existing encrypted file preserved: ${key}`);
    }
    assert.equal(server.state.files.get(putPath), wire);

    // Repeat preview sees the applied state; apply is a no-op with no extra PUT.
    const repeat = await inspect(page, options);
    assert.equal(repeat.ok, true);
    assert.deepEqual(repeat.preview.rows.filter((row) => row.kind === "update" || row.kind === "create")
      .map((row) => row.key), []);
    assert.equal(server.state.requests.filter((item) => item.method === "PUT").length, 1);
    const noop = await apply(page, options, repeat.previewId, []);
    assert.equal(noop.ok, true);
    assert.equal(noop.result.status, "empty");
    assert.equal(server.state.requests.filter((item) => item.method === "PUT").length, 1);

    // A committed encrypted append with a lost response whose object is
    // temporarily invisible must retain its staged path across reload and
    // never append a second sealed journal under a fresh path.
    await page.evaluate(() => window.__returnTest.addExtraTask());
    const extraPreview = await inspect(page, options);
    assert.equal(extraPreview.ok, true, JSON.stringify(extraPreview));
    assert.ok(extraPreview.preview.rows.some((row) => row.key === `create:${EXTRA_TASK}`));
    const beforeExtraFiles = new Set(server.state.files.keys());
    const beforeExtraPuts = server.state.requests.filter((item) => item.method === "PUT").length;
    server.state.lost = true;
    const extraApply = await apply(page, options, extraPreview.previewId, [`create:${EXTRA_TASK}`]);
    assert.equal(extraApply.ok, false, JSON.stringify(extraApply));
    assert.equal(extraApply.code, "pending");
    const extraAdded = [...server.state.files.keys()].filter((key) => !beforeExtraFiles.has(key));
    assert.equal(extraAdded.length, 1);
    const extraPath = extraAdded[0];
    server.state.hidden.add(extraPath);
    const putsAfterExtra = server.state.requests.filter((item) => item.method === "PUT").length;
    assert.equal(putsAfterExtra, beforeExtraPuts + 1);

    const extraStaged = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("lists-browser-return-staged");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error("open failed"));
      });
      const rows = await new Promise((resolve, reject) => {
        const tx = db.transaction("staged", "readonly");
        const request = tx.objectStore("staged").getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error("read failed"));
      });
      db.close();
      return { paths: rows.map((row) => row.path), serialized: JSON.stringify(rows) };
    });
    assert.deepEqual(extraStaged.paths, [extraPath]);
    assert.equal(extraStaged.serialized.includes(PASS), false, "staged encrypted receipt stores no passphrase");
    const stagedExtraRows = await readStagedFromPage(page);
    assert.equal(stagedExtraRows.length, 1);
    const originalExtraRecord = stagedExtraRows[0];

    const emptyStampExtra = structuredClone(originalExtraRecord);
    emptyStampExtra.changes[0].stamp = "";
    emptyStampExtra.contentDigest = stagedContentDigest(emptyStampExtra);
    await writeStagedToPage(page, emptyStampExtra);
    const emptyStampExtraResume = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(emptyStampExtraResume.ok, false, JSON.stringify(emptyStampExtraResume));
    assert.equal(emptyStampExtraResume.code, "staged-corrupt");
    assert.equal(server.state.requests.filter((item) => item.method === "PUT").length, putsAfterExtra,
      "empty encrypted staged stamp must block before any PUT");
    await writeStagedToPage(page, originalExtraRecord);

    const obsoleteExtra = structuredClone(originalExtraRecord);
    const extraDevice = obsoleteExtra.device;
    obsoleteExtra.changes = obsoleteExtra.changes.map((change, index) => ({
      ...change,
      stamp: `000000000001-${(index + 1).toString(16).padStart(4, "0")}-${extraDevice}`,
    }));
    obsoleteExtra.contentDigest = stagedContentDigest(obsoleteExtra);
    await writeStagedToPage(page, obsoleteExtra);
    const obsoleteExtraResume = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(obsoleteExtraResume.ok, false, JSON.stringify(obsoleteExtraResume));
    assert.equal(obsoleteExtraResume.code, "resume-blocked");
    assert.match(obsoleteExtraResume.message, /stamp is not strictly fresh and monotonic/i);
    assert.equal(server.state.requests.filter((item) => item.method === "PUT").length, putsAfterExtra,
      "obsolete encrypted staged stamp must block before any PUT");
    assert.deepEqual((await readStagedFromPage(page)).map((row) => row.path), [extraPath]);
    await writeStagedToPage(page, originalExtraRecord);

    const hiddenExtra = await inspect(page, options);
    assert.equal(hiddenExtra.ok, false, JSON.stringify(hiddenExtra));
    assert.equal(hiddenExtra.code, "unresolved-return");
    assert.match(hiddenExtra.message, /staged|uncertain/i);
    assert.equal(server.state.requests.filter((item) => item.method === "PUT").length, putsAfterExtra,
      "hidden staged encrypted object must not trigger another sealed PUT");

    await page.goto(`${server.origin}/blank`, { waitUntil: "load" });
    const reloadPageErrors = await setupPage(page, server.origin);
    await page.evaluate(() => window.__returnTest.addExtraTask());
    const afterReloadExtra = await inspect(page, options);
    assert.equal(afterReloadExtra.ok, false, JSON.stringify(afterReloadExtra));
    assert.equal(afterReloadExtra.code, "unresolved-return", "encrypted staged path persists across reload");
    assert.equal(server.state.requests.filter((item) => item.method === "PUT").length, putsAfterExtra);

    server.state.hidden.delete(extraPath);
    const confirmedExtra = await inspect(page, options);
    assert.equal(confirmedExtra.ok, true, JSON.stringify(confirmedExtra));
    assert.deepEqual(confirmedExtra.preview.rows
      .filter((row) => row.kind === "update" || row.kind === "create")
      .map((row) => row.key), [], "authenticated confirmation sees the sealed batch as already applied");
    const confirmedResume = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(confirmedResume.ok, true, JSON.stringify(confirmedResume));
    assert.equal(confirmedResume.result.status, "already-committed");
    assert.equal(confirmedResume.result.written, false);
    assert.equal(confirmedResume.result.path, extraPath);
    assert.equal(server.state.requests.filter((item) => item.method === "PUT").length, putsAfterExtra,
      "authenticated exact confirmation resolves without another PUT");
    const dbsAfter = await page.evaluate(async () => (await indexedDB.databases()).map((entry) => entry.name));
    assert.equal(dbsAfter.includes("lists-browser-return-staged"), false);
    assert.deepEqual(reloadPageErrors, []);

    assert.deepEqual(pageErrors, []);
    console.log("PASS encrypted browser return: read-only preview, fresh confirmation, sealed no-op append, S62");
  } finally {
    await context.close();
    await server.close();
    await browser.close();
  }
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
