// Bounded browser codec for Lists format-4 encrypted storage (S54–S55 / WW8–WW9).
// Wire format matches core/src/sync/seal.rs: Argon2id 64 MiB/3/1 + XChaCha20-Poly1305
// wrapping of a 32-byte data key, then authenticated LSE1 chunks of 64 KiB under
// the logical path. Uses Web Crypto for CSPRNG/HMAC-SHA256 and pinned local Noble
// builds for Argon2id and XChaCha20-Poly1305. Never persists or logs secrets.
import { xchacha20poly1305 } from "./vendor/noble/ciphers-2.5.0.mjs";
import { argon2idAsync } from "./vendor/noble/hashes-2.5.1.mjs";

export const SEAL_FORMAT = 4;
export const SEAL_CHUNK_BYTES = 64 * 1024;
export const SEAL_HEADER_BYTES = 4 + 19;
export const SEAL_TAG_BYTES = 16;
export const SEAL_PREFIX_BYTES = 19;
export const SEAL_SALT_BYTES = 16;
export const SEAL_DATA_KEY_BYTES = 32;

const KDF_MEMORY_KIB = 64 * 1024;
const KDF_PASSES = 3;
const KDF_LANES = 1;
const KDF_MAXMEM = KDF_MEMORY_KIB * 1024;
const MAGIC = Uint8Array.of(0x4c, 0x53, 0x45, 0x31);
const MAX_COUNTER = 0xffffffff;
const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const FINGERPRINT_DOMAIN = "lists browser header pin v1";
const FINGERPRINT_KEY_LABEL = "lists browser session pin";
const UTF8 = new TextEncoder();

export class WebdavSealError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "WebdavSealError";
    this.code = code;
  }
}

const fail = (code, message) => new WebdavSealError(code, message);

function isWellFormed(value) {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function textOf(value, name) {
  if (typeof value !== "string") throw fail("invalid-input", `${name} must be a string`);
  if (!isWellFormed(value)) throw fail("invalid-input", `${name} must be well-formed Unicode`);
  return value;
}

function bytesOf(value, name) {
  if (!(value instanceof Uint8Array)) throw fail("invalid-input", `${name} must be a Uint8Array`);
  return value;
}

function copyDataKey(value) {
  const bytes = bytesOf(value, "dataKey");
  if (bytes.byteLength !== SEAL_DATA_KEY_BYTES) {
    throw fail("invalid-input", "data key must be 32 bytes");
  }
  return new Uint8Array(bytes);
}

function platformCrypto() {
  const value = globalThis.crypto;
  if (!value || typeof value.getRandomValues !== "function" || !value.subtle) {
    throw fail("invalid-input", "Web Crypto is unavailable");
  }
  return value;
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  platformCrypto().getRandomValues(bytes);
  return bytes;
}

function base64Encode(bytes) {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary);
}

function base64DecodeStrict(text, code) {
  if (typeof text !== "string" || !B64.test(text)) {
    throw fail(code, "vault.json in the storage is not readable");
  }
  let binary;
  try {
    binary = atob(text);
  } catch {
    throw fail(code, "vault.json in the storage is not readable");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  if (base64Encode(bytes) !== text) {
    throw fail(code, "vault.json in the storage is not readable");
  }
  return bytes;
}

function toHex(bytes) {
  let out = "";
  for (let index = 0; index < bytes.length; index += 1) {
    out += bytes[index].toString(16).padStart(2, "0");
  }
  return out;
}

export function sealedLength(plainBytes) {
  if (!Number.isSafeInteger(plainBytes) || plainBytes < 0) {
    throw fail("invalid-input", "plain byte count must be a non-negative safe integer");
  }
  const chunks = Math.max(1, Math.ceil(plainBytes / SEAL_CHUNK_BYTES));
  if (chunks > MAX_COUNTER) throw fail("invalid-input", "the file has too many chunks");
  const total = SEAL_HEADER_BYTES + plainBytes + chunks * SEAL_TAG_BYTES;
  if (!Number.isSafeInteger(total)) throw fail("invalid-input", "sealed byte count is too large");
  return total;
}

function wrapAad(vaultId) {
  return UTF8.encode(`lists vault ${vaultId}`);
}

async function deriveKek(passphrase, salt) {
  const password = UTF8.encode(passphrase);
  try {
    return await argon2idAsync(password, salt, {
      t: KDF_PASSES,
      m: KDF_MEMORY_KIB,
      p: KDF_LANES,
      dkLen: SEAL_DATA_KEY_BYTES,
      version: 0x13,
      maxmem: KDF_MAXMEM,
    });
  } catch {
    throw fail("key-derivation-failed", "the key could not be derived");
  } finally {
    password.fill(0);
  }
}

function normalizeWrapped(wrapped, requireCiphertext = false) {
  if (!wrapped || typeof wrapped !== "object" || Array.isArray(wrapped)) {
    throw fail("vault-unreadable", "vault.json in the storage is not readable");
  }
  const { salt, nonce, key } = wrapped;
  if (typeof salt !== "string" || typeof nonce !== "string" || typeof key !== "string") {
    throw fail("vault-unreadable", "vault.json in the storage is not readable");
  }
  const saltBytes = base64DecodeStrict(salt, "vault-unreadable");
  const nonceBytes = base64DecodeStrict(nonce, "vault-unreadable");
  const keyBytes = base64DecodeStrict(key, "vault-unreadable");
  if (saltBytes.byteLength < 8) {
    throw fail("vault-unreadable", "vault.json in the storage is not readable");
  }
  if (nonceBytes.byteLength !== 24) {
    throw fail("vault-unreadable", "vault.json in the storage is not readable");
  }
  if (requireCiphertext && keyBytes.byteLength !== 48) {
    throw fail("vault-unreadable", "vault.json in the storage is not readable");
  }
  return { salt, nonce, key, saltBytes, nonceBytes, keyBytes };
}

function wrappedView(wrapped) {
  return Object.freeze({ salt: wrapped.salt, nonce: wrapped.nonce, key: wrapped.key });
}

export function generateDataKey() {
  return randomBytes(SEAL_DATA_KEY_BYTES);
}

export async function wrapDataKey(passphrase, vaultId, dataKey) {
  const pass = textOf(passphrase, "passphrase");
  const vault = textOf(vaultId, "vaultId");
  const key = copyDataKey(dataKey);
  const salt = randomBytes(SEAL_SALT_BYTES);
  const nonce = randomBytes(24);
  try {
    const kek = await deriveKek(pass, salt);
    try {
      const sealed = xchacha20poly1305(kek, nonce, wrapAad(vault)).encrypt(key);
      return {
        salt: base64Encode(salt),
        nonce: base64Encode(nonce),
        key: base64Encode(sealed),
      };
    } finally {
      kek.fill(0);
    }
  } finally {
    key.fill(0);
  }
}

export async function unlockDataKey(passphrase, vaultId, wrapped) {
  const pass = textOf(passphrase, "passphrase");
  const vault = textOf(vaultId, "vaultId");
  const norm = normalizeWrapped(wrapped);
  if (norm.keyBytes.byteLength !== 48) return null;
  const kek = await deriveKek(pass, norm.saltBytes);
  try {
    let opened;
    try {
      opened = xchacha20poly1305(kek, norm.nonceBytes, wrapAad(vault)).decrypt(norm.keyBytes);
    } catch {
      return null;
    }
    if (opened.byteLength !== SEAL_DATA_KEY_BYTES) {
      opened.fill(0);
      return null;
    }
    return opened;
  } finally {
    kek.fill(0);
  }
}

export async function rewrapDataKey(currentPassphrase, nextPassphrase, vaultId, wrapped) {
  const current = textOf(currentPassphrase, "currentPassphrase");
  const next = textOf(nextPassphrase, "nextPassphrase");
  const vault = textOf(vaultId, "vaultId");
  const dataKey = await unlockDataKey(current, vault, wrapped);
  if (!dataKey) throw fail("wrong-passphrase", "the passphrase does not open the storage");
  try {
    const wrappedNext = await wrapDataKey(next, vault, dataKey);
    return { dataKey: new Uint8Array(dataKey), wrapped: wrappedNext };
  } finally {
    dataKey.fill(0);
  }
}

async function deriveMaterial(dataKey) {
  const subtle = platformCrypto().subtle;
  const baseKey = await subtle.importKey(
    "raw",
    dataKey,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sign = async (message) => new Uint8Array(await subtle.sign("HMAC", baseKey, message));
  const fileKey = await sign(UTF8.encode("lists file"));
  const nameKeyRaw = await sign(UTF8.encode("lists blob name"));
  const nameKey = await subtle.importKey(
    "raw",
    nameKeyRaw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  nameKeyRaw.fill(0);
  const pinKeyRaw = await sign(UTF8.encode(FINGERPRINT_KEY_LABEL));
  const pinKey = await subtle.importKey(
    "raw",
    pinKeyRaw,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  pinKeyRaw.fill(0);
  return { fileKey, nameKey, pinKey };
}

async function hmacHex(key, message) {
  const digest = new Uint8Array(await platformCrypto().subtle.sign("HMAC", key, message));
  return toHex(digest);
}

// Session header identity pin: HMAC under a domain-separated subkey over the
// public format/vault/wrapped fields. Stable for comparison; not replay proof,
// and the persisted value contains no reversible key material.
async function headerFingerprint(pinKey, vaultId, wrapped) {
  const message = UTF8.encode(JSON.stringify([
    FINGERPRINT_DOMAIN,
    SEAL_FORMAT,
    vaultId,
    wrapped.salt,
    wrapped.nonce,
    wrapped.key,
  ]));
  return hmacHex(pinKey, message);
}

function chunkNonce(prefix, counter, last) {
  const nonce = new Uint8Array(24);
  nonce.set(prefix, 0);
  new DataView(nonce.buffer).setUint32(SEAL_PREFIX_BYTES, counter, false);
  nonce[23] = last ? 1 : 0;
  return nonce;
}

function buildKeyApi(material) {
  const { fileKey, nameKey } = material;

  const seal = (path, data) => {
    const logical = textOf(path, "path");
    const plain = bytesOf(data, "data");
    const length = sealedLength(plain.byteLength);
    const prefix = randomBytes(SEAL_PREFIX_BYTES);
    const aad = UTF8.encode(logical);
    const out = new Uint8Array(length);
    out.set(MAGIC, 0);
    out.set(prefix, MAGIC.length);
    const chunks = Math.max(1, Math.ceil(plain.byteLength / SEAL_CHUNK_BYTES));
    let offset = SEAL_HEADER_BYTES;
    for (let index = 0; index < chunks; index += 1) {
      const start = index * SEAL_CHUNK_BYTES;
      const end = Math.min(plain.byteLength, start + SEAL_CHUNK_BYTES);
      const last = index === chunks - 1;
      const sealedChunk = xchacha20poly1305(
        fileKey,
        chunkNonce(prefix, index, last),
        aad,
      ).encrypt(plain.subarray(start, end));
      out.set(sealedChunk, offset);
      offset += sealedChunk.byteLength;
    }
    if (offset !== length) throw fail("invalid-input", "sealed length does not match");
    return out;
  };

  const open = (path, sealed, options = {}) => {
    const logical = textOf(path, "path");
    const input = bytesOf(sealed, "sealed");
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw fail("invalid-input", "options must be an object");
    }
    const { maxPlainBytes = 0 } = options;
    if (!Number.isSafeInteger(maxPlainBytes) || maxPlainBytes < 0) {
      throw fail("invalid-input", "maxPlainBytes must be a non-negative safe integer");
    }
    if (input.byteLength < SEAL_HEADER_BYTES + SEAL_TAG_BYTES) return null;
    if (
      input[0] !== MAGIC[0] || input[1] !== MAGIC[1]
      || input[2] !== MAGIC[2] || input[3] !== MAGIC[3]
    ) return null;
    const prefix = input.subarray(MAGIC.length, SEAL_HEADER_BYTES);
    const payload = input.byteLength - SEAL_HEADER_BYTES;
    const chunkBytes = SEAL_CHUNK_BYTES + SEAL_TAG_BYTES;
    const chunks = Math.ceil(payload / chunkBytes);
    if (chunks > MAX_COUNTER) return null;
    const aad = UTF8.encode(logical);
    const pieces = [];
    let total = 0;
    let offset = SEAL_HEADER_BYTES;
    const wipe = () => {
      for (const piece of pieces) piece.fill(0);
    };
    for (let index = 0; index < chunks; index += 1) {
      const last = index === chunks - 1;
      const length = last ? payload - (chunks - 1) * chunkBytes : chunkBytes;
      if (length < SEAL_TAG_BYTES) {
        wipe();
        return null;
      }
      let plain;
      try {
        plain = xchacha20poly1305(
          fileKey,
          chunkNonce(prefix, index, last),
          aad,
        ).decrypt(input.subarray(offset, offset + length));
      } catch {
        wipe();
        return null;
      }
      offset += length;
      total += plain.byteLength;
      if (maxPlainBytes !== 0 && total > maxPlainBytes) {
        plain.fill(0);
        wipe();
        throw fail("too-large", "the content is too large");
      }
      pieces.push(plain);
    }
    const out = new Uint8Array(total);
    let at = 0;
    for (const piece of pieces) {
      out.set(piece, at);
      at += piece.byteLength;
      piece.fill(0);
    }
    return out;
  };

  const blobName = async (sha256) => {
    const name = textOf(sha256, "sha256");
    if (!SHA256_HEX.test(name)) {
      throw fail("invalid-input", "blob name must be a lowercase SHA-256 hex string");
    }
    return hmacHex(nameKey, UTF8.encode(name));
  };

  const physicalPath = async (path) => {
    const logical = textOf(path, "path");
    const slash = logical.lastIndexOf("/");
    if (slash < 0) return logical;
    const dir = logical.slice(0, slash);
    const name = logical.slice(slash + 1);
    if (dir.startsWith("lists/blobs/") && SHA256_HEX.test(name)) {
      const hidden = await blobName(name);
      return `lists/blobs/${hidden.slice(0, 2)}/${hidden}`;
    }
    return logical;
  };

  return Object.freeze({ seal, open, sealedLength, blobName, physicalPath });
}

async function buildContext(dataKey, vaultId, wrapped, material) {
  const fingerprint = await headerFingerprint(material.pinKey, vaultId, wrapped);
  const api = buildKeyApi(material);
  return Object.freeze({
    vaultId,
    wrapped: wrappedView(wrapped),
    fingerprint,
    ...api,
    // Authenticate a persisted session header pin using this context's private
    // pin subkey (derived from the data key, never exposed). Returns false for
    // malformed pins or headers so callers fail closed without key material.
    async matchesHeaderPin(oldWrapped, oldFingerprint) {
      if (typeof oldFingerprint !== "string" || !SHA256_HEX.test(oldFingerprint)) return false;
      let norm;
      try { norm = normalizeWrapped(oldWrapped, true); } catch { return false; }
      let actual;
      try { actual = await headerFingerprint(material.pinKey, vaultId, norm); } catch { return false; }
      if (actual.length !== oldFingerprint.length) return false;
      let difference = 0;
      for (let index = 0; index < actual.length; index += 1) {
        difference |= actual.charCodeAt(index) ^ oldFingerprint.charCodeAt(index);
      }
      return difference === 0;
    },
    async rewrap(nextPassphrase) {
      const next = textOf(nextPassphrase, "passphrase");
      const wrappedNext = await wrapDataKey(next, vaultId, dataKey);
      const norm = normalizeWrapped(wrappedNext, true);
      return buildContext(dataKey, vaultId, norm, material);
    },
  });
}

export async function createSealedKeys(dataKey) {
  const copy = copyDataKey(dataKey);
  try {
    return buildKeyApi(await deriveMaterial(copy));
  } finally {
    copy.fill(0);
  }
}

export async function createSealedVaultContext(dataKey, vaultId, wrapped) {
  const id = textOf(vaultId, "vaultId");
  const norm = normalizeWrapped(wrapped, true);
  const copy = copyDataKey(dataKey);
  try {
    const material = await deriveMaterial(copy);
    return await buildContext(copy, id, norm, material);
  } catch (error) {
    copy.fill(0);
    throw error;
  }
}

export async function unlockSealedVault(passphrase, vaultId, wrapped) {
  const pass = textOf(passphrase, "passphrase");
  const id = textOf(vaultId, "vaultId");
  const dataKey = await unlockDataKey(pass, id, wrapped);
  if (!dataKey) throw fail("wrong-passphrase", "the passphrase does not open the storage");
  try {
    return await createSealedVaultContext(dataKey, id, wrapped);
  } finally {
    dataKey.fill(0);
  }
}
