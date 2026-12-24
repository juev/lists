// Durable IndexedDB bookkeeping for the WebDAV write slice (WW1–WW4, WW8).
// Records contain no passwords, passphrases, authorization headers, keys or
// other credentials. Format-4 bindings pin a session header fingerprint and
// pending batches keep the exact sealed wire bytes once prepared for upload.
//
// Version-3 stores (createWebdavStores is idempotent, call from onupgradeneeded):
//   webdavBindings, keyPath listId:
//     {listId, endpoint, vaultId, vaultHeader: Uint8Array, format: 2 | 4,
//      headerFingerprint?, remoteListId, remoteList, maxStamp, device, seq,
//      hlc: {ms, counter}, account, observed?}
//     One explicitly selected native list is bound to a dedicated fresh local
//     list. `device` is a stable independent lower-case 12-hex id; `seq` is the
//     last allocated log sequence (0 before the first edit); `hlc` is the last
//     native hybrid-clock state after observing stored/remote max stamps.
//     `account` is the exact normalized account identity string passed by the
//     caller (empty string for no credentials; never a password). `format` is
//     the vault format pinned from the exact header bytes; a format-4 binding
//     also pins `headerFingerprint`, the codec session HMAC over the public
//     format/vault/wrapped fields (it changes on rewrap and fails closed).
//     `observed` is the runner's complete prior-observation witness {version: 1, cursors,
//     registers, eligibility}, cloned synchronously at create time when supplied.
//   webdavTasks, keyPath taskId:
//     {taskId, listId, remoteId, remoteTask, inactive?}
//     Sidecar for one existing eligible task copied at bind time. `remoteTask`
//     is the eligible projection entry from webdav-map.mjs used as the proof of
//     eligibility by the edit hook. New local tasks have no sidecar and never
//     emit a remote register. A runner marks moved/purged/missing sidecars with
//     `inactive: true` while keeping the last valid `remoteTask` baseline; the
//     edit hook refuses inactive tasks before writing task, seq or outbox rows.
//   webdavOutbox, keyPath path:
//     {path, listId, device, seq, count, bytes: Uint8Array, format?,
//      headerFingerprint?, wireBytes?}
//     Immutable packed log batch. `bytes` are exact UTF-8 JSONL and are never
//     rewritten; adding a batch and advancing binding seq/hlc happen in the
//     caller's single readwrite transaction, so aborting leaves no gap. A
//     format-4 batch pins its binding header fingerprint and gains exact
//     immutable `wireBytes` (sealed before PUT) through one atomic update;
//     retries reuse those exact bytes and never re-seal.
//   webdavAcks, keyPath path:
//     {path, listId, device, seq, byteLength}
//     Immutable receipt proving an exact pending batch was verified. The
//     outbox record is kept; newer batches remain pending independently.
//
// Edit hook shape for integration: include ["tasks", "order", ...WEBDAV_STORES]
// in the task readwrite transaction, put the updated task, then await
// recordWebdavEdit(tx, previous, next). Wrap the local edit transaction in
// withWebdavLocalEditGuard(db, { listId | taskId }, work) so bound edits take
// the shared vault Web Lock and fail closed while migration progress is active
// or retained; unbound local lists bypass the guard. It returns null for
// unrelated tasks or unchanged title/notes. The coordinator reads the binding + oldest pending
// batch, calls webdav-append.mjs with the binding's endpoint/vaultHeader/path/
// bytes, then calls acknowledgeWebdavBatch with that exact record identity.

import {
  planWebdavTaskWrite,
  normalizeNotes,
} from "./webdav-map.mjs";

export const WEBDAV_STORES = ["webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks"];
const [BINDINGS, TASKS, OUTBOX, ACKS] = WEBDAV_STORES;

// Total packed-batch cap shared with the plaintext append transport
// (webdav-append.mjs MAX_BATCH_BYTES, 1 MiB). A larger batch would be rejected
// by appendWebdavBatch before any request, so it must never enter the outbox.
export const MAX_WEBDAV_BATCH_BYTES = 1024 * 1024;

export class WebdavStoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "WebdavStoreError";
    this.code = code;
    this.details = details;
  }
}

const fail = (code, message, details) => {
  throw new WebdavStoreError(code, message, details);
};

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

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const DEVICE_RE = /^[0-9a-f]{12}$/;
const STAMP_RE = /^([0-9a-f]{12})-([0-9a-f]{4})-([0-9a-f]{12})$/;
const MAX_SEQUENCE = 9_999_999_999;
const MAX_VAULT_BYTES = 512;
const utf8 = new TextEncoder();
const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SEALED_OVERHEAD = 23;
const SEALED_CHUNK = 64 * 1024;
const SEALED_TAG = 16;
const sealedWireLength = (plain) => SEALED_OVERHEAD + plain + Math.ceil(plain / SEALED_CHUNK) * SEALED_TAG;

function cloneJson(value) {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneJson(item)]));
  }
  return value;
}

function cloneRepinValue(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (Array.isArray(value)) return value.map(cloneRepinValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneRepinValue(value[key]);
    return out;
  }
  return value;
}

function repinValueEqual(left, right) {
  if (left === right) return true;
  if (left instanceof Uint8Array || right instanceof Uint8Array) {
    if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)
      || left.byteLength !== right.byteLength) return false;
    for (let index = 0; index < left.byteLength; index += 1) {
      if (left[index] !== right[index]) return false;
    }
    return true;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!repinValueEqual(left[index], right[index])) return false;
    }
    return true;
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    if (leftKeys.length !== Object.keys(right).length) return false;
    for (const key of leftKeys) {
      if (!hasOwn(right, key) || !repinValueEqual(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
}

function repinRowsByPath(rows) {
  return rows.slice().sort((left, right) => {
    const leftPath = typeof left?.path === "string" ? left.path : "";
    const rightPath = typeof right?.path === "string" ? right.path : "";
    return leftPath < rightPath ? -1 : leftPath > rightPath ? 1 : 0;
  });
}

function isLoopbackHost(hostname) {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host === "::1") return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(match) && match.slice(1).every((part) => Number(part) <= 255);
}

function canonicalEndpoint(input) {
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

function decodeHeaderBase64(text, label) {
  if (typeof text !== "string" || !B64.test(text)) {
    fail("malformed-vault", `WebDAV vault header ${label} is malformed.`);
  }
  let binary;
  try { binary = atob(text); } catch {
    fail("malformed-vault", `WebDAV vault header ${label} is malformed.`);
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  if (btoa(binary) !== text) {
    fail("malformed-vault", `WebDAV vault header ${label} is malformed.`);
  }
  return bytes;
}

// Parse and validate exact `lists/vault.json` bytes for formats 2 and 4.
// Format-4 wrapped fields are checked structurally here; the codec performs
// authentication and yields the session fingerprint that bindings pin.
export function parseWebdavVaultHeader(input) {
  let bytes;
  if (typeof input === "string") bytes = utf8.encode(input);
  else if (input instanceof Uint8Array) bytes = new Uint8Array(input);
  else fail("invalid-vault-header", "WebDAV vault header must be exact bytes or text.");
  if (!bytes.byteLength || bytes.byteLength > MAX_VAULT_BYTES) {
    fail("invalid-vault-header", "WebDAV vault header is empty or too large.");
  }
  let text;
  try { text = utf8Fatal.decode(bytes); } catch {
    fail("malformed-vault", "WebDAV vault header is not valid UTF-8.");
  }
  let value;
  try { value = JSON.parse(text); } catch {
    fail("malformed-vault", "WebDAV vault header is not valid JSON.");
  }
  if (!isPlainObject(value) || !Number.isInteger(value.format)) {
    fail("malformed-vault", "WebDAV vault header is malformed.");
  }
  if (value.format !== 2 && value.format !== 4) {
    fail("unsupported-vault", "Only plaintext format-2 and encrypted format-4 WebDAV vaults are supported.");
  }
  const allowed = value.format === 4
    ? ["format", "vault", "salt", "nonce", "key"]
    : ["format", "vault"];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      fail("malformed-vault", "WebDAV vault header has an unexpected field.");
    }
  }
  if (typeof value.vault !== "string" || !value.vault || value.vault.length > 128
    || CONTROL_RE.test(value.vault)) {
    fail("malformed-vault", "WebDAV vault identifier is malformed.");
  }
  if (value.format === 4) {
    const salt = decodeHeaderBase64(value.salt, "salt");
    const nonce = decodeHeaderBase64(value.nonce, "nonce");
    const key = decodeHeaderBase64(value.key, "key");
    if (salt.byteLength < 8 || nonce.byteLength !== 24 || key.byteLength !== 48) {
      fail("malformed-vault", "WebDAV vault wrapped key is malformed.");
    }
  }
  return { bytes, id: value.vault, format: value.format, header: value };
}

function newHexDevice() {
  const bytes = new Uint8Array(6);
  if (!globalThis.crypto?.getRandomValues) {
    throw new WebdavStoreError("device-unavailable", "Secure random device generation is unavailable.");
  }
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function accountValue(input) {
  if (typeof input !== "string") {
    fail("invalid-account", "WebDAV account identity must be a string.");
  }
  if (input.length > 256 || input !== input.trim() || CONTROL_RE.test(input)) {
    fail("invalid-account", "WebDAV account identity must be a normalized single-line string.");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(input) || input.includes(":")) {
    fail("invalid-account", "WebDAV account identity must not contain credentials.");
  }
  try {
    wellFormed(input, "account");
  } catch {
    fail("invalid-account", "WebDAV account identity contains invalid Unicode.");
  }
  return input;
}

function checkedDevice(value) {
  if (typeof value !== "string" || !DEVICE_RE.test(value)) {
    fail("invalid-device", "WebDAV device id must be 12 lower-case hexadecimal digits.");
  }
  return value;
}

// Clone and structurally validate the runner's complete prior-observation
// witness before any transaction await. Deep rollback/eligibility semantics stay
// in the runner; this rejects obviously malformed or unknown-schema shapes.
function observationValue(input) {
  if (!isPlainObject(input)) {
    fail("invalid-observation", "WebDAV initial observation must be a plain object.");
  }
  for (const key of Object.keys(input)) {
    if (key !== "version" && key !== "cursors" && key !== "registers" && key !== "eligibility") {
      fail("invalid-observation", "WebDAV observation has an unsupported field.");
    }
  }
  if (input.version !== 1) {
    fail("invalid-observation", "WebDAV observation version must be 1.");
  }
  if (!isPlainObject(input.cursors) || !isPlainObject(input.registers) || !isPlainObject(input.eligibility)) {
    fail("invalid-observation", "WebDAV observation must contain cursors, registers and eligibility objects.");
  }
  const cursors = {};
  for (const [device, seq] of Object.entries(input.cursors)) {
    if (typeof device !== "string" || !device.length || CONTROL_RE.test(device)
      || !Number.isSafeInteger(seq) || seq < 0) {
      fail("invalid-observation", "WebDAV observed cursor is malformed.");
    }
    cursors[device] = seq;
  }
  const registers = {};
  for (const [key, register] of Object.entries(input.registers)) {
    if (typeof key !== "string" || !key.length || !isPlainObject(register)) {
      fail("invalid-observation", "WebDAV observed register is malformed.");
    }
    for (const name of Object.keys(register)) {
      if (name !== "stamp" && name !== "value") {
        fail("invalid-observation", "WebDAV observed register has an unsupported field.");
      }
    }
    if (!hasOwn(register, "stamp") || !hasOwn(register, "value")
      || typeof register.stamp !== "string" || !STAMP_RE.test(register.stamp)
      || typeof register.value !== "string" || !register.value.length) {
      fail("invalid-observation", "WebDAV observed register is malformed.");
    }
    try {
      JSON.parse(register.value);
    } catch {
      fail("invalid-observation", "WebDAV observed register value is not JSON text.");
    }
    registers[key] = { stamp: register.stamp, value: register.value };
  }
  const eligibility = {};
  for (const [remoteId, status] of Object.entries(input.eligibility)) {
    if (typeof remoteId !== "string" || !remoteId.length || CONTROL_RE.test(remoteId)
      || !isPlainObject(status)) {
      fail("invalid-observation", "WebDAV observed eligibility is malformed.");
    }
    for (const name of Object.keys(status)) {
      if (name !== "eligible" && name !== "reasons" && name !== "missing") {
        fail("invalid-observation", "WebDAV observed eligibility has an unsupported field.");
      }
    }
    if (typeof status.eligible !== "boolean"
      || !Array.isArray(status.reasons)
      || status.reasons.some((reason) => typeof reason !== "string" || CONTROL_RE.test(reason))
      || (hasOwn(status, "missing") && typeof status.missing !== "boolean")) {
      fail("invalid-observation", "WebDAV observed eligibility is malformed.");
    }
    const entry = { eligible: status.eligible, reasons: [...status.reasons] };
    if (hasOwn(status, "missing")) entry.missing = status.missing;
    eligibility[remoteId] = entry;
  }
  return { version: 1, cursors, registers, eligibility };
}

function newId() {
  return globalThis.crypto?.randomUUID
    ? crypto.randomUUID()
    : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function parseStamp(stamp) {
  if (typeof stamp !== "string") return null;
  const match = STAMP_RE.exec(stamp);
  if (!match) return null;
  const ms = Number.parseInt(match[1], 16);
  const counter = Number.parseInt(match[2], 16);
  if (!Number.isSafeInteger(ms) || !Number.isInteger(counter)) return null;
  return { ms, counter };
}

function observe(clock, stamp) {
  const parsed = parseStamp(stamp);
  if (!parsed) return;
  if (parsed.ms > clock.ms || (parsed.ms === clock.ms && parsed.counter > clock.counter)) {
    clock.ms = parsed.ms;
    clock.counter = parsed.counter;
  }
}

function observeRegisters(clock, registers) {
  if (!isPlainObject(registers)) return;
  for (const register of Object.values(registers)) observe(clock, register?.stamp);
}

// Native hlc.rs tick(): strictly greater than every observed/issued stamp,
// rolling the counter into the next millisecond after 0xffff.
function tick(clock, nowMs, device) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
    fail("invalid-clock", "WebDAV edit clock must be a non-negative safe millisecond.");
  }
  if (nowMs > clock.ms) {
    clock.ms = nowMs;
    clock.counter = 0;
  } else if (clock.counter === 0xffff) {
    clock.ms += 1;
    clock.counter = 0;
  } else {
    clock.counter += 1;
  }
  if (!Number.isSafeInteger(clock.ms) || clock.ms > 0xffffffffffff) {
    fail("clock-overflow", "WebDAV hybrid clock exceeded its 12-hex millisecond field.");
  }
  return `${clock.ms.toString(16).padStart(12, "0")}-`
    + `${clock.counter.toString(16).padStart(4, "0")}-${device}`;
}

function initialClock(projection) {
  const clock = { ms: 0, counter: 0 };
  observe(clock, projection.maxStamp);
  observeRegisters(clock, projection.list?.registers);
  for (const task of projection.tasks ?? []) observeRegisters(clock, task.registers);
  return clock;
}

function wellFormed(value, label) {
  if (typeof value !== "string") fail("invalid-value", `${label} must be a string.`);
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        fail("invalid-value", `${label} must contain valid Unicode.`);
      }
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      fail("invalid-value", `${label} must contain valid Unicode.`);
    }
  }
  return value;
}

// Serde-compatible compact JSONL: struct field order is preserved by object
// insertion order, every line ends with LF, and no pretty whitespace is added.
function encodeBatch(binding, seq, changes) {
  const header = JSON.stringify({ v: 2, device: binding.device, seq, count: changes.length });
  const lines = [header];
  for (const change of changes) {
    lines.push(JSON.stringify({
      k: "task",
      i: change.id,
      f: change.field,
      v: change.value,
      t: change.stamp,
    }));
  }
  return utf8.encode(`${lines.join("\n")}\n`);
}

// Minimal shared encoder/HLC surface for explicit one-shot append callers
// (browser return, WW6/WW7) that do not own an IndexedDB binding. Behavior is
// identical to the binding-backed edit path above.
export function encodeWebdavBatch(device, seq, changes) {
  checkedDevice(device);
  if (!Number.isInteger(seq) || seq < 1 || seq > MAX_SEQUENCE) {
    fail("invalid-sequence", "WebDAV batch sequence is invalid.");
  }
  for (const change of changes) {
    wellFormed(change.id, "Task ID");
    wellFormed(change.value, change.field);
  }
  return encodeBatch({ device }, seq, changes);
}

export function createWebdavClock(registers) {
  const clock = { ms: 0, counter: 0 };
  if (registers instanceof Map) {
    for (const register of registers.values()) observe(clock, register?.stamp);
  } else if (isPlainObject(registers)) {
    observeRegisters(clock, registers);
  } else {
    fail("invalid-clock", "WebDAV clock input must be a register Map or object.");
  }
  return clock;
}

export function tickWebdavClock(clock, nowMs, device) {
  checkedDevice(device);
  return tick(clock, nowMs, device);
}

function validateProjection(projection) {
  if (!isPlainObject(projection) || !isPlainObject(projection.list)
    || !Array.isArray(projection.tasks) || !Array.isArray(projection.skipped)) {
    fail("invalid-projection", "A projection returned by projectWebdavList is required.");
  }
  const remoteListId = projection.list.remoteId;
  if (typeof remoteListId !== "string" || !remoteListId || remoteListId === "inbox"
    || CONTROL_RE.test(remoteListId)) {
    fail("invalid-list-id", "A bindable native list remote id is required.");
  }
  const seen = new Set();
  for (const task of projection.tasks) {
    if (!isPlainObject(task) || typeof task.remoteId !== "string" || !task.remoteId
      || task.eligible !== true || !Array.isArray(task.reasons) || task.reasons.length
      || typeof task.title !== "string" || !task.title.trim()) {
      fail("invalid-projection", "Projected tasks must be eligible simple tasks.");
    }
    if (seen.has(task.remoteId)) fail("invalid-projection", "Duplicate projected task id.");
    seen.add(task.remoteId);
    if (CONTROL_RE.test(task.remoteId)) fail("invalid-projection", "Malformed projected task id.");
    wellFormed(task.title, "title");
    wellFormed(normalizeNotes(typeof task.notes === "string" ? task.notes : ""), "notes");
  }
  return projection;
}

function assertOptions(options, allowed, label) {
  if (!isPlainObject(options)) throw new TypeError(`WebDAV ${label} options must be a plain object.`);
  for (const key of Object.keys(options)) {
    if (!allowed.has(key)) fail("unsupported-option", `Unsupported WebDAV ${label} option: ${key}`);
  }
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

// Idempotent version-3 schema. Existing version-2 stores and rows are untouched.
export function createWebdavStores(db) {
  if (!db.objectStoreNames.contains(BINDINGS)) {
    const bindings = db.createObjectStore(BINDINGS, { keyPath: "listId" });
    bindings.createIndex("vaultList", ["vaultId", "remoteListId"], { unique: true });
  }
  if (!db.objectStoreNames.contains(TASKS)) {
    const sidecars = db.createObjectStore(TASKS, { keyPath: "taskId" });
    sidecars.createIndex("listId", "listId");
    sidecars.createIndex("listRemote", ["listId", "remoteId"], { unique: true });
  }
  if (!db.objectStoreNames.contains(OUTBOX)) {
    const outbox = db.createObjectStore(OUTBOX, { keyPath: "path" });
    outbox.createIndex("listId", "listId");
  }
  if (!db.objectStoreNames.contains(ACKS)) {
    const acks = db.createObjectStore(ACKS, { keyPath: "path" });
    acks.createIndex("listId", "listId");
  }
  return db;
}

// Explicitly bind one projected native list to a fresh dedicated local list.
// Refuses duplicate vault/list bindings and unsupported/credentialed options.
// `options.account` is the exact normalized account identity string supplied by
// the caller (empty string for no credentials; passwords are never accepted or
// stored) and is committed atomically with the list, tasks and sidecars.
// `options.observed` optionally initializes the binding's complete prior-
// observation witness in that same transaction; it is cloned before any await.
export async function createWebdavBinding(db, options) {
  assertOptions(options, new Set(["projection", "endpoint", "vaultHeader", "name", "device", "account", "observed", "headerFingerprint", "sealFingerprint"]), "binding");
  const projection = validateProjection(options.projection);
  const endpoint = canonicalEndpoint(options.endpoint);
  const vault = parseWebdavVaultHeader(options.vaultHeader);
  if (options.headerFingerprint !== undefined && options.sealFingerprint !== undefined
    && options.headerFingerprint !== options.sealFingerprint) {
    fail("invalid-header-fingerprint", "WebDAV binding header fingerprints disagree.");
  }
  const suppliedFingerprint = options.headerFingerprint ?? options.sealFingerprint;
  if (suppliedFingerprint !== undefined
    && (typeof suppliedFingerprint !== "string" || !HEX64.test(suppliedFingerprint))) {
    fail("invalid-header-fingerprint", "WebDAV binding header fingerprint must be 64 lowercase hex digits.");
  }
  if (vault.format === 4 && suppliedFingerprint === undefined) {
    fail("invalid-header-fingerprint", "A format-4 WebDAV binding requires a verified header fingerprint.");
  }
  if (vault.format === 2 && suppliedFingerprint !== undefined) {
    fail("invalid-header-fingerprint", "A plaintext format-2 WebDAV binding must not pin an encryption fingerprint.");
  }
  const account = options.account === undefined ? undefined : accountValue(options.account);
  const observed = options.observed === undefined ? undefined : observationValue(options.observed);
  const remoteListId = projection.list.remoteId;
  let name = typeof projection.list.name === "string" && projection.list.name.trim()
    ? projection.list.name.trim() : "WebDAV list";
  if (options.name !== undefined) {
    if (typeof options.name !== "string") fail("invalid-name", "WebDAV list name must be a string.");
    name = options.name.trim() || "WebDAV list";
  }
  const device = options.device === undefined ? newHexDevice() : checkedDevice(options.device);
  const clock = initialClock(projection);

  return runTransaction(db, ["lists", "tasks", "order", BINDINGS, TASKS], "readwrite", async (tx) => {
    const bindings = tx.objectStore(BINDINGS);
    for (const row of await request(bindings.getAll())) {
      if (row?.vaultId === vault.id && row?.remoteListId === remoteListId) {
        fail("duplicate-binding", "This native list is already bound to a local list.");
      }
      if (row?.device === device) {
        fail("duplicate-device", "This WebDAV device id is already bound.");
      }
    }

    const lists = tx.objectStore("lists");
    let listId = newId();
    while (await request(lists.get(listId))) listId = newId();
    const list = {
      id: listId, name, color: "", icon: "", archived: false, sort: "due",
      showDone: false, defaultPriority: "none", defaultDueToday: false,
    };

    const tasks = tx.objectStore("tasks");
    const sidecars = tx.objectStore(TASKS);
    const localTasks = [];
    const storedSidecars = [];
    const usedIds = new Set();
    for (const remoteTask of projection.tasks) {
      let taskId = newId();
      while (usedIds.has(taskId) || await request(tasks.get(taskId))) taskId = newId();
      usedIds.add(taskId);
      const localTask = localTaskFromProjection(remoteTask, listId, taskId);
      const sidecar = {
        taskId,
        listId,
        remoteId: remoteTask.remoteId,
        remoteTask: cloneJson(remoteTask),
      };
      localTasks.push(localTask);
      storedSidecars.push(sidecar);
    }

    const binding = {
      listId,
      endpoint,
      vaultId: vault.id,
      vaultHeader: vault.bytes,
      format: vault.format,
      remoteListId,
      remoteList: cloneJson(projection.list),
      maxStamp: typeof projection.maxStamp === "string" ? projection.maxStamp : null,
      device,
      seq: 0,
      hlc: { ms: clock.ms, counter: clock.counter },
    };
    if (account !== undefined) binding.account = account;
    if (observed !== undefined) binding.observed = observed;
    if (suppliedFingerprint !== undefined) binding.headerFingerprint = suppliedFingerprint;

    await request(lists.put(list));
    await request(tx.objectStore("order").put({ key: `list:${listId}`, value: Date.now() * 1000000 }));
    for (let index = 0; index < localTasks.length; index += 1) {
      const localTask = localTasks[index];
      await request(tasks.put(localTask));
      await request(tx.objectStore("order").put({
        key: `task:${localTask.id}`, value: Date.now() * 1000000 + index + 1,
      }));
      await request(sidecars.put(storedSidecars[index]));
    }
    try {
      await request(bindings.add(binding));
    } catch (error) {
      if (error?.name === "ConstraintError") {
        fail("duplicate-binding", "This native list is already bound to a local list.");
      }
      throw error;
    }
    return { list, binding, tasks: localTasks, sidecars: storedSidecars };
  });
}

export async function loadWebdavBinding(db, listId) {
  if (typeof listId !== "string" || !listId) throw new TypeError("WebDAV list id is required.");
  return runTransaction(db, [BINDINGS], "readonly", async (tx) =>
    (await request(tx.objectStore(BINDINGS).get(listId))) ?? null);
}

export async function loadWebdavSnapshot(db, listId) {
  if (typeof listId !== "string" || !listId) throw new TypeError("WebDAV list id is required.");
  return runTransaction(db, ["lists", "tasks", ...WEBDAV_STORES], "readonly", async (tx) => {
    const binding = await request(tx.objectStore(BINDINGS).get(listId));
    if (!binding) return null;
    const list = await request(tx.objectStore("lists").get(listId));
    const sidecars = await request(tx.objectStore(TASKS).index("listId").getAll(listId));
    const allTasks = await request(tx.objectStore("tasks").getAll());
    const tasks = allTasks.filter((task) => task?.list === listId);
    return { binding, list, sidecars, tasks };
  });
}

// Run a local task edit transaction under the shared WebDAV vault lock when
// the target list is bound to a native WebDAV vault. The guard loads the
// binding first (without holding an IndexedDB transaction), acquires the exact
// vault identity the migration/rotation/sync admin path locks, then checks
// durable migration progress read-only under that lock before the caller opens
// its edit transaction. Bound edits are refused while a migration is active
// (lock busy, including another tab) or while progress is retained
// (migration-pending), while unbound local lists bypass the guard entirely.
// The binding is re-read under the lock so a concurrent identity change cannot
// redirect the edit to another vault.
export async function withWebdavLocalEditGuard(db, options, work) {
  assertOptions(options, new Set(["listId", "taskId", "signal"]), "local-edit");
  if (!db || typeof db.transaction !== "function") {
    throw new TypeError("WebDAV local edit guard requires an IndexedDB database.");
  }
  if (typeof work !== "function") {
    throw new TypeError("WebDAV local edit guard requires an edit callback.");
  }
  if (options.signal !== undefined && options.signal !== null
    && typeof options.signal.aborted !== "boolean") {
    throw new TypeError("WebDAV local edit guard signal must be an AbortSignal.");
  }
  let listId = options.listId;
  if (listId !== undefined) {
    if (typeof listId !== "string" || !listId) {
      throw new TypeError("WebDAV local edit guard list id must be a non-empty string.");
    }
  } else if (typeof options.taskId === "string" && options.taskId) {
    listId = await runTransaction(db, ["tasks"], "readonly", async (tx) => {
      const task = await request(tx.objectStore("tasks").get(options.taskId));
      return typeof task?.list === "string" && task.list ? task.list : null;
    });
    if (!listId) return work();
  } else {
    throw new TypeError("WebDAV local edit guard requires a listId or taskId.");
  }

  const binding = await loadWebdavBinding(db, listId);
  if (!binding) return work();

  const identityOf = (row) => {
    let endpoint;
    try { endpoint = canonicalEndpoint(row.endpoint); } catch {
      fail("invalid-binding", "Stored WebDAV binding endpoint is malformed.");
    }
    if (endpoint !== row.endpoint) {
      fail("invalid-binding", "Stored WebDAV binding endpoint is not canonical.");
    }
    if (typeof row.vaultId !== "string" || !row.vaultId || row.vaultId.length > 128
      || CONTROL_RE.test(row.vaultId)) {
      fail("invalid-binding", "Stored WebDAV binding vault identifier is malformed.");
    }
    const account = hasOwn(row, "account") ? accountValue(row.account) : "";
    return { endpoint, vaultId: row.vaultId, account };
  };
  const expected = identityOf(binding);
  const locks = globalThis.navigator?.locks;
  if (!locks || typeof locks.request !== "function") {
    fail("locks-unavailable",
      "Exclusive Web Locks are unavailable; the bound WebDAV edit was not started.");
  }
  if (options.signal?.aborted) fail("aborted", "WebDAV local edit was cancelled.");
  const { withVaultLock, webdavLockIdentity } = await import("./webdav-run.mjs");
  const vaultIdentity = webdavLockIdentity(expected.endpoint, expected.vaultId);
  // Two local editors on the same vault must serialize instead of racing on
  // the shared vault try-lock. This short queue lock is held only around the
  // local edit transaction; the shared vault lock is still acquired with
  // ifAvailable so an active migration/rotation/sync in another tab fails
  // closed with locks-busy rather than waiting.
  const queueOptions = { mode: "exclusive" };
  if (options.signal) queueOptions.signal = options.signal;
  let result;
  try {
    result = await locks.request(`lists-webdav-local-edit:${vaultIdentity}`, queueOptions, async () => {
      if (options.signal?.aborted) fail("aborted", "WebDAV local edit was cancelled.");
      return await withVaultLock(vaultIdentity, options.signal, async () => {
        const current = await loadWebdavBinding(db, listId);
        if (!current) return work();
        const actual = identityOf(current);
        if (actual.endpoint !== expected.endpoint || actual.vaultId !== expected.vaultId
          || actual.account !== expected.account) {
          fail("concurrent-change", "WebDAV binding identity changed while acquiring the local edit lock; no local edit was made.");
        }
        let progress;
        try {
          const { readWebdavMigrationProgress } = await import("./webdav-migration.mjs");
          progress = await readWebdavMigrationProgress({ endpoint: expected.endpoint });
        } catch (error) {
          fail(error?.code || "progress-unavailable",
            error?.message || "Could not read WebDAV migration progress; no local edit was made.");
        }
        if (progress?.incomplete) {
          fail("migration-pending",
            "Finish or resume the staged WebDAV migration or rotation before editing a bound WebDAV list.");
        }
        return work();
      });
    });
  } catch (error) {
    if (error?.name === "AbortError") fail("aborted", "WebDAV local edit was cancelled.");
    if (error?.code === "locks-busy") {
      fail("locks-busy",
        "Another WebDAV migration, rotation or sync is already running for this vault. Wait for it to finish and retry; no local edit was made.");
    }
    if (error?.code === "locks-unavailable") {
      fail("locks-unavailable",
        "Exclusive Web Locks are unavailable; the bound WebDAV edit was not started.");
    }
    throw error;
  }
  return result;
}

// Append one edit's changed title/notes registers and advance clock/seq inside
// the caller's task transaction. No writes when the task is unbound, has no
// sidecar, or title/notes did not change. `options.now` is the local epoch ms
// (defaults to Date.now()) and `options.observedStamp` may supply one more
// observed remote stamp.
export async function recordWebdavEdit(tx, previous, next, options = {}) {
  if (!isPlainObject(options)) throw new TypeError("WebDAV edit options must be a plain object.");
  assertOptions(options, new Set(["now", "observedStamp"]), "edit");
  if (!isPlainObject(next) || !isPlainObject(previous)) return null;
  const taskId = next.id;
  const listId = next.list ?? previous.list;
  if (typeof taskId !== "string" || !taskId || typeof listId !== "string" || !listId) return null;

  const binding = await request(tx.objectStore(BINDINGS).get(listId));
  if (!binding) return null;
  const bindingFormat = binding.format === undefined ? 2 : binding.format;
  if (bindingFormat !== 2 && bindingFormat !== 4) {
    fail("invalid-binding", "Stored WebDAV binding has an unsupported vault format.");
  }
  let bindingFingerprint = null;
  if (bindingFormat === 4) {
    if (!(binding.vaultHeader instanceof Uint8Array)
      || typeof binding.headerFingerprint !== "string" || !HEX64.test(binding.headerFingerprint)) {
      fail("invalid-binding", "Stored format-4 WebDAV binding has no valid header fingerprint.");
    }
    bindingFingerprint = binding.headerFingerprint;
  }
  const sidecar = await request(tx.objectStore(TASKS).get(taskId));
  if (!sidecar || sidecar.listId !== listId || sidecar.taskId !== taskId) return null;
  if (typeof sidecar.remoteId !== "string" || !sidecar.remoteId) {
    fail("malformed-sidecar", "WebDAV task sidecar has no remote id.");
  }
  if (sidecar.inactive === true) {
    fail("inactive-task", "WebDAV task is inactive in the bound list and cannot be edited.", {
      taskId,
      remoteId: sidecar.remoteId,
    });
  }

  const changes = {};
  if (typeof next.title === "string" && next.title !== previous.title) changes.title = next.title;
  if (typeof next.notes === "string" && next.notes !== previous.notes) changes.notes = next.notes;
  if (!Object.keys(changes).length) return null;

  const remoteTask = sidecar.remoteTask;
  if (!isPlainObject(remoteTask) || remoteTask.eligible !== true
    || !Array.isArray(remoteTask.reasons) || remoteTask.reasons.length
    || remoteTask.remoteId !== sidecar.remoteId) {
    fail("ineligible-task", "Stored WebDAV task is not eligible for title/notes writes.");
  }
  const snapshotTask = {
    ...cloneJson(remoteTask),
    title: typeof previous.title === "string" ? previous.title : remoteTask.title,
    notes: normalizeNotes(typeof previous.notes === "string" ? previous.notes : (remoteTask.notes ?? "")),
  };
  let plan;
  try {
    plan = planWebdavTaskWrite({
      list: cloneJson(binding.remoteList),
      tasks: [snapshotTask],
      skipped: [],
      maxStamp: binding.maxStamp ?? null,
    }, sidecar.remoteId, changes);
  } catch (error) {
    if (error?.name === "WebdavMapError") {
      fail(error.code, error.message, { field: error.field, reasons: error.reasons, cause: error });
    }
    throw error;
  }
  if (!plan.changed) return null;

  const clock = {
    ms: Number.isInteger(binding.hlc?.ms) ? binding.hlc.ms : 0,
    counter: Number.isInteger(binding.hlc?.counter) ? binding.hlc.counter : 0,
  };
  observe(clock, binding.maxStamp);
  observeRegisters(clock, binding.remoteList?.registers);
  observeRegisters(clock, remoteTask.registers);
  observe(clock, options.observedStamp);
  const now = options.now === undefined ? Date.now() : options.now;

  const nextSeq = Number(binding.seq) + 1;
  if (!Number.isInteger(nextSeq) || nextSeq < 1 || nextSeq > MAX_SEQUENCE) {
    fail("sequence-exhausted", "WebDAV log sequence is exhausted.");
  }
  const path = `lists/log/${binding.device}-${String(nextSeq).padStart(10, "0")}.jsonl`;

  const encodedChanges = [];
  for (const item of plan.changes) {
    const value = wellFormed(item.value, item.field);
    const stamp = tick(clock, now, binding.device);
    encodedChanges.push({
      id: sidecar.remoteId,
      field: item.field,
      value,
      stamp,
    });
  }
  const bytes = encodeBatch(binding, nextSeq, encodedChanges);
  // Reject before persisting binding clock/seq or the outbox record: a batch
  // over the transport cap could never be appended, so it must not consume a
  // sequence or block newer pending batches. The caller aborts its task tx.
  if (bytes.byteLength > MAX_WEBDAV_BATCH_BYTES) {
    fail("batch-too-large", "WebDAV batch exceeds the 1 MiB transport byte limit.", {
      byteLength: bytes.byteLength,
      limit: MAX_WEBDAV_BATCH_BYTES,
    });
  }
  const record = {
    path,
    listId,
    device: binding.device,
    seq: nextSeq,
    count: encodedChanges.length,
    bytes,
  };
  if (bindingFormat === 4) {
    record.format = 4;
    record.headerFingerprint = bindingFingerprint;
  }
  const updatedBinding = {
    ...binding,
    seq: nextSeq,
    hlc: { ms: clock.ms, counter: clock.counter },
  };
  await request(tx.objectStore(BINDINGS).put(updatedBinding));
  try {
    await request(tx.objectStore(OUTBOX).add(record));
  } catch (error) {
    if (error?.name === "ConstraintError") {
      fail("duplicate-batch", "WebDAV outbox path already exists; refusing overwrite.");
    }
    throw error;
  }
  return record;
}

export async function listPendingWebdavBatches(db, listId) {
  if (typeof listId !== "string" || !listId) throw new TypeError("WebDAV list id is required.");
  return runTransaction(db, [OUTBOX, ACKS], "readonly", async (tx) => {
    const records = await request(tx.objectStore(OUTBOX).index("listId").getAll(listId));
    const acks = await request(tx.objectStore(ACKS).index("listId").getAll(listId));
    const acked = new Set(acks.map((entry) => entry.path));
    return records
      .filter((record) => !acked.has(record.path))
      .sort((left, right) => left.seq - right.seq || (left.path < right.path ? -1 : 1));
  });
}

export async function getOldestPendingWebdavBatch(db, listId) {
  const pending = await listPendingWebdavBatches(db, listId);
  return pending[0] ?? null;
}

// Persist the exact sealed wire bytes for one pending format-4 batch before
// any PUT, atomically and only once. The binding header fingerprint, plaintext
// bytes and path/identity are rechecked inside the transaction. A retry that
// already sees stored wire bytes must present identical bytes; any different
// ciphertext (or changed header/key/format) is refused without overwriting.
export async function persistWebdavBatchWire(db, options) {
  assertOptions(options, new Set(["listId", "path", "device", "seq", "bytes", "wireBytes", "headerFingerprint"]), "wire");
  const { listId, path, device, seq, bytes, wireBytes, headerFingerprint } = options;
  if (typeof listId !== "string" || !listId) throw new TypeError("WebDAV list id is required.");
  checkedDevice(device);
  if (!Number.isInteger(seq) || seq < 1 || seq > MAX_SEQUENCE) {
    throw new TypeError("WebDAV batch seq is invalid.");
  }
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength) {
    throw new TypeError("WebDAV batch plaintext bytes are required.");
  }
  if (!(wireBytes instanceof Uint8Array) || wireBytes.byteLength !== sealedWireLength(bytes.byteLength)) {
    throw new TypeError("WebDAV batch wire bytes have the wrong sealed length.");
  }
  if (typeof headerFingerprint !== "string" || !HEX64.test(headerFingerprint)) {
    throw new TypeError("WebDAV batch header fingerprint is required.");
  }
  const expectedPath = `lists/log/${device}-${String(seq).padStart(10, "0")}.jsonl`;
  if (path !== expectedPath) return { ok: false, reason: "identity-mismatch", newlyPersisted: false, wireBytes: null };
  // Snapshot both byte sequences before any IndexedDB await.
  const expectedBytes = new Uint8Array(bytes);
  const expectedWire = new Uint8Array(wireBytes);
  return runTransaction(db, [BINDINGS, OUTBOX], "readwrite", async (tx) => {
    const binding = await request(tx.objectStore(BINDINGS).get(listId));
    if (!binding) return { ok: false, reason: "binding-missing", newlyPersisted: false, wireBytes: null };
    if (binding.format !== 4) return { ok: false, reason: "format-mismatch", newlyPersisted: false, wireBytes: null };
    if (binding.device !== device) return { ok: false, reason: "identity-mismatch", newlyPersisted: false, wireBytes: null };
    if (binding.headerFingerprint !== headerFingerprint) {
      return { ok: false, reason: "header-changed", newlyPersisted: false, wireBytes: null };
    }
    const outbox = tx.objectStore(OUTBOX);
    const record = await request(outbox.get(path));
    if (!record) return { ok: false, reason: "missing", newlyPersisted: false, wireBytes: null };
    if (record.listId !== listId || record.device !== device || record.seq !== seq
      || record.path !== path || !(record.bytes instanceof Uint8Array)
      || record.bytes.byteLength !== expectedBytes.byteLength) {
      return { ok: false, reason: "identity-mismatch", newlyPersisted: false, wireBytes: null };
    }
    for (let index = 0; index < expectedBytes.byteLength; index += 1) {
      if (record.bytes[index] !== expectedBytes[index]) {
        return { ok: false, reason: "identity-mismatch", newlyPersisted: false, wireBytes: null };
      }
    }
    if (record.format !== 4) return { ok: false, reason: "format-mismatch", newlyPersisted: false, wireBytes: null };
    if (record.headerFingerprint !== headerFingerprint) {
      return { ok: false, reason: "header-changed", newlyPersisted: false, wireBytes: null };
    }
    if (record.wireBytes !== undefined) {
      if (!(record.wireBytes instanceof Uint8Array)
        || record.wireBytes.byteLength !== expectedWire.byteLength) {
        return { ok: false, reason: "wire-mismatch", newlyPersisted: false, wireBytes: null };
      }
      for (let index = 0; index < expectedWire.byteLength; index += 1) {
        if (record.wireBytes[index] !== expectedWire[index]) {
          return { ok: false, reason: "wire-mismatch", newlyPersisted: false, wireBytes: null };
        }
      }
      return {
        ok: true, reason: null, newlyPersisted: false, wireBytes: new Uint8Array(record.wireBytes),
      };
    }
    await request(outbox.put({ ...record, wireBytes: expectedWire }));
    return { ok: true, reason: null, newlyPersisted: true, wireBytes: new Uint8Array(expectedWire) };
  });
}

// Acknowledge only the exact immutable outbox record after a verified append.
// Wrong bytes/path/device/seq return acknowledged:false without writing.
export async function acknowledgeWebdavBatch(db, options) {
  assertOptions(options, new Set(["listId", "path", "device", "seq", "bytes"]), "ack");
  const { listId, path, device, seq, bytes } = options;
  if (typeof listId !== "string" || !listId) throw new TypeError("WebDAV list id is required.");
  checkedDevice(device);
  if (!Number.isInteger(seq) || seq < 1 || seq > MAX_SEQUENCE) {
    throw new TypeError("WebDAV batch seq is invalid.");
  }
  if (!(bytes instanceof Uint8Array)) throw new TypeError("WebDAV batch bytes are required.");
  // Snapshot the caller's bytes synchronously before any IndexedDB await so a
  // later mutation of the same buffer cannot alter the comparison or the ack.
  const expectedBytes = new Uint8Array(bytes);
  const expectedPath = `lists/log/${device}-${String(seq).padStart(10, "0")}.jsonl`;
  if (path !== expectedPath) {
    return { acknowledged: false, reason: "identity-mismatch", path };
  }
  return runTransaction(db, [BINDINGS, OUTBOX, ACKS], "readwrite", async (tx) => {
    const binding = await request(tx.objectStore(BINDINGS).get(listId));
    if (!binding) return { acknowledged: false, reason: "binding-missing", path };
    if (binding.device !== device) {
      return { acknowledged: false, reason: "identity-mismatch", path };
    }
    const bindingFormat = binding.format === undefined ? 2 : binding.format;
    if (bindingFormat !== 2 && bindingFormat !== 4) {
      return { acknowledged: false, reason: "identity-mismatch", path };
    }
    const record = await request(tx.objectStore(OUTBOX).get(path));
    if (!record) return { acknowledged: false, reason: "missing", path };
    const storedBytes = record.bytes instanceof Uint8Array ? record.bytes : null;
    if (record.path !== path || record.listId !== listId || record.device !== device
      || record.seq !== seq || !storedBytes || storedBytes.byteLength !== expectedBytes.byteLength) {
      return { acknowledged: false, reason: "identity-mismatch", path };
    }
    if (bindingFormat === 4) {
      if (record.format !== 4 || record.headerFingerprint !== binding.headerFingerprint
        || !(record.wireBytes instanceof Uint8Array) || !record.wireBytes.byteLength) {
        return { acknowledged: false, reason: "identity-mismatch", path };
      }
    } else if ((record.format !== undefined && record.format !== 2) || record.wireBytes !== undefined) {
      return { acknowledged: false, reason: "identity-mismatch", path };
    }
    for (let i = 0; i < storedBytes.byteLength; i += 1) {
      if (storedBytes[i] !== expectedBytes[i]) {
        return { acknowledged: false, reason: "identity-mismatch", path };
      }
    }
    const acks = tx.objectStore(ACKS);
    const existing = await request(acks.get(path));
    if (existing) {
      if (existing.listId !== listId || existing.device !== device || existing.seq !== seq) {
        return { acknowledged: false, reason: "identity-mismatch", path };
      }
      return { acknowledged: true, newlyAcked: false, path };
    }
    await request(acks.put({
      path, listId, device, seq, byteLength: storedBytes.byteLength,
    }));
    return { acknowledged: true, newlyAcked: true, path };
  });
}

// Read the complete re-pin comparison snapshot for one bound list in one
// readonly transaction: the exact binding plus every outbox and ACK row.
export async function loadWebdavBindingRepinState(db, listId) {
  if (typeof listId !== "string" || !listId) throw new TypeError("WebDAV list id is required.");
  return runTransaction(db, [BINDINGS, OUTBOX, ACKS], "readonly", async (tx) => {
    const binding = await request(tx.objectStore(BINDINGS).get(listId));
    if (!binding) return null;
    const outbox = repinRowsByPath(await request(tx.objectStore(OUTBOX).index("listId").getAll(listId)));
    const acks = repinRowsByPath(await request(tx.objectStore(ACKS).index("listId").getAll(listId)));
    return { binding, outbox, acks };
  });
}

function validateRepinOutboxRow(record, listId, fingerprint, mergedSeq) {
  if (!isPlainObject(record) || record.listId !== listId
    || typeof record.device !== "string" || !DEVICE_RE.test(record.device)
    || !Number.isSafeInteger(record.seq) || record.seq < 1 || record.seq > MAX_SEQUENCE
    || typeof record.path !== "string"
    || record.path !== `lists/log/${record.device}-${String(record.seq).padStart(10, "0")}.jsonl`
    || !(record.bytes instanceof Uint8Array) || !record.bytes.byteLength) {
    fail("invalid-outbox", "Staged outbox batch is not eligible for a safe binding re-pin.");
  }
  if (record.format === 4) {
    if (record.headerFingerprint !== fingerprint) {
      fail("invalid-outbox", "Staged format-4 outbox batch fingerprint does not match the binding being replaced.");
    }
    if (record.wireBytes !== undefined) {
      if (!(record.wireBytes instanceof Uint8Array) || !record.wireBytes.byteLength
        || record.wireBytes.byteLength !== sealedWireLength(record.bytes.byteLength)) {
        fail("invalid-outbox", "Staged format-4 outbox wire bytes are malformed.");
      }
    }
    return "format4";
  }
  if (record.format === undefined || record.format === 2) {
    if (record.seq > mergedSeq) {
      fail("invalid-outbox", "Unmerged plaintext outbox batch cannot remain in a format-4 binding.");
    }
    if (record.headerFingerprint !== undefined || record.wireBytes !== undefined) {
      fail("invalid-outbox", "Historical plaintext outbox batch has unexpected encrypted fields.");
    }
    return "history2";
  }
  fail("invalid-outbox", "Staged outbox batch has an unsupported format.");
}

// Atomically compare the complete binding/outbox/ACK snapshot verified by the
// caller and, only if every row still matches, re-pin the binding header and
// every applicable format-4 fingerprint in one IndexedDB transaction. Staged
// plaintext and wire bytes are written back byte-for-byte unchanged. A strictly
// validated acknowledged+merged historical format-2 subset (seq <= mergedSeq,
// ACK confirms exact provenance, no encrypted claims or wire) is left unchanged,
// including its ACK receipts. ACK rows gain the new fingerprint only when they
// already carry a fingerprint field for an active format-4 batch.
export async function commitWebdavBindingRepin(db, options) {
  assertOptions(options, new Set([
    "listId", "endpoint", "vaultId", "account",
    "fromVaultHeader", "fromHeaderFingerprint",
    "toVaultHeader", "toHeaderFingerprint",
    "binding", "outbox", "acks",
  ]), "repin");
  const {
    listId, endpoint, vaultId, account,
    fromVaultHeader, fromHeaderFingerprint,
    toVaultHeader, toHeaderFingerprint,
    binding: expectedBinding, outbox: expectedOutbox, acks: expectedAcks,
  } = options;
  if (typeof listId !== "string" || !listId) throw new TypeError("WebDAV list id is required.");
  const canonical = canonicalEndpoint(endpoint);
  if (typeof vaultId !== "string" || !vaultId) throw new TypeError("WebDAV vault id is required.");
  const accountId = accountValue(account);
  if (!(fromVaultHeader instanceof Uint8Array) || !(toVaultHeader instanceof Uint8Array)) {
    throw new TypeError("WebDAV re-pin requires exact old and new vault header bytes.");
  }
  if (typeof fromHeaderFingerprint !== "string" || !HEX64.test(fromHeaderFingerprint)
    || typeof toHeaderFingerprint !== "string" || !HEX64.test(toHeaderFingerprint)) {
    throw new TypeError("WebDAV re-pin header fingerprints must be 64 lowercase hex digits.");
  }
  let fromParsed;
  let toParsed;
  try { fromParsed = parseWebdavVaultHeader(fromVaultHeader); } catch {
    fail("invalid-repin", "WebDAV old re-pin vault header is malformed.");
  }
  try { toParsed = parseWebdavVaultHeader(toVaultHeader); } catch {
    fail("invalid-repin", "WebDAV new re-pin vault header is malformed.");
  }
  if (fromParsed.format !== 4 || toParsed.format !== 4
    || fromParsed.id !== vaultId || toParsed.id !== vaultId) {
    fail("invalid-repin", "WebDAV re-pin only accepts format-4 headers for the same vault.");
  }
  if (!isPlainObject(expectedBinding) || expectedBinding.listId !== listId
    || expectedBinding.endpoint !== canonical || expectedBinding.vaultId !== vaultId
    || !hasOwn(expectedBinding, "account") || expectedBinding.account !== accountId
    || expectedBinding.format !== 4 || expectedBinding.headerFingerprint !== fromHeaderFingerprint
    || !(expectedBinding.vaultHeader instanceof Uint8Array)
    || !repinValueEqual(expectedBinding.vaultHeader, fromVaultHeader)) {
    fail("invalid-repin", "Expected WebDAV binding snapshot is not the old pin being replaced.");
  }
  let mergedSeq = 0;
  if (expectedBinding.mergedSeq !== undefined) {
    if (!Number.isSafeInteger(expectedBinding.mergedSeq) || expectedBinding.mergedSeq < 0) {
      fail("invalid-repin", "Expected WebDAV binding merged sequence is malformed.");
    }
    mergedSeq = expectedBinding.mergedSeq;
  }
  if (Number.isSafeInteger(expectedBinding.seq) && mergedSeq > expectedBinding.seq) {
    fail("invalid-repin", "Expected WebDAV binding merged sequence exceeds its sequence.");
  }
  if (!Array.isArray(expectedOutbox) || !Array.isArray(expectedAcks)) {
    throw new TypeError("WebDAV re-pin requires expected outbox and ACK row snapshots.");
  }
  const snapshotBinding = cloneRepinValue(expectedBinding);
  const snapshotOutbox = repinRowsByPath(expectedOutbox.map(cloneRepinValue));
  const snapshotAcks = repinRowsByPath(expectedAcks.map(cloneRepinValue));
  const outboxByPath = new Map();
  for (const record of snapshotOutbox) {
    const kind = validateRepinOutboxRow(record, listId, fromHeaderFingerprint, mergedSeq);
    if (outboxByPath.has(record.path)) {
      fail("invalid-outbox", "Staged outbox paths must be unique.");
    }
    outboxByPath.set(record.path, { record, kind });
  }
  const ackPaths = new Set();
  for (const ack of snapshotAcks) {
    if (!isPlainObject(ack) || ack.listId !== listId
      || typeof ack.path !== "string" || !ack.path
      || typeof ack.device !== "string" || !DEVICE_RE.test(ack.device)
      || !Number.isSafeInteger(ack.seq) || ack.seq < 1 || ack.seq > MAX_SEQUENCE
      || !Number.isSafeInteger(ack.byteLength) || ack.byteLength < 1
      || ackPaths.has(ack.path)) {
      fail("invalid-ack", "WebDAV ACK snapshot is malformed.");
    }
    ackPaths.add(ack.path);
    const entry = outboxByPath.get(ack.path);
    const record = entry?.record;
    if (!record || record.device !== ack.device || record.seq !== ack.seq
      || record.bytes.byteLength !== ack.byteLength) {
      fail("ack-mismatch", "WebDAV ACK snapshot does not match its immutable outbox batch.");
    }
    if (entry.kind === "history2") {
      if (ack.format !== undefined || ack.headerFingerprint !== undefined || ack.wireBytes !== undefined) {
        fail("header-changed", "Historical plaintext ACK snapshot has unexpected encrypted fields.");
      }
    } else if (hasOwn(ack, "headerFingerprint")) {
      if (typeof ack.headerFingerprint !== "string" || ack.headerFingerprint !== fromHeaderFingerprint) {
        fail("header-changed", "WebDAV ACK encryption header does not match the binding being replaced.");
      }
    }
  }
  for (const [path, entry] of outboxByPath) {
    if (entry.kind === "history2" && !ackPaths.has(path)) {
      fail("ack-mismatch", "Historical plaintext outbox batch has no matching ACK receipt; refusing to re-pin.");
    }
  }
  const oldHeader = new Uint8Array(fromVaultHeader);
  const newHeader = new Uint8Array(toVaultHeader);

  return runTransaction(db, [BINDINGS, OUTBOX, ACKS], "readwrite", async (tx) => {
    const bindingStore = tx.objectStore(BINDINGS);
    const outboxStore = tx.objectStore(OUTBOX);
    const ackStore = tx.objectStore(ACKS);
    const currentBinding = await request(bindingStore.get(listId));
    if (!isPlainObject(currentBinding)) {
      return {
        ok: false, reason: "binding-missing", applied: false,
        outboxUpdated: 0, acksUpdated: 0,
        fromFingerprint: fromHeaderFingerprint, toFingerprint: toHeaderFingerprint,
      };
    }
    const currentOutbox = repinRowsByPath(await request(outboxStore.index("listId").getAll(listId)));
    const currentAcks = repinRowsByPath(await request(ackStore.index("listId").getAll(listId)));
    if (!repinValueEqual(currentBinding, snapshotBinding)
      || !repinValueEqual(currentOutbox, snapshotOutbox)
      || !repinValueEqual(currentAcks, snapshotAcks)) {
      return {
        ok: false, reason: "concurrent-change", applied: false,
        outboxUpdated: 0, acksUpdated: 0,
        fromFingerprint: fromHeaderFingerprint, toFingerprint: toHeaderFingerprint,
      };
    }
    const unchangedHeader = toHeaderFingerprint === fromHeaderFingerprint
      && repinValueEqual(oldHeader, newHeader);
    if (unchangedHeader) {
      return {
        ok: true, reason: null, applied: false,
        outboxUpdated: 0, acksUpdated: 0,
        fromFingerprint: fromHeaderFingerprint, toFingerprint: toHeaderFingerprint,
      };
    }
    let outboxUpdated = 0;
    let acksUpdated = 0;
    if (toHeaderFingerprint !== fromHeaderFingerprint) {
      for (const record of snapshotOutbox) {
        if (outboxByPath.get(record.path)?.kind !== "format4") continue;
        await request(outboxStore.put({ ...record, headerFingerprint: toHeaderFingerprint }));
        outboxUpdated += 1;
      }
      for (const ack of snapshotAcks) {
        if (!hasOwn(ack, "headerFingerprint")) continue;
        if (outboxByPath.get(ack.path)?.kind !== "format4") continue;
        await request(ackStore.put({ ...ack, headerFingerprint: toHeaderFingerprint }));
        acksUpdated += 1;
      }
    }
    const nextBinding = {
      ...currentBinding,
      vaultHeader: newHeader,
      headerFingerprint: toHeaderFingerprint,
    };
    await request(bindingStore.put(nextBinding));
    return {
      ok: true, reason: null, applied: true,
      outboxUpdated, acksUpdated,
      fromFingerprint: fromHeaderFingerprint, toFingerprint: toHeaderFingerprint,
    };
  });
}
