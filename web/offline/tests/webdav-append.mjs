// Production WebDAV packed-append transport checks against a loopback fixture.
// No browser, IndexedDB, external server, fixture mutation or credentials store.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { appendWebdavBatch } from "../webdav-append.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PINNED = fs.readFileSync(path.join(__dirname, "fixtures", "webdav", "vault", "lists", "vault.json"));
const PINNED_TEXT = PINNED.toString("utf8");
const HEADER = JSON.parse(PINNED_TEXT);
assert.equal(HEADER.format, 2);
assert.equal(typeof HEADER.vault, "string");

const CREDENTIALS = { username: "probe", password: "dummy-secret-521" };
const EXPECTED_AUTH = `Basic ${Buffer.from(`${CREDENTIALS.username}:${CREDENTIALS.password}`).toString("base64")}`;
const DEVICE = "abcdef012345";
const LOG_PATH = `lists/log/${DEVICE}-0000000001.jsonl`;
const encoder = new TextEncoder();
const BATCH = encoder.encode(
  `{"v":2,"device":"${DEVICE}","seq":1,"count":1}\n`
  + `{"k":"task","i":"task/1","f":"title","v":"Browser append","t":"000001e00000-0000-${DEVICE}"}\n`,
);
const COLLISION = encoder.encode(
  new TextDecoder().decode(BATCH).replace(`"seq":1,"count":1`, `"count":1,"seq":1`),
);
assert.equal(COLLISION.byteLength, BATCH.byteLength);
assert.notDeepEqual(Buffer.from(COLLISION), Buffer.from(BATCH));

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
  vaultHeader: PINNED,
  path: LOG_PATH,
  bytes: BATCH,
  ...extra,
});

function assertTransportShape(requests) {
  for (const item of requests) {
    assert.ok(["GET", "PUT"].includes(item.method), `unexpected method ${item.method}`);
    assert.ok(item.path.startsWith("/dav/lists/"), `unexpected path ${item.path}`);
    const url = new URL(item.url, "http://127.0.0.1");
    assert.equal(url.search, "", "no query in request URL");
    assert.equal(url.hash, "", "no fragment in request URL");
    assert.equal(item.headers.cookie, undefined, "no ambient cookie");
    assert.equal(item.headers["proxy-authorization"], undefined, "no ambient proxy credentials");
    if (item.method === "PUT") {
      assert.equal(item.headers["if-none-match"], "*", "conditional create only");
      assert.equal(item.headers["content-type"], "application/octet-stream");
    }
  }
}

async function main() {
  // Conditional create, exact readback, receipt, then repeat no-op with no credentials.
  await withFixture({}, async (fixture) => {
    const first = await call(fixture);
    assert.deepEqual(first, {
      state: "acked", reason: null, wrote: true, httpStatus: 201, path: LOG_PATH,
      readback: true, verifiedBytes: BATCH.byteLength, causeName: null,
    });
    assert.deepEqual(fixture.state.files.get(LOG_PATH), Buffer.from(BATCH));
    assertTransportShape(fixture.requests);
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
      `PUT /dav/${LOG_PATH}`,
      `GET /dav/${LOG_PATH}`,
      "GET /dav/lists/vault.json",
    ]);
    assert.equal(fixture.requests[1].headers.authorization, EXPECTED_AUTH);
    assert.deepEqual(fixture.requests[1].body, Buffer.from(BATCH));

    const before = Buffer.from(fixture.state.files.get(LOG_PATH));
    const second = await call(fixture, { username: undefined, password: undefined });
    assert.equal(second.state, "acked");
    assert.equal(second.httpStatus, 412);
    assert.equal(second.wrote, false);
    assert.equal(second.readback, true);
    assert.equal(second.verifiedBytes, BATCH.byteLength);
    assert.deepEqual(fixture.state.files.get(LOG_PATH), before, "repeat append must not overwrite");
    assert.equal(fixture.requests.length, 8);
    for (const item of fixture.requests.slice(4)) {
      assert.equal(item.headers.authorization, undefined, "no ambient authorization");
    }
    assert.deepEqual(
      fixture.requests.filter((item) => item.method === "PUT").map((item) => item.headers["if-none-match"]),
      ["*", "*"],
    );
    assertTransportShape(fixture.requests);
  });

  // Lost response after commit stays ambiguous; retry uses the same conditional create.
  let dropped = false;
  await withFixture({
    hook: {
      put: ({ state, req, rel, body }) => {
        if (dropped) return false;
        dropped = true;
        state.files.set(rel, Buffer.from(body));
        req.socket.destroy();
        return true;
      },
    },
  }, async (fixture) => {
    const lost = await call(fixture);
    assert.equal(lost.state, "pending");
    assert.equal(lost.reason, "lost-response");
    assert.equal(lost.wrote, null);
    assert.equal(lost.httpStatus, null);
    assert.equal(lost.readback, false);
    assert.equal(lost.verifiedBytes, 0);
    assert.deepEqual(fixture.state.files.get(LOG_PATH), Buffer.from(BATCH));
    assert.equal(fixture.requests.length, 2, "no readback or ack after a lost reply");

    const retry = await call(fixture);
    assert.equal(retry.state, "acked");
    assert.equal(retry.httpStatus, 412);
    assert.equal(retry.wrote, false);
    assert.equal(retry.readback, true);
    assert.equal(retry.verifiedBytes, BATCH.byteLength);
    assert.deepEqual(fixture.state.files.get(LOG_PATH), Buffer.from(BATCH));
    assert.equal(fixture.requests.length, 6);
    assertTransportShape(fixture.requests);
  });

  // Equal-length byte collision on 412 is refused and never overwritten.
  await withFixture({ files: { [LOG_PATH]: COLLISION } }, async (fixture) => {
    const result = await call(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "byte-conflict");
    assert.equal(result.wrote, false);
    assert.equal(result.httpStatus, 412);
    assert.equal(result.readback, false);
    assert.equal(result.verifiedBytes, 0);
    assert.deepEqual(fixture.state.files.get(LOG_PATH), Buffer.from(COLLISION));
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
      `PUT /dav/${LOG_PATH}`,
      `GET /dav/${LOG_PATH}`,
    ]);
    assertTransportShape(fixture.requests);
  });

  // Mismatched readback after 201 is never acknowledged.
  await withFixture({
    hook: {
      afterStore: ({ state, rel }) => {
        const damaged = Buffer.from(state.files.get(rel));
        damaged[damaged.length - 1] = 0x58;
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
    assert.notDeepEqual(fixture.state.files.get(LOG_PATH), Buffer.from(BATCH));
    assert.equal(fixture.requests.length, 3);
    assertTransportShape(fixture.requests);
  });

  // Missing or unreadable readback after 201 is a strong failure.
  for (const [status, reason] of [[404, "readback-missing"], [500, "readback-unreadable"]]) {
    await withFixture({
      hook: { getLog: ({ respond }) => { respond(status); return true; } },
    }, async (fixture) => {
      const result = await call(fixture);
      assert.equal(result.state, "failed");
      assert.equal(result.reason, reason);
      assert.equal(result.wrote, true);
      assert.equal(result.httpStatus, 201);
      assert.equal(result.readback, false);
      assert.equal(fixture.requests.length, 3);
      assertTransportShape(fixture.requests);
    });
  }

  // Pre-aborted signal sends nothing and does not claim a write.
  await withFixture({}, async (fixture) => {
    const controller = new AbortController();
    controller.abort();
    const result = await call(fixture, { signal: controller.signal });
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "aborted");
    assert.equal(result.wrote, false);
    assert.equal(result.httpStatus, null);
    assert.equal(result.readback, false);
    assert.equal(fixture.requests.length, 0);
    assert.equal(fixture.state.files.size, 0);
  });

  // Changed, unsupported, encrypted, denied and unreadable vaults never put.
  const vaultCases = [
    ["encrypted", { vault: JSON.stringify({ format: 4, vault: HEADER.vault }) }, "encrypted-vault"],
    ["future", { vault: JSON.stringify({ format: 5, vault: HEADER.vault }) }, "unsupported-vault"],
    ["old", { vault: JSON.stringify({ format: 1, vault: HEADER.vault }) }, "unsupported-vault"],
    ["changed", { vault: Buffer.concat([PINNED, Buffer.from("\n")]) }, "vault-changed"],
    ["wrong", { vault: JSON.stringify({ format: 2, vault: "01a2a4ce-fed9-731a-bbfb-ffffffffffff" }) }, "wrong-vault"],
    ["malformed", { vault: "{" }, "malformed-vault"],
    ["missing", { hook: { vault: ({ respond }) => { respond(404); return true; } } }, "vault-missing"],
    ["denied401", { hook: { vault: ({ respond }) => { respond(401, { "WWW-Authenticate": "Basic realm=\"lists\"" }); return true; } } }, "unauthorized"],
    ["denied403", { hook: { vault: ({ respond }) => { respond(403); return true; } } }, "forbidden"],
    ["unreadable500", { hook: { vault: ({ respond }) => { respond(500); return true; } } }, "vault-unreadable"],
    ["unreadable-large", { vault: Buffer.alloc(600, 0x20) }, "vault-unreadable"],
    ["redirect", { hook: { vault: ({ respond, record }) => {
      respond(302, { Location: `${record.url.slice(0, record.url.indexOf("/dav/"))}/outside/vault.json` });
      return true;
    } } }, "vault-unreadable"],
  ];
  for (const [name, config, reason] of vaultCases) {
    await withFixture(config, async (fixture) => {
      const result = await call(fixture);
      assert.equal(result.state, "failed", name);
      assert.equal(result.reason, reason, `${name}: ${JSON.stringify(result)}`);
      assert.equal(result.wrote, false, name);
      assert.equal(result.readback, false, name);
      assert.equal(fixture.state.files.has(LOG_PATH), false, `${name} must not write`);
      assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`),
        ["GET /dav/lists/vault.json"], `${name} must stop before PUT`);
      assertTransportShape(fixture.requests);
    });
  }

  // Vault change after readback but before ack prevents the receipt.
  let logGets = 0;
  await withFixture({
    hook: {
      getLog: ({ state }) => {
        logGets += 1;
        if (logGets === 1) state.vault = Buffer.from(JSON.stringify({ format: 4, vault: HEADER.vault }));
        return false;
      },
    },
  }, async (fixture) => {
    const result = await call(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "encrypted-vault");
    assert.equal(result.wrote, true);
    assert.equal(result.httpStatus, 201);
    assert.equal(result.readback, true);
    assert.equal(result.verifiedBytes, BATCH.byteLength);
    assert.deepEqual(fixture.state.files.get(LOG_PATH), Buffer.from(BATCH));
    assert.deepEqual(fixture.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
      `PUT /dav/${LOG_PATH}`,
      `GET /dav/${LOG_PATH}`,
      "GET /dav/lists/vault.json",
    ]);
    assertTransportShape(fixture.requests);
  });

  // Unreadable header immediately before ack also prevents the receipt.
  let vaultGets = 0;
  await withFixture({
    hook: {
      vault: ({ respond }) => {
        vaultGets += 1;
        if (vaultGets === 2) { respond(500); return true; }
        return false;
      },
    },
  }, async (fixture) => {
    const result = await call(fixture);
    assert.equal(result.state, "failed");
    assert.equal(result.reason, "vault-unreadable");
    assert.equal(result.wrote, true);
    assert.equal(result.httpStatus, 201);
    assert.equal(result.readback, true);
    assert.equal(result.verifiedBytes, BATCH.byteLength);
    assert.equal(fixture.requests.length, 4);
    assertTransportShape(fixture.requests);
  });

  // Local validation rejects bad URLs, paths, bodies and credentials before any request.
  await withFixture({}, async (fixture) => {
    const tooLarge = new Uint8Array(1024 * 1024 + 1);
    const bad = [
      [{ endpoint: `${fixture.endpoint}?x=1` }, "invalid-endpoint"],
      [{ endpoint: fixture.endpoint.replace("http://", "http://user:pw@") }, "invalid-endpoint"],
      [{ endpoint: fixture.endpoint.replace("http://127.0.0.1", "http://example.com") }, "invalid-endpoint"],
      [{ endpoint: "ftp://127.0.0.1/dav/" }, "invalid-endpoint"],
      [{ endpoint: `${fixture.endpoint}#fragment` }, "invalid-endpoint"],
      [{ path: `lists/log/${DEVICE}-0000000000.jsonl` }, "invalid-path"],
      [{ path: "lists/log/../lists/vault.json" }, "invalid-path"],
      [{ path: `${LOG_PATH}?x=1` }, "invalid-path"],
      [{ path: `lists/log/${DEVICE}-0000000001.jsonl/extra` }, "invalid-path"],
      [{ bytes: new Uint8Array() }, "invalid-bytes"],
      [{ bytes: tooLarge }, "request-too-large"],
      [{ vaultHeader: JSON.stringify({ format: 4, vault: HEADER.vault }) }, "encrypted-vault"],
      [{ vaultHeader: "{" }, "malformed-vault"],
      [{ username: "probe", password: undefined }, "invalid-credentials"],
    ];
    for (const [extra, reason] of bad) {
      const result = await call(fixture, extra);
      assert.equal(result.state, "failed", reason);
      assert.equal(result.reason, reason, JSON.stringify(result));
      assert.equal(result.wrote, false, reason);
      assert.equal(fixture.requests.length, 0, `${reason} must not touch the network`);
    }
  });

  console.log(
    "PASS WebDAV packed append: conditional create/readback, lost reply retry, "
    + "equal-length collision, no-op, preabort, vault guards, no unconditional writes",
  );
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
