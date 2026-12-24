// Original Rust Lists v0.8.10 peer process helper for the product acceptance
// harness. Starts the pinned native binary with explicit environment only and
// fresh disposable state; all native writes happen below the supplied temp
// directory and against the disposable WsgiDAV root.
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

export async function startNativeProcess({
  binary,
  homeDir,
  dataDir,
  syncUrl,
  username,
  password,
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
    request,
    call,
    stderr: () => stderr,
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

export async function readNativeState(dataDir, taskId) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(dataDir, "lists.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare(
      "select kind, id, field, value, stamp from fields order by kind, id, field",
    ).all().map((row) => [
      row.kind,
      row.id,
      row.field,
      JSON.parse(row.value),
      row.stamp,
    ]);
    const peers = Object.fromEntries(
      db.prepare("select device, seq from peers").all().map((row) => [row.device, row.seq]),
    );
    let task = null;
    try {
      task = db.prepare("select title, notes from tasks where id = ?").get(taskId) ?? null;
    } catch { /* task table shape differs */ }
    return { rows, peers, task };
  } finally {
    db.close();
  }
}
