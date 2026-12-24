// Encrypted (format-4) and format-2 WebDAV attachment transport checks against
// a disposable loopback fixture. No browser, IndexedDB, credentials persistence,
// plaintext remote write or fixture mutation is allowed.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  downloadWebdavAttachment,
  uploadWebdavAttachment,
  putWebdavAttachment,
  conditionalUploadWebdavAttachment,
  MAX_ATTACHMENT_BYTES,
} from "../webdav-attachment.mjs";
import { sealedLength, unlockSealedVault } from "../webdav-seal.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENCRYPTED_FIXTURE = path.join(__dirname, "fixtures", "webdav-encrypted");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ENCRYPTED_FIXTURE, "manifest.json"), "utf8"));
const PASS = MANIFEST.passphrase;
const PINNED = fs.readFileSync(path.join(ENCRYPTED_FIXTURE, "vault", "lists", "vault.json"));
const HEADER = JSON.parse(PINNED.toString("utf8"));
const FORMAT2_PINNED = fs.readFileSync(
  path.join(__dirname, "fixtures", "webdav", "vault", "lists", "vault.json"),
);
const FORMAT2_HEADER = JSON.parse(FORMAT2_PINNED.toString("utf8"));
assert.equal(HEADER.format, 4);
assert.equal(FORMAT2_HEADER.format, 2);
assert.equal(HEADER.vault, FORMAT2_HEADER.vault);
assert.equal(HEADER.vault, MANIFEST.provenance.vaultId);
assert.equal(putWebdavAttachment, uploadWebdavAttachment);
assert.equal(conditionalUploadWebdavAttachment, uploadWebdavAttachment);
assert.equal(MAX_ATTACHMENT_BYTES, 32 * 1024 * 1024);

const CREDENTIALS = { username: "probe", password: "encrypted-attachment-secret-808" };
const EXPECTED_AUTH = `Basic ${Buffer.from(`${CREDENTIALS.username}:${CREDENTIALS.password}`).toString("base64")}`;
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const BLOB = Buffer.from(Uint8Array.from({ length: 70000 }, (_, index) => (index * 31 + 7) & 0xff));
BLOB.set(Buffer.from("SYNTHETIC-PLAINTEXT-MARKER-ATTACHMENT\n"), 0);
const SHA = sha256(BLOB);
const LOGICAL = `lists/blobs/${SHA.slice(0, 2)}/${SHA}`;
const OTHER = Buffer.from(Uint8Array.from({ length: BLOB.length }, (_, index) => (index * 37 + 3) & 0xff));
assert.equal(OTHER.length, BLOB.length);
assert.notEqual(sha256(OTHER), SHA);

const SMALL = Buffer.from("format-2 plaintext upload regression\n".repeat(8), "utf8");
const SMALL_SHA = sha256(SMALL);
const SMALL_LOGICAL = `lists/blobs/${SMALL_SHA.slice(0, 2)}/${SMALL_SHA}`;
const OTHER_SMALL = Buffer.from(SMALL);
OTHER_SMALL[0] ^= 0x20;
assert.equal(OTHER_SMALL.length, SMALL.length);

const context = await unlockSealedVault(PASS, HEADER.vault, HEADER);
const HIDDEN = await context.blobName(SHA);
const PHYSICAL = await context.physicalPath(LOGICAL);
assert.equal(PHYSICAL, `lists/blobs/${HIDDEN.slice(0, 2)}/${HIDDEN}`);
assert.notEqual(PHYSICAL, LOGICAL);
assert.equal(PHYSICAL.includes(SHA), false, "HMAC physical path must not contain the SHA-256");
const SEALED_BLOB = Buffer.from(context.seal(LOGICAL, new Uint8Array(BLOB)));
assert.equal(SEALED_BLOB.length, sealedLength(BLOB.length));
assert.equal(SEALED_BLOB.length, 70055, "70000-byte blob exercises two sealed chunks");

const listen = (server) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});

async function startFixture(config = {}) {
  const state = {
    vault: Buffer.from(config.vault ?? PINNED),
    files: new Map(Object.entries(config.files ?? {}).map(([key, value]) => [key, Buffer.from(value)])),
    hook: config.hook ?? {},
  };
  const requests = [];
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.byteLength;
        if (size > 4 * 1024 * 1024) { req.destroy(); return; }
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const record = {
        method: req.method, url: req.url, path: url.pathname,
        headers: { ...req.headers }, body: Buffer.from(body),
      };
      requests.push(record);
      const respond = (status, headers = {}, payload = Buffer.alloc(0)) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { Connection: "close", "Cache-Control": "no-store", ...headers });
        res.end(payload);
      };
      const rel = record.path.startsWith("/dav/") ? record.path.slice("/dav/".length) : null;
      if (req.method === "GET" && rel === "lists/vault.json") {
        if (state.hook.vault && await state.hook.vault({ state, req, res, respond, record })) return;
        return respond(200, { "Content-Type": "application/json" }, state.vault);
      }
      if (req.method === "GET" && rel) {
        if (state.hook.get && await state.hook.get({ state, req, res, respond, record, rel })) return;
        if (!state.files.has(rel)) return respond(404);
        return respond(200, { "Content-Type": "application/octet-stream" }, state.files.get(rel));
      }
      if (req.method === "PUT" && rel) {
        if (state.hook.put && await state.hook.put({ state, req, res, respond, record, rel, body })) return;
        if (req.headers["if-none-match"] !== "*") return respond(428);
        if (state.files.has(rel)) return respond(412);
        state.files.set(rel, Buffer.from(body));
        if (state.hook.afterStore) await state.hook.afterStore({ state, rel, body });
        if (state.hook.lostResponse) {
          state.hook.lostResponse = false;
          req.socket.destroy();
          return;
        }
        return respond(201);
      }
      return respond(405);
    } catch {
      if (!res.headersSent && !res.destroyed) {
        try { res.writeHead(500, { Connection: "close" }); res.end(); } catch { /* closed */ }
      }
    }
  });
  server.on("clientError", () => {});
  const port = await listen(server);
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin, endpoint: `${origin}/dav/`, requests, state,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function withFixture(config, fn) {
  const fixture = await startFixture(config);
  try { return await fn(fixture); } finally { await fixture.close(); }
}

const downloadOptions = (fixture, extra = {}) => ({
  endpoint: fixture.endpoint,
  ...CREDENTIALS,
  passphrase: PASS,
  vaultHeader: PINNED,
  metadata: { sha256: SHA, size: BLOB.length },
  ...extra,
});
const uploadOptions = (fixture, extra = {}) => ({
  endpoint: fixture.endpoint,
  ...CREDENTIALS,
  passphrase: PASS,
  vaultHeader: PINNED,
  metadata: { sha256: SHA, size: BLOB.length },
  bytes: new Uint8Array(BLOB),
  ...extra,
});
const callDownload = (fixture, extra = {}) => downloadWebdavAttachment(downloadOptions(fixture, extra));
const callUpload = (fixture, extra = {}) => uploadWebdavAttachment(uploadOptions(fixture, extra));

function assertDownloadFailure(result, reason) {
  assert.equal(result.state, "failed", JSON.stringify(result));
  assert.equal(result.reason, reason, JSON.stringify(result));
  assert.equal(result.bytes, null, "failed download must not expose bytes");
  assert.equal(result.blob, null, "failed download must not expose a blob");
  assert.equal(result.verifiedBytes, 0);
}

function assertNoSecret(value, label) {
  const text = JSON.stringify(value);
  assert.equal(text.includes(PASS), false, `${label}: passphrase leaked`);
  assert.equal(text.includes(HEADER.key), false, `${label}: wrapped key leaked`);
}

async function main() {
  // Format-4 authenticated download: logical AAD, HMAC physical path, exact
  // size/hash and inert local blob; no plaintext/logical-blob request.
  await withFixture({ files: { [PHYSICAL]: SEALED_BLOB } }, async (fixture) => {
    const before = new Map(fixture.state.files);
    const result = await callDownload(fixture);
    assert.equal(result.state, "downloaded", JSON.stringify(result));
    assert.equal(result.reason, null);
    assert.equal(result.httpStatus, 200);
    assert.equal(result.path, LOGICAL);
    assert.equal(result.vaultId, HEADER.vault);
    assert.equal(result.sha256, SHA);
    assert.equal(result.verifiedBytes, BLOB.length);
    assert.deepEqual(Buffer.from(result.bytes), BLOB);
    assert.ok(result.blob instanceof Blob);
    assert.equal(result.blob.size, BLOB.length);
    assert.equal(result.blob.type, "application/octet-stream");
    assert.deepEqual(Buffer.from(await result.blob.arrayBuffer()), BLOB);
    assert.equal("authorization" in result, false);
    assertNoSecret(result, "download result");
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
      `GET /dav/${PHYSICAL}`,
    ]);
    for (const item of fixture.requests) {
      assert.equal(item.headers.authorization, EXPECTED_AUTH);
      assert.equal(item.url.includes(SHA), false, "format-4 requests must not expose the blob SHA-256");
      assert.equal(item.url.includes(PASS), false);
      assert.equal(JSON.stringify(item.headers).includes(PASS), false);
      assert.equal(item.headers.cookie, undefined);
      assert.equal(item.headers["proxy-authorization"], undefined);
    }
    assert.deepEqual(new Map(fixture.state.files), before, "download must not mutate remote state");
  });

  // Missing, wrong, malformed passphrase and format/vault transitions stop
  // without reading the blob or exposing bytes.
  await withFixture({ files: { [PHYSICAL]: SEALED_BLOB } }, async (fixture) => {
    const missing = await callDownload(fixture, { passphrase: undefined });
    assertDownloadFailure(missing, "encrypted-vault");
    const empty = await callDownload(fixture, { passphrase: "" });
    assertDownloadFailure(empty, "encrypted-vault");
    const wrong = await callDownload(fixture, { passphrase: "wrong passphrase" });
    assertDownloadFailure(wrong, "wrong-passphrase");
    const badType = await callDownload(fixture, { passphrase: 42 });
    assertDownloadFailure(badType, "invalid-passphrase");
    const lone = await callDownload(fixture, { passphrase: "bad\ud800" });
    assertDownloadFailure(lone, "invalid-passphrase");
    assert.equal(fixture.requests.length, 0, "no network before a successful unlock");
  });

  // Format-4 pinned header meeting plaintext format 2 (S62 direction).
  await withFixture({ vault: FORMAT2_PINNED, files: { [PHYSICAL]: SEALED_BLOB } }, async (fixture) => {
    const result = await callDownload(fixture);
    assertDownloadFailure(result, "vault-changed");
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
    ]);
  });

  // Format-2 pinned header meeting format 4 remains encrypted-vault (no passphrase).
  await withFixture({ files: { [LOGICAL]: Buffer.from("x") } }, async (fixture) => {
    const result = await downloadWebdavAttachment({
      endpoint: fixture.endpoint, ...CREDENTIALS, vaultHeader: FORMAT2_PINNED,
      metadata: { sha256: SHA, size: BLOB.length },
    });
    assertDownloadFailure(result, "encrypted-vault");
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
    ]);
  });

  // Format-4 header changed under the same vault id (e.g. rewrap).
  const rewrapped = Buffer.from(JSON.stringify({ ...HEADER, salt: "AAAAAAAAAAAAAAAAAAAAAA==" }));
  await withFixture({ vault: rewrapped, files: { [PHYSICAL]: SEALED_BLOB } }, async (fixture) => {
    const result = await callDownload(fixture);
    assertDownloadFailure(result, "vault-changed");
    assert.equal(fixture.requests.length, 1);
  });

  // Missing, corrupted, wrong-path, plaintext, truncated and oversized blobs
  // never authenticate or expose bytes.
  const wrongPathSealed = Buffer.from(context.seal("lists/log/wrong-path", new Uint8Array(BLOB)));
  const tampered = Buffer.from(SEALED_BLOB);
  tampered[tampered.length - 1] ^= 1;
  const plaintextPadded = Buffer.concat([BLOB, Buffer.alloc(SEALED_BLOB.length - BLOB.length)]);
  const blobCases = [
    ["missing", {}, "missing"],
    ["tampered", { [PHYSICAL]: tampered }, "authentication-failed"],
    ["wrong-path", { [PHYSICAL]: wrongPathSealed }, "authentication-failed"],
    ["plaintext", { [PHYSICAL]: plaintextPadded }, "authentication-failed"],
    ["truncated", { [PHYSICAL]: SEALED_BLOB.subarray(0, SEALED_BLOB.length - 1) }, "truncated"],
    ["oversized", { [PHYSICAL]: Buffer.concat([SEALED_BLOB, Buffer.from([0])]) }, "oversized"],
  ];
  for (const [name, files, reason] of blobCases) {
    await withFixture({ files }, async (fixture) => {
      const result = await callDownload(fixture);
      assertDownloadFailure(result, reason);
      assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
        "GET /dav/lists/vault.json",
        `GET /dav/${PHYSICAL}`,
      ], `${name} must stop after vault and physical blob GET`);
    });
  }

  // Current browser limit and malformed metadata stop before any network.
  await withFixture({ files: { [PHYSICAL]: SEALED_BLOB } }, async (fixture) => {
    const overCap = await callDownload(fixture, {
      metadata: { sha256: SHA, size: MAX_ATTACHMENT_BYTES + 1 },
    });
    assertDownloadFailure(overCap, "oversized");
    const overCaller = await callDownload(fixture, { maxBytes: 16 });
    assertDownloadFailure(overCaller, "oversized");
    const badLimit = await callDownload(fixture, { maxBytes: 0 });
    assertDownloadFailure(badLimit, "invalid-limit");
    const badSha = await callDownload(fixture, { metadata: { sha256: SHA.toUpperCase(), size: BLOB.length } });
    assertDownloadFailure(badSha, "invalid-metadata");
    const controller = new AbortController();
    controller.abort();
    const aborted = await callDownload(fixture, { signal: controller.signal });
    assertDownloadFailure(aborted, "aborted");
    assert.equal(fixture.requests.length, 0);
  });

  // Format-4 conditional upload: wire body sealed at the native logical path,
  // sent only to the HMAC physical path, exact readback and unchanged vault.
  await withFixture({}, async (fixture) => {
    const result = await callUpload(fixture);
    assert.deepEqual(result, {
      state: "uploaded", reason: null, wrote: true, httpStatus: 201, path: LOGICAL,
      physicalPath: PHYSICAL, readback: true, verifiedBytes: BLOB.length, causeName: null,
    });
    assertNoSecret(result, "upload result");
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
      `PUT /dav/${PHYSICAL}`,
      `GET /dav/${PHYSICAL}`,
      "GET /dav/lists/vault.json",
    ]);
    const put = fixture.requests[1];
    assert.equal(put.headers["if-none-match"], "*");
    assert.equal(put.headers["content-type"], "application/octet-stream");
    assert.equal(put.headers.authorization, EXPECTED_AUTH);
    assert.equal(put.body.subarray(0, 4).toString("latin1"), "LSE1");
    assert.equal(put.body.length, sealedLength(BLOB.length));
    assert.equal(put.body.includes(Buffer.from("SYNTHETIC-PLAINTEXT-MARKER")), false,
      "encrypted upload must never send plaintext");
    assert.deepEqual(Buffer.from(context.open(LOGICAL, new Uint8Array(put.body))), BLOB);
    assert.equal(context.open(PHYSICAL, new Uint8Array(put.body)), null,
      "sealed body is bound to the logical path AAD, not the physical path");
    assert.deepEqual(fixture.state.files.get(PHYSICAL), put.body);
    assert.equal(fixture.state.files.has(LOGICAL), false, "logical blob path is never written");
    assert.equal(fixture.state.files.size, 1, "no journal or metadata object is appended");
    for (const item of fixture.requests) {
      assert.equal(item.url.includes(SHA), false, "format-4 requests must not expose the blob SHA-256");
      assert.equal(item.url.includes(PASS), false);
      assert.equal(JSON.stringify(item.headers).includes(PASS), false);
    }

    // Repeat: a fresh seal gives different wire bytes; 412 existing content is
    // authenticated/opened at the logical path and accepted without overwrite.
    const storedBefore = Buffer.from(fixture.state.files.get(PHYSICAL));
    const repeat = await callUpload(fixture);
    assert.equal(repeat.state, "uploaded");
    assert.equal(repeat.wrote, false);
    assert.equal(repeat.httpStatus, 412);
    assert.equal(repeat.readback, true);
    assert.equal(repeat.verifiedBytes, BLOB.length);
    const puts = fixture.requests.filter((item) => item.method === "PUT");
    assert.equal(puts.length, 2);
    assert.notEqual(sha256(puts[1].body), sha256(puts[0].body), "each seal uses a fresh nonce prefix");
    assert.deepEqual(fixture.state.files.get(PHYSICAL), storedBefore, "repeat must not overwrite");
    assert.equal(fixture.state.files.size, 1);
  });

  // 412 collisions: different valid sealed plaintext, wrong-path sealed,
  // plaintext and tampered ciphertext all fail closed without overwrite.
  const validOtherSealed = Buffer.from(context.seal(LOGICAL, new Uint8Array(OTHER)));
  const tamperedOther = Buffer.from(validOtherSealed);
  tamperedOther[tamperedOther.length - 1] ^= 1;
  const collisionCases = [
    ["different-plaintext", validOtherSealed],
    ["wrong-path", wrongPathSealed],
    ["plaintext", Buffer.from(BLOB)],
    ["tampered", tamperedOther],
  ];
  for (const [name, existing] of collisionCases) {
    await withFixture({ files: { [PHYSICAL]: existing } }, async (fixture) => {
      const before = Buffer.from(fixture.state.files.get(PHYSICAL));
      const result = await callUpload(fixture);
      assert.equal(result.state, "failed", name);
      assert.equal(result.reason, "byte-conflict", name);
      assert.equal(result.wrote, false, name);
      assert.equal(result.httpStatus, 412, name);
      assert.equal(result.readback, false, name);
      assert.equal(result.verifiedBytes, 0, name);
      assert.deepEqual(fixture.state.files.get(PHYSICAL), before, `${name}: no overwrite`);
      assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
        "GET /dav/lists/vault.json",
        `PUT /dav/${PHYSICAL}`,
        `GET /dav/${PHYSICAL}`,
      ]);
    });
  }

  // 201 readback corruption is never acknowledged.
  await withFixture({
    hook: {
      afterStore: ({ state, rel }) => {
        const damaged = Buffer.from(state.files.get(rel));
        damaged[damaged.length - 1] ^= 1;
        state.files.set(rel, damaged);
      },
    },
  }, async (fixture) => {
    const result = await callUpload(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "byte-conflict");
    assert.equal(result.wrote, true);
    assert.equal(result.httpStatus, 201);
    assert.equal(result.readback, false);
    assert.equal(result.verifiedBytes, 0);
    assert.equal(fixture.requests.length, 3);
  });

  // Lost PUT response is pending; retrying the same conditional create gets
  // 412 and authenticates the already-stored plaintext.
  await withFixture({ hook: { lostResponse: true } }, async (fixture) => {
    const lost = await callUpload(fixture);
    assert.equal(lost.state, "pending", JSON.stringify(lost));
    assert.equal(lost.reason, "lost-response");
    assert.equal(lost.wrote, null);
    assert.equal(lost.httpStatus, null);
    assert.equal(lost.readback, false);
    assert.equal(lost.verifiedBytes, 0);
    assert.equal(fixture.state.files.has(PHYSICAL), true);
    const stored = Buffer.from(fixture.state.files.get(PHYSICAL));
    const retry = await callUpload(fixture);
    assert.equal(retry.state, "uploaded", JSON.stringify(retry));
    assert.equal(retry.wrote, false);
    assert.equal(retry.httpStatus, 412);
    assert.equal(retry.readback, true);
    assert.equal(retry.verifiedBytes, BLOB.length);
    assert.deepEqual(fixture.state.files.get(PHYSICAL), stored, "retry must not overwrite stored bytes");
    assert.equal(fixture.state.files.size, 1);
    assert.equal(fixture.requests.filter((item) => item.method === "PUT").length, 2);
  });

  // Passphrase, bytes, metadata and vault failures stop before any PUT.
  await withFixture({}, async (fixture) => {
    const missing = await callUpload(fixture, { passphrase: undefined });
    assert.equal(missing.state, "failed");
    assert.equal(missing.reason, "encrypted-vault");
    const wrong = await callUpload(fixture, { passphrase: "wrong passphrase" });
    assert.equal(wrong.state, "failed");
    assert.equal(wrong.reason, "wrong-passphrase");
    const badType = await callUpload(fixture, { passphrase: 42 });
    assert.equal(badType.reason, "invalid-passphrase");
    const badBytes = await callUpload(fixture, { bytes: new Uint8Array(BLOB.length - 1) });
    assert.equal(badBytes.reason, "invalid-bytes");
    const badHashBytes = new Uint8Array(BLOB);
    badHashBytes[0] ^= 1;
    const badHash = await callUpload(fixture, { bytes: badHashBytes });
    assert.equal(badHash.reason, "hash-mismatch");
    const overCap = await callUpload(fixture, {
      metadata: { sha256: SHA, size: MAX_ATTACHMENT_BYTES + 1 },
      bytes: new Uint8Array(1),
    });
    assert.equal(overCap.reason, "oversized");
    const controller = new AbortController();
    controller.abort();
    const aborted = await callUpload(fixture, { signal: controller.signal });
    assert.equal(aborted.reason, "aborted");
    assert.equal(fixture.requests.length, 0, "no network before successful validation/unlock");
    assert.equal(fixture.state.files.size, 0);
  });

  // S62 direction and vault change after readback prevent receipts.
  await withFixture({ vault: FORMAT2_PINNED }, async (fixture) => {
    const result = await callUpload(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "vault-changed");
    assert.equal(result.wrote, false);
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
    ]);
    assert.equal(fixture.state.files.size, 0);
  });
  await withFixture({}, async (fixture) => {
    const result = await uploadWebdavAttachment({
      endpoint: fixture.endpoint, ...CREDENTIALS,
      vaultHeader: FORMAT2_PINNED,
      metadata: { sha256: SHA, size: BLOB.length },
      bytes: new Uint8Array(BLOB),
    });
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "encrypted-vault");
    assert.equal(result.wrote, false);
    assert.equal(fixture.requests.length, 1);
    assert.equal(fixture.state.files.size, 0);
  });
  await withFixture({
    hook: {
      get: ({ state }) => {
        if (state.files.size) state.vault = FORMAT2_PINNED;
        return false;
      },
    },
  }, async (fixture) => {
    const result = await callUpload(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "vault-changed");
    assert.equal(result.wrote, true);
    assert.equal(result.httpStatus, 201);
    assert.equal(result.readback, true);
    assert.equal(result.verifiedBytes, BLOB.length);
    assert.equal(fixture.requests.length, 4);
  });

  // Format-2 conditional upload regression: plaintext path, exact readback and
  // equal-length collision rejection.
  await withFixture({ vault: FORMAT2_PINNED }, async (fixture) => {
    const options = {
      endpoint: fixture.endpoint, ...CREDENTIALS, vaultHeader: FORMAT2_PINNED,
      metadata: { sha256: SMALL_SHA, size: SMALL.length },
      bytes: new Uint8Array(SMALL),
    };
    const first = await uploadWebdavAttachment(options);
    assert.deepEqual(first, {
      state: "uploaded", reason: null, wrote: true, httpStatus: 201, path: SMALL_LOGICAL,
      physicalPath: SMALL_LOGICAL, readback: true, verifiedBytes: SMALL.length, causeName: null,
    });
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
      `PUT /dav/${SMALL_LOGICAL}`,
      `GET /dav/${SMALL_LOGICAL}`,
      "GET /dav/lists/vault.json",
    ]);
    assert.deepEqual(fixture.requests[1].body, SMALL, "format-2 body is native plaintext");
    assert.equal(fixture.requests[1].headers["if-none-match"], "*");
    assert.deepEqual(fixture.state.files.get(SMALL_LOGICAL), SMALL);

    const repeat = await uploadWebdavAttachment(options);
    assert.equal(repeat.state, "uploaded");
    assert.equal(repeat.wrote, false);
    assert.equal(repeat.httpStatus, 412);
    assert.equal(repeat.readback, true);
    assert.deepEqual(fixture.state.files.get(SMALL_LOGICAL), SMALL);

    fixture.state.files.set(SMALL_LOGICAL, Buffer.from(OTHER_SMALL));
    const conflict = await uploadWebdavAttachment(options);
    assert.equal(conflict.state, "failed");
    assert.equal(conflict.reason, "byte-conflict");
    assert.equal(conflict.wrote, false);
    assert.equal(conflict.httpStatus, 412);
    assert.equal(conflict.readback, false);
    assert.deepEqual(fixture.state.files.get(SMALL_LOGICAL), OTHER_SMALL);
  });

  console.log(
    "PASS WebDAV encrypted attachment transport: format-4 authenticated download, "
    + "logical AAD/HMAC path, conditional upload, exact readback/collision/retry, "
    + "format-2 upload regression, passphrase/limit/vault fail-closed",
  );
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
