import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const chrome = '/usr/bin/google-chrome';
const listName = 'Export smoke list';
const inside = 'Inside marker';
const outside = 'Outside marker';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const day = () => new Date().toISOString().slice(0, 10);
const deadline = () => performance.now() + 10_000;

async function until(label, check, signal, end = deadline()) {
  for (;;) {
    signal?.throwIfAborted();
    assert(performance.now() < end, `Timed out: ${label}`);
    const value = await check();
    if (value && performance.now() < end) {
      signal?.throwIfAborted();
      return value;
    }
    await sleep(Math.max(0, Math.min(25, end - performance.now())), undefined, { signal }).catch(err => {
      signal?.throwIfAborted();
      throw err;
    });
  }
}

function start(bin, args, env, stdio) {
  const child = spawn(bin, args, { detached: true, env, stdio });
  const proc = { child, check() { assert(!proc.exit, `${bin}: ${proc.exit}`); } };
  child.once('error', err => { proc.exit = err.message; });
  child.once('exit', (code, signal) => { proc.exit = `exited (${signal ?? code})`; });
  return proc;
}

async function stop(proc, closeBrowser) {
  const pid = proc?.child.pid;
  if (!pid) return;
  const group = signal => {
    try { process.kill(-pid, signal); return true; }
    catch (err) { if (err.code === 'ESRCH') return false; throw err; }
  };
  if (closeBrowser && !proc.exit) closeBrowser();
  else group('SIGTERM');
  for (const next of ['SIGTERM', 'SIGKILL', null]) {
    try {
      await until('reap subprocess group', () => !group(0) && proc.exit, undefined, performance.now() + 1500);
      return;
    } catch (err) {
      if (!next) throw err;
      group(next);
    }
  }
}

function browserPipe(proc, check, signal) {
  const [, , , input, output] = proc.child.stdio;
  let id = 0, response, partial = '', failure, ended;
  const downloads = [];
  const importEvents = new Map();
  let loaded;
  const alive = () => {
    check();
    proc.check();
    assert(!failure, `Chrome CDP: ${failure}`);
    assert(!ended, 'Chrome CDP: pipe closed');
  };
  const write = (method, params, sessionId) => input.write(JSON.stringify({ id: ++id, method, params, sessionId }) + '\0');
  for (const pipe of [input, output]) pipe.on('error', err => { failure = err.message; });
  output.on('end', () => { ended = true; });
  // Chrome uses NUL-framed JSON over the inherited fd 3/4 pair, not a listening port.
  output.setEncoding('utf8').on('data', chunk => {
    const frames = (partial + chunk).split('\0');
    partial = frames.pop();
    try {
      assert(partial.length < 128 * 1024, 'oversized CDP frame');
      for (const frame of frames) {
        assert(frame.length < 128 * 1024, 'oversized CDP frame');
        const msg = JSON.parse(frame);
        if (msg.id === id) response = msg;
        if (msg.method === 'Page.lifecycleEvent' && msg.params.name === 'DOMContentLoaded') loaded = msg.params.loaderId;
        if (msg.method === 'Page.fileChooserOpened' || msg.method === 'Page.javascriptDialogOpening') {
          importEvents.set(msg.method, msg);
        }
        if (msg.method === 'Browser.downloadWillBegin' || msg.method === 'Browser.downloadProgress') {
          assert(downloads.length < 256, 'too many download events');
          downloads.push(msg);
        }
      }
    } catch (err) { failure = err.message; }
  });
  return {
    downloads, importEvents, alive, loaded: loaderId => loaded === loaderId,
    close: () => write('Browser.close'),
    drained() {
      assert(!failure, `Chrome CDP: ${failure}`);
      if (ended) assert.equal(partial, '', 'Truncated Chrome CDP frame');
      return ended;
    },
    async send(method, params, sessionId, end) {
      signal.throwIfAborted();
      response = undefined;
      write(method, params, sessionId);
      const msg = await until(method, () => {
        alive();
        return response;
      }, signal, end);
      assert(!msg.error, `${method}: ${msg.error?.message}`);
      return msg.result;
    },
  };
}

function verifyContent(text, format, selected, list, insideID, outsideID, dates) {
  if (format === 'json') {
    const data = JSON.parse(text);
    assert.equal(data.format, 'lists');
    assert.equal(data.version, 1);
    assert.match(data.exported, /^\d{4}-\d\d-\d\dT\d\d:\d\d$/);
    assert.deepEqual(data.lists.map(row => row.id).sort(), (selected ? [list] : [list, 'inbox']).sort());
    assert.equal(data.lists.find(row => row.id === list).name, listName);
    const tasks = data.tasks.map(row => [row.id, row.list, row.title]);
    const expected = [[insideID, list, inside]];
    if (!selected) expected.push([outsideID, 'inbox', outside]);
    assert.deepEqual(tasks.sort(), expected.sort());
  } else {
    const [heading, ...body] = text.split('\n');
    assert(dates.some(date => heading === `# Lists, ${date}`), 'wrong Markdown date heading');
    const inbox = selected ? '' : `\n## Inbox\n\n- [ ] ${outside}\n`;
    assert.equal(body.join('\n'), `${inbox}\n## ${listName}\n\n- [ ] ${inside}\n`);
  }
  if (selected) assert(!text.includes(outside), 'selected export contains the outside marker');
}

const [goBin, rustBin] = process.argv.slice(2);
assert(process.argv.length === 4, 'usage: node scripts/check-go-export-browser.mjs GO_WEB RUST_LISTS');
assert.equal(process.platform, 'linux', 'This smoke requires Linux process groups');
const root = mkdtempSync(join(tmpdir(), 'lists-export-'));
const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root, LANG: 'en_US.UTF-8', TZ: 'UTC' };
const abort = new AbortController();
const { signal } = abort;
const interrupt = () => abort.abort(new Error('Browser export smoke interrupted'));
process.on('SIGINT', interrupt);
process.on('SIGTERM', interrupt);
const timer = setTimeout(() => abort.abort(new Error('Browser export smoke exceeded 70 seconds')), 70_000);
let go, browser, pipe, browserStopped;
try {
  const probe = (bin, args) => execFileSync(bin, args, { env, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 4096 }).trim();
  const version = /^Google Chrome (\d+(?:\.\d+){3})$/.exec(probe(chrome, ['--version']));
  assert(version, 'Expected preinstalled Google Chrome');
  console.log(`Browser export smoke: Node ${process.version}, Google Chrome ${version[1]}`);
  const store = join(root, 'store');
  const outsideID = probe(resolve(rustBin), [store, 'add', outside]);
  assert.match(outsideID, uuid, 'Rust CLI did not seed the outside task');
  const password = randomUUID();
  go = start(resolve(goBin), [], { ...env, LISTS_WEB_DATA: store, LISTS_WEB_LISTEN: '127.0.0.1:0',
    LISTS_WEB_PASSWORD: password, LISTS_SYNC: 'off' }, ['ignore', 'pipe', 'inherit']);
  let ready = '', goPipeError;
  go.child.stdout.setEncoding('utf8').on('data', chunk => { ready = (ready + chunk).slice(0, 256); });
  go.child.stdout.on('error', err => { goPipeError = err; });
  const address = await until('Go loopback address', () => {
    go.check();
    if (goPipeError) throw goPipeError;
    return /^lists-web: (http:\/\/127\.0\.0\.1:[1-9]\d{0,4})\r?\n/.exec(ready);
  }, signal);
  const origin = new URL(address[1]).origin;
  const downloads = join(root, 'downloads');
  mkdirSync(downloads);
  browser = start(chrome, ['--headless', '--remote-debugging-pipe', `--user-data-dir=${join(root, 'chrome')}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--disable-breakpad', '--lang=en-US', '--window-size=1280,1000',
    '--no-proxy-server', '--host-resolver-rules=MAP 127.0.0.1 127.0.0.1, MAP * ~NOTFOUND', 'about:blank'], env,
  ['ignore', 'ignore', 'inherit', 'pipe', 'pipe']);
  pipe = browserPipe(browser, go.check, signal);
  const { product } = await pipe.send('Browser.getVersion');
  assert([`Chrome/${version[1]}`, `HeadlessChrome/${version[1]}`].includes(product), 'Unexpected CDP browser product');
  await pipe.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: downloads, eventsEnabled: true });
  const { targetId } = await pipe.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await pipe.send('Target.attachToTarget', { targetId, flatten: true });
  const tab = (method, params, end) => pipe.send(method, params, sessionId, end);
  await tab('Page.enable');
  await tab('Page.setLifecycleEventsEnabled', { enabled: true });
  const { frameId, loaderId, errorText } = await tab('Page.navigate', { url: `${origin}/` });
  assert(!errorText && frameId && loaderId, `Could not navigate to Go: ${errorText}`);
  await until('load Go document', () => { pipe.alive(); return pipe.loaded(loaderId); }, signal);

  const evaluate = async (code, end, userGesture = false) => {
    const { result, exceptionDetails } = await tab('Runtime.evaluate', {
      expression: `location.origin === ${JSON.stringify(origin)} ? (${code}) : null`,
      returnByValue: true, awaitPromise: true, userGesture,
    }, end);
    assert(!exceptionDetails, `Page script: ${exceptionDetails?.exception?.description ?? exceptionDetails?.text}`);
    return result.value;
  };
  const waitDOM = (label, code) => {
    const end = deadline();
    return until(label, () => evaluate(code, end), signal, end);
  };
  // For rendered controls, keep lookup and activation in one browser task.
  const click = async (selector, text, { native = false } = {}) => {
    const coords = await waitDOM(text, `(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})]
        .find(el => el.textContent.trim() === ${JSON.stringify(text)} && el.getClientRects().length);
      const button = el?.closest('button');
      if (!button || button.matches(':disabled')) return null;
      el.scrollIntoView({block: 'center'});
      const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
      if (!el.contains(document.elementFromPoint(x, y))) return null;
      if (${native}) return {x, y};
      button.click();
      return true;
    })()`);
    if (!native) return;
    for (const type of ['mousePressed', 'mouseReleased']) {
      await tab('Input.dispatchMouseEvent', { ...coords, type, button: 'left', clickCount: 1 });
    }
  };
  await waitDOM('password form', `document.activeElement.matches('#login input[type=password]')`);
  await tab('Input.insertText', { text: password });
  await click('#login button', 'Sign in', { native: true });
  await waitDOM('authenticated page', `Boolean(document.querySelector('#app #side'))`);

  // The page's ordinary API uses the session cookie obtained by the sign-in form.
  const fixtureCall = params => evaluate(`(async () => {
    const res = await fetch('/api/call', { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Lists': '1' },
      body: ${JSON.stringify(JSON.stringify(params))} });
    if (!res.ok) throw new Error('Fixture ${params.op}: HTTP ' + res.status);
    return res.json();
  })()`);
  const { id: list } = await fixtureCall({ op: 'createList', name: listName });
  assert.match(list, uuid);
  const { id: insideID } = await fixtureCall({ op: 'quickAdd', text: inside, scope: `list:${list}` });
  assert.match(insideID, uuid);
  await click('#side button.nav > span', 'Inbox');  // Refresh the sidebar after seeding.
  await waitDOM('current Inbox', `document.querySelector('#main h1')?.textContent === 'Inbox'`);
  await click('#side button.nav > span', listName);
  await waitDOM('current named list', `document.querySelector('#main h1')?.textContent === ${JSON.stringify(listName)}`);

  const files = [];
  let checkedEvents = 0;
  for (const selected of [false, true]) {
    for (const format of ['json', 'markdown']) {
      const label = `${selected ? 'current list' : 'everything'} / ${format}`;
      await click('#side button', 'Export…');
      const clickDay = day();
      assert.equal(pipe.downloads.length, checkedEvents, 'Unexpected download before click');
      // A refresh can replace the panel between CDP calls, not within this synchronous click.
      assert(await evaluate(`(() => {
        const panels = document.querySelectorAll('#tasks > .edit');
        const panel = panels[0];
        if (panels.length !== 1 || panel.querySelector('.name')?.textContent !== 'Export' || !panel.getClientRects().length) return false;
        const controls = panel.querySelectorAll('select');
        const [format, scope] = controls;
        const wantedFormat = ${JSON.stringify(format)}, wantedScope = ${JSON.stringify(selected ? list : '')};
        if (controls.length !== 2 || format.matches(':disabled') || scope.matches(':disabled')) return false;
        if (format.options.length !== 2 || format.options[0].value !== 'json' || format.options[1].value !== 'markdown' ||
            ![...format.options].some(option => option.value === wantedFormat && !option.matches(':disabled'))) return false;
        if (scope.options.length !== 2 || scope.options[0].value !== '' || scope.options[0].textContent !== 'Everything' ||
            scope.options[1].value !== ${JSON.stringify(list)} || scope.options[1].textContent !== ${JSON.stringify(`This list: ${listName}`)} ||
            ![...scope.options].some(option => option.value === wantedScope && !option.matches(':disabled'))) return false;
        const buttons = [...panel.querySelectorAll('button')].filter(button => button.textContent.trim() === 'Download');
        const button = buttons[0];
        if (buttons.length !== 1 || button.matches(':disabled') || !button.getClientRects().length) return false;
        format.value = wantedFormat;
        scope.value = wantedScope;
        if (format.value !== wantedFormat || scope.value !== wantedScope) return false;
        button.click();
        return true;
      })()`, undefined, true), `Cannot choose and download ${label} in Export dialog`);
      const end = deadline();
      const checkDownload = () => {
        pipe.alive();
        const [begin, ...events] = pipe.downloads.slice(checkedEvents);
        if (!begin) return null;
        assert.equal(begin.method, 'Browser.downloadWillBegin', `${label}: progress without a download GUID`);
        const { guid, url, suggestedFilename, frameId: frame } = begin.params;
        assert.match(guid, uuid);
        assert(!files.includes(guid), `${label}: reused download GUID`);
        assert.equal(frame, frameId);
        const query = new URLSearchParams({ format });
        if (selected) query.set('list', list);
        assert.equal(url, `${origin}/api/export?${query}`);
        const ext = format === 'json' ? 'json' : 'md';
        assert([clickDay, day()].some(date => suggestedFilename === `Lists-${date}.${ext}`),
          `${label}: unexpected suggested filename ${JSON.stringify(suggestedFilename)}`);
        let completed;
        for (const event of events) {
          assert.equal(event.method, 'Browser.downloadProgress', `${label}: multiple downloads`);
          assert.equal(event.params.guid, guid, `${label}: unexpected progress GUID`);
          assert.notEqual(event.params.state, 'canceled', `${label}: download canceled`);
          assert(!completed, `${label}: progress after completion`);
          assert(['inProgress', 'completed'].includes(event.params.state), `${label}: unexpected download state`);
          if (event.params.state === 'completed') completed = event.params;
        }
        return completed;
      };
      const progress = await until(label, checkDownload, signal, end);
      const path = join(downloads, progress.guid);
      if (progress.filePath !== undefined) assert.equal(progress.filePath, path);
      const stat = await until(`${label}: GUID file`, () => {
        checkDownload();
        return lstatSync(path, { throwIfNoEntry: false });
      }, signal, end);
      assert(stat.isFile() && stat.size > 0 && stat.size <= 64 * 1024, `${label}: invalid downloaded file`);
      assert.equal(stat.size, progress.receivedBytes);
      verifyContent(readFileSync(path, 'utf8'), format, selected, list, insideID, outsideID, [clickDay, day()]);
      checkDownload();
      files.push(progress.guid);
      checkedEvents = pipe.downloads.length;
      await click('#tasks .edit button', 'Close');
      await waitDOM('closed Export panel', `document.querySelector('#main h1')?.textContent === ${JSON.stringify(listName)} &&
        !document.querySelector('#tasks > .edit')`);
      console.log(`Browser download verified: ${label}`);
    }
  }

  // I11: select a real file through Chrome, with metadata but no attachment content.
  const importPath = join(root, 'import.json');
  const importedList = 'Imported list', importedTask = 'Проверка';
  writeFileSync(importPath, JSON.stringify({ format: 'lists', version: 1,
    lists: [{ id: 'original-list', name: importedList }],
    tasks: [{ id: 'original-task', list: 'original-list', title: importedTask, attachments: [{ name: 'skipped.txt' }] }],
  }));
  await tab('Page.setInterceptFileChooserDialog', { enabled: true });
  await click('#side button', 'Import…', { native: true });
  const importEnd = deadline();
  const importEvent = async method => {
    const event = await until(method, () => { pipe.alive(); return pipe.importEvents.get(method); }, signal, importEnd);
    assert.equal(event.sessionId, sessionId, `${method}: wrong tab`);
    return event.params;
  };
  const chooser = await importEvent('Page.fileChooserOpened');
  assert.equal(chooser.frameId, frameId);
  assert.equal(chooser.mode, 'selectSingle');
  assert(Number.isSafeInteger(chooser.backendNodeId) && chooser.backendNodeId > 0, 'Import did not open a file input');
  await tab('DOM.setFileInputFiles', { backendNodeId: chooser.backendNodeId, files: [importPath] }, importEnd);
  const report = await importEvent('Page.javascriptDialogOpening');
  assert.equal(new URL(report.url).origin, origin);
  assert.equal(report.type, 'alert');
  assert.equal(report.message, 'Imported from Lists: 1 lists, 1 tasks, 0 attachments.\n\n' +
    'A JSON export holds no attachment content: 1 attachment was not imported.');
  await tab('Page.handleJavaScriptDialog', { accept: true }, importEnd);
  await click('#side button.nav > span', importedList, { native: true });
  await waitDOM('imported list and task', `document.querySelector('#main h1')?.textContent === ${JSON.stringify(importedList)} &&
    [...document.querySelectorAll('#tasks .task .row .title > .t')]
      .some(el => el.getClientRects().length && el.innerText === ${JSON.stringify(importedTask)})`);
  console.log('Browser import verified: Lists JSON report and task in imported list');

  pipe.alive();
  await stop(browser, pipe.close);
  browserStopped = true;
  assert.equal(browser.child.exitCode, 0, 'Chrome did not close cleanly');
  // Observe every frame through CDP EOF; shutdown cannot report work Chrome never emitted.
  await until('drain Chrome CDP pipe', pipe.drained, signal);
  assert.equal(pipe.downloads.length, checkedEvents, 'Unexpected additional download');
  assert.deepEqual(readdirSync(downloads).sort(), files.sort());
  signal.throwIfAborted();
} finally {
  clearTimeout(timer);
  try {
    const stopped = await Promise.allSettled([browserStopped ? undefined : stop(browser, pipe?.close), stop(go)]);
    for (const result of stopped) {
      if (result.status === 'rejected') {
        console.error('Browser export smoke cleanup:', result.reason);
        process.exitCode = 1;
      }
    }
  } finally {
    for (const proc of [browser, go]) for (const stream of proc?.child.stdio ?? []) stream?.destroy();
    rmSync(root, { recursive: true, force: true });
  }
}
// A cancellation received during cleanup cannot yield a successful step.
signal.throwIfAborted();
