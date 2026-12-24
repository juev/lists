// WebDAV verified attachment transport checks against a disposable loopback fixture.
// No production access, browser storage, credentials persistence or fixture mutation.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  downloadWebdavAttachment,
  readWebdavAttachment,
  fetchWebdavAttachment,
  MAX_ATTACHMENT_BYTES,
} from "../webdav-attachment.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PINNED = fs.readFileSync(path.join(__dirname, "fixtures", "webdav", "vault", "lists", "vault.json"));
const HEADER = JSON.parse(PINNED.toString("utf8"));
assert.equal(HEADER.format, 2);
assert.equal(typeof HEADER.vault, "string");

const CREDENTIALS = { username: "probe", password: "dummy-secret-521" };
const EXPECTED_AUTH = `Basic ${Buffer.from(`${CREDENTIALS.username}:${CREDENTIALS.password}`).toString("base64")}`;
const BLOB = Buffer.from(
  "<!doctype html><meta charset=utf-8><script>globalThis.__listsAttachmentExecuted = true</script>\n"
  + "plain attachment fixture bytes\n".repeat(64),
  "utf8",
);
const SHA256 = crypto.createHash("sha256").update(BLOB).digest("hex");
const BLOB_REL = `lists/blobs/${SHA256.slice(0, 2)}/${SHA256}`;
const META = { name: "active.html", mime: "text/html", size: BLOB.length, sha256: SHA256 };

assert.equal(readWebdavAttachment, downloadWebdavAttachment);
assert.equal(fetchWebdavAttachment, downloadWebdavAttachment);
assert.equal(MAX_ATTACHMENT_BYTES, 32 * 1024 * 1024,
  "documented browser attachment cap stays 32 MiB to bound whole-buffer crypto and copies");

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const hashTree = (root) => {
  const out = {};
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, nextRel);
      else {
        const bytes = fs.readFileSync(full);
        out[nextRel] = `${bytes.length}:${sha256(bytes)}`;
      }
    }
  };
  walk(root, "");
  return out;
};

const listen = (server) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});

async function startFixture(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lists-webdav-attachment-"));
  const vaultPath = path.join(dir, "lists", "vault.json");
  fs.mkdirSync(path.dirname(vaultPath), { recursive: true });
  fs.writeFileSync(vaultPath, Buffer.from(config.vault ?? PINNED));
  const blobPath = path.join(dir, ...BLOB_REL.split("/"));
  if (config.includeBlob !== false) {
    fs.mkdirSync(path.dirname(blobPath), { recursive: true });
    fs.writeFileSync(blobPath, Buffer.from(config.blob ?? BLOB));
  }
  const requests = [];
  const server = http.createServer(async (req, res) => {
    res.on("error", () => {});
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const record = { method: req.method, url: req.url, path: url.pathname, headers: { ...req.headers } };
      requests.push(record);
      const respond = (status, headers = {}, payload = Buffer.alloc(0)) => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { Connection: "close", "Cache-Control": "no-store", ...headers });
        res.end(payload);
      };
      if (req.method !== "GET") return respond(405);
      const rel = record.path.startsWith("/dav/") ? record.path.slice("/dav/".length) : null;
      if (rel === "lists/vault.json") {
        if (config.vaultHook && await config.vaultHook({ dir, vaultPath, req, res, respond, record })) return;
        return respond(200, { "Content-Type": "application/json" }, fs.readFileSync(vaultPath));
      }
      if (rel === BLOB_REL) {
        if (config.blobHook && await config.blobHook({
          dir, blobPath, data: Buffer.from(config.blob ?? BLOB), req, res, respond, record,
        })) return;
        if (!fs.existsSync(blobPath)) return respond(404);
        return respond(200, { "Content-Type": "application/octet-stream" }, fs.readFileSync(blobPath));
      }
      return respond(404, { "Content-Type": "text/plain" }, Buffer.from("not found"));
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
    dir, origin, endpoint: `${origin}/dav/`, requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function withFixture(config, fn) {
  const fixture = await startFixture(config);
  try { return await fn(fixture); } finally { await fixture.close(); }
}

const call = (fixture, extra = {}) => downloadWebdavAttachment({
  endpoint: fixture.endpoint,
  ...CREDENTIALS,
  vaultHeader: PINNED,
  metadata: META,
  ...extra,
});

function assertFailure(result, reason) {
  assert.equal(result.state, "failed", JSON.stringify(result));
  assert.equal(result.reason, reason, JSON.stringify(result));
  assert.equal(result.bytes, null, "failed download must not expose bytes");
  assert.equal(result.blob, null, "failed download must not expose a blob");
  assert.equal(result.verifiedBytes, 0);
}

function assertTransportShape(requests) {
  for (const item of requests) {
    assert.equal(item.method, "GET", "only GET may be issued");
    assert.ok(item.path.startsWith("/dav/lists/"), `unexpected path ${item.path}`);
    const url = new URL(item.url, "http://127.0.0.1");
    assert.equal(url.search, "", "no query in request URL");
    assert.equal(url.hash, "", "no fragment in request URL");
    assert.equal(item.headers.cookie, undefined, "no ambient cookie");
    assert.equal(item.headers["proxy-authorization"], undefined, "no ambient proxy credentials");
  }
}

async function main() {
  // Correct bytes: exact canonical path, exact origin, ephemeral auth, verified
  // size/hash and an inert local blob; the disposable fixture stays unchanged.
  await withFixture({}, async (fixture) => {
    const before = hashTree(fixture.dir);
    const result = await call(fixture);
    assert.equal(result.state, "downloaded", JSON.stringify(result));
    assert.equal(result.reason, null);
    assert.equal(result.httpStatus, 200);
    assert.equal(result.path, BLOB_REL);
    assert.equal(result.vaultId, HEADER.vault);
    assert.equal(result.sha256, SHA256);
    assert.equal(result.verifiedBytes, BLOB.length);
    assert.ok(result.bytes instanceof Uint8Array);
    assert.deepEqual(Buffer.from(result.bytes), BLOB);
    assert.ok(result.blob instanceof Blob);
    assert.equal(result.blob.size, BLOB.length);
    assert.equal(result.blob.type, "application/octet-stream",
      "downloaded active-looking content must stay inert");
    assert.deepEqual(Buffer.from(await result.blob.arrayBuffer()), BLOB);
    assert.equal(globalThis.__listsAttachmentExecuted, undefined, "content must not run");
    assert.equal("authorization" in result, false, "auth headers are never part of the result");
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
      `GET /dav/${BLOB_REL}`,
    ]);
    for (const item of fixture.requests) assert.equal(item.headers.authorization, EXPECTED_AUTH);
    assertTransportShape(fixture.requests);
    assert.deepEqual(hashTree(fixture.dir), before, "read-only download must not mutate the fixture");

    // The same canonical endpoint without its trailing slash is accepted.
    const noSlash = await call(fixture, { endpoint: fixture.origin + "/dav" });
    assert.equal(noSlash.state, "downloaded", JSON.stringify(noSlash));
    assert.deepEqual(fixture.requests.slice(2).map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
      `GET /dav/${BLOB_REL}`,
    ]);

    // No credentials means no Authorization header and no ambient credential.
    const anonymous = await call(fixture, { username: undefined, password: undefined });
    assert.equal(anonymous.state, "downloaded", JSON.stringify(anonymous));
    assert.equal(fixture.requests.length, 6);
    for (const item of fixture.requests.slice(4)) {
      assert.equal(item.headers.authorization, undefined, "anonymous request must not carry credentials");
    }
    assertTransportShape(fixture.requests);

    // Metadata may also be supplied as the native attachment object or at top level.
    const attachmentObject = await call(fixture, { metadata: undefined, attachment: META });
    assert.equal(attachmentObject.state, "downloaded", JSON.stringify(attachmentObject));
    const topLevel = await call(fixture, { metadata: undefined, ...META });
    assert.equal(topLevel.state, "downloaded", JSON.stringify(topLevel));
  });

  // Pre-aborted signal sends nothing and returns no bytes.
  await withFixture({}, async (fixture) => {
    const controller = new AbortController();
    controller.abort();
    const result = await call(fixture, { signal: controller.signal });
    assertFailure(result, "aborted");
    assert.equal(fixture.requests.length, 0);
  });

  // Mid-stream cancellation aborts the actual GET and never marks bytes available.
  await withFixture({
    blobHook: async ({ data, res, req }) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
      res.write(data.subarray(0, 4));
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); resolve(); };
        const timer = setTimeout(done, 500);
        res.once("close", done);
        req.socket.once("close", done);
      });
      try { res.end(data); } catch { /* client closed */ }
      return true;
    },
  }, async (fixture) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 50);
    const result = await call(fixture, { signal: controller.signal });
    clearTimeout(timer);
    assertFailure(result, "aborted");
    assert.ok(fixture.requests.some((item) => item.path === `/dav/${BLOB_REL}`),
      "mid-stream abort must happen while downloading the blob");
  });

  // Cancellation during the final SHA-256 pass returns no bytes or blob.
  await withFixture({}, async (fixture) => {
    const controller = new AbortController();
    const originalDigest = SubtleCrypto.prototype.digest;
    SubtleCrypto.prototype.digest = async function patchedDigest(...args) {
      const digest = await originalDigest.apply(this, args);
      controller.abort();
      return digest;
    };
    let result;
    try {
      result = await call(fixture, { signal: controller.signal });
    } finally {
      SubtleCrypto.prototype.digest = originalDigest;
    }
    assertFailure(result, "aborted");
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
      `GET /dav/${BLOB_REL}`,
    ]);
  });

  // Unsupported, changed, wrong, missing or unreadable vaults stop before the blob GET.
  const vaultCases = [
    ["encrypted", { vault: JSON.stringify({ format: 4, vault: HEADER.vault }) }, "encrypted-vault"],
    ["future", { vault: JSON.stringify({ format: 5, vault: HEADER.vault }) }, "unsupported-vault"],
    ["old", { vault: JSON.stringify({ format: 1, vault: HEADER.vault }) }, "unsupported-vault"],
    ["changed-bytes", { vault: Buffer.concat([PINNED, Buffer.from("\n")]) }, "vault-changed"],
    ["changed-whitespace", {
      vault: Buffer.from('{ "format": 2, "vault": "' + HEADER.vault + '" }\n'),
    }, "vault-changed"],
    ["wrong", { vault: JSON.stringify({ format: 2, vault: "01a2a4ce-fed9-731a-bbfb-ffffffffffff" }) }, "wrong-vault"],
    ["malformed", { vault: "{" }, "malformed-vault"],
    ["missing", { vaultHook: ({ respond }) => { respond(404); return true; } }, "vault-missing"],
    ["denied401", {
      vaultHook: ({ respond }) => { respond(401, { "WWW-Authenticate": 'Basic realm="lists"' }); return true; },
    }, "unauthorized"],
    ["denied403", { vaultHook: ({ respond }) => { respond(403); return true; } }, "forbidden"],
    ["unreadable500", { vaultHook: ({ respond }) => { respond(500); return true; } }, "vault-unreadable"],
    ["unreadable-large", { vault: Buffer.alloc(600, 0x20) }, "vault-unreadable"],
    ["redirect", {
      vaultHook: ({ respond }) => {
        respond(302, { Location: "http://127.0.0.1:1/outside/vault.json" });
        return true;
      },
    }, "vault-unreadable"],
  ];
  for (const [name, config, reason] of vaultCases) {
    await withFixture(config, async (fixture) => {
      const before = hashTree(fixture.dir);
      const result = await call(fixture);
      assertFailure(result, reason);
      assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`),
        ["GET /dav/lists/vault.json"], `${name} must stop before blob GET`);
      assertTransportShape(fixture.requests);
      assert.deepEqual(hashTree(fixture.dir), before, `${name} must not mutate fixture`);
    });
  }

  // Malformed native metadata, bad limits and over-limit metadata never reach the network.
  await withFixture({}, async (fixture) => {
    const badMetadata = [
      ["uppercase-sha", { ...META, sha256: SHA256.toUpperCase() }],
      ["short-sha", { ...META, sha256: "a".repeat(63) }],
      ["long-sha", { ...META, sha256: "a".repeat(65) }],
      ["nonhex-sha", { ...META, sha256: "g".repeat(64) }],
      ["sha-number", { ...META, sha256: 12 }],
      ["size-zero", { ...META, size: 0 }],
      ["size-negative", { ...META, size: -1 }],
      ["size-float", { ...META, size: 1.5 }],
      ["size-string", { ...META, size: String(BLOB.length) }],
      ["size-unsafe", { ...META, size: Number.MAX_SAFE_INTEGER + 1 }],
      ["missing-sha", { size: BLOB.length }],
      ["missing-size", { sha256: SHA256 }],
      ["null", null],
      ["string", "metadata"],
      ["array", []],
    ];
    for (const [name, metadata] of badMetadata) {
      const result = await call(fixture, { metadata });
      assertFailure(result, "invalid-metadata");
      assert.equal(fixture.requests.length, 0, `${name} must not send a request`);
    }
    const overDefault = await call(fixture, { metadata: { ...META, size: MAX_ATTACHMENT_BYTES + 1 } });
    assertFailure(overDefault, "oversized");
    assert.equal(fixture.requests.length, 0);
    const overCallerLimit = await call(fixture, { maxBytes: 16 });
    assertFailure(overCallerLimit, "oversized");
    assert.equal(fixture.requests.length, 0);
    const badLimit = await call(fixture, { maxBytes: 0 });
    assertFailure(badLimit, "invalid-limit");
    const badCredentials = await call(fixture, { username: "bad:user", password: "x" });
    assertFailure(badCredentials, "invalid-credentials");
    assert.equal(fixture.requests.length, 0);
  });

  // Invalid or non-canonical endpoints never reach the network.
  await withFixture({}, async (fixture) => {
    const endpoints = [
      ["missing", "", "canonical"],
      ["whitespace", ` ${fixture.endpoint}`, "canonical"],
      ["malformed", "not a url", "malformed"],
      ["userinfo", "https://user:pass@example.test/dav/", "userinfo"],
      ["query", `${fixture.origin}/dav/?x=1`, "canonical"],
      ["fragment", `${fixture.origin}/dav/#x`, "canonical"],
      ["insecure", "http://example.test/dav/", "transport"],
      ["ftp", "ftp://example.test/dav/", "transport"],
      ["double-slash", `${fixture.origin}/dav//`, "path"],
    ];
    for (const [name, endpoint, cause] of endpoints) {
      const result = await call(fixture, { endpoint });
      assertFailure(result, "invalid-endpoint");
      assert.equal(result.causeName, cause, `${name}: ${JSON.stringify(result)}`);
      assert.equal(fixture.requests.length, 0, `${name} must not send a request`);
    }
  });

  // Missing, truncated, corrupt, oversized and blocked responses never expose bytes/blob.
  const blobCases = [
    ["missing", { includeBlob: false }, "missing"],
    ["denied401", { blobHook: ({ respond }) => { respond(401); return true; } }, "unauthorized"],
    ["denied403", { blobHook: ({ respond }) => { respond(403); return true; } }, "forbidden"],
    ["status500", { blobHook: ({ respond }) => { respond(500); return true; } }, "http-status"],
    ["redirect", {
      blobHook: ({ respond }) => {
        respond(302, { Location: "http://127.0.0.1:1/outside/blob" });
        return true;
      },
    }, "network-or-cors"],
    ["truncated-declared", {
      blobHook: ({ respond, data }) => {
        const short = data.subarray(0, data.length - 1);
        respond(200, { "Content-Length": String(short.length) }, short);
        return true;
      },
    }, "truncated"],
    ["truncated-stream", {
      blobHook: ({ data, res }) => {
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
        res.write(data.subarray(0, data.length - 1));
        res.end();
        return true;
      },
    }, "truncated"],
    ["corrupt", {
      blobHook: ({ respond, data }) => {
        const altered = Buffer.from(data);
        altered[0] ^= 0x20;
        respond(200, { "Content-Type": "application/octet-stream" }, altered);
        return true;
      },
    }, "corrupt"],
    ["oversized-declared", {
      blobHook: ({ respond, data }) => {
        const extra = Buffer.concat([data, Buffer.from([0])]);
        respond(200, { "Content-Length": String(extra.length) }, extra);
        return true;
      },
    }, "oversized"],
    ["oversized-stream", {
      blobHook: ({ data, res }) => {
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Cache-Control": "no-store" });
        res.write(Buffer.concat([data, Buffer.from([0])]));
        res.end();
        return true;
      },
    }, "oversized"],
    ["interrupted", {
      blobHook: ({ data, res, req }) => {
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(data.length),
          "Cache-Control": "no-store",
        });
        res.write(data.subarray(0, 4));
        setTimeout(() => req.socket.destroy(), 10);
        return true;
      },
    }, "network-or-cors"],
  ];
  for (const [name, config, reason] of blobCases) {
    await withFixture(config, async (fixture) => {
      const before = hashTree(fixture.dir);
      const result = await call(fixture);
      assertFailure(result, reason);
      assert.equal(result.path, BLOB_REL);
      assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
        "GET /dav/lists/vault.json",
        `GET /dav/${BLOB_REL}`,
      ], `${name} must issue only vault and blob GETs`);
      assertTransportShape(fixture.requests);
      assert.deepEqual(hashTree(fixture.dir), before, `${name} must not mutate fixture`);
    });
  }

  // Wrong pinned header (valid format 2 but different vault) is a pin failure too.
  await withFixture({}, async (fixture) => {
    const wrongPin = Buffer.from(JSON.stringify({ format: 2, vault: "01a2a4ce-fed9-731a-bbfb-ffffffffffff" }));
    const result = await call(fixture, { vaultHeader: wrongPin });
    assertFailure(result, "wrong-vault");
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
    ]);
  });

  console.log("PASS WebDAV attachment transport: exact-origin canonical GET, pinned format-2 vault, bounded verified SHA-256, abort and failure cases");
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
