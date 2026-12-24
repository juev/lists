// Standalone real-Chrome checks for the attachment panel's file-picker and
// confirmation flow. Injected callbacks are synthetic; the panel itself makes
// no WebDAV request and writes no browser storage.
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

const PASS = "attachment-create-passphrase-910";
const PASSWORD = "attachment-create-password-910";
const SHA = "b".repeat(64);
const ATTACHMENT_ID = "11111111-1111-4111-8111-111111111111";
const source = await fsp.readFile(path.join(APP_ROOT, "webdav-attachment-panel.mjs"), "utf8");
assert.equal(/^\s*import\s/m.test(source), false, "panel must not import app or transport modules");
assert.equal(/\b(localStorage|sessionStorage|indexedDB|cookie|fetch|XMLHttpRequest|innerHTML|outerHTML)\b/.test(source),
  false, "panel must not touch storage, network or HTML injection APIs");

function pageHtml() {
  return `<!doctype html><meta charset="utf-8"><title>attachment create panel standalone</title>
<link rel="stylesheet" href="/offline/app.css">
<div id="mount" class="setting"></div>
<script type="module">
import { mountWebdavAttachmentPanel } from "/offline/webdav-attachment-panel.mjs";
window.__calls = { inspect: [], attachments: [], targets: [], preview: [], create: [], download: [], local: [] };
window.__previewMode = "ready";
window.__applyMode = "created";
window.__applyReason = "lost-response";
window.__mount = mountWebdavAttachmentPanel(document.querySelector("#mount"), {
  onInspect(payload) {
    window.__calls.inspect.push({ endpoint: payload.endpoint, username: payload.username });
    return Promise.resolve({
      sessionId: "session-1", vaultId: "vault-1",
      lists: [{ id: "inbox-list", name: "Projects", attachmentCount: 0 }],
    });
  },
  onAttachments(payload) {
    window.__calls.attachments.push({ listId: payload.listId });
    return Promise.resolve({ listRemoteId: "inbox-list", attachments: [] });
  },
  onCreateTargets(payload) {
    window.__calls.targets.push({
      listId: payload.listId, signalIsAbort: payload.signal instanceof AbortSignal,
      keys: Object.keys(payload).sort(),
    });
    return Promise.resolve({
      tasks: [
        { id: "task-1", title: "Task One" },
        { id: "task-2", title: "Task Two" },
      ],
    });
  },
  onCreatePreview(payload) {
    window.__calls.preview.push({
      sessionId: payload.sessionId, listId: payload.listId, taskId: payload.taskId,
      username: payload.username, password: payload.password, passphrase: payload.passphrase,
      fileIsFile: payload.file instanceof File, fileName: payload.file.name,
      fileSize: payload.file.size, signalIsAbort: payload.signal instanceof AbortSignal,
      keys: Object.keys(payload).sort(),
    });
    if (window.__previewMode === "invalid") return Promise.resolve({ state: "bad" });
    const preview = {
      state: window.__previewMode === "already" ? "already" : "ready",
      attachmentId: "${ATTACHMENT_ID}", taskId: payload.taskId,
      taskTitle: "Task One", name: payload.file.name, mime: "text/plain",
      size: payload.file.size, sha256: "${SHA}",
    };
    window.__lastPreview = preview;
    return Promise.resolve(preview);
  },
  onCreateAttachment(payload) {
    window.__calls.create.push({
      sessionId: payload.sessionId, listId: payload.listId, taskId: payload.taskId,
      username: payload.username, password: payload.password, passphrase: payload.passphrase,
      fileIsFile: payload.file instanceof File, fileName: payload.file.name,
      previewId: payload.preview?.attachmentId, previewState: payload.preview?.state,
      previewSame: payload.preview === window.__lastPreview,
      signalIsAbort: payload.signal instanceof AbortSignal,
      keys: Object.keys(payload).sort(),
    });
    if (window.__applyMode === "pending") {
      return Promise.resolve({ state: "pending", reason: window.__applyReason });
    }
    if (window.__applyMode === "failed") {
      return Promise.resolve({ state: "failed", reason: window.__applyReason });
    }
    if (window.__applyMode === "already") {
      return Promise.resolve({
        state: "already",
        attachment: { id: "${ATTACHMENT_ID}", task: payload.taskId, name: payload.file.name, mime: "text/plain", size: payload.file.size, sha256: "${SHA}" },
      });
    }
    return Promise.resolve({
      state: "created", written: true, httpStatus: 201, path: "lists/log/abcdef012345-0000000001.jsonl",
      readback: true, verifiedBytes: payload.file.size,
      attachment: { id: "${ATTACHMENT_ID}", task: payload.taskId, name: payload.file.name, mime: "text/plain", size: payload.file.size, sha256: "${SHA}" },
    });
  },
  onDownload() { return Promise.resolve({ state: "failed", reason: "aborted" }); },
  onListLocal() { return Promise.resolve([]); },
  onLocalOpen() {},
  onLocalSave() {},
  onReset() {},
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
    await details.locator("summary").click();
    await page.waitForFunction(() => document.querySelector("details.webdav-attachment-panel").open === true);
    const createSection = page.locator(".webdav-attachment-create");
    assert.equal(await createSection.isHidden(), true, "creation section is hidden before inspection");
    const createLabels = await createSection.locator("label").evaluateAll((els) => els.map((el) => el.textContent));
    assert.deepEqual(createLabels, ["Existing task", "File to upload (max 32 MiB)"]);

    await page.locator("input.webdav-attachment-endpoint").fill("https://dav.example.test/root/");
    await page.locator("input.webdav-attachment-username").fill("probe");
    await page.locator("input.webdav-attachment-password").fill(PASSWORD);
    await page.locator("input.webdav-attachment-passphrase").fill(PASS);
    await page.locator("button.webdav-attachment-inspect").click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-status")?.textContent
      === "Inspected vault vault-1; found 1 existing list(s).");
    assert.equal(await createSection.isHidden(), false);
    await page.locator("select.webdav-attachment-list").selectOption("inbox-list");
    await page.waitForFunction(() => document.querySelectorAll("option[value^='task-']").length === 2);
    const targetCall = await page.evaluate(() => window.__calls.targets[0]);
    assert.deepEqual(targetCall, {
      listId: "inbox-list", signalIsAbort: true, keys: ["listId", "sessionId", "signal"],
    });
    const taskSelect = page.locator("select.webdav-attachment-task");
    const fileInput = page.locator("input.webdav-attachment-file");
    const previewButton = page.locator("button.webdav-attachment-preview");
    const confirmButton = page.locator("button.webdav-attachment-confirm");
    const previewLine = page.locator(".webdav-attachment-preview-summary");
    const createStatus = page.locator(".webdav-attachment-create-status");
    const createError = page.locator(".webdav-attachment-create-error");
    assert.equal(await previewButton.isDisabled(), true);
    assert.equal(await confirmButton.isDisabled(), true);

    // Empty file is rejected locally without calling the preview callback.
    await taskSelect.selectOption("task-1");
    await fileInput.setInputFiles({ name: "empty.txt", mimeType: "text/plain", buffer: Buffer.alloc(0) });
    assert.equal(await previewButton.isDisabled(), false);
    await previewButton.click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-create-error")?.textContent
      === "The selected file is empty.");
    assert.equal(await page.evaluate(() => window.__calls.preview.length), 0);

    // Preview shows only synthetic metadata and keeps credentials in callbacks.
    await fileInput.setInputFiles({ name: "new-note.md", mimeType: "text/plain", buffer: Buffer.from("hello attachment\n") });
    await previewButton.click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-preview-summary")?.hidden === false);
    const previewCall = await page.evaluate(() => window.__calls.preview[0]);
    assert.deepEqual(previewCall, {
      sessionId: "session-1", listId: "inbox-list", taskId: "task-1",
      username: "probe", password: PASSWORD, passphrase: PASS,
      fileIsFile: true, fileName: "new-note.md", fileSize: 17, signalIsAbort: true,
      keys: ["file", "listId", "passphrase", "password", "sessionId", "signal", "taskId", "username"],
    });
    const summary = await previewLine.textContent();
    assert.match(summary, /new-note\.md — 17 bytes · text\/plain · SHA-256 b{64} · target Task One \(11111111-1111-4111-8111-111111111111\)/);
    assert.equal(await createStatus.textContent(), "Review the preview, then confirm the upload.");
    assert.equal(await confirmButton.isEnabled(), true);
    assert.equal(await confirmButton.textContent(), "Confirm upload");
    const visibleText = await details.evaluate((el) => el.textContent);
    assert.equal(visibleText.includes(PASSWORD) || visibleText.includes(PASS), false,
      "credentials must not be displayed in the panel");

    // Confirmation calls the apply callback once with the same File/preview.
    await confirmButton.click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-create-status")?.textContent
      === "Uploaded and verified new-note.md; attachment metadata was appended to the task.");
    const createCall = await page.evaluate(() => window.__calls.create[0]);
    assert.deepEqual(createCall, {
      sessionId: "session-1", listId: "inbox-list", taskId: "task-1",
      username: "probe", password: PASSWORD, passphrase: PASS,
      fileIsFile: true, fileName: "new-note.md",
      previewId: ATTACHMENT_ID, previewState: "ready", previewSame: true,
      signalIsAbort: true,
      keys: ["file", "listId", "passphrase", "password", "preview", "sessionId", "signal", "taskId", "username"],
    });
    assert.equal(await previewLine.isHidden(), true);
    assert.equal(await fileInput.inputValue(), "");
    assert.equal(await confirmButton.isDisabled(), true);

    // Pending result requires an explicit second confirmation and reuses preview.
    await fileInput.setInputFiles({ name: "retry.md", mimeType: "text/plain", buffer: Buffer.from("retry me\n") });
    await previewButton.click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-preview-summary")?.hidden === false);
    await page.evaluate(() => { window.__applyMode = "pending"; });
    await confirmButton.click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-confirm")?.textContent
      === "Retry uncertain upload");
    assert.match(await createStatus.textContent(),
      /Upload is uncertain: the upload response was lost\..*without creating a duplicate/);
    assert.equal(await confirmButton.isEnabled(), true);
    await page.waitForTimeout(120);
    assert.equal(await page.evaluate(() => window.__calls.create.length), 2, "panel must not retry automatically");
    assert.equal(await page.evaluate(() => window.__calls.create[1].previewId), ATTACHMENT_ID);
    await page.evaluate(() => { window.__applyMode = "created"; });
    await confirmButton.click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-create-status")?.textContent
      === "Uploaded and verified retry.md; attachment metadata was appended to the task.");
    assert.equal(await page.evaluate(() => window.__calls.create.length), 3);
    const retryCall = await page.evaluate(() => window.__calls.create[2]);
    assert.equal(retryCall.previewId, ATTACHMENT_ID);
    assert.equal(retryCall.fileName, "retry.md");

    // Already-present preview disables confirmation; failed apply requires a fresh preview.
    await page.evaluate(() => { window.__previewMode = "already"; });
    await fileInput.setInputFiles({ name: "again.md", mimeType: "text/plain", buffer: Buffer.from("again\n") });
    await previewButton.click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-create-status")?.textContent
      === "This attachment already exists on the task; no upload is needed.");
    assert.equal(await confirmButton.isDisabled(), true);
    assert.equal(await confirmButton.textContent(), "Already attached");
    const createsBeforeAlready = await page.evaluate(() => window.__calls.create.length);
    assert.equal(createsBeforeAlready, 3);

    await page.evaluate(() => {
      window.__previewMode = "ready";
      window.__applyMode = "failed";
      window.__applyReason = "stale-preview";
    });
    await fileInput.setInputFiles({ name: "stale.md", mimeType: "text/plain", buffer: Buffer.from("stale\n") });
    await previewButton.click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-confirm")?.textContent === "Confirm upload"
      && document.querySelector(".webdav-attachment-confirm")?.disabled === false);
    await confirmButton.click();
    await page.waitForFunction(() => document.querySelector(".webdav-attachment-create-error")?.textContent
      .includes("the selected task or vault changed after preview; preview again."));
    assert.equal(await previewLine.isHidden(), true);
    assert.equal(await confirmButton.isDisabled(), true);

    // Closing clears file, preview and ephemeral credentials without storage writes.
    await details.locator("summary").click();
    await page.waitForFunction(() => document.querySelector("details.webdav-attachment-panel").open === false
      && document.querySelector("input.webdav-attachment-file").value === ""
      && document.querySelector("input.webdav-attachment-passphrase").value === "");
    const afterClose = await page.evaluate(() => ({
      file: document.querySelector("input.webdav-attachment-file").value,
      previewHidden: document.querySelector(".webdav-attachment-preview-summary").hidden,
      confirmDisabled: document.querySelector("button.webdav-attachment-confirm").disabled,
      password: document.querySelector("input.webdav-attachment-password").value,
      passphrase: document.querySelector("input.webdav-attachment-passphrase").value,
      username: document.querySelector("input.webdav-attachment-username").value,
    }));
    assert.deepEqual(afterClose, {
      file: "", previewHidden: true, confirmDisabled: true,
      password: "", passphrase: "", username: "",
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
    assert.equal(app.requests.length, requestsAfterLoad, "panel creation flow issued no network requests");
    console.log("PASS WebDAV attachment create panel: file picker, preview, explicit confirmation/retry, already/failed states, no storage/network");
  } finally {
    await browser.close();
    await new Promise((resolve) => app.server.close(resolve));
  }
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
