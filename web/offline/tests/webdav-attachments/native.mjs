// Original Rust Lists v0.8.10 peer process helper for the attachment acceptance
// harness. Based on web/offline/tests/webdav-product/native.mjs; adds a raw
// attachment upload over the pinned client's own HTTP API so the blob is
// genuinely created and synchronized by the original Rust binary.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function httpJson(port, method, pathname, payload, cookie) {
  return new Promise((resolve, reject) => {
    const body = payload === undefined ? null : Buffer.from(JSON.stringify(payload));
    const headers = { "X-Lists": "1" };
    if (body) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(body.length);
    }
    if (cookie) headers.Cookie = cookie;
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: pathname,
      headers,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* keep null */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on("error", reject);
    req.end(body ?? undefined);
  });
}

function httpRaw(port, method, pathname, body, headers, cookie) {
  return new Promise((resolve, reject) => {
    const requestHeaders = { ...headers, "Content-Length": String(body.length) };
    if (cookie) requestHeaders.Cookie = cookie;
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: pathname,
      headers: requestHeaders,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        bytes: Buffer.concat(chunks),
        text: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

export async function startNativePeer({
  binary,
  homeDir,
  dataDir,
  syncUrl,
  username,
  password,
  passphrase,
}) {
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await freePort();
  const webPassword = `native-web-${Math.random().toString(16).slice(2)}`;
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: homeDir,
    TMPDIR: homeDir,
    LISTS_WEB_LISTEN: `127.0.0.1:${port}`,
    LISTS_WEB_DATA: dataDir,
    LISTS_WEB_PASSWORD: webPassword,
    LISTS_SYNC: "webdav",
    LISTS_SYNC_URL: syncUrl,
    LISTS_SYNC_USER: username,
    LISTS_SYNC_PASSWORD: password,
    ...(passphrase === undefined ? {} : { LISTS_SYNC_PASSPHRASE: passphrase }),
  };
  let stderr = "";
  const child = spawn(binary, [], {
    cwd: homeDir,
    env,
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.stderr.on("data", (chunk) => {
    if (stderr.length < 6000) stderr += chunk.toString();
  });
  child.once("exit", () => {});

  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`native Lists exited during startup: ${stderr}`);
    }
    try {
      await new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => { socket.end(); resolve(); });
        socket.once("error", reject);
      });
      break;
    } catch {
      await sleep(30);
    }
    if (attempt === 149) throw new Error(`native Lists did not listen: ${stderr}`);
  }

  const login = await httpJson(port, "POST", "/api/login", { password: webPassword });
  if (login.status !== 200 || !login.json?.ok) {
    child.kill("SIGTERM");
    throw new Error(`native Lists login failed: ${login.status} ${stderr}`);
  }
  const setCookie = login.headers["set-cookie"];
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie ?? "").split(";")[0];

  const request = async (pathname, payload) => {
    const method = payload === undefined ? "GET" : "POST";
    const response = await httpJson(port, method, `/api/${pathname}`, payload, cookie);
    if (response.status !== 200 || !response.json) {
      throw new Error(`native ${method} /api/${pathname} failed: ${response.status} ${response.text}`);
    }
    return response.json;
  };
  const call = (op, args = {}) => request("call", { op, ...args });

  return {
    port,
    dataDir,
    homeDir,
    webPassword,
    request,
    call,
    stderr: () => stderr,
    async downloadAttachment(task, id) {
      const query = new URLSearchParams({ task, id });
      const response = await httpRaw(port, "GET", `/api/file?${query}`, Buffer.alloc(0), { "X-Lists": "1" }, cookie);
      if (response.status !== 200) throw new Error(`native download failed: ${response.status} ${response.text}`);
      return response.bytes;
    },
    async uploadAttachment(taskId, name, bytes, mime = "application/octet-stream") {
      const query = new URLSearchParams({ task: taskId, name });
      const response = await httpRaw(
        port,
        "POST",
        `/api/upload?${query.toString()}`,
        bytes,
        { "X-Lists": "1", "Content-Type": mime },
        cookie,
      );
      if (response.status !== 200) {
        throw new Error(`native upload failed: ${response.status} ${response.text}`);
      }
      let json;
      try { json = JSON.parse(response.text); } catch {
        throw new Error(`native upload returned non-JSON: ${response.text.slice(0, 300)}`);
      }
      return json;
    },
    async stop() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 5000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    },
  };
}
