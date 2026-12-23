#!/usr/bin/env node
// Standalone Chromium CDP probe for cross-origin DAV/CORS, fixture endpoints only.
// Usage: CHROME_PATH=/path/to/chrome node docs/research/offline-web/probe-dav.mjs [--json]
import http from 'node:http'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import { spawn } from 'node:child_process';
const JSON_MODE = process.argv.includes('--json'), HOST = 'localhost', DAV = '/dav/calendars/alice/tasks/', AUTH = '/dav-auth/calendars/alice/private/';
const NO_CORS = '/no-cors/calendars/alice/tasks/', NO_CORS_AUTH = '/dav-auth-no-cors/calendars/alice/private/', ICS = 'text/calendar; charset=utf-8';
const E1 = '"fixture-1"', AUTH_VALUE = 'Basic Zml4dHVyZTpmaXh0dXJl'; // fixture:fixture, test-only
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const esc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const ics = (uid, summary) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', `UID:${uid}`, `SUMMARY:${summary}`, 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n');
const lower = (value) => String(value ?? '').toLowerCase(), find = (list, predicate) => list.find(predicate);

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (root && fs.existsSync(root)) for (const dir of fs.readdirSync(root).filter((name) => name.startsWith('chromium-')).sort().reverse()) {
    for (const rel of ['chrome-linux64/chrome', 'chrome-linux/chrome', 'chrome']) {
      const candidate = path.join(root, dir, rel); if (fs.existsSync(candidate)) return candidate;
    }
  }
  for (const candidate of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) if (fs.existsSync(candidate)) return candidate;
  throw new Error('Set CHROME_PATH or PLAYWRIGHT_BROWSERS_PATH to a Chromium binary');
}

const listen = (server) => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(server.address().port)); });

async function appServer() {
  const html = '<!doctype html><meta charset="utf-8"><title>probe-dav</title><h1>probe-dav app origin</h1>';
  const server = http.createServer((req, res) => { if (req.url === '/favicon.ico') return res.writeHead(204).end(); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html); });
  return { server, origin: `http://${HOST}:${await listen(server)}` };
}

async function davServer(appOrigin) {
  const log = [], tasks = new Map([['task-1.ics', { body: ics('task-1', 'Seed task'), etag: E1 }]]); let seq = 1;
  const xml = (p, sync = false) => `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${[...tasks].map(([n, t]) => `<d:response><d:href>${esc(p + n)}</d:href><d:propstat><d:prop><d:getetag>${esc(t.etag)}</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`).join('')}${sync ? '<d:sync-token>http://fixture.invalid/sync/1</d:sync-token>' : ''}</d:multistatus>`;
  const record = (req, res) => {
    const entry = { method: req.method, path: req.url, status: null, origin: req.headers.origin ?? null, acrm: req.headers['access-control-request-method'] ?? null, acrh: req.headers['access-control-request-headers'] ?? null, authorizationPresent: Boolean(req.headers.authorization), bodyBytes: 0, response: null };
    log.push(entry);
    res.on('finish', () => { entry.status = res.statusCode; entry.response = { allowOrigin: res.getHeader('access-control-allow-origin') ?? null, allowMethods: res.getHeader('access-control-allow-methods') ?? null, allowHeaders: res.getHeader('access-control-allow-headers') ?? null, exposeHeaders: res.getHeader('access-control-expose-headers') ?? null }; });
    return entry;
  };
  const cors = (req, res) => { if (req.headers.origin !== appOrigin) return; res.setHeader('Access-Control-Allow-Origin', appOrigin); res.setHeader('Vary', 'Origin'); res.setHeader('Access-Control-Expose-Headers', 'DAV, ETag, Location, WWW-Authenticate'); };
  const send = (res, status, body = '', headers = {}) => res.writeHead(status, { 'Cache-Control': 'no-store', ...headers }).end(body);
  const sendXml = (res, body) => send(res, 207, body, { 'Content-Type': 'application/xml; charset=utf-8', DAV: '1, calendar-access' });
  const send401 = (res) => send(res, 401, 'Unauthorized\n', { 'Content-Type': 'text/plain; charset=utf-8', 'WWW-Authenticate': 'Basic realm="lists-dav-fixture"' });
  const send412 = (res, etag) => send(res, 412, 'Precondition Failed\n', { 'Content-Type': 'text/plain; charset=utf-8', ...(etag ? { ETag: etag } : {}) });
  async function handle(req, res) {
    const entry = record(req, res), p = new URL(req.url, 'http://fixture.invalid').pathname, corsOn = p.startsWith('/dav/') || p.startsWith('/dav-auth/');
    if (req.method === 'OPTIONS') {
      if (corsOn) { cors(req, res); res.setHeader('Access-Control-Allow-Methods', 'PROPFIND, REPORT, PUT, GET, OPTIONS'); res.setHeader('Access-Control-Allow-Headers', 'Depth, Content-Type, Destination, If-Match, If-None-Match, Authorization'); res.setHeader('Access-Control-Max-Age', '0'); }
      return send(res, 204);
    }
    const body = req.method === 'PUT' || req.method === 'REPORT' ? await new Promise((resolve, reject) => { const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject); }) : Buffer.alloc(0);
    entry.bodyBytes = body.length; if (corsOn) cors(req, res);
    if (p === NO_CORS || p === NO_CORS.slice(0, -1)) return req.method === 'PROPFIND' ? sendXml(res, xml(NO_CORS)) : send(res, 405, 'Method Not Allowed\n');
    if (p.startsWith(NO_CORS)) { const task = tasks.get(decodeURIComponent(p.slice(NO_CORS.length))); return req.method === 'GET' && task ? send(res, 200, task.body, { 'Content-Type': ICS, ETag: task.etag }) : send(res, 404, 'Not Found\n'); }
    if (p.startsWith(NO_CORS_AUTH)) return send401(res);
    if (p.startsWith('/dav-auth/')) {
      if (req.headers.authorization !== AUTH_VALUE) return send401(res);
      if (req.method === 'PROPFIND' && p === AUTH) return sendXml(res, `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${esc(AUTH)}</d:href><d:propstat><d:prop><d:displayname>Private fixture</d:displayname></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
      return send(res, 404, 'Not Found\n');
    }
    if (!p.startsWith('/dav/')) return send(res, 404, 'Not Found\n');
    if (p === DAV) { if (req.method === 'PROPFIND') return sendXml(res, xml(DAV)); if (req.method === 'REPORT') return sendXml(res, xml(DAV, true)); return send(res, 405, 'Method Not Allowed\n'); }
    if (!p.startsWith(DAV)) return send(res, 404, 'Not Found\n');
    const name = decodeURIComponent(p.slice(DAV.length)); if (!name || name.includes('/')) return send(res, 404, 'Not Found\n');
    const old = tasks.get(name);
    if (req.method === 'GET') return old ? send(res, 200, old.body, { 'Content-Type': ICS, ETag: old.etag }) : send(res, 404, 'Not Found\n');
    if (req.method !== 'PUT') return send(res, 405, 'Method Not Allowed\n');
    const ifMatch = req.headers['if-match'], ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch === '*') { if (old) return send412(res, old.etag); const task = { body: body.toString(), etag: `"fixture-${++seq}"` }; tasks.set(name, task); return send(res, 201, 'Created\n', { 'Content-Type': 'text/plain; charset=utf-8', ETag: task.etag, Location: p }); }
    if (ifMatch !== undefined && (!old || ifMatch !== old.etag)) return send412(res, old?.etag);
    const task = { body: body.toString(), etag: `"fixture-${++seq}"` }; tasks.set(name, task);
    return old ? send(res, 204, '', { ETag: task.etag }) : send(res, 201, '', { ETag: task.etag });
  }
  const server = http.createServer((req, res) => handle(req, res).catch((error) => { if (!res.headersSent) res.writeHead(500); res.end(error.message); }));
  return { server, origin: `http://${HOST}:${await listen(server)}`, log };
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl), pending = new Map(), handlers = new Map(); let id = 0;
    const send = (method, params = {}) => new Promise((res, rej) => { const n = ++id; pending.set(n, { res, rej, method }); ws.send(JSON.stringify({ id: n, method, params })); });
    const on = (event, fn) => handlers.set(event, [...(handlers.get(event) ?? []), fn]);
    ws.addEventListener('open', () => resolve({ send, on, close: () => ws.close() }));
    ws.addEventListener('error', () => reject(new Error('CDP connection failed')));
    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return; let message; try { message = JSON.parse(event.data); } catch { return; }
      if (message.id) { const call = pending.get(message.id); if (!call) return; pending.delete(message.id); message.error ? call.rej(new Error(`${call.method}: ${message.error.message}`)) : call.res(message.result); }
      else for (const fn of handlers.get(message.method) ?? []) fn(message.params);
    });
  });
}

async function launch(chromePath, profileDir) {
  const child = spawn(chromePath, ['--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, `--host-resolver-rules=MAP ${HOST} 127.0.0.1`, 'about:blank'], { stdio: 'ignore' });
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  const retry = async (fn, tries = 300) => { for (let i = 0; i < tries; i += 1) { if (child.exitCode !== null) throw new Error(`Chromium exited (${child.exitCode})`); try { const value = await fn(); if (value) return value; } catch { /* retry */ } await sleep(50); } throw new Error('Chromium startup timed out'); };
  const port = await retry(() => { const file = path.join(profileDir, 'DevToolsActivePort'); return fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8').split('\n')[0]) || null : null; });
  const version = await retry(async () => { const response = await fetch(`http://127.0.0.1:${port}/json/version`); return response.ok ? response.json() : null; });
  const target = await retry(async () => { const response = await fetch(`http://127.0.0.1:${port}/json/list`); return (await response.json()).find((item) => item.type === 'page') ?? null; });
  const kill = async () => { if (child.exitCode !== null) return; child.kill('SIGTERM'); await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(2000)]); if (child.exitCode === null) child.kill('SIGKILL'); };
  return { version, target, kill };
}

const PAGE_FETCH = `async (a) => {
  try {
    const response = await fetch(a.url, { method: a.method || 'GET', headers: a.headers || {}, body: a.body, credentials: 'omit', cache: 'no-store' });
    const text = await response.text(), headers = {};
    for (const name of ['etag', 'dav', 'www-authenticate', 'location', 'content-type']) headers[name] = response.headers.get(name);
    return { ok: true, status: response.status, headers, body: text };
  } catch (error) { return { ok: false, error: { name: error && error.name, message: error && error.message } }; }
}`;

async function main() {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-dav-')), app = await appServer(), dav = await davServer(app.origin);
  let chrome, cdp;
  try {
    chrome = await launch(findChrome(), profileDir); cdp = await connect(chrome.target.webSocketDebuggerUrl);
    const browserLogs = [];
    cdp.on('Log.entryAdded', ({ entry }) => browserLogs.push({ level: entry.level, source: entry.source, text: entry.text, url: entry.url ?? null }));
    await cdp.send('Runtime.enable'); await cdp.send('Log.enable'); await cdp.send('Page.enable'); await cdp.send('Page.navigate', { url: `${app.origin}/` });
    for (let i = 0; ; i += 1) {
      if (i > 150) throw new Error('App page did not become ready');
      try { const state = await cdp.send('Runtime.evaluate', { expression: 'location.origin + document.readyState', returnByValue: true }); if (state.result?.value === `${app.origin}complete`) break; } catch { /* navigation */ }
      await sleep(50);
    }
    const pageFetch = async (args) => {
      const response = await cdp.send('Runtime.evaluate', { expression: `(${PAGE_FETCH})(${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true });
      if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails));
      return response.result.value;
    };
    const results = [], shared = {};
    const test = async (id, description, fn) => {
      const requestStart = dav.log.length, logStart = browserLogs.length, checks = []; let response = null;
      try { response = await fn({ check: (name, pass, actual) => checks.push({ name, pass: Boolean(pass), actual: actual === undefined ? null : actual }), f: pageFetch, reqs: () => dav.log.slice(requestStart) }); }
      catch (error) { checks.push({ name: 'harness completed', pass: false, actual: error?.message ?? String(error) }); }
      results.push({ id, description, ok: checks.length > 0 && checks.every((item) => item.pass), checks, response, serverRequests: dav.log.slice(requestStart), browserLogs: browserLogs.slice(logStart) });
    };

    await test('positive-propfind', 'Cross-origin PROPFIND with Depth: 1 preflights and returns 207 Multi-Status', async ({ check, f, reqs }) => {
      const r = await f({ url: dav.origin + DAV, method: 'PROPFIND', headers: { Depth: '1' } }), q = reqs(), pre = find(q, (x) => x.method === 'OPTIONS'), act = find(q, (x) => x.method === 'PROPFIND');
      check('207 readable with DAV header and seeded task/ETag', r.ok === true && r.status === 207 && /calendar-access/.test(r.headers.dav ?? '') && r.body.includes('multistatus') && r.body.includes('task-1.ics') && r.body.includes('fixture-1'), r);
      check('preflight 204 allowed exact origin and Depth', pre?.status === 204 && pre.acrm === 'PROPFIND' && pre.response?.allowOrigin === app.origin && lower(pre.acrh).includes('depth'), pre);
      check('actual PROPFIND reached fixture with 207', act?.status === 207 && act.path === DAV, act); return r;
    });

    await test('positive-report', 'Cross-origin CalDAV REPORT sync-collection returns 207 Multi-Status and sync token', async ({ check, f, reqs }) => {
      const body = '<?xml version="1.0"?><d:sync-collection xmlns:d="DAV:"><d:sync-token/><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>';
      const r = await f({ url: dav.origin + DAV, method: 'REPORT', headers: { Depth: '1', 'Content-Type': 'application/xml; charset=utf-8' }, body }), q = reqs(), pre = find(q, (x) => x.method === 'OPTIONS'), act = find(q, (x) => x.method === 'REPORT');
      check('207 with multistatus sync-token and seeded ETag', r.ok === true && r.status === 207 && r.body.includes('multistatus') && r.body.includes('sync-token') && r.body.includes('fixture-1'), r.body.slice(0, 240));
      check('preflight requested REPORT content-type depth', pre?.status === 204 && pre.acrm === 'REPORT' && lower(pre.acrh).includes('content-type') && lower(pre.acrh).includes('depth'), pre);
      check('actual REPORT carried body and returned 207', act?.status === 207 && act.bodyBytes > 0, act); return r;
    });

    await test('positive-put-create', 'Conditional PUT If-None-Match: * creates object, returns 201 and exposed ETag', async ({ check, f, reqs }) => {
      const url = dav.origin + DAV + 'task-2.ics', body = ics('task-2', 'Created conditional task'), r = await f({ url, method: 'PUT', headers: { 'Content-Type': ICS, 'If-None-Match': '*' }, body }), q = reqs(), pre = find(q, (x) => x.method === 'OPTIONS'), act = find(q, (x) => x.method === 'PUT'), g = await f({ url }), get = find(reqs(), (x) => x.method === 'GET');
      check('201 with readable quoted ETag', r.ok === true && r.status === 201 && /^"[^"]+"$/.test(r.headers.etag ?? ''), r);
      check('preflight allowed If-None-Match and PUT returned 201', lower(pre?.acrh).includes('if-none-match') && act?.status === 201, { pre, act });
      check('simple GET verifies body and ETag', g.ok === true && g.status === 200 && g.body === body && g.headers.etag === r.headers.etag && get?.status === 200, { status: g.status, etag: g.headers.etag }); return { put: r, get: g };
    });

    await test('positive-put-update', 'Conditional PUT matching If-Match returns 204 and new ETag', async ({ check, f, reqs }) => {
      const url = dav.origin + DAV + 'task-1.ics', body = ics('task-1', 'Updated by fixture probe'), r = await f({ url, method: 'PUT', headers: { 'Content-Type': ICS, 'If-Match': E1 }, body }), q = reqs(), pre = find(q, (x) => x.method === 'OPTIONS'), act = find(q, (x) => x.method === 'PUT'), g = await f({ url }); shared.etag = r.headers.etag;
      check('204 with changed quoted ETag', r.ok === true && r.status === 204 && Boolean(r.headers.etag) && r.headers.etag !== E1, r);
      check('preflight allowed If-Match and PUT returned 204', lower(pre?.acrh).includes('if-match') && act?.status === 204, { pre, act });
      check('GET has updated body and same ETag', g.ok === true && g.status === 200 && g.body.includes('Updated by fixture probe') && g.headers.etag === r.headers.etag, { status: g.status, etag: g.headers.etag, body: g.body.slice(0, 200) }); return { put: r, get: g };
    });

    await test('negative-put-stale', 'PUT with stale If-Match returns 412, exposes current ETag, preserves content', async ({ check, f, reqs }) => {
      const url = dav.origin + DAV + 'task-1.ics', r = await f({ url, method: 'PUT', headers: { 'Content-Type': ICS, 'If-Match': E1 }, body: ics('task-1', 'Stale overwrite attempt') }), act = find(reqs(), (x) => x.method === 'PUT'), g = await f({ url });
      check('412 readable with current exposed ETag and PUT reached 412', r.ok === true && r.status === 412 && r.headers.etag === shared.etag && act?.status === 412, { r, act });
      check('GET keeps updated content and ETag', g.ok === true && g.status === 200 && g.body.includes('Updated by fixture probe') && !g.body.includes('Stale overwrite attempt') && g.headers.etag === shared.etag, { status: g.status, etag: g.headers.etag, body: g.body.slice(0, 200) }); return { put: r, get: g };
    });

    await test('negative-put-create-existing', 'If-None-Match: * on existing object returns 412 and preserves content', async ({ check, f, reqs }) => {
      const url = dav.origin + DAV + 'task-1.ics', r = await f({ url, method: 'PUT', headers: { 'Content-Type': ICS, 'If-None-Match': '*' }, body: ics('task-1', 'Duplicate create attempt') }), act = find(reqs(), (x) => x.method === 'PUT'), g = await f({ url });
      check('412 readable and PUT returned 412', r.ok === true && r.status === 412 && act?.status === 412, { r, act });
      check('GET preserves content and ETag', g.ok === true && g.body.includes('Updated by fixture probe') && g.headers.etag === shared.etag, { status: g.status, etag: g.headers.etag }); return { put: r, get: g };
    });

    await test('negative-missing-cors-propfind', 'PROPFIND without CORS headers fails preflight and browser gets TypeError', async ({ check, f, reqs }) => {
      const r = await f({ url: dav.origin + NO_CORS, method: 'PROPFIND', headers: { Depth: '1' } }), q = reqs(), pre = find(q, (x) => x.method === 'OPTIONS');
      check('fetch rejects with TypeError', r.ok === false && r.error?.name === 'TypeError', r);
      check('preflight 204 lacked allow-origin and server never saw PROPFIND', pre?.status === 204 && pre.response?.allowOrigin === null && !q.some((x) => x.method === 'PROPFIND'), q); return r;
    });

    await test('negative-missing-cors-get', 'Simple GET without CORS reaches server (200) but browser rejects it', async ({ check, f, reqs }) => {
      const r = await f({ url: dav.origin + NO_CORS + 'task-1.ics' }), act = find(reqs(), (x) => x.method === 'GET');
      check('fetch rejects with TypeError', r.ok === false && r.error?.name === 'TypeError', r);
      check('server sent 200 without allow-origin', act?.status === 200 && act.response?.allowOrigin === null, act); return r;
    });

    await test('auth-401-visible-with-cors', 'Unauthenticated PROPFIND has readable 401 and WWW-Authenticate with CORS', async ({ check, f, reqs }) => {
      const r = await f({ url: dav.origin + AUTH, method: 'PROPFIND', headers: { Depth: '1' } }), act = find(reqs(), (x) => x.method === 'PROPFIND');
      check('fetch resolves with readable 401 and WWW-Authenticate', r.ok === true && r.status === 401 && /^Basic /.test(r.headers['www-authenticate'] ?? ''), r);
      check('server saw unauthenticated PROPFIND 401', act?.status === 401 && act.authorizationPresent === false, act); return r;
    });

    await test('auth-authorized-207', 'Authorization preflights, is allowed, and yields 207 from protected fixture', async ({ check, f, reqs }) => {
      const r = await f({ url: dav.origin + AUTH, method: 'PROPFIND', headers: { Depth: '1', Authorization: AUTH_VALUE } }), q = reqs(), pre = find(q, (x) => x.method === 'OPTIONS'), act = find(q, (x) => x.method === 'PROPFIND');
      check('207 with readable multistatus', r.ok === true && r.status === 207 && r.body.includes('Private fixture'), { status: r.status, body: r.body.slice(0, 200) });
      check('preflight requested and allowed Authorization; PROPFIND carried it with 207', lower(pre?.acrh).includes('authorization') && lower(pre?.response?.allowHeaders).includes('authorization') && act?.status === 207 && act.authorizationPresent === true, { pre, act }); return r;
    });

    await test('auth-401-hidden-without-cors', 'Simple GET to 401 fixture without CORS reaches server but browser gets TypeError', async ({ check, f, reqs }) => {
      const r = await f({ url: dav.origin + NO_CORS_AUTH }), act = find(reqs(), (x) => x.method === 'GET');
      check('fetch rejects with TypeError', r.ok === false && r.error?.name === 'TypeError', r);
      check('server sent 401 without allow-origin', act?.status === 401 && act.response?.allowOrigin === null, act); return r;
    });

    const passed = results.filter((item) => item.ok).length;
    const output = {
      browser: { product: chrome.version.Browser, userAgent: chrome.version['User-Agent'], protocolVersion: chrome.version['Protocol-Version'], v8Version: chrome.version['V8-Version'] },
      harness: { node: process.version, platform: process.platform, arch: process.arch }, origins: { app: app.origin, dav: dav.origin },
      summary: { total: results.length, passed, failed: results.length - passed }, tests: results,
    };
    if (JSON_MODE) process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    else {
      console.log(`Browser: ${output.browser.product}\nOrigins: app=${output.origins.app} dav=${output.origins.dav}`);
      for (const item of results) { console.log(`${item.ok ? 'PASS' : 'FAIL'} ${item.id}: ${item.description}`); if (!item.ok) for (const c of item.checks.filter((x) => !x.pass)) console.log(`  - ${c.name}: ${JSON.stringify(c.actual)}`); }
      console.log(`Result: ${passed}/${results.length} tests passed`);
      const cors = results.flatMap((item) => item.browserLogs).find((entry) => /CORS/i.test(entry.text));
      if (cors) console.log(`Browser CORS log: ${cors.text.split('\n')[0]}`);
    }
    if (passed !== results.length) process.exitCode = 1;
  } finally {
    if (cdp) cdp.close(); if (chrome) await chrome.kill();
    await Promise.all([dav.server, app.server].map((server) => new Promise((resolve) => server.close(resolve))));
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error?.stack ?? String(error)); process.exitCode = 1; });
