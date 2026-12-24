// Manual browser return acceptance lane (WW6-WW7): real Chromium imports the Rust
// Lists v0.8.10 export of a disposable format-2 WebDAV vault, edits offline and
// creates a task; Rust makes a concurrent same-field edit. Preview is read-only
// and shows safe updates, the conflict, created task and skipped attached edit.
// Selected rows append conditionally with exact readback; Rust consumes them,
// keeps its conflict and all other registers (attachments, Trash, blob bytes),
// and shows original and browser IDs in its old UI. Repeat preview and stale
// rejection follow. Lost response is covered by tests/browser-return-run.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unlockSealedVault } from "../../webdav-seal.mjs";
import { startNativePeer } from "../webdav-attachments/native.mjs";
import { readNativeState } from "./native.mjs";
import { HOME, OLD_NOTES, OLD_TITLE, ProductRedError, TASK, assertNoSecret, canonicalRows, openApp, readState, waitReady } from "./product.mjs";

const FIXTURE = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".."), "tests", "fixtures", "webdav");
const SEALED_FIXTURE = `${FIXTURE}-encrypted`;
const D_TASK_ID = "01a2a4ce-fed5-72f1-8956-89b9f0c1b23f", OLD_D_NOTES = "Amount is on the meter reading card.";
const B_TASK_ID = "01a2a4ce-fec3-734c-b179-bcae32ff6c75", B_TITLE = "Renew car insurance";
const TRASH_TASK_ID = "01a2a4ce-febd-7589-957b-4dc3b2b3cf37", TRASH_TITLE = "Temporary task to delete";
const BROWSER_TITLE = "Return browser title «521» — Ω", BROWSER_NOTES = "Return notes from offline browser «521»\nsecond line";
const NATIVE_TITLE = "Native divergent title 521", NATIVE_D_NOTES = "Native stale notes 521";
const DESELECTED_NOTES = "Browser deselect notes 521", SKIP_TITLE = "Browser edit on attached task";
const CREATE_TITLE = "Browser-only returned task 521", ATTACHMENT_NAME = "return-proof.bin", ATTACHMENT_MIME = "application/octet-stream";
const ATTACHMENT_BYTES = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 37 + 11) & 0xff));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, LOG_RE = /^lists\/log\/[0-9a-f]{12}-\d{10}\.jsonl$/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rowKey = (row) => `${row[0]}\u0000${row[1]}\u0000${row[2]}`;
const findRow = (rows, id, field) => rows.find((r) => r[0] === "task" && r[1] === id && r[2] === field) ?? null;
const fixtureTree = (m) => Object.fromEntries(m.files.filter((r) => r.path.startsWith("vault/")).map((r) => [r.path.slice(6), `${r.size}:${r.sha256}`]));

async function readStores(page) {
  return page.evaluate(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open("lists-offline");
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error || new Error("IndexedDB open failed")); });
    try {
      const stores = {};
      for (const name of [...db.objectStoreNames].sort()) stores[name] = await new Promise((res, rej) => {
        const r = db.transaction(name).objectStore(name).getAll();
        r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error || new Error(`read ${name} failed`));
      });
      return stores;
    } finally { db.close(); }
  });
}

async function createWorld(ctx, scenario, root, encrypted) {
  const { dav, tempRoot, username, password, nativeBinary } = ctx;
  const fixture = encrypted ? SEALED_FIXTURE : FIXTURE;
  const manifest = encrypted ? JSON.parse(fs.readFileSync(path.join(fixture, "manifest.json"))) : ctx.manifest;
  const { passphrase } = manifest;
  fs.mkdirSync(root, { recursive: true });
  fs.cpSync(path.join(fixture, "vault", "lists"), path.join(root, "lists"), { recursive: true });
  assert.deepEqual(ctx.tree(root), fixtureTree(manifest), `fixture copy ${scenario}`);
  let seal;
  if (passphrase) {
    const header = JSON.parse(fs.readFileSync(path.join(root, "lists/vault.json")));
    assert.equal(header.format, 4);
    seal = await unlockSealedVault(passphrase, header.vault, header);
  }
  const work = path.join(tempRoot, `native-${scenario}`), native = await startNativePeer({ binary: nativeBinary,
    homeDir: path.join(work, "home"), dataDir: path.join(work, "data"), syncUrl: `${dav.base}${scenario}/`, username, password, passphrase });
  try {
    const pull = await native.call("sync");
    assert.ok(pull.pulled > 0, `native pull ${scenario}: ${JSON.stringify(pull)}`);
    let uploaded = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      uploaded = await native.uploadAttachment(B_TASK_ID, ATTACHMENT_NAME, ATTACHMENT_BYTES, ATTACHMENT_MIME);
      assert.deepEqual([uploaded.name, uploaded.size, uploaded.mime], [ATTACHMENT_NAME, ATTACHMENT_BYTES.length, ATTACHMENT_MIME]);
      assert.ok(uploaded.id);
      if (uploaded.present === true) break;
      await sleep(150);
      const view = await native.request(`task?id=${encodeURIComponent(B_TASK_ID)}`);
      if (view.attachments?.some((e) => e.id === uploaded.id && e.present === true)) { uploaded.present = true; break; }
      await native.call("removeAttachment", { id: uploaded.id });
      assert.equal((await native.request(`task?id=${encodeURIComponent(B_TASK_ID)}`)).attachments?.some((e) => e.id === uploaded.id), false);
    }
    assert.equal(uploaded?.present, true, `native upload ${scenario}: ${JSON.stringify(uploaded)}`);
    const push = await native.call("sync");
    assert.ok(push.pushed > 0, `native push ${scenario}: ${JSON.stringify(push)}`);
    const digest = ctx.sha256(ATTACHMENT_BYTES), logical = `lists/blobs/${digest.slice(0, 2)}/${digest}`;
    const blobPath = path.join(root, seal ? await seal.physicalPath(logical) : logical);
    const blobSize = seal ? seal.sealedLength(ATTACHMENT_BYTES.length) : ATTACHMENT_BYTES.length;
    for (let i = 0; i < 150 && !(fs.existsSync(blobPath) && fs.statSync(blobPath).size === blobSize); i += 1) await sleep(100);
    const blobWire = fs.readFileSync(blobPath);
    const blob = seal ? seal.open(logical, blobWire) : blobWire;
    assert.deepEqual(Buffer.from(blob), ATTACHMENT_BYTES, `${scenario}: attachment bytes`);
    if (seal) assert.equal(fs.existsSync(path.join(root, logical)), false, "Rust did not expose the clear hash path");
    const rows = (await readNativeState(native.dataDir, TASK)).rows;
    assert.equal(rows.filter((r) => r[0] === "attachment" && r[1] === uploaded.id).length, 5, `${scenario}: five attachment rows`);
    assert.ok(rows.some((r) => r[0] === "task" && r[1] === TRASH_TASK_ID && r[2] === "deleted" && r[3] === true), `${scenario}: Trash row`);
    const baseline = await native.request("export");
    assert.deepEqual([baseline.format, baseline.version], ["lists", 1]);
    assert.ok(baseline.lists.some((l) => l.id === HOME) && [TASK, D_TASK_ID].every((id) => baseline.tasks.some((t) => t.id === id)), `${scenario}: baseline`);
    assert.ok(baseline.tasks.find((t) => t.id === B_TASK_ID)?.attachments?.some((a) => a.name === ATTACHMENT_NAME
      && a.sha256 === digest && a.size === ATTACHMENT_BYTES.length && a.mime === ATTACHMENT_MIME), `${scenario}: B attachment metadata`);
    assert.equal(baseline.tasks.some((t) => t.id === TRASH_TASK_ID), false, `${scenario}: export excludes Trash`);
    return { native, uploaded, digest, blobPath, blobWire, seal, passphrase, baseline, tree: ctx.tree(root) };
  } catch (error) { await native.stop(); throw error; }
}

async function openTrial(browser, appOrigin, baseline) {
  const context = await browser.newContext(), { page, errors } = await openApp(context, appOrigin);
  await page.locator("#import-file").setInputFiles({ name: "native-baseline.json", mimeType: "application/json",
    buffer: Buffer.from(`${JSON.stringify(baseline, null, 2)}\n`, "utf8") });
  await page.waitForFunction(() => { const s = document.querySelector("#import-status");
    return Boolean(s?.classList.contains("ok") && s.textContent.includes("Imported from native-baseline.json")); }, null, { timeout: 15000 });
  const imported = await readStores(page), meta = imported.imports.find((e) => e.id === "latest");
  assert.ok(imported.tasks.some((t) => t.id === TASK) && meta?.returnBase, "browser import saved task A and return baseline");
  assert.deepEqual([meta.returnBase.lists, meta.returnBase.tasks], [baseline.lists, baseline.tasks]);
  return { context, page, errors };
}

async function editPortableTask(page, taskId, { title, notes } = {}) {
  const article = page.locator(`article.task[data-task-id="${taskId}"]`);
  await article.waitFor({ state: "visible", timeout: 10000 });
  await article.locator("button.edit-btn").click();
  const form = page.locator(`article.task[data-task-id="${taskId}"] form.edit-form`);
  await form.waitFor({ state: "visible", timeout: 5000 });
  if (title !== undefined) await form.locator('input[name="title"]').fill(title);
  if (notes !== undefined) await form.locator('textarea[name="notes"]').fill(notes);
  await form.locator('button[type="submit"]').click();
  try { await form.waitFor({ state: "detached", timeout: 10000 }); } catch {
    throw new Error(`Portable edit did not finish for ${taskId}: ${(await form.locator(".form-error").textContent({ timeout: 100 }).catch(() => "")).trim()}`);
  }
  const task = (await readStores(page)).tasks.find((e) => e.id === taskId);
  assert.ok(task, `edited portable task ${taskId} exists`);
  if (title !== undefined) assert.equal(task.title, title);
  if (notes !== undefined) assert.equal(task.notes, notes);
}

async function addPortableTask(page, title, listId) {
  const before = await readStores(page);
  await page.locator("#new-task").fill(title);
  await page.locator("#add-button").click();
  await page.waitForFunction((wanted) => [...document.querySelectorAll("#tasks .task .title-text")].some((el) => el.textContent === wanted), title, { timeout: 10000 });
  let after = await readStores(page);
  for (let i = 0; i < 50 && after.tasks.length <= before.tasks.length; i += 1) { await sleep(50); after = await readStores(page); }
  const added = after.tasks.filter((task) => !before.tasks.some((e) => e.id === task.id));
  assert.equal(added.length, 1, `adding ${title} must create one browser task`);
  assert.match(added[0].id, UUID_RE, "browser-only task has a UUID");
  assert.deepEqual([added[0].title, added[0].list, added[0].parent, added[0].attachments], [title, listId, null, []]);
  return added[0];
}

async function panelInfo(page) {
  return page.evaluate(() => {
    const root = document.querySelector("#browser-return");
    if (!root) return null;
    const text = (s) => (root.querySelector(s)?.textContent ?? "").trim();
    return { status: text('[role="status"]'), previewDisabled: root.querySelector('form button[type="submit"]')?.disabled ?? null,
      applyDisabled: root.querySelector('form button[type="button"]')?.disabled ?? null,
      options: [...root.querySelectorAll('select[name="listId"] option')].map((o) => ({ value: o.value, text: o.textContent })),
      rows: [...root.querySelectorAll('ul[aria-label="Return preview"] li')].map((li) => {
        const input = li.querySelector('input[type="checkbox"]');
        return { kind: li.dataset.kind, taskId: li.dataset.taskId, field: li.dataset.field ?? null,
          checkbox: Boolean(input), checked: Boolean(input?.checked), value: input?.value ?? null }; }) };
  });
}

async function assertReturnPanelWired(page) {
  const details = page.locator("#browser-return");
  await details.waitFor({ state: "visible", timeout: 10000 });
  if (!(await details.evaluate((el) => el.open))) await details.locator(":scope > summary").click();
  await page.waitForFunction(() => {
    const root = document.querySelector("#browser-return");
    const status = (root?.querySelector('[role="status"]')?.textContent ?? "").trim();
    return (root?.querySelector('select[name="listId"]')?.options?.length ?? 0) >= 2
      || status.includes("unavailable") || status.includes("No original baseline");
  }, null, { timeout: 20000 });
  const info = await panelInfo(page);
  if (!info || info.status.includes("unavailable") || info.options.length < 2 || info.previewDisabled) {
    throw new ProductRedError("return-panel-not-wired", "Actual app does not expose a working #browser-return panel.", info);
  }
  return info;
}

async function fillReturnForm(page, { endpoint, username, password, passphrase, listId }) {
  const panel = page.locator("#browser-return");
  await panel.locator('input[name="endpoint"]').fill(endpoint);
  await panel.locator('input[name="username"]').fill(username);
  await panel.locator('input[name="password"]').fill(password);
  if (passphrase) await panel.locator('input[name="passphrase"]').fill(passphrase);
  await panel.locator('select[name="listId"]').selectOption(listId);
  await page.waitForFunction(() => { const b = document.querySelector('#browser-return form button[type="submit"]'), s = document.querySelector('#browser-return select[name="listId"]');
    return Boolean(b && !b.disabled && s?.value); }, null, { timeout: 10000 });
}

async function openAttachmentPanel(page, form) {
  const panel = page.locator("details.webdav-attachment-panel");
  await panel.locator("summary").click();
  for (const field of ["endpoint", "username", "password", "passphrase"]) {
    await panel.locator(`.webdav-attachment-${field}`).fill(form[field]);
  }
  await panel.locator(".webdav-attachment-inspect").click();
  await panel.locator("select.webdav-attachment-list").selectOption(HOME);
  return panel;
}

async function verifySealedAttachment(page, ctx, form, world, scenario, root) {
  const before = ctx.tree(root), start = ctx.proxy.events.length;
  const panel = await openAttachmentPanel(page, form);
  const remote = panel.locator(`li.webdav-attachment-item[data-attachment-id="${world.uploaded.id}"]`);
  await remote.locator(".webdav-attachment-download").click();
  const local = panel.locator(`li.webdav-attachment-local-item[data-attachment-id="${world.uploaded.id}"]`);
  await local.waitFor({ state: "visible", timeout: 15000 });
  const downloadPromise = page.waitForEvent("download");
  await local.locator(".webdav-attachment-save").click();
  const download = await downloadPromise;
  assert.deepEqual(fs.readFileSync(await download.path()), ATTACHMENT_BYTES);
  const relative = path.relative(root, world.blobPath);
  assert.ok(ctx.proxy.events.slice(start).some(({ method, path, status }) =>
    method === "GET" && path === `/${scenario}/${relative}` && status === 200), "GET must use the hidden blob path");
  readOnlyEvents(ctx.proxy.events.slice(start), scenario, "sealed attachment download");
  assert.deepEqual(ctx.tree(root), before, "attachment download must not write to WebDAV");
  await panel.locator("summary").click();
}

async function verifyBrowserUpload(page, ctx, form, world, scenario, root, task) {
  await world.native.stop();
  const filename = "browser-to-rust.bin", bytes = Buffer.alloc(65791, 41);
  const chooseFile = async () => {
    const panel = await openAttachmentPanel(page, form);
    await panel.locator(".webdav-attachment-task").selectOption(task);
    await panel.locator(".webdav-attachment-file").setInputFiles({ name: filename, mimeType: "application/octet-stream", buffer: bytes });
    return panel;
  };
  const panel = await chooseFile();
  const start = ctx.proxy.events.length;
  await panel.locator(".webdav-attachment-preview").click();
  await panel.locator(".webdav-attachment-preview-summary").waitFor({ state: "visible" });
  readOnlyEvents(ctx.proxy.events.slice(start), scenario, "sealed upload preview");
  const dropped = ctx.proxy.dropNextPut((rel) => rel.startsWith(`/${scenario}/lists/log/`));
  await panel.locator(".webdav-attachment-confirm").click();
  await page.waitForFunction(() => {
    const button = document.querySelector(".webdav-attachment-confirm");
    const error = document.querySelector(".webdav-attachment-create-error")?.textContent;
    const status = document.querySelector(".webdav-attachment-create-status")?.textContent;
    return Boolean(error || (status && !button?.disabled));
  }, null, { timeout: 20000 });
  assert.match(await panel.locator(".webdav-attachment-create-status").textContent(), /^Upload is uncertain:/,
    await panel.locator(".webdav-attachment-create-error").textContent());
  assert.equal((await dropped).record.dropped, true);
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
  const reopened = await chooseFile();
  const resumeStart = ctx.proxy.events.length;
  await reopened.locator(".webdav-attachment-preview").click();
  await reopened.locator(".webdav-attachment-confirm").click();
  await reopened.getByText(`Attachment ${filename} is already attached to the task.`, { exact: true }).waitFor({ state: "visible", timeout: 20000 });
  noPutSince(ctx, scenario, resumeStart, "verified retained attachment metadata");
  const attempts = ctx.proxy.events.slice(start).filter(({ method }) => method === "PUT");
  assert.ok(attempts.every(({ ifNoneMatch, bodyLength }) => ifNoneMatch === "*" && bodyLength > 39));
  const puts = attempts.filter(({ status }) => status === 201);
  assert.equal(puts.length, 2, "exactly one blob and one metadata journal must be written");
  assert.ok(puts[0].path.startsWith(`/${scenario}/lists/blobs/`));
  assert.ok(puts[1].path.startsWith(`/${scenario}/lists/log/`));
  for (const put of puts) {
    assert.equal(put.ifNoneMatch, "*");
    const wire = fs.readFileSync(path.join(root, put.path.slice(scenario.length + 2)));
    assert.equal(wire.subarray(0, 4).toString(), "LSE1");
    assert.equal(wire.includes(filename), false);
  }
  await panel.locator("summary").click();
  const peer = path.join(ctx.tempRoot, "native-browser-attachment");
  const native = await startNativePeer({ binary: ctx.nativeBinary, homeDir: path.join(peer, "home"),
    dataDir: path.join(peer, "data"), syncUrl: `${ctx.dav.base}${scenario}/`, username: ctx.username,
    password: ctx.password, passphrase: form.passphrase });
  try {
    await native.call("sync");
    const view = await native.request(`task?id=${encodeURIComponent(task)}`);
    const uploaded = view.attachments?.find(({ name }) => name === filename);
    assert.ok(uploaded?.id && uploaded.size === bytes.length, JSON.stringify(view.attachments));
    assert.deepEqual(await native.downloadAttachment(task, uploaded.id), bytes);
    return { id: uploaded.id, bytes: bytes.length, putCount: puts.length, verifiedAfterLostResponse: true };
  } finally {
    await native.stop();
  }
}

async function waitPanelIdle(page, busy) {
  await page.waitForFunction((pending) => {
    const root = document.querySelector("#browser-return");
    const status = (root?.querySelector('[role="status"]')?.textContent ?? "").trim(), button = root?.querySelector('form button[type="submit"]');
    return Boolean(button && !button.disabled && status && status !== pending);
  }, busy, { timeout: 30000 });
}

async function previewReturn(page) {
  await page.locator('#browser-return form button[type="submit"]').click();
  await waitPanelIdle(page, "Reading browser and original Lists data…");
  const info = await panelInfo(page);
  assert.ok(info.status.startsWith("Preview only.") || info.status.startsWith("No browser changes"), `Preview return failed: ${info.status}`);
  return info;
}

async function applyReturn(page) {
  await page.locator('#browser-return form button[type="button"]').click();
  await waitPanelIdle(page, "Rechecking the preview before writing…");
  return panelInfo(page);
}

async function selectPreviewRow(page, { kind, taskId, field = null }) {
  const base = `#browser-return ul[aria-label="Return preview"] li[data-kind="${kind}"][data-task-id="${taskId}"]`;
  const selector = field ? `${base}[data-field="${field}"]` : base;
  assert.equal(await page.locator(selector).count(), 1, `expected one preview row ${kind} ${taskId}`);
  const checkbox = page.locator(`${selector} input[type="checkbox"]`);
  assert.equal(await checkbox.count(), 1, `preview row checkbox: ${selector}`);
  await checkbox.check();
  await page.waitForFunction((rowSelector) => { const input = document.querySelector(`${rowSelector} input[type="checkbox"]`);
    const apply = document.querySelector('#browser-return form button[type="button"]'); return Boolean(input?.checked && apply && !apply.disabled); }, selector, { timeout: 5000 });
}

const findPreviewRow = (rows, kind, taskId, field = null) => rows.find((r) => r.kind === kind && r.taskId === taskId
  && (field === null || r.field === field)) ?? null;
const previewRow = (rows, kind, taskId, field = null) => {
  const row = findPreviewRow(rows, kind, taskId, field);
  assert.ok(row, `preview lacks ${kind} ${taskId} ${field ?? ""}: ${JSON.stringify(rows)}`);
  return row;
};

function readOnlyEvents(events, scenario, label) {
  const records = events.filter((e) => e.path.startsWith(`/${scenario}/`));
  assert.ok(records.length >= 1, `${label}: preview must read the vault`);
  for (const e of records) assert.ok(["GET", "PROPFIND", "OPTIONS"].includes(e.method), `${label}: unexpected preview method ${e.method} ${e.path}`);
  return records;
}

function noPutSince(ctx, scenario, start, label) {
  const puts = ctx.proxy.events.slice(start).filter((e) => e.method === "PUT" && e.path.startsWith(`/${scenario}/`));
  assert.equal(puts.length, 0, `${label}: unexpected PUT ${JSON.stringify(puts)}`);
}

function onlyLogAdditions(before, after, label) {
  const keys = (o) => Object.keys(o).sort();
  const added = keys(after).filter((k) => !(k in before)), changed = keys(after).filter((k) => k in before && before[k] !== after[k]);
  const removed = keys(before).filter((k) => !(k in after));
  assert.deepEqual([changed, removed], [[], []], `${label}: vault tree changed/removed`);
  assert.ok(added.length >= 1, `${label}: expected at least one appended journal file`);
  for (const relative of added) assert.match(relative, LOG_RE, `${label}: unexpected added file ${relative}`);
  return added;
}

function parseJournal(bytes, label) {
  const text = bytes.toString("utf8"), lines = text.slice(0, -1).split("\n");
  assert.ok(text.endsWith("\n") && lines.length >= 2, `${label}: LF header+changes`);
  const header = JSON.parse(lines[0]);
  assert.deepEqual([lines[0], header.v], [JSON.stringify(header), 2], `${label}: canonical v2 header`);
  assert.match(header.device, /^[0-9a-f]{12}$/, `${label}: device id`);
  assert.ok(Number.isInteger(header.seq) && header.seq >= 1, `${label}: seq`);
  const changes = lines.slice(1).map((line, i) => {
    const change = JSON.parse(line);
    assert.equal(line, JSON.stringify(change), `${label}: canonical change ${i}`);
    return change;
  });
  assert.equal(header.count, changes.length, `${label}: journal count`);
  return { header, changes };
}

function assertPutTransport(ctx, { scenario, root, added, start, appOrigin, label, lost = false }) {
  const puts = ctx.proxy.events.slice(start).filter((e) => e.method === "PUT" && e.path.startsWith(`/${scenario}/`));
  assert.equal(puts.length, added.length, `${label}: one conditional PUT per journal`);
  for (const relative of added) {
    const expectedPath = `/${scenario}/${relative}`, matches = puts.filter((e) => e.path === expectedPath);
    assert.equal(matches.length, 1, `${label}: one PUT for ${relative}`);
    const put = matches[0], disk = fs.readFileSync(path.join(root, relative));
    assert.deepEqual([put.status, put.delivered, put.dropped, put.held, put.origin, put.ifNoneMatch, put.contentType, put.authorization],
      [201, !lost, lost, false, appOrigin, "*", "application/octet-stream", true], `${label}: ${relative} conditional PUT`);
    assert.deepEqual([put.bodyLength, put.bodySha256], [disk.length, ctx.sha256(disk)], `${label}: ${relative} PUT bytes`);
    const idx = ctx.proxy.events.indexOf(put);
    assert.ok(ctx.proxy.events.slice(idx + 1).some((e) => e.method === "GET" && e.path === expectedPath && e.status === 200
      && e.delivered && e.origin === appOrigin), `${label}: ${relative} exact fresh readback`);
  }
  return puts;
}

async function openOldTask(page, label, editable = true) {
  await page.waitForFunction((wanted) => [...document.querySelectorAll("#tasks .task")].some((el) => el.querySelector(".title .t")?.textContent === wanted), label, { timeout: 15000 });
  await page.evaluate((wanted) => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    [...document.querySelectorAll("#tasks .task")].find((el) => el.querySelector(".title .t")?.textContent === wanted).querySelector(".row").click();
  }, label);
  if (editable) await page.waitForFunction((wanted) => [...document.querySelectorAll("#tasks .task.open input.name")].some((input) => input.value === wanted), label, { timeout: 10000 });
}

async function clickOldNav(page, label) {
  await page.evaluate((wanted) => [...document.querySelectorAll("#side button.nav")]
    .find((el) => [...el.querySelectorAll("span")].some((span) => span.textContent === wanted)).click(), label);
  await page.waitForFunction((wanted) => [...document.querySelectorAll("#side button.nav")]
    .some((b) => [...b.querySelectorAll("span")].some((s) => s.textContent === wanted)), label, { timeout: 15000 });
}

async function verifyOldRustUi(browser, native, { nativeTitle, browserNotes, createdTitle }) {
  const context = await browser.newContext(), page = await context.newPage(), errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  try {
    const oldOrigin = `http://127.0.0.1:${native.port}`;
    await page.goto(`${oldOrigin}/`, { waitUntil: "load" });
    await page.waitForSelector("#login input[type=password]", { timeout: 15000 });
    await page.fill("#login input[type=password]", native.webPassword);
    await page.click("#login button");
    await page.waitForSelector("#side", { timeout: 15000 });
    await clickOldNav(page, "Home");
    await page.waitForFunction((wanted) => [...document.querySelectorAll("#tasks .task .title .t")].some((el) => el.textContent === wanted), nativeTitle, { timeout: 15000 });
    const homeTitles = await page.evaluate(() => [...document.querySelectorAll("#tasks .task .title .t")].map((el) => el.textContent));
    assert.ok(homeTitles.includes(nativeTitle) && homeTitles.includes(createdTitle), `old UI tasks: ${JSON.stringify(homeTitles)}`);
    await openOldTask(page, nativeTitle);
    assert.equal(await page.locator("#tasks .task.open input.name").inputValue(), nativeTitle, "old UI conflicting title");
    await page.locator("#tasks .task.open .md[role='textbox']").first().click();
    await page.waitForFunction((wanted) => [...document.querySelectorAll("#tasks .task.open textarea")].some((a) => a.value === wanted), browserNotes, { timeout: 5000 });
    assert.equal(await page.locator("#tasks .task.open textarea").first().inputValue(), browserNotes, "old UI returned notes under original ID");
    const summary = await page.evaluate((wanted) => [...document.querySelectorAll("#tasks .task")]
      .find((el) => el.querySelector(".title .t")?.textContent === wanted)?.textContent ?? "", B_TITLE);
    assert.ok(summary.includes("📎 1"), `old UI attachment marker missing: ${summary}`);
    await openOldTask(page, createdTitle);
    const createdOpenValues = await page.evaluate(() => [...document.querySelectorAll("#tasks .task.open input.name")].map((input) => input.value));
    assert.ok(createdOpenValues.includes(createdTitle), `old UI browser-created task UUID: ${JSON.stringify(createdOpenValues)}`);
    await clickOldNav(page, "Trash");
    await page.waitForFunction((wanted) => [...document.querySelectorAll("#tasks .task .title .t")].some((el) => el.textContent === wanted), TRASH_TITLE, { timeout: 15000 });
    await openOldTask(page, TRASH_TITLE, false);
    await page.waitForFunction(() => [...document.querySelectorAll("#tasks .task.open button")].some((b) => b.textContent.trim() === "Restore"), null, { timeout: 10000 });
    assert.equal(await page.locator("#tasks .task.open input.name").count(), 0, "old UI Trash task non-editable");
    assert.deepEqual(errors, [], "no page errors in old Rust UI");
    return { oldOrigin, homeTaskCount: homeTitles.length, title: nativeTitle, notes: browserNotes, createdTitle, trashTitle: TRASH_TITLE };
  } finally { await context.close(); }
}

function validateMainChanges(root, added, createdId, seal) {
  const changes = added.flatMap((rel) => {
    const wire = fs.readFileSync(path.join(root, rel));
    if (seal) {
      assert.equal(wire.subarray(0, 4).toString(), "LSE1");
      assert.ok(!wire.includes(BROWSER_NOTES), "encrypted PUT contained plaintext");
    }
    return parseJournal(Buffer.from(seal ? seal.open(rel, wire) : wire), `return ${rel}`).changes;
  });
  assert.ok(changes.length >= 2, "selected apply must append at least two registers");
  const taskA = changes.filter((c) => c.k === "task" && c.i === TASK);
  assert.deepEqual(taskA.map((c) => [c.f, c.v]), [["notes", BROWSER_NOTES]], `task A must only append selected notes: ${JSON.stringify(taskA)}`);
  assert.ok(typeof taskA[0].t === "string" && taskA[0].t.length > 0);
  const created = changes.filter((c) => c.k === "task" && c.i === createdId);
  assert.ok(created.length >= 2, `browser-created registers: ${JSON.stringify(created)}`);
  const fields = new Map(created.map((c) => [c.f, c.v]));
  assert.deepEqual([fields.get("title"), fields.get("list")], [CREATE_TITLE, HOME]);
  for (const c of created) {
    assert.ok(["title", "list", "notes", "pos"].includes(c.f), `unexpected created field ${c.f}`);
    if (c.f === "notes") assert.equal(c.v, "");
    if (c.f === "pos") assert.equal(typeof c.v, "string");
  }
  for (const c of changes) {
    assert.equal(c.k, "task", `return must not write non-task: ${JSON.stringify(c)}`);
    assert.ok([TASK, createdId].includes(c.i), `return wrote unselected task: ${JSON.stringify(c)}`);
  }
  return { changes, journals: added };
}

function assertNativeRows(beforeRows, afterRows, createdId, uploadedId) {
  const titleBefore = findRow(beforeRows, TASK, "title"), notesBefore = findRow(beforeRows, TASK, "notes");
  const titleAfter = findRow(afterRows, TASK, "title"), notesAfter = findRow(afterRows, TASK, "notes");
  assert.ok(titleBefore && notesBefore && titleAfter && notesAfter);
  assert.deepEqual([titleAfter[3], titleAfter[4]], [NATIVE_TITLE, titleBefore[4]], "native conflicting title and stamp must remain");
  assert.equal(notesAfter[3], BROWSER_NOTES, "selected browser notes must apply");
  assert.notEqual(notesAfter[4], notesBefore[4], "returned notes must carry a new stamp");
  assert.equal(findRow(afterRows, D_TASK_ID, "notes")?.[3], OLD_D_NOTES, "deselected D unchanged");
  assert.equal(findRow(afterRows, B_TASK_ID, "title")?.[3], B_TITLE, "skipped attached B unchanged");
  const ignored = (r) => r[0] === "task" && (r[1] === createdId || (r[1] === TASK && ["title", "notes"].includes(r[2])));
  assert.deepEqual(canonicalRows(afterRows.filter((r) => !ignored(r))), canonicalRows(beforeRows.filter((r) => !ignored(r))),
    "every other native register (attachments, Trash, D, B, lists, filters) exact unchanged");
  const beforeKeys = new Set(beforeRows.map(rowKey)), createdRows = afterRows.filter((r) => r[0] === "task" && r[1] === createdId);
  assert.ok(createdRows.length >= 2, "browser-created task registers exist in native DB");
  assert.ok(createdRows.some((r) => r[2] === "title" && r[3] === CREATE_TITLE) && createdRows.some((r) => r[2] === "list" && r[3] === HOME));
  assert.ok(createdRows.every((r) => !r[2].startsWith("tag:") && !["deleted", "purged", "parent", "attachments"].includes(r[2])), "created task simple");
  assert.ok(createdRows.some((r) => !beforeKeys.has(rowKey(r))));
  const attachmentRows = afterRows.filter((r) => r[0] === "attachment" && r[1] === uploadedId), trashRows = afterRows.filter((r) => r[0] === "task" && r[1] === TRASH_TASK_ID);
  assert.equal(attachmentRows.length, 5, "uploaded attachment metadata rows unchanged");
  assert.ok(trashRows.some((r) => r[2] === "deleted" && r[3] === true) && !trashRows.some((r) => r[2] === "purged" && r[3] === true), "Trash preserved not purged");
  assert.equal(afterRows.length, beforeRows.length + createdRows.length, "only created-task registers added");
  assert.deepEqual(afterRows.filter((r) => r[0] === "task" && !beforeKeys.has(rowKey(r)) && r[1] !== createdId && r[1] !== TASK), [], "no unexpected new task IDs");
  return { titleAfter, notesAfter, createdRows, attachmentRows, trashRows };
}

export async function runReturnAcceptance(ctx, encrypted) {
  const scenario = encrypted ? "return-sealed" : "return", root = path.join(ctx.davRoot, scenario), endpoint = `${ctx.proxy.origin}/${scenario}/`;
  let world = null, trial = null;
  try {
    world = await createWorld(ctx, scenario, root, encrypted);
    const { native, passphrase } = world;
    trial = await openTrial(ctx.browser, ctx.app.origin, world.baseline);
    const { context, page, errors } = trial, wiring = await assertReturnPanelWired(page);
    const form = { endpoint, username: ctx.username, password: ctx.password, passphrase, listId: HOME };
    if (passphrase) await verifySealedAttachment(page, ctx, form, world, scenario, root);

    // Offline browser edits and browser-only creation.
    await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 15000 });
    const offlineProxy = ctx.proxy.events.length, offlineApp = ctx.app.requests.length;
    // Firefox may check /sw.js outside context offline emulation. Serve no files during the offline phase.
    ctx.app.setUnavailable(true);
    await context.setOffline(true);
    const homeNav = page.locator(`#lists button[data-view="list:${HOME}"]`);
    await homeNav.waitFor({ state: "visible", timeout: 10000 });
    await homeNav.click();
    await page.waitForFunction(() => document.querySelector("#view-title")?.textContent === "Home", null, { timeout: 5000 });
    await editPortableTask(page, TASK, { title: BROWSER_TITLE, notes: BROWSER_NOTES });
    await editPortableTask(page, D_TASK_ID, { notes: DESELECTED_NOTES });
    await editPortableTask(page, B_TASK_ID, { title: SKIP_TITLE });
    const created = await addPortableTask(page, CREATE_TITLE, HOME);
    await page.reload({ waitUntil: "load" });
    await waitReady(page);
    const reopened = (await readStores(page)).tasks;
    assert.equal(reopened.find((task) => task.id === TASK)?.notes, BROWSER_NOTES);
    assert.equal(reopened.find((task) => task.id === created.id)?.title, CREATE_TITLE);
    assert.deepEqual(ctx.proxy.events.slice(offlineProxy), [], "offline edits and reload must make zero DAV requests");
    const offlineStaticRequests = ctx.app.requests.slice(offlineApp);
    assert.deepEqual(offlineStaticRequests.filter(({ method, path }) => method !== "GET" || path !== "/sw.js"), [],
      "the only allowed request is a service-worker update check that receives 503");
    assert.deepEqual(ctx.tree(root), world.tree, "offline edits must not write the vault");
    await context.setOffline(false);
    ctx.app.setUnavailable(false);

    // Original Rust concurrent divergent same-field edit before preview.
    await native.call("setTitle", { id: TASK, value: NATIVE_TITLE });
    const divergent = await native.call("sync");
    assert.ok(divergent.pushed > 0, `native divergent edit must reach vault: ${JSON.stringify(divergent)}`);
    const baselineRows = (await readNativeState(native.dataDir, TASK)).rows;
    assert.deepEqual([findRow(baselineRows, TASK, "title")?.[3], findRow(baselineRows, TASK, "notes")?.[3]], [NATIVE_TITLE, OLD_NOTES]);
    assert.deepEqual(fs.readFileSync(world.blobPath), world.blobWire);

    await assertReturnPanelWired(page);
    await fillReturnForm(page, form);
    const localBeforePreview = await readStores(page), treeBeforePreview = ctx.tree(root), previewStart = ctx.proxy.events.length;
    const preview = await previewReturn(page);
    assert.ok(preview.status.startsWith("Preview only."), `preview status: ${preview.status}`);
    assert.equal(preview.rows.length, 5, `documented five preview rows: ${JSON.stringify(preview.rows.map((r) => [r.kind, r.taskId, r.field]))}`);
    const conflictTitle = previewRow(preview.rows, "conflict", TASK, "title");
    assert.equal(conflictTitle.checkbox, false, "conflict row must not be selectable");
    const updateNotes = previewRow(preview.rows, "update", TASK, "notes"), updateD = previewRow(preview.rows, "update", D_TASK_ID, "notes");
    assert.deepEqual([updateNotes.checkbox, updateNotes.checked], [true, false]);
    assert.deepEqual([updateD.checkbox, updateD.checked], [true, false]);
    const createRow = preview.rows.find((r) => r.kind === "create" && r.taskId === created.id);
    assert.ok(createRow, `preview lacks browser-only create: ${JSON.stringify(preview.rows)}`);
    assert.deepEqual([createRow.checkbox, createRow.checked, createRow.field], [true, false, null]);
    const skippedRows = preview.rows.filter((r) => r.kind === "skipped" && r.taskId === B_TASK_ID);
    assert.ok(skippedRows.length >= 1 && skippedRows.every((r) => !r.checkbox), "skipped attached edit not selectable");
    assert.ok(preview.rows.filter((r) => ["conflict", "skipped"].includes(r.kind)).every((r) => !r.checkbox), "no conflict/skipped checkboxes");
    assert.equal(preview.applyDisabled, true, "apply starts disabled");

    // Preview must make zero local writes, zero DAV writes, and keep no password.
    assert.deepEqual(await readStores(page), localBeforePreview, "preview wrote local browser data");
    assert.deepEqual(ctx.tree(root), treeBeforePreview, "preview wrote the vault");
    readOnlyEvents(ctx.proxy.events.slice(previewStart), scenario, "return preview");
    assertNoSecret(await readState(page), ctx.password, "return preview", { allowShellCache: true });
    if (passphrase) assertNoSecret(await readState(page), passphrase, "return preview", { allowShellCache: true });

    // Select only A notes and browser-only creation; leave D deselected.
    await selectPreviewRow(page, { kind: "update", taskId: TASK, field: "notes" });
    await selectPreviewRow(page, { kind: "create", taskId: created.id });
    const selectedInfo = await panelInfo(page);
    assert.equal(selectedInfo.applyDisabled, false, "apply enabled after selecting safe rows");
    assert.equal(findPreviewRow(selectedInfo.rows, "update", D_TASK_ID, "notes")?.checked, false, "deselected D must stay unchecked");

    // Apply selected rows; verify exact journal, conditional PUT and readback.
    const applyStart = ctx.proxy.events.length, treeBeforeApply = ctx.tree(root);
    const drop = passphrase ? ctx.proxy.dropNextPut((rel) => rel.startsWith(`/${scenario}/lists/log/`)) : null;
    const applied = await applyReturn(page);
    if (drop) {
      assert.match(applied.status, /uncertain.*retained/i);
      assert.equal((await drop).record.dropped, true);
      await page.reload({ waitUntil: "load" });
      await waitReady(page);
      await assertReturnPanelWired(page);
      await fillReturnForm(page, form);
      const resumeStart = ctx.proxy.events.length;
      await page.getByRole("button", { name: "Resume staged return at its exact retained WebDAV path" }).click();
      await page.waitForFunction(() => document.querySelector("#browser-return-status")?.textContent
        .includes("was already committed and verified"), null, { timeout: 20000 });
      noPutSince(ctx, scenario, resumeStart, "verified retained encrypted return");
    } else {
      assert.ok(applied.status.startsWith("Selected changes returned and verified in WebDAV."), `Apply failed: ${applied.status}`);
      assert.deepEqual([applied.rows.length, applied.applyDisabled], [0, true], "successful apply clears preview and disables apply");
    }
    const treeAfterApply = ctx.tree(root), added = onlyLogAdditions(treeBeforeApply, treeAfterApply, "return apply");
    const puts = assertPutTransport(ctx, { scenario, root, added, start: applyStart, appOrigin: ctx.app.origin, label: "return apply", lost: Boolean(drop) });
    const journal = validateMainChanges(root, added, created.id, world.seal);

    // The same original Rust v0.8.10 client consumes the return.
    const consume = await native.call("sync");
    assert.equal(consume.pushed, 0, "native consume must not push extra writes");
    const afterRows = (await readNativeState(native.dataDir, TASK)).rows;
    assert.equal(findRow(afterRows, TASK, "notes")?.[3], BROWSER_NOTES, `native did not consume return: ${JSON.stringify(consume)}`);
    const rowChecks = assertNativeRows(baselineRows, afterRows, created.id, world.uploaded.id);
    const taskA = await native.request(`task?id=${encodeURIComponent(TASK)}`), createdView = await native.request(`task?id=${encodeURIComponent(created.id)}`);
    assert.deepEqual([taskA.task.id, taskA.task.title, taskA.task.notes], [TASK, NATIVE_TITLE, BROWSER_NOTES]);
    assert.deepEqual([createdView.task.id, createdView.task.title, createdView.task.list], [created.id, CREATE_TITLE, HOME]);
    assert.deepEqual(ctx.tree(root), treeAfterApply, "native consume must not alter remote tree");
    assert.deepEqual(fs.readFileSync(world.blobPath), world.blobWire, "blob changed");

    const oldUi = await verifyOldRustUi(ctx.browser, native, { nativeTitle: NATIVE_TITLE, browserNotes: BROWSER_NOTES, createdTitle: CREATE_TITLE });

    // Repeat preview: no duplicate creation and no PUT; native sync stays a no-op.
    await assertReturnPanelWired(page);
    await fillReturnForm(page, form);
    const repeatTree = ctx.tree(root), repeatStart = ctx.proxy.events.length, repeated = await previewReturn(page);
    assert.ok(repeated.status.startsWith("Preview only."), `repeat preview status: ${repeated.status}`);
    for (const [label, rows] of [["task A notes", repeated.rows.filter((r) => r.taskId === TASK && r.field === "notes")],
      ["browser-created task", repeated.rows.filter((r) => r.taskId === created.id)]]) {
      assert.ok(rows.length >= 1, `repeat preview still reports ${label}`);
      assert.ok(rows.every((r) => r.kind !== "update" && r.kind !== "create" && !r.checkbox), `returned ${label} offered again: ${JSON.stringify(rows)}`);
    }
    assert.ok(findPreviewRow(repeated.rows, "update", D_TASK_ID, "notes")?.checkbox, "preview still offers deselected D");
    noPutSince(ctx, scenario, repeatStart, "return repeat preview");
    assert.deepEqual(ctx.tree(root), repeatTree, "repeat preview must not write");
    readOnlyEvents(ctx.proxy.events.slice(repeatStart), scenario, "return repeat preview");
    const repeatSync = await native.call("sync");
    assert.deepEqual([repeatSync.pulled, repeatSync.pushed], [0, 0], `repeat sync must pull/push 0: ${JSON.stringify(repeatSync)}`);
    assert.deepEqual(canonicalRows((await readNativeState(native.dataDir, TASK)).rows), canonicalRows(afterRows), "repeat sync duplicated a register");

    // Stale preview: change source vault via Rust after preview, then apply old selection.
    await selectPreviewRow(page, { kind: "update", taskId: D_TASK_ID, field: "notes" });
    await native.call("setNotes", { id: D_TASK_ID, value: NATIVE_D_NOTES });
    const staleDivergent = await native.call("sync"), staleRowsBefore = (await readNativeState(native.dataDir, D_TASK_ID)).rows;
    assert.equal(findRow(staleRowsBefore, D_TASK_ID, "notes")?.[3], NATIVE_D_NOTES);
    assert.ok(staleDivergent.pushed > 0 || findRow(staleRowsBefore, D_TASK_ID, "notes")?.[3] === NATIVE_D_NOTES, `stale native edit: ${JSON.stringify(staleDivergent)}`);
    const staleTree = ctx.tree(root), staleStart = ctx.proxy.events.length, stale = await applyReturn(page);
    assert.ok(!stale.status.startsWith("Selected changes returned") && stale.status.length > 0, `stale preview must be rejected: ${stale.status}`);
    noPutSince(ctx, scenario, staleStart, "return stale apply");
    assert.deepEqual(ctx.tree(root), staleTree, "stale apply must not write the vault");
    assert.equal(findRow((await readNativeState(native.dataDir, D_TASK_ID)).rows, D_TASK_ID, "notes")?.[3], NATIVE_D_NOTES);
    const fresh = await previewReturn(page), freshD = fresh.rows.find((r) => r.taskId === D_TASK_ID && r.field === "notes");
    assert.ok(freshD, `fresh preview after stale lacks D row: ${JSON.stringify(fresh.rows)}`);
    assert.deepEqual([freshD.kind, freshD.checkbox], ["conflict", false], "fresh preview reports D notes conflict not selectable");
    noPutSince(ctx, scenario, staleStart, "return fresh preview after stale");
    assert.deepEqual(ctx.tree(root), staleTree, "fresh preview after stale must not write");
    const browserUpload = passphrase ? await verifyBrowserUpload(page, ctx, form, world, scenario, root, created.id) : undefined;
    assert.deepEqual(errors, [], "no page errors in return scenario");

    const summary = {
      scenario, panel: { listOptions: wiring.options.map((o) => o.text ?? o.value), status: preview.status },
      browserEdits: { offlineDavRequests: 0, offlineAppRequests: offlineStaticRequests.length, originalTaskId: TASK, originalTitle: BROWSER_TITLE, originalNotes: BROWSER_NOTES,
        deselectedTaskId: D_TASK_ID, deselectedNotes: DESELECTED_NOTES, browserCreatedId: created.id, browserCreatedTitle: CREATE_TITLE, skippedTaskId: B_TASK_ID, skippedTitle: SKIP_TITLE },
      preview: { readOnly: true, localWrites: 0, davWrites: 0, conflictFields: [conflictTitle.field], skippedCheckboxes: skippedRows.filter((r) => r.checkbox).length,
        rows: preview.rows.map((r) => ({ kind: r.kind, taskId: r.taskId, field: r.field })) },
      apply: { selected: [updateNotes.value, createRow.value], deselectedSafeAction: updateD.value, addedJournalFiles: added,
        journalBytes: added.map((rel) => fs.statSync(path.join(root, rel)).size), journalSha256: added.map((rel) => ctx.sha256(fs.readFileSync(path.join(root, rel)))),
        changeCount: journal.changes.length, putCount: puts.length, putStatuses: puts.map((e) => e.status), conditionalCreation: puts.every((e) => e.ifNoneMatch === "*"), exactReadback: true, lostResponse: Boolean(drop) },
      nativeConsumed: { pulled: consume.pulled, pushed: consume.pushed, rows: afterRows.length, baselineRows: baselineRows.length, title: rowChecks.titleAfter[3], notes: rowChecks.notesAfter[3],
        titleStamp: rowChecks.titleAfter[4], notesStamp: rowChecks.notesAfter[4], createdRows: rowChecks.createdRows.length, createdId: created.id, createdTitle: CREATE_TITLE,
        attachmentRows: rowChecks.attachmentRows.length, trashTask: TRASH_TASK_ID, untouchedRowsCompared: afterRows.length - rowChecks.createdRows.length - 2,
        blobSha256: world.digest, blobUnchanged: true, remoteTreeUnchangedAfterPull: true },
      oldClientUi: oldUi,
      browserUpload,
      repeat: { previewStatus: repeated.status, putCount: 0, nativeSyncPulled: repeatSync.pulled, nativeSyncPushed: repeatSync.pushed, duplicateCreatedTask: false },
      stale: { rejectionStatus: stale.status, putCount: 0, freshDConflict: freshD.kind, nativeDNotes: NATIVE_D_NOTES },
    };
    console.log(`RETURN SUMMARY ${JSON.stringify(summary)}`);
    return summary;
  } finally {
    if (trial) await trial.context.close();
    if (world) await world.native.stop();
  }
}
