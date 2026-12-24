// Focused real-Chrome checks for the low-level browser-return WebDAV runner.
// Loopback only, checked-in format-2 vault copied into memory, synthetic
// snapshots and credentials, no database writes and no fixture mutation.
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
const NEW_TASK = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NEW_TASK_2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MAX_ORACLE_STAMP = JSON.parse(
  fs.readFileSync(path.join(__dirname, "fixtures", "webdav", "oracle-fields.json"), "utf8"),
).reduce((max, row) => (typeof row[4] === "string" && row[4] > max ? row[4] : max), "");
const USER = "probe";
const PASSWORD = "browser-return-secret-724";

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
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.goto(`${origin}/blank`, { waitUntil: "load" });
  await page.evaluate(async ({ HOME_ID, TARGET_ID, NEW_ID, NEW_ID_2, USERNAME, SECRET }) => {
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
    };
  }, { HOME_ID: HOME, TARGET_ID: TARGET, NEW_ID: NEW_TASK, NEW_ID_2: NEW_TASK_2, USERNAME: USER, SECRET: PASSWORD });
  return pageErrors;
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
      if (route.request().method() === "PUT") await panel.evaluate(node => { node.open = false; });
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
