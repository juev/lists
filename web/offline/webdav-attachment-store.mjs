// Durable local copies of explicitly downloaded WebDAV attachments (WW5/WW8).
//
// Records contain no passwords, authorization headers, remote URLs, vault
// passphrases, wrapped keys or other credentials. Persistence is partitioned by
// vault id, the exact SHA-256 of the pinned `lists/vault.json` header bytes
// (format-2 or format-4; only its digest is stored), and the validated native
// attachment metadata (id, sha256, size). A record is committed only after
// `downloadWebdavAttachment` reports a completed download whose bytes, byte
// count and SHA-256 match the metadata. Stored bytes are re-verified on load.
//
// Version-4 store (createWebdavAttachmentStores is idempotent):
//   webdavAttachments, keyPath key:
//     {key, vaultId, vaultHeaderSha256, listRemoteId, attachmentId, taskId,
//      taskTitle, name, mime, size, sha256, bytes: Uint8Array}
// `key` joins the vault id, header digest, attachment id, sha256 and size with
// NUL bytes. `mime` is always the fixed inert "application/octet-stream"; the
// remote attachment MIME is never stored or used for a local copy.
//
// Browser memory is bounded by a documented 32 MiB per-attachment limit:
// WebCrypto only hashes whole buffers and IndexedDB clones stored values.
// Listing uses a key-only cursor to find matching primary keys without reading
// blob values, then reads and re-verifies one record at a time (fail-closed:
// missing, truncated or corrupted copies are omitted instead of reported as
// verified). The schema stays the single existing store and works without a
// migration of other stores.
export const WEBDAV_ATTACHMENT_STORES = ["webdavAttachments"];
const [ATTACHMENTS] = WEBDAV_ATTACHMENT_STORES;
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

export class WebdavAttachmentStoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "WebdavAttachmentStoreError";
    this.code = code;
    this.details = details;
  }
}

const fail = (code, message, details) => {
  throw new WebdavAttachmentStoreError(code, message, details);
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

const abortedError = () => new WebdavAttachmentStoreError(
  "aborted",
  "WebDAV attachment operation was cancelled.",
);

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortedError();
}

function validateSignal(signal) {
  if (signal === undefined || signal === null) return null;
  if (typeof signal !== "object" || typeof signal.aborted !== "boolean") {
    fail("invalid-options", "Attachment signal must be an AbortSignal.");
  }
  return signal;
}

async function runTransaction(db, mode, work, signal) {
  throwIfAborted(signal);
  const tx = db.transaction([ATTACHMENTS], mode);
  const done = txDone(tx);
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    try { tx.abort(); } catch { /* already settled */ }
  };
  const canListen = signal && typeof signal.addEventListener === "function";
  if (canListen) {
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  }
  try {
    throwIfAborted(signal);
    const result = await work(tx.objectStore(ATTACHMENTS));
    // Abort an in-flight transaction before it can auto-commit its writes.
    if (aborted || signal?.aborted) throw abortedError();
    await done;
    return result;
  } catch (error) {
    try { tx.abort(); } catch { /* already settled */ }
    await done.catch(() => {});
    if (aborted || signal?.aborted) throw abortedError();
    throw error;
  } finally {
    if (canListen) signal.removeEventListener("abort", onAbort);
  }
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_VAULT_BYTES = 512;
const utf8 = new TextEncoder();
const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function wellFormed(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

const idOk = (value) => typeof value === "string" && value.length > 0
  && wellFormed(value) && !CONTROL_RE.test(value) && utf8.encode(value).byteLength <= 200;

function validateVault(vaultId, vaultHeader) {
  if (!idOk(vaultId) || vaultId.length > 128) {
    fail("invalid-vault-id", "A validated native vault identifier is required.");
  }
  let bytes;
  if (typeof vaultHeader === "string") bytes = utf8.encode(vaultHeader);
  else if (vaultHeader instanceof Uint8Array) bytes = new Uint8Array(vaultHeader);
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
    fail("unsupported-vault", "Only format-2 and format-4 WebDAV vaults are supported.");
  }
  if (typeof value.vault !== "string" || !value.vault || value.vault.length > 128
    || CONTROL_RE.test(value.vault)) {
    fail("malformed-vault", "WebDAV vault identifier is malformed.");
  }
  if (value.format === 4) {
    // Only the public wrapped-key fields are validated here. Their exact header
    // digest partitions local records; no key material is copied into a record.
    for (const field of ["salt", "nonce", "key"]) {
      if (typeof value[field] !== "string" || !value[field]) {
        fail("malformed-vault", "Encrypted WebDAV vault header is missing its wrapped key.");
      }
    }
  }
  if (value.vault !== vaultId) {
    fail("vault-mismatch", "WebDAV vault header does not match the selected vault.");
  }
  return bytes;
}

function validateListId(listRemoteId) {
  if (!idOk(listRemoteId)) {
    fail("invalid-list-id", "A validated native list identifier is required.");
  }
  return listRemoteId;
}

function validateAttachment(input) {
  if (!isPlainObject(input)) fail("invalid-attachment", "Attachment metadata must be a plain object.");
  const { id, taskId, taskTitle, name, mime, size, sha256 } = input;
  if (!idOk(id)) fail("invalid-attachment", "Attachment id is malformed.");
  if (typeof name !== "string" || !wellFormed(name) || CONTROL_RE.test(name) || !name.trim()) {
    fail("invalid-attachment", "Attachment name is malformed.");
  }
  if (typeof mime !== "string" || !wellFormed(mime) || CONTROL_RE.test(mime) || !mime.trim()) {
    fail("invalid-attachment", "Attachment MIME metadata is malformed.");
  }
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_ATTACHMENT_BYTES) {
    fail("invalid-attachment", "Attachment size is malformed or over the 32 MiB browser limit.");
  }
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
    fail("invalid-attachment", "Attachment SHA-256 metadata is malformed.");
  }
  if (taskId !== undefined && taskId !== null && !idOk(taskId)) {
    fail("invalid-attachment", "Attachment task id is malformed.");
  }
  if (taskTitle !== undefined && taskTitle !== null
    && (typeof taskTitle !== "string" || !wellFormed(taskTitle) || CONTROL_RE.test(taskTitle))) {
    fail("invalid-attachment", "Attachment task title is malformed.");
  }
  return {
    id,
    taskId: taskId ?? null,
    taskTitle: taskTitle ?? null,
    name,
    mime,
    size,
    sha256,
  };
}

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") {
    fail("crypto-unavailable", "Attachment verification needs WebCrypto in a secure context.");
  }
  let digest;
  try { digest = new Uint8Array(await subtle.digest("SHA-256", bytes)); }
  catch (error) {
    fail("hash-failed", "Attachment SHA-256 could not be computed.", { causeName: error?.name });
  }
  if (digest.byteLength !== 32) fail("hash-failed", "Attachment SHA-256 digest is malformed.");
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function partitionKey(vaultId, vaultHeaderSha256, attachment) {
  return `${vaultId}\u0000${vaultHeaderSha256}\u0000${attachment.id}\u0000`
    + `${attachment.sha256}\u0000${attachment.size}`;
}

function summaryOf(record) {
  return {
    key: record.key,
    vaultId: record.vaultId,
    vaultHeaderSha256: record.vaultHeaderSha256,
    listRemoteId: record.listRemoteId,
    attachmentId: record.attachmentId,
    taskId: record.taskId,
    taskTitle: record.taskTitle,
    name: record.name,
    mime: record.mime,
    size: record.size,
    sha256: record.sha256,
  };
}

function validateRecord(record, withBytes) {
  if (!isPlainObject(record)
    || typeof record.key !== "string" || !record.key
    || !idOk(record.vaultId) || typeof record.vaultHeaderSha256 !== "string"
    || !SHA256_RE.test(record.vaultHeaderSha256)
    || !idOk(record.listRemoteId)
    || !idOk(record.attachmentId)
    || (record.taskId !== null && record.taskId !== undefined && !idOk(record.taskId))
    || (record.taskTitle !== null && record.taskTitle !== undefined
      && (typeof record.taskTitle !== "string" || !wellFormed(record.taskTitle)
        || CONTROL_RE.test(record.taskTitle)))
    || typeof record.name !== "string" || !wellFormed(record.name) || !record.name.trim()
    || typeof record.mime !== "string" || record.mime !== "application/octet-stream"
    || !Number.isSafeInteger(record.size) || record.size <= 0 || record.size > MAX_ATTACHMENT_BYTES
    || typeof record.sha256 !== "string" || !SHA256_RE.test(record.sha256)
    || (withBytes && (!(record.bytes instanceof Uint8Array) || record.bytes.byteLength !== record.size))) {
    fail("invalid-record", "Stored WebDAV attachment record is malformed.");
  }
  if (record.key !== partitionKey(record.vaultId, record.vaultHeaderSha256, {
    id: record.attachmentId, sha256: record.sha256, size: record.size,
  })) {
    fail("invalid-record", "Stored WebDAV attachment key does not match its partition metadata.");
  }
  return record;
}

// Idempotent version-4 schema. Existing version-1/2/3 stores and rows stay
// untouched; only the attachment store is added when absent.
export function createWebdavAttachmentStores(db) {
  if (!db.objectStoreNames.contains(ATTACHMENTS)) {
    const store = db.createObjectStore(ATTACHMENTS, { keyPath: "key" });
    store.createIndex("vaultList", ["vaultId", "vaultHeaderSha256", "listRemoteId"], { unique: false });
  }
  return db;
}

// Commit one completed, verified download. `options.result` must be the
// successful result of downloadWebdavAttachment for this exact metadata; its
// bytes are copied and hashed again before anything is written.
export async function commitWebdavAttachment(db, options) {
  if (!db || typeof db.transaction !== "function") {
    throw new TypeError("commitWebdavAttachment requires an IndexedDB database.");
  }
  if (!isPlainObject(options)) fail("invalid-options", "Attachment commit options must be a plain object.");
  const signal = validateSignal(options.signal);
  throwIfAborted(signal);
  const vaultBytes = validateVault(options.vaultId, options.vaultHeader);
  const listRemoteId = validateListId(options.listRemoteId);
  const attachment = validateAttachment(options.attachment);
  const result = options.result;
  if (!isPlainObject(result)
    || result.state !== "downloaded" || result.reason !== null
    || !(result.bytes instanceof Uint8Array)
    || result.verifiedBytes !== attachment.size
    || result.bytes.byteLength !== attachment.size
    || result.sha256 !== attachment.sha256
    || !(result.blob instanceof Blob)
    || result.blob.size !== attachment.size
    || result.blob.type !== "application/octet-stream") {
    fail("unverified-download", "Only a completed, verified inert download can be committed.");
  }
  throwIfAborted(signal);
  const snapshot = new Uint8Array(result.bytes);
  const digest = await sha256Hex(snapshot);
  // Recheck cancellation after the rehash/await, before any transaction exists.
  throwIfAborted(signal);
  if (digest !== attachment.sha256) {
    fail("hash-mismatch", "Downloaded bytes do not match the attachment SHA-256 metadata.");
  }
  const headerSha256 = await sha256Hex(vaultBytes);
  throwIfAborted(signal);
  const key = partitionKey(options.vaultId, headerSha256, attachment);
  const record = {
    key,
    vaultId: options.vaultId,
    vaultHeaderSha256: headerSha256,
    listRemoteId,
    attachmentId: attachment.id,
    taskId: attachment.taskId,
    taskTitle: attachment.taskTitle,
    name: attachment.name,
    // Store a fixed inert type only; the remote attachment MIME is never persisted
    // or reused when opening a local copy.
    mime: "application/octet-stream",
    size: attachment.size,
    sha256: attachment.sha256,
    bytes: snapshot,
  };
  return runTransaction(db, "readwrite", async (store) => {
    // Recheck both before and after issuing the put; an abort listener on the
    // active transaction rolls it back if cancellation lands while it is open.
    throwIfAborted(signal);
    const putRequest = store.put(record);
    throwIfAborted(signal);
    await request(putRequest);
    throwIfAborted(signal);
    return summaryOf(record);
  }, signal);
}

function collectMatchingKeys(store, filter, headerSha256, signal) {
  return new Promise((resolve, reject) => {
    const indexed = typeof store.indexNames?.contains === "function"
      && store.indexNames.contains("vaultList");
    const source = indexed ? store.index("vaultList") : store;
    const cursorRequest = source.openKeyCursor();
    const keys = [];
    cursorRequest.onerror = () => reject(cursorRequest.error || new Error("IndexedDB request failed."));
    cursorRequest.onsuccess = () => {
      try {
        throwIfAborted(signal);
        const cursor = cursorRequest.result;
        if (!cursor) {
          resolve(keys);
          return;
        }
        if (!indexed) {
          keys.push(cursor.primaryKey);
        } else {
          const [vaultId, header, listRemoteId] = cursor.key;
          if ((filter.vaultId === undefined || vaultId === filter.vaultId)
            && (headerSha256 === null || header === headerSha256)
            && (filter.listRemoteId === undefined || listRemoteId === filter.listRemoteId)) {
            keys.push(cursor.primaryKey);
          }
        }
        cursor.continue();
      } catch (error) {
        reject(error);
      }
    };
  });
}

// List inert metadata summaries. Optional filter keys: vaultId, vaultHeader,
// listRemoteId. Filtering by vaultHeader uses the exact header digest.
// `options.signal` cancels the bounded verification pass. Every returned row
// has been re-read and its exact byte count and SHA-256 re-verified; records
// whose bytes are missing, truncated or corrupted are omitted so unverified
// metadata can never be presented as a verified local copy.
export async function listWebdavAttachments(db, filter = {}, options = {}) {
  if (!db || typeof db.transaction !== "function") {
    throw new TypeError("listWebdavAttachments requires an IndexedDB database.");
  }
  if (!isPlainObject(filter)) fail("invalid-filter", "Attachment filter must be a plain object.");
  for (const key of Object.keys(filter)) {
    if (!["vaultId", "vaultHeader", "listRemoteId"].includes(key)) {
      fail("invalid-filter", `Unsupported attachment filter field: ${key}`);
    }
  }
  if (!isPlainObject(options)) fail("invalid-options", "Attachment list options must be a plain object.");
  for (const key of Object.keys(options)) {
    if (key !== "signal") fail("invalid-options", `Unsupported attachment list option: ${key}`);
  }
  const signal = validateSignal(options.signal);
  throwIfAborted(signal);
  if (filter.vaultId !== undefined && !idOk(filter.vaultId)) {
    fail("invalid-vault-id", "Attachment filter vault id is malformed.");
  }
  if (filter.listRemoteId !== undefined && !idOk(filter.listRemoteId)) {
    fail("invalid-list-id", "Attachment filter list id is malformed.");
  }
  let headerSha256 = null;
  if (filter.vaultHeader !== undefined) {
    const bytes = validateVault(filter.vaultId, filter.vaultHeader);
    headerSha256 = await sha256Hex(bytes);
    throwIfAborted(signal);
  }
  // Key-only cursor: no blob values are loaded during the selection pass.
  const keys = await runTransaction(db, "readonly",
    (store) => collectMatchingKeys(store, filter, headerSha256, signal), signal);
  const summaries = [];
  // Bounded pass: one stored blob is read, verified and released at a time.
  for (const key of keys) {
    throwIfAborted(signal);
    const row = await runTransaction(db, "readonly", (store) => request(store.get(key)), signal);
    if (row === undefined || row === null) continue;
    const checked = validateRecord(row, false);
    if (filter.vaultId !== undefined && checked.vaultId !== filter.vaultId) continue;
    if (headerSha256 !== null && checked.vaultHeaderSha256 !== headerSha256) continue;
    if (filter.listRemoteId !== undefined && checked.listRemoteId !== filter.listRemoteId) continue;
    if (!(row.bytes instanceof Uint8Array) || row.bytes.byteLength !== checked.size) continue;
    const digest = await sha256Hex(row.bytes);
    throwIfAborted(signal);
    if (digest !== checked.sha256) continue;
    summaries.push(summaryOf(checked));
  }
  summaries.sort((left, right) =>
    left.vaultId.localeCompare(right.vaultId)
    || left.listRemoteId.localeCompare(right.listRemoteId)
    || left.name.localeCompare(right.name)
    || left.attachmentId.localeCompare(right.attachmentId)
    || left.key.localeCompare(right.key));
  return summaries;
}

// Load one stored copy and re-verify its length and SHA-256 before returning
// bytes. Returns null when the key is not stored.
export async function loadWebdavAttachment(db, key) {
  if (!db || typeof db.transaction !== "function") {
    throw new TypeError("loadWebdavAttachment requires an IndexedDB database.");
  }
  if (typeof key !== "string" || !key || !wellFormed(key) || key.length > 1024
    || /[\u0001-\u001f\u007f]/.test(key)) {
    fail("invalid-key", "Stored WebDAV attachment key is malformed.");
  }
  const row = await runTransaction(db, "readonly", (store) => request(store.get(key)));
  if (row === undefined || row === null) return null;
  const checked = validateRecord(row, true);
  // IndexedDB already returns a fresh structured clone; hash and return that
  // single buffer instead of making another full-size copy.
  const bytes = checked.bytes;
  const digest = await sha256Hex(bytes);
  if (digest !== checked.sha256) {
    fail("corrupt-local", "Stored WebDAV attachment bytes do not match their SHA-256 metadata.");
  }
  return { ...summaryOf(checked), bytes };
}
