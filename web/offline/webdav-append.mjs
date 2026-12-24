// Bounded packed-append transport for an existing Lists format-2 plaintext or
// format-4 encrypted vault.
//
// The caller has already bound one list to the vault, committed the edit, clock
// and immutable pending batch durably, and supplies the exact staged path and
// bytes. This module performs one conditional create and returns a receipt only
// after an exact fresh byte readback and an unchanged pinned vault header.
//
// It does not read or write IndexedDB, build batches, retry, initialize folders,
// compact, migrate or claim that the vault check and append are atomic on an
// ordinary WebDAV server. For format 4 the staged plaintext is sealed at the
// logical log path before sending and a 412 readback is authenticated and
// opened at that path before it can count as the same batch.
const MAX_VAULT_BYTES = 512;
const MAX_BATCH_BYTES = 1024 * 1024;
const MAX_READBACK_BYTES = MAX_BATCH_BYTES + 4096;
const SEALED_OVERHEAD = 23;
const SEALED_CHUNK = 64 * 1024;
const SEALED_TAG = 16;
const sealedWireLength = (plain) => plain === 0 ? SEALED_OVERHEAD + SEALED_TAG
  : SEALED_OVERHEAD + plain + Math.ceil(plain / SEALED_CHUNK) * SEALED_TAG;
const validPassphrase = (value) => typeof value === "string" && value.length > 0 && !/[\uD800-\uDFFF]/u.test(value);
const REQUEST_TIMEOUT_MS = 15000;
const LOG_PATH = /^lists\/log\/([0-9a-f]{12})-(\d{10})\.jsonl$/;
const utf8 = new TextEncoder();
const utf8Fatal = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class AppendError extends Error {
  constructor(reason, details = {}) {
    super(reason);
    this.name = "WebdavAppendError";
    this.reason = reason;
    this.status = details.status ?? null;
    this.causeName = details.causeName ?? null;
    this.preSend = details.preSend === true;
    this.pending = details.pending === true;
  }
}
const stop = (reason, details) => new AppendError(reason, details);

function outcome(overrides = {}) {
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

const bytesEqual = (a, b) => {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) if (a[i] !== b[i]) return false;
  return true;
};

const isLoopback = (hostname) => {
  const host = hostname.toLowerCase();
  if (["localhost", "[::1]", "::1"].includes(host)) return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return Boolean(match) && match.slice(1).every((part) => Number(part) <= 255);
};

function validateEndpoint(input) {
  if (typeof input !== "string" || !input.trim()) {
    throw stop("invalid-endpoint", { causeName: "missing" });
  }
  const text = input.trim();
  let url;
  try { url = new URL(text); } catch { throw stop("invalid-endpoint", { causeName: "malformed" }); }
  if (url.username || url.password || /^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(text)) {
    throw stop("invalid-endpoint", { causeName: "userinfo" });
  }
  if (url.search || url.hash || url.href.includes("?") || url.href.includes("#")) {
    throw stop("invalid-endpoint", { causeName: "query-or-fragment" });
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    throw stop("invalid-endpoint", { causeName: "transport" });
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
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
  if (!value || typeof value !== "object" || Array.isArray(value) || !Number.isInteger(value.format)) {
    throw stop("malformed-vault");
  }
  if (value.format !== 2 && value.format !== 4) throw stop("unsupported-vault");
  if (typeof value.vault !== "string" || !value.vault || value.vault.length > 128
    || /[\u0000-\u001f\u007f]/.test(value.vault)) throw stop("malformed-vault");
  return { bytes, id: value.vault, format: value.format, header: value };
}
async function unlockEncryptedVault(header, passphrase) {
  try {
    const { unlockSealedVault } = await import("./webdav-seal.mjs");
    return await unlockSealedVault(passphrase, header.vault, header);
  } catch (error) {
    const code = error?.code;
    if (code === "wrong-passphrase") throw stop("wrong-passphrase");
    if (code === "vault-unreadable") throw stop("malformed-vault");
    if (code === "invalid-input" && /Web Crypto/i.test(error?.message ?? "")) throw stop("crypto-unavailable");
    throw stop("unlock-failed");
  }
}
function validateTarget(base, path) {
  if (typeof path !== "string") throw stop("invalid-path", { causeName: "type" });
  const match = LOG_PATH.exec(path);
  if (!match) throw stop("invalid-path", { causeName: "shape" });
  const seq = Number(match[2]);
  if (!Number.isSafeInteger(seq) || seq < 1) throw stop("invalid-path", { causeName: "sequence" });
  let url;
  try { url = new URL(path, base); } catch { throw stop("invalid-path", { causeName: "url" }); }
  if (url.origin !== base.origin || url.pathname !== base.pathname + path
    || url.username || url.password || url.search || url.hash
    || url.href.includes("?") || url.href.includes("#")) {
    throw stop("invalid-path", { causeName: "origin-or-query" });
  }
  return { path, url };
}

function validateBytes(input) {
  if (!(input instanceof Uint8Array)) throw stop("invalid-bytes", { causeName: "type" });
  if (!input.byteLength) throw stop("invalid-bytes", { causeName: "empty" });
  if (input.byteLength > MAX_BATCH_BYTES) throw stop("request-too-large", { causeName: "body" });
  // Freeze an immutable copy so the PUT body and the readback comparison cannot
  // be changed by another callback while the transport is awaiting responses.
  return new Uint8Array(input);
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

async function request(url, { method, headers, body }, signal, handle) {
  if (signal?.aborted) throw stop("aborted", { preSend: true });
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS);
  const classify = (error) => {
    if (error instanceof AppendError) return error;
    if (signal?.aborted) return stop("aborted", { causeName: error?.name });
    if (timedOut) return stop("timeout", { causeName: error?.name });
    return stop("network-or-cors", { causeName: error?.name });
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

async function readBounded(response, limit, classify) {
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader);
    if (Number.isFinite(declared) && declared > limit) {
      await cancel(response);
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

async function exactReadback(response, expected, classify) {
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader !== null) {
    const declared = Number(declaredHeader);
    if (Number.isFinite(declared) && declared !== expected.byteLength) {
      await cancel(response);
      return false;
    }
  }
  if (!response.body) {
    let bytes;
    try { bytes = new Uint8Array(await response.arrayBuffer()); }
    catch (error) { throw classify(error); }
    return bytesEqual(bytes, expected);
  }
  const reader = response.body.getReader();
  let offset = 0;
  try {
    for (;;) {
      const step = await reader.read().catch((error) => { throw classify(error); });
      if (step.done) break;
      const chunk = step.value;
      if (offset + chunk.byteLength > expected.byteLength) {
        try { await reader.cancel(); } catch { /* closed */ }
        return false;
      }
      for (let i = 0; i < chunk.byteLength; i += 1) {
        if (chunk[i] !== expected[offset + i]) {
          try { await reader.cancel(); } catch { /* closed */ }
          return false;
        }
      }
      offset += chunk.byteLength;
    }
  } finally {
    try { reader.releaseLock(); } catch { /* released */ }
  }
  return offset === expected.byteLength;
}

function vaultFailure(actual, pinned) {
  if (bytesEqual(actual, pinned.bytes)) return null;
  let text;
  try { text = utf8Fatal.decode(actual); } catch { return "malformed-vault"; }
  let value;
  try { value = JSON.parse(text); } catch { return "malformed-vault"; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return "malformed-vault";
  if (!Number.isInteger(value.format)) return "malformed-vault";
  if (value.format === 4 && pinned.format !== 4) return "encrypted-vault";
  if (value.format !== 2 && value.format !== 4) return "unsupported-vault";
  if (typeof value.vault !== "string" || !value.vault || value.vault.length > 128
    || /[\u0000-\u001f\u007f]/.test(value.vault)) return "malformed-vault";
  // A format-4 pin never accepts a plaintext format-2 header as equivalent.
  if (value.vault !== pinned.id) return "wrong-vault";
  return "vault-changed";
}

async function readVaultBytes(base, auth, signal) {
  const url = new URL("lists/vault.json", base);
  if (url.origin !== base.origin || url.pathname !== `${base.pathname}lists/vault.json`
    || url.username || url.password || url.search || url.hash) {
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
    if (error instanceof AppendError) {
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

async function putConditional(url, auth, bytes, signal) {
  const headers = { "Content-Type": "application/octet-stream", "If-None-Match": "*" };
  if (auth) headers.Authorization = auth;
  try {
    return await request(url.href, { method: "PUT", headers, body: bytes }, signal, async (response) => {
      const status = response.status;
      await cancel(response);
      if (status === 401) throw stop("unauthorized", { status });
      if (status === 403) throw stop("forbidden", { status });
      if (status === 404) throw stop("collection-missing", { status });
      if (status !== 201 && status !== 412) throw stop("http-status", { status });
      return status;
    });
  } catch (error) {
    if (error instanceof AppendError) {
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

async function verifyReadback(url, auth, expectedWire, signal, sealed, putStatus) {
  try {
    await request(url.href, {
      method: "GET", headers: auth ? { Authorization: auth } : {},
    }, signal, async (response, classify) => {
      if (response.status === 401) { await cancel(response); throw stop("unauthorized", { status: 401 }); }
      if (response.status === 403) { await cancel(response); throw stop("forbidden", { status: 403 }); }
      if (response.status === 404) { await cancel(response); throw stop("readback-missing", { status: 404 }); }
      if (response.status !== 200) {
        await cancel(response);
        throw stop("readback-unreadable", { status: response.status });
      }
      if (sealed && putStatus === 412) {
        // An existing sealed object is never trusted by bytes or length alone:
        // open it at the logical path under the unlocked key and compare plaintext.
        const read = await readBounded(response, MAX_READBACK_BYTES, classify);
        if (read.tooLarge) throw stop("byte-conflict", { status: 200 });
        let opened;
        try { opened = await sealed.open(sealed.path, read.bytes); } catch { throw stop("byte-conflict", { status: 200 }); }
        if (!(opened instanceof Uint8Array) || !bytesEqual(opened, sealed.plain)) {
          throw stop("byte-conflict", { status: 200 });
        }
        return;
      }
      if (!await exactReadback(response, expectedWire, classify)) {
        throw stop("byte-conflict", { status: 200 });
      }
    });
  } catch (error) {
    if (error instanceof AppendError) {
      if (error.reason === "network-or-cors") {
        throw stop("readback-unreadable", { causeName: error.causeName });
      }
      throw error;
    }
    throw stop("readback-unreadable", { causeName: error?.name });
  }
}

// Send one already-staged packed log batch to an existing plaintext format-2
// vault. `vaultHeader` is the exact pinned `lists/vault.json` bytes or text;
// `path` is the exact `lists/log/<device>-<seq>.jsonl` path; `bytes` is the exact
// staged batch. Returns a plain result object:
//   state: "acked" | "pending" | "failed"
// `acked` is returned only after a conditional create (201/412) plus an exact
// fresh byte readback and a second exact pinned-header check. A lost PUT
// response is ambiguous (`pending`, `wrote: null`) and is resolved by the
// caller retrying the same conditional create. Incompatible/changed/denied or
// unreadable vaults and readbacks are strong `failed` results, never receipts.
export async function appendWebdavBatch(options = {}) {
  const input = options && typeof options === "object" ? options : {};
  let path = null;
  let putStatus = null;
  let wrote = false;
  let readbackMatched = false;
  let expectedLength = 0;
  try {
    const base = validateEndpoint(input.endpoint);
    const pinned = validatePinnedHeader(input.vaultHeader);
    const target = validateTarget(base, input.path);
    path = target.path;
    const auth = authHeader(input.username, input.password);
    const expected = validateBytes(input.bytes);
    expectedLength = expected.byteLength;
    const signal = input.signal;
    if (signal?.aborted) throw stop("aborted", { preSend: true });

    let seal = null;
    if (pinned.format === 4) {
      if (input.passphrase === undefined || input.passphrase === null || input.passphrase === "") {
        throw stop("encrypted-vault");
      }
      if (!validPassphrase(input.passphrase)) throw stop("invalid-passphrase");
      if (!["salt", "nonce", "key"].every((field) =>
        typeof pinned.header[field] === "string" && pinned.header[field].length > 0)) {
        throw stop("malformed-vault");
      }
      seal = await unlockEncryptedVault(pinned.header, input.passphrase);
    }
    let wire = expected;
    let sealed = null;
    if (seal) {
      let physical;
      try { physical = await seal.physicalPath(target.path); } catch { throw stop("invalid-path"); }
      // Native log files keep their logical names under encryption; anything
      // else would desynchronise the guarded path and the readback check.
      if (physical !== target.path) throw stop("invalid-path");
      let sealedBytes;
      try { sealedBytes = await seal.seal(target.path, expected); } catch { throw stop("seal-failed"); }
      if (!(sealedBytes instanceof Uint8Array) || !sealedBytes.byteLength
        || sealedBytes.byteLength > sealedWireLength(MAX_BATCH_BYTES)) throw stop("seal-failed");
      wire = new Uint8Array(sealedBytes);
      sealed = { open: seal.open.bind(seal), path: target.path, plain: expected };
    }

    await verifyVault(base, auth, pinned, signal);
    putStatus = await putConditional(target.url, auth, wire, signal);
    wrote = putStatus === 201;
    await verifyReadback(target.url, auth, wire, signal, sealed, putStatus);
    readbackMatched = true;
    await verifyVault(base, auth, pinned, signal);
    return outcome({
      state: "acked", reason: null, wrote, httpStatus: putStatus, path,
      readback: true, verifiedBytes: expected.byteLength,
    });
  } catch (error) {
    if (error instanceof AppendError) {
      if (error.pending) {
        return outcome({
          state: "pending", reason: error.reason, wrote: null, httpStatus: null,
          path, readback: false, verifiedBytes: 0, causeName: error.causeName,
        });
      }
      return outcome({
        state: "failed", reason: error.reason, wrote, httpStatus: putStatus ?? error.status,
        path, readback: readbackMatched, verifiedBytes: readbackMatched ? expectedLength : 0,
        causeName: error.causeName,
      });
    }
    return outcome({
      reason: "internal-error", path, wrote,
      httpStatus: putStatus ?? null, readback: readbackMatched,
      verifiedBytes: readbackMatched ? expectedLength : 0,
      causeName: typeof error?.name === "string" ? error.name : null,
    });
  }
}
