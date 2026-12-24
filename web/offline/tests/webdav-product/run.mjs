#!/usr/bin/env node
// Reproducible real Chromium <-> WsgiDAV <-> original Rust Lists v0.8.10
// product-path acceptance harness for manual WebDAV writes (WW1–WW4).
//
// Default run first proves isolated prerequisites (including the existing
// unchanged append probe and a harness-injected network loss control), then
// drives the actual app UI. If the product panel/coordinator is not wired yet,
// the product phase fails explicitly RED; `--prereqs-only` runs only the
// independent prerequisites. Opt-in `--https` serves the static app and fault
// proxy with a disposable OpenSSL CA trusted only in an isolated browser NSS
// profile (loopback only; original Rust and WsgiDAV stay on loopback HTTP).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startDavProxy } from "./proxy.mjs";
import { assertCertificateRejected, createHttpsMaterial, prepareBrowserHome, runHttpsSelfCheck, trustTestCa } from "./https.mjs";
import { ProductRedError, runProductAcceptance } from "./product.mjs";
import { runCutoverAcceptance } from "./cutover.mjs";
import { runReturnAcceptance } from "./browser-return.mjs";
import { runMigrationAcceptance } from "./migration.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..", "..");
const REPO = path.resolve(APP_ROOT, "..", "..");
const FIXTURE = path.join(APP_ROOT, "tests", "fixtures", "webdav");
const PROBE = path.join(REPO, "docs", "research", "offline-web", "webdav-append", "probe.py");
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
    const resolved = path.isAbsolute(configured)
      ? configured
      : path.dirname(require.resolve(configured));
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
  assert.ok(provenance.sourceReleaseUrl === PIN.sourceReleaseUrl);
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
  assert.equal(oracleBytes.toString("utf8"),
    `${JSON.stringify(rows)}\n`, "oracle must be compact canonical JSON with trailing LF");
  const keys = rows.map((row) => `${row[0]}\0${row[1]}\0${row[2]}`);
  assert.deepEqual(keys, [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    "oracle rows must be sorted");
  assert.equal(new Set(keys).size, keys.length, "oracle keys must be unique");
  return { manifest, provenance, rows, rawVault };
}

function verifyNativeBinary(binary) {
  assert.ok(binary && fs.existsSync(binary), `native binary missing: ${binary}`);
  assert.equal(fs.statSync(binary).size, PIN.binarySize, "native binary size");
  assert.equal(sha256(fs.readFileSync(binary)), PIN.binarySha256, "native binary sha256");
}

function resolveConfig(useFirefox) {
  const node = resolveExecutable(process.env.NODE, "NODE", ["node"]);
  const chromiumPath = useFirefox ? undefined : resolveExecutable(process.env.CHROMIUM, "CHROMIUM", [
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
    firefox: useFirefox ? playwright.module.firefox : null,
    playwrightPath: playwright.resolved,
    python,
    wsgiPython,
    nativeBinary,
    username: "probe",
    password: `product-da-${crypto.randomBytes(18).toString("hex")}`,
  };
}

function copyScenarios(davRoot, manifest) {
  const scenarios = ["proxy-control", "loss", "ordinary", "mismatch", "tabs"];
  for (const scenario of scenarios) {
    const target = path.join(davRoot, scenario);
    fs.mkdirSync(target, { recursive: true });
    fs.cpSync(path.join(FIXTURE, "vault", "lists"), path.join(target, "lists"), { recursive: true });
    const expected = Object.fromEntries(manifest.files
      .filter((row) => row.path.startsWith("vault/"))
      .map((row) => [row.path.slice("vault/".length), `${row.size}:${row.sha256}`]));
    assert.deepEqual(tree(target), expected, `disposable fixture copy ${scenario}`);
  }
  return scenarios;
}

async function startAppServer({ tls = null } = {}) {
  const mime = (file) => {
    if (file.endsWith(".html")) return "text/html; charset=utf-8";
    if (file.endsWith(".mjs") || file.endsWith(".js")) return "text/javascript; charset=utf-8";
    if (file.endsWith(".css")) return "text/css; charset=utf-8";
    if (file.endsWith(".json") || file.endsWith(".webmanifest")) return "application/json; charset=utf-8";
    if (file.endsWith(".svg")) return "image/svg+xml";
    return "application/octet-stream";
  };
  const requests = [];
  let unavailable = false;
  const handler = async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      let pathname;
      try { pathname = decodeURIComponent(url.pathname); } catch {
        res.writeHead(400).end("bad path");
        return;
      }
      requests.push({ method: req.method, path: pathname });
      if (unavailable) {
        res.writeHead(503, { "Cache-Control": "no-store" }).end();
        return;
      }
      if (pathname === "/") pathname = "/index.html";
      const target = path.resolve(APP_ROOT, pathname.replace(/^\/+/, ""));
      if (target !== APP_ROOT && !target.startsWith(`${APP_ROOT}${path.sep}`)) {
        res.writeHead(403).end("forbidden");
        return;
      }
      const body = await fsp.readFile(target);
      res.writeHead(200, {
        "Content-Type": mime(target),
        "Cache-Control": "no-store",
      });
      res.end(body);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    }
  };
  const makeServer = () => (tls
    ? https.createServer({ key: tls.key, cert: tls.cert }, handler)
    : http.createServer(handler));
  const listen = (server, port, host) => new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const servers = [];
  const primary = makeServer();
  await listen(primary, 0, "127.0.0.1");
  servers.push(primary);
  const port = primary.address().port;
  if (tls) {
    // Also answer on IPv6 loopback at the same port so https://localhost:<port>
    // works even when localhost resolves to ::1 first. Both addresses are
    // loopback-only; nothing is exposed outside the host.
    const v6 = makeServer();
    try {
      await listen(v6, port, "::1");
      servers.push(v6);
    } catch {
      try { v6.close(); } catch { /* not listening */ }
    }
  }
  const scheme = tls ? "https" : "http";
  const origin = `${scheme}://127.0.0.1:${port}`;
  return {
    port,
    origin,
    requests,
    setUnavailable(value) { unavailable = value; },
    async close() {
      for (const server of servers) {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
    },
  };
}

async function startDav({ root, origin, username, password, wsgiPython }) {
  const script = path.join(__dirname, "dav_server.py");
  let stderr = "";
  const child = spawn(wsgiPython, [script, root, origin, username, password], {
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

async function launchBrowser(config, profile) {
  const options = {
    executablePath: config.chromiumPath,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  };
  if (profile) {
    const { home } = profile;
    // The disposable CA belongs to this browser profile, not the user or system trust store.
    options.env = {
      ...process.env,
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
    };
  }
  if (config.firefox) {
    const context = await config.firefox.launchPersistentContext(profile.nssdb, {
      headless: true, env: options.env,
    });
    const browser = context.browser();
    if (browser) return browser;
    await context.close();
    throw new Error("Firefox did not expose its persistent test browser");
  }
  return config.chromium.launch(options);
}

async function runHttpsPrelude({ httpsMaterial, browser, app, proxy, davRoot, username, password, useFirefox }) {
  if (!httpsMaterial) return;
  await runHttpsSelfCheck({ browser, app, untrustedCert: useFirefox ? null : httpsMaterial.untrusted });
  console.log(
    `PASS HTTPS guard: trusted disposable CA secure context on ${app.origin} `
      + `and https://localhost:${app.port}; untrusted certificate rejected by ${useFirefox ? "Firefox" : "Chromium"}`,
  );
  const { verifyHttpsCors } = await import("./https-cors.mjs");
  await verifyHttpsCors({ browser, app, proxy, davRoot, username, password });
}

async function runExistingProbe(config, tempRoot) {
  assert.ok(fs.existsSync(PROBE), `existing append probe missing: ${PROBE}`);
  const env = {
    ...process.env,
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    NODE: config.node,
    CHROMIUM: config.chromiumPath,
    PLAYWRIGHT_PATH: config.playwrightPath,
    WSGIDAV_PYTHON: config.wsgiPython,
    LISTS_NATIVE_BIN: config.nativeBinary,
  };
  const result = await new Promise((resolve, reject) => {
    const child = spawn(config.python, [PROBE], {
      cwd: REPO,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("existing probe.py timed out after 120s"));
    }, 120000);
    child.stdout.on("data", (chunk) => { if (stdout.length < 20000) stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { if (stderr.length < 20000) stderr += chunk.toString(); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
  if (result.code !== 0 || !result.stdout.includes("PASS native -> browser")) {
    throw new Error(
      `existing probe.py failed (exit ${result.code}):\n${result.stderr.slice(-4000)}\n${result.stdout.slice(-2000)}`,
    );
  }
  const summary = result.stdout.split("\n").filter((line) =>
    /^(browser:|verified bytes:|pull:|push:|repeat:|PASS native)/.test(line));
  console.log("existing probe (unchanged): PASS");
  for (const line of summary) console.log(`  ${line}`);
}

async function runProxyControl({ browser, appOrigin, proxy, davRoot, username, password }) {
  const scenario = "proxy-control";
  const root = path.join(davRoot, scenario);
  const relative = "lists/log/aaaaaaaaaaaa-0000000001.jsonl";
  const diskPath = path.join(root, relative);
  assert.equal(fs.existsSync(diskPath), false, "proxy control path must start absent");
  const body = Buffer.from(
    '{"v":2,"device":"aaaaaaaaaaaa","seq":1,"count":1}\n'
      + '{"k":"task","i":"01a2a4ce-fe9d-75ab-998b-984baf5a2764","f":"title",'
      + '"v":"Proxy control","t":"01a2a4cefee3-0001-aaaaaaaaaaaa"}\n',
    "utf8",
  );
  const auth = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
  const endpoint = `${proxy.origin}/${scenario}/`;
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    await page.goto(`${appOrigin}/`, { waitUntil: "load" });
    const dropped = proxy.dropNextPut(`/${scenario}/${relative}`);
    const first = await page.evaluate(async ({ endpoint: base, relative: rel, bytes, auth: header }) => {
      const url = `${base}${rel}`;
      try {
        const response = await fetch(url, {
          method: "PUT",
          headers: {
            Authorization: header,
            "Content-Type": "application/octet-stream",
            "If-None-Match": "*",
          },
          body: new Uint8Array(bytes),
          mode: "cors",
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
        });
        return { status: response.status };
      } catch (error) {
        return { error: error.name };
      }
    }, { endpoint, relative, bytes: [...body], auth });
    assert.ok(first.error, `injected lost response must reject fetch: ${JSON.stringify(first)}`);
    assert.equal(first.status, undefined);
    await Promise.race([
      dropped,
      sleep(10000).then(() => { throw new Error("proxy drop arm did not fire"); }),
    ]);
    assert.deepEqual(fs.readFileSync(diskPath), body, "dropped PUT must have committed exact bytes first");
    const puts = proxy.events.filter((event) =>
      event.method === "PUT" && event.path.startsWith(`/${scenario}/`));
    assert.equal(puts.length, 1);
    assert.equal(puts[0].status, 201);
    assert.equal(puts[0].dropped, true);
    assert.equal(puts[0].delivered, false);
    assert.equal(puts[0].origin, appOrigin);
    assert.equal(puts[0].ifNoneMatch, "*");
    const second = await page.evaluate(async ({ endpoint: base, relative: rel, bytes, auth: header }) => {
      const url = `${base}${rel}`;
      const put = await fetch(url, {
        method: "PUT",
        headers: {
          Authorization: header,
          "Content-Type": "application/octet-stream",
          "If-None-Match": "*",
        },
        body: new Uint8Array(bytes),
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      const get = await fetch(url, {
        headers: { Authorization: header },
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      const bytesOut = new Uint8Array(await get.arrayBuffer());
      const vault = await fetch(`${base}lists/vault.json`, {
        headers: { Authorization: header },
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      return {
        putStatus: put.status,
        getStatus: get.status,
        getBytes: [...bytesOut],
        vaultStatus: vault.status,
        vaultBytes: [...new Uint8Array(await vault.arrayBuffer())],
      };
    }, { endpoint, relative, bytes: [...body], auth });
    assert.equal(second.putStatus, 412, "repeat conditional PUT must be a real 412");
    assert.equal(second.getStatus, 200, "exact fresh GET readback must be delivered");
    assert.deepEqual(Buffer.from(second.getBytes), body);
    assert.equal(second.vaultStatus, 200);
    assert.equal(second.vaultBytes.length, 59);
    const after = proxy.events.filter((event) =>
      event.method === "PUT" && event.path.startsWith(`/${scenario}/`));
    assert.equal(after.length, 2);
    assert.equal(after[1].status, 412);
    assert.equal(after[1].delivered, true);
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
  const cutover = process.argv.includes("--cutover");
  const sealedReturn = process.argv.includes("--return-sealed");
  const migration = process.argv.includes("--migration");
  const returning = sealedReturn || process.argv.includes("--return");
  const useHttps = process.argv.includes("--https");
  const useFirefox = process.argv.includes("--firefox");
  let config = null;
  let fixture = null;
  let tempRoot = null;
  let browser = null;
  let proxy = null;
  let dav = null;
  let app = null;
  let httpsMaterial = null;
  let profile = null;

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
    assert.ok(!useFirefox || (useHttps && (returning || migration)), "--firefox requires --https and a return or migration lane");
    config = resolveConfig(useFirefox);
    fixture = verifyFixture();
    verifyNativeBinary(config.nativeBinary);
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wdp-"));
    const davRoot = path.join(tempRoot, "dav");
    if (useHttps) {
      httpsMaterial = createHttpsMaterial({ dir: path.join(tempRoot, "https") });
      profile = prepareBrowserHome({
        dir: path.join(tempRoot, "browser-home"),
        firefox: useFirefox,
      });
      if (!useFirefox) trustTestCa(profile, httpsMaterial.caCert);
      console.log(
        `HTTPS rehearsal: disposable CA ${httpsMaterial.caCert}; isolated ${useFirefox ? "Firefox" : "Chromium"} HOME ${profile.home}; `
          + `certutil ${profile.certutil}`,
      );
    }
    if (cutover || returning || migration) {
      fs.mkdirSync(davRoot, { recursive: true });
      app = await startAppServer({ tls: httpsMaterial?.server ?? null });
      dav = await startDav({
        root: davRoot,
        origin: app.origin,
        username: config.username,
        password: config.password,
        wsgiPython: config.wsgiPython,
      });
      proxy = await startDavProxy({
        targetPort: dav.port,
        tls: httpsMaterial?.server ?? null,
      });
      if (useFirefox) {
        // Playwright can report a generic SSL error. Retest the exact same origin, server and profile after adding only the CA.
        const untrusted = await launchBrowser(config, profile);
        try {
          await assertCertificateRejected(untrusted, app.origin, /\b(?:SEC_ERROR_UNKNOWN_ISSUER|SSL_ERROR_UNKNOWN)\b/);
        } finally {
          await untrusted.close();
        }
        trustTestCa(profile, httpsMaterial.caCert);
      }
      browser = await launchBrowser(config, profile);
      await runHttpsPrelude({
        httpsMaterial,
        browser,
        app,
        proxy,
        davRoot,
        username: config.username,
        password: config.password,
        useFirefox,
      });
      if (migration) {
        await runMigrationAcceptance({ browser, app, proxy, dav, davRoot, tempRoot, fixtureRows: fixture.rows,
          username: config.username, password: config.password, nativeBinary: config.nativeBinary, tree, sha256 });
        verifyFixture();
        verifyNativeBinary(config.nativeBinary);
        return;
      }
      if (returning) {
        const result = await runReturnAcceptance({
          browser,
          app,
          proxy,
          dav,
          davRoot,
          tempRoot,
          manifest: fixture.manifest,
          fixtureRows: fixture.rows,
          username: config.username,
          password: config.password,
          nativeBinary: config.nativeBinary,
          binarySha256: PIN.binarySha256,
          binarySize: PIN.binarySize,
          tree,
          sha256,
        }, sealedReturn);
        verifyFixture();
        verifyNativeBinary(config.nativeBinary);
        console.log(
          "PASS return acceptance: Rust baseline export -> offline browser edits/creation "
            + "-> concurrent Rust conflict -> read-only preview -> selected conditional return "
            + "-> original Rust DB/UI with original and browser UUIDs, attachments/Trash/blob "
            + "preserved, repeat no-op and stale preview rejected",
        );
        console.log(`RETURN COUNTS ${JSON.stringify({
          fixtureRows: fixture.rows.length,
          browserCreatedId: result.browserEdits.browserCreatedId,
          previewRows: result.preview.rows.length,
          applyChangeCount: result.apply.changeCount,
          applyPuts: result.apply.putCount,
          nativeRows: result.nativeConsumed.rows,
          createdRows: result.nativeConsumed.createdRows,
          untouchedRowsCompared: result.nativeConsumed.untouchedRowsCompared,
          blobSha256: result.nativeConsumed.blobSha256,
          repeatPuts: result.repeat.putCount,
          stalePuts: result.stale.putCount,
        })}`);
        return;
      }
      const result = await runCutoverAcceptance({
        browser,
        app,
        proxy,
        dav,
        davRoot,
        tempRoot,
        manifest: fixture.manifest,
        fixtureRows: fixture.rows,
        username: config.username,
        password: config.password,
        nativeBinary: config.nativeBinary,
        binarySha256: PIN.binarySha256,
        binarySize: PIN.binarySize,
        tree,
        sha256,
      });
      verifyFixture();
      verifyNativeBinary(config.nativeBinary);
      console.log(
        "PASS cutover acceptance: Rust v0.8.10 generated tasks A+B with attachment, static Chromium "
          + "downloaded/verified B offline, edited A, old Rust server/DB consumed under original IDs, "
          + "old web UI verified, encrypted vault refused without writes",
      );
      console.log(
        `PASS cutover counts: ${JSON.stringify({
          fixtureRows: result.nativeConsumed.rows,
          nativeTasks: result.counts.nativeTasks,
          nativeAttachments: result.counts.nativeAttachments,
          eligibleTasks: result.candidate.eligibleTasks,
          skippedTasks: result.candidate.skippedTasks,
          importedSidecars: result.candidate.importedSidecars,
          browserOutbox: result.counts.browserOutboxHistory,
          browserAcks: result.counts.browserAcks,
          browserPuts: result.counts.browserPutCount,
          attachmentBytes: result.candidate.attachmentBytes,
          attachmentSha256: result.candidate.attachmentSha256,
          offlineStoredSha256: result.candidate.offlineStoredSha256,
          putSha256: result.candidate.putBodySha256,
          nativeLogSha256: result.nativeConsumed.browserLogSha256,
          oldAttachmentFileSha256: result.oldClientUi.attachmentFileSha256,
          oldUiHomeTasks: result.oldClientUi.homeTaskCount,
          untouchedRowsCompared: result.nativeConsumed.untouchedRowsCompared,
          unsupportedError: result.unsupported.error,
        })}`,
      );
      return;
    }
    copyScenarios(davRoot, fixture.manifest);

    await runExistingProbe(config, tempRoot);

    app = await startAppServer({ tls: httpsMaterial?.server ?? null });
    dav = await startDav({
      root: davRoot,
      origin: app.origin,
      username: config.username,
      password: config.password,
      wsgiPython: config.wsgiPython,
    });
    proxy = await startDavProxy({
      targetPort: dav.port,
      tls: httpsMaterial?.server ?? null,
    });
    browser = await launchBrowser(config, profile);
    await runHttpsPrelude({
      httpsMaterial,
      browser,
      app,
      proxy,
      davRoot,
      username: config.username,
      password: config.password,
    });
    await runProxyControl({
      browser,
      appOrigin: app.origin,
      proxy,
      davRoot,
      username: config.username,
      password: config.password,
    });
    verifyFixture();
    verifyNativeBinary(config.nativeBinary);
    console.log(
      "PASS prerequisites: pinned fixture manifest/vault/oracle, pinned native v0.8.10 binary, "
        + "unchanged append probe, Chromium -> harness proxy -> WsgiDAV injected loss + 412/readback/CORS",
    );
    if (prereqOnly) return;

    const result = await runProductAcceptance({
      browser,
      appOrigin: app.origin,
      proxy,
      davBase: dav.base,
      tempRoot,
      root: davRoot,
      rows: fixture.rows,
      username: config.username,
      password: config.password,
      nativeBinary: config.nativeBinary,
      endpointFor: (name) => `${proxy.origin}/${name}/`,
      rootFor: (name) => path.join(davRoot, name),
      tree,
      sha256,
    });
    verifyFixture();
    verifyNativeBinary(config.nativeBinary);
    console.log(`PASS product acceptance: ${result.loss.browserLogPath} + native round trip`);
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
