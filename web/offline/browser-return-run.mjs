// Explicit low-level WebDAV return coordinator (WW6/WW7/WW8): read-only preview
// of browser-only edits against the original format-2 or format-4 vault, then
// one bounded, conditional, verified append of only the selected preview rows.
// No database writes to the lists database, credential persistence, retries,
// list/filter/attachment/delete changes. The returned preview carries a private
// WeakMap receipt; apply rechecks source/vault and refuses any format downgrade.
// A standalone IndexedDB store holds one bounded staged receipt written only
// at confirmed apply; it records the exact staged path/device/seq/changes (no
// keys, passphrases or passwords) and blocks new paths after an uncertain send
// until exact read-only confirmation or explicit resolution of that path.

import { readWebdavInventory } from "./webdav-read.mjs";
import { appendWebdavBatch } from "./webdav-append.mjs";
import { unlockSealedVault } from "./webdav-seal.mjs";
import { WebdavRunError, canonicalEndpoint, normalizeCredentials, canonicalJson, cloneJson, withVaultLock, webdavLockIdentity, requireWebdavWriteReady } from "./webdav-run.mjs";
import { MAX_WEBDAV_BATCH_BYTES, encodeWebdavBatch, createWebdavClock, tickWebdavClock } from "./webdav-store.mjs";
import { previewReturn, planReturn } from "./browser-return.mjs";

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const OPTION_KEYS = ["endpoint", "username", "password", "passphrase", "listId", "signal"];
const receipts = new WeakMap();
const STAGE_DB_NAME = "lists-browser-return-staged";
const STAGE_DB_VERSION = 1;
const STAGE_STORE_NAME = "staged";
const STAGE_PATH_RE = /^lists\/log\/([0-9a-f]{12})-(\d{10})\.jsonl$/;
const NATIVE_STAMP_RE = /^([0-9a-f]{12})-([0-9a-f]{4})-([0-9a-f]{12})$/;
const MAX_STAGED_READ_BYTES = MAX_WEBDAV_BATCH_BYTES + 4096;
const fail = (code, message) => { throw new WebdavRunError(code, message); };
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const emptyResult = () => ({ status: "empty", applied: 0, written: false, path: null, device: null, seq: null, httpStatus: null });
const passphraseRequested = (selected) => typeof selected.passphrase === "string" && selected.passphrase.length > 0;

function normalizeOptions(options) {
  if (!isPlainObject(options)) fail("invalid-selection", "WebDAV return options must be a plain object.");
  for (const key of Object.keys(options)) if (!OPTION_KEYS.includes(key)) fail("invalid-selection", `Unsupported WebDAV return option: ${key}`);
  if (typeof options.listId !== "string" || !options.listId || CONTROL_RE.test(options.listId) || options.listId === "inbox") {
    fail("invalid-selection", "WebDAV return listId must be a bindable native list identifier.");
  }
  if (options.passphrase !== undefined && options.passphrase !== null && typeof options.passphrase !== "string") {
    fail("invalid-passphrase", "WebDAV return passphrase must be a string.");
  }
  const endpoint = canonicalEndpoint(options.endpoint);
  const credentials = normalizeCredentials(options.username, options.password);
  return {
    endpoint, username: credentials.username, password: credentials.password, account: credentials.account,
    passphrase: options.passphrase, listId: options.listId, signal: options.signal,
  };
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

function preflightVault(inventory, endpoint, hasPassphrase) {
  if (!inventory?.vault?.id || inventory.strict !== true || inventory.complete !== true || typeof inventory.identity !== "string" || !inventory.identity || !(inventory.vaultHeader instanceof Uint8Array)) fail("invalid-inventory", "WebDAV return inventory is incomplete.");
  if (inventory.endpoint !== endpoint) fail("endpoint-mismatch", "WebDAV inventory endpoint does not match the selected endpoint.");
  if (inventory.vault.format !== 2 && inventory.vault.format !== 4) fail("unsupported-vault", "Only plaintext format-2 or encrypted format-4 WebDAV vaults are supported.");
  if (hasPassphrase && inventory.vault.format !== 4) fail("vault-changed", "WebDAV return passphrase was provided for a plaintext format-2 vault; refusing downgrade.");
  return { id: inventory.vault.id, format: inventory.vault.format, header: new Uint8Array(inventory.vaultHeader) };
}

const bytesEqual = (left, right) => {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) return false;
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) if (left[index] !== right[index]) return false;
  return true;
};

async function sha256HexBytes(bytes) {
  if (!globalThis.crypto?.subtle) fail("crypto-unavailable", "SHA-256 staging digests need WebCrypto in a secure context.");
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function sha256HexText(text) {
  return sha256HexBytes(new TextEncoder().encode(text));
}

function stagedContentPayload(record) {
  return {
    version: record.version, scope: record.scope, endpoint: record.endpoint,
    account: record.account, listId: record.listId, vaultId: record.vaultId,
    format: record.format, path: record.path, device: record.device, seq: record.seq,
    changes: record.changes, vaultHeaderDigest: record.vaultHeaderDigest,
    inventoryIdentity: record.inventoryIdentity, sourceDigest: record.sourceDigest,
    previewDigest: record.previewDigest, selectedKeys: record.selectedKeys,
  };
}

async function stagedContentDigest(record) {
  return sha256HexText(canonicalJson(stagedContentPayload(record)));
}

function assertStagedContentDigest(record) {
  return stagedContentDigest(record).then((digest) => {
    if (digest !== record.contentDigest) {
      fail("staged-corrupt", "A retained WebDAV return staged receipt failed its content digest check; resolve it before another write.");
    }
    return record;
  });
}

function assertStagedFreshness(record, inventory) {
  let maxStamp = null;
  if (inventory?.registers instanceof Map) {
    for (const register of inventory.registers.values()) {
      const stamp = register?.stamp;
      if (typeof stamp === "string" && (maxStamp === null || stamp > maxStamp)) maxStamp = stamp;
    }
  }
  let previous = maxStamp;
  for (const change of record.changes) {
    if (previous !== null && !(change.stamp > previous)) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed because its staged stamp is not strictly fresh and monotonic against the current register HLC (${change.stamp}); the staged receipt remains pending.`);
    }
    previous = change.stamp;
  }
}

function inventoryMatchesSelection(inventory, selection, label) {
  if (!inventory || inventory.strict !== true || inventory.complete !== true
    || typeof inventory.identity !== "string" || !inventory.identity
    || !inventory.vault || !(inventory.vaultHeader instanceof Uint8Array)) {
    fail("invalid-inventory", `WebDAV ${label} inventory is incomplete.`);
  }
  if (inventory.endpoint !== selection.endpoint) {
    fail("endpoint-mismatch", "WebDAV inventory endpoint does not match the selected endpoint.");
  }
  if (inventory.vault.format !== 2 && inventory.vault.format !== 4) {
    fail("unsupported-vault", "Only plaintext format-2 or encrypted format-4 WebDAV vaults are supported.");
  }
  if (inventory.vault.id !== selection.vaultId) {
    fail("vault-mismatch", "WebDAV vault identifier does not match the inspected vault.");
  }
  const mismatchCode = selection.mismatchCode ?? "vault-changed";
  if (selection.expectedFormat !== undefined && inventory.vault.format !== selection.expectedFormat) {
    fail(mismatchCode, `WebDAV vault format changed from ${selection.expectedFormat} to ${inventory.vault.format}; no changes were made.`);
  }
  if (selection.expectedHeader instanceof Uint8Array && !bytesEqual(inventory.vaultHeader, selection.expectedHeader)) {
    fail(mismatchCode, "WebDAV vault header changed since it was inspected; preview again.");
  }
}

function stableInventory(first, second) {
  return first.identity === second.identity
    && first.endpoint === second.endpoint
    && first.vault.id === second.vault.id
    && first.vault.format === second.vault.format
    && bytesEqual(first.vaultHeader, second.vaultHeader);
}

async function readStableInventory(selected) {
  const options = {
    endpoint: selected.endpoint, username: selected.username, password: selected.password,
    passphrase: selected.passphrase, signal: selected.signal,
  };
  const first = await readWebdavInventory(options);
  inventoryMatchesSelection(first, selected, "first");
  const second = await readWebdavInventory(options);
  inventoryMatchesSelection(second, selected, "second");
  if (!stableInventory(first, second)) {
    fail("unstable-inventory", "WebDAV vault inventory changed between reads; no changes were made.");
  }
  if (!Number.isSafeInteger(first.appendCapacity) || first.appendCapacity < 0
    || !Number.isSafeInteger(second.appendCapacity) || second.appendCapacity < 0
    || first.appendCapacity !== second.appendCapacity) {
    fail("append-capacity", "WebDAV inventory did not report a stable fresh append capacity; no changes were made.");
  }
  if (selected.signal?.aborted) fail("aborted", "WebDAV sync was cancelled.");
  return second;
}

const fingerprint = (source, inventory) => canonicalJson({
  source, identity: inventory.identity, format: inventory.vault.format,
  header: Array.from(inventory.vaultHeader),
});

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

// Standalone bounded staged receipt store. Preview only reads it when the
// database already exists and never creates it; the first write happens at a
// confirmed apply immediately before the conditional PUT is sent.
const requestResult = (request) => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error || new Error("IndexedDB request failed."));
});

const transactionDone = (transaction) => new Promise((resolve, reject) => {
  transaction.oncomplete = () => resolve();
  transaction.onerror = () => reject(transaction.error || new Error("IndexedDB transaction failed."));
  transaction.onabort = () => reject(transaction.error || new Error("IndexedDB transaction aborted."));
});

const stagedScope = (selected) => canonicalJson([selected.endpoint, selected.account, selected.vaultId]);

async function stageDbPresent() {
  if (!globalThis.indexedDB || typeof globalThis.indexedDB.databases !== "function") {
    fail("staged-store-unavailable", "IndexedDB database listing is unavailable; WebDAV return cannot rule out retained staged receipts without creating storage.");
  }
  let databases;
  try {
    databases = await globalThis.indexedDB.databases();
  } catch {
    fail("staged-store-unavailable", "IndexedDB database listing failed; WebDAV return cannot rule out retained staged receipts without creating storage.");
  }
  if (!Array.isArray(databases)) {
    fail("staged-store-unavailable", "IndexedDB database listing returned an invalid result; WebDAV return cannot rule out retained staged receipts.");
  }
  return databases.some((entry) => entry?.name === STAGE_DB_NAME);
}

function openExistingStageDb() {
  return new Promise((resolve, reject) => {
    const request = globalThis.indexedDB.open(STAGE_DB_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB open failed."));
  });
}

async function readAllStagedRecords() {
  const present = await stageDbPresent();
  if (!present) return [];
  let db;
  try {
    db = await openExistingStageDb();
  } catch {
    fail("staged-store-unavailable", "Could not read retained WebDAV return staged receipts.");
  }
  try {
    if (!db.objectStoreNames.contains(STAGE_STORE_NAME)) return [];
    const transaction = db.transaction(STAGE_STORE_NAME, "readonly");
    const done = transactionDone(transaction);
    const rows = await requestResult(transaction.objectStore(STAGE_STORE_NAME).getAll());
    await done;
    return Array.isArray(rows) ? rows : [];
  } catch {
    fail("staged-store-unavailable", "Could not read retained WebDAV return staged receipts.");
  } finally {
    db.close();
  }
}

function validateStagedRecord(record) {
  const corrupt = () => fail("staged-corrupt", "A retained WebDAV return staged receipt is malformed; resolve it before another write.");
  const digestRe = /^[0-9a-f]{64}$/;
  if (!isPlainObject(record)) corrupt();
  if (record.version !== 1 || typeof record.scope !== "string"
    || typeof record.endpoint !== "string" || typeof record.account !== "string"
    || typeof record.listId !== "string" || typeof record.vaultId !== "string" || !record.vaultId
    || (record.format !== 2 && record.format !== 4)
    || typeof record.path !== "string" || typeof record.device !== "string"
    || !Number.isSafeInteger(record.seq) || record.seq < 1
    || !Array.isArray(record.changes) || record.changes.length === 0
    || typeof record.vaultHeaderDigest !== "string" || !digestRe.test(record.vaultHeaderDigest)
    || typeof record.inventoryIdentity !== "string" || !digestRe.test(record.inventoryIdentity)
    || typeof record.sourceDigest !== "string" || !digestRe.test(record.sourceDigest)
    || typeof record.previewDigest !== "string" || !digestRe.test(record.previewDigest)
    || typeof record.contentDigest !== "string" || !digestRe.test(record.contentDigest)
    || !Array.isArray(record.selectedKeys) || record.selectedKeys.length === 0
    || record.selectedKeys.some((key) => typeof key !== "string" || !key)) corrupt();
  const match = STAGE_PATH_RE.exec(record.path);
  if (!match || match[1] !== record.device || Number(match[2]) !== record.seq) corrupt();
  let previousStamp = null;
  for (const change of record.changes) {
    if (!isPlainObject(change) || typeof change.id !== "string" || typeof change.field !== "string"
      || typeof change.value !== "string" || typeof change.stamp !== "string") corrupt();
    const stampMatch = NATIVE_STAMP_RE.exec(change.stamp);
    if (!stampMatch || stampMatch[3] !== record.device
      || Number.parseInt(stampMatch[1], 16) === 0) corrupt();
    if (previousStamp !== null && !(change.stamp > previousStamp)) corrupt();
    previousStamp = change.stamp;
  }
  try {
    const bytes = encodeWebdavBatch(record.device, record.seq, record.changes);
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > MAX_WEBDAV_BATCH_BYTES) corrupt();
  } catch {
    corrupt();
  }
  return record;
}

async function readStagedRecords(selected) {
  const scope = stagedScope(selected);
  const rows = await readAllStagedRecords();
  const records = rows
    .filter((record) => isPlainObject(record) && record.scope === scope)
    .map(validateStagedRecord);
  for (const record of records) await assertStagedContentDigest(record);
  return records;
}

async function writeStagedRecord(record) {
  if (!globalThis.indexedDB) fail("staged-store-unavailable", "A durable staged receipt is required before writing; IndexedDB is unavailable.");
  let db;
  try {
    db = await new Promise((resolve, reject) => {
      const request = globalThis.indexedDB.open(STAGE_DB_NAME, STAGE_DB_VERSION);
      request.onupgradeneeded = () => {
        const upgraded = request.result;
        if (!upgraded.objectStoreNames.contains(STAGE_STORE_NAME)) {
          upgraded.createObjectStore(STAGE_STORE_NAME, { keyPath: "scope" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("IndexedDB open failed."));
      request.onblocked = () => reject(new Error("IndexedDB open blocked."));
    });
  } catch {
    fail("staged-store-unavailable", "Could not persist the WebDAV return staged receipt; no write was sent.");
  }
  try {
    const transaction = db.transaction(STAGE_STORE_NAME, "readwrite");
    const done = transactionDone(transaction);
    transaction.objectStore(STAGE_STORE_NAME).put(record);
    await done;
  } catch {
    fail("staged-store-unavailable", "Could not persist the WebDAV return staged receipt; no write was sent.");
  } finally {
    db.close();
  }
}

async function maybeDeleteStageDb() {
  let present;
  try { present = await stageDbPresent(); } catch { return; }
  if (!present) return;
  let rows;
  try { rows = await readAllStagedRecords(); } catch { return; }
  if (rows.length) return;
  await new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(); } };
    try {
      const request = globalThis.indexedDB.deleteDatabase(STAGE_DB_NAME);
      request.onsuccess = finish;
      request.onerror = finish;
      request.onblocked = finish;
    } catch { finish(); }
  });
}

async function deleteStagedScopes(scopes) {
  if (!scopes.length) return;
  let present;
  try { present = await stageDbPresent(); } catch { fail("staged-store-unavailable", "Could not clear the WebDAV return staged receipt."); }
  if (!present) return;
  let db;
  try {
    db = await openExistingStageDb();
  } catch {
    fail("staged-store-unavailable", "Could not clear the WebDAV return staged receipt.");
  }
  try {
    if (db.objectStoreNames.contains(STAGE_STORE_NAME)) {
      const transaction = db.transaction(STAGE_STORE_NAME, "readwrite");
      const done = transactionDone(transaction);
      const store = transaction.objectStore(STAGE_STORE_NAME);
      for (const scope of scopes) store.delete(scope);
      await done;
    }
  } catch {
    fail("staged-store-unavailable", "Could not clear the WebDAV return staged receipt.");
  } finally {
    db.close();
  }
  await maybeDeleteStageDb();
}

async function deleteStagedRecordQuietly(scope) {
  try { await deleteStagedScopes([scope]); } catch { /* retained receipt stays verifiable/resolvable */ }
}

function basicAuthHeader(username, password) {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

async function fetchStagedObject(selected, path, signal) {
  let url;
  try {
    const base = new URL(selected.endpoint);
    url = new URL(path, base);
    if (url.origin !== base.origin || url.pathname !== `${base.pathname}${path}`
      || url.username || url.password || url.search || url.hash) {
      return { ok: false, reason: "invalid-path" };
    }
  } catch {
    return { ok: false, reason: "invalid-path" };
  }
  const headers = {};
  if (selected.username !== undefined) headers.Authorization = basicAuthHeader(selected.username, selected.password);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 15000);
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    let response;
    try {
      response = await fetch(url.href, {
        method: "GET", headers, redirect: "error", credentials: "omit",
        cache: "no-store", referrerPolicy: "no-referrer", signal: controller.signal,
      });
    } catch {
      return { ok: false, reason: signal?.aborted ? "aborted" : timedOut ? "timeout" : "network" };
    }
    const cancel = async () => { try { await response.body?.cancel(); } catch { /* closed */ } };
    if (response.status === 404) { await cancel(); return { ok: false, reason: "missing" }; }
    if (response.status !== 200) { await cancel(); return { ok: false, reason: `http-${response.status}` }; }
    const declared = response.headers.get("content-length");
    if (declared !== null && (!Number.isFinite(Number(declared)) || Number(declared) > MAX_STAGED_READ_BYTES)) {
      await cancel();
      return { ok: false, reason: "too-large" };
    }
    let bytes;
    if (!response.body) {
      bytes = new Uint8Array(await response.arrayBuffer());
    } else {
      const reader = response.body.getReader();
      const chunks = [];
      let size = 0;
      try {
        for (;;) {
          const step = await reader.read();
          if (step.done) break;
          size += step.value.byteLength;
          if (size > MAX_STAGED_READ_BYTES) {
            try { await reader.cancel(); } catch { /* closed */ }
            return { ok: false, reason: "too-large" };
          }
          chunks.push(step.value);
        }
      } finally {
        try { reader.releaseLock(); } catch { /* released */ }
      }
      bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    }
    if (bytes.byteLength > MAX_STAGED_READ_BYTES) return { ok: false, reason: "too-large" };
    return { ok: true, bytes };
  } catch {
    return { ok: false, reason: signal?.aborted ? "aborted" : timedOut ? "timeout" : "read-failed" };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function verifyStagedCommit(selected, inventory, record, signal, { requireListed = true } = {}) {
  try {
    if (record.vaultId !== inventory.vault.id || record.format !== inventory.vault.format) {
      return { ok: false, reason: "vault-changed" };
    }
    const listed = Array.isArray(inventory.listedPaths) && inventory.listedPaths.includes(record.path);
    if (requireListed && !listed) {
      return { ok: false, reason: "not-listed" };
    }
    const match = STAGE_PATH_RE.exec(record.path);
    if (!match || match[1] !== record.device || Number(match[2]) !== record.seq) {
      return { ok: false, reason: "invalid-path" };
    }
    const expected = encodeWebdavBatch(record.device, record.seq, record.changes);
    if (!(expected instanceof Uint8Array) || !expected.byteLength || expected.byteLength > MAX_WEBDAV_BATCH_BYTES) {
      return { ok: false, reason: "invalid-batch" };
    }
    const object = await fetchStagedObject(selected, record.path, signal);
    if (!object.ok) return { ok: false, reason: object.reason };
    let matchResult;
    if (record.format === 2) {
      matchResult = bytesEqual(object.bytes, expected);
    } else {
      if (!passphraseRequested(selected)) return { ok: false, reason: "passphrase-required" };
      let header;
      try {
        header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(inventory.vaultHeader));
      } catch {
        return { ok: false, reason: "malformed-vault" };
      }
      if (!isPlainObject(header) || header.format !== 4 || header.vault !== record.vaultId) {
        return { ok: false, reason: "vault-changed" };
      }
      let handle;
      try {
        handle = await unlockSealedVault(selected.passphrase, record.vaultId, header);
      } catch {
        return { ok: false, reason: "unlock-failed" };
      }
      let opened;
      try {
        opened = handle.open(record.path, object.bytes);
      } catch {
        return { ok: false, reason: "open-failed" };
      }
      matchResult = opened instanceof Uint8Array && bytesEqual(opened, expected);
    }
    if (!matchResult) return { ok: false, reason: "byte-mismatch" };
    if (!listed) return { ok: false, reason: "not-listed", exact: true };
    return { ok: true, exact: true };
  } catch {
    return { ok: false, reason: "verify-failed" };
  }
}

async function verifyStagedRecords(selected, inventory, records, signal) {
  const unresolved = [];
  for (const record of records) {
    const verified = await verifyStagedCommit(selected, inventory, record, signal);
    if (!verified.ok) unresolved.push(`${record.path} (${verified.reason})`);
  }
  if (selected.signal?.aborted) fail("aborted", "WebDAV return was cancelled.");
  if (unresolved.length) {
    fail("unresolved-return", `WebDAV return has an uncertain staged batch at ${unresolved.join(", ")}; confirm it is committed or resolve it before another write or preview.`);
  }
}

async function confirmStagedVisible(selected, selectedWithVault, record, signal, expectedHeader) {
  let post;
  try {
    post = await readStableInventory({
      ...selectedWithVault, expectedFormat: record.format,
      ...(expectedHeader instanceof Uint8Array ? { expectedHeader } : {}),
      mismatchCode: "resume-blocked",
    });
  } catch (error) {
    return { ok: false, reason: error?.code ?? "inventory-unavailable" };
  }
  if (post.vault.id !== record.vaultId || post.vault.format !== record.format) {
    return { ok: false, reason: "vault-changed" };
  }
  const postDigest = await sha256HexBytes(post.vaultHeader).catch(() => null);
  if (postDigest !== record.vaultHeaderDigest) return { ok: false, reason: "vault-changed" };
  const verified = await verifyStagedCommit(selected, post, record, signal);
  if (!verified.ok) return { ok: false, reason: verified.reason };
  return { ok: true, post };
}

export async function requireNoStagedWebdavReturns(endpoint) {
  if ((await readAllStagedRecords()).some((row) => !row?.endpoint || row.endpoint === endpoint)) {
    fail("unresolved-return", "Resolve the retained WebDAV return before changing this vault's encryption.");
  }
}

export async function inspectReturn(options, loadSource) {
  const selected = normalizeOptions(options);
  await stageDbPresent();
  const source = await loadNormalizedSource(loadSource);
  const hasPassphrase = passphraseRequested(selected);
  const preflight = await readWebdavInventory({
    endpoint: selected.endpoint, username: selected.username, password: selected.password,
    passphrase: selected.passphrase, signal: selected.signal,
  });
  const preflightInfo = preflightVault(preflight, selected.endpoint, hasPassphrase);
  const selectedWithVault = { ...selected, vaultId: preflightInfo.id };
  return withVaultLock(webdavLockIdentity(selected.endpoint, preflightInfo.id), selected.signal, async () => {
    if (selected.signal?.aborted) fail("aborted", "WebDAV return was cancelled.");
    const inventory = await readStableInventory({
      ...selectedWithVault, expectedFormat: preflightInfo.format,
      expectedHeader: preflightInfo.header, mismatchCode: "vault-changed",
    });
    const staged = await readStagedRecords(selectedWithVault);
    if (staged.length) await verifyStagedRecords(selected, inventory, staged, selected.signal);
    const preview = previewReturn({ base: source.base, browser: source.browser, inventory, listId: selected.listId });
    const shown = { rows: cloneJson(preview.rows) };
    receipts.set(shown, {
      endpoint: selected.endpoint, account: selected.account, listId: selected.listId,
      vaultId: inventory.vault.id, format: inventory.vault.format,
      header: new Uint8Array(inventory.vaultHeader),
      fingerprint: fingerprint(source, inventory),
    });
    return shown;
  });
}

export async function applyReturn(options, loadSource, preview, selectedKeys) {
  const selected = normalizeOptions(options);
  await stageDbPresent();
  const receipt = receipts.get(preview);
  if (!receipt) fail("invalid-preview", "WebDAV return preview was not produced by inspectReturn; preview again.");
  if (receipt.endpoint !== selected.endpoint || receipt.account !== selected.account || receipt.listId !== selected.listId) {
    fail("preview-mismatch", "WebDAV return preview does not match the selected endpoint, account or list.");
  }
  if (!Array.isArray(preview.rows)) fail("invalid-preview", "WebDAV return preview must contain rows.");
  const keys = selectKeys(preview, selectedKeys);
  if (selected.signal?.aborted) fail("aborted", "WebDAV return was cancelled.");
  const selectedWithVault = { ...selected, vaultId: receipt.vaultId };
  return withVaultLock(webdavLockIdentity(selected.endpoint, receipt.vaultId), selected.signal, async () => {
    await requireWebdavWriteReady(selected.endpoint);
    if (selected.signal?.aborted) fail("aborted", "WebDAV return was cancelled.");
    let inventory;
    try {
      inventory = await readStableInventory({
        ...selectedWithVault, expectedFormat: receipt.format,
        expectedHeader: receipt.header, mismatchCode: "stale-preview",
      });
    } catch (error) {
      if (error?.code === "vault-changed") {
        fail("stale-preview", "WebDAV return preview is stale because the vault changed since preview; preview again.");
      }
      throw error;
    }
    if (inventory.vault.format !== receipt.format) {
      fail("stale-preview", "WebDAV return vault format changed since preview; preview again.");
    }
    if (passphraseRequested(selected) && inventory.vault.format !== 4) {
      fail("stale-preview", "WebDAV return passphrase was provided but the vault is plaintext format 2; refusing downgrade.");
    }
    const staged = await readStagedRecords(selectedWithVault);
    if (staged.length) await verifyStagedRecords(selected, inventory, staged, selected.signal);
    if (!keys.length) {
      if (staged.length) await deleteStagedScopes(staged.map((record) => record.scope));
      return emptyResult();
    }
    const source = await loadNormalizedSource(loadSource);
    const freshPreview = previewReturn({ base: source.base, browser: source.browser, inventory, listId: selected.listId });
    if (fingerprint(source, inventory) !== receipt.fingerprint || canonicalJson(preview.rows) !== canonicalJson(freshPreview.rows)) {
      fail("stale-preview", "WebDAV return preview is stale because the source or vault changed; preview again.");
    }
    const { changes } = planReturn({ rows: freshPreview.rows }, keys);
    if (!changes.length) {
      if (staged.length) await deleteStagedScopes(staged.map((record) => record.scope));
      return emptyResult();
    }
    if (!Number.isSafeInteger(inventory.appendCapacity) || inventory.appendCapacity < 1) fail("append-capacity", "WebDAV vault has no stable fresh append capacity; no changes were written.");
    const device = chooseReturnDevice(inventory);
    const seq = 1;
    const path = `lists/log/${device}-${String(seq).padStart(10, "0")}.jsonl`;
    const clock = createWebdavClock(inventory.registers);
    const now = Date.now();
    const encoded = changes.map((change) => ({ id: change.id, field: change.f, value: change.v, stamp: tickWebdavClock(clock, now, device) }));
    const bytes = encodeWebdavBatch(device, seq, encoded);
    if (bytes.byteLength > MAX_WEBDAV_BATCH_BYTES) fail("batch-too-large", "WebDAV return batch exceeds the 1 MiB transport byte limit.");
    const [vaultHeaderDigest, sourceDigest, previewDigest] = await Promise.all([
      sha256HexBytes(inventory.vaultHeader),
      sha256HexText(canonicalJson(source)),
      sha256HexText(canonicalJson(freshPreview.rows)),
    ]);
    if (staged.length) await deleteStagedScopes(staged.map((record) => record.scope));
    const record = {
      version: 1, scope: stagedScope(selectedWithVault),
      endpoint: selected.endpoint, account: selected.account, listId: selected.listId,
      vaultId: receipt.vaultId, format: inventory.vault.format,
      path, device, seq, changes: encoded,
      vaultHeaderDigest, inventoryIdentity: inventory.identity, sourceDigest, previewDigest,
      selectedKeys: keys.slice(),
    };
    record.contentDigest = await stagedContentDigest(record);
    validateStagedRecord(record);
    await writeStagedRecord(record);
    let result;
    try {
      result = await appendWebdavBatch({
        endpoint: selected.endpoint, username: selected.username, password: selected.password,
        passphrase: selected.passphrase, vaultHeader: new Uint8Array(inventory.vaultHeader),
        path, bytes, signal: selected.signal,
      });
    } catch (error) {
      fail("pending", `WebDAV return append is uncertain (${error?.message ?? "error"}); staged path ${path} was retained. Preview again only after exact confirmation or explicit resume of that path.`);
    }
    const receiptOk = result?.state === "acked" && result.readback === true && result.path === path && result.verifiedBytes === bytes.byteLength
      && ((result.httpStatus === 201 && result.wrote === true) || (result.httpStatus === 412 && result.wrote === false));
    if (!receiptOk) {
      const reason = result?.reason ?? "unknown";
      const uncertain = result?.state === "pending" || result?.wrote === true || result?.httpStatus !== null;
      if (!uncertain) {
        await deleteStagedRecordQuietly(record.scope);
        fail("append-failed", `WebDAV return append failed (${reason}); no write was sent. Preview again before retrying.`);
      }
      fail(result?.state === "pending" ? "pending" : "append-failed",
        `WebDAV return append is uncertain (${reason}); staged path ${path} was retained. Preview again only after exact confirmation or explicit resume of that path.`);
    }
    const visible = await confirmStagedVisible(selected, selectedWithVault, record, selected.signal, receipt.header);
    if (!visible.ok) {
      fail("resume-blocked", `WebDAV return append at ${path} was acknowledged (${result.wrote === true ? "written" : "already present"}) but a fresh pinned inventory did not list the exact staged content (${visible.reason}); the staged receipt remains pending and must be resumed later.`);
    }
    await deleteStagedRecordQuietly(record.scope);
    return { status: "ok", applied: changes.length, written: result.wrote === true, path, device, seq, httpStatus: result.httpStatus };
  });
}

// Safe explicit resume for an uncertain staged batch. It never forgets a
// receipt on a bare confirmation and never allocates a new device/sequence.
// It first verifies an existing exact commit read-only when possible, and
// otherwise resends the exact same path and intended changes with
// If-None-Match only while the pinned vault, browser source, preview and
// selected plan are all still identical. Any stale observation keeps the
// receipt pending with a specific blocker. The receipt is cleared only after
// a fresh pinned inventory reflects the exact staged path.
export async function resumeReturn(options, loadSource) {
  const selected = normalizeOptions(options);
  if (typeof loadSource !== "function") throw new TypeError("WebDAV return resume requires an async loadSource() function.");
  const rows = await readAllStagedRecords();
  const matches = [];
  for (const row of rows) {
    if (!isPlainObject(row) || row.endpoint !== selected.endpoint || row.account !== selected.account
      || row.listId !== selected.listId) continue;
    matches.push(validateStagedRecord(row));
  }
  if (!matches.length) fail("no-staged-return", "No retained uncertain WebDAV return batch matches this endpoint, account and list.");
  if (matches.length > 1) fail("staged-ambiguous", "Multiple retained WebDAV return batches match this selection; resolve them individually at their originating endpoint and vault.");
  for (const match of matches) await assertStagedContentDigest(match);
  const record = matches[0];
  const selectedWithVault = { ...selected, vaultId: record.vaultId };
  return withVaultLock(webdavLockIdentity(selected.endpoint, record.vaultId), selected.signal, async () => {
    await requireWebdavWriteReady(selected.endpoint);
    if (selected.signal?.aborted) fail("aborted", "WebDAV return was cancelled.");
    let inventory;
    try {
      inventory = await readStableInventory({
        ...selectedWithVault, expectedFormat: record.format, mismatchCode: "resume-blocked",
      });
    } catch (error) {
      if (error?.code === "vault-changed") {
        fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed because the pinned vault format or header changed; the staged receipt remains pending.`);
      }
      throw error;
    }
    if (inventory.vault.id !== record.vaultId || inventory.vault.format !== record.format) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed because the vault identity or format changed; the staged receipt remains pending.`);
    }
    if (passphraseRequested(selected) && inventory.vault.format !== 4) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed: a passphrase was supplied for a plaintext format-2 vault; the staged receipt remains pending.`);
    }
    const headerDigest = await sha256HexBytes(inventory.vaultHeader);
    if (headerDigest !== record.vaultHeaderDigest) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed because the pinned vault header changed; the staged receipt remains pending.`);
    }
    const source = await loadNormalizedSource(loadSource);
    const sourceDigest = await sha256HexText(canonicalJson(source));
    if (sourceDigest !== record.sourceDigest) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed because the browser source snapshots changed since it was staged; the staged receipt remains pending.`);
    }

    // Verify an existing exact commit without any mutation whenever possible.
    const existing = await verifyStagedCommit(selected, inventory, record, selected.signal, { requireListed: false });
    if (existing.ok) {
      await deleteStagedRecordQuietly(record.scope);
      return {
        status: "already-committed", applied: record.changes.length, written: false,
        path: record.path, device: record.device, seq: record.seq, httpStatus: null, resumed: true,
      };
    }
    if (existing.exact) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} has an exact committed batch that is not yet visible in the inventory listing; the staged receipt remains pending.`);
    }
    if (existing.reason !== "missing") {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed safely because the staged path is not confirmed absent or exact (${existing.reason}); the staged receipt remains pending.`);
    }
    if (inventory.identity !== record.inventoryIdentity) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed because the WebDAV vault inventory changed since it was staged; the staged receipt remains pending.`);
    }
    assertStagedFreshness(record, inventory);

    let freshPreview;
    try {
      freshPreview = previewReturn({ base: source.base, browser: source.browser, inventory, listId: selected.listId });
    } catch (error) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed because a fresh preview failed (${error?.code ?? error?.message ?? "preview-error"}); the staged receipt remains pending.`);
    }
    const previewDigest = await sha256HexText(canonicalJson(freshPreview.rows));
    if (previewDigest !== record.previewDigest) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed because the preview changed since it was staged; the staged receipt remains pending.`);
    }
    let planned;
    try {
      planned = planReturn({ rows: freshPreview.rows }, record.selectedKeys).changes;
    } catch (error) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed because the selected preview rows are no longer valid (${error?.code ?? error?.message ?? "selection-error"}); the staged receipt remains pending.`);
    }
    const expectedChanges = record.changes.map((change) => ({ id: change.id, field: change.field, value: change.value }));
    const plannedChanges = planned.map((change) => ({ id: change.id, field: change.f, value: change.v }));
    if (canonicalJson(plannedChanges) !== canonicalJson(expectedChanges)) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} cannot be resumed because the selected plan no longer matches the staged changes; the staged receipt remains pending.`);
    }

    const bytes = encodeWebdavBatch(record.device, record.seq, record.changes);
    if (bytes.byteLength > MAX_WEBDAV_BATCH_BYTES) {
      fail("resume-blocked", `Retained WebDAV return at ${record.path} exceeds the 1 MiB transport byte limit; the staged receipt remains pending.`);
    }
    let result;
    try {
      result = await appendWebdavBatch({
        endpoint: selected.endpoint, username: selected.username, password: selected.password,
        passphrase: selected.passphrase, vaultHeader: new Uint8Array(inventory.vaultHeader),
        path: record.path, bytes, signal: selected.signal,
      });
    } catch (error) {
      fail("pending", `WebDAV return resume at the retained path ${record.path} is uncertain (${error?.message ?? "error"}); the staged receipt remains pending. Retry the exact resume later after confirming visibility.`);
    }
    const receiptOk = result?.state === "acked" && result.readback === true && result.path === record.path
      && result.verifiedBytes === bytes.byteLength
      && ((result.httpStatus === 201 && result.wrote === true) || (result.httpStatus === 412 && result.wrote === false));
    if (!receiptOk) {
      const reason = result?.reason ?? "unknown";
      const code = result?.state === "pending" ? "pending" : "append-failed";
      fail(code, `WebDAV return resume at the retained path ${record.path} is uncertain (${reason}); the staged receipt remains pending. Retry the exact resume later after confirming visibility.`);
    }
    const visible = await confirmStagedVisible(selected, selectedWithVault, record, selected.signal);
    if (!visible.ok) {
      fail("resume-blocked", `WebDAV return resume at ${record.path} was acknowledged (${result.wrote === true ? "written" : "already present"}) but a fresh pinned inventory did not list the exact staged content (${visible.reason}); the staged receipt remains pending.`);
    }
    await deleteStagedRecordQuietly(record.scope);
    return {
      status: result.wrote === true ? "ok" : "already-committed",
      applied: record.changes.length, written: result.wrote === true,
      path: record.path, device: record.device, seq: record.seq,
      httpStatus: result.httpStatus, resumed: true,
    };
  });
}

// Blind forget is gone: callers must supply a loader for the safe resume path
// so pinned vault, source, preview and reconfirmation checks still run.
export async function resolveReturn(options, loadSource) {
  if (typeof loadSource !== "function") {
    fail("invalid-resolution", "Blind resolution is not supported; resume the exact retained staged path with fresh source and preview checks.");
  }
  return resumeReturn(options, loadSource);
}
