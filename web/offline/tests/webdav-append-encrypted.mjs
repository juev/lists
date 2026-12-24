// Encrypted (format-4) packed-append boundary checks against a native Rust
// fixture on a loopback HTTP server. No browser, IndexedDB or fixture mutation.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendWebdavBatch } from "../webdav-append.mjs";
import { sealedLength, unlockSealedVault } from "../webdav-seal.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(__dirname, "fixtures", "webdav-encrypted");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(FIXTURE, "manifest.json"), "utf8"));
const PASS = MANIFEST.passphrase;
const VAULT = path.join(FIXTURE, "vault");
const PINNED = fs.readFileSync(path.join(VAULT, "lists", "vault.json"));
const HEADER = JSON.parse(PINNED.toString("utf8"));
assert.equal(HEADER.format, 4);
assert.equal(HEADER.vault, MANIFEST.provenance.vaultId);
for (const row of MANIFEST.files) {
  const bytes = fs.readFileSync(path.join(FIXTURE, row.path));
  assert.equal(bytes.length, row.size, row.path);
  assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), row.sha256, row.path);
}
const FIXTURE_FILES = new Map();
const walk = (directory, relative) => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full, rel);
    else FIXTURE_FILES.set(rel, fs.readFileSync(full));
  }
};
walk(VAULT, "");

const CREDENTIALS = { username: "probe", password: "encrypted-append-secret-808" };
const DEVICE = "abcdef012345";
const LOG_PATH = `lists/log/${DEVICE}-0000000001.jsonl`;
const encoder = new TextEncoder();
const batchFor = (title) => encoder.encode(
  `{"v":2,"device":"${DEVICE}","seq":1,"count":1}\n`
  + `{"k":"task","i":"task/1","f":"title","v":"${title}","t":"000001e00000-0000-${DEVICE}"}\n`,
);
const BATCH = batchFor("Encrypted browser append");
const OTHER = batchFor("Different existing batch");
assert.equal(BATCH.byteLength, OTHER.byteLength);
assert.notDeepEqual(Buffer.from(BATCH), Buffer.from(OTHER));

const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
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
        if (size > 2 * 1024 * 1024) { req.destroy(); return; }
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
      if (req.method === "GET" && rel?.startsWith("lists/log/")) {
        if (state.hook.getLog && await state.hook.getLog({ state, req, res, respond, record, rel })) return;
        if (!state.files.has(rel)) return respond(404);
        return respond(200, { "Content-Type": "application/octet-stream" }, state.files.get(rel));
      }
      if (req.method === "PUT" && rel?.startsWith("lists/log/")) {
        if (state.hook.put && await state.hook.put({ state, req, res, respond, record, rel, body })) return;
        if (req.headers["if-none-match"] !== "*") return respond(428);
        if (state.files.has(rel)) return respond(412);
        state.files.set(rel, Buffer.from(body));
        if (state.hook.afterStore) await state.hook.afterStore({ state, rel, body });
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

const call = (fixture, extra = {}) => appendWebdavBatch({
  endpoint: fixture.endpoint,
  ...CREDENTIALS,
  passphrase: PASS,
  vaultHeader: PINNED,
  path: LOG_PATH,
  bytes: BATCH,
  ...extra,
});

const sealAt = async (logicalPath, bytes) => {
  const context = await unlockSealedVault(PASS, HEADER.vault, HEADER);
  return Buffer.from(context.seal(logicalPath, bytes));
};

async function main() {
  // Successful encrypted append: wire body is sealed at the logical path and not plaintext.
  await withFixture({}, async (fixture) => {
    const first = await call(fixture);
    assert.deepEqual(first, {
      state: "acked", reason: null, wrote: true, httpStatus: 201, path: LOG_PATH,
      readback: true, verifiedBytes: BATCH.byteLength, causeName: null,
    });
    assert.equal(JSON.stringify(first).includes(PASS), false, "result must not contain passphrase");
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
      `PUT /dav/${LOG_PATH}`,
      `GET /dav/${LOG_PATH}`,
      "GET /dav/lists/vault.json",
    ]);
    assert.ok(fixture.requests[1].headers.authorization, "credentials are sent as Basic auth");
    const putBody = fixture.requests[1].body;
    assert.equal(putBody.subarray(0, 4).toString("latin1"), "LSE1");
    assert.equal(putBody.length, sealedLength(BATCH.byteLength));
    assert.equal(putBody.toString("utf8").includes("Encrypted browser append"), false);
    const context = await unlockSealedVault(PASS, HEADER.vault, HEADER);
    const opened = context.open(LOG_PATH, new Uint8Array(putBody));
    assert.deepEqual(Buffer.from(opened), Buffer.from(BATCH), "wire body opens to staged plaintext at logical path");
    assert.equal(context.open("lists/log/other.jsonl", new Uint8Array(putBody)), null, "wire body is path-bound");
    assert.deepEqual(fixture.state.files.get(LOG_PATH), putBody, "stored wire bytes equal sent bytes");
    for (const item of fixture.requests) {
      assert.equal(item.url.includes(PASS), false);
      assert.equal(JSON.stringify(item.headers).includes(PASS), false);
    }

    // Repeat same plaintext: fresh sealing gives different bytes, 412 is authenticated and opened.
    const storedBefore = Buffer.from(fixture.state.files.get(LOG_PATH));
    const second = await call(fixture);
    assert.equal(second.state, "acked");
    assert.equal(second.httpStatus, 412);
    assert.equal(second.wrote, false);
    assert.equal(second.readback, true);
    assert.equal(second.verifiedBytes, BATCH.byteLength);
    const puts = fixture.requests.filter((item) => item.method === "PUT");
    assert.equal(puts.length, 2);
    assert.notEqual(sha(puts[1].body), sha(puts[0].body), "each seal uses a fresh nonce prefix");
    assert.equal(puts[1].body.subarray(0, 4).toString("latin1"), "LSE1");
    assert.deepEqual(fixture.state.files.get(LOG_PATH), storedBefore, "repeat must not overwrite");
  });

  // 412 with a different valid sealed batch at the path is a byte conflict.
  await withFixture({ files: { [LOG_PATH]: await sealAt(LOG_PATH, OTHER) } }, async (fixture) => {
    const before = Buffer.from(fixture.state.files.get(LOG_PATH));
    const result = await call(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "byte-conflict");
    assert.equal(result.wrote, false);
    assert.equal(result.httpStatus, 412);
    assert.equal(result.readback, false);
    assert.deepEqual(fixture.state.files.get(LOG_PATH), before);
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
      `PUT /dav/${LOG_PATH}`,
      `GET /dav/${LOG_PATH}`,
    ]);
  });

  // 412 with plaintext or tampered ciphertext or wrong-path ciphertext fails closed.
  const validSealed = await sealAt(LOG_PATH, BATCH);
  const tampered = Buffer.from(validSealed);
  tampered[tampered.length - 1] ^= 1;
  const moved = Buffer.from(validSealed);
  for (const [name, existing] of [
    ["plaintext", Buffer.from(BATCH)],
    ["tampered", tampered],
  ]) {
    await withFixture({ files: { [LOG_PATH]: existing } }, async (fixture) => {
      const before = Buffer.from(fixture.state.files.get(LOG_PATH));
      const result = await call(fixture);
      assert.equal(result.state, "failed", name);
      assert.equal(result.reason, "byte-conflict", name);
      assert.equal(result.wrote, false, name);
      assert.equal(result.httpStatus, 412, name);
      assert.equal(result.readback, false, name);
      assert.deepEqual(fixture.state.files.get(LOG_PATH), before, `${name}: no overwrite`);
    });
  }
  const otherContext = await unlockSealedVault(PASS, HEADER.vault, HEADER);
  const wrongPathSealed = Buffer.from(otherContext.seal("lists/log/other.jsonl", BATCH));
  await withFixture({ files: { [LOG_PATH]: wrongPathSealed } }, async (fixture) => {
    const result = await call(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "byte-conflict");
    assert.equal(result.readback, false);
    assert.deepEqual(fixture.state.files.get(LOG_PATH), wrongPathSealed);
  });
  void moved;

  // Mismatched sealed readback after 201 is never acknowledged.
  await withFixture({
    hook: {
      afterStore: ({ state, rel }) => {
        const damaged = Buffer.from(state.files.get(rel));
        damaged[damaged.length - 1] ^= 1;
        state.files.set(rel, damaged);
      },
    },
  }, async (fixture) => {
    const result = await call(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "byte-conflict");
    assert.equal(result.wrote, true);
    assert.equal(result.httpStatus, 201);
    assert.equal(result.readback, false);
    assert.equal(fixture.requests.length, 3);
  });

  // Missing/wrong passphrase and malformed passphrase stop before any network write.
  await withFixture({}, async (fixture) => {
    const missing = await call(fixture, { passphrase: undefined });
    assert.equal(missing.state, "failed");
    assert.equal(missing.reason, "encrypted-vault");
    assert.equal(missing.wrote, false);
    const empty = await call(fixture, { passphrase: "" });
    assert.equal(empty.reason, "encrypted-vault");
    const wrong = await call(fixture, { passphrase: "wrong passphrase" });
    assert.equal(wrong.state, "failed");
    assert.equal(wrong.reason, "wrong-passphrase");
    assert.equal(wrong.wrote, false);
    const badType = await call(fixture, { passphrase: 42 });
    assert.equal(badType.reason, "invalid-passphrase");
    const lone = await call(fixture, { passphrase: "bad\ud800" });
    assert.equal(lone.reason, "invalid-passphrase");
    assert.equal(fixture.requests.length, 0, "no network before successful unlock");
    assert.equal(fixture.state.files.size, 0);
  });

  // S62: a format-4 pin never accepts a plaintext format-2 header for the same vault.
  const plainHeader = Buffer.from(JSON.stringify({ format: 2, vault: HEADER.vault }));
  await withFixture({ vault: plainHeader }, async (fixture) => {
    const result = await call(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "vault-changed");
    assert.equal(result.wrote, false);
    assert.equal(result.readback, false);
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
    ]);
    assert.equal(fixture.state.files.has(LOG_PATH), false);
  });

  // Format-4 header changed under the same vault id (e.g. rewrap) stops before PUT.
  const rewrapped = Buffer.from(JSON.stringify({ ...HEADER, salt: "AAAAAAAAAAAAAAAAAAAAAA==" }));
  await withFixture({ vault: rewrapped }, async (fixture) => {
    const result = await call(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "vault-changed");
    assert.equal(result.wrote, false);
    assert.equal(fixture.requests.length, 1);
    assert.equal(fixture.state.files.has(LOG_PATH), false);
  });

  // Format-2 pin meeting format 4 remains encrypted-vault; no PUT.
  await withFixture({ vault: PINNED }, async (fixture) => {
    const format2 = Buffer.from(JSON.stringify({ format: 2, vault: HEADER.vault }));
    const result = await appendWebdavBatch({
      endpoint: fixture.endpoint, ...CREDENTIALS, vaultHeader: format2, path: LOG_PATH, bytes: BATCH,
    });
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "encrypted-vault");
    assert.equal(result.wrote, false);
    assert.equal(fixture.requests.length, 1);
    assert.equal(fixture.state.files.has(LOG_PATH), false);
  });

  // Vault change after readback prevents the receipt even after 201.
  let logGets = 0;
  await withFixture({
    hook: {
      getLog: ({ state }) => {
        logGets += 1;
        if (logGets === 1) state.vault = plainHeader;
        return false;
      },
    },
  }, async (fixture) => {
    const result = await call(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "vault-changed");
    assert.equal(result.wrote, true);
    assert.equal(result.httpStatus, 201);
    assert.equal(result.readback, true);
    assert.equal(result.verifiedBytes, BATCH.byteLength);
    assert.equal(fixture.requests.length, 4);
  });

  console.log(
    "PASS WebDAV encrypted append: sealed wire, authenticated 412/readback retry, "
    + "plaintext/tampered/path collisions, passphrase fail-closed, format-4 pin S62",
  );
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
