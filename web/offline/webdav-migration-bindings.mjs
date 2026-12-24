// Browser binding continuation for a format-2 -> format-4 WebDAV vault
// migration (WW9). This module is an isolated helper: it does not migrate the
// remote vault, rotate passphrases, read the network, or delete migration
// progress. Callers wire the two explicit hooks around migrateWebdavVault:
//
//   PRE  preflightWebdavMigrationBindings() before any migration write
//        (fresh or resumed, while the remote header is still format 2).
//   POST finalizeWebdavMigrationBindings() only after the migration has
//        verified the target header, cleaned up the old entries and read back
//        the final format-4 inventory, but before deleting durable migration
//        progress. It is idempotent so a crash after the local commit can
//        safely retry and then clear progress.
//
// PRE gates every local WebDAV queue in the database, not only the selected
// list: no pending outbox row and no acknowledged-but-not-merged batch may
// exist. Matching bindings must still pin the exact current format-2 source
// header, endpoint, account and vault id. A mismatch, malformed row or orphan
// receipt refuses the migration before any remote write.
//
// POST requires the source header, the target format-4 header, the target
// header fingerprint supplied by the trusted in-process migration hook (the
// unlocked format-4 context has it; this helper has no passphrase/key), an
// authenticated snapshot identity and the already parsed strict format-4
// inventory. The snapshot identity is the migration snapshot metadata
// {device, seq, covers, registerCount, snapshotStateSha} (a bare 64-hex
// snapshotStateSha is also accepted when the hook has already bound the
// inventory to the migration). The helper recomputes snapshotStateSha from the
// parsed inventory registers/covers, so an unrelated format-4 vault or a
// different snapshot fails closed.
//
// Only matching format-2 bindings are updated, in one atomic IndexedDB
// transaction, and only if the complete binding/outbox/ACK snapshot is still
// identical to the snapshot validated before the commit. Binding metadata,
// observation state, HLC, seq, device, ids, outbox bytes and ACK receipts stay
// unchanged. Historical ACKed-but-merged format-2 outbox/ACK rows are left as
// format-2 records rather than being relabelled encrypted; they are ignored by
// replay because their seq is at or below mergedSeq and never need wire bytes.

import { WEBDAV_STORES, parseWebdavVaultHeader } from "./webdav-store.mjs";
import { normalizeNotes } from "./webdav-map.mjs";

const [BINDINGS, TASKS, OUTBOX, ACKS] = WEBDAV_STORES;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const DEVICE_RE = /^[0-9a-f]{12}$/;
const HLC_RE = /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SNAPSHOT_NAME_RE = /^([0-9a-f]{12})-(\d{10})\.jsonl$/;
const MARK_NAME_RE = /^([0-9a-f]{12})-(\d{10})\.snap$/;
const MAX_SEQUENCE = 9_999_999_999;
const MAX_BATCH_BYTES = 1024 * 1024;
const SEALED_OVERHEAD = 23;
const SEALED_CHUNK = 64 * 1024;
const SEALED_TAG = 16;
const UTF8 = new TextEncoder();
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class WebdavMigrationBindingsError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "WebdavMigrationBindingsError";
    this.code = code;
    this.reason = code;
    this.details = details;
  }
}

const fail = (code, message, details) => {
  throw new WebdavMigrationBindingsError(code, message, details);
};

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const bytesEqual = (left, right) => {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) return false;
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
};
const toHex = (bytes) => {
  let out = "";
  for (let index = 0; index < bytes.length; index += 1) {
    out += bytes[index].toString(16).padStart(2, "0");
  }
  return out;
};
async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) fail("crypto-unavailable", "WebDAV migration binding checks need WebCrypto.");
  return toHex(new Uint8Array(await subtle.digest("SHA-256", bytes)));
}

function compareUtf8(left, right) {
  if (left === right) return 0;
  const a = UTF8.encode(left);
  const b = UTF8.encode(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort(compareUtf8);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function cloneValue(value) {
  if (value instanceof Uint8Array) return new Uint8Array(value);
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneValue(value[key]);
    return out;
  }
  return value;
}

function valueEqual(left, right) {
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
      if (!valueEqual(left[index], right[index])) return false;
    }
    return true;
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left);
    if (leftKeys.length !== Object.keys(right).length) return false;
    for (const key of leftKeys) {
      if (!hasOwn(right, key) || !valueEqual(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
}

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

function accountIdentity(username) {
  if (username === undefined || username === null || username === "") return "";
  if (typeof username !== "string" || username.length > 256
    || username !== username.trim() || CONTROL_RE.test(username)) {
    fail("invalid-account", "WebDAV account identity must be a normalized single-line string.");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(username)) {
    fail("invalid-account", "WebDAV account identity must not contain credentials.");
  }
  for (let index = 0; index < username.length; index += 1) {
    const code = username.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = username.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        fail("invalid-account", "WebDAV account identity contains invalid Unicode.");
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      fail("invalid-account", "WebDAV account identity contains invalid Unicode.");
    }
  }
  return username;
}

function accountValue(input) {
  if (typeof input !== "string") fail("invalid-account", "WebDAV account identity must be a string.");
  if (input.length > 256 || input !== input.trim() || CONTROL_RE.test(input)) {
    fail("invalid-account", "WebDAV account identity must be a normalized single-line string.");
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(input) || input.includes(":")) {
    fail("invalid-account", "WebDAV account identity must not contain credentials.");
  }
  return accountIdentity(input);
}

function optionAccount(options) {
  if (hasOwn(options, "account")) return accountValue(options.account);
  if (hasOwn(options, "username")) return accountIdentity(options.username);
  fail("invalid-account", "A verified WebDAV account identity (or username) is required.");
}

function assertOptions(options) {
  if (!isPlainObject(options)) {
    throw new TypeError("WebDAV migration binding options must be a plain object.");
  }
}

function requireHeaderBytes(input, label) {
  if (!(input instanceof Uint8Array)) {
    fail("invalid-header", `${label} must be exact header bytes.`);
  }
  let parsed;
  try { parsed = parseWebdavVaultHeader(input); } catch (error) {
    fail(error?.code || "invalid-header", `${label} is not a valid WebDAV vault header.`, {
      causeCode: error?.code,
    });
  }
  return parsed;
}

function sourceHeaderV2(input) {
  const parsed = requireHeaderBytes(input, "sourceHeader");
  if (parsed.format !== 2) {
    fail("format-downgrade-refused", "Migration binding source header must be plaintext format 2.");
  }
  return parsed;
}

function targetHeaderV4(input, vaultId) {
  const parsed = requireHeaderBytes(input, "targetHeader");
  if (parsed.format !== 4) {
    fail("format-downgrade-refused", "Migration binding target header must be encrypted format 4.");
  }
  if (parsed.id !== vaultId) {
    fail("vault-changed", "Migration binding target header belongs to another vault.");
  }
  return parsed;
}

function resolveTargetFingerprint(options) {
  const candidates = [
    ["targetHeaderFingerprint", options.targetHeaderFingerprint],
    ["headerFingerprint", options.headerFingerprint],
    ["sealFingerprint", options.sealFingerprint],
    ["targetFingerprint", options.targetFingerprint],
  ].filter(([, value]) => value !== undefined);
  if (!candidates.length) {
    fail("invalid-header-fingerprint", "The trusted migration hook must supply the format-4 header fingerprint.");
  }
  let chosen = null;
  for (const [name, value] of candidates) {
    if (typeof value !== "string" || !SHA256_RE.test(value)) {
      fail("invalid-header-fingerprint", `${name} must be 64 lowercase hex digits.`);
    }
    if (chosen !== null && chosen !== value) {
      fail("invalid-header-fingerprint", "WebDAV migration binding fingerprints disagree.");
    }
    chosen = value;
  }
  return chosen;
}

function validateBindingRow(row) {
  if (!isPlainObject(row) || typeof row.listId !== "string" || !row.listId
    || typeof row.remoteListId !== "string" || !row.remoteListId
    || typeof row.vaultId !== "string" || !row.vaultId
    || row.vaultId.length > 128 || CONTROL_RE.test(row.vaultId)
    || !(row.vaultHeader instanceof Uint8Array)
    || typeof row.device !== "string" || !DEVICE_RE.test(row.device)
    || !Number.isSafeInteger(row.seq) || row.seq < 0 || row.seq > MAX_SEQUENCE) {
    fail("invalid-binding", "Stored WebDAV binding is malformed.");
  }
  let endpoint;
  try { endpoint = canonicalEndpoint(row.endpoint); } catch {
    fail("invalid-binding", "Stored WebDAV binding endpoint is malformed.");
  }
  if (endpoint !== row.endpoint) fail("invalid-binding", "Stored WebDAV binding endpoint is not canonical.");
  let parsed;
  try { parsed = parseWebdavVaultHeader(row.vaultHeader); } catch {
    fail("invalid-binding", "Stored WebDAV binding vault header is malformed.");
  }
  if (parsed.id !== row.vaultId) {
    fail("invalid-binding", "Stored WebDAV binding vault id does not match its header.");
  }
  if (row.format !== undefined && row.format !== 2 && row.format !== 4) {
    fail("invalid-binding", "Stored WebDAV binding has an unsupported vault format.");
  }
  const format = row.format === 4 ? 4 : 2;
  if (parsed.format === 4 && format !== 4) {
    fail("invalid-binding", "Encrypted WebDAV binding has no pinned format-4 identity.");
  }
  if (parsed.format === 2 && format === 4) {
    fail("invalid-binding", "Plaintext WebDAV binding claims format 4.");
  }
  if (format === 4) {
    if (typeof row.headerFingerprint !== "string" || !SHA256_RE.test(row.headerFingerprint)) {
      fail("invalid-binding", "Stored format-4 WebDAV binding has no valid header fingerprint.");
    }
  } else if (row.headerFingerprint !== undefined) {
    fail("invalid-binding", "Stored plaintext WebDAV binding has an unexpected encryption fingerprint.");
  }
  if (!hasOwn(row, "account") || typeof row.account !== "string") {
    fail("account-unverified", "Stored WebDAV binding has no verified account identity.");
  }
  accountValue(row.account);
  if (row.mergedSeq !== undefined) {
    if (!Number.isSafeInteger(row.mergedSeq) || row.mergedSeq < 0
      || row.mergedSeq > row.seq || row.mergedSeq > MAX_SEQUENCE) {
      fail("invalid-binding", "Stored WebDAV binding merged sequence is invalid.");
    }
  }
  return {
    row,
    parsed,
    format,
    fingerprint: format === 4 ? row.headerFingerprint : null,
    mergedSeq: row.mergedSeq === undefined ? 0 : row.mergedSeq,
  };
}

const sealedWireLength = (plain) => SEALED_OVERHEAD + plain
  + Math.ceil(plain / SEALED_CHUNK) * SEALED_TAG;

function validateOutboxRow(record, listId, bindingInfo) {
  if (!isPlainObject(record) || record.listId !== listId
    || typeof record.device !== "string" || !DEVICE_RE.test(record.device)
    || !Number.isSafeInteger(record.seq) || record.seq < 1 || record.seq > MAX_SEQUENCE
    || typeof record.path !== "string"
    || record.path !== `lists/log/${record.device}-${String(record.seq).padStart(10, "0")}.jsonl`
    || !(record.bytes instanceof Uint8Array) || !record.bytes.byteLength
    || record.bytes.byteLength > MAX_BATCH_BYTES) {
    fail("invalid-outbox", "WebDAV outbox batch record is malformed.");
  }
  if (record.device !== bindingInfo.row.device) {
    fail("invalid-outbox", "WebDAV outbox batch device does not match its binding.");
  }
  if (record.seq > bindingInfo.row.seq) {
    fail("invalid-outbox", "WebDAV outbox batch sequence is ahead of its binding.");
  }
  if (record.format === 4) {
    if (bindingInfo.format !== 4) {
      fail("invalid-outbox", "Plaintext WebDAV binding has an encrypted outbox batch.");
    }
    if (typeof record.headerFingerprint !== "string"
      || record.headerFingerprint !== bindingInfo.fingerprint) {
      fail("header-changed", "WebDAV outbox batch encryption header does not match its binding.");
    }
    if (record.wireBytes !== undefined) {
      if (!(record.wireBytes instanceof Uint8Array) || !record.wireBytes.byteLength
        || record.wireBytes.byteLength !== sealedWireLength(record.bytes.byteLength)) {
        fail("invalid-outbox", "WebDAV outbox batch sealed wire bytes are malformed.");
      }
    }
  } else if (record.format === undefined || record.format === 2) {
    if (record.wireBytes !== undefined || record.headerFingerprint !== undefined) {
      fail("invalid-outbox", "Plaintext WebDAV outbox batch has unexpected encrypted fields.");
    }
  } else {
    fail("invalid-outbox", "WebDAV outbox batch has an unsupported format.");
  }
  let text;
  try { text = UTF8_FATAL.decode(record.bytes); } catch {
    fail("invalid-outbox", "WebDAV outbox batch is not valid UTF-8.");
  }
  if (!text.endsWith("\n") || text.includes("\r")) {
    fail("invalid-outbox", "WebDAV outbox batch must use strict LF lines.");
  }
  const lines = text.split("\n");
  lines.pop();
  let header;
  try { header = JSON.parse(lines[0]); } catch {
    fail("invalid-outbox", "WebDAV outbox batch header is not valid JSON.");
  }
  if (!isPlainObject(header) || Object.keys(header).length !== 4
    || !["v", "device", "seq", "count"].every((key) => hasOwn(header, key))) {
    fail("invalid-outbox", "WebDAV outbox batch header is malformed.");
  }
  if (header.v !== 2 || header.device !== record.device || header.seq !== record.seq
    || !Number.isInteger(header.count) || header.count < 1
    || lines.length !== header.count + 1) {
    fail("invalid-outbox", "WebDAV outbox batch header does not match its path or count.");
  }
  if (record.count !== undefined
    && (!Number.isSafeInteger(record.count) || record.count !== header.count)) {
    fail("invalid-outbox", "WebDAV outbox batch count does not match its header.");
  }
  for (const line of lines.slice(1)) {
    let value;
    try { value = JSON.parse(line); } catch {
      fail("invalid-outbox", "WebDAV outbox batch change is not valid JSON.");
    }
    if (!isPlainObject(value) || Object.keys(value).length !== 5
      || !["k", "i", "f", "v", "t"].every((key) => hasOwn(value, key))) {
      fail("invalid-outbox", "WebDAV outbox batch change is malformed.");
    }
    if (value.k !== "task" || typeof value.i !== "string" || !value.i
      || (value.f !== "title" && value.f !== "notes")
      || typeof value.v !== "string" || typeof value.t !== "string" || !HLC_RE.test(value.t)) {
      fail("invalid-outbox", "WebDAV outbox batch change is not a supported title/notes register.");
    }
    if (value.f === "title") {
      if (!value.v.trim() || value.v !== value.v.trim()) {
        fail("invalid-outbox", "WebDAV outbox batch title change is not canonical.");
      }
    } else if (value.v !== normalizeNotes(value.v)) {
      fail("invalid-outbox", "WebDAV outbox batch notes change is not normalized.");
    }
  }
  return { format: record.format === 4 ? 4 : 2 };
}

function validateAckRow(ack, listId, bindingInfo, outboxByPath) {
  if (!isPlainObject(ack) || ack.listId !== listId
    || typeof ack.path !== "string" || !ack.path
    || typeof ack.device !== "string" || !DEVICE_RE.test(ack.device)
    || !Number.isSafeInteger(ack.seq) || ack.seq < 1 || ack.seq > MAX_SEQUENCE
    || !Number.isSafeInteger(ack.byteLength) || ack.byteLength < 1) {
    fail("invalid-ack", "Stored WebDAV ACK is malformed.");
  }
  const entry = outboxByPath.get(ack.path);
  const record = entry?.record;
  if (!record) fail("ack-without-outbox", "Stored WebDAV ACK has no immutable outbox batch.");
  if (record.listId !== listId || record.device !== ack.device || record.seq !== ack.seq
    || record.bytes.byteLength !== ack.byteLength) {
    fail("ack-mismatch", "Stored WebDAV ACK does not match its immutable outbox batch.");
  }
  if (hasOwn(ack, "headerFingerprint")) {
    if (bindingInfo.format !== 4 || typeof ack.headerFingerprint !== "string"
      || ack.headerFingerprint !== bindingInfo.fingerprint) {
      fail("header-changed", "Stored WebDAV ACK encryption header does not match its binding.");
    }
  }
}

function sortByField(rows, field) {
  return rows.slice().sort((left, right) => {
    const a = typeof left?.[field] === "string" ? left[field] : "";
    const b = typeof right?.[field] === "string" ? right[field] : "";
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

// Validate every local WebDAV queue in one consistent snapshot. Returns the
// matching binding summaries only after all queues are drained and verified.
function validateQueueState(state) {
  const bindingsByList = new Map();
  const bindingInfos = new Map();
  for (const row of state.bindings) {
    if (bindingsByList.has(row?.listId)) {
      fail("invalid-binding", "Duplicate stored WebDAV binding list id.");
    }
    const info = validateBindingRow(row);
    bindingsByList.set(row.listId, row);
    bindingInfos.set(row.listId, info);
  }

  const outboxByPath = new Map();
  const outboxByList = new Map();
  for (const record of state.outbox) {
    if (typeof record?.path === "string" && outboxByPath.has(record.path)) {
      fail("invalid-outbox", "Duplicate WebDAV outbox batch path.");
    }
    const listId = record?.listId;
    const bindingInfo = bindingInfos.get(listId);
    if (!bindingInfo) {
      fail("orphan-outbox", "WebDAV outbox batch has no local binding.");
    }
    const validated = validateOutboxRow(record, listId, bindingInfo);
    outboxByPath.set(record.path, { record, ...validated });
    if (!outboxByList.has(listId)) outboxByList.set(listId, []);
    outboxByList.get(listId).push(record);
  }

  const ackByPath = new Map();
  const ackByList = new Map();
  for (const ack of state.acks) {
    if (typeof ack?.path === "string" && ackByPath.has(ack.path)) {
      fail("invalid-ack", "Duplicate WebDAV ACK path.");
    }
    const listId = ack?.listId;
    const bindingInfo = bindingInfos.get(listId);
    if (!bindingInfo) {
      fail("orphan-ack", "WebDAV ACK has no local binding.");
    }
    validateAckRow(ack, listId, bindingInfo, outboxByPath);
    ackByPath.set(ack.path, ack);
    if (!ackByList.has(listId)) ackByList.set(listId, []);
    ackByList.get(listId).push(ack);
  }

  const pendingPaths = [];
  const unmergedPaths = [];
  for (const [listId, bindingInfo] of bindingInfos) {
    const outboxRows = sortByField(outboxByList.get(listId) ?? [], "path");
    const ackRows = ackByList.get(listId) ?? [];
    if (bindingInfo.row.seq === 0) {
      if (outboxRows.length) {
        fail("invalid-outbox", "WebDAV binding has outbox batches without a sequence.");
      }
      if (ackRows.length) {
        fail("ack-mismatch", "WebDAV binding has ACK receipts without outbox batches.");
      }
      continue;
    }
    if (!outboxRows.length) {
      fail("invalid-outbox", "WebDAV binding sequence has no retained outbox history.");
    }
    let maxSeq = 0;
    for (const record of outboxRows) {
      const entry = outboxByPath.get(record.path);
      maxSeq = Math.max(maxSeq, record.seq);
      const ack = ackByPath.get(record.path);
      if (!ack) {
        pendingPaths.push(record.path);
        continue;
      }
      if (bindingInfo.mergedSeq < record.seq) {
        unmergedPaths.push(record.path);
      }
      // A format-4 binding may retain historical format-2 batches only when
      // they are acknowledged and already merged; new edits are format 4.
      if (entry.format === 2 && bindingInfo.format === 4) {
        if (bindingInfo.mergedSeq < record.seq) {
          fail("invalid-outbox", "Format-4 binding has an unmerged plaintext outbox batch.");
        }
      }
    }
    if (maxSeq !== bindingInfo.row.seq) {
      fail("invalid-outbox", "WebDAV binding sequence does not match its outbox history.");
    }
    for (const ack of ackRows) {
      if (!outboxByPath.has(ack.path)) {
        fail("ack-without-outbox", "Stored WebDAV ACK has no immutable outbox batch.");
      }
    }
  }
  if (pendingPaths.length) {
    fail("pending-edits", "A local WebDAV queue still has pending edits; drain and verify every queue before migration.", {
      paths: pendingPaths,
    });
  }
  if (unmergedPaths.length) {
    fail("ack-not-merged", "A local WebDAV queue has acknowledged edits that are not merged locally; drain and verify every queue before migration.", {
      paths: unmergedPaths,
    });
  }
  return bindingInfos;
}

function matchingBindings(state, bindingInfos, { endpoint, account, vaultId }) {
  const matching = [];
  for (const row of state.bindings) {
    if (row.endpoint !== endpoint || row.vaultId !== vaultId) continue;
    const info = bindingInfos.get(row.listId);
    if (row.account !== account) {
      fail("account-mismatch", "Stored WebDAV binding account does not match the selected account.", {
        listId: row.listId,
      });
    }
    if (info.format !== 2 && info.format !== 4) {
      fail("vault-changed", "Stored WebDAV binding has an unsupported vault format.", {
        listId: row.listId,
      });
    }
    matching.push(row);
  }
  return matching;
}

async function loadQueueState(db) {
  if (!db || typeof db.transaction !== "function") {
    throw new TypeError("WebDAV migration binding checks require an IndexedDB database.");
  }
  const state = await runTransaction(db, [BINDINGS, OUTBOX, ACKS], "readonly", async (tx) => {
    const bindings = await request(tx.objectStore(BINDINGS).getAll());
    const outbox = await request(tx.objectStore(OUTBOX).getAll());
    const acks = await request(tx.objectStore(ACKS).getAll());
    return {
      bindings: sortByField(bindings, "listId"),
      outbox: sortByField(outbox, "path"),
      acks: sortByField(acks, "path"),
    };
  });
  return cloneValue(state);
}

function parseOptionsEndpoint(options) {
  return canonicalEndpoint(options.endpoint);
}

function validateSnapshotStateHashInput(registers, covers) {
  const changes = [];
  for (const register of registers.values()) {
    if (!isPlainObject(register) || typeof register.kind !== "string" || !register.kind
      || typeof register.id !== "string" || !register.id
      || typeof register.field !== "string" || !register.field
      || typeof register.stamp !== "string" || !HLC_RE.test(register.stamp)
      || !hasOwn(register, "value")) {
      fail("invalid-inventory", "Parsed format-4 inventory has a malformed register.");
    }
    changes.push({
      kind: register.kind,
      id: register.id,
      field: register.field,
      value: register.value,
      stamp: register.stamp,
    });
  }
  changes.sort((left, right) => compareUtf8(left.kind, right.kind)
    || compareUtf8(left.id, right.id)
    || compareUtf8(left.field, right.field));
  const normalized = changes.map((change) => ({
    k: change.kind,
    i: change.id,
    f: change.field,
    v: JSON.parse(canonicalJson(change.value)),
    t: change.stamp,
  }));
  return { changes, normalized, covers };
}

function validateCoversObject(covers, code) {
  if (!isPlainObject(covers)) fail(code, "Migration snapshot covers are not an object.");
  const out = {};
  for (const [device, seq] of Object.entries(covers)) {
    if (typeof device !== "string" || !device || CONTROL_RE.test(device)
      || !Number.isSafeInteger(seq) || seq < 0 || seq > MAX_SEQUENCE) {
      fail(code, "Migration snapshot covers are malformed.");
    }
    out[device] = seq;
  }
  return out;
}

function validateTargetInventory(inventory, { endpoint, vaultId, targetHeader }) {
  const code = "invalid-inventory";
  if (!isPlainObject(inventory) || inventory.strict !== true || inventory.complete !== true) {
    fail(code, "A complete strict parsed format-4 inventory is required for binding continuation.");
  }
  if (inventory.endpoint !== endpoint) {
    fail("endpoint-mismatch", "Parsed format-4 inventory endpoint does not match the migration endpoint.");
  }
  if (!isPlainObject(inventory.vault) || inventory.vault.format !== 4
    || inventory.vault.id !== vaultId || inventory.vault.root !== "lists") {
    fail("vault-changed", "Parsed inventory is not a format-4 inventory for the migrated vault.");
  }
  if (!(inventory.vaultHeader instanceof Uint8Array)
    || !bytesEqual(inventory.vaultHeader, targetHeader)) {
    fail(code, "Parsed format-4 inventory does not pin the exact target header bytes.");
  }
  if (typeof inventory.identity !== "string" || !SHA256_RE.test(inventory.identity)) {
    fail(code, "Parsed format-4 inventory has no valid identity digest.");
  }
  if (!(inventory.registers instanceof Map)) {
    fail(code, "Parsed format-4 inventory is missing its register map.");
  }
  const { changes, normalized } = validateSnapshotStateHashInput(
    inventory.registers,
    null,
  );

  const collections = inventory.collections;
  if (!isPlainObject(collections)) fail(code, "Parsed format-4 inventory has no collections.");
  const logInfo = collections["lists/log"];
  const snapInfo = collections["lists/snap"];
  if (!isPlainObject(logInfo) || logInfo.present !== true
    || !Array.isArray(logInfo.names) || logInfo.names.some((name) => typeof name !== "string")
    || !isPlainObject(snapInfo) || snapInfo.present !== true
    || !Array.isArray(snapInfo.names) || snapInfo.names.some((name) => typeof name !== "string")) {
    fail(code, "Parsed format-4 inventory is missing the migrated log or snapshot collection.");
  }
  if (snapInfo.names.length !== 1) {
    fail(code, "Migrated format-4 inventory must contain exactly the staged migration snapshot.");
  }
  const snapMatch = SNAPSHOT_NAME_RE.exec(snapInfo.names[0]);
  if (!snapMatch) fail(code, "Migrated format-4 inventory has an unexpected snapshot name.");
  const device = snapMatch[1];
  const seq = Number(snapMatch[2]);
  if (!Number.isSafeInteger(seq) || seq < 1) fail(code, "Migrated snapshot identity is invalid.");
  const markName = `${device}-${String(seq).padStart(10, "0")}.snap`;
  if (logInfo.names.length !== 1 || logInfo.names[0] !== markName) {
    fail(code, "Migrated format-4 inventory has unexpected logs or a missing migration mark.");
  }

  if (!Array.isArray(inventory.sources)) fail(code, "Parsed format-4 inventory has no sources.");
  const vaultSources = inventory.sources.filter((source) => source?.kind === "vault");
  const snapshotSources = inventory.sources.filter((source) => source?.kind === "snapshot");
  const logSources = inventory.sources.filter((source) => source?.kind === "log");
  if (vaultSources.length !== 1 || snapshotSources.length !== 1 || logSources.length !== 0
    || inventory.sources.length !== 2) {
    fail(code, "Migrated format-4 inventory must contain only the target header and migration snapshot sources.");
  }
  const snapshotSource = snapshotSources[0];
  const snapshotPath = `lists/snap/${snapInfo.names[0]}`;
  if (snapshotSource.root !== "lists"
    || snapshotSource.name !== snapInfo.names[0] || snapshotSource.path !== snapshotPath
    || snapshotSource.device !== device || snapshotSource.seq !== seq
    || typeof snapshotSource.sha256 !== "string" || !SHA256_RE.test(snapshotSource.sha256)
    || !Number.isSafeInteger(snapshotSource.size) || snapshotSource.size < 0) {
    fail(code, "Parsed format-4 inventory snapshot source does not match the migration snapshot identity.");
  }
  const vaultSource = vaultSources[0];
  if (vaultSource.path !== "lists/vault.json" || vaultSource.name !== "vault.json"
    || typeof vaultSource.sha256 !== "string" || !SHA256_RE.test(vaultSource.sha256)
    || !Number.isSafeInteger(vaultSource.size) || vaultSource.size < 0) {
    fail(code, "Parsed format-4 inventory vault source is malformed.");
  }

  if (!Array.isArray(inventory.applied) || inventory.applied.length !== 1) {
    fail(code, "Migrated format-4 inventory must have exactly one applied snapshot.");
  }
  const applied = inventory.applied[0];
  if (!isPlainObject(applied) || applied.kind !== "snapshot" || applied.root !== "lists"
    || applied.device !== device || applied.seq !== seq
    || !Number.isInteger(applied.changes) || applied.changes !== changes.length) {
    fail(code, "Parsed format-4 inventory applied snapshot does not match its registers.");
  }

  if (!isPlainObject(inventory.snapshotCovers)
    || Object.keys(inventory.snapshotCovers).length !== 1
    || !hasOwn(inventory.snapshotCovers, device)) {
    fail(code, "Parsed format-4 inventory must pin one migration snapshot cover table.");
  }
  const covers = validateCoversObject(inventory.snapshotCovers[device], code);
  if (covers[device] !== seq) {
    fail(code, "Migration snapshot covers do not match its own device and sequence.");
  }
  if (!isPlainObject(inventory.cursors)) fail(code, "Parsed format-4 inventory has no cursors.");
  const cursors = validateCoversObject(inventory.cursors, code);
  if (canonicalJson(cursors) !== canonicalJson(covers)) {
    fail(code, "Migrated format-4 inventory cursors do not match the migration snapshot covers.");
  }
  return {
    device,
    seq,
    covers,
    registerCount: changes.length,
    normalized,
    snapshotPath,
    markName,
  };
}

function normalizeSnapshotIdentity(input) {
  if (typeof input === "string") {
    if (!SHA256_RE.test(input)) {
      fail("invalid-snapshot-identity", "Snapshot identity digest must be 64 lowercase hex digits.");
    }
    return { stateSha: input };
  }
  if (!isPlainObject(input)) {
    fail("invalid-snapshot-identity", "An authenticated migration snapshot identity is required.");
  }
  const stateSha = input.snapshotStateSha ?? input.stateSha ?? input.snapshotStateHash;
  if (typeof stateSha !== "string" || !SHA256_RE.test(stateSha)) {
    fail("invalid-snapshot-identity", "Snapshot identity must include its authenticated state digest.");
  }
  const normalized = { stateSha };
  if (hasOwn(input, "device")) {
    if (typeof input.device !== "string" || !DEVICE_RE.test(input.device)) {
      fail("invalid-snapshot-identity", "Snapshot identity device is malformed.");
    }
    normalized.device = input.device;
  }
  if (hasOwn(input, "seq")) {
    if (!Number.isSafeInteger(input.seq) || input.seq < 1 || input.seq > MAX_SEQUENCE) {
      fail("invalid-snapshot-identity", "Snapshot identity sequence is malformed.");
    }
    normalized.seq = input.seq;
  }
  if (hasOwn(input, "covers")) {
    normalized.covers = validateCoversObject(input.covers, "invalid-snapshot-identity");
  }
  const registerCount = input.registerCount ?? input.count;
  if (registerCount !== undefined) {
    if (!Number.isSafeInteger(registerCount) || registerCount < 0) {
      fail("invalid-snapshot-identity", "Snapshot identity register count is malformed.");
    }
    normalized.registerCount = registerCount;
  }
  if (hasOwn(input, "identity")) {
    if (typeof input.identity !== "string" || !SHA256_RE.test(input.identity)) {
      fail("invalid-snapshot-identity", "Snapshot source identity digest is malformed.");
    }
    normalized.identity = input.identity;
  }
  if (normalized.device !== undefined && normalized.seq !== undefined
    && normalized.covers !== undefined && normalized.covers[normalized.device] !== normalized.seq) {
    fail("invalid-snapshot-identity", "Snapshot identity covers do not match its own device and sequence.");
  }
  return normalized;
}

async function verifySnapshotIdentity(snapshotIdentity, inventoryInfo) {
  if (snapshotIdentity.device !== undefined && snapshotIdentity.device !== inventoryInfo.device) {
    fail("snapshot-mismatch", "Authenticated snapshot device does not match the parsed format-4 inventory.");
  }
  if (snapshotIdentity.seq !== undefined && snapshotIdentity.seq !== inventoryInfo.seq) {
    fail("snapshot-mismatch", "Authenticated snapshot sequence does not match the parsed format-4 inventory.");
  }
  if (snapshotIdentity.covers !== undefined
    && canonicalJson(snapshotIdentity.covers) !== canonicalJson(inventoryInfo.covers)) {
    fail("snapshot-mismatch", "Authenticated snapshot covers do not match the parsed format-4 inventory.");
  }
  if (snapshotIdentity.registerCount !== undefined
    && snapshotIdentity.registerCount !== inventoryInfo.registerCount) {
    fail("snapshot-mismatch", "Authenticated snapshot register count does not match the parsed format-4 inventory.");
  }
  const computed = await sha256Hex(UTF8.encode(canonicalJson({
    covers: inventoryInfo.covers,
    changes: inventoryInfo.normalized,
  })));
  if (computed !== snapshotIdentity.stateSha) {
    fail("snapshot-mismatch", "Parsed format-4 inventory does not reproduce the authenticated migration snapshot state.");
  }
  return computed;
}

// PRE hook. Call before migrateWebdavVault (fresh or resume) and before any
// remote write. Throws without writing any local or remote state.
export async function preflightWebdavMigrationBindings(db, options = {}) {
  assertOptions(options);
  const endpoint = parseOptionsEndpoint(options);
  const account = optionAccount(options);
  const sourceHeader = options.sourceHeader ?? options.sourceHeaderBytes;
  const sourceParsed = sourceHeaderV2(sourceHeader);
  const vaultId = sourceParsed.id;
  if (options.vaultId !== undefined && options.vaultId !== vaultId) {
    fail("vault-changed", "Migration vault id does not match the source header.");
  }
  if (options.signal?.aborted) fail("aborted", "WebDAV migration binding preflight was cancelled.");

  const state = await loadQueueState(db);
  const bindingInfos = validateQueueState(state);
  const matching = matchingBindings(state, bindingInfos, {
    endpoint, account, vaultId,
  });
  for (const row of matching) {
    if (bindingInfos.get(row.listId).format !== 2) {
      fail("vault-changed", "Stored WebDAV binding is not a plaintext format-2 binding for the source vault.", {
        listId: row.listId,
      });
    }
    if (!bytesEqual(row.vaultHeader, sourceHeader)) {
      fail("vault-changed", "Stored WebDAV binding does not pin the exact current format-2 source header.", {
        listId: row.listId,
      });
    }
  }
  return {
    ok: true,
    endpoint,
    account,
    vaultId,
    sourceHeaderSha256: await sha256Hex(sourceHeader),
    bindings: matching.map((row) => ({
      listId: row.listId,
      remoteListId: row.remoteListId,
      device: row.device,
      seq: row.seq,
      mergedSeq: row.mergedSeq ?? 0,
      format: 2,
    })),
    bindingCount: matching.length,
    outboxCount: state.outbox.length,
    ackCount: state.acks.length,
  };
}

// POST hook. Call only after the remote migration has verified the target
// header, rewritten push files, deleted old entries and read back the final
// format-4 inventory, and before deleting durable migration progress. Retry is
// idempotent; the local binding update is one atomic compare-and-write.
export async function finalizeWebdavMigrationBindings(db, options = {}) {
  assertOptions(options);
  const endpoint = parseOptionsEndpoint(options);
  const account = optionAccount(options);
  const sourceHeader = options.sourceHeader ?? options.sourceHeaderBytes;
  const sourceParsed = sourceHeaderV2(sourceHeader);
  const vaultId = sourceParsed.id;
  if (options.vaultId !== undefined && options.vaultId !== vaultId) {
    fail("vault-changed", "Migration vault id does not match the source header.");
  }
  const targetHeader = options.targetHeader;
  if (!(targetHeader instanceof Uint8Array)) {
    fail("invalid-header", "targetHeader must be exact format-4 header bytes.");
  }
  targetHeaderV4(targetHeader, vaultId);
  const targetFingerprint = resolveTargetFingerprint(options);
  const inventoryInfo = validateTargetInventory(options.inventory, {
    endpoint, vaultId, targetHeader,
  });
  const snapshotIdentity = normalizeSnapshotIdentity(options.snapshotIdentity);
  if (options.signal?.aborted) fail("aborted", "WebDAV migration binding finalization was cancelled.");

  const state = await loadQueueState(db);
  const bindingInfos = validateQueueState(state);
  const matching = matchingBindings(state, bindingInfos, {
    endpoint, account, vaultId,
  });
  const oldBindings = [];
  const targetBindings = [];
  for (const row of matching) {
    if (bindingInfos.get(row.listId).format === 4) {
      if (!bytesEqual(row.vaultHeader, targetHeader) || row.headerFingerprint !== targetFingerprint) {
        fail("vault-changed", "Stored format-4 binding does not pin the exact migration target header.", {
          listId: row.listId,
        });
      }
      targetBindings.push(row);
    } else {
      if (!bytesEqual(row.vaultHeader, sourceHeader)) {
        fail("vault-changed", "Stored WebDAV binding does not pin the exact current format-2 source header.", {
          listId: row.listId,
        });
      }
      oldBindings.push(row);
    }
  }
  if (oldBindings.length && targetBindings.length) {
    fail("ambiguous-binding", "Stored WebDAV bindings are split between source and target headers; refusing a partial re-pin.");
  }
  const snapshotStateSha = await verifySnapshotIdentity(snapshotIdentity, inventoryInfo);
  const alreadyTarget = oldBindings.length === 0;
  const sourceHeaderSha256 = await sha256Hex(sourceHeader);
  const targetHeaderSha256 = await sha256Hex(targetHeader);

  if (options.signal?.aborted) fail("aborted", "WebDAV migration binding finalization was cancelled.");

  const targetHeaderCopy = new Uint8Array(targetHeader);
  await runTransaction(db, [BINDINGS, OUTBOX, ACKS], "readwrite", async (tx) => {
    const bindingStore = tx.objectStore(BINDINGS);
    const current = {
      bindings: sortByField(await request(bindingStore.getAll()), "listId"),
      outbox: sortByField(await request(tx.objectStore(OUTBOX).getAll()), "path"),
      acks: sortByField(await request(tx.objectStore(ACKS).getAll()), "path"),
    };
    if (!valueEqual(current, state)) {
      fail("concurrent-change", "WebDAV bindings, outbox or ACK rows changed during migration finalization; no binding was changed.");
    }
    if (alreadyTarget) return;
    for (const row of oldBindings) {
      const stored = await request(bindingStore.get(row.listId));
      if (!valueEqual(stored, row)) {
        fail("concurrent-change", "A WebDAV binding changed during migration finalization; no binding was changed.");
      }
      await request(bindingStore.put({
        ...stored,
        vaultHeader: new Uint8Array(targetHeaderCopy),
        format: 4,
        headerFingerprint: targetFingerprint,
      }));
    }
  });

  return {
    ok: true,
    repinned: !alreadyTarget && oldBindings.length > 0,
    unchanged: alreadyTarget,
    endpoint,
    account,
    vaultId,
    format: 4,
    sourceHeaderSha256,
    targetHeaderSha256,
    targetHeaderFingerprint: targetFingerprint,
    snapshotStateSha,
    bindings: matching.map((row) => ({
      listId: row.listId,
      remoteListId: row.remoteListId,
      device: row.device,
      seq: row.seq,
      mergedSeq: row.mergedSeq ?? 0,
      repinned: oldBindings.some((old) => old.listId === row.listId),
      format: 4,
    })),
    bindingCount: matching.length,
    outboxUpdated: 0,
    acksUpdated: 0,
    outboxCount: state.outbox.length,
    ackCount: state.acks.length,
  };
}

export const repinWebdavBindingsAfterMigration = finalizeWebdavMigrationBindings;
