import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";

export async function verifyHttpsCors({ browser, app, proxy, davRoot, username, password }) {
  const allowed = new URL(app.origin), denied = new URL(app.origin), dav = new URL(proxy.origin);
  denied.hostname = allowed.hostname === "localhost" ? "127.0.0.1" : "localhost";
  assert.equal(allowed.protocol, "https:");
  assert.equal(dav.protocol, "https:");
  assert.notEqual(dav.origin, allowed.origin);
  assert.notEqual(dav.origin, denied.origin);
  const dir = await fs.mkdtemp(path.join(davRoot, "tls-cors-"));
  const file = path.join(dir, "probe.txt");
  const url = new URL(`/${path.basename(dir)}/probe.txt`, dav).href;
  const original = "unchanged\n";
  await fs.writeFile(file, original);
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    const open = async (origin) => {
      const response = await page.goto(origin);
      assert.ok(response?.ok(), `test app not served at ${origin}`);
      assert.equal(await page.evaluate(() => isSecureContext), true);
    };
    const request = ({ method, user, secret }) => page.evaluate(async ({ url, method, user, secret }) => {
      const headers = { Authorization: `Basic ${btoa(`${user}:${secret}`)}` };
      if (method === "PUT") headers["If-None-Match"] = "*";
      try {
        const response = await fetch(url, {
          method, headers, cache: "no-store", credentials: "omit", redirect: "error",
          body: method === "PUT" ? "replacement" : undefined,
        });
        return { status: response.status, etag: response.headers.get("ETag"), body: await response.text() };
      } catch (error) {
        if (error.name !== "TypeError") throw error;
        return { blocked: true };
      }
    }, { url, method, user, secret });
    await open(allowed.origin);
    const authentic = await request({ method: "GET", user: username, secret: password });
    assert.equal(authentic.status, 200);
    assert.equal(authentic.body, original);
    assert.match(authentic.etag, /^"[^"\r\n]+"$/);
    assert.equal((await request({ method: "GET", user: username, secret: `${password}-invalid` })).status, 401);
    assert.equal((await request({ method: "PUT", user: username, secret: password })).status, 412);
    await open(denied.origin);
    const before = proxy.events.length;
    assert.deepEqual(await request({ method: "PUT", user: username, secret: password }), { blocked: true });
    const requests = proxy.events.slice(before).filter((event) => event.path === new URL(url).pathname);
    const preflight = requests.find((event) => event.method === "OPTIONS");
    assert.ok(preflight, "negative origin must reach the actual preflight");
    assert.deepEqual([preflight.origin, preflight.status, preflight.delivered, preflight.allowOrigin, preflight.proxyError],
      [denied.origin, 204, true, null, undefined], "WsgiDAV must complete preflight without allowing the denied origin");
    assert.ok(requests.every((event) => event.method !== "PUT"), "negative origin must not send a PUT");
    assert.equal(await fs.readFile(file, "utf8"), original);
    console.log("PASS trusted HTTPS: exact-origin DAV CORS, wrong credentials 401, exposed strong ETag, conditional 412, wrong origin blocked before PUT");
  } finally {
    await context.close();
    await fs.rm(dir, { force: true, recursive: true });
  }
}
