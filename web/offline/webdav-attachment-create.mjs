// Bounded, UI-callable creation of a new attachment on an existing format-4
// Lists WebDAV task.
//
// The caller first previews a fixed vault, selected list, task and file. The
// preview is read-only and returns the exact native attachment metadata plus a
// private in-memory receipt. Confirming applies that preview: the content blob
// is conditionally uploaded and read back first (creating only the pinned
// physical `lists/blobs/<xx>/` folder with WebDAV MKCOL when the server reports
// it missing), and only after that verified blob is a single attachment log
// batch appended with conditional create and exact readback.
//
// The attachment id is a deterministic UUID derived from the vault, task and
// exact file metadata. The exact planned metadata journal path (device,
// sequence, path, stamps and plaintext batch) is persisted in a small
// standalone IndexedDB store immediately before the conditional metadata PUT.
// An uncertain response therefore keeps the exact staged path across reload;
// an explicit reconfirmation for the same verified selection retries or
// confirms that same path and bytes instead of ever allocating a new path
// while the staged receipt remains unresolved. No password, passphrase, data
// key or vault header is persisted in the stage, receipt or result; the
// passphrase is needed only for the call.

import { readWebdavInventory } from "./webdav-read.mjs";
import {
  uploadWebdavAttachment,
  MAX_ATTACHMENT_BYTES,
} from "./webdav-attachment.mjs";
import { appendWebdavBatch } from "./webdav-append.mjs";
import { unlockSealedVault } from "./webdav-seal.mjs";
import {
  parseWebdavVaultHeader,
  createWebdavClock,
  tickWebdavClock,
} from "./webdav-store.mjs";
import {
  canonicalEndpoint,
  normalizeCredentials,
  withVaultLock,
  webdavLockIdentity,
  requireWebdavWriteReady,
} from "./webdav-run.mjs";

export { MAX_ATTACHMENT_BYTES };

export async function requireNoStagedWebdavAttachments(endpoint) {
  if ((await readAllStagedRecords()).some((row) => !row?.endpoint || row.endpoint === endpoint)) {
    fail("unresolved-attachment", "Resolve the retained WebDAV attachment before changing this vault's encryption.");
  }
}

const BOUND_GUARD_STORES = ["webdavBindings", "webdavTasks", "webdavOutbox", "webdavAcks"];

function pendingBatchReferencesTask(record, taskId) {
  if (!isPlainObject(record) || typeof record.path !== "string" || !record.path
    || !(record.bytes instanceof Uint8Array) || !record.bytes.byteLength) return null;
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(record.bytes); } catch { return null; }
  if (!text.endsWith("\n") || text.includes("\r")) return null;
  const lines = text.slice(0, -1).split("\n");
  if (lines.length < 2) return null;
  let header;
  try { header = JSON.parse(lines[0]); } catch { return null; }
  if (!isPlainObject(header) || header.v !== 2 || !Number.isInteger(header.count)
    || header.count < 0 || lines.length !== header.count + 1) return null;
  for (const line of lines.slice(1)) {
    let change;
    try { change = JSON.parse(line); } catch { return null; }
    if (!isPlainObject(change) || typeof change.k !== "string" || typeof change.i !== "string") return null;
    if (change.k === "task" && change.i === taskId) return true;
  }
  return false;
}

// Refuse attaching a new file to a task that is active in a browser WebDAV
// binding or still has a pending edit batch for that remote task. Adding
// attachment metadata makes the task ineligible for the browser title/notes
// write slice; allowing it while edits are active leaves queued batches
// stranded against an eligibility change. Runs read-only against the local
// app database and is called inside the shared vault lock so sync cannot alter
// the binding or outbox between this check and the remote write.
export async function assertWebdavAttachmentTaskNotBound(db, options) {
  if (!isPlainObject(options)) fail("invalid-options", "Bound attachment guard options must be a plain object.");
  for (const key of Object.keys(options)) {
    if (!["endpoint", "vaultId", "listId", "taskId"].includes(key)) {
      fail("invalid-options", `Unsupported bound attachment guard option: ${key}`);
    }
  }
  if (!idOk(options.vaultId) || !idOk(options.listId) || !idOk(options.taskId)) {
    fail("invalid-options", "Bound attachment guard requires canonical vault, list and task ids.");
  }
  let endpoint;
  try { endpoint = canonicalEndpoint(options.endpoint); } catch (error) {
    fail(typeof error?.code === "string" ? error.code : "invalid-options",
      error?.message || "Bound attachment guard endpoint is invalid.");
  }
  if (!db || typeof db.transaction !== "function") {
    fail("invalid-options", "Bound attachment guard requires the local browser database.");
  }
  if (db.objectStoreNames && typeof db.objectStoreNames.contains === "function"
    && BOUND_GUARD_STORES.some((name) => !db.objectStoreNames.contains(name))) return;
  let bindings;
  let sidecars;
  let outbox;
  let acks;
  try {
    const transaction = db.transaction(BOUND_GUARD_STORES, "readonly");
    const done = transactionDone(transaction);
    [bindings, sidecars, outbox, acks] = await Promise.all(BOUND_GUARD_STORES.map((name) =>
      requestResult(transaction.objectStore(name).getAll())));
    await done;
  } catch {
    fail("bound-check-unavailable",
      "Could not check whether the selected task belongs to a WebDAV-bound list; nothing was written.");
  }
  if (!Array.isArray(bindings)) return;
  for (const binding of bindings) {
    if (!isPlainObject(binding) || typeof binding.listId !== "string" || !binding.listId
      || binding.endpoint !== endpoint || binding.vaultId !== options.vaultId
      || binding.remoteListId !== options.listId) continue;
    const active = Array.isArray(sidecars) && sidecars.some((sidecar) =>
      isPlainObject(sidecar) && sidecar.listId === binding.listId
      && sidecar.remoteId === options.taskId && sidecar.inactive !== true);
    if (active) {
      fail("bound-attachment",
        "The selected task is active in a WebDAV-bound list; finish syncing browser edits before adding an attachment.");
    }
    if (!Array.isArray(outbox)) continue;
    const acknowledged = new Set((Array.isArray(acks) ? acks : [])
      .filter((ack) => isPlainObject(ack) && ack.listId === binding.listId && typeof ack.path === "string")
      .map((ack) => ack.path));
    for (const record of outbox) {
      if (!isPlainObject(record) || record.listId !== binding.listId
        || typeof record.path !== "string" || acknowledged.has(record.path)) continue;
      const references = pendingBatchReferencesTask(record, options.taskId);
      if (references === null) {
        fail("bound-attachment",
          "A pending WebDAV edit batch could not be inspected; sync and finish browser edits before adding an attachment.");
      }
      if (references) {
        fail("bound-attachment",
          "The selected task has a pending browser edit batch; sync and finish those edits before adding an attachment.");
      }
    }
  }
}

async function runAttachmentGuard(guard, info) {
  if (typeof guard !== "function") return;
  try { await guard(info); } catch (error) {
    if (error instanceof WebdavAttachmentCreateError) throw error;
    fail(typeof error?.code === "string" ? error.code : "guard-failed",
      error?.message || "The local WebDAV attachment guard refused the operation.");
  }
}

const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const BLOB_PATH_RE = /^lists\/blobs\/([0-9a-f]{2})\/([0-9a-f]{64})$/;
const MAX_NAME_BYTES = 1024;
const MAX_LOG_BATCH_BYTES = 1024 * 1024;
const MAX_STAGED_READ_BYTES = MAX_LOG_BATCH_BYTES + 4096;
const MAX_VAULT_BYTES = 512;
const REQUEST_TIMEOUT_MS = 15000;
const STAGE_DB_NAME = "lists-browser-attachment-staged";
const STAGE_DB_VERSION = 1;
const STAGE_STORE_NAME = "staged";
const STAGE_PATH_RE = /^lists\/log\/([0-9a-f]{12})-(\d{10})\.jsonl$/;
const NATIVE_STAMP_RE = /^([0-9a-f]{12})-([0-9a-f]{4})-([0-9a-f]{12})$/;
const DEVICE_RE = /^[0-9a-f]{12}$/;
const ATTACHMENT_FIELDS = ["task", "name", "mime", "size", "sha256"];
const UTF8 = new TextEncoder();

export class WebdavAttachmentCreateError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "WebdavAttachmentCreateError";
    this.code = code;
    this.reason = code;
    this.status = details.status ?? null;
    this.causeName = details.causeName ?? null;
  }
}

const fail = (code, message, details) => {
  throw new WebdavAttachmentCreateError(code, message, details);
};

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function wellFormed(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

const idOk = (value) => typeof value === "string" && value.length > 0
  && wellFormed(value) && !CONTROL_RE.test(value)
  && UTF8.encode(value).byteLength <= 200;

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort(compare);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

const bytesEqual = (left, right) => {
  if (!(left instanceof Uint8Array) || !(right instanceof Uint8Array)) return false;
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
};

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") {
    fail("crypto-unavailable", "SHA-256 needs WebCrypto in a secure context.");
  }
  let digest;
  try { digest = new Uint8Array(await subtle.digest("SHA-256", bytes)); }
  catch (error) { fail("hash-failed", "The attachment hash could not be computed.", { causeName: error?.name }); }
  if (digest.byteLength !== 32) fail("hash-failed", "The attachment digest is malformed.");
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// Mirrors core/src/store.rs guess_mime(name). Native add_attachment stores this
// guessed type, not a browser-provided MIME type.
export function guessAttachmentMime(name) {
  if (typeof name !== "string") return "application/octet-stream";
  const dot = name.lastIndexOf(".");
  const ext = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
  switch (ext) {
    case "png": return "image/png";
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "heic": return "image/heic";
    case "svg": return "image/svg+xml";
    case "pdf": return "application/pdf";
    case "txt":
    case "md":
    case "log": return "text/plain";
    case "html":
    case "htm": return "text/html";
    case "json": return "application/json";
    case "zip": return "application/zip";
    case "mp3": return "audio/mpeg";
    case "m4a": return "audio/mp4";
    case "mp4": return "video/mp4";
    case "mov": return "video/quicktime";
    default: return "application/octet-stream";
  }
}

function validatePassphrase(value) {
  if (value === undefined || value === null || value === "") {
    fail("encrypted-vault", "A passphrase is required for this encrypted vault.");
  }
  if (typeof value !== "string" || /[\uD800-\uDFFF]/u.test(value)) {
    fail("invalid-passphrase", "The vault passphrase is invalid.");
  }
}

function parsePinned(input) {
  try { return parseWebdavVaultHeader(input); }
  catch (error) { fail(error?.code || "invalid-vault-header", error?.message || "The pinned vault header is invalid."); }
}

function basicAuth(username, password) {
  if (username === undefined || username === null) return null;
  if (typeof username !== "string" || typeof password !== "string" || !username) {
    fail("invalid-credentials", "Invalid WebDAV credentials.");
  }
  const bytes = UTF8.encode(`${username}:${password}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

async function readFileInput(input) {
  if (!input || typeof input !== "object") {
    fail("invalid-file", "A file to upload is required.");
  }
  let name = input.name;
  let bytes = null;
  let fileLike = null;
  if (input.bytes instanceof Uint8Array) {
    bytes = new Uint8Array(input.bytes);
  } else if (input.file && typeof input.file.arrayBuffer === "function") {
    fileLike = input.file;
    if (!name) name = input.file.name;
  } else if (typeof input.arrayBuffer === "function") {
    fileLike = input;
  } else {
    fail("invalid-file", "A file to upload is required.");
  }
  if (typeof name !== "string" || !wellFormed(name) || CONTROL_RE.test(name)
    || !name.trim() || UTF8.encode(name).byteLength > MAX_NAME_BYTES) {
    fail("invalid-file", "The attachment name is invalid.");
  }
  if (fileLike) {
    if (Number.isSafeInteger(fileLike.size)) {
      if (fileLike.size <= 0) fail("invalid-file", "The selected file is empty.");
      if (fileLike.size > MAX_ATTACHMENT_BYTES) {
        fail("file-too-large", "The selected file is larger than the 32 MiB browser limit.");
      }
    }
    let buffer;
    try { buffer = await fileLike.arrayBuffer(); }
    catch { fail("invalid-file", "The selected file could not be read."); }
    bytes = new Uint8Array(buffer);
  }
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    fail("invalid-file", "The selected file is empty.");
  }
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    fail("file-too-large", "The selected file is larger than the 32 MiB browser limit.");
  }
  if (input.size !== undefined && input.size !== bytes.byteLength) {
    fail("invalid-file", "The selected file size does not match its metadata.");
  }
  const sha256 = await sha256Hex(bytes);
  if (input.sha256 !== undefined && input.sha256 !== sha256) {
    fail("hash-mismatch", "The selected file does not match its SHA-256 metadata.");
  }
  const mime = guessAttachmentMime(name);
  return { name, mime, size: bytes.byteLength, sha256, bytes };
}

function checkInventoryShape(inventory, endpoint) {
  if (!inventory || inventory.strict !== true || inventory.complete !== true
    || typeof inventory.identity !== "string" || !inventory.identity
    || inventory.endpoint !== endpoint
    || !inventory.vault || typeof inventory.vault.id !== "string" || !inventory.vault.id
    || (inventory.vault.format !== 2 && inventory.vault.format !== 4)
    || !(inventory.vaultHeader instanceof Uint8Array)
    || !(inventory.registers instanceof Map)) {
    fail("invalid-inventory", "WebDAV vault inventory is incomplete.");
  }
}

function headerFailure(actual, pinned) {
  if (bytesEqual(actual, pinned.bytes)) return null;
  let text;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(actual); }
  catch { return "malformed-vault"; }
  let value;
  try { value = JSON.parse(text); } catch { return "malformed-vault"; }
  if (!isPlainObject(value) || !Number.isInteger(value.format)) return "malformed-vault";
  if (typeof value.vault !== "string" || !value.vault || value.vault.length > 128
    || CONTROL_RE.test(value.vault)) return "malformed-vault";
  if (value.vault !== pinned.id) return "wrong-vault";
  if (value.format !== 4 && pinned.format === 4) return "vault-changed";
  return "vault-changed";
}

async function stableInventory(selected, pinned) {
  const options = {
    endpoint: selected.endpoint,
    username: selected.username,
    password: selected.password,
    passphrase: selected.passphrase,
    signal: selected.signal,
  };
  let first;
  let second;
  try {
    first = await readWebdavInventory(options);
    checkInventoryShape(first, selected.endpoint);
    second = await readWebdavInventory(options);
    checkInventoryShape(second, selected.endpoint);
  } catch (error) {
    if (error instanceof WebdavAttachmentCreateError) throw error;
    fail(typeof error?.code === "string" ? error.code : "inventory-failed",
      error?.message || "WebDAV inventory failed.", { status: error?.status ?? null });
  }
  if (first.identity !== second.identity
    || first.endpoint !== second.endpoint
    || first.vault.id !== second.vault.id
    || first.vault.format !== second.vault.format
    || !bytesEqual(first.vaultHeader, second.vaultHeader)) {
    fail("unstable-inventory", "WebDAV vault inventory changed between reads; nothing was written.");
  }
  if (first.vault.format !== 4 || second.vault.format !== 4) {
    fail("unsupported-vault", "Only encrypted format-4 WebDAV vaults support new attachments.");
  }
  const mismatch = headerFailure(second.vaultHeader, pinned);
  if (mismatch) {
    fail(mismatch, mismatch === "wrong-vault"
      ? "A different WebDAV vault answered at the pinned endpoint."
      : "The pinned WebDAV vault header changed; preview again.");
  }
  if (second.vault.id !== pinned.id) {
    fail("wrong-vault", "A different WebDAV vault answered at the pinned endpoint.");
  }
  if (!Number.isSafeInteger(first.appendCapacity) || first.appendCapacity < 0
    || !Number.isSafeInteger(second.appendCapacity) || second.appendCapacity < 0
    || first.appendCapacity !== second.appendCapacity) {
    fail("append-capacity", "WebDAV inventory did not report a stable fresh append capacity.");
  }
  if (selected.signal?.aborted) fail("aborted", "The WebDAV attachment operation was cancelled.");
  return second;
}

function indexRegisters(registers) {
  if (!(registers instanceof Map)) {
    fail("invalid-registers", "Attachment creation requires the strict inventory register Map.");
  }
  const byKind = new Map();
  for (const [key, register] of registers) {
    if (typeof key !== "string" || !isPlainObject(register)) {
      fail("invalid-registers", "Each register entry must have a string key and an object value.");
    }
    const { kind, id, field, stamp } = register;
    if (typeof kind !== "string" || !kind || typeof id !== "string" || !id
      || typeof field !== "string" || !field || typeof stamp !== "string" || !stamp
      || !hasOwn(register, "value")) {
      fail("invalid-registers", "Register has missing or malformed kind, id, field, value or stamp.");
    }
    if (key !== `${kind}\u0000${id}\u0000${field}`) {
      fail("invalid-registers", "Register Map key does not match its kind, id and field.");
    }
    let ids = byKind.get(kind);
    if (!ids) { ids = new Map(); byKind.set(kind, ids); }
    let fields = ids.get(id);
    if (!fields) { fields = new Map(); ids.set(id, fields); }
    if (fields.has(field)) {
      fail("invalid-registers", "Duplicate register for one kind, id and field.");
    }
    fields.set(field, register);
  }
  return { byKind };
}

function validateSelectedList(index, listId) {
  if (!idOk(listId)) fail("invalid-list-id", "A non-empty native list remote id is required.");
  if (listId === "inbox") return;
  const fields = index.byKind.get("list")?.get(listId);
  if (!fields || !fields.size) fail("list-not-found", `Native list ${listId} does not exist in the register inventory.`);
  const name = fields.get("name");
  if (!name || typeof name.value !== "string" || !wellFormed(name.value) || !name.value.trim()) {
    fail("malformed-list", `Native list ${listId} has no valid name.`);
  }
  const deleted = fields.get("deleted");
  if (deleted) {
    if (typeof deleted.value !== "boolean") fail("malformed-list", `Native list ${listId} deleted flag is malformed.`);
    if (deleted.value) fail("list-deleted", `Native list ${listId} is deleted.`);
  }
}

/**
 * Pure projection of native tasks that may receive a new attachment in one
 * selected list. Mirrors native effective list/deletion/parent resolution and
 * excludes subtasks (a task with a parent that is not a project), deleted or
 * purged tasks and malformed records. The input register Map is never mutated.
 */
export function projectWebdavAttachmentTargets(registers, options) {
  if (!isPlainObject(options)) fail("invalid-options", "Attachment target options must be a plain object with listId.");
  for (const key of Object.keys(options)) {
    if (key !== "listId") fail("invalid-options", `Unsupported attachment target option: ${key}`);
  }
  const index = indexRegisters(registers);
  validateSelectedList(index, options.listId);
  const listId = options.listId;

  const taskFieldsById = index.byKind.get("task") ?? new Map();
  const ids = [...taskFieldsById.keys()].sort(compare);
  const idSet = new Set(ids);
  const liveLists = new Set(["inbox"]);
  for (const [candidate, fields] of index.byKind.get("list") ?? new Map()) {
    if (fields.get("deleted")?.value !== true) liveLists.add(candidate);
  }

  const nodes = new Map();
  const parentMap = new Map();
  const parentStamp = new Map();
  for (const id of ids) {
    const fields = taskFieldsById.get(id);
    const ownReasons = new Set();
    if (!idOk(id)) ownReasons.add("malformed:task:id");

    const listReg = fields.get("list");
    let listRaw = "inbox";
    if (listReg) {
      if (typeof listReg.value !== "string") ownReasons.add("malformed:task:list");
      else if (listReg.value) {
        listRaw = listReg.value;
        if (!idOk(listRaw)) ownReasons.add("malformed:task:list");
      }
    }

    const parentReg = fields.get("parent");
    let parentRaw = null;
    if (parentReg && parentReg.value !== null && parentReg.value !== "") {
      if (typeof parentReg.value !== "string") ownReasons.add("malformed:task:parent");
      else {
        parentRaw = parentReg.value;
        if (!idOk(parentRaw)) ownReasons.add("malformed:task:parent");
      }
    }
    parentStamp.set(id, parentReg?.stamp ?? "");

    const deletedReg = fields.get("deleted");
    const rawDeleted = deletedReg?.value === true;
    if (deletedReg && typeof deletedReg.value !== "boolean") ownReasons.add("malformed:task:deleted");
    const purgedReg = fields.get("purged");
    const rawPurged = purgedReg?.value === true;
    if (purgedReg && typeof purgedReg.value !== "boolean") ownReasons.add("malformed:task:purged");
    const projectReg = fields.get("project");
    if (projectReg && typeof projectReg.value !== "boolean") ownReasons.add("malformed:task:project");
    const project = projectReg?.value === true;

    const titleReg = fields.get("title");
    let title = null;
    if (!titleReg || typeof titleReg.value !== "string" || !wellFormed(titleReg.value)
      || !titleReg.value.trim()) {
      ownReasons.add("malformed:task:title");
    } else {
      title = titleReg.value;
    }

    nodes.set(id, {
      fields, ownReasons, listRaw, parentRaw, title, project,
      rawDeleted, rawPurged, gone: rawDeleted || rawPurged,
    });
    if (parentRaw && parentRaw !== id && idSet.has(parentRaw)) {
      parentMap.set(id, parentRaw);
    }
  }

  const settled = new Set();
  for (const start of ids) {
    const path = [];
    const onPath = new Set();
    let current = start;
    for (;;) {
      if (settled.has(current)) break;
      if (onPath.has(current)) {
        const from = path.indexOf(current);
        let cut = path[from];
        for (const candidate of path.slice(from)) {
          const candidateStamp = parentStamp.get(candidate) ?? "";
          const cutStamp = parentStamp.get(cut) ?? "";
          if (candidateStamp > cutStamp
            || (candidateStamp === cutStamp && candidate > cut)) cut = candidate;
        }
        parentMap.delete(cut);
        break;
      }
      onPath.add(current);
      path.push(current);
      if (!parentMap.has(current)) break;
      current = parentMap.get(current);
    }
    for (const visited of path) settled.add(visited);
  }

  const carriedReasons = (node) => {
    const out = new Set();
    for (const reason of node.ownReasons) {
      if (reason !== "malformed:task:title") out.add(reason);
    }
    return out;
  };

  const resolved = new Map();
  for (const id of ids) {
    if (resolved.has(id)) continue;
    const chain = [];
    let current = id;
    let base;
    for (;;) {
      if (resolved.has(current)) { base = resolved.get(current); break; }
      chain.push(current);
      const parent = parentMap.get(current);
      if (parent === undefined) {
        const node = nodes.get(current);
        const list = liveLists.has(node.listRaw) ? node.listRaw : "inbox";
        base = { list, deleted: node.gone, subtreeReasons: carriedReasons(node) };
        resolved.set(current, base);
        chain.pop();
        break;
      }
      current = parent;
    }
    for (let position = chain.length - 1; position >= 0; position -= 1) {
      const node = nodes.get(chain[position]);
      const subtreeReasons = new Set(base.subtreeReasons);
      for (const reason of carriedReasons(node)) subtreeReasons.add(reason);
      base = {
        list: base.list,
        deleted: base.deleted || node.gone,
        subtreeReasons,
      };
      resolved.set(chain[position], base);
    }
  }

  const tasks = [];
  const skipped = [];
  for (const id of ids) {
    const node = nodes.get(id);
    const outcome = resolved.get(id);
    const reasons = new Set(node.ownReasons);
    const parentId = parentMap.get(id);
    if (parentId !== undefined) {
      for (const reason of resolved.get(parentId).subtreeReasons) reasons.add(reason);
      if (nodes.get(parentId).project !== true) reasons.add("subtask");
    }
    if (node.rawDeleted) reasons.add("deleted");
    if (node.rawPurged) reasons.add("purged");
    if (outcome.deleted && !node.rawDeleted && !node.rawPurged) reasons.add("ancestor-deleted");
    if (outcome.list !== listId) {
      if (reasons.size) skipped.push({ id, title: node.title, reasons: [...reasons].sort(compare) });
      continue;
    }
    if (reasons.size) {
      skipped.push({ id, title: node.title, reasons: [...reasons].sort(compare) });
      continue;
    }
    tasks.push({ id, title: node.title });
  }
  tasks.sort((left, right) => compare(left.title, right.title) || compare(left.id, right.id));
  skipped.sort((left, right) => compare(left.id, right.id));
  return { listRemoteId: listId, tasks, skipped };
}

async function deterministicAttachmentId({ vaultId, taskId, name, mime, size, sha256 }) {
  const digest = await sha256Hex(UTF8.encode(canonicalJson({
    domain: "lists-browser-attachment-v1",
    vaultId, taskId, name, mime, size, sha256,
  })));
  const bytes = new Uint8Array(16);
  for (let index = 0; index < 16; index += 1) {
    bytes[index] = Number.parseInt(digest.slice(index * 2, index * 2 + 2), 16);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function inspectExistingAttachment(registers, attachmentId, expected) {
  const prefix = `attachment\u0000${attachmentId}\u0000`;
  const fields = new Map();
  for (const [key, register] of registers) {
    if (register?.id === attachmentId && register.kind !== "attachment") return "conflict";
    if (key.startsWith(prefix)) fields.set(register.field, register);
  }
  if (!fields.size) return null;
  const allowed = new Set(["task", "name", "mime", "size", "sha256", "deleted"]);
  for (const field of fields.keys()) {
    if (!allowed.has(field)) return "conflict";
  }
  const deleted = fields.get("deleted");
  if (deleted) {
    if (typeof deleted.value !== "boolean") return "conflict";
    if (deleted.value) return "conflict";
  }
  const matches = (field, value) => fields.has(field)
    && canonicalJson(fields.get(field).value) === canonicalJson(value);
  if (matches("task", expected.taskId)
    && matches("name", expected.name)
    && matches("mime", expected.mime)
    && matches("size", expected.size)
    && matches("sha256", expected.sha256)) {
    return "already";
  }
  return "conflict";
}

function taskWitness(registers, listId, taskId) {
  const entries = [];
  for (const [key, register] of registers) {
    if ((register?.kind === "task" && register.id === taskId)
      || (register?.kind === "list" && register.id === listId)) {
      entries.push([key, register.kind, register.id, register.field,
        canonicalJson(register.value), register.stamp]);
    }
  }
  entries.sort((left, right) => compare(left[0], right[0]));
  return canonicalJson(entries);
}

function normalizeSelection(options, { allowFile, allowPinned }) {
  if (!isPlainObject(options)) fail("invalid-selection", "WebDAV attachment options must be a plain object.");
  const allowed = [ "endpoint", "username", "password", "passphrase", "signal", "guard" ];
  if (allowFile) allowed.push("file", "listId", "taskId");
  if (allowPinned) allowed.push("vaultHeader", "vaultId");
  for (const key of Object.keys(options)) {
    if (!allowed.includes(key)) fail("invalid-selection", `Unsupported WebDAV attachment option: ${key}`);
  }
  if (options.guard !== undefined && typeof options.guard !== "function") {
    fail("invalid-selection", "The WebDAV attachment guard must be a function.");
  }
  let endpoint;
  let credentials;
  try {
    endpoint = canonicalEndpoint(options.endpoint);
    credentials = normalizeCredentials(options.username, options.password);
  } catch (error) {
    fail(typeof error?.code === "string" ? error.code : "invalid-selection",
      error?.message || "Invalid WebDAV selection.");
  }
  return {
    endpoint,
    username: credentials.username,
    password: credentials.password,
    account: credentials.account,
    passphrase: options.passphrase,
    listId: options.listId,
    taskId: options.taskId,
    vaultHeader: options.vaultHeader,
    vaultId: options.vaultId,
    file: options.file,
    signal: options.signal,
    guard: options.guard,
  };
}

function publicAttachment(receipt) {
  return {
    id: receipt.attachmentId,
    task: receipt.taskId,
    name: receipt.name,
    mime: receipt.mime,
    size: receipt.size,
    sha256: receipt.sha256,
  };
}

function failedResult(reason, message, details = {}, attachment = null) {
  return {
    state: "failed",
    reason,
    message: message ?? null,
    httpStatus: details.status ?? null,
    path: details.path ?? null,
    readback: false,
    verifiedBytes: 0,
    causeName: details.causeName ?? null,
    attachment,
  };
}

const receipts = new WeakMap();

// Standalone bounded staged receipt store. Preview only reads it when the
// database already exists and never creates it; the durable record is written
// only after the content-addressed blob is verified and immediately before the
// conditional metadata journal PUT is sent. It records the exact staged path,
// device, sequence, plaintext changes and selection digests (no keys,
// passphrases, passwords or vault header bytes). Unresolved records block any
// new staged path until the exact stage is confirmed or retried.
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

function stagedContentPayload(record) {
  return {
    version: record.version,
    scope: record.scope,
    endpoint: record.endpoint,
    account: record.account,
    vaultId: record.vaultId,
    format: record.format,
    listId: record.listId,
    taskId: record.taskId,
    attachmentId: record.attachmentId,
    name: record.name,
    mime: record.mime,
    size: record.size,
    sha256: record.sha256,
    headerSha256: record.headerSha256,
    taskWitnessDigest: record.taskWitnessDigest,
    path: record.path,
    device: record.device,
    seq: record.seq,
    changes: record.changes,
  };
}

async function stagedContentDigest(record) {
  return sha256Hex(UTF8.encode(canonicalJson(stagedContentPayload(record))));
}

async function assertStagedContentDigest(record) {
  const digest = await stagedContentDigest(record);
  if (digest !== record.contentDigest) {
    fail("staged-corrupt",
      "A retained attachment staged receipt failed its content digest check; resolve it before another write.");
  }
  return record;
}

function assertStagedFreshness(record, inventory) {
  const affected = [];
  if (inventory?.registers instanceof Map) {
    const attachmentPrefix = `attachment\u0000${record.attachmentId}\u0000`;
    const taskPrefix = `task\u0000${record.taskId}\u0000`;
    const listPrefix = `list\u0000${record.listId}\u0000`;
    for (const [key, register] of inventory.registers) {
      if (typeof key !== "string" || typeof register?.stamp !== "string") continue;
      if (key.startsWith(attachmentPrefix) || key.startsWith(taskPrefix) || key.startsWith(listPrefix)) {
        affected.push(register.stamp);
      }
    }
  }
  let previous = null;
  for (const stamp of affected) {
    if (previous === null || stamp > previous) previous = stamp;
  }
  for (const change of record.changes) {
    if (previous !== null && !(change.stamp > previous)) {
      fail("staged-corrupt",
        `Retained attachment staged receipt at ${record.path} has a staged stamp that is not strictly fresh and monotonic against the current affected register HLC (${change.stamp}); the staged receipt remains pending.`);
    }
    previous = change.stamp;
  }
}

async function stageDbPresent() {
  if (!globalThis.indexedDB || typeof globalThis.indexedDB.databases !== "function") {
    fail("staged-store-unavailable",
      "IndexedDB database listing is unavailable; attachment creation cannot rule out retained staged receipts without creating storage.");
  }
  let databases;
  try {
    databases = await globalThis.indexedDB.databases();
  } catch {
    fail("staged-store-unavailable",
      "IndexedDB database listing failed; attachment creation cannot rule out retained staged receipts without creating storage.");
  }
  if (!Array.isArray(databases)) {
    fail("staged-store-unavailable",
      "IndexedDB database listing returned an invalid result; attachment creation cannot rule out retained staged receipts without creating storage.");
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
  try { db = await openExistingStageDb(); } catch {
    fail("staged-store-unavailable", "Could not read retained attachment staged receipts.");
  }
  try {
    if (!db.objectStoreNames.contains(STAGE_STORE_NAME)) return [];
    const transaction = db.transaction(STAGE_STORE_NAME, "readonly");
    const done = transactionDone(transaction);
    const rows = await requestResult(transaction.objectStore(STAGE_STORE_NAME).getAll());
    await done;
    return Array.isArray(rows) ? rows : [];
  } catch {
    fail("staged-store-unavailable", "Could not read retained attachment staged receipts.");
  } finally {
    db.close();
  }
}

function validateStagedRecord(record) {
  const corrupt = () => fail("staged-corrupt",
    "A retained attachment staged receipt is malformed; resolve it before another write.");
  if (!isPlainObject(record) || record.version !== 1
    || typeof record.scope !== "string"
    || typeof record.endpoint !== "string" || !record.endpoint
    || typeof record.account !== "string"
    || !idOk(record.vaultId) || record.format !== 4
    || !idOk(record.listId) || !idOk(record.taskId) || !idOk(record.attachmentId)
    || typeof record.name !== "string" || !wellFormed(record.name)
    || CONTROL_RE.test(record.name) || !record.name.trim()
    || UTF8.encode(record.name).byteLength > MAX_NAME_BYTES
    || typeof record.mime !== "string" || !wellFormed(record.mime) || !record.mime.trim()
    || !Number.isSafeInteger(record.size) || record.size <= 0 || record.size > MAX_ATTACHMENT_BYTES
    || typeof record.sha256 !== "string" || !SHA256_RE.test(record.sha256)
    || typeof record.headerSha256 !== "string" || !SHA256_RE.test(record.headerSha256)
    || typeof record.taskWitnessDigest !== "string" || !SHA256_RE.test(record.taskWitnessDigest)
    || typeof record.contentDigest !== "string" || !SHA256_RE.test(record.contentDigest)
    || typeof record.path !== "string" || typeof record.device !== "string"
    || !DEVICE_RE.test(record.device)
    || !Number.isSafeInteger(record.seq) || record.seq < 1 || record.seq > 9999999999
    || !Array.isArray(record.changes) || record.changes.length !== ATTACHMENT_FIELDS.length) corrupt();
  const match = STAGE_PATH_RE.exec(record.path);
  if (!match || match[1] !== record.device || Number(match[2]) !== record.seq) corrupt();
  if (record.scope !== canonicalJson([record.endpoint, record.account, record.vaultId])) corrupt();
  const expectedValues = {
    task: record.taskId,
    name: record.name,
    mime: record.mime,
    size: record.size,
    sha256: record.sha256,
  };
  const seenFields = new Set();
  let previousStamp = null;
  for (const change of record.changes) {
    if (!isPlainObject(change) || change.id !== record.attachmentId
      || typeof change.field !== "string" || !hasOwn(expectedValues, change.field)
      || !hasOwn(change, "value") || typeof change.stamp !== "string") corrupt();
    const stampMatch = NATIVE_STAMP_RE.exec(change.stamp);
    if (!stampMatch || change.stamp.length !== 30 || stampMatch[3] !== record.device
      || Number.parseInt(stampMatch[1], 16) === 0) corrupt();
    if (previousStamp !== null && !(change.stamp > previousStamp)) corrupt();
    previousStamp = change.stamp;
    if (canonicalJson(change.value) !== canonicalJson(expectedValues[change.field])) corrupt();
    if (seenFields.has(change.field)) corrupt();
    seenFields.add(change.field);
  }
  if (seenFields.size !== ATTACHMENT_FIELDS.length) corrupt();
  try {
    const bytes = encodeAttachmentBatch(record.device, record.seq, record.changes);
    if (!(bytes instanceof Uint8Array) || !bytes.byteLength
      || bytes.byteLength > MAX_LOG_BATCH_BYTES) corrupt();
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
  if (!globalThis.indexedDB) {
    fail("staged-store-unavailable",
      "A durable staged attachment receipt is required before writing metadata; IndexedDB is unavailable.");
  }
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
    fail("staged-store-unavailable",
      "Could not persist the staged attachment receipt; no attachment metadata was written.");
  }
  try {
    const transaction = db.transaction(STAGE_STORE_NAME, "readwrite");
    const done = transactionDone(transaction);
    transaction.objectStore(STAGE_STORE_NAME).put(record);
    await done;
  } catch {
    fail("staged-store-unavailable",
      "Could not persist the staged attachment receipt; no attachment metadata was written.");
  } finally {
    db.close();
  }
}

async function maybeDeleteStageDb() {
  if (!globalThis.indexedDB || !(await stageDbPresent())) return;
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
  try { present = await stageDbPresent(); } catch {
    fail("staged-store-unavailable", "Could not clear the attachment staged receipt.");
  }
  if (!present) return;
  let db;
  try { db = await openExistingStageDb(); } catch {
    fail("staged-store-unavailable", "Could not clear the attachment staged receipt.");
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
    fail("staged-store-unavailable", "Could not clear the attachment staged receipt.");
  } finally {
    db.close();
  }
  await maybeDeleteStageDb();
}

async function deleteStagedRecordQuietly(scope) {
  try { await deleteStagedScopes([scope]); } catch { /* retained receipt stays verifiable/resolvable */ }
}

function stageMatchesSelection(record, expected) {
  return record.endpoint === expected.endpoint
    && record.account === expected.account
    && record.vaultId === expected.vaultId
    && record.format === 4
    && record.listId === expected.listId
    && record.taskId === expected.taskId
    && record.attachmentId === expected.attachmentId
    && record.name === expected.name
    && record.mime === expected.mime
    && record.size === expected.size
    && record.sha256 === expected.sha256
    && record.headerSha256 === expected.headerSha256
    && record.taskWitnessDigest === expected.taskWitnessDigest;
}

async function fetchStagedJournalBytes(options, path) {
  let url;
  try {
    const base = new URL(options.endpoint);
    url = new URL(path, base);
    if (url.origin !== base.origin || url.pathname !== `${base.pathname}${path}`
      || url.username || url.password || url.search || url.hash) {
      return { ok: false, reason: "invalid-path" };
    }
  } catch {
    return { ok: false, reason: "invalid-path" };
  }
  const auth = basicAuth(options.username, options.password);
  const headers = auth ? { Authorization: auth } : {};
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  const canListen = typeof options.signal?.addEventListener === "function";
  if (canListen) options.signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS);
  try {
    let response;
    try {
      response = await fetch(url.href, {
        method: "GET",
        headers,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
    } catch {
      return { ok: false, reason: options.signal?.aborted ? "aborted" : timedOut ? "timeout" : "network" };
    }
    const cancel = async () => { try { await response.body?.cancel(); } catch { /* closed */ } };
    if (response.status === 401) { await cancel(); return { ok: false, reason: "unauthorized" }; }
    if (response.status === 403) { await cancel(); return { ok: false, reason: "forbidden" }; }
    if (response.status === 404) { await cancel(); return { ok: false, reason: "missing" }; }
    if (response.status !== 200) {
      await cancel();
      return { ok: false, reason: "http-status", status: response.status };
    }
    const declared = response.headers.get("content-length");
    if (declared !== null && (!/^\d+$/.test(declared.trim()) || Number(declared) > MAX_STAGED_READ_BYTES)) {
      await cancel();
      return { ok: false, reason: "too-large" };
    }
    let bytes;
    if (!response.body) {
      try { bytes = new Uint8Array(await response.arrayBuffer()); }
      catch { return { ok: false, reason: "read-failed" }; }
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
  } finally {
    clearTimeout(timer);
    if (canListen) options.signal.removeEventListener("abort", abort);
  }
}

async function confirmStagedVisible(staged, transferOptions, pinned) {
  let post;
  try {
    post = await stableInventory(transferOptions, pinned);
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof WebdavAttachmentCreateError
        ? error.code : (typeof error?.code === "string" ? error.code : "inventory-unavailable"),
    };
  }
  if (post.vault.id !== staged.vaultId || post.vault.format !== staged.format) {
    return { ok: false, reason: "vault-changed" };
  }
  const postDigest = await sha256Hex(post.vaultHeader);
  if (postDigest !== staged.headerSha256) return { ok: false, reason: "vault-changed" };
  const verified = await verifyStagedJournal(staged, post, transferOptions, pinned);
  if (!verified.ok) return { ok: false, reason: verified.reason };
  return { ok: true, post };
}

async function verifyStagedJournal(record, inventory, options, pinned) {
  try {
    if (record.vaultId !== inventory.vault.id || record.format !== inventory.vault.format) {
      return { ok: false, reason: "vault-changed" };
    }
    const listed = Array.isArray(inventory.listedPaths) && inventory.listedPaths.includes(record.path);
    const expected = encodeAttachmentBatch(record.device, record.seq, record.changes);
    if (!(expected instanceof Uint8Array) || !expected.byteLength
      || expected.byteLength > MAX_LOG_BATCH_BYTES) {
      return { ok: false, reason: "invalid-batch" };
    }
    const object = await fetchStagedJournalBytes(options, record.path);
    if (!object.ok) return { ok: false, reason: object.reason, status: object.status ?? null };
    if (pinned.format !== 4) return { ok: false, reason: "unsupported-vault" };
    let handle;
    try { handle = await unlockSealedVault(options.passphrase, record.vaultId, pinned.header); }
    catch (error) {
      return { ok: false, reason: error?.code === "wrong-passphrase" ? "wrong-passphrase" : "unlock-failed" };
    }
    let opened;
    try { opened = handle.open(record.path, object.bytes); }
    catch { return { ok: false, reason: "byte-conflict" }; }
    if (!(opened instanceof Uint8Array) || !bytesEqual(opened, expected)) {
      return { ok: false, reason: "byte-conflict" };
    }
    if (!listed) return { ok: false, exact: true, reason: "not-listed" };
    return { ok: true, exact: true };
  } catch {
    return { ok: false, reason: "verify-failed" };
  }
}

/**
 * Read-only preview of one new attachment for an existing format-4 task.
 * Returns { state: "ready" | "already", vaultId, format, listId, taskId,
 * taskTitle, name, mime, size, sha256, attachmentId }. No remote state is
 * changed and no credential or passphrase is returned or retained.
 */
export async function previewWebdavAttachmentCreate(options = {}) {
  const input = normalizeSelection(options, { allowFile: true, allowPinned: true });
  if (!idOk(input.listId)) fail("invalid-list-id", "A native list id is required.");
  if (!idOk(input.taskId)) fail("invalid-task-id", "A native task id is required.");
  let pinned = null;
  if (input.vaultHeader !== undefined) {
    pinned = parsePinned(input.vaultHeader);
    if (pinned.format !== 4) fail("unsupported-vault", "Only encrypted format-4 WebDAV vaults support new attachments.");
    validatePassphrase(input.passphrase);
  }
  let file;
  try { file = await readFileInput(input.file); }
  catch (error) {
    if (error instanceof WebdavAttachmentCreateError) throw error;
    fail("invalid-file", error?.message || "The selected file is invalid.");
  }
  // Preview remains read-only and never opens or creates IndexedDB; if the
  // browser cannot enumerate existing databases, it must fail closed rather
  // than assume no staged receipt exists.
  await stageDbPresent();
  if (!pinned) {
    try {
      const preflight = await readWebdavInventory({
        endpoint: input.endpoint,
        username: input.username,
        password: input.password,
        passphrase: input.passphrase,
        signal: input.signal,
      });
      checkInventoryShape(preflight, input.endpoint);
      pinned = parsePinned(preflight.vaultHeader);
    } catch (error) {
      if (error instanceof WebdavAttachmentCreateError) throw error;
      fail(typeof error?.code === "string" ? error.code : "inventory-failed",
        error?.message || "WebDAV inventory failed.", { status: error?.status ?? null });
    }
    if (pinned.format !== 4) fail("unsupported-vault", "Only encrypted format-4 WebDAV vaults support new attachments.");
    validatePassphrase(input.passphrase);
  }
  return withVaultLock(webdavLockIdentity(input.endpoint, pinned.id), input.signal, async () => {
    if (input.signal?.aborted) fail("aborted", "The WebDAV attachment preview was cancelled.");
    await runAttachmentGuard(input.guard, {
      phase: "preview", endpoint: input.endpoint, vaultId: pinned.id,
      listId: input.listId, taskId: input.taskId,
    });
    const inventory = await stableInventory(input, pinned);
    if (input.vaultId !== undefined && input.vaultId !== inventory.vault.id) {
      fail("vault-mismatch", "The inspected WebDAV vault id does not match the vault that answered.");
    }
    const projection = projectWebdavAttachmentTargets(inventory.registers, { listId: input.listId });
    const target = projection.tasks.find((task) => task.id === input.taskId);
    if (!target) {
      const skipped = projection.skipped.find((task) => task.id === input.taskId);
      if (skipped) {
        const code = skipped.reasons.includes("subtask") ? "subtask" : "ineligible-task";
        fail(code, `Task ${input.taskId} cannot receive attachments (${skipped.reasons.join("+")}).`);
      }
      fail("task-not-found", `Task ${input.taskId} is not a live task in the selected native list.`);
    }
    const attachmentId = await deterministicAttachmentId({
      vaultId: inventory.vault.id,
      taskId: input.taskId,
      name: file.name,
      mime: file.mime,
      size: file.size,
      sha256: file.sha256,
    });
    const expected = {
      taskId: input.taskId, name: file.name, mime: file.mime, size: file.size, sha256: file.sha256,
    };
    const existing = inspectExistingAttachment(inventory.registers, attachmentId, expected);
    if (existing === "conflict") {
      fail("id-conflict", "The deterministic attachment id is already used by incompatible native state.");
    }
    const headerSha256 = await sha256Hex(pinned.bytes);
    const taskWitnessDigest = await sha256Hex(UTF8.encode(
      taskWitness(inventory.registers, input.listId, input.taskId),
    ));
    const matchInfo = {
      endpoint: input.endpoint,
      account: input.account,
      vaultId: inventory.vault.id,
      listId: input.listId,
      taskId: input.taskId,
      attachmentId,
      name: file.name,
      mime: file.mime,
      size: file.size,
      sha256: file.sha256,
      headerSha256,
      taskWitnessDigest,
    };
    // Preview stays read-only: it may inspect an existing staged receipt but
    // never creates or deletes one. A receipt for this exact verified selection
    // is recoverable; any unresolved receipt for another selection still blocks
    // allocating a new path.
    const staged = await readStagedRecords({
      endpoint: input.endpoint, account: input.account, vaultId: inventory.vault.id,
    });
    const stagedMatch = staged.find((record) => stageMatchesSelection(record, matchInfo)) ?? null;
    if (staged.length && !stagedMatch && existing !== "already") {
      fail("unresolved-attachment",
        `A staged attachment journal at ${staged[0].path} is unresolved; resolve that exact staged path before another attachment.`);
    }
    if (!existing && !stagedMatch) {
      if (!Number.isSafeInteger(inventory.appendCapacity) || inventory.appendCapacity < 1) {
        fail("append-capacity", "The WebDAV vault has no stable fresh append capacity; nothing was written.");
      }
    }
    const shown = {
      state: existing === "already" && !stagedMatch ? "already" : "ready",
      vaultId: inventory.vault.id,
      format: inventory.vault.format,
      listId: input.listId,
      taskId: input.taskId,
      taskTitle: target.title,
      name: file.name,
      mime: file.mime,
      size: file.size,
      sha256: file.sha256,
      attachmentId,
    };
    receipts.set(shown, {
      endpoint: input.endpoint,
      account: input.account,
      vaultId: inventory.vault.id,
      format: inventory.vault.format,
      vaultHeader: new Uint8Array(pinned.bytes),
      headerSha256,
      listId: input.listId,
      taskId: input.taskId,
      taskTitle: target.title,
      taskWitness: taskWitness(inventory.registers, input.listId, input.taskId),
      taskWitnessDigest,
      name: file.name,
      mime: file.mime,
      size: file.size,
      sha256: file.sha256,
      attachmentId,
    });
    return shown;
  });
}

async function requestChecked(url, { method, headers = {}, body }, signal) {
  if (signal?.aborted) fail("aborted", "The WebDAV attachment operation was cancelled.");
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  const canListen = typeof signal?.addEventListener === "function";
  if (canListen) signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS);
  try {
    let response;
    try {
      const options = {
        method,
        headers,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      };
      if (body !== undefined) options.body = body;
      response = await fetch(url, options);
    } catch (error) {
      if (signal?.aborted) fail("aborted", "The WebDAV attachment operation was cancelled.", { causeName: error?.name });
      if (timedOut) fail("timeout", "The WebDAV request timed out.", { causeName: error?.name });
      fail("network-or-cors", "Network or CORS error during the WebDAV attachment operation.", { causeName: error?.name });
    }
    return response;
  } finally {
    clearTimeout(timer);
    if (canListen) signal.removeEventListener("abort", abort);
  }
}

const cancelBody = async (response) => {
  try { await response.body?.cancel(); } catch { /* already closed or locked */ }
};

async function verifyPinnedVault(endpoint, username, password, pinned, signal) {
  if (pinned.format !== 4) fail("unsupported-vault", "Only encrypted format-4 WebDAV vaults support new attachments.");
  const base = new URL(endpoint);
  const url = new URL("lists/vault.json", base);
  if (url.origin !== base.origin || url.pathname !== `${base.pathname}lists/vault.json`
    || url.username || url.password || url.search || url.hash) {
    fail("invalid-endpoint", "The WebDAV endpoint is not canonical.");
  }
  const auth = basicAuth(username, password);
  const headers = auth ? { Authorization: auth } : {};
  const response = await requestChecked(url.href, { method: "GET", headers }, signal);
  const status = response.status;
  if (status === 401) { await cancelBody(response); fail("unauthorized", "401 Unauthorized during vault verification.", { status }); }
  if (status === 403) { await cancelBody(response); fail("forbidden", "403 Forbidden during vault verification.", { status }); }
  if (status === 404) { await cancelBody(response); fail("vault-missing", "The pinned vault header is missing.", { status }); }
  if (status !== 200) { await cancelBody(response); fail("vault-unreadable", `Vault verification answered ${status}.`, { status }); }
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared.trim()) || Number(declared) > MAX_VAULT_BYTES)) {
    await cancelBody(response);
    fail("vault-unreadable", "The vault header is over the size bound.", { status });
  }
  let bytes;
  if (!response.body) {
    let raw;
    try { raw = new Uint8Array(await response.arrayBuffer()); }
    catch (error) { fail("vault-unreadable", "The vault header could not be read.", { status, causeName: error?.name }); }
    bytes = raw;
  } else {
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        size += step.value.byteLength;
        if (size > MAX_VAULT_BYTES) {
          try { await reader.cancel(); } catch { /* closed */ }
          fail("vault-unreadable", "The vault header is over the size bound.", { status });
        }
        chunks.push(step.value);
      }
    } catch (error) {
      if (error instanceof WebdavAttachmentCreateError) throw error;
      fail("vault-unreadable", "The vault header could not be read.", { status, causeName: error?.name });
    } finally {
      try { reader.releaseLock(); } catch { /* released */ }
    }
    bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  }
  if (!bytes.byteLength || bytes.byteLength > MAX_VAULT_BYTES) {
    fail("vault-unreadable", "The vault header is empty or too large.", { status });
  }
  const mismatch = headerFailure(bytes, pinned);
  if (mismatch) {
    fail(mismatch, mismatch === "wrong-vault"
      ? "A different WebDAV vault answered at the pinned endpoint."
      : "The pinned WebDAV vault header changed before folder creation.", { status });
  }
}

async function ensureBlobFolders(endpoint, username, password, pinned, physicalPath, signal) {
  const match = BLOB_PATH_RE.exec(physicalPath);
  if (!match) fail("invalid-path", "The attachment physical blob path is not canonical.");
  const base = new URL(endpoint);
  const auth = basicAuth(username, password);
  const headers = auth ? { Authorization: auth } : {};
  const folders = ["lists/blobs", `lists/blobs/${match[1]}`];
  for (const relative of folders) {
    await verifyPinnedVault(endpoint, username, password, pinned, signal);
    const url = new URL(`${relative}/`, base);
    if (url.origin !== base.origin || url.pathname !== `${base.pathname}${relative}/`
      || url.username || url.password || url.search || url.hash) {
      fail("invalid-endpoint", "The WebDAV folder path is not canonical.");
    }
    const response = await requestChecked(url.href, { method: "MKCOL", headers }, signal);
    const status = response.status;
    await cancelBody(response);
    if (status === 201 || status === 200 || status === 204 || status === 405) continue;
    if (status === 401) fail("unauthorized", "401 Unauthorized while creating the blob folder.", { status });
    if (status === 403) fail("forbidden", "403 Forbidden while creating the blob folder.", { status });
    if (status === 409) fail("collection-missing", "A parent blob folder is missing; it cannot be created safely.", { status });
    fail("folder-create-failed", `Could not create the blob folder ${relative} (HTTP ${status}).`, { status });
  }
}

async function uploadBlobWithFolders(options) {
  const uploadOptions = {
    endpoint: options.endpoint,
    username: options.username,
    password: options.password,
    passphrase: options.passphrase,
    vaultHeader: new Uint8Array(options.pinned.bytes),
    metadata: { sha256: options.sha256, size: options.size },
    bytes: options.bytes,
    signal: options.signal,
  };
  let result = await uploadWebdavAttachment(uploadOptions);
  if (result.state === "uploaded") return result;
  if (result.state === "failed" && result.reason === "collection-missing") {
    if (options.pinned.format !== 4) {
      fail("unsupported-vault", "Only encrypted format-4 WebDAV vaults support new attachments.");
    }
    if (typeof result.physicalPath !== "string" || !BLOB_PATH_RE.test(result.physicalPath)
      || result.physicalPath === result.path) {
      fail("invalid-path", "The upload did not report a separated physical blob path.");
    }
    await ensureBlobFolders(
      options.endpoint, options.username, options.password,
      options.pinned, result.physicalPath, options.signal,
    );
    result = await uploadWebdavAttachment(uploadOptions);
  }
  return result;
}

function chooseDevice(inventory) {
  const used = new Set(Object.keys(inventory.cursors ?? {}));
  for (const source of inventory.sources ?? []) {
    if (typeof source?.device === "string") used.add(source.device);
  }
  const names = new Set(inventory.collections?.["lists/log"]?.names ?? []);
  for (const collection of Object.values(inventory.collections ?? {})) {
    for (const name of collection?.names ?? []) {
      const match = /^([0-9a-f]{12})-/.exec(name);
      if (match) used.add(match[1]);
    }
  }
  if (!globalThis.crypto?.getRandomValues) {
    fail("device-unavailable", "Secure random attachment device generation is unavailable.");
  }
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6));
    const device = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    const name = `${device}-${String(1).padStart(10, "0")}.jsonl`;
    if (!used.has(device) && !names.has(name)) return device;
  }
  fail("device-unavailable", "Could not allocate an unused attachment log device identifier.");
}

function encodeAttachmentBatch(device, seq, changes) {
  const header = JSON.stringify({ v: 2, device, seq, count: changes.length });
  const lines = [header];
  for (const change of changes) {
    lines.push(JSON.stringify({
      k: "attachment",
      i: change.id,
      f: change.field,
      v: change.value,
      t: change.stamp,
    }));
  }
  return UTF8.encode(`${lines.join("\n")}\n`);
}

async function buildStageRecord({ receipt, inventory }) {
  const device = chooseDevice(inventory);
  const seq = 1;
  const path = `lists/log/${device}-${String(seq).padStart(10, "0")}.jsonl`;
  const clock = createWebdavClock(inventory.registers);
  const now = Date.now();
  const fields = [
    ["task", receipt.taskId],
    ["name", receipt.name],
    ["mime", receipt.mime],
    ["size", receipt.size],
    ["sha256", receipt.sha256],
  ];
  const changes = fields.map(([field, value]) => ({
    id: receipt.attachmentId,
    field,
    value,
    stamp: tickWebdavClock(clock, now, device),
  }));
  const bytes = encodeAttachmentBatch(device, seq, changes);
  if (bytes.byteLength > MAX_LOG_BATCH_BYTES) {
    fail("batch-too-large", "The attachment metadata batch exceeds the 1 MiB transport byte limit.");
  }
  const record = {
    version: 1,
    scope: stagedScope({
      endpoint: receipt.endpoint, account: receipt.account, vaultId: inventory.vault.id,
    }),
    endpoint: receipt.endpoint,
    account: receipt.account,
    vaultId: inventory.vault.id,
    format: 4,
    listId: receipt.listId,
    taskId: receipt.taskId,
    attachmentId: receipt.attachmentId,
    name: receipt.name,
    mime: receipt.mime,
    size: receipt.size,
    sha256: receipt.sha256,
    headerSha256: receipt.headerSha256,
    taskWitnessDigest: receipt.taskWitnessDigest,
    device,
    seq,
    path,
    changes,
  };
  const contentDigest = await stagedContentDigest(record);
  record.contentDigest = contentDigest;
  validateStagedRecord(record);
  return { record, bytes: new Uint8Array(bytes) };
}

function stagedBytes(record) {
  const bytes = encodeAttachmentBatch(record.device, record.seq, record.changes);
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > MAX_LOG_BATCH_BYTES) {
    fail("invalid-batch", "The staged attachment metadata batch is malformed.");
  }
  return new Uint8Array(bytes);
}

/**
 * Confirm a preview returned by previewWebdavAttachmentCreate. The same file
 * bytes/name/size/SHA-256 must be supplied again. Returns state:
 *   "created" | "already" | "pending" | "failed"
 * "created" means the blob was uploaded and verified first, then the exact
 * native attachment metadata batch was conditionally appended and read back.
 * "pending" means an uncertain response left the planned batch staged; call
 * apply again explicitly with the same preview to retry without duplication.
 * No credential, passphrase or vault header is returned or persisted.
 */
export async function applyWebdavAttachmentCreate(options = {}, preview = null) {
  const receipt = receipts.get(preview);
  if (!receipt) {
    return failedResult("invalid-preview",
      "The attachment preview was not produced by previewWebdavAttachmentCreate; preview again.");
  }
  let attachment = publicAttachment(receipt);
  try {
    if (!isPlainObject(options)) fail("invalid-selection", "WebDAV attachment options must be a plain object.");
    const allowed = ["endpoint", "username", "password", "passphrase", "file", "signal", "guard"];
    for (const key of Object.keys(options)) {
      if (!allowed.includes(key)) fail("invalid-selection", `Unsupported WebDAV attachment option: ${key}`);
    }
    if (options.guard !== undefined && typeof options.guard !== "function") {
      fail("invalid-selection", "The WebDAV attachment guard must be a function.");
    }
    let endpoint;
    let credentials;
    try {
      endpoint = canonicalEndpoint(options.endpoint);
      credentials = normalizeCredentials(options.username, options.password);
    } catch (error) {
      fail(typeof error?.code === "string" ? error.code : "invalid-selection",
        error?.message || "Invalid WebDAV selection.");
    }
    if (endpoint !== receipt.endpoint || credentials.account !== receipt.account) {
      fail("preview-mismatch", "The attachment preview does not match the selected endpoint or account.");
    }
    if (receipt.format !== 4) fail("unsupported-vault", "Only encrypted format-4 WebDAV vaults support new attachments.");
    validatePassphrase(options.passphrase);
    const file = await readFileInput(options.file);
    if (file.name !== receipt.name || file.size !== receipt.size
      || file.sha256 !== receipt.sha256 || file.mime !== receipt.mime) {
      fail("file-mismatch", "The selected file changed after preview; preview again before uploading.");
    }
    const pinned = parsePinned(receipt.vaultHeader);
    if (pinned.id !== receipt.vaultId || pinned.format !== 4) {
      fail("invalid-preview", "The attachment preview vault pin is invalid.");
    }
    const headerSha256 = await sha256Hex(receipt.vaultHeader);
    if (headerSha256 !== receipt.headerSha256) {
      fail("invalid-preview", "The attachment preview vault pin changed.");
    }
    // Never assume there is no retained staged receipt when the browser
    // cannot enumerate IndexedDB databases.
    await stageDbPresent();
    const matchInfo = {
      endpoint,
      account: credentials.account,
      vaultId: receipt.vaultId,
      listId: receipt.listId,
      taskId: receipt.taskId,
      attachmentId: receipt.attachmentId,
      name: receipt.name,
      mime: receipt.mime,
      size: receipt.size,
      sha256: receipt.sha256,
      headerSha256: receipt.headerSha256,
      taskWitnessDigest: receipt.taskWitnessDigest,
    };
    return await withVaultLock(webdavLockIdentity(endpoint, receipt.vaultId), options.signal, async () => {
      await requireWebdavWriteReady(endpoint);
      if (options.signal?.aborted) fail("aborted", "The WebDAV attachment upload was cancelled.");
      await runAttachmentGuard(options.guard, {
        phase: "apply", endpoint, vaultId: receipt.vaultId,
        listId: receipt.listId, taskId: receipt.taskId,
      });
      const inventory = await stableInventory({
        endpoint,
        username: credentials.username,
        password: credentials.password,
        passphrase: options.passphrase,
        signal: options.signal,
      }, pinned);
      if (inventory.vault.id !== receipt.vaultId) {
        fail("vault-mismatch", "The inspected WebDAV vault id does not match the vault that answered.");
      }
      const projection = projectWebdavAttachmentTargets(inventory.registers, { listId: receipt.listId });
      const target = projection.tasks.find((task) => task.id === receipt.taskId);
      if (!target) {
        const skipped = projection.skipped.find((task) => task.id === receipt.taskId);
        const code = skipped?.reasons?.includes("subtask") ? "subtask" : "task-not-found";
        fail(code, `Task ${receipt.taskId} is no longer available for a new attachment.`);
      }
      if (target.title !== receipt.taskTitle
        || taskWitness(inventory.registers, receipt.listId, receipt.taskId) !== receipt.taskWitness) {
        fail("stale-preview", "The selected task or list changed after preview; preview again.");
      }
      const expected = {
        taskId: receipt.taskId,
        name: receipt.name,
        mime: receipt.mime,
        size: receipt.size,
        sha256: receipt.sha256,
      };
      const existing = inspectExistingAttachment(inventory.registers, receipt.attachmentId, expected);
      if (existing === "conflict") {
        fail("id-conflict", "The deterministic attachment id is already used by incompatible native state.");
      }
      // An unresolved durable staged receipt is authoritative: never allocate
      // a new metadata journal path while any receipt exists for this vault.
      const stagedRecords = await readStagedRecords({
        endpoint, account: credentials.account, vaultId: receipt.vaultId,
      });
      let staged = null;
      if (stagedRecords.length) {
        staged = stagedRecords.find((record) => stageMatchesSelection(record, matchInfo)) ?? null;
        if (!staged) {
          fail("unresolved-attachment",
            `A staged attachment journal at ${stagedRecords[0].path} is unresolved; only that exact staged attachment may be retried.`);
        }
        const verified = await verifyStagedJournal(staged, inventory, {
          endpoint,
          username: credentials.username,
          password: credentials.password,
          passphrase: options.passphrase,
          signal: options.signal,
        }, pinned);
        if (verified.ok && verified.exact) {
          await deleteStagedRecordQuietly(staged.scope);
          return {
            state: "already",
            reason: null,
            message: "The staged attachment metadata is already committed and visible in the vault.",
            written: false,
            httpStatus: null,
            path: staged.path,
            readback: true,
            verifiedBytes: receipt.size,
            metadataBytes: stagedBytes(staged).byteLength,
            attachment,
          };
        }
        if (verified.exact && verified.reason === "not-listed") {
          return {
            state: "pending",
            reason: "not-listed",
            message: "The staged attachment metadata is exact but not yet visible in the vault listing; confirm again later.",
            phase: "metadata",
            requiresConfirmation: true,
            written: false,
            httpStatus: null,
            path: staged.path,
            readback: false,
            verifiedBytes: 0,
            attachment,
          };
        }
        if (verified.reason !== "missing") {
          if (verified.reason === "aborted") {
            fail("aborted", "The WebDAV attachment upload was cancelled.");
          }
          if (["network", "timeout", "read-failed", "too-large", "verify-failed"].includes(verified.reason)) {
            return {
              state: "pending",
              reason: verified.reason === "network" ? "network-or-cors" : verified.reason,
              message: "The staged attachment journal could not be verified yet; confirm again later.",
              phase: "metadata",
              requiresConfirmation: true,
              written: false,
              httpStatus: verified.status ?? null,
              path: staged.path,
              readback: false,
              verifiedBytes: 0,
              attachment,
            };
          }
          fail(verified.reason,
            `The staged attachment journal at ${staged.path} could not be verified (${verified.reason}); it remains pending.`, {
              status: verified.status ?? null, path: staged.path,
            });
        }
        if (existing === "already") fail("unresolved-attachment", "Attachment metadata is present, but the retained journal path is not verifiable.");
      } else if (existing === "already") {
        return {
          state: "already", reason: null, message: "The attachment metadata is already present on this task.",
          written: false, httpStatus: null, path: null, readback: false, verifiedBytes: 0, attachment,
        };
      }
      if (staged) assertStagedFreshness(staged, inventory);
      if (!staged) {
        if (!Number.isSafeInteger(inventory.appendCapacity) || inventory.appendCapacity < 1) {
          fail("append-capacity", "The WebDAV vault has no stable fresh append capacity; nothing was written.");
        }
      }
      const upload = await uploadBlobWithFolders({
        endpoint,
        username: credentials.username,
        password: credentials.password,
        passphrase: options.passphrase,
        pinned,
        sha256: receipt.sha256,
        size: receipt.size,
        bytes: file.bytes,
        signal: options.signal,
      });
      if (upload.state === "pending") {
        return {
          state: "pending",
          reason: upload.reason || "pending",
          message: "The blob upload is uncertain; confirm again to retry the same content-addressed blob.",
          phase: "blob",
          requiresConfirmation: true,
          written: false,
          httpStatus: null,
          path: upload.path ?? null,
          readback: false,
          verifiedBytes: 0,
          attachment,
        };
      }
      if (upload.state !== "uploaded" || upload.readback !== true
        || upload.verifiedBytes !== receipt.size) {
        fail(upload.reason || "upload-failed", "The attachment blob was not verified in the vault.", {
          status: upload.httpStatus ?? null, path: upload.path ?? null, causeName: upload.causeName ?? null,
        });
      }
      if (options.signal?.aborted) fail("aborted", "The WebDAV attachment upload was cancelled.");
      let stage;
      let bytes;
      if (staged) {
        stage = staged;
        bytes = stagedBytes(staged);
      } else {
        const built = await buildStageRecord({ receipt, inventory });
        // Persist the exact staged path and batch before the metadata PUT so a
        // reload can never lose the path needed to recover or retry it.
        await writeStagedRecord(built.record);
        stage = built.record;
        bytes = built.bytes;
      }
      const append = await appendWebdavBatch({
        endpoint,
        username: credentials.username,
        password: credentials.password,
        passphrase: options.passphrase,
        vaultHeader: new Uint8Array(inventory.vaultHeader),
        path: stage.path,
        bytes: new Uint8Array(bytes),
        signal: options.signal,
      });
      if (append.state === "pending") {
        return {
          state: "pending",
          reason: append.reason || "pending",
          message: "The metadata append is uncertain; the exact staged journal path was retained. Confirm again to retry the same path.",
          phase: "metadata",
          requiresConfirmation: true,
          written: false,
          httpStatus: null,
          path: stage.path,
          readback: false,
          verifiedBytes: 0,
          attachment,
        };
      }
      const ackOk = append.state === "acked" && append.readback === true
        && append.path === stage.path && append.verifiedBytes === bytes.byteLength
        && ((append.httpStatus === 201 && append.wrote === true)
          || (append.httpStatus === 412 && append.wrote === false));
      if (ackOk) {
        const visible = await confirmStagedVisible(stage, {
          endpoint,
          username: credentials.username,
          password: credentials.password,
          passphrase: options.passphrase,
          signal: options.signal,
        }, pinned);
        if (!visible.ok) {
          return {
            state: "pending",
            reason: visible.reason,
            message: "The metadata append was acknowledged but a fresh pinned listing did not confirm the exact staged journal; the staged receipt remains pending.",
            phase: "metadata",
            requiresConfirmation: true,
            written: false,
            httpStatus: append.httpStatus,
            path: stage.path,
            readback: false,
            verifiedBytes: 0,
            attachment,
          };
        }
        await deleteStagedRecordQuietly(stage.scope);
        return {
          state: "created",
          reason: null,
          message: "The attachment blob and metadata were verified.",
          written: append.httpStatus === 201,
          httpStatus: append.httpStatus,
          path: stage.path,
          readback: true,
          verifiedBytes: receipt.size,
          metadataBytes: append.verifiedBytes,
          attachment,
        };
      }
      const definiteNoWrite = append.state === "failed" && append.wrote === false
        && (append.httpStatus === null || [401, 403, 404, 405, 409, 428].includes(append.httpStatus));
      if (definiteNoWrite) {
        await deleteStagedRecordQuietly(stage.scope);
        fail(append.reason || "append-failed", "The attachment metadata append was not verified.", {
          status: append.httpStatus ?? null, path: append.path ?? null, causeName: append.causeName ?? null,
        });
      }
      if (["byte-conflict", "invalid-path", "unauthorized", "forbidden", "wrong-passphrase",
        "unlock-failed", "seal-failed", "vault-changed", "wrong-vault"].includes(append.reason)) {
        fail(append.reason,
          `The attachment metadata append at ${stage.path} failed (${append.reason || "unknown"}); the staged path remains pending.`, {
            status: append.httpStatus ?? null, path: append.path ?? stage.path, causeName: append.causeName ?? null,
          });
      }
      return {
        state: "pending",
        reason: append.reason || "metadata-uncertain",
        message: "The metadata append is uncertain; the exact staged journal path was retained. Confirm again to retry the same path.",
        phase: "metadata",
        requiresConfirmation: true,
        written: false,
        httpStatus: append.httpStatus ?? null,
        path: stage.path,
        readback: false,
        verifiedBytes: 0,
        attachment,
      };
    });
  } catch (error) {
    if (error instanceof WebdavAttachmentCreateError) {
      return failedResult(error.code, error.message, {
        status: error.status, causeName: error.causeName,
      }, attachment);
    }
    return failedResult(typeof error?.code === "string" ? error.code : "internal-error",
      error?.message || "The attachment upload failed.", {
        status: error?.status ?? null, causeName: typeof error?.name === "string" ? error.name : null,
      }, attachment);
  }
}
