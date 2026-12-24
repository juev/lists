// Loopback HTTP/HTTPS proxy used only by the WebDAV product acceptance harness.
// It forwards browser traffic to real WsgiDAV and can drop or hold a response
// after the upstream PUT has completed, so lost responses are injected from
// the network boundary without any test-only path in the product. Optional
// `tls: { key, cert }` terminates disposable HTTPS for the browser while the
// upstream WsgiDAV connection stays loopback HTTP.
import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";

const sha256 = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const MAX_BYTES = 8 * 1024 * 1024;

function copyResponse(res, upstream) {
  const headers = { ...upstream.headers };
  delete headers["transfer-encoding"];
  delete headers.connection;
  headers["content-length"] = String(upstream.body.length);
  res.writeHead(upstream.status ?? 502, headers);
  res.end(upstream.body);
}

export async function startDavProxy({ targetHost = "127.0.0.1", targetPort, tls = null }) {
  const events = [];
  let armed = null;
  let held = null;
  const handler = async (req, res) => {
    let record = null;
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
        ifNoneMatch: req.headers["if-none-match"] ?? null,
        authorization: Boolean(req.headers.authorization),
        contentType: req.headers["content-type"] ?? null,
        bodyLength: body.length,
        bodySha256: body.length ? sha256(body) : null,
        status: null,
        delivered: false,
        dropped: false,
        held: false,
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

      const upstream = await new Promise((resolve, reject) => {
        const outbound = http.request({
          host: targetHost,
          port: targetPort,
          method: req.method,
          path: req.url,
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
        });
        outbound.on("error", reject);
        outbound.end(body);
      });
      record.status = upstream.status;
      if (req.method === "OPTIONS") {
        record.allowOrigin = upstream.headers["access-control-allow-origin"] ?? null;
      }

      const matches = armed && (!armed.match || armed.match(record.path));
      if (matches && req.method === "PUT" && armed.kind === "hold") {
        const pending = armed;
        armed = null;
        record.held = true;
        const release = () => {
          held = null;
          record.delivered = true;
          if (res.destroyed || res.writableEnded) return;
          copyResponse(res, upstream);
        };
        held = {
          record,
          release,
          abort: () => {
            held = null;
            record.dropped = true;
            if (!res.destroyed) res.destroy();
          },
        };
        pending.resolve({
          record,
          release,
          abort: () => {
            if (held) held.abort();
          },
        });
        return;
      }
      if (matches && req.method === "PUT" && armed.kind === "drop") {
        const pending = armed;
        armed = null;
        record.dropped = true;
        record.delivered = false;
        pending.resolve({ record });
        // Send only part of a response and close the socket. Committing happened
        // upstream; the browser sees a network error instead of a status and does
        // not retry the idempotent PUT automatically. This raw write also works
        // on a TLSSocket: Node encrypts the application bytes, so Chromium sees
        // a truncated HTTP response rather than a clean close (which it may
        // retry as an idempotent PUT and turn into a delivered 412).
        try {
          const raw = "HTTP/1.1 201 Created\r\nContent-Type: text/plain\r\nContent-Le";
          res.socket.write(raw, () => {
            setTimeout(() => { if (!res.destroyed) res.destroy(); }, 25);
          });
        } catch { /* closed */ }
        return;
      }

      record.delivered = true;
      copyResponse(res, upstream);
    } catch (error) {
      if (record) record.proxyError = String(error?.message ?? error);
      if (!res.headersSent && !res.destroyed) {
        try {
          res.writeHead(502, { "Content-Type": "text/plain" });
          res.end("proxy error");
        } catch { /* closed */ }
      }
    }
  };
  const server = tls
    ? https.createServer({ key: tls.key, cert: tls.cert }, handler)
    : http.createServer(handler);

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;

  function arm(kind, match) {
    const matcher = typeof match === "string" ? (path) => path === match : match;
    return new Promise((resolve) => {
      armed = { kind, match: matcher, resolve };
    });
  }

  return {
    port,
    origin: `${tls ? "https" : "http"}://127.0.0.1:${port}`,
    events,
    dropNextPut(match) {
      return arm("drop", match);
    },
    holdNextPut(match) {
      return arm("hold", match);
    },
    async close() {
      if (held) {
        try { held.abort(); } catch { /* closed */ }
        held = null;
      }
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
