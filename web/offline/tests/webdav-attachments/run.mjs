#!/usr/bin/env node
// Reproducible real Rust Lists v0.8.10 attachment <-> actual Chromium UI
// acceptance harness for WW5. The pinned Rust binary uploads a synthetic blob
// into a disposable loopback WsgiDAV vault; the actual web/offline app is then
// driven through its UI for verified download, offline reopen, and
// missing/corrupt/interrupted refusal. No test-only runtime path is used.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readNativeState } from "../webdav-product/native.mjs";
import { startNativePeer } from "./native.mjs";
import { startAttachmentProxy } from "./proxy.mjs";
import { ProductRedError, runProductAcceptance } from "./product.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..", "..");
const PRODUCT_HARNESS = path.resolve(__dirname, "..", "webdav-product");
const FIXTURE = path.join(APP_ROOT, "tests", "fixtures", "webdav");
const DAV_SERVER = path.join(PRODUCT_HARNESS, "dav_server.py");
const require = createRequire(import.meta.url);

const PIN = {
  sourceRepository: "ghcr.io/juev/lists",
  sourceTag: "0.8.10",
  sourceReleaseUrl: "https://github.com/juev/lists/releases/tag/v0.8.10",
  sourceCommit: "02c173cb7172b8305df801be4561aaf04470176b",
  sourceManifestDigest: "sha256:ba9d0e904b54ad2fc87db0f9505fce5c518d0d6ae8636074f1490bef7bc916d7",
  binarySha256: "b5ea5fb08361462905bc01581bf84c917548848da8a1e89b196fafcdf2147876",
  binarySize: 7825200,
};

const RUST_TASK_ID = "01a2a4ce-fe9d-75ab-998b-984baf5a2764";
const RUST_ATTACHMENT_NAME = "rust-attachment.bin";
const RUST_ATTACHMENT_BYTES = Buffer.alloc(4096);
for (let index = 0; index < RUST_ATTACHMENT_BYTES.length; index += 1) {
  RUST_ATTACHMENT_BYTES[index] = (index * 31 + 17) & 0xff;
}

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function tree(root) {
  const out = {};
  const walk = (directory, relative) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))) {
      const next = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full, next);
      else {
        const bytes = fs.readFileSync(full);
        out[next] = `${bytes.length}:${sha256(bytes)}`;
      }
    }
  };
  walk(root, "");
  return out;
}

function expandUser(value) {
  if (typeof value !== "string") return value;
  if (value === "~") return os.homedir();
  if (value.startsWith("~/")) return path.join(os.homedir(), value.slice(2));
  return value;
}

function isExecutable(file) {
  try {
    return fs.statSync(file).isFile() && fs.accessSync(file, fs.constants.X_OK) === undefined;
  } catch {
    return false;
  }
}

function resolveExecutable(value, label, fallbacks = []) {
  const candidates = [...(value ? [value] : []), ...fallbacks];
  for (let candidate of candidates) {
    if (!candidate) continue;
    candidate = expandUser(candidate);
    if (candidate.includes(path.sep)) {
      const full = path.resolve(candidate);
      if (isExecutable(full)) return full;
      continue;
    }
    for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
      const full = path.join(directory, candidate);
      if (isExecutable(full)) return full;
    }
  }
  throw new Error(`${label} not found. Set ${label} to an executable.`);
}

function loadPlaywright() {
  const configuredValue = process.env.PLAYWRIGHT_PATH
    ? expandUser(process.env.PLAYWRIGHT_PATH)
    : "playwright-core";
  const configured = path.isAbsolute(configuredValue) ? configuredValue : configuredValue;
  try {
    const module = require(configured);
    const resolved = path.isAbsolute(configured) ? configured : path.dirname(require.resolve(configured));
    return { module, resolved };
  } catch (error) {
    throw new Error(`Playwright not found (${configured}). Install playwright-core or set PLAYWRIGHT_PATH: ${error.message}`);
  }
}

function verifyFixture() {
  const manifest = JSON.parse(fs.readFileSync(path.join(FIXTURE, "manifest.json"), "utf8"));
  const provenance = manifest.provenance;
  assert.equal(manifest.schema, 1);
  for (const [key, expected] of Object.entries(PIN)) {
    assert.equal(provenance[key], expected, `fixture provenance ${key}`);
  }
  assert.equal(provenance.vaultFormat, 2);
  for (const row of manifest.files) {
    const full = path.join(FIXTURE, row.path);
    assert.ok(fs.existsSync(full), `fixture file missing: ${row.path}`);
    assert.equal(fs.lstatSync(full).isSymbolicLink(), false, `fixture symlink refused: ${row.path}`);
    const bytes = fs.readFileSync(full);
    assert.equal(bytes.length, row.size, `fixture size ${row.path}`);
    assert.equal(sha256(bytes), row.sha256, `fixture sha256 ${row.path}`);
  }
  const rawVault = fs.readFileSync(path.join(FIXTURE, "vault", "lists", "vault.json"));
  assert.deepEqual(JSON.parse(rawVault.toString("utf8")), { format: 2, vault: provenance.vaultId });
  const oracleBytes = fs.readFileSync(path.join(FIXTURE, "oracle-fields.json"));
  const rows = JSON.parse(oracleBytes.toString("utf8"));
  assert.equal(rows.length, 159);
  assert.equal(oracleBytes.toString("utf8"), `${JSON.stringify(rows)}\n`);
  const keys = rows.map((row) => `${row[0]}\0${row[1]}\0${row[2]}`);
  assert.deepEqual(keys, [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  assert.equal(new Set(keys).size, keys.length);
  return { manifest, provenance, rows, rawVault };
}

function verifyNativeBinary(binary) {
  assert.ok(binary && fs.existsSync(binary), `native binary missing: ${binary}`);
  assert.equal(fs.statSync(binary).size, PIN.binarySize, "native binary size");
  assert.equal(sha256(fs.readFileSync(binary)), PIN.binarySha256, "native binary sha256");
}

function resolveConfig() {
  const node = resolveExecutable(process.env.NODE, "NODE", ["node"]);
  const chromiumPath = resolveExecutable(process.env.CHROMIUM, "CHROMIUM", [
    "/opt/hermes/tools/chromium-1254/chrome-linux64/chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  ]);
  const python = resolveExecutable(process.env.PYTHON, "PYTHON", ["python3"]);
  const wsgiPython = resolveExecutable(process.env.WSGIDAV_PYTHON, "WSGIDAV_PYTHON", [python]);
  const playwright = loadPlaywright();
  const nativeValue = process.env.LISTS_NATIVE_BIN;
  if (!nativeValue) {
    throw new Error(
      "LISTS_NATIVE_BIN is required: Linux amd64 lists-web v0.8.10 binary with "
        + `SHA-256 ${PIN.binarySha256} and size ${PIN.binarySize}.`,
    );
  }
  const nativeBinary = path.resolve(expandUser(nativeValue));
  return {
    node,
    chromiumPath,
    chromium: playwright.module.chromium,
    playwrightPath: playwright.resolved,
    python,
    wsgiPython,
    nativeBinary,
    username: "probe",
    password: `attachment-${crypto.randomBytes(18).toString("hex")}`,
  };
}

async function startAppServer() {
  const mime = (file) => {
    if (file.endsWith(".html")) return "text/html; charset=utf-8";
    if (file.endsWith(".mjs") || file.endsWith(".js")) return "text/javascript; charset=utf-8";
    if (file.endsWith(".css")) return "text/css; charset=utf-8";
    if (file.endsWith(".json") || file.endsWith(".webmanifest")) return "application/json; charset=utf-8";
    if (file.endsWith(".svg")) return "image/svg+xml";
    return "application/octet-stream";
  };
  const requests = [];
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch {
        res.writeHead(400).end("bad path");
        return;
      }
      requests.push({ method: req.method, path: pathname });
      if (pathname === "/") pathname = "/index.html";
      const target = path.resolve(APP_ROOT, pathname.replace(/^\/+/, ""));
      if (target !== APP_ROOT && !target.startsWith(`${APP_ROOT}${path.sep}`)) {
        res.writeHead(403).end("forbidden");
        return;
      }
      const body = await fsp.readFile(target);
      res.writeHead(200, { "Content-Type": mime(target), "Cache-Control": "no-store" });
      res.end(body);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function startDav({ root, origin, username, password, wsgiPython }) {
  let stderr = "";
  const child = spawn(wsgiPython, [DAV_SERVER, root, origin, username, password], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => {
    if (stderr.length < 6000) stderr += chunk.toString();
  });
  const port = await new Promise((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`WsgiDAV did not become ready: ${stderr}`));
    }, 15000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      const match = /^READY (\d+)$/m.exec(stdout);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`WsgiDAV exited before ready (${code}): ${stderr}`));
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
  return {
    port,
    base: `http://127.0.0.1:${port}/`,
    async close() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 3000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}

async function prepareRustVault({ config, dav, davRoot, tempRoot }) {
  const originRoot = path.join(davRoot, "origin");
  fs.mkdirSync(originRoot, { recursive: true });
  fs.cpSync(path.join(FIXTURE, "vault", "lists"), path.join(originRoot, "lists"), { recursive: true });
  const native = await startNativePeer({
    binary: config.nativeBinary,
    homeDir: path.join(tempRoot, "native", "home"),
    dataDir: path.join(tempRoot, "native", "data"),
    syncUrl: `${dav.base}origin/`,
    username: config.username,
    password: config.password,
  });
  try {
    const pull = await native.call("sync");
    assert.ok(pull.pulled > 0, `native pull should read the pinned fixture vault: ${JSON.stringify(pull)}`);
    let uploaded = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      uploaded = await native.uploadAttachment(
        RUST_TASK_ID,
        RUST_ATTACHMENT_NAME,
        RUST_ATTACHMENT_BYTES,
        "application/octet-stream",
      );
      assert.equal(uploaded.name, RUST_ATTACHMENT_NAME);
      assert.equal(uploaded.size, RUST_ATTACHMENT_BYTES.length);
      assert.equal(uploaded.mime, "application/octet-stream");
      assert.ok(typeof uploaded.id === "string" && uploaded.id.length > 0);
      if (uploaded.present === true) break;
      // The native background pass can race the first local copy; verify
      // through the client task view, then replace the record once if needed.
      await sleep(150);
      const taskView = await native.request(`task?id=${encodeURIComponent(RUST_TASK_ID)}`);
      const seen = taskView.attachments?.find((entry) => entry.id === uploaded.id);
      if (seen?.present === true) {
        uploaded = { ...uploaded, present: true };
        break;
      }
      await native.call("removeAttachment", { id: uploaded.id });
      const afterRemoval = await native.request(`task?id=${encodeURIComponent(RUST_TASK_ID)}`);
      assert.equal(afterRemoval.attachments?.some((entry) => entry.id === uploaded.id), false,
        "failed upload record must be removed");
    }
    assert.equal(uploaded?.present, true, `native upload did not keep a local copy: ${JSON.stringify(uploaded)}`);

    const push = await native.call("sync");
    assert.ok(push.pushed > 0, `native upload sync should push changes: ${JSON.stringify(push)}`);

    const digest = sha256(RUST_ATTACHMENT_BYTES);
    const blobPath = path.join(originRoot, "lists", "blobs", digest.slice(0, 2), digest);
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if (fs.existsSync(blobPath) && fs.statSync(blobPath).size === RUST_ATTACHMENT_BYTES.length) break;
      await sleep(100);
    }
    assert.ok(fs.existsSync(blobPath), `native sync did not write the attachment blob: ${blobPath}`);
    assert.deepEqual(fs.readFileSync(blobPath), RUST_ATTACHMENT_BYTES, "Rust-originated blob bytes");
    assert.equal(sha256(fs.readFileSync(blobPath)), digest, "Rust-originated blob SHA-256");

    const nativeState = await readNativeState(native.dataDir, RUST_TASK_ID);
    const attachmentRows = new Map(
      nativeState.rows
        .filter((row) => row[0] === "attachment" && row[1] === uploaded.id)
        .map((row) => [row[2], row[3]]),
    );
    assert.equal(attachmentRows.get("task"), RUST_TASK_ID);
    assert.equal(attachmentRows.get("name"), RUST_ATTACHMENT_NAME);
    assert.equal(attachmentRows.get("mime"), "application/octet-stream");
    assert.equal(attachmentRows.get("size"), RUST_ATTACHMENT_BYTES.length);
    assert.equal(attachmentRows.get("sha256"), digest);

    const listDir = path.join(originRoot, "lists");
    const logs = fs.readdirSync(path.join(listDir, "log"))
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => fs.readFileSync(path.join(listDir, "log", name), "utf8"));
    assert.ok(logs.some((text) => text.includes(uploaded.id) && text.includes(digest)),
      "native journal must contain the attachment metadata");

    return {
      attachmentId: uploaded.id,
      nativeRows: attachmentRows.size,
    };
  } finally {
    await native.stop();
  }
}

async function verifyProxyControl({ browser, app, proxy, scenarioRoot, scenario, rust }) {
  const digest = sha256(RUST_ATTACHMENT_BYTES);
  const blobRelative = `lists/blobs/${digest.slice(0, 2)}/${digest}`;
  const proxyPath = `/${scenario}/${blobRelative}`;
  const auth = `Basic ${Buffer.from(`${rust.username}:${rust.password}`).toString("base64")}`;
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    await page.goto(`${app.origin}/`, { waitUntil: "load" });
    await page.waitForFunction(() => document.documentElement.dataset.ready === "1", null, { timeout: 15000 });
    const base = `${proxy.origin}/${scenario}/`;

    const good = await page.evaluate(async ({ url, header }) => {
      const response = await fetch(url, {
        headers: { Authorization: header },
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, bytes: [...bytes] };
    }, { url: `${base}${blobRelative}`, header: auth });
    assert.equal(good.status, 200);
    assert.deepEqual(Buffer.from(good.bytes), RUST_ATTACHMENT_BYTES, "proxy must deliver Rust bytes intact");
    const goodEvent = proxy.events.find((event) => event.method === "GET"
      && event.path === proxyPath && event.status === 200 && event.injected === null);
    assert.equal(goodEvent.upstreamBodySha256, digest);
    assert.equal(goodEvent.deliveredBodySha256, digest);
    assert.equal(goodEvent.delivered, true);

    const missingArm = proxy.injectNextGet("missing", proxyPath);
    const missing = await page.evaluate(async ({ url, header }) => {
      const response = await fetch(url, {
        headers: { Authorization: header },
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      return { status: response.status, length: (await response.arrayBuffer()).byteLength };
    }, { url: `${base}${blobRelative}`, header: auth });
    const missingRecord = await missingArm;
    assert.equal(missing.status, 404);
    assert.equal(missing.length, 0);
    assert.equal(missingRecord.record.injected, "missing");

    const corruptArm = proxy.injectNextGet("corrupt", proxyPath);
    const corrupt = await page.evaluate(async ({ url, header }) => {
      const response = await fetch(url, {
        headers: { Authorization: header },
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      return { status: response.status, bytes: [...bytes] };
    }, { url: `${base}${blobRelative}`, header: auth });
    const corruptRecord = await corruptArm;
    assert.equal(corrupt.status, 200);
    assert.equal(corrupt.bytes.length, RUST_ATTACHMENT_BYTES.length);
    assert.notDeepEqual(Buffer.from(corrupt.bytes), RUST_ATTACHMENT_BYTES);
    assert.equal(corruptRecord.record.injected, "corrupt");
    assert.equal(corruptRecord.record.upstreamBodySha256, digest);
    assert.notEqual(corruptRecord.record.deliveredBodySha256, digest);

    const interruptedArm = proxy.injectNextGet("interrupted", proxyPath);
    const interrupted = await page.evaluate(async ({ url, header }) => {
      try {
        const response = await fetch(url, {
          headers: { Authorization: header },
          mode: "cors",
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
        });
        const bytes = new Uint8Array(await response.arrayBuffer());
        return { status: response.status, bytes: [...bytes], error: null };
      } catch (error) {
        return { status: null, bytes: null, error: error?.name || "error" };
      }
    }, { url: `${base}${blobRelative}`, header: auth });
    const interruptedRecord = await interruptedArm;
    assert.ok(interrupted.error, `interrupted GET must reject: ${JSON.stringify(interrupted)}`);
    assert.equal(interruptedRecord.record.injected, "interrupted");
    assert.equal(interruptedRecord.record.delivered, false);

    const events = proxy.events.filter((event) => event.path.startsWith(`/${scenario}/`));
    assert.ok(events.every((event) => ["GET", "OPTIONS", "PROPFIND", "HEAD"].includes(event.method)),
      "proxy control must only issue read methods");
  } finally {
    await context.close();
  }
}

function installSignalCleanup(cleanup) {
  let running = false;
  const handler = async () => {
    if (running) return;
    running = true;
    try { await cleanup(); } finally { process.exit(130); }
  };
  process.once("SIGINT", handler);
  process.once("SIGTERM", handler);
}

async function main() {
  const prereqOnly = process.argv.includes("--prereqs-only");
  let config = null;
  let fixture = null;
  let tempRoot = null;
  let browser = null;
  let proxy = null;
  let dav = null;
  let app = null;

  const cleanup = async () => {
    try { await browser?.close(); } catch { /* closed */ }
    browser = null;
    try { await proxy?.close(); } catch { /* closed */ }
    proxy = null;
    try { await dav?.close(); } catch { /* closed */ }
    dav = null;
    try { await app?.close(); } catch { /* closed */ }
    app = null;
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = null;
    }
  };
  installSignalCleanup(cleanup);

  try {
    config = resolveConfig();
    fixture = verifyFixture();
    verifyNativeBinary(config.nativeBinary);
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wda-"));
    const davRoot = path.join(tempRoot, "dav");
    fs.mkdirSync(davRoot, { recursive: true });
    app = await startAppServer();
    dav = await startDav({
      root: davRoot,
      origin: app.origin,
      username: config.username,
      password: config.password,
      wsgiPython: config.wsgiPython,
    });

    const rustVault = await prepareRustVault({ config, dav, davRoot, tempRoot });
    const originRoot = path.join(davRoot, "origin");
    const rustTree = tree(originRoot);
    const digest = sha256(RUST_ATTACHMENT_BYTES);
    assert.equal(rustTree[`lists/blobs/${digest.slice(0, 2)}/${digest}`],
      `${RUST_ATTACHMENT_BYTES.length}:${digest}`,
      "Rust-originated tree must contain the exact attachment blob");

    const scenarios = ["proxy-control", "verified", "missing", "corrupt", "interrupted"];
    for (const scenario of scenarios) {
      const target = path.join(davRoot, scenario);
      fs.mkdirSync(target, { recursive: true });
      fs.cpSync(path.join(originRoot, "lists"), path.join(target, "lists"), { recursive: true });
      assert.deepEqual(tree(target), rustTree, `disposable Rust vault copy ${scenario}`);
    }

    proxy = await startAttachmentProxy({ targetPort: dav.port, appOrigin: app.origin });
    browser = await config.chromium.launch({
      executablePath: config.chromiumPath,
      headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });

    await verifyProxyControl({
      browser,
      app,
      proxy,
      scenarioRoot: path.join(davRoot, "proxy-control"),
      scenario: "proxy-control",
      rust: { username: config.username, password: config.password },
    });
    assert.deepEqual(tree(path.join(davRoot, "proxy-control")), rustTree,
      "proxy control must not mutate its vault copy");

    verifyFixture();
    verifyNativeBinary(config.nativeBinary);
    console.log(
      "PASS prerequisites: pinned fixture manifest/vault/oracle, pinned native v0.8.10 binary, "
        + `Rust upload of ${RUST_ATTACHMENT_BYTES.length} bytes (sha256 ${digest.slice(0, 12)}…), `
        + "Chromium -> proxy -> WsgiDAV verified/missing/corrupt/interrupted controls",
    );
    if (prereqOnly) return;

    const result = await runProductAcceptance({
      browser,
      appOrigin: app.origin,
      app,
      proxy,
      davBase: dav.base,
      davRoot,
      tempRoot,
      scenarios,
      rust: {
        taskId: RUST_TASK_ID,
        attachmentId: rustVault.attachmentId,
        name: RUST_ATTACHMENT_NAME,
        mime: "application/octet-stream",
        size: RUST_ATTACHMENT_BYTES.length,
        sha256: digest,
        bytes: RUST_ATTACHMENT_BYTES,
      },
      rustTree,
      username: config.username,
      password: config.password,
      nativeBinary: config.nativeBinary,
      tree,
      sha256,
    });
    verifyFixture();
    verifyNativeBinary(config.nativeBinary);
    console.log(`PASS attachment acceptance: ${JSON.stringify(result)}`);
  } catch (error) {
    if (error instanceof ProductRedError) {
      console.error(`PRODUCT RED [${error.code}]: ${error.message}`);
      if (error.details) console.error(`evidence: ${JSON.stringify(error.details)}`);
    } else {
      console.error(`FAIL: ${error?.stack || error}`);
    }
    process.exitCode = 1;
  } finally {
    if (config && fixture) {
      try {
        verifyFixture();
        verifyNativeBinary(config.nativeBinary);
      } catch (error) {
        console.error(`PIN FAILURE: ${error.message}`);
        process.exitCode = 1;
      }
    }
    await cleanup();
  }
}

await main();
