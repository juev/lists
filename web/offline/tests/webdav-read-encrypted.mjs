// Real-Chromium encrypted (format-4) inventory checks against the native Rust
// fixture served read-only on loopback HTTP. No fixture mutation, no writes.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { sealedLength, unlockSealedVault } from "../webdav-seal.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const FIXTURE = path.join(__dirname, "fixtures", "webdav-encrypted");
const MANIFEST = JSON.parse(fs.readFileSync(path.join(FIXTURE, "manifest.json"), "utf8"));
const PASS = MANIFEST.passphrase;
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright-core");
const chromiumPath = [
  process.env.CHROMIUM,
  "/opt/hermes/tools/chromium-1254/chrome-linux64/chrome",
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
].filter(Boolean).find((candidate) => {
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
});
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");

const sha = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const files = new Map();
const walk = (directory, relative) => {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(full, rel);
    else files.set(rel, fs.readFileSync(full));
  }
};
walk(path.join(FIXTURE, "vault"), "");
const ORIGINAL = new Map([...files].map(([key, value]) => [key, Buffer.from(value)]));
const HEADER_RAW = files.get("lists/vault.json");
const HEADER = JSON.parse(HEADER_RAW.toString("utf8"));
assert.equal(HEADER.format, 4);
for (const row of MANIFEST.files) {
  const bytes = fs.readFileSync(path.join(FIXTURE, row.path));
  assert.equal(bytes.length, row.size, row.path);
  assert.equal(sha(bytes), row.sha256, row.path);
}

function xmlEscape(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function listingXml(collectionPath, names) {
  const entry = (href, collection) => `<D:response><D:href>${xmlEscape(href)}</D:href>`
    + "<D:propstat><D:prop><D:resourcetype>"
    + (collection ? "<D:collection/>" : "")
    + "</D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">`
    + entry(collectionPath, true)
    + names.map((name) => entry(`${collectionPath}${encodeURIComponent(name)}`, false)).join("")
    + "</D:multistatus>";
}

async function startServer() {
  const state = { files: new Map(files), requests: [] };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = url.pathname;
    state.requests.push({ method: req.method, path: pathname, url: req.url });
    if (pathname === "/blank") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><title>encrypted read test</title>");
      return;
    }
    if (pathname.startsWith("/offline/")) {
      const target = path.resolve(APP_ROOT, pathname.slice("/offline/".length));
      if (target.startsWith(APP_ROOT + path.sep)) {
        try {
          const payload = fs.readFileSync(target);
          const type = target.endsWith(".mjs") || target.endsWith(".js")
            ? "text/javascript; charset=utf-8" : "application/octet-stream";
          res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
          res.end(payload);
          return;
        } catch { /* 404 */ }
      }
      res.writeHead(404).end();
      return;
    }
    if (pathname.startsWith("/dav/")) {
      const rel = pathname.slice("/dav/".length);
      if (req.method === "GET") {
        if (!state.files.has(rel)) { res.writeHead(404).end(); return; }
        const payload = state.files.get(rel);
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": payload.length });
        res.end(payload);
        return;
      }
      if (req.method === "PROPFIND") {
        const match = /^(lists\/(?:log|snap)|lists\/v1\/(?:log|snap))\/$/.exec(rel);
        if (!match) { res.writeHead(404).end(); return; }
        const collection = `${match[1]}/`;
        const names = [];
        for (const file of state.files.keys()) {
          if (!file.startsWith(collection)) continue;
          const rest = file.slice(collection.length);
          if (!rest || rest.includes("/")) continue;
          names.push(rest);
        }
        names.sort();
        if (!names.length) { res.writeHead(404).end(); return; }
        let xml = listingXml(`/dav/${collection}`, names);
        if (collection === "lists/log/" && state.logListingBytes) {
          xml += " ".repeat(state.logListingBytes - Buffer.byteLength(xml));
        }
        res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
        res.end(Buffer.from(xml));
        return;
      }
      res.writeHead(405).end();
      return;
    }
    res.writeHead(404).end();
  });
  server.on("clientError", () => {});
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    origin: `http://127.0.0.1:${port}`,
    endpoint: `http://127.0.0.1:${port}/dav/`,
    state,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function readVia(page, endpoint, passphrase, kind = "inventory") {
  return page.evaluate(async ({ endpoint, passphrase, kind }) => {
    const module = await import("/offline/webdav-read.mjs");
    const fn = kind === "inventory" ? module.readWebdavInventory : module.readWebdavVault;
    try {
      const options = { endpoint, username: "probe", password: "dummy-secret-521" };
      if (passphrase !== null) options.passphrase = passphrase;
      const result = await fn(options);
      return {
        ok: true,
        endpoint: result.endpoint,
        vault: result.vault,
        vaultHeader: result.vaultHeader ? Array.from(result.vaultHeader) : null,
        strict: result.strict,
        complete: result.complete,
        appendCapacity: result.appendCapacity,
        applied: result.applied,
        cursors: result.cursors,
        snapshotCovers: result.snapshotCovers ?? null,
        registers: result.registers instanceof Map
          ? [...result.registers.entries()].map(([key, value]) => [key, value])
          : result.registers,
        collections: result.collections,
        sources: result.sources,
        sourcePaths: result.sourcePaths ?? null,
        listedPaths: result.listedPaths ?? null,
        identity: result.identity,
      };
    } catch (error) {
      return { ok: false, code: error?.code ?? null, message: error?.message ?? String(error) };
    }
  }, { endpoint, passphrase, kind });
}

const registerMap = (rows) => new Map(rows);
const sourceFor = (result, path) => result.sources.find((source) => source.path === path) ?? null;

async function main() {
  const browser = await chromium.launch({ executablePath: chromiumPath, headless: true, args: ["--no-sandbox"] });
  const server = await startServer();
  const context = await browser.newContext();
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  try {
    await page.goto(`${server.origin}/blank`, { waitUntil: "load" });

    // Strict encrypted inventory: authenticated, raw-wire sources, full register map.
    server.state.requests.length = 0;
    const strict = await readVia(page, server.endpoint, PASS);
    assert.equal(strict.ok, true, JSON.stringify(strict));
    assert.deepEqual(strict.vault, { format: 4, id: HEADER.vault, root: "lists" });
    assert.equal(strict.strict, true);
    assert.equal(strict.complete, true);
    assert.ok(Number.isSafeInteger(strict.appendCapacity));
    assert.deepEqual(strict.vaultHeader, Array.from(HEADER_RAW));
    assert.deepEqual(strict.applied, [
      { kind: "snapshot", device: "48d87291afd4", seq: 1, changes: 159, root: "lists" },
      { kind: "log", device: "48d87291afd4", seq: 2, changes: 4, root: "lists" },
    ]);
    assert.deepEqual(strict.cursors, { "1472e9d06223": 2, "48d87291afd4": 2 });
    assert.deepEqual(strict.snapshotCovers, {
      "48d87291afd4": { "1472e9d06223": 2, "48d87291afd4": 1 },
    });
    assert.equal(strict.registers.length, 163);
    const registers = registerMap(strict.registers);
    assert.equal(registers.get("task\0" + "01a2a4ce-fe9d-75ab-998b-984baf5a2764\0title").value,
      "Call electrician about outlets");
    const tailTask = strict.registers.find(([, row]) => row.kind === "task" && row.field === "title"
      && row.value === "Encrypted tail task");
    assert.ok(tailTask, "tail task title decrypted from authenticated encrypted log");
    const tailId = tailTask[1].id;
    assert.equal(registers.get(`task\0${tailId}\0notes`).value, "Encrypted tail note");
    assert.equal(registers.get(`task\0${tailId}\0list`).value, "inbox");
    assert.ok(registers.get(`task\u000001a2a4ce-febd-7589-957b-4dc3b2b3cf37\u0000deleted`).value, "Trash register preserved");
    assert.equal(JSON.stringify({ ...strict, registers: undefined }).includes(PASS), false,
      "inventory result carries no passphrase");
    assert.deepEqual(Object.keys(strict.collections).sort(), [
      "lists/log", "lists/snap", "lists/v1/log", "lists/v1/snap",
    ]);
    assert.deepEqual(strict.collections["lists/log"], {
      present: true, status: 207, names: ["48d87291afd4-0000000001.snap", "48d87291afd4-0000000002.jsonl"],
    });
    assert.deepEqual(strict.collections["lists/snap"], {
      present: true, status: 207, names: ["48d87291afd4-0000000001.jsonl"],
    });
    assert.deepEqual(strict.collections["lists/v1/log"], { present: false, status: 404, names: [] });
    assert.deepEqual(strict.collections["lists/v1/snap"], { present: false, status: 404, names: [] });
    for (const [sourcePath, raw] of [
      ["lists/vault.json", HEADER_RAW],
      ["lists/snap/48d87291afd4-0000000001.jsonl", ORIGINAL.get("lists/snap/48d87291afd4-0000000001.jsonl")],
      ["lists/log/48d87291afd4-0000000002.jsonl", ORIGINAL.get("lists/log/48d87291afd4-0000000002.jsonl")],
    ]) {
      const source = sourceFor(strict, sourcePath);
      assert.ok(source, `source path ${sourcePath}`);
      assert.equal(source.size, raw.length, `${sourcePath} raw wire size`);
      assert.equal(source.sha256, sha(raw), `${sourcePath} raw wire sha256`);
      assert.notEqual(source.sha256, sha(Buffer.from("")), sourcePath);
    }
    assert.equal(sourceFor(strict, "lists/log/48d87291afd4-0000000002.jsonl").device, "48d87291afd4");
    assert.equal(sourceFor(strict, "lists/log/48d87291afd4-0000000002.jsonl").seq, 2);
    assert.deepEqual(strict.sourcePaths, [
      "lists/vault.json",
      "lists/snap/48d87291afd4-0000000001.jsonl",
      "lists/log/48d87291afd4-0000000002.jsonl",
    ]);
    assert.deepEqual(strict.listedPaths, [
      "lists/log/48d87291afd4-0000000001.snap",
      "lists/log/48d87291afd4-0000000002.jsonl",
      "lists/snap/48d87291afd4-0000000001.jsonl",
      "lists/vault.json",
    ]);
    assert.equal(typeof strict.identity, "string");
    assert.match(strict.identity, /^[0-9a-f]{64}$/);
    assert.equal(server.state.requests.some((item) => !["GET", "PROPFIND"].includes(item.method)), false,
      "encrypted inventory is read-only");
    assert.equal(server.state.requests.filter((item) => item.path === "/dav/lists/vault.json").length, 1);

    // Ordinary encrypted inventory agrees on registers; stable raw-wire identity.
    server.state.requests.length = 0;
    const ordinary = await readVia(page, server.endpoint, PASS, "vault");
    assert.equal(ordinary.ok, true, JSON.stringify(ordinary));
    assert.deepEqual(ordinary.vault, { format: 4, id: HEADER.vault, root: "lists" });
    assert.deepEqual(ordinary.registers, strict.registers);
    assert.deepEqual(ordinary.applied, strict.applied);
    assert.equal(server.state.requests.some((item) => !["GET", "PROPFIND"].includes(item.method)), false);
    const again = await readVia(page, server.endpoint, PASS);
    assert.equal(again.identity, strict.identity, "identity is stable across identical raw bytes");
    assert.equal(server.state.files.size, ORIGINAL.size);
    for (const [key, value] of ORIGINAL) assert.deepEqual(server.state.files.get(key), value, "fixture unchanged");

    const marker = "lists/log/48d87291afd4-0000000001.snap";
    server.state.files.set(marker, Buffer.of(1));
    for (const kind of ["inventory", "vault"]) {
      assert.equal((await readVia(page, server.endpoint, PASS, kind)).code, "invalid-snapshot-marker");
    }
    server.state.files.set(marker, ORIGINAL.get(marker));
    server.state.logListingBytes = 1024 * 1024 - 10;
    const crowded = await readVia(page, server.endpoint, PASS);
    assert.equal(crowded.ok, true);
    assert.equal(crowded.appendCapacity, 0, "listing with no bounded space must remain read-only");
    delete server.state.logListingBytes;

    // Missing/wrong passphrase fail after vault.json only, with no journal reads.
    for (const [passphrase, code] of [[null, "encrypted-vault"], ["", "encrypted-vault"], ["wrong", "wrong-passphrase"]]) {
      server.state.requests.length = 0;
      const failed = await readVia(page, server.endpoint, passphrase);
      assert.equal(failed.ok, false, `${code}: ${JSON.stringify(failed)}`);
      assert.equal(failed.code, code);
      assert.deepEqual(server.state.requests.map((item) => `${item.method} ${item.path}`), [
        "GET /dav/lists/vault.json",
      ], `${code} must stop at vault.json`);
      const failedOrdinary = await readVia(page, server.endpoint, passphrase, "vault");
      assert.equal(failedOrdinary.code, code);
    }
    server.state.requests.length = 0;
    const malformedPassphrase = await readVia(page, server.endpoint, "bad\ud800");
    assert.equal(malformedPassphrase.code, "invalid-passphrase");
    assert.deepEqual(server.state.requests.map((item) => `${item.method} ${item.path}`), [
      "GET /dav/lists/vault.json",
    ]);

    server.state.files.set("lists/vault.json", Buffer.from(JSON.stringify({ format: 2, vault: HEADER.vault })));
    server.state.requests.length = 0;
    assert.equal((await readVia(page, server.endpoint, PASS)).code, "vault-changed");
    assert.deepEqual(server.state.requests.map((item) => item.path), ["/dav/lists/vault.json"]);
    server.state.files.set("lists/vault.json", HEADER_RAW);

    // Tampered ciphertext, moved/foreign path and plaintext bytes fail authentication.
    const tamperCases = [
      ["tampered-log", "lists/log/48d87291afd4-0000000002.jsonl", (raw) => {
        const out = Buffer.from(raw); out[out.length - 1] ^= 1; return out;
      }],
      ["plaintext-log", "lists/log/48d87291afd4-0000000002.jsonl", () => Buffer.from(
        '{"v":2,"device":"48d87291afd4","seq":2,"count":0}\n',
      )],
      ["tampered-snapshot", "lists/snap/48d87291afd4-0000000001.jsonl", (raw) => {
        const out = Buffer.from(raw); out[30] ^= 1; return out;
      }],
    ];
    for (const [name, filePath, mutate] of tamperCases) {
      server.state.files.set(filePath, mutate(ORIGINAL.get(filePath)));
      for (const kind of ["inventory", "vault"]) {
        const failed = await readVia(page, server.endpoint, PASS, kind);
        assert.equal(failed.ok, false, `${name}/${kind}: ${JSON.stringify(failed)}`);
        assert.equal(failed.code, "authentication-failed", `${name}/${kind}`);
      }
      server.state.files.set(filePath, Buffer.from(ORIGINAL.get(filePath)));
    }
    const logPath = "lists/log/48d87291afd4-0000000002.jsonl";
    const logPlain = await (async () => {
      const codec = await unlockSealedVault(PASS, HEADER.vault, HEADER);
      return codec.open(logPath, new Uint8Array(ORIGINAL.get(logPath)));
    })();
    server.state.files.set(logPath, Buffer.from(
      (await unlockSealedVault(PASS, HEADER.vault, HEADER)).seal("lists/log/wrong-path.jsonl", logPlain),
    ));
    const moved = await readVia(page, server.endpoint, PASS);
    assert.equal(moved.ok, false);
    assert.equal(moved.code, "authentication-failed", "ciphertext is bound to its logical path");
    server.state.files.set(logPath, Buffer.from(ORIGINAL.get(logPath)));

    // An authenticated native integer with no exact JS representation must not be rewritten.
    const codec = await unlockSealedVault(PASS, HEADER.vault, HEADER);
    const tail = Buffer.from(logPlain).toString("utf8").replace('"Encrypted tail note"', "9007199254740993");
    assert.ok(tail.includes("9007199254740993"));
    server.state.files.set(logPath, Buffer.from(codec.seal(logPath, new TextEncoder().encode(tail))));
    assert.equal((await readVia(page, server.endpoint, PASS)).code, "corrupt-batch");
    server.state.files.set(logPath, Buffer.from(ORIGINAL.get(logPath)));

    // Same plaintext resealed under a fresh nonce keeps registers but changes raw-wire identity.
    const resealed = await (async () => {
      const codec = await unlockSealedVault(PASS, HEADER.vault, HEADER);
      return Buffer.from(codec.seal(logPath, logPlain));
    })();
    assert.equal(sealedLength(logPlain.byteLength), resealed.length);
    assert.notEqual(sha(resealed), sha(ORIGINAL.get(logPath)));
    server.state.files.set(logPath, resealed);
    const changed = await readVia(page, server.endpoint, PASS);
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.deepEqual(changed.registers, strict.registers, "plain registers unchanged by fresh seal");
    assert.notEqual(changed.identity, strict.identity, "raw-wire identity follows sealed bytes");
    assert.equal(sourceFor(changed, logPath).sha256, sha(resealed));
    server.state.files.set(logPath, Buffer.from(ORIGINAL.get(logPath)));

    assert.deepEqual(pageErrors, []);
    console.log("PASS WebDAV encrypted read: strict+ordinary, auth/path fail-closed, raw-wire identity, no writes");
  } finally {
    await context.close();
    await server.close();
    await browser.close();
  }
}

main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
