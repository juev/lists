// End-to-end product-path acceptance checks for manual WebDAV writes (WW1–WW4).
// Drives the real app UI in Chromium through a harness-owned loopback HTTP proxy
// to real WsgiDAV, then checks the original Rust Lists v0.8.10 peer in both
// directions. No product runtime patch or test-only mode is used; when the app
// has not mounted the WebDAV panel yet, the suite fails with an explicit RED
// reason after the isolated prerequisites have already passed independently.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  readNativeState,
  startNativeProcess,
} from "./native.mjs";

export const HOME = "01a2a4ce-fe89-7480-b50d-ce2b59ab569a";
export const TASK = "01a2a4ce-fe9d-75ab-998b-984baf5a2764";
export const OLD_TITLE = "Call electrician about outlets";
export const OLD_NOTES = "Ask about the kitchen outlets and the new circuit.";
const STAMP_RE = /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPLY_TITLE = "Native reply 521";
const REPLY_NOTES = "Native notes reply 521";

export class ProductRedError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "ProductRedError";
    this.code = code;
    this.details = details;
  }
}

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const treeEntry = (bytes) => `${bytes.length}:${sha256(bytes)}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function timingLog(label, started) {
  if (process.env.WEBDAV_PRODUCT_TIMING) {
    console.log(`[timing] ${label}: ${((Date.now() - started) / 1000).toFixed(1)}s`);
  }
}

export function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout: ${label}`)), ms);
    Promise.resolve(promise).then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

function compareRows(left, right) {
  for (const index of [0, 1, 2]) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

export function canonicalRows(rows) {
  return JSON.stringify([...rows].map((row) => [row[0], row[1], row[2], row[3], row[4]])
    .sort(compareRows));
}

export function rowsExcept(rows, fields) {
  return rows.filter((row) => !(row[0] === "task" && row[1] === TASK && fields.includes(row[2])));
}

export function rowFor(rows, field) {
  const matches = rows.filter((row) => row[0] === "task" && row[1] === TASK && row[2] === field);
  assert.equal(matches.length, 1, `expected one ${field} register`);
  return matches[0];
}

function wireBatch(device, seq, changes) {
  const lines = [JSON.stringify({ v: 2, device, seq, count: changes.length })];
  for (const change of changes) {
    lines.push(JSON.stringify({ k: "task", i: TASK, f: change.field, v: change.value, t: change.stamp }));
  }
  return Buffer.from(`${lines.join("\n")}\n`, "utf8");
}

export function decodeOutbox(record) {
  const bytes = Buffer.from(record.bytesB64, "base64");
  const text = bytes.toString("utf8");
  assert.ok(text.endsWith("\n"), "outbox bytes must end with LF");
  const lines = text.slice(0, -1).split("\n");
  assert.ok(lines.length >= 2, "outbox must contain header and changes");
  const header = JSON.parse(lines[0]);
  const changes = lines.slice(1).map((line) => JSON.parse(line));
  assert.equal(lines[0], JSON.stringify(header), "outbox header must be canonical compact JSON");
  for (let index = 0; index < changes.length; index += 1) {
    assert.equal(lines[index + 1], JSON.stringify(changes[index]), "outbox change must be canonical compact JSON");
  }
  assert.equal(header.v, 2);
  assert.equal(header.device, record.device);
  assert.equal(header.seq, record.seq);
  assert.equal(header.count, record.count);
  assert.equal(changes.length, record.count);
  return { bytes, header, changes };
}

export async function readState(page) {
  return page.evaluate(async () => {
    const databases = await indexedDB.databases();
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-offline");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
    });
    const names = [...db.objectStoreNames].sort();
    const readAll = (name) => new Promise((resolve, reject) => {
      if (!names.includes(name)) { resolve([]); return; }
      const tx = db.transaction(name, "readonly");
      const request = tx.objectStore(name).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error(`read ${name} failed`));
    });
    const b64 = (value) => {
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value ?? []);
      let out = "";
      for (let index = 0; index < bytes.length; index += 0x8000) {
        out += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
      }
      return btoa(out);
    };
    const bindings = (await readAll("webdavBindings")).map((item) => {
      const { vaultHeader, ...rest } = item;
      return { ...rest, vaultHeaderB64: b64(vaultHeader) };
    });
    const outbox = (await readAll("webdavOutbox")).map((item) => {
      const { bytes, ...rest } = item;
      return { ...rest, bytesB64: b64(bytes) };
    });
    const acks = await readAll("webdavAcks");
    const sidecars = await readAll("webdavTasks");
    const tasks = await readAll("tasks");
    const lists = await readAll("lists");
    const cacheKeys = "caches" in window ? await caches.keys().catch(() => []) : [];
    db.close();
    return {
      dbNames: databases.map((entry) => entry.name),
      storeNames: names,
      bindings,
      outbox,
      acks,
      sidecars,
      tasks,
      lists,
      localStorage: { ...localStorage },
      sessionStorage: { ...sessionStorage },
      cookie: document.cookie,
      cacheKeys,
    };
  });
}

export function findBinding(state, remoteListId = HOME) {
  const matches = state.bindings.filter((item) => item.remoteListId === remoteListId);
  assert.ok(matches.length <= 1, "one bound local list per remote native list");
  return matches[0] ?? null;
}

export function findSidecar(state, listId, remoteId = TASK) {
  const matches = state.sidecars.filter((item) => item.listId === listId && item.remoteId === remoteId);
  assert.ok(matches.length <= 1, "one sidecar per bound task");
  return matches[0] ?? null;
}

export function pendingBatches(state, listId) {
  const acked = new Set(state.acks.map((entry) => entry.path));
  return state.outbox
    .filter((record) => record.listId === listId && !acked.has(record.path))
    .sort((left, right) => left.seq - right.seq);
}

export function assertNoSecret(state, password, label, { allowShellCache = false } = {}) {
  assert.equal(JSON.stringify(state).includes(password), false, `${label}: password leaked into storage`);
  for (const binding of state.bindings) {
    assert.equal("username" in binding || "password" in binding || "authorization" in binding, false,
      `${label}: credentials stored on binding`);
  }
  if (allowShellCache) {
    assert.ok(state.cacheKeys.every((key) => /:shell-/.test(key)),
      `${label}: unexpected Cache Storage entry ${JSON.stringify(state.cacheKeys)}`);
  } else {
    assert.deepEqual(state.cacheKeys, [], `${label}: unexpected Cache Storage entry`);
  }
}

function assertSamePersistentState(before, after, binding, sidecar, title, notes, label) {
  const beforeBinding = findBinding(before);
  const afterBinding = findBinding(after);
  assert.ok(beforeBinding && afterBinding);
  for (const key of ["listId", "endpoint", "vaultId", "vaultHeaderB64", "remoteListId",
    "maxStamp", "device", "seq"]) {
    assert.deepEqual(afterBinding[key], beforeBinding[key], `${label}: binding.${key}`);
  }
  assert.deepEqual(afterBinding.hlc, beforeBinding.hlc, `${label}: binding.hlc`);
  assert.deepEqual(
    [...after.outbox].sort((a, b) => a.path.localeCompare(b.path)),
    [...before.outbox].sort((a, b) => a.path.localeCompare(b.path)),
    `${label}: outbox must survive unchanged`,
  );
  assert.deepEqual(
    [...after.acks].sort((a, b) => a.path.localeCompare(b.path)),
    [...before.acks].sort((a, b) => a.path.localeCompare(b.path)),
    `${label}: acks must survive unchanged`,
  );
  assert.equal(afterBinding.listId, binding.listId);
  const task = after.tasks.find((item) => item.id === sidecar.taskId);
  assert.ok(task, `${label}: bound local task must survive`);
  assert.equal(task.title, title, `${label}: local title`);
  assert.equal(task.notes, notes, `${label}: local notes`);
}

export async function waitReady(page) {
  await page.waitForFunction(() => document.documentElement.dataset.ready === "1", null, {
    timeout: 15000,
  });
}

export async function openApp(context, appOrigin) {
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${appOrigin}/`, { waitUntil: "load" });
  await waitReady(page);
  return { page, errors };
}

export async function assertPanelWired(page) {
  try {
    await page.waitForFunction(() => Boolean(document.querySelector("details.webdav-panel")), null, {
      timeout: 10000,
    });
  } catch { /* evaluated below with evidence */ }
  const info = await page.evaluate(() => {
    const panel = document.querySelector("details.webdav-panel");
    const container = document.getElementById("webdav-panel");
    return {
      ready: document.documentElement.dataset.ready || null,
      panelCount: document.querySelectorAll("details.webdav-panel").length,
      panelVisible: Boolean(panel),
      summary: panel?.querySelector(":scope > summary")?.textContent ?? null,
      webdavContainer: container ? container.childElementCount : null,
      webdavContainerText: container ? (container.textContent || "").trim().slice(0, 160) : null,
      caldavContainer: document.getElementById("caldav-panel")?.childElementCount ?? null,
    };
  });
  if (info.panelCount < 1) {
    throw new ProductRedError(
      "ui-not-wired",
      "Actual app does not mount details.webdav-panel; the product WebDAV panel/coordinator "
        + "is not wired yet, so product acceptance is RED.",
      info,
    );
  }
  if (info.summary !== "WebDAV manual write") {
    throw new ProductRedError(
      "panel-unexpected",
      `details.webdav-panel has an unexpected summary: ${JSON.stringify(info.summary)}`,
      info,
    );
  }
  return info;
}

export async function panelInfo(page) {
  return page.evaluate(() => {
    const panel = document.querySelector("details.webdav-panel");
    if (!panel) return null;
    const text = (selector) => (panel.querySelector(selector)?.textContent ?? "").trim();
    return {
      open: panel.open,
      status: text(".webdav-status"),
      error: text(".webdav-body > .webdav-error"),
      writeStatus: text(".webdav-write-status"),
      writeResult: text(".webdav-write-result"),
      writeError: text(".webdav-write-error"),
      inspectDisabled: panel.querySelector("button.webdav-inspect")?.disabled ?? null,
      confirmDisabled: panel.querySelector("button.webdav-confirm")?.disabled ?? null,
      options: [...panel.querySelectorAll("select.webdav-list option")]
        .map((option) => ({ value: option.value, text: option.textContent })),
    };
  });
}

export async function openPanel(page) {
  const details = page.locator("details.webdav-panel").first();
  await details.waitFor({ state: "visible", timeout: 10000 });
  if (!(await details.evaluate((element) => element.open))) {
    await details.locator(":scope > summary").click();
  }
  await page.waitForFunction(() => document.querySelector("details.webdav-panel")?.open === true, null, {
    timeout: 5000,
  });
}

export async function inspectAndSelect(page, ctx, endpoint, remoteListId = HOME) {
  await openPanel(page);
  const panel = page.locator("details.webdav-panel").first();
  await page.waitForFunction(() => {
    const button = document.querySelector("details.webdav-panel button.webdav-inspect");
    return button && !button.disabled;
  }, null, { timeout: 10000 });
  await panel.locator("input.webdav-endpoint").fill(endpoint);
  await panel.locator("input.webdav-username").fill(ctx.username);
  await panel.locator("input.webdav-password").fill(ctx.password);
  if (ctx.passphrase) await panel.locator("input.webdav-passphrase").fill(ctx.passphrase);
  await panel.locator("button.webdav-inspect").click();
  await page.waitForFunction(() => {
    const root = document.querySelector("details.webdav-panel");
    if (!root || !root.open) return false;
    const error = (root.querySelector(".webdav-body > .webdav-error")?.textContent ?? "").trim();
    const status = (root.querySelector(".webdav-status")?.textContent ?? "").trim();
    const button = root.querySelector("button.webdav-inspect");
    return Boolean(button && !button.disabled && (error.length > 0 || status.startsWith("Inspected vault")));
  }, null, { timeout: 30000 });
  const inspected = await panelInfo(page);
  if (inspected.error) throw new Error(`Inspection failed: ${inspected.error}`);
  assert.ok(inspected.status.startsWith("Inspected vault"), `unexpected inspection status: ${inspected.status}`);
  assert.ok(inspected.options.some((option) => option.value === remoteListId),
    `panel did not offer native list ${remoteListId}: ${JSON.stringify(inspected.options)}`);
  await panel.locator("select.webdav-list").selectOption(remoteListId);
  await page.waitForFunction(() => {
    const button = document.querySelector("details.webdav-panel button.webdav-confirm");
    return Boolean(button && !button.disabled);
  }, null, { timeout: 10000 });
  return panelInfo(page);
}

export async function confirmWrite(page) {
  await page.locator("details.webdav-panel button.webdav-confirm").click();
  await page.waitForFunction(() => {
    const root = document.querySelector("details.webdav-panel");
    if (!root) return false;
    const button = root.querySelector("button.webdav-confirm");
    const status = (root.querySelector(".webdav-write-status")?.textContent ?? "").trim();
    const result = (root.querySelector(".webdav-write-result")?.textContent ?? "").trim();
    const error = (root.querySelector(".webdav-write-error")?.textContent ?? "").trim();
    return Boolean(button && !button.disabled
      && (error.length > 0 || (status === "Manual WebDAV write finished." && result.length > 0)));
  }, null, { timeout: 30000 });
  return panelInfo(page);
}

export function parseWriteCounts(ui) {
  const match = /imported (\d+); uploaded (\d+); pending (\d+); skipped (\d+)\./
    .exec(ui?.writeResult ?? "");
  if (!match) return null;
  return {
    imported: Number(match[1]),
    uploaded: Number(match[2]),
    pending: Number(match[3]),
    skipped: Number(match[4]),
  };
}

export function assertWriteSuccess(ui, label) {
  if (ui.writeError) throw new Error(`${label}: ${ui.writeError}`);
  const counts = parseWriteCounts(ui);
  assert.ok(counts, `${label}: panel did not report the four counts: ${JSON.stringify(ui)}`);
  return counts;
}

export async function bindList(page, ctx, endpoint, label, expectedTitle = OLD_TITLE, expectedNotes = OLD_NOTES) {
  const started = Date.now();
  await inspectAndSelect(page, ctx, endpoint, HOME);
  timingLog(`${label} inspect`, started);
  let state = await readState(page);
  let binding = findBinding(state);
  if (!binding) {
    const confirmStarted = Date.now();
    const ui = await confirmWrite(page);
    timingLog(`${label} bind confirm`, confirmStarted);
    if (ui.writeError) throw new ProductRedError("binding-failed", `${label}: ${ui.writeError}`);
    state = await readState(page);
    binding = findBinding(state);
  }
  if (!binding) {
    throw new ProductRedError(
      "binding-not-created",
      `${label}: selecting and confirming the native list did not create a webdavBindings record.`,
    );
  }
  let sidecar = findSidecar(state, binding.listId);
  if (!sidecar) {
    const ui = await confirmWrite(page);
    if (ui.writeError) throw new ProductRedError("import-failed", `${label}: ${ui.writeError}`);
    state = await readState(page);
    sidecar = findSidecar(state, binding.listId);
  }
  if (!sidecar) {
    throw new ProductRedError(
      "tasks-not-imported",
      `${label}: bound list has no sidecar for native task ${TASK}; eligible tasks were not imported.`,
    );
  }
  const localTask = state.tasks.find((item) => item.id === sidecar.taskId);
  assert.ok(localTask, `${label}: sidecar points to a missing local task`);
  assert.equal(localTask.title, expectedTitle, `${label}: imported local title`);
  assert.ok(localTask.notes === expectedNotes || localTask.notes === `${expectedNotes}\n`,
    `${label}: imported local notes: ${JSON.stringify(localTask.notes)}`);
  assert.equal(pendingBatches(state, binding.listId).length, 0, `${label}: binding must start with no pending batch`);
  return { binding, sidecar, localTask, state };
}

export async function showBoundList(page, listId, taskId, expectedTitle) {
  const nav = page.locator(`button[data-view="list:${listId}"]`);
  await nav.waitFor({ state: "visible", timeout: 10000 });
  await nav.click();
  const article = page.locator(`article.task[data-task-id="${taskId}"]`);
  await article.waitFor({ state: "visible", timeout: 10000 });
  const text = await article.locator(".title-text").textContent();
  assert.equal(text, expectedTitle);
  return article;
}

export async function editLocalTask(page, { binding, sidecar, newTitle, newNotes, expectedOutbox, currentTitle = OLD_TITLE }) {
  const article = await showBoundList(page, binding.listId, sidecar.taskId, currentTitle);
  const before = await readState(page);
  await article.locator("button.edit-btn").click();
  const form = article.locator("form.edit-form");
  await form.waitFor({ state: "visible", timeout: 5000 });
  if (newTitle !== undefined) await form.locator('input[name="title"]').fill(newTitle);
  if (newNotes !== undefined) await form.locator('textarea[name="notes"]').fill(newNotes);
  await form.locator('button[type="submit"]').click();
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (!(await form.count())) break;
    const error = await form.locator(".form-error").textContent({ timeout: 100 }).catch(() => "");
    if (error.trim()) throw new Error(`Local edit failed: ${error.trim()}`);
    await sleep(50);
  }
  let state = await readState(page);
  for (let attempt = 0; attempt < 100 && state.outbox.length <= before.outbox.length; attempt += 1) {
    await sleep(50);
    state = await readState(page);
  }
  if (state.outbox.length <= before.outbox.length) {
    throw new ProductRedError(
      "edit-not-journaled",
      "Editing the bound task in the actual app did not commit an immutable webdavOutbox batch "
        + "in the same IndexedDB transaction.",
    );
  }
  assert.equal(state.outbox.length, before.outbox.length + 1);
  assert.equal(state.acks.length, 0);
  const updatedBinding = findBinding(state);
  assert.equal(updatedBinding.seq, before.outbox.length + 1);
  const pending = pendingBatches(state, binding.listId);
  assert.equal(pending.length, expectedOutbox);
  const record = pending.at(-1);
  const decoded = decodeOutbox(record);
  const fields = decoded.changes.map((change) => change.f);
  if (newTitle !== undefined && newNotes !== undefined) {
    assert.deepEqual(fields, ["title", "notes"]);
  } else if (newTitle !== undefined) {
    assert.deepEqual(fields, ["title"]);
  } else {
    assert.deepEqual(fields, ["notes"]);
  }
  const task = state.tasks.find((item) => item.id === sidecar.taskId);
  assert.ok(task);
  if (newTitle !== undefined) assert.equal(task.title, newTitle);
  if (newNotes !== undefined) assert.equal(task.notes, newNotes);
  const expected = [];
  for (const change of decoded.changes) {
    if (change.k !== "task" || change.i !== TASK || !["title", "notes"].includes(change.f)) {
      throw new Error(`unexpected remote change: ${JSON.stringify(change)}`);
    }
    assert.ok(STAMP_RE.test(change.t), `malformed stamp ${change.t}`);
    assert.ok(change.t.endsWith(`-${record.device}`), "stamp must use the binding device");
    assert.ok(change.t > binding.maxStamp, "stamp must be newer than pinned inventory max");
    const value = change.f === "title" ? newTitle : newNotes;
    expected.push({ field: change.f, value, stamp: change.t });
  }
  for (let index = 1; index < decoded.changes.length; index += 1) {
    assert.ok(decoded.changes[index - 1].t < decoded.changes[index].t, "HLC stamps must increase per change");
  }
  const expectedBytes = wireBatch(record.device, record.seq, expected);
  assert.deepEqual(decoded.bytes, expectedBytes, "outbox bytes must equal the deterministic packed batch");
  assert.equal(record.path, `lists/log/${record.device}-${String(record.seq).padStart(10, "0")}.jsonl`);
  return { before, state, record, decoded, expectedBytes, binding: updatedBinding };
}

export async function reloadSamePage(page) {
  await page.reload({ waitUntil: "load" });
  await waitReady(page);
}

export async function syncManual(page, ctx, endpoint, { allowError = false } = {}) {
  const started = Date.now();
  await inspectAndSelect(page, ctx, endpoint, HOME);
  timingLog("sync inspect", started);
  const confirmStarted = Date.now();
  const ui = await confirmWrite(page);
  timingLog("sync confirm", confirmStarted);
  if (ui.writeError && !allowError) throw new Error(`Manual write failed: ${ui.writeError}`);
  return ui;
}

function assertWriteTransport(ctx, scenario, pathFilter = null) {
  const records = ctx.proxy.events.filter((event) => event.path.startsWith(`/${scenario}/`));
  for (const event of records) {
    assert.ok(["GET", "PROPFIND", "OPTIONS", "PUT"].includes(event.method),
      `unexpected browser method ${event.method} on ${event.path}`);
    const parsed = new URL(event.path, "http://127.0.0.1");
    assert.equal(parsed.search, "");
    assert.equal(parsed.hash, "");
    if (event.method === "PUT") {
      assert.equal(event.origin, ctx.appOrigin, `PUT origin for ${event.path}`);
      assert.equal(event.ifNoneMatch, "*", `conditional PUT for ${event.path}`);
      assert.equal(event.contentType, "application/octet-stream", `PUT content-type for ${event.path}`);
      assert.equal(event.authorization, true, `PUT auth for ${event.path}`);
      assert.equal(event.delivered || event.dropped || event.held, true, `PUT delivery recorded for ${event.path}`);
      const relative = event.path.slice(`/${scenario}/`.length);
      assert.match(relative, /^lists\/log\/[0-9a-f]{12}-\d{10}\.jsonl$/, `PUT path family: ${event.path}`);
      if (pathFilter) assert.ok(pathFilter(event.path), `unexpected PUT path ${event.path}`);
    } else {
      assert.equal(event.origin, ctx.appOrigin, `browser origin for ${event.method} ${event.path}`);
    }
  }
  return records;
}

export function assertTree(ctx, scenarioRoot, before, additions) {
  const actual = ctx.tree(scenarioRoot);
  const expected = { ...before };
  for (const [relative, bytes] of Object.entries(additions)) {
    expected[relative] = treeEntry(bytes);
  }
  assert.deepEqual(actual, expected, "remote tree must contain only the expected immutable additions");
}

async function runLossScenario(ctx) {
  const scenario = "loss";
  const endpoint = ctx.endpointFor(scenario);
  const root = ctx.rootFor(scenario);
  const before = ctx.tree(root);
  const context = await ctx.browser.newContext({ serviceWorkers: "block" });
  try {
    let { page, errors } = await openApp(context, ctx.appOrigin);
    const allErrors = errors;
    await assertPanelWired(page);
    const bound = await bindList(page, ctx, endpoint, "loss bind");
    assert.equal(bound.binding.seq, 0);
    assert.equal(bound.binding.device.length, 12);
    assert.match(bound.binding.device, /^[0-9a-f]{12}$/);
    assert.deepEqual(ctx.tree(root), before, "binding must not write to the remote vault");
    assert.equal(assertWriteTransport(ctx, scenario).filter((event) => event.method === "PUT").length, 0);

    const newTitle = "Browser lost «521» — Ω";
    const newNotes = "Lost response notes «521»\nsecond line";
    const edit = await editLocalTask(page, {
      binding: bound.binding,
      sidecar: bound.sidecar,
      newTitle,
      newNotes,
      expectedOutbox: 1,
    });
    assertNoSecret(edit.state, ctx.password, "loss edit");
    assert.deepEqual(ctx.tree(root), before, "local edit must not write to the remote vault before manual sync");
    assert.equal(assertWriteTransport(ctx, scenario).filter((event) => event.method === "PUT").length, 0);

    await reloadSamePage(page);
    let state = await readState(page);
    assertSamePersistentState(edit.state, state, bound.binding, bound.sidecar, newTitle, newNotes, "loss reload");
    await showBoundList(page, bound.binding.listId, bound.sidecar.taskId, newTitle);

    const oldPage = page;
    const reopened = await openApp(context, ctx.appOrigin);
    await oldPage.close();
    page = reopened.page;
    errors = reopened.errors;
    allErrors.push(...errors);
    state = await readState(page);
    assertSamePersistentState(edit.state, state, bound.binding, bound.sidecar, newTitle, newNotes, "loss revisit");
    await showBoundList(page, bound.binding.listId, bound.sidecar.taskId, newTitle);

    const { record, decoded, expectedBytes } = edit;
    const dropped = ctx.proxy.dropNextPut(`/${scenario}/${record.path}`);
    const ui1 = await syncManual(page, ctx, endpoint, { allowError: true });
    try {
      await withTimeout(dropped, 10000, "loss drop arm");
    } catch (error) {
      throw new Error(`${error.message}; panel=${JSON.stringify(ui1)}; events=${JSON.stringify(ctx.proxy.events.slice(-12))}`);
    }
    assert.ok(ui1.writeError || parseWriteCounts(ui1)?.pending === 1,
      `lost response should leave the batch pending: ${JSON.stringify(ui1)}`);
    state = await readState(page);
    assert.equal(state.acks.length, 0, "lost response must not acknowledge");
    assert.equal(findBinding(state).seq, 1);
    assert.deepEqual(pendingBatches(state, bound.binding.listId).map((item) => item.path), [record.path]);
    assert.deepEqual(Buffer.from(pendingBatches(state, bound.binding.listId)[0].bytesB64, "base64"), expectedBytes);
    assertTree(ctx, root, before, { [record.path]: expectedBytes });
    let puts = ctx.proxy.events.filter((event) => event.method === "PUT" && event.path === `/${scenario}/${record.path}`);
    assert.equal(puts.length, 1);
    assert.equal(puts[0].status, 201);
    assert.equal(puts[0].dropped, true);
    assert.equal(puts[0].delivered, false);
    assert.equal(puts[0].bodySha256, sha256(expectedBytes));
    assert.ok(decoded.changes.some((change) => change.v === newTitle));

    await reloadSamePage(page);
    state = await readState(page);
    assertSamePersistentState(edit.state, state, bound.binding, bound.sidecar, newTitle, newNotes, "loss post-drop reload");
    await showBoundList(page, bound.binding.listId, bound.sidecar.taskId, newTitle);

    const ui2 = await syncManual(page, ctx, endpoint);
    const counts2 = assertWriteSuccess(ui2, "loss retry");
    assert.equal(counts2.pending, 0);
    assert.ok(counts2.pending === 0);
    state = await readState(page);
    const ack = state.acks.find((item) => item.path === record.path);
    assert.ok(ack, "exact readback after 412 must acknowledge the batch");
    assert.deepEqual(
      { listId: ack.listId, device: ack.device, seq: ack.seq, byteLength: ack.byteLength },
      { listId: bound.binding.listId, device: record.device, seq: 1, byteLength: expectedBytes.length },
    );
    assert.equal(state.outbox.length, 1, "outbox history stays immutable after acknowledgement");
    assert.equal(pendingBatches(state, bound.binding.listId).length, 0);
    assertTree(ctx, root, before, { [record.path]: expectedBytes });
    puts = ctx.proxy.events.filter((event) => event.method === "PUT" && event.path === `/${scenario}/${record.path}`);
    assert.deepEqual(puts.map((event) => event.status), [201, 412]);
    assert.deepEqual(puts.map((event) => event.delivered), [false, true]);
    const retryIndex = ctx.proxy.events.findIndex((event) =>
      event.method === "PUT" && event.path === `/${scenario}/${record.path}` && event.status === 412);
    assert.ok(ctx.proxy.events.slice(retryIndex + 1).some((event) =>
      event.method === "GET" && event.path === `/${scenario}/${record.path}` && event.status === 200
      && event.delivered), "412 must be followed by an exact fresh GET readback");
    assertWriteTransport(ctx, scenario);

    const treeBeforeRepeat = ctx.tree(root);
    const stateBeforeRepeat = await readState(page);
    const eventIndex = ctx.proxy.events.length;
    const ui3 = await syncManual(page, ctx, endpoint);
    const counts3 = assertWriteSuccess(ui3, "loss repeat");
    assert.equal(counts3.pending, 0);
    state = await readState(page);
    assertSamePersistentState(stateBeforeRepeat, state, bound.binding, bound.sidecar, newTitle, newNotes, "loss repeat state");
    assert.deepEqual(ctx.tree(root), treeBeforeRepeat, "repeat sync must not write");
    const repeatEvents = ctx.proxy.events.slice(eventIndex);
    assert.equal(repeatEvents.filter((event) => event.method === "PUT").length, 0,
      "repeat sync must not issue another PUT");
    assert.ok(repeatEvents.every((event) => ["GET", "PROPFIND", "OPTIONS"].includes(event.method)));
    assert.deepEqual(allErrors, [], "no page errors during loss scenario");
    return {
      root,
      endpoint,
      beforeTree: before,
      preNativeTree: ctx.tree(root),
      browserLogPath: record.path,
      browserLogBytes: expectedBytes,
      device: record.device,
      title: newTitle,
      notes: newNotes,
      stamps: {
        title: decoded.changes.find((change) => change.f === "title").t,
        notes: decoded.changes.find((change) => change.f === "notes").t,
      },
    };
  } finally {
    await context.close();
  }
}

async function runOrdinaryScenario(ctx) {
  const scenario = "ordinary";
  const endpoint = ctx.endpointFor(scenario);
  const root = ctx.rootFor(scenario);
  const before = ctx.tree(root);
  const context = await ctx.browser.newContext({ serviceWorkers: "block" });
  try {
    const { page, errors } = await openApp(context, ctx.appOrigin);
    await assertPanelWired(page);
    const bound = await bindList(page, ctx, endpoint, "ordinary bind");
    const title = "Browser ordinary «521»";
    const notes = "Ordinary 201 response notes";
    const edit = await editLocalTask(page, {
      binding: bound.binding,
      sidecar: bound.sidecar,
      newTitle: title,
      newNotes: notes,
      expectedOutbox: 1,
    });
    assertNoSecret(edit.state, ctx.password, "ordinary edit");
    const ui = await syncManual(page, ctx, endpoint);
    const counts = assertWriteSuccess(ui, "ordinary sync");
    assert.equal(counts.pending, 0);
    assert.ok(counts.uploaded >= 1, "ordinary delivered 201 must count the uploaded batch");
    let state = await readState(page);
    const record = edit.record;
    const ack = state.acks.find((item) => item.path === record.path);
    assert.ok(ack, "ordinary delivered 201 plus exact readback must acknowledge");
    assert.equal(ack.byteLength, edit.expectedBytes.length);
    assert.equal(pendingBatches(state, bound.binding.listId).length, 0);
    const stateAfterSync = state;
    assertTree(ctx, root, before, { [record.path]: edit.expectedBytes });
    const records = assertWriteTransport(ctx, scenario);
    const puts = records.filter((event) => event.method === "PUT");
    assert.equal(puts.length, 1);
    assert.equal(puts[0].status, 201);
    assert.equal(puts[0].delivered, true);
    assert.equal(puts[0].dropped, false);
    assert.equal(puts[0].bodySha256, sha256(edit.expectedBytes));
    const putIndex = ctx.proxy.events.findIndex((event) =>
      event.method === "PUT" && event.path === `/${scenario}/${record.path}`);
    assert.ok(ctx.proxy.events.slice(putIndex + 1).some((event) =>
      event.method === "GET" && event.path === `/${scenario}/${record.path}` && event.status === 200
      && event.delivered), "delivered 201 must be followed by a fresh exact GET readback");

    await reloadSamePage(page);
    state = await readState(page);
    assertSamePersistentState(stateAfterSync, state, bound.binding, bound.sidecar, title, notes, "ordinary reload");
    await showBoundList(page, bound.binding.listId, bound.sidecar.taskId, title);
    const treeBeforeRepeat = ctx.tree(root);
    const eventIndex = ctx.proxy.events.length;
    const uiRepeat = await syncManual(page, ctx, endpoint);
    const countsRepeat = assertWriteSuccess(uiRepeat, "ordinary repeat");
    assert.equal(countsRepeat.pending, 0);
    assert.equal(await page.evaluate(() => document.querySelector("details.webdav-panel").open), true);
    state = await readState(page);
    assert.equal(state.outbox.length, 1);
    assert.equal(state.acks.length, 1);
    assert.deepEqual(ctx.tree(root), treeBeforeRepeat, "ordinary repeat must not write");
    assert.equal(ctx.proxy.events.slice(eventIndex).filter((event) => event.method === "PUT").length, 0);
    assert.deepEqual(errors, [], "no page errors during ordinary scenario");
  } finally {
    await context.close();
  }
}

async function runMismatchScenario(ctx) {
  const scenario = "mismatch";
  const endpoint = ctx.endpointFor(scenario);
  const root = ctx.rootFor(scenario);
  const before = ctx.tree(root);
  const context = await ctx.browser.newContext({ serviceWorkers: "block" });
  try {
    const { page, errors } = await openApp(context, ctx.appOrigin);
    await assertPanelWired(page);
    const bound = await bindList(page, ctx, endpoint, "mismatch bind");
    const title = "Browser mismatch «521»";
    const notes = "Equal length collision notes";
    const edit = await editLocalTask(page, {
      binding: bound.binding,
      sidecar: bound.sidecar,
      newTitle: title,
      newNotes: notes,
      expectedOutbox: 1,
    });
    const { record, expectedBytes } = edit;
    const originalText = expectedBytes.toString("utf8");
    const collisionText = originalText.replace(
      `"seq":${record.seq},"count":${record.count}`,
      `"count":${record.count},"seq":${record.seq}`,
    );
    assert.notEqual(collisionText, originalText, "collision must change the header key order");
    const collisionBytes = Buffer.from(collisionText, "utf8");
    assert.equal(collisionBytes.length, expectedBytes.length, "collision must keep equal byte length");
    assert.notDeepEqual(collisionBytes, expectedBytes);
    const collisionPath = path.join(root, record.path);
    fs.writeFileSync(collisionPath, collisionBytes, { flag: "wx" });

    await inspectAndSelect(page, ctx, endpoint, HOME);
    const ui1 = await confirmWrite(page);
    assert.ok(ui1.writeError || parseWriteCounts(ui1)?.pending === 1,
      `byte-different equal-length collision must stay pending: ${JSON.stringify(ui1)}`);
    let state = await readState(page);
    assert.equal(state.acks.length, 0, "equal-length mismatch must not acknowledge");
    assert.equal(findBinding(state).seq, 1);
    assert.deepEqual(pendingBatches(state, bound.binding.listId).map((item) => item.path), [record.path]);
    assert.deepEqual(fs.readFileSync(collisionPath), collisionBytes, "mismatch must not overwrite remote bytes");
    assert.deepEqual(ctx.tree(root), { ...before, [record.path]: treeEntry(collisionBytes) });
    let puts = ctx.proxy.events.filter((event) =>
      event.method === "PUT" && event.path === `/${scenario}/${record.path}`);
    if (puts.length === 0) {
      assert.match(`${ui1.writeResult} ${ui1.writeStatus}`, /collision|refused/,
        "mismatch must be refused explicitly when inventory detects a foreign collision");
    } else {
      assert.deepEqual(puts.map((event) => event.status), [412]);
      assert.equal(puts[0].bodySha256, sha256(expectedBytes));
      const firstPut = ctx.proxy.events.findIndex((event) =>
        event.method === "PUT" && event.path === `/${scenario}/${record.path}`);
      assert.ok(ctx.proxy.events.slice(firstPut + 1).some((event) =>
        event.method === "GET" && event.path === `/${scenario}/${record.path}` && event.status === 200
        && event.delivered), "412 must trigger exact byte readback before reporting byte-conflict");
    }

    const ui2 = await confirmWrite(page);
    assert.ok(ui2.writeError || parseWriteCounts(ui2)?.pending === 1,
      `repeat collision must stay pending: ${JSON.stringify(ui2)}`);
    state = await readState(page);
    assert.equal(state.acks.length, 0);
    assert.deepEqual(fs.readFileSync(collisionPath), collisionBytes, "repeat mismatch must not overwrite");
    puts = ctx.proxy.events.filter((event) =>
      event.method === "PUT" && event.path === `/${scenario}/${record.path}`);
    assert.ok(puts.length === 0 || puts.every((event) => event.status === 412),
      "foreign collision must never be overwritten by a successful PUT");
    assert.deepEqual(ctx.tree(root), { ...before, [record.path]: treeEntry(collisionBytes) });

    await reloadSamePage(page);
    state = await readState(page);
    assertSamePersistentState(edit.state, state, bound.binding, bound.sidecar, title, notes, "mismatch reload");
    assert.deepEqual(fs.readFileSync(collisionPath), collisionBytes);
    assert.deepEqual(ctx.tree(root), { ...before, [record.path]: treeEntry(collisionBytes) });
    assertWriteTransport(ctx, scenario);
    assert.deepEqual(errors, [], "no page errors during mismatch scenario");
  } finally {
    await context.close();
  }
}

async function runTabsScenario(ctx) {
  const scenario = "tabs";
  const endpoint = ctx.endpointFor(scenario);
  const root = ctx.rootFor(scenario);
  const before = ctx.tree(root);
  const context = await ctx.browser.newContext({ serviceWorkers: "block" });
  try {
    const first = await openApp(context, ctx.appOrigin);
    const pageA = first.page;
    await assertPanelWired(pageA);
    const bound = await bindList(pageA, ctx, endpoint, "tabs bind");

    const second = await openApp(context, ctx.appOrigin);
    const pageB = second.page;
    const shared = await readState(pageB);
    assert.equal(findBinding(shared).listId, bound.binding.listId, "second same-context page must share IndexedDB binding");
    await showBoundList(pageB, bound.binding.listId, bound.sidecar.taskId, OLD_TITLE);

    const title = "Browser tab A title «521»";
    const notes = "Notes edited in tab B «521»";
    const editA = await editLocalTask(pageA, {
      binding: bound.binding,
      sidecar: bound.sidecar,
      newTitle: title,
      expectedOutbox: 1,
    });
    assert.deepEqual(ctx.tree(root), before, "tab edit must not write remotely before manual sync");

    await reloadSamePage(pageB);
    const stateB = await readState(pageB);
    assertSamePersistentState(editA.state, stateB, bound.binding, bound.sidecar, title, OLD_NOTES, "tabs B reload");
    await showBoundList(pageB, bound.binding.listId, bound.sidecar.taskId, title);
    const editB = await editLocalTask(pageB, {
      binding: bound.binding,
      sidecar: bound.sidecar,
      newNotes: notes,
      expectedOutbox: 2,
      currentTitle: title,
    });
    const state = await readState(pageA);
    assert.equal(state.outbox.length, 2);
    assert.equal(findBinding(state).seq, 2);
    const pending = pendingBatches(state, bound.binding.listId);
    assert.deepEqual(pending.map((item) => item.seq), [1, 2]);
    assert.equal(pending[0].device, pending[1].device);
    assert.deepEqual(pending.map((item) => item.device), [bound.binding.device, bound.binding.device]);
    const batch1 = decodeOutbox(pending[0]);
    const batch2 = decodeOutbox(pending[1]);
    assert.deepEqual(batch1.changes.map((change) => change.f), ["title"]);
    assert.deepEqual(batch2.changes.map((change) => change.f), ["notes"]);
    assert.ok(batch1.changes[0].t < batch2.changes[0].t, "HLC must increase across same-context pages");
    const expected1 = wireBatch(pending[0].device, 1, [
      { field: "title", value: title, stamp: batch1.changes[0].t },
    ]);
    const expected2 = wireBatch(pending[1].device, 2, [
      { field: "notes", value: notes, stamp: batch2.changes[0].t },
    ]);
    assert.deepEqual(batch1.bytes, expected1);
    assert.deepEqual(batch2.bytes, expected2);
    assert.deepEqual(ctx.tree(root), before, "two local tab edits must not write before manual sync");

    await inspectAndSelect(pageA, ctx, endpoint, HOME);
    const heldPromise = ctx.proxy.holdNextPut((eventPath) => eventPath.startsWith(`/${scenario}/lists/log/`));
    const syncA = confirmWrite(pageA);
    const held = await withTimeout(heldPromise, 15000, "tabs held PUT");
    assert.equal(held.record.status, 201, "held PUT must have committed upstream first");
    assert.equal(held.record.held, true);
    const syncB = (async () => {
      await inspectAndSelect(pageB, ctx, endpoint, HOME);
      return confirmWrite(pageB);
    })();
    try {
      const uiB = await withTimeout(syncB, 12000, "tabs B busy refusal while A holds the lock");
      assert.match(`${uiB.writeError} ${uiB.writeStatus} ${uiB.writeResult}`, /busy|another tab|already running/i,
        "another tab must explicitly refuse rather than queue a second write");
      const heldPuts = ctx.proxy.events.filter((event) =>
        event.method === "PUT" && event.path.startsWith(`/${scenario}/lists/log/`));
      assert.equal(heldPuts.length, 1, "second page must not issue a concurrent duplicate PUT");
      assert.equal(Object.keys(ctx.tree(root)).length, Object.keys(before).length + 1,
        "held PUT committed exactly one new log object before its response was released");
    } finally {
      held.release();
    }
    const uiA = await withTimeout(syncA, 30000, "tabs sync A");
    if (uiA.writeError) throw new Error(`tabs sync A failed: ${uiA.writeError}`);

    let finalState = await readState(pageA);
    for (let pass = 0; pass < 4 && pendingBatches(finalState, bound.binding.listId).length; pass += 1) {
      const ui = await syncManual(pageA, ctx, endpoint);
      assertWriteSuccess(ui, "tabs drain");
      finalState = await readState(pageA);
    }
    assert.equal(pendingBatches(finalState, bound.binding.listId).length, 0, "both tab edits must be acknowledged");
    assert.equal(finalState.bindings.length, 1, "second page must not create a duplicate binding");
    assert.equal(finalState.acks.length, 2);
    assert.deepEqual(finalState.acks.map((item) => item.seq).sort(), [1, 2]);
    assertTree(ctx, root, before, {
      [pending[0].path]: expected1,
      [pending[1].path]: expected2,
    });
    const records = assertWriteTransport(ctx, scenario);
    const puts = records.filter((event) => event.method === "PUT");
    assert.equal(puts.length, 2, "each immutable batch must be sent exactly once when no response was lost");
    assert.deepEqual([...new Set(puts.map((event) => event.path))].sort(),
      [pending[0].path, pending[1].path].map((item) => `/${scenario}/${item}`).sort());
    assert.ok(puts.every((event) => event.status === 201 && event.delivered && !event.dropped));
    assertNoSecret(finalState, ctx.password, "tabs final");
    const stateBAfter = await readState(pageB);
    assert.equal(findBinding(stateBAfter).seq, 2);
    assertNoSecret(stateBAfter, ctx.password, "tabs B final");
    assert.deepEqual(first.errors, [], "no page errors in tab A");
    assert.deepEqual(second.errors, [], "no page errors in tab B");
  } finally {
    await context.close();
  }
}

async function runNativeRoundTrip(ctx, loss) {
  const nativeWork = path.join(ctx.tempRoot, "native-loss");
  const native = await startNativeProcess({
    binary: ctx.nativeBinary,
    homeDir: path.join(nativeWork, "home"),
    dataDir: path.join(nativeWork, "data"),
    syncUrl: `${ctx.davBase}loss/`,
    username: ctx.username,
    password: ctx.password,
  });
  let nativeRows;
  try {
    const pull = await native.call("sync");
    assert.ok(pull.pulled > 0, `native pull should read the browser journal: ${JSON.stringify(pull)}`);
    const task = await native.request(`task?id=${encodeURIComponent(TASK)}`);
    assert.equal(task.task.title, loss.title, "native HTTP task title after pull");
    assert.equal(task.task.notes, loss.notes, "native HTTP task notes after pull");
    const before = await readNativeState(native.dataDir, TASK);
    assert.equal(before.rows.length, 159);
    assert.deepEqual(
      canonicalRows(rowsExcept(before.rows, ["title", "notes"])),
      canonicalRows(rowsExcept(ctx.rows, ["title", "notes"])),
      "native pull must preserve the other 157 native registers",
    );
    const titleRow = rowFor(before.rows, "title");
    const notesRow = rowFor(before.rows, "notes");
    assert.equal(titleRow[3], loss.title);
    assert.equal(notesRow[3], loss.notes);
    assert.equal(titleRow[4], loss.stamps.title);
    assert.equal(notesRow[4], loss.stamps.notes);
    assert.equal(before.peers[loss.device], 1, "native peer cursor must record the browser journal");

    const treeAfterPull = ctx.tree(loss.root);
    for (const [relative, hash] of Object.entries(loss.preNativeTree)) {
      assert.equal(treeAfterPull[relative], hash, `native pull must not modify ${relative}`);
    }
    assert.equal(treeAfterPull[loss.browserLogPath], treeEntry(loss.browserLogBytes));

    await native.call("setTitle", { id: TASK, value: REPLY_TITLE });
    await native.call("setNotes", { id: TASK, value: REPLY_NOTES });
    const push = await native.call("sync");
    assert.ok(push.pushed > 0, `native push should write its journal: ${JSON.stringify(push)}`);
    const after = await readNativeState(native.dataDir, TASK);
    assert.deepEqual(
      canonicalRows(rowsExcept(after.rows, ["title", "notes"])),
      canonicalRows(rowsExcept(ctx.rows, ["title", "notes"])),
      "native push must preserve the other 157 native registers",
    );
    const titleAfter = rowFor(after.rows, "title");
    const notesAfter = rowFor(after.rows, "notes");
    assert.equal(titleAfter[3], REPLY_TITLE);
    assert.equal(notesAfter[3], REPLY_NOTES);
    assert.ok(titleAfter[4] > loss.stamps.title);
    assert.ok(notesAfter[4] > loss.stamps.notes);
    assert.equal(titleAfter[4].endsWith(`-${loss.device}`), false, "native edit uses its own device id");
    assert.equal(notesAfter[4].endsWith(`-${loss.device}`), false);

    const repeat = await native.call("sync");
    assert.deepEqual({ pulled: repeat.pulled, pushed: repeat.pushed }, { pulled: 0, pushed: 0 });
    const repeatState = await readNativeState(native.dataDir, TASK);
    assert.deepEqual(repeatState.rows, after.rows, "repeat native sync must be a no-op");
    assert.deepEqual(repeatState.peers, after.peers, "repeat native sync must not change peers");

    const nativeDevice = titleAfter[4].split("-").at(-1);
    const logDir = path.join(loss.root, "lists", "log");
    const nativeLogs = fs.readdirSync(logDir)
      .filter((name) => name.startsWith(`${nativeDevice}-`) && name.endsWith(".jsonl"))
      .map((name) => fs.readFileSync(path.join(logDir, name), "utf8"));
    assert.ok(nativeLogs.some((text) =>
      text.includes(`"v":${JSON.stringify(REPLY_TITLE)}`)
      && text.includes(`"v":${JSON.stringify(REPLY_NOTES)}`)
      && text.includes(titleAfter[4]) && text.includes(notesAfter[4])),
      "remote native journal must contain the native title/notes changes");
    const treeAfterPush = ctx.tree(loss.root);
    for (const [relative, hash] of Object.entries(loss.preNativeTree)) {
      assert.equal(treeAfterPush[relative], hash, `native push must keep ${relative} immutable`);
    }
    nativeRows = after.rows;
  } finally {
    await native.stop();
  }

  const endpoint = loss.endpoint;
  const context = await ctx.browser.newContext({ serviceWorkers: "block" });
  try {
    const { page, errors } = await openApp(context, ctx.appOrigin);
    await assertPanelWired(page);
    const eventIndex = ctx.proxy.events.length;
    const before = ctx.tree(loss.root);
    const bound = await bindList(page, ctx, endpoint, "native fresh import bind", REPLY_TITLE, REPLY_NOTES);
    const state = await readState(page);
    const localTask = state.tasks.find((item) => item.id === bound.sidecar.taskId);
    assert.ok(localTask);
    assert.equal(localTask.title, REPLY_TITLE, "fresh browser import must show the native title");
    assert.equal(localTask.notes, REPLY_NOTES, "fresh browser import must show the native notes");
    assert.equal(bound.binding.seq, 0);
    assert.equal(state.outbox.length, 0);
    assert.equal(state.acks.length, 0);
    assert.deepEqual(ctx.tree(loss.root), before, "fresh import must not write to the remote vault");
    const newEvents = ctx.proxy.events.slice(eventIndex);
    assert.ok(newEvents.every((event) => ["GET", "PROPFIND", "OPTIONS"].includes(event.method)),
      "fresh import must be read-only");
    const actual = await page.evaluate(async ({ endpoint: url, username, password }) => {
      const { readWebdavVault } = await import("/webdav-read.mjs");
      const inventory = await readWebdavVault({ endpoint: url, username, password });
      return [...inventory.registers.values()]
        .map((register) => [register.kind, register.id, register.field, register.value, register.stamp])
        .sort((left, right) => {
          for (const index of [0, 1, 2]) {
            if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
          }
          return 0;
        });
    }, { endpoint, username: ctx.username, password: ctx.password });
    assert.equal(canonicalRows(actual), canonicalRows(nativeRows),
      "production browser reader must match the native SQLite projection after the native round trip");
    assertNoSecret(state, ctx.password, "native fresh import");
    assert.deepEqual(errors, [], "no page errors during native fresh import");
  } finally {
    await context.close();
  }
  return { nativeRowsCount: nativeRows.length, replyTitle: REPLY_TITLE, replyNotes: REPLY_NOTES };
}

export async function runProductAcceptance(ctx) {
  const started = Date.now();
  const timing = (label) => {
    if (process.env.WEBDAV_PRODUCT_TIMING) {
      console.log(`[timing] ${label}: ${((Date.now() - started) / 1000).toFixed(1)}s`);
    }
  };
  timing("start");
  const loss = await runLossScenario(ctx);
  timing("loss");
  console.log("PASS product control: lost response after exact commit, reload/revisit IndexedDB, 412 + exact readback");
  const ordinary = await runOrdinaryScenario(ctx);
  timing("ordinary");
  console.log("PASS product control: ordinary delivered 201 + fresh readback, reload, repeat no-op");
  const mismatch = await runMismatchScenario(ctx);
  timing("mismatch");
  console.log("PASS product control: equal-length byte mismatch rejected without overwrite");
  const tabs = await runTabsScenario(ctx);
  timing("tabs");
  console.log("PASS product control: two same-context pages share IndexedDB and serialize manual sync");
  const native = await runNativeRoundTrip(ctx, loss);
  timing("native");
  console.log("PASS product control: original Rust v0.8.10 pull/push round trip, 157 other registers preserved");
  return { loss, ordinary, mismatch, tabs, native };
}
