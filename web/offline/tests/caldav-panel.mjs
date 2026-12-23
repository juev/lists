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
  const syncPageHtml = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/offline/app.css"><title>caldav panel sync</title><div id="mount" class="setting"></div><script type="module">
import { mountCaldavPreview } from "/offline/caldav-panel.mjs";
window.__syncCalls = [];
window.__syncPending = [];
window.__syncMode = "success";
window.__syncOutcome = { counts: { completed: 2, partial: 1, conflict: 1, skip: 1, pending: 1, error: 1 } };
window.__panel = mountCaldavPreview(document.querySelector("#mount"), {
  onSync(payload) {
    window.__syncCalls.push({
      endpoint: payload.endpoint, collection: payload.collection, name: payload.name,
      principal: payload.principal, username: payload.username, password: payload.password,
      signalIsAbort: payload.signal instanceof AbortSignal,
      signalAborted: payload.signal.aborted,
      keys: Object.keys(payload).sort(),
    });
    const mode = window.__syncMode;
    if (mode === "throw") throw Object.assign(new Error("callback boom"), { code: "network-or-cors" });
    if (mode === "reject") return Promise.reject(new Error("async boom"));
    if (mode === "invalid") return Promise.resolve({ message: "no counts" });
    if (mode === "negative") return Promise.resolve({ completed: -1, partial: 0, conflict: 0, skip: 0, pending: 0, error: 0 });
    if (mode === "manual") return new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal: payload.signal, aborted: false };
      payload.signal.addEventListener("abort", () => { entry.aborted = true; }, { once: true });
      window.__syncPending.push(entry);
    });
    return Promise.resolve(window.__syncOutcome);
  },
});
window.__mounted = true;
</script>`;
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push(pathname);
    if (pathname === "/isolated") return send(res, 200, "text/html; charset=utf-8", pageHtml);
    if (pathname === "/isolated-sync") return send(res, 200, "text/html; charset=utf-8", syncPageHtml);
    if (pathname === "/favicon.ico") return send(res, 204, "text/plain", "");
    if (pathname === "/offline/caldav-panel.mjs") {
      return send(res, 200, "text/javascript; charset=utf-8", await fsp.readFile(path.join(APP_ROOT, "caldav-panel.mjs")));
    }
    if (pathname === "/offline/caldav.mjs") {
      return send(res, 200, "text/javascript; charset=utf-8", await fsp.readFile(path.join(APP_ROOT, "caldav.mjs")));
    }
    if (pathname === "/offline/app.css") {
      return send(res, 200, "text/css; charset=utf-8", await fsp.readFile(path.join(APP_ROOT, "app.css")));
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

async function testManualSyncUi(browser, appOrigin, app, dav) {
  console.log("== W6: optional manual sync confirmation UI ==");
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const requestsBefore = app.requests.length;
  await page.goto(`${appOrigin}/isolated-sync`, { waitUntil: "load" });
  await page.waitForFunction(() => window.__mounted === true);
  const requestsAfterLoad = app.requests.length;
  assert.ok(requestsAfterLoad > requestsBefore);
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
  assertNoSecret(baseline, "sync baseline");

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
  const errorLine = page.locator(".caldav-error").first();
  const summaryLine = page.locator(".caldav-summary-line");
  const list = page.locator(".caldav-preview-list");

  assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
  assert.equal(await page.locator(".caldav-sync-target").count(), 0);
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 0);

  await summary.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("details.caldav-panel").open === true);
  const touchSizes = await page.locator(".caldav-summary, .caldav-discover, .caldav-preview, .caldav-reset")
    .evaluateAll((els) => els.map((el) => {
      const rect = el.getBoundingClientRect();
      return { className: el.className, width: rect.width, height: rect.height };
    }));
  for (const box of touchSizes) {
    assert.ok(box.width >= 44 && box.height >= 44, `${box.className}: touch target ${box.width}x${box.height}`);
  }
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 0);

  await endpoint.fill(`${dav.origin}/dav/root/`);
  await username.fill(USER);
  await password.fill(PASSWORD);
  const discoveryStart = dav.log.length;
  await discover.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".caldav-status")?.textContent.startsWith("Found 3 VTODO"));
  assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 0);
  assert.deepEqual(dav.log.slice(discoveryStart).filter((item) => item.method !== "OPTIONS")
    .map((item) => [item.method, item.path, item.depth]), [
    ["PROPFIND", "/dav/root/", "0"], ["PROPFIND", "/dav/principal/", "0"], ["PROPFIND", "/dav/home/", "1"],
  ]);

  await calendar.selectOption("/dav/home/tasks/");
  assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
  const previewStart = dav.log.length;
  await preview.tap();
  await page.waitForFunction(() => document.querySelector(".caldav-status")?.textContent === "Preview loaded."
    && document.querySelectorAll(".caldav-preview-list li").length === 100
    && document.querySelector(".caldav-sync-confirm")?.disabled === false);
  assert.deepEqual(dav.log.slice(previewStart).filter((item) => item.method !== "OPTIONS")
    .map((item) => [item.method, item.path, item.depth]), [["REPORT", "/dav/home/tasks/", "1"]]);
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 0, "preview must not call sync implicitly");
  let syncConfirm = page.locator(".caldav-sync-confirm");
  assert.equal(await syncConfirm.count(), 1);
  assert.equal(await syncConfirm.isVisible(), true);
  assert.equal(await syncConfirm.isEnabled(), true);
  const targetText = await page.locator(".caldav-sync-target").textContent();
  assert.equal(targetText, `Chosen target: Tasks <b>synthetic</b> (${dav.origin}/dav/home/tasks/); 105 previewed task(s).`);
  assert.equal(await page.locator(".caldav-sync-target img, .caldav-sync-target b, .caldav-panel img, .caldav-panel b").count(), 0);
  const confirmBox = await syncConfirm.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    return { width: rect.width, height: rect.height };
  });
  assert.ok(confirmBox.width >= 44 && confirmBox.height >= 44, `sync confirm touch target ${confirmBox.width}x${confirmBox.height}`);

  const changeLog = dav.log.length;
  await calendar.selectOption("/dav/home/work/");
  assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
  assert.equal(await page.locator(".caldav-sync-target").count(), 0);
  assert.equal(await list.locator("li").count(), 0);
  assert.equal(await summaryLine.textContent(), "");
  assert.equal(dav.log.length, changeLog);
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 0);
  await calendar.selectOption("/dav/home/tasks/");
  assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 0);
  await preview.tap();
  await page.waitForFunction(() => document.querySelector(".caldav-status")?.textContent === "Preview loaded."
    && document.querySelector(".caldav-sync-confirm")?.disabled === false);

  await page.evaluate(() => {
    window.__syncMode = "success";
    window.__syncOutcome = { counts: { completed: 2, partial: 1, conflict: 1, skip: 1, pending: 1, error: 1 } };
  });
  const syncLog = dav.log.length;
  syncConfirm = page.locator(".caldav-sync-confirm");
  await syncConfirm.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".caldav-sync-result")?.textContent.includes("completed 2"));
  const firstCall = await page.evaluate(() => window.__syncCalls[0]);
  assert.deepEqual(firstCall.keys, ["collection", "endpoint", "name", "password", "principal", "signal", "username"]);
  assert.deepEqual({
    endpoint: firstCall.endpoint, collection: firstCall.collection, name: firstCall.name,
    principal: firstCall.principal, username: firstCall.username, password: firstCall.password,
  }, {
    endpoint: `${dav.origin}/dav/root/`,
    collection: `${dav.origin}/dav/home/tasks/`,
    name: "Tasks <b>synthetic</b>",
    principal: "/dav/principal/",
    username: USER,
    password: PASSWORD,
  });
  assert.equal(firstCall.signalIsAbort, true);
  assert.equal(firstCall.signalAborted, false);
  assert.equal(await page.locator(".caldav-sync-status").textContent(), "Manual sync finished.");
  assert.equal(await page.locator(".caldav-sync-result").textContent(),
    "completed 2; partial 1; conflict 1; skip 1; pending 1; error 1.");
  assert.equal(await page.locator(".caldav-sync-error").textContent(), "");
  assert.equal(await syncConfirm.isEnabled(), true);
  assert.equal(await page.locator(".caldav-sync-target").textContent(), targetText);
  assert.equal(dav.log.length, syncLog, "injected callback must not issue DAV requests from the UI");
  assert.equal(app.requests.length, requestsAfterLoad);
  assert.deepEqual(await snapshotStorage(page), baseline);
  assertNoSecret(await snapshotStorage(page), "after manual sync");
  assert.deepEqual(await context.cookies(), []);
  assert.equal(new URL(page.url()).pathname, "/isolated-sync");
  assert.equal(new URL(page.url()).search, "");
  assert.equal(await page.evaluate(() => window.__marker), "kept");
  console.log("PASS preview gates confirmation; target/count shown; exact discovery payload on keyboard confirm; counts distinguished");

  await page.evaluate(() => {
    window.__syncOutcome = { completed: 3, partial: 0, conflict: 0, skip: 0, pending: 0, error: 0 };
  });
  await syncConfirm.tap();
  await page.waitForFunction(() => document.querySelector(".caldav-sync-result")?.textContent
    === "completed 3; partial 0; conflict 0; skip 0; pending 0; error 0.");
  const secondCalls = await page.evaluate(() => window.__syncCalls);
  assert.equal(secondCalls.length, 2);
  assert.deepEqual({
    endpoint: secondCalls[1].endpoint, collection: secondCalls[1].collection, name: secondCalls[1].name,
    principal: secondCalls[1].principal, username: secondCalls[1].username, password: secondCalls[1].password,
  }, {
    endpoint: `${dav.origin}/dav/root/`,
    collection: `${dav.origin}/dav/home/tasks/`,
    name: "Tasks <b>synthetic</b>",
    principal: "/dav/principal/",
    username: USER,
    password: PASSWORD,
  });
  assert.equal(secondCalls[1].signalIsAbort, true);
  assert.equal(await syncConfirm.isEnabled(), true);
  assert.equal(dav.log.length, syncLog);
  assert.deepEqual(await snapshotStorage(page), baseline);
  console.log("PASS repeated manual sync for same target uses same callback and replaces counts");

  await page.evaluate(() => { window.__syncMode = "invalid"; });
  await syncConfirm.tap();
  await page.waitForFunction(() => document.querySelector(".caldav-sync-error")?.textContent.includes("invalid result"));
  assert.equal(await page.locator(".caldav-sync-result").textContent(), "");
  assert.equal(await page.locator(".caldav-sync-status").textContent(), "");
  assert.match(await page.locator(".caldav-sync-error").textContent(), /Manual sync failed: invalid result/);
  assert.equal(await syncConfirm.isEnabled(), true);
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 3);
  assert.equal(await list.locator("li").count(), 100);

  await page.evaluate(() => { window.__syncMode = "negative"; });
  await syncConfirm.tap();
  await page.waitForFunction(() => document.querySelector(".caldav-sync-error")?.textContent.includes("invalid result"));
  assert.equal(await page.locator(".caldav-sync-result").textContent(), "");
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 4);

  await page.evaluate(() => { window.__syncMode = "throw"; });
  await syncConfirm.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector(".caldav-sync-error")?.textContent.includes("network or CORS"));
  assert.match(await page.locator(".caldav-sync-error").textContent(), /Manual sync failed: network or CORS error/);
  assert.equal(await page.locator(".caldav-sync-result").textContent(), "");
  assert.equal(await page.locator(".caldav-sync-status").textContent(), "");
  assert.equal(await syncConfirm.isEnabled(), true);
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 5);

  await page.evaluate(() => { window.__syncMode = "reject"; });
  await syncConfirm.tap();
  await page.waitForFunction(() => document.querySelector(".caldav-sync-error")?.textContent.includes("async boom"));
  assert.match(await page.locator(".caldav-sync-error").textContent(), /Manual sync failed: async boom/);
  assert.equal(await page.locator(".caldav-sync-result").textContent(), "");
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 6);
  console.log("PASS invalid/negative results and callback failures show errors with no fabricated counts; retry stays enabled");

  await page.evaluate(() => { window.__syncMode = "manual"; });
  await syncConfirm.tap();
  await page.waitForFunction(() => window.__syncPending.length === 1
    && document.querySelector(".caldav-sync-status")?.textContent === "Running manual sync…");
  assert.equal(await endpoint.isDisabled(), true);
  assert.equal(await username.isDisabled(), true);
  assert.equal(await password.isDisabled(), true);
  assert.equal(await discover.isDisabled(), true);
  assert.equal(await preview.isDisabled(), true);
  assert.equal(await calendar.isDisabled(), true);
  assert.equal(await syncConfirm.isDisabled(), true);
  assert.equal(await reset.isEnabled(), true);
  await summary.tap();
  await page.waitForFunction(() => document.querySelector("details.caldav-panel").open === false
    && document.querySelector(".caldav-password").value === "");
  assert.equal(await page.evaluate(() => window.__syncPending[0].signal.aborted), true);
  assert.equal(await page.evaluate(() => window.__syncPending[0].aborted), true);
  await page.evaluate(() => window.__syncPending[0].resolve({
    counts: { completed: 9, partial: 0, conflict: 0, skip: 0, pending: 0, error: 0 },
  }));
  await sleep(60);
  assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
  assert.equal(await page.locator(".caldav-sync-result").count(), 0);
  assert.equal(await page.locator(".caldav-sync-error").count(), 0);
  assert.equal(await list.locator("li").count(), 0);
  assert.equal(await summaryLine.textContent(), "");
  assert.equal(await status.textContent(), "");
  assert.equal(await errorLine.textContent(), "");
  await summary.tap();
  await page.waitForFunction(() => document.querySelector("details.caldav-panel").open === true);
  assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
  assert.equal(await page.locator(".caldav-sync-result").count(), 0);
  assert.equal(await calendar.isDisabled(), true);
  assert.equal(await password.inputValue(), "");
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 7);
  assert.equal(dav.log.length, syncLog);
  console.log("PASS close aborts pending sync signal, clears confirmation, ignores late resolution");

  await password.fill(PASSWORD);
  const rediscoverStart = dav.log.length;
  await discover.tap();
  await page.waitForFunction(() => document.querySelector(".caldav-status")?.textContent.startsWith("Found 3 VTODO"));
  await calendar.selectOption("/dav/home/tasks/");
  await preview.tap();
  await page.waitForFunction(() => document.querySelector(".caldav-status")?.textContent === "Preview loaded."
    && document.querySelector(".caldav-sync-confirm")?.disabled === false);
  syncConfirm = page.locator(".caldav-sync-confirm");
  await syncConfirm.tap();
  await page.waitForFunction(() => window.__syncPending.length === 2
    && document.querySelector(".caldav-sync-status")?.textContent === "Running manual sync…");
  await reset.tap();
  assert.deepEqual([await endpoint.inputValue(), await username.inputValue(), await password.inputValue()], ["", "", ""]);
  assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
  assert.equal(await page.evaluate(() => window.__syncPending[1].signal.aborted), true);
  assert.equal(await page.evaluate(() => window.__syncPending[1].aborted), true);
  await page.evaluate(() => window.__syncPending[1].resolve({
    counts: { completed: 5, partial: 0, conflict: 0, skip: 0, pending: 0, error: 0 },
  }));
  await sleep(60);
  assert.equal(await page.locator(".caldav-sync-result").count(), 0);
  assert.equal(await page.locator(".caldav-sync-error").count(), 0);
  assert.equal(await list.locator("li").count(), 0);
  assert.equal(await summaryLine.textContent(), "");
  assert.equal(await status.textContent(), "");
  assert.equal(await errorLine.textContent(), "");
  assert.equal(await calendar.isDisabled(), true);
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 8);
  const resetNoWrites = dav.log.slice(rediscoverStart).filter((item) => item.method !== "OPTIONS");
  assert.equal(resetNoWrites.some((item) => item.method !== "PROPFIND" && item.method !== "REPORT"), false);
  assert.deepEqual(await snapshotStorage(page), baseline);
  console.log("PASS reset aborts pending sync, clears fields/confirmation, ignores late resolution");

  await endpoint.fill(`${dav.origin}/dav/root/`);
  await username.fill(USER);
  await password.fill(PASSWORD);
  await discover.tap();
  await page.waitForFunction(() => document.querySelector(".caldav-status")?.textContent.startsWith("Found 3 VTODO"));
  await calendar.selectOption("/dav/home/tasks/");
  await preview.tap();
  await page.waitForFunction(() => document.querySelector(".caldav-status")?.textContent === "Preview loaded."
    && document.querySelector(".caldav-sync-confirm")?.disabled === false);
  syncConfirm = page.locator(".caldav-sync-confirm");
  await syncConfirm.tap();
  await page.waitForFunction(() => window.__syncPending.length === 3
    && document.querySelector(".caldav-sync-status")?.textContent === "Running manual sync…");
  await page.evaluate(() => {
    const select = document.querySelector(".caldav-calendar");
    select.disabled = false;
    select.value = "/dav/home/work/";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
  assert.equal(await page.locator(".caldav-sync-target").count(), 0);
  assert.equal(await list.locator("li").count(), 0);
  assert.equal(await summaryLine.textContent(), "");
  assert.equal(await status.textContent(), "");
  assert.equal(await errorLine.textContent(), "");
  assert.equal(await page.locator(".caldav-calendar").inputValue(), "/dav/home/work/");
  assert.equal(await page.evaluate(() => window.__syncPending[2].signal.aborted), true);
  assert.equal(await page.evaluate(() => window.__syncPending[2].aborted), true);
  await page.evaluate(() => window.__syncPending[2].resolve({
    counts: { completed: 7, partial: 0, conflict: 0, skip: 0, pending: 0, error: 0 },
  }));
  await sleep(60);
  assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
  assert.equal(await page.locator(".caldav-sync-result").count(), 0);
  assert.equal(await page.locator(".caldav-sync-error").count(), 0);
  assert.equal(await page.evaluate(() => window.__syncCalls.length), 9);
  assert.deepEqual(await snapshotStorage(page), baseline);
  assertNoSecret(await snapshotStorage(page), "after sync cancellation");
  assert.equal(dav.log.some((item) => !["OPTIONS", "PROPFIND", "REPORT"].includes(item.method)), false);
  assert.equal(app.requests.length, requestsAfterLoad);
  assert.deepEqual(await context.cookies(), []);
  assert.equal(await page.evaluate(() => window.__marker), "kept");
  assert.equal(new URL(page.url()).pathname, "/isolated-sync");
  assert.deepEqual(pageErrors, []);
  await context.close();
  console.log("PASS calendar change aborts pending sync and clears confirmation; no network/storage writes");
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
    assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
    assert.equal(await page.locator(".caldav-sync-target").count(), 0);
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
    assert.equal(await page.locator(".caldav-sync-confirm").count(), 0);
    assert.equal(await page.locator(".caldav-sync-target").count(), 0);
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
    await testManualSyncUi(browser, appOrigin, app, exact);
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
