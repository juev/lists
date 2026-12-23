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

function assertPositiveAgainstOracle(result, oracleRows) {
  assert.deepEqual(result.vault, { format: 2, id: "01a2a4ce-fed9-731a-bbfb-12f5700d4ca4", root: "lists" });
  assert.deepEqual(result.applied, [
    { kind: "snapshot", device: "1472e9d06223", seq: 1, changes: 148, root: "lists" },
    { kind: "log", device: "1472e9d06223", seq: 2, changes: 15, root: "lists" },
  ]);
  assert.equal(oracleRows.length, 159);
  assert.equal(result.registers.length, 159);
  const registers = new Map(result.registers.map((row) => [`${row.kind}\0${row.id}\0${row.field}`, row]));
  for (const [kind, id, field, value, stamp] of oracleRows) {
    const reg = registers.get(`${kind}\0${id}\0${field}`);
    assert.ok(reg, `missing register ${kind}/${id}/${field}`);
    assert.deepEqual(reg.value, value);
    assert.equal(reg.stamp, stamp);
  }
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
    });
    const callEndpoint = async (endpoint, credentials) => page.evaluate(async ({ endpoint, username, password }) => {
      try {
        const result = await window.__readWebdav({ endpoint, username, password });
        return {
          ok: true,
          result: {
            endpoint: result.endpoint, vault: result.vault, applied: result.applied, cursors: result.cursors,
            registers: [...result.registers.values()],
          },
        };
      } catch (error) {
        return { ok: false, error: { name: error?.name, code: error?.code, message: error?.message } };
      }
    }, { endpoint, ...(credentials ?? {}) });
    const call = (name, credentials) => callEndpoint(`${dav.origin}/${name}/`, credentials);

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
