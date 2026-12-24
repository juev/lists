// Verified WebDAV attachment blob transport for existing plaintext format-2 or
// encrypted format-4 vaults.
//
// Downloads are GET-only. The caller supplies the selected endpoint, the exact
// pinned `lists/vault.json` bytes (or text), validated native attachment
// metadata (`sha256` and `size`), and for format 4 the ephemeral passphrase.
// A successful download contains bytes and an inert `application/octet-stream`
// Blob only after the exact byte count and SHA-256 match the metadata. For
// format 4 the blob is read from its HMAC-derived physical path and opened at
// its native logical path (AAD) before hashing; the passphrase and data key are
// never returned, persisted, cached or logged.
//
// Conditional upload creates only the content-addressed blob (never a journal
// or attachment metadata record) using `If-None-Match: *`, then requires an
// exact readback. Format-4 wire bodies are sealed at the logical path before
// sending to the HMAC physical path. A 412 collision is accepted only after
// authenticated readback proves the existing content is the same plaintext;
// different plaintext/ciphertext is a byte conflict and is never overwritten.
// A lost PUT response is `pending` and is resolved by retrying the same
// conditional create.
const MAX_VAULT_BYTES = 512;
// Browser copies are bounded by WebCrypto's whole-buffer subtle.digest() and
// IndexedDB structured clones. Keep the browser-only attachment cap well below
// the server/native 512 MiB limit and serialize large attachment work across
// tabs in app.js so concurrent downloads cannot multiply this buffer.
export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const SEAL_OVERHEAD = 23; // LSE1 + 19-byte prefix
const SEAL_CHUNK = 64 * 1024;
const SEAL_TAG = 16;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const BLOB_PATH_RE = /^lists\/blobs\/([0-9a-f]{2})\/([0-9a-f]{64})$/;
const utf8 = new TextEncoder();
const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const sealedWireLength = (plain) => SEAL_OVERHEAD + plain
  + Math.max(1, Math.ceil(plain / SEAL_CHUNK)) * SEAL_TAG;
const validPassphrase = (value) => typeof value === "string" && value.length > 0
  && !/[\uD800-\uDFFF]/u.test(value);

class WebdavAttachmentError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "WebdavAttachmentError";
    this.reason = reason;
    this.status = details.status ?? null;
    this.causeName = details.causeName ?? null;
    this.preSend = details.preSend === true;
    this.pending = details.pending === true;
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

function uploadOutcome(overrides = {}) {
  return {
    state: "failed",
    reason: null,
    wrote: false,
    httpStatus: null,
    path: null,
    physicalPath: null,
    readback: false,
    verifiedBytes: 0,
    causeName: null,
    ...overrides,
  };
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

const bytesEqual = (left, right) => {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
};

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
  if (value.format !== 2 && value.format !== 4) throw stop("unsupported-vault");
  if (typeof value.vault !== "string" || !value.vault || value.vault.length > 128
    || CONTROL_RE.test(value.vault)) throw stop("malformed-vault");
  if (value.format === 4) {
    for (const field of ["salt", "nonce", "key"]) {
      if (typeof value[field] !== "string" || !value[field]) throw stop("malformed-vault");
    }
  }
  return { bytes, id: value.vault, format: value.format, header: value };
}

function validatePassphraseForFormat4(input) {
  if (input === undefined || input === null || input === "") throw stop("encrypted-vault");
  if (!validPassphrase(input)) throw stop("invalid-passphrase");
  return input;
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

const blobPathFor = (sha256) => `lists/blobs/${sha256.slice(0, 2)}/${sha256}`;

function validateBlobTarget(base, path) {
  if (typeof path !== "string") throw stop("invalid-path", { causeName: "type" });
  const match = BLOB_PATH_RE.exec(path);
  if (!match) throw stop("invalid-path", { causeName: "shape" });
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

// webdav-seal.mjs boundary: the codec exports unlockSealedVault(passphrase,
// vaultId, wrapped) returning an ephemeral context with open(path, bytes,
// { maxPlainBytes }), seal(path, bytes), physicalPath(path), blobName(sha256)
// and sealedLength. Accept the originally assumed unlockVault(header,
// passphrase) shape as well and normalise to one small handle; nothing from
// the handle is stored or returned.
async function unlockEncryptedVault(header, passphrase) {
  let seal;
  try { seal = await import("./webdav-seal.mjs"); }
  catch { throw stop("unlock-failed"); }
  if (typeof seal.unlockSealedVault !== "function" && typeof seal.unlockVault !== "function") {
    throw stop("unlock-failed");
  }
  let handle;
  const wrapped = { salt: header.salt, nonce: header.nonce, key: header.key };
  try {
    handle = typeof seal.unlockSealedVault === "function"
      ? await seal.unlockSealedVault(passphrase, header.vault, wrapped)
      : await seal.unlockVault(header, passphrase);
  } catch (error) {
    const code = error?.code;
    if (code === "wrong-passphrase") throw stop("wrong-passphrase");
    if (code === "vault-unreadable" || code === "malformed-vault") throw stop("malformed-vault");
    if (code === "passphrase-required") throw stop("passphrase-required");
    if (code === "invalid-input" && /Web Crypto/i.test(error?.message ?? "")) {
      throw stop("crypto-unavailable");
    }
    throw stop("unlock-failed");
  }
  const physicalFn = typeof handle?.physical === "function" ? handle.physical : handle?.physicalPath;
  if (!handle || typeof handle.open !== "function" || typeof physicalFn !== "function") {
    throw stop("unlock-failed");
  }
  return {
    open: handle.open.bind(handle),
    ...(typeof handle.seal === "function" ? { seal: handle.seal.bind(handle) } : {}),
    physical: physicalFn.bind(handle),
    ...(typeof handle.blobName === "function" ? { blobName: handle.blobName.bind(handle) } : {}),
    ...(typeof handle.sealedLength === "function" ? { sealedLength: handle.sealedLength.bind(handle) } : {}),
  };
}

async function hmacPhysicalPath(context, logicalPath, sha256) {
  if (typeof context.blobName !== "function") throw stop("invalid-path", { causeName: "hmac" });
  let hidden;
  try { hidden = await context.blobName(sha256); }
  catch { throw stop("invalid-path", { causeName: "hmac" }); }
  if (typeof hidden !== "string" || !SHA256_RE.test(hidden) || hidden === sha256) {
    throw stop("invalid-path", { causeName: "hmac" });
  }
  let physical;
  try { physical = await context.physical(logicalPath); }
  catch { throw stop("invalid-path", { causeName: "hmac" }); }
  const expected = `lists/blobs/${hidden.slice(0, 2)}/${hidden}`;
  if (typeof physical !== "string" || physical !== expected) {
    throw stop("invalid-path", { causeName: "hmac" });
  }
  return physical;
}

const cancel = async (response) => {
  try { await response.body?.cancel(); } catch { /* already closed or locked */ }
};

async function request(url, { method = "GET", headers = {}, body } = {}, signal, handle) {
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
  if (!Number.isInteger(value.format)) return "malformed-vault";
  if (value.format === 4 && pinned.format !== 4) return "encrypted-vault";
  if (value.format !== 2 && value.format !== 4) return "unsupported-vault";
  if (typeof value.vault !== "string" || !value.vault || value.vault.length > 128
    || CONTROL_RE.test(value.vault)) return "malformed-vault";
  if (value.format === 4) {
    for (const field of ["salt", "nonce", "key"]) {
      if (typeof value[field] !== "string" || !value[field]) return "malformed-vault";
    }
  }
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
    return await request(url.href, {
      method: "GET", headers: auth ? { Authorization: auth } : {},
    }, signal, async (response, classify) => {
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

async function getBlob(target, auth, metadata, signal, seal, logicalPath, limit) {
  return request(target.url.href, {
    method: "GET", headers: auth ? { Authorization: auth } : {},
  }, signal, async (response, classify) => {
    const status = response.status;
    if (status === 401) { await cancel(response); throw stop("unauthorized", { status }); }
    if (status === 403) { await cancel(response); throw stop("forbidden", { status }); }
    if (status === 404) { await cancel(response); throw stop("missing", { status }); }
    if (status !== 200) { await cancel(response); throw stop("http-status", { status }); }
    if (!seal) return readExactBlob(response, metadata.size, classify);
    const wire = await readExactBlob(response, sealedWireLength(metadata.size), classify);
    let plain;
    try {
      plain = await seal.open(logicalPath, wire, { maxPlainBytes: limit });
    } catch (error) {
      if (error?.code === "too-large") throw stop("oversized", { status });
      throw stop("authentication-failed", { status, causeName: error?.name });
    }
    if (!(plain instanceof Uint8Array)) throw stop("authentication-failed", { status });
    if (plain.byteLength !== metadata.size) throw stop("corrupt", { status });
    return plain;
  });
}

// Download one existing attachment blob from a pinned plaintext format-2 or
// encrypted format-4 vault.
// `options` accepts `endpoint`, `vaultHeader` (exact pinned bytes or text),
// `metadata`/`attachment` ({sha256, size, ...}) or top-level `sha256`/`size`,
// optional `username`/`password` (kept only in this call's Authorization
// header), optional `passphrase` (required for format 4, ephemeral), optional
// `signal`, and optional lower `maxBytes` (capped at the documented 32 MiB
// browser attachment limit).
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
    const logicalPath = blobPathFor(metadata.sha256);
    path = logicalPath;
    const auth = authHeader(input.username, input.password);
    const signal = input.signal;
    if (signal?.aborted) throw stop("aborted", { preSend: true });

    let seal = null;
    let targetPath = logicalPath;
    if (pinned.format === 4) {
      const passphrase = validatePassphraseForFormat4(input.passphrase);
      seal = await unlockEncryptedVault(pinned.header, passphrase);
      targetPath = await hmacPhysicalPath(seal, logicalPath, metadata.sha256);
      if (signal?.aborted) throw stop("aborted");
    }
    const target = validateBlobTarget(base, targetPath);

    await verifyVault(base, auth, pinned, signal);
    const bytes = await getBlob(target, auth, metadata, signal, seal, logicalPath, limit);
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

async function putConditional(url, auth, bytes, signal) {
  const headers = { "Content-Type": "application/octet-stream", "If-None-Match": "*" };
  if (auth) headers.Authorization = auth;
  try {
    return await request(url.href, { method: "PUT", headers, body: bytes }, signal, async (response) => {
      const status = response.status;
      await cancel(response);
      if (status === 401) throw stop("unauthorized", { status });
      if (status === 403) throw stop("forbidden", { status });
      if (status === 404 || status === 409) throw stop("collection-missing", { status });
      if (status !== 201 && status !== 412) throw stop("http-status", { status });
      return status;
    });
  } catch (error) {
    if (error instanceof WebdavAttachmentError) {
      if (error.reason === "network-or-cors") {
        throw stop("lost-response", { causeName: error.causeName, pending: true });
      }
      if (error.reason === "timeout") {
        throw stop("timeout", { causeName: error.causeName, pending: true });
      }
      if (error.reason === "aborted") {
        if (error.preSend) throw error;
        throw stop("aborted", { causeName: error.causeName, pending: true });
      }
    }
    throw error;
  }
}

async function verifyUploadReadback(url, auth, expectedWire, signal, putStatus, sealed, expectedPlain, limit) {
  try {
    await request(url.href, {
      method: "GET", headers: auth ? { Authorization: auth } : {},
    }, signal, async (response, classify) => {
      const status = response.status;
      if (status === 401) { await cancel(response); throw stop("unauthorized", { status }); }
      if (status === 403) { await cancel(response); throw stop("forbidden", { status }); }
      if (status === 404) { await cancel(response); throw stop("readback-missing", { status }); }
      if (status !== 200) { await cancel(response); throw stop("readback-unreadable", { status }); }
      if (putStatus === 412) {
        // Existing content is accepted only when authenticated plaintext matches
        // exactly; a different blob at the same content address is a conflict.
        const read = await readBounded(response, expectedWire.byteLength, classify);
        if (read.tooLarge) throw stop("byte-conflict", { status: 200 });
        let plain = read.bytes;
        if (sealed) {
          try {
            plain = await sealed.open(sealed.logicalPath, read.bytes, { maxPlainBytes: limit });
          } catch {
            throw stop("byte-conflict", { status: 200 });
          }
          if (!(plain instanceof Uint8Array)) throw stop("byte-conflict", { status: 200 });
        }
        if (plain.byteLength !== expectedPlain.byteLength || !bytesEqual(plain, expectedPlain)) {
          throw stop("byte-conflict", { status: 200 });
        }
        return;
      }
      let read;
      try {
        read = await readExactBlob(response, expectedWire.byteLength, classify);
      } catch (error) {
        if (error instanceof WebdavAttachmentError
          && ["oversized", "truncated", "invalid-response"].includes(error.reason)) {
          throw stop("byte-conflict", { status: 200 });
        }
        throw error;
      }
      if (!bytesEqual(read, expectedWire)) throw stop("byte-conflict", { status: 200 });
    });
  } catch (error) {
    if (error instanceof WebdavAttachmentError) {
      if (error.reason === "network-or-cors") {
        throw stop("readback-unreadable", { causeName: error.causeName });
      }
      throw error;
    }
    throw stop("readback-unreadable", { causeName: error?.name });
  }
}

// Conditionally create one attachment content blob in a pinned format-2 or
// format-4 vault. `options` accepts the same endpoint, vaultHeader, credentials,
// signal, metadata forms and passphrase as downloadWebdavAttachment, plus
// `bytes` (the exact plaintext whose SHA-256 and size match the metadata).
// Only the content-addressed blob is written: no journal, attachment metadata
// record, list/task field or other remote object is appended. Returns:
//   state: "uploaded" | "pending" | "failed"
// "uploaded" means the conditional create committed exact bytes (201) or the
// existing content at the same logical path authenticated to the same
// plaintext (412), and a fresh exact readback plus an unchanged pinned vault
// header confirmed it. "pending" means a loss/abort after sending an ambiguous
// PUT; retry the same call. No secret, passphrase, data key or plaintext blob
// from a format-4 write appears in the result or in remote request paths.
export async function uploadWebdavAttachment(options = {}) {
  const input = isPlainObject(options) ? options : {};
  let path = null;
  let physicalPath = null;
  let putStatus = null;
  let wrote = false;
  let readbackMatched = false;
  let expectedLength = 0;
  try {
    const base = validateEndpoint(input.endpoint);
    const pinned = validatePinnedHeader(input.vaultHeader);
    const metadata = validateMetadata(input);
    const limit = validateLimit(input.maxBytes);
    if (metadata.size > limit) throw stop("oversized");
    const logicalPath = blobPathFor(metadata.sha256);
    path = logicalPath;
    const auth = authHeader(input.username, input.password);
    const signal = input.signal;
    if (signal?.aborted) throw stop("aborted", { preSend: true });

    if (!(input.bytes instanceof Uint8Array)) throw stop("invalid-bytes", { causeName: "type" });
    if (input.bytes.byteLength !== metadata.size) throw stop("invalid-bytes", { causeName: "size" });
    if (input.bytes.byteLength > limit) throw stop("oversized");
    // Freeze an immutable copy so the PUT body and readback compare cannot be
    // changed while the transport is awaiting responses.
    const expected = new Uint8Array(input.bytes);
    expectedLength = expected.byteLength;
    const digest = await sha256Hex(expected);
    if (signal?.aborted) throw stop("aborted");
    if (digest !== metadata.sha256) throw stop("hash-mismatch");

    let seal = null;
    let targetPath = logicalPath;
    let wire = expected;
    let sealed = null;
    if (pinned.format === 4) {
      const passphrase = validatePassphraseForFormat4(input.passphrase);
      seal = await unlockEncryptedVault(pinned.header, passphrase);
      if (typeof seal.seal !== "function") throw stop("unlock-failed");
      targetPath = await hmacPhysicalPath(seal, logicalPath, metadata.sha256);
      let sealedBytes;
      try { sealedBytes = await seal.seal(logicalPath, expected); }
      catch { throw stop("seal-failed"); }
      if (!(sealedBytes instanceof Uint8Array) || !sealedBytes.byteLength) {
        throw stop("seal-failed");
      }
      const expectedWireLength = typeof seal.sealedLength === "function"
        ? seal.sealedLength(metadata.size) : sealedWireLength(metadata.size);
      if (sealedBytes.byteLength !== sealedWireLength(metadata.size)
        || expectedWireLength !== sealedWireLength(metadata.size)) {
        throw stop("seal-failed");
      }
      if (signal?.aborted) throw stop("aborted");
      wire = new Uint8Array(sealedBytes);
      sealed = { open: seal.open, logicalPath };
    }
    physicalPath = targetPath;
    const target = validateBlobTarget(base, targetPath);

    await verifyVault(base, auth, pinned, signal);
    putStatus = await putConditional(target.url, auth, wire, signal);
    wrote = putStatus === 201;
    await verifyUploadReadback(target.url, auth, wire, signal, putStatus, sealed, expected, limit);
    readbackMatched = true;
    await verifyVault(base, auth, pinned, signal);
    return uploadOutcome({
      state: "uploaded", reason: null, wrote, httpStatus: putStatus, path, physicalPath,
      readback: true, verifiedBytes: expectedLength,
    });
  } catch (error) {
    if (error instanceof WebdavAttachmentError) {
      if (error.pending) {
        return uploadOutcome({
          state: "pending", reason: error.reason, wrote: null, httpStatus: null,
          path, physicalPath, readback: false, verifiedBytes: 0, causeName: error.causeName,
        });
      }
      return uploadOutcome({
        state: "failed", reason: error.reason, wrote, httpStatus: putStatus ?? error.status,
        path, physicalPath, readback: readbackMatched,
        verifiedBytes: readbackMatched ? expectedLength : 0, causeName: error.causeName,
      });
    }
    return uploadOutcome({
      state: "failed", reason: "internal-error", wrote,
      httpStatus: putStatus ?? null, path, physicalPath, readback: readbackMatched,
      verifiedBytes: readbackMatched ? expectedLength : 0,
      causeName: typeof error?.name === "string" ? error.name : null,
    });
  }
}

export const readWebdavAttachment = downloadWebdavAttachment;
export const fetchWebdavAttachment = downloadWebdavAttachment;
export const putWebdavAttachment = uploadWebdavAttachment;
export const conditionalUploadWebdavAttachment = uploadWebdavAttachment;
