// Test-only WebDAV cutover/rollback rehearsal lane.
//
// The pinned original Rust Lists v0.8.10 client creates the disposable fixture
// (pulls the audited fixture, attaches a synthetic blob to task B, pushes).
// The actual static web/offline app in Chromium then verifies/downloads that
// attachment from the Rust-originated vault, checks the stored/saved SHA-256
// offline, edits distinct eligible task A through the write panel, and appends
// one journal. The same running Rust server/database pulls that journal under
// the original IDs, and the old shipping web UI served by that binary verifies
// task A, task B's attachment, the Trash and untouched registers. A separate
// encrypted format-4 copy must be refused without writes. No product runtime,
// route, backend or stylesheet is changed by this file.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startNativePeer } from "../webdav-attachments/native.mjs";
import { readNativeState } from "./native.mjs";
import {
  HOME,
  OLD_NOTES,
  OLD_TITLE,
  TASK,
  assertNoSecret,
  assertPanelWired,
  assertTree,
  assertWriteSuccess,
  bindList,
  canonicalRows,
  decodeOutbox,
  editLocalTask,
  findBinding,
  findSidecar,
  openApp as openProductApp,
  openPanel,
  panelInfo,
  pendingBatches,
  readState,
  reloadSamePage,
  rowFor,
  rowsExcept,
  syncManual,
  withTimeout,
} from "./product.mjs";
import {
  assertAttachmentPanelWired,
  assertNoLocalAttachmentRecord,
  assertNoSecret as assertStorageNoSecret,
  assertReadOnlyBrowserEvents,
  attachmentPanelInfo,
  dumpStorage,
  inspectAndSelectAttachmentList,
  openApp as openAttachmentApp,
  openAttachmentPanel,
  storedExactBytes,
  waitReady as waitAttachmentReady,
} from "../webdav-attachments/product.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..", "..");
const FIXTURE = path.join(APP_ROOT, "tests", "fixtures", "webdav");

const B_TASK_ID = "01a2a4ce-fec3-734c-b179-bcae32ff6c75";
const B_TITLE = "Renew car insurance";
const TRASH_TASK_ID = "01a2a4ce-febd-7589-957b-4dc3b2b3cf37";
const TRASH_TITLE = "Temporary task to delete";
const OLD_ATTACHMENT_ID = "01a2a4ce-fe91-7554-9dbc-d0f03e13556d";
const ATTACHMENT_NAME = "renewal-policy.bin";
const ATTACHMENT_MIME = "application/octet-stream";
const ATTACHMENT_BYTES = Buffer.alloc(4096);
for (let index = 0; index < ATTACHMENT_BYTES.length; index += 1) {
  ATTACHMENT_BYTES[index] = (index * 37 + 11) & 0xff;
}
const CUTOVER_TITLE = "Cutover electrician «521» — Ω";
const CUTOVER_NOTES = "Edited through static offline candidate «521»\nsecond line";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rowKey = (row) => `${row[0]}\u0000${row[1]}\u0000${row[2]}`;
const rowMap = (rows) => new Map(rows.map((row) => [rowKey(row), row]));

function fixtureTree(manifest) {
  return Object.fromEntries(manifest.files
    .filter((row) => row.path.startsWith("vault/"))
    .map((row) => [row.path.slice("vault/".length), `${row.size}:${row.sha256}`]));
}

function eventPath(scenario, relative) {
  return `/${scenario}/${relative}`;
}

async function clickOldTask(page, title) {
  await page.waitForFunction((wanted) => [...document.querySelectorAll("#tasks .task")]
    .some((element) => element.querySelector(".title .t")?.textContent === wanted), title, {
    timeout: 15000,
  });
  await page.evaluate((wanted) => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const row = [...document.querySelectorAll("#tasks .task")]
      .find((element) => element.querySelector(".title .t")?.textContent === wanted);
    row.querySelector(".row").click();
  }, title);
}

async function clickOldNav(page, label) {
  await page.waitForFunction((wanted) => [...document.querySelectorAll("#side button.nav")]
    .some((button) => [...button.querySelectorAll("span")]
      .some((span) => span.textContent === wanted)), label, { timeout: 15000 });
  await page.evaluate((wanted) => {
    const button = [...document.querySelectorAll("#side button.nav")]
      .find((element) => [...element.querySelectorAll("span")]
        .some((span) => span.textContent === wanted));
    button.click();
  }, label);
}

async function openOldClientUi(browser, native, appOrigin, title, notes, attachment) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const oldOrigin = `http://127.0.0.1:${native.port}`;
    await page.goto(`${oldOrigin}/`, { waitUntil: "load" });
    await page.waitForSelector("#login input[type=password]", { timeout: 15000 });
    await page.fill("#login input[type=password]", native.webPassword);
    await page.click("#login button");
    await page.waitForSelector("#side", { timeout: 15000 });
    await clickOldNav(page, "Home");
    await clickOldTask(page, title);
    await page.waitForFunction((wanted) => [...document.querySelectorAll("#tasks .task.open input.name")]
      .some((input) => input.value === wanted), title, { timeout: 10000 });
    const titleValue = await page.locator("#tasks .task.open input.name").inputValue();
    assert.equal(titleValue, title, "old web UI task A title");
    await page.locator("#tasks .task.open .md[role='textbox']").first().click();
    await page.waitForFunction((wanted) => [...document.querySelectorAll("#tasks .task.open textarea")]
      .some((area) => area.value === wanted), notes, { timeout: 5000 });
    const notesValue = await page.locator("#tasks .task.open textarea").first().inputValue();
    assert.equal(notesValue, notes, "old web UI task A notes");
    const homeTitles = await page.evaluate(() => [...document.querySelectorAll("#tasks .task .title .t")]
      .map((element) => element.textContent));

    const summary = await page.evaluate((wanted) => {
      const row = [...document.querySelectorAll("#tasks .task")]
        .find((element) => element.querySelector(".title .t")?.textContent === wanted);
      return row?.textContent ?? "";
    }, attachment.taskTitle);
    assert.ok(summary.includes("📎 1"), `old web UI task B lacks one attachment marker: ${summary}`);
    await clickOldTask(page, attachment.taskTitle);
    await page.waitForFunction((name) => [...document.querySelectorAll("#tasks .task.open .meta.file a.link")]
      .some((link) => link.textContent === name), attachment.name, { timeout: 10000 });
    assert.equal(await page.locator("#tasks .task.open .meta.file").count(), 1,
      "old web UI task B must show its one Rust attachment");
    const attachmentUi = await page.evaluate(async ({ name }) => {
      const link = [...document.querySelectorAll("#tasks .task.open .meta.file a.link")]
        .find((element) => element.textContent === name);
      const href = link.getAttribute("href");
      const response = await fetch(href);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return {
        href,
        status: response.status,
        length: bytes.length,
        sha256: [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join(""),
      };
    }, { name: attachment.name });
    assert.equal(attachmentUi.status, 200, "old web UI attachment endpoint");
    assert.equal(attachmentUi.length, attachment.size);
    assert.equal(attachmentUi.sha256, attachment.sha256);
    assert.ok(attachmentUi.href.includes(encodeURIComponent(attachment.taskId)));

    await clickOldNav(page, "Trash");
    await page.waitForFunction((wanted) => [...document.querySelectorAll("#tasks .task .title .t")]
      .some((element) => element.textContent === wanted), TRASH_TITLE, { timeout: 15000 });
    await clickOldTask(page, TRASH_TITLE);
    await page.waitForFunction(() => [...document.querySelectorAll("#tasks .task.open button")]
      .some((button) => button.textContent.trim() === "Restore"), null, { timeout: 10000 });
    const trashRow = await page.evaluate((wanted) => {
      const row = [...document.querySelectorAll("#tasks .task")]
        .find((element) => element.querySelector(".title .t")?.textContent === wanted);
      return {
        text: row?.textContent ?? "",
        restore: [...row.querySelectorAll("button")].some((button) => button.textContent.trim() === "Restore"),
      };
    }, TRASH_TITLE);
    assert.equal(trashRow.restore, true, "old web UI Trash task must show Restore");
    assert.equal(await page.locator("#tasks .task.open input.name").count(), 0,
      "old web UI Trash task must not be editable as a live task");
    assert.deepEqual(errors, [], "no page errors in old web UI");
    return {
      oldOrigin,
      homeTaskCount: homeTitles.length,
      homeTitles,
      title: titleValue,
      notes: notesValue,
      attachmentName: attachment.name,
      attachmentFileSha256: attachmentUi.sha256,
      attachmentFileBytes: attachmentUi.length,
      attachmentHref: attachmentUi.href,
      trashTitle: TRASH_TITLE,
    };
  } finally {
    await context.close();
  }
}

async function verifyUnsupportedVault({ browser, proxy, davRoot, root, username, password, ctx }) {
  const unsupportedRoot = path.join(davRoot, "unsupported");
  fs.mkdirSync(unsupportedRoot, { recursive: true });
  fs.cpSync(path.join(root, "lists"), path.join(unsupportedRoot, "lists"), { recursive: true });
  const vaultPath = path.join(unsupportedRoot, "lists", "vault.json");
  fs.writeFileSync(vaultPath, JSON.stringify({
    format: 4,
    vault: "01a2a4ce-fed9-731a-bbfb-12f5700d4ca4",
    salt: "aa",
    nonce: "bb",
    key: "cc",
  }));
  const before = ctx.tree(unsupportedRoot);
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    const { page, errors } = await openProductApp(context, ctx.appOrigin);
    await assertPanelWired(page);
    await openPanel(page);
    const panel = page.locator("details.webdav-panel").first();
    await panel.locator("input.webdav-endpoint").fill(`${proxy.origin}/unsupported/`);
    await panel.locator("input.webdav-username").fill(username);
    await panel.locator("input.webdav-password").fill(password);
    await panel.locator("button.webdav-inspect").click();
    await page.waitForFunction(() => {
      const rootElement = document.querySelector("details.webdav-panel");
      if (!rootElement || !rootElement.open) return false;
      const error = (rootElement.querySelector(".webdav-body > .webdav-error")?.textContent ?? "").trim();
      const button = rootElement.querySelector("button.webdav-inspect");
      return Boolean(button && !button.disabled && error.length > 0);
    }, null, { timeout: 30000 });
    const info = await panelInfo(page);
    assert.match(info.error, /encrypted.*passphrase|passphrase.*encrypted/i);
    assert.equal(info.status, "");
    assert.notEqual(info.confirmDisabled, false, "unsupported vault must not enable confirmation");
    assert.ok(info.options.every((option) => option.value === ""),
      `unsupported vault must not offer bindable lists: ${JSON.stringify(info.options)}`);
    const state = await readState(page);
    assert.equal(state.bindings.length, 0, "unsupported vault must not create a binding");
    assert.equal(state.outbox.length, 0, "unsupported vault must not create an outbox record");
    assert.equal(state.acks.length, 0);
    assert.equal(state.sidecars.length, 0);
    assertNoSecret(state, password, "unsupported negative");
    assert.deepEqual(ctx.tree(unsupportedRoot), before, "unsupported vault must remain byte-identical");
    const events = assertReadOnlyBrowserEvents(proxy.events, "unsupported", "unsupported negative");
    assert.ok(events.length >= 1, "unsupported inspection must issue a read");
    assert.equal(events.filter((event) => event.method === "PUT").length, 0);
    assert.deepEqual(errors, []);
    return {
      error: info.error,
      status: info.status,
      events: events.length,
      methods: [...new Set(events.map((event) => event.method))].sort(),
      treeFiles: Object.keys(before).length,
      treeUnchanged: true,
    };
  } finally {
    await context.close();
  }
}

export async function runCutoverAcceptance(ctx) {
  const { browser, app, proxy, dav, davRoot, tempRoot, manifest, fixtureRows, tree, sha256 } = ctx;
  const endpoint = `${proxy.origin}/cutover/`;
  const root = path.join(davRoot, "cutover");
  fs.mkdirSync(root, { recursive: true });
  fs.cpSync(path.join(FIXTURE, "vault", "lists"), path.join(root, "lists"), { recursive: true });
  assert.deepEqual(tree(root), fixtureTree(manifest), "disposable fixture copy for cutover");

  const nativeWork = path.join(tempRoot, "native-cutover");
  const native = await startNativePeer({
    binary: ctx.nativeBinary,
    homeDir: path.join(nativeWork, "home"),
    dataDir: path.join(nativeWork, "data"),
    syncUrl: `${dav.base}cutover/`,
    username: ctx.username,
    password: ctx.password,
  });
  try {
    // 1. Original Rust v0.8.10 creates the two-task fixture in the disposable vault.
    const pull = await native.call("sync");
    assert.ok(pull.pulled > 0, `native pull should read the pinned fixture: ${JSON.stringify(pull)}`);
    let uploaded = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      uploaded = await native.uploadAttachment(B_TASK_ID, ATTACHMENT_NAME, ATTACHMENT_BYTES, ATTACHMENT_MIME);
      assert.equal(uploaded.name, ATTACHMENT_NAME);
      assert.equal(uploaded.size, ATTACHMENT_BYTES.length);
      assert.equal(uploaded.mime, ATTACHMENT_MIME);
      assert.ok(typeof uploaded.id === "string" && uploaded.id.length > 0);
      if (uploaded.present === true) break;
      await sleep(150);
      const taskView = await native.request(`task?id=${encodeURIComponent(B_TASK_ID)}`);
      const seen = taskView.attachments?.find((entry) => entry.id === uploaded.id);
      if (seen?.present === true) {
        uploaded = { ...uploaded, present: true };
        break;
      }
      await native.call("removeAttachment", { id: uploaded.id });
      const afterRemoval = await native.request(`task?id=${encodeURIComponent(B_TASK_ID)}`);
      assert.equal(afterRemoval.attachments?.some((entry) => entry.id === uploaded.id), false);
    }
    assert.equal(uploaded?.present, true, `native upload did not keep a local copy: ${JSON.stringify(uploaded)}`);
    const push = await native.call("sync");
    assert.ok(push.pushed > 0, `native attachment upload must reach the vault: ${JSON.stringify(push)}`);

    const digest = sha256(ATTACHMENT_BYTES);
    const blobRelative = `lists/blobs/${digest.slice(0, 2)}/${digest}`;
    const blobPath = path.join(root, blobRelative);
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if (fs.existsSync(blobPath) && fs.statSync(blobPath).size === ATTACHMENT_BYTES.length) break;
      await sleep(100);
    }
    assert.deepEqual(fs.readFileSync(blobPath), ATTACHMENT_BYTES, "Rust-originated attachment bytes");
    assert.equal(sha256(fs.readFileSync(blobPath)), digest, "Rust-originated attachment SHA-256");

    const rustBaseline = (await readNativeState(native.dataDir, TASK)).rows;
    const oracleByKey = rowMap(fixtureRows);
    const baselineByKey = rowMap(rustBaseline);
    for (const row of fixtureRows) {
      assert.deepEqual(baselineByKey.get(rowKey(row)), row,
        `Rust pull/upload must preserve oracle register ${rowKey(row)}`);
    }
    const addedRows = rustBaseline.filter((row) => !oracleByKey.has(rowKey(row)));
    assert.equal(addedRows.length, 5, "Rust attachment adds exactly five metadata registers");
    assert.deepEqual([...new Set(addedRows.map((row) => row[0]))], ["attachment"]);
    assert.deepEqual([...new Set(addedRows.map((row) => row[1]))], [uploaded.id]);
    assert.deepEqual(addedRows.map((row) => row[2]).sort(),
      ["mime", "name", "sha256", "size", "task"]);
    const attachmentRows = new Map(addedRows.map((row) => [row[2], row[3]]));
    assert.equal(attachmentRows.get("task"), B_TASK_ID);
    assert.equal(attachmentRows.get("name"), ATTACHMENT_NAME);
    assert.equal(attachmentRows.get("mime"), ATTACHMENT_MIME);
    assert.equal(attachmentRows.get("size"), ATTACHMENT_BYTES.length);
    assert.equal(attachmentRows.get("sha256"), digest);
    const rustTree = tree(root);

    const ctxForWrite = {
      username: ctx.username,
      password: ctx.password,
      appOrigin: app.origin,
      proxy,
      tree,
    };
    const candidate = await browser.newContext();
    let offlineHash = null;
    let offlineSavedHash = null;
    let offlineDavRequests = 0;
    let offlineAppRequests = 0;
    let candidateCounts = null;
    let editResult = null;
    let browserSyncTree = null;
    try {
      // 2. Static candidate origin in Chromium, with the real service worker.
      const opened = await openAttachmentApp(candidate, app.origin);
      let page = opened.page;
      await assertPanelWired(page);
      await assertAttachmentPanelWired(page);
      const projection = await page.evaluate(async ({ endpointValue, username, password, listId }) => {
        const { readWebdavVault } = await import("/webdav-read.mjs");
        const { projectWebdavList } = await import("/webdav-map.mjs");
        const inventory = await readWebdavVault({ endpoint: endpointValue, username, password });
        const projected = projectWebdavList(inventory.registers, { listId });
        return {
          tasks: projected.tasks.map((task) => ({ remoteId: task.remoteId, title: task.title })),
          skipped: projected.skipped.map((task) => ({
            remoteId: task.remoteId,
            title: task.title,
            reasons: task.reasons,
          })),
        };
      }, { endpointValue: endpoint, username: ctx.username, password: ctx.password, listId: HOME });
      assert.ok(projection.tasks.some((task) => task.remoteId === TASK), "task A must be eligible in projection");
      const skippedB = projection.skipped.find((task) => task.remoteId === B_TASK_ID);
      assert.ok(skippedB, "attached task B must be listed as ineligible");
      assert.ok(skippedB.reasons.includes("attachments"), `task B skip reasons: ${JSON.stringify(skippedB.reasons)}`);
      assert.equal(projection.tasks.some((task) => task.remoteId === B_TASK_ID), false);

      const bound = await bindList(page, ctxForWrite, endpoint, "cutover bind");
      assert.equal(bound.binding.seq, 0);
      assert.equal(findSidecar(bound.state, bound.binding.listId, B_TASK_ID), null,
        "attached task B must not be imported into the write slice");
      assert.deepEqual(tree(root), rustTree, "binding must not write to the Rust-originated vault");
      assertReadOnlyBrowserEvents(proxy.events, "cutover", "cutover bind");

      // 3. Actual UI downloads the Rust attachment and verifies it offline.
      const rustInfo = {
        attachmentId: uploaded.id,
        taskId: B_TASK_ID,
        taskTitle: B_TITLE,
        name: ATTACHMENT_NAME,
        mime: ATTACHMENT_MIME,
        size: ATTACHMENT_BYTES.length,
        sha256: digest,
        bytes: ATTACHMENT_BYTES,
      };
      const beforeDownloadInfo = await inspectAndSelectAttachmentList(page, ctxForWrite, endpoint, rustInfo);
      assert.equal(beforeDownloadInfo.locals.length, 0);
      const beforeDownload = await dumpStorage(page, ctx.password);
      assertNoLocalAttachmentRecord(beforeDownload, rustInfo, "cutover before download");
      await page.locator(
        `li.webdav-attachment-item[data-attachment-id="${uploaded.id}"] button.webdav-attachment-download`,
      ).click();
      await page.waitForFunction(({ name, attachmentId }) => {
        const rootElement = document.querySelector("details.webdav-attachment-panel");
        if (!rootElement || !rootElement.open) return false;
        const error = (rootElement.querySelector(".webdav-attachment-error")?.textContent ?? "").trim();
        const status = (rootElement.querySelector(".webdav-attachment-status")?.textContent ?? "").trim();
        const badge = rootElement.querySelector(
          `li.webdav-attachment-item[data-attachment-id="${attachmentId}"] .webdav-attachment-badge`,
        )?.textContent?.trim() ?? "";
        const local = rootElement.querySelector("li.webdav-attachment-local-item");
        const localStatus = (rootElement.querySelector(".webdav-attachment-local-status")?.textContent ?? "").trim();
        return Boolean(error.length > 0
          || (status === `Downloaded and verified ${name}.` && badge === "Verified local copy" && local
            && localStatus.includes("1 verified local copy")));
      }, { name: ATTACHMENT_NAME, attachmentId: uploaded.id }, { timeout: 30000 });
      const downloaded = await attachmentPanelInfo(page);
      assert.equal(downloaded.error, "");
      assert.equal(downloaded.status, `Downloaded and verified ${ATTACHMENT_NAME}.`);
      assert.equal(downloaded.items.find((item) => item.id === uploaded.id)?.badge, "Verified local copy");
      assert.equal(downloaded.locals.length, 1);
      const afterDownload = await dumpStorage(page, ctx.password);
      assertStorageNoSecret(afterDownload, ctx.password, "cutover after download");
      const exactStored = storedExactBytes(afterDownload, digest, ATTACHMENT_BYTES);
      assert.ok(exactStored, "verified Rust attachment bytes must be in IndexedDB");
      assert.equal(afterDownload.stores["lists-offline"].webdavAttachments.length, 1);
      const storedRecord = afterDownload.stores["lists-offline"].webdavAttachments[0];
      assert.equal(storedRecord.attachmentId, uploaded.id);
      assert.equal(storedRecord.taskId, B_TASK_ID);
      assert.equal(storedRecord.name, ATTACHMENT_NAME);
      assert.equal(storedRecord.size, ATTACHMENT_BYTES.length);
      assert.equal(storedRecord.sha256, digest);
      const blobGetPath = eventPath("cutover", blobRelative);
      const blobGets = proxy.events.filter((event) => event.method === "GET" && event.path === blobGetPath);
      assert.ok(blobGets.some((event) => event.status === 200 && event.delivered && event.authorization
        && event.origin === app.origin), "browser must GET the exact-origin blob through the proxy");
      assert.deepEqual(tree(root), rustTree, "attachment download must not mutate the vault");
      assertReadOnlyBrowserEvents(proxy.events, "cutover", "cutover attachment download");

      // 4. Offline reload and new-page reopen: hash stored and saved bytes offline.
      const proxyCountBeforeOffline = proxy.events.length;
      const appRequestCountBeforeOffline = app.requests.length;
      await candidate.setOffline(true);
      await page.reload({ waitUntil: "load" });
      await waitAttachmentReady(page, { serviceWorker: true });
      assert.equal(proxy.events.length, proxyCountBeforeOffline, "offline same-page reload must make zero DAV requests");
      assert.equal(app.requests.length, appRequestCountBeforeOffline,
        "offline same-page reload must make zero app requests");
      await page.close();
      const offlineOpened = await openAttachmentApp(candidate, app.origin);
      page = offlineOpened.page;
      await assertAttachmentPanelWired(page);
      await openAttachmentPanel(page);
      await page.waitForFunction(({ attachmentId, name }) => {
        const rootElement = document.querySelector("details.webdav-attachment-panel");
        if (!rootElement || !rootElement.open) return false;
        const item = rootElement.querySelector(
          `li.webdav-attachment-local-item[data-attachment-id="${attachmentId}"]`,
        );
        const localStatus = (rootElement.querySelector(".webdav-attachment-local-status")?.textContent ?? "").trim();
        return Boolean(item && item.querySelector(".webdav-attachment-local-name")?.textContent?.trim() === name
          && localStatus.includes("1 verified local copy"));
      }, { attachmentId: uploaded.id, name: ATTACHMENT_NAME }, { timeout: 15000 });
      const offlineInfo = await attachmentPanelInfo(page);
      assert.equal(offlineInfo.localError, "");
      assert.equal(offlineInfo.passwordValue, "");
      assert.equal(offlineInfo.usernameValue, "");
      assert.equal(offlineInfo.locals.length, 1);
      assert.equal(offlineInfo.locals[0].sha256, digest);
      const offlineSnapshot = await dumpStorage(page, ctx.password);
      assertStorageNoSecret(offlineSnapshot, ctx.password, "cutover offline reopen");
      const offlineStored = storedExactBytes(offlineSnapshot, digest, ATTACHMENT_BYTES);
      assert.ok(offlineStored, "verified bytes must survive offline restart");
      offlineHash = offlineStored.sha256;
      const savePromise = page.waitForEvent("download", { timeout: 8000 });
      await page.locator(
        `li.webdav-attachment-local-item[data-attachment-id="${uploaded.id}"] button.webdav-attachment-save`,
      ).click();
      const saveDownload = await savePromise;
      const savePath = await saveDownload.path();
      assert.ok(savePath, "offline local download had no file");
      const savedBytes = fs.readFileSync(savePath);
      assert.deepEqual(savedBytes, ATTACHMENT_BYTES, "offline saved bytes must equal Rust bytes");
      offlineSavedHash = sha256(savedBytes);
      await page.waitForFunction((name) => (document.querySelector(
        "details.webdav-attachment-panel .webdav-attachment-local-status",
      )?.textContent ?? "").trim() === `Downloaded local copy ${name}.`, ATTACHMENT_NAME, { timeout: 10000 });
      offlineDavRequests = proxy.events.length - proxyCountBeforeOffline;
      offlineAppRequests = app.requests.length - appRequestCountBeforeOffline;
      assert.equal(offlineDavRequests, 0, "offline reopen must make zero DAV requests");
      const offlineAppPaths = app.requests.slice(appRequestCountBeforeOffline).map((entry) => entry.path);
      assert.ok(offlineAppPaths.every((entryPath) => entryPath === "/sw.js"),
        `offline reopen may only issue the browser /sw.js update check: ${JSON.stringify(offlineAppPaths)}`);
      assert.deepEqual(tree(root), rustTree, "offline reopen must not mutate the vault");

      // 5. Return online in the same candidate origin/IndexedDB: edit A and sync.
      await candidate.setOffline(false);
      await reloadSamePage(page);
      await waitAttachmentReady(page, { serviceWorker: true });
      const edit = await editLocalTask(page, {
        binding: bound.binding,
        sidecar: bound.sidecar,
        newTitle: CUTOVER_TITLE,
        newNotes: CUTOVER_NOTES,
        expectedOutbox: 1,
      });
      editResult = edit;
      assertNoSecret(edit.state, ctx.password, "cutover edit", { allowShellCache: true });
      assert.deepEqual(tree(root), rustTree, "local edit must not write before manual sync");
      const ui = await syncManual(page, ctxForWrite, endpoint);
      const counts = assertWriteSuccess(ui, "cutover sync");
      assert.equal(counts.pending, 0);
      assert.ok(counts.uploaded >= 1, `cutover sync must upload one batch: ${JSON.stringify(ui)}`);
      const afterSync = await readState(page);
      assertNoSecret(afterSync, ctx.password, "cutover after sync", { allowShellCache: true });
      const { record, expectedBytes, decoded } = edit;
      const ack = afterSync.acks.find((entry) => entry.path === record.path);
      assert.ok(ack, "browser must acknowledge the exact readback");
      assert.equal(pendingBatches(afterSync, bound.binding.listId).length, 0);
      assert.equal(afterSync.outbox.length, 1);
      assert.equal(afterSync.acks.length, 1);
      assertTree(ctxForWrite, root, rustTree, { [record.path]: expectedBytes });
      browserSyncTree = tree(root);
      const puts = proxy.events.filter((event) => event.method === "PUT"
        && event.path.startsWith("/cutover/"));
      assert.equal(puts.length, 1, "cutover must issue exactly one browser PUT");
      const put = puts[0];
      assert.equal(put.path, eventPath("cutover", record.path));
      assert.equal(put.status, 201);
      assert.equal(put.delivered, true);
      assert.equal(put.dropped, false);
      assert.equal(put.origin, app.origin);
      assert.equal(put.ifNoneMatch, "*");
      assert.equal(put.contentType, "application/octet-stream");
      assert.equal(put.authorization, true);
      assert.equal(put.bodyLength, expectedBytes.length);
      assert.equal(put.bodySha256, sha256(expectedBytes));
      assert.deepEqual(decoded.changes.map((change) => change.f), ["title", "notes"]);
      assert.deepEqual(edit.state.outbox.length, 1);
      candidateCounts = {
        eligibleTasks: projection.tasks.length,
        skippedTasks: projection.skipped.length,
        taskBSkipReasons: skippedB.reasons,
        importedSidecars: bound.state.sidecars.length,
        localTasks: bound.state.tasks.length,
        localSidecarHasB: false,
        outboxRecords: afterSync.outbox.length,
        acks: afterSync.acks.length,
        pending: pendingBatches(afterSync, bound.binding.listId).length,
        attachmentRecords: afterDownload.stores["lists-offline"].webdavAttachments.length,
        attachmentName: ATTACHMENT_NAME,
        attachmentBytes: ATTACHMENT_BYTES.length,
        attachmentSha256: digest,
        attachmentStoredSha256: exactStored.sha256,
        offlineStoredSha256: offlineHash,
        offlineSavedSha256: offlineSavedHash,
        offlineDavRequests,
        offlineAppRequests,
        offlineAppPaths,
        putCount: puts.length,
        putBodyBytes: expectedBytes.length,
        putBodySha256: sha256(expectedBytes),
        logPath: record.path,
        device: record.device,
        seq: record.seq,
        title: CUTOVER_TITLE,
        notes: CUTOVER_NOTES,
      };
      assert.deepEqual(opened.errors, [], "no page errors in candidate attachment flow");
      assert.deepEqual(offlineOpened.errors, [], "no page errors in candidate offline reopen");
    } finally {
      await candidate.close();
    }

    // 6. The same old Rust server/DB pulls the browser journal under original IDs.
    const consume = await native.call("sync");
    assert.ok(consume.pulled > 0, `native should pull the browser journal: ${JSON.stringify(consume)}`);
    assert.equal(consume.pushed, 0, "native consume must not push extra writes");
    const afterPull = await readNativeState(native.dataDir, TASK);
    assert.equal(afterPull.rows.length, rustBaseline.length, "browser edit must replace registers, not add rows");
    assert.deepEqual(
      canonicalRows(rowsExcept(afterPull.rows, ["title", "notes"])),
      canonicalRows(rowsExcept(rustBaseline, ["title", "notes"])),
      "browser sync must preserve every untouched native register",
    );
    const titleRow = rowFor(afterPull.rows, "title");
    const notesRow = rowFor(afterPull.rows, "notes");
    const { record } = editResult;
    const decoded = decodeOutbox(record);
    const titleStamp = decoded.changes.find((change) => change.f === "title").t;
    const notesStamp = decoded.changes.find((change) => change.f === "notes").t;
    assert.equal(titleRow[3], CUTOVER_TITLE);
    assert.equal(notesRow[3], CUTOVER_NOTES);
    assert.equal(titleRow[4], titleStamp);
    assert.equal(notesRow[4], notesStamp);
    assert.equal(afterPull.peers[record.device], 1, "native peer cursor must record the browser journal");
    const afterByKey = rowMap(afterPull.rows);
    for (const row of fixtureRows) {
      if (row[0] === "task" && row[1] === TASK && ["title", "notes"].includes(row[2])) continue;
      assert.deepEqual(afterByKey.get(rowKey(row)), row,
        `oracle register must remain untouched after round trip: ${rowKey(row)}`);
    }
    for (const row of addedRows) {
      assert.deepEqual(afterByKey.get(rowKey(row)), row,
        `Rust attachment register must remain untouched after round trip: ${rowKey(row)}`);
    }
    const untouchedBaselineCount = rowsExcept(rustBaseline, ["title", "notes"]).length;
    const taskB = await native.request(`task?id=${encodeURIComponent(B_TASK_ID)}`);
    assert.equal(taskB.task.id, B_TASK_ID);
    assert.equal(taskB.task.title, B_TITLE);
    assert.deepEqual(taskB.task.notes, "Policy number is in the green folder.\nAsk about the low-mileage discount.");
    const nativeAttachment = taskB.attachments?.find((entry) => entry.id === uploaded.id);
    assert.ok(nativeAttachment, "native task B detail must keep the Rust attachment");
    assert.equal(nativeAttachment.present, true);
    assert.equal(nativeAttachment.name, ATTACHMENT_NAME);
    assert.equal(nativeAttachment.mime, ATTACHMENT_MIME);
    assert.equal(nativeAttachment.size, ATTACHMENT_BYTES.length);
    const taskA = await native.request(`task?id=${encodeURIComponent(TASK)}`);
    assert.equal(taskA.task.id, TASK, "browser edit must stay under the original task ID");
    assert.equal(taskA.task.title, CUTOVER_TITLE);
    assert.equal(taskA.task.notes, CUTOVER_NOTES);
    const trashRows = afterPull.rows.filter((row) => row[0] === "task" && row[1] === TRASH_TASK_ID);
    assert.ok(trashRows.some((row) => row[2] === "deleted" && row[3] === true));
    assert.equal(trashRows.some((row) => row[2] === "purged" && row[3] === true), false);
    assert.equal(afterPull.rows.filter((row) => row[0] === "attachment" && row[1] === OLD_ATTACHMENT_ID).length, 5);
    assert.equal(fs.readFileSync(blobPath).equals(ATTACHMENT_BYTES), true);
    assert.deepEqual(tree(root), browserSyncTree, "native pull must not add or alter remote files");

    // 7. Return to the old shipping client: its own server/DB and real old web UI.
    const oldUi = await openOldClientUi(browser, native, app.origin, CUTOVER_TITLE, CUTOVER_NOTES, {
      attachmentId: uploaded.id,
      taskId: B_TASK_ID,
      taskTitle: B_TITLE,
      name: ATTACHMENT_NAME,
      size: ATTACHMENT_BYTES.length,
      sha256: digest,
    });

    // 8. Safe negative: encrypted format-4 copy is refused with no mutation.
    const unsupported = await verifyUnsupportedVault({
      browser,
      proxy,
      davRoot,
      root,
      username: ctx.username,
      password: ctx.password,
      ctx: { appOrigin: app.origin, tree },
    });
    const afterNegative = await native.request(`task?id=${encodeURIComponent(TASK)}`);
    assert.equal(afterNegative.task.title, CUTOVER_TITLE, "old client stays intact after unsupported attempt");

    const countKinds = (rows) => {
      const out = {};
      for (const row of rows) {
        const set = out[row[0]] ?? new Set();
        set.add(row[1]);
        out[row[0]] = set;
      }
      return Object.fromEntries(Object.entries(out).map(([kind, set]) => [kind, set.size]));
    };
    const summary = {
      fixture: {
        oracleRows: fixtureRows.length,
        binarySha256: ctx.binarySha256,
        binarySize: ctx.binarySize,
        rustRowsAfterUpload: rustBaseline.length,
        rustAddedRows: addedRows.length,
        nativeKinds: countKinds(rustBaseline),
        rustTreeFiles: Object.keys(rustTree).length,
        rustTreeDigest: sha256(Buffer.from(JSON.stringify(rustTree))),
      },
      rustGenerated: {
        pulled: pull.pulled,
        pushed: push.pushed,
        taskA: TASK,
        taskB: B_TASK_ID,
        attachmentId: uploaded.id,
        attachmentName: ATTACHMENT_NAME,
        attachmentBytes: ATTACHMENT_BYTES.length,
        attachmentSha256: digest,
        blobPath: blobRelative,
      },
      candidate: candidateCounts,
      nativeConsumed: {
        pulled: consume.pulled,
        pushed: consume.pushed,
        rows: afterPull.rows.length,
        untouchedRowsCompared: untouchedBaselineCount,
        kinds: countKinds(afterPull.rows),
        titleStamp,
        notesStamp,
        peerCursor: afterPull.peers[record.device],
        trashTask: TRASH_TASK_ID,
        oldAttachmentId: OLD_ATTACHMENT_ID,
        oldAttachmentRows: 5,
        taskBMetadataRows: afterPull.rows.filter((row) => row[0] === "task" && row[1] === B_TASK_ID).length,
        browserLogPath: record.path,
        browserLogBytes: editResult.expectedBytes.length,
        browserLogSha256: sha256(editResult.expectedBytes),
        remoteTreeFiles: Object.keys(browserSyncTree).length,
      },
      oldClientUi: oldUi,
      unsupported,
      counts: {
        browserPutCount: candidateCounts.putCount,
        browserAttachmentRecords: candidateCounts.attachmentRecords,
        browserAcks: candidateCounts.acks,
        browserOutboxHistory: candidateCounts.outboxRecords,
        nativeRows: afterPull.rows.length,
        nativeTasks: countKinds(afterPull.rows).task,
        nativeAttachments: countKinds(afterPull.rows).attachment,
        oldUiHomeTasks: oldUi.homeTaskCount,
      },
    };
    console.log(`CUTOVER SUMMARY ${JSON.stringify(summary)}`);
    return summary;
  } finally {
    await native.stop();
  }
}
