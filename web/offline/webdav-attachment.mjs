// Read-only verified WebDAV blob transport for an existing plaintext format-2 vault.
//
// The caller supplies the selected endpoint, the exact pinned `lists/vault.json`
// bytes (or text), and validated native attachment metadata (`sha256` and `size`).
// Only GET is ever issued. A successful result contains bytes and an inert
// `application/octet-stream` Blob only after the exact byte count and SHA-256
// (Web Crypto) match the metadata. Nothing is persisted, cached, redirected,
// written, moved, deleted, executed or exposed through an object URL.
const MAX_VAULT_BYTES = 512;
// Browser copies are bounded by WebCrypto's whole-buffer subtle.digest() and
// IndexedDB structured clones. Keep the browser-only attachment cap well below
// the server/native 512 MiB limit and serialize large attachment work across
// tabs in app.js so concurrent downloads cannot multiply this buffer.
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const utf8 = new TextEncoder();
const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class WebdavAttachmentError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "WebdavAttachmentError";
    this.reason = reason;
    this.status = details.status ?? null;
    this.causeName = details.causeName ?? null;
    this.preSend = details.preSend === true;
  }
}

const stop = (reason, details) => new WebdavAttachmentError(reason, details);

function outcome(overrides = {}) {
  return {
    state: "failed",
    reason: null,
    httpStatus: null,
    path: null,
    vaultId: null,
    sha256: null,
    verifiedBytes: 0,
    bytes: null,
    blob: null,
    causeName: null,
    ...overrides,
  };
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const isLoopbackHost = (hostname) => {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host === "::1") return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(match) && match.slice(1).every((part) => Number(part) <= 255);
};

function validateEndpoint(input) {
  if (typeof input !== "string" || !input || input !== input.trim()
    || CONTROL_RE.test(input) || input.includes("\\") || input.includes("?") || input.includes("#")) {
    throw stop("invalid-endpoint", { causeName: "canonical" });
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(input)) {
    throw stop("invalid-endpoint", { causeName: "userinfo" });
  }
  let url;
  try { url = new URL(input); } catch { throw stop("invalid-endpoint", { causeName: "malformed" }); }
  if (url.username || url.password || url.search || url.hash) {
    throw stop("invalid-endpoint", { causeName: "userinfo-or-query" });
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw stop("invalid-endpoint", { causeName: "transport" });
  }
  if (url.pathname.includes("//")) throw stop("invalid-endpoint", { causeName: "path" });
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  if (url.pathname.includes("//") || !url.pathname.endsWith("/")) {
    throw stop("invalid-endpoint", { causeName: "path" });
  }
  return url;
}

function validatePinnedHeader(input) {
  let bytes;
  if (typeof input === "string") bytes = utf8.encode(input);
  else if (input instanceof Uint8Array) bytes = new Uint8Array(input);
  else throw stop("invalid-vault-header", { causeName: "type" });
  if (!bytes.byteLength || bytes.byteLength > MAX_VAULT_BYTES) {
    throw stop("invalid-vault-header", { causeName: "size" });
  }
  let text;
  try { text = utf8Fatal.decode(bytes); } catch { throw stop("malformed-vault"); }
  let value;
  try { value = JSON.parse(text); } catch { throw stop("malformed-vault"); }
  if (!isPlainObject(value) || !Number.isInteger(value.format)) throw stop("malformed-vault");
  if (value.format === 4) throw stop("encrypted-vault");
  if (value.format !== 2) throw stop("unsupported-vault");
  if (typeof value.vault !== "string" || !value.vault || value.vault.length > 128
    || CONTROL_RE.test(value.vault)) throw stop("malformed-vault");
  return { bytes, id: value.vault };
}

function validateMetadata(input) {
  const source = input.metadata !== undefined ? input.metadata
    : input.attachment !== undefined ? input.attachment : input;
  if (!isPlainObject(source)) throw stop("invalid-metadata", { causeName: "type" });
  const { sha256, size } = source;
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
    throw stop("invalid-metadata", { causeName: "sha256" });
  }
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw stop("invalid-metadata", { causeName: "size" });
  }
  return { sha256, size };
}

function validateLimit(input) {
  if (input === undefined) return MAX_ATTACHMENT_BYTES;
  if (!Number.isSafeInteger(input) || input <= 0) throw stop("invalid-limit");
  return Math.min(input, MAX_ATTACHMENT_BYTES);
}

function validateBlobTarget(base, sha256) {
  const path = `lists/blobs/${sha256.slice(0, 2)}/${sha256}`;
  let url;
  try { url = new URL(path, base); } catch { throw stop("invalid-path", { causeName: "url" }); }
  if (url.origin !== base.origin || url.pathname !== base.pathname + path
    || url.username || url.password || url.search || url.hash
    || url.href.includes("?") || url.href.includes("#")) {
    throw stop("invalid-path", { causeName: "origin-or-query" });
  }
  return { path, url };
}

function authHeader(username, password) {
  const hasUser = username !== undefined && username !== null;
  const hasPass = password !== undefined && password !== null;
  if (!hasUser && !hasPass) return null;
  if (!hasUser || !hasPass || typeof username !== "string" || typeof password !== "string"
    || !username || /[\r\n:]/.test(username) || /[\r\n]/.test(password)) {
    throw stop("invalid-credentials");
  }
  const bytes = utf8.encode(`${username}:${password}`);
  return `Basic ${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))}`;
}

const cancel = async (response) => {
  try { await response.body?.cancel(); } catch { /* already closed or locked */ }
};

async function getRequest(url, headers, signal, handle) {
  if (signal?.aborted) throw stop("aborted", { preSend: true });
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  const canListen = typeof signal?.addEventListener === "function";
  if (canListen) signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS);
  const classify = (error) => {
    if (error instanceof WebdavAttachmentError) return error;
    if (signal?.aborted) return stop("aborted", { causeName: error?.name });
    if (timedOut) return stop("timeout", { causeName: error?.name });
    return stop("network-or-cors", { causeName: error?.name });
  };
  try {
    let response;
    try {
      response = await fetch(url, {
        method: "GET",
        headers,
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
    if (canListen) signal.removeEventListener("abort", abort);
  }
}

async function readBounded(response, limit, classify) {
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader !== null) {
    const text = declaredHeader.trim();
    if (/^\d+$/.test(text)) {
      const declared = Number(text);
      if (Number.isSafeInteger(declared) && declared > limit) {
        await cancel(response);
        return { tooLarge: true, bytes: null };
      }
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

async function readExactBlob(response, expected, classify) {
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader !== null) {
    const text = declaredHeader.trim();
    if (!/^\d+$/.test(text)) {
      await cancel(response);
      throw stop("invalid-response", { status: response.status });
    }
    const declared = Number(text);
    if (!Number.isSafeInteger(declared)) {
      await cancel(response);
      throw stop("invalid-response", { status: response.status });
    }
    if (declared > expected) {
      await cancel(response);
      throw stop("oversized", { status: response.status });
    }
    if (declared < expected) {
      await cancel(response);
      throw stop("truncated", { status: response.status });
    }
  }
  if (!response.body) {
    let bytes;
    try { bytes = new Uint8Array(await response.arrayBuffer()); }
    catch (error) { throw classify(error); }
    if (bytes.byteLength > expected) throw stop("oversized", { status: response.status });
    if (bytes.byteLength < expected) throw stop("truncated", { status: response.status });
    return bytes;
  }
  const reader = response.body.getReader();
  // Allocate the single expected-size buffer up front and fill it as chunks
  // arrive instead of retaining every chunk and copying them into a second
  // full-size buffer. Memory therefore stays near one attachment buffer plus
  // the current chunk, even for chunked responses without Content-Length.
  const bytes = new Uint8Array(expected);
  let offset = 0;
  try {
    for (;;) {
      let step;
      try { step = await reader.read(); } catch (error) { throw classify(error); }
      if (step.done) break;
      if (step.value.byteLength > expected - offset) {
        try { await reader.cancel(); } catch { /* closed */ }
        throw stop("oversized", { status: response.status });
      }
      bytes.set(step.value, offset);
      offset += step.value.byteLength;
    }
  } catch (error) {
    try { await reader.cancel(); } catch { /* closed */ }
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* released */ }
  }
  if (offset < expected) throw stop("truncated", { status: response.status });
  return bytes;
}

async function sha256Hex(bytes) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function") throw stop("crypto-unavailable");
  let digest;
  try { digest = new Uint8Array(await subtle.digest("SHA-256", bytes)); }
  catch (error) { throw stop("hash-failed", { causeName: error?.name }); }
  if (digest.byteLength !== 32) throw stop("hash-failed", { causeName: "digest-size" });
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function vaultFailure(actual, pinned) {
  if (actual.byteLength === pinned.bytes.byteLength) {
    let same = true;
    for (let i = 0; i < actual.byteLength; i += 1) {
      if (actual[i] !== pinned.bytes[i]) { same = false; break; }
    }
    if (same) return null;
  }
  let text;
  try { text = utf8Fatal.decode(actual); } catch { return "malformed-vault"; }
  let value;
  try { value = JSON.parse(text); } catch { return "malformed-vault"; }
  if (!isPlainObject(value)) return "malformed-vault";
  if (value.format === 4) return "encrypted-vault";
  if (!Number.isInteger(value.format)) return "malformed-vault";
  if (value.format !== 2) return "unsupported-vault";
  if (typeof value.vault !== "string" || !value.vault || value.vault.length > 128
    || CONTROL_RE.test(value.vault)) return "malformed-vault";
  if (value.vault !== pinned.id) return "wrong-vault";
  return "vault-changed";
}

async function readVaultBytes(base, auth, signal) {
  const url = new URL("lists/vault.json", base);
  if (url.origin !== base.origin || url.pathname !== `${base.pathname}lists/vault.json`
    || url.username || url.password || url.search || url.hash
    || url.href.includes("?") || url.href.includes("#")) {
    throw stop("invalid-endpoint");
  }
  try {
    return await getRequest(url.href, auth ? { Authorization: auth } : {}, signal, async (response, classify) => {
      if (response.status === 401) { await cancel(response); throw stop("unauthorized", { status: 401 }); }
      if (response.status === 403) { await cancel(response); throw stop("forbidden", { status: 403 }); }
      if (response.status === 404) { await cancel(response); throw stop("vault-missing", { status: 404 }); }
      if (response.status !== 200) {
        await cancel(response);
        throw stop("vault-unreadable", { status: response.status });
      }
      const read = await readBounded(response, MAX_VAULT_BYTES, classify);
      if (read.tooLarge) throw stop("vault-unreadable", { status: 200 });
      return read.bytes;
    });
  } catch (error) {
    if (error instanceof WebdavAttachmentError) {
      if (error.reason === "network-or-cors") {
        throw stop("vault-unreadable", { causeName: error.causeName });
      }
      throw error;
    }
    throw stop("vault-unreadable", { causeName: error?.name });
  }
}

async function verifyVault(base, auth, pinned, signal) {
  const actual = await readVaultBytes(base, auth, signal);
  const failure = vaultFailure(actual, pinned);
  if (failure) throw stop(failure);
}

async function getBlob(target, auth, metadata, signal) {
  return getRequest(target.url.href, auth ? { Authorization: auth } : {}, signal, async (response, classify) => {
    const status = response.status;
    if (status === 401) { await cancel(response); throw stop("unauthorized", { status }); }
    if (status === 403) { await cancel(response); throw stop("forbidden", { status }); }
    if (status === 404) { await cancel(response); throw stop("missing", { status }); }
    if (status !== 200) { await cancel(response); throw stop("http-status", { status }); }
    return readExactBlob(response, metadata.size, classify);
  });
}

// Download one existing attachment blob from a pinned plaintext format-2 vault.
// `options` accepts `endpoint`, `vaultHeader` (exact pinned bytes or text),
// `metadata`/`attachment` ({sha256, size, ...}) or top-level `sha256`/`size`,
// optional `username`/`password` (kept only in this call's Authorization header),
// optional `signal`, and optional lower `maxBytes` (capped at the documented
// 32 MiB browser attachment limit).
// Returns state "downloaded" with verified `bytes` and an inert Blob, or
// state "failed" with a stable `reason` and no bytes/blob.
export async function downloadWebdavAttachment(options = {}) {
  const input = isPlainObject(options) ? options : {};
  let path = null;
  let vaultId = null;
  try {
    const base = validateEndpoint(input.endpoint);
    const pinned = validatePinnedHeader(input.vaultHeader);
    vaultId = pinned.id;
    const metadata = validateMetadata(input);
    const limit = validateLimit(input.maxBytes);
    if (metadata.size > limit) throw stop("oversized");
    const target = validateBlobTarget(base, metadata.sha256);
    path = target.path;
    const auth = authHeader(input.username, input.password);
    const signal = input.signal;
    if (signal?.aborted) throw stop("aborted", { preSend: true });

    await verifyVault(base, auth, pinned, signal);
    const bytes = await getBlob(target, auth, metadata, signal);
    const digest = await sha256Hex(bytes);
    if (signal?.aborted) throw stop("aborted");
    if (digest !== metadata.sha256) throw stop("corrupt", { status: 200 });
    const blob = new Blob([bytes], { type: "application/octet-stream" });
    return outcome({
      state: "downloaded", reason: null, httpStatus: 200, path, vaultId,
      sha256: digest, verifiedBytes: bytes.byteLength, bytes, blob,
    });
  } catch (error) {
    if (error instanceof WebdavAttachmentError) {
      return outcome({
        reason: error.reason, httpStatus: error.status, path, vaultId,
        causeName: error.causeName,
      });
    }
    return outcome({
      reason: "internal-error", path, vaultId,
      causeName: typeof error?.name === "string" ? error.name : null,
    });
  }
}

export const readWebdavAttachment = downloadWebdavAttachment;
export const fetchWebdavAttachment = downloadWebdavAttachment;
