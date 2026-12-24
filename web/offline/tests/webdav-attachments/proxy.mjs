// Loopback HTTP proxy used only by the attachment acceptance harness. It
// forwards browser traffic to real WsgiDAV, records every browser-side
// request, and can inject missing, corrupt or interrupted GET responses at the
// network boundary without any test-only path in the product.
import http from "node:http";
import crypto from "node:crypto";

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const MAX_BYTES = 8 * 1024 * 1024;

function upstreamRequest({ targetHost, targetPort, method, path: requestPath, headers, body }) {
  return new Promise((resolve, reject) => {
    const outbound = http.request({
      host: targetHost,
      port: targetPort,
      method,
      path: requestPath,
      headers,
    }, (response) => {
      const parts = [];
      let length = 0;
      response.on("data", (chunk) => {
        length += chunk.byteLength;
        if (length > MAX_BYTES) {
          response.destroy(new Error("proxy response exceeds bound"));
          return;
        }
        parts.push(chunk);
      });
      response.on("end", () => resolve({
        status: response.statusCode,
        headers: response.headers,
        body: Buffer.concat(parts),
      }));
      response.on("error", reject);
    });
    outbound.on("error", reject);
    outbound.end(body);
  });
}

function copyResponse(res, upstream, body = upstream.body) {
  const headers = { ...upstream.headers };
  delete headers["transfer-encoding"];
  delete headers.connection;
  headers["content-length"] = String(body.length);
  res.writeHead(upstream.status ?? 502, headers);
  res.end(body);
}

export async function startAttachmentProxy({ targetHost = "127.0.0.1", targetPort, appOrigin }) {
  const events = [];
  let armed = null;

  const server = http.createServer(async (req, res) => {
    let record = null;
    const startedAt = Date.now();
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) throw new Error("proxy request exceeds bound");
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      record = {
        method: req.method,
        path: url.pathname,
        origin: req.headers.origin ?? null,
        hasAuthorization: Boolean(req.headers.authorization),
        ifNoneMatch: req.headers["if-none-match"] ?? null,
        contentType: req.headers["content-type"] ?? null,
        requestBodyLength: body.length,
        requestBodySha256: body.length ? sha256(body) : null,
        status: null,
        upstreamStatus: null,
        upstreamBodyLength: null,
        upstreamBodySha256: null,
        deliveredBodyLength: null,
        deliveredBodySha256: null,
        delivered: false,
        injected: null,
        durationMs: null,
      };
      events.push(record);

      const headers = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const lower = key.toLowerCase();
        if (["host", "connection", "content-length", "transfer-encoding", "accept-encoding"].includes(lower)) {
          continue;
        }
        headers[key] = value;
      }
      headers.host = `${targetHost}:${targetPort}`;
      if (body.length || !["GET", "OPTIONS", "PROPFIND"].includes(req.method)) {
        headers["content-length"] = String(body.length);
      }

      const matches = armed
        && req.method === "GET"
        && (typeof armed.match === "string" ? armed.match === url.pathname : armed.match(url.pathname));
      if (matches && armed.kind === "missing") {
        const injection = armed;
        armed = null;
        record.status = 404;
        record.injected = "missing";
        record.delivered = true;
        record.deliveredBodyLength = 0;
        res.writeHead(404, {
          "Access-Control-Allow-Origin": appOrigin,
          "Access-Control-Expose-Headers": "ETag, DAV",
          "Content-Type": "application/octet-stream",
          "Content-Length": "0",
          "Cache-Control": "no-store",
          "Connection": "close",
        });
        res.end();
        record.durationMs = Date.now() - startedAt;
        injection.resolve({ record });
        return;
      }

      const upstream = await upstreamRequest({
        targetHost,
        targetPort,
        method: req.method,
        path: req.url,
        headers,
        body,
      });
      record.upstreamStatus = upstream.status;
      record.status = upstream.status;
      if (["GET", "PUT", "POST"].includes(req.method) && upstream.body.length <= MAX_BYTES) {
        record.upstreamBodyLength = upstream.body.length;
        record.upstreamBodySha256 = sha256(upstream.body);
      }

      if (matches && armed.kind === "corrupt") {
        const injection = armed;
        armed = null;
        if (upstream.status !== 200 || !upstream.body.length) {
          record.injected = "corrupt-upstream-not-200";
          copyResponse(res, upstream);
          record.delivered = true;
          record.deliveredBodyLength = upstream.body.length;
          record.deliveredBodySha256 = sha256(upstream.body);
          record.durationMs = Date.now() - startedAt;
          injection.resolve({ record });
          return;
        }
        const corrupted = Buffer.from(upstream.body);
        const index = Math.floor(corrupted.length / 2);
        corrupted[index] ^= 0xff;
        record.injected = "corrupt";
        record.delivered = true;
        record.deliveredBodyLength = corrupted.length;
        record.deliveredBodySha256 = sha256(corrupted);
        copyResponse(res, upstream, corrupted);
        record.durationMs = Date.now() - startedAt;
        injection.resolve({ record });
        return;
      }

      if (matches && armed.kind === "interrupted") {
        const injection = armed;
        armed = null;
        if (upstream.status !== 200 || upstream.body.length < 2) {
          record.injected = "interrupted-upstream-not-200";
          copyResponse(res, upstream);
          record.delivered = true;
          record.durationMs = Date.now() - startedAt;
          injection.resolve({ record });
          return;
        }
        const headersOut = { ...upstream.headers };
        delete headersOut["transfer-encoding"];
        delete headersOut.connection;
        headersOut["content-length"] = String(upstream.body.length);
        record.injected = "interrupted";
        record.delivered = false;
        record.deliveredBodyLength = null;
        res.writeHead(upstream.status, headersOut);
        const half = Math.max(1, Math.floor(upstream.body.length / 2));
        res.write(upstream.body.subarray(0, half));
        setTimeout(() => {
          record.durationMs = Date.now() - startedAt;
          if (!res.destroyed) res.destroy();
          injection.resolve({ record });
        }, 30);
        return;
      }

      record.delivered = true;
      record.deliveredBodyLength = upstream.body.length;
      if (upstream.body.length <= MAX_BYTES) record.deliveredBodySha256 = sha256(upstream.body);
      copyResponse(res, upstream);
      record.durationMs = Date.now() - startedAt;
    } catch (error) {
      if (record) {
        record.proxyError = String(error?.message ?? error);
        record.durationMs = Date.now() - startedAt;
      }
      if (!res.headersSent && !res.destroyed) {
        try {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("proxy error");
        } catch { /* closed */ }
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;

  function arm(kind, match) {
    return new Promise((resolve) => {
      armed = { kind, match, resolve };
    });
  }

  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    events,
    injectNextGet(kind, match) {
      if (!["missing", "corrupt", "interrupted"].includes(kind)) {
        throw new Error(`unknown proxy injection kind: ${kind}`);
      }
      return arm(kind, match);
    },
    async close() {
      if (armed) {
        const pending = armed;
        armed = null;
        pending.resolve({ record: null, cancelled: true });
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
