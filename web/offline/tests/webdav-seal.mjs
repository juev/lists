// Bounded format-4 browser codec checks (S54–S55 / WW8–WW9).
// Pure Node checks: no network, IndexedDB, credentials, files or product state.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  WebdavSealError,
  SEAL_CHUNK_BYTES,
  SEAL_FORMAT,
  SEAL_HEADER_BYTES,
  SEAL_TAG_BYTES,
  sealedLength,
  generateDataKey,
  wrapDataKey,
  unlockDataKey,
  rewrapDataKey,
  createSealedKeys,
  createSealedVaultContext,
  unlockSealedVault,
} from "../webdav-seal.mjs";

const hex = (bytes) => Buffer.from(bytes).toString("hex");
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const base64 = (bytes) => Buffer.from(bytes).toString("base64");
const unbase64 = (text) => new Uint8Array(Buffer.from(text, "base64"));
const utf8 = new TextEncoder();

// Original Rust fixtures from core/src/sync/seal.rs.
const RUST_WRAPPED = {
  salt: "twtGQyiD105Yaq3g3B5Phw==",
  nonce: "obn7Cn5iigKS1jiv47F+uwOETC7W1AK7",
  key: "rzWYUxzZPr/g4OUd4IMoPZdaFIjrORQ3R763niMM4D21+rXO+htW02f9e0i0IQeE",
};
const RUST_SEALED = unbase64(
  "TFNFMRNpKks1CrpKdMwoBoeg0ytb63pE6ZgEn/wFQw11N15Kb6gG1Za+LbAapcJRYHsuBYiPSUUGSpkl",
);
const BLOB_SHA = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const BLOB_HIDDEN = "58caa1869c1a4eef80fc9168172864da3a1ae2672ead63f6a35a70d082dd68d9";

// Deterministic prefix and plaintext pattern checked against the Rust oracle.
const FIXED_PREFIX = Uint8Array.from({ length: 19 }, (_, index) => 0x10 + index);
const pattern = (length) => Uint8Array.from({ length }, (_, index) => index % 251);
// Rust `Keys::seal` with data key 0x07*32, path "lists/log/a", prefix FIXED_PREFIX.
const RUST_BOUNDARIES = new Map([
  [0, { length: 39, sha256: "ac71e1ab9f56b6ad7b36ab707123c0e4648826f3717587b017120e00fd120662" }],
  [1, { length: 40, sha256: "5914e6ab3f985237b65bb5f51ba518a2b9d26be4adfa85c28c7157446f739b49" }],
  [SEAL_CHUNK_BYTES - 1, { length: 65574, sha256: "1781aa52e7fb098dbbd906e729c6704d5271aaa345c334de273e8ef2dde4cab9" }],
  [SEAL_CHUNK_BYTES, { length: 65575, sha256: "8fb74013659dd06f2111a185658f7ec48b00da59eae43bab6498a6cc8654bf84" }],
  [SEAL_CHUNK_BYTES + 1, { length: 65592, sha256: "efc67a19ce8fcb7abbdc91d5026d6e5c07ec26b29e43fae2836895b4afe78958" }],
  [3 * SEAL_CHUNK_BYTES, { length: 196679, sha256: "e94f35dc8f0ec962f8fdae389f8165139b3d2d6030745cf51a19aca0f43c65c5" }],
  [3 * SEAL_CHUNK_BYTES + 5, { length: 196700, sha256: "6df80ef044f7cb294895256e76f42f65f9d4082ba6f7cabd9b99c234fd90fa68" }],
]);

async function rejectsCode(fn, code) {
  let error = null;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, `expected WebdavSealError ${code}`);
  assert.ok(error instanceof WebdavSealError, `expected WebdavSealError, got ${error}`);
  assert.equal(error.code, code);
}

async function withFixedRandom(plan, fn) {
  const platform = globalThis.crypto;
  const original = platform.getRandomValues;
  const requested = [];
  platform.getRandomValues = (target) => {
    const value = plan[requested.length];
    requested.push(target.byteLength);
    assert.ok(value, `unexpected random request ${target.byteLength}`);
    assert.equal(target.byteLength, value.byteLength);
    target.set(value);
    return target;
  };
  try {
    return await fn();
  } finally {
    platform.getRandomValues = original;
  }
}

async function main() {
  console.log("== constants and sealed length");
  assert.equal(SEAL_FORMAT, 4);
  assert.equal(SEAL_CHUNK_BYTES, 64 * 1024);
  assert.equal(SEAL_HEADER_BYTES, 4 + 19);
  assert.equal(SEAL_TAG_BYTES, 16);
  assert.equal(sealedLength(0), 23 + 16);
  assert.equal(sealedLength(1), 23 + 1 + 16);
  assert.equal(sealedLength(SEAL_CHUNK_BYTES - 1), 23 + SEAL_CHUNK_BYTES - 1 + 16);
  assert.equal(sealedLength(SEAL_CHUNK_BYTES), 23 + SEAL_CHUNK_BYTES + 16);
  assert.equal(sealedLength(SEAL_CHUNK_BYTES + 1), 23 + SEAL_CHUNK_BYTES + 1 + 32);
  assert.equal(sealedLength(3 * SEAL_CHUNK_BYTES), 23 + 3 * SEAL_CHUNK_BYTES + 3 * 16);
  for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER, "1"]) {
    assert.throws(() => sealedLength(bad), (error) => error instanceof WebdavSealError && error.code === "invalid-input");
  }

  console.log("== original Rust wrapped key and sealed file fixtures");
  const key5 = await unlockDataKey("correct horse", "vault-1", RUST_WRAPPED);
  assert.deepEqual(key5, new Uint8Array(32).fill(5));
  assert.equal(await unlockDataKey("wrong", "vault-1", RUST_WRAPPED), null);
  assert.equal(await unlockDataKey("correct horse", "vault-2", RUST_WRAPPED), null);
  const tamperedWrapped = { ...RUST_WRAPPED, key: `${RUST_WRAPPED.key.slice(0, -4)}AAAA` };
  assert.equal(await unlockDataKey("correct horse", "vault-1", tamperedWrapped), null);
  await rejectsCode(() => unlockDataKey("x", "vault-1", { ...RUST_WRAPPED, salt: "!!!" }), "vault-unreadable");
  await rejectsCode(() => unlockDataKey("x", "vault-1", { ...RUST_WRAPPED, salt: base64(new Uint8Array(7)) }), "vault-unreadable");
  await rejectsCode(() => unlockDataKey("x", "vault-1", { ...RUST_WRAPPED, nonce: base64(new Uint8Array(23)) }), "vault-unreadable");
  await rejectsCode(() => unlockDataKey("x", "vault-1", { salt: RUST_WRAPPED.salt, nonce: RUST_WRAPPED.nonce }), "vault-unreadable");

  const keys7 = await createSealedKeys(new Uint8Array(32).fill(7));
  assert.deepEqual(keys7.open("lists/log/a", RUST_SEALED), utf8.encode("the first sealed file"));
  for (const length of [0, 1, 2, 33]) {
    assert.equal(
      keys7.open("lists/log/a", RUST_SEALED.slice(0, length)),
      null,
      `short sealed prefix ${length}`,
    );
  }
  assert.equal(keys7.open("lists/log/b", RUST_SEALED), null, "logical path is authenticated");
  const keys8 = await createSealedKeys(new Uint8Array(32).fill(8));
  assert.equal(keys8.open("lists/log/a", RUST_SEALED), null, "different data key is refused");
  assert.equal(keys7.open("lists/log/a", utf8.encode("the first sealed file")), null);
  assert.equal(utf8.encode("the first sealed file").byteLength, 21);
  assert.deepEqual(keys7.open("lists/log/a", RUST_SEALED, { maxPlainBytes: 21 }), utf8.encode("the first sealed file"));
  await rejectsCode(() => keys7.open("lists/log/a", RUST_SEALED, { maxPlainBytes: 20 }), "too-large");

  console.log("== logical blob path and HMAC name fixture");
  assert.equal(await keys7.blobName(BLOB_SHA), BLOB_HIDDEN);
  assert.notEqual(await keys8.blobName(BLOB_SHA), BLOB_HIDDEN);
  assert.equal(await keys7.physicalPath(`lists/blobs/e3/${BLOB_SHA}`), `lists/blobs/58/${BLOB_HIDDEN}`);
  assert.equal(await keys7.physicalPath(`lists/v1/blobs/e3/${BLOB_SHA}`), `lists/v1/blobs/e3/${BLOB_SHA}`);
  assert.equal(await keys7.physicalPath(`lists/blobs/${BLOB_SHA}`), `lists/blobs/${BLOB_SHA}`);
  assert.equal(await keys7.physicalPath(`lists/blobs/e3/${BLOB_SHA.toUpperCase()}`), `lists/blobs/e3/${BLOB_SHA.toUpperCase()}`);
  assert.equal(await keys7.physicalPath(`lists/blobs/e3/${BLOB_SHA}x`), `lists/blobs/e3/${BLOB_SHA}x`);
  assert.equal(await keys7.physicalPath("lists/log/a"), "lists/log/a");
  assert.equal(await keys7.physicalPath("lists/snap/a.jsonl"), "lists/snap/a.jsonl");
  await rejectsCode(() => keys7.blobName("not-a-sha"), "invalid-input");
  await rejectsCode(() => keys7.physicalPath(42), "invalid-input");

  console.log("== native Rust LSE1 bytes at chunk boundaries");
  await withFixedRandom(Array.from({ length: RUST_BOUNDARIES.size }, () => FIXED_PREFIX), async () => {
    for (const [length, expected] of RUST_BOUNDARIES) {
      const data = pattern(length);
      const sealed = keys7.seal("lists/log/a", data);
      assert.equal(sealed.length, expected.length, `sealed length ${length}`);
      assert.equal(sha256(sealed), expected.sha256, `sealed Rust bytes ${length}`);
      assert.equal(sealed.length, sealedLength(length), `reported length ${length}`);
      assert.deepEqual(keys7.open("lists/log/a", sealed), data, `roundtrip ${length}`);
      assert.equal(keys7.open("lists/log/b", sealed), null, `path ${length}`);
    }
  });
  await withFixedRandom([FIXED_PREFIX, FIXED_PREFIX], async () => {
    const unicodePath = "lists/log/задача";
    const unicodeSealed = keys7.seal(unicodePath, utf8.encode("hello"));
    assert.equal(unicodeSealed.length, 44);
    assert.equal(sha256(unicodeSealed), "198f1d9f92f6f16cc42bc52c5fef9cf99a4cd6293bd27b11a3af650a6eefdaa0");
    assert.deepEqual(keys7.open(unicodePath, unicodeSealed), utf8.encode("hello"));
    const blobPath = `lists/blobs/e3/${BLOB_SHA}`;
    const blobSealed = keys7.seal(blobPath, utf8.encode("the first sealed file"));
    assert.equal(blobSealed.length, 60);
    assert.equal(sha256(blobSealed), "73eaa57ec89d44ce0bcbf3d79f1821442e20117bf6a6c5d2b69b0a58afc4c7f7");
    assert.deepEqual(keys7.open(blobPath, blobSealed), utf8.encode("the first sealed file"));
    assert.equal(keys7.open(await keys7.physicalPath(blobPath), blobSealed), null);
  });

  console.log("== chunk tamper, cuts, path and limits");
  const multiData = pattern(2 * SEAL_CHUNK_BYTES + 10);
  const multi = keys7.seal("lists/log/chunks", multiData);
  assert.equal(multi.length, sealedLength(multiData.length));
  assert.equal(multi.length, 23 + multiData.length + 3 * 16);
  assert.deepEqual(keys7.open("lists/log/chunks", multi, { maxPlainBytes: multiData.length }), multiData);
  assert.deepEqual(keys7.open("lists/log/chunks", multi, { maxPlainBytes: 0 }), multiData);
  await rejectsCode(() => keys7.open("lists/log/chunks", multi, { maxPlainBytes: multiData.length - 1 }), "too-large");
  const tampered = (index) => {
    const copy = multi.slice();
    copy[index] ^= 1;
    return copy;
  };
  assert.equal(keys7.open("lists/log/chunks", tampered(0)), null, "magic");
  assert.equal(keys7.open("lists/log/chunks", tampered(4)), null, "prefix");
  assert.equal(keys7.open("lists/log/chunks", tampered(SEAL_HEADER_BYTES + 5)), null, "chunk 0 tag/body");
  assert.equal(keys7.open("lists/log/chunks", tampered(SEAL_HEADER_BYTES + SEAL_CHUNK_BYTES + SEAL_TAG_BYTES + 3)), null, "chunk 1");
  assert.equal(keys7.open("lists/log/chunks", tampered(multi.length - 1)), null, "last tag");
  assert.equal(keys7.open("lists/log/chunks", multi.slice(0, SEAL_HEADER_BYTES + SEAL_CHUNK_BYTES + SEAL_TAG_BYTES)), null, "cut at chunk boundary");
  assert.equal(keys7.open("lists/log/chunks", multi.slice(0, multi.length - 1)), null, "cut last byte");
  assert.equal(keys7.open("lists/log/chunks", Uint8Array.from([...multi, 0])), null, "appended byte");
  assert.equal(keys7.open("lists/log/chunks", multi.slice(0, SEAL_HEADER_BYTES)), null, "header only");
  assert.equal(keys7.open("lists/log/chunks", multi.slice(0, SEAL_HEADER_BYTES + SEAL_TAG_BYTES - 1)), null, "short last tag");
  assert.equal(keys7.open("lists/log/other", multi), null, "path changed");
  assert.equal(keys7.open("lists/log/chunks", new Uint8Array(0)), null);
  assert.equal(keys7.open("lists/log/chunks", utf8.encode("plain text")), null);
  await rejectsCode(() => keys7.open("lists/log/chunks", multi, { maxPlainBytes: -1 }), "invalid-input");
  await rejectsCode(() => keys7.open("lists/log/chunks", "not bytes"), "invalid-input");
  await rejectsCode(() => keys7.seal(42, multiData), "invalid-input");
  await rejectsCode(() => keys7.seal("lists/log/a", "not bytes"), "invalid-input");
  await rejectsCode(() => createSealedKeys(new Uint8Array(31)), "invalid-input");

  console.log("== random prefixes and wrap/unlock/rewrap");
  const randomA = keys7.seal("lists/log/a", utf8.encode("same"));
  const randomB = keys7.seal("lists/log/a", utf8.encode("same"));
  assert.notEqual(sha256(randomA), sha256(randomB));
  assert.deepEqual(keys7.open("lists/log/a", randomA), utf8.encode("same"));
  assert.deepEqual(keys7.open("lists/log/a", randomB), utf8.encode("same"));
  const generatedA = generateDataKey();
  const generatedB = generateDataKey();
  assert.equal(generatedA.length, 32);
  assert.equal(generatedB.length, 32);
  assert.notEqual(hex(generatedA), hex(generatedB));

  const dataKey = new Uint8Array(32).fill(9);
  const wrapped = await wrapDataKey("new phrase", "vault-9", dataKey);
  assert.equal(unbase64(wrapped.salt).length, 16);
  assert.equal(unbase64(wrapped.nonce).length, 24);
  assert.equal(unbase64(wrapped.key).length, 48);
  assert.deepEqual(await unlockDataKey("new phrase", "vault-9", wrapped), dataKey);
  await rejectsCode(() => wrapDataKey("p", "v", new Uint8Array(31)), "invalid-input");
  await rejectsCode(() => wrapDataKey("\ud800", "v", dataKey), "invalid-input");

  const ctx = await unlockSealedVault("correct horse", "vault-1", RUST_WRAPPED);
  assert.equal(ctx.vaultId, "vault-1");
  assert.deepEqual(ctx.wrapped, RUST_WRAPPED);
  assert.match(ctx.fingerprint, /^[0-9a-f]{64}$/);
  const ctxFromKey = await createSealedVaultContext(key5, "vault-1", RUST_WRAPPED);
  assert.equal(ctxFromKey.fingerprint, ctx.fingerprint);
  const otherCtx = await createSealedVaultContext(key5, "vault-2", RUST_WRAPPED);
  assert.notEqual(otherCtx.fingerprint, ctx.fingerprint);
  await rejectsCode(() => unlockSealedVault("wrong", "vault-1", RUST_WRAPPED), "wrong-passphrase");
  await rejectsCode(() => createSealedVaultContext(new Uint8Array(31), "vault-1", RUST_WRAPPED), "invalid-input");
  await rejectsCode(() => createSealedVaultContext(key5, "vault-1", { ...RUST_WRAPPED, key: base64(new Uint8Array(47)) }), "vault-unreadable");

  const key7Context = await createSealedVaultContext(new Uint8Array(32).fill(7), "vault-1", RUST_WRAPPED);
  const rotated = await key7Context.rewrap("rotated phrase");
  assert.notEqual(rotated.wrapped.salt, RUST_WRAPPED.salt);
  assert.notEqual(rotated.wrapped.nonce, RUST_WRAPPED.nonce);
  assert.notEqual(rotated.wrapped.key, RUST_WRAPPED.key);
  assert.notEqual(rotated.fingerprint, key7Context.fingerprint);
  assert.deepEqual(await unlockDataKey("rotated phrase", "vault-1", rotated.wrapped), new Uint8Array(32).fill(7));
  assert.deepEqual(rotated.open("lists/log/a", RUST_SEALED), utf8.encode("the first sealed file"));

  const ctxKeys = await createSealedKeys(dataKey);
  const payload = utf8.encode("rewrap keeps content keys");
  const content = ctxKeys.seal("lists/log/rewrap", payload);
  const ctxForData = await createSealedVaultContext(dataKey, "vault-9", wrapped);
  const rotatedData = await ctxForData.rewrap("data rotated");
  assert.deepEqual(rotatedData.open("lists/log/rewrap", content), payload);
  assert.deepEqual(await unlockDataKey("data rotated", "vault-9", rotatedData.wrapped), dataKey);

  const lowLevel = await rewrapDataKey("correct horse", "another phrase", "vault-1", RUST_WRAPPED);
  assert.deepEqual(lowLevel.dataKey, key5);
  assert.deepEqual(await unlockDataKey("another phrase", "vault-1", lowLevel.wrapped), key5);

  console.log("== private header pin authentication across rewrap (no key exposure)");
  const pinContext = await ctx.rewrap("rotated phrase");
  assert.equal(await pinContext.matchesHeaderPin(RUST_WRAPPED, ctx.fingerprint), true,
    "new context authenticates the old wrapped header pin under the same data key");
  assert.equal(await pinContext.matchesHeaderPin(pinContext.wrapped, pinContext.fingerprint), true,
    "new context authenticates its own header pin");
  assert.equal(await ctx.matchesHeaderPin(pinContext.wrapped, pinContext.fingerprint), true,
    "old context shares the same data-key pin subkey");
  assert.equal(await pinContext.matchesHeaderPin(RUST_WRAPPED, pinContext.fingerprint), false,
    "old pin does not match the new fingerprint");
  assert.equal(await pinContext.matchesHeaderPin(pinContext.wrapped, ctx.fingerprint), false,
    "new header does not match the old fingerprint");
  assert.equal(await pinContext.matchesHeaderPin(RUST_WRAPPED, "0".repeat(64)), false);
  assert.equal(await pinContext.matchesHeaderPin(RUST_WRAPPED, "not-a-hex-pin"), false);
  assert.equal(await pinContext.matchesHeaderPin({ ...RUST_WRAPPED, key: base64(new Uint8Array(48)) }, ctx.fingerprint), false);
  assert.equal(await pinContext.matchesHeaderPin({ salt: RUST_WRAPPED.salt, nonce: RUST_WRAPPED.nonce }, ctx.fingerprint), false);
  assert.equal(await pinContext.matchesHeaderPin(null, ctx.fingerprint), false);
  const wrongDataKeyContext = await createSealedVaultContext(new Uint8Array(32).fill(8), "vault-1", RUST_WRAPPED);
  assert.equal(await wrongDataKeyContext.matchesHeaderPin(RUST_WRAPPED, ctx.fingerprint), false,
    "context under a different data key cannot authenticate the pinned old header");
  assert.equal(await wrongDataKeyContext.matchesHeaderPin(RUST_WRAPPED, wrongDataKeyContext.fingerprint), true);
  const otherVaultContext = await createSealedVaultContext(key5, "vault-2", RUST_WRAPPED);
  assert.equal(await otherVaultContext.matchesHeaderPin(RUST_WRAPPED, ctx.fingerprint), false,
    "vault identity is covered by the header pin");
  assert.equal(Object.keys(pinContext).some((key) => /dataKey|pinKey|fileKey|nameKey/i.test(key)), false);

  console.log(JSON.stringify({
    formats: SEAL_FORMAT,
    chunkBytes: SEAL_CHUNK_BYTES,
    rustFixtures: "wrap/unlock/subkeys/LSE1 bytes",
    boundaries: [...RUST_BOUNDARIES.keys()],
    fingerprintBytes: ctx.fingerprint.length / 2,
  }, null, 2));
  console.log("ALL WEBDAV SEAL CHECKS PASSED");
}

main().catch((error) => {
  console.error("WEBDAV SEAL CHECK FAILED");
  console.error(error);
  process.exitCode = 1;
});
