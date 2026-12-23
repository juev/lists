// Experimental evidence for Lists v0.8.10 Rust JSON export -> fresh offline browser
// import/edit/export -> independent Rust import. Real native binary, real Chromium UI,
// disposable loopback state/vault directories, synthetic data only.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const NATIVE_BIN = process.env.LISTS_NATIVE_BIN;
if (!NATIVE_BIN) throw new Error("LISTS_NATIVE_BIN must point to a disposable Lists v0.8.10 binary.");
if (!fs.existsSync(NATIVE_BIN) || !fs.statSync(NATIVE_BIN).isFile()) {
  throw new Error(`LISTS_NATIVE_BIN is not a file: ${NATIVE_BIN}`);
}
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright-core");
const chromiumPath = [
  process.env.CHROMIUM,
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
].filter(Boolean).find((candidate) => {
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
});
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");
const PLAYWRIGHT = process.env.PLAYWRIGHT_PATH || "playwright-core";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const clone = (value) => JSON.parse(JSON.stringify(value));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function uuidV5(namespace, name) {
  const ns = Buffer.from(namespace.replaceAll("-", ""), "hex");
  const hash = crypto.createHash("sha1").update(ns).update(Buffer.from(name, "utf8")).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const UUID_URL = "6ba7b811-9dad-11d1-80b4-00c04fd430c8";
const listsImportId = (kind, key) => uuidV5(UUID_URL, `lists-import:Lists:${kind}:${key}`);

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function createNativeClient(base, password) {
  let cookie = "";
  async function request(pathname, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (cookie) headers.Cookie = cookie;
    const response = await fetch(base + pathname, { ...options, headers });
    const setCookies = typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : (response.headers.get("set-cookie") ? [response.headers.get("set-cookie")] : []);
    for (const header of setCookies) {
      const pair = header.split(";")[0];
      if (pair.includes("=")) cookie = pair;
    }
    return response;
  }
  const client = {
    async login() {
      const response = await request("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      });
      assert.equal(response.status, 200, "native login");
      assert.deepEqual(await response.json(), { ok: true });
      assert.ok(cookie, "native session cookie");
      return client;
    },
    async call(op, args = {}) {
      const response = await request("/api/call", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Lists": "1" },
        body: JSON.stringify({ op, ...args }),
      });
      const text = await response.text();
      assert.equal(response.status, 200, `native ${op}: ${text}`);
      return JSON.parse(text);
    },
    async upload(task, name, bytes) {
      const query = new URLSearchParams({ task, name });
      const response = await request(`/api/upload?${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-Lists": "1" },
        body: bytes,
      });
      const text = await response.text();
      assert.equal(response.status, 200, `native upload: ${text}`);
      return JSON.parse(text);
    },
    async getJson(pathname) {
      const response = await request(pathname);
      const text = await response.text();
      assert.equal(response.status, 200, `native GET ${pathname}: ${text}`);
      return JSON.parse(text);
    },
    async exportText() {
      const response = await request("/api/export", { headers: { "X-Lists": "1" } });
      const text = await response.text();
      assert.equal(response.status, 200, `native export: ${text}`);
      return text;
    },
    async importBytes(name, bytes) {
      const query = new URLSearchParams({ name });
      const response = await request(`/api/import?${query}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Lists": "1" },
        body: bytes,
      });
      const text = await response.text();
      return { status: response.status, text, body: JSON.parse(text) };
    },
  };
  return client;
}

async function startNative(label, tempRoot) {
  const root = path.join(tempRoot, label);
  const state = path.join(root, "state");
  const vault = path.join(root, "vault");
  await fsp.mkdir(state, { recursive: true });
  await fsp.mkdir(vault, { recursive: true });
  const port = await freePort();
  const password = crypto.randomBytes(24).toString("base64url");
  const logPath = path.join(root, "server.log");
  const logFd = fs.openSync(logPath, "w");
  const child = spawn(NATIVE_BIN, [], {
    cwd: root,
    env: {
      PATH: process.env.PATH || "/usr/bin:/bin",
      HOME: root,
      LISTS_WEB_LISTEN: `127.0.0.1:${port}`,
      LISTS_WEB_DATA: state,
      LISTS_WEB_PASSWORD: password,
      LISTS_SYNC: "folder",
      LISTS_SYNC_PATH: vault,
    },
    stdio: ["ignore", logFd, logFd],
  });
  const base = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`native server exited early (${label}): ${fs.readFileSync(logPath, "utf8")}`);
    try {
      const response = await fetch(`${base}/healthz`);
      if (response.status === 200) { healthy = true; break; }
    } catch {}
    await sleep(100);
  }
  if (!healthy) throw new Error(`native server did not become healthy (${label})`);
  const client = await createNativeClient(base, password).login();
  return {
    label, root, state, vault, base, client, child, logPath,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      for (let attempt = 0; attempt < 50; attempt += 1) {
        if (child.exitCode !== null) break;
        await sleep(100);
      }
      if (child.exitCode === null) child.kill("SIGKILL");
      try { fs.closeSync(logFd); } catch {}
    },
  };
}

function mime(target) {
  if (target.endsWith(".html")) return "text/html; charset=utf-8";
  if (target.endsWith(".css")) return "text/css; charset=utf-8";
  if (/\.m?js$/.test(target)) return "text/javascript; charset=utf-8";
  if (target.endsWith(".webmanifest")) return "application/manifest+json; charset=utf-8";
  return "application/octet-stream";
}

async function startAppServer() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push(pathname);
    if (req.method !== "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const target = path.resolve(APP_ROOT, relative);
    if (!target.startsWith(APP_ROOT + path.sep)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("forbidden");
      return;
    }
    try {
      const body = await fsp.readFile(target);
      res.writeHead(200, { "Content-Type": mime(target), "Cache-Control": "no-store" });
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
  return { server, requests, origin: `http://localhost:${server.address().port}` };
}

async function settleFile(client, vault) {
  await client.call("sync");
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const overview = await client.getJson("/api/overview");
    if (overview.sync?.attachmentsWaiting === 0) return;
    await sleep(50);
  }
  throw new Error("native attachment did not settle");
}

async function seedNative(client, vault) {
  const home = await client.call("createList", { name: "Home" });
  await client.call("setListColor", { id: home.id, value: "#379417" });
  await client.call("setListSort", { id: home.id, value: "start" });
  await client.call("setListShowDone", { id: home.id, value: true });
  const work = await client.call("createList", { name: "Work" });
  await client.call("setListColor", { id: work.id, value: "#445566" });
  await client.call("setListSort", { id: work.id, value: "priority" });

  await client.call("createFilter", {
    name: "Home open",
    spec: {
      due: { kind: "next", days: 7 }, list_ids: [home.id], tags: ["urgent"],
      min_priority: "high", status: "open", text: "paint",
    },
  });
  await client.call("createFilter", {
    name: "Work overdue",
    spec: { due: { kind: "overdue" }, list_ids: [work.id, home.id], status: "done" },
  });

  const project = await client.call("createProject", { title: "Kitchen Remodel", scope: `list:${home.id}` });
  await client.call("setStart", { id: project.id, value: "2026-12-26" });
  await client.call("setDue", { id: project.id, value: "2027-01-15" });
  await client.call("setPriority", { id: project.id, value: 3 });
  await client.call("addTag", { id: project.id, value: "renovate" });
  await client.call("setNotes", {
    id: project.id,
    value: "Plan the kitchen refresh.\n\n- keep the sink\n- replace the cabinets",
  });

  const paint = await client.call("quickAdd", { text: "Buy paint", scope: "inbox" });
  await client.call("setNotes", {
    id: paint.id,
    value: "Two cans of satin white.\r\n\r\nCheck the tint before leaving the shop.",
  });
  await client.call("setStart", { id: paint.id, value: "2026-12-24" });
  await client.call("setDue", { id: paint.id, value: "2026-12-29T18:00" });
  await client.call("setRemind", { id: paint.id, value: "2026-12-29T17:30" });
  await client.call("setPriority", { id: paint.id, value: 3 });
  await client.call("addTag", { id: paint.id, value: "errand" });
  await client.call("addTag", { id: paint.id, value: "shopping" });
  await client.call("setRepeat", {
    id: paint.id,
    value: { freq: "weekly", interval: 1, weekdays: [1, 4], count: 3, until: "2027-03-01" },
  });
  const attachmentBytes = Buffer.from("paint: white\nquantity: two cans\n", "utf8");
  const attachment = await client.upload(paint.id, "shopping-list.txt", attachmentBytes);
  const subtask = await client.call("addSubtask", { parent: paint.id, title: "Compare prices" });
  await client.call("complete", { id: subtask.id });

  const gift = await client.call("quickAdd", { text: "Buy birthday gift", scope: "inbox" });
  await client.call("setNotes", { id: gift.id, value: "  Leading and trailing spaces are intentional.\n\n" });
  await client.call("setDue", { id: gift.id, value: "2026-12-31" });
  await client.call("setPriority", { id: gift.id, value: 2 });
  await client.call("addTag", { id: gift.id, value: "errand" });

  const meals = await client.call("quickAdd", { text: "Plan meals", scope: `list:${home.id}` });
  await client.call("setNotes", {
    id: meals.id,
    value: "## Week plan\n\n- Monday: soup\n- Wednesday: pasta\n- Friday: leftovers",
  });
  await client.call("setStart", { id: meals.id, value: "2026-12-25" });
  await client.call("setDue", { id: meals.id, value: "2026-12-27T09:00" });
  await client.call("setRemind", { id: meals.id, value: "2026-12-27T08:30" });
  await client.call("setPriority", { id: meals.id, value: 2 });
  await client.call("addTag", { id: meals.id, value: "planning" });
  await client.call("setRepeat", {
    id: meals.id,
    value: { freq: "weekly", interval: 2, weekdays: [1, 4], from_done: true, count: 5, until: "2027-02-01" },
  });
  await client.call("addSubtask", { parent: meals.id, title: "Choose recipes" });

  const electrician = await client.call("quickAdd", { text: "Call electrician", scope: `list:${home.id}` });
  await client.call("setNotes", { id: electrician.id, value: "Ask about the kitchen outlets and the new circuit." });
  await client.call("setDue", { id: electrician.id, value: "2026-12-30" });
  await client.call("setPriority", { id: electrician.id, value: 3 });
  await client.call("addTag", { id: electrician.id, value: "renovate" });
  await client.call("addTag", { id: electrician.id, value: "urgent" });

  const cabinets = await client.call("quickAdd", { text: "Order cabinets", scope: `project:${project.id}` });
  await client.call("setNotes", { id: cabinets.id, value: "Confirm handles, hinges and delivery slot." });
  await client.call("setDue", { id: cabinets.id, value: "2026-12-27" });
  await client.call("setPriority", { id: cabinets.id, value: 3 });
  await client.call("addTag", { id: cabinets.id, value: "renovate" });

  const counter = await client.call("quickAdd", { text: "Choose countertop", scope: `project:${project.id}` });
  await client.call("setNotes", { id: counter.id, value: "Compare quartz samples under daylight." });
  await client.call("setDue", { id: counter.id, value: "2027-01-05" });
  await client.call("setPriority", { id: counter.id, value: 2 });
  await client.call("addTag", { id: counter.id, value: "renovate" });

  const invoice = await client.call("quickAdd", { text: "Send invoice", scope: `list:${work.id}` });
  await client.call("setDue", { id: invoice.id, value: "2026-12-31" });
  await client.call("setPriority", { id: invoice.id, value: 1 });
  await client.call("addTag", { id: invoice.id, value: "finance" });
  await client.call("complete", { id: invoice.id });

  const archive = await client.call("quickAdd", { text: "Archive old notes", scope: `list:${work.id}` });
  await client.call("wontDo", { id: archive.id });

  const proposal = await client.call("quickAdd", { text: "Review proposal", scope: `list:${work.id}` });
  await client.call("setNotes", {
    id: proposal.id,
    value: "Read sections 2 and 4.\n\n> Check the delivery dates against the contract.",
  });
  await client.call("setStart", { id: proposal.id, value: "2026-12-24" });
  await client.call("setDue", { id: proposal.id, value: "2026-12-29T11:00" });
  await client.call("setPriority", { id: proposal.id, value: 2 });
  await client.call("addTag", { id: proposal.id, value: "work" });
  await client.call("addTag", { id: proposal.id, value: "urgent" });

  const trash = await client.call("quickAdd", { text: "Temporary task to delete", scope: "inbox" });
  await client.call("delete", { id: trash.id });

  await settleFile(client, vault);
  return {
    ids: {
      home: home.id, work: work.id, project: project.id, paint: paint.id,
      subtask: subtask.id, gift: gift.id, meals: meals.id,
      electrician: electrician.id, cabinets: cabinets.id, counter: counter.id,
      invoice: invoice.id, archive: archive.id, proposal: proposal.id, trash: trash.id,
    },
    attachment: { id: attachment.id, name: "shopping-list.txt", bytes: attachmentBytes, sha256: sha256(attachmentBytes) },
  };
}

const READY = `document.documentElement.dataset.ready === "1" && !!navigator.serviceWorker?.controller &&
  document.querySelector("#offline-status")?.textContent.includes("Ready offline")`;
const waitReady = (page) => page.waitForFunction(READY, null, { timeout: 15000 });
const waitToast = (page, text) =>
  page.waitForFunction((wanted) => document.querySelector("#toast")?.textContent === wanted, text, { timeout: 8000 });

async function readDB(page) {
  return page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-offline");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const names = ["lists", "tasks", "filters", "settings", "imports", "order"];
    const tx = db.transaction(names, "readonly");
    const values = await Promise.all(names.map((name) => new Promise((resolve, reject) => {
      const request = tx.objectStore(name).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    })));
    db.close();
    return Object.fromEntries(names.map((name, index) => [name, values[index]]));
  });
}

async function findTaskAction(page, title, selector) {
  await page.evaluate(({ title, selector }) => {
    const article = [...document.querySelectorAll("#tasks .task")]
      .find((row) => row.querySelector(".title-text")?.textContent === title);
    if (!article) throw new Error(`Task not found: ${title}`);
    article.querySelector(selector).click();
  }, { title, selector });
}

function containerOrders(exported) {
  const containers = new Map();
  for (const task of exported.tasks) {
    const key = task.parent === null || task.parent === undefined
      ? `list:${task.list}` : `parent:${task.parent}`;
    if (!containers.has(key)) containers.set(key, []);
    containers.get(key).push(task.id);
  }
  return containers;
}

function taskDifferences(browserTask, nativeTask, reverseTask, reverseList) {
  const nativeList = nativeTask.list === "inbox" ? "inbox" : reverseList.get(nativeTask.list);
  const nativeParent = nativeTask.parent === null ? null : reverseTask.get(nativeTask.parent);
  const expected = {
    list: browserTask.list,
    parent: browserTask.parent,
    title: browserTask.title.trim(),
    start: browserTask.start,
    due: browserTask.due,
    remind: browserTask.remind,
    priority: browserTask.priority,
    repeat: browserTask.repeat,
    done: browserTask.done,
    wontDo: browserTask.wontDo,
    project: browserTask.project,
  };
  const actual = {
    list: nativeList,
    parent: nativeParent,
    title: nativeTask.title,
    start: nativeTask.start,
    due: nativeTask.due,
    remind: nativeTask.remind,
    priority: nativeTask.priority,
    repeat: nativeTask.repeat,
    done: nativeTask.done,
    wontDo: nativeTask.wontDo,
    project: nativeTask.project,
  };
  const diffs = [];
  for (const field of Object.keys(expected)) {
    if (!same(actual[field], expected[field])) {
      diffs.push({ field, browser: expected[field], native: actual[field] });
    }
  }
  const browserNotes = browserTask.notes;
  if (nativeTask.notes !== browserNotes) {
    diffs.push({
      field: "notes",
      browser: browserNotes,
      native: nativeTask.notes,
      kind: nativeTask.notes === browserNotes.trim() ? "native-trims-outer-whitespace" : "unexpected",
    });
  }
  if (!same([...nativeTask.tags].sort(), [...browserTask.tags].sort())) {
    diffs.push({ field: "tags", browser: browserTask.tags, native: nativeTask.tags });
  }
  if (!same(nativeTask.attachments, browserTask.attachments)) {
    diffs.push({
      field: "attachments",
      browser: browserTask.attachments,
      native: nativeTask.attachments,
      kind: nativeTask.attachments.length === 0 && browserTask.attachments.length > 0
        ? "native-json-import-drops-attachment-metadata" : "unexpected",
    });
  }
  return diffs;
}

async function main() {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "lists-native-json-"));
  const keepArtifacts = process.env.ROUNDTRIP_KEEP === "1";
  const reportPath = process.env.ROUNDTRIP_REPORT || "";
  const report = {
    playwright: PLAYWRIGHT,
    chromiumPath,
    node: process.version,
    nativeBinarySha256: sha256(fs.readFileSync(NATIVE_BIN)),
    tempRoot,
    steps: [],
    semantic: {},
    losses: [],
  };
  let app = null;
  let source = null;
  let target = null;
  let browser = null;
  const pageErrors = [];
  const pageRequests = [];
  try {
    console.log(`== starting native source server in disposable dir ${tempRoot}`);
    source = await startNative("source", tempRoot);
    const seeded = await seedNative(source.client, source.vault);
    report.steps.push({ name: "native seed", taskIds: seeded.ids, attachment: seeded.attachment.sha256 });
    const sourceExportText = await source.client.exportText();
    const sourceExport = JSON.parse(sourceExportText);
    assert.equal(sourceExport.format, "lists");
    assert.equal(sourceExport.version, 1);
    assert.match(sourceExport.exported, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.ok(!sourceExport.tasks.some((task) => task.id === seeded.ids.trash), "trash task must not be exported");
    report.steps.push({
      name: "native v1 export",
      bytes: Buffer.byteLength(sourceExportText),
      lists: sourceExport.lists.length,
      tasks: sourceExport.tasks.length,
      filters: sourceExport.filters.length,
      attachments: sourceExport.tasks.reduce((sum, task) => sum + task.attachments.length, 0),
    });
    const attachmentBlob = path.join(source.vault, "lists", "blobs",
      seeded.attachment.sha256.slice(0, 2), seeded.attachment.sha256);
    assert.ok(fs.existsSync(attachmentBlob), "native source must hold attachment bytes in its blob store");
    assert.ok(!sourceExportText.includes(seeded.attachment.bytes.toString("utf8")), "JSON export must not contain attachment bytes");
    assert.ok(!sourceExportText.includes(seeded.attachment.bytes.toString("base64")), "JSON export must not embed attachment base64");
    console.log("PASS native Rust v0.8.10 generated v1 export with lists/tasks/filters/attachment metadata");

    console.log("== launching real Chromium on the offline app");
    app = await startAppServer();
    browser = await chromium.launch({
      executablePath: chromiumPath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    const context = await browser.newContext({ acceptDownloads: true });
    const page = await context.newPage();
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("request", (request) => pageRequests.push({ url: request.url(), method: request.method() }));
    await page.goto(app.origin + "/", { waitUntil: "load" });
    await waitReady(page);
    const beforeOffline = app.requests.length;
    await context.setOffline(true);
    await page.reload({ waitUntil: "load" });
    await waitReady(page);
    assert.equal(app.requests.length, beforeOffline, "offline reload must use the service worker only");
    report.steps.push({ name: "browser offline shell", origin: app.origin, serverRequests: app.requests.length });

    await page.locator("#import-file").setInputFiles({
      name: "native-v0.8.10-export.json",
      mimeType: "application/json",
      buffer: Buffer.from(sourceExportText),
    });
    await page.waitForFunction(
      () => (document.querySelector("#import-status")?.textContent || "").includes("Imported from native-v0.8.10-export.json"),
      null, { timeout: 8000 });
    assert.equal(await page.locator("#import-status").evaluate((el) => el.classList.contains("ok")), true);
    const importedDB = await readDB(page);
    const importedTasks = new Map(importedDB.tasks.map((row) => [row.id, row]));
    const importedLists = new Map(importedDB.lists.map((row) => [row.id, row]));
    const importedFilters = new Map(importedDB.filters.map((row) => [row.id, row]));
    for (const item of sourceExport.lists) assert.deepEqual(importedLists.get(item.id), item, `imported list ${item.id}`);
    for (const item of sourceExport.tasks) assert.deepEqual(importedTasks.get(item.id), item, `imported task ${item.id}`);
    for (const item of sourceExport.filters) assert.deepEqual(importedFilters.get(item.id), item, `imported filter ${item.id}`);
    const importMeta = importedDB.imports.find((row) => row.id === "latest");
    assert.equal(importMeta.exported, sourceExport.exported);
    assert.deepEqual(importMeta.counts, {
      lists: sourceExport.lists.filter((list) => list.id !== "inbox").length,
      inboxTasks: sourceExport.tasks.filter((task) => task.list === "inbox").length,
      tasks: sourceExport.tasks.length,
      filters: sourceExport.filters.length,
      attachments: sourceExport.tasks.reduce((sum, task) => sum + task.attachments.length, 0),
    });
    report.steps.push({ name: "browser import", meta: importMeta });
    console.log("PASS fresh offline browser imported the real export verbatim (IDB deep equality)");

    await page.locator('#views button[data-view="all"]').click();
    await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "All");
    const boardText = await page.locator("#tasks").textContent();
    assert.ok(boardText.includes("Kitchen Remodel"));
    assert.ok(boardText.includes("Parent: Kitchen Remodel"));
    assert.ok(boardText.includes("Priority: high"));
    assert.ok(boardText.includes("Attachments: 1 (metadata only)"));
    assert.ok(boardText.includes("#renovate") && boardText.includes("#urgent"));

    const mealsBefore = sourceExport.tasks.find((task) => task.id === seeded.ids.meals);
    await findTaskAction(page, mealsBefore.title, ".edit-btn");
    await page.locator('.edit-form input[name="title"]').waitFor();
    await page.locator('.edit-form input[name="title"]').fill("Plan weekly meals");
    await page.locator('.edit-form textarea[name="notes"]').fill(`${mealsBefore.notes}\n\nEdited in the offline browser.`);
    await page.locator(".edit-form").evaluate((form) => form.requestSubmit());
    await waitToast(page, "Task saved");
    await page.waitForFunction(() => [...document.querySelectorAll("#tasks .title-text")]
      .some((el) => el.textContent === "Plan weekly meals"));

    const electricianBefore = sourceExport.tasks.find((task) => task.id === seeded.ids.electrician);
    await findTaskAction(page, electricianBefore.title, ".check");
    await waitToast(page, "Task completed");
    await page.waitForFunction((title) => {
      const article = [...document.querySelectorAll("#tasks .task")]
        .find((row) => row.querySelector(".title-text")?.textContent === title);
      return article?.querySelector(".check")?.getAttribute("aria-label") === `Reopen ${title}`;
    }, electricianBefore.title);

    await page.locator(`#lists button[data-view="list:${seeded.ids.home}"]`).click();
    await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "Home");
    await page.locator("#new-task").fill("Offline added task");
    await page.locator("#add-button").click();
    await waitToast(page, "Task added");
    await page.waitForFunction(() => [...document.querySelectorAll("#tasks .title-text")]
      .some((el) => el.textContent === "Offline added task"));
    assert.equal(app.requests.length, beforeOffline, "offline import/edit/add must not hit the static server");

    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 10000 }),
      page.locator("#export-button").click(),
    ]);
    await page.waitForFunction(() => (document.querySelector("#export-status")?.textContent || "").includes("Downloaded"));
    assert.equal(app.requests.length, beforeOffline, "offline export must not hit the static server");
    const exportStatus = await page.locator("#export-status").textContent();
    assert.ok(exportStatus.includes("attachment bytes") && exportStatus.includes("not included"));
    assert.match(download.suggestedFilename(), /^lists-export-\d{4}-\d{2}-\d{2}\.json$/);
    const browserExportText = await fsp.readFile(await download.path(), "utf8");
    const browserExport = JSON.parse(browserExportText);
    assert.deepEqual(Object.keys(browserExport), ["format", "version", "exported", "lists", "tasks", "filters"]);
    assert.equal(browserExport.format, "lists");
    assert.equal(browserExport.version, 1);
    assert.match(browserExport.exported, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
    assert.equal(/"(appearance|davCredentials|caldavBindings|caldavTasks)"/.test(browserExportText), false);
    assert.ok(!pageRequests.some((request) => request.url.includes("/api/")), "offline app made no Lists API request");
    assert.ok(!pageRequests.some((request) => request.url.startsWith(source.base)), "offline app never contacted native server");
    report.steps.push({
      name: "browser offline edit and export",
      bytes: Buffer.byteLength(browserExportText),
      serverRequests: app.requests.length,
      pageRequests: pageRequests.length,
      suggestedFilename: download.suggestedFilename(),
      status: exportStatus,
    });
    console.log("PASS offline UI edit/add/complete and downloadable Lists JSON export with zero network hits");

    assert.deepEqual(browserExport.lists, sourceExport.lists, "browser must preserve every list record and order");
    assert.deepEqual(browserExport.filters, sourceExport.filters, "browser must preserve every filter record and order");
    const browserById = new Map(browserExport.tasks.map((task) => [task.id, task]));
    assert.equal(browserById.size, browserExport.tasks.length, "unique browser task ids");
    assert.equal(browserExport.tasks.length, sourceExport.tasks.length + 1, "one task added in browser");
    for (const original of sourceExport.tasks) {
      const actual = browserById.get(original.id);
      assert.ok(actual, `task ${original.id} survived browser round trip`);
      if (original.id === seeded.ids.meals) {
        const expected = {
          ...original, title: "Plan weekly meals",
          notes: `${original.notes}\n\nEdited in the offline browser.`,
        };
        assert.deepEqual(actual, expected, "browser edit changes only title and notes");
      } else if (original.id === seeded.ids.electrician) {
        const expected = { ...original, done: actual.done };
        assert.match(actual.done, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
        assert.equal(actual.wontDo, false);
        assert.deepEqual(actual, expected, "browser completion changes only done/wontDo");
      } else {
        assert.deepEqual(actual, original, `untouched task ${original.id} preserved verbatim`);
      }
    }
    const addedTask = browserExport.tasks.find((task) => task.title === "Offline added task");
    assert.ok(addedTask, "added task exported");
    assert.deepEqual(addedTask, {
      id: addedTask.id, list: seeded.ids.home, parent: null, title: "Offline added task", notes: "",
      start: null, due: null, remind: null, priority: "none", tags: [], repeat: null,
      done: null, wontDo: false, project: false, attachments: [],
    });
    assert.ok(!browserExportText.includes(seeded.attachment.bytes.toString("utf8")));
    report.steps.push({ name: "browser export semantics", tasks: browserExport.tasks.length });
    console.log("PASS browser export preserves all native fields, metadata, filters, CRLF and adds only expected edits");

    console.log("== importing the actual browser JSON into an independent fresh Rust v0.8.10 server");
    target = await startNative("target", tempRoot);
    const imported = await target.client.importBytes("lists-offline-export.json", Buffer.from(browserExportText));
    assert.equal(imported.status, 200, `native import response: ${imported.text}`);
    assert.equal(imported.body.source, "Lists");
    assert.equal(imported.body.lists, browserExport.lists.filter((list) => list.id !== "inbox").length);
    assert.equal(imported.body.tasks, browserExport.tasks.length);
    assert.equal(imported.body.attachments, 0);
    assert.ok(imported.body.notes.some((note) => note.includes("attachment") && note.includes("not imported")),
      `native import report must explain skipped attachment metadata: ${JSON.stringify(imported.body.notes)}`);
    const targetExportText = await target.client.exportText();
    const targetExport = JSON.parse(targetExportText);
    report.steps.push({ name: "native target import", report: imported.body, bytes: Buffer.byteLength(targetExportText) });
    console.log("PASS independent Rust accepted the browser export and returned the attachment warning");

    const expectedListIds = new Map();
    const reverseList = new Map();
    for (const list of browserExport.lists) {
      if (list.id === "inbox") {
        expectedListIds.set(list.id, "inbox");
        reverseList.set("inbox", "inbox");
      } else {
        const derived = listsImportId("list", list.id);
        expectedListIds.set(list.id, derived);
        reverseList.set(derived, list.id);
      }
    }
    const expectedTaskIds = new Map();
    const reverseTask = new Map();
    for (const task of browserExport.tasks) {
      const derived = listsImportId("task", task.id);
      expectedTaskIds.set(task.id, derived);
      reverseTask.set(derived, task.id);
    }
    const expectedFilterIds = new Map();
    const reverseFilter = new Map();
    for (const filter of browserExport.filters) {
      const derived = listsImportId("filter", filter.id);
      expectedFilterIds.set(filter.id, derived);
      reverseFilter.set(derived, filter.id);
    }

    assert.equal(targetExport.lists.length, browserExport.lists.length, "all lists imported (inbox is the device inbox)");
    const targetLists = new Map(targetExport.lists.map((list) => [list.id, list]));
    for (const original of browserExport.lists) {
      const id = expectedListIds.get(original.id);
      const actual = targetLists.get(id);
      assert.ok(actual, `target list ${original.name || original.id} present with derived id`);
      assert.deepEqual(actual, { ...original, id }, `target list ${original.id} semantic equality`);
    }
    assert.deepEqual(targetExport.lists.map((list) => reverseList.get(list.id)),
      browserExport.lists.map((list) => list.id), "list order preserved");

    assert.equal(targetExport.tasks.length, browserExport.tasks.length, "all tasks imported");
    const targetTasks = new Map(targetExport.tasks.map((task) => [task.id, task]));
    assert.equal(targetTasks.size, targetExport.tasks.length, "unique target task ids");
    const rawTaskDiffs = {};
    const lossCounts = { notesTrimmed: 0, attachmentMetadataDropped: 0 };
    let unexpectedDifferences = 0;
    for (const original of browserExport.tasks) {
      const id = expectedTaskIds.get(original.id);
      const actual = targetTasks.get(id);
      assert.ok(actual, `target task ${original.title} present with derived id`);
      const diffs = taskDifferences(original, actual, reverseTask, reverseList);
      if (diffs.length) {
        rawTaskDiffs[original.id] = { title: original.title, diffs };
        for (const diff of diffs) {
          if (diff.kind === "native-trims-outer-whitespace") {
            lossCounts.notesTrimmed += 1;
            report.losses.push({ kind: "notes-outer-whitespace-trimmed", task: original.title, browser: diff.browser, native: diff.native });
          } else if (diff.kind === "native-json-import-drops-attachment-metadata") {
            lossCounts.attachmentMetadataDropped += 1;
            report.losses.push({ kind: "attachment-metadata-dropped", task: original.title, browser: diff.browser, native: diff.native });
          } else {
            unexpectedDifferences += 1;
          }
        }
      }
    }
    assert.equal(unexpectedDifferences, 0, `unexpected semantic task differences: ${JSON.stringify(rawTaskDiffs, null, 2)}`);

    const targetFilters = new Map(targetExport.filters.map((filter) => [filter.id, filter]));
    assert.equal(targetExport.filters.length, browserExport.filters.length, "all filters imported");
    for (const original of browserExport.filters) {
      const id = expectedFilterIds.get(original.id);
      const actual = targetFilters.get(id);
      assert.ok(actual, `target filter ${original.name} present with derived id`);
      const mappedSpec = {
        ...actual.spec,
        list_ids: (actual.spec.list_ids || []).map((listId) => listId === "inbox" ? "inbox" : reverseList.get(listId)),
      };
      assert.equal(actual.name, original.name);
      assert.deepEqual(mappedSpec, original.spec, `filter ${original.name} spec semantic equality`);
    }
    assert.deepEqual(targetExport.filters.map((filter) => reverseFilter.get(filter.id)),
      browserExport.filters.map((filter) => filter.id), "filter order preserved");

    const browserContainers = containerOrders(browserExport);
    const targetContainers = containerOrders(targetExport);
    const mappedTargetContainers = new Map();
    for (const [key, sequence] of targetContainers) {
      const [kind, rawId] = key.split(/:(.*)/s);
      const mappedId = rawId === "inbox" ? "inbox"
        : kind === "parent" ? reverseTask.get(rawId) : reverseList.get(rawId);
      mappedTargetContainers.set(`${kind}:${mappedId}`, sequence.map((taskId) => reverseTask.get(taskId)));
    }
    assert.deepEqual([...mappedTargetContainers.keys()].sort(), [...browserContainers.keys()].sort(),
      "same list and parent containers after native re-import");
    for (const [key, sequence] of browserContainers) {
      assert.deepEqual(mappedTargetContainers.get(key), sequence, `task order preserved in ${key}`);
    }
    const globalBrowserOrder = browserExport.tasks.map((task) => task.id);
    const globalTargetOrder = targetExport.tasks.map((task) => reverseTask.get(task.id));
    const globalOrderChanged = !same(globalBrowserOrder, globalTargetOrder);

    const targetBlobDir = path.join(target.vault, "lists", "blobs");
    const targetBlobFiles = fs.existsSync(targetBlobDir)
      ? fs.readdirSync(targetBlobDir, { recursive: true }).filter((entry) => {
        const full = path.join(targetBlobDir, String(entry));
        return fs.existsSync(full) && fs.statSync(full).isFile();
      }) : [];
    assert.equal(targetBlobFiles.length, 0, "target native side has no attachment bytes after JSON import");

    report.semantic = {
      sourceNativeExport: sourceExport,
      browserExport,
      targetNativeExport: targetExport,
      targetImportReport: imported.body,
      idMappingVerified: {
        lists: browserExport.lists.filter((list) => list.id !== "inbox").length,
        tasks: browserExport.tasks.length,
        filters: browserExport.filters.length,
      },
      taskFieldDiffs: rawTaskDiffs,
      lossCounts,
      order: {
        lists: "preserved",
        filters: "preserved",
        containers: "preserved",
        globalFlatOrderChangedByNativeReimport: globalOrderChanged,
        sourceNativeFlatOrder: sourceExport.tasks.map((task) => task.title),
        browserFlatOrder: browserExport.tasks.map((task) => task.title),
        targetNativeFlatOrder: targetExport.tasks.map((task) => task.title),
      },
      attachmentBytes: {
        sourceBlobPresent: true,
        browserImportMetadataEntries: sourceExport.tasks.reduce((sum, task) => sum + task.attachments.length, 0),
        targetBlobFiles: targetBlobFiles.length,
        targetAttachmentMetadata: targetExport.tasks.reduce((sum, task) => sum + task.attachments.length, 0),
      },
    };
    report.steps.push({ name: "native target export", tasks: targetExport.tasks.length, filters: targetExport.filters.length });
    console.log("PASS independent native target accepted every supported field; losses recorded:", JSON.stringify(lossCounts));
    assert.deepEqual(pageErrors, [], "no browser page errors");
    report.result = "passed";
    if (reportPath) await fsp.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    if (reportPath) console.log(`report: ${reportPath}`);
    console.log(`ALL CROSS-CLIENT ROUND-TRIP CHECKS PASSED (static requests=${app.requests.length})`);
  } finally {
    if (browser) await browser.close();
    if (source) await source.stop();
    if (target) await target.stop();
    if (app) await new Promise((resolve) => app.server.close(resolve));
    if (!keepArtifacts) await fsp.rm(tempRoot, { recursive: true, force: true });
    else console.log(`kept disposable artifacts: ${tempRoot}`);
  }
}

main().catch((err) => {
  console.error("TEST FAILED:", err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
