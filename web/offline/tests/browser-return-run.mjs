// Focused real-Chrome checks for the low-level browser-return WebDAV runner.
// Loopback only, checked-in format-2 vault copied into memory, synthetic
// snapshots and credentials, no database writes and no fixture mutation.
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
const NEW_TASK = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NEW_TASK_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const NEW_TASK_3 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const NEW_TASK_4 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const NEW_TASK_5 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const NEW_TASK_6 = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const MAX_ORACLE_STAMP = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "webdav", "oracle-fields.json"), "utf8"),
).reduce((max, row) => (typeof row[4] === "string" && row[4] > max ? row[4] : max), "");
const USER = "probe";
const PASSWORD = "browser-return-secret-724";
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
  const hidden = new Set();
  const unlisted = new Set();
  const hooks = { lost: false, lostBeforeCommit: false, delayListing: false };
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
        res.end("<!doctype html><title>browser-return-run test</title>");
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
        if (hooks.onDav) {
          const hook = hooks.onDav;
          hooks.onDav = null;
          await hook(req.method, rel);
        }
        const send = (status, headers = {}, payload = Buffer.alloc(0)) => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(status, { Connection: "close", "Cache-Control": "no-store", ...headers });
          res.end(payload);
        };
        if (req.method === "GET") {
          if (hidden.has(rel) || !files.has(rel)) return send(404);
          return send(200, { "Content-Type": "application/octet-stream" }, files.get(rel));
        }
        if (req.method === "PROPFIND") {
          const match = /^(lists\/(?:log|snap)|lists\/v1\/(?:log|snap))\/$/.exec(rel);
          if (!match) return send(404);
          const collection = `${match[1]}/`;
          const names = [];
          for (const file of files.keys()) {
            if (hidden.has(file) || unlisted.has(file) || !file.startsWith(collection)) continue;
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
          if (files.has(rel)) return send(412);
          if (hooks.lostBeforeCommit) {
            hooks.lostBeforeCommit = false;
            req.socket.destroy();
            return;
          }
          files.set(rel, Buffer.from(body));
          if (hooks.delayListing) {
            hooks.delayListing = false;
            unlisted.add(rel);
          }
          if (hooks.lost) {
            hooks.lost = false;
            req.socket.destroy();
            return;
          }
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
    hidden,
    unlisted,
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
  await installReturnTest(page);
  return pageErrors;
}

async function installReturnTest(page) {
  await page.evaluate(async ({ HOME_ID, TARGET_ID, NEW_ID, NEW_ID_2, NEW_ID_3, NEW_ID_4, NEW_ID_5, NEW_ID_6, USERNAME, SECRET }) => {
    const run = await import("/offline/browser-return-run.mjs");
    const list = { id: HOME_ID, name: "Home", color: "", icon: "", archived: false, sort: "manual",
      showDone: false, defaultPriority: "none", defaultDueToday: false };
    const inbox = { ...list, id: "inbox", name: "" };
    const task = (id, title, notes = "") => ({
      id, list: HOME_ID, parent: null, title, notes,
      start: null, due: null, remind: null, priority: "none", tags: [],
      repeat: null, done: null, wontDo: false, project: false, attachments: [],
    });
    const baseTasks = [task(TARGET_ID, "Call electrician about outlets",
      "Ask about the kitchen outlets and the new circuit.")];
    let sourceState = {
      base: { format: "lists", version: 1, exported: "2026-01-01T10:00", lists: [inbox, list], tasks: baseTasks },
      browserTasks: [
        task(TARGET_ID, "Returned electrician title", "Returned\r\nnotes"),
        task(NEW_ID, "  New browser task  ", "line1\r\nline2"),
      ],
    };
    let exportTick = 0;
    window.__returnTest = {
      run,
      HOME: HOME_ID,
      TARGET: TARGET_ID,
      NEW_ID,
      NEW_ID_2,
      NEW_ID_3,
      NEW_ID_4,
      NEW_ID_5,
      NEW_ID_6,
      options: { endpoint: "", username: USERNAME, password: SECRET, listId: HOME_ID },
      loadSource: async () => {
        exportTick += 1;
        const tasks = [task(TARGET_ID, "Call electrician about outlets",
          "Ask about the kitchen outlets and the new circuit.")];
        return {
          base: { ...sourceState.base, exported: `base-${exportTick}` },
          browser: {
            format: "lists",
            version: 1,
            exported: `browser-${exportTick}`,
            lists: [inbox, list],
            tasks: sourceState.browserTasks,
          },
        };
      },
      setBrowserTitle: (title) => {
        sourceState.browserTasks = sourceState.browserTasks.map((row) =>
          row.id === TARGET_ID ? { ...row, title } : row);
      },
      addSecondNewTask: () => {
        sourceState.browserTasks.push(task(NEW_ID_2, "Lost response task", ""));
      },
      addThirdNewTask: () => {
        sourceState.browserTasks.push(task(NEW_ID_3, "Temporarily invisible task", ""));
      },
      addFourthNewTask: () => {
        sourceState.browserTasks.push(task(NEW_ID_4, "Lost before commit task", ""));
      },
      addFifthNewTask: () => {
        sourceState.browserTasks.push(task(NEW_ID_5, "Panel resume task", ""));
      },
      addSixthNewTask: () => {
        sourceState.browserTasks.push(task(NEW_ID_6, "Delayed listing task", ""));
      },
    };
  }, { HOME_ID: HOME, TARGET_ID: TARGET, NEW_ID: NEW_TASK, NEW_ID_2: NEW_TASK_2,
    NEW_ID_3: NEW_TASK_3, NEW_ID_4: NEW_TASK_4, NEW_ID_5: NEW_TASK_5, NEW_ID_6: NEW_TASK_6,
    USERNAME: USER, SECRET: PASSWORD });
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

async function main() {
  const browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ["--no-sandbox"] });
  const server = await startServer();
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = await setupPage(page, server.origin);
  try {
    const options = {
      endpoint: server.endpoint, username: USER, password: PASSWORD, listId: HOME,
    };
    const first = await page.evaluate(async ({ opts }) => {
      const t = window.__returnTest;
      const databasesBefore = (await indexedDB.databases()).length;
      const preview = await t.run.inspectReturn(opts, t.loadSource);
      const databasesAfter = (await indexedDB.databases()).length;
      return {
        preview, databasesBefore, databasesAfter,
        serialized: JSON.stringify(preview),
        keys: preview.rows.map((row) => row.key),
      };
    }, { opts: options });
    assert.equal(first.databasesBefore, 0);
    assert.equal(first.databasesAfter, 0, "preview must not create or change databases");
    assert.equal(first.serialized.includes(PASSWORD), false, "preview must not contain credentials");
    assert.ok(first.keys.includes(`update:${TARGET}:title`), `missing update row: ${first.keys}`);
    assert.ok(first.keys.includes(`create:${NEW_TASK}`), `missing create row: ${first.keys}`);
    assert.equal(server.requests.some((request) => request.method === "PUT"), false, "preview is read-only");

    // Missing or throwing indexedDB.databases must fail closed instead of
    // assuming no staged receipts, without creating storage during preview.
    const listingGuard = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      const hasOwn = Object.prototype.hasOwnProperty.call(indexedDB, "databases");
      const ownDescriptor = Object.getOwnPropertyDescriptor(indexedDB, "databases");
      const proto = Object.getPrototypeOf(indexedDB);
      const protoDescriptor = Object.getOwnPropertyDescriptor(proto, "databases");
      const setDatabases = (value) => {
        try {
          Object.defineProperty(indexedDB, "databases", { configurable: true, writable: true, value });
        } catch {
          Object.defineProperty(proto, "databases", { configurable: true, writable: true, value });
        }
      };
      const restore = () => {
        if (hasOwn) Object.defineProperty(indexedDB, "databases", ownDescriptor);
        else delete indexedDB.databases;
        if (protoDescriptor) Object.defineProperty(proto, "databases", protoDescriptor);
      };
      const results = [];
      try {
        setDatabases(() => { throw new Error("listing blocked"); });
        try {
          await t.run.inspectReturn(opts, t.loadSource);
          results.push({ ok: true });
        } catch (error) {
          results.push({ ok: false, code: error?.code ?? error?.name, message: error?.message });
        }
        setDatabases(undefined);
        try {
          await t.run.inspectReturn(opts, t.loadSource);
          results.push({ ok: true });
        } catch (error) {
          results.push({ ok: false, code: error?.code ?? error?.name, message: error?.message });
        }
      } finally {
        restore();
      }
      const databases = await indexedDB.databases();
      return { results, databases: databases.map((entry) => entry.name) };
    }, options);
    assert.equal(listingGuard.results.length, 2);
    for (const result of listingGuard.results) {
      assert.equal(result.ok, false, `unavailable databases listing must fail closed: ${JSON.stringify(result)}`);
      assert.equal(result.code, "staged-store-unavailable");
      assert.match(result.message, /cannot rule out retained staged receipts|cannot be checked|unavailable/i);
    }
    assert.equal(listingGuard.databases.includes("lists-browser-return-staged"), false,
      "failed listing guard must not create a database");
    assert.equal(server.requests.some((request) => request.method === "PUT"), false);

    const brokenHeader = "lists/vault.json";
    const originalHeader = server.files.get(brokenHeader);
    const brokenLog = "lists/log/1472e9d06223-0000000003.jsonl";
    for (const [path, content, code] of [
      [brokenHeader, JSON.stringify({ format: 2, vault: "broken\ud800" }), "malformed-vault"],
      [brokenLog, `${JSON.stringify({ v: 2, device: "1472e9d06223", seq: 3, count: 1 })}\n${JSON.stringify({ k: "task", i: TARGET, f: "notes", v: "corrupt\ud800", t: "200000000000-0001-1472e9d06223" })}\n`, "corrupt-batch"],
    ]) {
      server.files.set(path, Buffer.from(content));
      const rejected = await page.evaluate(async opts => {
        const t = window.__returnTest;
        try { await t.run.inspectReturn(opts, t.loadSource); }
        catch (error) { return error.code; }
      }, options);
      assert.equal(rejected, code, `must reject unreadable native JSON in ${path}`);
      server.files.set(brokenHeader, originalHeader);
      server.files.delete(brokenLog);
    }
    assert.equal(server.requests.some(request => request.method === "PUT"), false);

    // Empty selection and an unknown selection do not write.
    const empty = await page.evaluate(async ({ opts }) => {
      const t = window.__returnTest;
      const preview = await t.run.inspectReturn(opts, t.loadSource);
      const result = await t.run.applyReturn(opts, t.loadSource, preview, []);
      let unknown = null;
      try { await t.run.applyReturn(opts, t.loadSource, preview, ["unknown"]); }
      catch (error) { unknown = error.code || error.name; }
      let copied = null;
      try { await t.run.applyReturn(opts, t.loadSource, JSON.parse(JSON.stringify(preview)), []); }
      catch (error) { copied = error.code || error.name; }
      return { result, unknown, copied };
    }, { opts: options });
    assert.equal(empty.result.status, "empty");
    assert.equal(empty.unknown, "invalid-selection");
    assert.equal(empty.copied, "invalid-preview");
    assert.equal(server.requests.some((request) => request.method === "PUT"), false);

    // Source change after preview makes the preview stale without a write.
    const staleSource = await page.evaluate(async ({ opts }) => {
      const t = window.__returnTest;
      const preview = await t.run.inspectReturn(opts, t.loadSource);
      t.setBrowserTitle("Changed after preview");
      let code = null;
      try { await t.run.applyReturn(opts, t.loadSource, preview, [`update:${t.TARGET}:title`]); }
      catch (error) { code = error.code || error.name; }
      t.setBrowserTitle("Returned electrician title");
      return { code };
    }, { opts: options });
    assert.equal(staleSource.code, "stale-preview");
    assert.equal(server.requests.some((request) => request.method === "PUT"), false);

    // Source change during apply inventory I/O makes the preview stale without a write.
    await page.evaluate(async ({ opts }) => {
      const t = window.__returnTest;
      t.heldPreview = await t.run.inspectReturn(opts, t.loadSource);
      return true;
    }, { opts: options });
    server.hooks.onDav = async () => {
      await page.evaluate(() => window.__returnTest.setBrowserTitle("Changed during I/O"));
    };
    const staleIo = await page.evaluate(async ({ opts }) => {
      const t = window.__returnTest;
      let code = null;
      try { await t.run.applyReturn(opts, t.loadSource, t.heldPreview, [`update:${t.TARGET}:title`]); }
      catch (error) { code = error.code || error.name; }
      t.setBrowserTitle("Returned electrician title");
      return { code };
    }, { opts: options });
    assert.equal(staleIo.code, "stale-preview");
    assert.equal(server.hooks.onDav, null);
    assert.equal(server.requests.some((request) => request.method === "PUT"), false);

    // Vault change after preview makes the preview stale without a write.
    await page.evaluate(async ({ opts }) => {
      const t = window.__returnTest;
      t.heldPreview = await t.run.inspectReturn(opts, t.loadSource);
      return true;
    }, { opts: options });
    const remoteLog = `${JSON.stringify({ v: 2, device: "1472e9d06223", seq: 3, count: 1 })}\n`
      + `${JSON.stringify({ k: "task", i: TARGET, f: "notes", v: "Native concurrent note", t: "200000000000-0001-1472e9d06223" })}\n`;
    server.files.set("lists/log/1472e9d06223-0000000003.jsonl", Buffer.from(remoteLog));
    const staleVault = await page.evaluate(async ({ opts }) => {
      const t = window.__returnTest;
      let code = null;
      try { await t.run.applyReturn(opts, t.loadSource, t.heldPreview, [`update:${t.TARGET}:title`]); }
      catch (error) { code = error.code || error.name; }
      return { code };
    }, { opts: options });
    assert.equal(staleVault.code, "stale-preview");
    assert.equal(server.requests.some((request) => request.method === "PUT"), false);
    server.files.delete("lists/log/1472e9d06223-0000000003.jsonl");

    // Apply update + create: one conditional batch, exact readback, only selected registers.
    const applied = await page.evaluate(async ({ opts, newId }) => {
      const t = window.__returnTest;
      const databasesBefore = (await indexedDB.databases()).length;
      const preview = await t.run.inspectReturn(opts, t.loadSource);
      const result = await t.run.applyReturn(opts, t.loadSource, preview, [
        `update:${t.TARGET}:title`, `update:${t.TARGET}:notes`, `create:${newId}`,
      ]);
      const databasesAfter = (await indexedDB.databases()).length;
      return { result, databasesBefore, databasesAfter, preview };
    }, { opts: options, newId: NEW_TASK });
    assert.equal(applied.result.status, "ok");
    assert.equal(applied.result.applied, 6);
    assert.equal(applied.databasesBefore, 0);
    assert.equal(applied.databasesAfter, 0, "apply must not create or change databases");
    const puts = server.requests.filter((request) => request.method === "PUT");
    assert.equal(puts.length, 1, "exactly one conditional append");
    assert.equal(puts[0].headers["if-none-match"], "*");
    assert.match(puts[0].path, /^\/dav\/lists\/log\/[0-9a-f]{12}-0000000001\.jsonl$/);
    const fileBytes = server.files.get(puts[0].path.slice("/dav/".length));
    assert.deepEqual(fileBytes, puts[0].body, "fresh exact readback matched append bytes");
    const lines = puts[0].body.toString("utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines[0].v, 2);
    assert.equal(lines[0].seq, 1);
    assert.equal(lines[0].count, 6);
    assert.equal(lines.length, 7);
    assert.deepEqual(lines.slice(1).map((change) => `${change.i}:${change.f}`), [
      `${TARGET}:notes`, `${TARGET}:title`,
      `${NEW_TASK}:list`, `${NEW_TASK}:pos`, `${NEW_TASK}:title`, `${NEW_TASK}:notes`,
    ]);
    for (const change of lines.slice(1)) {
      assert.equal(change.k, "task");
      assert.match(change.t, /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    }
    const stamps = lines.slice(1).map((change) => change.t);
    assert.equal(new Set(stamps).size, stamps.length, "each register gets its own HLC stamp");
    assert.ok(stamps.every((stamp) => stamp > MAX_ORACLE_STAMP));
    assert.equal(puts[0].body.toString("utf8").includes("deleted"), false);
    assert.equal(puts[0].body.toString("utf8").includes("attachment"), false);

    // A fresh inspect sees the applied state and offers no selectable rows.
    const repeat = await page.evaluate(async ({ opts, newId }) => {
      const t = window.__returnTest;
      const preview = await t.run.inspectReturn(opts, t.loadSource);
      const selectable = preview.rows.filter((row) => row.kind === "update" || row.kind === "create");
      return { selectable: selectable.map((row) => row.key), kinds: preview.rows.map((row) => row.kind) };
    }, { opts: options, newId: NEW_TASK });
    assert.deepEqual(repeat.selectable, [], "repeat preview must be a no-op");
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 1);

    // Lost response is visible after closing/reopening the actual panel during apply.
    await page.evaluate(async () => {
      const t = window.__returnTest;
      t.addSecondNewTask();
      const markup = await fetch("/offline/index.html").then(response => response.text());
      const panel = new DOMParser().parseFromString(markup, "text/html").querySelector("#browser-return");
      document.body.append(panel);
      const { mountReturnPanel } = await import("/offline/browser-return-panel.mjs");
      mountReturnPanel(panel, t.loadSource);
      panel.open = true;
    });
    const panel = page.locator("#browser-return");
    await panel.locator('[name="endpoint"]').fill(server.endpoint);
    await panel.locator('[name="username"]').fill(USER);
    await panel.locator('[name="password"]').fill(PASSWORD);
    await panel.locator("select").selectOption(HOME);
    await panel.getByRole("button", { name: "Preview return" }).click();
    await panel.locator(`[data-task-id="${NEW_TASK_2}"] input`).check();
    server.hooks.lost = true;
    await page.route("**/dav/lists/log/*.jsonl", async route => {
      if (route.request().method() === "PUT") await page.evaluate(() => { const node = document.querySelector("#browser-return"); if (node) node.open = false; });
      await route.continue();
    });
    await panel.getByRole("button", { name: "Apply selected changes" }).click();
    await page.waitForFunction(() => document.querySelector("#browser-return-status").textContent.includes("uncertain"));
    await panel.locator("summary").click();
    await page.waitForFunction(() => !document.querySelector('#browser-return button[type="submit"]').disabled);
    assert.match(await panel.locator('[role="status"]').textContent(), /uncertain.*preview again/i);
    assert.equal(await panel.locator('[name="password"]').inputValue(), "");
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 2,
      "uncertain response must not be retried automatically");
    const afterLost = await page.evaluate(async ({ opts }) => {
      const t = window.__returnTest;
      const preview = await t.run.inspectReturn(opts, t.loadSource);
      return preview.rows.filter((row) => row.kind === "update" || row.kind === "create").map((row) => row.key);
    }, { opts: options });
    assert.equal(afterLost.includes(`create:${NEW_TASK_2}`), false,
      "fresh inspect after uncertain response sees already-applied");
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, 2);
    await page.unroute("**/dav/lists/log/*.jsonl");

    // A committed PUT with a lost response whose object is temporarily
    // invisible must retain its staged path and block a second journal under a
    // fresh path, including after reload, until exact confirmation.
    await page.evaluate(() => window.__returnTest.addThirdNewTask());
    const beforeThird = new Set(server.files.keys());
    await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      t.thirdPreview = await t.run.inspectReturn(opts, t.loadSource);
    }, options);
    server.hooks.lost = true;
    const thirdApply = await page.evaluate(async ({ opts, newId }) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.applyReturn(opts, t.loadSource, t.thirdPreview, [`create:${newId}`]) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, { opts: options, newId: NEW_TASK_3 });
    assert.equal(thirdApply.ok, false, JSON.stringify(thirdApply));
    assert.equal(thirdApply.code, "pending");
    const thirdAdded = [...server.files.keys()].filter((key) => !beforeThird.has(key));
    assert.equal(thirdAdded.length, 1, `one committed journal before hiding: ${thirdAdded}`);
    const hiddenPath = thirdAdded[0];
    server.hidden.add(hiddenPath);
    const putCount = server.requests.filter((request) => request.method === "PUT").length;
    assert.equal(putCount, 3);

    const hiddenInspect = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        const preview = await t.run.inspectReturn(opts, t.loadSource);
        return { ok: true, rows: preview.rows.map((row) => row.key) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(hiddenInspect.ok, false, `hidden staged object must block preview: ${JSON.stringify(hiddenInspect)}`);
    assert.equal(hiddenInspect.code, "unresolved-return");
    assert.match(hiddenInspect.message, /staged|uncertain/i);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putCount,
      "preview must not send another journal for an uncertain staged path");

    const stagedState = await page.evaluate(async () => {
      const databases = await indexedDB.databases();
      if (!databases.some((entry) => entry.name === "lists-browser-return-staged")) {
        return { paths: [], serialized: "[]" };
      }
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
    assert.deepEqual(stagedState.paths, [hiddenPath], "staged path retained durably");
    assert.equal(stagedState.serialized.includes(PASSWORD), false, "staged receipt stores no password");

    const filesAfterThird = new Set(server.files.keys());
    await page.goto(`${server.origin}/blank`, { waitUntil: "load" });
    await installReturnTest(page);
    await page.evaluate(() => {
      const t = window.__returnTest;
      t.addSecondNewTask();
      t.addThirdNewTask();
    });
    const afterReloadInspect = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        const preview = await t.run.inspectReturn(opts, t.loadSource);
        return { ok: true, rows: preview.rows.map((row) => row.key) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(afterReloadInspect.ok, false, JSON.stringify(afterReloadInspect));
    assert.equal(afterReloadInspect.code, "unresolved-return", "staged path persists across reload");
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putCount);

    // Resuming while the committed object is hidden reuses the exact staged
    // path with If-None-Match, never a new UUID, and retains the receipt when
    // the readback cannot yet confirm visibility.
    const hiddenResume = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(hiddenResume.ok, false, JSON.stringify(hiddenResume));
    assert.ok(hiddenResume.message.includes(hiddenPath), `resume blocker names staged path: ${hiddenResume.message}`);
    assert.match(hiddenResume.message, /uncertain|readback|visibility/i);
    assert.deepEqual([...server.files.keys()].sort(), [...filesAfterThird].sort(),
      "hidden resume must not create a different journal path");
    const putsAfterHiddenResume = server.requests.filter((request) => request.method === "PUT").length;
    assert.equal(putsAfterHiddenResume, putCount + 1);
    const lastHiddenPut = server.requests.filter((request) => request.method === "PUT").at(-1);
    assert.equal(lastHiddenPut.path, `/dav/${hiddenPath}`);
    const stillStaged = await page.evaluate(async () => {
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
      return rows.map((row) => row.path);
    });
    assert.deepEqual(stillStaged, [hiddenPath], "blocked resume keeps the staged receipt pending");

    server.hidden.delete(hiddenPath);
    const confirmed = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        const preview = await t.run.inspectReturn(opts, t.loadSource);
        const selectable = preview.rows
          .filter((row) => row.kind === "update" || row.kind === "create")
          .map((row) => row.key);
        const result = await t.run.resumeReturn(opts, t.loadSource);
        return { ok: true, selectable, result };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    assert.deepEqual(confirmed.selectable, [], "confirmed committed staged batch is not offered again");
    assert.equal(confirmed.result.status, "already-committed");
    assert.equal(confirmed.result.written, false);
    assert.equal(confirmed.result.path, hiddenPath);
    assert.equal(confirmed.result.resumed, true);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsAfterHiddenResume,
      "visible exact commit is verified without any mutation");
    const afterConfirmDbs = await page.evaluate(async () => (await indexedDB.databases()).map((entry) => entry.name));
    assert.equal(afterConfirmDbs.includes("lists-browser-return-staged"), false,
      "confirmed exact commit clears the staged receipt");

    // A truly uncommitted lost response is safely resumed at the exact same
    // staged path/content with If-None-Match, but only while pinned vault,
    // browser source, preview and selected plan are still exact. Stale
    // observations keep the receipt pending with a specific blocker.
    await page.evaluate(() => window.__returnTest.addFourthNewTask());
    await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      t.fourthPreview = await t.run.inspectReturn(opts, t.loadSource);
    }, options);
    const filesBeforeFourth = new Set(server.files.keys());
    const putsBeforeFourth = server.requests.filter((request) => request.method === "PUT").length;
    server.hooks.lostBeforeCommit = true;
    const fourthApply = await page.evaluate(async ({ opts, newId }) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.applyReturn(opts, t.loadSource, t.fourthPreview, [`create:${newId}`]) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, { opts: options, newId: NEW_TASK_4 });
    assert.equal(fourthApply.ok, false, JSON.stringify(fourthApply));
    assert.equal(fourthApply.code, "pending");
    assert.equal(server.files.size, filesBeforeFourth.size, "lost-before-commit wrote no journal");
    const fourthStaged = await page.evaluate(async () => {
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
      return rows.map((row) => ({ path: row.path, changes: row.changes }));
    });
    assert.equal(fourthStaged.length, 1);
    const fourthPath = fourthStaged[0].path;
    assert.ok(fourthStaged[0].changes.some((change) => change.id === NEW_TASK_4));

    await page.goto(`${server.origin}/blank`, { waitUntil: "load" });
    await installReturnTest(page);
    await page.evaluate(() => {
      const t = window.__returnTest;
      t.addSecondNewTask();
      t.addThirdNewTask();
      t.addFourthNewTask();
    });
    const persistedFourth = await page.evaluate(async () => {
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
      return rows.map((row) => row.path);
    });
    assert.deepEqual(persistedFourth, [fourthPath], "uncommitted staged receipt persists across reload");
    const stagedFourthRows = await readStagedFromPage(page);
    assert.equal(stagedFourthRows.length, 1);
    const originalFourthRecord = stagedFourthRows[0];

    // Staged stamps must be canonical, device-bound, digest-bound, monotonic
    // and strictly fresh against the current HLC before any resend.
    const emptyStampRecord = structuredClone(originalFourthRecord);
    emptyStampRecord.changes[0].stamp = "";
    emptyStampRecord.contentDigest = stagedContentDigest(emptyStampRecord);
    await writeStagedToPage(page, emptyStampRecord);
    const emptyStampResume = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(emptyStampResume.ok, false, JSON.stringify(emptyStampResume));
    assert.equal(emptyStampResume.code, "staged-corrupt");
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeFourth + 1,
      "empty staged stamp must block before any PUT");
    assert.deepEqual((await readStagedFromPage(page)).map((row) => row.path), [fourthPath]);
    await writeStagedToPage(page, originalFourthRecord);

    const wrongDeviceRecord = structuredClone(originalFourthRecord);
    wrongDeviceRecord.changes[0].stamp = "000000000001-0001-000000000000";
    wrongDeviceRecord.contentDigest = stagedContentDigest(wrongDeviceRecord);
    await writeStagedToPage(page, wrongDeviceRecord);
    const wrongDeviceResume = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(wrongDeviceResume.ok, false, JSON.stringify(wrongDeviceResume));
    assert.equal(wrongDeviceResume.code, "staged-corrupt");
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeFourth + 1,
      "foreign-device staged stamp must block before any PUT");
    await writeStagedToPage(page, originalFourthRecord);

    const obsoleteRecord = structuredClone(originalFourthRecord);
    const fourthDevice = obsoleteRecord.device;
    obsoleteRecord.changes = obsoleteRecord.changes.map((change, index) => ({
      ...change,
      stamp: `000000000001-${(index + 1).toString(16).padStart(4, "0")}-${fourthDevice}`,
    }));
    obsoleteRecord.contentDigest = stagedContentDigest(obsoleteRecord);
    await writeStagedToPage(page, obsoleteRecord);
    const obsoleteResume = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(obsoleteResume.ok, false, JSON.stringify(obsoleteResume));
    assert.equal(obsoleteResume.code, "resume-blocked");
    assert.match(obsoleteResume.message, /stamp is not strictly fresh and monotonic/i);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeFourth + 1,
      "obsolete staged stamp must block before any PUT");
    assert.deepEqual((await readStagedFromPage(page)).map((row) => row.path), [fourthPath]);
    await writeStagedToPage(page, originalFourthRecord);

    const badDigestRecord = structuredClone(originalFourthRecord);
    badDigestRecord.changes[0].value = "Tampered content";
    await writeStagedToPage(page, badDigestRecord);
    const badDigestResume = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(badDigestResume.ok, false, JSON.stringify(badDigestResume));
    assert.equal(badDigestResume.code, "staged-corrupt");
    assert.match(badDigestResume.message, /content digest/i);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeFourth + 1,
      "staged content digest mismatch must block before any PUT");
    await writeStagedToPage(page, originalFourthRecord);

    const unresolvedFourth = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        await t.run.inspectReturn(opts, t.loadSource);
        return { ok: true };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name };
      }
    }, options);
    assert.equal(unresolvedFourth.ok, false);
    assert.equal(unresolvedFourth.code, "unresolved-return");

    const blindResolve = await page.evaluate(async ({ opts, path }) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resolveReturn(opts, { path, confirmedAbsent: true }) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, { opts: options, path: fourthPath });
    assert.equal(blindResolve.ok, false, "blind forget must not clear a staged receipt");
    assert.equal(blindResolve.code, "invalid-resolution");
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeFourth + 1);

    await page.evaluate(() => window.__returnTest.setBrowserTitle("Changed before safe resume"));
    const staleSourceResume = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(staleSourceResume.ok, false);
    assert.equal(staleSourceResume.code, "resume-blocked");
    assert.match(staleSourceResume.message, /source snapshots changed/i);
    assert.match(staleSourceResume.message, /remains pending/i);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeFourth + 1,
      "stale source blocks resume before any PUT");
    await page.evaluate(() => window.__returnTest.setBrowserTitle("Returned electrician title"));

    const originalVaultHeader = server.files.get("lists/vault.json");
    server.files.set("lists/vault.json", Buffer.from(`${originalVaultHeader.toString("utf8").trim()}\n`));
    const staleVaultResume = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(staleVaultResume.ok, false);
    assert.equal(staleVaultResume.code, "resume-blocked");
    assert.match(staleVaultResume.message, /pinned vault header changed/i);
    assert.match(staleVaultResume.message, /remains pending/i);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeFourth + 1,
      "changed vault header blocks resume before any PUT");
    server.files.set("lists/vault.json", originalVaultHeader);
    const fourthStillStaged = await page.evaluate(async () => {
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
      return rows.map((row) => row.path);
    });
    assert.deepEqual(fourthStillStaged, [fourthPath], "stale blockers keep the staged receipt pending");

    const resumedFourth = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(resumedFourth.ok, true, JSON.stringify(resumedFourth));
    assert.equal(resumedFourth.result.status, "ok");
    assert.equal(resumedFourth.result.written, true);
    assert.equal(resumedFourth.result.resumed, true);
    assert.equal(resumedFourth.result.path, fourthPath, "resume keeps the exact staged path");
    assert.equal(resumedFourth.result.applied, 3);
    const fourthAdded = [...server.files.keys()].filter((key) => !filesBeforeFourth.has(key));
    assert.deepEqual(fourthAdded, [fourthPath], "resume writes exactly the retained staged path");
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeFourth + 2);
    const afterFourthDbs = await page.evaluate(async () => (await indexedDB.databases()).map((entry) => entry.name));
    assert.equal(afterFourthDbs.includes("lists-browser-return-staged"), false,
      "successful same-path resume clears the staged receipt");

    // The visible panel exposes an accessible resume control for a lost-before-commit
    // batch, reusing the same staged path with no new UUID.
    await page.evaluate(async () => {
      const t = window.__returnTest;
      t.addFifthNewTask();
      const markup = await fetch("/offline/index.html").then((response) => response.text());
      const panel = new DOMParser().parseFromString(markup, "text/html").querySelector("#browser-return");
      document.body.append(panel);
      const { mountReturnPanel } = await import("/offline/browser-return-panel.mjs");
      mountReturnPanel(panel, t.loadSource);
      panel.open = true;
    });
    const resumePanel = page.locator("#browser-return");
    await resumePanel.locator('[name="endpoint"]').fill(server.endpoint);
    await resumePanel.locator('[name="username"]').fill(USER);
    await resumePanel.locator('[name="password"]').fill(PASSWORD);
    await resumePanel.locator("select").selectOption(HOME);
    await resumePanel.getByRole("button", { name: "Preview return" }).click();
    await resumePanel.locator(`[data-task-id="${NEW_TASK_5}"] input`).waitFor({ state: "visible", timeout: 15000 });
    await resumePanel.locator(`[data-task-id="${NEW_TASK_5}"] input`).check();
    const resumeButton = resumePanel.getByRole("button", { name: /Resume staged return/i });
    assert.equal(await resumeButton.count(), 1, "panel exposes one accessible resume control");
    assert.match(await resumeButton.getAttribute("aria-label"), /Resume staged return at its exact retained WebDAV path/i);
    assert.equal(await resumeButton.isEnabled(), true);
    const filesBeforeFifth = new Set(server.files.keys());
    const putsBeforeFifth = server.requests.filter((request) => request.method === "PUT").length;
    server.hooks.lostBeforeCommit = true;
    await resumePanel.getByRole("button", { name: "Apply selected changes" }).click();
    await page.waitForFunction(() => document.querySelector("#browser-return-status").textContent.includes("uncertain"));
    assert.equal(server.files.size, filesBeforeFifth.size, "panel lost-before-commit wrote no journal");
    const fifthPath = await page.evaluate(async () => {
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
      return rows.length === 1 ? rows[0].path : null;
    });
    assert.ok(fifthPath);
    await resumeButton.click();
    await page.waitForFunction(() => document.querySelector("#browser-return-status").textContent.includes("resumed at the same path"));
    const fifthAdded = [...server.files.keys()].filter((key) => !filesBeforeFifth.has(key));
    assert.deepEqual(fifthAdded, [fifthPath], "panel resume reuses the exact staged path");
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeFifth + 2);
    const fifthDb = await page.evaluate(async () => (await indexedDB.databases()).map((entry) => entry.name));
    assert.equal(fifthDb.includes("lists-browser-return-staged"), false);

    // A 201 + exact GET readback is not enough to clear the staged receipt:
    // a delayed PROPFIND listing must keep the guard across reload and never
    // allocate another journal path.
    await page.evaluate(() => window.__returnTest.addSixthNewTask());
    const sixthPreview = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      t.sixthPreview = await t.run.inspectReturn(opts, t.loadSource);
      return t.sixthPreview.rows
        .filter((row) => row.kind === "update" || row.kind === "create")
        .map((row) => row.key);
    }, options);
    assert.ok(sixthPreview.includes(`create:${NEW_TASK_6}`), JSON.stringify(sixthPreview));
    const filesBeforeSixth = new Set(server.files.keys());
    const putsBeforeSixth = server.requests.filter((request) => request.method === "PUT").length;
    server.hooks.delayListing = true;
    const sixthApply = await page.evaluate(async ({ opts, newId }) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.applyReturn(opts, t.loadSource, t.sixthPreview, [`create:${newId}`]) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, { opts: options, newId: NEW_TASK_6 });
    assert.equal(sixthApply.ok, false, JSON.stringify(sixthApply));
    assert.equal(sixthApply.code, "resume-blocked");
    assert.match(sixthApply.message, /fresh pinned inventory did not list the exact staged content/i);
    assert.match(sixthApply.message, /staged receipt remains pending/i);
    const sixthAdded = [...server.files.keys()].filter((key) => !filesBeforeSixth.has(key));
    assert.equal(sixthAdded.length, 1, `delayed-listing apply wrote one exact path: ${sixthAdded}`);
    const sixthPath = sixthAdded[0];
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeSixth + 1);
    assert.deepEqual((await readStagedFromPage(page)).map((row) => row.path), [sixthPath],
      "acknowledged but unlisted staged receipt is retained");

    await page.goto(`${server.origin}/blank`, { waitUntil: "load" });
    await installReturnTest(page);
    await page.evaluate(() => {
      const t = window.__returnTest;
      t.addSecondNewTask();
      t.addThirdNewTask();
      t.addFourthNewTask();
      t.addFifthNewTask();
      t.addSixthNewTask();
    });
    const delayedInspect = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        const preview = await t.run.inspectReturn(opts, t.loadSource);
        return { ok: true, rows: preview.rows.map((row) => row.key) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(delayedInspect.ok, false, JSON.stringify(delayedInspect));
    assert.equal(delayedInspect.code, "unresolved-return");
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeSixth + 1,
      "reloaded delayed-listing preview must not allocate another journal");

    const delayedResume = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(delayedResume.ok, false, JSON.stringify(delayedResume));
    assert.equal(delayedResume.code, "resume-blocked");
    assert.match(delayedResume.message, /not yet visible in the inventory listing/i);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeSixth + 1,
      "reloaded delayed-listing resume must not send another PUT");
    assert.deepEqual([...server.files.keys()].filter((key) => !filesBeforeSixth.has(key)), [sixthPath]);
    assert.deepEqual((await readStagedFromPage(page)).map((row) => row.path), [sixthPath],
      "delayed listing keeps the staged receipt across reload");

    server.unlisted.delete(sixthPath);
    const caughtUp = await page.evaluate(async (opts) => {
      const t = window.__returnTest;
      try {
        return { ok: true, result: await t.run.resumeReturn(opts, t.loadSource) };
      } catch (error) {
        return { ok: false, code: error?.code ?? error?.name, message: error?.message };
      }
    }, options);
    assert.equal(caughtUp.ok, true, JSON.stringify(caughtUp));
    assert.equal(caughtUp.result.status, "already-committed");
    assert.equal(caughtUp.result.written, false);
    assert.equal(caughtUp.result.path, sixthPath);
    assert.equal(server.requests.filter((request) => request.method === "PUT").length, putsBeforeSixth + 1,
      "listing catch-up verifies without another PUT");
    assert.deepEqual([...server.files.keys()].filter((key) => !filesBeforeSixth.has(key)), [sixthPath]);
    const sixthDb = await page.evaluate(async () => (await indexedDB.databases()).map((entry) => entry.name));
    assert.equal(sixthDb.includes("lists-browser-return-staged"), false);

    assert.deepEqual(pageErrors, []);
    console.log("ALL BROWSER RETURN RUNNER CHECKS PASSED");
  } finally {
    await context.close();
    await server.close();
    await browser.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
