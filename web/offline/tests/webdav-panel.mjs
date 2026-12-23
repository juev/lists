// Standalone real-Chrome loopback checks for the optional manual WebDAV write panel.
// Serves only the panel module and app.css; injected callbacks are synthetic and the
// loopback WebDAV probe server must receive zero requests. No storage writes allowed.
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
  process.env.CHROMIUM, "/opt/hermes/tools/chromium-1254/chrome-linux64/chrome", "/usr/bin/chromium",
].filter(Boolean).find((candidate) => {
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
});
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const USER = "probe";
const PASSWORD = "webdav-panel-secret-614"; // synthetic loopback credential, test-only

const source = await fsp.readFile(path.join(APP_ROOT, "webdav-panel.mjs"), "utf8");
assert.equal(/^\s*import\s/m.test(source), false, "panel must not import app or transport modules");
assert.equal(/\b(localStorage|sessionStorage|indexedDB|cookie|fetch|XMLHttpRequest|innerHTML|outerHTML)\b/.test(source),
  false, "panel must not touch storage, network or HTML injection APIs");

function startProbeServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, path: req.url });
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("probe");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      server, requests, origin: `http://127.0.0.1:${server.address().port}`,
    }));
  });
}

const isolatedPage = () => `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/offline/app.css">
<title>webdav panel standalone</title>
<div id="mount" class="setting"></div>
<script type="module">
import { mountWebdavPanel } from "/offline/webdav-panel.mjs";
window.__inspectCalls = [];
window.__syncCalls = [];
window.__inspectPending = [];
window.__syncPending = [];
window.__inspectMode = "success";
window.__syncMode = "success";
window.__inspectOutcome = {
  vaultId: "vault-1",
  lists: [
    { id: "list-home", name: "Home <b>synthetic</b>", eligibleCount: 2 },
    { id: "list-work", name: "Work", eligibleCount: 0 },
  ],
};
window.__syncOutcome = { imported: 1, uploaded: 2, pending: 1, skipped: 3, status: "acknowledged" };
window.__panel = mountWebdavPanel(document.querySelector("#mount"), {
  onInspect(payload) {
    window.__inspectCalls.push({
      endpoint: payload.endpoint, username: payload.username, password: payload.password,
      signalIsAbort: payload.signal instanceof AbortSignal,
      signalAborted: payload.signal.aborted,
      keys: Object.keys(payload).sort(),
      keyCount: Object.keys(payload).length,
    });
    const mode = window.__inspectMode;
    if (mode === "throw") throw Object.assign(new Error("inspect boom"), { code: "unauthorized" });
    if (mode === "reject") return Promise.reject(new Error("async inspect boom"));
    if (mode === "invalid") return Promise.resolve({ vaultId: "", lists: [] });
    if (mode === "manual") return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal: payload.signal, aborted: false };
      payload.signal.addEventListener("abort", () => { entry.aborted = true; }, { once: true });
      window.__inspectPending.push(entry);
    });
    return Promise.resolve(window.__inspectOutcome);
  },
  onSync(payload) {
    window.__syncCalls.push({
      endpoint: payload.endpoint, username: payload.username, password: payload.password,
      vaultId: payload.vaultId, listId: payload.listId,
      signalIsAbort: payload.signal instanceof AbortSignal,
      signalAborted: payload.signal.aborted,
      keys: Object.keys(payload).sort(),
      keyCount: Object.keys(payload).length,
    });
    const mode = window.__syncMode;
    if (mode === "throw") throw Object.assign(new Error("write boom"), { code: "unauthorized" });
    if (mode === "reject") return Promise.reject(new Error("async write boom"));
    if (mode === "invalid") return Promise.resolve({ imported: 1, uploaded: 2, pending: 0 });
    if (mode === "negative") return Promise.resolve({ imported: -1, uploaded: 0, pending: 0, skipped: 0 });
    if (mode === "badstatus") return Promise.resolve({ imported: 0, uploaded: 0, pending: 0, skipped: 0, status: 5 });
    if (mode === "manual") return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal: payload.signal, aborted: false };
      payload.signal.addEventListener("abort", () => { entry.aborted = true; }, { once: true });
      window.__syncPending.push(entry);
    });
    return Promise.resolve(window.__syncOutcome);
  },
});
window.__mounted = true;
</script>`;

const emptyPage = () => `<!doctype html><meta charset="utf-8"><title>no callbacks</title>
<div id="mount"></div><script type="module">
import { mountWebdavPanel } from "/offline/webdav-panel.mjs";
window.__result = mountWebdavPanel(document.querySelector("#mount"), {});
window.__mounted = true;
</script>`;

function startAppServer() {
  const requests = [];
  const send = (res, status, type, body) => {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(body);
  };
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push(pathname);
    if (pathname === "/isolated") return send(res, 200, "text/html; charset=utf-8", isolatedPage());
    if (pathname === "/empty") return send(res, 200, "text/html; charset=utf-8", emptyPage());
    if (pathname === "/favicon.ico") return send(res, 204, "text/plain", "");
    if (pathname === "/offline/webdav-panel.mjs") {
      return send(res, 200, "text/javascript; charset=utf-8",
        await fsp.readFile(path.join(APP_ROOT, "webdav-panel.mjs")));
    }
    if (pathname === "/offline/app.css") {
      return send(res, 200, "text/css; charset=utf-8", await fsp.readFile(path.join(APP_ROOT, "app.css")));
    }
    return send(res, 404, "text/plain", "not found");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, requests, port: server.address().port }));
  });
}

async function snapshotStorage(page) {
  return page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    const tasks = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-offline", 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains("tasks")) request.result.createObjectStore("tasks", { keyPath: "id" });
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("tasks")) { db.close(); resolve([]); return; }
        const rows = db.transaction("tasks", "readonly").objectStore("tasks").getAll();
        rows.onsuccess = () => { db.close(); resolve(rows.result); };
        rows.onerror = () => reject(rows.error);
      };
    });
    return {
      localStorage: { ...localStorage }, sessionStorage: { ...sessionStorage },
      cookie: document.cookie, dbs: dbs.map((entry) => entry.name), tasks,
    };
  });
}
function assertNoSecret(snapshot, label) {
  const text = JSON.stringify(snapshot);
  assert.equal(text.includes(PASSWORD) || text.includes("wrong"), false, `${label}: secret leaked into storage`);
}

async function main() {
  const app = await startAppServer();
  const dav = await startProbeServer();
  const appOrigin = `http://localhost:${app.port}`;
  console.log(`App=${appOrigin} probe=${dav.origin}`);
  const browser = await chromium.launch({
    executablePath: chromiumPath, headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--host-resolver-rules=MAP localhost 127.0.0.1"],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));

    // Optional mount: missing injected callbacks leave the container untouched.
    const optionalContext = await browser.newContext();
    const optionalPage = await optionalContext.newPage();
    const optionalErrors = [];
    optionalPage.on("pageerror", (error) => optionalErrors.push(error.message));
    await optionalPage.goto(`${appOrigin}/empty`, { waitUntil: "load" });
    await optionalPage.waitForFunction(() => window.__mounted === true);
    assert.equal(await optionalPage.evaluate(() => window.__result), null);
    assert.equal(await optionalPage.locator("#mount").evaluate((el) => el.childElementCount), 0);
    assert.deepEqual(optionalErrors, []);
    await optionalContext.close();

    await page.goto(`${appOrigin}/isolated`, { waitUntil: "load" });
    await page.waitForFunction(() => window.__mounted === true);
    const requestsAfterLoad = app.requests.length;
    await page.evaluate(async () => {
      window.__marker = "kept";
      await new Promise((resolve, reject) => {
        const request = indexedDB.open("lists-offline", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("tasks", { keyPath: "id" });
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction("tasks", "readwrite");
          tx.objectStore("tasks").put({ id: "local-task-1", title: "Local task unchanged", done: null });
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
      });
    });
    const baseline = await snapshotStorage(page);
    assert.deepEqual(baseline.tasks, [{ id: "local-task-1", title: "Local task unchanged", done: null }]);
    assertNoSecret(baseline, "baseline");

    const details = page.locator("details.webdav-panel");
    const summary = page.locator("details.webdav-panel > summary");
    const endpoint = page.locator(".webdav-endpoint");
    const username = page.locator(".webdav-username");
    const password = page.locator(".webdav-password");
    const inspect = page.locator(".webdav-inspect");
    const reset = page.locator(".webdav-reset");
    const list = page.locator(".webdav-list");
    const status = page.locator(".webdav-status");
    const errorLine = page.locator(".webdav-error");
    const caution = page.locator(".webdav-caution");
    const confirm = page.locator(".webdav-confirm");
    const writeTarget = page.locator(".webdav-write-target");
    const writeStatus = page.locator(".webdav-write-status");
    const writeResult = page.locator(".webdav-write-result");
    const writeError = page.locator(".webdav-write-error");

    assert.equal(await details.count(), 1);
    assert.equal(await details.evaluate((el) => el.open), false);
    assert.equal(await summary.textContent(), "WebDAV manual write");
    const labels = await page.locator(".webdav-panel label").evaluateAll((els) => els.map((label) => ({
      text: label.textContent,
      target: document.getElementById(label.htmlFor)?.className ?? null,
    })));
    assert.deepEqual(labels, [
      { text: "WebDAV endpoint", target: "caldav-endpoint webdav-endpoint" },
      { text: "Username (optional)", target: "caldav-username webdav-username" },
      { text: "Password (optional)", target: "caldav-password webdav-password" },
      { text: "Existing native list", target: "caldav-calendar webdav-list" },
    ]);
    const cautionText = await caution.textContent();
    assert.match(cautionText, /migration, replacement, or encryption must not run during a write/i);
    assert.match(cautionText, /Existing local lists are left unchanged/i);
    assert.match(cautionText, /No option forces an insecure connection or downgrades/i);
    assert.equal(await page.locator(".webdav-panel input[type=checkbox], .webdav-panel input[type=radio]").count(), 0);
    assert.equal(await list.isDisabled(), true);
    assert.equal(await inspect.isEnabled(), true);
    assert.equal(await confirm.count(), 0);
    assert.equal(await page.evaluate(() => window.__inspectCalls.length + window.__syncCalls.length), 0);
    await summary.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("details.webdav-panel").open === true);
    assert.equal(await details.isVisible(), true);
    const touchSizes = await page.locator(".webdav-summary, .webdav-inspect, .webdav-reset")
      .evaluateAll((els) => els.map((el) => {
        const rect = el.getBoundingClientRect();
        return { className: el.className, width: rect.width, height: rect.height };
      }));
    for (const box of touchSizes) {
      assert.ok(box.width >= 44 && box.height >= 44, `${box.className}: touch target ${box.width}x${box.height}`);
    }
    assert.equal(await page.evaluate(() => window.__inspectCalls.length + window.__syncCalls.length), 0);
    assert.equal(dav.requests.length, 0);
    assert.equal(app.requests.length, requestsAfterLoad);
    console.log("PASS optional mount, labelled semantic disclosure, caution, touch target, zero automatic requests");

    const endpointValue = `${dav.origin}/dav/root/`;
    await endpoint.fill(endpointValue);
    await username.fill(USER);
    await password.fill(PASSWORD);

    // Cancellation on close; late inspection resolution ignored; password cleared.
    await page.evaluate(() => { window.__inspectMode = "manual"; });
    await inspect.tap();
    await page.waitForFunction(() => window.__inspectPending.length === 1
      && document.querySelector(".webdav-status")?.textContent === "Inspecting vault…");
    assert.equal(await endpoint.isDisabled(), true);
    assert.equal(await username.isDisabled(), true);
    assert.equal(await password.isDisabled(), true);
    assert.equal(await inspect.isDisabled(), true);
    assert.equal(await list.isDisabled(), true);
    assert.equal(await reset.isEnabled(), true);
    assert.equal(await confirm.count(), 0);
    assert.equal(await page.evaluate(() => window.__inspectCalls.length), 1);
    await summary.tap();
    await page.waitForFunction(() => document.querySelector("details.webdav-panel").open === false
      && document.querySelector(".webdav-password").value === "");
    assert.equal(await password.inputValue(), "");
    assert.equal(await page.evaluate(() => window.__inspectPending[0].signal.aborted), true);
    assert.equal(await page.evaluate(() => window.__inspectPending[0].aborted), true);
    await page.evaluate(() => window.__inspectPending[0].resolve({
      vaultId: "late-vault", lists: [{ id: "late-list", name: "Late", eligibleCount: 1 }],
    }));
    await sleep(60);
    await summary.tap();
    await page.waitForFunction(() => document.querySelector("details.webdav-panel").open === true);
    assert.equal(await password.inputValue(), "");
    assert.equal(await username.inputValue(), USER);
    assert.equal(await endpoint.inputValue(), endpointValue);
    assert.equal(await list.isDisabled(), true);
    assert.equal(await list.locator("option").count(), 1);
    assert.equal(await status.textContent(), "");
    assert.equal(await errorLine.textContent(), "");
    assert.equal(await confirm.count(), 0);
    assert.equal(await inspect.isEnabled(), true);
    assert.equal(await page.evaluate(() => window.__inspectCalls.length), 1);
    console.log("PASS inspection pending disables controls; close aborts, clears password and ignores late result");

    // Stale inspection result ignored after credential/endpoint edit even if callback resolves.
    await password.fill(PASSWORD);
    await inspect.tap();
    await page.waitForFunction(() => window.__inspectPending.length === 2
      && document.querySelector(".webdav-status")?.textContent === "Inspecting vault…");
    await page.evaluate((next) => {
      const input = document.querySelector(".webdav-endpoint");
      input.disabled = false;
      input.value = next;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, `${dav.origin}/dav/changed/`);
    assert.equal(await page.evaluate(() => window.__inspectPending[1].signal.aborted), true);
    assert.equal(await page.evaluate(() => window.__inspectPending[1].aborted), true);
    await page.evaluate(() => window.__inspectPending[1].resolve({
      vaultId: "stale-vault", lists: [{ id: "stale-list", name: "Stale", eligibleCount: 1 }],
    }));
    await sleep(60);
    assert.equal(await password.inputValue(), PASSWORD, "editing endpoint must not clear password");
    assert.equal(await list.isDisabled(), true);
    assert.equal(await list.locator("option").count(), 1);
    assert.equal(await status.textContent(), "");
    assert.equal(await errorLine.textContent(), "");
    assert.equal(await confirm.count(), 0);
    assert.equal(await page.evaluate(() => window.__inspectCalls.length), 2);
    assert.equal(await page.evaluate(() => window.__syncCalls.length), 0);
    await endpoint.fill(endpointValue);
    console.log("PASS stale inspection ignored after endpoint edit; editing invalidates and aborts");

    // Successful inspection: exact callback payload, separate from write.
    await page.evaluate(() => { window.__inspectMode = "success"; });
    await inspect.tap();
    await page.waitForFunction(() => document.querySelector(".webdav-status")?.textContent
      === "Inspected vault vault-1; found 2 existing list(s).");
    let inspectCalls = await page.evaluate(() => window.__inspectCalls);
    assert.equal(inspectCalls.length, 3);
    assert.deepEqual(inspectCalls[2].keys, ["endpoint", "password", "signal", "username"]);
    assert.equal(inspectCalls[2].keyCount, 4);
    assert.equal(inspectCalls[2].endpoint, endpointValue);
    assert.equal(inspectCalls[2].username, USER);
    assert.equal(inspectCalls[2].password, PASSWORD);
    assert.equal(inspectCalls[2].signalIsAbort, true);
    assert.equal(inspectCalls[2].signalAborted, false);
    assert.equal(await page.evaluate(() => window.__syncCalls.length), 0, "inspection must not call write");
    assert.equal(await list.isEnabled(), true);
    assert.equal(await list.inputValue(), "");
    assert.equal(await confirm.count(), 0, "no confirmation before explicit list selection");
    const options = await list.locator("option").evaluateAll((els) => els.map((option) => ({
      value: option.value, text: option.textContent, childElements: option.childElementCount,
    })));
    assert.deepEqual(options, [
      { value: "", text: "Choose an existing list", childElements: 0 },
      { value: "list-home", text: "Home <b>synthetic</b> (2 eligible)", childElements: 0 },
      { value: "list-work", text: "Work (0 eligible)", childElements: 0 },
    ]);
    assert.equal(await page.locator(".webdav-panel img, .webdav-panel b").count(), 0);
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    const inspectedCount = inspectCalls.length;
    console.log("PASS successful inspection payload exact, lists shown inertly, no implicit write");

    // Explicit selection then visible confirmation; unchanged existing local lists stated.
    await list.selectOption("list-home");
    await page.waitForFunction(() => document.querySelector(".webdav-confirm")?.disabled === false);
    const homeTarget = `Write to existing list "Home <b>synthetic</b>" in vault "vault-1" (2 eligible task(s)). `
      + "Existing local lists are unchanged; this does not create, join, replace, or modify them.";
    assert.equal(await writeTarget.textContent(), homeTarget);
    assert.equal(await confirm.isVisible(), true);
    assert.equal(await confirm.isEnabled(), true);
    assert.equal(await confirm.getAttribute("aria-disabled"), null);
    const confirmBox = await confirm.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      return { width: rect.width, height: rect.height };
    });
    assert.ok(confirmBox.width >= 44 && confirmBox.height >= 44,
      `confirm touch target ${confirmBox.width}x${confirmBox.height}`);
    assert.equal(await page.locator(".webdav-panel img, .webdav-panel b").count(), 0);
    assert.equal(await page.evaluate(() => window.__syncCalls.length), 0);
    await list.selectOption("list-work");
    await page.waitForFunction(() => document.querySelector(".webdav-write-target")?.textContent
      .includes('"Work"'));
    assert.equal(await writeTarget.textContent(), `Write to existing list "Work" in vault "vault-1" `
      + "(0 eligible task(s)). Existing local lists are unchanged; this does not create, join, replace, or modify them.");
    assert.equal(await confirm.isEnabled(), true);
    assert.equal(await page.evaluate(() => window.__syncCalls.length), 0);
    await list.selectOption("list-home");
    await page.waitForFunction(() => document.querySelector(".webdav-write-target")?.textContent
      .includes('"Home <b>synthetic</b>"'));
    console.log("PASS explicit list selection shows confirmation text naming unchanged existing local lists");

    // Editing each credential invalidates inspection; fresh inspect restores.
    for (const [locator, badValue, restore] of [
      [username, `${USER}x`, USER],
      [password, `${PASSWORD}x`, PASSWORD],
      [endpoint, `${endpointValue}?changed=1`, endpointValue],
    ]) {
      const before = await page.evaluate(() => window.__inspectCalls.length);
      await locator.fill(badValue);
      assert.equal(await list.isDisabled(), true);
      assert.equal(await confirm.count(), 0);
      assert.equal(await status.textContent(), "");
      assert.equal(await errorLine.textContent(), "");
      assert.equal(await page.evaluate(() => window.__inspectCalls.length), before);
      if (locator === password) assert.equal(await password.inputValue(), badValue);
      await locator.fill(restore);
      await inspect.tap();
      await page.waitForFunction(() => document.querySelector(".webdav-status")?.textContent
        === "Inspected vault vault-1; found 2 existing list(s).");
      await list.selectOption("list-home");
      await page.waitForFunction(() => document.querySelector(".webdav-confirm")?.disabled === false);
    }
    assert.equal(await page.evaluate(() => window.__inspectCalls.length), inspectedCount + 3);
    console.log("PASS endpoint and credential edits invalidate inspection; fresh inspect required");

    // Exact write payload and successful visible counts/status; separate inspect/write.
    await page.evaluate(() => {
      window.__syncMode = "success";
      window.__syncOutcome = { imported: 1, uploaded: 2, pending: 1, skipped: 3, status: "acknowledged" };
    });
    const inspectBeforeWrite = await page.evaluate(() => window.__inspectCalls.length);
    await confirm.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector(".webdav-write-status")?.textContent
      === "Manual WebDAV write finished.");
    const firstResult = await writeResult.textContent();
    assert.equal(firstResult, "imported 1; uploaded 2; pending 1; skipped 3. Status: acknowledged.");
    assert.ok(firstResult.includes("pending 1"), "pending count must be visible");
    assert.equal(await writeError.textContent(), "");
    let syncCalls = await page.evaluate(() => window.__syncCalls);
    assert.equal(syncCalls.length, 1);
    assert.deepEqual(syncCalls[0].keys, ["endpoint", "listId", "password", "signal", "username", "vaultId"]);
    assert.equal(syncCalls[0].keyCount, 6);
    assert.deepEqual({
      endpoint: syncCalls[0].endpoint, username: syncCalls[0].username, password: syncCalls[0].password,
      vaultId: syncCalls[0].vaultId, listId: syncCalls[0].listId,
    }, {
      endpoint: endpointValue, username: USER, password: PASSWORD, vaultId: "vault-1", listId: "list-home",
    });
    assert.equal(syncCalls[0].signalIsAbort, true);
    assert.equal(syncCalls[0].signalAborted, false);
    assert.equal(await page.evaluate(() => window.__inspectCalls.length), inspectBeforeWrite);
    assert.equal(await confirm.isEnabled(), true);
    assert.equal(await writeTarget.textContent(), homeTarget);
    assert.equal(dav.requests.length, 0, "panel must not contact the WebDAV endpoint itself");
    assert.equal(app.requests.length, requestsAfterLoad);
    assert.deepEqual(await snapshotStorage(page), baseline);
    assertNoSecret(await snapshotStorage(page), "after manual write");
    assert.deepEqual(await context.cookies(), []);
    assert.equal(new URL(page.url()).pathname, "/isolated");
    assert.equal(new URL(page.url()).search, "");
    assert.equal(await page.evaluate(() => window.__marker), "kept");
    console.log("PASS exact write payload, visible counts/status, keyboard confirm, no storage/network writes");

    await page.evaluate(() => {
      window.__syncOutcome = { imported: 0, uploaded: 0, pending: 0, skipped: 0 };
    });
    await confirm.tap();
    await page.waitForFunction(() => document.querySelector(".webdav-write-result")?.textContent
      === "imported 0; uploaded 0; pending 0; skipped 0.");
    syncCalls = await page.evaluate(() => window.__syncCalls);
    assert.equal(syncCalls.length, 2);
    assert.deepEqual(syncCalls[1].keys, syncCalls[0].keys);
    assert.equal(syncCalls[1].endpoint, endpointValue);
    assert.equal(syncCalls[1].username, USER);
    assert.equal(syncCalls[1].password, PASSWORD);
    assert.equal(syncCalls[1].vaultId, "vault-1");
    assert.equal(syncCalls[1].listId, "list-home");
    assert.equal(await writeStatus.textContent(), "Manual WebDAV write finished.");
    console.log("PASS repeated manual write replaces result without implicit inspection");

    // Invalid results and failures show visible errors, never fabricated counts.
    const errorCases = [
      ["invalid", /invalid result; no counts reported/],
      ["negative", /invalid result; no counts reported/],
      ["badstatus", /invalid result; no counts reported/],
      ["throw", /401 Unauthorized/],
      ["reject", /async write boom/],
    ];
    for (const [mode, pattern] of errorCases) {
      await page.evaluate((nextMode) => { window.__syncMode = nextMode; }, mode);
      await confirm.tap();
      await page.waitForFunction((needle) => {
        const node = document.querySelector(".webdav-write-error");
        return node && node.textContent.includes(needle);
      }, pattern.source === "invalid result; no counts reported" ? "invalid result" : mode === "throw" ? "401 Unauthorized" : "async write boom");
      const message = await writeError.textContent();
      assert.match(message, pattern);
      assert.equal(await writeResult.textContent(), "");
      assert.equal(await writeStatus.textContent(), "");
      assert.equal(await writeError.evaluate((el) => el.getAttribute("role")), "alert");
      assert.equal(await confirm.isEnabled(), true);
      assert.equal(await page.evaluate(() => window.__inspectCalls.length), inspectBeforeWrite);
    }
    assert.equal(await page.evaluate(() => window.__syncCalls.length), 7);
    assert.equal(dav.requests.length, 0);
    console.log("PASS invalid/negative/status and callback failures show visible alert errors, retry enabled");

    // Inspection errors and local endpoint validation.
    await reset.tap();
    assert.deepEqual([await endpoint.inputValue(), await username.inputValue(), await password.inputValue()],
      ["", "", ""]);
    assert.equal(await list.isDisabled(), true);
    assert.equal(await confirm.count(), 0);
    await endpoint.fill(endpointValue);
    await username.fill(USER);
    await password.fill(PASSWORD);
    await page.evaluate(() => { window.__inspectMode = "throw"; });
    const inspectBeforeErrors = await page.evaluate(() => window.__inspectCalls.length);
    await inspect.tap();
    await page.waitForFunction(() => document.querySelector(".webdav-error")?.textContent
      .includes("401 Unauthorized"));
    assert.match(await errorLine.textContent(), /Inspection failed: 401 Unauthorized/);
    assert.equal(await status.textContent(), "");
    assert.equal(await list.isDisabled(), true);
    assert.equal(await confirm.count(), 0);
    await page.evaluate(() => { window.__inspectMode = "reject"; });
    await inspect.tap();
    await page.waitForFunction(() => document.querySelector(".webdav-error")?.textContent
      .includes("async inspect boom"));
    assert.match(await errorLine.textContent(), /Inspection failed: async inspect boom/);
    await page.evaluate(() => { window.__inspectMode = "invalid"; });
    await inspect.tap();
    await page.waitForFunction(() => document.querySelector(".webdav-error")?.textContent
      .includes("invalid result"));
    assert.match(await errorLine.textContent(), /Inspection failed: invalid result/);
    assert.equal(await page.evaluate(() => window.__inspectCalls.length), inspectBeforeErrors + 3);
    await endpoint.fill("");
    await page.evaluate(() => { window.__inspectMode = "success"; });
    await inspect.tap();
    await page.waitForFunction(() => document.querySelector(".webdav-error")?.textContent
      === "Enter a WebDAV endpoint.");
    assert.equal(await page.evaluate(() => window.__inspectCalls.length), inspectBeforeErrors + 3,
      "missing endpoint must not call callback");
    assert.equal(dav.requests.length, 0);
    console.log("PASS inspection failures visible; blank endpoint rejected locally without callback");

    // Pending write: disabled controls and visible pending status; close aborts and clears password.
    await endpoint.fill(endpointValue);
    await inspect.tap();
    await page.waitForFunction(() => document.querySelector(".webdav-status")?.textContent
      === "Inspected vault vault-1; found 2 existing list(s).");
    await list.selectOption("list-home");
    await page.waitForFunction(() => document.querySelector(".webdav-confirm")?.disabled === false);
    await page.evaluate(() => { window.__syncMode = "manual"; });
    await confirm.tap();
    await page.waitForFunction(() => window.__syncPending.length === 1
      && document.querySelector(".webdav-write-status")?.textContent === "Manual WebDAV write pending…");
    assert.equal(await writeStatus.getAttribute("role"), "status");
    assert.equal(await endpoint.isDisabled(), true);
    assert.equal(await username.isDisabled(), true);
    assert.equal(await password.isDisabled(), true);
    assert.equal(await inspect.isDisabled(), true);
    assert.equal(await list.isDisabled(), true);
    assert.equal(await confirm.isDisabled(), true);
    assert.equal(await reset.isEnabled(), true);
    assert.equal(await writeResult.textContent(), "");
    assert.equal(await writeError.textContent(), "");
    const syncBeforeCancel = await page.evaluate(() => window.__syncCalls.length);
    await summary.tap();
    await page.waitForFunction(() => document.querySelector("details.webdav-panel").open === false
      && document.querySelector(".webdav-password").value === "");
    assert.equal(await page.evaluate(() => window.__syncPending[0].signal.aborted), true);
    assert.equal(await page.evaluate(() => window.__syncPending[0].aborted), true);
    await page.evaluate(() => window.__syncPending[0].resolve({
      imported: 9, uploaded: 0, pending: 0, skipped: 0, status: "late",
    }));
    await sleep(60);
    await summary.tap();
    await page.waitForFunction(() => document.querySelector("details.webdav-panel").open === true);
    assert.equal(await password.inputValue(), "");
    assert.equal(await username.inputValue(), USER);
    assert.equal(await confirm.count(), 0);
    assert.equal(await writeResult.count(), 0);
    assert.equal(await writeError.count(), 0);
    assert.equal(await status.textContent(), "");
    assert.equal(await errorLine.textContent(), "");
    assert.equal(await page.evaluate(() => window.__syncCalls.length), syncBeforeCancel);
    console.log("PASS pending write status visible; close aborts, clears password, ignores late result");

    // Reset during pending write clears all fields and aborts.
    await password.fill(PASSWORD);
    await inspect.tap();
    await page.waitForFunction(() => document.querySelector(".webdav-status")?.textContent
      === "Inspected vault vault-1; found 2 existing list(s).");
    await list.selectOption("list-home");
    await page.waitForFunction(() => document.querySelector(".webdav-confirm")?.disabled === false);
    await confirm.tap();
    await page.waitForFunction(() => window.__syncPending.length === 2
      && document.querySelector(".webdav-write-status")?.textContent === "Manual WebDAV write pending…");
    await reset.tap();
    assert.deepEqual([await endpoint.inputValue(), await username.inputValue(), await password.inputValue()],
      ["", "", ""]);
    assert.equal(await confirm.count(), 0);
    assert.equal(await list.isDisabled(), true);
    assert.equal(await page.evaluate(() => window.__syncPending[1].signal.aborted), true);
    assert.equal(await page.evaluate(() => window.__syncPending[1].aborted), true);
    await page.evaluate(() => window.__syncPending[1].resolve({
      imported: 5, uploaded: 0, pending: 0, skipped: 0,
    }));
    await sleep(60);
    assert.equal(await status.textContent(), "");
    assert.equal(await errorLine.textContent(), "");
    assert.equal(await writeResult.count(), 0);
    assert.equal(await writeError.count(), 0);
    assert.equal(await page.locator(".webdav-panel img, .webdav-panel b").count(), 0);
    console.log("PASS reset aborts pending write, clears fields/confirmation, ignores late result");

    // Selection change during pending write aborts old write and shows fresh confirmation only.
    await endpoint.fill(endpointValue);
    await username.fill(USER);
    await password.fill(PASSWORD);
    await inspect.tap();
    await page.waitForFunction(() => document.querySelector(".webdav-status")?.textContent
      === "Inspected vault vault-1; found 2 existing list(s).");
    await list.selectOption("list-home");
    await page.waitForFunction(() => document.querySelector(".webdav-confirm")?.disabled === false);
    await confirm.tap();
    await page.waitForFunction(() => window.__syncPending.length === 3
      && document.querySelector(".webdav-write-status")?.textContent === "Manual WebDAV write pending…");
    await page.evaluate(() => {
      const select = document.querySelector(".webdav-list");
      select.disabled = false;
      select.value = "list-work";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    assert.equal(await page.evaluate(() => window.__syncPending[2].signal.aborted), true);
    assert.equal(await page.evaluate(() => window.__syncPending[2].aborted), true);
    await page.evaluate(() => window.__syncPending[2].resolve({
      imported: 7, uploaded: 0, pending: 0, skipped: 0, status: "stale",
    }));
    await sleep(60);
    assert.equal(await writeResult.textContent(), "");
    assert.equal(await writeError.textContent(), "");
    assert.equal(await writeStatus.textContent(), "");
    assert.match(await writeTarget.textContent(), /"Work"/);
    assert.equal(await confirm.count(), 1);
    assert.equal(await confirm.isEnabled(), true);
    assert.equal(await list.inputValue(), "list-work");
    assert.equal(await status.textContent(), "");
    assert.equal(await errorLine.textContent(), "");
    console.log("PASS list change aborts pending write, discards stale result, requires fresh confirmation");

    // Reset during pending inspection aborts and ignores late inspection.
    await reset.tap();
    await endpoint.fill(endpointValue);
    await username.fill(USER);
    await password.fill(PASSWORD);
    await page.evaluate(() => { window.__inspectMode = "manual"; });
    await inspect.tap();
    await page.waitForFunction(() => window.__inspectPending.length === 3
      && document.querySelector(".webdav-status")?.textContent === "Inspecting vault…");
    await reset.tap();
    assert.deepEqual([await endpoint.inputValue(), await username.inputValue(), await password.inputValue()],
      ["", "", ""]);
    assert.equal(await page.evaluate(() => window.__inspectPending[2].signal.aborted), true);
    assert.equal(await page.evaluate(() => window.__inspectPending[2].aborted), true);
    await page.evaluate(() => window.__inspectPending[2].resolve({
      vaultId: "late-vault", lists: [{ id: "late-list", name: "Late", eligibleCount: 1 }],
    }));
    await sleep(60);
    assert.equal(await status.textContent(), "");
    assert.equal(await errorLine.textContent(), "");
    assert.equal(await list.isDisabled(), true);
    assert.equal(await list.locator("option").count(), 1);
    assert.equal(await confirm.count(), 0);

    assert.deepEqual(await snapshotStorage(page), baseline);
    assertNoSecret(await snapshotStorage(page), "final");
    assert.deepEqual(await context.cookies(), []);
    assert.equal(new URL(page.url()).pathname, "/isolated");
    assert.equal(new URL(page.url()).search, "");
    assert.equal(await page.evaluate(() => window.__marker), "kept");
    assert.equal(dav.requests.length, 0, "no WebDAV/probe requests");
    assert.equal(app.requests.length, requestsAfterLoad, "no extra app requests after load");
    assert.deepEqual(pageErrors, []);
    await context.close();
    console.log("ALL CHECKS PASSED");
  } finally {
    await browser.close();
    await new Promise((resolve) => dav.server.close(resolve));
    await new Promise((resolve) => app.server.close(resolve));
  }
}
main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
