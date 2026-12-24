// Safe browser-side migration of a plaintext format-2 Lists WebDAV vault to
// format 4 (WW9 / S54-S56, S59, S61) and passphrase rotation of a format-4
// vault (S59).
//
// The module is intentionally isolated: it imports the existing strict
// inventory reader (readWebdav-read.mjs) and the format-4 codec
// (webdav-seal.mjs), and does not change ordinary readers or writers. It
// requires an explicitly paused-writers acknowledgement, a durable caller-
// supplied progress store and strong ETag conditional requests. The passphrase
// and the unwrapped data key are never written to progress; the staged
// format-4 header (which contains the wrapped data key) is persisted so a
// resumed operation can unlock the same key after the user enters the
// passphrase again.
//
// Scope: WebDAV transport only, format 2 -> 4 and format 4 -> 4 header rewrap.
// It never claims atomicity on ordinary WebDAV servers: other writers must be
// paused by the user. It preserves all registers (including Trash), attachment
// content, push records and native backup rules; unexpected storage entries
// stop the operation before any write.

import { readWebdavInventory } from "./webdav-read.mjs";
import {
  generateDataKey,
  wrapDataKey,
  unlockDataKey,
  createSealedVaultContext,
  unlockSealedVault,
  sealedLength,
} from "./webdav-seal.mjs";
import { withVaultLock, webdavLockIdentity } from "./webdav-run.mjs";

const ROOT = "lists";
const PROGRESS_PREFIX = "lists-webdav-migration:v1:";
const PROGRESS_MANIFEST_PATH = "lists/.migration-progress/manifest";
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const MAX_VAULT_BYTES = 512;
const MAX_JSON_SMALL = 1024 * 1024;
const MAX_LISTING_BYTES = 1024 * 1024;
const MAX_INVENTORY_FILE_BYTES = 4 * 1024 * 1024;
const MAX_BLOB_BYTES = 32 * 1024 * 1024;
const MAX_BACKUP_BYTES = 64 * 1024 * 1024;
const MAX_PUSH_BYTES = 256 * 1024;
// Match webdav-read.mjs bounds so every migrated snapshot can be read back by
// the shared reader and native browser sync path.
const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_SNAPSHOT_WIRE_BYTES = 4 * 1024 * 1024;
const MAX_LISTING_ENTRIES = 1024;
const MAX_EXTRA_ENTRIES = 4096;
const SHA256_RE = /^[0-9a-f]{64}$/;
const DEVICE_RE = /^[0-9a-f]{12}$/;
const HLC_RE = /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const BACKUP_NAME_RE = /^Lists_\(\d{4}-\d{2}-\d{2}-\d{2}_\d{2}_\d{2}\)(?:[^/\\]*)?\.listsbackup$/;
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const UTF8 = new TextEncoder();
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const PROGRESS_FORBIDDEN_KEYS = new Set([
  "passphrase", "password", "dataKey", "data_key", "rawKey", "raw_key", "kek",
]);

export class WebdavMigrationError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "WebdavMigrationError";
    this.code = code;
    this.reason = code;
    this.status = details.status ?? null;
    this.pending = details.pending === true;
    this.postWrite = details.postWrite === true;
    this.details = details;
  }
}

const fail = (code, message, details) => { throw new WebdavMigrationError(code, message, details); };
const pending = (code, message, details = {}) => fail(code, message, { ...details, pending: true });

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
  if (!subtle) fail("crypto-unavailable", "SHA-256 needs WebCrypto in a secure context");
  return toHex(new Uint8Array(await subtle.digest("SHA-256", bytes)));
}

function base64Encode(bytes) {
  let binary = "";
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step));
  }
  return btoa(binary);
}

function base64DecodeStrict(text, code, message) {
  if (typeof text !== "string" || !B64_RE.test(text)) fail(code, message);
  let binary;
  try { binary = atob(text); } catch { fail(code, message); }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  if (base64Encode(bytes) !== text) fail(code, message);
  return bytes;
}

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort((left, right) => compareUtf8(left, right));
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

const utf8Bytes = (text) => UTF8.encode(text);
function compareUtf8(left, right) {
  if (left === right) return 0;
  const a = utf8Bytes(left);
  const b = utf8Bytes(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0;
}

function decodeUtf8Strict(bytes, code, message) {
  try { return UTF8_FATAL.decode(bytes); } catch { fail(code, message); }
}

function parseJsonStrict(text, code) {
  const stack = [];
  try {
    for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gs)) {
      const token = match[0];
      if (token === "{" || token === "[") {
        if (stack.length === 64) fail(code, "JSON nesting is too deep");
        stack.push(token === "{" ? new Set() : null);
      } else if (token === "}" || token === "]") {
        stack.pop();
      } else {
        const decoded = token.includes("\\u") ? JSON.parse(token) : null;
        if (decoded !== null && /[\uD800-\uDFFF]/u.test(decoded)) fail(code, "JSON string is not valid Unicode");
        if (!stack.at(-1)) continue;
        let end = match.index + token.length;
        while (end < text.length && " \t\r\n".includes(text[end])) end += 1;
        if (text[end] !== ":") continue;
        const key = decoded ?? JSON.parse(token);
        if (stack.at(-1).has(key)) fail(code, "Duplicate JSON key");
        stack.at(-1).add(key);
      }
    }
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof WebdavMigrationError) throw error;
    fail(code, "Invalid JSON");
  }
}

function wellFormed(value, name) {
  if (typeof value !== "string") fail("invalid-input", `${name} must be a string`);
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail("invalid-input", `${name} must be well-formed Unicode`);
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      fail("invalid-input", `${name} must be well-formed Unicode`);
    }
  }
  return value;
}

function validPassphrase(value, name, { allowEmpty = false } = {}) {
  if (typeof value !== "string") fail("invalid-passphrase", `${name} must be a string`);
  if (!allowEmpty && value.length === 0) fail("invalid-passphrase", `${name} must not be empty`);
  wellFormed(value, name);
  return value;
}

const isLoopbackHost = (hostname) => {
  const host = hostname.toLowerCase();
  if (["localhost", "[::1]", "::1"].includes(host)) return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(match) && match.slice(1).every((part) => Number(part) <= 255);
};

function validateEndpoint(input) {
  if (typeof input !== "string" || !input || input !== input.trim()
    || CONTROL_RE.test(input) || input.includes("\\") || input.includes("?") || input.includes("#")) {
    fail("invalid-endpoint", "WebDAV endpoint must be a canonical URL");
  }
  let url;
  try { url = new URL(input); } catch { fail("invalid-endpoint", "WebDAV endpoint is not a valid URL"); }
  if (url.username || url.password || /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(input)) {
    fail("invalid-endpoint", "Endpoint must not embed credentials");
  }
  if (url.search || url.hash || url.href.includes("?") || url.href.includes("#")) {
    fail("invalid-endpoint", "Endpoint must not contain a query or fragment");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    fail("invalid-endpoint", "Use HTTPS or loopback HTTP only");
  }
  if (CONTROL_RE.test(url.pathname) || url.pathname.includes("\\") || url.pathname.includes("//")) {
    fail("invalid-endpoint", "Endpoint path is unsafe or non-canonical");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function authHeader(username, password) {
  const hasUser = username !== undefined && username !== null;
  const hasPass = password !== undefined && password !== null;
  if (!hasUser && !hasPass) return null;
  if (!hasUser || !hasPass || typeof username !== "string" || typeof password !== "string"
    || !username || /[\r\n:]/.test(username) || /[\r\n]/.test(password)) {
    fail("invalid-credentials", "Invalid Basic auth credentials");
  }
  const bytes = UTF8.encode(`${username}:${password}`);
  return `Basic ${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))}`;
}

function normalizeProgressStore(input) {
  if (!input || typeof input !== "object") {
    fail("invalid-progress", "A durable progress store is required for resumable migration");
  }
  const load = typeof input.load === "function" ? input.load.bind(input)
    : typeof input.get === "function" ? input.get.bind(input) : null;
  const save = typeof input.save === "function" ? input.save.bind(input)
    : typeof input.set === "function" ? input.set.bind(input) : null;
  const remove = typeof input.delete === "function" ? input.delete.bind(input)
    : typeof input.remove === "function" ? input.remove.bind(input) : null;
  const keys = typeof input.keys === "function" ? input.keys.bind(input) : null;
  if (!load || !save || !remove) {
    fail("invalid-progress", "Progress store must provide load/save/delete");
  }
  return { load, save, delete: remove, keys };
}

function cloneJson(value) {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = cloneJson(item);
    return out;
  }
  return value;
}

function assertNoPersistedSecrets(value, path = "$") {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) assertNoPersistedSecrets(value[index], `${path}[${index}]`);
    return;
  }
  if (!isPlainObject(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (PROGRESS_FORBIDDEN_KEYS.has(key)) {
      fail("invalid-progress", `Progress record contains forbidden secret field ${key}`);
    }
    assertNoPersistedSecrets(item, `${path}.${key}`);
  }
}

// Caller-owned durable store for tests and simple browser callers. Production
// callers can supply the same load/save/delete shape backed by IndexedDB.
export function createMemoryProgressStore() {
  const records = new Map();
  return {
    async load(key) {
      if (!records.has(key)) return null;
      return cloneJson(records.get(key));
    },
    async save(key, value) {
      const copy = cloneJson(value);
      assertNoPersistedSecrets(copy);
      records.set(key, copy);
    },
    async delete(key) { records.delete(key); },
    async keys() { return [...records.keys()]; },
    dump() { return cloneJson(Object.fromEntries(records)); },
  };
}

// Browser IndexedDB adapter for the same durable progress interface. It stores
// only the migration record (which contains no passphrase or unwrapped key).
export function createIndexedDbProgressStore({ dbName = "lists-webdav-migration", storeName = "progress" } = {}) {
  if (!globalThis.indexedDB) fail("progress-unavailable", "IndexedDB is unavailable in this browser");
  let database = null;
  const open = () => {
    if (database) return Promise.resolve(database);
    return new Promise((resolve, reject) => {
      const request = globalThis.indexedDB.open(dbName, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(storeName)) {
          request.result.createObjectStore(storeName);
        }
      };
      request.onsuccess = () => {
        database = request.result;
        resolve(database);
      };
      request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
      request.onblocked = () => reject(new Error("IndexedDB open is blocked"));
    });
  };
  const run = async (mode, work) => {
    let db;
    try { db = await open(); } catch { fail("progress-unavailable", "Could not open the progress database"); }
    return new Promise((resolve, reject) => {
      let request;
      let tx;
      try {
        tx = db.transaction(storeName, mode);
        request = work(tx.objectStore(storeName));
      } catch { fail("progress-unavailable", "Could not access the progress database"); }
      let result;
      request.onsuccess = () => { result = request.result; };
      tx.oncomplete = () => resolve(result ?? null);
      tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed"));
      tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
      request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
    });
  };
  return {
    async load(key) {
      try { return await run("readonly", (store) => store.get(key)); }
      catch { fail("progress-unavailable", "Could not read migration progress"); }
    },
    async save(key, value) {
      const copy = cloneJson(value);
      assertNoPersistedSecrets(copy);
      try { await run("readwrite", (store) => store.put(copy, key)); }
      catch { fail("progress-unavailable", "Could not save migration progress"); }
    },
    async delete(key) {
      try { await run("readwrite", (store) => store.delete(key)); }
      catch { fail("progress-unavailable", "Could not clear migration progress"); }
    },
    async keys() {
      try { return await run("readonly", (store) => store.getAllKeys()); }
      catch { fail("progress-unavailable", "Could not enumerate migration progress"); }
    },
  };
}

function normalizeOptions(options, { rotation = false, mutation = true } = {}) {
  if (!isPlainObject(options)) fail("invalid-options", "WebDAV migration options must be a plain object");
  const base = validateEndpoint(options.endpoint);
  const auth = authHeader(options.username, options.password);
  const signal = options.signal;
  if (signal !== undefined && signal !== null && typeof signal.aborted !== "boolean") {
    fail("invalid-options", "signal must be an AbortSignal");
  }
  const paused = options.confirmWritersPaused === true || options.writersPaused === true;
  if (mutation && !paused) {
    fail("writers-not-paused", "Pause all other writers and confirm it before changing the vault");
  }
  for (const hook of ["beforeMigration", "afterMigration"]) {
    if (options[hook] !== undefined && options[hook] !== null && typeof options[hook] !== "function") {
      fail("invalid-options", `${hook} must be a function`);
    }
  }
  const expectedHeaderSha256 = options.expectedHeaderSha256;
  if (expectedHeaderSha256 !== undefined
    && (typeof expectedHeaderSha256 !== "string" || !SHA256_RE.test(expectedHeaderSha256))) {
    fail("invalid-options", "Expected WebDAV header SHA-256 is invalid");
  }
  let passphrase = options.passphrase;
  let nextPassphrase = options.nextPassphrase;
  if (rotation) {
    passphrase = options.currentPassphrase ?? options.passphrase;
    nextPassphrase = options.newPassphrase ?? options.nextPassphrase;
    validPassphrase(passphrase, "currentPassphrase");
    validPassphrase(nextPassphrase, "nextPassphrase");
  } else {
    passphrase = options.newPassphrase ?? options.passphrase;
    validPassphrase(passphrase, "passphrase");
  }
  let progress = null;
  if (mutation) {
    progress = normalizeProgressStore(options.progress ?? options.progressStore);
  }
  const account = options.account !== undefined
    ? options.account
    : (typeof options.username === "string" ? options.username : "");
  if (typeof account !== "string") fail("invalid-options", "account must be a string");
  return {
    endpoint: base.href,
    account,
    base,
    username: options.username,
    password: options.password,
    auth,
    expectedHeaderSha256,
    passphrase,
    nextPassphrase,
    progress,
    signal,
    device: options.device,
    now: options.now,
    rotation,
    mutation,
    beforeMigration: typeof options.beforeMigration === "function" ? options.beforeMigration : null,
    afterMigration: typeof options.afterMigration === "function" ? options.afterMigration : null,
  };
}

function cancelResponse(response) {
  try { return response.body?.cancel?.(); } catch { /* closed */ }
}
const cancel = async (response) => { try { await cancelResponse(response); } catch { /* closed */ } };

function logicalPathValid(path) {
  if (typeof path !== "string" || !path || path.startsWith("/") || path.includes("\\") || CONTROL_RE.test(path)) {
    return false;
  }
  for (const segment of path.split("/")) {
    if (!segment || segment === "." || segment === "..") return false;
  }
  return true;
}

function fileUrl(base, path) {
  if (!logicalPathValid(path)) fail("invalid-path", "Vault file path is unsafe");
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  let url;
  try { url = new URL(encoded, base); } catch { fail("invalid-path", "Vault file path is not a URL"); }
  if (url.origin !== base.origin || url.pathname !== `${base.pathname}${encoded}`
    || url.username || url.password || url.search || url.hash) {
    fail("invalid-path", "Vault file path escapes the endpoint");
  }
  return url;
}

function collectionUrl(base, dir) {
  if (!logicalPathValid(dir)) fail("invalid-path", "Vault collection path is unsafe");
  const encoded = `${dir.split("/").map(encodeURIComponent).join("/")}/`;
  let url;
  try { url = new URL(encoded, base); } catch { fail("invalid-path", "Vault collection path is not a URL"); }
  if (url.origin !== base.origin || url.pathname !== `${base.pathname}${encoded}`
    || url.username || url.password || url.search || url.hash) {
    fail("invalid-path", "Vault collection path escapes the endpoint");
  }
  return url;
}

function transportError(client, error, timedOut) {
  if (error instanceof WebdavMigrationError) return error;
  if (client.signal?.aborted) {
    return new WebdavMigrationError("aborted", "WebDAV migration was cancelled", {
      causeName: error?.name, pending: !error?.preSend,
    });
  }
  if (timedOut) {
    return new WebdavMigrationError("timeout", "WebDAV request timed out", {
      causeName: error?.name, pending: true,
    });
  }
  return new WebdavMigrationError("network-or-cors", "Network, CORS, timeout or blocked redirect", {
    causeName: error?.name, pending: true,
  });
}

async function readBoundedBody(response, limit, client, timedOutRef) {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) {
    await cancel(response);
    fail("response-too-large", `WebDAV response exceeds ${limit} bytes`);
  }
  if (!response.body) {
    let bytes;
    try { bytes = new Uint8Array(await response.arrayBuffer()); }
    catch (error) { throw transportError(client, error, timedOutRef.timedOut); }
    if (bytes.byteLength > limit) fail("response-too-large", "WebDAV response exceeds bound");
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      if (client.signal?.aborted) {
        try { await reader.cancel(); } catch { /* closed */ }
        throw new WebdavMigrationError("aborted", "WebDAV migration was cancelled", { pending: true });
      }
      const { done, value } = await reader.read().catch((error) => {
        throw transportError(client, error, timedOutRef.timedOut);
      });
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        try { await reader.cancel(); } catch { /* closed */ }
        fail("response-too-large", "WebDAV response exceeds bound");
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* released */ }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function requestUrl(client, url, { method, headers = {}, body = null, readBody = false, maxBytes = 0 } = {}) {
  if (client.signal?.aborted) {
    throw new WebdavMigrationError("aborted", "WebDAV migration was cancelled", { causeName: "AbortError" });
  }
  const controller = new AbortController();
  const timedOutRef = { timedOut: false };
  const abort = () => controller.abort();
  client.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => { timedOutRef.timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS);
  const requestHeaders = { ...headers, ...(client.auth ? { Authorization: client.auth } : {}) };
  try {
    let response;
    try {
      response = await fetch(url.href, {
        method,
        headers: requestHeaders,
        body: body === null ? undefined : body,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
    } catch (error) {
      throw transportError(client, error, timedOutRef.timedOut);
    }
    if (readBody) {
      if (response.status === 404) {
        await cancel(response);
        return { status: 404, bytes: null, etag: response.headers.get("etag"), contentLength: null };
      }
      if (response.status === 200 || response.status === 207) {
        const bytes = await readBoundedBody(response, maxBytes, client, timedOutRef);
        return { status: response.status, bytes, etag: response.headers.get("etag"), contentLength: bytes.byteLength };
      }
      const status = response.status;
      await cancel(response);
      return { status, bytes: null, etag: response.headers.get("etag"), contentLength: null };
    }
    const status = response.status;
    const etag = response.headers.get("etag");
    const contentLength = response.headers.get("content-length");
    await cancel(response);
    return { status, bytes: null, etag, contentLength };
  } finally {
    clearTimeout(timer);
    client.signal?.removeEventListener("abort", abort);
  }
}

function requireStrongEtag(value, context = "conditional write") {
  if (typeof value !== "string" || !value.trim()) {
    fail("conditional-writes-unsupported", `Server did not provide a strong ETag for ${context}`);
  }
  const text = value.trim();
  if (text.startsWith("W/") || !/^"(?:[^"\\]|\\.)*"$/.test(text)) {
    fail("conditional-writes-unsupported", `Server did not provide a strong ETag for ${context}`);
  }
  return text;
}

function authStatusError(status) {
  if (status === 401) return new WebdavMigrationError("unauthorized", "WebDAV server answered 401", { status });
  if (status === 403) return new WebdavMigrationError("forbidden", "WebDAV server answered 403", { status });
  return null;
}

async function getFile(client, path, { maxBytes, optional = false, requireEtag = true } = {}) {
  const url = fileUrl(client.base, path);
  const result = await requestUrl(client, url, { method: "GET", readBody: true, maxBytes });
  if (result.status === 404) {
    if (optional) return null;
    fail("file-missing", `A required vault file is missing: ${path}`, { status: 404 });
  }
  const authError = authStatusError(result.status);
  if (authError) throw authError;
  if (result.status !== 200) fail("http-status", `GET ${path} answered ${result.status}`, { status: result.status });
  const etag = requireEtag ? requireStrongEtag(result.etag, path) : result.etag;
  return { bytes: result.bytes, etag, size: result.bytes.byteLength };
}

async function headFile(client, path) {
  const url = fileUrl(client.base, path);
  const result = await requestUrl(client, url, { method: "HEAD", readBody: false });
  return result;
}

function parseVaultHeader(bytes, code = "malformed-vault") {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength || bytes.byteLength > MAX_VAULT_BYTES) {
    fail(code, "vault.json is empty or too large");
  }
  const text = decodeUtf8Strict(bytes, code, "vault.json is not valid UTF-8");
  const value = parseJsonStrict(text, code);
  if (!isPlainObject(value) || !Number.isInteger(value.format)
    || typeof value.vault !== "string" || !value.vault || value.vault.length > 128
    || CONTROL_RE.test(value.vault)) {
    fail(code, "vault.json has no valid format and identifier");
  }
  if (value.format === 4) {
    for (const field of ["salt", "nonce", "key"]) {
      if (typeof value[field] !== "string" || !value[field]) {
        fail(code, "Encrypted vault header is missing its wrapped key");
      }
    }
  }
  return value;
}

async function getVaultHeader(client, { requireEtag = true } = {}) {
  const file = await getFile(client, `${ROOT}/vault.json`, {
    maxBytes: MAX_VAULT_BYTES, optional: false, requireEtag,
  });
  const header = parseVaultHeader(file.bytes);
  return { bytes: file.bytes, etag: file.etag, header };
}

async function getVaultHeaderRaw(client, { requireEtag = true } = {}) {
  const file = await getFile(client, `${ROOT}/vault.json`, {
    maxBytes: MAX_VAULT_BYTES, optional: false, requireEtag,
  });
  return { bytes: file.bytes, etag: file.etag };
}

function adminLockIdentity(endpoint) {
  return `${endpoint}\u0000\u0000lists-webdav-admin`;
}

async function withAdminVaultLock(opt, client, { requireEtag = true } = {}, work) {
  try {
    return await withVaultLock(adminLockIdentity(opt.endpoint), opt.signal, async () => {
      const raw = await getVaultHeaderRaw(client, { requireEtag });
      let parsed;
      try { parsed = parseVaultHeader(raw.bytes); }
      catch (error) {
        if (error instanceof WebdavMigrationError) {
          error.details = { ...error.details, progressUnchanged: true };
        }
        throw error;
      }
      return await withVaultLock(webdavLockIdentity(opt.endpoint, parsed.vault), opt.signal, async () => {
        const fresh = await getVaultHeaderRaw(client, { requireEtag });
        if (!bytesEqual(fresh.bytes, raw.bytes)) {
          fail("vault-changed", "Vault header changed while acquiring the vault lock; no changes were made");
        }
        if (opt.expectedHeaderSha256 && await sha256Hex(fresh.bytes) !== opt.expectedHeaderSha256) {
          fail("vault-changed", "Vault header changed after inspection; no changes were made");
        }
        return work({ bytes: fresh.bytes, etag: fresh.etag, header: parsed });
      });
    });
  } catch (error) {
    if (error instanceof WebdavMigrationError) throw error;
    if (["locks-busy", "locks-unavailable", "aborted"].includes(error?.code)) {
      fail(error.code, error.message || "WebDAV migration lock is unavailable");
    }
    throw error;
  }
}

function propfindBody() {
  return '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:resourcetype/></D:prop></D:propfind>';
}

function parseCollectionListing(bytes, collectionUrlValue) {
  const text = decodeUtf8Strict(bytes, "invalid-listing", "PROPFIND response is not valid UTF-8");
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.getElementsByTagNameNS("*", "parsererror").length || !doc.documentElement
    || doc.documentElement.namespaceURI !== "DAV:" || doc.documentElement.localName !== "multistatus") {
    fail("invalid-listing", "Expected a well-formed DAV:multistatus document");
  }
  const responses = [...doc.documentElement.children];
  for (const child of responses) {
    if (child.namespaceURI !== "DAV:" || child.localName !== "response") {
      fail("invalid-listing", "Multistatus contains an unexpected element");
    }
  }
  if (responses.length > MAX_LISTING_ENTRIES) fail("too-many-files", "Listing is too large");
  const prefix = collectionUrlValue.pathname;
  const entries = [];
  const seen = new Set();
  let selfSeen = false;
  for (const response of responses) {
    const children = [...response.children];
    for (const child of children) {
      if (child.namespaceURI !== "DAV:" || !["href", "status", "propstat"].includes(child.localName)) {
        fail("invalid-listing", "DAV response contains an unexpected element");
      }
    }
    const hrefs = children.filter((el) => el.namespaceURI === "DAV:" && el.localName === "href");
    if (hrefs.length !== 1 || hrefs[0].children.length) {
      fail("invalid-listing", "DAV response must contain exactly one text href");
    }
    const rawHref = hrefs[0].textContent;
    if (typeof rawHref !== "string" || !rawHref.trim() || CONTROL_RE.test(rawHref)) {
      fail("invalid-listing", "Listing entry is missing a safe href");
    }
    const hrefText = rawHref.trim();
    if (hrefText.includes("\\") || hrefText.includes("?") || hrefText.includes("#") || hrefText.startsWith("//")) {
      fail("invalid-listing", "Listing href has an unsafe query, fragment or path form");
    }
    let hrefUrl;
    try { hrefUrl = new URL(hrefText, collectionUrlValue); } catch { fail("invalid-listing", "Listing href is not a URL"); }
    if (!["http:", "https:"].includes(hrefUrl.protocol) || hrefUrl.origin !== collectionUrlValue.origin
      || hrefUrl.username || hrefUrl.password || hrefUrl.search || hrefUrl.hash) {
      fail("invalid-listing", "Listing href escapes the endpoint origin");
    }
    for (const segment of hrefUrl.pathname.split("/")) {
      if (!segment) continue;
      let decoded;
      try { decoded = decodeURIComponent(segment); } catch { fail("invalid-listing", "Listing href is not valid percent-encoding"); }
      if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || CONTROL_RE.test(decoded)) {
        fail("invalid-listing", "Listing href contains a non-canonical path segment");
      }
    }
    const statuses = children.filter((el) => el.namespaceURI === "DAV:" && el.localName === "status");
    if (statuses.length > 1) fail("invalid-listing", "DAV response repeats its status element");
    for (const statusEl of statuses) {
      if (statusEl.children.length) fail("invalid-listing", "DAV status must contain text only");
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/i.exec(statusEl.textContent?.trim() ?? "");
      if (!match) fail("invalid-listing", "DAV response has a malformed status");
      const code = Number(match[1]);
      if (code < 200 || code >= 300) fail("invalid-listing", `DAV response status ${code} is not successful`, { status: code });
    }
    const propstats = children.filter((el) => el.namespaceURI === "DAV:" && el.localName === "propstat");
    if (!propstats.length) fail("invalid-listing", "DAV response is missing its propstat");
    let resourcetype = null;
    for (const propstat of propstats) {
      const psChildren = [...propstat.children];
      for (const child of psChildren) {
        if (child.namespaceURI !== "DAV:" || !["status", "prop"].includes(child.localName)) {
          fail("invalid-listing", "DAV propstat contains an unexpected element");
        }
      }
      const psStatuses = psChildren.filter((el) => el.namespaceURI === "DAV:" && el.localName === "status");
      const psProps = psChildren.filter((el) => el.namespaceURI === "DAV:" && el.localName === "prop");
      if (psStatuses.length !== 1 || psProps.length !== 1) {
        fail("invalid-listing", "DAV propstat must contain exactly one status and one prop");
      }
      if (psStatuses[0].children.length) fail("invalid-listing", "DAV status must contain text only");
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/i.exec(psStatuses[0].textContent?.trim() ?? "");
      if (!match) fail("invalid-listing", "DAV propstat has a malformed status");
      const code = Number(match[1]);
      if (code < 200 || code >= 300) fail("invalid-listing", `DAV propstat status ${code} is not successful`, { status: code });
      const rts = [...psProps[0].children].filter((el) => el.namespaceURI === "DAV:" && el.localName === "resourcetype");
      if (rts.length > 1) fail("invalid-listing", "DAV prop repeats resourcetype");
      if (rts.length === 1) {
        if (resourcetype !== null) fail("invalid-listing", "DAV response repeats resourcetype across propstats");
        resourcetype = rts[0];
      }
    }
    if (resourcetype === null) fail("invalid-listing", "DAV response is missing its resourcetype");
    const rtChildren = [...resourcetype.children];
    for (const child of rtChildren) {
      if (child.namespaceURI !== "DAV:" || child.localName !== "collection" || child.children.length) {
        fail("invalid-listing", "DAV resourcetype contains an unexpected child");
      }
    }
    if (rtChildren.length > 1) fail("invalid-listing", "DAV resourcetype repeats collection");
    const isCollection = rtChildren.length === 1;
    const isSelf = hrefUrl.pathname === prefix || hrefUrl.pathname === prefix.slice(0, -1);
    if (isSelf) {
      if (selfSeen) fail("invalid-listing", "Duplicate collection response");
      if (!isCollection) fail("invalid-listing", "Collection response is not a DAV:collection");
      selfSeen = true;
      continue;
    }
    if (!hrefUrl.pathname.startsWith(prefix)) fail("invalid-listing", "Listing entry is outside the collection");
    let relative = hrefUrl.pathname.slice(prefix.length);
    if (isCollection && relative.endsWith("/")) relative = relative.slice(0, -1);
    if (!relative || relative.includes("/")) fail("invalid-listing", "Listing entry is not a direct child");
    let name;
    try { name = decodeURIComponent(relative); } catch { fail("invalid-listing", "Listing name is not valid percent-encoding"); }
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || CONTROL_RE.test(name)) {
      fail("invalid-listing", "Listing entry has an unsafe name");
    }
    if (encodeURIComponent(name) !== relative) fail("invalid-listing", "Listing href is not canonical");
    if (seen.has(name)) fail("invalid-listing", "Listing repeats a child href");
    seen.add(name);
    entries.push({ name, isCollection });
  }
  if (!selfSeen) fail("invalid-listing", "Listing has no collection response");
  return entries;
}

async function listCollection(client, dir) {
  const url = collectionUrl(client.base, dir);
  const body = propfindBody();
  const result = await requestUrl(client, url, {
    method: "PROPFIND",
    headers: { "Content-Type": "application/xml; charset=utf-8", Depth: "1", Accept: "application/xml, text/xml" },
    body,
    readBody: true,
    maxBytes: MAX_LISTING_BYTES,
  });
  if (result.status === 404) return null;
  const authError = authStatusError(result.status);
  if (authError) throw authError;
  if (result.status !== 207) fail("http-status", `PROPFIND ${dir} answered ${result.status}`, { status: result.status });
  return parseCollectionListing(result.bytes, url);
}

async function listNames(client, dir, { folders = false } = {}) {
  const entries = await listCollection(client, dir);
  return validateListingEntries(entries, dir, { folders });
}

function snapshotFileName(device, seq) {
  return `${device}-${String(seq).padStart(10, "0")}.jsonl`;
}
function markFileName(device, seq) {
  return `${device}-${String(seq).padStart(10, "0")}.snap`;
}

function parseListName(name, suffix) {
  if (!name.endsWith(suffix)) return null;
  const stem = name.slice(0, -suffix.length);
  const dash = stem.indexOf("-");
  if (dash <= 0) return null;
  const device = stem.slice(0, dash);
  const seqText = stem.slice(dash + 1);
  if (!/^\d{10}$/.test(seqText)) return null;
  const seq = Number(seqText);
  return Number.isSafeInteger(seq) ? { device, seq } : null;
}

function sourceByPath(inventory) {
  const map = new Map();
  for (const source of inventory.sources ?? []) {
    if (!isPlainObject(source) || typeof source.path !== "string") continue;
    if (map.has(source.path)) fail("invalid-inventory", `Inventory repeats source ${source.path}`);
    map.set(source.path, source);
  }
  return map;
}

async function validateLegacyRoot(client, legacyRoot) {
  if (legacyRoot === null) return;
  const allowedFolders = new Set(["log", "snap", "push", "blobs"]);
  const listedFolders = [];
  for (const entry of legacyRoot) {
    if (entry.name === "vault.json") {
      if (entry.isCollection) fail("unexpected-storage-entry", "Legacy vault header path is a folder");
      const file = await getFile(client, `${ROOT}/v1/vault.json`, { maxBytes: MAX_VAULT_BYTES, requireEtag: false });
      const header = parseVaultHeader(file.bytes, "unexpected-storage-entry");
      if (header.format !== 3) fail("unexpected-storage-entry", "Legacy lists/v1/vault.json is not format 3");
      continue;
    }
    if (entry.isCollection && allowedFolders.has(entry.name)) {
      listedFolders.push(entry.name);
      continue;
    }
    fail("unexpected-storage-entry", `Unexpected legacy entry in lists/v1: ${entry.name}`);
  }
  const children = new Map();
  for (const folder of listedFolders) {
    const entries = await listCollection(client, `${ROOT}/v1/${folder}`);
    if (entries === null) fail("unstable-source", `Listed legacy collection ${ROOT}/v1/${folder} disappeared`);
    children.set(folder, entries);
  }
  for (const folder of ["log", "snap", "push"]) {
    const entries = children.get(folder) ?? null;
    if (entries !== null && entries.length) {
      fail("migration-needed", `Legacy lists/v1/${folder} is not empty`);
    }
  }
  const blobRoot = children.get("blobs") ?? null;
  if (blobRoot !== null) {
    for (const entry of blobRoot) {
      if (!entry.isCollection || !/^[0-9a-f]{2}$/.test(entry.name)) {
        fail("unexpected-storage-entry", `Unexpected legacy blob entry: ${entry.name}`);
      }
      const files = await listCollection(client, `${ROOT}/v1/blobs/${entry.name}`);
      if (files === null) fail("unstable-source", `Listed legacy blob collection ${ROOT}/v1/blobs/${entry.name} disappeared`);
      if (files.length) {
        fail("migration-needed", `Legacy lists/v1/blobs/${entry.name} is not empty`);
      }
    }
  }
}

async function validateRootLayout(client) {
  const rootEntries = await listCollection(client, ROOT);
  if (rootEntries === null) fail("invalid-inventory", "Vault root lists/ is missing");
  const allowedFolders = new Set(["log", "snap", "blobs", "push", "backups", "v1"]);
  const listedFolders = [];
  const listings = new Map();
  let sawVault = false;
  for (const entry of rootEntries) {
    if (entry.name === "vault.json") {
      if (entry.isCollection) fail("unexpected-storage-entry", "Vault header path is a folder");
      sawVault = true;
      continue;
    }
    if (entry.isCollection && allowedFolders.has(entry.name)) {
      listedFolders.push(entry.name);
      continue;
    }
    fail("unexpected-storage-entry", `Unexpected entry in lists root: ${entry.name}`);
  }
  if (!sawVault) fail("invalid-inventory", "Strict inventory is missing lists/vault.json");
  // Fetch each advertised child once and return the coherent listings. Callers
  // must reuse these entries instead of re-listing the child and treating an
  // intermittent 404 as an empty optional collection.
  for (const folder of listedFolders) {
    const entries = await listCollection(client, `${ROOT}/${folder}`);
    if (entries === null) fail("unstable-source", `Listed collection ${ROOT}/${folder} disappeared`);
    listings.set(folder, entries);
  }
  await validateLegacyRoot(client, listings.has("v1") ? listings.get("v1") : null);
  return { advertised: new Set(listedFolders), listings };
}

function validateListingEntries(entries, dir, { folders = false } = {}) {
  if (entries === null) return null;
  if (folders) {
    for (const entry of entries) {
      if (!entry.isCollection) fail("unexpected-storage-entry", `Expected a folder in ${dir}: ${entry.name}`);
    }
  } else {
    for (const entry of entries) {
      if (entry.isCollection) fail("unexpected-storage-entry", `Unexpected folder in ${dir}: ${entry.name}`);
    }
  }
  return entries;
}

function rootListing(layout, dir, { folders = false } = {}) {
  const folder = dir.startsWith(`${ROOT}/`) ? dir.slice(`${ROOT}/`.length) : dir;
  if (folder.includes("/") || !layout?.listings?.has(folder)) return null;
  return validateListingEntries(layout.listings.get(folder), dir, { folders });
}

async function readExtras(client, inventory, { ignoredEmptyFolders = new Set() } = {}) {
  if (!inventory || inventory.strict !== true || inventory.complete !== true
    || typeof inventory.identity !== "string" || !inventory.identity
    || !inventory.vault || !(inventory.vaultHeader instanceof Uint8Array)
    || !isPlainObject(inventory.collections) || !(inventory.registers instanceof Map)) {
    fail("invalid-inventory", "Strict WebDAV inventory is incomplete");
  }
  const layout = await validateRootLayout(client);
  const clearFiles = [];
  const sources = sourceByPath(inventory);
  const logInfo = inventory.collections["lists/log"];
  const snapInfo = inventory.collections["lists/snap"];
  if (!logInfo?.present || !Array.isArray(logInfo.names) || !snapInfo?.present || !Array.isArray(snapInfo.names)) {
    fail("invalid-inventory", "Strict inventory is missing lists/log or lists/snap");
  }
  for (const dirInfo of Object.entries(inventory.collections)) {
    const [dir, info] = dirInfo;
    if (dir.startsWith("lists/v1/") && Array.isArray(info.names) && info.names.length) {
      fail("migration-needed", "Legacy lists/v1 entries are present; move the storage before migrating");
    }
  }
  let totalExtra = 0;
  const logNames = [...logInfo.names].sort(compareUtf8);
  for (const name of logNames) {
    const mark = parseListName(name, ".snap");
    const log = parseListName(name, ".jsonl");
    if (!mark && (!log || log.seq === 0)) fail("unexpected-storage-entry", `Unexpected entry in lists/log: ${name}`);
    const path = `${ROOT}/log/${name}`;
    if (mark) {
      const file = await getFile(client, path, { maxBytes: MAX_INVENTORY_FILE_BYTES, requireEtag: true });
      if (file.bytes.byteLength !== 0) fail("unexpected-storage-entry", `Snapshot mark is not empty: ${path}`);
      clearFiles.push({ path, kind: "mark", sha256: EMPTY_SHA256, size: 0, etag: file.etag });
      totalExtra += 1;
      continue;
    }
    const source = sources.get(path);
    if (!source || !Number.isSafeInteger(source.size) || !SHA256_RE.test(source.sha256 ?? "")) {
      fail("invalid-inventory", `Inventory has no source hash for ${path}`);
    }
    const file = await getFile(client, path, { maxBytes: MAX_INVENTORY_FILE_BYTES, requireEtag: true });
    if (file.size !== source.size || await sha256Hex(file.bytes) !== source.sha256) {
      fail("unstable-source", `Vault file changed while building the migration plan: ${path}`);
    }
    clearFiles.push({ path, kind: "log", sha256: source.sha256, size: source.size, etag: file.etag });
    totalExtra += 1;
  }
  const snapNames = [...snapInfo.names].sort(compareUtf8);
  for (const name of snapNames) {
    if (!parseListName(name, ".jsonl")) fail("unexpected-storage-entry", `Unexpected entry in lists/snap: ${name}`);
    const path = `${ROOT}/snap/${name}`;
    const source = sources.get(path);
    if (!source || !Number.isSafeInteger(source.size) || !SHA256_RE.test(source.sha256 ?? "")) {
      fail("invalid-inventory", `Inventory has no source hash for ${path}`);
    }
    const file = await getFile(client, path, { maxBytes: MAX_INVENTORY_FILE_BYTES, requireEtag: true });
    if (file.size !== source.size || await sha256Hex(file.bytes) !== source.sha256) {
      fail("unstable-source", `Vault file changed while building the migration plan: ${path}`);
    }
    clearFiles.push({ path, kind: "snapshot", sha256: source.sha256, size: source.size, etag: file.etag });
    totalExtra += 1;
  }

  const blobs = [];
  const blobFolders = [];
  const blobRoot = rootListing(layout, `${ROOT}/blobs`, { folders: true });
  if (blobRoot !== null) {
    const folderEntries = [];
    for (const entry of blobRoot) {
      if (!entry.isCollection || !/^[0-9a-f]{2}$/.test(entry.name)) {
        fail("unexpected-storage-entry", `Unexpected entry in lists/blobs: ${entry.name}`);
      }
      folderEntries.push(entry.name);
    }
    folderEntries.sort(compareUtf8);
    for (const folder of folderEntries) {
      const folderEntriesList = await listCollection(client, `${ROOT}/blobs/${folder}`);
      if (folderEntriesList === null) fail("unstable-source", `Blob folder disappeared: ${folder}`);
      if (ignoredEmptyFolders.has(folder)) {
        if (folderEntriesList.length === 0) continue;
        fail("unexpected-storage-entry", `Migration-created blob folder is not empty: ${folder}`);
      }
      blobFolders.push(folder);
      const names = folderEntriesList.sort((a, b) => compareUtf8(a.name, b.name));
      for (const entry of names) {
        if (entry.isCollection || !SHA256_RE.test(entry.name) || !entry.name.startsWith(folder)) {
          fail("unexpected-storage-entry", `Unexpected entry in lists/blobs/${folder}: ${entry.name}`);
        }
        const path = `${ROOT}/blobs/${folder}/${entry.name}`;
        const file = await getFile(client, path, { maxBytes: MAX_BLOB_BYTES, requireEtag: true });
        if (await sha256Hex(file.bytes) !== entry.name) {
          fail("blob-hash-mismatch", `Attachment content does not match its SHA-256 name: ${path}`);
        }
        blobs.push({ path, logical: path, sha256: entry.name, size: file.size });
        clearFiles.push({ path, kind: "blob", sha256: entry.name, size: file.size, etag: file.etag });
        totalExtra += 1;
        if (totalExtra > MAX_EXTRA_ENTRIES) fail("too-many-files", "Vault has too many extra files");
      }
    }
  }

  const pushFiles = [];
  const pushRoot = rootListing(layout, `${ROOT}/push`);
  if (pushRoot !== null) {
    for (const entry of [...pushRoot].sort((a, b) => compareUtf8(a.name, b.name))) {
      if (!entry.name.endsWith(".json") || entry.name === ".json") {
        fail("unexpected-storage-entry", `Unexpected entry in lists/push: ${entry.name}`);
      }
      const path = `${ROOT}/push/${entry.name}`;
      const file = await getFile(client, path, { maxBytes: MAX_PUSH_BYTES, requireEtag: true });
      pushFiles.push({
        path, logical: path, sha256: await sha256Hex(file.bytes), size: file.size, etag: file.etag,
      });
      totalExtra += 1;
      if (totalExtra > MAX_EXTRA_ENTRIES) fail("too-many-files", "Vault has too many extra files");
    }
  }

  const backupFolders = [];
  const backupRoot = rootListing(layout, `${ROOT}/backups`, { folders: true });
  if (backupRoot !== null) {
    for (const entry of [...backupRoot].sort((a, b) => compareUtf8(a.name, b.name))) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(entry.name)) {
        fail("unexpected-storage-entry", `Unexpected backup device folder: ${entry.name}`);
      }
      backupFolders.push(entry.name);
      const files = await listNames(client, `${ROOT}/backups/${entry.name}`);
      if (files === null) fail("unstable-source", `Backup folder disappeared: ${entry.name}`);
      for (const fileEntry of files.sort((a, b) => compareUtf8(a.name, b.name))) {
        if (!BACKUP_NAME_RE.test(fileEntry.name)) {
          fail("unexpected-storage-entry", `Unexpected file in lists/backups/${entry.name}: ${fileEntry.name}`);
        }
        const path = `${ROOT}/backups/${entry.name}/${fileEntry.name}`;
        const file = await getFile(client, path, { maxBytes: MAX_BACKUP_BYTES, requireEtag: true });
        clearFiles.push({
          path, kind: "backup", sha256: await sha256Hex(file.bytes), size: file.size, etag: file.etag,
        });
        totalExtra += 1;
        if (totalExtra > MAX_EXTRA_ENTRIES) fail("too-many-files", "Vault has too many extra files");
      }
    }
  }

  clearFiles.sort((a, b) => compareUtf8(a.path, b.path));
  return { clearFiles, blobs, pushFiles, blobFolders, backupFolders };
}

async function extendedIdentity(headerBytes, inventory, extras) {
  const manifest = {
    headerSha256: await sha256Hex(headerBytes),
    inventory: inventory.identity,
    clear: extras.clearFiles.map(({ path, kind, sha256, size }) => ({ path, kind, sha256, size })),
    push: extras.pushFiles.map(({ path, sha256, size }) => ({ path, sha256, size })),
    blobFolders: extras.blobFolders,
    backupFolders: extras.backupFolders,
  };
  return sha256Hex(utf8Bytes(canonicalJson(manifest)));
}

function validateStrictInventory(inventory, opt, expectedFormat, expectedHeaderBytes) {
  if (!inventory || inventory.strict !== true || inventory.complete !== true
    || typeof inventory.identity !== "string" || !inventory.identity
    || !(inventory.vaultHeader instanceof Uint8Array)
    || !inventory.vault || !(inventory.registers instanceof Map)) {
    fail("invalid-inventory", "Strict WebDAV inventory is incomplete");
  }
  if (inventory.endpoint !== opt.endpoint) fail("endpoint-mismatch", "Inventory endpoint does not match the endpoint");
  if (inventory.vault.format !== expectedFormat) {
    fail("unsupported-vault", `Expected format ${expectedFormat}, got ${inventory.vault.format}`);
  }
  if (!bytesEqual(inventory.vaultHeader, expectedHeaderBytes)) {
    fail("unstable-inventory", "Vault header changed between reads; no changes were made");
  }
  return inventory;
}

async function stableInventory(client, opt, expectedHeaderBytes) {
  const options = { endpoint: opt.endpoint, username: opt.username, password: opt.password, signal: opt.signal };
  const first = await readWebdavInventory(options);
  validateStrictInventory(first, opt, 2, expectedHeaderBytes);
  const second = await readWebdavInventory(options);
  validateStrictInventory(second, opt, 2, expectedHeaderBytes);
  if (first.identity !== second.identity || first.vault.id !== second.vault.id) {
    fail("unstable-inventory", "WebDAV vault inventory changed between reads; no changes were made");
  }
  if (!bytesEqual(first.vaultHeader, second.vaultHeader)) {
    fail("unstable-inventory", "Vault header changed between inventory reads");
  }
  return second;
}

async function readAndValidateSource(client, opt, sourceHeaderBytes, expectedIdentity, record) {
  const header = await getVaultHeader(client, { requireEtag: true });
  if (!bytesEqual(header.bytes, sourceHeaderBytes)) {
    fail("vault-changed", "Vault header changed; the staged migration is stale");
  }
  const inventory = await stableInventory(client, opt, sourceHeaderBytes);
  if (inventory.vault.format !== 2) fail("unsupported-vault", "Only plaintext format-2 vaults can be migrated");
  const ignoredBlobFolders = new Set();
  for (const folder of record?.createdFolders ?? []) {
    if (typeof folder !== "string" || !folder.startsWith(`${ROOT}/blobs/`)) continue;
    const name = folder.slice(`${ROOT}/blobs/`.length);
    if (/^[0-9a-f]{2}$/.test(name)) ignoredBlobFolders.add(name);
  }
  const extras = await readExtras(client, inventory, { ignoredEmptyFolders: ignoredBlobFolders });
  const identity = await extendedIdentity(header.bytes, inventory, extras);
  if (expectedIdentity && identity !== expectedIdentity) {
    fail("stale-inventory", "The source vault changed since the interrupted migration was staged");
  }
  if (record) {
    const state = await buildSnapshotState(inventory, record.covers, record.device, record.seq);
    if (state.stateSha !== record.snapshotStateSha) {
      fail("stale-inventory", "The source registers changed since the interrupted migration was staged");
    }
  }
  return { header, inventory, extras, identity };
}

// Before rollback may DELETE any staged ciphertext, prove from the current
// server state that the authenticated original source still exists in full:
// the exact format-2 source header, every exact original clear file/push file
// byte, and the exact original directory/file/folder layout. Staged artifacts
// are allowed only at their authenticated manifest paths and may be absent.
// Any missing, changed, extra, or uncertain input returns false so the caller
// retains both staged ciphertext and progress without deleting anything.
async function rollbackSourceVerified(client, record, opt) {
  const sourceMaxBytes = (entry) => (
    entry.kind === "blob" ? MAX_BLOB_BYTES
      : entry.kind === "backup" ? MAX_BACKUP_BYTES
        : entry.kind === "mark" ? 1024 : MAX_INVENTORY_FILE_BYTES);
  try {
    if (!isPlainObject(record) || !Array.isArray(record.clearFiles)
      || !Array.isArray(record.pushFiles) || !Array.isArray(record.blobs)
      || !Array.isArray(record.blobFolders) || !Array.isArray(record.backupFolders)) return false;
    const sourceHeader = base64DecodeStrict(record.sourceHeader, "invalid-progress", "Stored source header is invalid");
    const header = await getVaultHeader(client, { requireEtag: true });
    if (header.header.format !== 2 || header.header.vault !== record.vaultId
      || !bytesEqual(header.bytes, sourceHeader)) return false;
    const layout = await validateRootLayout(client);

    const clearPaths = new Set();
    for (const entry of record.clearFiles) {
      if (!isPlainObject(entry) || typeof entry.path !== "string" || clearPaths.has(entry.path)) return false;
      clearPaths.add(entry.path);
      const file = await getFile(client, entry.path, { maxBytes: sourceMaxBytes(entry), requireEtag: false });
      if (file.size !== entry.size || await sha256Hex(file.bytes) !== entry.sha256) return false;
    }
    const pushPaths = new Set();
    for (const entry of record.pushFiles) {
      if (!isPlainObject(entry) || typeof entry.path !== "string" || pushPaths.has(entry.path)) return false;
      pushPaths.add(entry.path);
      const file = await getFile(client, entry.path, { maxBytes: MAX_PUSH_BYTES, requireEtag: false });
      if (file.size !== entry.size || await sha256Hex(file.bytes) !== entry.sha256) return false;
    }

    const checkFileDir = async (dir, requiredNames, allowedNames = new Set(requiredNames), requirePresent = false) => {
      const entries = rootListing(layout, dir);
      if (entries === null) return !requirePresent && requiredNames.length === 0;
      const actual = new Set(entries.map((entry) => entry.name));
      if (actual.size !== entries.length) return false;
      for (const name of requiredNames) if (!actual.has(name)) return false;
      for (const name of actual) if (!allowedNames.has(name)) return false;
      return true;
    };

    const logRequired = record.clearFiles
      .filter((entry) => entry.kind === "log" || entry.kind === "mark")
      .map((entry) => entry.path.slice(`${ROOT}/log/`.length));
    const logAllowed = new Set(logRequired);
    logAllowed.add(record.markPath.slice(`${ROOT}/log/`.length));
    if (!await checkFileDir(`${ROOT}/log`, logRequired, logAllowed, true)) return false;

    const snapRequired = record.clearFiles
      .filter((entry) => entry.kind === "snapshot")
      .map((entry) => entry.path.slice(`${ROOT}/snap/`.length));
    const snapAllowed = new Set(snapRequired);
    snapAllowed.add(record.snapshotPath.slice(`${ROOT}/snap/`.length));
    if (!await checkFileDir(`${ROOT}/snap`, snapRequired, snapAllowed, true)) return false;

    if (!await checkFileDir(`${ROOT}/push`, [...pushPaths].map((path) => path.slice(`${ROOT}/push/`.length)))) {
      return false;
    }

    const requiredBlobFolders = new Set(record.blobFolders);
    const allowedBlobFolders = new Set(requiredBlobFolders);
    const stagedBlobFiles = new Map();
    for (const blob of record.blobs) {
      if (!isPlainObject(blob) || typeof blob.physical !== "string") return false;
      const parts = blob.physical.split("/");
      if (parts.length !== 4 || parts[0] !== ROOT || parts[1] !== "blobs"
        || !/^[0-9a-f]{2}$/.test(parts[2]) || !SHA256_RE.test(parts[3])) return false;
      allowedBlobFolders.add(parts[2]);
      if (!stagedBlobFiles.has(parts[2])) stagedBlobFiles.set(parts[2], new Set());
      stagedBlobFiles.get(parts[2]).add(parts[3]);
    }
    const blobRoot = rootListing(layout, `${ROOT}/blobs`, { folders: true });
    if (blobRoot === null) {
      if (requiredBlobFolders.size > 0) return false;
    } else {
      const actualFolders = new Set();
      for (const entry of blobRoot) {
        if (!entry.isCollection || !/^[0-9a-f]{2}$/.test(entry.name) || actualFolders.has(entry.name)) return false;
        actualFolders.add(entry.name);
      }
      for (const folder of requiredBlobFolders) if (!actualFolders.has(folder)) return false;
      for (const folder of actualFolders) if (!allowedBlobFolders.has(folder)) return false;
      for (const folder of [...actualFolders].sort(compareUtf8)) {
        const entries = await listCollection(client, `${ROOT}/blobs/${folder}`);
        if (entries === null || entries.some((entry) => entry.isCollection)) return false;
        const required = record.clearFiles
          .filter((entry) => entry.kind === "blob" && entry.path.startsWith(`${ROOT}/blobs/${folder}/`))
          .map((entry) => entry.path.slice(`${ROOT}/blobs/${folder}/`.length));
        const allowed = new Set(required);
        for (const name of stagedBlobFiles.get(folder) ?? []) allowed.add(name);
        const actual = new Set(entries.map((entry) => entry.name));
        if (actual.size !== entries.length) return false;
        for (const name of required) if (!actual.has(name)) return false;
        for (const name of actual) if (!allowed.has(name)) return false;
      }
    }

    const backupFolders = new Set(record.backupFolders);
    const backupRoot = rootListing(layout, `${ROOT}/backups`, { folders: true });
    if (backupRoot === null) {
      if (backupFolders.size > 0) return false;
    } else {
      const actualFolders = new Set();
      for (const entry of backupRoot) {
        if (!entry.isCollection || actualFolders.has(entry.name)) return false;
        actualFolders.add(entry.name);
      }
      if (canonicalJson([...actualFolders].sort(compareUtf8)) !== canonicalJson([...backupFolders].sort(compareUtf8))) {
        return false;
      }
      for (const folder of [...actualFolders].sort(compareUtf8)) {
        const entries = await listCollection(client, `${ROOT}/backups/${folder}`);
        if (entries === null || entries.some((entry) => entry.isCollection)) return false;
        const expected = record.clearFiles
          .filter((entry) => entry.kind === "backup" && entry.path.startsWith(`${ROOT}/backups/${folder}/`))
          .map((entry) => entry.path.slice(`${ROOT}/backups/${folder}/`.length));
        if (canonicalJson(entries.map((entry) => entry.name).sort(compareUtf8))
          !== canonicalJson(expected.sort(compareUtf8))) return false;
      }
    }
    return true;
  } catch (error) {
    if (error instanceof WebdavMigrationError && error.code === "aborted") throw error;
    return false;
  }
}

function chooseDevice(inventory, requested) {
  const used = new Set(Object.keys(inventory.cursors ?? {}));
  for (const source of inventory.sources ?? []) {
    if (typeof source?.device === "string") used.add(source.device);
  }
  const collectionNames = [];
  for (const info of Object.values(inventory.collections ?? {})) {
    for (const name of info?.names ?? []) {
      collectionNames.push(name);
      const match = /^([0-9a-f]{12})-/.exec(name);
      if (match) used.add(match[1]);
    }
  }
  if (requested !== undefined) {
    if (typeof requested !== "string" || !DEVICE_RE.test(requested) || used.has(requested)) {
      fail("invalid-device", "Requested migration device identifier is malformed or already in use");
    }
    if (collectionNames.some((name) => name.startsWith(`${requested}-`))) {
      fail("invalid-device", "Requested migration device identifier already has a vault file");
    }
    return requested;
  }
  if (!globalThis.crypto?.getRandomValues) fail("device-unavailable", "Secure random device generation is unavailable");
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(6));
    const device = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (used.has(device) || collectionNames.some((name) => name.startsWith(`${device}-`))) continue;
    return device;
  }
  fail("device-unavailable", "Could not allocate an unused migration device identifier");
}

async function computeCovers(inventory, device, seq) {
  if (typeof device !== "string" || !DEVICE_RE.test(device) || !Number.isSafeInteger(seq) || seq < 1) {
    fail("invalid-inventory", "Migration snapshot identity is invalid");
  }
  const devices = new Set(Object.keys(inventory.cursors ?? {}));
  for (const source of inventory.sources ?? []) {
    if (typeof source?.device === "string") devices.add(source.device);
  }
  for (const info of Object.values(inventory.collections ?? {})) {
    for (const name of info?.names ?? []) {
      const match = /^([0-9a-f]{12})-/.exec(name);
      if (match) devices.add(match[1]);
    }
  }
  if (devices.has(device)) fail("invalid-device", "Migration device collides with an existing device");
  const covers = {};
  for (const existing of [...devices].sort(compareUtf8)) {
    const cursor = inventory.cursors?.[existing];
    if (!Number.isSafeInteger(cursor) || cursor < 0) {
      fail("invalid-inventory", `Inventory has no cursor for device ${existing}`);
    }
    covers[existing] = cursor;
  }
  for (const source of inventory.sources ?? []) {
    if (typeof source.device !== "string" || !Number.isSafeInteger(source.seq)) continue;
    if (source.kind !== "log" && source.kind !== "snapshot") continue;
    if ((covers[source.device] ?? 0) < source.seq) {
      fail("invalid-inventory", `Snapshot covers do not cover ${source.device} at ${source.seq}`);
    }
  }
  covers[device] = seq;
  const sorted = {};
  for (const key of Object.keys(covers).sort(compareUtf8)) sorted[key] = covers[key];
  return sorted;
}

function sortedChanges(inventory) {
  const changes = [];
  for (const register of inventory.registers.values()) {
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
  return changes;
}

function changeLine(change) {
  return `{"k":${JSON.stringify(change.kind)},"i":${JSON.stringify(change.id)},"f":${JSON.stringify(change.field)},"v":${canonicalJson(change.value)},"t":${JSON.stringify(change.stamp)}}`;
}

async function snapshotStateHash(covers, changes) {
  const normalized = changes.map((change) => ({
    k: change.kind, i: change.id, f: change.field,
    v: JSON.parse(canonicalJson(change.value)), t: change.stamp,
  }));
  return sha256Hex(utf8Bytes(canonicalJson({ covers, changes: normalized })));
}

async function buildSnapshotState(inventory, covers, device, seq) {
  const changes = sortedChanges(inventory);
  return { changes, covers, device, seq, stateSha: await snapshotStateHash(covers, changes) };
}

function encodeSnapshotPlain(state) {
  const header = JSON.stringify({
    v: 2,
    device: state.device,
    seq: state.seq,
    count: state.changes.length,
    covers: state.covers,
  });
  const lines = [header, ...state.changes.map(changeLine)];
  return utf8Bytes(`${lines.join("\n")}\n`);
}

async function gzipWithMtime(plain, mtimeSeconds) {
  let stream;
  try {
    stream = new Blob([plain]).stream().pipeThrough(new CompressionStream("gzip"));
  } catch { fail("compression-failed", "Browser gzip compression is unavailable"); }
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_SNAPSHOT_WIRE_BYTES) {
        try { await reader.cancel(); } catch { /* closed */ }
        fail("snapshot-too-large", "Migration snapshot exceeds the browser size limit");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof WebdavMigrationError) throw error;
    fail("compression-failed", "Could not compress the migration snapshot");
  } finally {
    try { reader.releaseLock(); } catch { /* released */ }
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  if (out.byteLength < 10 || out[0] !== 0x1f || out[1] !== 0x8b || out[2] !== 0x08) {
    fail("compression-failed", "Browser produced an unexpected gzip header");
  }
  if ((out[3] & 0x1f) !== 0) fail("compression-failed", "Browser gzip header has optional fields that cannot carry MTIME");
  const seconds = Number.isSafeInteger(mtimeSeconds) && mtimeSeconds >= 0 ? mtimeSeconds : Math.floor(Date.now() / 1000);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(4, seconds >>> 0, true);
  return out;
}

async function gunzipBounded(bytes, maxBytes) {
  let reader;
  try {
    reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  } catch { fail("corrupt-snapshot", "Snapshot decompression is unavailable"); }
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        try { await reader.cancel(); } catch { /* closed */ }
        fail("snapshot-too-large", "Snapshot exceeds the browser size limit");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof WebdavMigrationError) throw error;
    fail("corrupt-snapshot", "Snapshot is not a complete valid gzip stream");
  } finally {
    try { reader.releaseLock(); } catch { /* released */ }
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

function parseSnapshotChange(raw) {
  if (!isPlainObject(raw)) fail("corrupt-snapshot", "Snapshot change is not an object");
  const keys = Object.keys(raw);
  if (keys.length !== 5 || !["k", "i", "f", "v", "t"].every((key) => hasOwn(raw, key))) {
    fail("corrupt-snapshot", "Snapshot change does not have exactly k, i, f, v, t");
  }
  for (const key of ["k", "i", "f"]) {
    if (typeof raw[key] !== "string" || !raw[key] || utf8Bytes(raw[key]).byteLength > 200) {
      fail("corrupt-snapshot", "Snapshot change key is empty or over 200 bytes");
    }
  }
  if (typeof raw.t !== "string" || !HLC_RE.test(raw.t)) fail("corrupt-snapshot", "Snapshot change has a non-canonical HLC stamp");
  return { kind: raw.k, id: raw.i, field: raw.f, value: raw.v, stamp: raw.t };
}

async function decodeSnapshotStrict(sealedBytes, context, logicalPath) {
  let gzip;
  try { gzip = context.open(logicalPath, sealedBytes, { maxPlainBytes: MAX_SNAPSHOT_WIRE_BYTES }); }
  catch { gzip = null; }
  if (!(gzip instanceof Uint8Array)) fail("corrupt-snapshot", "Staged snapshot did not open under the vault key");
  const plain = await gunzipBounded(gzip, MAX_SNAPSHOT_BYTES);
  const text = decodeUtf8Strict(plain, "corrupt-snapshot", "Snapshot is not valid UTF-8");
  if (!text.endsWith("\n") || text.includes("\r")) fail("corrupt-snapshot", "Snapshot must use strict LF lines");
  const lines = text.split("\n");
  lines.pop();
  if (!lines.length) fail("corrupt-snapshot", "Snapshot has no header");
  const header = parseJsonStrict(lines[0], "corrupt-snapshot");
  if (!isPlainObject(header)) fail("corrupt-snapshot", "Snapshot header is not an object");
  const allowed = new Set(["v", "device", "seq", "count", "covers"]);
  for (const key of Object.keys(header)) if (!allowed.has(key)) fail("corrupt-snapshot", "Snapshot header has an unknown field");
  if (header.v !== 2) fail("corrupt-snapshot", "Migration snapshot must have version 2");
  if (typeof header.device !== "string" || !DEVICE_RE.test(header.device)
    || !Number.isSafeInteger(header.seq) || header.seq < 1
    || !Number.isSafeInteger(header.count) || header.count < 0) {
    fail("corrupt-snapshot", "Snapshot header identity is invalid");
  }
  if (!isPlainObject(header.covers)) fail("corrupt-snapshot", "Snapshot covers is not a table");
  for (const [device, seq] of Object.entries(header.covers)) {
    if (typeof device !== "string" || !device || CONTROL_RE.test(device) || !Number.isSafeInteger(seq) || seq < 0) {
      fail("corrupt-snapshot", "Snapshot covers entry is invalid");
    }
  }
  if (header.covers[header.device] !== header.seq) {
    fail("corrupt-snapshot", "Snapshot coverage of its own device is missing or mismatched");
  }
  if (lines.length !== header.count + 1) fail("corrupt-snapshot", "Snapshot change count does not match its header");
  const changes = lines.slice(1).map((line) => parseSnapshotChange(parseJsonStrict(line, "corrupt-snapshot")));
  const sorted = header.covers;
  const sortedCovers = {};
  for (const key of Object.keys(sorted).sort(compareUtf8)) sortedCovers[key] = sorted[key];
  const stateSha = await snapshotStateHash(sortedCovers, changes);
  return { header, covers: sortedCovers, changes, stateSha };
}

async function verifySnapshotRecord(client, record, context) {
  const file = await getFile(client, record.snapshotPath, {
    maxBytes: MAX_SNAPSHOT_WIRE_BYTES, requireEtag: true,
  });
  const decoded = await decodeSnapshotStrict(file.bytes, context, record.snapshotPath);
  if (decoded.header.device !== record.device || decoded.header.seq !== record.seq
    || decoded.header.count !== record.registerCount
    || canonicalJson(decoded.covers) !== canonicalJson(record.covers)
    || decoded.stateSha !== record.snapshotStateSha) {
    fail("snapshot-mismatch", "Staged snapshot does not match the planned vault state");
  }
  return file;
}

async function verifyMarkRecord(client, record) {
  const file = await getFile(client, record.markPath, { maxBytes: 1024, requireEtag: true });
  if (file.bytes.byteLength !== 0) fail("mark-mismatch", "Staged snapshot mark is not empty");
  return file;
}

async function verifyBlobRecord(client, record, context) {
  const file = await getFile(client, record.physical, {
    maxBytes: sealedLength(MAX_BLOB_BYTES) + 1024, requireEtag: true,
  });
  let opened;
  try { opened = context.open(record.logical, file.bytes, { maxPlainBytes: MAX_BLOB_BYTES }); }
  catch { opened = null; }
  if (!(opened instanceof Uint8Array) || await sha256Hex(opened) !== record.sha256) {
    fail("blob-mismatch", "Staged encrypted attachment does not match its content hash");
  }
  return file;
}

async function verifyStagedReplacements(client, record, context) {
  await verifySnapshotRecord(client, record, context);
  await verifyMarkRecord(client, record);
  for (const blob of record.blobs) await verifyBlobRecord(client, blob, context);
}

// A conditional PUT is tested with an unmatched If-Match on a file this
// migration already owns. A compliant server answers 412; a 2xx answer means
// it ignored the precondition, so migration stops before the header commit.
async function probeConditionalOverwrite(client, path) {
  const current = await getFile(client, path, { maxBytes: 1024, requireEtag: true });
  const bogus = `"lists-migration-precondition-${"0".repeat(16)}"`;
  let result;
  try {
    result = await requestUrl(client, fileUrl(client.base, path), {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream", "If-Match": bogus },
      body: current.bytes,
      readBody: false,
    });
  } catch (error) {
    if (!(error instanceof WebdavMigrationError) || !error.pending) throw error;
    pending("ambiguous-write", `Conditional-overwrite precondition probe for ${path} is uncertain`, {
      causeName: error.causeName,
    });
  }
  if (result.status === 412) return;
  if (result.status === 200 || result.status === 204) {
    fail("conditional-writes-unsupported", `Server ignored If-Match on ${path}`, { status: result.status });
  }
  const authError = authStatusError(result.status);
  if (authError) throw authError;
  if ([400, 405, 428, 501].includes(result.status)) {
    fail("conditional-writes-unsupported", `Server does not support conditional overwrite for ${path}`, { status: result.status });
  }
  fail("http-status", `Conditional-overwrite probe for ${path} answered ${result.status}`, { status: result.status });
}

async function ensureParents(client, path, record, save) {
  const parts = path.split("/");
  parts.pop();
  let current = "";
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    const url = collectionUrl(client.base, current);
    const result = await requestUrl(client, url, { method: "MKCOL", readBody: false });
    if (result.status === 201) {
      if (record && !record.createdFolders.includes(current)) {
        record.createdFolders.push(current);
        if (save) await save();
      }
      continue;
    }
    if ([200, 204, 301, 405, 409].includes(result.status)) continue;
    const authError = authStatusError(result.status);
    if (authError) throw authError;
    if (result.status === 404 && current === "lists") continue;
    fail("folder-create-failed", `Could not create storage folder ${current}`, { status: result.status });
  }
}

async function getExistingOptional(client, path, maxBytes = MAX_BLOB_BYTES + 1024 * 1024) {
  const result = await requestUrl(client, fileUrl(client.base, path), {
    method: "GET", readBody: true, maxBytes,
  });
  if (result.status === 404) return null;
  const authError = authStatusError(result.status);
  if (authError) throw authError;
  if (result.status !== 200) fail("http-status", `GET ${path} answered ${result.status}`, { status: result.status });
  return { bytes: result.bytes, etag: result.etag, size: result.bytes.byteLength };
}

async function verifyReadbackFile(client, path, expectedBytes, verifyBytes, maxBytes) {
  let result;
  try {
    result = await requestUrl(client, fileUrl(client.base, path), {
      method: "GET", readBody: true, maxBytes,
    });
  } catch (error) {
    if (error instanceof WebdavMigrationError && error.pending) throw error;
    pending("ambiguous-write", `Could not read back ${path} after the write`, { causeName: error?.name });
  }
  if (result.status === 404) {
    pending("ambiguous-write", `Readback of ${path} is missing after the write`, { status: 404 });
  }
  const authError = authStatusError(result.status);
  if (authError) throw authError;
  if (result.status !== 200) {
    pending("readback-unreadable", `Readback of ${path} answered ${result.status}`, { status: result.status });
  }
  const ok = verifyBytes ? await verifyBytes(result.bytes) : bytesEqual(result.bytes, expectedBytes);
  if (!ok) fail("byte-conflict", `Readback of ${path} does not match the staged bytes`);
  return { bytes: result.bytes, etag: result.etag };
}

async function putCreate(client, path, wireBytes, {
  verifyExisting, maxBytes, record, save, exact = true,
}) {
  const expected = new Uint8Array(wireBytes);
  const limit = Math.max(maxBytes, expected.byteLength + 4096);
  for (let folderAttempt = 0; folderAttempt < 2; folderAttempt += 1) {
    let pre;
    const head = await headFile(client, path);
    if (head.status === 200) {
      pre = await getExistingOptional(client, path, limit);
      if (pre) {
        const ok = verifyExisting ? await verifyExisting(pre.bytes) : bytesEqual(pre.bytes, expected);
        if (!ok) fail("byte-conflict", `An unexpected existing file occupies ${path}`);
        return { wrote: false, status: 412, resolved: true, existing: true, bytes: pre.bytes, etag: pre.etag };
      }
    } else if (head.status === 401 || head.status === 403) {
      const authError = authStatusError(head.status);
      throw authError;
    } else if (head.status === 405 || head.status === 501 || head.status === 400) {
      // Server has no HEAD; fall back to a bounded GET existence check.
      const preGet = await requestUrl(client, fileUrl(client.base, path), {
        method: "GET", readBody: true, maxBytes: limit,
      });
      if (preGet.status === 200) {
        const ok = verifyExisting ? await verifyExisting(preGet.bytes) : bytesEqual(preGet.bytes, expected);
        if (!ok) fail("byte-conflict", `An unexpected existing file occupies ${path}`);
        return { wrote: false, status: 412, resolved: true, existing: true, bytes: preGet.bytes, etag: preGet.etag };
      }
      if (preGet.status !== 404) {
        const authError = authStatusError(preGet.status);
        if (authError) throw authError;
        fail("http-status", `Could not check ${path} before creating it`, { status: preGet.status });
      }
    } else if (head.status !== 404) {
      fail("http-status", `HEAD ${path} answered ${head.status}`, { status: head.status });
    }
    let result;
    try {
      result = await requestUrl(client, fileUrl(client.base, path), {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream", "If-None-Match": "*" },
        body: expected,
        readBody: false,
      });
    } catch (error) {
      if (!(error instanceof WebdavMigrationError) || !error.pending) throw error;
      let read;
      try { read = await getExistingOptional(client, path, limit); }
      catch (readError) {
        pending("ambiguous-write", `Conditional create of ${path} is uncertain and readback failed`, {
          causeName: error.causeName ?? readError?.causeName,
        });
      }
      if (!read) pending("ambiguous-write", `Conditional create of ${path} is uncertain`, { causeName: error.causeName });
      const ok = verifyExisting ? await verifyExisting(read.bytes) : bytesEqual(read.bytes, expected);
      if (!ok) fail("byte-conflict", `An ambiguous create left different bytes at ${path}`);
      return { wrote: null, status: null, resolved: true, existing: false, bytes: read.bytes, etag: read.etag };
    }
    if (result.status === 201) {
      const read = await verifyReadbackFile(
        client, path, expected,
        exact ? ((bytes) => bytesEqual(bytes, expected)) : null,
        limit,
      );
      return { wrote: true, status: 201, resolved: true, existing: false, bytes: read.bytes, etag: read.etag };
    }
    if (result.status === 412) {
      const read = await getExistingOptional(client, path, limit);
      if (!read) fail("precondition-failed", `Conditional create of ${path} answered 412 but no file exists`);
      const ok = verifyExisting ? await verifyExisting(read.bytes) : bytesEqual(read.bytes, expected);
      if (!ok) fail("byte-conflict", `Conditional create of ${path} collided with different bytes`);
      return { wrote: false, status: 412, resolved: true, existing: true, bytes: read.bytes, etag: read.etag };
    }
    if (result.status === 404 || result.status === 409 || result.status === 403) {
      if (result.status === 403) {
        const parent = path.split("/").slice(0, -1).join("/");
        const parentEntries = await listCollection(client, parent);
        if (parentEntries !== null) {
          throw new WebdavMigrationError("forbidden", `PUT ${path} answered 403`, { status: 403 });
        }
      }
      if (folderAttempt === 0) {
        await ensureParents(client, path, record, save);
        continue;
      }
      fail("collection-missing", `The folder for ${path} could not be created`, { status: result.status });
    }
    const authError = authStatusError(result.status);
    if (authError) throw authError;
    if ([200, 204, 400, 405, 428, 501].includes(result.status)) {
      fail("conditional-writes-unsupported", `Server does not support conditional create for ${path}`, { status: result.status });
    }
    fail("http-status", `PUT ${path} answered ${result.status}`, { status: result.status });
  }
  fail("collection-missing", `The folder for ${path} could not be created`);
}

async function putOverwrite(client, path, targetBytes, {
  sourceEtag, verifyReadback, verifyStillSource, maxBytes, what = "conditional overwrite",
  contentType = "application/json",
}) {
  const etag = requireStrongEtag(sourceEtag, path);
  const limit = Math.max(maxBytes, targetBytes.byteLength + 4096);
  const readBack = async (suffix, details = {}) => {
    try {
      return await requestUrl(client, fileUrl(client.base, path), { method: "GET", readBody: true, maxBytes: limit });
    } catch (error) {
      if (error instanceof WebdavMigrationError && error.code === "aborted") throw error;
      pending("ambiguous-write", `${what} of ${path} is uncertain and ${suffix} failed`, {
        causeName: error?.causeName ?? error?.name, ...details,
      });
    }
  };
  const resolveUncertainRead = async (read, details = {}) => {
    if (read.status === 200) {
      if (await verifyReadback(read.bytes)) {
        return { wrote: null, status: details.status ?? null, resolved: true, bytes: read.bytes, etag: read.etag };
      }
      if (verifyStillSource && await verifyStillSource(read.bytes)) {
        pending("ambiguous-write", `${what} of ${path} is uncertain and still shows the source`, details);
      }
      fail("readback-mismatch", `${what} of ${path} left unexpected bytes`, details);
    }
    if (read.status === 404) {
      pending("ambiguous-write", `${what} of ${path} is uncertain and the file is missing`, { ...details, status: 404 });
    }
    pending("ambiguous-write", `${what} of ${path} is uncertain and readback answered ${read.status}`, {
      ...details, status: read.status,
    });
  };
  let result;
  try {
    result = await requestUrl(client, fileUrl(client.base, path), {
      method: "PUT",
      headers: { "Content-Type": contentType, "If-Match": etag },
      body: targetBytes,
      readBody: false,
    });
  } catch (error) {
    if (!(error instanceof WebdavMigrationError) || !error.pending) throw error;
    const read = await readBack("readback");
    return await resolveUncertainRead(read, { causeName: error.causeName });
  }
  if (result.status === 200 || result.status === 204) {
    const read = await readBack(`readback after acknowledgement`);
    if (read.status === 200) {
      if (!await verifyReadback(read.bytes)) {
        fail("readback-mismatch", `${what} of ${path} was acknowledged but readback does not match`, {
          postWrite: true, status: result.status,
        });
      }
      return { wrote: true, status: result.status, resolved: true, bytes: read.bytes, etag: read.etag };
    }
    if (read.status === 404) {
      fail("readback-mismatch", `${what} of ${path} is missing after acknowledgement`, {
        postWrite: true, status: result.status,
      });
    }
    pending("ambiguous-write", `Readback of ${path} after ${what} answered ${read.status}`, {
      postWrite: true, status: read.status,
    });
  }
  if (result.status === 412) {
    const read = await readBack("readback after precondition refusal");
    if (read.status === 200 && await verifyReadback(read.bytes)) {
      return { wrote: false, status: 412, resolved: true, already: true, bytes: read.bytes, etag: read.etag };
    }
    fail("precondition-failed", `${what} of ${path} failed its precondition`, { status: 412 });
  }
  const authError = authStatusError(result.status);
  if (authError) throw authError;
  if ([400, 405, 428, 501].includes(result.status)) {
    fail("conditional-writes-unsupported", `Server does not support ${what} for ${path}`, { status: result.status });
  }
  // A 5xx status (for example a gateway timeout) does not prove the server
  // rejected the write: gateways may report failure after the PUT committed.
  const read = await readBack(`readback after status ${result.status}`, { status: result.status });
  return await resolveUncertainRead(read, { status: result.status });
}

async function deleteConditional(client, path, expected, { maxBytes, what = "delete" } = {}) {
  const readLimit = Math.max(maxBytes, expected.size + 4096);
  const exactGoneReadback = async () => {
    let check;
    try {
      check = await requestUrl(client, fileUrl(client.base, path), {
        method: "GET", readBody: true, maxBytes: readLimit,
      });
    } catch (error) {
      if (error instanceof WebdavMigrationError && error.code === "aborted") throw error;
      pending("ambiguous-delete", `Deletion of ${path} is uncertain and readback failed`, {
        causeName: error?.causeName ?? error?.name,
      });
    }
    if (check.status === 404) return true;
    if (check.status === 200) {
      if (check.bytes.byteLength === expected.size && await sha256Hex(check.bytes) === expected.sha256) {
        pending("ambiguous-delete", `Deletion of ${path} is uncertain and the file is still present`);
      }
      fail("clear-file-changed", `File ${path} changed during deletion`);
    }
    const checkAuthError = authStatusError(check.status);
    if (checkAuthError) {
      pending("ambiguous-delete", `Readback of ${path} after delete answered ${check.status}`, {
        status: check.status, causeCode: checkAuthError.code,
      });
    }
    pending("ambiguous-delete", `Readback of ${path} after delete answered ${check.status}`, {
      status: check.status,
    });
  };
  const read = await requestUrl(client, fileUrl(client.base, path), {
    method: "GET", readBody: true, maxBytes: readLimit,
  });
  if (read.status === 404) return { gone: true, status: 404 };
  const authError = authStatusError(read.status);
  if (authError) throw authError;
  if (read.status !== 200) fail("http-status", `GET ${path} before ${what} answered ${read.status}`, { status: read.status });
  if (read.bytes.byteLength !== expected.size || await sha256Hex(read.bytes) !== expected.sha256) {
    fail("clear-file-changed", `Refusing to delete changed file ${path}`);
  }
  const etag = requireStrongEtag(read.etag, path);
  let result;
  try {
    result = await requestUrl(client, fileUrl(client.base, path), {
      method: "DELETE",
      headers: { "If-Match": etag },
      readBody: false,
    });
  } catch (error) {
    if (!(error instanceof WebdavMigrationError) || !error.pending) throw error;
    if (await exactGoneReadback()) return { gone: true, status: null, resolved: true };
    pending("ambiguous-delete", `Deletion of ${path} is uncertain`);
  }
  if (result.status === 200 || result.status === 204) {
    await exactGoneReadback();
    return { gone: true, status: result.status, wrote: true, resolved: true };
  }
  if (result.status === 404) return { gone: true, status: 404, resolved: true };
  if (result.status === 412) fail("precondition-failed", `Delete ${path} failed its precondition`, { status: 412 });
  const resultAuthError = authStatusError(result.status);
  if (resultAuthError) throw resultAuthError;
  if ([400, 405, 428, 501].includes(result.status)) {
    fail("conditional-writes-unsupported", `Server does not support conditional delete for ${path}`, { status: result.status });
  }
  fail("http-status", `DELETE ${path} answered ${result.status}`, { status: result.status });
}

function makeTargetHeader(vaultId, wrapped) {
  return utf8Bytes(JSON.stringify({
    format: 4,
    vault: vaultId,
    salt: wrapped.salt,
    nonce: wrapped.nonce,
    key: wrapped.key,
  }));
}

function wrappedFromHeader(header) {
  return { salt: header.salt, nonce: header.nonce, key: header.key };
}

function progressKey(endpoint, vaultId) {
  return `${PROGRESS_PREFIX}${endpoint}\u0000${vaultId}`;
}

export function webdavMigrationProgressKey(endpoint, vaultId) {
  return progressKey(endpoint, vaultId);
}

export function webdavMigrationProgressPrefix(endpoint) {
  return `${PROGRESS_PREFIX}${endpoint}\u0000`;
}

function summarizeProgressRecord(key, value) {
  if (!isPlainObject(value)) {
    return { key, corrupt: true, type: null, phase: null, endpoint: null, vaultId: null };
  }
  return {
    key,
    corrupt: false,
    type: typeof value.type === "string" ? value.type : null,
    phase: typeof value.phase === "string" ? value.phase : null,
    endpoint: typeof value.endpoint === "string" ? value.endpoint : null,
    vaultId: typeof value.vaultId === "string" ? value.vaultId : null,
  };
}

// Read-only endpoint-scoped scan for incomplete migration/rotation progress.
// Works without trusting the current vault.json header (which may be replaced or
// malformed). It never creates the progress database: when using IndexedDB it
// first requires indexedDB.databases() and returns fail-closed if that API is
// unavailable. Callers should hold their shared writer lock while checking.
export async function readWebdavMigrationProgress({
  endpoint,
  progressStore,
  dbName = "lists-webdav-migration",
  storeName = "progress",
} = {}) {
  const canonical = validateEndpoint(endpoint).href;
  const prefix = webdavMigrationProgressPrefix(canonical);
  if (progressStore) {
    const store = normalizeProgressStore(progressStore);
    if (!store.keys) {
      fail("progress-unavailable", "Progress store cannot enumerate keys for the read-only migration check");
    }
    let keys;
    try { keys = await store.keys(); }
    catch { fail("progress-unavailable", "Could not enumerate migration progress"); }
    if (!Array.isArray(keys)) fail("progress-unavailable", "Progress store keys result is invalid");
    const records = [];
    for (const key of keys.sort(compareUtf8)) {
      if (typeof key !== "string" || !key.startsWith(prefix)) continue;
      let value;
      try { value = await store.load(key); }
      catch { value = null; }
      records.push(summarizeProgressRecord(key, value));
    }
    return { incomplete: records.length > 0, records, source: "progress-store" };
  }
  const indexed = globalThis.indexedDB;
  if (!indexed) {
    fail("progress-unavailable", "IndexedDB is unavailable for the read-only migration check");
  }
  if (typeof indexed.databases !== "function") {
    fail("progress-unavailable", "IndexedDB database enumeration is unavailable; refusing to assume no migration is pending");
  }
  let databases;
  try { databases = await indexed.databases(); }
  catch { fail("progress-unavailable", "Could not enumerate IndexedDB databases for the read-only migration check"); }
  if (!Array.isArray(databases)) {
    fail("progress-unavailable", "IndexedDB database enumeration returned an invalid result");
  }
  const existing = databases.find((entry) => entry?.name === dbName);
  if (!existing) return { incomplete: false, records: [], source: "indexeddb" };
  const db = await new Promise((resolve, reject) => {
    let request;
    try { request = indexed.open(dbName); }
    catch { reject(new Error("open failed")); return; }
    request.onupgradeneeded = () => { try { request.transaction?.abort(); } catch { /* aborted */ } };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("open failed"));
    request.onblocked = () => reject(new Error("open blocked"));
  }).catch(() => { fail("progress-unavailable", "Could not open the progress database for the read-only check"); });
  try {
    if (!db.objectStoreNames.contains(storeName)) {
      return { incomplete: false, records: [], source: "indexeddb" };
    }
    const { keys, values } = await new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction(storeName, "readonly"); }
      catch { reject(new Error("transaction failed")); return; }
      const store = tx.objectStore(storeName);
      const keyRequest = store.getAllKeys();
      const valueRequest = store.getAll();
      keyRequest.onerror = () => reject(keyRequest.error || new Error("keys failed"));
      valueRequest.onerror = () => reject(valueRequest.error || new Error("values failed"));
      tx.oncomplete = () => resolve({ keys: keyRequest.result, values: valueRequest.result });
      tx.onerror = () => reject(tx.error || new Error("transaction failed"));
      tx.onabort = () => reject(tx.error || new Error("transaction aborted"));
    }).catch(() => { fail("progress-unavailable", "Could not read migration progress for the read-only check"); });
    const records = [];
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index];
      if (typeof key !== "string" || !key.startsWith(prefix)) continue;
      records.push(summarizeProgressRecord(key, values[index]));
    }
    records.sort((left, right) => compareUtf8(left.key, right.key));
    return { incomplete: records.length > 0, records, source: "indexeddb" };
  } finally {
    try { db.close(); } catch { /* closed */ }
  }
}

async function loadProgress(store, key) {
  let record;
  try { record = await store.load(key); } catch { fail("progress-unavailable", "Could not read migration progress"); }
  if (record === null || record === undefined) return null;
  if (!isPlainObject(record)) fail("invalid-progress", "Stored migration progress is not an object");
  assertNoPersistedSecrets(record);
  return record;
}

async function saveProgress(store, key, record) {
  const copy = cloneJson(record);
  assertNoPersistedSecrets(copy);
  try { await store.save(key, copy); } catch { fail("progress-unavailable", "Could not save migration progress"); }
}

async function deleteProgress(store, key) {
  try { await store.delete(key); } catch { fail("progress-unavailable", "Could not clear migration progress"); }
}

function buildEncryptManifest(record) {
  return {
    version: 1,
    type: "encrypt-manifest",
    endpoint: record.endpoint,
    vaultId: record.vaultId,
    sourceHeader: record.sourceHeader,
    targetHeader: record.targetHeader,
    device: record.device,
    seq: record.seq,
    covers: cloneJson(record.covers),
    registerCount: record.registerCount,
    snapshotStateSha: record.snapshotStateSha,
    snapshotPath: record.snapshotPath,
    markPath: record.markPath,
    clearFiles: record.clearFiles.map((entry) => ({
      path: entry.path, kind: entry.kind, sha256: entry.sha256, size: entry.size,
    })),
    pushFiles: record.pushFiles.map((entry) => ({
      path: entry.path, logical: entry.logical ?? entry.path, sha256: entry.sha256, size: entry.size,
    })),
    blobs: record.blobs.map((blob) => ({
      logical: blob.logical, physical: blob.physical, sha256: blob.sha256, size: blob.size,
    })),
    blobFolders: [...record.blobFolders],
    backupFolders: [...record.backupFolders],
    identity: record.identity,
    now: Number.isSafeInteger(record.now) ? record.now : null,
  };
}

function buildRotateManifest(record) {
  return {
    version: 1,
    type: "rotate-manifest",
    endpoint: record.endpoint,
    vaultId: record.vaultId,
    sourceHeader: record.sourceHeader,
    targetHeader: record.targetHeader,
  };
}

async function sealProgressManifest(manifest, context) {
  const bytes = utf8Bytes(canonicalJson(manifest));
  return base64Encode(context.seal(PROGRESS_MANIFEST_PATH, bytes));
}

async function openProgressManifest(record, context, expectedType) {
  if (typeof record.manifestSeal !== "string" || !record.manifestSeal) {
    fail("invalid-progress", "Stored migration progress has no authenticated manifest");
  }
  const sealed = base64DecodeStrict(record.manifestSeal, "invalid-progress", "Stored progress manifest is invalid");
  let opened;
  try { opened = context.open(PROGRESS_MANIFEST_PATH, sealed, { maxPlainBytes: MAX_MANIFEST_BYTES }); }
  catch { opened = null; }
  if (!(opened instanceof Uint8Array)) {
    fail("invalid-progress", "Stored progress manifest failed authentication; progress retained");
  }
  const text = decodeUtf8Strict(opened, "invalid-progress", "Stored progress manifest is not valid UTF-8");
  const manifest = parseJsonStrict(text, "invalid-progress");
  if (!isPlainObject(manifest) || manifest.version !== 1 || manifest.type !== expectedType) {
    fail("invalid-progress", "Stored progress manifest has an unexpected type");
  }
  return manifest;
}

function applyEncryptManifest(record, manifest) {
  record.endpoint = manifest.endpoint;
  record.vaultId = manifest.vaultId;
  record.sourceHeader = manifest.sourceHeader;
  record.targetHeader = manifest.targetHeader;
  record.device = manifest.device;
  record.seq = manifest.seq;
  record.covers = cloneJson(manifest.covers);
  record.registerCount = manifest.registerCount;
  record.snapshotStateSha = manifest.snapshotStateSha;
  record.snapshotPath = manifest.snapshotPath;
  record.markPath = manifest.markPath;
  record.clearFiles = manifest.clearFiles.map((entry) => ({ ...entry }));
  record.pushFiles = manifest.pushFiles.map((entry) => ({ ...entry }));
  record.blobs = manifest.blobs.map((blob) => ({ ...blob }));
  record.blobFolders = [...manifest.blobFolders];
  record.backupFolders = [...manifest.backupFolders];
  record.identity = manifest.identity;
  record.now = manifest.now === null ? undefined : manifest.now;
  return record;
}

async function validateEncryptManifest(manifest, opt, vaultId, context) {
  if (!isPlainObject(manifest) || manifest.version !== 1 || manifest.type !== "encrypt-manifest") {
    fail("invalid-progress", "Stored encrypt manifest is invalid");
  }
  const allowedKeys = new Set([
    "version", "type", "endpoint", "vaultId", "sourceHeader", "targetHeader", "device", "seq",
    "covers", "registerCount", "snapshotStateSha", "snapshotPath", "markPath", "clearFiles",
    "pushFiles", "blobs", "blobFolders", "backupFolders", "identity", "now",
  ]);
  for (const key of Object.keys(manifest)) {
    if (!allowedKeys.has(key)) fail("invalid-progress", "Stored encrypt manifest has an unknown field");
  }
  if (manifest.endpoint !== opt.endpoint || manifest.vaultId !== vaultId) {
    fail("invalid-progress", "Stored encrypt manifest belongs to another endpoint or vault");
  }
  const sourceHeader = base64DecodeStrict(manifest.sourceHeader, "invalid-progress", "Stored source header is invalid");
  const targetHeader = base64DecodeStrict(manifest.targetHeader, "invalid-progress", "Stored target header is invalid");
  const source = parseVaultHeader(sourceHeader, "invalid-progress");
  const target = parseVaultHeader(targetHeader, "invalid-progress");
  if (source.format !== 2 || source.vault !== vaultId || target.format !== 4 || target.vault !== vaultId) {
    fail("invalid-progress", "Stored encrypt manifest headers are invalid");
  }
  if (!DEVICE_RE.test(manifest.device ?? "") || manifest.seq !== 1
    || manifest.snapshotPath !== `${ROOT}/snap/${snapshotFileName(manifest.device, manifest.seq)}`
    || manifest.markPath !== `${ROOT}/log/${markFileName(manifest.device, manifest.seq)}`) {
    fail("invalid-progress", "Stored encrypt manifest snapshot identity is invalid");
  }
  if (!isPlainObject(manifest.covers) || manifest.covers[manifest.device] !== manifest.seq) {
    fail("invalid-progress", "Stored encrypt manifest covers are invalid");
  }
  for (const [device, seq] of Object.entries(manifest.covers)) {
    if (typeof device !== "string" || !device || CONTROL_RE.test(device)
      || !Number.isSafeInteger(seq) || seq < 0) {
      fail("invalid-progress", "Stored encrypt manifest covers are invalid");
    }
  }
  if (!Number.isSafeInteger(manifest.registerCount) || manifest.registerCount < 0
    || !SHA256_RE.test(manifest.snapshotStateSha ?? "") || !SHA256_RE.test(manifest.identity ?? "")
    || !(manifest.now === null || (Number.isSafeInteger(manifest.now) && manifest.now >= 0))) {
    fail("invalid-progress", "Stored encrypt manifest state is invalid");
  }
  if (!Array.isArray(manifest.clearFiles) || !Array.isArray(manifest.pushFiles)
    || !Array.isArray(manifest.blobs) || !Array.isArray(manifest.blobFolders)
    || !Array.isArray(manifest.backupFolders)) {
    fail("invalid-progress", "Stored encrypt manifest plans are missing");
  }
  const clearPaths = new Set();
  const clearBlobs = new Map();
  for (const entry of manifest.clearFiles) {
    if (!isPlainObject(entry) || !logicalPathValid(entry.path)
      || !["log", "snapshot", "mark", "blob", "backup"].includes(entry.kind)
      || !SHA256_RE.test(entry.sha256 ?? "") || !Number.isSafeInteger(entry.size) || entry.size < 0
      || clearPaths.has(entry.path)) {
      fail("invalid-progress", "Stored encrypt manifest clear plan is malformed");
    }
    clearPaths.add(entry.path);
    if (entry.kind === "log" || entry.kind === "snapshot") {
      const dir = entry.kind === "log" ? `${ROOT}/log/` : `${ROOT}/snap/`;
      if (!entry.path.startsWith(dir)) fail("invalid-progress", "Stored clear log/snapshot path is outside its folder");
      const name = entry.path.slice(dir.length);
      if (!name || name.includes("/")) fail("invalid-progress", "Stored clear log/snapshot path is not a direct child");
      const parsed = parseListName(name, ".jsonl");
      if (!parsed || (entry.kind === "log" && parsed.seq === 0)) fail("invalid-progress", "Stored clear log/snapshot path is not canonical");
    } else if (entry.kind === "mark") {
      const dir = `${ROOT}/log/`;
      if (!entry.path.startsWith(dir)) fail("invalid-progress", "Stored clear mark path is outside lists/log");
      const name = entry.path.slice(dir.length);
      if (!name || name.includes("/") || !parseListName(name, ".snap")) {
        fail("invalid-progress", "Stored clear mark path is not canonical");
      }
    } else if (entry.kind === "blob") {
      const match = /^lists\/blobs\/([0-9a-f]{2})\/([0-9a-f]{64})$/.exec(entry.path);
      if (!match || match[2] !== entry.sha256 || match[1] !== entry.sha256.slice(0, 2)) {
        fail("invalid-progress", "Stored clear blob path does not match its content hash");
      }
      clearBlobs.set(entry.path, entry);
    } else {
      const match = /^lists\/backups\/([A-Za-z0-9-]{1,64})\/([^/]+)$/.exec(entry.path);
      if (!match || !BACKUP_NAME_RE.test(match[2])) {
        fail("invalid-progress", "Stored clear backup path is not canonical");
      }
    }
  }
  if (clearPaths.has(manifest.snapshotPath) || clearPaths.has(manifest.markPath)) {
    fail("invalid-progress", "Stored staged paths collide with clear-file paths");
  }
  const pushSeen = new Set();
  for (const entry of manifest.pushFiles) {
    if (!isPlainObject(entry) || !logicalPathValid(entry.path)
      || !entry.path.startsWith(`${ROOT}/push/`)
      || entry.path.slice(`${ROOT}/push/`.length).includes("/")
      || !entry.path.endsWith(".json") || entry.path.endsWith("/.json")
      || entry.logical !== entry.path
      || !SHA256_RE.test(entry.sha256 ?? "") || !Number.isSafeInteger(entry.size)
      || entry.size < 0 || entry.size > MAX_PUSH_BYTES
      || pushSeen.has(entry.path) || clearPaths.has(entry.path)) {
      fail("invalid-progress", "Stored encrypt manifest push plan is malformed");
    }
    pushSeen.add(entry.path);
  }
  const blobLogicalSeen = new Set();
  const blobPhysicalSeen = new Set();
  for (const blob of manifest.blobs) {
    if (!isPlainObject(blob) || !logicalPathValid(blob.logical) || !logicalPathValid(blob.physical)
      || !/^lists\/blobs\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(blob.physical)
      || !SHA256_RE.test(blob.sha256 ?? "") || !Number.isSafeInteger(blob.size) || blob.size < 0
      || blob.physical === blob.logical
      || blobLogicalSeen.has(blob.logical) || blobPhysicalSeen.has(blob.physical)) {
      fail("invalid-progress", "Stored encrypt manifest blob plan is malformed");
    }
    const clear = clearBlobs.get(blob.logical);
    if (!clear || clear.sha256 !== blob.sha256 || clear.size !== blob.size) {
      fail("invalid-progress", "Stored blob plan does not match its clear attachment");
    }
    let expectedPhysical;
    try { expectedPhysical = await context.physicalPath(blob.logical); } catch { expectedPhysical = null; }
    if (expectedPhysical !== blob.physical) {
      fail("invalid-progress", "Stored blob physical path does not match the key");
    }
    blobLogicalSeen.add(blob.logical);
    blobPhysicalSeen.add(blob.physical);
  }
  for (const path of clearBlobs.keys()) {
    if (!blobLogicalSeen.has(path)) {
      fail("invalid-progress", "Stored encrypt manifest omits an encrypted attachment replacement");
    }
  }
  const blobFolderSeen = new Set();
  for (const folder of manifest.blobFolders) {
    if (typeof folder !== "string" || !/^[0-9a-f]{2}$/.test(folder) || blobFolderSeen.has(folder)) {
      fail("invalid-progress", "Stored encrypt manifest blob folders are invalid");
    }
    blobFolderSeen.add(folder);
  }
  const backupFolderSeen = new Set();
  for (const folder of manifest.backupFolders) {
    if (typeof folder !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(folder) || backupFolderSeen.has(folder)) {
      fail("invalid-progress", "Stored encrypt manifest backup folders are invalid");
    }
    backupFolderSeen.add(folder);
  }
  return { sourceHeader, targetHeader, source, target };
}

function validateRotateManifest(manifest, opt, vaultId) {
  if (!isPlainObject(manifest) || manifest.version !== 1 || manifest.type !== "rotate-manifest") {
    fail("invalid-progress", "Stored rotation manifest is invalid");
  }
  const keys = Object.keys(manifest);
  if (keys.length !== 6 || !["version", "type", "endpoint", "vaultId", "sourceHeader", "targetHeader"].every((key) => hasOwn(manifest, key))) {
    fail("invalid-progress", "Stored rotation manifest has unexpected fields");
  }
  if (manifest.endpoint !== opt.endpoint || manifest.vaultId !== vaultId) {
    fail("invalid-progress", "Stored rotation manifest belongs to another endpoint or vault");
  }
  const sourceHeader = base64DecodeStrict(manifest.sourceHeader, "invalid-progress", "Stored source header is invalid");
  const targetHeader = base64DecodeStrict(manifest.targetHeader, "invalid-progress", "Stored target header is invalid");
  const source = parseVaultHeader(sourceHeader, "invalid-progress");
  const target = parseVaultHeader(targetHeader, "invalid-progress");
  if (source.format !== 4 || target.format !== 4 || source.vault !== vaultId || target.vault !== vaultId) {
    fail("invalid-progress", "Stored rotation manifest headers are invalid");
  }
  return { sourceHeader, targetHeader, source, target };
}

function validateEncryptRecord(record, opt, vaultId) {
  if (record.version !== 1 || record.type !== "encrypt") fail("progress-conflict", "Stored progress belongs to another operation");
  if (record.endpoint !== opt.endpoint || record.vaultId !== vaultId) {
    fail("progress-conflict", "Stored progress belongs to another endpoint or vault");
  }
  if (!["planned", "committing", "committed"].includes(record.phase)) {
    fail("invalid-progress", "Stored migration phase is invalid");
  }
  if (typeof record.manifestSeal !== "string" || !record.manifestSeal) {
    fail("invalid-progress", "Stored migration progress has no authenticated manifest");
  }
  const sourceHeader = base64DecodeStrict(record.sourceHeader, "invalid-progress", "Stored source header is invalid");
  const targetHeader = base64DecodeStrict(record.targetHeader, "invalid-progress", "Stored target header is invalid");
  const source = parseVaultHeader(sourceHeader, "invalid-progress");
  const target = parseVaultHeader(targetHeader, "invalid-progress");
  if (source.format !== 2 || source.vault !== vaultId || target.format !== 4 || target.vault !== vaultId) {
    fail("invalid-progress", "Stored migration headers are invalid");
  }
  if (!DEVICE_RE.test(record.device ?? "") || record.seq !== 1
    || typeof record.snapshotPath !== "string" || typeof record.markPath !== "string"
    || record.snapshotPath !== `${ROOT}/snap/${snapshotFileName(record.device, record.seq)}`
    || record.markPath !== `${ROOT}/log/${markFileName(record.device, record.seq)}`
    || !isPlainObject(record.covers) || !Number.isSafeInteger(record.registerCount) || record.registerCount < 0
    || !SHA256_RE.test(record.snapshotStateSha ?? "") || !SHA256_RE.test(record.identity ?? "")
    || !Array.isArray(record.clearFiles) || !Array.isArray(record.pushFiles) || !Array.isArray(record.blobs)
    || !Array.isArray(record.blobFolders) || !Array.isArray(record.backupFolders)
    || !Array.isArray(record.createdFolders) || !Array.isArray(record.clearedPaths)) {
    fail("invalid-progress", "Stored migration progress is incomplete or malformed");
  }
  if (record.covers[record.device] !== record.seq) fail("invalid-progress", "Stored migration snapshot covers are invalid");
  for (const [device, seq] of Object.entries(record.covers)) {
    if (typeof device !== "string" || !device || CONTROL_RE.test(device)
      || !Number.isSafeInteger(seq) || seq < 0) {
      fail("invalid-progress", "Stored migration snapshot covers are invalid");
    }
  }
  const seen = new Set();
  for (const file of record.clearFiles) {
    if (!isPlainObject(file) || !logicalPathValid(file.path)
      || !["log", "snapshot", "mark", "blob", "backup"].includes(file.kind)
      || !SHA256_RE.test(file.sha256 ?? "") || !Number.isSafeInteger(file.size) || file.size < 0
      || seen.has(file.path)) fail("invalid-progress", "Stored clear-file plan is malformed");
    seen.add(file.path);
  }
  for (const push of record.pushFiles) {
    if (!isPlainObject(push) || !logicalPathValid(push.path)
      || !push.path.startsWith(`${ROOT}/push/`) || !push.path.endsWith(".json")
      || !SHA256_RE.test(push.sha256 ?? "") || !Number.isSafeInteger(push.size) || push.size < 0
      || seen.has(push.path)) fail("invalid-progress", "Stored push plan is malformed");
    seen.add(push.path);
  }
  const physicalSeen = new Set();
  for (const blob of record.blobs) {
    if (!isPlainObject(blob) || !logicalPathValid(blob.logical) || !logicalPathValid(blob.physical)
      || !blob.logical.startsWith(`${ROOT}/blobs/`) || !SHA256_RE.test(blob.sha256 ?? "")
      || !/^lists\/blobs\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(blob.physical)
      || !Number.isSafeInteger(blob.size) || blob.size < 0
      || physicalSeen.has(blob.physical)) fail("invalid-progress", "Stored blob plan is malformed");
    physicalSeen.add(blob.physical);
  }
  return { sourceHeader, targetHeader, source, target };
}

function validateRotateRecord(record, opt, vaultId) {
  if (record.version !== 1 || record.type !== "rotate") fail("progress-conflict", "Stored progress belongs to another operation");
  if (record.endpoint !== opt.endpoint || record.vaultId !== vaultId) {
    fail("progress-conflict", "Stored progress belongs to another endpoint or vault");
  }
  const sourceHeader = base64DecodeStrict(record.sourceHeader, "invalid-progress", "Stored source header is invalid");
  const targetHeader = base64DecodeStrict(record.targetHeader, "invalid-progress", "Stored target header is invalid");
  const source = parseVaultHeader(sourceHeader, "invalid-progress");
  const target = parseVaultHeader(targetHeader, "invalid-progress");
  if (source.format !== 4 || target.format !== 4 || source.vault !== vaultId || target.vault !== vaultId) {
    fail("invalid-progress", "Stored rotation headers are invalid");
  }
  if (typeof record.manifestSeal !== "string" || !record.manifestSeal) {
    fail("invalid-progress", "Stored rotation progress has no authenticated manifest");
  }
  return { sourceHeader, targetHeader, source, target };
}

async function checkFileUnchanged(client, entry, maxBytes) {
  const head = await headFile(client, entry.path);
  if (head.status === 200) {
    if (typeof head.etag === "string" && entry.etag && head.etag.trim() === entry.etag) return;
    if (typeof head.etag === "string" && head.etag.trim() && !head.etag.trim().startsWith("W/")
      && entry.etag && head.etag.trim() !== entry.etag) {
      // Fall through to a content check: some servers change an ETag without changing bytes.
    }
  } else if (head.status === 404) {
    fail("source-changed", `Vault file disappeared before commit: ${entry.path}`);
  } else if (![400, 405, 501].includes(head.status)) {
    const authError = authStatusError(head.status);
    if (authError) throw authError;
    fail("http-status", `HEAD ${entry.path} answered ${head.status}`, { status: head.status });
  }
  const file = await getFile(client, entry.path, { maxBytes, requireEtag: false });
  if (file.size !== entry.size || await sha256Hex(file.bytes) !== entry.sha256) {
    fail("source-changed", `Vault file changed before commit: ${entry.path}`);
  }
}

async function verifySourceBeforeCommit(client, record, context) {
  const header = await getVaultHeader(client, { requireEtag: true });
  if (!bytesEqual(header.bytes, base64DecodeStrict(record.sourceHeader, "invalid-progress", "Stored source header is invalid"))) {
    fail("vault-changed", "Vault header changed before commit; no header write was made");
  }
  for (const entry of record.clearFiles) {
    const maxBytes = entry.kind === "blob" ? MAX_BLOB_BYTES
      : entry.kind === "backup" ? MAX_BACKUP_BYTES
        : entry.kind === "mark" ? 1024 : MAX_INVENTORY_FILE_BYTES;
    await checkFileUnchanged(client, entry, maxBytes);
  }
  for (const entry of record.pushFiles) await checkFileUnchanged(client, entry, MAX_PUSH_BYTES);
  const layout = await validateRootLayout(client);

  const originalLogNames = record.clearFiles
    .filter((entry) => entry.kind === "log" || entry.kind === "mark")
    .map((entry) => entry.path.slice(`${ROOT}/log/`.length));
  const expectedLogNames = [...originalLogNames, record.markPath.slice(`${ROOT}/log/`.length)].sort(compareUtf8);
  const logEntries = rootListing(layout, `${ROOT}/log`);
  if (logEntries === null) fail("source-changed", "lists/log disappeared before commit");
  const actualLogNames = logEntries.map((entry) => entry.name).sort(compareUtf8);
  if (canonicalJson(actualLogNames) !== canonicalJson(expectedLogNames)) {
    fail("source-changed", "lists/log changed before commit");
  }
  const originalSnapNames = record.clearFiles
    .filter((entry) => entry.kind === "snapshot")
    .map((entry) => entry.path.slice(`${ROOT}/snap/`.length));
  const expectedSnapNames = [...originalSnapNames, record.snapshotPath.slice(`${ROOT}/snap/`.length)].sort(compareUtf8);
  const snapEntries = rootListing(layout, `${ROOT}/snap`);
  if (snapEntries === null) fail("source-changed", "lists/snap disappeared before commit");
  const actualSnapNames = snapEntries.map((entry) => entry.name).sort(compareUtf8);
  if (canonicalJson(actualSnapNames) !== canonicalJson(expectedSnapNames)) {
    fail("source-changed", "lists/snap changed before commit");
  }

  const expectedBlobFolders = new Set(record.blobFolders);
  for (const blob of record.blobs) expectedBlobFolders.add(blob.physical.split("/")[2]);
  const blobRoot = rootListing(layout, `${ROOT}/blobs`, { folders: true });
  const actualBlobFolders = blobRoot === null ? [] : blobRoot.map((entry) => {
    if (!entry.isCollection || !/^[0-9a-f]{2}$/.test(entry.name)) {
      fail("source-changed", `lists/blobs changed before commit: ${entry.name}`);
    }
    return entry.name;
  }).sort(compareUtf8);
  if (canonicalJson(actualBlobFolders) !== canonicalJson([...expectedBlobFolders].sort(compareUtf8))) {
    fail("source-changed", "lists/blobs folders changed before commit");
  }
  for (const folder of [...expectedBlobFolders].sort(compareUtf8)) {
    const entries = await listNames(client, `${ROOT}/blobs/${folder}`);
    if (entries === null) fail("source-changed", `Blob folder disappeared before commit: ${folder}`);
    const expected = record.clearFiles
      .filter((entry) => entry.kind === "blob" && entry.path.startsWith(`${ROOT}/blobs/${folder}/`))
      .map((entry) => entry.path.slice(`${ROOT}/blobs/${folder}/`.length));
    for (const blob of record.blobs) {
      if (blob.physical.startsWith(`${ROOT}/blobs/${folder}/`)) expected.push(blob.physical.slice(`${ROOT}/blobs/${folder}/`.length));
    }
    expected.sort(compareUtf8);
    const actual = entries.map((entry) => entry.name).sort(compareUtf8);
    if (canonicalJson(actual) !== canonicalJson(expected)) fail("source-changed", `Blob folder changed before commit: ${folder}`);
  }

  const pushEntries = rootListing(layout, `${ROOT}/push`);
  const actualPush = pushEntries === null ? [] : pushEntries.map((entry) => entry.name).sort(compareUtf8);
  const expectedPush = record.pushFiles.map((entry) => entry.path.slice(`${ROOT}/push/`.length)).sort(compareUtf8);
  if (canonicalJson(actualPush) !== canonicalJson(expectedPush)) fail("source-changed", "lists/push changed before commit");

  const backupRoot = rootListing(layout, `${ROOT}/backups`, { folders: true });
  const actualBackupFolders = backupRoot === null ? [] : backupRoot.map((entry) => entry.name).sort(compareUtf8);
  if (canonicalJson(actualBackupFolders) !== canonicalJson([...record.backupFolders].sort(compareUtf8))) {
    fail("source-changed", "lists/backups folders changed before commit");
  }
  for (const folder of [...record.backupFolders].sort(compareUtf8)) {
    const files = await listNames(client, `${ROOT}/backups/${folder}`);
    if (files === null) fail("source-changed", `Backup folder disappeared before commit: ${folder}`);
    const expected = record.clearFiles
      .filter((entry) => entry.kind === "backup" && entry.path.startsWith(`${ROOT}/backups/${folder}/`))
      .map((entry) => entry.path.slice(`${ROOT}/backups/${folder}/`.length)).sort(compareUtf8);
    const actual = files.map((entry) => entry.name).sort(compareUtf8);
    if (canonicalJson(actual) !== canonicalJson(expected)) fail("source-changed", `Backup folder changed before commit: ${folder}`);
  }
  return header;
}

async function rollbackStaged(client, record, context, opt) {
  // Never delete staged ciphertext unless the complete authenticated original
  // source is still present byte-for-byte. Missing, changed, extra or uncertain
  // source input retains both the stage and the progress record.
  if (!await rollbackSourceVerified(client, record, opt)) return false;
  const deleteStaged = async (path, verify, maxBytes = Math.max(MAX_BLOB_BYTES, MAX_SNAPSHOT_BYTES) + 16384) => {
    const read = await requestUrl(client, fileUrl(client.base, path), {
      method: "GET", readBody: true, maxBytes,
    });
    if (read.status === 404) return;
    const authError = authStatusError(read.status);
    if (authError) throw authError;
    if (read.status !== 200) fail("rollback-failed", `Could not read staged file ${path} for rollback`, { status: read.status });
    if (!await verify(read.bytes)) fail("rollback-failed", `Refusing to delete unexpected staged bytes at ${path}`);
    const etag = requireStrongEtag(read.etag, path);
    const result = await requestUrl(client, fileUrl(client.base, path), {
      method: "DELETE", headers: { "If-Match": etag }, readBody: false,
    });
    if (result.status === 200 || result.status === 204) {
      let check;
      try {
        check = await requestUrl(client, fileUrl(client.base, path), {
          method: "GET", readBody: true, maxBytes,
        });
      } catch (error) {
        if (error instanceof WebdavMigrationError && error.code === "aborted") throw error;
        pending("ambiguous-delete", `Rollback deletion of ${path} is uncertain and readback failed`);
      }
      if (check.status === 404) return;
      pending("ambiguous-delete", `Rollback deletion of ${path} left the staged file present`, { status: check.status });
    }
    if (result.status === 404) return;
    if (result.status === 412) fail("rollback-failed", `Staged file ${path} changed during rollback`, { status: 412 });
    const statusError = authStatusError(result.status);
    if (statusError) throw statusError;
    if ([400, 405, 428, 501].includes(result.status)) {
      fail("conditional-writes-unsupported", `Server does not support conditional rollback delete for ${path}`, { status: result.status });
    }
    fail("rollback-failed", `Could not delete staged file ${path}`, { status: result.status });
  };
  try {
    await deleteStaged(record.snapshotPath, async (bytes) => {
      if (bytes.byteLength > MAX_SNAPSHOT_WIRE_BYTES) return false;
      const decoded = await decodeSnapshotStrict(bytes, context, record.snapshotPath);
      return decoded.header.device === record.device && decoded.header.seq === record.seq
        && decoded.stateSha === record.snapshotStateSha;
    }, MAX_SNAPSHOT_WIRE_BYTES);
    await deleteStaged(record.markPath, async (bytes) => bytes.byteLength === 0, 1024);
    const blobTargets = new Map();
    for (const blob of record.blobs) {
      blobTargets.set(blob.physical, { logical: blob.logical, sha256: blob.sha256 });
    }
    for (const entry of record.clearFiles) {
      if (entry.kind !== "blob") continue;
      let physical;
      try { physical = await context.physicalPath(entry.path); } catch { physical = null; }
      if (typeof physical !== "string" || !/^lists\/blobs\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(physical)) continue;
      if (physical === entry.path) continue;
      if (!blobTargets.has(physical)) blobTargets.set(physical, { logical: entry.path, sha256: entry.sha256 });
    }
    for (const [physical, target] of blobTargets) {
      await deleteStaged(physical, async (bytes) => {
        let opened;
        try { opened = context.open(target.logical, bytes, { maxPlainBytes: MAX_BLOB_BYTES }); } catch { opened = null; }
        return opened instanceof Uint8Array && await sha256Hex(opened) === target.sha256;
      }, sealedLength(MAX_BLOB_BYTES) + 1024);
    }
    // Never issue DELETE on a collection here: a WebDAV server may interpret
    // it recursively and remove files that are no longer ours to delete.
    return true;
  } catch (error) {
    if (error instanceof WebdavMigrationError && error.pending) throw error;
    if (error instanceof WebdavMigrationError && error.code === "aborted") throw error;
    fail("rollback-failed", `Could not roll back staged migration files: ${error?.message ?? error}`, {
      causeCode: error?.code, pending: false,
    });
  }
}

async function unlockTargetContext(record, passphrase) {
  const targetHeader = parseVaultHeader(
    base64DecodeStrict(record.targetHeader, "invalid-progress", "Stored target header is invalid"),
    "invalid-progress",
  );
  try {
    return await unlockSealedVault(passphrase, record.vaultId, wrappedFromHeader(targetHeader));
  } catch (error) {
    if (error?.code === "wrong-passphrase") fail("wrong-passphrase", "The passphrase does not open the staged encrypted vault");
    if (error?.code === "vault-unreadable" || error?.code === "invalid-input") {
      fail("invalid-progress", "The stored staged header is not usable");
    }
    fail("unlock-failed", "Could not unlock the staged encrypted vault");
  }
}

async function checkPlanContext(context, record) {
  for (const blob of record.blobs) {
    let physical;
    try { physical = await context.physicalPath(blob.logical); } catch { physical = null; }
    if (physical !== blob.physical) fail("invalid-progress", "Stored blob plan does not match the staged key");
  }
  let snapshotPhysical;
  try { snapshotPhysical = await context.physicalPath(record.snapshotPath); } catch { snapshotPhysical = null; }
  if (snapshotPhysical !== record.snapshotPath) fail("invalid-progress", "Stored snapshot path does not match the key");
}

async function buildBlobPlans(context, extras) {
  const blobPlans = [];
  const physicalSeen = new Set();
  for (const blob of [...extras.blobs].sort((a, b) => compareUtf8(a.path, b.path))) {
    let physical;
    try { physical = await context.physicalPath(blob.logical); } catch { physical = null; }
    if (typeof physical !== "string" || !/^lists\/blobs\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(physical)
      || physical === blob.logical || physicalSeen.has(physical)) {
      fail("invalid-path", "Could not derive a unique encrypted path for an attachment");
    }
    physicalSeen.add(physical);
    blobPlans.push({ logical: blob.logical, physical, sha256: blob.sha256, size: blob.size });
  }
  return blobPlans;
}

async function rebuildEncryptPlan(record, context, inventory, extras, sourceHeaderBytes) {
  const covers = await computeCovers(inventory, record.device, record.seq);
  if (canonicalJson(covers) !== canonicalJson(record.covers)) {
    fail("invalid-progress", "Stored migration covers do not match the source vault");
  }
  const state = await buildSnapshotState(inventory, record.covers, record.device, record.seq);
  if (state.stateSha !== record.snapshotStateSha || state.changes.length !== record.registerCount) {
    fail("invalid-progress", "Stored migration snapshot state does not match the source registers");
  }
  const identity = await extendedIdentity(sourceHeaderBytes, inventory, extras);
  if (identity !== record.identity) {
    fail("stale-inventory", "The source vault changed since the interrupted migration was staged");
  }
  const blobPlans = await buildBlobPlans(context, extras);
  const pushPlans = extras.pushFiles.map((entry) => ({
    path: entry.path, logical: entry.path, sha256: entry.sha256, size: entry.size,
  }));
  const clearFiles = extras.clearFiles.map((entry) => ({ ...entry }));
  record.blobs = blobPlans;
  record.pushFiles = pushPlans;
  record.clearFiles = clearFiles;
  record.blobFolders = [...extras.blobFolders];
  record.backupFolders = [...extras.backupFolders];
  return record;
}

async function repairEncryptBlobPlanFromClearFiles(record, context) {
  const blobs = [];
  const physicalSeen = new Set();
  const clearBlobPaths = new Set(record.clearFiles.filter((entry) => entry.kind === "blob").map((entry) => entry.path));
  for (const existing of record.blobs) {
    if (!clearBlobPaths.has(existing.logical)) {
      fail("invalid-progress", "Stored blob plan refers to an attachment absent from the clear-file plan");
    }
  }
  for (const entry of [...record.clearFiles].sort((a, b) => compareUtf8(a.path, b.path))) {
    if (entry.kind !== "blob") continue;
    let physical;
    try { physical = await context.physicalPath(entry.path); } catch { physical = null; }
    if (typeof physical !== "string" || !/^lists\/blobs\/[0-9a-f]{2}\/[0-9a-f]{64}$/.test(physical)
      || physical === entry.path || physicalSeen.has(physical)) {
      fail("invalid-progress", "Could not rebuild a unique encrypted attachment replacement path");
    }
    physicalSeen.add(physical);
    blobs.push({ logical: entry.path, physical, sha256: entry.sha256, size: entry.size });
  }
  record.blobs = blobs;
  return record;
}

async function validateEncryptPlanStructure(record, context) {
  const clearBlobs = new Map();
  for (const entry of record.clearFiles) {
    if (entry.kind === "blob") clearBlobs.set(entry.path, entry);
  }
  const plannedBlobs = new Set();
  for (const blob of record.blobs) {
    if (plannedBlobs.has(blob.logical)) fail("invalid-progress", "Stored blob plan repeats an attachment");
    const clear = clearBlobs.get(blob.logical);
    if (!clear || clear.sha256 !== blob.sha256 || clear.size !== blob.size) {
      fail("invalid-progress", "Stored blob plan does not match the plaintext attachment plan");
    }
    let physical;
    try { physical = await context.physicalPath(blob.logical); } catch { physical = null; }
    if (physical !== blob.physical) fail("invalid-progress", "Stored blob physical path does not match the key");
    plannedBlobs.add(blob.logical);
  }
  for (const path of clearBlobs.keys()) {
    if (!plannedBlobs.has(path)) {
      fail("invalid-progress", "Stored progress is missing an encrypted attachment replacement");
    }
  }
  for (const entry of record.pushFiles) {
    if (entry.path === record.snapshotPath || entry.path === record.markPath) {
      fail("invalid-progress", "Stored push plan collides with staged migration files");
    }
  }
  const clearPaths = new Set(record.clearFiles.map((entry) => entry.path));
  if (clearPaths.has(record.snapshotPath) || clearPaths.has(record.markPath)) {
    fail("invalid-progress", "Stored migration paths collide with clear-file deletions");
  }
}

async function stageEncryptedPayloads(client, record, context, inventory, store, key, save) {
  const state = await buildSnapshotState(inventory, record.covers, record.device, record.seq);
  if (state.stateSha !== record.snapshotStateSha) fail("stale-inventory", "Source registers changed before staging");
  const snapshotPlain = encodeSnapshotPlain(state);
  if (snapshotPlain.byteLength > MAX_SNAPSHOT_BYTES) fail("snapshot-too-large", "Migration snapshot exceeds the browser size limit");
  const gzip = await gzipWithMtime(snapshotPlain, record.now ?? Math.floor(Date.now() / 1000));
  const sealedSnapshot = await context.seal(record.snapshotPath, gzip);
  if (sealedSnapshot.byteLength > MAX_SNAPSHOT_WIRE_BYTES) {
    fail("snapshot-too-large", "Migration snapshot exceeds the browser wire limit");
  }
  await putCreate(client, record.snapshotPath, sealedSnapshot, {
    record, save,
    maxBytes: MAX_SNAPSHOT_WIRE_BYTES,
    verifyExisting: async (bytes) => {
      try {
        const decoded = await decodeSnapshotStrict(bytes, context, record.snapshotPath);
        return decoded.header.device === record.device && decoded.header.seq === record.seq
          && decoded.stateSha === record.snapshotStateSha
          && canonicalJson(decoded.covers) === canonicalJson(record.covers);
      } catch { return false; }
    },
  });
  await putCreate(client, record.markPath, new Uint8Array(0), {
    record, save, maxBytes: 1024,
    verifyExisting: async (bytes) => bytes.byteLength === 0,
  });
  for (const blob of record.blobs) {
    const src = await getFile(client, blob.logical, { maxBytes: MAX_BLOB_BYTES, requireEtag: false });
    if (await sha256Hex(src.bytes) !== blob.sha256) fail("source-changed", `Attachment content changed before staging: ${blob.logical}`);
    let physical;
    try { physical = await context.physicalPath(blob.logical); } catch { physical = null; }
    if (physical !== blob.physical) fail("invalid-progress", "Blob physical path does not match the staged key");
    const sealed = await context.seal(blob.logical, src.bytes);
    await putCreate(client, blob.physical, sealed, {
      record, save,
      maxBytes: sealedLength(MAX_BLOB_BYTES) + 1024,
      verifyExisting: async (bytes) => {
        let opened;
        try { opened = context.open(blob.logical, bytes, { maxPlainBytes: MAX_BLOB_BYTES }); } catch { opened = null; }
        return opened instanceof Uint8Array && await sha256Hex(opened) === blob.sha256;
      },
    });
  }
  await verifyStagedReplacements(client, record, context);
  await probeConditionalOverwrite(client, record.markPath);
  await save();
}

function pushStagePath(record, entry) {
  const name = entry.path.slice(`${ROOT}/push/`.length);
  return `${ROOT}/push/.migration-${record.device}-${String(record.seq).padStart(10, "0")}-${name}.stage`;
}

async function rewritePushFiles(client, record, context, save) {
  const readLimit = sealedLength(MAX_PUSH_BYTES) + 1024;
  const fetchStagedPush = async (entry, path) => {
    const read = await requestUrl(client, fileUrl(client.base, path), {
      method: "GET", readBody: true, maxBytes: readLimit,
    });
    if (read.status === 404) return null;
    const authError = authStatusError(read.status);
    if (authError) throw authError;
    if (read.status !== 200) fail("http-status", `GET ${path} answered ${read.status}`, { status: read.status });
    const logical = entry.logical ?? entry.path;
    let opened = null;
    try { opened = context.open(logical, read.bytes, { maxPlainBytes: MAX_PUSH_BYTES }); } catch { opened = null; }
    if (!(opened instanceof Uint8Array) || await sha256Hex(opened) !== entry.sha256) {
      fail("push-conflict", `Staged push ciphertext does not match its original bytes: ${path}`);
    }
    return read;
  };
  const deleteStagedPush = async (entry, path) => {
    const read = await fetchStagedPush(entry, path);
    if (read === null) return;
    const etag = requireStrongEtag(read.etag, path);
    const result = await requestUrl(client, fileUrl(client.base, path), {
      method: "DELETE", headers: { "If-Match": etag }, readBody: false,
    });
    if (result.status === 404) return;
    if (result.status !== 200 && result.status !== 204) {
      if (result.status === 412) fail("precondition-failed", `Staged push ${path} changed during cleanup`, { status: 412 });
      const authError = authStatusError(result.status);
      if (authError) throw authError;
      if ([400, 405, 428, 501].includes(result.status)) {
        fail("conditional-writes-unsupported", `Server does not support conditional delete for ${path}`, { status: result.status });
      }
      fail("http-status", `DELETE ${path} answered ${result.status}`, { status: result.status });
    }
    let check;
    try {
      check = await requestUrl(client, fileUrl(client.base, path), {
        method: "GET", readBody: true, maxBytes: readLimit,
      });
    } catch {
      pending("ambiguous-delete", `Staged push deletion of ${path} is uncertain and readback failed`);
    }
    if (check.status === 404) return;
    pending("ambiguous-delete", `Staged push deletion of ${path} left the file present`, { status: check.status });
  };
  const verifySealedReadback = async (entry, bytes) => {
    let plain = null;
    try { plain = context.open(entry.logical ?? entry.path, bytes, { maxPlainBytes: MAX_PUSH_BYTES }); } catch { plain = null; }
    return plain instanceof Uint8Array && await sha256Hex(plain) === entry.sha256;
  };
  for (const entry of record.pushFiles) {
    const logical = entry.logical ?? entry.path;
    const stagedPath = pushStagePath(record, entry);
    if (!logicalPathValid(stagedPath)) fail("invalid-progress", "Stored push staging path is unsafe");
    const read = await requestUrl(client, fileUrl(client.base, entry.path), {
      method: "GET", readBody: true, maxBytes: readLimit,
    });
    if (read.status === 404) fail("push-missing", `Push address disappeared after commit: ${entry.path}`);
    const authError = authStatusError(read.status);
    if (authError) throw authError;
    if (read.status !== 200) fail("http-status", `GET ${entry.path} answered ${read.status}`, { status: read.status });
    let opened = null;
    try { opened = context.open(logical, read.bytes, { maxPlainBytes: MAX_PUSH_BYTES }); } catch { opened = null; }
    if (opened instanceof Uint8Array) {
      if (await sha256Hex(opened) !== entry.sha256) fail("push-conflict", `Sealed push address does not match its original bytes: ${entry.path}`);
      await deleteStagedPush(entry, stagedPath);
      await save();
      continue;
    }
    if (await sha256Hex(read.bytes) === entry.sha256) {
      const etag = requireStrongEtag(read.etag, entry.path);
      const sealed = await context.seal(logical, read.bytes);
      const staged = await putCreate(client, stagedPath, sealed, {
        record, save,
        maxBytes: readLimit,
        verifyExisting: async (bytes) => verifySealedReadback(entry, bytes),
      });
      // putCreate returns the exact staged ciphertext read back from the
      // server; only that recoverable copy is used to overwrite the sole
      // in-place push file.
      await putOverwrite(client, entry.path, staged.bytes, {
        sourceEtag: etag,
        maxBytes: readLimit,
        what: "push rewrite",
        contentType: "application/octet-stream",
        verifyReadback: async (bytes) => verifySealedReadback(entry, bytes),
        verifyStillSource: async (bytes) => await sha256Hex(bytes) === entry.sha256,
      });
      await deleteStagedPush(entry, stagedPath);
      await save();
      continue;
    }
    // The in-place file may be a truncated copy from an acknowledged but
    // incomplete earlier overwrite. Restore it only from a verified staged
    // ciphertext whose bytes are a strict prefix match of the damaged file.
    const staged = await fetchStagedPush(entry, stagedPath);
    if (staged === null) fail("push-conflict", `Push address changed after commit: ${entry.path}`);
    if (!(read.bytes.byteLength < staged.bytes.byteLength
      && bytesEqual(read.bytes, staged.bytes.subarray(0, read.bytes.byteLength)))) {
      fail("push-conflict", `Push address changed after commit: ${entry.path}`);
    }
    const etag = requireStrongEtag(read.etag, entry.path);
    await putOverwrite(client, entry.path, staged.bytes, {
      sourceEtag: etag,
      maxBytes: readLimit,
      what: "push recovery",
      contentType: "application/octet-stream",
      verifyReadback: async (bytes) => verifySealedReadback(entry, bytes),
      verifyStillSource: async (bytes) => bytesEqual(bytes, read.bytes),
    });
    await deleteStagedPush(entry, stagedPath);
    await save();
  }
}

async function cleanupClearFiles(client, record, store, key, save, context) {
  const cleared = new Set(record.clearedPaths);
  const blobByLogical = new Map(record.blobs.map((blob) => [blob.logical, blob]));
  const needsCoveredReplacement = record.clearFiles.some((entry) => !cleared.has(entry.path)
    && (entry.kind === "log" || entry.kind === "snapshot" || entry.kind === "mark"));
  if (needsCoveredReplacement) {
    await verifySnapshotRecord(client, record, context);
    await verifyMarkRecord(client, record);
  }
  for (const entry of record.clearFiles) {
    if (cleared.has(entry.path)) continue;
    const maxBytes = entry.kind === "blob" ? MAX_BLOB_BYTES
      : entry.kind === "backup" ? MAX_BACKUP_BYTES
        : entry.kind === "mark" ? 1024 : MAX_INVENTORY_FILE_BYTES;
    if (entry.kind === "blob") {
      const blob = blobByLogical.get(entry.path);
      if (!blob || blob.sha256 !== entry.sha256 || blob.size !== entry.size) {
        fail("invalid-progress", `No verified encrypted replacement exists for ${entry.path}`);
      }
      await verifyBlobRecord(client, blob, context);
    }
    await deleteConditional(client, entry.path, entry, { maxBytes });
    cleared.add(entry.path);
    record.clearedPaths.push(entry.path);
    await save();
  }
}

async function verifyDeletionTargetsGone(client, record) {
  const targets = new Map();
  for (const entry of record.clearFiles) {
    const maxBytes = entry.kind === "blob" ? MAX_BLOB_BYTES
      : entry.kind === "backup" ? MAX_BACKUP_BYTES
        : entry.kind === "mark" ? 1024 : MAX_INVENTORY_FILE_BYTES;
    targets.set(entry.path, maxBytes);
  }
  const pushReadLimit = sealedLength(MAX_PUSH_BYTES) + 1024;
  for (const entry of record.pushFiles) {
    const stagedPath = pushStagePath(record, entry);
    if (!logicalPathValid(stagedPath)) fail("invalid-progress", "Stored push staging path is unsafe");
    targets.set(stagedPath, pushReadLimit);
  }
  for (const [path, maxBytes] of [...targets].sort((a, b) => compareUtf8(a[0], b[0]))) {
    let read;
    try {
      read = await requestUrl(client, fileUrl(client.base, path), {
        method: "GET", readBody: true, maxBytes: Math.max(maxBytes, 4096),
      });
    } catch (error) {
      if (error instanceof WebdavMigrationError && error.code === "aborted") throw error;
      pending("ambiguous-delete", `Final readback of deletion ${path} failed`, {
        causeName: error?.causeName ?? error?.name,
      });
    }
    if (read.status === 404) continue;
    pending("ambiguous-delete", `Final readback found ${path} after deletion`, { status: read.status });
  }
}

async function verifyTargetHeader(client, record) {
  const targetHeader = base64DecodeStrict(record.targetHeader, "invalid-progress", "Stored target header is invalid");
  const header = await getVaultHeader(client, { requireEtag: true });
  if (!bytesEqual(header.bytes, targetHeader)) {
    fail("vault-changed", "Vault header no longer matches the committed encrypted header; progress retained");
  }
  return { header, targetHeader };
}

async function verifyCleanExtrasAfterMigration(client, record, context) {
  const layout = await validateRootLayout(client);
  const expectedBlobs = new Set(record.blobs.map((blob) => blob.physical));
  const blobRoot = rootListing(layout, `${ROOT}/blobs`, { folders: true });
  if (blobRoot !== null) {
    for (const folder of blobRoot) {
      if (!folder.isCollection || !/^[0-9a-f]{2}$/.test(folder.name)) {
        fail("unexpected-storage-entry", `Unexpected entry in lists/blobs: ${folder.name}`);
      }
      const entries = await listCollection(client, `${ROOT}/blobs/${folder.name}`);
      if (entries === null) fail("unstable-source", `Blob folder disappeared: ${folder.name}`);
      for (const entry of entries) {
        if (entry.isCollection || !SHA256_RE.test(entry.name) || !entry.name.startsWith(folder.name)) {
          fail("unexpected-storage-entry", `Unexpected entry in lists/blobs/${folder.name}: ${entry.name}`);
        }
        const path = `${ROOT}/blobs/${folder.name}/${entry.name}`;
        if (!expectedBlobs.has(path)) {
          fail("unexpected-storage-entry", `Unexpected attachment file remains: ${path}`);
        }
      }
    }
  }
  for (const blob of record.blobs) {
    await verifyBlobRecord(client, blob, context);
  }
  const expectedPush = new Set(record.pushFiles.map((entry) => entry.path));
  const pushRoot = rootListing(layout, `${ROOT}/push`);
  if (pushRoot !== null) {
    for (const entry of pushRoot) {
      const path = `${ROOT}/push/${entry.name}`;
      if (!expectedPush.has(path)) fail("unexpected-storage-entry", `Unexpected push file remains: ${path}`);
    }
  }
  const pushLimit = sealedLength(MAX_PUSH_BYTES) + 1024;
  for (const entry of record.pushFiles) {
    const read = await requestUrl(client, fileUrl(client.base, entry.path), {
      method: "GET", readBody: true, maxBytes: pushLimit,
    });
    if (read.status === 404) fail("push-missing", `Push address disappeared before completion: ${entry.path}`);
    const authError = authStatusError(read.status);
    if (authError) throw authError;
    if (read.status !== 200) fail("http-status", `GET ${entry.path} answered ${read.status}`, { status: read.status });
    let opened = null;
    try { opened = context.open(entry.logical ?? entry.path, read.bytes, { maxPlainBytes: MAX_PUSH_BYTES }); }
    catch { opened = null; }
    if (!(opened instanceof Uint8Array) || await sha256Hex(opened) !== entry.sha256) {
      fail("push-conflict", `Push address is not sealed correctly at completion: ${entry.path}`);
    }
  }
  const backupRoot = rootListing(layout, `${ROOT}/backups`, { folders: true });
  if (backupRoot !== null) {
    for (const folder of backupRoot) {
      if (!/^[A-Za-z0-9-]{1,64}$/.test(folder.name)) {
        fail("unexpected-storage-entry", `Unexpected backup folder remains: ${folder.name}`);
      }
      const files = await listNames(client, `${ROOT}/backups/${folder.name}`);
      if (files === null) fail("unstable-source", `Backup folder disappeared: ${folder.name}`);
      if (files.length) {
        fail("unexpected-storage-entry", `Clear backup file remains in lists/backups/${folder.name}`);
      }
    }
  }
}

async function verifyCompletedMigration(client, record, context, opt) {
  const { header, targetHeader } = await verifyTargetHeader(client, record);
  if (header.header.format !== 4 || header.header.vault !== record.vaultId) {
    fail("vault-changed", "Completed vault header has an unexpected format or vault id; progress retained");
  }
  await verifySnapshotRecord(client, record, context);
  let inventory;
  try {
    inventory = await readWebdavInventory({
      endpoint: opt.endpoint, username: opt.username, password: opt.password,
      passphrase: opt.passphrase, signal: opt.signal,
    });
  } catch (error) {
    if (error instanceof WebdavMigrationError) throw error;
    fail(typeof error?.code === "string" ? error.code : "completed-inventory-failed",
      `Final strict inventory read failed: ${error?.message ?? error}; progress retained`);
  }
  if (!inventory || inventory.strict !== true || inventory.complete !== true
    || inventory.endpoint !== opt.endpoint || inventory.vault?.format !== 4
    || inventory.vault?.id !== record.vaultId
    || !(inventory.vaultHeader instanceof Uint8Array)
    || !bytesEqual(inventory.vaultHeader, targetHeader)) {
    fail("vault-changed", "Final strict inventory does not match the committed target header; progress retained");
  }
  if (inventory.registers.size !== record.registerCount) {
    fail("completed-snapshot-mismatch", "Final strict inventory register count differs from the migration snapshot");
  }
  const snapshotEntry = (inventory.applied ?? []).find((entry) =>
    entry.kind === "snapshot" && entry.root === "lists"
    && entry.device === record.device && entry.seq === record.seq
    && entry.changes === record.registerCount);
  if (!snapshotEntry) {
    fail("completed-snapshot-mismatch", "Final strict inventory did not load the migration snapshot");
  }
  if (canonicalJson(inventory.snapshotCovers?.[record.device] ?? null) !== canonicalJson(record.covers)) {
    fail("completed-snapshot-mismatch", "Final strict inventory snapshot coverage differs from the plan");
  }
  const markName = markFileName(record.device, record.seq);
  const snapName = snapshotFileName(record.device, record.seq);
  const logNames = inventory.collections?.["lists/log"]?.names;
  const snapNames = inventory.collections?.["lists/snap"]?.names;
  if (!Array.isArray(logNames) || canonicalJson([...logNames].sort(compareUtf8)) !== canonicalJson([markName])
    || !Array.isArray(snapNames) || canonicalJson([...snapNames].sort(compareUtf8)) !== canonicalJson([snapName])) {
    fail("unexpected-storage-entry", "Final vault still contains clear log/snapshot files");
  }
  await verifyCleanExtrasAfterMigration(client, record, context);
  return { header, targetHeader, inventory };
}

async function callBeforeMigrationHook(opt, operation, header, vaultId) {
  if (!opt.beforeMigration) return;
  const sourceHeader = new Uint8Array(header.bytes);
  await opt.beforeMigration({
    phase: "before",
    operation,
    endpoint: opt.endpoint,
    account: opt.account,
    vaultId,
    format: header.header.format,
    sourceHeader,
    headerBytes: new Uint8Array(sourceHeader),
    headerSha256: await sha256Hex(sourceHeader),
  });
}

async function callAfterMigrationHook(opt, operation, record, targetHeader, result, extra = {}) {
  if (!opt.afterMigration) return;
  const headerBytes = new Uint8Array(targetHeader);
  const sourceHeader = base64DecodeStrict(record.sourceHeader, "invalid-progress", "Stored source header is invalid");
  const info = {
    phase: "after",
    operation,
    endpoint: opt.endpoint,
    account: opt.account,
    vaultId: record.vaultId,
    format: 4,
    sourceHeader: new Uint8Array(sourceHeader),
    targetHeader: new Uint8Array(headerBytes),
    headerBytes: new Uint8Array(headerBytes),
    headerSha256: await sha256Hex(headerBytes),
    result,
    ...extra,
  };
  await opt.afterMigration(info);
}

function resultSummary(record, extra = {}) {
  const counts = { log: 0, snapshot: 0, mark: 0, blob: 0, backup: 0 };
  for (const entry of record.clearFiles) if (entry.kind in counts) counts[entry.kind] += 1;
  return {
    state: "completed",
    kind: "encryption",
    vaultId: record.vaultId,
    format: 4,
    device: record.device,
    seq: record.seq,
    registers: record.registerCount,
    staged: { snapshot: 1, mark: 1, blobs: record.blobs.length, push: record.pushFiles.length },
    cleared: {
      logs: counts.log, snapshots: counts.snapshot, marks: counts.mark,
      blobs: counts.blob, backups: counts.backup,
    },
    ...extra,
  };
}

export async function migrateWebdavVault(options = {}) {
  const opt = normalizeOptions(options, { rotation: false, mutation: true });
  const client = { base: opt.base, auth: opt.auth, signal: opt.signal };
  return withAdminVaultLock(opt, client, { requireEtag: true },
    async ({ bytes: headerBytes, etag: headerEtag, header: parsedHeader }) => {
  const header = { bytes: headerBytes, etag: headerEtag, header: parsedHeader };
  const vaultId = header.header.vault;
  if (!header.etag) fail("conditional-writes-unsupported", "Vault header has no strong ETag");
  const key = progressKey(opt.endpoint, vaultId);
  let record = await loadProgress(opt.progress, key);
  let context = null;
  let inventory = null;
  let extras = null;
  let sourceHeaderBytes = null;
  let sourceEtag = null;
  let retryCommitOnly = false;
  const save = async () => { await saveProgress(opt.progress, key, record); };

  if (record !== null) {
    const validated = validateEncryptRecord(record, opt, vaultId);
    if (header.header.format === 4) {
      if (!bytesEqual(header.bytes, validated.targetHeader)) {
        fail("vault-changed", "Vault header differs from the staged encrypted header");
      }
      context = await unlockTargetContext(record, opt.passphrase);
      {
        const manifest = await openProgressManifest(record, context, "encrypt-manifest");
        await validateEncryptManifest(manifest, opt, vaultId, context);
        if (canonicalJson(buildEncryptManifest(record)) !== canonicalJson(manifest)) {
          fail("invalid-progress", "Stored migration progress does not match its authenticated manifest; progress retained");
        }
      }
      await repairEncryptBlobPlanFromClearFiles(record, context);
      await checkPlanContext(context, record);
      if (record.phase !== "committed") {
        record.phase = "committed";
        await save();
      } else {
        await save();
      }
      return finalizeMigration(client, record, context, opt, key, save);
    }
    if (header.header.format !== 2) fail("unsupported-vault", "Only format 2 or staged format 4 vaults can be resumed");
    if (!bytesEqual(header.bytes, validated.sourceHeader)) {
      fail("vault-changed", "Source vault header changed since the interrupted migration");
    }
    context = await unlockTargetContext(record, opt.passphrase);
    const manifest = await openProgressManifest(record, context, "encrypt-manifest");
    await validateEncryptManifest(manifest, opt, vaultId, context);
    if (canonicalJson(buildEncryptManifest(record)) !== canonicalJson(manifest)) {
      if (record.phase === "planned") {
        applyEncryptManifest(record, manifest);
        await save();
      } else {
        fail("invalid-progress", "Stored migration progress does not match its authenticated manifest; progress retained");
      }
    }
    if (record.phase !== "planned") await repairEncryptBlobPlanFromClearFiles(record, context);
    await checkPlanContext(context, record);
    if (record.phase === "committed" || record.clearedPaths.length > 0) {
      fail("vault-changed", "Vault header was reverted after commit; staged encrypted copies were preserved");
    }
    await callBeforeMigrationHook(opt, "migrate", header, vaultId);
    await validateRootLayout(client);
    if (record.phase === "committing") {
      // Commit intent is already durable. Never delete staged ciphertext even
      // if a previous response or readback suggested that the old header is
      // still live: the server may apply a delayed PUT at any moment.
      await validateEncryptPlanStructure(record, context);
      await verifyStagedReplacements(client, record, context);
      retryCommitOnly = true;
    } else {
      // No commit intent was persisted yet, so it is safe to remove only the
      // verified staged replacements and rebuild the plan from the clean
      // format-2 source instead of trusting a possibly corrupted progress record.
      // Rollback deletes staged paths only after proving the complete original
      // source is still present; otherwise retain stage and progress and stop.
      if (!await rollbackStaged(client, record, context, opt)) {
        fail("stale-inventory", "The source vault is incomplete or changed; staged files and progress retained");
      }
      await save();
      const clean = await readAndValidateSource(client, opt, validated.sourceHeader, record.identity, record);
      inventory = clean.inventory;
      extras = clean.extras;
      sourceHeaderBytes = clean.header.bytes;
      sourceEtag = clean.header.etag;
      await rebuildEncryptPlan(record, context, inventory, extras, sourceHeaderBytes);
      if (canonicalJson(buildEncryptManifest(record)) !== canonicalJson(manifest)) {
        fail("invalid-progress", "Rebuilt migration plan does not match the authenticated manifest; progress retained");
      }
      await save();
    }
  } else {
    if (header.header.format === 4) {
      fail("already-encrypted", "The vault is already encrypted; use passphrase rotation to change its passphrase");
    }
    if (header.header.format !== 2) fail("unsupported-vault", "Only plaintext format-2 vaults can be migrated");
    await callBeforeMigrationHook(opt, "migrate", header, vaultId);
    sourceHeaderBytes = header.bytes;
    sourceEtag = header.etag;
    inventory = await stableInventory(client, opt, sourceHeaderBytes);
    extras = await readExtras(client, inventory);
    const finalHeader = await getVaultHeader(client, { requireEtag: true });
    if (!bytesEqual(finalHeader.bytes, sourceHeaderBytes)) {
      fail("unstable-inventory", "Vault header changed while reading the inventory");
    }
    sourceEtag = finalHeader.etag;
    const device = chooseDevice(inventory, opt.device);
    const seq = 1;
    const covers = await computeCovers(inventory, device, seq);
    const state = await buildSnapshotState(inventory, covers, device, seq);
    const dataKey = generateDataKey();
    let wrapped;
    let newContext;
    try {
      wrapped = await wrapDataKey(opt.passphrase, vaultId, dataKey);
      newContext = await createSealedVaultContext(dataKey, vaultId, wrapped);
    } finally {
      dataKey.fill(0);
    }
    context = newContext;
    const targetHeader = makeTargetHeader(vaultId, wrapped);
    const blobPlans = await buildBlobPlans(context, extras);
    const pushPlans = extras.pushFiles.map((entry) => ({
      path: entry.path, logical: entry.path, sha256: entry.sha256, size: entry.size,
    }));
    const identity = await extendedIdentity(finalHeader.bytes, inventory, extras);
    record = {
      version: 1,
      type: "encrypt",
      endpoint: opt.endpoint,
      vaultId,
      sourceHeader: base64Encode(sourceHeaderBytes),
      sourceEtag,
      targetHeader: base64Encode(targetHeader),
      device,
      seq,
      covers,
      registerCount: state.changes.length,
      snapshotStateSha: state.stateSha,
      snapshotPath: `${ROOT}/snap/${snapshotFileName(device, seq)}`,
      markPath: `${ROOT}/log/${markFileName(device, seq)}`,
      blobs: blobPlans,
      pushFiles: pushPlans,
      clearFiles: extras.clearFiles.map((entry) => ({ ...entry })),
      blobFolders: [...extras.blobFolders],
      backupFolders: [...extras.backupFolders],
      identity,
      phase: "planned",
      createdFolders: [],
      clearedPaths: [],
      now: opt.now,
    };
    const initialManifest = buildEncryptManifest(record);
    await validateEncryptManifest(initialManifest, opt, vaultId, context);
    record.manifestSeal = await sealProgressManifest(initialManifest, context);
    await save();
  }

  try {
    if (retryCommitOnly) {
      await validateEncryptPlanStructure(record, context);
    } else {
      await stageEncryptedPayloads(client, record, context, inventory, opt.progress, key, save);
    }
    await validateEncryptPlanStructure(record, context);
    const verifyHeader = await verifySourceBeforeCommit(client, record, context);
    if (!bytesEqual(verifyHeader.bytes, sourceHeaderBytes ?? verifyHeader.bytes)) {
      fail("vault-changed", "Vault header changed before commit");
    }
    const targetHeader = base64DecodeStrict(record.targetHeader, "invalid-progress", "Stored target header is invalid");
    if (record.phase !== "committing") {
      try {
        record.phase = "committing";
        await save();
      } catch (error) {
        record.phase = "planned";
        throw error;
      }
    }
    // From this point on a header PUT may be committed (or delayed) by the
    // server, so no failure may roll back or delete the staged ciphertext.
    try {
      await putOverwrite(client, `${ROOT}/vault.json`, targetHeader, {
        sourceEtag: verifyHeader.etag,
        maxBytes: MAX_VAULT_BYTES,
        what: "format-4 header commit",
        verifyReadback: async (bytes) => bytesEqual(bytes, targetHeader),
        verifyStillSource: async (bytes) => bytesEqual(bytes, base64DecodeStrict(
          record.sourceHeader, "invalid-progress", "Stored source header is invalid",
        )),
      });
    } catch (error) {
      if (error instanceof WebdavMigrationError) error.handled = true;
      throw error;
    }
    record.phase = "committed";
    await save();
    return await finalizeMigration(client, record, context, opt, key, save);
  } catch (error) {
    const commitIntentPersisted = record && (record.phase === "committing" || record.phase === "committed");
    if (record && !commitIntentPersisted && error instanceof WebdavMigrationError
      && error.handled !== true
      && !error.pending && !error.postWrite && error.code !== "aborted"
      && error.code !== "stale-inventory" && error.code !== "vault-changed") {
      try {
        const rolledBack = await rollbackStaged(client, record, context, opt);
        if (rolledBack) await deleteProgress(opt.progress, key);
      } catch (rollbackError) {
        if (rollbackError instanceof WebdavMigrationError && rollbackError.pending) throw rollbackError;
        fail("rollback-failed", `Migration failed and staged files could not be rolled back: ${rollbackError?.message ?? rollbackError}`, {
          causeCode: rollbackError?.code,
        });
      }
    }
    throw error;
  }
  });
}

async function finalizeMigration(client, record, context, opt, key, save) {
  await repairEncryptBlobPlanFromClearFiles(record, context);
  await save();
  await verifyTargetHeader(client, record);
  await rewritePushFiles(client, record, context, save);
  await verifyTargetHeader(client, record);
  await validateEncryptPlanStructure(record, context);
  await verifyStagedReplacements(client, record, context);
  await cleanupClearFiles(client, record, opt.progress, key, save, context);
  await verifyDeletionTargetsGone(client, record);
  const { targetHeader, inventory } = await verifyCompletedMigration(client, record, context, opt);
  const result = resultSummary(record, { headerSha256: await sha256Hex(targetHeader) });
  await callAfterMigrationHook(opt, "migrate", record, targetHeader, result, {
    targetHeaderFingerprint: context.fingerprint ?? null,
    snapshotIdentity: {
      device: record.device,
      seq: record.seq,
      covers: cloneJson(record.covers),
      registerCount: record.registerCount,
      snapshotStateSha: record.snapshotStateSha,
      identity: record.identity,
    },
    snapshotPath: record.snapshotPath,
    markPath: record.markPath,
    inventory,
  });
  await deleteProgress(opt.progress, key);
  return result;
}

export async function rotateWebdavPassphrase(options = {}) {
  const opt = normalizeOptions(options, { rotation: true, mutation: true });
  const client = { base: opt.base, auth: opt.auth, signal: opt.signal };
  return withAdminVaultLock(opt, client, { requireEtag: true },
    async ({ bytes: headerBytes, etag: headerEtag, header: parsedHeader }) => {
  const header = { bytes: headerBytes, etag: headerEtag, header: parsedHeader };
  const vaultId = header.header.vault;
  if (!header.etag) fail("conditional-writes-unsupported", "Vault header has no strong ETag");
  const key = progressKey(opt.endpoint, vaultId);
  let record = await loadProgress(opt.progress, key);
  let sourceHeader;
  let targetHeader;
  let targetVerified = false;
  let targetFingerprint = null;
  if (record !== null) {
    const validated = validateRotateRecord(record, opt, vaultId);
    sourceHeader = validated.sourceHeader;
    targetHeader = validated.targetHeader;
    let manifestContext;
    try {
      manifestContext = await unlockSealedVault(opt.nextPassphrase, vaultId, wrappedFromHeader(validated.target));
    } catch (error) {
      if (error?.code === "wrong-passphrase") fail("wrong-passphrase", "The new passphrase does not open the staged encrypted header");
      if (error?.code === "vault-unreadable" || error?.code === "invalid-input") {
        fail("invalid-progress", "The stored staged header is not usable");
      }
      fail("unlock-failed", "Could not unlock the staged encrypted header");
    }
    targetFingerprint = manifestContext.fingerprint ?? null;
    const manifest = await openProgressManifest(record, manifestContext, "rotate-manifest");
    validateRotateManifest(manifest, opt, vaultId);
    if (canonicalJson(buildRotateManifest(record)) !== canonicalJson(manifest)) {
      fail("invalid-progress", "Stored rotation progress does not match its authenticated manifest; progress retained");
    }
    if (!(header.header.format === 4 && bytesEqual(header.bytes, targetHeader))) {
      await callBeforeMigrationHook(opt, "rotate", header, vaultId);
    }
  } else {
    if (header.header.format !== 4) fail("not-encrypted", "Only an encrypted format-4 vault can have its passphrase changed");
    await callBeforeMigrationHook(opt, "rotate", header, vaultId);
    let context;
    try {
      context = await unlockSealedVault(opt.passphrase, vaultId, wrappedFromHeader(header.header));
    } catch (error) {
      if (error?.code === "wrong-passphrase") fail("wrong-passphrase", "The passphrase does not open the storage");
      if (error?.code === "vault-unreadable" || error?.code === "invalid-input") fail("malformed-vault", "Encrypted vault header is not readable");
      fail("unlock-failed", "Encrypted vault unlock failed");
    }
    let rotated;
    try { rotated = await context.rewrap(opt.nextPassphrase); }
    catch (error) {
      if (error?.code === "invalid-input") fail("invalid-passphrase", "The new passphrase is invalid");
      fail("rotation-failed", "Could not rewrap the vault data key");
    }
    targetHeader = makeTargetHeader(vaultId, rotated.wrapped);
    targetFingerprint = rotated.fingerprint ?? null;
    targetVerified = true;
    sourceHeader = header.bytes;
    record = {
      version: 1,
      type: "rotate",
      endpoint: opt.endpoint,
      vaultId,
      sourceHeader: base64Encode(sourceHeader),
      targetHeader: base64Encode(targetHeader),
    };
    const rotateManifest = buildRotateManifest(record);
    validateRotateManifest(rotateManifest, opt, vaultId);
    record.manifestSeal = await sealProgressManifest(rotateManifest, rotated);
    await saveProgress(opt.progress, key, record);
  }
  if (header.header.format === 4 && bytesEqual(header.bytes, targetHeader)) {
    // A previous attempt committed the new header. Verify the new passphrase
    // opens the persisted wrapped key before reporting completion.
    try { await unlockSealedVault(opt.nextPassphrase, vaultId, wrappedFromHeader(parseVaultHeader(targetHeader))); }
    catch (error) {
      if (error?.code === "wrong-passphrase") fail("wrong-passphrase", "The new passphrase does not open the committed header");
      fail("unlock-failed", "Could not verify the committed encrypted header");
    }
    const fresh = await getVaultHeader(client, { requireEtag: true });
    if (!bytesEqual(fresh.bytes, targetHeader)) {
      fail("vault-changed", "Committed rotation header changed before completion; progress retained");
    }
    const completion = {
      state: "completed", kind: "rotation", vaultId, format: 4,
      headerSha256: await sha256Hex(targetHeader), wrote: false, resumedAlreadyCommitted: true,
    };
    await callAfterMigrationHook(opt, "rotate", record, targetHeader, completion, {
      targetHeaderFingerprint: targetFingerprint,
    });
    await deleteProgress(opt.progress, key);
    return completion;
  }
  if (!bytesEqual(header.bytes, sourceHeader)) {
    fail("vault-changed", "Vault header changed since the rotation was prepared; no write was made");
  }
  {
    // Prove both wrapped keys hold the same data key before replacing the
    // live header, so a corrupted or tampered progress record cannot swap in
    // an unrelated key for the same vault identifier.
    let sourceKey;
    let targetKey;
    try { sourceKey = await unlockDataKey(opt.passphrase, vaultId, wrappedFromHeader(parseVaultHeader(sourceHeader))); }
    catch { sourceKey = null; }
    if (!(sourceKey instanceof Uint8Array)) {
      fail("wrong-passphrase", "The current passphrase does not open the stored vault header");
    }
    try { targetKey = await unlockDataKey(opt.nextPassphrase, vaultId, wrappedFromHeader(parseVaultHeader(targetHeader))); }
    catch { targetKey = null; }
    if (!(targetKey instanceof Uint8Array)) {
      sourceKey.fill(0);
      fail("wrong-passphrase", "The new passphrase does not open the staged encrypted header");
    }
    let sameKey = false;
    try { sameKey = bytesEqual(sourceKey, targetKey); }
    finally { sourceKey.fill(0); targetKey.fill(0); }
    if (!sameKey) {
      fail("invalid-progress", "Stored rotation target does not wrap the source data key; no write was made");
    }
  }
  let result;
  try {
    result = await putOverwrite(client, `${ROOT}/vault.json`, targetHeader, {
      sourceEtag: header.etag,
      maxBytes: MAX_VAULT_BYTES,
      what: "passphrase rotation",
      verifyReadback: async (bytes) => bytesEqual(bytes, targetHeader),
      verifyStillSource: async (bytes) => bytesEqual(bytes, sourceHeader),
    });
  } catch (error) {
    throw error;
  }
  const fresh = await getVaultHeader(client, { requireEtag: true });
  if (!bytesEqual(fresh.bytes, targetHeader)) {
    fail("vault-changed", "Rotation target header is not live after acknowledgement; progress retained");
  }
  const completion = {
    state: "completed",
    kind: "rotation",
    vaultId,
    format: 4,
    headerSha256: await sha256Hex(targetHeader),
    wrote: result.wrote,
    httpStatus: result.status,
  };
  await callAfterMigrationHook(opt, "rotate", record, targetHeader, completion, {
    targetHeaderFingerprint: targetFingerprint,
  });
  await deleteProgress(opt.progress, key);
  return completion;
  });
}

function isSealedMigrationBytes(bytes) {
  return bytes instanceof Uint8Array && bytes.byteLength >= 4
    && bytes[0] === 0x4c && bytes[1] === 0x53 && bytes[2] === 0x45 && bytes[3] === 0x31;
}

async function decodePlaintextPreviewBatch(bytes, meta) {
  let data = bytes;
  if (meta.kind === "snapshot") {
    if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
      data = await gunzipBounded(bytes, MAX_SNAPSHOT_BYTES);
    }
  } else if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    fail("corrupt-batch", "Log batch must not be gzip-compressed");
  }
  const text = decodeUtf8Strict(data, "corrupt-batch", "Batch is not valid UTF-8");
  if (!text.endsWith("\n") || text.includes("\r")) fail("corrupt-batch", "Batch must use strict LF lines");
  const lines = text.split("\n");
  lines.pop();
  if (!lines.length) fail("corrupt-batch", "Batch has no header");
  const header = parseJsonStrict(lines[0], "corrupt-batch");
  if (!isPlainObject(header)) fail("corrupt-batch", "Batch header is not an object");
  const allowed = new Set(["v", "device", "seq", "count", "covers"]);
  for (const key of Object.keys(header)) if (!allowed.has(key)) fail("corrupt-batch", "Batch header has an unknown field");
  if (!Number.isInteger(header.v) || header.v < 1) fail("corrupt-batch", "Batch version is invalid");
  if (header.device !== meta.device || header.seq !== meta.seq) {
    fail("corrupt-batch", "Batch identity does not match its file name");
  }
  if (!Number.isSafeInteger(header.count) || header.count < 0 || lines.length !== header.count + 1) {
    fail("corrupt-batch", "Batch change count does not match its header");
  }
  const changes = [];
  for (const line of lines.slice(1)) {
    const raw = parseJsonStrict(line, "corrupt-batch");
    if (!isPlainObject(raw)) fail("corrupt-batch", "Change is not an object");
    const keys = Object.keys(raw);
    if (keys.length !== 5 || !["k", "i", "f", "v", "t"].every((key) => hasOwn(raw, key))) {
      fail("corrupt-batch", "Change does not have exactly k, i, f, v, t");
    }
    if (typeof raw.k !== "string" || !raw.k || typeof raw.i !== "string" || !raw.i
      || typeof raw.f !== "string" || !raw.f || typeof raw.t !== "string" || !HLC_RE.test(raw.t)) {
      fail("corrupt-batch", "Change key or stamp is malformed");
    }
    changes.push({ kind: raw.k, id: raw.i, field: raw.f, value: raw.v, stamp: raw.t });
  }
  return { header, changes };
}

// Read-only preview fallback for a format-2 vault with an interrupted
// pre-commit migration. Progress is scanned only to establish that an
// incomplete operation exists for this endpoint; its unauthenticated fields
// (sourceHeader, snapshotPath, vaultId, phase) are never trusted. The actual
// current header bytes are pinned, and the source is recomputed from server
// listings/files while ignoring only sealed LSE1 artifacts that a pre-commit
// stage can legitimately place under snap/blobs. Any other malformed entry is
// still rejected, and nothing is written.
async function readProgressAwareSourcePreview(client, header, layout) {
  const logEntries = rootListing(layout, `${ROOT}/log`);
  const snapEntries = rootListing(layout, `${ROOT}/snap`);
  if (logEntries === null) fail("missing-collection", `Required collection ${ROOT}/log is missing`);
  if (snapEntries === null) fail("missing-collection", `Required collection ${ROOT}/snap is missing`);

  const registers = new Map();
  const mergeChange = (change) => {
    const key = `${change.kind}\u0000${change.id}\u0000${change.field}`;
    const previous = registers.get(key);
    if (!previous || change.stamp > previous.stamp) registers.set(key, change);
    else if (change.stamp === previous.stamp && canonicalJson(change.value) !== canonicalJson(previous.value)) {
      fail("divergent-stamp", "Register has one stamp with different values");
    }
  };

  const snapDevices = new Set();
  const stagedSealedSnapshotDevices = new Set();
  let snapshots = 0;
  for (const name of snapEntries.map((entry) => entry.name).sort(compareUtf8)) {
    const info = parseListName(name, ".jsonl");
    if (!info) fail("invalid-inventory-entry", `Unexpected entry ${name} in lists/snap`);
    const path = `${ROOT}/snap/${name}`;
    const file = await getFile(client, path, { maxBytes: MAX_INVENTORY_FILE_BYTES, requireEtag: true });
    if (isSealedMigrationBytes(file.bytes)) {
      stagedSealedSnapshotDevices.add(info.device);
      continue;
    }
    if (snapDevices.has(info.device)) fail("ambiguous-inventory", `Multiple snapshots exist for ${info.device}`);
    snapDevices.add(info.device);
    const batch = await decodePlaintextPreviewBatch(file.bytes, { kind: "snapshot", device: info.device, seq: info.seq });
    for (const change of batch.changes) mergeChange(change);
    snapshots += 1;
  }

  const logDevices = new Set();
  const logSeen = new Set();
  const markEntries = [];
  let logs = 0;
  for (const name of logEntries.map((entry) => entry.name).sort(compareUtf8)) {
    const log = parseListName(name, ".jsonl");
    const mark = parseListName(name, ".snap");
    if (!log && !mark) fail("unexpected-storage-entry", `Unexpected entry in lists/log: ${name}`);
    if (mark) {
      markEntries.push({ name, ...mark });
      continue;
    }
    if (log.seq === 0) fail("invalid-inventory-entry", `Log file ${name} has sequence zero`);
    if (logSeen.has(`${log.device}:${log.seq}`)) fail("ambiguous-inventory", `Duplicate log file ${name}`);
    logSeen.add(`${log.device}:${log.seq}`);
    const path = `${ROOT}/log/${name}`;
    const file = await getFile(client, path, { maxBytes: MAX_INVENTORY_FILE_BYTES, requireEtag: true });
    if (isSealedMigrationBytes(file.bytes)) fail("corrupt-batch", "Plaintext log batch is sealed");
    const batch = await decodePlaintextPreviewBatch(file.bytes, { kind: "log", device: log.device, seq: log.seq });
    for (const change of batch.changes) mergeChange(change);
    logDevices.add(log.device);
    logs += 1;
  }
  const markDevices = new Set();
  let marks = 0;
  for (const mark of markEntries) {
    if (stagedSealedSnapshotDevices.has(mark.device)) continue;
    markDevices.add(mark.device);
    marks += 1;
  }

  let blobs = 0;
  const blobRoot = rootListing(layout, `${ROOT}/blobs`, { folders: true });
  if (blobRoot !== null) {
    for (const folder of blobRoot) {
      if (!folder.isCollection || !/^[0-9a-f]{2}$/.test(folder.name)) {
        fail("unexpected-storage-entry", `Unexpected entry in lists/blobs: ${folder.name}`);
      }
      const files = await listCollection(client, `${ROOT}/blobs/${folder.name}`);
      if (files === null) fail("unstable-source", `Listed blob collection ${ROOT}/blobs/${folder.name} disappeared`);
      for (const entry of files) {
        if (entry.isCollection || !SHA256_RE.test(entry.name) || !entry.name.startsWith(folder.name)) {
          fail("unexpected-storage-entry", `Unexpected entry in lists/blobs/${folder.name}: ${entry.name}`);
        }
        const path = `${ROOT}/blobs/${folder.name}/${entry.name}`;
        const file = await getFile(client, path, { maxBytes: MAX_BLOB_BYTES, requireEtag: true });
        if (isSealedMigrationBytes(file.bytes)) continue;
        if (await sha256Hex(file.bytes) !== entry.name) {
          fail("blob-hash-mismatch", `Attachment content does not match its SHA-256 name: ${path}`);
        }
        blobs += 1;
      }
    }
  }

  const pushEntries = rootListing(layout, `${ROOT}/push`);
  const push = pushEntries === null ? 0 : pushEntries.length;

  let backups = 0;
  const backupRoot = rootListing(layout, `${ROOT}/backups`, { folders: true });
  if (backupRoot !== null) {
    for (const folder of backupRoot) {
      const files = await listCollection(client, `${ROOT}/backups/${folder.name}`);
      if (files === null) fail("unstable-source", `Listed backup collection ${ROOT}/backups/${folder.name} disappeared`);
      if (files.some((entry) => entry.isCollection)) fail("unexpected-storage-entry", "Unexpected folder in backups");
      backups += files.length;
    }
  }

  const devices = [...new Set([...logDevices, ...snapDevices, ...markDevices])].sort(compareUtf8);
  return {
    vaultId: header.header.vault,
    registers: registers.size,
    devices,
    logs,
    snapshots,
    marks,
    blobs,
    push,
    backups,
  };
}

async function readStrictSourcePreview(client, base, header, options, layout) {
  const inventory = await readWebdavInventory({
    endpoint: base.href, username: options.username, password: options.password, signal: options.signal,
  });
  if (!inventory || inventory.strict !== true || inventory.complete !== true || inventory.endpoint !== base.href
    || inventory.vault?.format !== 2 || !bytesEqual(inventory.vaultHeader, header.bytes)) {
    fail("invalid-inventory", "Strict WebDAV inventory is incomplete or changed");
  }
  const logNames = inventory.collections?.["lists/log"]?.names ?? [];
  const snapNames = inventory.collections?.["lists/snap"]?.names ?? [];
  const blobRoot = rootListing(layout, `${ROOT}/blobs`, { folders: true });
  const pushRoot = rootListing(layout, `${ROOT}/push`);
  const backupRoot = rootListing(layout, `${ROOT}/backups`, { folders: true });
  let blobFiles = 0;
  for (const folder of blobRoot ?? []) {
    if (!folder.isCollection || !/^[0-9a-f]{2}$/.test(folder.name)) continue;
    const files = await listCollection(client, `${ROOT}/blobs/${folder.name}`);
    if (files === null) fail("unstable-source", `Listed blob collection ${ROOT}/blobs/${folder.name} disappeared`);
    blobFiles += files.filter((entry) => !entry.isCollection).length;
  }
  let backupFiles = 0;
  for (const device of backupRoot ?? []) {
    if (!device.isCollection) continue;
    const files = await listCollection(client, `${ROOT}/backups/${device.name}`);
    if (files === null) fail("unstable-source", `Listed backup collection ${ROOT}/backups/${device.name} disappeared`);
    backupFiles += files.filter((entry) => !entry.isCollection).length;
  }
  return {
    vaultId: inventory.vault.id,
    registers: inventory.registers.size,
    devices: Object.keys(inventory.cursors ?? {}).sort(compareUtf8),
    cursors: inventory.cursors,
    logs: logNames.filter((name) => name.endsWith(".jsonl")).length,
    snapshots: snapNames.length,
    marks: logNames.filter((name) => name.endsWith(".snap")).length,
    blobs: blobFiles,
    push: (pushRoot ?? []).filter((entry) => !entry.isCollection).length,
    backups: backupFiles,
  };
}

async function inspectHasIncompleteProgress(endpoint, options) {
  try {
    const progressStore = options.progressStore ?? options.progress;
    const status = await readWebdavMigrationProgress({
      endpoint,
      ...(progressStore ? { progressStore } : {}),
    });
    return Boolean(status?.incomplete && Array.isArray(status.records) && status.records.length > 0);
  } catch {
    return false;
  }
}

// Read-only preview for the UI. Does not require a passphrase and writes
// nothing; a full migration still re-reads the strict inventory before writes.
export async function inspectWebdavMigration(options = {}) {
  const base = validateEndpoint(options.endpoint);
  const auth = authHeader(options.username, options.password);
  const client = { base, auth, signal: options.signal };
  const opt = {
    endpoint: base.href, base, username: options.username, password: options.password,
    signal: options.signal,
  };
  return withAdminVaultLock(opt, client, { requireEtag: false },
    async ({ bytes: headerBytes, etag: headerEtag, header: parsedHeader }) => {
  const header = { bytes: headerBytes, etag: headerEtag, header: parsedHeader };
  if (header.header.format === 4) {
    fail("already-encrypted", "The vault is already encrypted", {
      headerSha256: await sha256Hex(header.bytes), vaultId: header.header.vault,
      conditionalWrites: Boolean(header.etag),
    });
  }
  if (header.header.format !== 2) fail("unsupported-vault", `Vault format ${header.header.format} is not supported`);
  const layout = await validateRootLayout(client);
  let preview;
  try {
    preview = await readStrictSourcePreview(client, base, header, options, layout);
  } catch (error) {
    const code = error?.code;
    const retryable = !["aborted", "unauthorized", "forbidden", "network-or-cors", "timeout",
      "invalid-endpoint", "invalid-credentials", "locks-busy", "locks-unavailable"].includes(code);
    if (!retryable || !await inspectHasIncompleteProgress(base.href, options)) throw error;
    // Pre-commit staging can leave sealed staged artifacts under a format-2
    // source. A read-only progress scan confirms an incomplete operation exists
    // but none of its unauthenticated fields are trusted; the source preview is
    // recomputed from the server and the actual current header is pinned.
    preview = await readProgressAwareSourcePreview(client, header, layout);
  }
  return {
    state: "preview",
    vaultId: preview.vaultId,
    format: 2,
    registers: preview.registers,
    devices: preview.devices,
    cursors: preview.cursors ?? {},
    logs: preview.logs,
    snapshots: preview.snapshots,
    marks: preview.marks,
    blobs: preview.blobs,
    push: preview.push,
    backups: preview.backups,
    conditionalWrites: Boolean(header.etag && !header.etag.trim().startsWith("W/")),
    headerSha256: await sha256Hex(header.bytes),
  };
  });
}
