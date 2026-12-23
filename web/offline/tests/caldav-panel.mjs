// Browser checks for the read-only CalDAV preview panel: isolated page, actual module + adapter,
// synthetic loopback DAV fixtures. Test-only Playwright/Chromium; no secrets stored.
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright-core");
const chromiumPath = [
  process.env.CHROMIUM, "/opt/hermes/tools/chromium-1254/chrome-linux64/chrome", "/usr/bin/chromium",
].filter(Boolean).find((candidate) => { try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; } });
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const XML_TYPE = "application/xml; charset=utf-8";
const USER = "probe";
const PASSWORD = "panel-secret-521"; // synthetic loopback credential, test-only
const AUTH_VALUE = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}`;

const esc = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const ms = (body) => `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${body}</D:multistatus>`;
const ok = (prop) => `<D:propstat><D:prop>${prop}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>`;
const row = (href, etag, data) => `<D:response><D:href>${esc(href)}</D:href>${ok(
  `<D:getetag>${esc(etag)}</D:getetag><C:calendar-data>${esc(data)}</C:calendar-data>`,
)}</D:response>`;
const propfindRoot = (principal) => ms(`<D:response><D:href>/dav/root/</D:href>${ok(
  `<D:current-user-principal><D:href>${esc(principal)}</D:href></D:current-user-principal><D:resourcetype><D:collection/></D:resourcetype>`,
)}</D:response>`);
const propfindPrincipal = (home) => ms(`<D:response><D:href>/dav/principal/</D:href>${ok(
  `<D:resourcetype><D:principal/></D:resourcetype><D:displayname>probe</D:displayname><C:calendar-home-set><D:href>${esc(home)}</D:href></C:calendar-home-set>`,
)}</D:response>`);
const propfindHome = (entries) => ms(entries.map(({ href, name, comps }) => `<D:response><D:href>${esc(href)}</D:href>${ok(
  `<D:resourcetype><D:collection/>${comps !== null ? "<C:calendar/>" : ""}</D:resourcetype><D:displayname>${esc(name)}</D:displayname>`
  + (comps ? `<C:supported-calendar-component-set>${comps.map((comp) => `<C:comp name="${comp}"/>`).join("")}</C:supported-calendar-component-set>` : ""),
)}</D:response>`).join(""));
const todo = (uid, extra = []) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VTODO",
  `UID:${uid}`, "DTSTAMP:20260101T000000Z", ...extra, "END:VTODO", "END:VCALENDAR", ""].join("\r\n");
const eventIcs = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VEVENT", "UID:event-1",
  "SUMMARY:Event only", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");

const taskRows = Array.from({ length: 105 }, (_, index) => {
  const number = index + 1;
  const summary = index === 0 ? '<img src=x onerror="window.__pwned=1"> Synthetic task' : `Task ${number} <b>literal</b>`;
  return row(`/dav/home/tasks/task-${number}.ics`, `"etag-${number}"`,
    todo(`uid-${number}`, [`SUMMARY:${summary}`, `STATUS:${index % 2 ? "IN-PROCESS" : "NEEDS-ACTION"}`]));
}).join("");
const tasksReport = ms(taskRows
  + row("/dav/home/tasks/event.ics", '"etag-event"', eventIcs)
  + row("/dav/home/tasks/missing.ics", '"etag-missing"', todo("", ["SUMMARY:Missing uid"])));
const workReport = ms(row("/dav/home/work/work-1.ics", '"etag-work"',
  todo("work-1", ["SUMMARY:Work task <b>literal</b>", "STATUS:COMPLETED"])));
const slowReport = ms(row("/dav/home/slow/slow-1.ics", '"etag-slow"',
  todo("slow-1", ["SUMMARY:Slow task", "STATUS:NEEDS-ACTION"])));
const homeEntries = [
  { href: "/dav/home/", name: "Home", comps: null },
  { href: "/dav/home/tasks/", name: "Tasks <b>synthetic</b>", comps: ["VTODO"] },
  { href: "/dav/home/work/", name: "Work", comps: ["VTODO"] },
  { href: "/dav/home/slow/", name: "Slow", comps: ["VTODO"] },
  { href: "/dav/home/events/", name: "Events", comps: ["VEVENT"] },
];

function startAppServer() {
  const requests = [];
  const send = (res, status, type, body) => {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(body);
  };
  const pageHtml = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>caldav panel</title><div id="mount"></div><script type="module">
import { mountCaldavPreview } from "/offline/caldav-panel.mjs";
window.__panel = mountCaldavPreview(document.querySelector("#mount"));
window.__mounted = true;
</script>`;
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push(pathname);
    if (pathname === "/isolated") return send(res, 200, "text/html; charset=utf-8", pageHtml);
    if (pathname === "/favicon.ico") return send(res, 204, "text/plain", "");
    if (pathname === "/offline/caldav-panel.mjs") {
      return send(res, 200, "text/javascript; charset=utf-8", await fsp.readFile(path.join(APP_ROOT, "caldav-panel.mjs")));
    }
    if (pathname === "/offline/caldav.mjs") {
      return send(res, 200, "text/javascript; charset=utf-8", await fsp.readFile(path.join(APP_ROOT, "caldav.mjs")));
    }
    return send(res, 404, "text/plain", "not found");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, requests, port: server.address().port }));
  });
}

function startDavServer({ appOrigin, cors }) {
  const log = [];
  const send = (res, status, type, body, extra = {}) => {
    const headers = { "Content-Type": type, "Cache-Control": "no-store", ...extra };
    if (cors) Object.assign(headers, {
      "Access-Control-Allow-Origin": appOrigin,
      "Access-Control-Allow-Methods": "OPTIONS, PROPFIND, REPORT",
      "Access-Control-Allow-Headers": "Authorization, Depth, Content-Type",
      "Access-Control-Expose-Headers": "DAV, ETag, WWW-Authenticate",
    });
    res.writeHead(status, headers);
    res.end(body);
  };
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    let body = "";
    for await (const chunk of req) body += chunk.toString("utf8");
    log.push({
      method: req.method, path: pathname, depth: req.headers.depth ?? null,
      authorization: req.headers.authorization ?? null, body,
    });
    if (req.method === "OPTIONS") {
      res.writeHead(cors ? 204 : 403, {
        "Cache-Control": "no-store",
        ...(cors ? {
          "Access-Control-Allow-Origin": appOrigin,
          "Access-Control-Allow-Methods": "OPTIONS, PROPFIND, REPORT",
          "Access-Control-Allow-Headers": "Authorization, Depth, Content-Type",
        } : {}),
      });
      return res.end();
    }
    const sendXml = (xml, status = 207) => send(res, status, XML_TYPE, xml);
    if (pathname === "/dav/root/") return sendXml(propfindRoot("/dav/principal/"));
    if (pathname === "/dav/slow/root/") { await sleep(500); return sendXml(propfindRoot("/dav/principal/")); }
    if (pathname === "/dav/unauth/root/") {
      return send(res, 401, "text/plain", "no", { "WWW-Authenticate": 'Basic realm="test"' });
    }
    if (pathname === "/dav/principal/") return sendXml(propfindPrincipal("/dav/home/"));
    if (pathname === "/dav/home/") return sendXml(propfindHome(homeEntries));
    if (pathname === "/dav/home/tasks/") return sendXml(tasksReport);
    if (pathname === "/dav/home/work/") return sendXml(workReport);
    if (pathname === "/dav/home/slow/") { await sleep(500); return sendXml(slowReport); }
    return send(res, 404, "text/plain", "not found");
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({
      server, log, origin: `http://127.0.0.1:${server.address().port}`,
    }));
  });
}

async function snapshotStorage(page) {
  return page.evaluate(async () => {
    const dbs = await indexedDB.databases();
    const tasks = await new Promise((resolve, reject) => {
      const request = indexedDB.open("lists-offline", 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains("tasks")) request.result.createObjectStore("tasks", { keyPath: "id" });
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("tasks")) { db.close(); resolve([]); return; }
        const rows = db.transaction("tasks", "readonly").objectStore("tasks").getAll();
        rows.onsuccess = () => { db.close(); resolve(rows.result); };
        rows.onerror = () => reject(rows.error);
      };
    });
    return {
      localStorage: { ...localStorage }, sessionStorage: { ...sessionStorage },
      cookie: document.cookie, dbs: dbs.map((entry) => entry.name), tasks,
    };
  });
}
function assertNoSecret(snapshot, label) {
  const text = JSON.stringify(snapshot);
  assert.equal(text.includes(PASSWORD) || text.includes(AUTH_VALUE.slice(6)) || text.includes("wrong"),
    false, `${label}: secret leaked into storage`);
}

async function main() {
  const app = await startAppServer();
  const appOrigin = `http://localhost:${app.port}`;
  const exact = await startDavServer({ appOrigin, cors: true });
  const noCors = await startDavServer({ appOrigin, cors: false });
  console.log(`App=${appOrigin} DAV=${exact.origin} noCors=${noCors.origin}`);
  const browser = await chromium.launch({
    executablePath: chromiumPath, headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--host-resolver-rules=MAP localhost 127.0.0.1"],
  });
  try {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${appOrigin}/isolated`, { waitUntil: "load" });
    await page.waitForFunction(() => window.__mounted === true);
    const requestsAfterLoad = app.requests.length;
    await page.evaluate(async () => {
      window.__marker = "kept";
      await new Promise((resolve, reject) => {
        const request = indexedDB.open("lists-offline", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("tasks", { keyPath: "id" });
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const tx = db.transaction("tasks", "readwrite");
          tx.objectStore("tasks").put({ id: "local-task-1", title: "Local task unchanged", done: null });
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => reject(tx.error);
        };
      });
    });
    const baseline = await snapshotStorage(page);
    assert.deepEqual(baseline.tasks, [{ id: "local-task-1", title: "Local task unchanged", done: null }]);
    assertNoSecret(baseline, "baseline");

    const details = page.locator("details.caldav-panel");
    const summary = page.locator("details.caldav-panel > summary");
    const endpoint = page.locator(".caldav-endpoint");
    const username = page.locator(".caldav-username");
    const password = page.locator(".caldav-password");
    const discover = page.locator(".caldav-discover");
    const preview = page.locator(".caldav-preview");
    const reset = page.locator(".caldav-reset");
    const calendar = page.locator(".caldav-calendar");
    const status = page.locator(".caldav-status");
    const errorLine = page.locator(".caldav-error");
    const summaryLine = page.locator(".caldav-summary-line");
    const list = page.locator(".caldav-preview-list");

    assert.equal(await details.count(), 1);
    assert.equal(await details.evaluate((el) => el.open), false);
    assert.equal(await summary.textContent(), "CalDAV preview");
    const labelTargets = await page.locator(".caldav-panel label").evaluateAll((labels) => labels.map((label) => ({
      text: label.textContent, target: document.getElementById(label.htmlFor)?.className ?? null,
    })));
    assert.deepEqual(labelTargets, [
      { text: "CalDAV endpoint", target: "caldav-endpoint" },
      { text: "Username (optional)", target: "caldav-username" },
      { text: "Password (optional)", target: "caldav-password" },
      { text: "VTODO calendar", target: "caldav-calendar" },
    ]);
    assert.equal(await preview.isDisabled(), true);
    assert.equal(await calendar.isDisabled(), true);
    assert.equal(await discover.isEnabled(), true);
    await summary.click();
    await page.waitForFunction(() => document.querySelector("details.caldav-panel").open === true);
    assert.equal(await details.isVisible(), true);
    assert.equal(exact.log.length + noCors.log.length, 0);
    console.log("PASS mobile mount, disclosure semantics, labelled controls, zero requests on mount/open");

    await endpoint.fill(`${exact.origin}/dav/slow/root/`);
    await username.fill(USER);
    await password.fill(PASSWORD);
    assert.equal(exact.log.length, 0);
    await Promise.all([
      page.waitForRequest(req => req.method() === "PROPFIND" && req.url().endsWith("/dav/slow/root/")),
      discover.click(),
    ]);
    assert.equal(await discover.isDisabled(), true);
    assert.equal(await preview.isDisabled(), true);
    assert.equal(await calendar.isDisabled(), true);
    await summary.click();
    await page.waitForFunction(() => document.querySelector("details.caldav-panel").open === false
      && document.querySelector(".caldav-password").value === "");
    assert.equal(await password.inputValue(), "");
    await sleep(700);
    await summary.click();
    await page.waitForFunction(() => document.querySelector("details.caldav-panel").open === true);
    assert.equal(await calendar.locator("option").count(), 1);
    assert.equal(await calendar.isDisabled(), true);
    assert.equal(await status.textContent(), "");
    assert.equal(await errorLine.textContent(), "");
    assert.equal(await summaryLine.textContent(), "");
    assert.equal(await list.locator("li").count(), 0);
    assert.equal(await discover.isEnabled(), true);
    assert.deepEqual(exact.log.filter(({ method }) => method !== "OPTIONS").map(({ path }) => path),
      ["/dav/slow/root/"], "closing discovery must stop requests to the principal and home");
    const settledLog = exact.log.length;
    await reset.click();
    assert.equal(exact.log.length, settledLog);
    assert.deepEqual([await endpoint.inputValue(), await username.inputValue(), await password.inputValue()], ["", "", ""]);
    assert.equal(await calendar.isDisabled(), true);
    assert.equal(await list.locator("li").count(), 0);
    console.log("PASS busy controls disabled, password cleared on close, stale discovery ignored after close, reset clears fields");

    await endpoint.fill(`${exact.origin}/dav/root/`);
    await username.fill(USER);
    await password.fill(PASSWORD);
    const discoveryStart = exact.log.length;
    await discover.click();
    await page.waitForFunction(() => document.querySelector(".caldav-status")?.textContent.startsWith("Found 3 VTODO"));
    const discoveryLog = exact.log.slice(discoveryStart).filter((item) => item.method !== "OPTIONS");
    assert.deepEqual(discoveryLog.map((item) => [item.method, item.path, item.depth]), [
      ["PROPFIND", "/dav/root/", "0"], ["PROPFIND", "/dav/principal/", "0"], ["PROPFIND", "/dav/home/", "1"],
    ]);
    assert.ok(discoveryLog.every((item) => item.authorization === AUTH_VALUE));
    assert.equal(discoveryLog.some((item) => item.method === "REPORT"), false);
    const options = await calendar.locator("option").evaluateAll((els) => els.map((option) => ({
      value: option.value, text: option.textContent, childElements: option.childElementCount,
    })));
    assert.deepEqual(options, [
      { value: "/dav/home/tasks/", text: "Tasks <b>synthetic</b>", childElements: 0 },
      { value: "/dav/home/work/", text: "Work", childElements: 0 },
      { value: "/dav/home/slow/", text: "Slow", childElements: 0 },
    ]);
    assert.equal(await preview.isEnabled(), true);
    const afterDiscovery = exact.log.length;
    await calendar.selectOption("/dav/home/work/");
    await calendar.selectOption("/dav/home/tasks/");
    assert.equal(exact.log.length, afterDiscovery);
    await preview.click();
    await page.waitForFunction(() => document.querySelectorAll(".caldav-preview-list li").length === 100
      && document.querySelector(".caldav-status")?.textContent === "Preview loaded.");
    const reportLog = exact.log.slice(afterDiscovery).filter((item) => item.method !== "OPTIONS");
    assert.equal(reportLog.length, 1);
    assert.deepEqual([reportLog[0].method, reportLog[0].path, reportLog[0].depth],
      ["REPORT", "/dav/home/tasks/", "1"]);
    assert.equal(reportLog[0].authorization, AUTH_VALUE);
    assert.match(reportLog[0].body, /<C:comp-filter name="VTODO"\/>/);
    assert.match(await summaryLine.textContent(), /Previewed 105 task\(s\); skipped 2\. Showing first 100\./);
    const firstItem = await list.locator("li").first().textContent();
    assert.ok(firstItem.startsWith('<img src=x onerror='));
    assert.ok(firstItem.endsWith("— NEEDS-ACTION"));
    assert.ok((await list.locator("li").last().textContent()).includes("Task 100 <b>literal</b>"));
    assert.equal(await page.locator(".caldav-panel img, .caldav-panel b").count(), 0);
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    assert.equal(new URL(page.url()).pathname, "/isolated");
    assert.equal(new URL(page.url()).search, "");
    assert.equal(await page.evaluate(() => window.__marker), "kept");
    assert.deepEqual(await snapshotStorage(page), baseline);
    assertNoSecret(await snapshotStorage(page), "after preview");
    assert.deepEqual(await context.cookies(), []);
    console.log("PASS explicit discovery/preview only, VTODO-only choices, 100-item bound, skipped count, textContent-only");

    await reset.click();
    await endpoint.fill(`${exact.origin}/dav/unauth/root/`);
    await username.fill("alice");
    await password.fill("wrong");
    await discover.click();
    await page.waitForFunction(() => document.querySelector(".caldav-error")?.textContent.includes("401"));
    const unauthorizedError = await errorLine.textContent();
    assert.match(unauthorizedError, /401 Unauthorized/);
    assert.doesNotMatch(unauthorizedError, /CORS|network/i);
    assert.equal(await status.textContent(), "");
    assert.equal(await preview.isDisabled(), true);
    assert.equal(await calendar.isDisabled(), true);
    let snap = await snapshotStorage(page);
    assert.deepEqual(snap.tasks, baseline.tasks);
    assert.deepEqual(snap.dbs, baseline.dbs);
    assertNoSecret(snap, "after 401");

    await reset.click();
    await endpoint.fill(`${noCors.origin}/dav/root/`);
    await discover.click();
    await page.waitForFunction(() => document.querySelector(".caldav-error")?.textContent.includes("CORS"));
    const corsError = await errorLine.textContent();
    assert.match(corsError, /network or CORS/i);
    assert.doesNotMatch(corsError, /401/);
    assert.equal(await status.textContent(), "");
    assert.equal(noCors.log.some((item) => item.method === "PROPFIND"), false);
    snap = await snapshotStorage(page);
    assert.deepEqual(snap.tasks, baseline.tasks);
    assert.deepEqual(snap.tasks, [{ id: "local-task-1", title: "Local task unchanged", done: null }]);
    assert.deepEqual(snap.localStorage, {});
    assert.deepEqual(snap.sessionStorage, {});
    assert.equal(snap.cookie, "");
    assertNoSecret(snap, "after CORS error");
    assert.deepEqual(await context.cookies(), []);
    console.log("PASS 401 vs network/CORS distinct messages; local tasks and storage unchanged on errors");

    await reset.click();
    await endpoint.fill(`${exact.origin}/dav/root/`);
    await username.fill(USER);
    await password.fill(PASSWORD);
    await discover.click();
    await page.waitForFunction(() => document.querySelector(".caldav-status")?.textContent.startsWith("Found 3 VTODO"));
    await calendar.selectOption("/dav/home/slow/");
    const slowReportStart = exact.log.length;
    await preview.click();
    assert.equal(await preview.isDisabled(), true);
    assert.equal(await discover.isDisabled(), true);
    await summary.click();
    await page.waitForFunction(() => document.querySelector("details.caldav-panel").open === false
      && document.querySelector(".caldav-password").value === "");
    assert.equal(await password.inputValue(), "");
    await sleep(700);
    await summary.click();
    await page.waitForFunction(() => document.querySelector("details.caldav-panel").open === true);
    assert.equal(await list.locator("li").count(), 0);
    assert.equal(await summaryLine.textContent(), "");
    assert.equal(await status.textContent(), "");
    assert.equal(await errorLine.textContent(), "");
    assert.equal(await calendar.isDisabled(), true);
    assert.deepEqual(exact.log.slice(slowReportStart).filter((item) => item.method !== "OPTIONS")
      .map((item) => [item.method, item.path]), [["REPORT", "/dav/home/slow/"]]);
    assert.equal(await username.inputValue(), USER);
    const beforeCredentialCheck = exact.log.length;
    await discover.click();
    await page.waitForFunction(() => document.querySelector(".caldav-error")?.textContent.includes("Enter both"));
    assert.equal(exact.log.length, beforeCredentialCheck);
    assert.deepEqual(await snapshotStorage(page), baseline);
    assert.equal(await page.evaluate(() => window.__marker), "kept");
    assert.equal(app.requests.length, requestsAfterLoad);
    assert.deepEqual(pageErrors, []);
    console.log("PASS stale preview ignored after close, auth ephemeral across close, no app/network writes");
    await context.close();
    console.log("ALL CHECKS PASSED");
  } finally {
    await browser.close();
    await Promise.all([exact, noCors].map((dav) => new Promise((resolve) => dav.server.close(resolve))));
    await new Promise((resolve) => app.server.close(resolve));
  }
}
main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
