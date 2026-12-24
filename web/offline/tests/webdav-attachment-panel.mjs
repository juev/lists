// Standalone real-Chrome loopback checks for the optional WebDAV attachment panel.
// Serves only the panel module and app.css; injected callbacks are synthetic and
// no WebDAV request or browser storage write is allowed.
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
  process.env.CHROMIUM, "/opt/hermes/tools/chromium-1254/chrome-linux64/chrome",
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
].filter(Boolean).find((candidate) => {
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
});
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");

const PASS = "attachment-passphrase-secret-808";
const PASSWORD = "attachment-password-secret-808";
const SHA = "a".repeat(64);
const source = await fsp.readFile(path.join(APP_ROOT, "webdav-attachment-panel.mjs"), "utf8");
assert.equal(/^\s*import\s/m.test(source), false, "panel must not import app or transport modules");
assert.equal(/\b(localStorage|sessionStorage|indexedDB|cookie|fetch|XMLHttpRequest|innerHTML|outerHTML)\b/.test(source),
  false, "panel must not touch storage, network or HTML injection APIs");

function pageHtml() {
  return `<!doctype html><meta charset="utf-8"><title>attachment panel standalone</title>
<link rel="stylesheet" href="/offline/app.css">
<div id="mount" class="setting"></div>
<script type="module">
import { mountWebdavAttachmentPanel } from "/offline/webdav-attachment-panel.mjs";
window.__calls = { inspect: [], attachments: [], download: [], local: [] };
window.__downloadMode = "stored";
window.__downloadOutcome = { state: "stored", key: "key-1" };
window.__mount = mountWebdavAttachmentPanel(document.querySelector("#mount"), {
  onInspect(payload) {
    window.__calls.inspect.push({
      endpoint: payload.endpoint, username: payload.username, password: payload.password,
      passphrase: payload.passphrase, signalIsAbort: payload.signal instanceof AbortSignal,
      keys: Object.keys(payload).sort(),
    });
    return Promise.resolve({
      sessionId: "session-1", vaultId: "vault-1",
      lists: [{ id: "inbox", name: "Inbox", attachmentCount: 1 }],
    });
  },
  onAttachments(payload) {
    window.__calls.attachments.push({ listId: payload.listId, signalIsAbort: payload.signal instanceof AbortSignal });
    return Promise.resolve({
      listRemoteId: "inbox",
      attachments: [{
        id: "att-1", taskId: "task-1", taskTitle: "Task", name: "file.txt",
        mime: "text/plain", size: 4, sha256: "${SHA}", available: false, localKey: null,
      }],
    });
  },
  onDownload(payload) {
    window.__calls.download.push({
      attachmentId: payload.attachmentId, listId: payload.listId,
      username: payload.username, password: payload.password, passphrase: payload.passphrase,
      signalIsAbort: payload.signal instanceof AbortSignal, keys: Object.keys(payload).sort(),
    });
    if (window.__downloadMode === "failed") return Promise.resolve(window.__downloadOutcome);
    return Promise.resolve(window.__downloadOutcome);
  },
  onListLocal() {
    window.__calls.local.push({});
    return Promise.resolve(window.__calls.local.length > 1 ? [{
      key: "key-1", vaultId: "vault-1", listRemoteId: "inbox", attachmentId: "att-1",
      taskTitle: "Task", name: "file.txt", size: 4, sha256: "${SHA}",
    }] : []);
  },
  onLocalOpen() {},
  onLocalSave() {},
  onReset(payload) { window.__calls.reset = payload; },
});
window.__ready = true;
</script>`;
}

function startServer() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push(pathname);
    const send = (status, type, body) => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(body);
    };
    if (pathname === "/page") return send(200, "text/html; charset=utf-8", pageHtml());
    if (pathname === "/favicon.ico") return send(204, "text/plain", "");
    if (pathname === "/offline/webdav-attachment-panel.mjs") {
      return send(200, "text/javascript; charset=utf-8",
        await fsp.readFile(path.join(APP_ROOT, "webdav-attachment-panel.mjs")));
    }
    if (pathname === "/offline/app.css") {
      return send(200, "text/css; charset=utf-8", await fsp.readFile(path.join(APP_ROOT, "app.css")));
    }
    return send(404, "text/plain", "not found");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, requests, origin: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function main() {
  const app = await startServer();
  const browser = await chromium.launch({
    executablePath: chromiumPath, headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${app.origin}/page`, { waitUntil: "load" });
    await page.waitForFunction(() => window.__ready === true);
    const requestsAfterLoad = app.requests.length;

    const details = page.locator("details.webdav-attachment-panel");
    assert.equal(await details.count(), 1);
    assert.equal(await details.evaluate((el) => el.open), false);
    assert.equal(await page.evaluate(() => (
      Object.values(window.__calls).reduce((total, list) => total + (Array.isArray(list) ? list.length : 0), 0)
    )), 0, "mounting must not call callbacks");
    const labels = await page.locator(".webdav-attachment-panel label").evaluateAll((els) => els.map((label) => label.textContent));
    assert.deepEqual(labels, [
      "WebDAV endpoint", "Username (optional)", "Password (optional)",
      "Vault passphrase (format 4, optional)", "Existing native list",
    ]);
    const passphrase = page.locator("input.webdav-attachment-passphrase");
    assert.equal(await passphrase.getAttribute("type"), "password");
    assert.equal(await passphrase.getAttribute("autocomplete"), "off");

    const endpoint = page.locator("input.webdav-attachment-endpoint");
    const username = page.locator("input.webdav-attachment-username");
    const password = page.locator("input.webdav-attachment-password");
    const inspect = page.locator("button.webdav-attachment-inspect");
    const reset = page.locator("button.webdav-attachment-reset");
    const select = page.locator("select.webdav-attachment-list");
    const status = page.locator(".webdav-attachment-status");
    const errorLine = page.locator(".webdav-attachment-error");
    const caution = page.locator(".webdav-attachment-caution");
    assert.match(await caution.textContent(), /format-4 encrypted vault attachments/i);
    assert.match(await caution.textContent(), /HMAC-derived physical path/i);
    assert.match(await caution.textContent(), /passphrase are not saved/i);

    await details.locator("summary").click();
    await page.waitForFunction(() => document.querySelector("details.webdav-attachment-panel").open === true);
    await endpoint.fill("https://dav.example.test/root/");
    await username.fill("probe");
    await password.fill(PASSWORD);
    await passphrase.fill(PASS);
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-status")?.textContent
      === "Inspected vault vault-1; found 1 existing list(s).");
    const inspectCall = await page.evaluate(() => window.__calls.inspect[0]);
    assert.deepEqual(inspectCall, {
      endpoint: "https://dav.example.test/root/", username: "probe", password: PASSWORD,
      passphrase: PASS, signalIsAbort: true,
      keys: ["endpoint", "passphrase", "password", "signal", "username"],
    });
    assert.equal(await select.isEnabled(), true);
    await select.selectOption("inbox");
    await page.waitForFunction(() => document.querySelector(
      'li.webdav-attachment-item[data-attachment-id="att-1"]',
    ));
    assert.equal(await page.evaluate(() => window.__calls.attachments[0].listId), "inbox");

    await page.locator('li.webdav-attachment-item[data-attachment-id="att-1"] button.webdav-attachment-download').click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-status")?.textContent
      === "Downloaded and verified file.txt.");
    const downloadCall = await page.evaluate(() => window.__calls.download[0]);
    assert.deepEqual(downloadCall, {
      attachmentId: "att-1", listId: "inbox", username: "probe", password: PASSWORD,
      passphrase: PASS, signalIsAbort: true,
      keys: ["attachmentId", "listId", "passphrase", "password", "sessionId", "signal", "username"],
    });
    assert.equal(await page.locator(".webdav-attachment-badge").textContent(), "Verified local copy");

    // A failed encrypted download shows a stable passphrase/auth message.
    await page.evaluate(() => {
      window.__downloadMode = "failed";
      window.__downloadOutcome = { state: "failed", reason: "wrong-passphrase" };
    });
    await page.locator('li.webdav-attachment-item[data-attachment-id="att-1"] button.webdav-attachment-download').click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-error")?.textContent
      .includes("Download failed: the passphrase does not open the encrypted vault."));
    await page.evaluate(() => {
      window.__downloadOutcome = { state: "failed", reason: "authentication-failed" };
    });
    await page.locator('li.webdav-attachment-item[data-attachment-id="att-1"] button.webdav-attachment-download').click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-error")?.textContent
      .includes("did not authenticate at its native path"));
    assert.equal(await page.evaluate(() => window.__calls.download.length), 3);

    // Editing the passphrase invalidates the inspection without a new request.
    const inspectionsBeforeEdit = await page.evaluate(() => window.__calls.inspect.length);
    await passphrase.fill(`${PASS}-edited`);
    assert.equal(await select.isDisabled(), true);
    assert.equal(await page.evaluate(() => window.__calls.inspect.length), inspectionsBeforeEdit);
    await passphrase.fill(PASS);
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-status")?.textContent
      === "Inspected vault vault-1; found 1 existing list(s).");
    // Close clears ephemeral credentials/passphrase and never persists them.
    await details.locator("summary").click();
    await page.waitForFunction(() => document.querySelector("details.webdav-attachment-panel").open === false
      && document.querySelector("input.webdav-attachment-passphrase").value === "");
    assert.deepEqual(await page.evaluate(() => ({
      password: document.querySelector("input.webdav-attachment-password").value,
      passphrase: document.querySelector("input.webdav-attachment-passphrase").value,
      username: document.querySelector("input.webdav-attachment-username").value,
      endpoint: document.querySelector("input.webdav-attachment-endpoint").value,
    })), {
      password: "", passphrase: "", username: "", endpoint: "https://dav.example.test/root/",
    });
    const storage = await page.evaluate(async () => ({
      local: { ...localStorage }, session: { ...sessionStorage }, cookie: document.cookie,
      dbs: (await indexedDB.databases()).map((entry) => entry.name),
    }));
    const storageText = JSON.stringify(storage);
    assert.equal(storageText.includes(PASS) || storageText.includes(PASSWORD), false);
    assert.equal(storage.cookie, "");
    assert.deepEqual(storage.dbs, []);
    assert.deepEqual(pageErrors, []);
    await context.close();
    assert.equal(app.requests.length, requestsAfterLoad, "panel issued no extra network requests");
    console.log("PASS WebDAV attachment panel: passphrase payload/clearing, format-4 failure text, no storage/network writes");
  } finally {
    await browser.close();
    await new Promise((resolve) => app.server.close(resolve));
  }
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
