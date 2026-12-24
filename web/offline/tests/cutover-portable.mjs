// Cutover rollback rehearsal for the portable Lists JSON lane.
//
// This lane reuses the existing native-json-roundtrip harness unchanged for the
// real Rust v0.8.10 -> offline Chromium candidate -> independent Rust export.
// It then restores a byte-identical copy of the old Rust snapshot, drives the
// original shipping web client in Chromium, and proves the negative rollback
// gates with real disposable state:
//   - the old snapshot keeps original IDs, attachment bytes and Trash, but does
//     not contain browser-only edits;
//   - the browser JSON artifact preserves those edits under original IDs, yet
//     the old client's JSON import creates derived-ID copies (duplicates) while
//     leaving the original records untouched;
//   - portable JSON carries no attachment bytes or Trash, and native import
//     drops attachment metadata and trims outer note whitespace.
//
// Loopback only. No production route, account or repository is touched.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROUNDTRIP = path.join(__dirname, "native-json-roundtrip.mjs");
const require = createRequire(import.meta.url);
const PLAYWRIGHT = process.env.PLAYWRIGHT_PATH || "playwright-core";
const { chromium } = require(PLAYWRIGHT);
const NATIVE_BIN = process.env.LISTS_NATIVE_BIN;
if (!NATIVE_BIN) throw new Error("LISTS_NATIVE_BIN must point to the pinned disposable Lists v0.8.10 binary.");
if (!fs.existsSync(NATIVE_BIN) || !fs.statSync(NATIVE_BIN).isFile()) {
  throw new Error(`LISTS_NATIVE_BIN is not a file: ${NATIVE_BIN}`);
}
const NATIVE_PIN = {
  sha256: "b5ea5fb08361462905bc01581bf84c917548848da8a1e89b196fafcdf2147876",
  size: 7825200,
};
const chromiumPath = [
  process.env.CHROMIUM,
  "/opt/hermes/tools/chromium-1254/chrome-linux64/chrome",
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
].filter(Boolean).find((candidate) => {
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
});
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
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

function hashTree(root) {
  const files = {};
  let totalBytes = 0;
  const walk = (directory, relative) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))) {
      assert.equal(entry.isSymbolicLink(), false, `refuse symlink in snapshot: ${path.join(directory, entry.name)}`);
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full, next);
      } else {
        const bytes = fs.readFileSync(full);
        files[next] = { size: bytes.length, sha256: sha256(bytes) };
        totalBytes += bytes.length;
      }
    }
  };
  walk(root, "");
  const manifest = Object.entries(files)
    .map(([name, info]) => `${name}\0${info.size}\0${info.sha256}\n`).join("");
  return {
    files,
    fileCount: Object.keys(files).length,
    totalBytes,
    treeSha256: sha256(Buffer.from(manifest, "utf8")),
  };
}

async function copyTree(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  await fsp.cp(from, to, { recursive: true, errorOnExist: true, force: false });
}

async function startOldClient(root, password) {
  const state = path.join(root, "state");
  const vault = path.join(root, "vault");
  const port = await freePort();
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
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`restored old client exited early: ${fs.readFileSync(logPath, "utf8")}`);
    }
    try {
      const response = await fetch(`${base}/healthz`);
      if (response.status === 200) { healthy = true; break; }
    } catch {}
    await sleep(100);
  }
  if (!healthy) throw new Error("restored old client did not become healthy");
  return {
    root, state, vault, base, child, logPath,
    async stop() {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
        for (let attempt = 0; attempt < 50; attempt += 1) {
          if (child.exitCode !== null) break;
          await sleep(100);
        }
        if (child.exitCode === null) child.kill("SIGKILL");
      }
      try { fs.closeSync(logFd); } catch {}
    },
  };
}

function runRoundtrip(root) {
  const reportPath = path.join(root, "roundtrip-report.json");
  const env = {
    ...process.env,
    ROUNDTRIP_KEEP: "1",
    ROUNDTRIP_REPORT: reportPath,
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [ROUNDTRIP], {
      cwd: path.resolve(__dirname, "..", "..", ".."),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
      process.stderr.write(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`native-json-roundtrip failed with exit ${code}\n${output}`));
        return;
      }
      let report;
      try {
        report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
      } catch (error) {
        reject(new Error(`cannot read roundtrip report: ${error.message}`));
        return;
      }
      resolve({ reportPath, report, output });
    });
  });
}

async function pageApiText(page, pathname, options = undefined) {
  const result = await page.evaluate(async ({ pathname, options }) => {
    const response = await fetch(pathname, options);
    const text = await response.text();
    return { status: response.status, text };
  }, { pathname, options });
  assert.equal(result.status, 200, `old client GET ${pathname}: ${result.text}`);
  return result.text;
}

async function pageApiJson(page, pathname, options = undefined) {
  return JSON.parse(await pageApiText(page, pathname, options));
}

async function pageFileBase64(page, pathname) {
  return page.evaluate(async (pathname) => {
    const response = await fetch(pathname);
    if (!response.ok) throw new Error(`GET ${pathname}: ${response.status}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }, pathname);
}

async function uiTitles(page) {
  return page.evaluate(() => [...document.querySelectorAll("#root .task .t")]
    .map((el) => el.textContent.replace(/^▸\s*/, "").trim()));
}

async function main() {
  const binaryBytes = fs.readFileSync(NATIVE_BIN);
  assert.equal(binaryBytes.length, NATIVE_PIN.size, "native binary size must match the v0.8.10 pin");
  assert.equal(sha256(binaryBytes), NATIVE_PIN.sha256, "native binary sha256 must match the v0.8.10 pin");

  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "lists-cut-"));
  const keepArtifacts = process.env.CUTOVER_KEEP === "1";
  const reportPath = process.env.CUTOVER_REPORT || "";
  const report = {
    lane: "portable-json-rollback",
    node: process.version,
    playwright: PLAYWRIGHT,
    chromiumPath,
    nativeBinary: { path: NATIVE_BIN, size: binaryBytes.length, sha256: sha256(binaryBytes) },
    tempRoot,
    roundtrip: null,
    snapshot: {},
    oldClient: {},
    measurements: {},
    losses: [],
    verdict: {},
  };
  let oldClient = null;
  let browser = null;
  let roundtrip = null;
  let roundtripTempRoot = "";
  const pageErrors = [];
  const pageRequests = [];
  try {
    console.log("== reusing web/offline/tests/native-json-roundtrip.mjs for the real candidate round trip");
    roundtrip = await runRoundtrip(tempRoot);
    const rt = roundtrip.report;
    assert.equal(rt.result, "passed");
    assert.equal(rt.nativeBinarySha256, NATIVE_PIN.sha256);
    roundtripTempRoot = rt.tempRoot;
    report.roundtrip = {
      reportPath: roundtrip.reportPath,
      reportSha256: sha256(fs.readFileSync(roundtrip.reportPath)),
      tempRoot: rt.tempRoot,
      result: rt.result,
      steps: rt.steps,
      losses: rt.losses,
      idMappingVerified: rt.semantic.idMappingVerified,
    };
    assert.deepEqual(rt.losses.map((loss) => loss.kind).sort(),
      ["attachment-metadata-dropped", "notes-outer-whitespace-trimmed"]);

    const sourceExport = rt.semantic.sourceNativeExport;
    const browserExport = rt.semantic.browserExport;
    assert.equal(sourceExport.format, "lists");
    assert.equal(sourceExport.version, 1);
    assert.equal(browserExport.format, "lists");
    assert.equal(browserExport.version, 1);
    assert.deepEqual(browserExport.lists, sourceExport.lists);
    assert.deepEqual(browserExport.filters, sourceExport.filters);
    assert.equal(sourceExport.tasks.length, 12);
    assert.equal(browserExport.tasks.length, 13);
    assert.equal(sourceExport.tasks.reduce((sum, task) => sum + task.attachments.length, 0), 1);

    // The browser download is JSON.stringify(payload, null, 2) + "\n" in app.js.
    const browserExportText = `${JSON.stringify(browserExport, null, 2)}\n`;
    const exportStep = rt.steps.find((step) => step.name === "browser offline edit and export");
    assert.ok(exportStep, "roundtrip browser export step present");
    assert.equal(Buffer.byteLength(browserExportText), exportStep.bytes,
      "reconstructed browser JSON bytes must match the measured download size");
    const browserExportSha256 = sha256(Buffer.from(browserExportText));
    const seeded = rt.steps.find((step) => step.name === "native seed");
    assert.ok(seeded, "roundtrip native seed ids present");
    const seededIds = seeded.taskIds;
    const attachmentSha = seeded.attachment;
    const attachmentMeta = sourceExport.tasks.flatMap((task) => task.attachments)[0];
    assert.ok(attachmentMeta, "source native export has one attachment metadata entry");
    assert.equal(attachmentMeta.sha256, attachmentSha);
    const attachmentPath = path.join(rt.tempRoot, "source", "state", "blobs", attachmentSha);
    assert.ok(fs.existsSync(attachmentPath), "old snapshot has the attachment blob");
    const attachmentBytes = fs.readFileSync(attachmentPath);
    assert.equal(sha256(attachmentBytes), attachmentSha, "old snapshot attachment blob hash matches seed");

    const sourceById = new Map(sourceExport.tasks.map((task) => [task.id, task]));
    const browserById = new Map(browserExport.tasks.map((task) => [task.id, task]));
    assert.equal(browserById.size, browserExport.tasks.length, "browser task ids unique");
    const browserMeals = browserById.get(seededIds.meals);
    const sourceMeals = sourceById.get(seededIds.meals);
    assert.ok(browserMeals && sourceMeals);
    assert.equal(browserMeals.title, "Plan weekly meals");
    assert.equal(sourceMeals.title, "Plan meals");
    const addedTask = browserExport.tasks.find((task) => task.title === "Offline added task");
    assert.ok(addedTask);
    assert.ok(!sourceExport.tasks.some((task) => task.id === seededIds.trash), "trash is absent from native export");
    assert.ok(!browserExport.tasks.some((task) => task.id === seededIds.trash), "trash is absent from browser export");
    assert.ok(!browserExport.tasks.some((task) => task.title === "Temporary task to delete"));
    assert.equal(browserExportText.includes(attachmentBytes.toString("utf8")), false);
    report.measurements.portableJson = {
      bytes: Buffer.byteLength(browserExportText),
      sha256: browserExportSha256,
      lists: browserExport.lists.length,
      tasks: browserExport.tasks.length,
      filters: browserExport.filters.length,
      attachmentMetadataEntries: browserExport.tasks.reduce((sum, task) => sum + task.attachments.length, 0),
      trashEntries: browserExport.tasks.filter((task) => task.id === seededIds.trash).length,
      containsAttachmentPlaintext: browserExportText.includes(attachmentBytes.toString("utf8")),
      browserEditUnderOriginalId: {
        taskId: seededIds.meals,
        sourceTitle: sourceMeals.title,
        browserTitle: browserMeals.title,
        sourceNotes: sourceMeals.notes,
        browserNotes: browserMeals.notes,
      },
      addedTaskId: addedTask.id,
    };
    console.log("PASS browser JSON preserves edits under original IDs and excludes Trash and attachment bytes");

    console.log("== hashing and copying the untouched old Rust snapshot into a restored rollback instance");
    const sourceSnapshotRoot = path.join(rt.tempRoot, "source");
    assert.ok(fs.existsSync(path.join(sourceSnapshotRoot, "state", "lists.sqlite")));
    const snapshotBefore = {
      state: hashTree(path.join(sourceSnapshotRoot, "state")),
      vault: hashTree(path.join(sourceSnapshotRoot, "vault")),
    };
    const rollbackRoot = path.join(tempRoot, "restored-old");
    await copyTree(path.join(sourceSnapshotRoot, "state"), path.join(rollbackRoot, "state"));
    await copyTree(path.join(sourceSnapshotRoot, "vault"), path.join(rollbackRoot, "vault"));
    const snapshotCopy = {
      state: hashTree(path.join(rollbackRoot, "state")),
      vault: hashTree(path.join(rollbackRoot, "vault")),
    };
    assert.deepEqual(snapshotCopy, snapshotBefore, "restored snapshot copy is byte-identical to old snapshot");
    const blobFiles = Object.keys(snapshotBefore.state.files).filter((name) => name.startsWith("blobs/"));
    report.snapshot = {
      sourceRoot: sourceSnapshotRoot,
      restoredRoot: rollbackRoot,
      state: snapshotBefore.state,
      vault: snapshotBefore.vault,
      blobFiles,
    };
    console.log(`PASS old snapshot hashed (${snapshotBefore.state.fileCount + snapshotBefore.vault.fileCount} files, `
      + `${snapshotBefore.state.totalBytes + snapshotBefore.vault.totalBytes} bytes)`);

    const password = `cutover-${crypto.randomBytes(18).toString("hex")}`;
    oldClient = await startOldClient(rollbackRoot, password);
    browser = await chromium.launch({
      executablePath: chromiumPath, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    report.oldClient.browserVersion = browser.version();
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on("pageerror", (error) => pageErrors.push(error.message));
    page.on("request", (request) => pageRequests.push({ url: request.url(), method: request.method() }));

    console.log("== opening the original shipping web client on the restored snapshot in Chromium");
    await page.goto(`${oldClient.base}/#scope=all`, { waitUntil: "load" });
    await page.locator("#login input[type=password]").waitFor({ timeout: 15000 });
    await page.locator("#login input[type=password]").fill(password);
    await Promise.all([
      page.locator("#login button").click(),
      page.waitForSelector("#app", { timeout: 15000 }),
    ]);
    await page.waitForFunction(() => [...document.querySelectorAll("#root .task .t")]
      .some((el) => el.textContent.includes("Plan meals")), null, { timeout: 15000 });

    const titlesBeforeImport = await uiTitles(page);
    assert.equal(titlesBeforeImport.filter((title) => title === "Plan meals").length, 1);
    assert.equal(titlesBeforeImport.includes("Plan weekly meals"), false);
    assert.equal(titlesBeforeImport.includes("Offline added task"), false);
    assert.ok(titlesBeforeImport.includes("Buy paint"));

    const oldExportTextBefore = await pageApiText(page, "/api/export");
    const oldExportBefore = JSON.parse(oldExportTextBefore);
    assert.equal(oldExportBefore.format, "lists");
    assert.equal(oldExportBefore.version, 1);
    assert.deepEqual(oldExportBefore.lists, sourceExport.lists, "restored old snapshot lists equal source native export");
    assert.deepEqual(oldExportBefore.tasks, sourceExport.tasks, "restored old snapshot tasks equal source native export");
    assert.deepEqual(oldExportBefore.filters, sourceExport.filters, "restored old snapshot filters equal source native export");
    const oldOverviewBefore = await pageApiJson(page, "/api/overview");
    assert.equal(oldOverviewBefore.counts.trash, 1);
    const oldTrashBefore = await pageApiJson(page, "/api/tasks?scope=trash");
    assert.equal(oldTrashBefore.length, 1);
    assert.equal(oldTrashBefore[0].id, seededIds.trash);
    assert.equal(oldTrashBefore[0].title, "Temporary task to delete");

    const oldPaintDetail = await pageApiJson(page, `/api/task?id=${encodeURIComponent(seededIds.paint)}`);
    assert.equal(oldPaintDetail.attachments.length, 1);
    const oldAttachment = oldPaintDetail.attachments[0];
    assert.equal(oldAttachment.present, true);
    assert.equal(oldAttachment.name, attachmentMeta.name);
    assert.equal(oldAttachment.size, attachmentBytes.length);
    const oldAttachmentBytes = Buffer.from(
      await pageFileBase64(page,
        `/api/file?task=${encodeURIComponent(seededIds.paint)}&id=${encodeURIComponent(oldAttachment.id)}`),
      "base64");
    assert.equal(sha256(oldAttachmentBytes), attachmentSha, "old snapshot attachment bytes intact");
    assert.deepEqual(oldAttachmentBytes, attachmentBytes);

    report.measurements.oldSnapshotRestored = {
      beforeImport: {
        lists: oldExportBefore.lists.length,
        tasks: oldExportBefore.tasks.length,
        filters: oldExportBefore.filters.length,
        trash: oldOverviewBefore.counts.trash,
        attachmentMetadataEntries: oldExportBefore.tasks.reduce((sum, task) => sum + task.attachments.length, 0),
        attachmentBytesSha256: sha256(oldAttachmentBytes),
        attachmentPresent: oldAttachment.present,
        uiTitles: titlesBeforeImport,
        originalMealsTitle: oldExportBefore.tasks.find((task) => task.id === seededIds.meals).title,
        browserEditVisibleUnderOriginalId: false,
        browserAddedTaskVisible: titlesBeforeImport.includes("Offline added task"),
      },
    };
    console.log("PASS restored old snapshot shows original IDs/attachment bytes/Trash and no browser-only edits");

    console.log("== importing the exact browser JSON into the restored old client through its own UI");
    const dialogPromise = page.waitForEvent("dialog", { timeout: 15000 });
    await page.locator("#root input[type=file]").setInputFiles({
      name: "lists-export-2026-12-24.json",
      mimeType: "application/json",
      buffer: Buffer.from(browserExportText),
    });
    const dialog = await dialogPromise;
    const dialogMessage = dialog.message();
    await dialog.accept();
    await page.waitForFunction(() => [...document.querySelectorAll("#root .task .t")]
      .some((el) => el.textContent.includes("Plan weekly meals")), null, { timeout: 15000 });
    const titlesAfterImport = await uiTitles(page);
    assert.ok(titlesAfterImport.includes("Plan meals"));
    assert.ok(titlesAfterImport.includes("Plan weekly meals"));
    assert.ok(titlesAfterImport.includes("Offline added task"));
    assert.equal(titlesAfterImport.filter((title) => title === "Buy paint").length, 2,
      "old client shows the original and browser copy as duplicates");

    const oldExportTextAfter = await pageApiText(page, "/api/export");
    const oldExportAfter = JSON.parse(oldExportTextAfter);
    assert.equal(oldExportAfter.lists.length, 5, "3 original/inbox lists plus 2 derived list copies");
    assert.equal(oldExportAfter.tasks.length, 25, "12 original tasks plus 13 derived task copies");
    assert.equal(oldExportAfter.filters.length, 4, "2 original filters plus 2 derived filter copies");
    const oldTasksAfter = new Map(oldExportAfter.tasks.map((task) => [task.id, task]));
    const oldListsAfter = new Map(oldExportAfter.lists.map((list) => [list.id, list]));
    const oldFiltersAfter = new Map(oldExportAfter.filters.map((filter) => [filter.id, filter]));
    for (const original of sourceExport.tasks) {
      assert.deepEqual(oldTasksAfter.get(original.id), original,
        `original task ${original.id} remains under its original ID with snapshot content`);
    }
    for (const original of sourceExport.lists) {
      assert.deepEqual(oldListsAfter.get(original.id), original,
        `original list ${original.id} remains unchanged`);
    }
    for (const original of sourceExport.filters) {
      assert.deepEqual(oldFiltersAfter.get(original.id), original,
        `original filter ${original.id} remains unchanged`);
    }
    const derivedTaskIds = new Map();
    const derivedListIds = new Map();
    const derivedFilterIds = new Map();
    for (const task of browserExport.tasks) {
      const derived = listsImportId("task", task.id);
      derivedTaskIds.set(task.id, derived);
      const copy = oldTasksAfter.get(derived);
      assert.ok(copy, `old client has derived task copy for browser task ${task.title}`);
      assert.notEqual(derived, task.id);
    }
    for (const list of browserExport.lists) {
      if (list.id === "inbox") continue;
      const derived = listsImportId("list", list.id);
      derivedListIds.set(list.id, derived);
      assert.ok(oldListsAfter.get(derived), `old client has derived list copy ${list.name}`);
    }
    for (const filter of browserExport.filters) {
      const derived = listsImportId("filter", filter.id);
      derivedFilterIds.set(filter.id, derived);
      assert.ok(oldFiltersAfter.get(derived), `old client has derived filter copy ${filter.name}`);
    }
    const originalMeals = oldTasksAfter.get(seededIds.meals);
    const copyMeals = oldTasksAfter.get(derivedTaskIds.get(seededIds.meals));
    assert.equal(originalMeals.title, "Plan meals", "browser edit is not applied under original ID");
    assert.equal(originalMeals.notes, sourceMeals.notes);
    assert.equal(copyMeals.title, "Plan weekly meals", "browser edit appears as a derived-ID copy");
    assert.equal(copyMeals.notes, browserMeals.notes);
    const originalElectrician = oldTasksAfter.get(seededIds.electrician);
    const copyElectrician = oldTasksAfter.get(derivedTaskIds.get(seededIds.electrician));
    assert.equal(originalElectrician.done, null);
    assert.ok(copyElectrician.done, "browser completion appears on the derived copy");
    assert.equal(oldTasksAfter.has(addedTask.id), false, "browser-added task ID is not an old snapshot ID");
    assert.ok(oldTasksAfter.get(derivedTaskIds.get(addedTask.id))?.title === "Offline added task");
    const originalGift = oldTasksAfter.get(seededIds.gift);
    const copyGift = oldTasksAfter.get(derivedTaskIds.get(seededIds.gift));
    assert.equal(originalGift.notes, sourceById.get(seededIds.gift).notes);
    assert.equal(copyGift.notes, sourceById.get(seededIds.gift).notes.trim(),
      "native import trims outer note whitespace on the copy");
    assert.notEqual(copyGift.notes, originalGift.notes);

    const copyPaint = oldTasksAfter.get(derivedTaskIds.get(seededIds.paint));
    assert.deepEqual(copyPaint.attachments, [], "native JSON import drops attachment metadata on copy");
    const originalPaint = oldTasksAfter.get(seededIds.paint);
    assert.equal(originalPaint.attachments.length, 1, "original snapshot attachment metadata remains");
    const attachmentAfter = Buffer.from(
      await pageFileBase64(page,
        `/api/file?task=${encodeURIComponent(seededIds.paint)}&id=${encodeURIComponent(oldAttachment.id)}`),
      "base64");
    assert.equal(sha256(attachmentAfter), attachmentSha, "old snapshot attachment bytes still intact");
    const blobFilesAfter = Object.keys(hashTree(path.join(rollbackRoot, "state")).files)
      .filter((name) => name.startsWith("blobs/"));
    assert.deepEqual(blobFilesAfter, blobFiles, "import adds no attachment blob files");

    const oldOverviewAfter = await pageApiJson(page, "/api/overview");
    assert.equal(oldOverviewAfter.counts.trash, 1, "import leaves Trash unchanged");
    const oldTrashAfter = await pageApiJson(page, "/api/tasks?scope=trash");
    assert.equal(oldTrashAfter.length, 1);
    assert.equal(oldTrashAfter[0].id, seededIds.trash);
    assert.ok(!oldTrashAfter.some((task) => task.id === listsImportId("task", seededIds.trash)),
      "Trash was never in the browser JSON, so no derived trash copy exists");

    const titleCounts = {};
    for (const task of oldExportAfter.tasks) {
      titleCounts[task.title] = (titleCounts[task.title] || 0) + 1;
    }
    const duplicateTitles = Object.fromEntries(Object.entries(titleCounts).filter(([, count]) => count > 1));
    assert.equal(duplicateTitles["Buy paint"], 2);
    assert.ok(Object.keys(duplicateTitles).length >= 10, "most original titles are duplicated");

    report.measurements.oldClientAfterImport = {
      importSource: "shipping old-client UI file input (alert dialog)",
      dialogMessage,
      lists: oldExportAfter.lists.length,
      tasks: oldExportAfter.tasks.length,
      filters: oldExportAfter.filters.length,
      trash: oldOverviewAfter.counts.trash,
      originalTasksKept: sourceExport.tasks.length,
      derivedTaskCopies: browserExport.tasks.length,
      derivedListCopies: derivedListIds.size,
      derivedFilterCopies: derivedFilterIds.size,
      originalMealsTitle: originalMeals.title,
      derivedMealsTitle: copyMeals.title,
      originalElectricianDone: originalElectrician.done,
      derivedElectricianDone: copyElectrician.done,
      addedTaskOriginalIdPresent: oldTasksAfter.has(addedTask.id),
      addedTaskDerivedIdPresent: oldTasksAfter.has(derivedTaskIds.get(addedTask.id)),
      originalGiftNotes: originalGift.notes,
      derivedGiftNotes: copyGift.notes,
      originalAttachmentMetadataEntries: originalPaint.attachments.length,
      derivedAttachmentMetadataEntries: copyPaint.attachments.length,
      attachmentBytesSha256: sha256(attachmentAfter),
      blobFiles: blobFilesAfter.length,
      trashIds: oldTrashAfter.map((task) => task.id),
      duplicateTitleCount: Object.keys(duplicateTitles).length,
      duplicateTitles,
      uiTitles: titlesAfterImport,
      exportBytes: Buffer.byteLength(oldExportTextAfter),
      exportSha256: sha256(Buffer.from(oldExportTextAfter)),
    };
    report.losses.push(
      { kind: "old-client-import-duplicates-originals", detail: `${sourceExport.tasks.length} original tasks remain beside ${browserExport.tasks.length} derived copies` },
      { kind: "browser-edits-not-applied-under-original-ids", detail: `original ${seededIds.meals} stays ${JSON.stringify(originalMeals.title)}; edited copy is ${derivedTaskIds.get(seededIds.meals)}` },
      { kind: "notes-outer-whitespace-trimmed-on-native-import", task: "Buy birthday gift", original: originalGift.notes, copy: copyGift.notes },
      { kind: "attachment-metadata-dropped-on-native-import", task: "Buy paint", originalEntries: originalPaint.attachments.length, copyEntries: copyPaint.attachments.length },
      { kind: "attachment-bytes-and-trash-absent-from-portable-json", detail: "old snapshot retains 1 blob and 1 Trash task; browser JSON carries neither" },
    );
    console.log("PASS old client import duplicates browser edits under derived IDs without changing original IDs");

    console.log("== importing the same browser JSON a second time into the old client");
    const secondImport = await page.evaluate(async (text) => {
      const response = await fetch("/api/import?name=lists-export-2026-12-24.json", {
        method: "POST",
        headers: { "X-Lists": "1" },
        body: text,
      });
      return { status: response.status, body: await response.json() };
    }, browserExportText);
    assert.equal(secondImport.status, 200);
    assert.deepEqual(secondImport.body, {
      source: "Lists", lists: 2, tasks: 13, attachments: 0,
      notes: [
        "A JSON export holds no attachment content: 1 attachment was not imported.",
        "2 saved filters imported.",
      ],
    });
    const oldExportTextSecond = await pageApiText(page, "/api/export");
    const oldExportSecond = JSON.parse(oldExportTextSecond);
    assert.equal(oldExportSecond.lists.length, 5, "repeat import does not add derived lists again");
    assert.equal(oldExportSecond.tasks.length, 25, "repeat import updates derived copies, originals still duplicated");
    assert.equal(oldExportSecond.filters.length, 4);
    assert.deepEqual(oldExportSecond.tasks.map((task) => task.id).sort(),
      oldExportAfter.tasks.map((task) => task.id).sort(), "repeat import keeps the same original + derived IDs");
    const titlesAfterSecond = await (async () => {
      await page.reload({ waitUntil: "load" });
      await page.waitForFunction(() => [...document.querySelectorAll("#root .task .t")]
        .some((el) => el.textContent.includes("Plan weekly meals")), null, { timeout: 15000 });
      return uiTitles(page);
    })();
    assert.equal(titlesAfterSecond.filter((title) => title === "Buy paint").length, 2);
    assert.ok(titlesAfterSecond.includes("Plan meals") && titlesAfterSecond.includes("Plan weekly meals"));
    report.measurements.secondImport = {
      report: secondImport.body,
      lists: oldExportSecond.lists.length,
      tasks: oldExportSecond.tasks.length,
      filters: oldExportSecond.filters.length,
      idsStable: true,
      duplicatedOriginalsStillPresent: true,
      uiTitles: titlesAfterSecond,
    };
    console.log("PASS repeat import is idempotent on derived copies but cannot remove the duplicated originals");

    for (const request of pageRequests) {
      assert.ok(request.url.startsWith(oldClient.base), `old client touched only loopback old origin: ${request.url}`);
    }
    assert.deepEqual(pageErrors, [], "no old client page errors");
    const snapshotAfter = {
      state: hashTree(path.join(sourceSnapshotRoot, "state")),
      vault: hashTree(path.join(sourceSnapshotRoot, "vault")),
    };
    assert.deepEqual(snapshotAfter, snapshotBefore, "kept old snapshot directory stayed byte-identical");
    report.snapshot.originalUnchanged = true;

    report.verdict = {
      portableJsonLosslessForSupportedBrowserFields: true,
      oldClientShowsBrowserEditsUnderOriginalIds: false,
      inPlaceRollbackViaPortableJsonLossless: false,
      oldSnapshotRestorePreservesOldData: true,
      browserOnlyEditsPreservedOnlyInPortableJson: true,
      nativeImportCreatesDerivedIdDuplicates: true,
      nativeImportTrimsOuterNoteWhitespace: true,
      nativeImportDropsAttachmentMetadata: true,
      portableJsonCarriesAttachmentBytes: false,
      portableJsonCarriesTrash: false,
      verdict: "NOT LOSSLESS for old-client rollback via portable JSON; the JSON artifact preserves supported browser edits under original IDs, while restoring the old snapshot drops them from the active client and importing them creates remapped duplicates and native-import losses.",
    };
    report.result = "passed";
    if (reportPath) await fsp.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`VERDICT: ${report.verdict.verdict}`);
    console.log(`PASS portable JSON rollback lane: old snapshot vs browser JSON negative gates proven`);
    if (reportPath) console.log(`report: ${reportPath}`);
  } finally {
    if (browser) await browser.close();
    if (oldClient) await oldClient.stop();
    if (!keepArtifacts) {
      if (roundtripTempRoot) await fsp.rm(roundtripTempRoot, { recursive: true, force: true });
      await fsp.rm(tempRoot, { recursive: true, force: true });
    } else {
      console.log(`kept disposable artifacts: ${tempRoot}`);
      if (roundtripTempRoot) console.log(`kept roundtrip artifacts: ${roundtripTempRoot}`);
    }
  }
}

main().catch((error) => {
  console.error("TEST FAILED:", error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
