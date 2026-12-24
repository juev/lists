// Explicit manual WebDAV coordinator: strict preflight, durable local binding,
// bounded pull/import and conditional verified appends with exact acknowledgement.
// No background work, no credential persistence, no snapshot writes and no
// migration/encryption/downgrade paths. Network awaits happen outside IndexedDB
// transactions; each local helper commits one transaction atomically.

import { readWebdavInventory } from "./webdav-read.mjs";
import { projectWebdavList, normalizeNotes } from "./webdav-map.mjs";
import { appendWebdavBatch } from "./webdav-append.mjs";
import {
  WEBDAV_STORES,
  createWebdavBinding,
  loadWebdavBinding,
  loadWebdavSnapshot,
  listPendingWebdavBatches,
  getOldestPendingWebdavBatch,
} from "./webdav-store.mjs";

const [BINDINGS, TASKS, OUTBOX, ACKS] = WEBDAV_STORES;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const DEVICE_RE = /^[0-9a-f]{12}$/;
const HLC_RE = /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_UPLOADS_PER_PASS = 5;
const MAX_IMPORTS_PER_PASS = 50;
const MAX_FRESH_BYTES_PER_PASS = 1024 * 1024;
const ACCOUNT_FIELD = "account";

export class WebdavRunError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "WebdavRunError";
    this.code = code;
    this.status = details.status ?? null;
  }
}

const fail = (code, message, details) => {
  throw new WebdavRunError(code, message, details);
};
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const utf8 = new TextEncoder();
const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const request = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error || new Error("IndexedDB request failed."));
});

const txDone = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed."));
  tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction was aborted."));
});

async function runTransaction(db, stores, mode, work) {
  const tx = db.transaction(stores, mode);
  const done = txDone(tx);
  try {
    const result = await work(tx);
    await done;
    return result;
  } catch (error) {
    try { tx.abort(); } catch { /* already settled */ }
    await done.catch(() => {});
    throw error;
  }
}

export function cloneJson(value) {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneJson(item)]));
  }
  return value;
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

const bytesEqual = (left, right) => {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) return false;
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i += 1) if (left[i] !== right[i]) return false;
  return true;
};

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) fail("crypto-unavailable", "WebDAV verification needs WebCrypto in a secure context.");
  const digest = await subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host === "::1") return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(match) && match.slice(1).every((part) => Number(part) <= 255);
}

// Matches webdav-store.mjs canonicalEndpoint exactly so the binding key and
// the Web Lock key cannot disagree about the remote endpoint.
export function canonicalEndpoint(input) {
  if (typeof input !== "string" || !input || input !== input.trim()
    || CONTROL_RE.test(input) || input.includes("\\") || input.includes("?") || input.includes("#")) {
    fail("invalid-endpoint", "WebDAV endpoint must be a canonical HTTPS or loopback HTTP URL.");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(input)) {
    fail("invalid-endpoint", "WebDAV endpoint must not embed credentials.");
  }
  let url;
  try { url = new URL(input); } catch {
    fail("invalid-endpoint", "WebDAV endpoint must be an absolute HTTPS or loopback HTTP URL.");
  }
  if (url.username || url.password || url.search || url.hash) {
    fail("invalid-endpoint", "WebDAV endpoint must not contain credentials, a query or a fragment.");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    fail("invalid-endpoint", "WebDAV endpoint must use HTTPS or loopback HTTP.");
  }
  if (url.pathname.includes("//")) {
    fail("invalid-endpoint", "WebDAV endpoint path must be canonical.");
  }
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  if (url.pathname.includes("//") || !url.pathname.endsWith("/")) {
    fail("invalid-endpoint", "WebDAV endpoint must have exactly one trailing slash.");
  }
  return url.href;
}

function accountIdentity(username) {
  if (username === undefined || username === null || username === "") return "";
  if (typeof username !== "string" || username.length > 256
    || username !== username.trim() || CONTROL_RE.test(username)) {
    fail("invalid-account", "WebDAV account identity must be a normalized single-line string.");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(username)) {
    fail("invalid-account", "WebDAV account identity must not contain credentials.");
  }
  for (let i = 0; i < username.length; i += 1) {
    const code = username.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = username.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail("invalid-account", "WebDAV account identity contains invalid Unicode.");
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      fail("invalid-account", "WebDAV account identity contains invalid Unicode.");
    }
  }
  return username;
}

export function normalizeCredentials(username, password) {
  const noUser = username === undefined || username === null || username === "";
  const noPass = password === undefined || password === null || password === "";
  if (noUser) {
    if (!noPass) fail("invalid-credentials", "A password requires a WebDAV username.");
    return { username: undefined, password: undefined, account: "" };
  }
  if (typeof username !== "string" || !username || /[\r\n:]/.test(username)) {
    fail("invalid-credentials", "Invalid WebDAV username.");
  }
  const account = accountIdentity(username);
  if (password === undefined || password === null || typeof password !== "string" || /[\r\n]/.test(password)) {
    fail("invalid-credentials", "Invalid WebDAV password.");
  }
  return { username, password, account };
}

function assertInspectInput(options) {
  if (!isPlainObject(options)) fail("invalid-selection", "WebDAV inspect options must be a plain object.");
  for (const key of Object.keys(options)) {
    if (!["endpoint", "username", "password", "signal"].includes(key)) {
      fail("invalid-selection", `Unsupported WebDAV inspect option: ${key}`);
    }
  }
  return options;
}

function normalizeSelection(selection) {
  if (!isPlainObject(selection)) {
    throw new TypeError("WebDAV sync selection must be a plain object.");
  }
  for (const key of Object.keys(selection)) {
    if (!["endpoint", "username", "password", "vaultId", "listId", "signal"].includes(key)) {
      throw new TypeError(`Unsupported WebDAV sync selection field: ${key}`);
    }
  }
  if (typeof selection.vaultId !== "string" || !selection.vaultId
    || CONTROL_RE.test(selection.vaultId) || selection.vaultId.length > 128) {
    throw new TypeError("WebDAV sync vaultId must be a non-empty vault identifier.");
  }
  if (typeof selection.listId !== "string" || !selection.listId
    || CONTROL_RE.test(selection.listId) || selection.listId === "inbox") {
    throw new TypeError("WebDAV sync listId must be a bindable native list identifier.");
  }
  const endpoint = canonicalEndpoint(selection.endpoint);
  const credentials = normalizeCredentials(selection.username, selection.password);
  return {
    endpoint,
    username: credentials.username,
    password: credentials.password,
    account: credentials.account,
    vaultId: selection.vaultId,
    listId: selection.listId,
    signal: selection.signal,
  };
}

export function webdavLockIdentity(endpoint, vaultId) {
  return `${endpoint}\u0000${vaultId}`;
}

function identityValue(selection) {
  return webdavLockIdentity(selection.endpoint, selection.vaultId);
}

export async function withVaultLock(identity, signal, work) {
  const locks = globalThis.navigator?.locks;
  if (!locks || typeof locks.request !== "function") {
    fail("locks-unavailable", "Exclusive Web Locks are unavailable; WebDAV sync was not started.");
  }
  if (signal?.aborted) fail("aborted", "WebDAV sync was cancelled.");
  const options = { mode: "exclusive", ifAvailable: true };
  try {
    return await locks.request(`lists-webdav:${identity}`, options, (lock) => {
      if (!lock) {
        fail("locks-busy",
          "Another WebDAV sync is already running for this vault. Wait for it to finish and retry, or confirm another manual write pass explicitly.");
      }
      if (signal?.aborted) fail("aborted", "WebDAV sync was cancelled.");
      return work();
    });
  } catch (error) {
    if (error?.name === "AbortError") fail("aborted", "WebDAV sync was cancelled.");
    throw error;
  }
}

function projectionFor(inventory, listId) {
  return projectWebdavList(inventory.registers, { listId });
}

function nativeListSummaries(inventory) {
  const ids = new Set();
  for (const register of inventory.registers.values()) {
    if (register?.kind === "list" && register.field === "name") ids.add(register.id);
  }
  const lists = [];
  for (const id of [...ids].sort((left, right) => left.localeCompare(right))) {
    if (id === "inbox") continue;
    let projection;
    try {
      projection = projectionFor(inventory, id);
    } catch (error) {
      if (error?.code === "list-deleted" || error?.code === "inbox-not-bindable"
        || error?.code === "list-not-found") continue;
      throw error;
    }
    lists.push({
      id,
      name: projection.list.name,
      eligibleCount: projection.tasks.length,
    });
  }
  lists.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  return lists;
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
  if (inventory.vault.format !== 2) {
    fail("unsupported-vault", "Only plaintext format-2 WebDAV vaults are supported.");
  }
  if (inventory.vault.id !== selection.vaultId) {
    fail("vault-mismatch", "WebDAV vault identifier does not match the inspected vault.");
  }
}

function stableInventory(first, second) {
  return first.identity === second.identity
    && first.endpoint === second.endpoint
    && first.vault.id === second.vault.id
    && first.vault.format === second.vault.format
    && bytesEqual(first.vaultHeader, second.vaultHeader);
}

export async function readStableInventory(selected) {
  const first = await readWebdavInventory({
    endpoint: selected.endpoint,
    username: selected.username,
    password: selected.password,
    signal: selected.signal,
  });
  inventoryMatchesSelection(first, selected, "first");
  const second = await readWebdavInventory({
    endpoint: selected.endpoint,
    username: selected.username,
    password: selected.password,
    signal: selected.signal,
  });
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

async function loadAllBindings(db) {
  return runTransaction(db, [BINDINGS], "readonly", (tx) =>
    request(tx.objectStore(BINDINGS).getAll()));
}

function validateStoredBinding(row) {
  if (!isPlainObject(row) || typeof row.listId !== "string" || !row.listId
    || typeof row.endpoint !== "string" || !row.endpoint
    || typeof row.vaultId !== "string" || !row.vaultId
    || typeof row.remoteListId !== "string" || !row.remoteListId
    || !(row.vaultHeader instanceof Uint8Array)
    || typeof row.device !== "string" || !DEVICE_RE.test(row.device)
    || !Number.isSafeInteger(row.seq) || row.seq < 0) {
    fail("invalid-binding", "Stored WebDAV binding is malformed.");
  }
  if (!hasOwn(row, ACCOUNT_FIELD)) {
    fail("account-unverified", "WebDAV binding has no verified account identity; refusing to write.");
  }
  if (typeof row[ACCOUNT_FIELD] !== "string") {
    fail("invalid-binding", "Stored WebDAV binding account identity is malformed.");
  }
}

async function findExistingBinding(db, selection) {
  const rows = await loadAllBindings(db);
  let matched = null;
  for (const row of rows) {
    if (!isPlainObject(row)) continue;
    if (row.vaultId === selection.vaultId && row.remoteListId === selection.listId) {
      if (row.endpoint !== selection.endpoint) {
        fail("endpoint-mismatch", "WebDAV binding endpoint does not match the selected endpoint.");
      }
      if (matched) fail("duplicate-binding", "This native list has more than one WebDAV binding.");
      matched = row;
      continue;
    }
    if (row.endpoint === selection.endpoint && row.remoteListId === selection.listId
      && row.vaultId !== selection.vaultId) {
      fail("vault-changed", "WebDAV vault identifier changed for this list; refusing to rebind.");
    }
  }
  if (!matched) return null;
  validateStoredBinding(matched);
  if (matched[ACCOUNT_FIELD] !== selection.account) {
    fail("account-mismatch", "WebDAV binding account does not match the selected account.");
  }
  return matched;
}

function checkBindingScope(binding, selection, inventory, expectedDevice = null) {
  if (!isPlainObject(binding) || !hasOwn(binding, ACCOUNT_FIELD)) return false;
  if (typeof binding[ACCOUNT_FIELD] !== "string") return false;
  if (binding.endpoint !== selection.endpoint
    || binding.vaultId !== selection.vaultId
    || binding.remoteListId !== selection.listId
    || binding[ACCOUNT_FIELD] !== selection.account
    || binding.endpoint !== inventory.endpoint
    || binding.vaultId !== inventory.vault.id
    || !bytesEqual(binding.vaultHeader, inventory.vaultHeader)) return false;
  if (expectedDevice !== null && binding.device !== expectedDevice) return false;
  return true;
}

function sameEligibility(left, right) {
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  if (Boolean(left.eligible) !== Boolean(right.eligible)) return false;
  if (Boolean(left.missing) !== Boolean(right.missing)) return false;
  const leftReasons = Array.isArray(left.reasons) ? left.reasons : [];
  const rightReasons = Array.isArray(right.reasons) ? right.reasons : [];
  return leftReasons.length === rightReasons.length
    && leftReasons.every((reason, index) => reason === rightReasons[index]);
}

function currentEligibility(projection) {
  const map = new Map();
  for (const task of projection.tasks) map.set(task.remoteId, { eligible: true, reasons: [] });
  for (const task of projection.skipped) {
    map.set(task.remoteId, { eligible: false, reasons: [...task.reasons].sort() });
  }
  return map;
}

function taskObservedMax(registerMap, remoteId) {
  let max = null;
  const prefix = `task\u0000${remoteId}\u0000`;
  for (const [key, register] of Object.entries(registerMap ?? {})) {
    if (!key.startsWith(prefix)) continue;
    const stamp = register?.stamp;
    if (typeof stamp === "string" && (max === null || stamp > max)) max = stamp;
  }
  return max;
}

function currentTaskMax(inventory, remoteId) {
  let max = null;
  const prefix = `task\u0000${remoteId}\u0000`;
  for (const [key, register] of inventory.registers) {
    if (!key.startsWith(prefix)) continue;
    if (typeof register?.stamp === "string" && (max === null || register.stamp > max)) max = register.stamp;
  }
  return max;
}

function verifyObservedCursorsAndRegisters(observed, inventory) {
  if (observed === undefined || observed === null) return;
  if (!isPlainObject(observed) || observed.version !== 1
    || !isPlainObject(observed.cursors) || !isPlainObject(observed.registers)
    || !isPlainObject(observed.eligibility)) {
    fail("invalid-observation", "Stored WebDAV observation is malformed.");
  }
  for (const [device, oldSeq] of Object.entries(observed.cursors)) {
    if (typeof device !== "string" || !device || !Number.isSafeInteger(oldSeq) || oldSeq < 0) {
      fail("invalid-observation", "Stored WebDAV observed cursor is malformed.");
    }
    const current = inventory.cursors?.[device];
    if (!Number.isSafeInteger(current) || current < oldSeq) {
      fail("rollback", "WebDAV inventory is older than previously observed cursors; refusing to revert local or pending changes.");
    }
  }
  for (const [key, old] of Object.entries(observed.registers)) {
    if (typeof old?.stamp !== "string" || typeof old?.value !== "string") {
      fail("invalid-observation", "Stored WebDAV observed register is malformed.");
    }
    const register = inventory.registers.get(key);
    if (!register) {
      fail("rollback", "WebDAV inventory is missing a previously observed register; refusing rollback.");
    }
    if (register.stamp < old.stamp) {
      fail("rollback", "WebDAV inventory register stamp is older than previously observed; refusing rollback.");
    }
    if (register.stamp === old.stamp && canonicalJson(register.value) !== old.value) {
      fail("rollback", "WebDAV inventory register changed without a newer stamp; refusing rollback.");
    }
  }
}

function verifyObservedEligibility(observed, inventory, projection) {
  if (observed === undefined || observed === null) return;
  const current = currentEligibility(projection);
  let advanced = false;
  for (const [device, cursor] of Object.entries(inventory.cursors ?? {})) {
    const old = observed.cursors?.[device] ?? 0;
    if (Number.isSafeInteger(cursor) && cursor > old) { advanced = true; break; }
  }
  for (const [remoteId, old] of Object.entries(observed.eligibility)) {
    if (!isPlainObject(old)) fail("invalid-observation", "Stored WebDAV observed eligibility is malformed.");
    const now = current.get(remoteId) ?? { eligible: false, reasons: ["missing"], missing: true };
    if (sameEligibility(old, now)) continue;
    const oldMax = taskObservedMax(observed.registers, remoteId);
    const currentMax = currentTaskMax(inventory, remoteId);
    const newer = currentMax !== null && (oldMax === null || currentMax > oldMax);
    if (!newer && !advanced) {
      fail("rollback", "WebDAV task eligibility changed without newer observed state; refusing rollback.");
    }
  }
}

function buildObservation(previous, inventory, projection, extra = {}) {
  const prior = previous && isPlainObject(previous) ? previous : null;
  const cursors = new Map();
  for (const [device, seq] of Object.entries(prior?.cursors ?? {})) {
    if (typeof device === "string" && device && Number.isSafeInteger(seq) && seq >= 0) {
      cursors.set(device, seq);
    }
  }
  for (const [device, seq] of Object.entries(inventory.cursors ?? {})) {
    if (typeof device !== "string" || !device || !Number.isSafeInteger(seq) || seq < 0) continue;
    cursors.set(device, Math.max(cursors.get(device) ?? 0, seq));
  }
  if (extra.device && Number.isSafeInteger(extra.seq) && extra.seq > 0) {
    cursors.set(extra.device, Math.max(cursors.get(extra.device) ?? 0, extra.seq));
  }
  const cursorsObject = {};
  for (const device of [...cursors.keys()].sort((a, b) => a.localeCompare(b))) {
    const seq = cursors.get(device);
    if (seq > 0) cursorsObject[device] = seq;
  }

  const registers = new Map();
  for (const [key, old] of Object.entries(prior?.registers ?? {})) {
    if (typeof key === "string" && typeof old?.stamp === "string" && typeof old?.value === "string") {
      registers.set(key, { stamp: old.stamp, value: old.value });
    }
  }
  for (const [key, register] of inventory.registers) {
    if (typeof key !== "string" || typeof register?.stamp !== "string") continue;
    const value = canonicalJson(register.value);
    const old = registers.get(key);
    if (!old || register.stamp > old.stamp) {
      registers.set(key, { stamp: register.stamp, value });
    } else if (register.stamp === old.stamp && old.value !== value) {
      fail("rollback", "WebDAV inventory register changed without a newer stamp; refusing rollback.");
    }
  }
  for (const change of extra.changes ?? []) {
    const key = `task\u0000${change.id}\u0000${change.field}`;
    const old = registers.get(key);
    if (!old || change.stamp > old.stamp) {
      registers.set(key, { stamp: change.stamp, value: canonicalJson(change.value) });
    } else if (change.stamp === old.stamp && old.value !== canonicalJson(change.value)) {
      fail("divergent-stamp", "WebDAV acknowledged change has one stamp with different values.");
    }
  }
  const registersObject = {};
  for (const key of [...registers.keys()].sort((a, b) => a.localeCompare(b))) {
    registersObject[key] = registers.get(key);
  }

  const current = currentEligibility(projection);
  const eligibility = new Map();
  for (const [remoteId, old] of Object.entries(prior?.eligibility ?? {})) {
    if (typeof remoteId === "string" && isPlainObject(old)) eligibility.set(remoteId, old);
  }
  for (const remoteId of [...eligibility.keys()]) {
    if (!current.has(remoteId)) eligibility.set(remoteId, { eligible: false, reasons: ["missing"], missing: true });
  }
  for (const [remoteId, status] of current) eligibility.set(remoteId, status);
  const eligibilityObject = {};
  for (const remoteId of [...eligibility.keys()].sort((a, b) => a.localeCompare(b))) {
    const value = eligibility.get(remoteId);
    eligibilityObject[remoteId] = {
      eligible: value.eligible === true,
      reasons: [...(value.reasons ?? [])].sort(),
      ...(value.missing === true ? { missing: true } : {}),
    };
  }
  return { version: 1, cursors: cursorsObject, registers: registersObject, eligibility: eligibilityObject };
}

async function reconcileObservedSidecars(db, listId, selection, inventory, projection) {
  return runTransaction(db, [BINDINGS, TASKS], "readwrite", async (tx) => {
    const bindingStore = tx.objectStore(BINDINGS);
    const binding = await request(bindingStore.get(listId));
    if (!isPlainObject(binding)) fail("binding-missing", "WebDAV binding disappeared while recording observation.");
    if (!checkBindingScope(binding, selection, inventory)) {
      fail("binding-changed", "WebDAV binding changed while recording observation.");
    }
    const eligible = new Set(projection.tasks.map((task) => task.remoteId));
    const sidecarStore = tx.objectStore(TASKS);
    const sidecars = await request(sidecarStore.index("listId").getAll(listId));
    for (const sidecar of sidecars) {
      if (!isPlainObject(sidecar) || typeof sidecar.taskId !== "string"
        || sidecar.listId !== listId || typeof sidecar.remoteId !== "string" || !sidecar.remoteId) {
        fail("invalid-sidecar", "Stored WebDAV task sidecar is malformed.");
      }
      if (sidecar.inactive === true) continue;
      if (!eligible.has(sidecar.remoteId)) {
        await request(sidecarStore.put({ ...sidecar, inactive: true }));
      }
    }
    const next = buildObservation(binding.observed, inventory, projection);
    if (canonicalJson(binding.observed ?? null) !== canonicalJson(next)) {
      await request(bindingStore.put({ ...binding, observed: next }));
    }
    return binding;
  });
}

function newId() {
  return globalThis.crypto?.randomUUID
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function localTaskFromProjection(task, listId, id) {
  const readOnly = isPlainObject(task.readOnly) ? task.readOnly : {};
  return {
    id,
    list: listId,
    parent: null,
    title: task.title,
    notes: normalizeNotes(typeof task.notes === "string" ? task.notes : ""),
    start: readOnly.start ?? null,
    due: readOnly.due ?? null,
    remind: readOnly.remind ?? null,
    priority: typeof readOnly.priority === "string" ? readOnly.priority : "none",
    tags: Array.isArray(readOnly.tags) ? [...readOnly.tags] : [],
    repeat: null,
    done: readOnly.done ?? null,
    wontDo: readOnly.wontDo === true,
    project: false,
    attachments: [],
  };
}

function parseOutboxBatch(record, listId) {
  if (!isPlainObject(record) || record.listId !== listId
    || typeof record.device !== "string" || !DEVICE_RE.test(record.device)
    || !Number.isSafeInteger(record.seq) || record.seq < 1
    || typeof record.path !== "string"
    || record.path !== `lists/log/${record.device}-${String(record.seq).padStart(10, "0")}.jsonl`
    || !(record.bytes instanceof Uint8Array) || !record.bytes.byteLength) {
    fail("invalid-outbox", "WebDAV pending batch record is malformed.");
  }
  let text;
  try { text = utf8Fatal.decode(record.bytes); } catch {
    fail("invalid-outbox", "WebDAV pending batch is not valid UTF-8.");
  }
  if (!text.endsWith("\n") || text.includes("\r")) {
    fail("invalid-outbox", "WebDAV pending batch must use strict LF lines.");
  }
  const lines = text.split("\n");
  lines.pop();
  let header;
  try { header = JSON.parse(lines[0]); } catch {
    fail("invalid-outbox", "WebDAV pending batch header is not valid JSON.");
  }
  if (!isPlainObject(header)) fail("invalid-outbox", "WebDAV pending batch header is malformed.");
  const headerKeys = Object.keys(header);
  if (headerKeys.length !== 4 || !["v", "device", "seq", "count"].every((key) => hasOwn(header, key))) {
    fail("invalid-outbox", "WebDAV pending batch header has unexpected fields.");
  }
  if (header.v !== 2 || header.device !== record.device || header.seq !== record.seq
    || !Number.isInteger(header.count) || header.count < 1 || lines.length !== header.count + 1) {
    fail("invalid-outbox", "WebDAV pending batch header does not match its path or count.");
  }
  const changes = [];
  for (const line of lines.slice(1)) {
    let value;
    try { value = JSON.parse(line); } catch {
      fail("invalid-outbox", "WebDAV pending batch change is not valid JSON.");
    }
    if (!isPlainObject(value)) fail("invalid-outbox", "WebDAV pending batch change is malformed.");
    const keys = Object.keys(value);
    if (keys.length !== 5 || !["k", "i", "f", "v", "t"].every((key) => hasOwn(value, key))) {
      fail("invalid-outbox", "WebDAV pending batch change has unexpected fields.");
    }
    if (value.k !== "task" || typeof value.i !== "string" || !value.i
      || (value.f !== "title" && value.f !== "notes")
      || typeof value.v !== "string" || typeof value.t !== "string" || !HLC_RE.test(value.t)) {
      fail("invalid-outbox", "WebDAV pending batch change is not a supported title/notes register.");
    }
    if (value.f === "title") {
      if (!value.v.trim() || value.v !== value.v.trim()) {
        fail("invalid-outbox", "WebDAV pending title change is not canonical.");
      }
    } else if (value.v !== normalizeNotes(value.v)) {
      fail("invalid-outbox", "WebDAV pending notes change is not normalized.");
    }
    changes.push({ kind: value.k, id: value.i, field: value.f, value: value.v, stamp: value.t });
  }
  return { header, changes };
}

function pendingFieldKeys(records, listId) {
  const fields = new Set();
  for (const record of records) {
    const parsed = parseOutboxBatch(record, listId);
    for (const change of parsed.changes) fields.add(`${change.id}\u0000${change.field}`);
  }
  return fields;
}

async function pullWebdav(db, options) {
  const { listId, selection, binding: expected, inventory, projection } = options;
  return runTransaction(db, ["lists", "tasks", "order", ...WEBDAV_STORES], "readwrite", async (tx) => {
    const bindingStore = tx.objectStore(BINDINGS);
    const binding = await request(bindingStore.get(listId));
    if (!isPlainObject(binding)) return { ok: false, reason: "binding-missing", imported: 0, skippedExtra: 0 };
    if (!checkBindingScope(binding, selection, inventory)) {
      return { ok: false, reason: "binding-changed", imported: 0, skippedExtra: 0 };
    }
    const list = await request(tx.objectStore("lists").get(listId));
    if (!isPlainObject(list)) return { ok: false, reason: "list-missing", imported: 0, skippedExtra: 0 };

    const outboxRows = await request(tx.objectStore(OUTBOX).index("listId").getAll(listId));
    const ackRows = await request(tx.objectStore(ACKS).index("listId").getAll(listId));
    const acked = new Set(ackRows.map((entry) => entry?.path));
    const pendingRows = outboxRows.filter((record) => !acked.has(record?.path));
    const pendingFields = pendingFieldKeys(pendingRows, listId);

    const sidecars = await request(tx.objectStore(TASKS).index("listId").getAll(listId));
    const allTasks = await request(tx.objectStore("tasks").getAll());
    const tasksById = new Map();
    for (const task of allTasks) {
      if (task?.list === listId && typeof task?.id === "string") tasksById.set(task.id, task);
    }
    const remoteTasks = new Map(projection.tasks.map((task) => [task.remoteId, task]));
    const remoteSkipped = new Map(projection.skipped.map((task) => [task.remoteId, task.reasons]));
    const sidecarByRemote = new Map();
    for (const sidecar of sidecars) {
      if (!isPlainObject(sidecar) || typeof sidecar.taskId !== "string"
        || sidecar.listId !== listId || typeof sidecar.remoteId !== "string" || !sidecar.remoteId
        || sidecarByRemote.has(sidecar.remoteId)) {
        fail("invalid-sidecar", "Stored WebDAV task sidecar is malformed or duplicated.");
      }
      if (!isPlainObject(sidecar.remoteTask) || sidecar.remoteTask.eligible !== true
        || !Array.isArray(sidecar.remoteTask.reasons) || sidecar.remoteTask.reasons.length
        || sidecar.remoteTask.remoteId !== sidecar.remoteId) {
        fail("invalid-sidecar", "Stored WebDAV task sidecar has an invalid remote projection.");
      }
      sidecarByRemote.set(sidecar.remoteId, sidecar);
    }

    const taskPuts = new Map();
    const sidecarPuts = new Map();
    const orderPuts = [];
    let imported = 0;
    let skippedExtra = 0;

    for (const sidecar of sidecars) {
      const remote = remoteTasks.get(sidecar.remoteId);
      if (!remote) {
        const reasons = remoteSkipped.get(sidecar.remoteId) ?? null;
        if (sidecar.inactive !== true) {
          sidecarPuts.set(sidecar.taskId, { ...sidecar, inactive: true });
        }
        if (reasons === null) skippedExtra += 1;
        continue;
      }
      if (sidecar.inactive === true) continue;
      const local = tasksById.get(sidecar.taskId);
      if (!local || local.list !== listId) {
        skippedExtra += 1;
        continue;
      }
      const oldTask = sidecar.remoteTask;
      if (typeof oldTask.title !== "string" || typeof oldTask.notes !== "string") {
        fail("invalid-sidecar", "Stored WebDAV task sidecar has no baseline title or notes.");
      }
      const oldTitle = oldTask.title;
      const oldNotes = normalizeNotes(oldTask.notes);
      let nextTitle = local.title;
      let nextNotes = local.notes;
      let changedTask = false;

      if (!pendingFields.has(`${sidecar.remoteId}\u0000title`)
        && typeof local.title === "string" && local.title === oldTitle) {
        if (nextTitle !== remote.title) {
          nextTitle = remote.title;
          changedTask = true;
        }
      }
      const localNotes = typeof local.notes === "string" ? normalizeNotes(local.notes) : null;
      if (!pendingFields.has(`${sidecar.remoteId}\u0000notes`)
        && localNotes !== null && localNotes === oldNotes) {
        if (nextNotes !== remote.notes) {
          nextNotes = remote.notes;
          changedTask = true;
        }
      }
      if (changedTask) {
        const next = { ...local };
        if (nextTitle !== local.title) next.title = nextTitle;
        if (nextNotes !== local.notes) next.notes = nextNotes;
        taskPuts.set(local.id, next);
      }
      if (canonicalJson(oldTask) !== canonicalJson(remote)) {
        sidecarPuts.set(sidecar.taskId, { ...sidecar, remoteTask: cloneJson(remote) });
      }
    }

    const unseen = projection.tasks.filter((task) => !sidecarByRemote.has(task.remoteId));
    if (unseen.length > 0) {
      const orderRows = await request(tx.objectStore("order").getAll());
      let maxOrder = 0;
      for (const row of orderRows) {
        if (Number.isFinite(row?.value)) maxOrder = Math.max(maxOrder, row.value);
      }
      const usedIds = new Set();
      const limit = Math.min(unseen.length, MAX_IMPORTS_PER_PASS);
      for (let index = 0; index < limit; index += 1) {
        const remote = unseen[index];
        let taskId = newId();
        while (usedIds.has(taskId) || await request(tx.objectStore("tasks").get(taskId))) {
          taskId = newId();
        }
        usedIds.add(taskId);
        const localTask = localTaskFromProjection(remote, listId, taskId);
        const sidecar = {
          taskId,
          listId,
          remoteId: remote.remoteId,
          remoteTask: cloneJson(remote),
        };
        taskPuts.set(taskId, localTask);
        sidecarPuts.set(taskId, sidecar);
        const orderValue = Number.isSafeInteger(maxOrder + 1) ? maxOrder + 1 : Date.now() * 1000000;
        orderPuts.push({ key: `task:${taskId}`, value: orderValue });
        maxOrder = orderValue;
        imported += 1;
      }
    }

    const taskStore = tx.objectStore("tasks");
    const sidecarStore = tx.objectStore(TASKS);
    const orderStore = tx.objectStore("order");
    for (const task of taskPuts.values()) await request(taskStore.put(task));
    for (const sidecar of sidecarPuts.values()) await request(sidecarStore.put(sidecar));
    for (const row of orderPuts) await request(orderStore.put(row));
    const nextObserved = buildObservation(binding.observed, inventory, projection);
    if (canonicalJson(binding.observed ?? null) !== canonicalJson(nextObserved)) {
      await request(bindingStore.put({ ...binding, observed: nextObserved }));
    }

    return {
      ok: true,
      reason: null,
      imported,
      skippedExtra,
      importCapReached: unseen.length > MAX_IMPORTS_PER_PASS,
    };
  });
}

function sourceIndex(sources) {
  const map = new Map();
  for (const source of sources) {
    if (!isPlainObject(source) || typeof source.kind !== "string" || typeof source.name !== "string"
      || !Number.isSafeInteger(source.size) || typeof source.sha256 !== "string") {
      fail("invalid-inventory", "WebDAV inventory source entry is malformed.");
    }
    if (source.kind !== "log") continue;
    const key = `${source.device}\u0000${source.seq}\u0000${source.name}`;
    const entries = map.get(key) ?? [];
    entries.push(source);
    map.set(key, entries);
  }
  return map;
}

async function validateBatchForUpload(options) {
  const { selection, binding, inventory, projection, snapshot, record, parsed,
    cursor, freshCapacity, freshBytesRemaining, storedNames, sources } = options;
  if (record.device !== binding.device) return { ok: false, code: "identity-mismatch" };
  if (binding.endpoint !== selection.endpoint
    || binding.vaultId !== selection.vaultId
    || binding.remoteListId !== selection.listId
    || binding[ACCOUNT_FIELD] !== selection.account
    || binding.endpoint !== inventory.endpoint
    || binding.vaultId !== inventory.vault.id
    || !bytesEqual(binding.vaultHeader, inventory.vaultHeader)) {
    return { ok: false, code: "binding-changed" };
  }

  const remoteTasks = new Map(projection.tasks.map((task) => [task.remoteId, task]));
  const localTasks = new Map(snapshot.tasks.map((task) => [task.id, task]));
  const sidecars = new Map(snapshot.sidecars.map((sidecar) => [sidecar.remoteId, sidecar]));
  for (const change of parsed.changes) {
    const remote = remoteTasks.get(change.id);
    if (!remote || remote.listRemoteId !== binding.remoteListId) {
      return { ok: false, code: "eligibility-changed" };
    }
    const sidecar = sidecars.get(change.id);
    if (!sidecar || sidecar.listId !== binding.listId || sidecar.remoteId !== change.id) {
      return { ok: false, code: "identity-mismatch" };
    }
    const local = localTasks.get(sidecar.taskId);
    if (!local || local.list !== binding.listId) {
      return { ok: false, code: "identity-mismatch" };
    }
    const remoteRegister = remote.registers?.[change.field];
    if (remoteRegister && remoteRegister.stamp === change.stamp
      && canonicalJson(remoteRegister.value) !== canonicalJson(change.value)) {
      return { ok: false, code: "divergent-stamp" };
    }
  }

  const fileName = `${record.device}-${String(record.seq).padStart(10, "0")}.jsonl`;
  if (storedNames.has(fileName)) {
    if (!(cursor >= record.seq)) return { ok: false, code: "sequence-mismatch" };
    const digest = await sha256Hex(new Uint8Array(record.bytes));
    const entries = sources.get(`${record.device}\u0000${record.seq}\u0000${fileName}`) ?? [];
    const matching = entries.filter((source) => source.root === "lists"
      && source.size === record.bytes.byteLength && source.sha256 === digest);
    if (entries.length !== 1 || matching.length !== 1) {
      return { ok: false, code: "foreign-collision" };
    }
  } else {
    if (record.seq <= cursor) return { ok: false, code: "covered-slot" };
    if (record.seq !== cursor + 1) return { ok: false, code: "sequence-gap" };
    // The reader's conservative fresh-file capacity covers its global file and
    // source/response byte budgets. Without it, or when it is exhausted, only
    // exact recovery of an already stored slot is allowed.
    if (!Number.isSafeInteger(freshCapacity) || freshCapacity < 1
      || !Number.isSafeInteger(freshBytesRemaining)
      || record.bytes.byteLength > freshBytesRemaining) {
      return { ok: false, code: "append-capacity" };
    }
  }
  return { ok: true, code: null };
}

async function mergeChangesInTransaction(tx, context, changes) {
  const { listId, remoteTasks, pendingFields, sidecarCache, taskCache,
    changedSidecars, changedTasks } = context;
  const sidecarStore = tx.objectStore(TASKS);
  const taskStore = tx.objectStore("tasks");
  const byRemote = new Map();
  for (const change of changes) {
    const list = byRemote.get(change.id) ?? [];
    list.push(change);
    byRemote.set(change.id, list);
  }
  for (const [remoteId, list] of byRemote) {
    let sidecar = sidecarCache.get(remoteId);
    if (!sidecar) {
      sidecar = await request(sidecarStore.index("listRemote").get([listId, remoteId]));
      if (!isPlainObject(sidecar) || sidecar.listId !== listId || sidecar.remoteId !== remoteId
        || typeof sidecar.taskId !== "string") {
        return { ok: false, reason: "identity-mismatch" };
      }
      sidecarCache.set(remoteId, sidecar);
    }
    const remote = remoteTasks.get(remoteId);
    if (!remote) continue;
    if (!isPlainObject(sidecar.remoteTask) || sidecar.remoteTask.eligible !== true
      || sidecar.remoteTask.remoteId !== remoteId) {
      return { ok: false, reason: "invalid-sidecar" };
    }
    let changedSidecar = false;
    let nextRemote = cloneJson(sidecar.remoteTask);
    if (!isPlainObject(nextRemote.registers)) nextRemote.registers = {};
    let taskId = sidecar.taskId;
    let localTask = taskCache.get(taskId);
    if (!localTask) {
      localTask = await request(taskStore.get(taskId));
      if (localTask) taskCache.set(taskId, localTask);
    }
    let changedTask = false;
    for (const change of list) {
      const remoteRegister = remote.registers?.[change.field] ?? null;
      if (remoteRegister && remoteRegister.stamp === change.stamp
        && canonicalJson(remoteRegister.value) !== canonicalJson(change.value)) {
        return { ok: false, reason: "divergent-stamp" };
      }
      const remoteWins = Boolean(remoteRegister && remoteRegister.stamp > change.stamp);
      const winnerValue = remoteWins ? remoteRegister.value : change.value;
      const winnerStamp = remoteWins ? remoteRegister.stamp : change.stamp;
      const current = nextRemote.registers[change.field];
      if (!isPlainObject(current) || current.kind !== "task" || current.id !== remoteId
        || current.field !== change.field || current.stamp !== winnerStamp
        || canonicalJson(current.value) !== canonicalJson(winnerValue)) {
        nextRemote.registers[change.field] = {
          kind: "task", id: remoteId, field: change.field,
          value: winnerValue, stamp: winnerStamp,
        };
        changedSidecar = true;
      }
      if (change.field === "title") {
        if (nextRemote.title !== winnerValue) {
          nextRemote.title = winnerValue;
          changedSidecar = true;
        }
      } else {
        const value = normalizeNotes(String(winnerValue));
        if (nextRemote.notes !== value) {
          nextRemote.notes = value;
          changedSidecar = true;
        }
      }
      if (localTask && localTask.list === listId
        && !pendingFields.has(`${remoteId}\u0000${change.field}`)) {
        const matchesAck = change.field === "title"
          ? (typeof localTask.title === "string" && localTask.title.trim() === change.value)
          : (typeof localTask.notes === "string" && normalizeNotes(localTask.notes) === change.value);
        if (matchesAck) {
          const localValue = change.field === "title"
            ? winnerValue : normalizeNotes(String(winnerValue));
          if (change.field === "title" && localTask.title !== localValue) {
            localTask = { ...localTask, title: localValue };
            changedTask = true;
          } else if (change.field === "notes" && localTask.notes !== localValue) {
            localTask = { ...localTask, notes: localValue };
            changedTask = true;
          }
        }
      }
    }
    if (changedSidecar) {
      sidecarCache.set(remoteId, { ...sidecar, remoteTask: nextRemote });
      changedSidecars.add(remoteId);
    }
    if (changedTask && localTask) {
      taskCache.set(localTask.id, localTask);
      changedTasks.add(localTask.id);
    }
  }
  return { ok: true, reason: null };
}

function recordIdentityMatches(stored, expected, listId) {
  if (!isPlainObject(stored) || stored.listId !== listId
    || stored.device !== expected.device || stored.seq !== expected.seq
    || stored.path !== expected.path || !(stored.bytes instanceof Uint8Array)) return false;
  if (!(expected.bytes instanceof Uint8Array) || stored.bytes.byteLength !== expected.bytes.byteLength) return false;
  for (let i = 0; i < stored.bytes.byteLength; i += 1) {
    if (stored.bytes[i] !== expected.bytes[i]) return false;
  }
  return true;
}

async function writeMergeCaches(tx, context) {
  const taskStore = tx.objectStore("tasks");
  const sidecarStore = tx.objectStore(TASKS);
  for (const taskId of context.changedTasks) {
    const task = context.taskCache.get(taskId);
    if (task) await request(taskStore.put(task));
  }
  for (const remoteId of context.changedSidecars) {
    const sidecar = context.sidecarCache.get(remoteId);
    if (!sidecar) continue;
    const stored = await request(sidecarStore.get(sidecar.taskId));
    const merged = isPlainObject(stored) && stored.inactive === true && sidecar.inactive !== true
      ? { ...sidecar, inactive: true } : sidecar;
    await request(sidecarStore.put(merged));
  }
}

async function commitAckedBatch(db, options) {
  const { listId, selection, inventory, projection, record, parsed, bytes } = options;
  return runTransaction(db, ["tasks", BINDINGS, OUTBOX, ACKS, TASKS], "readwrite", async (tx) => {
    const bindingStore = tx.objectStore(BINDINGS);
    const binding = await request(bindingStore.get(listId));
    if (!isPlainObject(binding)) return { ok: false, reason: "binding-missing" };
    if (!checkBindingScope(binding, selection, inventory, record.device)) {
      return { ok: false, reason: "binding-changed" };
    }
    const outboxStore = tx.objectStore(OUTBOX);
    const ackStore = tx.objectStore(ACKS);
    const storedRecord = await request(outboxStore.get(record.path));
    if (!recordIdentityMatches(storedRecord, { ...record, bytes }, listId)) {
      return { ok: false, reason: "outbox-mismatch" };
    }
    const existingAck = await request(ackStore.get(record.path));
    if (existingAck) {
      if (!isPlainObject(existingAck) || existingAck.path !== record.path
        || existingAck.listId !== listId || existingAck.device !== record.device
        || existingAck.seq !== record.seq || existingAck.byteLength !== bytes.byteLength) {
        return { ok: false, reason: "ack-mismatch" };
      }
    }
    const outboxRows = await request(outboxStore.index("listId").getAll(listId));
    const ackRows = await request(ackStore.index("listId").getAll(listId));
    const acked = new Set(ackRows.map((entry) => entry?.path));
    acked.add(record.path);
    const pendingRows = outboxRows.filter((entry) => !acked.has(entry?.path));
    const pendingFields = pendingFieldKeys(pendingRows, listId);
    const context = {
      listId,
      remoteTasks: new Map(projection.tasks.map((task) => [task.remoteId, task])),
      pendingFields,
      sidecarCache: new Map(),
      taskCache: new Map(),
      changedSidecars: new Set(),
      changedTasks: new Set(),
    };
    const merged = await mergeChangesInTransaction(tx, context, parsed.changes);
    if (!merged.ok) return merged;

    if (!existingAck) {
      await request(ackStore.put({
        path: record.path, listId, device: record.device, seq: record.seq, byteLength: bytes.byteLength,
      }));
    }
    await writeMergeCaches(tx, context);
    const nextObserved = buildObservation(binding.observed, inventory, projection, {
      device: binding.device,
      seq: record.seq,
      changes: parsed.changes,
    });
    const priorMerged = Number.isSafeInteger(binding.mergedSeq) && binding.mergedSeq >= 0 ? binding.mergedSeq : 0;
    const mergedSeq = Math.max(priorMerged, record.seq);
    if (canonicalJson(binding.observed ?? null) !== canonicalJson(nextObserved)
      || binding.mergedSeq !== mergedSeq) {
      await request(bindingStore.put({ ...binding, observed: nextObserved, mergedSeq }));
    }
    return { ok: true, reason: null };
  });
}

async function replayAckedMerges(db, options) {
  const { listId, selection, inventory, projection } = options;
  return runTransaction(db, ["tasks", BINDINGS, OUTBOX, ACKS, TASKS], "readwrite", async (tx) => {
    const bindingStore = tx.objectStore(BINDINGS);
    const binding = await request(bindingStore.get(listId));
    if (!isPlainObject(binding)) return { ok: false, reason: "binding-missing", replayed: 0 };
    if (!checkBindingScope(binding, selection, inventory)) {
      return { ok: false, reason: "binding-changed", replayed: 0 };
    }
    const mergedSeq = binding.mergedSeq === undefined ? 0 : binding.mergedSeq;
    if (!Number.isSafeInteger(mergedSeq) || mergedSeq < 0) {
      return { ok: false, reason: "invalid-binding", replayed: 0 };
    }
    const outboxRows = await request(tx.objectStore(OUTBOX).index("listId").getAll(listId));
    const ackRows = await request(tx.objectStore(ACKS).index("listId").getAll(listId));
    const ackByPath = new Map();
    for (const entry of ackRows) {
      if (isPlainObject(entry) && typeof entry.path === "string") ackByPath.set(entry.path, entry);
    }
    const ackedRecords = outboxRows
      .filter((record) => isPlainObject(record) && Number.isSafeInteger(record.seq)
        && record.seq > mergedSeq && ackByPath.has(record.path))
      .sort((left, right) => left.seq - right.seq || (left.path < right.path ? -1 : 1));
    if (!ackedRecords.length) return { ok: true, reason: null, replayed: 0 };
    const pendingRows = outboxRows.filter((record) => !ackByPath.has(record?.path));
    const pendingFields = pendingFieldKeys(pendingRows, listId);
    const context = {
      listId,
      remoteTasks: new Map(projection.tasks.map((task) => [task.remoteId, task])),
      pendingFields,
      sidecarCache: new Map(),
      taskCache: new Map(),
      changedSidecars: new Set(),
      changedTasks: new Set(),
    };
    let maxSeq = mergedSeq;
    for (const record of ackedRecords) {
      if (record.listId !== listId || record.device !== binding.device) {
        return { ok: false, reason: "identity-mismatch", replayed: 0 };
      }
      const parsed = parseOutboxBatch(record, listId);
      const ack = ackByPath.get(record.path);
      if (!isPlainObject(ack) || ack.path !== record.path || ack.listId !== listId
        || ack.device !== record.device || ack.seq !== record.seq
        || ack.byteLength !== record.bytes.byteLength) {
        return { ok: false, reason: "ack-mismatch", replayed: 0 };
      }
      const merged = await mergeChangesInTransaction(tx, context, parsed.changes);
      if (!merged.ok) return { ok: false, reason: merged.reason, replayed: 0 };
      maxSeq = Math.max(maxSeq, record.seq);
    }
    await writeMergeCaches(tx, context);
    const nextObserved = buildObservation(binding.observed, inventory, projection);
    if (canonicalJson(binding.observed ?? null) !== canonicalJson(nextObserved)
      || binding.mergedSeq !== maxSeq) {
      await request(bindingStore.put({ ...binding, observed: nextObserved, mergedSeq: maxSeq }));
    }
    return { ok: true, reason: null, replayed: ackedRecords.length };
  });
}

// Read-only strict inventory preview for the panel. No binding or network writes.
export async function inspectWebdavVault(options) {
  const input = assertInspectInput(options ?? {});
  const endpoint = canonicalEndpoint(input.endpoint);
  const credentials = normalizeCredentials(input.username, input.password);
  const inventory = await readWebdavInventory({
    endpoint,
    username: credentials.username,
    password: credentials.password,
    signal: input.signal,
  });
  return {
    vaultId: inventory.vault.id,
    lists: nativeListSummaries(inventory),
  };
}

// Explicit manual sync pass for one selected native list.
// selection: {endpoint, username, password, vaultId, listId, signal}.
// Returns counts {imported, uploaded, pending, skipped, failed} plus status.
// Never persists the password; a fresh binding records only the account name.
export async function syncWebdavList(db, selection) {
  if (!db || typeof db.transaction !== "function") {
    throw new TypeError("syncWebdavList requires an IndexedDB database.");
  }
  const selected = normalizeSelection(selection);
  return withVaultLock(identityValue(selected), selected.signal, async () => {
    const existing = await findExistingBinding(db, selected);
    const initialMaxSeq = existing ? existing.seq : 0;

    const second = await readStableInventory(selected);
    const projection = projectionFor(second, selected.listId);
    let listId;
    let binding;
    let imported = 0;
    let skippedExtra = 0;
    let importCapReached = false;
    let failed = 0;
    let uploaded = 0;
    const statusReasons = [];

    if (!existing) {
      const initialObserved = buildObservation(null, second, projection);
      const created = await createWebdavBinding(db, {
        projection,
        endpoint: selected.endpoint,
        vaultHeader: second.vaultHeader,
        account: selected.account,
        observed: initialObserved,
      });
      listId = created.list.id;
      binding = created.binding;
      if (!isPlainObject(binding) || binding[ACCOUNT_FIELD] !== selected.account) {
        fail("account-mismatch", "WebDAV binding account does not match the selected account.");
      }
      if (canonicalJson(binding.observed ?? null) !== canonicalJson(initialObserved)) {
        fail("invalid-observation", "WebDAV binding observation was not persisted atomically.");
      }
      imported = created.tasks.length;
      return {
        imported,
        uploaded: 0,
        pending: 0,
        skipped: projection.skipped.length,
        failed: 0,
        status: "ok",
      };
    }

    binding = existing;
    listId = binding.listId;
    if (binding.endpoint !== second.endpoint
      || binding.vaultId !== second.vault.id
      || !bytesEqual(binding.vaultHeader, second.vaultHeader)) {
      fail("vault-changed", "WebDAV vault changed for the existing binding; refusing to write.");
    }
    verifyObservedCursorsAndRegisters(binding.observed, second);
    verifyObservedEligibility(binding.observed, second, projection);
    if (selected.signal?.aborted) fail("aborted", "WebDAV sync was cancelled.");

    const replayed = await replayAckedMerges(db, {
      listId, selection: selected, inventory: second, projection,
    });
    if (!replayed.ok) {
      const pending = (await listPendingWebdavBatches(db, listId)).length;
      return {
        imported: 0,
        uploaded: 0,
        pending,
        skipped: projection.skipped.length,
        failed: 1,
        status: `failed: ${replayed.reason}`,
      };
    }
    const pulled = await pullWebdav(db, {
      listId, selection: selected, binding, inventory: second, projection,
    });
    if (!pulled.ok) {
      const pending = (await listPendingWebdavBatches(db, listId)).length;
      return {
        imported: 0,
        uploaded: 0,
        pending,
        skipped: projection.skipped.length,
        failed: 1,
        status: `failed: ${pulled.reason}`,
      };
    }
    imported += pulled.imported;
    skippedExtra += pulled.skippedExtra;
    importCapReached = pulled.importCapReached;
    if (importCapReached) statusReasons.push("import-cap");

    const skipped = projection.skipped.length + skippedExtra;
    let currentInventory = second;
    let currentProjection = projection;
    const readCursor = (inventory) => {
      const value = inventory.cursors?.[binding.device] ?? 0;
      if (!Number.isSafeInteger(value) || value < 0) {
        fail("invalid-inventory", "WebDAV inventory cursor is malformed.");
      }
      return value;
    };
    let cursor = readCursor(currentInventory);
    let freshCapacity = currentInventory.appendCapacity;
    let freshBytesRemaining = MAX_FRESH_BYTES_PER_PASS;
    let storedNames = new Set(currentInventory.collections?.["lists/log"]?.names ?? []);
    let sources = sourceIndex(currentInventory.sources ?? []);
    let snapshot = await loadWebdavSnapshot(db, listId);
    if (!snapshot || !snapshot.binding || snapshot.binding.listId !== listId) {
      fail("binding-missing", "WebDAV binding disappeared during sync.");
    }

    let stopReason = null;
    let attempts = 0;
    for (; attempts < MAX_UPLOADS_PER_PASS; attempts += 1) {
      if (selected.signal?.aborted) {
        stopReason = "aborted";
        break;
      }
      const record = await getOldestPendingWebdavBatch(db, listId);
      if (!record) break;
      if (record.seq > initialMaxSeq) {
        stopReason = "newer-revision";
        break;
      }
      if (uploaded > 0) {
        // After an earlier remote write, re-read and verify a fresh stable
        // inventory before deciding the next batch; never reuse old memberships.
        try {
          const fresh = await readStableInventory(selected);
          const freshProjection = projectionFor(fresh, selected.listId);
          const freshBinding = await loadWebdavBinding(db, listId);
          if (!freshBinding || !checkBindingScope(freshBinding, selected, fresh)) {
            failed += 1;
            stopReason = "refused:binding-changed";
            break;
          }
          verifyObservedCursorsAndRegisters(freshBinding.observed, fresh);
          verifyObservedEligibility(freshBinding.observed, fresh, freshProjection);
          await reconcileObservedSidecars(db, listId, selected, fresh, freshProjection);
          currentInventory = fresh;
          currentProjection = freshProjection;
          cursor = readCursor(currentInventory);
          freshCapacity = currentInventory.appendCapacity;
          freshBytesRemaining = MAX_FRESH_BYTES_PER_PASS;
          storedNames = new Set(currentInventory.collections?.["lists/log"]?.names ?? []);
          sources = sourceIndex(currentInventory.sources ?? []);
          snapshot = await loadWebdavSnapshot(db, listId);
          if (!snapshot || !snapshot.binding || snapshot.binding.listId !== listId) {
            failed += 1;
            stopReason = "refused:binding-missing";
            break;
          }
        } catch (error) {
          failed += 1;
          stopReason = error?.code === "rollback"
            ? "rollback"
            : `failed:${error?.code ?? error?.name ?? "inventory"}`;
          break;
        }
      }
      let parsed;
      try {
        parsed = parseOutboxBatch(record, listId);
      } catch (error) {
        failed += 1;
        stopReason = `refused:${error?.code ?? "invalid-outbox"}`;
        break;
      }
      const currentBinding = await loadWebdavBinding(db, listId);
      if (!currentBinding || !checkBindingScope(currentBinding, selected, currentInventory, record.device)) {
        failed += 1;
        stopReason = "refused:binding-changed";
        break;
      }
      const fileName = `${record.device}-${String(record.seq).padStart(10, "0")}.jsonl`;
      const wasStored = storedNames.has(fileName);
      const checked = await validateBatchForUpload({
        selection: selected,
        binding: currentBinding,
        inventory: currentInventory,
        projection: currentProjection,
        snapshot,
        record,
        parsed,
        cursor,
        freshCapacity,
        freshBytesRemaining,
        storedNames,
        sources,
      });
      if (!checked.ok) {
        failed += 1;
        stopReason = `refused:${checked.code}`;
        break;
      }
      const bytes = new Uint8Array(record.bytes);
      const receipt = await appendWebdavBatch({
        endpoint: selected.endpoint,
        username: selected.username,
        password: selected.password,
        vaultHeader: new Uint8Array(currentBinding.vaultHeader),
        path: record.path,
        bytes,
        signal: selected.signal,
      });
      const receiptOk = receipt?.state === "acked"
        && receipt.readback === true
        && receipt.path === record.path
        && receipt.verifiedBytes === bytes.byteLength
        && ((receipt.httpStatus === 201 && receipt.wrote === true)
          || (receipt.httpStatus === 412 && receipt.wrote === false));
      if (!receiptOk) {
        if (receipt?.state === "pending") {
          stopReason = `pending:${receipt.reason ?? "unknown"}`;
        } else {
          failed += 1;
          stopReason = `failed:${receipt?.reason ?? "unknown"}`;
        }
        break;
      }
      // One atomic transaction persists the exact receipt, the local merge and
      // the observed baseline. A crash leaves either all of them or none.
      const committed = await commitAckedBatch(db, {
        listId,
        selection: selected,
        inventory: currentInventory,
        projection: currentProjection,
        record,
        parsed,
        bytes,
      });
      if (!committed.ok) {
        failed += 1;
        stopReason = `ack-refused:${committed.reason ?? "unknown"}`;
        break;
      }
      uploaded += 1;
      cursor = Math.max(cursor, record.seq);
      if (!wasStored) {
        freshCapacity = Math.max(0, freshCapacity - 1);
        freshBytesRemaining = Math.max(0, freshBytesRemaining - record.bytes.byteLength);
      }
    }

    const pendingRows = await listPendingWebdavBatches(db, listId);
    const pending = pendingRows.length;
    if (stopReason === "newer-revision") statusReasons.push("newer-revision");
    else if (stopReason) statusReasons.push(stopReason);
    else if (pending > 0 && attempts >= MAX_UPLOADS_PER_PASS) statusReasons.push("write-cap");
    else if (pending > 0) statusReasons.push("pending");
    return {
      imported,
      uploaded,
      pending,
      skipped,
      failed,
      status: statusReasons.length ? statusReasons.join("; ") : "ok",
    };
  });
}
