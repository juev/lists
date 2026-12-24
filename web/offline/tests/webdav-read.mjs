// Read-only WebDAV preview checks: real Chromium -> disposable WsgiDAV + native Rust oracle.
// Test-only WsgiDAV venv/Playwright; fixture inputs are hashed and never mutated.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const FIXTURE = process.env.WEBDAV_FIXTURE || path.resolve(__dirname, "fixtures", "webdav");
const ORIGINAL_VAULT = path.join(FIXTURE, "vault");
const WSGIDAV_PYTHON = process.env.WSGIDAV_PYTHON || "python3";
const PLAYWRIGHT = process.env.PLAYWRIGHT_PATH || "playwright-core";
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require(PLAYWRIGHT)); } catch {
  throw new Error("Playwright not found. Install playwright-core or set PLAYWRIGHT_PATH.");
}
const chromiumPath = [
  process.env.CHROMIUM,
  "/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome",
].filter(Boolean).find((candidate) => {
  try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
});
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hashTree = (root) => {
  const out = {};
  const walk = (dir, rel) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, nextRel);
      else {
        const bytes = fs.readFileSync(full);
        out[nextRel] = `${bytes.length}:${crypto.createHash("sha256").update(bytes).digest("hex")}`;
      }
    }
  };
  walk(root, "");
  return out;
};
const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const manifestTree = (manifest) => Object.fromEntries(
  manifest.files.filter((file) => file.path.startsWith("vault/"))
    .map((file) => [file.path.slice("vault/".length), `${file.size}:${file.sha256}`]),
);
function verifyManifest(base) {
  const manifest = JSON.parse(fs.readFileSync(path.join(base, "manifest.json"), "utf8"));
  assert.equal(manifest.schema, 1);
  for (const file of manifest.files) {
    const full = path.join(base, file.path);
    assert.ok(fs.existsSync(full), `manifest file missing: ${file.path}`);
    const bytes = fs.readFileSync(full);
    assert.equal(bytes.length, file.size, `size mismatch: ${file.path}`);
    assert.equal(sha256(bytes), file.sha256, `sha256 mismatch: ${file.path}`);
  }
  assert.deepEqual(hashTree(path.join(base, "vault")), manifestTree(manifest), "fixture vault must match manifest exactly");
  return manifest;
}
function loadOracle(base) {
  const text = fs.readFileSync(path.join(base, "oracle-fields.json"), "utf8");
  const rows = JSON.parse(text);
  assert.ok(Array.isArray(rows) && rows.length === 159);
  assert.equal(text, `${JSON.stringify(rows)}\n`, "oracle must be compact canonical JSON with trailing LF");
  const keys = rows.map(([kind, id, field]) => `${kind}\0${id}\0${field}`);
  assert.deepEqual(keys, [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), "oracle rows must be sorted");
  assert.equal(new Set(keys).size, rows.length, "oracle register keys must be unique");
  for (const row of rows) assert.equal(row.length, 5);
  return rows;
}
async function verifyNativeOriginal(manifest) {
  const native = process.env.WEBDAV_NATIVE_FIXTURE;
  if (!native) return;
  const provenance = manifest.provenance;
  assert.equal(sha256(fs.readFileSync(path.join(native, "vault-tree.json"))), provenance.nativeVaultTreeSha256);
  assert.equal(sha256(fs.readFileSync(path.join(native, "provenance.json"))), provenance.nativeProvenanceSha256);
  assert.equal(sha256(fs.readFileSync(path.join(native, "oracle-lists.sqlite"))), provenance.oracleSqliteSha256);
  for (const file of manifest.files.filter((entry) => entry.path.startsWith("vault/"))) {
    const bytes = fs.readFileSync(path.join(native, file.path));
    assert.equal(bytes.length, file.size, `native size mismatch: ${file.path}`);
    assert.equal(sha256(bytes), file.sha256, `native sha256 mismatch: ${file.path}`);
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(native, "oracle-lists.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT kind, id, field, value, stamp FROM fields").all()
      .map((row) => [row.kind, row.id, row.field, JSON.parse(row.value), row.stamp])
      .sort((a, b) => { const ka = a.slice(0, 3).join("\0"), kb = b.slice(0, 3).join("\0"); return ka < kb ? -1 : ka > kb ? 1 : 0; });
    assert.deepEqual(rows, loadOracle(FIXTURE), "native SQLite projection must match checked-in oracle");
  } finally { db.close(); }
}
async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}
async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function waitPort(port, child, stderr) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`WsgiDAV exited early: ${stderr()}`);
    try {
      await new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => { socket.end(); resolve(); });
        socket.once("error", reject);
      });
      return;
    } catch { await sleep(100); }
  }
  throw new Error(`WsgiDAV did not listen on ${port}: ${stderr()}`);
}

async function startApp() {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    if (pathname === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end("<!doctype html><meta charset=\"utf-8\"><title>webdav-read probe</title>");
    } else if (pathname === "/offline/webdav-read.mjs") {
      res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" });
      res.end(fs.readFileSync(path.join(APP_ROOT, "webdav-read.mjs")));
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" }).end("not found\n");
    }
  });
  const port = await listen(server);
  return { server, origin: `http://localhost:${port}` };
}

async function startWsgiDav({ root, origin, logPath, tempDir }) {
  const port = await freePort();
  const script = path.join(tempDir, "dav_server.py");
  if (!fs.existsSync(script)) {
    fs.writeFileSync(script, [
      "import json, sys",
      "from cheroot import wsgi",
      "from wsgidav.wsgidav_app import WsgiDAVApp",
      "from wsgidav.fs_dav_provider import FilesystemProvider",
      "root, port, origin, log_path = sys.argv[1], int(sys.argv[2]), sys.argv[3], sys.argv[4]",
      "cfg = {",
      "  'host': '127.0.0.1', 'port': port,",
      "  'provider_mapping': {'/': FilesystemProvider(root, readonly=True)},",
      "  'http_authenticator': {'accept_basic': True, 'accept_digest': False, 'default_to_digest': False},",
      "  'simple_dc': {'user_mapping': {'*': {'probe': {'password': 'dummy-secret-521'}}}},",
      "  'cors': {'allow_origin': origin, 'allow_methods': ['GET', 'PROPFIND', 'OPTIONS'],",
      "           'allow_headers': ['Depth', 'Content-Type', 'Authorization'],",
      "           'expose_headers': ['DAV', 'ETag'], 'max_age': 0},",
      "  'dir_browser': {'enable': False}, 'logging': {'enable': False}, 'verbose': 1,",
      "}",
      "app = WsgiDAVApp(cfg)",
      "class Recorder:",
      "    def __init__(self, app, path): self.app, self.path = app, path",
      "    def __call__(self, environ, start_response):",
      "        rec = {'method': environ.get('REQUEST_METHOD'), 'path': environ.get('PATH_INFO'),",
      "               'origin': environ.get('HTTP_ORIGIN'),",
      "               'acrm': environ.get('HTTP_ACCESS_CONTROL_REQUEST_METHOD'),",
      "               'acrh': environ.get('HTTP_ACCESS_CONTROL_REQUEST_HEADERS'),",
      "               'authorization': bool(environ.get('HTTP_AUTHORIZATION'))}",
      "        def wrapped(status, headers, exc_info=None):",
      "            rec['status'] = int(status.split(' ', 1)[0])",
      "            lower = {k.lower(): v for k, v in headers}",
      "            rec['acao'] = lower.get('access-control-allow-origin')",
      "            rec['acam'] = lower.get('access-control-allow-methods')",
      "            rec['acah'] = lower.get('access-control-allow-headers')",
      "            with open(self.path, 'a', encoding='utf-8') as out:",
      "                out.write(json.dumps(rec) + '\\n')",
      "            return start_response(status, headers, exc_info)",
      "        return self.app(environ, wrapped)",
      "wsgi.Server(('127.0.0.1', port), Recorder(app, log_path)).start()",
      "",
    ].join("\n"));
  }
  let err = "";
  const child = spawn(WSGIDAV_PYTHON, [script, root, String(port), origin, logPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.on("data", (chunk) => { err += chunk.toString(); });
  await waitPort(port, child, () => err);
  return {
    port, origin: `http://localhost:${port}`,
    requests: () => fs.existsSync(logPath)
      ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
      : [],
    kill: async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise((resolve) => { child.once("exit", resolve); setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 3000); });
    },
  };
}

function prepareScenario(baseDir, name, mutate) {
  const root = path.join(baseDir, name);
  fs.mkdirSync(root, { recursive: true });
  fs.cpSync(path.join(ORIGINAL_VAULT, "lists"), path.join(root, "lists"), { recursive: true });
  if (mutate) mutate(path.join(root, "lists"));
  return root;
}
const tailPath = (lists) => path.join(lists, "log", "1472e9d06223-0000000002.jsonl");
const snapPath = (lists) => path.join(lists, "snap", "1472e9d06223-0000000001.jsonl");
function editText(file, change) {
  const before = fs.readFileSync(file, "utf8");
  const after = change(before);
  assert.notEqual(after, before, `mutation did not change ${file}`);
  fs.writeFileSync(file, after);
}
function snapshotText(lists) {
  return zlib.gunzipSync(fs.readFileSync(snapPath(lists))).toString("utf8");
}
function rewriteSnapshot(lists, change, compress) {
  const before = snapshotText(lists);
  const after = change(before);
  assert.notEqual(after, before, "snapshot mutation did not change snapshot");
  const bytes = Buffer.from(after, "utf8");
  fs.writeFileSync(snapPath(lists), compress ? zlib.gzipSync(bytes) : bytes);
}
function plainSnapshot(lists, version) {
  const before = snapshotText(lists);
  const after = version === 1 ? before.replace('{"v":2,', '{"v":1,') : before;
  if (version === 1) assert.notEqual(after, before);
  fs.writeFileSync(snapPath(lists), after, "utf8");
}
const SNAP_DEVICE = "1472e9d06223";
const COVER_DEVICE = "abcdefabcdef";
function writeLog(lists, device, seq, changes) {
  const lines = [JSON.stringify({ v: 2, device, seq, count: changes.length })];
  for (const change of changes) lines.push(typeof change === "string" ? change : JSON.stringify(change));
  fs.writeFileSync(path.join(lists, "log", `${device}-${String(seq).padStart(10, "0")}.jsonl`), `${lines.join("\n")}\n`);
}
function snapshotChange(lists, match) {
  const lines = snapshotText(lists).split("\n").slice(1).filter(Boolean).map((line) => JSON.parse(line));
  const found = lines.find(match);
  assert.ok(found, "snapshot change not found");
  return found;
}
function addCoveredLogs(lists, { coveredSeq, logs }) {
  rewriteSnapshot(lists, (text) => {
    const lines = text.split("\n");
    const header = JSON.parse(lines[0]);
    header.covers = { ...(header.covers ?? {}), [COVER_DEVICE]: coveredSeq };
    lines[0] = JSON.stringify(header);
    return lines.join("\n");
  }, true);
  for (const log of logs) writeLog(lists, COVER_DEVICE, log.seq, log.changes);
}
function addSyntheticLogs(lists, count) {
  for (let index = 0; index < count; index += 1) {
    const device = `a${index.toString(16).padStart(11, "0")}`;
    writeLog(lists, device, 1, []);
  }
}
function sequenceZeroSnapshot(lists) {
  const snapLines = snapshotText(lists).split("\n").filter(Boolean);
  const tailFile = tailPath(lists);
  const tailLines = fs.readFileSync(tailFile, "utf8").split("\n").filter(Boolean);
  const registers = new Map();
  const add = (line) => {
    const change = JSON.parse(line);
    const key = `${change.k}\0${change.i}\0${change.f}`;
    const previous = registers.get(key);
    if (!previous || change.t > previous.t) registers.set(key, change);
  };
  for (const line of snapLines.slice(1)) add(line);
  for (const line of tailLines.slice(1)) add(line);
  assert.equal(registers.size, 159);
  const header = { v: 2, device: SNAP_DEVICE, seq: 0, count: registers.size, covers: { [SNAP_DEVICE]: 0 } };
  const changes = [...registers.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, change]) => change);
  const text = `${[JSON.stringify(header), ...changes.map((change) => JSON.stringify(change))].join("\n")}\n`;
  fs.rmSync(snapPath(lists));
  fs.rmSync(path.join(lists, "log", `${SNAP_DEVICE}-0000000001.snap`));
  fs.rmSync(tailFile);
  fs.writeFileSync(path.join(lists, "snap", `${SNAP_DEVICE}-0000000000.jsonl`), zlib.gzipSync(Buffer.from(text, "utf8")));
  fs.writeFileSync(path.join(lists, "log", `${SNAP_DEVICE}-0000000000.snap`), "");
}
function renameSnapshot(lists, seq, { keepOld = false, writeMarker = true } = {}) {
  const before = snapshotText(lists);
  const lines = before.split("\n");
  const header = JSON.parse(lines[0]);
  assert.equal(header.device, SNAP_DEVICE);
  header.seq = seq;
  header.covers = { ...(header.covers ?? {}), [SNAP_DEVICE]: seq };
  lines[0] = JSON.stringify(header);
  const nextPath = path.join(lists, "snap", `${SNAP_DEVICE}-${String(seq).padStart(10, "0")}.jsonl`);
  fs.writeFileSync(nextPath, zlib.gzipSync(Buffer.from(lines.join("\n"), "utf8")));
  if (!keepOld) {
    fs.rmSync(snapPath(lists));
    fs.rmSync(path.join(lists, "log", `${SNAP_DEVICE}-0000000001.snap`));
  }
  if (writeMarker) fs.writeFileSync(path.join(lists, "log", `${SNAP_DEVICE}-${String(seq).padStart(10, "0")}.snap`), "");
}
function makeSeparatorCollision(lists) {
  const file = tailPath(lists);
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines.pop();
  const header = JSON.parse(lines[0]);
  header.count += 2;
  lines[0] = JSON.stringify(header);
  const first = { k: "task", i: "a\u0000b", f: "title", v: "Original", t: "01a2a4ceffee-0001-1472e9d06223" };
  const second = { k: "task", i: "a", f: "b\u0000title", v: "Shadow", t: "01a2a4ceffef-0001-1472e9d06223" };
  const key = (change) => `${change.k}\u0000${change.i}\u0000${change.f}`;
  assert.equal(key(first), key(second), "the two distinct native tuples must collide with a NUL delimiter");
  lines.push(JSON.stringify(first), JSON.stringify(second));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.join("\n")}\n`);
}
function makeDivergentStamp(lists) {
  const snapLines = snapshotText(lists).split("\n").filter(Boolean);
  const old = new Map();
  for (const line of snapLines.slice(1)) {
    const change = JSON.parse(line);
    old.set(`${change.k}\0${change.i}\0${change.f}`, change);
  }
  const tailFile = tailPath(lists);
  const lines = fs.readFileSync(tailFile, "utf8").split("\n");
  const change = JSON.parse(lines[1]);
  const previous = old.get(`${change.k}\0${change.i}\0${change.f}`);
  assert.ok(previous, "tail change must update a snapshot register");
  change.t = previous.t;
  change.v = { title: "Divergent value at the same stamp" }[change.f] ?? "Divergent value at the same stamp";
  lines[1] = JSON.stringify(change);
  fs.writeFileSync(tailFile, lines.join("\n"));
}
function startListingFixture({ root, origin, overrides }) {
  const requests = [];
  const davXml = (body) => `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`;
  const okCollection = (href, resourcetype = "<D:collection/>") => `<D:response><D:href>${href}</D:href>`
    + `<D:propstat><D:prop><D:resourcetype>${resourcetype}</D:resourcetype></D:prop>`
    + "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>";
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push({ method: req.method, path: pathname });
    const cors = {
      "Access-Control-Allow-Origin": origin, Vary: "Origin", "Access-Control-Expose-Headers": "DAV, ETag",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        ...cors, "Access-Control-Allow-Methods": "GET, PROPFIND, OPTIONS",
        "Access-Control-Allow-Headers": "Depth, Content-Type, Authorization",
      }).end();
      return;
    }
    if (req.method === "PROPFIND") {
      if (overrides[pathname] !== undefined) {
        res.writeHead(207, { ...cors, "Content-Type": "application/xml; charset=utf-8" }).end(overrides[pathname]);
        return;
      }
      const dir = path.join(root, pathname.replace(/^\/fixture\//, ""));
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
        res.writeHead(404, { ...cors, "Content-Type": "text/plain" }).end("missing\n");
        return;
      }
      const prefix = pathname.endsWith("/") ? pathname : `${pathname}/`;
      const children = fs.readdirSync(dir).sort().map((name) =>
        `<D:response><D:href>${prefix}${encodeURIComponent(name)}</D:href><D:propstat><D:prop>`
        + "<D:resourcetype/></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>").join("");
      res.writeHead(207, { ...cors, "Content-Type": "application/xml; charset=utf-8" })
        .end(davXml(okCollection(prefix) + children));
      return;
    }
    if (req.method === "GET") {
      const file = path.join(root, pathname.replace(/^\/fixture\//, ""));
      if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404, cors).end();
        return;
      }
      const bytes = fs.readFileSync(file);
      res.writeHead(200, { ...cors, "Content-Length": bytes.length }).end(bytes);
      return;
    }
    res.writeHead(405, cors).end();
  });
  return listen(server).then((port) => ({ server, origin: `http://localhost:${port}`, requests }));
}
function startSlowVaultFixture({ origin }) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push({ method: req.method, path: pathname });
    const cors = {
      "Access-Control-Allow-Origin": origin, Vary: "Origin", "Access-Control-Expose-Headers": "DAV, ETag",
    };
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        ...cors, "Access-Control-Allow-Methods": "GET, PROPFIND, OPTIONS",
        "Access-Control-Allow-Headers": "Depth, Content-Type, Authorization",
      }).end();
      return;
    }
    if (req.method === "GET" && pathname === "/slow/lists/vault.json") {
      res.writeHead(200, { ...cors, "Content-Type": "application/json", "Content-Length": "4096" });
      res.write('{"format":2,');
      const timer = setTimeout(() => { try { res.end('"vault":"slow"}'); } catch { /* closed */ } }, 5000);
      req.on("close", () => clearTimeout(timer));
      return;
    }
    res.writeHead(404, cors).end();
  });
  return listen(server).then((port) => ({ server, origin: `http://localhost:${port}`, requests }));
}

function assertRegistersAgainstOracle(result, oracleRows) {
  assert.deepEqual(result.vault, { format: 2, id: "01a2a4ce-fed9-731a-bbfb-12f5700d4ca4", root: "lists" });
  assert.equal(oracleRows.length, 159);
  assert.equal(result.registers.length, 159);
  const registers = new Map(result.registers.map((row) => [`${row.kind}\0${row.id}\0${row.field}`, row]));
  for (const [kind, id, field, value, stamp] of oracleRows) {
    const reg = registers.get(`${kind}\0${id}\0${field}`);
    assert.ok(reg, `missing register ${kind}/${id}/${field}`);
    assert.deepEqual(reg.value, value);
    assert.equal(reg.stamp, stamp);
  }
  return registers;
}
function assertPositiveAgainstOracle(result, oracleRows) {
  assert.deepEqual(result.applied, [
    { kind: "snapshot", device: "1472e9d06223", seq: 1, changes: 148, root: "lists" },
    { kind: "log", device: "1472e9d06223", seq: 2, changes: 15, root: "lists" },
  ]);
  const registers = assertRegistersAgainstOracle(result, oracleRows);
  const value = (kind, id, field) => registers.get(`${kind}\0${id}\0${field}`)?.value;
  assert.equal(value("task", "01a2a4ce-fe9d-75ab-998b-984baf5a2764", "title"), "Call electrician about outlets");
  assert.equal(value("task", "01a2a4ce-fea2-7074-9be3-fd28492c6756", "tag:urgent"), true);
  assert.equal(value("task", "01a2a4ce-febd-7589-957b-4dc3b2b3cf37", "title"), "Temporary task to delete");
  assert.equal(value("task", "01a2a4ce-febd-7589-957b-4dc3b2b3cf37", "deleted"), true);
  assert.equal(value("list", "01a2a4ce-fe89-7480-b50d-ce2b59ab569a", "name"), "Home");
}

async function main() {
  const manifest = verifyManifest(FIXTURE);
  const oracleRows = loadOracle(FIXTURE);
  await verifyNativeOriginal(manifest);
  const app = await startApp();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "webdav-read-"));
  const scenarios = path.join(tempDir, "dav");
  let dav = null, browser = null;
  try {
    prepareScenario(scenarios, "positive");
    prepareScenario(scenarios, "encrypted", (lists) => {
      fs.writeFileSync(path.join(lists, "vault.json"),
        JSON.stringify({ format: 4, vault: "01a2a4ce-fed9-731a-bbfb-12f5700d4ca4", salt: "aa", nonce: "bb", key: "cc" }));
    });
    prepareScenario(scenarios, "unsupported", (lists) => {
      fs.writeFileSync(path.join(lists, "vault.json"),
        JSON.stringify({ format: 3, vault: "01a2a4ce-fed9-731a-bbfb-12f5700d4ca4" }));
    });
    prepareScenario(scenarios, "format1", (lists) => {
      fs.writeFileSync(path.join(lists, "vault.json"),
        JSON.stringify({ format: 1, vault: "01a2a4ce-fed9-731a-bbfb-12f5700d4ca4" }));
    });
    prepareScenario(scenarios, "gap", (lists) => {
      const oldLog = tailPath(lists);
      const newLog = path.join(lists, "log", "1472e9d06223-0000000003.jsonl");
      editText(oldLog, (text) => text.replace('"seq":2', '"seq":3'));
      fs.renameSync(oldLog, newLog);
    });
    prepareScenario(scenarios, "corrupt-gzip", (lists) => {
      const bytes = fs.readFileSync(snapPath(lists));
      bytes[bytes.length - 8] ^= 0xff;
      fs.writeFileSync(snapPath(lists), bytes);
    });
    prepareScenario(scenarios, "bad-count", (lists) => editText(tailPath(lists), (text) => text.replace('"count":15', '"count":14')));
    prepareScenario(scenarios, "bad-lf", (lists) => editText(tailPath(lists), (text) => text.slice(0, -1)));
    prepareScenario(scenarios, "bad-utf8", (lists) => {
      const file = tailPath(lists);
      const bytes = fs.readFileSync(file);
      fs.writeFileSync(file, Buffer.concat([bytes.subarray(0, -1), Buffer.from([0xff, 0x0a])]));
    });
    prepareScenario(scenarios, "bad-hlc", (lists) => editText(tailPath(lists), (text) => text.replace("01a2a4cefee3", "01a2a4cefeeZ")));
    prepareScenario(scenarios, "bad-v", (lists) => editText(tailPath(lists), (text) => text.replace('"v":2', '"v":3')));
    prepareScenario(scenarios, "bad-device", (lists) => editText(tailPath(lists), (text) => text.replace('"device":"1472e9d06223"', '"device":"deadbeefcafe"')));
    prepareScenario(scenarios, "bad-seq", (lists) => editText(tailPath(lists), (text) => text.replace('"seq":2', '"seq":4')));
    prepareScenario(scenarios, "legacy-log", (lists) => {
      const dir = path.join(lists, "v1", "log");
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(tailPath(lists), path.join(dir, "1472e9d06223-0000000002.jsonl"));
    });
    prepareScenario(scenarios, "legacy-snap", (lists) => {
      const dir = path.join(lists, "v1", "snap");
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(snapPath(lists), path.join(dir, "1472e9d06223-0000000001.jsonl"));
    });
    prepareScenario(scenarios, "snapshot-own-cover-ahead", (lists) => rewriteSnapshot(lists, (text) => {
      const lines = text.split("\n");
      const header = JSON.parse(lines[0]);
      assert.equal(header.device, "1472e9d06223");
      assert.equal(header.seq, 1);
      header.covers = { ...(header.covers ?? {}), [header.device]: 2 };
      lines[0] = JSON.stringify(header);
      return lines.join("\n");
    }, true));
    prepareScenario(scenarios, "plain-v1-snapshot", (lists) => plainSnapshot(lists, 1));
    prepareScenario(scenarios, "plain-v2-snapshot", (lists) => plainSnapshot(lists, 2));
    prepareScenario(scenarios, "dup-header-count", (lists) => editText(tailPath(lists), (text) => text.replace('"count":15}', '"count":14,"count":15}')));
    prepareScenario(scenarios, "string-count-text", (lists) => {
      const file = tailPath(lists);
      const lines = fs.readFileSync(file, "utf8").split("\n");
      const change = JSON.parse(lines[1]);
      assert.equal(change.f, "title");
      change.v = 'Look "count":14,"count":15 ok';
      lines[1] = JSON.stringify(change);
      fs.writeFileSync(file, lines.join("\n"));
    });
    prepareScenario(scenarios, "sequence-zero", sequenceZeroSnapshot);
    prepareScenario(scenarios, "covered-log", (lists) => {
      const change = snapshotChange(lists, (row) => row.k === "task"
        && row.i === "01a2a4ce-fe9d-75ab-998b-984baf5a2764" && row.f === "due");
      addCoveredLogs(lists, { coveredSeq: 1, logs: [{ seq: 1, changes: [change] }] });
    });
    prepareScenario(scenarios, "covered-log-older", (lists) => {
      const change = { ...snapshotChange(lists, (row) => row.k === "task"
        && row.i === "01a2a4ce-fe9d-75ab-998b-984baf5a2764" && row.f === "due"),
      v: "1999-01-01", t: "000000000001-0000-abcdefabcdef" };
      addCoveredLogs(lists, { coveredSeq: 1, logs: [{ seq: 1, changes: [change] }] });
    });
    prepareScenario(scenarios, "covered-log-newer", (lists) => {
      const change = { k: "task", i: "01a2a4ce-fe9d-75ab-998b-984baf5a2764", f: "deleted",
        v: true, t: "ffffffffffff-0000-abcdefabcdef" };
      addCoveredLogs(lists, { coveredSeq: 1, logs: [{ seq: 1, changes: [change] }] });
    });
    prepareScenario(scenarios, "covered-log-gap", (lists) => {
      const first = snapshotChange(lists, (row) => row.k === "task"
        && row.i === "01a2a4ce-fe9d-75ab-998b-984baf5a2764" && row.f === "due");
      const second = snapshotChange(lists, (row) => row.k === "task"
        && row.i === "01a2a4ce-fe9d-75ab-998b-984baf5a2764" && row.f === "list");
      addCoveredLogs(lists, {
        coveredSeq: 2,
        logs: [
          { seq: 1, changes: [first] },
          { seq: 2, changes: [second] },
          { seq: 4, changes: [] },
        ],
      });
    });
    prepareScenario(scenarios, "capacity-one", (lists) => addSyntheticLogs(lists, 508));
    prepareScenario(scenarios, "capacity-full", (lists) => addSyntheticLogs(lists, 509));
    prepareScenario(scenarios, "vault-whitespace", (lists) => {
      fs.writeFileSync(path.join(lists, "vault.json"),
        '\n  { "vault": "01a2a4ce-fed9-731a-bbfb-12f5700d4ca4",\n    "format": 2 }\n\n');
    });
    prepareScenario(scenarios, "divergent-stamp", makeDivergentStamp);
    prepareScenario(scenarios, "separator-collision", makeSeparatorCollision);
    prepareScenario(scenarios, "missing-log", (lists) => fs.rmSync(path.join(lists, "log"), { recursive: true }));
    prepareScenario(scenarios, "cross-log-snap", (lists) => renameSnapshot(lists, 2));
    prepareScenario(scenarios, "marker-missing-snapshot", (lists) => {
      fs.rmSync(path.join(lists, "log", `${SNAP_DEVICE}-0000000001.snap`));
      fs.writeFileSync(path.join(lists, "log", `${SNAP_DEVICE}-0000000003.snap`), "");
    });
    prepareScenario(scenarios, "multiple-snapshots", (lists) => {
      fs.rmSync(tailPath(lists));
      renameSnapshot(lists, 2, { keepOld: true, writeMarker: false });
    });
    prepareScenario(scenarios, "unexpected-log-entry", (lists) => {
      fs.writeFileSync(path.join(lists, "log", "README.txt"), "not a journal file\n");
    });
    const scenarioTrees = Object.fromEntries(fs.readdirSync(scenarios).map((name) => [name, hashTree(path.join(scenarios, name))]));

    const requestLog = path.join(tempDir, "requests.jsonl");
    dav = await startWsgiDav({ root: scenarios, origin: app.origin, logPath: requestLog, tempDir });
    console.log(`App=${app.origin} WsgiDAV=${dav.origin}`);

    browser = await chromium.launch({
      executablePath: chromiumPath, headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--host-resolver-rules=MAP localhost 127.0.0.1"],
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${app.origin}/`, { waitUntil: "load" });
    await page.evaluate(async () => {
      const mod = await import("/offline/webdav-read.mjs");
      window.__readWebdav = mod.readWebdavVault;
      window.__readWebdavInventory = mod.readWebdavInventory;
    });
    const callEndpoint = async (endpoint, credentials, strict = false) => page.evaluate(async ({ endpoint, username, password, strict }) => {
      try {
        const fn = strict ? window.__readWebdavInventory : window.__readWebdav;
        if (typeof fn !== "function") throw Object.assign(new Error("strict API missing"), { code: "missing-strict-api" });
        const result = await fn({ endpoint, username, password });
        const out = {
          endpoint: result.endpoint, vault: result.vault, applied: result.applied, cursors: result.cursors,
          registers: [...result.registers.values()],
        };
        if (result.strict !== undefined) out.strict = result.strict;
        if (result.complete !== undefined) out.complete = result.complete;
        if (result.appendCapacity !== undefined) out.appendCapacity = result.appendCapacity;
        if (result.collections !== undefined) out.collections = result.collections;
        if (result.sources !== undefined) out.sources = result.sources;
        if (result.identity !== undefined) out.identity = result.identity;
        if (result.vaultHeader !== undefined) {
          out.vaultHeader = Array.from(result.vaultHeader);
          out.vaultHeaderUint8 = result.vaultHeader instanceof Uint8Array;
        }
        return { ok: true, result: out };
      } catch (error) {
        return { ok: false, error: { name: error?.name, code: error?.code, message: error?.message } };
      }
    }, { endpoint, ...(credentials ?? {}), strict });
    const call = (name, credentials, strict = false) => callEndpoint(`${dav.origin}/${name}/`, credentials, strict);

    const positive = await call("positive", { username: "probe", password: "dummy-secret-521" });
    assert.equal(positive.ok, true, JSON.stringify(positive.error));
    assertPositiveAgainstOracle(positive.result, oracleRows);
    const positiveRequests = dav.requests();
    assert.ok(positiveRequests.length > 0);
    assert.deepEqual([...new Set(positiveRequests.map((item) => item.method))].sort(), ["GET", "OPTIONS", "PROPFIND"]);
    const positiveOps = positiveRequests.filter((item) => item.method !== "OPTIONS");
    const getPaths = positiveOps.filter((item) => item.method === "GET").map((item) => item.path);
    const propPaths = positiveOps.filter((item) => item.method === "PROPFIND").map((item) => item.path);
    assert.deepEqual(getPaths, [
      "/positive/lists/vault.json",
      "/positive/lists/snap/1472e9d06223-0000000001.jsonl",
      "/positive/lists/log/1472e9d06223-0000000002.jsonl",
    ]);
    assert.deepEqual(propPaths, [
      "/positive/lists/log/", "/positive/lists/snap/", "/positive/lists/v1/log/", "/positive/lists/v1/snap/",
    ]);
    assert.equal(positiveOps[0].method, "GET");
    assert.equal(positiveOps[0].path, "/positive/lists/vault.json");
    assert.ok(positiveOps.findIndex((item) => item.method === "GET" && item.path.endsWith("snap/1472e9d06223-0000000001.jsonl"))
      < positiveOps.findIndex((item) => item.method === "GET" && item.path.endsWith("log/1472e9d06223-0000000002.jsonl")));
    for (const item of positiveRequests) {
      assert.equal(item.origin, app.origin, `missing/other Origin on ${item.method} ${item.path}`);
      assert.equal(item.acao, app.origin, `CORS origin must be exact on ${item.method} ${item.path}`);
      if (item.method === "OPTIONS") {
        assert.equal(item.status, 204);
        assert.ok(item.acam.split(",").includes("PROPFIND"));
        assert.ok(item.acam.split(",").includes("GET"));
        assert.ok(item.acah.split(",").includes("Authorization"));
      } else {
        assert.equal(item.authorization, true);
      }
    }
    const noCred = await call("positive");
    assert.equal(noCred.ok, false);
    assert.equal(noCred.error.code, "unauthorized");
    for (const name of ["snapshot-own-cover-ahead", "plain-v1-snapshot"]) {
      const outcome = await call(name, { username: "probe", password: "dummy-secret-521" });
      assert.equal(outcome.ok, true, `${name}: ${JSON.stringify(outcome.error)}`);
      assertPositiveAgainstOracle(outcome.result, oracleRows);
    }
    const stringCount = await call("string-count-text", { username: "probe", password: "dummy-secret-521" });
    assert.equal(stringCount.ok, true, JSON.stringify(stringCount.error));
    assert.equal(stringCount.result.registers.length, 159);
    assert.equal(stringCount.result.registers.find((row) =>
      row.kind === "task" && row.id === "01a2a4ce-fe9d-75ab-998b-984baf5a2764" && row.field === "title").value,
      'Look "count":14,"count":15 ok');

    const credentials = { username: "probe", password: "dummy-secret-521" };
    const sourceIdentity = (kind, relative, extra = {}) => {
      const bytes = fs.readFileSync(path.join(FIXTURE, "vault", relative));
      return { kind, root: "lists", name: path.basename(relative), path: relative, ...extra, size: bytes.length, sha256: sha256(bytes) };
    };
    const strictBefore = dav.requests().length;
    const strictPositive = await call("positive", credentials, true);
    assert.equal(strictPositive.ok, true, JSON.stringify(strictPositive.error));
    assert.equal(strictPositive.result.strict, true);
    assert.equal(strictPositive.result.complete, true);
    assert.equal(strictPositive.result.appendCapacity, 509);
    assertPositiveAgainstOracle(strictPositive.result, oracleRows);
    assert.deepEqual(strictPositive.result.cursors, { [SNAP_DEVICE]: 2 });
    assert.deepEqual(strictPositive.result.sources, [
      sourceIdentity("vault", "lists/vault.json"),
      sourceIdentity("snapshot", `lists/snap/${SNAP_DEVICE}-0000000001.jsonl`, { device: SNAP_DEVICE, seq: 1 }),
      sourceIdentity("log", `lists/log/${SNAP_DEVICE}-0000000002.jsonl`, { device: SNAP_DEVICE, seq: 2 }),
    ]);
    assert.deepEqual(strictPositive.result.collections, {
      "lists/log": { present: true, status: 207, names: [`${SNAP_DEVICE}-0000000001.snap`, `${SNAP_DEVICE}-0000000002.jsonl`] },
      "lists/snap": { present: true, status: 207, names: [`${SNAP_DEVICE}-0000000001.jsonl`] },
      "lists/v1/log": { present: false, status: 404, names: [] },
      "lists/v1/snap": { present: false, status: 404, names: [] },
    });
    assert.match(strictPositive.result.identity, /^[0-9a-f]{64}$/);
    assert.equal(strictPositive.result.vaultHeaderUint8, true, "strict result must expose vaultHeader as Uint8Array");
    assert.deepEqual(strictPositive.result.vaultHeader,
      [...fs.readFileSync(path.join(ORIGINAL_VAULT, "lists", "vault.json"))],
      "vaultHeader must be the exact acquired bytes");
    const strictRequests = dav.requests().slice(strictBefore).filter((item) => item.method !== "OPTIONS");
    assert.deepEqual(strictRequests.filter((item) => item.method === "GET").map((item) => item.path), [
      "/positive/lists/vault.json",
      `/positive/lists/snap/${SNAP_DEVICE}-0000000001.jsonl`,
      `/positive/lists/log/${SNAP_DEVICE}-0000000002.jsonl`,
    ]);
    assert.deepEqual(strictRequests.filter((item) => item.method === "PROPFIND").map((item) => item.path), [
      "/positive/lists/log/", "/positive/lists/snap/", "/positive/lists/v1/log/", "/positive/lists/v1/snap/",
    ]);
    const strictRepeat = await call("positive", credentials, true);
    assert.equal(strictRepeat.ok, true, JSON.stringify(strictRepeat.error));
    assert.equal(strictRepeat.result.identity, strictPositive.result.identity, "stable inventory identity must repeat");
    assert.deepEqual(strictRepeat.result.registers, strictPositive.result.registers);
    const strictPlain = await call("plain-v1-snapshot", credentials, true);
    assert.equal(strictPlain.ok, true, JSON.stringify(strictPlain.error));
    assertPositiveAgainstOracle(strictPlain.result, oracleRows);

    const seqZeroPreview = await call("sequence-zero", credentials);
    assert.equal(seqZeroPreview.ok, true, `sequence-zero preview: ${JSON.stringify(seqZeroPreview.error)}`);
    assertRegistersAgainstOracle(seqZeroPreview.result, oracleRows);
    assert.deepEqual(seqZeroPreview.result.applied, [
      { kind: "snapshot", device: SNAP_DEVICE, seq: 0, changes: 159, root: "lists" },
    ]);
    assert.deepEqual(seqZeroPreview.result.cursors, { [SNAP_DEVICE]: 0 });
    const seqZeroStrict = await call("sequence-zero", credentials, true);
    assert.equal(seqZeroStrict.ok, true, `sequence-zero strict: ${JSON.stringify(seqZeroStrict.error)}`);
    assert.equal(seqZeroStrict.result.strict, true);
    assert.equal(seqZeroStrict.result.appendCapacity, 510);
    assertRegistersAgainstOracle(seqZeroStrict.result, oracleRows);
    assert.deepEqual(seqZeroStrict.result.applied, [
      { kind: "snapshot", device: SNAP_DEVICE, seq: 0, changes: 159, root: "lists" },
    ]);
    assert.deepEqual(seqZeroStrict.result.cursors, { [SNAP_DEVICE]: 0 });
    assert.deepEqual(seqZeroStrict.result.sources, [
      sourceIdentity("vault", "lists/vault.json"),
      {
        kind: "snapshot", root: "lists", name: `${SNAP_DEVICE}-0000000000.jsonl`,
        path: `lists/snap/${SNAP_DEVICE}-0000000000.jsonl`,
        device: SNAP_DEVICE, seq: 0,
        size: fs.statSync(path.join(scenarios, "sequence-zero", "lists", "snap", `${SNAP_DEVICE}-0000000000.jsonl`)).size,
        sha256: sha256(fs.readFileSync(path.join(scenarios, "sequence-zero", "lists", "snap", `${SNAP_DEVICE}-0000000000.jsonl`))),
      },
    ]);
    assert.deepEqual(seqZeroStrict.result.collections["lists/log"].names, [`${SNAP_DEVICE}-0000000000.snap`]);
    assert.deepEqual(seqZeroStrict.result.collections["lists/snap"].names, [`${SNAP_DEVICE}-0000000000.jsonl`]);
    assert.match(seqZeroStrict.result.identity, /^[0-9a-f]{64}$/);

    const scenarioSource = (scenario, kind, relative, extra = {}) => {
      const file = path.join(scenarios, scenario, relative);
      const bytes = fs.readFileSync(file);
      return { kind, root: "lists", name: path.basename(relative), path: relative, ...extra, size: bytes.length, sha256: sha256(bytes) };
    };
    const coveredName = `${COVER_DEVICE}-0000000001.jsonl`;
    const coveredStrict = await call("covered-log", credentials, true);
    assert.equal(coveredStrict.ok, true, `covered-log strict: ${JSON.stringify(coveredStrict.error)}`);
    assert.equal(coveredStrict.result.complete, true);
    assertPositiveAgainstOracle(coveredStrict.result, oracleRows);
    assert.deepEqual(coveredStrict.result.applied, [
      { kind: "snapshot", device: SNAP_DEVICE, seq: 1, changes: 148, root: "lists" },
      { kind: "log", device: SNAP_DEVICE, seq: 2, changes: 15, root: "lists" },
    ]);
    assert.deepEqual(coveredStrict.result.sources[2],
      scenarioSource("covered-log", "log", `lists/log/${coveredName}`, { device: COVER_DEVICE, seq: 1 }));
    assert.equal(coveredStrict.result.sources.length, 4);
    assert.notEqual(coveredStrict.result.identity, strictPositive.result.identity,
      "covered log bytes must be part of inventory identity");
    const coveredOldStrict = await call("covered-log-older", credentials, true);
    assert.equal(coveredOldStrict.ok, true, `covered-log-older strict: ${JSON.stringify(coveredOldStrict.error)}`);
    assertPositiveAgainstOracle(coveredOldStrict.result, oracleRows);
    assert.equal(coveredOldStrict.result.appendCapacity, 508);
    assert.notEqual(coveredOldStrict.result.identity, coveredStrict.result.identity,
      "older idempotent covered log bytes must still change inventory identity");
    const coveredNewer = await call("covered-log-newer", credentials, true);
    assert.equal(coveredNewer.ok, false, "newer covered log change must fail closed");
    assert.equal(coveredNewer.error.code, "covered-log-conflict", JSON.stringify(coveredNewer.error));
    const coveredGap = await call("covered-log-gap", credentials, true);
    assert.equal(coveredGap.ok, false, "covered logs must not mask a later missing log");
    assert.equal(coveredGap.error.code, "gap", JSON.stringify(coveredGap.error));
    const capacityOne = await call("capacity-one", credentials, true);
    assert.equal(capacityOne.ok, true, `capacity-one strict: ${JSON.stringify(capacityOne.error)}`);
    assert.equal(capacityOne.result.appendCapacity, 1);
    assertRegistersAgainstOracle(capacityOne.result, oracleRows);
    const capacityFull = await call("capacity-full", credentials, true);
    assert.equal(capacityFull.ok, true, `capacity-full strict: ${JSON.stringify(capacityFull.error)}`);
    assert.equal(capacityFull.result.appendCapacity, 0);
    assertRegistersAgainstOracle(capacityFull.result, oracleRows);
    const capacityFullPreview = await call("capacity-full", credentials);
    assert.equal(capacityFullPreview.ok, true, `capacity-full preview: ${JSON.stringify(capacityFullPreview.error)}`);
    assertRegistersAgainstOracle(capacityFullPreview.result, oracleRows);

    const whitespace = await call("vault-whitespace", credentials, true);
    assert.equal(whitespace.ok, true, JSON.stringify(whitespace.error));
    assertPositiveAgainstOracle(whitespace.result, oracleRows);
    const whitespaceBytes = fs.readFileSync(path.join(scenarios, "vault-whitespace", "lists", "vault.json"));
    assert.equal(whitespace.result.vaultHeaderUint8, true);
    assert.deepEqual(whitespace.result.vaultHeader, [...whitespaceBytes], "exact whitespace in vault.json must be preserved");
    assert.notDeepEqual(whitespace.result.vaultHeader,
      [...Buffer.from(JSON.stringify({ format: 2, vault: "01a2a4ce-fed9-731a-bbfb-12f5700d4ca4" }))],
      "vaultHeader must not be a reserialization");
    assert.match(whitespace.result.identity, /^[0-9a-f]{64}$/);
    assert.notEqual(whitespace.result.identity, strictPositive.result.identity,
      "changed vault header bytes must change inventory identity");

    const preAbortBefore = dav.requests().length;
    const preAborted = await page.evaluate(async ({ endpoint, username, password }) => {
      const mod = await import("/offline/webdav-read.mjs");
      const controller = new AbortController();
      controller.abort();
      try {
        await mod.readWebdavInventory({ endpoint, username, password, signal: controller.signal });
        return { ok: true };
      } catch (error) {
        return { ok: false, code: error?.code, message: error?.message };
      }
    }, { endpoint: `${dav.origin}/positive/`, ...credentials });
    assert.equal(preAborted.ok, false);
    assert.equal(preAborted.code, "aborted", JSON.stringify(preAborted));
    assert.equal(dav.requests().length, preAbortBefore, "pre-aborted inventory must not send requests");
    const slow = await startSlowVaultFixture({ origin: app.origin });
    try {
      const midAborted = await page.evaluate(async ({ endpoint, username, password }) => {
        const mod = await import("/offline/webdav-read.mjs");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 60);
        try {
          await mod.readWebdavInventory({ endpoint, username, password, signal: controller.signal });
          return { ok: true };
        } catch (error) {
          return { ok: false, code: error?.code, message: error?.message };
        } finally {
          clearTimeout(timer);
        }
      }, { endpoint: `${slow.origin}/slow/`, ...credentials });
      assert.equal(midAborted.ok, false);
      assert.equal(midAborted.code, "aborted", JSON.stringify(midAborted));
      assert.ok(slow.requests.some((item) => item.method === "GET" && item.path === "/slow/lists/vault.json"),
        "mid-stream cancellation must reach the vault fetch");
    } finally {
      slow.server.closeAllConnections?.();
      await new Promise((resolve) => slow.server.close(resolve));
    }

    const listingControls = [
      {
        name: "listing-empty-resourcetype",
        code: "invalid-listing",
        overrides: {
          "/fixture/lists/log/": '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">'
            + '<D:response><D:href>/fixture/lists/log/</D:href><D:propstat><D:prop><D:resourcetype/>'
            + "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>",
        },
      },
      {
        name: "listing-missing-collection-response",
        code: "invalid-listing",
        overrides: {
          "/fixture/lists/v1/log/": '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"></D:multistatus>',
        },
      },
      {
        name: "listing-legacy-collection-403",
        code: "forbidden",
        overrides: {
          "/fixture/lists/v1/snap/": '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">'
            + '<D:response><D:href>/fixture/lists/v1/snap/</D:href><D:status>HTTP/1.1 403 Forbidden</D:status></D:response></D:multistatus>',
        },
      },
    ];
    for (const control of listingControls) {
      const fixture = await startListingFixture({
        root: path.join(scenarios, "positive"), origin: app.origin, overrides: control.overrides,
      });
      try {
        const before = fixture.requests.length;
        const outcome = await callEndpoint(`${fixture.origin}/fixture/`, { username: "probe", password: "dummy-secret-521" });
        const requests = fixture.requests.slice(before);
        assert.equal(outcome.ok, false, `${control.name} must fail closed`);
        assert.equal(outcome.error.code, control.code, `${control.name}: ${JSON.stringify(outcome.error)}`);
        assert.ok(requests.every((item) => ["GET", "PROPFIND", "OPTIONS"].includes(item.method)));
        assert.deepEqual(requests.filter((item) => item.method === "GET").map((item) => item.path),
          ["/fixture/lists/vault.json"], `${control.name} must stop before reading journal files`);
      } finally {
        await new Promise((resolve) => fixture.server.close(resolve));
      }
    }
    const strictCollection = (prefix, body) => '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">'
      + `<D:response><D:href>${prefix}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype>`
      + "</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"
      + `${body}</D:multistatus>`;
    const strictPropstat = (props, withStatus = true) => `<D:propstat><D:prop>${props}</D:prop>`
      + `${withStatus ? "<D:status>HTTP/1.1 200 OK</D:status>" : ""}</D:propstat>`;
    const strictChild = (inner, href = `/fixture/lists/log/${SNAP_DEVICE}-0000000002.jsonl`) =>
      `<D:response><D:href>${href}</D:href>${inner}</D:response>`;
    const strictListingControls = [
      {
        name: "incomplete-child-propstat-status",
        code: "invalid-listing",
        xml: strictCollection("/fixture/lists/log/", strictChild(strictPropstat("<D:resourcetype/>", false))),
      },
      {
        name: "incomplete-child-propstat-prop",
        code: "invalid-listing",
        xml: strictCollection("/fixture/lists/log/", strictChild("<D:propstat><D:status>HTTP/1.1 200 OK</D:status></D:propstat>")),
      },
      {
        name: "incomplete-child-propstat-array",
        code: "invalid-listing",
        xml: strictCollection("/fixture/lists/log/", strictChild("")),
      },
      {
        name: "child-response-status-404",
        code: "invalid-listing",
        xml: strictCollection("/fixture/lists/log/", strictChild("<D:status>HTTP/1.1 404 Not Found</D:status>")),
      },
      {
        name: "child-resourcetype-missing",
        code: "invalid-listing",
        xml: strictCollection("/fixture/lists/log/", strictChild(strictPropstat(""))),
      },
      {
        name: "child-extra-collection",
        code: "invalid-listing",
        xml: strictCollection("/fixture/lists/log/", strictChild(strictPropstat("<D:resourcetype><D:collection/></D:resourcetype>"))),
      },
      {
        name: "duplicate-child-response",
        code: "invalid-listing",
        xml: strictCollection("/fixture/lists/log/", strictChild(strictPropstat("<D:resourcetype/>"))
          + strictChild(strictPropstat("<D:resourcetype/>"))),
      },
      {
        name: "alias-child-href",
        code: "invalid-listing",
        xml: strictCollection("/fixture/lists/log/", strictChild(strictPropstat("<D:resourcetype/>"),
          `/fixture/lists/log/${SNAP_DEVICE}-000000000%32.jsonl`)),
      },
      {
        name: "unexpected-log-entry-name",
        code: "invalid-inventory-entry",
        xml: strictCollection("/fixture/lists/log/", strictChild(strictPropstat("<D:resourcetype/>"), "/fixture/lists/log/README.txt")),
      },
    ];
    for (const control of strictListingControls) {
      const fixture = await startListingFixture({
        root: path.join(scenarios, "positive"), origin: app.origin, overrides: { "/fixture/lists/log/": control.xml },
      });
      try {
        const before = fixture.requests.length;
        const outcome = await callEndpoint(`${fixture.origin}/fixture/`, credentials, true);
        const requests = fixture.requests.slice(before);
        assert.equal(outcome.ok, false, `${control.name} must fail closed`);
        assert.equal(outcome.error.code, control.code, `${control.name}: ${JSON.stringify(outcome.error)}`);
        assert.ok(requests.every((item) => ["GET", "PROPFIND", "OPTIONS"].includes(item.method)));
        assert.deepEqual(requests.filter((item) => item.method === "GET").map((item) => item.path),
          ["/fixture/lists/vault.json"], `${control.name} must stop before reading journal files`);
      } finally {
        await new Promise((resolve) => fixture.server.close(resolve));
      }
    }
    const negativeCases = [
      ["encrypted", "encrypted-vault"],
      ["unsupported", "unsupported-vault"],
      ["format1", "unsupported-vault"],
      ["gap", "gap"],
      ["corrupt-gzip", "corrupt-batch"],
      ["plain-v2-snapshot", "corrupt-batch"],
      ["dup-header-count", "corrupt-batch"],
      ["bad-count", "corrupt-batch"],
      ["bad-lf", "corrupt-batch"],
      ["bad-utf8", "corrupt-batch"],
      ["bad-hlc", "corrupt-batch"],
      ["bad-v", "unsupported-batch"],
      ["bad-device", "corrupt-batch"],
      ["bad-seq", "corrupt-batch"],
      ["separator-collision", "corrupt-batch"],
      ["legacy-log", "migration-needed"],
      ["legacy-snap", "migration-needed"],
    ];
    for (const [name, code] of negativeCases) {
      const before = dav.requests().length;
      const outcome = await call(name, { username: "probe", password: "dummy-secret-521" });
      const requests = dav.requests().slice(before);
      assert.equal(outcome.ok, false, `${name} must fail closed`);
      assert.equal(outcome.error.code, code, `${name}: ${JSON.stringify(outcome.error)}`);
      assert.ok(requests.every((item) => ["GET", "PROPFIND", "OPTIONS"].includes(item.method)));
      if (name === "encrypted" || name === "unsupported" || name === "format1") {
        assert.deepEqual(requests.filter((item) => item.method !== "OPTIONS").map((item) => `${item.method} ${item.path}`),
          [`GET /${name}/lists/vault.json`]);
      }
      if (name === "legacy-log" || name === "legacy-snap") {
        assert.equal(requests.some((item) => item.method === "GET" && item.path.includes("/v1/")), false,
          `${name} must not read legacy journal bytes`);
      }
    }
    const strictNegativeCases = [
      ["encrypted", "encrypted-vault"],
      ["unsupported", "unsupported-vault"],
      ["format1", "unsupported-vault"],
      ["gap", "gap"],
      ["corrupt-gzip", "corrupt-batch"],
      ["plain-v2-snapshot", "corrupt-batch"],
      ["dup-header-count", "corrupt-batch"],
      ["bad-count", "corrupt-batch"],
      ["bad-lf", "corrupt-batch"],
      ["bad-utf8", "corrupt-batch"],
      ["bad-hlc", "corrupt-batch"],
      ["bad-v", "unsupported-batch"],
      ["bad-device", "corrupt-batch"],
      ["bad-seq", "corrupt-batch"],
      ["separator-collision", "corrupt-batch"],
      ["legacy-log", "migration-needed"],
      ["legacy-snap", "migration-needed"],
      ["snapshot-own-cover-ahead", "corrupt-batch"],
      ["missing-log", "missing-collection"],
      ["cross-log-snap", "ambiguous-inventory"],
      ["marker-missing-snapshot", "missing-snapshot"],
      ["multiple-snapshots", "ambiguous-inventory"],
      ["divergent-stamp", "divergent-stamp"],
      ["unexpected-log-entry", "invalid-inventory-entry"],
    ];
    for (const [name, code] of strictNegativeCases) {
      const before = dav.requests().length;
      const outcome = await call(name, credentials, true);
      const requests = dav.requests().slice(before);
      assert.equal(outcome.ok, false, `${name} strict must fail closed`);
      assert.equal(outcome.error.code, code, `${name} strict: ${JSON.stringify(outcome.error)}`);
      assert.ok(requests.every((item) => ["GET", "PROPFIND", "OPTIONS"].includes(item.method)));
      if (name === "encrypted" || name === "unsupported" || name === "format1") {
        assert.deepEqual(requests.filter((item) => item.method !== "OPTIONS").map((item) => `${item.method} ${item.path}`),
          [`GET /${name}/lists/vault.json`]);
      }
      if (name === "legacy-log" || name === "legacy-snap") {
        assert.equal(requests.some((item) => item.method === "GET" && item.path.includes("/v1/")), false,
          `${name} strict must not read legacy journal bytes`);
      }
      if (["missing-log", "marker-missing-snapshot", "cross-log-snap", "multiple-snapshots", "unexpected-log-entry"].includes(name)) {
        assert.deepEqual(requests.filter((item) => item.method === "GET").map((item) => item.path),
          [`/${name}/lists/vault.json`], `${name} strict must fail before reading journal bytes`);
      }
    }
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(hashTree(ORIGINAL_VAULT), manifestTree(manifest), "fixture vault must remain unchanged");
    for (const [name, before] of Object.entries(scenarioTrees)) {
      assert.deepEqual(hashTree(path.join(scenarios, name)), before, `disposable scenario ${name} changed`);
    }
    console.log("PASS real Chromium -> WsgiDAV exact-origin CORS, snapshot+tail merge vs checked-in Rust oracle, fail-closed negatives, read-only");
    await context.close();
  } finally {
    if (browser) await browser.close();
    if (dav) await dav.kill();
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
