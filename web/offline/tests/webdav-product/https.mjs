// Disposable loopback HTTPS material for the WebDAV product acceptance harness.
//
// Everything created here is test-only and lives below the harness temp root:
// an ephemeral OpenSSL CA, a server certificate with localhost/127.0.0.1 SANs,
// a separate untrusted certificate for the negative TLS check, and an isolated
// browser HOME/profile with the test CA imported into its NSS database via certutil.
// No system trust store, deployed data or product runtime is touched.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

function isExecutable(file) {
  try {
    return Boolean(file) && fs.statSync(file).isFile()
      && fs.accessSync(file, fs.constants.X_OK) === undefined;
  } catch {
    return false;
  }
}

function resolveCertutil() {
  const candidate = process.env.CERTUTIL || "certutil";
  const executable = candidate.includes(path.sep)
    ? [path.resolve(candidate)].find(isExecutable)
    : (process.env.PATH ?? "").split(path.delimiter)
      .map((directory) => path.resolve(directory, candidate)).find(isExecutable);
  if (executable) return executable;
  throw new Error(
    "certutil not found (needed to trust the disposable CA in the isolated browser NSS profile). "
      + "Set CERTUTIL, or extract Debian libnss3-tools with "
      + "`apt-get download libnss3-tools && dpkg-deb -x libnss3-tools_*.deb <dir>` "
      + "and set CERTUTIL=<dir>/usr/bin/certutil.",
  );
}

function run(executable, args, options = {}) {
  try {
    return execFileSync(executable, args, {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      ...options,
    });
  } catch (error) {
    const stderr = error.stderr ? String(error.stderr) : "";
    const stdout = error.stdout ? String(error.stdout) : "";
    throw new Error(`${executable} ${args.join(" ")} failed: ${stderr || stdout || error.message}`);
  }
}

export function createHttpsMaterial({ dir, openssl = process.env.OPENSSL || "openssl" }) {
  fs.mkdirSync(dir, { recursive: true });
  const caKey = path.join(dir, "ca.key");
  const caCert = path.join(dir, "ca.pem");
  const serverKey = path.join(dir, "server.key");
  const serverCsr = path.join(dir, "server.csr");
  const serverCert = path.join(dir, "server.pem");
  const serverExt = path.join(dir, "server.ext");
  const untrustedKey = path.join(dir, "untrusted.key");
  const untrustedCert = path.join(dir, "untrusted.pem");

  run(openssl, [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", caKey, "-out", caCert, "-days", "2", "-sha256",
    "-subj", "/CN=Lists disposable test CA",
    "-addext", "basicConstraints=critical,CA:TRUE,pathlen:0",
    "-addext", "keyUsage=critical,keyCertSign,cRLSign",
  ]);

  run(openssl, [
    "req", "-newkey", "rsa:2048", "-nodes",
    "-keyout", serverKey, "-out", serverCsr,
    "-subj", "/CN=127.0.0.1",
  ]);
  fs.writeFileSync(serverExt, [
    "basicConstraints=critical,CA:FALSE",
    "keyUsage=critical,digitalSignature,keyEncipherment",
    "extendedKeyUsage=serverAuth",
    "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1",
    "",
  ].join("\n"));
  run(openssl, [
    "x509", "-req", "-in", serverCsr, "-CA", caCert, "-CAkey", caKey,
    "-CAcreateserial", "-out", serverCert, "-days", "2", "-sha256",
    "-extfile", serverExt,
  ]);
  run(openssl, ["verify", "-CAfile", caCert, "-verify_hostname", "localhost", serverCert]);
  run(openssl, ["verify", "-CAfile", caCert, "-verify_ip", "127.0.0.1", serverCert]);

  run(openssl, [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", untrustedKey, "-out", untrustedCert, "-days", "2", "-sha256",
    "-subj", "/CN=localhost",
    "-addext", "basicConstraints=critical,CA:FALSE",
    "-addext", "keyUsage=critical,digitalSignature,keyEncipherment",
    "-addext", "extendedKeyUsage=serverAuth",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1",
  ]);

  return {
    caCert,
    server: {
      key: fs.readFileSync(serverKey),
      cert: fs.readFileSync(serverCert),
    },
    untrusted: {
      key: fs.readFileSync(untrustedKey),
      cert: fs.readFileSync(untrustedCert),
    },
  };
}

export function prepareBrowserHome({ dir, firefox, certutil = resolveCertutil() }) {
  const home = path.resolve(dir);
  const nssdb = firefox ? path.join(home, "profile") : path.join(home, ".pki", "nssdb");
  fs.mkdirSync(nssdb, { recursive: true });
  fs.mkdirSync(path.join(home, ".config"), { recursive: true });
  fs.mkdirSync(path.join(home, ".cache"), { recursive: true });
  fs.mkdirSync(path.join(home, ".local", "share"), { recursive: true });
  run(certutil, ["-d", `sql:${nssdb}`, "-N", "--empty-password"]);
  return { home, nssdb, certutil };
}

export function trustTestCa({ nssdb, certutil }, caCert) {
  run(certutil, [
    "-d", `sql:${nssdb}`, "-A", "-t", "C,,", "-n",
    "Lists disposable HTTPS test CA", "-i", caCert,
  ]);
  const listed = run(certutil, ["-d", `sql:${nssdb}`, "-L"]);
  assert.match(listed, /Lists disposable HTTPS test CA/);
}

export async function assertCertificateRejected(browser, origin, expectedError) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    await assert.rejects(page.goto(`${origin}/`, { waitUntil: "load", timeout: 10000 }), expectedError);
  } finally {
    await context.close();
  }
}

export async function runHttpsSelfCheck({ browser, app, untrustedCert }) {
  assert.match(app.origin, /^https:\/\/127\.0\.0\.1:\d+$/);
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    assert.equal((await page.goto(`${app.origin}/`, { waitUntil: "load" }))?.status(), 200);
    const primary = await page.evaluate(() => ({
      secure: window.isSecureContext,
      protocol: location.protocol,
      subtle: typeof crypto?.subtle?.digest === "function",
      origin: location.origin,
    }));
    assert.equal(primary.secure, true, "app origin must be a secure context over trusted HTTPS");
    assert.equal(primary.protocol, "https:");
    assert.equal(primary.subtle, true, "Web Crypto subtle must be available in the secure context");
    assert.equal(primary.origin, app.origin);

    const localhostOrigin = `https://localhost:${app.port}`;
    assert.equal((await page.goto(`${localhostOrigin}/`, { waitUntil: "load" }))?.status(), 200);
    const alias = await page.evaluate(() => ({
      secure: window.isSecureContext,
      origin: location.origin,
      ready: document.documentElement.dataset.ready || null,
      hasApp: Boolean(document.querySelector("#import-file") || document.body?.childElementCount > 0),
    }));
    assert.equal(alias.secure, true, "localhost alias must also be a trusted secure context");
    assert.equal(alias.origin, localhostOrigin);
    assert.equal(alias.hasApp, true, "same static app must be served on the localhost alias");
    await page.close();
  } finally {
    await context.close();
  }

  if (untrustedCert) {
    const https = await import("node:https");
    const { once } = await import("node:events");
    const server = https.createServer(untrustedCert, (_req, res) => res.end("untrusted"));
    await once(server.listen(0, "127.0.0.1"), "listening");
    try {
      await assertCertificateRejected(browser, `https://127.0.0.1:${server.address().port}`, /\bERR_CERT_AUTHORITY_INVALID\b/);
    } finally {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    }
  }
}
