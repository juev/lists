import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { startNativePeer } from "../webdav-attachments/native.mjs";
import { readNativeState } from "./native.mjs";
import { HOME, TASK, canonicalRows, confirmWrite, findBinding, inspectAndSelect, readState, waitReady } from "./product.mjs";

const fixture = fileURLToPath(new URL("../fixtures/webdav/vault/lists/", import.meta.url));
const site = "migration";
const writes = ({ method }) => !["OPTIONS", "GET", "PROPFIND"].includes(method);
const attachmentBytes = Buffer.from(Array.from({ length: 70000 }, (_, index) => index % 251));
const prefix = (file, root) => fs.readFileSync(path.join(root, file)).subarray(0, 4).toString();

async function openAdmin(page, credentials) {
  const panel = page.locator("details.webdav-migration-panel");
  if ((await panel.getAttribute("open")) === null) await panel.locator("summary").click();
  for (const field of ["endpoint", "username", "password"]) {
    await panel.locator(`.webdav-migration-${field}`).fill(credentials[field]);
  }
  await panel.locator(".webdav-migration-inspect").click();
  await panel.and(page.locator('[data-state="previewed"], [data-state="failed"], [data-state="resumable"]')).waitFor({ timeout: 15000 });
  assert.equal(await panel.getAttribute("data-state"), "previewed", await panel.innerText());
  return panel;
}

async function startAdmin(panel, operation, next, current) {
  if (current) await panel.locator(".webdav-migration-current-passphrase").fill(current);
  await panel.locator(".webdav-migration-next-passphrase").fill(next);
  await panel.locator(".webdav-migration-confirm-passphrase").fill(next);
  await panel.locator(".webdav-migration-pause").check();
  await panel.locator(`.webdav-migration-${operation}`).click();
}

async function assertAdminCompleted(page, panel) {
  await panel.and(page.locator('[data-state="completed"], [data-state="failed"], [data-state="resumable"]')).waitFor({ timeout: 30000 });
  assert.equal(await panel.getAttribute("data-state"), "completed", await panel.innerText());
}

export async function runMigrationAcceptance(ctx) {
  const backupDriver = process.env.LISTS_BACKUP_RESTORE_BIN;
  assert.ok(backupDriver && path.isAbsolute(backupDriver), "set LISTS_BACKUP_RESTORE_BIN to the built native restore example");
  const root = path.join(ctx.davRoot, site);
  fs.cpSync(fixture, path.join(root, "lists"), { recursive: true });
  const passphrase = "disposable-browser-migration-test", nextPassphrase = `${passphrase}-rotated`;
  const digest = ctx.sha256(attachmentBytes), clearBlob = `lists/blobs/${digest.slice(0, 2)}/${digest}`;
  const endpoint = `${ctx.proxy.origin}/${site}/`, { username, password } = ctx;
  const credentials = { endpoint, username, password };
  const context = await ctx.browser.newContext();
  const page = await context.newPage();
  const bootNative = (name, passphrase) => startNativePeer({
    binary: ctx.nativeBinary, homeDir: path.join(ctx.tempRoot, name, "home"),
    dataDir: path.join(ctx.tempRoot, name, "data"), syncUrl: `${ctx.dav.base}${site}/`,
    username, password, passphrase,
  });
  let native;
  try {
    native = await bootNative("native-source");
    await native.call("sync");
    let uploaded;
    for (let i = 0; i < 3; i += 1) {
      uploaded = await native.uploadAttachment(TASK, "migration.bin", attachmentBytes, "application/octet-stream");
      if (uploaded.present) break;
      await delay(150);
      const task = await native.request(`task?id=${encodeURIComponent(TASK)}`);
      if (task.attachments?.some((entry) => entry.id === uploaded.id && entry.present)) break;
      await native.call("removeAttachment", { id: uploaded.id });
      uploaded = null;
    }
    assert.ok(uploaded?.id, "native attachment did not become locally available");
    await native.call("sync");
    await native.call("sync");
    for (let i = 0; i < 100 && !fs.existsSync(path.join(root, clearBlob)); i += 1) await delay(100);
    assert.deepEqual(fs.readFileSync(path.join(root, clearBlob)), attachmentBytes);
    const expected = (await readNativeState(native.dataDir, TASK)).rows;
    assert.ok(expected.length >= ctx.fixtureRows.length + 5);
    await native.stop();
    native = null;
    await page.goto(ctx.app.origin);
    await waitReady(page);
    await inspectAndSelect(page, ctx, endpoint);
    const bindingResult = await confirmWrite(page);
    assert.equal(bindingResult.writeError, "");
    const binding = findBinding(await readState(page));
    assert.ok(binding && (binding.format ?? 2) === 2);
    await page.locator("details.webdav-panel summary").click();
    const before = ctx.tree(root), inspectStart = ctx.proxy.events.length;
    const panel = await openAdmin(page, credentials);
    assert.ok(Object.keys(before).some((name) => name.startsWith("lists/backups/")), "original Rust did not produce a clear storage backup");
    assert.deepEqual(ctx.tree(root), before);
    assert.equal(ctx.proxy.events.slice(inspectStart).some(writes), false);
    const headerFile = path.join(root, "lists/vault.json"), originalHeader = fs.readFileSync(headerFile);
    const changedStart = ctx.proxy.events.length;
    try {
      fs.writeFileSync(headerFile, Buffer.concat([originalHeader, Buffer.from("\n")]));
      await startAdmin(panel, "migrate", passphrase);
      await panel.and(page.locator('[data-state="failed"], [data-state="resumable"]')).waitFor({ timeout: 10000 });
      assert.match(await panel.innerText(), /header changed|vault changed/i);
      assert.equal(ctx.proxy.events.slice(changedStart).some(writes), false);
    } finally {
      fs.writeFileSync(headerFile, originalHeader);
    }
    await panel.locator(".webdav-migration-inspect").click();
    await panel.and(page.locator('[data-state="previewed"]')).waitFor({ timeout: 15000 });
    const stagedPut = ctx.proxy.holdNextPut((url) => url.startsWith(`/${site}/lists/snap/`) && url.endsWith(".jsonl"));
    await startAdmin(panel, "migrate", passphrase);
    const staged = await Promise.race([stagedPut, delay(25000, null, { ref: false })]);
    assert.equal(staged?.record.status, 201, await panel.innerText());
    const stagedFile = staged.record.path.slice(`/${site}/`.length);
    assert.equal(prefix(stagedFile, root), "LSE1");
    assert.deepEqual(fs.readFileSync(headerFile), originalHeader);
    await page.reload();
    staged.abort();
    const inspectPendingStart = ctx.proxy.events.length;
    const resumeBeforeCommit = await openAdmin(page, credentials);
    assert.equal(ctx.proxy.events.slice(inspectPendingStart).some(writes), false, "inspection before resuming a staged vault must remain read-only");
    const held = ctx.proxy.holdNextPut(`/${site}/lists/vault.json`);
    await startAdmin(resumeBeforeCommit, "migrate", passphrase);
    const interruption = await Promise.race([held, delay(25000, null, { ref: false })]);
    assert.ok(interruption?.record, await panel.innerText());
    assert.ok([200, 204].includes(interruption.record.status));
    await page.reload();
    interruption.abort();
    const pendingStart = ctx.proxy.events.length;
    const blocked = await page.evaluate(async ({ credentials, vaultId, listId }) => {
      const { syncWebdavList } = await import("./webdav-run.mjs");
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open("lists-offline");
        request.onsuccess = () => resolve(request.result);
        request.onerror = reject;
      });
      try { await syncWebdavList(db, { ...credentials, vaultId, listId }); return null; }
      catch (error) { return error.code; }
      finally { db.close(); }
    }, { credentials, vaultId: binding.vaultId, listId: HOME });
    assert.equal(blocked, "migration-pending");
    assert.equal(ctx.proxy.events.slice(pendingStart).some(writes), false, "a normal sync must not write during recovery");
    const resumed = await openAdmin(page, credentials);
    await startAdmin(resumed, "migrate", passphrase);
    await assertAdminCompleted(page, resumed);
    const repinned = findBinding(await readState(page));
    assert.deepEqual([repinned.format, repinned.listId, repinned.vaultId], [4, binding.listId, binding.vaultId]);
    const afterMigration = ctx.tree(root);
    for (const file of Object.keys(before).filter((file) => file !== "lists/vault.json")) {
      assert.equal(afterMigration[file], undefined, `old clear file remains: ${file}`);
    }
    const snapshot = Object.keys(afterMigration).find((name) => /^lists\/snap\/.+\.jsonl$/.test(name));
    assert.ok(snapshot, "native snapshot not found");
    assert.equal(prefix(snapshot, root), "LSE1");
    assert.ok(Object.keys(afterMigration).some((name) => name.startsWith("lists/blobs/") && prefix(name, root) === "LSE1"));
    const drop = ctx.proxy.dropNextPut(`/${site}/lists/vault.json`);
    await resumed.locator(".webdav-migration-inspect").click();
    await resumed.and(page.locator('[data-state="previewed"]')).waitFor({ timeout: 15000 });
    await startAdmin(resumed, "rotate", nextPassphrase, passphrase);
    await assertAdminCompleted(page, resumed);
    assert.equal((await drop).record.dropped, true);
    const afterRotation = ctx.tree(root);
    assert.notEqual(afterRotation["lists/vault.json"], afterMigration["lists/vault.json"]);
    assert.deepEqual({ ...afterRotation, "lists/vault.json": afterMigration["lists/vault.json"] }, afterMigration);
    const read = async (phrase) => page.evaluate(async (options) => {
      const { readWebdavInventory } = await import("./webdav-read.mjs");
      try { return (await readWebdavInventory(options)).registers.size; }
      catch (error) { return error.code; }
    }, { endpoint, username, password, passphrase: phrase });
    assert.equal(await read(passphrase), "wrong-passphrase");
    assert.equal(await read(nextPassphrase), expected.length);
    await resumed.locator("summary").click();
    const repinStart = ctx.proxy.events.length;
    await inspectAndSelect(page, { ...ctx, passphrase: nextPassphrase }, endpoint);
    await page.getByRole("button", { name: "Verify changed passphrase for this binding" }).click();
    await page.locator(".webdav-repin-result").filter({ hasText: "No remote writes were made" }).waitFor({ timeout: 20000 });
    const rotatedBinding = findBinding(await readState(page));
    assert.equal(rotatedBinding.listId, binding.listId);
    assert.notEqual(rotatedBinding.headerFingerprint, repinned.headerFingerprint);
    assert.equal((await confirmWrite(page)).writeError, "");
    assert.equal(ctx.proxy.events.slice(repinStart).some(writes), false, "local re-pin and idle sync must not change the rotated vault");
    native = await bootNative("native-migrated", nextPassphrase);
    await native.call("sync");
    const rows = (await readNativeState(native.dataDir, TASK)).rows;
    assert.deepEqual(canonicalRows(rows), canonicalRows(expected));
    assert.deepEqual(await native.downloadAttachment(TASK, uploaded.id), attachmentBytes);
    const encryptedBackup = Object.keys(ctx.tree(root)).find((name) => name.startsWith("lists/backups/"));
    assert.ok(encryptedBackup && prefix(encryptedBackup, root) === "LSE1", "native encrypted backup missing");
    await native.stop();
    native = null;
    const restoredDir = path.join(ctx.tempRoot, "restored-backup");
    execFileSync(backupDriver, [restoredDir, `${ctx.dav.base}${site}/`], {
      cwd: ctx.tempRoot, timeout: 20000, env: { PATH: process.env.PATH, TMPDIR: ctx.tempRoot,
        LISTS_SYNC_USER: username, LISTS_SYNC_PASSWORD: password, LISTS_SYNC_PASSPHRASE: nextPassphrase },
    });
    const restored = (await readNativeState(restoredDir, TASK)).rows;
    assert.deepEqual(canonicalRows(restored), canonicalRows(expected));
    console.log(`PASS real ${ctx.browser.browserType().name()} migration resume + rotation with lost response -> original Rust: ${rows.length} exact registers, attachment and native restore from encrypted backup; rotation changed only vault.json`);
  } finally {
    await native?.stop();
    await context.close();
  }
}
