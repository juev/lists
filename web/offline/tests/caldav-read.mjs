// Public API checks for read-only CalDAV and conditional VTODO PUT: local fixture + real Chromium/Radicale.
// Test-only Playwright and Radicale; loopback only; synthetic unsigned fixtures.
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || "playwright-core");
const chromiumPath = [process.env.CHROMIUM, "/opt/hermes/tools/chromium-1254/chrome-linux64/chrome", "/usr/bin/chromium"]
  .filter(Boolean).find((candidate) => { try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; } });
if (!chromiumPath) throw new Error("Chromium not found. Set CHROMIUM.");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const XML_TYPE = "application/xml; charset=utf-8";
const USER = "probe";
const PASSWORD = "dummy-secret-521"; // synthetic loopback credential, test-only
const AUTH_VALUE = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString("base64")}`;

const esc = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const ms = (body) => `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${body}</D:multistatus>`;
const propstat = (prop, status = "200 OK") => `<D:propstat><D:prop>${prop}</D:prop><D:status>HTTP/1.1 ${status}</D:status></D:propstat>`;
const ok = (prop) => propstat(prop);
const row = (href, etag, data, status = "200 OK") => `<D:response><D:href>${esc(href)}</D:href><D:propstat><D:prop>`
  + `${etag === null ? "" : `<D:getetag>${esc(etag)}</D:getetag>`}`
  + `${data === null ? "" : `<C:calendar-data>${esc(data)}</C:calendar-data>`}</D:prop><D:status>HTTP/1.1 ${status}</D:status></D:propstat></D:response>`;
const propfindRoot = (principal) => ms(`<D:response><D:href>/local/root/</D:href>${ok(
  `<D:current-user-principal><D:href>${esc(principal)}</D:href></D:current-user-principal><D:resourcetype><D:collection/></D:resourcetype>`,
)}</D:response>`);
const propfindPrincipal = (home) => ms(`<D:response><D:href>/local/principal/</D:href>${ok(
  `<D:resourcetype><D:principal/></D:resourcetype><D:displayname>probe</D:displayname><C:calendar-home-set><D:href>${esc(home)}</D:href></C:calendar-home-set>`,
)}</D:response>`);
const propfindHome = (entries) => ms(entries.map(({ href, name, comps }) => `<D:response><D:href>${esc(href)}</D:href>${ok(
  `<D:resourcetype><D:collection/>${comps !== null ? "<C:calendar/>" : ""}</D:resourcetype><D:displayname>${esc(name)}</D:displayname>`
  + (comps ? `<C:supported-calendar-component-set>${comps.map((comp) => `<C:comp name="${comp}"/>`).join("")}</C:supported-calendar-component-set>` : ""),
)}${comps === undefined ? '<D:propstat><D:prop><C:supported-calendar-component-set/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>' : ""}</D:response>`).join(""));
const todo = (uid, extra = []) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VTODO",
  `UID:${uid}`, "DTSTAMP:20260101T000000Z", ...extra, "END:VTODO", "END:VCALENDAR", ""].join("\r\n");

const localIcs = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VTODO", "UID:local-task-1",
  "SUMMARY:Buy m", " ilk\\, now", "DESCRIPTION:Line one\\nLine two", "  with fold", "BEGIN:VALARM",
  "DESCRIPTION:Ignored alarm", "STATUS:COMPLETED", "UID:decoy-alarm", "END:VALARM", "STATUS:NEEDS-ACTION",
  "END:VTODO", "BEGIN:VEVENT", "UID:decoy-event", "SUMMARY:Decoy event", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
const eventIcs = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VEVENT",
  "UID:local-event-1", "SUMMARY:Event only", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
const multiIcs = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VTODO", "UID:first", "END:VTODO",
  "BEGIN:VTODO", "UID:second", "END:VTODO", "END:VCALENDAR", ""].join("\r\n");
const reportXml = ms([
  `<D:response><D:href>/local/home/tasks/a.ics</D:href>${ok(
    `<X:getetag xmlns:X="urn:wrong">"wrong-ns"</X:getetag><D:getetag>"etag-a"</D:getetag><C:calendar-data>${esc(localIcs)}</C:calendar-data>`,
  )}<D:propstat><D:prop><D:getetag>"ignored-404"</D:getetag></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat></D:response>`,
  row("/local/home/tasks/event.ics", "\"etag-event\"", eventIcs),
  row("/local/home/tasks/dup-u1.ics", "\"e1\"", todo("dup-uid")),
  row("/local/home/tasks/dup-u2.ics", "\"e2\"", todo("dup-uid")),
  row("/local/home/tasks/dupe.ics", "\"d1\"", todo("dupe-one")),
  row("/local/home/tasks/dupe.ics", "\"d2\"", todo("dupe-two")),
  row("/local/home/tasks/missing.ics", "\"decoy\"", "IGNORED", "404 Not Found"),
  row("/local/home/tasks/missing-uid.ics", "\"e3\"", todo("", ["SUMMARY:No uid"])),
  row("/local/home/tasks/multi.ics", "\"e4\"", multiIcs),
  row("/local/home/tasks/broken.ics", "\"e5\"", "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:a\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"),
  row("/local/home/tasks/notcalendar.ics", "\"e6\"", "BEGIN:VEVENT\r\nUID:x\r\nEND:VEVENT\r\n"),
].join(""));

const strictReportXml = ms([
  row("/local/home/strict/a.ics", "\"strict-a\"", todo("strict-uid-1", ["SUMMARY:Strict task", "STATUS:NEEDS-ACTION"])),
  `<D:response><D:href>relative.ics</D:href>${ok(
    `<D:getetag>"strict-rel"</D:getetag><C:calendar-data>${esc(todo("strict-uid-2", ["SUMMARY:Relative child"]))}</C:calendar-data>`,
  )}</D:response>`,
  row("/local/home/strict/encoded%2Eics", "\"strict-encoded\"", todo("strict-uid-3", ["SUMMARY:Encoded child"])),
  row("/local/home/strict/event.ics", "\"strict-event\"", eventIcs),
  row("/local/home/strict/broken.ics", "\"strict-broken\"", "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:a\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"),
  row("/local/home/strict/missing-uid.ics", "\"strict-missing-uid\"", todo("", ["SUMMARY:No uid"])),
].join(""));

const strictRejectReports = {
  "/local/home/strict-nested/": ms(row("/local/home/strict-nested/sub/a.ics", "\"e\"", todo("nested"))),
  "/local/home/strict-self/": ms(row("/local/home/strict-self/", "\"e\"", todo("self"))),
  "/local/home/strict-query/": ms(row("/local/home/strict-query/a.ics?x=1", "\"e\"", todo("query"))),
  "/local/home/strict-dup-href/": ms(
    row("a.ics", "\"e1\"", todo("one"))
    + row("/local/home/strict-dup-href/a.ics", "\"e2\"", todo("two")),
  ),
  "/local/home/strict-dup-uid/": ms(
    row("/local/home/strict-dup-uid/a.ics", "\"e1\"", todo("same-uid"))
    + row("/local/home/strict-dup-uid/b.ics", "\"e2\"", todo("same-uid")),
  ),
  "/local/home/strict-weak-etag/": ms(row("/local/home/strict-weak-etag/a.ics", "W/\"weak\"", todo("weak"))),
  "/local/home/strict-noetag/": ms(row("/local/home/strict-noetag/a.ics", null, todo("noetag"))),
  "/local/home/strict-404/": ms(row("/local/home/strict-404/a.ics", "\"e\"", todo("gone"), "404 Not Found")),
  "/local/home/strict-resp404/": ms(
    "<D:response><D:href>/local/home/strict-resp404/a.ics</D:href>"
    + "<D:status>HTTP/1.1 404 Not Found</D:status></D:response>",
  ),
  "/local/home/strict-nostatus/": ms(
    "<D:response><D:href>/local/home/strict-nostatus/a.ics</D:href><D:propstat><D:prop>"
    + "<D:getetag>\"e\"</D:getetag>"
    + `<C:calendar-data>${esc(todo("nostatus"))}</C:calendar-data>`
    + "</D:prop></D:propstat></D:response>",
  ),
  "/local/home/strict-badstatus/": ms(
    "<D:response><D:href>/local/home/strict-badstatus/a.ics</D:href><D:propstat><D:prop>"
    + "<D:getetag>\"e\"</D:getetag>"
    + `<C:calendar-data>${esc(todo("badstatus"))}</C:calendar-data>`
    + "</D:prop><D:status>garbage</D:status></D:propstat></D:response>",
  ),
  "/local/home/strict-nodata/": ms(row("/local/home/strict-nodata/a.ics", "\"e\"", null)),
  "/local/home/strict-emptydata/": ms(row("/local/home/strict-emptydata/a.ics", "\"e\"", "")),
  "/local/home/strict-nohref/": ms(
    `<D:response>${ok(`<D:getetag>"e"</D:getetag><C:calendar-data>${esc(todo("nohref"))}</C:calendar-data>`)}</D:response>`,
  ),
  "/local/home/strict-href-alias/": ms(
    row("/local/home/strict-href-alias/a.ics", "\"e1\"", todo("alias-one"))
    + row("/local/home/strict-href-alias/a%2Eics", "\"e2\"", todo("alias-two")),
  ),
  "/local/home/strict-duphref-element/": ms(
    "<D:response><D:href>/local/home/strict-duphref-element/a.ics</D:href>"
    + "<D:href>/local/home/strict-duphref-element/b.ics</D:href>"
    + `${ok(`<D:getetag>"e"</D:getetag><C:calendar-data>${esc(todo("duphref"))}</C:calendar-data>`)}</D:response>`,
  ),
  "/local/home/strict-dupstatus-response/": ms(
    "<D:response><D:href>/local/home/strict-dupstatus-response/a.ics</D:href>"
    + "<D:status>HTTP/1.1 200 OK</D:status><D:status>HTTP/1.1 200 OK</D:status>"
    + `${ok(`<D:getetag>"e"</D:getetag><C:calendar-data>${esc(todo("dupstatus"))}</C:calendar-data>`)}</D:response>`,
  ),
  "/local/home/strict-dupstatus-propstat/": ms(
    "<D:response><D:href>/local/home/strict-dupstatus-propstat/a.ics</D:href><D:propstat><D:prop>"
    + `<D:getetag>"e"</D:getetag><C:calendar-data>${esc(todo("dupstatusprop"))}</C:calendar-data>`
    + "</D:prop><D:status>HTTP/1.1 200 OK</D:status><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>",
  ),
  "/local/home/strict-dupprop/": ms(
    "<D:response><D:href>/local/home/strict-dupprop/a.ics</D:href><D:propstat>"
    + `<D:prop><D:getetag>"e"</D:getetag></D:prop>`
    + `<D:prop><C:calendar-data>${esc(todo("dupprop"))}</C:calendar-data></D:prop>`
    + "<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>",
  ),
  "/local/home/strict-dup-etag-same/": ms(
    `<D:response><D:href>/local/home/strict-dup-etag-same/a.ics</D:href>${propstat(
      `<D:getetag>"e1"</D:getetag><D:getetag>"e2"</D:getetag><C:calendar-data>${esc(todo("dup-etag-same"))}</C:calendar-data>`,
    )}</D:response>`,
  ),
  "/local/home/strict-dup-etag-cross/": ms(
    "<D:response><D:href>/local/home/strict-dup-etag-cross/a.ics</D:href>"
    + `${propstat(`<D:getetag>"e1"</D:getetag>`)}`
    + `${propstat(`<D:getetag>"e2"</D:getetag><C:calendar-data>${esc(todo("dup-etag-cross"))}</C:calendar-data>`)}`
    + "</D:response>",
  ),
  "/local/home/strict-dup-data-same/": ms(
    `<D:response><D:href>/local/home/strict-dup-data-same/a.ics</D:href>${propstat(
      `<D:getetag>"e"</D:getetag><C:calendar-data>${esc(todo("dup-data-one"))}</C:calendar-data>`
      + `<C:calendar-data>${esc(todo("dup-data-two"))}</C:calendar-data>`,
    )}</D:response>`,
  ),
  "/local/home/strict-dup-data-cross/": ms(
    "<D:response><D:href>/local/home/strict-dup-data-cross/a.ics</D:href>"
    + `${propstat(`<D:getetag>"e"</D:getetag><C:calendar-data>${esc(todo("dup-data-cross-one"))}</C:calendar-data>`)}`
    + `${propstat(`<C:calendar-data>${esc(todo("dup-data-cross-two"))}</C:calendar-data>`)}`
    + "</D:response>",
  ),
  "/local/home/strict-leaf-href/": ms(
    "<D:response><D:href>/local/home/strict-leaf-href/a.ics<D:foo/></D:href>"
    + `${ok(`<D:getetag>"e"</D:getetag><C:calendar-data>${esc(todo("leaf-href"))}</C:calendar-data>`)}</D:response>`,
  ),
  "/local/home/strict-leaf-status/": ms(
    "<D:response><D:href>/local/home/strict-leaf-status/a.ics</D:href><D:propstat><D:prop>"
    + `<D:getetag>"e"</D:getetag><C:calendar-data>${esc(todo("leaf-status"))}</C:calendar-data>`
    + "</D:prop><D:status>HTTP/1.1 200 OK<D:foo/></D:status></D:propstat></D:response>",
  ),
  "/local/home/strict-leaf-etag/": ms(
    `<D:response><D:href>/local/home/strict-leaf-etag/a.ics</D:href>${ok(
      `<D:getetag>"e"<D:foo/></D:getetag><C:calendar-data>${esc(todo("leaf-etag"))}</C:calendar-data>`,
    )}</D:response>`,
  ),
  "/local/home/strict-leaf-data/": ms(
    `<D:response><D:href>/local/home/strict-leaf-data/a.ics</D:href>${ok(
      `<D:getetag>"e"</D:getetag><C:calendar-data>${esc(todo("leaf-data"))}<D:foo/></C:calendar-data>`,
    )}</D:response>`,
  ),
  "/local/home/strict-toperror/": ms(
    "<D:error><C:supported-calendar-data/></D:error>"
    + row("/local/home/strict-toperror/a.ics", "\"e\"", todo("toperror")),
  ),
  "/local/home/strict-emptystatus-response/": ms(
    "<D:response><D:href>/local/home/strict-emptystatus-response/a.ics</D:href><D:status/>"
    + `${ok(`<D:getetag>"e"</D:getetag><C:calendar-data>${esc(todo("emptystatus"))}</C:calendar-data>`)}</D:response>`,
  ),
  "/local/home/strict-whitespace-status-response/": ms(
    "<D:response><D:href>/local/home/strict-whitespace-status-response/a.ics</D:href><D:status>   </D:status>"
    + `${ok(`<D:getetag>"e"</D:getetag><C:calendar-data>${esc(todo("emptystatusws"))}</C:calendar-data>`)}</D:response>`,
  ),
  "/local/home/strict-queryempty/": ms(
    row("/local/home/strict-queryempty/a.ics?", "\"e\"", todo("queryempty")),
  ),
};

const strictBadUtf8Body = Buffer.from(ms(
  row("/local/home/strict-badutf8/a.ics", "\"u\"", todo("bad-utf8", ["SUMMARY:Bad \u0001 byte"])),
), "utf8");
const strictBadUtf8Index = strictBadUtf8Body.indexOf(Buffer.from([0x01]));
assert.ok(strictBadUtf8Index > 0);
strictBadUtf8Body[strictBadUtf8Index] = 0xff;

async function startAppServer() {
  const requests = [];
  const localLog = [];
  const send = (res, status, type, body, extra = {}) => {
    res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", ...extra });
    res.end(body);
  };
  const sendXml = (res, body, status = 207) => send(res, status, XML_TYPE, body);
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || "/", "http://localhost").pathname;
    requests.push({ method: req.method, path: pathname });
    if (pathname === "/") return send(res, 200, "text/html; charset=utf-8", "<!doctype html><meta charset=\"utf-8\"><title>caldav</title>");
    if (pathname === "/favicon.ico") return send(res, 204, "text/plain", "");
    if (pathname === "/offline/caldav.mjs") return send(res, 200, "text/javascript; charset=utf-8", await fsp.readFile(path.join(APP_ROOT, "caldav.mjs")));
    if (!pathname.startsWith("/local/")) return send(res, 404, "text/plain", "not found");
    let body = "";
    for await (const chunk of req) body += chunk.toString("utf8");
    localLog.push({
      method: req.method, path: pathname, depth: req.headers.depth ?? null,
      authorization: req.headers.authorization ?? null, contentType: req.headers["content-type"] ?? null, body,
    });
    if (pathname === "/local/root/") return sendXml(res, propfindRoot("../principal/"));
    if (pathname === "/local/principal/") return sendXml(res, propfindPrincipal("../home/"));
    if (pathname === "/local/home/") {
      return sendXml(res, propfindHome([
        { href: "/local/home/", name: "Home", comps: null },
        { href: "/local/home/tasks/", name: "Tasks", comps: ["VTODO"] },
        { href: "/local/home/notes/", name: "Notes", comps: ["VEVENT"] },
        { href: "/local/home/unrestricted/", name: "Unrestricted" },
      ]));
    }
    if (pathname === "/local/home/unrestricted/") {
      return sendXml(res, propfindHome([{ href: pathname, name: "Unrestricted" }]));
    }
    if (pathname === "/local/home/tasks/") return sendXml(res, reportXml);
    if (pathname === "/local/home/strict/") return sendXml(res, strictReportXml);
    if (strictRejectReports[pathname]) return sendXml(res, strictRejectReports[pathname]);
    if (pathname === "/local/home/strict-badutf8/") return send(res, 207, XML_TYPE, strictBadUtf8Body);
    if (pathname === "/local/home/empty/") return sendXml(res, ms(""));
    if (pathname === "/local/home/crossitem/") return sendXml(res, ms(row("https://evil.invalid/x.ics", "\"e\"", todo("x"))));
    if (pathname === "/local/badxml/") return sendXml(res, "<?xml version=\"1.0\"?><D:multistatus xmlns:D=\"DAV:\"><D:response>");
    if (pathname === "/local/unauthorized/") return send(res, 401, "text/plain", "no", { "WWW-Authenticate": "Basic realm=\"test\"" });
    if (pathname === "/local/cross/") return sendXml(res, propfindRoot("https://evil.invalid/principal/"));
    if (pathname === "/local/novtodo/") return sendXml(res, propfindRoot("/local/novtodo/principal/"));
    if (pathname === "/local/novtodo/principal/") return sendXml(res, propfindPrincipal("/local/novtodo/home/"));
    if (pathname === "/local/novtodo/home/") return sendXml(res, propfindHome([{ href: "/local/novtodo/cal/", name: "Events", comps: ["VEVENT"] }]));
    if (pathname === "/local/huge/") return sendXml(res, `${propfindRoot("/local/principal/")}${" ".repeat(1024 * 1024 + 10)}`);
    if (pathname === "/local/many/") return sendXml(res, ms(Array.from({ length: 1001 }, () => `<D:response><D:href>/x</D:href></D:response>`).join("")));
    if (pathname === "/local/redirect/") {
      res.writeHead(302, { Location: "/local/root/", "Cache-Control": "no-store" });
      return res.end();
    }
    return send(res, 404, "text/plain", "not found");
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return { server, requests, localLog, port: server.address().port };
}

async function moduleCall(page, method, args) {
  return page.evaluate(async ({ method, args }) => {
    const mod = await import("/offline/caldav.mjs");
    try { return { ok: true, result: await mod[method](args) }; } catch (error) {
      return { ok: false, error: { code: error?.code ?? null, status: error?.status ?? null, causeName: error?.causeName ?? null } };
    }
  }, { method, args });
}
function expectError(response, code, extra = {}) {
  assert.equal(response.ok, false, `expected ${code}`);
  assert.equal(response.error.code, code, JSON.stringify(response.error));
  for (const [key, value] of Object.entries(extra)) assert.equal(response.error[key], value);
}
const snapshotPage = (page) => page.evaluate(async () => ({
  local: Object.keys(localStorage).length, session: Object.keys(sessionStorage).length,
  cookie: document.cookie, dbs: (await indexedDB.databases()).map((entry) => entry.name),
}));

async function testLocal(page, origin, localLog) {
  for (const endpoint of ["http://dav.example.test/", "ftp://dav.example.test/", "https://u:p@dav.example.test/", "/relative/", "https://dav.example.test/#x"]) {
    expectError(await moduleCall(page, "discoverCaldav", { endpoint }), "invalid-endpoint");
  }
  localLog.length = 0;
  const discovery = await moduleCall(page, "discoverCaldav", { endpoint: `${origin}/local/root/`, username: "alice", password: "secret" });
  assert.equal(discovery.ok, true, JSON.stringify(discovery));
  assert.deepEqual([discovery.result.endpoint, discovery.result.principalHref, discovery.result.homeHref],
    [`${origin}/local/root/`, "/local/principal/", "/local/home/"]);
  assert.deepEqual(discovery.result.collections.map((item) => [item.href, item.components]), [
    ["/local/home/tasks/", ["VTODO"]], ["/local/home/notes/", ["VEVENT"]],
    ["/local/home/unrestricted/", null],
  ]);
  assert.deepEqual(discovery.result.vtodoCollections.map((item) => item.href), ["/local/home/tasks/", "/local/home/unrestricted/"]);
  const report = await moduleCall(page, "readVtodoReport", {
    endpoint: `${origin}/local/root/`, collection: discovery.result.vtodoCollections[0].href, username: "alice", password: "secret",
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  const result = report.result;
  assert.equal(result.collection.href, "/local/home/tasks/");
  assert.equal(result.items.length, 11);
  assert.equal(result.skippedCount, 10);
  const first = result.items[0];
  assert.deepEqual([first.href, first.etag, first.calendarData],
    ["/local/home/tasks/a.ics", "\"etag-a\"", localIcs.replace(/\r\n/g, "\n")]);
  assert.deepEqual(first.preview, { uid: "local-task-1", summary: "Buy milk, now", description: "Line one\nLine two with fold", status: "NEEDS-ACTION" });
  assert.equal(result.items[1].skipped, "no-vtodo");
  assert.match(result.items[1].calendarData, /BEGIN:VEVENT/);
  assert.deepEqual([
    result.items[2].skipped, result.items[3].skipped, result.items[4].skipped, result.items[5].skipped,
    result.items[7].skipped, result.items[8].skipped, result.items[9].skipped, result.items[10].skipped,
  ], ["duplicate-uid", "duplicate-uid", "duplicate-href", "duplicate-href",
    "missing-uid", "multiple-vtodo", "malformed-ics", "not-vcalendar"]);
  assert.deepEqual([result.items[6].etag, result.items[6].calendarData, result.items[6].skipped],
    [null, null, "missing-calendar-data"]);
  assert.deepEqual(localLog.map((item) => [item.method, item.path, item.depth]), [
    ["PROPFIND", "/local/root/", "0"], ["PROPFIND", "/local/principal/", "0"],
    ["PROPFIND", "/local/home/", "1"], ["REPORT", "/local/home/tasks/", "1"],
  ]);
  const alice = `Basic ${Buffer.from("alice:secret").toString("base64")}`;
  assert.ok(localLog.every((item) => item.authorization === alice && item.contentType === XML_TYPE));
  assert.match(localLog[3].body, /<C:comp-filter name="VTODO"\/>/);

  localLog.length = 0;
  const anonymous = await moduleCall(page, "discoverCaldav", { endpoint: `${origin}/local/root/` });
  assert.equal(anonymous.ok, true);
  assert.ok(localLog.every((item) => item.authorization === null));
  const empty = await moduleCall(page, "readVtodoReport", { endpoint: `${origin}/local/root/`, collection: "/local/home/empty/" });
  assert.equal(empty.ok, true);
  assert.deepEqual([empty.result.items.length, empty.result.skippedCount], [0, 0]);
  assert.equal(empty.result.strict, undefined);

  localLog.length = 0;
  const strict = await moduleCall(page, "readVtodoReport", {
    endpoint: `${origin}/local/root/`, collection: "/local/home/strict/", mode: "inventory",
  });
  assert.equal(strict.ok, true, JSON.stringify(strict));
  assert.deepEqual([strict.result.strict, strict.result.empty, strict.result.collection.href,
    strict.result.items.length, strict.result.skippedCount], [true, false, "/local/home/strict/", 6, 3]);
  const strictByHref = Object.fromEntries(strict.result.items.map((item) => [item.href, item]));
  const strictTodo = strictByHref["/local/home/strict/a.ics"];
  assert.deepEqual([strictTodo.status, strictTodo.etag, strictTodo.calendarData, strictTodo.supported,
    strictTodo.preview], [200, "\"strict-a\"", todo("strict-uid-1", ["SUMMARY:Strict task", "STATUS:NEEDS-ACTION"]).replace(/\r\n/g, "\n"),
    true, { uid: "strict-uid-1", summary: "Strict task", description: null, status: "NEEDS-ACTION" }]);
  const strictRelative = strictByHref["/local/home/strict/relative.ics"];
  assert.deepEqual([strictRelative.status, strictRelative.etag, strictRelative.supported, strictRelative.preview.uid],
    [200, "\"strict-rel\"", true, "strict-uid-2"]);
  const strictEncoded = strictByHref["/local/home/strict/encoded%2Eics"];
  assert.deepEqual([strictEncoded.href, strictEncoded.url, strictEncoded.status, strictEncoded.supported,
    strictEncoded.preview.uid], ["/local/home/strict/encoded%2Eics", `${origin}/local/home/strict/encoded%2Eics`,
    200, true, "strict-uid-3"]);
  assert.equal(strictByHref["/local/home/strict/encoded.ics"], undefined);
  for (const [href, skipped] of [["event.ics", "no-vtodo"], ["broken.ics", "malformed-ics"], ["missing-uid.ics", "missing-uid"]]) {
    const item = strictByHref[`/local/home/strict/${href}`];
    assert.ok(item, href);
    assert.deepEqual([item.status, item.supported, item.skipped, item.preview], [200, false, skipped, null]);
    assert.equal(typeof item.calendarData, "string");
    assert.ok(item.calendarData.length > 0);
    assert.match(item.etag, /^"[^"]+"$/);
  }
  assert.match(strictByHref["/local/home/strict/event.ics"].calendarData, /BEGIN:VEVENT/);
  assert.deepEqual(localLog.map((item) => [item.method, item.path, item.depth]),
    [["REPORT", "/local/home/strict/", "1"]]);

  const strictEmpty = await moduleCall(page, "readVtodoReport", {
    endpoint: `${origin}/local/root/`, collection: "/local/home/empty/", mode: "inventory",
  });
  assert.equal(strictEmpty.ok, true, JSON.stringify(strictEmpty));
  assert.deepEqual([strictEmpty.result.strict, strictEmpty.result.empty, strictEmpty.result.items.length,
    strictEmpty.result.skippedCount], [true, true, 0, 0]);

  const previewCompat = await moduleCall(page, "readVtodoReport", {
    endpoint: `${origin}/local/root/`, collection: "/local/home/strict/", mode: "preview",
  });
  assert.equal(previewCompat.ok, true, JSON.stringify(previewCompat));
  assert.deepEqual([previewCompat.result.strict, previewCompat.result.items.length, previewCompat.result.skippedCount],
    [undefined, 6, 3]);
  const previewLastWins = await moduleCall(page, "readVtodoReport", {
    endpoint: `${origin}/local/root/`, collection: "/local/home/strict-dup-etag-same/", mode: "preview",
  });
  assert.equal(previewLastWins.ok, true, JSON.stringify(previewLastWins));
  assert.equal(previewLastWins.result.items[0].etag, "\"e2\"");
  const previewFirstPropstat = await moduleCall(page, "readVtodoReport", {
    endpoint: `${origin}/local/root/`, collection: "/local/home/strict-dup-etag-cross/", mode: "preview",
  });
  assert.equal(previewFirstPropstat.ok, true, JSON.stringify(previewFirstPropstat));
  assert.equal(previewFirstPropstat.result.items[0].etag, "\"e1\"");
  const previewBadUtf8 = await moduleCall(page, "readVtodoReport", {
    endpoint: `${origin}/local/root/`, collection: "/local/home/strict-badutf8/", mode: "preview",
  });
  assert.equal(previewBadUtf8.ok, true, JSON.stringify(previewBadUtf8));
  assert.equal(previewBadUtf8.result.items[0].preview.summary, "Bad \uFFFD byte");
  expectError(await moduleCall(page, "readVtodoReport", {
    endpoint: `${origin}/local/root/`, collection: "/local/home/strict-badutf8/", mode: "inventory",
  }), "invalid-utf8");
  expectError(await moduleCall(page, "readVtodoReport", {
    endpoint: `${origin}/local/root/`, collection: "/local/home/tasks/?", mode: "inventory",
  }), "invalid-href");
  localLog.length = 0;
  expectError(await moduleCall(page, "putVtodo", {
    endpoint: `${origin}/local/root/`, collection: "/local/home/tasks/?", href: "/local/home/tasks/a.ics",
    mode: "create", calendarData: todo("collection-query"),
  }), "invalid-href");
  expectError(await moduleCall(page, "putVtodo", {
    endpoint: `${origin}/local/root/`, collection: "/local/home/tasks/", href: "/local/home/tasks/a.ics?",
    mode: "create", calendarData: todo("target-query"),
  }), "invalid-target");
  assert.equal(localLog.length, 0);

  const strictRejects = [
    ["/local/home/tasks/", "invalid-response-status"],
    ["/local/home/strict-nested/", "invalid-target"],
    ["/local/home/strict-self/", "invalid-target"],
    ["/local/home/strict-query/", "invalid-target"],
    ["/local/home/strict-dup-href/", "duplicate-href"],
    ["/local/home/strict-dup-uid/", "duplicate-uid"],
    ["/local/home/strict-weak-etag/", "invalid-etag"],
    ["/local/home/strict-noetag/", "invalid-etag"],
    ["/local/home/strict-404/", "invalid-response-status"],
    ["/local/home/strict-resp404/", "invalid-response-status"],
    ["/local/home/strict-nostatus/", "invalid-response-status"],
    ["/local/home/strict-badstatus/", "invalid-response-status"],
    ["/local/home/strict-nodata/", "missing-calendar-data"],
    ["/local/home/strict-emptydata/", "missing-calendar-data"],
    ["/local/home/strict-nohref/", "malformed-xml"],
    ["/local/home/strict-href-alias/", "duplicate-href"],
    ["/local/home/strict-duphref-element/", "malformed-xml"],
    ["/local/home/strict-dupstatus-response/", "invalid-response-status"],
    ["/local/home/strict-dupstatus-propstat/", "invalid-response-status"],
    ["/local/home/strict-dupprop/", "malformed-xml"],
    ["/local/home/strict-dup-etag-same/", "duplicate-property"],
    ["/local/home/strict-dup-etag-cross/", "duplicate-property"],
    ["/local/home/strict-dup-data-same/", "duplicate-property"],
    ["/local/home/strict-dup-data-cross/", "duplicate-property"],
    ["/local/home/strict-leaf-href/", "malformed-xml"],
    ["/local/home/strict-leaf-status/", "malformed-xml"],
    ["/local/home/strict-leaf-etag/", "malformed-xml"],
    ["/local/home/strict-leaf-data/", "malformed-xml"],
    ["/local/home/strict-toperror/", "dav-error"],
    ["/local/home/strict-emptystatus-response/", "invalid-response-status"],
    ["/local/home/strict-whitespace-status-response/", "invalid-response-status"],
    ["/local/home/strict-queryempty/", "invalid-target"],
    ["/local/home/crossitem/", "invalid-href"],
    ["/local/badxml/", "malformed-xml"],
  ];
  for (const [collection, code] of strictRejects) {
    expectError(await moduleCall(page, "readVtodoReport", {
      endpoint: `${origin}/local/root/`, collection, mode: "inventory",
    }), code);
  }
  expectError(await moduleCall(page, "readVtodoReport", {
    endpoint: `${origin}/local/root/`, collection: "/local/home/strict/", mode: "bogus",
  }), "invalid-mode");

  localLog.length = 0;
  const abortedPut = await page.evaluate(async (origin) => {
    const mod = await import("/offline/caldav.mjs");
    const controller = new AbortController();
    controller.abort();
    try {
      await mod.putVtodo({
        endpoint: `${origin}/local/root/`, collection: "/local/home/tasks/", href: "/local/home/tasks/aborted.ics",
        mode: "create", signal: controller.signal,
        calendarData: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTODO\r\nUID:aborted\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: { code: error?.code ?? null } };
    }
  }, origin);
  expectError(abortedPut, "aborted");
  assert.equal(localLog.length, 0);

  expectError(await moduleCall(page, "discoverCaldav", { endpoint: `${origin}/local/badxml/` }), "malformed-xml");
  expectError(await moduleCall(page, "discoverCaldav", { endpoint: `${origin}/local/unauthorized/`, username: "a", password: "b" }), "unauthorized", { status: 401 });
  expectError(await moduleCall(page, "discoverCaldav", { endpoint: `${origin}/local/novtodo/` }), "missing-vtodo");
  expectError(await moduleCall(page, "discoverCaldav", { endpoint: `${origin}/local/cross/` }), "invalid-href");
  expectError(await moduleCall(page, "readVtodoReport", { endpoint: `${origin}/local/root/`, collection: "/local/home/crossitem/" }), "invalid-href");
  expectError(await moduleCall(page, "discoverCaldav", { endpoint: `${origin}/local/huge/` }), "response-too-large");
  expectError(await moduleCall(page, "discoverCaldav", { endpoint: `${origin}/local/many/` }), "too-many-items");
  localLog.length = 0;
  expectError(await moduleCall(page, "discoverCaldav", { endpoint: `${origin}/local/redirect/` }), "network-or-cors");
  assert.equal(localLog.length, 1);
  console.log("PASS local discovery/REPORT, auth, skipped/duplicate/empty distinction, bounds and errors");
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function waitPort(port, child, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error("Radicale exited during startup");
    const connected = await new Promise((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port });
      const done = (value) => { socket.destroy(); resolve(value); };
      socket.setTimeout(200, () => done(false));
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
    });
    if (connected) return;
    await sleep(50);
  }
  throw new Error("Radicale did not start");
}
async function startRadicale({ dir, appOrigin, cors }) {
  const port = await freePort();
  const storage = path.join(dir, "storage");
  const users = path.join(dir, "users");
  fs.mkdirSync(storage, { recursive: true });
  fs.writeFileSync(users, `${USER}:${PASSWORD}\n`);
  const headers = cors ? `[headers]\nAccess-Control-Allow-Origin = ${appOrigin}\n`
    + "Access-Control-Allow-Methods = OPTIONS, PROPFIND, REPORT, PUT, GET, DELETE, MKCALENDAR\n"
    + "Access-Control-Allow-Headers = Authorization, Depth, Content-Type, If-Match, If-None-Match\n"
    + "Access-Control-Expose-Headers = DAV, ETag, Location, WWW-Authenticate\n\n" : "";
  const config = path.join(dir, "config");
  fs.writeFileSync(config, `[server]\nhosts = 127.0.0.1:${port}\n\n[storage]\nfilesystem_folder = ${storage}\n\n`
    + `[auth]\ntype = htpasswd\nhtpasswd_filename = ${users}\nhtpasswd_encryption = plain\ndelay = 0\n\n${headers}`
    + "[logging]\nlevel = info\n");
  const command = process.env.RADICALE_PYTHON || process.env.RADICALE_BIN || "radicale";
  const prefix = process.env.RADICALE_PYTHON ? ["-m", "radicale"] : [];
  const child = spawn(command, [...prefix, "--config", config], {
    cwd: dir, env: { ...process.env, PYTHONUNBUFFERED: "1" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (chunk) => { log += chunk.toString(); });
  child.stderr.on("data", (chunk) => { log += chunk.toString(); });
  await waitPort(port, child);
  const kill = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGTERM");
    await Promise.race([exited, sleep(2000)]);
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await Promise.race([exited, sleep(1000)]); }
  };
  return { origin: `http://localhost:${port}`, seedOrigin: `http://127.0.0.1:${port}`, storage, log: () => log, kill };
}
function parseLog(text) {
  const requests = [];
  const responses = [];
  const actions = "OPTIONS|PROPFIND|REPORT|PUT|GET|MKCALENDAR|DELETE|MKCOL";
  const prefix = "\\[(?:INFO|NOTICE|WARNING|ERROR|DEBUG|TRACE)\\]";
  for (const line of String(text).split(/\r?\n/)) {
    let match = line.match(new RegExp(`${prefix} (${actions}) request for '([^']*)'`));
    if (match) { requests.push({ method: match[1], path: match[2] }); continue; }
    match = line.match(new RegExp(`${prefix} (${actions}) response status for '([^']*)'.*: (\\d{3}) `));
    if (match) responses.push({ method: match[1], path: match[2], status: Number(match[3]) });
  }
  return { requests, responses };
}
function snapshotDir(root) {
  const files = {};
  for (const entry of fs.readdirSync(root, { withFileTypes: true, recursive: true })) {
    const full = path.join(entry.parentPath ?? root, entry.name);
    if (!entry.isDirectory()) files[path.relative(root, full)] = fs.readFileSync(full).toString("base64");
  }
  return files;
}
async function seed(url, method, body, headers = {}) {
  const response = await fetch(url, { method, headers: { Authorization: AUTH_VALUE, ...headers }, body });
  return { status: response.status, etag: response.headers.get("etag"), text: await response.text() };
}
const mkcalendar = (name, comp) => `<?xml version="1.0"?><C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><D:displayname>${name}</D:displayname><C:supported-calendar-component-set><C:comp name="${comp}"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>`;

async function testReal(page, context, app, exact, noCors) {
  const tasks = `${exact.seedOrigin}/probe/tasks/`;
  assert.equal((await seed(tasks, "MKCALENDAR", mkcalendar("Tasks", "VTODO"), { "Content-Type": XML_TYPE })).status, 201);
  assert.equal((await seed(`${exact.seedOrigin}/probe/empty/`, "MKCALENDAR", mkcalendar("Empty", "VTODO"), { "Content-Type": XML_TYPE })).status, 201);
  assert.equal((await seed(`${exact.seedOrigin}/probe/events/`, "MKCALENDAR", mkcalendar("Events", "VEVENT"), { "Content-Type": XML_TYPE })).status, 201);
  const fixtures = {
    "task-1.ics": { uid: "lists-task-1", summary: "Buy milk", status: "NEEDS-ACTION", description: "Synthetic unsigned fixture" },
    "task-2.ics": { uid: "lists-task-2", summary: "Send report", status: "IN-PROCESS", description: "Second synthetic fixture" },
  };
  for (const [file, fixture] of Object.entries(fixtures)) {
    const put = await seed(`${tasks}${file}`, "PUT", todo(fixture.uid, [`SUMMARY:${fixture.summary}`, `STATUS:${fixture.status}`, `DESCRIPTION:${fixture.description}`]),
      { "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*" });
    assert.equal(put.status, 201, put.text);
    assert.match(put.etag ?? "", /^"[^"]+"$/);
    fixture.etag = put.etag;
  }
  const eventPut = await seed(`${exact.seedOrigin}/probe/events/event-1.ics`, "PUT",
    ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VEVENT", "UID:event-1",
      "SUMMARY:Event fixture", "DTSTART:20270101T120000Z", "DTEND:20270101T130000Z", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n"),
    { "Content-Type": "text/calendar; charset=utf-8", "If-None-Match": "*" });
  assert.equal(eventPut.status, 201, eventPut.text);

  await sleep(100);
  const storageBefore = snapshotDir(exact.storage);
  const logStart = exact.log().length;
  const appStart = app.requests.length;
  const pageBefore = await snapshotPage(page);
  const discovery = await moduleCall(page, "discoverCaldav", { endpoint: `${exact.origin}/`, username: USER, password: PASSWORD });
  assert.equal(discovery.ok, true, JSON.stringify(discovery));
  assert.deepEqual([discovery.result.principalHref, discovery.result.homeHref], ["/probe/", "/probe/"]);
  assert.deepEqual(discovery.result.vtodoCollections.map((item) => item.href).sort(),
    ["/probe/empty/", "/probe/tasks/"]);
  assert.deepEqual(discovery.result.collections.find((item) => item.href === "/probe/events/").components, ["VEVENT"]);
  const selected = discovery.result.vtodoCollections.find((item) => item.href === "/probe/tasks/");
  assert.ok(selected);
  assert.equal(selected.displayName, "Tasks");
  const report = await moduleCall(page, "readVtodoReport", {
    endpoint: `${exact.origin}/`, collection: selected.href, username: USER, password: PASSWORD,
  });
  assert.equal(report.ok, true, JSON.stringify(report));
  assert.deepEqual([report.result.items.length, report.result.skippedCount], [2, 0]);
  for (const item of report.result.items) {
    const fixture = fixtures[item.href.split("/").pop()];
    assert.equal(item.etag, fixture.etag);
    assert.match(item.calendarData, /BEGIN:VTODO/);
    assert.deepEqual(item.preview, { uid: fixture.uid, summary: fixture.summary, description: fixture.description, status: fixture.status });
  }
  const inventory = await moduleCall(page, "readVtodoReport", {
    endpoint: `${exact.origin}/`, collection: selected.href, username: USER, password: PASSWORD, mode: "inventory",
  });
  assert.equal(inventory.ok, true, JSON.stringify(inventory));
  assert.deepEqual([inventory.result.strict, inventory.result.empty, inventory.result.items.length,
    inventory.result.skippedCount], [true, false, 2, 0]);
  for (const item of inventory.result.items) {
    const fixture = fixtures[item.href.split("/").pop()];
    assert.deepEqual([item.status, item.etag, item.supported], [200, fixture.etag, true]);
    assert.match(item.calendarData, /BEGIN:VTODO/);
    assert.deepEqual(item.preview, { uid: fixture.uid, summary: fixture.summary, description: fixture.description, status: fixture.status });
  }
  const emptyInventory = await moduleCall(page, "readVtodoReport", {
    endpoint: `${exact.origin}/`, collection: "/probe/empty/", username: USER, password: PASSWORD, mode: "inventory",
  });
  assert.equal(emptyInventory.ok, true, JSON.stringify(emptyInventory));
  assert.deepEqual([emptyInventory.result.strict, emptyInventory.result.empty,
    emptyInventory.result.items.length, emptyInventory.result.skippedCount], [true, true, 0, 0]);
  const serialized = JSON.stringify([report.result, inventory.result, emptyInventory.result]);
  assert.equal(serialized.includes(PASSWORD) || serialized.includes(AUTH_VALUE.slice(6)), false);
  assert.deepEqual(await snapshotPage(page), pageBefore);
  assert.deepEqual(await context.cookies(), []);
  assert.deepEqual(snapshotDir(exact.storage), storageBefore);
  assert.equal(app.requests.length, appStart);
  const traffic = parseLog(exact.log().slice(logStart));
  assert.equal(traffic.requests.some((item) => ["PUT", "GET", "DELETE", "MKCALENDAR", "MKCOL"].includes(item.method)), false);
  assert.ok(traffic.requests.some((item) => item.method === "REPORT" && item.path === "/probe/tasks/"));
  assert.ok(traffic.requests.some((item) => item.method === "REPORT" && item.path === "/probe/empty/"));
  assert.ok(traffic.responses.every((item) => (item.method === "OPTIONS" ? item.status === 200 : item.status === 207)));

  const wrongStart = exact.log().length;
  await sleep(50);
  expectError(await moduleCall(page, "discoverCaldav", { endpoint: `${exact.origin}/`, username: USER, password: "wrong" }), "unauthorized", { status: 401 });
  assert.ok(parseLog(exact.log().slice(wrongStart)).responses.some((item) => item.method === "PROPFIND" && item.status === 401));

  const noCorsStart = noCors.log().length;
  const noCorsApp = app.requests.length;
  await sleep(50);
  expectError(await moduleCall(page, "discoverCaldav", { endpoint: `${noCors.origin}/`, username: USER, password: PASSWORD }), "network-or-cors", { causeName: "TypeError" });
  assert.equal(app.requests.length, noCorsApp);
  const blocked = parseLog(noCors.log().slice(noCorsStart));
  assert.ok(blocked.requests.some((item) => item.method === "OPTIONS"));
  assert.equal(blocked.requests.some((item) => ["PROPFIND", "REPORT"].includes(item.method)), false);
  assert.deepEqual(snapshotDir(exact.storage), storageBefore);
  console.log("PASS real Chromium/Radicale exact-CORS discovery/REPORT, 401 distinction, no-CORS control, no proxy/mutation");
}

async function testRealWrites(page, context, app, exact) {
  const endpoint = `${exact.origin}/`;
  const collection = "/probe/tasks/";
  const target = "/probe/tasks/write-1.ics";
  const auth = { username: USER, password: PASSWORD };
  const pageBefore = await snapshotPage(page);
  const appStart = app.requests.length;
  await sleep(100);
  const logStart = exact.log().length;

  const created = await moduleCall(page, "putVtodo", {
    endpoint, collection, href: target, mode: "create", ...auth,
    calendarData: todo("lists-write-1", ["SUMMARY:Created via transport", "STATUS:NEEDS-ACTION", "DESCRIPTION:Create body"]),
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.result.status, 201);
  assert.match(created.result.etag ?? "", /^"[^"]+"$/);
  const etag1 = created.result.etag;
  const createdReport = await moduleCall(page, "readVtodoReport", { endpoint, collection, ...auth });
  assert.equal(createdReport.ok, true, JSON.stringify(createdReport));
  const createdItem = createdReport.result.items.find((item) => item.href === target);
  assert.ok(createdItem);
  assert.equal(createdItem.etag, etag1);
  assert.deepEqual(createdItem.preview,
    { uid: "lists-write-1", summary: "Created via transport", description: "Create body", status: "NEEDS-ACTION" });

  const updated = await moduleCall(page, "putVtodo", {
    endpoint, collection, href: target, mode: "update", etag: etag1, ...auth,
    calendarData: todo("lists-write-1", ["SUMMARY:Winning writer", "STATUS:COMPLETED", "DESCRIPTION:Winner body"]),
  });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(updated.result.status, 204);
  assert.match(updated.result.etag ?? "", /^"[^"]+"$/);
  assert.notEqual(updated.result.etag, etag1);
  const etag2 = updated.result.etag;

  await sleep(100);
  const staleStart = exact.log().length;
  const stale = await moduleCall(page, "putVtodo", {
    endpoint, collection, href: target, mode: "update", etag: etag1, ...auth,
    calendarData: todo("lists-write-1", ["SUMMARY:Stale writer", "STATUS:CANCELLED", "DESCRIPTION:Stale body"]),
  });
  expectError(stale, "conflict", { status: 412 });
  await sleep(100);
  const staleTraffic = parseLog(exact.log().slice(staleStart));
  assert.deepEqual(staleTraffic.requests.filter((item) => item.method === "PUT"), [{ method: "PUT", path: target }]);
  assert.ok(staleTraffic.responses.some((item) => item.method === "PUT" && item.path === target && item.status === 412));
  assert.equal(staleTraffic.requests.some((item) => ["GET", "DELETE"].includes(item.method)), false);

  const afterStale = await moduleCall(page, "readVtodoReport", { endpoint, collection, ...auth });
  assert.equal(afterStale.ok, true, JSON.stringify(afterStale));
  const winnerItem = afterStale.result.items.find((item) => item.href === target);
  assert.ok(winnerItem);
  assert.equal(winnerItem.etag, etag2);
  assert.deepEqual(winnerItem.preview,
    { uid: "lists-write-1", summary: "Winning writer", description: "Winner body", status: "COMPLETED" });
  assert.match(winnerItem.calendarData, /SUMMARY:Winning writer/);
  assert.doesNotMatch(winnerItem.calendarData, /Stale writer/);

  await sleep(100);
  const existingStart = exact.log().length;
  const existing = await moduleCall(page, "putVtodo", {
    endpoint, collection, href: target, mode: "create", ...auth,
    calendarData: todo("lists-write-1", ["SUMMARY:Create overwrite attempt", "STATUS:NEEDS-ACTION"]),
  });
  expectError(existing, "conflict", { status: 412 });
  await sleep(100);
  const existingTraffic = parseLog(exact.log().slice(existingStart));
  assert.deepEqual(existingTraffic.requests.filter((item) => item.method === "PUT"), [{ method: "PUT", path: target }]);
  assert.ok(existingTraffic.responses.some((item) => item.method === "PUT" && item.path === target && item.status === 412));
  assert.equal(existingTraffic.requests.some((item) => ["GET", "DELETE"].includes(item.method)), false);

  await sleep(100);
  const invalidStart = exact.log().length;
  for (const etag of [undefined, null, "", "*", "etag2", `W/${etag2}`, etag2.slice(1, -1), `${etag2} `]) {
    expectError(await moduleCall(page, "putVtodo", {
      endpoint, collection, href: target, mode: "update", etag, ...auth,
      calendarData: todo("lists-write-1", ["SUMMARY:Unconditional attempt"]),
    }), "invalid-etag");
  }
  expectError(await moduleCall(page, "putVtodo", {
    endpoint, collection, href: target, mode: "create", etag: etag2, ...auth,
    calendarData: todo("lists-write-1", ["SUMMARY:Create with etag"]),
  }), "invalid-etag");
  expectError(await moduleCall(page, "putVtodo", {
    endpoint, collection, href: target, mode: "replace", etag: etag2, ...auth,
    calendarData: todo("lists-write-1", ["SUMMARY:Bad mode"]),
  }), "invalid-mode");
  expectError(await moduleCall(page, "putVtodo", {
    endpoint, collection, href: target, mode: "create", calendarData: "", ...auth,
  }), "invalid-ics");
  await sleep(100);
  assert.equal(parseLog(exact.log().slice(invalidStart)).requests.some((item) => ["PUT", "OPTIONS"].includes(item.method)), false);

  await sleep(100);
  const refusedStart = exact.log().length;
  const refused = [
    [`${exact.seedOrigin}/probe/tasks/write-1.ics`, "invalid-href"],
    ["https://evil.invalid/probe/tasks/write-1.ics", "invalid-href"],
    ["/probe/tasks/", "invalid-target"],
    ["/probe/tasks/sub/write-1.ics", "invalid-target"],
    ["/probe/events/event-1.ics", "invalid-target"],
    ["/probe/tasks/../events/event-1.ics", "invalid-target"],
    [`${target}?x=1`, "invalid-target"],
    ["/probe/tasks/%2e%2e", "invalid-target"],
    ["", "invalid-href"],
  ];
  for (const [href, code] of refused) {
    expectError(await moduleCall(page, "putVtodo", {
      endpoint, collection, href, mode: "create", ...auth,
      calendarData: todo("lists-write-1", ["SUMMARY:Refused target"]),
    }), code);
  }
  await sleep(100);
  assert.equal(parseLog(exact.log().slice(refusedStart)).requests.some((item) => ["PUT", "OPTIONS"].includes(item.method)), false);

  const finalReport = await moduleCall(page, "readVtodoReport", { endpoint, collection, ...auth });
  assert.equal(finalReport.ok, true, JSON.stringify(finalReport));
  const finalItem = finalReport.result.items.find((item) => item.href === target);
  assert.ok(finalItem);
  assert.equal(finalItem.etag, etag2);
  assert.deepEqual(finalItem.preview,
    { uid: "lists-write-1", summary: "Winning writer", description: "Winner body", status: "COMPLETED" });
  assert.deepEqual(await snapshotPage(page), pageBefore);
  assert.deepEqual(await context.cookies(), []);
  assert.equal(app.requests.length, appStart);
  const writeTraffic = parseLog(exact.log().slice(logStart));
  assert.equal(writeTraffic.requests.some((item) => ["GET", "DELETE", "MKCALENDAR", "MKCOL"].includes(item.method)), false);
  assert.ok(writeTraffic.requests.every((item) => ["OPTIONS", "PUT", "REPORT"].includes(item.method)));
  assert.deepEqual(writeTraffic.requests.filter((item) => item.method === "PUT").map((item) => item.path),
    [target, target, target, target]);
  assert.deepEqual(writeTraffic.responses.filter((item) => item.method === "PUT").map((item) => item.status),
    [201, 204, 412, 412]);
  console.log("PASS real Chromium/Radicale conditional PUT create/update/412, refused targets, no fallback/storage/proxy");
}

async function main() {
  const app = await startAppServer();
  const origin = `http://localhost:${app.port}`;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "caldav-read-"));
  let exact = null, noCors = null, browser = null;
  try {
    exact = await startRadicale({ dir: path.join(tempDir, "exact"), appOrigin: origin, cors: true });
    noCors = await startRadicale({ dir: path.join(tempDir, "no-cors"), appOrigin: origin, cors: false });
    console.log(`App=${origin} exact=${exact.origin} noCors=${noCors.origin}`);
    browser = await chromium.launch({
      executablePath: chromiumPath, headless: true,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--host-resolver-rules=MAP localhost 127.0.0.1"],
    });
    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`${origin}/`, { waitUntil: "load" });
    await testLocal(page, origin, app.localLog);
    await testReal(page, context, app, exact, noCors);
    await testRealWrites(page, context, app, exact);
    assert.deepEqual(pageErrors, []);
    console.log("ALL CHECKS PASSED");
    await context.close();
  } finally {
    if (browser) await browser.close();
    await Promise.all([exact, noCors].filter(Boolean).map((server) => server.kill()));
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error("TEST FAILED:", error?.stack ?? String(error));
  process.exitCode = 1;
});
