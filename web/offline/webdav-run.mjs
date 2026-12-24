// Explicit manual WebDAV coordinator: strict preflight, durable local binding,
// bounded pull/import and conditional verified appends with exact acknowledgement.
// Supports plaintext format 2 and encrypted format 4 (WW8): passphrases stay
// ephemeral, pending edits stay plaintext in the atomic outbox, and format-4
// uploads persist exact sealed wire bytes before PUT and never re-seal on retry.
// No background work, no credential/key persistence, no snapshot writes and no
// rotation/migration/downgrade UI. Network awaits happen outside IndexedDB
// transactions; each local helper commits one transaction atomically.

import { readWebdavInventory } from "./webdav-read.mjs";
import { projectWebdavList, normalizeNotes } from "./webdav-map.mjs";
import { appendWebdavBatch } from "./webdav-append.mjs";
import { unlockSealedVault, sealedLength } from "./webdav-seal.mjs";
import {
  WEBDAV_STORES,
  createWebdavBinding,
  loadWebdavBinding,
  loadWebdavSnapshot,
  listPendingWebdavBatches,
  getOldestPendingWebdavBatch,
  parseWebdavVaultHeader,
  persistWebdavBatchWire,
  loadWebdavBindingRepinState,
  commitWebdavBindingRepin,
} from "./webdav-store.mjs";

const [BINDINGS, TASKS, OUTBOX, ACKS] = WEBDAV_STORES;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const DEVICE_RE = /^[0-9a-f]{12}$/;
const HLC_RE = /^[0-9a-f]{12}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_UPLOADS_PER_PASS = 5;
const MAX_IMPORTS_PER_PASS = 50;
const MAX_FRESH_BYTES_PER_PASS = 1024 * 1024;
const MAX_SEALED_BATCH_BYTES = sealedLength(MAX_FRESH_BYTES_PER_PASS);
const MAX_VAULT_BYTES = 512;
const REQUEST_TIMEOUT_MS = 15000;
const HEX64 = /^[0-9a-f]{64}$/;
const ACCOUNT_FIELD = "account";
const validPassphrase = (value) => typeof value === "string" && value.length > 0
  && !/[\uD800-\uDFFF]/u.test(value);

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
    if (!["endpoint", "username", "password", "passphrase", "signal"].includes(key)) {
      fail("invalid-selection", `Unsupported WebDAV inspect option: ${key}`);
    }
  }
  if (options.passphrase !== undefined && typeof options.passphrase !== "string") {
    fail("invalid-passphrase", "WebDAV passphrase must be a string.");
  }
  return options;
}

function normalizeSelection(selection) {
  if (!isPlainObject(selection)) {
    throw new TypeError("WebDAV sync selection must be a plain object.");
  }
  for (const key of Object.keys(selection)) {
    if (!["endpoint", "username", "password", "passphrase", "vaultId", "listId", "signal"].includes(key)) {
      throw new TypeError(`Unsupported WebDAV sync selection field: ${key}`);
    }
  }
  if (selection.passphrase !== undefined && typeof selection.passphrase !== "string") {
    fail("invalid-passphrase", "WebDAV passphrase must be a string.");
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
    passphrase: selection.passphrase,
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

export async function requireWebdavWriteReady(endpoint) {
  const { readWebdavMigrationProgress } = await import("./webdav-migration.mjs");
  const progress = await readWebdavMigrationProgress({ endpoint });
  if (progress.incomplete) {
    fail("migration-pending", "Finish or resume the staged WebDAV migration or rotation before sending writes.");
  }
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

async function unlockVaultContext(inventory, passphrase) {
  if (inventory.vault.format === 2) {
    return { format: 2, fingerprint: null, seal: null, header: null };
  }
  if (inventory.vault.format !== 4) {
    fail("unsupported-vault", "Only plaintext format-2 and encrypted format-4 WebDAV vaults are supported.");
  }
  if (passphrase === undefined || passphrase === null || passphrase === "") {
    fail("encrypted-vault", "Encrypted WebDAV vault requires a passphrase; no changes were made.");
  }
  if (!validPassphrase(passphrase)) {
    fail("invalid-passphrase", "WebDAV passphrase must be a well-formed non-empty string.");
  }
  let parsed;
  try { parsed = parseWebdavVaultHeader(inventory.vaultHeader); } catch (error) {
    if (error?.code === "unsupported-vault") {
      fail("unsupported-vault", "Only plaintext format-2 and encrypted format-4 WebDAV vaults are supported.");
    }
    fail("malformed-vault", "Encrypted WebDAV vault header is not readable.");
  }
  const header = parsed.header;
  let context;
  try {
    context = await unlockSealedVault(passphrase, header.vault, {
      salt: header.salt, nonce: header.nonce, key: header.key,
    });
  } catch (error) {
    const code = error?.code;
    if (code === "wrong-passphrase") {
      fail("wrong-passphrase", "The passphrase does not open the encrypted WebDAV vault; no changes were made.");
    }
    if (code === "vault-unreadable" || code === "malformed-vault") {
      fail("malformed-vault", "Encrypted WebDAV vault header is not readable.");
    }
    if (code === "invalid-input" && /Web Crypto/i.test(error?.message ?? "")) {
      fail("crypto-unavailable", "WebCrypto is unavailable for the encrypted WebDAV vault.");
    }
    fail("unlock-failed", "Encrypted WebDAV vault unlock failed; no changes were made.");
  }
  if (!context || context.vaultId !== header.vault || typeof context.fingerprint !== "string"
    || !HEX64.test(context.fingerprint) || typeof context.seal !== "function"
    || typeof context.open !== "function" || typeof context.physicalPath !== "function"
    || typeof context.matchesHeaderPin !== "function") {
    fail("unlock-failed", "Encrypted WebDAV vault unlock returned an incomplete context.");
  }
  return { format: 4, fingerprint: context.fingerprint, seal: context, header };
}

class SealedAppendError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "SealedAppendError";
    this.reason = reason;
    this.status = details.status ?? null;
    this.causeName = details.causeName ?? null;
    this.preSend = details.preSend === true;
    this.pending = details.pending === true;
  }
}

const sealedStop = (reason, details) => new SealedAppendError(reason, details);

function sealedOutcome(overrides = {}) {
  return {
    state: "failed",
    reason: null,
    wrote: false,
    httpStatus: null,
    path: null,
    readback: false,
    verifiedBytes: 0,
    causeName: null,
    ...overrides,
  };
}

async function sealedRequest(url, { method, headers, body }, signal, handle) {
  if (signal?.aborted) throw sealedStop("aborted", { preSend: true });
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS);
  const classify = (error) => {
    if (error instanceof SealedAppendError) return error;
    if (signal?.aborted) return sealedStop("aborted", { causeName: error?.name });
    if (timedOut) return sealedStop("timeout", { causeName: error?.name });
    return sealedStop("network-or-cors", { causeName: error?.name });
  };
  try {
    let response;
    try {
      response = await fetch(url, {
        method, headers, body,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
    } catch (error) { throw classify(error); }
    try { return await handle(response, classify); }
    catch (error) { throw classify(error); }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

async function sealedReadBounded(response, limit, classify) {
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader);
    if (Number.isFinite(declared) && declared > limit) {
      try { await response.body?.cancel(); } catch { /* closed */ }
      return { tooLarge: true, bytes: null };
    }
  }
  if (!response.body) {
    let bytes;
    try { bytes = new Uint8Array(await response.arrayBuffer()); }
    catch (error) { throw classify(error); }
    if (bytes.byteLength > limit) return { tooLarge: true, bytes: null };
    return { tooLarge: false, bytes };
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const step = await reader.read().catch((error) => { throw classify(error); });
      if (step.done) break;
      size += step.value.byteLength;
      if (size > limit) {
        try { await reader.cancel(); } catch { /* closed */ }
        return { tooLarge: true, bytes: null };
      }
      chunks.push(step.value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* released */ }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { tooLarge: false, bytes };
}

function sealedVaultFailure(actual, pinnedBytes, pinnedHeader) {
  if (bytesEqual(actual, pinnedBytes)) return null;
  let text;
  try { text = utf8Fatal.decode(actual); } catch { return "malformed-vault"; }
  let value;
  try { value = JSON.parse(text); } catch { return "malformed-vault"; }
  if (!isPlainObject(value) || !Number.isInteger(value.format)) return "malformed-vault";
  if (value.format === 4 && pinnedHeader.format !== 4) return "encrypted-vault";
  if (value.format !== 2 && value.format !== 4) return "unsupported-vault";
  if (typeof value.vault !== "string" || !value.vault || value.vault.length > 128
    || CONTROL_RE.test(value.vault)) return "malformed-vault";
  if (value.vault !== pinnedHeader.vault) return "wrong-vault";
  return "vault-changed";
}

async function verifyPinnedSealedVault(base, auth, pinnedBytes, pinnedHeader, signal) {
  const url = new URL("lists/vault.json", base);
  if (url.origin !== base.origin || url.pathname !== `${base.pathname}lists/vault.json`
    || url.username || url.password || url.search || url.hash) {
    throw sealedStop("invalid-endpoint");
  }
  let actual;
  try {
    actual = await sealedRequest(url.href, {
      method: "GET", headers: auth ? { Authorization: auth } : {},
    }, signal, async (response, classify) => {
      if (response.status === 401) { try { await response.body?.cancel(); } catch { /* closed */ } throw sealedStop("unauthorized", { status: 401 }); }
      if (response.status === 403) { try { await response.body?.cancel(); } catch { /* closed */ } throw sealedStop("forbidden", { status: 403 }); }
      if (response.status === 404) { try { await response.body?.cancel(); } catch { /* closed */ } throw sealedStop("vault-missing", { status: 404 }); }
      if (response.status !== 200) {
        try { await response.body?.cancel(); } catch { /* closed */ }
        throw sealedStop("vault-unreadable", { status: response.status });
      }
      const read = await sealedReadBounded(response, MAX_VAULT_BYTES, classify);
      if (read.tooLarge) throw sealedStop("vault-unreadable", { status: 200 });
      return read.bytes;
    });
  } catch (error) {
    if (error instanceof SealedAppendError) {
      if (error.reason === "network-or-cors") throw sealedStop("vault-unreadable", { causeName: error.causeName });
      throw error;
    }
    throw sealedStop("vault-unreadable", { causeName: error?.name });
  }
  const failure = sealedVaultFailure(actual, pinnedBytes, pinnedHeader);
  if (failure) throw sealedStop(failure);
}

async function putSealedConditional(url, auth, wireBytes, signal) {
  const headers = { "Content-Type": "application/octet-stream", "If-None-Match": "*" };
  if (auth) headers.Authorization = auth;
  try {
    return await sealedRequest(url.href, { method: "PUT", headers, body: wireBytes }, signal, async (response) => {
      const status = response.status;
      try { await response.body?.cancel(); } catch { /* closed */ }
      if (status === 401) throw sealedStop("unauthorized", { status: 401 });
      if (status === 403) throw sealedStop("forbidden", { status: 403 });
      if (status === 404) throw sealedStop("collection-missing", { status: 404 });
      if (status !== 201 && status !== 412) throw sealedStop("http-status", { status });
      return status;
    });
  } catch (error) {
    if (error instanceof SealedAppendError) {
      if (error.reason === "network-or-cors") throw sealedStop("lost-response", { causeName: error.causeName, pending: true });
      if (error.reason === "timeout") throw sealedStop("timeout", { causeName: error.causeName, pending: true });
      if (error.reason === "aborted") {
        if (error.preSend) throw error;
        throw sealedStop("aborted", { causeName: error.causeName, pending: true });
      }
    }
    throw error;
  }
}

async function verifyExactSealedReadback(url, auth, wireBytes, signal) {
  try {
    await sealedRequest(url.href, {
      method: "GET", headers: auth ? { Authorization: auth } : {},
    }, signal, async (response, classify) => {
      if (response.status === 401) { try { await response.body?.cancel(); } catch { /* closed */ } throw sealedStop("unauthorized", { status: 401 }); }
      if (response.status === 403) { try { await response.body?.cancel(); } catch { /* closed */ } throw sealedStop("forbidden", { status: 403 }); }
      if (response.status === 404) { try { await response.body?.cancel(); } catch { /* closed */ } throw sealedStop("readback-missing", { status: 404 }); }
      if (response.status !== 200) {
        try { await response.body?.cancel(); } catch { /* closed */ }
        throw sealedStop("readback-unreadable", { status: response.status });
      }
      const read = await sealedReadBounded(response, wireBytes.byteLength, classify);
      if (read.tooLarge || !bytesEqual(read.bytes, wireBytes)) {
        throw sealedStop("byte-conflict", { status: 200 });
      }
    });
  } catch (error) {
    if (error instanceof SealedAppendError) {
      if (error.reason === "network-or-cors") {
        throw sealedStop("readback-unreadable", { causeName: error.causeName });
      }
      throw error;
    }
    throw sealedStop("readback-unreadable", { causeName: error?.name });
  }
}

// Sealed format-4 transport: sends the exact persisted wire bytes and verifies
// the exact same bytes by fresh conditional readback. It never re-seals on
// retry, so a lost response recovered by 412 is byte-identical and any other
// ciphertext at the same path fails closed.
async function appendSealedWebdavBatch(options) {
  let path = null;
  let putStatus = null;
  let wrote = false;
  let readbackMatched = false;
  let expectedLength = 0;
  try {
    let base;
    try { base = new URL(options.endpoint); } catch { throw sealedStop("invalid-endpoint"); }
    if (base.username || base.password || base.search || base.hash) throw sealedStop("invalid-endpoint");
    let pinned;
    try { pinned = parseWebdavVaultHeader(options.vaultHeader); } catch { throw sealedStop("malformed-vault"); }
    if (pinned.format !== 4) throw sealedStop("vault-changed");
    const targetPath = options.path;
    const match = /^lists\/log\/([0-9a-f]{12})-(\d{10})\.jsonl$/.exec(targetPath ?? "");
    if (!match) throw sealedStop("invalid-path");
    const seq = Number(match[2]);
    if (!Number.isSafeInteger(seq) || seq < 1) throw sealedStop("invalid-path");
    let url;
    try { url = new URL(targetPath, base); } catch { throw sealedStop("invalid-path"); }
    if (url.origin !== base.origin || url.pathname !== `${base.pathname}${targetPath}`
      || url.username || url.password || url.search || url.hash) throw sealedStop("invalid-path");
    path = targetPath;
    if (!(options.bytes instanceof Uint8Array) || !options.bytes.byteLength) throw sealedStop("invalid-bytes");
    if (!(options.wireBytes instanceof Uint8Array) || !options.wireBytes.byteLength
      || options.wireBytes.byteLength > MAX_SEALED_BATCH_BYTES
      || options.wireBytes.byteLength !== sealedLength(options.bytes.byteLength)) {
      throw sealedStop("invalid-wire");
    }
    const expected = new Uint8Array(options.bytes);
    const wire = new Uint8Array(options.wireBytes);
    expectedLength = expected.byteLength;
    let auth = null;
    const hasUser = options.username !== undefined && options.username !== null;
    const hasPass = options.password !== undefined && options.password !== null;
    if (hasUser || hasPass) {
      if (!hasUser || !hasPass || typeof options.username !== "string" || typeof options.password !== "string"
        || !options.username || /[\r\n:]/.test(options.username) || /[\r\n]/.test(options.password)) {
        throw sealedStop("invalid-credentials");
      }
      const encoded = utf8.encode(`${options.username}:${options.password}`);
      let binary = "";
      for (let index = 0; index < encoded.length; index += 1) binary += String.fromCharCode(encoded[index]);
      auth = `Basic ${btoa(binary)}`;
    }
    const signal = options.signal;
    if (signal?.aborted) throw sealedStop("aborted", { preSend: true });
    await verifyPinnedSealedVault(base, auth, pinned.bytes, pinned.header, signal);
    putStatus = await putSealedConditional(url, auth, wire, signal);
    wrote = putStatus === 201;
    await verifyExactSealedReadback(url, auth, wire, signal);
    readbackMatched = true;
    await verifyPinnedSealedVault(base, auth, pinned.bytes, pinned.header, signal);
    return sealedOutcome({
      state: "acked", reason: null, wrote, httpStatus: putStatus, path,
      readback: true, verifiedBytes: expectedLength,
    });
  } catch (error) {
    if (error instanceof SealedAppendError) {
      if (error.pending) {
        return sealedOutcome({
          state: "pending", reason: error.reason, wrote: null, httpStatus: null,
          path, readback: false, verifiedBytes: 0, causeName: error.causeName,
        });
      }
      return sealedOutcome({
        state: "failed", reason: error.reason, wrote, httpStatus: putStatus ?? error.status,
        path, readback: readbackMatched, verifiedBytes: readbackMatched ? expectedLength : 0,
        causeName: error.causeName,
      });
    }
    return sealedOutcome({
      reason: "internal-error", path, wrote,
      httpStatus: putStatus ?? null, readback: readbackMatched,
      verifiedBytes: readbackMatched ? expectedLength : 0,
      causeName: typeof error?.name === "string" ? error.name : null,
    });
  }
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
  if (inventory.vault.format !== 2 && inventory.vault.format !== 4) {
    fail("unsupported-vault", "Only plaintext format-2 and encrypted format-4 WebDAV vaults are supported.");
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
    passphrase: selected.passphrase,
    signal: selected.signal,
  });
  inventoryMatchesSelection(first, selected, "first");
  const second = await readWebdavInventory({
    endpoint: selected.endpoint,
    username: selected.username,
    password: selected.password,
    passphrase: selected.passphrase,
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
  let parsedHeader;
  try { parsedHeader = parseWebdavVaultHeader(row.vaultHeader); } catch {
    fail("invalid-binding", "Stored WebDAV binding vault header is malformed.");
  }
  if (parsedHeader.id !== row.vaultId) {
    fail("invalid-binding", "Stored WebDAV binding vault id does not match its header.");
  }
  if (row.format !== undefined
    && (!Number.isInteger(row.format) || (row.format !== 2 && row.format !== 4))) {
    fail("invalid-binding", "Stored WebDAV binding has an unsupported vault format.");
  }
  if (parsedHeader.format === 4 && row.format !== 4) {
    fail("invalid-binding", "Encrypted WebDAV binding has no pinned format-4 identity.");
  }
  if (parsedHeader.format === 2 && row.format === 4) {
    fail("invalid-binding", "Plaintext WebDAV binding claims format 4.");
  }
  if (row.format === 4
    && (typeof row.headerFingerprint !== "string" || !HEX64.test(row.headerFingerprint))) {
    fail("invalid-binding", "Stored format-4 WebDAV binding has no valid header fingerprint.");
  }
  if (row.format !== 4 && row.headerFingerprint !== undefined) {
    fail("invalid-binding", "Stored plaintext WebDAV binding has an unexpected encryption fingerprint.");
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

function checkBindingScope(binding, selection, inventory, expectedDevice = null, vaultState = null) {
  if (!isPlainObject(binding) || !hasOwn(binding, ACCOUNT_FIELD)) return false;
  if (typeof binding[ACCOUNT_FIELD] !== "string") return false;
  if (binding.endpoint !== selection.endpoint
    || binding.vaultId !== selection.vaultId
    || binding.remoteListId !== selection.listId
    || binding[ACCOUNT_FIELD] !== selection.account
    || binding.endpoint !== inventory.endpoint
    || binding.vaultId !== inventory.vault.id
    || !bytesEqual(binding.vaultHeader, inventory.vaultHeader)) return false;
  const bindingFormat = binding.format === undefined ? 2 : binding.format;
  if (bindingFormat !== inventory.vault.format) return false;
  if (bindingFormat === 4) {
    if (!vaultState || vaultState.format !== 4
      || typeof binding.headerFingerprint !== "string"
      || binding.headerFingerprint !== vaultState.fingerprint) return false;
  }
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

async function reconcileObservedSidecars(db, listId, selection, inventory, projection, vaultState) {
  return runTransaction(db, [BINDINGS, TASKS], "readwrite", async (tx) => {
    const bindingStore = tx.objectStore(BINDINGS);
    const binding = await request(bindingStore.get(listId));
    if (!isPlainObject(binding)) fail("binding-missing", "WebDAV binding disappeared while recording observation.");
    if (!checkBindingScope(binding, selection, inventory, null, vaultState)) {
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

function parseOutboxBatch(record, listId, expectation = { format: 2, headerFingerprint: null }) {
  if (!isPlainObject(record) || record.listId !== listId
    || typeof record.device !== "string" || !DEVICE_RE.test(record.device)
    || !Number.isSafeInteger(record.seq) || record.seq < 1
    || typeof record.path !== "string"
    || record.path !== `lists/log/${record.device}-${String(record.seq).padStart(10, "0")}.jsonl`
    || !(record.bytes instanceof Uint8Array) || !record.bytes.byteLength) {
    fail("invalid-outbox", "WebDAV pending batch record is malformed.");
  }
  const expectedFormat = expectation?.format === 4 ? 4 : 2;
  if (expectedFormat === 4) {
    if (record.format !== 4) {
      fail("invalid-outbox", "WebDAV pending batch record is not a format-4 encrypted batch.");
    }
    if (typeof expectation.headerFingerprint !== "string"
      || !HEX64.test(expectation.headerFingerprint)
      || record.headerFingerprint !== expectation.headerFingerprint) {
      fail("header-changed", "WebDAV pending batch encryption header does not match the binding.");
    }
    if (record.wireBytes !== undefined) {
      if (!(record.wireBytes instanceof Uint8Array) || !record.wireBytes.byteLength
        || record.wireBytes.byteLength !== sealedLength(record.bytes.byteLength)) {
        fail("invalid-outbox", "WebDAV pending batch sealed wire bytes are malformed.");
      }
    }
  } else if ((record.format !== undefined && record.format !== 2) || record.wireBytes !== undefined) {
    fail("invalid-outbox", "Plaintext WebDAV pending batch has unexpected encrypted fields.");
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

function pendingFieldKeys(records, listId, expectation) {
  const fields = new Set();
  for (const record of records) {
    const parsed = parseOutboxBatch(record, listId, expectation);
    for (const change of parsed.changes) fields.add(`${change.id}\u0000${change.field}`);
  }
  return fields;
}

function bindingBatchExpectation(binding) {
  const format = binding?.format === undefined ? 2 : binding.format;
  return {
    format,
    headerFingerprint: typeof binding?.headerFingerprint === "string" ? binding.headerFingerprint : null,
  };
}

async function pullWebdav(db, options) {
  const { listId, selection, binding: expected, inventory, projection, vaultState } = options;
  return runTransaction(db, ["lists", "tasks", "order", ...WEBDAV_STORES], "readwrite", async (tx) => {
    const bindingStore = tx.objectStore(BINDINGS);
    const binding = await request(bindingStore.get(listId));
    if (!isPlainObject(binding)) return { ok: false, reason: "binding-missing", imported: 0, skippedExtra: 0 };
    if (!checkBindingScope(binding, selection, inventory, null, vaultState)) {
      return { ok: false, reason: "binding-changed", imported: 0, skippedExtra: 0 };
    }
    const list = await request(tx.objectStore("lists").get(listId));
    if (!isPlainObject(list)) return { ok: false, reason: "list-missing", imported: 0, skippedExtra: 0 };

    const outboxRows = await request(tx.objectStore(OUTBOX).index("listId").getAll(listId));
    const ackRows = await request(tx.objectStore(ACKS).index("listId").getAll(listId));
    const acked = new Set(ackRows.map((entry) => entry?.path));
    const pendingRows = outboxRows.filter((record) => !acked.has(record?.path));
    const pendingFields = pendingFieldKeys(pendingRows, listId, bindingBatchExpectation(binding));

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
    cursor, freshCapacity, freshBytesRemaining, storedNames, sources, vaultState } = options;
  if (record.device !== binding.device) return { ok: false, code: "identity-mismatch" };
  if (!checkBindingScope(binding, selection, inventory, record.device, vaultState)) {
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
    // For format 4 the stored object is the exact persisted sealed wire bytes;
    // matching its raw digest proves it is our pending batch, not a plaintext
    // or differently-sealed collision at the same path.
    let expectedStored = record.bytes;
    if (vaultState?.format === 4) {
      if (!(record.wireBytes instanceof Uint8Array) || !record.wireBytes.byteLength) {
        return { ok: false, code: "foreign-collision" };
      }
      expectedStored = record.wireBytes;
    }
    const digest = await sha256Hex(new Uint8Array(expectedStored));
    const entries = sources.get(`${record.device}\u0000${record.seq}\u0000${fileName}`) ?? [];
    const matching = entries.filter((source) => source.root === "lists"
      && source.size === expectedStored.byteLength && source.sha256 === digest);
    if (entries.length !== 1 || matching.length !== 1) {
      return { ok: false, code: "foreign-collision" };
    }
  } else {
    if (record.seq <= cursor) return { ok: false, code: "covered-slot" };
    if (record.seq !== cursor + 1) return { ok: false, code: "sequence-gap" };
    // The reader's conservative fresh-file capacity covers its global file and
    // source/response byte budgets. Without it, or when it is exhausted, only
    // exact recovery of an already stored slot is allowed.
    const requiredBytes = vaultState?.format === 4
      ? sealedLength(record.bytes.byteLength)
      : record.bytes.byteLength;
    if (!Number.isSafeInteger(freshCapacity) || freshCapacity < 1
      || !Number.isSafeInteger(freshBytesRemaining)
      || requiredBytes > freshBytesRemaining) {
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

function recordIdentityMatches(stored, expected, listId, wireBytes = null, expectation = { format: 2, headerFingerprint: null }) {
  if (!isPlainObject(stored) || stored.listId !== listId
    || stored.device !== expected.device || stored.seq !== expected.seq
    || stored.path !== expected.path || !(stored.bytes instanceof Uint8Array)) return false;
  if (!(expected.bytes instanceof Uint8Array) || stored.bytes.byteLength !== expected.bytes.byteLength) return false;
  for (let i = 0; i < stored.bytes.byteLength; i += 1) {
    if (stored.bytes[i] !== expected.bytes[i]) return false;
  }
  if (expectation.format === 4) {
    if (stored.format !== 4 || stored.headerFingerprint !== expectation.headerFingerprint) return false;
    if (!(wireBytes instanceof Uint8Array) || !(stored.wireBytes instanceof Uint8Array)
      || stored.wireBytes.byteLength !== wireBytes.byteLength) return false;
    for (let i = 0; i < wireBytes.byteLength; i += 1) {
      if (stored.wireBytes[i] !== wireBytes[i]) return false;
    }
  } else if ((stored.format !== undefined && stored.format !== 2) || stored.wireBytes !== undefined) {
    return false;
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
  const { listId, selection, inventory, projection, record, parsed, bytes, wireBytes, vaultState } = options;
  return runTransaction(db, ["tasks", BINDINGS, OUTBOX, ACKS, TASKS], "readwrite", async (tx) => {
    const bindingStore = tx.objectStore(BINDINGS);
    const binding = await request(bindingStore.get(listId));
    if (!isPlainObject(binding)) return { ok: false, reason: "binding-missing" };
    if (!checkBindingScope(binding, selection, inventory, record.device, vaultState)) {
      return { ok: false, reason: "binding-changed" };
    }
    const outboxStore = tx.objectStore(OUTBOX);
    const ackStore = tx.objectStore(ACKS);
    const expectation = bindingBatchExpectation(binding);
    const storedRecord = await request(outboxStore.get(record.path));
    if (!recordIdentityMatches(storedRecord, { ...record, bytes }, listId, wireBytes ?? null, expectation)) {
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
    const pendingFields = pendingFieldKeys(pendingRows, listId, expectation);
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
  const { listId, selection, inventory, projection, vaultState } = options;
  return runTransaction(db, ["tasks", BINDINGS, OUTBOX, ACKS, TASKS], "readwrite", async (tx) => {
    const bindingStore = tx.objectStore(BINDINGS);
    const binding = await request(bindingStore.get(listId));
    if (!isPlainObject(binding)) return { ok: false, reason: "binding-missing", replayed: 0 };
    if (!checkBindingScope(binding, selection, inventory, null, vaultState)) {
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
    const expectation = bindingBatchExpectation(binding);
    const pendingRows = outboxRows.filter((record) => !ackByPath.has(record?.path));
    const pendingFields = pendingFieldKeys(pendingRows, listId, expectation);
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
      const parsed = parseOutboxBatch(record, listId, expectation);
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
    passphrase: input.passphrase,
    signal: input.signal,
  });
  return {
    vaultId: inventory.vault.id,
    format: inventory.vault.format,
    lists: nativeListSummaries(inventory),
  };
}

// Explicit verified local binding re-pin after a format-4 passphrase rotation.
// The remote header has already been rewrapped (same vault id and data key) by
// the rotation step; call this before syncWebdavList. It refuses downgrades,
// different keys, account/endpoint changes, rollback, stale inventory, altered
// outbox batches and concurrent local changes. No network writes and no
// passphrase/key persistence occur. `syncWebdavList` itself still fails closed
// on any changed header until this step has committed.
export async function repinWebdavBinding(db, selection) {
  if (!db || typeof db.transaction !== "function") {
    throw new TypeError("repinWebdavBinding requires an IndexedDB database.");
  }
  const selected = normalizeSelection(selection);
  return withVaultLock(identityValue(selected), selected.signal, async () => {
    const existing = await findExistingBinding(db, selected);
    if (!existing) {
      fail("binding-missing", "No WebDAV binding exists for the selected list; nothing to re-pin.");
    }
    const existingFormat = existing.format === undefined ? 2 : existing.format;
    if (existingFormat !== 4) {
      fail("unsupported-vault", "Only format-4 encrypted WebDAV bindings can be re-pinned; plaintext migration is not supported.");
    }
    let existingParsed;
    try { existingParsed = parseWebdavVaultHeader(existing.vaultHeader); } catch {
      fail("invalid-binding", "Stored WebDAV binding vault header is malformed.");
    }
    if (existingParsed.format !== 4 || existingParsed.id !== existing.vaultId) {
      fail("invalid-binding", "Stored WebDAV binding is not a format-4 header for its vault.");
    }
    const second = await readStableInventory(selected);
    const vaultState = await unlockVaultContext(second, selected.passphrase);
    if (vaultState.format !== 4 || second.vault.format !== 4) {
      fail("vault-changed", "WebDAV vault is no longer format 4; refusing a format downgrade during re-pin.");
    }
    if (second.endpoint !== existing.endpoint || second.vault.id !== existing.vaultId
      || existing.remoteListId !== selected.listId || existing.endpoint !== selected.endpoint
      || existing.vaultId !== selected.vaultId
      || existing[ACCOUNT_FIELD] !== selected.account) {
      fail("vault-changed", "WebDAV vault or account identity changed for the existing binding; refusing to re-pin.");
    }
    const projection = projectionFor(second, selected.listId);
    // Authenticate the old persisted pin with the current unlocked data key
    // (the private pin subkey is derived from that same data key and never
    // leaves the codec). A new header wrapping a different key fails here.
    const oldWrapped = {
      salt: existingParsed.header.salt,
      nonce: existingParsed.header.nonce,
      key: existingParsed.header.key,
    };
    let pinMatches = false;
    try {
      pinMatches = await vaultState.seal.matchesHeaderPin(oldWrapped, existing.headerFingerprint);
    } catch {
      pinMatches = false;
    }
    if (!pinMatches) {
      fail("key-mismatch", "The rotated format-4 header does not wrap the data key pinned by the local binding; refusing to re-pin.");
    }
    if (selected.signal?.aborted) fail("aborted", "WebDAV re-pin was cancelled.");

    const state = await loadWebdavBindingRepinState(db, existing.listId);
    if (!state || !isPlainObject(state.binding)) {
      fail("binding-missing", "WebDAV binding disappeared while preparing re-pin.");
    }
    const currentFormat = state.binding.format === undefined ? 2 : state.binding.format;
    if (currentFormat !== 4 || state.binding.listId !== existing.listId
      || state.binding.endpoint !== selected.endpoint
      || state.binding.vaultId !== selected.vaultId
      || state.binding.remoteListId !== selected.listId
      || state.binding[ACCOUNT_FIELD] !== selected.account) {
      fail("binding-changed", "WebDAV binding changed while preparing re-pin.");
    }
    const alreadyTarget = bytesEqual(state.binding.vaultHeader, second.vaultHeader)
      && state.binding.headerFingerprint === vaultState.fingerprint;
    let expectedFingerprint;
    if (alreadyTarget) {
      expectedFingerprint = vaultState.fingerprint;
    } else {
      if (!bytesEqual(state.binding.vaultHeader, existing.vaultHeader)
        || state.binding.headerFingerprint !== existing.headerFingerprint) {
        fail("binding-changed", "WebDAV binding changed while preparing re-pin.");
      }
      expectedFingerprint = state.binding.headerFingerprint;
    }
    verifyObservedCursorsAndRegisters(state.binding.observed, second);
    verifyObservedEligibility(state.binding.observed, second, projection);
    if (selected.signal?.aborted) fail("aborted", "WebDAV re-pin was cancelled.");

    if (!Number.isSafeInteger(state.binding.seq) || state.binding.seq < 0) {
      fail("invalid-binding", "Stored WebDAV binding sequence is malformed; refusing to re-pin.");
    }
    let mergedSeq = 0;
    if (state.binding.mergedSeq !== undefined) {
      if (!Number.isSafeInteger(state.binding.mergedSeq) || state.binding.mergedSeq < 0
        || state.binding.mergedSeq > state.binding.seq) {
        fail("invalid-binding", "Stored WebDAV binding merged sequence is malformed; refusing to re-pin.");
      }
      mergedSeq = state.binding.mergedSeq;
    }
    const ackByPath = new Map();
    for (const ack of state.acks) {
      if (!isPlainObject(ack) || ack.listId !== state.binding.listId
        || typeof ack.path !== "string" || !ack.path
        || typeof ack.device !== "string" || !DEVICE_RE.test(ack.device)
        || !Number.isSafeInteger(ack.seq) || ack.seq < 1
        || !Number.isSafeInteger(ack.byteLength) || ack.byteLength < 1) {
        fail("ack-mismatch", "Stored WebDAV ACK is malformed; refusing to re-pin.");
      }
      if (ackByPath.has(ack.path)) {
        fail("ack-mismatch", "Stored WebDAV ACKs have duplicate paths; refusing to re-pin.");
      }
      ackByPath.set(ack.path, ack);
    }
    let wireVerified = 0;
    const outboxByPath = new Map();
    for (const record of state.outbox) {
      const plaintextHistory = Boolean(record)
        && (record.format === undefined || record.format === 2);
      let kind;
      if (plaintextHistory) {
        if (!Number.isSafeInteger(record.seq) || record.seq < 1 || record.seq > mergedSeq) {
          fail("invalid-outbox", "Unmerged plaintext outbox batch cannot remain in a format-4 binding; refusing to re-pin.");
        }
        if (record.headerFingerprint !== undefined || record.wireBytes !== undefined) {
          fail("invalid-outbox", "Historical plaintext outbox batch has unexpected encrypted fields; refusing to re-pin.");
        }
        parseOutboxBatch(record, state.binding.listId, { format: 2, headerFingerprint: null });
        const ack = ackByPath.get(record.path);
        if (!ack || ack.listId !== state.binding.listId || ack.device !== record.device
          || ack.seq !== record.seq || ack.byteLength !== record.bytes.byteLength) {
          fail("ack-mismatch", "Historical plaintext outbox batch lacks an exact ACK receipt; refusing to re-pin.");
        }
        if (ack.format !== undefined || ack.headerFingerprint !== undefined || ack.wireBytes !== undefined) {
          fail("header-changed", "Historical plaintext ACK has unexpected encrypted fields; refusing to re-pin.");
        }
        kind = "history2";
      } else {
        parseOutboxBatch(record, state.binding.listId, {
          format: 4,
          headerFingerprint: expectedFingerprint,
        });
        kind = "format4";
      }
      let physical;
      try { physical = await vaultState.seal.physicalPath(record.path); } catch {
        fail("invalid-outbox", "WebDAV staged batch path is not valid for the current vault.");
      }
      if (physical !== record.path) {
        fail("invalid-outbox", "WebDAV staged batch path no longer maps to its original logical path.");
      }
      if (kind === "format4" && record.wireBytes !== undefined) {
        let opened;
        try {
          opened = vaultState.seal.open(record.path, new Uint8Array(record.wireBytes));
        } catch {
          opened = null;
        }
        if (!(opened instanceof Uint8Array) || !bytesEqual(opened, record.bytes)) {
          fail("wire-mismatch", "A staged encrypted batch does not open to its original plaintext at its original path; refusing to re-pin.");
        }
        wireVerified += 1;
      }
      if (outboxByPath.has(record.path)) {
        fail("invalid-outbox", "Stored WebDAV outbox batches have duplicate paths; refusing to re-pin.");
      }
      outboxByPath.set(record.path, { record, kind });
    }
    for (const ack of state.acks) {
      const entry = outboxByPath.get(ack.path);
      if (!entry) {
        fail("ack-mismatch", "Stored WebDAV ACK has no matching outbox batch; refusing to re-pin.");
      }
      const record = entry.record;
      if (record.device !== ack.device || record.seq !== ack.seq
        || record.bytes.byteLength !== ack.byteLength) {
        fail("ack-mismatch", "Stored WebDAV ACK does not match its immutable outbox batch; refusing to re-pin.");
      }
      if (entry.kind === "history2") continue;
      if (hasOwn(ack, "headerFingerprint") && ack.headerFingerprint !== expectedFingerprint) {
        fail("header-changed", "Stored WebDAV ACK encryption header does not match the binding; refusing to re-pin.");
      }
    }

    if (alreadyTarget) {
      return {
        repinned: false,
        unchanged: true,
        listId: selected.listId,
        vaultId: selected.vaultId,
        format: 4,
        fromFingerprint: expectedFingerprint,
        toFingerprint: expectedFingerprint,
        outboxUpdated: 0,
        acksUpdated: 0,
        wireVerified,
      };
    }
    const fromFingerprint = state.binding.headerFingerprint;
    const toFingerprint = vaultState.fingerprint;
    const committed = await commitWebdavBindingRepin(db, {
      listId: state.binding.listId,
      endpoint: selected.endpoint,
      vaultId: selected.vaultId,
      account: selected.account,
      fromVaultHeader: new Uint8Array(state.binding.vaultHeader),
      fromHeaderFingerprint: fromFingerprint,
      toVaultHeader: new Uint8Array(second.vaultHeader),
      toHeaderFingerprint: toFingerprint,
      binding: state.binding,
      outbox: state.outbox,
      acks: state.acks,
    });
    if (!committed.ok) {
      if (committed.reason === "binding-missing") {
        fail("binding-missing", "WebDAV binding disappeared during re-pin; no changes were made.");
      }
      if (committed.reason === "concurrent-change") {
        fail("concurrent-change", "WebDAV binding, outbox or ACK rows changed during re-pin; no changes were made.");
      }
      fail(committed.reason ?? "repin-failed", "WebDAV binding re-pin was refused; no changes were made.");
    }
    return {
      repinned: committed.applied,
      unchanged: !committed.applied,
      listId: selected.listId,
      vaultId: selected.vaultId,
      format: 4,
      fromFingerprint: committed.fromFingerprint,
      toFingerprint: committed.toFingerprint,
      outboxUpdated: committed.outboxUpdated,
      acksUpdated: committed.acksUpdated,
      wireVerified,
    };
  });
}

// Explicit alias for callers that name the rotation context in the API.
export const repinWebdavBindingAfterRotation = repinWebdavBinding;

// Explicit manual sync pass for one selected native list.
// selection: {endpoint, username, password, passphrase, vaultId, listId, signal}.
// Returns counts {imported, uploaded, pending, skipped, failed} plus status.
// Never persists the password or passphrase; a fresh binding records only the
// account name, the pinned exact header and (for format 4) its key fingerprint.
export async function syncWebdavList(db, selection) {
  if (!db || typeof db.transaction !== "function") {
    throw new TypeError("syncWebdavList requires an IndexedDB database.");
  }
  const selected = normalizeSelection(selection);
  return withVaultLock(identityValue(selected), selected.signal, async () => {
    await requireWebdavWriteReady(selected.endpoint);
    const existing = await findExistingBinding(db, selected);
    const initialMaxSeq = existing ? existing.seq : 0;

    const second = await readStableInventory(selected);
    const vaultState = await unlockVaultContext(second, selected.passphrase);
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
        ...(vaultState.format === 4 ? { headerFingerprint: vaultState.fingerprint } : {}),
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
    const bindingFormat = binding.format === undefined ? 2 : binding.format;
    if (binding.endpoint !== second.endpoint
      || binding.vaultId !== second.vault.id
      || bindingFormat !== second.vault.format
      || !bytesEqual(binding.vaultHeader, second.vaultHeader)
      || (vaultState.format === 4
        && (binding.headerFingerprint !== vaultState.fingerprint))) {
      fail("vault-changed", "WebDAV vault format, header or key changed for the existing binding; refusing to write.");
    }
    verifyObservedCursorsAndRegisters(binding.observed, second);
    verifyObservedEligibility(binding.observed, second, projection);
    if (selected.signal?.aborted) fail("aborted", "WebDAV sync was cancelled.");

    const replayed = await replayAckedMerges(db, {
      listId, selection: selected, inventory: second, projection, vaultState,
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
      listId, selection: selected, binding, inventory: second, projection, vaultState,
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
    const freshWireBudget = vaultState.format === 4 ? MAX_SEALED_BATCH_BYTES : MAX_FRESH_BYTES_PER_PASS;
    let freshBytesRemaining = freshWireBudget;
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
          if (!freshBinding || !checkBindingScope(freshBinding, selected, fresh, null, vaultState)) {
            failed += 1;
            stopReason = "refused:binding-changed";
            break;
          }
          verifyObservedCursorsAndRegisters(freshBinding.observed, fresh);
          verifyObservedEligibility(freshBinding.observed, fresh, freshProjection);
          await reconcileObservedSidecars(db, listId, selected, fresh, freshProjection, vaultState);
          currentInventory = fresh;
          currentProjection = freshProjection;
          cursor = readCursor(currentInventory);
          freshCapacity = currentInventory.appendCapacity;
          freshBytesRemaining = freshWireBudget;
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
      const currentBinding = await loadWebdavBinding(db, listId);
      if (!currentBinding || !checkBindingScope(currentBinding, selected, currentInventory, record.device, vaultState)) {
        failed += 1;
        stopReason = "refused:binding-changed";
        break;
      }
      let parsed;
      try {
        parsed = parseOutboxBatch(record, listId, bindingBatchExpectation(currentBinding));
      } catch (error) {
        failed += 1;
        stopReason = `refused:${error?.code ?? "invalid-outbox"}`;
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
        vaultState,
      });
      if (!checked.ok) {
        failed += 1;
        stopReason = `refused:${checked.code}`;
        break;
      }
      const bytes = new Uint8Array(record.bytes);
      let wireBytes = null;
      if (vaultState.format === 4) {
        const seal = vaultState.seal;
        if (currentBinding.headerFingerprint !== vaultState.fingerprint) {
          failed += 1;
          stopReason = "refused:binding-changed";
          break;
        }
        let physical;
        try { physical = await seal.physicalPath(record.path); } catch {
          failed += 1;
          stopReason = "refused:invalid-path";
          break;
        }
        if (physical !== record.path) {
          failed += 1;
          stopReason = "refused:invalid-path";
          break;
        }
        if (record.wireBytes !== undefined) {
          let opened;
          try { opened = seal.open(record.path, new Uint8Array(record.wireBytes)); } catch { opened = null; }
          if (!(opened instanceof Uint8Array) || !bytesEqual(opened, bytes)) {
            failed += 1;
            stopReason = "refused:invalid-wire";
            break;
          }
          wireBytes = new Uint8Array(record.wireBytes);
        } else {
          let sealedBytes;
          try { sealedBytes = seal.seal(record.path, bytes); } catch {
            failed += 1;
            stopReason = "failed:seal-failed";
            break;
          }
          if (!(sealedBytes instanceof Uint8Array)
            || sealedBytes.byteLength !== sealedLength(bytes.byteLength)) {
            failed += 1;
            stopReason = "failed:seal-failed";
            break;
          }
          let opened;
          try { opened = seal.open(record.path, sealedBytes); } catch { opened = null; }
          if (!(opened instanceof Uint8Array) || !bytesEqual(opened, bytes)) {
            failed += 1;
            stopReason = "failed:seal-failed";
            break;
          }
          // Persist the exact sealed bytes atomically before any PUT; later
          // retries reuse them verbatim rather than sealing a fresh prefix.
          const persisted = await persistWebdavBatchWire(db, {
            listId,
            path: record.path,
            device: record.device,
            seq: record.seq,
            bytes,
            wireBytes: sealedBytes,
            headerFingerprint: currentBinding.headerFingerprint,
          });
          if (!persisted.ok) {
            failed += 1;
            stopReason = `refused:${persisted.reason ?? "wire-mismatch"}`;
            break;
          }
          wireBytes = persisted.wireBytes;
        }
      }
      const receipt = vaultState.format === 4
        ? await appendSealedWebdavBatch({
          endpoint: selected.endpoint,
          username: selected.username,
          password: selected.password,
          vaultHeader: new Uint8Array(currentBinding.vaultHeader),
          path: record.path,
          bytes,
          wireBytes,
          signal: selected.signal,
        })
        : await appendWebdavBatch({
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
        wireBytes,
        vaultState,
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
        const usedBytes = vaultState.format === 4 && wireBytes instanceof Uint8Array
          ? wireBytes.byteLength : record.bytes.byteLength;
        freshBytesRemaining = Math.max(0, freshBytesRemaining - usedBytes);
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
