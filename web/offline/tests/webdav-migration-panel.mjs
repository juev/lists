// Focused real-Chromium loopback checks for the WW9 WebDAV migration/rotation panel.
// Serves the panel and its real module dependencies; the panel's migration API is
// injected with synthetic callbacks so no DAV request, Argon2 derivation or browser
// storage write is needed for the UI checks.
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

const USER = "probe";
const PASSWORD = "migration-panel-password-417"; // synthetic loopback credential, test-only
const CURRENT = "migration-panel-current-718"; // synthetic test-only passphrase
const NEXT = "migration-panel-next-823"; // synthetic test-only passphrase
const RESUME_NEXT = "migration-panel-resume-931"; // synthetic test-only passphrase
const SHA = "b".repeat(64);
const SHA_FRESH = "f".repeat(64);
const SHA_FORMAT4 = "a".repeat(64);
const SHA_FORMAT4_FRESH = "9".repeat(64);
const SHA_FORMAT4_RESULT = "8".repeat(64);

const source = await fsp.readFile(path.join(APP_ROOT, "webdav-migration-panel.mjs"), "utf8");
assert.match(source, /from "\.\/webdav-migration\.mjs"/, "panel must use the existing migration module");
assert.equal(/^\s*import\s+(?!\{[\s\S]*\} from "\.\/webdav-migration\.mjs")/m.test(source), false,
  "panel must import only the existing migration API");
assert.equal(/\b(localStorage|sessionStorage|indexedDB|cookie|fetch|XMLHttpRequest|innerHTML|outerHTML)\b/.test(source),
  false, "panel must not touch storage, network or HTML injection APIs directly");

const PREVIEW = {
  state: "preview",
  vaultId: "vault-1",
  format: 2,
  registers: 163,
  devices: ["1472e9d06223", "aaaaaaaaaaaa"],
  logs: 2,
  snapshots: 1,
  marks: 2,
  blobs: 1,
  push: 1,
  backups: 2,
  conditionalWrites: true,
  headerSha256: SHA,
};
const MIGRATED = {
  state: "completed",
  kind: "encryption",
  vaultId: "vault-1",
  format: 4,
  device: "abcdef123456",
  seq: 1,
  registers: 163,
  staged: { snapshot: 1, mark: 1, blobs: 1, push: 1 },
  cleared: { logs: 2, snapshots: 1, marks: 2, blobs: 1, backups: 2 },
  headerSha256: "c".repeat(64),
};
const ROTATED = {
  state: "completed",
  kind: "rotation",
  vaultId: "vault-1",
  format: 4,
  headerSha256: "d".repeat(64),
  wrote: true,
  httpStatus: 200,
};

function pageHtml() {
  return `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/offline/app.css">
<title>webdav migration panel standalone</title>
<div id="mount" class="setting"></div>
<script type="module">
import { mountWebdavMigrationPanel } from "/offline/webdav-migration-panel.mjs";
window.__calls = { inspect: [], migrate: [], rotate: [], progress: [] };
window.__inspectMode = "format2";
window.__migrateMode = "success";
window.__rotateMode = "success";
window.__inspectPending = [];
window.__migratePending = [];
window.__rotatePending = [];
window.__inspectResult = ${JSON.stringify(PREVIEW)};
window.__migrateResult = ${JSON.stringify(MIGRATED)};
window.__rotateResult = ${JSON.stringify(ROTATED)};
window.__format4Digest = ${JSON.stringify(SHA_FORMAT4)};
window.__format4ResultDigest = ${JSON.stringify(SHA_FORMAT4_RESULT)};
window.__progressStore = {
  async load(key) { window.__calls.progress.push(["load", key]); return null; },
  async save(key) { window.__calls.progress.push(["save", key]); },
  async delete(key) { window.__calls.progress.push(["delete", key]); },
};
window.__panel = mountWebdavMigrationPanel(document.querySelector("#mount"), {
  inspect(payload) {
    window.__calls.inspect.push({
      endpoint: payload.endpoint, username: payload.username, password: payload.password,
      signalIsAbort: payload.signal instanceof AbortSignal,
      signalAborted: payload.signal.aborted,
      keys: Object.keys(payload).sort(), keyCount: Object.keys(payload).length,
    });
    const mode = window.__inspectMode;
    if (mode === "manual") return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal: payload.signal, aborted: false };
      payload.signal.addEventListener("abort", () => { entry.aborted = true; }, { once: true });
      window.__inspectPending.push(entry);
    });
    if (mode === "format4") return Promise.reject(Object.assign(new Error("The vault is already encrypted"), {
      code: "already-encrypted", details: { headerSha256: window.__format4Digest, vaultId: "vault-1" },
    }));
    if (mode === "format4missing") return Promise.reject(Object.assign(new Error("The vault is already encrypted"), {
      code: "already-encrypted", details: {},
    }));
    if (mode === "format4result") return Promise.resolve({
      state: "preview", vaultId: "vault-1", format: 4,
      headerSha256: window.__format4ResultDigest, conditionalWrites: true,
    });
    if (mode === "format4resultmissing") return Promise.resolve({
      state: "preview", vaultId: "vault-1", format: 4, conditionalWrites: true,
    });
    if (mode === "baddigest") return Promise.resolve({ ...window.__inspectResult, headerSha256: "" });
    if (mode === "unauthorized") return Promise.reject(Object.assign(new Error("401"), { code: "unauthorized" }));
    if (mode === "locks-busy") return Promise.reject(Object.assign(
      new Error("Another WebDAV sync is already running for this vault. Wait for it to finish and retry, or confirm another manual write pass explicitly."),
      { code: "locks-busy" },
    ));
    if (mode === "invalid") return Promise.resolve({ state: "preview", vaultId: "", format: 2 });
    if (mode === "noetag") return Promise.resolve({ ...window.__inspectResult, conditionalWrites: false });
    return Promise.resolve(window.__inspectResult);
  },
  migrate(payload) {
    window.__calls.migrate.push({
      endpoint: payload.endpoint, username: payload.username, password: payload.password,
      passphrase: payload.passphrase,
      expectedHeaderSha256: payload.expectedHeaderSha256,
      confirmWritersPaused: payload.confirmWritersPaused,
      progressIsStore: payload.progress === window.__progressStore,
      signalIsAbort: payload.signal instanceof AbortSignal,
      signalAborted: payload.signal.aborted,
      keys: Object.keys(payload).sort(), keyCount: Object.keys(payload).length,
    });
    const mode = window.__migrateMode;
    if (mode === "manual") return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal: payload.signal, aborted: false };
      payload.signal.addEventListener("abort", () => { entry.aborted = true; }, { once: true });
      window.__migratePending.push(entry);
    });
    if (mode === "pending") return Promise.reject(Object.assign(new Error("Could not read back"), { code: "http-status", pending: true }));
    if (mode === "already") return Promise.reject(Object.assign(new Error("The vault is already encrypted; use passphrase rotation"), { code: "already-encrypted" }));
    if (mode === "vaultchanged") return Promise.reject(Object.assign(new Error("Vault header changed"), { code: "vault-changed" }));
    if (mode === "locks-busy") return Promise.reject(Object.assign(
      new Error("Another WebDAV sync is already running for this vault. Wait for it to finish and retry, or confirm another manual write pass explicitly."),
      { code: "locks-busy" },
    ));
    if (mode === "pending-edits") return Promise.reject(Object.assign(
      new Error("A local WebDAV queue still has pending edits; drain and verify every queue before migration."),
      { code: "pending-edits", details: { paths: ["lists/log/a.jsonl", "lists/log/b.jsonl"] } },
    ));
    if (mode === "ack-not-merged") return Promise.reject(Object.assign(
      new Error("A local WebDAV queue has acknowledged edits that are not merged locally; drain and verify every queue before migration."),
      { code: "ack-not-merged", details: { paths: ["lists/log/c.jsonl"] } },
    ));
    if (mode === "invalid") return Promise.resolve({ state: "completed", kind: "encryption", format: 4 });
    return Promise.resolve(window.__migrateResult);
  },
  rotate(payload) {
    window.__calls.rotate.push({
      endpoint: payload.endpoint, username: payload.username, password: payload.password,
      currentPassphrase: payload.currentPassphrase,
      nextPassphrase: payload.nextPassphrase,
      expectedHeaderSha256: payload.expectedHeaderSha256,
      confirmWritersPaused: payload.confirmWritersPaused,
      progressIsStore: payload.progress === window.__progressStore,
      signalIsAbort: payload.signal instanceof AbortSignal,
      signalAborted: payload.signal.aborted,
      keys: Object.keys(payload).sort(), keyCount: Object.keys(payload).length,
    });
    const mode = window.__rotateMode;
    if (mode === "manual") return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal: payload.signal, aborted: false };
      payload.signal.addEventListener("abort", () => { entry.aborted = true; }, { once: true });
      window.__rotatePending.push(entry);
    });
    if (mode === "resumable") return Promise.reject(Object.assign(new Error("Readback answered 503"), { code: "http-status", pending: true }));
    if (mode === "wrong") return Promise.reject(Object.assign(new Error("The passphrase does not open the storage"), { code: "wrong-passphrase" }));
    if (mode === "ambiguous") return Promise.resolve({
      state: "completed", kind: "rotation", vaultId: "vault-1", format: 4,
      headerSha256: "e".repeat(64), wrote: null, httpStatus: null,
    });
    if (mode === "invalid") return Promise.resolve({ state: "completed", kind: "rotation", format: 4 });
    return Promise.resolve(window.__rotateResult);
  },
  progressStore: window.__progressStore,
});
window.__mounted = true;
</script>`;
}

const defaultPage = () => `<!doctype html><meta charset="utf-8"><title>default mount</title>
<div id="mount" class="setting"></div><script type="module">
import { mountWebdavMigrationPanel } from "/offline/webdav-migration-panel.mjs";
window.__result = mountWebdavMigrationPanel(document.querySelector("#mount"));
window.__invalid = (() => { try { mountWebdavMigrationPanel(null); return false; } catch (error) { return error instanceof TypeError; } })();
window.__mounted = true;
</script>`;

function startServer() {
  const requests = [];
  const mime = (file) => file.endsWith(".css") ? "text/css; charset=utf-8"
    : /\.m?js$/.test(file) ? "text/javascript; charset=utf-8"
      : "application/octet-stream";
  const send = (res, status, type, body) => {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(body);
  };
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push(pathname);
    if (pathname === "/page") return send(res, 200, "text/html; charset=utf-8", pageHtml());
    if (pathname === "/default") return send(res, 200, "text/html; charset=utf-8", defaultPage());
    if (pathname === "/favicon.ico") return send(res, 204, "text/plain", "");
    if (pathname.startsWith("/offline/")) {
      const relative = pathname.slice("/offline/".length);
      const target = path.resolve(APP_ROOT, relative.replace(/^\/+/, ""));
      if (!target.startsWith(APP_ROOT + path.sep)) return send(res, 403, "text/plain", "forbidden");
      try { return send(res, 200, mime(target), await fsp.readFile(target)); }
      catch { return send(res, 404, "text/plain", "not found"); }
    }
    return send(res, 404, "text/plain", "not found");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      server, requests, origin: `http://127.0.0.1:${server.address().port}`,
    }));
  });
}

async function snapshotStorage(page) {
  return page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const contents = {};
    for (const entry of databases) {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(entry.name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const stores = Array.from(db.objectStoreNames);
      const values = await Promise.all(stores.map((name) => new Promise((resolve, reject) => {
        const request = db.transaction(name, "readonly").objectStore(name).getAll();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      })));
      db.close();
      contents[entry.name] = Object.fromEntries(stores.map((name, index) => [name, values[index]]));
    }
    return {
      local: { ...localStorage }, session: { ...sessionStorage }, cookie: document.cookie,
      databases: databases.map((entry) => entry.name), contents,
    };
  });
}

function assertNoSecrets(storage, label) {
  const text = JSON.stringify(storage);
  for (const secret of [PASSWORD, CURRENT, NEXT, RESUME_NEXT]) {
    assert.equal(text.includes(secret), false, `${label}: secret leaked into browser storage`);
  }
}

async function main() {
  const app = await startServer();
  const browser = await chromium.launch({
    executablePath: chromiumPath, headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    // Default mount uses the real imported API and touches no storage or network.
    const defaultContext = await browser.newContext();
    const defaultPage = await defaultContext.newPage();
    const defaultErrors = [];
    defaultPage.on("pageerror", (error) => defaultErrors.push(error.message));
    await defaultPage.goto(`${app.origin}/default`, { waitUntil: "load" });
    await defaultPage.waitForFunction(() => window.__mounted === true);
    assert.equal(await defaultPage.locator("details.webdav-migration-panel").count(), 1);
    assert.equal(await defaultPage.evaluate(() => window.__invalid), true);
    assert.deepEqual(defaultErrors, []);
    assert.deepEqual((await snapshotStorage(defaultPage)).databases, []);
    await defaultContext.close();
    console.log("PASS default mount imports existing API, rejects bad container, opens no storage");

    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${app.origin}/page`, { waitUntil: "load" });
    await page.waitForFunction(() => window.__mounted === true);
    const requestsAfterLoad = app.requests.length;

    const details = page.locator("details.webdav-migration-panel");
    const summary = page.locator("details.webdav-migration-panel > summary");
    const endpoint = page.locator(".webdav-migration-endpoint");
    const username = page.locator(".webdav-migration-username");
    const password = page.locator(".webdav-migration-password");
    const currentPassphrase = page.locator(".webdav-migration-current-passphrase");
    const nextPassphrase = page.locator(".webdav-migration-next-passphrase");
    const confirmPassphrase = page.locator(".webdav-migration-confirm-passphrase");
    const pause = page.locator(".webdav-migration-pause");
    const inspect = page.locator(".webdav-migration-inspect");
    const reset = page.locator(".webdav-migration-reset");
    const migrate = page.locator(".webdav-migration-migrate");
    const rotate = page.locator(".webdav-migration-rotate");
    const status = page.locator(".webdav-migration-status");
    const errorLine = page.locator(".webdav-migration-error");
    const preview = page.locator(".webdav-migration-preview");
    const actionHint = page.locator(".webdav-migration-action-hint");
    const actionStatus = page.locator(".webdav-migration-action-status");
    const actionResult = page.locator(".webdav-migration-result");
    const actionError = page.locator(".webdav-migration-action-error");
    const caution = page.locator(".webdav-migration-caution");
    const resumeNote = page.locator(".webdav-migration-resume-note");

    assert.equal(await details.count(), 1);
    assert.equal(await details.evaluate((el) => el.open), false);
    assert.equal(await details.getAttribute("data-state"), "idle");
    assert.equal(await summary.textContent(), "WebDAV vault migration");
    assert.equal(await inspect.count(), 1);
    assert.equal(await reset.count(), 1);
    assert.equal(await migrate.count(), 1);
    assert.equal(await rotate.count(), 1);
    assert.equal(await inspect.isEnabled(), true);
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    assert.equal(await pause.isChecked(), false);
    assert.equal(await preview.isVisible(), false);
    assert.equal(await actionHint.textContent(), "Inspect the vault first; preflight is read-only.");
    const labels = await page.locator(".webdav-migration-panel label").evaluateAll((els) => els.map((label) => ({
      text: label.textContent, target: document.getElementById(label.htmlFor)?.className ?? null,
    })));
    assert.deepEqual(labels, [
      { text: "WebDAV endpoint", target: "caldav-endpoint webdav-migration-endpoint" },
      { text: "Username (optional)", target: "caldav-username webdav-migration-username" },
      { text: "Password (optional)", target: "caldav-password webdav-migration-password" },
      { text: "Current vault passphrase (format 4)", target: "caldav-passphrase webdav-migration-current-passphrase" },
      { text: "Next vault passphrase", target: "caldav-passphrase webdav-migration-next-passphrase" },
      { text: "Confirm next vault passphrase", target: "caldav-passphrase webdav-migration-confirm-passphrase" },
      { text: "I confirm all other writers to this vault are paused", target: "webdav-migration-pause" },
    ]);
    for (const locator of [password, currentPassphrase, nextPassphrase, confirmPassphrase]) {
      assert.equal(await locator.getAttribute("type"), "password");
      assert.equal(await locator.getAttribute("autocomplete"), "off");
    }
    const cautionText = await caution.textContent();
    assert.match(cautionText, /pause and explicitly confirm that all other writers/i);
    assert.match(cautionText, /never saved/i);
    assert.match(cautionText, /no passphrase or unwrapped key/i);
    assert.match(await resumeNote.textContent(), /without the passphrase or unwrapped key/i);
    assert.equal(await page.evaluate(() => Object.values(window.__calls)
      .reduce((total, list) => total + list.length, 0)), 0, "mounting must not call the API");
    const touchSizes = await page.locator(
      ".webdav-migration-summary, .webdav-migration-inspect, .webdav-migration-reset, "
      + ".webdav-migration-migrate, .webdav-migration-rotate",
    ).evaluateAll((els) => els.map((el) => {
      const rect = el.getBoundingClientRect();
      return { className: el.className, width: rect.width, height: rect.height };
    }));
    for (const box of touchSizes) {
      assert.ok(box.width >= 44 && box.height >= 44,
        `${box.className}: touch target ${box.width}x${box.height} is smaller than 44x44`);
    }
    console.log("PASS optional disclosure, labelled password inputs, caution, pause confirmation, touch targets, zero API calls");

    await summary.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector("details.webdav-migration-panel").open === true);
    assert.equal(await details.isVisible(), true);
    assert.equal(await page.evaluate(() => Object.values(window.__calls)
      .reduce((total, list) => total + list.length, 0)), 0, "opening must not call the API");
    assert.equal(app.requests.length, requestsAfterLoad);

    // Local validation before calling the read-only preflight.
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-error")?.textContent === "Enter a WebDAV endpoint.");
    await endpoint.fill("https://dav.example.test/root/");
    await username.fill(USER);
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-error")?.textContent
      === "Enter both username and password, or leave both empty.");
    assert.equal(await page.evaluate(() => window.__calls.inspect.length), 0);
    await password.fill(PASSWORD);

    // Read-only preflight: exact payload has no passphrases, pause flag or progress.
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected format 2 vault vault-1; preflight is read-only.");
    assert.deepEqual(await page.evaluate(() => window.__calls.inspect[0]), {
      endpoint: "https://dav.example.test/root/", username: USER, password: PASSWORD,
      signalIsAbort: true, signalAborted: false,
      keys: ["endpoint", "password", "signal", "username"], keyCount: 4,
    });
    assert.match(await preview.textContent(), /Format 2 plaintext vault vault-1: 163 register/);
    assert.match(await preview.textContent(), /Conditional writes: supported/);
    assert.equal(await details.getAttribute("data-state"), "previewed");
    assert.equal(await migrate.isDisabled(), true, "migration requires pause confirmation");
    assert.equal(await rotate.isDisabled(), true, "rotation is only for format 4");
    assert.equal(await page.evaluate(() => window.__calls.migrate.length + window.__calls.rotate.length), 0);
    console.log("PASS read-only preflight payload has no secrets or pause flag; format-2 preview rendered safely");

    // Missing or invalid header digests fail closed and pin no action.
    await page.evaluate(() => { window.__inspectMode = "baddigest"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-error")?.textContent
      === "Inspection failed: the vault header digest is missing or invalid; no action was pinned.");
    assert.equal(await errorLine.getAttribute("role"), "alert");
    assert.equal(await preview.isVisible(), false);
    assert.equal(await details.getAttribute("data-state"), "idle");
    await pause.check();
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    await pause.uncheck();
    await page.evaluate(() => { window.__inspectMode = "format4missing"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-error")?.textContent
      === "Inspection failed: the encrypted vault header digest is missing or invalid; no action was pinned.");
    await pause.check();
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    await pause.uncheck();
    await page.evaluate(() => { window.__inspectMode = "format4resultmissing"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-error")?.textContent
      === "Inspection failed: the encrypted vault header digest is missing or invalid; no action was pinned.");
    await pause.check();
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    await pause.uncheck();
    await page.evaluate(() => { window.__inspectMode = "format2"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected format 2 vault vault-1; preflight is read-only.");
    console.log("PASS missing or invalid header digests fail closed and pin no action");

    // Editing endpoint/credentials invalidates the preview and aborts pending inspection.
    await endpoint.fill("https://dav.example.test/changed/");
    assert.equal(await details.getAttribute("data-state"), "idle");
    assert.equal(await preview.isVisible(), false);
    assert.equal(await status.textContent(), "");
    assert.equal(await migrate.isDisabled(), true);
    await endpoint.fill("https://dav.example.test/root/");
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected format 2 vault vault-1; preflight is read-only.");

    // A server without strong ETag conditional writes blocks migration before any write.
    await page.evaluate(() => { window.__inspectMode = "noetag"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-preview")?.textContent
      .includes("Conditional writes: not supported"));
    await pause.check();
    assert.equal(await migrate.isDisabled(), true);
    assert.match(await actionHint.textContent(), /blocked/i);
    await page.evaluate(() => { window.__inspectMode = "format2"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-preview")?.textContent
      .includes("Conditional writes: supported"));

    // Fresh explicit pause confirmation gates each action.
    assert.equal(await migrate.isDisabled(), true);
    await pause.check();
    assert.equal(await migrate.isEnabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    await pause.uncheck();
    assert.equal(await migrate.isDisabled(), true);
    await pause.check();
    assert.equal(await migrate.isEnabled(), true);

    // Phrase validation happens before migration.
    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-error")?.textContent
      === "Migration failed: enter the next vault passphrase.");
    await nextPassphrase.fill("migration-panel-mismatch");
    await confirmPassphrase.fill("migration-panel-other");
    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-error")?.textContent
      === "Migration failed: the next vault passphrase and confirmation do not match.");
    assert.equal(await page.evaluate(() => window.__calls.migrate.length), 0);
    await nextPassphrase.fill(NEXT);
    await confirmPassphrase.fill(NEXT);

    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-status")?.textContent
      === "Migration completed.");
    assert.deepEqual(await page.evaluate(() => window.__calls.migrate[0]), {
      endpoint: "https://dav.example.test/root/", username: USER, password: PASSWORD,
      passphrase: NEXT, expectedHeaderSha256: SHA, confirmWritersPaused: true, progressIsStore: true,
      signalIsAbort: true, signalAborted: false,
      keys: ["confirmWritersPaused", "endpoint", "expectedHeaderSha256", "passphrase", "password", "progress", "signal", "username"],
      keyCount: 8,
    });
    const migrationText = await actionResult.textContent();
    assert.match(migrationText, /Migration completed: vault vault-1, format 4, 163 register/);
    assert.match(migrationText, /State: completed; progress cleared\./);
    assert.equal(await actionResult.getAttribute("data-state"), "completed");
    assert.equal(await details.getAttribute("data-state"), "completed");
    assert.equal(await actionError.textContent(), "");
    assert.equal(await preview.isVisible(), false);
    assert.equal(await pause.isChecked(), false);
    assert.deepEqual(await page.evaluate(() => ({
      current: document.querySelector(".webdav-migration-current-passphrase").value,
      next: document.querySelector(".webdav-migration-next-passphrase").value,
      confirm: document.querySelector(".webdav-migration-confirm-passphrase").value,
    })), { current: "", next: "", confirm: "" });
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    assert.equal(await actionHint.textContent(), "Inspect the vault first; preflight is read-only.");
    assertNoSecrets(await snapshotStorage(page), "after migration");
    console.log("PASS migration payload, exact confirmation, completed state, phrase clearing, no storage secrets");

    // Format 4 preflight enables rotation and interrupted-migration resume as separate actions.
    await page.evaluate(() => { window.__inspectMode = "format4"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected encrypted format 4 vault; passphrase rotation is available.");
    assert.match(await preview.textContent(), /Encrypted format 4 vault vault-1 detected \(header digest pinned\)/);
    assert.equal(await migrate.textContent(), "Resume interrupted migration");
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    await pause.check();
    assert.equal(await migrate.isEnabled(), true);
    assert.equal(await rotate.isEnabled(), true);

    // Rotation validation requires both current and next phrases and matching confirmation.
    await rotate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-error")?.textContent
      === "Rotation failed: enter the current vault passphrase.");
    await currentPassphrase.fill(CURRENT);
    await rotate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-error")?.textContent
      === "Rotation failed: enter the next vault passphrase.");
    await nextPassphrase.fill(NEXT);
    await confirmPassphrase.fill("migration-panel-other");
    await rotate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-error")?.textContent
      === "Rotation failed: the next vault passphrase and confirmation do not match.");
    assert.equal(await page.evaluate(() => window.__calls.rotate.length), 0);
    await confirmPassphrase.fill(NEXT);

    // An interrupted rotation shows resumable state, drops the stale pin and requires fresh inspection.
    await page.evaluate(() => { window.__rotateMode = "resumable"; });
    await rotate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-result")?.getAttribute("data-state")
      === "resumable");
    assert.equal(await details.getAttribute("data-state"), "resumable");
    assert.match(await actionResult.textContent(), /^State: interrupted\./);
    assert.match(await actionResult.textContent(), /Inspect the vault again to pin its current header/);
    assert.match(await actionResult.textContent(), /resume retained progress or retry/);
    assert.match(await actionError.textContent(), /Rotation failed: Readback answered 503/);
    assert.equal(await actionError.getAttribute("role"), "alert");
    assert.equal(await pause.isChecked(), false);
    assert.equal(await rotate.isDisabled(), true);
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await preview.isVisible(), false);
    assert.deepEqual(await page.evaluate(() => ({
      current: document.querySelector(".webdav-migration-current-passphrase").value,
      next: document.querySelector(".webdav-migration-next-passphrase").value,
      confirm: document.querySelector(".webdav-migration-confirm-passphrase").value,
    })), { current: CURRENT, next: NEXT, confirm: NEXT });
    assertNoSecrets(await snapshotStorage(page), "after interrupted rotation");
    assert.equal(await page.evaluate(() => window.__calls.rotate[0].expectedHeaderSha256), SHA_FORMAT4);

    await page.evaluate((digest) => { window.__inspectMode = "format4"; window.__format4Digest = digest; }, SHA_FORMAT4_FRESH);
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected encrypted format 4 vault; passphrase rotation is available.");
    await pause.check();
    await page.evaluate(() => { window.__rotateMode = "success"; });
    await rotate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-status")?.textContent
      === "Rotation completed.");
    const rotateCalls = await page.evaluate(() => window.__calls.rotate);
    assert.equal(rotateCalls.length, 2);
    assert.equal(rotateCalls[0].expectedHeaderSha256, SHA_FORMAT4);
    assert.deepEqual(rotateCalls[1], {
      endpoint: "https://dav.example.test/root/", username: USER, password: PASSWORD,
      currentPassphrase: CURRENT, nextPassphrase: NEXT,
      expectedHeaderSha256: SHA_FORMAT4_FRESH,
      confirmWritersPaused: true, progressIsStore: true,
      signalIsAbort: true, signalAborted: false,
      keys: ["confirmWritersPaused", "currentPassphrase", "endpoint", "expectedHeaderSha256", "nextPassphrase", "password", "progress", "signal", "username"],
      keyCount: 9,
    });
    const rotationText = await actionResult.textContent();
    assert.match(rotationText, /Rotation completed: vault vault-1, format 4\. Only vault\.json was rewritten\./);
    assert.match(rotationText, /State: completed; progress cleared\./);
    assert.equal(await actionResult.getAttribute("data-state"), "completed");
    assert.equal(await details.getAttribute("data-state"), "completed");
    assert.equal(await pause.isChecked(), false);
    assert.deepEqual(await page.evaluate(() => ({
      current: document.querySelector(".webdav-migration-current-passphrase").value,
      next: document.querySelector(".webdav-migration-next-passphrase").value,
      confirm: document.querySelector(".webdav-migration-confirm-passphrase").value,
    })), { current: "", next: "", confirm: "" });
    assertNoSecrets(await snapshotStorage(page), "after rotation");

    // An ambiguous rotation response verified by readback still renders as completed.
    await page.evaluate(() => { window.__inspectMode = "format4"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected encrypted format 4 vault; passphrase rotation is available.");
    await pause.check();
    await currentPassphrase.fill(CURRENT);
    await nextPassphrase.fill(RESUME_NEXT);
    await confirmPassphrase.fill(RESUME_NEXT);
    await page.evaluate(() => { window.__rotateMode = "ambiguous"; });
    await rotate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-status")?.textContent
      === "Rotation completed.");
    assert.match(await actionResult.textContent(), /ambiguous; the target header was verified by readback/);
    assert.equal(await actionResult.getAttribute("data-state"), "completed");
    assert.equal(await details.getAttribute("data-state"), "completed");
    assert.equal(await page.evaluate(() => window.__calls.rotate.at(-1).expectedHeaderSha256), SHA_FORMAT4_FRESH);
    console.log("PASS rotation validation, separate payload, resumable state, fresh-inspect resume, ambiguous readback, completed state, no secrets");

    // Format 4 migration action is only a resume path and still uses the migration payload.
    await page.evaluate(() => { window.__inspectMode = "format4"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected encrypted format 4 vault; passphrase rotation is available.");
    await pause.check();
    await nextPassphrase.fill(RESUME_NEXT);
    await confirmPassphrase.fill(RESUME_NEXT);
    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-status")?.textContent
      === "Migration completed.");
    const migrateCalls = await page.evaluate(() => window.__calls.migrate);
    assert.equal(migrateCalls.length, 2);
    assert.deepEqual(migrateCalls[1].keys, migrateCalls[0].keys);
    assert.equal(migrateCalls[1].passphrase, RESUME_NEXT);
    assert.equal(migrateCalls[1].expectedHeaderSha256, SHA_FORMAT4_FRESH);
    assert.equal(migrateCalls[1].confirmWritersPaused, true);
    assert.equal(migrateCalls[1].progressIsStore, true);
    console.log("PASS format-4 migrate/resume action keeps separate migration payload and resumable path");

    // A format-4 inspect result with a valid header digest also pins rotation.
    await page.evaluate(() => { window.__inspectMode = "format4result"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected encrypted format 4 vault; passphrase rotation is available.");
    assert.match(await preview.textContent(), /vault-1 detected \(header digest pinned\)/);
    await pause.check();
    await currentPassphrase.fill(CURRENT);
    await nextPassphrase.fill(NEXT);
    await confirmPassphrase.fill(NEXT);
    await page.evaluate(() => { window.__rotateMode = "success"; });
    await rotate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-status")?.textContent
      === "Rotation completed.");
    assert.equal(await page.evaluate(() => window.__calls.rotate.at(-1).expectedHeaderSha256), SHA_FORMAT4_RESULT);
    console.log("PASS format-4 inspect result pins expectedHeaderSha256 for rotation");

    // A possibly committed interruption drops the pin; fresh inspect then resume uses the new digest.
    await reset.click();
    await endpoint.fill("https://dav.example.test/root/");
    await username.fill(USER);
    await password.fill(PASSWORD);
    await page.evaluate(() => { window.__inspectMode = "format2"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected format 2 vault vault-1; preflight is read-only.");
    await pause.check();
    await nextPassphrase.fill(NEXT);
    await confirmPassphrase.fill(NEXT);
    await page.evaluate(() => { window.__migrateMode = "pending"; });
    const beforePending = await page.evaluate(() => window.__calls.migrate.length);
    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-result")?.getAttribute("data-state")
      === "resumable");
    assert.match(await actionResult.textContent(), /Inspect the vault again to pin its current header/);
    assert.equal(await details.getAttribute("data-state"), "resumable");
    assert.equal(await pause.isChecked(), false);
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    assert.equal(await preview.isVisible(), false);
    assert.equal(await page.evaluate((index) => window.__calls.migrate[index].expectedHeaderSha256, beforePending), SHA);
    await page.evaluate((digest) => { window.__inspectMode = "format4result"; window.__format4ResultDigest = digest; }, SHA_FRESH);
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected encrypted format 4 vault; passphrase rotation is available.");
    assert.match(await preview.textContent(), /vault-1 detected \(header digest pinned\)/);
    assert.equal(await migrate.textContent(), "Resume interrupted migration");
    assert.equal(await migrate.isDisabled(), true);
    await pause.check();
    assert.equal(await migrate.isEnabled(), true);
    await page.evaluate(() => { window.__migrateMode = "success"; });
    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-status")?.textContent
      === "Migration completed.");
    const resumedCall = await page.evaluate((index) => window.__calls.migrate[index], beforePending + 1);
    assert.equal(resumedCall.expectedHeaderSha256, SHA_FRESH);
    assert.notEqual(resumedCall.expectedHeaderSha256, SHA);
    assert.equal(resumedCall.passphrase, NEXT);
    assert.equal(resumedCall.confirmWritersPaused, true);
    console.log("PASS possibly committed interruption drops stale pin; fresh inspect then resume uses new expectedHeaderSha256");

    // Inspection failures show alert errors and leave the panel without actions.
    await reset.click();
    assert.deepEqual(await page.evaluate(() => ({
      endpoint: document.querySelector(".webdav-migration-endpoint").value,
      username: document.querySelector(".webdav-migration-username").value,
      password: document.querySelector(".webdav-migration-password").value,
      current: document.querySelector(".webdav-migration-current-passphrase").value,
      next: document.querySelector(".webdav-migration-next-passphrase").value,
      confirm: document.querySelector(".webdav-migration-confirm-passphrase").value,
      paused: document.querySelector(".webdav-migration-pause").checked,
      state: document.querySelector("details.webdav-migration-panel").dataset.state,
      status: document.querySelector(".webdav-migration-status").textContent,
      error: document.querySelector(".webdav-migration-error").textContent,
      result: document.querySelector(".webdav-migration-result").textContent,
    })), {
      endpoint: "", username: "", password: "", current: "", next: "", confirm: "",
      paused: false, state: "idle", status: "", error: "", result: "",
    });
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    await endpoint.fill("https://dav.example.test/root/");
    await username.fill(USER);
    await password.fill(PASSWORD);
    await page.evaluate(() => { window.__inspectMode = "unauthorized"; });
    const inspectBeforeErrors = await page.evaluate(() => window.__calls.inspect.length);
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-error")?.textContent
      === "Inspection failed: 401 Unauthorized. Check the username and password.");
    assert.equal(await errorLine.getAttribute("role"), "alert");
    assert.equal(await status.textContent(), "");
    assert.equal(await preview.isVisible(), false);
    assert.equal(await details.getAttribute("data-state"), "idle");
    await page.evaluate(() => { window.__inspectMode = "locks-busy"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-error")?.textContent
      .includes("another Lists tab is already running"));
    assert.equal(await errorLine.getAttribute("role"), "alert");
    assert.match(await errorLine.textContent(), /inspect again before retrying; no changes were made/);
    await page.evaluate(() => { window.__inspectMode = "invalid"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-error")?.textContent
      === "Inspection failed: invalid result; no vault details reported.");
    assert.equal(await page.evaluate(() => window.__calls.inspect.length), inspectBeforeErrors + 3);
    console.log("PASS reset clears fields/phrases and inspection failures are visible concrete alert errors");

    // Pending inspection: controls disabled; closing aborts, clears secrets and ignores the late result.
    await page.evaluate(() => { window.__inspectMode = "manual"; });
    await inspect.click();
    await page.waitForFunction(() => window.__inspectPending.length === 1
      && document.querySelector(".webdav-migration-status")?.textContent === "Inspecting vault (read-only)…");
    assert.equal(await details.getAttribute("data-state"), "inspecting");
    assert.equal(await endpoint.isDisabled(), true);
    assert.equal(await username.isDisabled(), true);
    assert.equal(await password.isDisabled(), true);
    assert.equal(await currentPassphrase.isDisabled(), true);
    assert.equal(await nextPassphrase.isDisabled(), true);
    assert.equal(await confirmPassphrase.isDisabled(), true);
    assert.equal(await pause.isDisabled(), true);
    assert.equal(await inspect.isDisabled(), true);
    assert.equal(await reset.isEnabled(), true);
    await summary.click();
    await page.waitForFunction(() => document.querySelector("details.webdav-migration-panel").open === false
      && document.querySelector(".webdav-migration-password").value === "");
    assert.equal(await page.evaluate(() => window.__inspectPending[0].signal.aborted), true);
    assert.equal(await page.evaluate(() => window.__inspectPending[0].aborted), true);
    await page.evaluate(() => window.__inspectPending[0].resolve(window.__inspectResult));
    await page.waitForTimeout(60);
    await summary.click();
    await page.waitForFunction(() => document.querySelector("details.webdav-migration-panel").open === true);
    assert.equal(await endpoint.inputValue(), "https://dav.example.test/root/");
    assert.equal(await username.inputValue(), USER);
    assert.equal(await password.inputValue(), "");
    assert.equal(await currentPassphrase.inputValue(), "");
    assert.equal(await nextPassphrase.inputValue(), "");
    assert.equal(await confirmPassphrase.inputValue(), "");
    assert.equal(await pause.isChecked(), false);
    assert.equal(await status.textContent(), "");
    assert.equal(await errorLine.textContent(), "");
    assert.equal(await actionResult.textContent(), "");
    assert.equal(await details.getAttribute("data-state"), "idle");
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    assert.equal(await inspect.isEnabled(), true);
    console.log("PASS pending inspection disables controls; close aborts, clears password, ignores late result");

    // Pending action: controls disabled; closing aborts and late result is ignored.
    await page.evaluate(() => { window.__inspectMode = "format2"; });
    await password.fill(PASSWORD);
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected format 2 vault vault-1; preflight is read-only.");
    await pause.check();
    await nextPassphrase.fill(NEXT);
    await confirmPassphrase.fill(NEXT);
    await page.evaluate(() => { window.__migrateMode = "manual"; });
    await migrate.click();
    await page.waitForFunction(() => window.__migratePending.length === 1
      && document.querySelector(".webdav-migration-action-status")?.textContent === "Migration pending…");
    assert.equal(await details.getAttribute("data-state"), "running");
    assert.equal(await endpoint.isDisabled(), true);
    assert.equal(await password.isDisabled(), true);
    assert.equal(await nextPassphrase.isDisabled(), true);
    assert.equal(await pause.isDisabled(), true);
    assert.equal(await inspect.isDisabled(), true);
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    assert.equal(await reset.isEnabled(), true);
    await summary.click();
    await page.waitForFunction(() => document.querySelector("details.webdav-migration-panel").open === false
      && document.querySelector(".webdav-migration-next-passphrase").value === "");
    assert.equal(await page.evaluate(() => window.__migratePending[0].signal.aborted), true);
    assert.equal(await page.evaluate(() => window.__migratePending[0].aborted), true);
    await page.evaluate(() => window.__migratePending[0].resolve(window.__migrateResult));
    await page.waitForTimeout(60);
    await summary.click();
    await page.waitForFunction(() => document.querySelector("details.webdav-migration-panel").open === true);
    assert.equal(await password.inputValue(), "");
    assert.equal(await nextPassphrase.inputValue(), "");
    assert.equal(await confirmPassphrase.inputValue(), "");
    assert.equal(await actionResult.textContent(), "");
    assert.equal(await actionStatus.textContent(), "");
    assert.equal(await details.getAttribute("data-state"), "idle");
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await rotate.isDisabled(), true);
    assert.equal(await inspect.isEnabled(), true);
    assertNoSecrets(await snapshotStorage(page), "after cancelled action");
    console.log("PASS pending action disables controls; close aborts action and ignores late completion");

    // Deterministic migration error and invalid result never fabricate success.
    await endpoint.fill("https://dav.example.test/root/");
    await username.fill(USER);
    await password.fill(PASSWORD);
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected format 2 vault vault-1; preflight is read-only.");
    await pause.check();
    await nextPassphrase.fill(NEXT);
    await confirmPassphrase.fill(NEXT);
    await page.evaluate(() => { window.__migrateMode = "vaultchanged"; });
    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-error")?.textContent
      .includes("re-inspect the vault before trying again"));
    assert.equal(await details.getAttribute("data-state"), "failed");
    assert.equal(await actionResult.textContent(), "");
    assert.equal(await actionResult.getAttribute("data-state"), "failed");
    assert.equal(await actionError.getAttribute("role"), "alert");
    assert.equal(await pause.isChecked(), false);
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await preview.isVisible(), false);
    await page.evaluate(() => { window.__inspectMode = "format2"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected format 2 vault vault-1; preflight is read-only.");
    await pause.check();
    await page.evaluate(() => { window.__migrateMode = "invalid"; });
    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-error")?.textContent
      === "Migration failed: invalid result; no completion reported.");
    assert.equal(await details.getAttribute("data-state"), "failed");
    assert.equal(await actionResult.textContent(), "");
    assert.equal(await preview.isVisible(), false);
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await pause.isChecked(), false);
    await page.evaluate((digest) => { window.__migrateMode = "already"; window.__inspectMode = "format4"; window.__format4Digest = digest; }, SHA_FORMAT4);
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected encrypted format 4 vault; passphrase rotation is available.");
    await pause.check();
    await nextPassphrase.fill(NEXT);
    await confirmPassphrase.fill(NEXT);
    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-error")?.textContent
      .includes("no staged migration to resume"));
    assert.equal(await preview.isVisible(), false);
    assert.equal(await migrate.isDisabled(), true);
    console.log("PASS deterministic errors and invalid results show alert errors without fabricated completion");

    // Pending lock from another tab and undrained local queues show concrete accessible errors.
    await reset.click();
    await endpoint.fill("https://dav.example.test/root/");
    await username.fill(USER);
    await password.fill(PASSWORD);
    await page.evaluate(() => { window.__inspectMode = "format2"; window.__migrateMode = "locks-busy"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected format 2 vault vault-1; preflight is read-only.");
    await pause.check();
    await nextPassphrase.fill(NEXT);
    await confirmPassphrase.fill(NEXT);
    const beforeBusy = await page.evaluate(() => window.__calls.migrate.length);
    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-error")?.textContent
      .includes("another Lists tab is already running"));
    assert.equal(await actionError.getAttribute("role"), "alert");
    assert.match(await actionError.textContent(), /no changes were made/);
    assert.equal(await details.getAttribute("data-state"), "failed");
    assert.equal(await preview.isVisible(), false);
    assert.equal(await migrate.isDisabled(), true);
    assert.equal(await pause.isChecked(), false);
    assert.equal(await page.evaluate((index) => window.__calls.migrate[index].expectedHeaderSha256, beforeBusy), SHA);
    await page.evaluate(() => { window.__inspectMode = "format2"; window.__migrateMode = "pending-edits"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected format 2 vault vault-1; preflight is read-only.");
    await pause.check();
    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-error")?.textContent
      .includes("a local WebDAV queue still has pending edits (2 paths)"));
    assert.equal(await actionError.getAttribute("role"), "alert");
    assert.match(await actionError.textContent(), /Drain and verify every queue before migration/);
    assert.match(await actionError.textContent(), /no changes were made/);
    assert.equal(await details.getAttribute("data-state"), "failed");
    assert.equal(await preview.isVisible(), false);
    assert.equal(await migrate.isDisabled(), true);
    await page.evaluate(() => { window.__inspectMode = "format2"; window.__migrateMode = "ack-not-merged"; });
    await inspect.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-status")?.textContent
      === "Inspected format 2 vault vault-1; preflight is read-only.");
    await pause.check();
    await migrate.click();
    await page.waitForFunction(() => document.querySelector(".webdav-migration-action-error")?.textContent
      .includes("acknowledged edits that are not merged locally (1 path)"));
    assert.equal(await actionError.getAttribute("role"), "alert");
    assert.match(await actionError.textContent(), /Drain and verify every queue before migration/);
    assert.match(await actionError.textContent(), /no changes were made/);
    assert.equal(await details.getAttribute("data-state"), "failed");
    assert.equal(await preview.isVisible(), false);
    assert.equal(await migrate.isDisabled(), true);
    console.log("PASS concrete accessible errors for another tab lock and undrained local queues; stale pins dropped");

    // No extra requests: only module/page fetches happened at load.
    assert.equal(app.requests.length, requestsAfterLoad, "panel must not fetch anything on its own");
    assert.deepEqual(pageErrors, []);
    assert.deepEqual((await snapshotStorage(page)).databases, []);
    await context.close();
    console.log("PASS no extra network requests, no page errors, no browser storage created");
  } finally {
    await browser.close();
    await new Promise((resolve) => app.server.close(resolve));
  }
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
