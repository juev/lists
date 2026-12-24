// Explicit low-level WebDAV return coordinator (WW6/WW7): read-only preview of
// browser-only edits against the original format-2 vault, then one bounded,
// conditional, verified append of only the selected preview rows. No database
// writes, credential persistence, retries, list/filter/attachment/delete changes.
// The returned preview carries a private WeakMap receipt; apply rechecks source/vault.

import { readWebdavInventory } from "./webdav-read.mjs";
import { appendWebdavBatch } from "./webdav-append.mjs";
import { WebdavRunError, canonicalEndpoint, normalizeCredentials, canonicalJson, cloneJson, withVaultLock, readStableInventory, webdavLockIdentity } from "./webdav-run.mjs";
import { MAX_WEBDAV_BATCH_BYTES, encodeWebdavBatch, createWebdavClock, tickWebdavClock } from "./webdav-store.mjs";
import { previewReturn, planReturn } from "./browser-return.mjs";

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const OPTION_KEYS = ["endpoint", "username", "password", "listId", "signal"];
const receipts = new WeakMap();
const fail = (code, message) => { throw new WebdavRunError(code, message); };
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const emptyResult = () => ({ status: "empty", applied: 0, written: false, path: null, device: null, seq: null, httpStatus: null });

function normalizeOptions(options) {
  if (!isPlainObject(options)) fail("invalid-selection", "WebDAV return options must be a plain object.");
  for (const key of Object.keys(options)) if (!OPTION_KEYS.includes(key)) fail("invalid-selection", `Unsupported WebDAV return option: ${key}`);
  if (typeof options.listId !== "string" || !options.listId || CONTROL_RE.test(options.listId) || options.listId === "inbox") {
    fail("invalid-selection", "WebDAV return listId must be a bindable native list identifier.");
  }
  const endpoint = canonicalEndpoint(options.endpoint);
  const credentials = normalizeCredentials(options.username, options.password);
  return { endpoint, username: credentials.username, password: credentials.password, account: credentials.account, listId: options.listId, signal: options.signal };
}

async function loadNormalizedSource(loadSource) {
  if (typeof loadSource !== "function") throw new TypeError("WebDAV return requires an async loadSource() function.");
  const source = await loadSource();
  if (!isPlainObject(source) || !hasOwn(source, "base") || !hasOwn(source, "browser")) fail("invalid-source", "WebDAV return source must provide base and browser JSON snapshots.");
  const strip = (snapshot, label) => {
    if (!isPlainObject(snapshot)) fail("invalid-source", `WebDAV return ${label} snapshot must be a plain object.`);
    const out = {};
    for (const [key, value] of Object.entries(snapshot)) if (key !== "exported") out[key] = cloneJson(value);
    return out;
  };
  return { base: strip(source.base, "base"), browser: strip(source.browser, "browser") };
}

function preflightVaultId(inventory, endpoint) {
  if (!inventory?.vault?.id || inventory.strict !== true || inventory.complete !== true || typeof inventory.identity !== "string" || !inventory.identity || !(inventory.vaultHeader instanceof Uint8Array)) fail("invalid-inventory", "WebDAV return inventory is incomplete.");
  if (inventory.endpoint !== endpoint) fail("endpoint-mismatch", "WebDAV inventory endpoint does not match the selected endpoint.");
  if (inventory.vault.format !== 2) fail("unsupported-vault", "Only plaintext format-2 WebDAV vaults are supported.");
  return inventory.vault.id;
}

const fingerprint = (source, inventory) => canonicalJson({ source, identity: inventory.identity, header: Array.from(inventory.vaultHeader) });

function selectKeys(preview, selectedKeys) {
  if (!Array.isArray(selectedKeys)) fail("invalid-selection", "WebDAV return selection must be an array of preview keys.");
  const keys = selectedKeys.slice();
  const rows = new Map(preview.rows.map((row) => [row.key, row]));
  const seen = new Set();
  for (const key of keys) {
    if (typeof key !== "string" || !key || CONTROL_RE.test(key) || seen.has(key)) fail("invalid-selection", "WebDAV return selection contains a malformed or duplicate key.");
    seen.add(key);
    const row = rows.get(key);
    if (!row) fail("invalid-selection", "WebDAV return selection refers to an unknown preview row.");
    if (row.kind !== "update" && row.kind !== "create") fail("invalid-selection", "Only update or create preview rows may be selected.");
  }
  return keys;
}

function chooseReturnDevice(inventory) {
  const used = new Set(Object.keys(inventory.cursors ?? {}));
  for (const source of inventory.sources ?? []) if (typeof source?.device === "string") used.add(source.device);
  const collections = Object.values(inventory.collections ?? {});
  for (const collection of collections) for (const name of collection?.names ?? []) {
    const match = /^([0-9a-f]{12})-/.exec(name);
    if (match) used.add(match[1]);
  }
  if (!globalThis.crypto?.getRandomValues) fail("device-unavailable", "Secure random return device generation is unavailable.");
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6));
    const device = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const name = `${device}-${String(1).padStart(10, "0")}.jsonl`;
    if (!used.has(device) && !collections.some((collection) => collection?.names?.includes(name))) return device;
  }
  fail("device-unavailable", "Could not allocate an unused WebDAV return device identifier.");
}

export async function inspectReturn(options, loadSource) {
  const selected = normalizeOptions(options);
  const source = await loadNormalizedSource(loadSource);
  const preflight = await readWebdavInventory({ endpoint: selected.endpoint, username: selected.username, password: selected.password, signal: selected.signal });
  const vaultId = preflightVaultId(preflight, selected.endpoint);
  return withVaultLock(webdavLockIdentity(selected.endpoint, vaultId), selected.signal, async () => {
    if (selected.signal?.aborted) fail("aborted", "WebDAV return was cancelled.");
    const inventory = await readStableInventory({ ...selected, vaultId });
    const preview = previewReturn({ base: source.base, browser: source.browser, inventory, listId: selected.listId });
    const shown = { rows: cloneJson(preview.rows) };
    receipts.set(shown, { endpoint: selected.endpoint, account: selected.account, listId: selected.listId, vaultId: inventory.vault.id, fingerprint: fingerprint(source, inventory) });
    return shown;
  });
}

export async function applyReturn(options, loadSource, preview, selectedKeys) {
  const selected = normalizeOptions(options);
  const receipt = receipts.get(preview);
  if (!receipt) fail("invalid-preview", "WebDAV return preview was not produced by inspectReturn; preview again.");
  if (receipt.endpoint !== selected.endpoint || receipt.account !== selected.account || receipt.listId !== selected.listId) {
    fail("preview-mismatch", "WebDAV return preview does not match the selected endpoint, account or list.");
  }
  if (!Array.isArray(preview.rows)) fail("invalid-preview", "WebDAV return preview must contain rows.");
  const keys = selectKeys(preview, selectedKeys);
  if (!keys.length) return emptyResult();
  if (selected.signal?.aborted) fail("aborted", "WebDAV return was cancelled.");
  return withVaultLock(webdavLockIdentity(selected.endpoint, receipt.vaultId), selected.signal, async () => {
    if (selected.signal?.aborted) fail("aborted", "WebDAV return was cancelled.");
    const inventory = await readStableInventory({ ...selected, vaultId: receipt.vaultId });
    const source = await loadNormalizedSource(loadSource);
    const freshPreview = previewReturn({ base: source.base, browser: source.browser, inventory, listId: selected.listId });
    if (fingerprint(source, inventory) !== receipt.fingerprint || canonicalJson(preview.rows) !== canonicalJson(freshPreview.rows)) {
      fail("stale-preview", "WebDAV return preview is stale because the source or vault changed; preview again.");
    }
    const { changes } = planReturn({ rows: freshPreview.rows }, keys);
    if (!changes.length) return emptyResult();
    if (!Number.isSafeInteger(inventory.appendCapacity) || inventory.appendCapacity < 1) fail("append-capacity", "WebDAV vault has no stable fresh append capacity; no changes were written.");
    const device = chooseReturnDevice(inventory);
    const seq = 1;
    const path = `lists/log/${device}-${String(seq).padStart(10, "0")}.jsonl`;
    const clock = createWebdavClock(inventory.registers);
    const now = Date.now();
    const encoded = changes.map((change) => ({ id: change.id, field: change.f, value: change.v, stamp: tickWebdavClock(clock, now, device) }));
    const bytes = encodeWebdavBatch(device, seq, encoded);
    if (bytes.byteLength > MAX_WEBDAV_BATCH_BYTES) fail("batch-too-large", "WebDAV return batch exceeds the 1 MiB transport byte limit.");
    const result = await appendWebdavBatch({ endpoint: selected.endpoint, username: selected.username, password: selected.password, vaultHeader: new Uint8Array(inventory.vaultHeader), path, bytes, signal: selected.signal });
    const receiptOk = result?.state === "acked" && result.readback === true && result.path === path && result.verifiedBytes === bytes.byteLength
      && ((result.httpStatus === 201 && result.wrote === true) || (result.httpStatus === 412 && result.wrote === false));
    if (!receiptOk) {
      if (result?.state === "pending") fail("pending", `WebDAV return append is uncertain (${result.reason ?? "unknown"}); preview again before retrying.`);
      fail("append-failed", `WebDAV return append failed (${result?.reason ?? "unknown"}); preview again before retrying.`);
    }
    return { status: "ok", applied: changes.length, written: result.wrote === true, path, device, seq, httpStatus: result.httpStatus };
  });
}
