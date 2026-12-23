#!/usr/bin/env node
// Real Chromium-to-Radicale CalDAV/CORS probe. Loopback only; synthetic VTODOs.
// Usage:
//   PLAYWRIGHT_PATH=/path/to/playwright-core CHROMIUM=/path/to/chrome \
//   RADICALE_PYTHON=/path/to/venv/bin/python \
//     node docs/research/offline-web/probe-real-caldav.mjs [--json]
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_PATH || 'playwright-core');
const execFileAsync = promisify(execFile);
const JSON_MODE = process.argv.includes('--json');
const HOST = 'localhost';
const USER = 'probe', PASSWORD = 'probe'; // dummy loopback credentials, test-only
const AUTH = `Basic ${Buffer.from(`${USER}:${PASSWORD}`).toString('base64')}`;
const XML = 'application/xml; charset=utf-8';
const ICS = 'text/calendar; charset=utf-8';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const getHeader = (headers, name) => Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name)?.[1] ?? null;
const propHref = (xml, prop) => String(xml).match(new RegExp(
  `<(?:[A-Za-z0-9-]+:)?${prop}[^>]*>[\\s\\S]*?<(?:[A-Za-z0-9-]+:)?href[^>]*>([^<]+)<\\/(?:[A-Za-z0-9-]+:)?href>`, 'i',
))?.[1] ?? null;
const propfind = (props) => `<?xml version="1.0"?><D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop>${props}</D:prop></D:propfind>`;
const ROOT_PROPFIND = propfind('<D:current-user-principal/><D:resourcetype/><D:principal-URL/>');
const PRINCIPAL_PROPFIND = propfind('<D:resourcetype/><D:displayname/><C:calendar-home-set/><D:principal-URL/>');
const COLLECTION_PROPFIND = propfind('<D:resourcetype/><D:displayname/><C:supported-calendar-component-set/><D:supported-report-set/><D:getetag/>');
const MKCALENDAR = '<?xml version="1.0"?><C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:set><D:prop><D:displayname>Tasks</D:displayname><C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>';
const REPORT = '<?xml version="1.0"?><C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/><C:calendar-data/></D:prop><C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VTODO"/></C:comp-filter></C:filter></C:calendar-query>';
const ics = ({ uid, summary, status, due, description, categories }) => [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//lists-offline-web probe-real-caldav//EN', 'BEGIN:VTODO',
  `UID:${uid}`, 'DTSTAMP:20260101T000000Z', `SUMMARY:${summary}`, `STATUS:${status}`,
  ...(due ? [`DUE:${due}`] : []), ...(description ? [`DESCRIPTION:${description}`] : []), ...(categories ? [`CATEGORIES:${categories}`] : []),
  'END:VTODO', 'END:VCALENDAR', '',
].join('\r\n');
const fixtures = {
  task1: { file: 'task-1.ics', uid: 'lists-probe-task-1', summary: 'Buy milk', status: 'NEEDS-ACTION', due: '20270101T120000Z', description: 'Synthetic fixture task for CalDAV probe', categories: 'errands' },
  task2: { file: 'task-2.ics', uid: 'lists-probe-task-2', summary: 'Send report', status: 'IN-PROCESS', due: '20270102T120000Z', description: 'Second synthetic fixture task', categories: 'work' },
};
async function radicaleVersion() {
  const command = process.env.RADICALE_BIN || process.env.RADICALE_PYTHON;
  if (!command) throw new Error('Set RADICALE_PYTHON or RADICALE_BIN');
  const { stdout, stderr } = await execFileAsync(command, [...(process.env.RADICALE_BIN ? [] : ['-m', 'radicale']), '--version']);
  return `${stdout}\n${stderr}`.match(/\b(\d+\.\d+\.\d+)\b/)?.[1] ?? 'unknown';
}
const listen = (server) => new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
async function freePort() {
  const server = net.createServer(), port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function waitPort(port, child) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('Radicale exited during startup');
    try { await fetch(`http://127.0.0.1:${port}/`); return; } catch { await sleep(80); }
  }
  throw new Error(`Radicale did not listen on port ${port}`);
}
async function appServer() {
  const html = '<!doctype html><meta charset="utf-8"><title>probe-real-caldav app origin</title><h1>probe-real-caldav app origin</h1>';
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') return res.writeHead(204).end();
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html);
  });
  return { server, origin: `http://${HOST}:${await listen(server)}` };
}
function parseLog(text) {
  const levels = '(?:INFO|NOTICE|WARNING|ERROR|DEBUG|TRACE)', body = String(text);
  const requests = [...body.matchAll(new RegExp(`\\[${levels}\\] (\\w+) request for '([^']*)'`, 'g'))].map((m) => ({ method: m[1], path: m[2] }));
  const responses = [...body.matchAll(new RegExp(`\\[${levels}\\] (\\w+) response status for '([^']*)'.*: (\\d{3}) (.*)$`, 'gm'))].map((m) => ({ method: m[1], path: m[2], status: Number(m[3]), text: m[4] }));
  return { requests, responses };
}
async function startRadicale(dir, appOrigin, cors) {
  const port = await freePort(), storage = path.join(dir, 'storage'), users = path.join(dir, 'users');
  fs.mkdirSync(storage, { recursive: true });
  fs.writeFileSync(users, `${USER}:${PASSWORD}\n`);
  const lines = ['[server]', `hosts = 127.0.0.1:${port}`, '', '[storage]', `filesystem_folder = ${storage}`, '',
    '[auth]', 'type = htpasswd', `htpasswd_filename = ${users}`, 'htpasswd_encryption = plain', 'delay = 0', ''];
  if (cors) lines.push(
    '[headers]', `Access-Control-Allow-Origin = ${appOrigin}`,
    'Access-Control-Allow-Methods = OPTIONS, PROPFIND, REPORT, PUT, GET, DELETE, MKCALENDAR',
    'Access-Control-Allow-Headers = Authorization, Depth, Content-Type, If-Match, If-None-Match',
    'Access-Control-Expose-Headers = DAV, ETag, Location, WWW-Authenticate', '',
  );
  lines.push('[logging]', 'level = info', '');
  const config = lines.join('\n');
  fs.writeFileSync(path.join(dir, 'config'), config);
  const command = process.env.RADICALE_BIN || process.env.RADICALE_PYTHON;
  const prefix = process.env.RADICALE_BIN ? [] : ['-m', 'radicale'];
  const child = spawn(command, [...prefix, '--config', path.join(dir, 'config')], {
    cwd: dir, env: { ...process.env, PYTHONUNBUFFERED: '1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });
  await waitPort(port, child);
  const kill = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM'); await Promise.race([exited, sleep(2000)]);
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await Promise.race([exited, sleep(1000)]); }
  };
  return { origin: `http://${HOST}:${port}`, log: () => log, config, kill };
}
async function fetchFromPage(page, options) {
  return page.evaluate(async (args) => {
    try {
      const response = await fetch(args.url, { method: args.method || 'GET', headers: args.headers || {}, body: args.body, credentials: 'omit', cache: 'no-store' });
      const headers = {};
      for (const name of ['etag', 'dav', 'www-authenticate', 'location', 'content-type']) headers[name] = response.headers.get(name);
      return { ok: true, status: response.status, headers, body: await response.text() };
    } catch (error) { return { ok: false, error: { name: error && error.name, message: error && error.message } }; }
  }, options);
}
function parseReportInPage(page, xmlText) {
  return page.evaluate((xml) => {
    const parseIcs = (text) => {
      const unfolded = [];
      for (const line of String(text).split(/\r?\n/)) {
        if ((line.startsWith(' ') || line.startsWith('\t')) && unfolded.length) unfolded[unfolded.length - 1] += line.slice(1);
        else unfolded.push(line);
      }
      const begin = unfolded.indexOf('BEGIN:VTODO'), end = unfolded.findIndex((line, index) => index > begin && line === 'END:VTODO');
      const fields = {};
      if (begin < 0 || end < 0) return { valid: false, fields };
      for (const line of unfolded.slice(begin + 1, end)) {
        const colon = line.indexOf(':');
        if (colon > 0) fields[line.slice(0, colon).split(';')[0].toUpperCase()] = line.slice(colon + 1);
      }
      return { valid: true, fields };
    };
    const doc = new DOMParser().parseFromString(xml, 'application/xml'), parseError = doc.querySelector('parsererror');
    if (parseError) return { error: parseError.textContent, responses: [] };
    const responses = [...doc.getElementsByTagNameNS('DAV:', 'response')].map((response) => {
      const href = response.getElementsByTagNameNS('DAV:', 'href')[0]?.textContent ?? null;
      const etag = response.getElementsByTagNameNS('DAV:', 'getetag')[0]?.textContent ?? null;
      const calendarData = response.getElementsByTagNameNS('urn:ietf:params:xml:ns:caldav', 'calendar-data')[0]?.textContent ?? null;
      return { href, etag, calendarData, todo: calendarData ? parseIcs(calendarData) : null };
    });
    return { responses };
  }, xmlText);
}
async function externalCurlPut({ url, etag, body, headerFile, bodyFile }) {
  fs.writeFileSync(bodyFile, body);
  const args = [
    '-sS', '-D', headerFile, '-o', path.join(path.dirname(headerFile), 'curl-output.txt'), '-w', '%{http_code}',
    '-u', `${USER}:${PASSWORD}`, '-X', 'PUT', url,
    '-H', `Content-Type: ${ICS}`, '-H', `If-Match: ${etag}`, '--data-binary', `@${bodyFile}`,
  ];
  const { stdout } = await execFileAsync('curl', args), headers = fs.readFileSync(headerFile, 'utf8');
  const line = headers.split(/\r?\n/).find((item) => /^etag:/i.test(item));
  return { status: Number(stdout.trim()), etag: line ? line.slice(line.indexOf(':') + 1).trim() : null };
}
async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-real-caldav-')), app = await appServer();
  let exact, missing, browser;
  try {
    const version = await radicaleVersion();
    missing = await startRadicale(path.join(tempDir, 'missing'), app.origin, false);
    exact = await startRadicale(path.join(tempDir, 'exact'), app.origin, true);
    browser = await chromium.launch({
      executablePath: process.env.CHROMIUM || process.env.CHROME_PATH || chromium.executablePath(),
      headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const page = await browser.newPage();
    const browserLogs = [], traffic = [];
    page.on('console', (message) => browserLogs.push(message.text()));
    page.on('response', (response) => {
      const request = response.request(), h = response.headers(), rh = request.headers();
      traffic.push({
        method: request.method(), url: request.url(), authorizationPresent: Boolean(getHeader(rh, 'authorization')),
        status: response.status(), headers: {
          allowOrigin: getHeader(h, 'access-control-allow-origin'), allowMethods: getHeader(h, 'access-control-allow-methods'),
          allowHeaders: getHeader(h, 'access-control-allow-headers'), exposeHeaders: getHeader(h, 'access-control-expose-headers'),
          dav: getHeader(h, 'dav'), etag: getHeader(h, 'etag'),
        },
      });
    });
    await page.goto(`${app.origin}/`, { waitUntil: 'load' });
    const results = [], shared = {};
    const test = async (id, description, run) => {
      const starts = { exact: exact.log().length, missing: missing.log().length, traffic: traffic.length, logs: browserLogs.length };
      const trafficSince = () => traffic.slice(starts.traffic).filter((item) => item.url.startsWith(exact.origin) || item.url.startsWith(missing.origin));
      const logSince = () => ({ exact: parseLog(exact.log().slice(starts.exact)), missing: parseLog(missing.log().slice(starts.missing)) });
      const checks = [];
      try {
        await run({
          check: (name, pass, actual) => checks.push({ name, pass: Boolean(pass), actual: actual === undefined ? null : actual }),
          f: (args) => fetchFromPage(page, args), parseReport: (xml) => parseReportInPage(page, xml),
          network: trafficSince, server: logSince, browserLogs: () => browserLogs.slice(starts.logs),
        });
      } catch (error) { checks.push({ name: 'harness completed', pass: false, actual: error?.message ?? String(error) }); }
      results.push({ id, description, ok: checks.length > 0 && checks.every((item) => item.pass), checks, serverTraffic: logSince(), browserTraffic: trafficSince(), browserLogs: browserLogs.slice(starts.logs) });
    };
    await test('cors-missing-blocked', 'Without configured CORS headers Chromium blocks authenticated PROPFIND at preflight and Radicale never sees PROPFIND', async ({ check, f, server, browserLogs }) => {
      const r = await f({ url: `${missing.origin}/`, method: 'PROPFIND', headers: { Authorization: AUTH, Depth: '0', 'Content-Type': XML }, body: ROOT_PROPFIND });
      const requests = server().missing.requests;
      check('fetch rejected with TypeError', !r.ok && r.error?.name === 'TypeError', r);
      check('Radicale saw OPTIONS but no PROPFIND', requests.some((item) => item.method === 'OPTIONS') && !requests.some((item) => item.method === 'PROPFIND'), requests);
      check('browser logged CORS preflight block', browserLogs().some((text) => /blocked by CORS policy/i.test(text)), browserLogs());
    });
    await test('cors-missing-simple-get', 'Without CORS a simple unauthenticated GET reaches Radicale 401 but Chromium hides the response', async ({ check, f, server }) => {
      const r = await f({ url: `${missing.origin}/probe/`, method: 'GET' }), traffic = server().missing;
      check('fetch rejected with TypeError', !r.ok && r.error?.name === 'TypeError', r);
      check('Radicale saw GET and answered 401', traffic.requests.some((item) => item.method === 'GET' && item.path === '/probe/') && traffic.responses.some((item) => item.method === 'GET' && item.status === 401), traffic);
    });
    await test('cors-exact-discovery', 'With exact-origin CORS Chromium reads Radicale principal and calendar-home-set', async ({ check, f, network, server }) => {
      const rootUrl = `${exact.origin}/`;
      const root = await f({ url: rootUrl, method: 'PROPFIND', headers: { Authorization: AUTH, Depth: '0', 'Content-Type': XML }, body: ROOT_PROPFIND });
      const principal = propHref(root.body, 'current-user-principal');
      const homeResp = await f({ url: `${exact.origin}/probe/`, method: 'PROPFIND', headers: { Authorization: AUTH, Depth: '0', 'Content-Type': XML }, body: PRINCIPAL_PROPFIND });
      const home = propHref(homeResp.body, 'calendar-home-set');
      const actual = network().find((item) => item.method === 'PROPFIND' && item.url === rootUrl), requests = server().exact.requests;
      check('root PROPFIND 207 readable with DAV and principal /probe/', root.ok && root.status === 207 && /calendar-access/.test(root.headers.dav ?? '') && principal === '/probe/', { status: root.status, dav: root.headers.dav, principal });
      check('actual response carried dummy auth and exposed ETag/DAV', actual?.status === 207 && actual.authorizationPresent && /etag/i.test(actual.headers.exposeHeaders ?? '') && /dav/i.test(actual.headers.exposeHeaders ?? ''), actual);
      check('principal PROPFIND 207 readable with calendar-home-set /probe/', homeResp.ok && homeResp.status === 207 && home === '/probe/' && /<(?:[A-Za-z0-9-]+:)?principal\b/.test(homeResp.body), { status: homeResp.status, home });
      check('Radicale received both authenticated PROPFINDs directly', requests.some((item) => item.method === 'PROPFIND' && item.path === '/') && requests.some((item) => item.method === 'PROPFIND' && item.path === '/probe/'), requests);
    });
    await test('collection-vtodo', 'Chromium creates a task calendar and discovers VTODO support, reports and the collection', async ({ check, f }) => {
      const url = `${exact.origin}/probe/tasks/`;
      const create = await f({ url, method: 'MKCALENDAR', headers: { Authorization: AUTH, 'Content-Type': XML }, body: MKCALENDAR });
      const prop = await f({ url, method: 'PROPFIND', headers: { Authorization: AUTH, Depth: '0', 'Content-Type': XML }, body: COLLECTION_PROPFIND });
      const list = await f({ url: `${exact.origin}/probe/`, method: 'PROPFIND', headers: { Authorization: AUTH, Depth: '1', 'Content-Type': XML }, body: propfind('<D:resourcetype/>') });
      check('MKCALENDAR returned readable 201', create.ok && create.status === 201, create);
      check('collection shows calendar resourcetype, VTODO, calendar-query and sync-collection', prop.ok && prop.status === 207 && /<(?:[A-Za-z0-9-]+:)?calendar[\s/>]/.test(prop.body) && /<(?:[A-Za-z0-9-]+:)?comp[^>]*name="VTODO"/.test(prop.body) && /calendar-query/.test(prop.body) && /sync-collection/.test(prop.body), { status: prop.status, body: prop.body });
      check('home Depth: 1 listing exposes /probe/tasks/', list.ok && list.status === 207 && list.body.includes('/probe/tasks/'), { status: list.status });
    });
    await test('fixture-create-report-parse', 'Chromium creates two synthetic VTODO fixtures, then REPORTs and parses them in-page', async ({ check, f, parseReport }) => {
      const created = [];
      for (const fixture of [fixtures.task1, fixtures.task2]) {
        const put = await f({ url: `${exact.origin}/probe/tasks/${fixture.file}`, method: 'PUT', headers: { Authorization: AUTH, 'Content-Type': ICS, 'If-None-Match': '*' }, body: ics(fixture) });
        created.push({ fixture, put });
      }
      check('both fixture PUTs returned 201 with readable quoted ETags', created.every(({ put }) => put.ok && put.status === 201 && /^"[^"]+"$/.test(put.headers.etag ?? '')), created);
      shared.task1Etag = created[0].put.headers.etag; shared.task2Etag = created[1].put.headers.etag; shared.etagAfterEdit = shared.task1Etag;
      const reportResp = await f({ url: `${exact.origin}/probe/tasks/`, method: 'REPORT', headers: { Authorization: AUTH, Depth: '1', 'Content-Type': XML }, body: REPORT });
      const parsed = await parseReport(reportResp.body), byUid = new Map((parsed.responses ?? []).map((item) => [item.todo?.fields?.UID ?? null, item]));
      const fieldsOk = [fixtures.task1, fixtures.task2].every((fixture) => {
        const item = byUid.get(fixture.uid), fields = item?.todo?.fields ?? {};
        return item?.href === `/probe/tasks/${fixture.file}` && item?.todo?.valid && fields.SUMMARY === fixture.summary
          && fields.STATUS === fixture.status && fields.DUE === fixture.due && fields.DESCRIPTION === fixture.description
          && fields.CATEGORIES === fixture.categories;
      });
      check('REPORT returned readable 207 and browser DOMParser found both fixtures', reportResp.ok && reportResp.status === 207 && parsed.responses?.length === 2, { status: reportResp.status, parsed });
      check('parsed VTODO fields and ETags match fixtures', fieldsOk && byUid.get(fixtures.task1.uid)?.etag === shared.task1Etag && byUid.get(fixtures.task2.uid)?.etag === shared.task2Etag, { parsed });
    });
    await test('conditional-edit', 'Chromium conditional PUT with If-Match updates a fixture and returns a changed exposed ETag', async ({ check, f }) => {
      const url = `${exact.origin}/probe/tasks/${fixtures.task1.file}`, oldEtag = shared.task1Etag;
      const put = await f({ url, method: 'PUT', headers: { Authorization: AUTH, 'Content-Type': ICS, 'If-Match': oldEtag }, body: ics({ ...fixtures.task1, summary: 'Buy milk (edited in Chromium)', status: 'COMPLETED' }) });
      check('If-Match PUT returned readable 204 with changed quoted ETag', put.ok && put.status === 204 && /^"[^"]+"$/.test(put.headers.etag ?? '') && put.headers.etag !== oldEtag, put);
      shared.etagAfterEdit = put.headers.etag;
      const get = await f({ url, method: 'GET', headers: { Authorization: AUTH } });
      check('GET verifies edited body/status and new ETag', get.ok && get.status === 200 && get.body.includes('SUMMARY:Buy milk (edited in Chromium)') && get.body.includes('STATUS:COMPLETED') && get.headers.etag === shared.etagAfterEdit, { status: get.status, etag: get.headers.etag });
    });
    await test('stale-etag-external-writer', 'After an external curl writer updates the task, Chromium stale If-Match gets readable 412 and the external content is preserved', async ({ check, f, network, server }) => {
      const url = `${exact.origin}/probe/tasks/${fixtures.task1.file}`;
      const curl = await externalCurlPut({ url, etag: shared.etagAfterEdit, body: ics({ ...fixtures.task1, summary: 'External writer via curl', status: 'NEEDS-ACTION' }), headerFile: path.join(tempDir, 'curl-headers.txt'), bodyFile: path.join(tempDir, 'curl-body.ics') });
      check('external curl writer updated with If-Match and got 204 plus new quoted ETag', curl.status === 204 && /^"[^"]+"$/.test(curl.etag ?? '') && curl.etag !== shared.etagAfterEdit, curl);
      shared.etagAfterExternal = curl.etag;
      const stale = await f({ url, method: 'PUT', headers: { Authorization: AUTH, 'Content-Type': ICS, 'If-Match': shared.etagAfterEdit }, body: ics({ ...fixtures.task1, summary: 'Stale Chromium overwrite', status: 'COMPLETED' }) });
      const staleNet = network().find((item) => item.method === 'PUT' && item.url === url && item.status === 412), traffic = server().exact;
      check('browser stale If-Match got readable 412 with Precondition failed and no ETag', stale.ok && stale.status === 412 && /precondition failed/i.test(stale.body) && stale.headers.etag === null, stale);
      check('412 carried exact-origin CORS; server saw external and browser PUTs', staleNet?.headers.allowOrigin === app.origin && traffic.requests.filter((item) => item.method === 'PUT' && item.path === '/probe/tasks/task-1.ics').length >= 2 && traffic.responses.some((item) => item.method === 'PUT' && item.status === 412), { staleNet, traffic });
      const after = await f({ url, method: 'GET', headers: { Authorization: AUTH } });
      check('GET after 412 shows external writer content and ETag, not stale body', after.ok && after.status === 200 && after.body.includes('SUMMARY:External writer via curl') && after.body.includes('STATUS:NEEDS-ACTION') && !after.body.includes('Stale Chromium overwrite') && after.headers.etag === shared.etagAfterExternal, { status: after.status, etag: after.headers.etag });
    });
    const passed = results.filter((item) => item.ok).length;
    const output = {
      browser: { product: `Chrome/${browser.version()}`, userAgent: await page.evaluate(() => navigator.userAgent) },
      harness: { node: process.version, platform: process.platform, arch: process.arch },
      radicale: { version }, origins: { app: app.origin, exactCors: exact.origin, missingCors: missing.origin },
      config: { exactCorsHeaders: exact.config }, summary: { total: results.length, passed, failed: results.length - passed }, tests: results,
    };
    if (JSON_MODE) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    else {
      console.log(`Browser: ${output.browser.product}\nRadicale: ${version} (loopback only, dummy credentials)\nOrigins: app=${app.origin} exactCors=${exact.origin} missingCors=${missing.origin}`);
      for (const item of results) { console.log(`${item.ok ? 'PASS' : 'FAIL'} ${item.id}: ${item.description}`); if (!item.ok) for (const check of item.checks.filter((entry) => !entry.pass)) console.log(`  - ${check.name}: ${JSON.stringify(check.actual)}`); }
      const corsLog = results.flatMap((item) => item.browserLogs).find((text) => /CORS/i.test(text));
      console.log(`Result: ${passed}/${results.length} tests passed${corsLog ? `\nBrowser CORS log: ${corsLog.split('\n')[0]}` : ''}`);
    }
    if (passed !== results.length) process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
    await Promise.all([exact, missing].filter(Boolean).map((server) => server.kill()));
    await new Promise((resolve) => app.server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
main().catch((error) => {
  console.error(error?.stack ?? String(error));
  process.exitCode = 1;
});
